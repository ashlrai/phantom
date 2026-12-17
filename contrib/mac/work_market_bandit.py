"""Contextual Thompson routing and chronological replay of the fleet's ledgers."""
import argparse
import datetime
import heapq
import json
import math
import os
import random
import re
import stat
import time
from collections import defaultdict
from pathlib import Path

DAY = 86400
MAX_LEDGER_BYTES = 16 * 1024 * 1024
LANE = re.compile(r"[a-z][a-z0-9-]{0,63}")
PR = re.compile(r"https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9][0-9]*", re.I)


def numeric(value):
    if type(value) is int and abs(value) <= 2**53:
        return value
    return value if type(value) is float and math.isfinite(value) else None


def instant(value):
    if numeric(value) is not None:
        return value
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.timestamp() if parsed.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def read_tail(path):
    """Read a bounded regular-file snapshot. Ignore incomplete journal lines."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode):
                return "unavailable", []
            offset = max(0, metadata.st_size - MAX_LEDGER_BYTES)
            stream.seek(offset)
            data = stream.read(metadata.st_size - offset)
            if len(data) != metadata.st_size - offset:
                return "unavailable", []
    except FileNotFoundError:
        return "missing", []
    except OSError:
        return "unavailable", []
    lines = data.split(b"\n")[bool(offset):-1]
    rows = []
    for line in lines:
        try:
            row = json.loads(line)
            if isinstance(row, dict):
                rows.append(row)
        except (ValueError, RecursionError):
            continue
    return ("tail" if offset else "read"), rows


def mode(flag):
    if flag is None:
        return "shadow"
    return flag if flag in ("shadow", "enforce", "off") else "off"


def context(repo, tier, pool, size):
    size = numeric(size)
    bucket = "unknown" if size is None or size < 0 else str(sum(size > edge for edge in (80, 200, 600, 1200)))
    return repo, tier, pool or "", bucket


def cells(features):
    repo, tier, pool, bucket = features
    return (features, ("", tier, pool, bucket), ("", tier, pool, ""), ("", "", "", ""))


class Bandit:
    def __init__(self):
        self.counts = defaultdict(lambda: [0.0, 0.0, 0])

    def observe(self, features, lane, reward):
        # Map the complete reward range [-0.5, 1] into fractional Beta counts.
        unit = (reward + 0.5) / 1.5
        for key in cells(features):
            counts = self.counts[key, lane]
            counts[0] += unit
            counts[1] += 1 - unit
            counts[2] += 1

    def select(self, features, lanes, rng):
        levels = cells(features)

        def draw(lane):
            for key in levels:
                yes, no, count = self.counts.get((key, lane), (0, 0, 0))
                if count >= 3 or key == levels[-1]:
                    return rng.betavariate(1 + yes, 1 + no)
        return max(sorted(lanes), key=draw, default=None)


def credit_safe(lane, executor, reading, reservations, now):
    """Reserve a whole session plus the host's existing reserve before sampling."""
    if executor["local"] or executor.get("zero_cost") is True:
        return True
    if executor["cost_class"] != "included":
        return False
    observed = instant(reading.get("as_of"))
    if lane == "devin":
        allowance = executor.get("allowance", {})
        if executor.get("cost_class_reason") != "devin_within_allowance" or observed is None:
            return False
        reserved = sum(at >= observed for at in reservations)
        return allowance["headroom"] >= (1 + reserved) * allowance["session_cap"]
    reset = instant(reading.get("reset_at"))
    remaining = numeric(reading.get("credits_remaining"))
    cap = numeric(reading.get("session_cap"))
    if (observed is None or not 0 <= now - observed <= 300 or reset is None or reset <= now
            or remaining is None or cap is None or cap <= 0):
        return False
    # Claims after the reading count even if they have already finished.
    # Counting overlap with running too is conservative for a shared window.
    reserved = sum(at >= observed for at in reservations)
    return remaining >= cap * (1 + executor["running"] + reserved)


