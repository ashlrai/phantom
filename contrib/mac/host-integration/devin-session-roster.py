#!/usr/bin/env python3
"""Phantom-owned Devin session roster (DEVIN-UNIFY-1).

Builds ~/.ashlr-runs/queue/devin-session-roster.json from:
  - live launch.sh processes on the devin lane
  - official `devin list --format json` in each job worktree
  - Phantom sidecars (~/.ashlr-runs/<job>.launch, .base, .devin-session.json)
  - non-secret org_id in ~/.config/devin/config.json

Never reads credentials, Keychain items, session message stores, or secret files.
Does not create Devin sessions.
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = "ashlr.devin-session-roster.v1"
JOB_RE = re.compile(r"^[A-Za-z0-9._+-]{1,80}$")
# A `--cloud` (or `--cloud=...`) argument anywhere on the devin command line.
CLOUD_FLAG_RE = re.compile(r"(?<!\S)--cloud\b")
DEFAULT_RUNS = Path.home() / ".ashlr-runs"
LIST_TIMEOUT = 5
LEDGER_NAME = "devin-acu-ledger.jsonl"
# Official or obvious aliases only. Never invent a number when these are absent.
ACU_JSON_FIELDS = (
    "acus_consumed", "acusConsumed", "included_acus", "includedAcus",
    "included_acu", "acu_included", "acu", "acus", "acu_used", "usage_acus",
)


def iso(ts: float | None = None) -> str:
    if ts is None:
        ts = time.time()
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def load_org_id() -> str | None:
    path = Path.home() / ".config/devin/config.json"
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    org = None
    if isinstance(data, dict):
        devin = data.get("devin")
        if isinstance(devin, dict):
            org = devin.get("org_id") or devin.get("orgId")
        org = org or data.get("org_id") or data.get("orgId")
    if isinstance(org, str) and org.startswith("org-") and 8 <= len(org) <= 80:
        return org
    return None


def activity_iso(value: object) -> str | None:
    """ISO time for an epoch in seconds or milliseconds, or None. Never invents a time."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not value > 1_000_000_000:
        return None
    seconds = value / 1000.0 if value > 10_000_000_000 else float(value)
    try:
        return iso(seconds)
    except (OverflowError, OSError, ValueError):
        return None


def worktree_for(runs: Path, job: str) -> Path | None:
    base = runs / f"{job}.base"
    try:
        text = base.read_text(errors="replace")
    except OSError:
        text = ""
    for token in text.split():
        if token.startswith("/") and "/wt/" in token and Path(token).is_dir():
            return Path(token)
    fallback = Path.home() / "Projects/ashlrai/wt" / job
    if fallback.is_dir():
        return fallback
    return None


def parse_launch(runs: Path, job: str) -> dict:
    out = {"pid": None, "base": None, "launched_text": None, "mtime": None}
    path = runs / f"{job}.launch"
    try:
        st = path.stat()
        out["mtime"] = st.st_mtime
        out["launched_text"] = path.read_text(errors="replace").strip()
    except OSError:
        return out
    m = re.search(r"\bpid (\d+)\b", out["launched_text"] or "")
    if m:
        out["pid"] = int(m.group(1))
    m = re.search(r"\bbase ([0-9a-f]+)\b", out["launched_text"] or "")
    if m:
        out["base"] = m.group(1)
    return out


def live_devin_jobs(ps_text: str) -> dict[str, dict]:
    """job -> {launch_pid, model, cloud_flag, command} from ps auxww output."""
    jobs = {}
    for line in ps_text.splitlines():
        if "launch.sh" not in line or " devin " not in line:
            continue
        m = re.search(r"launch\.sh\s+(\S+)\s+(\S+)\s+devin(?:\s+(\S+))?", line)
        if not m:
            continue
        job = m.group(1)
        if not JOB_RE.match(job):
            continue
        parts = line.split()
        try:
            pid = int(parts[1])
        except (IndexError, ValueError):
            pid = None
        jobs[job] = {
            "launch_pid": pid,
            "repo": m.group(2),
            "tier": m.group(3),
            "cloud_flag": False,
        }
    # child `devin` command lines carry --cloud and --model
    for line in ps_text.splitlines():
        if "devin" not in line or "--prompt-file" not in line:
            continue
        m = re.search(r"--prompt-file\s+(\S+)", line)
        if not m:
            continue
        prompt = m.group(1)
        name = Path(prompt).name
        if not name.endswith(".prompt"):
            continue
        job = name[: -len(".prompt")]
        if job not in jobs and JOB_RE.match(job):
            jobs[job] = {"launch_pid": None, "repo": None, "tier": None, "cloud_flag": False}
        if job in jobs:
            jobs[job]["cloud_flag"] = CLOUD_FLAG_RE.search(line) is not None
            mm = re.search(r"--model\s+(\S+)", line)
            if mm:
                jobs[job]["model"] = mm.group(1)
    return jobs


