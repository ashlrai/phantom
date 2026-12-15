"""Work-market decisions, credit reservations and chronological replay."""
import datetime
import json
from pathlib import Path
import random
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from test_work_market import decide, market, view
from test_dispatchd import build, dispatched, held_lanes, launch_stubs, queue_job, tick

import work_market_bandit as router


def iso(seconds):
    return datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc).isoformat()


class BanditTest(unittest.TestCase):
    def test_fresh_plan_reserves_a_whole_session_and_recent_claims(self):
        view = dict(local=False, cost_class="included", running=1)
        reading = dict(as_of=900, reset_at=2000, credits_remaining=30, session_cap=10)
        self.assertTrue(router.credit_safe("claude", view, reading, [900], 1000))
        self.assertFalse(router.credit_safe("claude", view, reading, [900, 910], 1000))
        self.assertFalse(router.credit_safe("claude", view, reading, [], 1250))
        self.assertFalse(router.credit_safe("claude", view, dict(reading, reset_at=999), [], 1000))
        self.assertFalse(router.credit_safe("claude", view, {}, [], 1000))
        self.assertFalse(router.credit_safe("claude", dict(view, cost_class="metered"), reading, [], 1000))
        self.assertTrue(router.credit_safe("local", dict(view, local=True), {}, [], 1000))
        devin = dict(view, cost_class_reason="devin_within_allowance", allowance=dict(headroom=20, session_cap=10))
        self.assertTrue(router.credit_safe("devin", devin, reading, [910], 1000))
        self.assertFalse(router.credit_safe("devin", devin, reading, [910, 950], 1000))

    def test_samples_different_lanes_in_different_contexts(self):
        bandit = router.Bandit()
        small = router.context("ashlrai/phantom", "work", "claude", 80)
        large = router.context("ashlrai/phantom", "work", "claude", 601)
        for features, winner in [(small, "claude"), (large, "codex-personal")]:
            for lane in ("claude", "codex-personal"):
                for _ in range(20):
                    bandit.observe(features, lane, 1 if lane == winner else -0.5)
            self.assertEqual(bandit.select(features, ["claude", "codex-personal"], random.Random(7)), winner)

    def test_active_policy_respects_capability_and_residency(self):
        lanes = view()
        lanes["claude"].update(bandit_credit_safe=True)
        lanes["codex-personal"].update(bandit_credit_safe=False)
        spec = dict(preferred_lane="codex-personal", needs=[], repo="phantom")
        kwargs = dict(bandit=router.Bandit(), size_lines=80)
        shadow, _ = market.choose("RQ-BANDIT", spec, "work", lanes, None, 1000, decide, mode="shadow", **kwargs)
        self.assertEqual(shadow["chosen_lane"], "codex-personal")
        self.assertEqual(shadow["lane_bandit"]["sampled_lane"], "claude")
        active, _ = market.choose("RQ-BANDIT", spec, "work", lanes, None, 1000, decide, mode="enforce", **kwargs)
        self.assertEqual(active["chosen_lane"], "claude")
        self.assertEqual(active["override"]["reason"], "bandit_sampled")
        prior = dict(pool="codex-personal", decided_at=900, launched=True, moves=[])
        held, stored = market.choose("RQ-BANDIT", spec, "work", lanes, prior, 1000, decide, mode="enforce", **kwargs)
        self.assertIsNone(held["chosen_lane"])
        self.assertEqual(stored, prior)
        blocked, _ = market.choose("RQ-BANDIT", dict(spec, needs=["gh"]), "work", lanes,
                                   None, 1000, decide, mode="enforce", **kwargs)
        self.assertIsNone(blocked["chosen_lane"])

    def test_real_tick_logs_shadow_and_applies_enforce(self):
        slots = held_lanes()
        for lane in ("codex-personal", "claude"):
            slots[lane] = dict(target=2, floor=0, ceiling=2, hard_cap=2, last_change=10**15)
        for flag in (None, "enforce", "off"):
            with self.subTest(flag=flag), build(slots=slots) as tmp:
                home = Path(tmp).resolve()
                root = home / ".ashlr-runs"
                job = "RQ-BANDIT-TICK"
                queue_job(home, job, "codex-personal", size=80)
                if flag == "enforce":
                    queue_job(home, job + "-SECOND", "codex-personal", size=81)
                now = datetime.datetime.now(datetime.timezone.utc).timestamp()
                (root / "queue/budget-overrides.json").write_text(json.dumps({
                    "claude": dict(as_of=iso(now - 5), reset_at=iso(now + 500),
                                   credits_remaining=10, session_cap=10)
                }))
                env = launch_stubs(home)
                if flag is not None:
                    env["PHM_ROUTER_BANDIT_MODE"] = flag
                result = tick(home, env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(dispatched(home, job))
                if flag == "enforce":
                    self.assertFalse(dispatched(home, job + "-SECOND"))
                rows = [json.loads(line) for line in (root / "metrics/jobs.jsonl").read_text().splitlines()]
                launch = next(row for row in rows if row.get("event") == "launch" and row.get("job") == job)
                self.assertEqual(launch["lane"], "claude" if flag == "enforce" else "codex-personal")
                if flag == "off":
                    self.assertNotIn("lane_bandit", launch)
                else:
                    self.assertEqual(launch["lane_bandit"]["mode"], flag or "shadow")
                    self.assertEqual(launch["lane_bandit"]["size_lines"], 80)
                    self.assertEqual(launch["lane_bandit"]["candidates"], ["claude"])

    def test_replay_delays_learning_until_observation(self):
        features = router.context("ashlrai/phantom", "work", "claude", 80)
        rows = [
            (1, "a", 4, features, "claude", 0.8, "claude", ["claude"], "shadow"),
            (3, "b", 5, features, "claude", -0.2, "claude", ["claude"], "shadow"),
            (5, "c", 6, features, "claude", 0.3, "claude", ["claude"], "shadow"),
        ]
        seen = []

        class Model(router.Bandit):
            def select(self, features, lanes, rng):
                seen.append(self.counts.get((features, "claude"), [0, 0, 0])[2])
                return super().select(features, lanes, rng)

        with patch.object(router, "Bandit", Model):
            report = router.replay(rows, {}, 7)
        self.assertEqual(seen, [0, 0, 1])
        self.assertAlmostEqual(report["current"]["mean_reward"], 0.3)
        self.assertEqual(report["bandit_matched"]["count"], 3)


class ReplayFilesTest(unittest.TestCase):
    def test_scores_existing_ledger_dialects_and_exports_dashboard_measures(self):
        jobs, rewards = [], []
        for i, green in enumerate([True, False, True, True]):
            job = f"RQ-REPLAY-{i}"
            at = 1700000000 + i * 200000
            candidates = ["codex-personal"] if i == 1 else ["claude"]
            url = f"https://github.com/ashlrai/phantom/pull/{i+1}"
            jobs.extend([
                dict(event="launch", job=job, ts=iso(at), repo="phantom", tier="work", lane="claude",
                     lane_bandit=dict(mode="shadow", pool="claude", size_lines=80, static_lane="claude",
                                      candidates=candidates)),
                dict(event="publish", job=job, ts=iso(at + 60), url=url),
                dict(event="ci_complete", job=job, ts=iso(at + 1860), observed_at=iso(at + 1861),
                     ci_green=green, ci_wall_ms=1800000, url=url),
            ])
            merged_at = at + (90000 if i == 2 else 3600)
            rewards.append(dict(v=1, jobId=job, pool="claude", repo="ashlrai/phantom",
                                dispatchedAt=iso(at), mergedAt=iso(merged_at), merged=True,
                                recordedAt=iso(merged_at + 5), cost={} if i == 3 else {"costUsd": 2}))
        with tempfile.TemporaryDirectory() as root:
            path = Path(root)
            for name, rows in [("jobs", jobs), ("rewards", rewards)]:
                (path / name).write_text("".join(json.dumps(row) + "\n" for row in rows))
            cmd = [sys.executable, "-B", str(Path(router.__file__)), "--jobs", str(path / "jobs"),
                   "--rewards", str(path / "rewards")]
            report = json.loads(subprocess.check_output(cmd, text=True))
            metrics = subprocess.check_output(cmd + ["--format", "prometheus"], text=True)
        self.assertEqual(report["coverage"], dict(resolved=4, joined=4, scored=3))
        self.assertAlmostEqual(report["current"]["mean_reward"], 0.15833333333333333)
        self.assertAlmostEqual(report["bandit_matched"]["mean_reward"], 0.325)
        self.assertIn('phantom_cycle_lane_reward{policy="bandit_matched"} 0.325', metrics)
        self.assertIn('phantom_cycle_lane_reward_samples{policy="current"} 3', metrics)
        self.assertNotIn("phantom_cycle_lane_reward{", router.metrics(router.replay([], {}, 7)))
        legacy_jobs = [{key: value for key, value in row.items() if key != "lane_bandit"} for row in jobs]
        legacy, _ = router.observations(legacy_jobs, rewards, 1701000000)
        self.assertEqual(legacy[0][3], ("ashlrai/phantom", "work", "", "unknown"))

    def test_ambiguous_or_unobserved_ci_is_never_counted(self):
        signal = dict(merged=True, mergedAt=iso(200), repo="ashlrai/phantom", cost={"costUsd": 0})
        ci = (150, 151, "https://github.com/ashlrai/phantom/pull/42", True, 20000)
        published = [(110, ci[2])]
        self.assertIsNone(router._reward(signal, [], published, 100, 210))
        self.assertIsNone(router._reward(signal, [ci, (160, *ci[1:])], published, 100, 210))
        self.assertIsNone(router._reward(signal, [(90, *ci[1:])], published, 100, 210))
        self.assertIsNone(router._reward(signal, [ci], published, 140, 210))
        self.assertIsNone(router._reward(signal, [ci], [(110, ci[2] + "1")], 100, 210))
        self.assertIsNone(router._reward(dict(signal, repo="ashlrai/other"), [ci], published, 100, 210))