def reservations_by_lane(jobs, now):
    reservations = defaultdict(list)
    for row in jobs:
        if not isinstance(row, dict) or row.get("event") != "claim":
            continue
        at = instant(row.get("ts"))
        lane = row.get("lane")
        if at is not None and now - 900 <= at <= now and isinstance(lane, str):
            reservations[lane].append(at)
    return reservations


def _reward(signal, ci, published, dispatched, recorded):
    merged = signal["merged"]
    merged_at = instant(signal.get("mergedAt"))
    if merged and (merged_at is None or not dispatched <= merged_at <= recorded):
        return None
    # Each CI receipt describes one PR head. Require an unambiguous observed
    # completion inside this execution's window and the same repository.
    ended = merged_at if merged else recorded
    matches = [row for row in ci if dispatched <= row[0] - row[4] / 1000 <= row[0] <= ended]
    if len(set(matches)) != 1:
        return None
    completed, observed, url, green, wall = matches[0]
    urls = {link for at, link in published if dispatched <= at <= ended}
    if urls != {url}:
        return None
    repo = signal.get("repo")
    if not isinstance(repo, str) or url.lower().split("/pull/")[0] != "https://github.com/" + repo.lower():
        return None
    cost = signal.get("cost")
    if not isinstance(cost, dict):
        return None
    usd = numeric(cost.get("costUsd"))
    quota = numeric(cost.get("pctUsedDelta"))
    if usd is not None and usd >= 0:
        normalized_cost = min(usd / 10, 1)
    elif quota is not None and 0 <= quota <= 100:
        normalized_cost = quota / 100
    else:
        return None
    success = merged and merged_at - dispatched <= DAY and green
    return max(recorded, observed, completed), int(success) - 0.25 * (normalized_cost + min(wall / 3600000, 1))


def observations(jobs, signals, now):
    """Join standing reward signals to exact launches and observed CI. Retried/ambiguous contexts stay out."""
    launches = {}
    ci_by_job = defaultdict(list)
    published_by_job = defaultdict(list)
    signal_jobs = {row["jobId"] for row in signals if isinstance(row.get("jobId"), str)}
    for row in jobs:
        if not isinstance(row, dict):
            continue
        event = row.get("event")
        job = row.get("job") or row.get("jobId")
        if not isinstance(job, str) or job not in signal_jobs:
            continue
        if event == "launch" and (at := instant(row.get("ts"))) is not None:
            key = job, at
            launches[key] = row if key not in launches else None
        if event == "ci_complete" and (at := instant(row.get("ts"))) is not None:
            observed = instant(row.get("observed_at"))
            url = row.get("url")
            wall = numeric(row.get("ci_wall_ms"))
            green = row.get("ci_green")
            if (observed is not None and at <= observed <= now and isinstance(url, str) and PR.fullmatch(url)
                    and type(green) is bool and wall is not None and 0 <= wall):
                ci_by_job[job].append((at, observed, url.lower(), green, wall))
        if event in ("publish", "published") or row.get("outcome", row.get("status")) == "PUBLISHED":
            url = row.get("url") or row.get("prUrl") or row.get("pr")
            if isinstance(url, str) and PR.fullmatch(url.rstrip("/")):
                at = instant(row.get("ts")) or instant(row.get("at"))
                if at is not None:
                    published_by_job[job].append((at, url.rstrip("/").lower()))

    scored = []
    seen = set()
    coverage = dict(resolved=0, joined=0, scored=0)
    for signal in signals:
        job = signal.get("jobId")
        at = instant(signal.get("dispatchedAt"))
        known = instant(signal.get("recordedAt"))
        lane = signal.get("pool")
        if (signal.get("v") != 1 or not isinstance(job, str) or job in seen or type(signal.get("merged")) is not bool
                or at is None or known is None or not at <= known <= now):
            continue
        seen.add(job)
        coverage["resolved"] += 1
        launch = launches.get((job, at))
        if (not launch or not isinstance(lane, str) or not LANE.fullmatch(lane)
                or launch.get("lane") != lane or launch.get("batch_size") or launch.get("sublane") == "fable"):
            continue
        coverage["joined"] += 1
        score = _reward(signal, ci_by_job.get(job, ()), published_by_job.get(job, ()), at, known)
        if score is None:
            continue
        repo = signal["repo"].lower()
        if launch.get("repo") not in (repo, repo.split("/")[-1]):
            continue
        routing = launch.get("lane_bandit")
        if not isinstance(routing, dict):
            routing = {}
        tier = routing.get("tier", launch.get("tier"))
        if tier != launch.get("tier"):
            continue
        pool = routing.get("pool")
        candidates = routing.get("candidates")
        if tier not in ("fast", "mid", "work", "frontier") or (pool is not None and not isinstance(pool, str)):
            continue
        if not isinstance(candidates, list) or any(not isinstance(x, str) or not LANE.fullmatch(x) for x in candidates):
            candidates = []
        features = context(repo, tier, pool, routing.get("size_lines"))
        scored.append((at, job, score[0], features, lane, score[1], routing.get("static_lane"), candidates, routing.get("mode")))
    coverage["scored"] = len(scored)
    return sorted(scored), coverage