def _run_list(argv: list[str], cwd: Path) -> subprocess.CompletedProcess:
    """Run `devin list` in its own session so a timeout also reaps the MCP servers
    Devin starts (subprocess.run's timeout only kills the direct child, which
    orphaned those servers to pid 1 and leaked them)."""
    proc = subprocess.Popen(
        argv, cwd=str(cwd), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=LIST_TIMEOUT)
    except subprocess.TimeoutExpired:
        exited = proc.poll() is not None
        _kill_group(proc)
        try:
            out, err = proc.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            out, err = "", ""
        # Devin itself finished but a child it started kept the pipe open.
        if not exited:
            raise
    # Normal exit: anything Devin left behind in its session is not ours to keep.
    _kill_group(proc, only_if_alive=True)
    return subprocess.CompletedProcess(argv, proc.returncode, out, err)


def _kill_group(proc: subprocess.Popen, *, only_if_alive: bool = False) -> None:
    """SIGKILL the session's process group; SIGTERM leftovers after a normal exit."""
    try:
        os.killpg(proc.pid, signal.SIGTERM if only_if_alive else signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def devin_list_json(worktree: Path, exec_fn=None) -> list[dict]:
    fn = exec_fn or _run_list
    try:
        proc = fn(["devin", "list", "--format", "json"], worktree)
    except (OSError, subprocess.TimeoutExpired):
        return []
    stdout = getattr(proc, "stdout", "") or ""
    if not stdout.strip():
        return []
    try:
        data = json.loads(stdout)
    except ValueError:
        return []
    if isinstance(data, list):
        return [row for row in data if isinstance(row, dict)]
    if isinstance(data, dict) and isinstance(data.get("sessions"), list):
        return [row for row in data["sessions"] if isinstance(row, dict)]
    return []


def sidecar_path(runs: Path, job: str) -> Path:
    return runs / f"{job}.devin-session.json"


def session_row(*, job: str, official: dict | None, live: dict | None, launch: dict, org: str | None, source_default: str) -> dict:
    official = official or {}
    live = live or {}
    sid = official.get("id") or official.get("short_id") or official.get("session_id")
    if not isinstance(sid, str) or not sid.strip():
        sid = None
    last_iso = activity_iso(official.get("last_activity_at"))
    created = iso(launch.get("mtime")) if launch.get("mtime") else None
    cloud = bool(live.get("cloud_flag"))
    source = "cloud" if cloud else source_default
    url = official.get("url") or official.get("session_url") or official.get("sessionUrl")
    if not isinstance(url, str) or not url.startswith("https://"):
        url = None
    title = official.get("title")
    if not isinstance(title, str):
        title = None
    else:
        title = title.replace("\n", " ").strip()[:200]
    return {
        "id": sid,
        "jobId": job,
        "source": source,
        "org": org,
        "created": created,
        "status": "running" if live else "exited",
        "url": url,
        "title": title,
        "model": live.get("model"),
        "lastActivity": last_iso,
        "workingDirectory": official.get("working_directory"),
        "launchPid": live.get("launch_pid") or launch.get("pid"),
    }


def collect(runs: Path, *, ps_text: str | None = None, exec_fn=None, now: float | None = None) -> dict:
    org = load_org_id()
    if ps_text is None:
        ps_text = subprocess.run(["ps", "auxww"], capture_output=True, text=True, timeout=10, check=False).stdout
    live = live_devin_jobs(ps_text)
    jobs = set(live)
    # include recent sidecars
    for path in runs.glob("*.devin-session.json"):
        job = path.name[: -len(".devin-session.json")]
        if JOB_RE.match(job):
            jobs.add(job)
    sessions = []
    for job in sorted(jobs):
        wt = worktree_for(runs, job)
        official = None
        # Only live Devin jobs need the official list; historical sidecars already
        # carry their recorded session, and probing all ~1.5k of them spawned a
        # `devin list` (plus its MCP servers) per sidecar on every Devin launch.
        if wt is not None and job in live:
            rows = devin_list_json(wt, exec_fn=exec_fn)
            official = rows[0] if rows else None
        existing = {}
        try:
            existing = json.loads(sidecar_path(runs, job).read_text())
        except (OSError, ValueError):
            existing = {}
        if official is None and isinstance(existing, dict) and existing.get("id"):
            official = existing
        row = session_row(
            job=job,
            official=official if isinstance(official, dict) else None,
            live=live.get(job),
            launch=parse_launch(runs, job),
            org=org,
            source_default=(existing.get("source") if isinstance(existing, dict) and existing.get("source") in ("local", "cloud") else "local"),
        )
        if row["id"] or live.get(job):
            sessions.append(row)
    return {
        "schema": SCHEMA,
        "observedAt": iso(now),
        "org": org,
        "sessions": sessions,
    }


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=False) + "\n")
    tmp.chmod(0o644)
    tmp.replace(path)




def _plain_number(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value == value:
        return value
    if isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"[0-9]+", text):
            return int(text)
        if re.fullmatch(r"[0-9]+\.[0-9]+", text):
            return float(text)
    return None


def extract_acu_from_official(row: dict | None) -> tuple[object, str]:
    """Return (number_or_None, source). Never invent a number."""
    if not isinstance(row, dict):
        return None, "not-exposed"
    found = []
    for key in ACU_JSON_FIELDS:
        if key not in row:
            continue
        num = _plain_number(row[key])
        if num is None:
            found.append((None, f"devin-list-json:{key}:unusable"))
        else:
            found.append((num, f"devin-list-json:{key}"))
    numbers = {item[0] for item in found if item[0] is not None}
    if len(numbers) == 1:
        num = next(iter(numbers))
        source = next(item[1] for item in found if item[0] == num)
        return num, source
    if len(numbers) > 1:
        return None, "devin-list-json:conflict"
    if found:
        return None, found[0][1]
    return None, "not-exposed"


_LOG_ACU_PATTERNS = (
    re.compile(r"(?i)\bincluded\s+ACUs?\s*(?:consumed|used|burn(?:ed)?)?\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\b"),
    re.compile(r"(?i)\bACUs?\s*(?:consumed|used|usage|total)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\b"),
    re.compile(r"(?i)\b([0-9]+(?:\.[0-9]+)?)\s+included\s+ACUs?\b"),
)


def extract_acu_from_log(text: str) -> tuple[object, str]:
    if not text:
        return None, "not-exposed"
    hits = []
    for pat in _LOG_ACU_PATTERNS:
        for match in pat.finditer(text):
            num = _plain_number(match.group(1))
            if num is not None:
                hits.append(num)
    unique = set(hits)
    if len(unique) == 1:
        return next(iter(unique)), "devin-log"
    if len(unique) > 1:
        return None, "devin-log:conflict"
    return None, "not-exposed"