def train(rows):
    bandit = Bandit()
    for _, _, _, features, lane, reward, _, _, _ in rows:
        bandit.observe(features, lane, reward)
    return bandit


def replay(rows, coverage, seed):
    """Train on only the logged rewards available at the time of each decision."""
    bandit = Bandit()
    pending = []
    baseline, matched = [], []
    for row in rows:
        at, job, known, features, lane, reward, static_lane, candidates, flag = row
        while pending and pending[0][0] < at:
            _, _, observed_features, observed_lane, observed_reward = heapq.heappop(pending)
            bandit.observe(observed_features, observed_lane, observed_reward)
        if flag == "shadow" and lane == static_lane and candidates:
            baseline.append(reward)
            if bandit.select(features, candidates, random.Random(f"{seed}:{job}")) == lane:
                matched.append(reward)
        heapq.heappush(pending, (known, job, features, lane, reward))

    def summary(values):
        return dict(count=len(values), mean_reward=sum(values) / len(values) if values else None)

    return dict(schema="work-market.bandit-replay.v1", seed=seed, coverage=coverage,
                current=summary(baseline), bandit_matched=summary(matched))


def metrics(report):
    lines = []
    for policy in ("current", "bandit_matched"):
        row = report[policy]
        labels = '{policy="' + policy + '"}'
        lines.append(f"phantom_cycle_lane_reward_samples{labels} {row['count']}")
        if row["mean_reward"] is not None:
            lines.append(f"phantom_cycle_lane_reward{labels} {row['mean_reward']:.9g}")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="Compare lane routing on recorded outcomes")
    runs = Path(os.environ.get("ASHLR_RUNS_DIR") or Path.home() / ".ashlr-runs")
    ashlr = Path(os.environ.get("ASHLR_HOME") or Path.home() / ".ashlr")
    parser.add_argument("--jobs", type=Path, default=runs / "metrics/jobs.jsonl")
    parser.add_argument("--rewards", type=Path, default=ashlr / "metrics/reward-signals.jsonl")
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--format", choices=("json", "prometheus"), default="json")
    args = parser.parse_args()
    jobs_state, jobs = read_tail(args.jobs)
    rewards_state, rewards = read_tail(args.rewards)
    rows, coverage = observations(jobs, rewards, time.time())
    report = replay(rows, coverage, args.seed)
    report["sources"] = dict(jobs=jobs_state, rewards=rewards_state)
    print(json.dumps(report) if args.format == "json" else metrics(report))


if __name__ == "__main__":
    main()