def append_ledger(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise OSError("ledger path is not a regular file")
    line = json.dumps(row, separators=(",", ":"), sort_keys=True) + "\n"
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW
    fd = os.open(str(path), flags, 0o644)
    try:
        os.write(fd, line.encode("utf-8"))
    finally:
        os.close(fd)


def ledger(runs: Path, job: str, log_path: str | None = None, *, exec_fn=None, now: float | None = None) -> dict:
    if not JOB_RE.match(job):
        raise ValueError("invalid job id")
    wt = worktree_for(runs, job)
    official = None
    if wt is not None:
        rows = devin_list_json(wt, exec_fn=exec_fn)
        official = rows[0] if rows else None
    sidecar = {}
    try:
        sidecar = json.loads(sidecar_path(runs, job).read_text())
    except (OSError, ValueError):
        sidecar = {}
    if official is None and isinstance(sidecar, dict):
        official = sidecar
    acu, source = extract_acu_from_official(official if isinstance(official, dict) else None)
    if source == "not-exposed" and log_path:
        try:
            if Path(log_path).is_file() and not Path(log_path).is_symlink():
                log_text = Path(log_path).read_text(errors="replace")
            else:
                log_text = ""
        except OSError:
            log_text = ""
        # Prefer official list JSON. Use the log only when list exposes no ACU field.
        log_acu, log_source = extract_acu_from_log(log_text)
        if log_source != "not-exposed":
            acu, source = log_acu, log_source
    session_id = None
    if isinstance(official, dict):
        sid = official.get("id") or official.get("short_id") or official.get("session_id")
        if isinstance(sid, str) and sid.strip():
            session_id = sid.strip()
    row = {
        "ts": iso(now),
        "job": job,
        "surface": "cloud",
        "session_id": session_id,
        "acu_included": acu,
        "acu_source": source,
    }
    append_ledger(runs / "queue" / LEDGER_NAME, row)
    return row

def emit(runs: Path, **kwargs) -> dict:
    data = collect(runs, **kwargs)
    write_json(runs / "queue" / "devin-session-roster.json", data)
    export = runs / "export" / "devin-session-roster.json"
    try:
        write_json(export, data)
    except OSError:
        pass
    return data


def record(runs: Path, job: str, **kwargs) -> dict:
    if not JOB_RE.match(job):
        raise ValueError("invalid job id")
    data = emit(runs, **kwargs)
    for row in data.get("sessions", []):
        if row.get("jobId") == job:
            write_json(sidecar_path(runs, job), row)
            break
    return data



# --- DEVIN-UNIFY-1 v3 cloud money controls (fail closed) ---
# Official sources, fetched 2026-11-09:
# - docs.devin.ai/cli/cloud: --cloud -p exits; the session persists.
# - docs.devin.ai/cli/reference/commands: `devin list` is current directory
#   only; no `devin stop` / `end` / `kill` / `terminate` subcommand; `/archive`
#   is an interactive slash command. The Sessions terminate API needs a key
#   and must not be used.
# - `devin rm` deletes a session (changelog v3000.5.20) but is not documented
#   as terminating a running cloud VM. This helper does not call it as a stop.
# - CLI 3000.11.3 help matches the above. Changelog through 3000.12.17 adds
#   no stop/end subcommand.

OFFICIAL_CLI_STOP_COMMAND = None
OFFICIAL_CLI_STOP_REASON = (
    "no-official-cli-stop: docs.devin.ai/cli/reference/commands and "
    "devin --help list no stop/end/kill/terminate/archive subcommand; "
    "devin rm deletes a session but is not documented to stop a cloud VM; "
    "/archive is interactive only; the terminate API requires a bearer key"
)
LIST_SCOPE = "cwd-only"
LIST_SCOPE_DOC = "https://docs.devin.ai/cli/reference/commands"


def official_cli_stop_command() -> str | None:
    """Return the official non-interactive CLI command that stops a running cloud VM, or None."""
    return OFFICIAL_CLI_STOP_COMMAND


def official_cli_stop_status() -> dict:
    return {
        "command": OFFICIAL_CLI_STOP_COMMAND,
        "ok": False,
        "reason": OFFICIAL_CLI_STOP_REASON,
        "list_scope": LIST_SCOPE,
        "list_scope_doc": LIST_SCOPE_DOC,
    }


def acu_unknown(acu_included) -> bool:
    return acu_included is None


def cloud_launch_permitted(*, acu_included=None, list_scope: str = LIST_SCOPE, stop_ok: bool | None = None) -> dict:
    """Fail closed: unknown ACU, cwd-only list, or missing official stop all block cloud launches."""
    reasons = []
    if stop_ok is None:
        stop_ok = official_cli_stop_command() is not None
    if not stop_ok:
        reasons.append("no-official-cli-stop")
    if list_scope != "global":
        reasons.append("list-not-global")
    if acu_unknown(acu_included):
        reasons.append("acu-unknown-blocks-cloud")
    ok = not reasons
    return {"ok": ok, "reasons": reasons, "acu_included": acu_included}


def count_toward_hard_cap(local_running: int, cloud_running: int, *, list_complete: bool) -> dict:
    """hard_cap must count local plus running cloud sessions. Incomplete list fail-closes."""
    if not isinstance(local_running, int) or not isinstance(cloud_running, int):
        return {"ok": False, "count": None, "reason": "counts-unusable"}
    if local_running < 0 or cloud_running < 0:
        return {"ok": False, "count": None, "reason": "counts-unusable"}
    if not list_complete:
        return {"ok": False, "count": None, "reason": "cloud-list-incomplete"}
    return {"ok": True, "count": local_running + cloud_running, "reason": "complete"}


def main(argv: list[str]) -> int:
    runs = DEFAULT_RUNS
    if argv in ([], ["emit"], ["write"]):
        emit(runs)
        return 0
    if len(argv) == 2 and argv[0] == "record":
        try:
            record(runs, argv[1])
        except ValueError:
            return 2
        return 0
    if len(argv) in (2, 3) and argv[0] == "ledger":
        try:
            log = argv[2] if len(argv) == 3 else None
            ledger(runs, argv[1], log)
        except ValueError:
            return 2
        return 0
    if len(argv) == 1 and argv[0] == "official-stop-status":
        import json as _json
        print(_json.dumps(official_cli_stop_status(), sort_keys=True))
        return 0
    if len(argv) == 1 and argv[0] == "cloud-launch-gate":
        import json as _json
        print(_json.dumps(cloud_launch_permitted(), sort_keys=True))
        return 0 if cloud_launch_permitted()["ok"] else 2
    return 2


if __name__ == "__main__":
    raise SystemExit(main(__import__("sys").argv[1:]))
