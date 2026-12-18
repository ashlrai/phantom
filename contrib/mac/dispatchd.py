#!/usr/bin/python3
# dispatchd core (one tick). Run only via dispatchd.sh (lockf). No LLM calls, no network of its own.
# Single source for ~/.ashlr-runs/bin/dispatchd.py (RQ-MACDISPATCH-RECONCILE): contrib/mac/install.sh diffs and
# installs this file; selfrun.sh sha-pins the installed copy under G1-CODE-PIN, so Security re-pins on every change.
# RQ-DEVINROUTEDEFAULTQ7 + DEVIN-LEVERAGE-20261026 rev: devin sits in the restock trigger loop and the failure-spike
# step-down is computed in dispatchd itself (Masbot 21:19 Oct 26); devin defaults stay target 6, floor 3, ceiling 10,
# hard_cap 10 (the live values; a slots.json or budget-overrides.json entry raises them per host).
# RQ-LANERECOVERNOV1Q8 rev: repeated authentication failures (>=2 distinct failed/EMPTY finishes with a
# provider auth-error line) hold the lane autobackoff-style; no credential store is ever written.
# RQ-DEVINTOKENSN9SQ8 rev: finish rows carry the usage each lane already reports — claude*/claude-api
# result JSON usage, devin's sessions.db tokens + billed ACUs, the 'tokens used' log line — with
# usage_source and a usage_missing reason when nothing was recorded.
import sys, os, re, json, time, fcntl, subprocess, glob, math, datetime, sqlite3, urllib.parse, stat
from concurrent.futures import ThreadPoolExecutor
from typing import TypedDict
import desktop_update_interlock
# phantom.desktop-update-interlock.v1
# phantom.desktop-update-dispatch-reconcile.v1
H = os.path.expanduser("~"); R = H + "/.ashlr-runs"; Q = R + "/queue"; RUN = Q + "/run"
WTROOT = H + "/Projects/ashlrai/wt"; EV = R + "/dispatch-events.log"
if sys.argv[1:] == ["--desktop-update-census"]:
    from process_snapshot import capture
    print(json.dumps(desktop_update_interlock.census(H, Q, capture)))
    raise SystemExit(0)
import mcp_reaper
# A kernel-held claim serializes the complete tick, including liveness sampling and
# queue reconciliation. It is released automatically if the dispatcher crashes.
try: _tick_claim = desktop_update_interlock.tick_claim(Q)
except BlockingIOError: raise SystemExit(0)
NOW = time.time(); TS = time.strftime("%F %T")
MAX_LAUNCH_PER_TICK = 8; GRACE = 120; RAISE_GAP = 120
LANES = ["codex-personal", "claude", "devin", "claude-api", "codex-local", "omlx"]
# hard_cap (RQ-LOADGATE-1): per-pool absolute bound, seeded to the ceiling so nothing changes until an operator lowers it in
# slots.json. Neither the floor, the autopilot overrides, the +2 ramp nor a stored target may exceed it.
# RQ-QUEUE-BATCH-1: the fleet-wide cap adapts every tick (concurrency.py); a top-level slots.json "hard_cap" is an
# optional operator ceiling over it. Related ready tasks launch together as one RQ-BATCH-* session (batcher.py).
def omlx_memory_cap():
    # Reserve half of unified memory; budget 16 GiB per worker. Unknown fails closed.
    try:
        memory = int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], timeout=2))
        return max(0, min(6, memory // (32 * 1024**3)))
    except Exception: return 0
OMLX_CAP = omlx_memory_cap()
DEFAULT = {"omlx": {"target": OMLX_CAP, "floor": 0, "ceiling": OMLX_CAP, "hard_cap": OMLX_CAP},
           "codex-personal": {"target": 10, "floor": 10, "ceiling": 32, "hard_cap": 32},
           "claude": {"target": 0, "floor": 0, "ceiling": 8, "hard_cap": 8},
           "devin": {"target": 6, "floor": 3, "ceiling": 10, "hard_cap": 10},   # DEVIN-LEVERAGE-20261026
           "claude-api": {"target": 4, "floor": 0, "ceiling": 8, "hard_cap": 8},   # target is re-paced every tick by claude-api.py
           "codex-local": {"target": 6, "floor": 0, "ceiling": 6, "hard_cap": 6}}   # RQ-LOCAL-LANE: oMLX on this Mac, 6 total
import concurrency, batcher, batch_sessions, work_market, postrun_pr, rebase_order
import work_market_bandit
from session_handoff import handoff_advice
from launch_precheck import classify_empty, admission_history, admission_rank, terminal_target, repair_target, repair_freshness, merged_jobs, request_hash, update_launch_state, RecutAdmission
from launch_precheck import is_land_job, land_freshness
import fleet_controller as fc
# ---- fleet controller (RQ-FLEET-LOADBALANCER-1). Phase A (one readings bus, one writer for lane targets and holds, one
# ledger line per tick) always runs and decides nothing new. FLEET_CTL_MODE=enforce applies phase B (graduated shed) and
# phase C (cross-pool rebalance, producer backpressure); the default `shadow` computes and ledgers them without acting, so
# a rollout can be watched before it binds. FLEET_CTL_PHASES (subset of "abc") narrows what enforce applies. The admission
# gate below is untouched and stays the backstop above the shed bands. The controller only tightens.
FC_ENFORCE = os.environ.get("FLEET_CTL_MODE", "shadow") == "enforce"
FC_PHASES = set(os.environ.get("FLEET_CTL_PHASES", "abc")) & set("abc")
FC_SHED_ON, FC_ROUTE_ON = FC_ENFORCE and "b" in FC_PHASES, FC_ENFORCE and "c" in FC_PHASES
# Starvation thresholds. RQ-BATCH-SESSIONS-2 (Mason Nov 10) restores a real load gate: load1 over 2 x ncpu or kernel
# memory pressure at warn (2) or above stops new claims. Process count and live worktree count only warn.
def gate_limit(name, default):
    try:
        value = float(os.environ.get(name, default))
        return value if math.isfinite(value) and value > 0 else default
    except ValueError: return default
GATE_LOAD_PER_CPU = gate_limit("GATE_LOAD_PER_CPU", 2.0)
GATE_PROCS_MAX = gate_limit("GATE_PROCS_MAX", 2500); GATE_WORKTREES_MAX = gate_limit("GATE_WORKTREES_MAX", 40)
GATE_WORKTREES_PER_CPU = gate_limit("GATE_WORKTREES_PER_CPU", 4)   # live-worktree warning: max(floor, per-cpu x ncpu)
GATE_PRESSURE_MIN = gate_limit("GATE_PRESSURE_MIN", 2); GATE_SWAP_GROWTH_GB = gate_limit("GATE_SWAP_GROWTH_GB", 2)
GATE_SWAP_WINDOW_S = gate_limit("GATE_SWAP_WINDOW_S", 300); GATE_TICK_MAX_S = gate_limit("GATE_TICK_MAX_S", 900)
GATE_STATUS_TIMEOUT = gate_limit("GATE_STATUS_TIMEOUT", 30)
LOCAL_HEALTH = "http://127.0.0.1:8123/v1/models"   # loopback only, no auth header, 2 s timeout, checked at most once per tick
OMLX_HEALTH = os.environ.get("OMLX_URL", "http://127.0.0.1:8000/v1").rstrip("/") + "/models"
def loopback_health(url):
    import urllib.request
    from urllib.parse import urlsplit
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs): return None
    try:
        u = urlsplit(url)
        if u.scheme != "http" or u.hostname != "127.0.0.1" or u.username or u.password or u.fragment or u.query: return False
        op = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with op.open(urllib.request.Request(url, method="GET"), timeout=2) as response: return response.status == 200
    except Exception: return False
OMLX_OK = loopback_health(OMLX_HEALTH)   # once per tick, also projected when idle/held
TIERS = {"frontier", "work", "mid", "fast"}
# DEVIN-LEVERAGE-20261026 step-down (Masbot 21:19 Oct 26): more than 3 non-PR outcomes (abort or
# empty) in the last 10 devin completions steps the target down 2, never below 6; the approved
# spike bar sits well over the 5% baseline (2 of 40).
DEVIN_STEP = {"window": 10, "max_non_pr": 3, "step": 2, "floor": 6}
# ---- RQ-TICK-BUDGET (Masbot 18:10 Oct 27): ticks grew to ~10 min. subprocess.run(timeout=) kills only the direct
# child and leaves grandchildren (git fetch under precheck.sh, git under git-safe) running and piling up. _run kills
# the whole process group and logs any call over 5 s as SLOW. TICK_BUDGET_S caps the optional per-tick work.
try: TICK_BUDGET_S = float(os.environ.get("TICK_BUDGET_S", "90"))
except ValueError: TICK_BUDGET_S = 90.0
def over_budget(): return time.time() - NOW > TICK_BUDGET_S
def _run(cmd, timeout, **kw):
    import signal
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
                         stdin=kw.pop("stdin", subprocess.DEVNULL), **kw)
    name = os.path.basename(cmd[1] if cmd[0].endswith("bash") and len(cmd) > 1 else cmd[0]); t0 = time.time()
    try: out, err = p.communicate(timeout=timeout)
    except BaseException:
        try: os.killpg(p.pid, signal.SIGKILL)
        except OSError: pass
        try: p.communicate(timeout=0.1)
        except subprocess.TimeoutExpired:
            for pipe in (p.stdout, p.stderr):
                if pipe: pipe.close()
            # RQ-BATCH-SESSIONS-2: wait for the killed child too, or it stays <defunct> for the rest of the tick.
            try: p.wait(timeout=1)
            except subprocess.TimeoutExpired: pass   # uninterruptible kernel sleep: bounded, the exit reaps it
        log("SLOW %s interrupted (budget %.1fs), group killed" % (name, timeout)); raise
    if time.time() - t0 > 5: log("SLOW %s %.0fs" % (name, time.time() - t0))
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)
# Monotonic phase deadlines include Python loops, filesystem reads and subprocesses.
# Required-phase exhaustion fails closed; optional maintenance yields to the next tick.
import atexit, signal
_PHASE_START = time.monotonic(); _TICK_START = _PHASE_START
_PHASE = "setup"; _PHASES = {}; _EXPIRED = []
class MaintenanceDeadline(BaseException): pass
def _phase_timeout(signum, frame):
    _EXPIRED.append(_PHASE)
    if _PHASE == "worktree_reap": raise MaintenanceDeadline()
    raise SystemExit("dispatcher phase budget exhausted: " + _PHASE)
# Detached children (launch.sh, reap-one.sh, metrics-outcomes.sh) are polled at every phase change: launch.sh exits
# within seconds of backgrounding its agent, and an unpolled child stays <defunct> until this tick exits.
_SPAWNED = []
def spawn(cmd, **kw):
    p = subprocess.Popen(cmd, **kw); _SPAWNED.append(p); return p
def reap_spawned():
    _SPAWNED[:] = [p for p in _SPAWNED if p.poll() is None]
def tick_phase(name, seconds=15):
    global _PHASE, _PHASE_START
    signal.setitimer(signal.ITIMER_REAL, 0)
    reap_spawned()
    now = time.monotonic()
    _PHASES[_PHASE] = _PHASES.get(_PHASE, 0) + now - _PHASE_START
    _PHASE, _PHASE_START = name, now
    signal.setitimer(signal.ITIMER_REAL, seconds)
def tick_summary():
    signal.setitimer(signal.ITIMER_REAL, 0)
    now = time.monotonic()
    _PHASES[_PHASE] = _PHASES.get(_PHASE, 0) + now - _PHASE_START
    log("TICK total_s=%.3f %s slowest=%s expired=%s" % (
        now - _TICK_START, " ".join(k + "_s=%.3f" % v for k, v in sorted(_PHASES.items())),
        max(_PHASES, key=_PHASES.get), ",".join(_EXPIRED) or "none"))
signal.signal(signal.SIGALRM, _phase_timeout)
atexit.register(tick_summary)
def job_diff_metrics(wt, job_base):
    # Compare the final tracked tree to the launch base, including commits and
    # staged edits. Untracked files count as files, but their line totals are
    # unavailable; do not silently report a partial total as a measurement.
    unknown = (None, None, None)
    try:
        pathspec = ["--", ".", ":(exclude,top)BRIDGE_NOTES.md"]
        diff = _run(["git", "-C", wt, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", job_base] + pathspec, 30)
        untracked = _run(["git", "-C", wt, "ls-files", "--others", "--exclude-standard", "-z"] + pathspec, 30)
        if diff.returncode or untracked.returncode: return unknown
        entries = diff.stdout.split("\0")
        if entries.pop() != "": return unknown
        extra = untracked.stdout.split("\0")
        if extra.pop() != "": return unknown
        lines = 0; paths = set()
        for entry in entries:
            fields = entry.split("\t", 2)
            if len(fields) != 3 or not fields[2]: return unknown
            paths.add(fields[2])
            if fields[:2] == ["-", "-"]: lines = None
            elif not all(x.isascii() and x.isdigit() for x in fields[:2]): return unknown
            elif lines is not None: lines += int(fields[0]) + int(fields[1])
        count = len(paths.union(extra))
        return count, None if extra else lines, count == 0
    except (OSError, subprocess.SubprocessError, ValueError, UnicodeError): return unknown
JID = re.compile(r"^[A-Za-z0-9._-]+$")
# A launcher that could not fork (EAGAIN/ENOMEM, the per-user process limit) is the concurrency controller's
# strongest backoff signal: it means the host is already past its limit.
FORK_RX = re.compile(r"(?i)(fork: (retry: )?resource temporarily unavailable|cannot fork|cannot allocate memory|"
                     r"BlockingIOError|\[Errno (11|12|35)\]|too many processes)")
RL = re.compile(r"(?i)(429 too many requests|status(code)?[\s:=\"]+429\b|rate[ _-]?limit (reached|exceeded|hit)|exceeded (your|the) .{0,20}rate limit|usage limit|you've hit your|quota exceeded)")

MD = R + "/metrics"; os.makedirs(MD, exist_ok=True)
# RQ-SWE5-LOOP-BENCH: the ledger was read three times per tick (attempts scan, devin
# spike, status rollup) plus once more for batch throughput. Parse once into
# JOBS_RAW; JOBS holds the projected view (reconciler rows). Once _JOBS_LIVE is set
# at the parse point, metric() also mirrors this tick's own rows in memory exactly
# as a file re-read would see them.
JOBS_RAW, JOBS = [], []
ACTIVE_LAUNCHES = set()
_JOBS_LIVE = False
def metric(d):
    # launch.sh owns the pick; carry its exact tag without treating it as a new pool.
    job = d.get("job", "")
    if d.get("lane") == "claude" and re.fullmatch(r"[A-Za-z0-9_.-]+", job):
        if "SUBLANE claude:fable" in rd(R + "/" + job + ".base.meta").splitlines():
            d["sublane"] = "fable"
    d.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%S%z"))
    if d.get("job") and "ab" not in d:   # Masbot 16:35: tag A/B arm from the router line (TERRA-AB-1)
        try:
            m = re.search(r"^- \S+ (?:\S+ )*?%s \(([^)]*)\)" % re.escape(d["job"]), rd(Q + "/router-queue.md"), re.M)
            a = m and re.search(r"\bab=(\S+?)[,)\s]", m.group(1) + ")"); b = m and re.search(r"\barm=(\S+?)[,)\s]", m.group(1) + ")")
            if a: d["ab"] = a.group(1)
            if b: d["arm"] = b.group(1)
        except Exception: pass
    with open(MD + "/jobs.jsonl", "a") as f: f.write(json.dumps(d, sort_keys=True) + "\n")
    if _JOBS_LIVE:
        JOBS_RAW.append(d); JOBS.append(d); update_launch_state(ACTIVE_LAUNCHES, d)
CLS = [("credits_exhausted", re.compile(r"(?i)(credits? (are |have been )?(exhausted|depleted)|out of credits|insufficient credits|no credits remaining)")),
       ("usage_limit", re.compile(r"(?i)(usage limit|you've hit your|weekly limit)")),
       ("model_capacity", re.compile(r"(?i)(at capacity|over capacity|overloaded|\b529\b)")),
       ("rate_limit", RL)]
ERRLINE = re.compile(r"^\s*(ERROR|Error|API Error|stream error|\[[0-9T:.\-]+Z?\]\s*ERROR)\b[: ]")
def errlines(lines): return [t for t in lines if ERRLINE.match(t) and not t.lstrip().lower().startswith("error: usage:")]
def logtail(lp, n=6000):
    try:
        with open(lp, "rb") as f:
            f.seek(0, 2); z = f.tell(); f.seek(max(0, z - n)); return f.read().decode("utf-8", "replace")
    except Exception: return ""
def tokens(txt):
    m = re.findall(r"(?im)^tokens used\s*\n\s*([\d,]+)", txt)
    return int(m[-1].replace(",", "")) if m else None
def claude_usage(txt):
    # The result is cumulative; assistant message usage is per call and must not
    # be added to it. Missing or malformed fields remain unknown independently.
    # Returns (usage, saw_result): saw_result marks a type=result row that carried
    # a usage block at all, so an incomplete one reads differently from none.
    result = None
    for line in txt.splitlines():
        try: row = json.loads(line)
        except (ValueError, TypeError): continue
        if isinstance(row, dict) and row.get("type") == "result" and isinstance(row.get("usage"), dict):
            result = row["usage"]
    def count(key):
        value = result.get(key) if result is not None else None
        return value if type(value) is int and 0 <= value <= 9007199254740991 else None
    uncached, output = count("input_tokens"), count("output_tokens")
    read, write = count("cache_read_input_tokens"), count("cache_creation_input_tokens")
    inputs = [uncached, read, write]
    total_in = sum(inputs) if all(v is not None for v in inputs) and sum(inputs) <= 9007199254740991 else None
    total = total_in + output if total_in is not None and output is not None and total_in + output <= 9007199254740991 else None
    return {"tokens_in": total_in, "tokens_out": output, "tokens_cache_read": read,
            "tokens_cache_write": write, "tokens_total": total}, result is not None
def _devin_sessions_db():
    # The CLI's own data dir: $XDG_DATA_HOME/devin else ~/.local/share/devin (cli-probe.ts).
    xdg = os.environ.get("XDG_DATA_HOME") or ""
    return (xdg if xdg.startswith("/") else H + "/.local/share") + "/devin/cli/sessions.db"
def _uint(v):   # a reported usage count: JSON int in the safe range (same bar as claude_usage.count)
    return v if type(v) is int and not isinstance(v, bool) and 0 <= v <= 9007199254740991 else None
def devin_usage(wt):
    """Usage the devin lane already recorded for this job's worktree. `devin -p`
    prints only the response text, so nothing billable reaches the job log; the
    CLI's own sessions.db keeps it instead: per-response token metrics on
    assistant rows (each response is stored twice; request_id dedupes) and the
    session's billed total_acu_cost. Any response that lacks metrics makes the
    token total unknowable, so every token field stays None and usage_missing
    names why; ACUs are recorded whenever a session metadata row reports one.
    Rows with no request_id are locally injected text, not served responses.
    """
    out = {"tokens_in": None, "tokens_out": None, "tokens_cache_read": None, "tokens_cache_write": None,
           "tokens_total": None, "acus": None, "usage_source": None, "usage_missing": None}
    db = _devin_sessions_db()
    if not os.path.isfile(db):
        out["usage_missing"] = "devin-session-db-missing"; return out
    sessions, nodes = None, {}
    for _retry in range(3):   # a concurrent devin job can hold the WAL briefly; the finish row is written once
        try:
            con = sqlite3.connect("file:%s?mode=ro" % urllib.parse.quote(db), uri=True, timeout=2)
            try:
                dirs = tuple({os.path.normpath(wt), os.path.normpath(os.path.realpath(wt))})
                sessions = con.execute("SELECT id, metadata FROM sessions WHERE working_directory IN (%s)"
                                       % ",".join("?" * len(dirs)), dirs).fetchall()
                for sid, _meta in sessions:
                    nodes[sid] = con.execute("SELECT node_id, chat_message FROM message_nodes WHERE session_id=?",
                                             (sid,)).fetchall()
            finally: con.close()
            break
        except sqlite3.OperationalError as e:
            if "locked" in str(e).lower() or "busy" in str(e).lower(): time.sleep(0.2); continue
            out["usage_missing"] = "devin-session-db-unreadable"; return out
        except (sqlite3.Error, OSError):
            out["usage_missing"] = "devin-session-db-unreadable"; return out
    if sessions is None:
        out["usage_missing"] = "devin-session-db-unreadable"; return out
    if not sessions:
        out["usage_missing"] = "devin-no-session-for-worktree"; return out
    out["usage_source"] = "devin-sessions-db"
    acus = 0.0; acus_known = False
    responses = unmeasured = 0; seen = set()
    tin = tout = tcr = tcw = 0
    for sid, meta in sessions:
        try: md = json.loads(meta) if isinstance(meta, str) else None
        except ValueError: md = None
        acu = md.get("total_acu_cost") if isinstance(md, dict) else None
        if type(acu) in (int, float) and not isinstance(acu, bool) and math.isfinite(acu) and acu >= 0:
            acus += acu; acus_known = True
        for nid, raw in nodes.get(sid, []):
            try: row = json.loads(raw)
            except (ValueError, TypeError): continue
            if not isinstance(row, dict) or row.get("role") != "assistant": continue
            meta2 = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
            rid = meta2.get("request_id")
            key = (sid, rid) if isinstance(rid, str) and rid else (sid, "node:%s" % nid)
            if key in seen: continue
            seen.add(key)
            if not rid: continue   # locally injected assistant text: nothing served, nothing billed
            responses += 1
            metrics = meta2.get("metrics") if isinstance(meta2.get("metrics"), dict) else {}
            i, o = _uint(metrics.get("input_tokens")), _uint(metrics.get("output_tokens"))
            cr, cw = metrics.get("cache_read_tokens"), metrics.get("cache_creation_tokens")
            if i is None or o is None or (cr is not None and _uint(cr) is None) or (cw is not None and _uint(cw) is None):
                unmeasured += 1; continue   # a reported-but-bad count is unknown, not zero
            cr, cw = cr or 0, cw or 0
            tin += i + cr + cw; tout += o; tcr += cr; tcw += cw
    if acus_known: out["acus"] = round(acus, 6)
    if responses and not unmeasured:
        out.update({"tokens_in": tin, "tokens_out": tout, "tokens_cache_read": tcr,
                    "tokens_cache_write": tcw, "tokens_total": tin + tout})
    else:
        out["usage_missing"] = "devin-usage-incomplete" if responses else "devin-usage-not-reported"
    return out
def job_usage(pool, wt, lp, tl):
    """The usage each lane already reports for a finishing job, else nulls with the
    reason. claude* runs stream/print JSON whose type=result row carries usage;
    devin's CLI stays silent but its sessions.db records tokens and ACUs; the rest
    keep the 'tokens used' log line. `cost` (USD) is never invented here."""
    if pool in ("claude", "claude-api"):
        u, saw = claude_usage(logtail(lp, 16 * 1024 * 1024))
        u.update({"acus": None,
                  "usage_source": "claude-result-json" if saw else None,
                  "usage_missing": None if u["tokens_total"] is not None
                                   else "claude-usage-incomplete" if saw else "claude-result-not-in-log"})
        return u
    if pool == "devin":
        u = devin_usage(wt)
        if u["tokens_total"] is None:
            t = tokens(tl)
            if t is not None:
                u["tokens_total"] = t; u["usage_source"] = "tokens-line"; u["usage_missing"] = None
        return u
    t = tokens(tl)
    return {"tokens_total": t, "tokens_in": None, "tokens_out": None, "acus": None,
            "usage_source": "tokens-line" if t is not None else None,
            "usage_missing": None if t is not None else "tokens-line-not-in-log"}
def ev(msg):
    with open(EV, "a") as f: f.write("%s %s\n" % (TS, msg))
def log(msg): print("%s %s" % (TS, msg), flush=True)
tick_phase("setup", 10)
# RQ-SWE5-LOOP-BENCH: queue metadata (.line/.base/.publish/prompts) is re-read
# many times per job per tick. Cache reads keyed on (mtime_ns, size): a mid-tick
# rewrite by launch.sh or a publisher invalidates exactly as a fresh read would.
# Misses are never cached, so a file created mid-tick is still seen.
_RD = {}
def rd(p, d=""):
    try:
        st = os.stat(p)
        hit = _RD.get(p)
        if hit is not None and hit[0] == (st.st_mtime_ns, st.st_size): return hit[1]
        with open(p) as f: text = f.read()
        _RD[p] = ((st.st_mtime_ns, st.st_size), text)
        return text
    except Exception: return d
def jload(p, d):
    try: return json.loads(rd(p)) or d
    except Exception: return d
def jsave(p, obj):
    t = p + ".tmp"
    with open(t, "w") as f: json.dump(obj, f, indent=1)
    os.replace(t, p)

def profile_json(path, limit, missing=None):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode): return None
            raw = f.read(limit + 1)
        return json.loads(raw) if len(raw) <= limit else None
    except FileNotFoundError: return missing
    except (OSError, ValueError, RecursionError): return None

def configured_floors(profile, registry, slots):
    if not isinstance(profile, dict) or profile.get("schema") != "fleet.profile.v1": return {}
    rows = profile.get("lanes", [])
    if not isinstance(rows, list) or len(rows) > 64: return {}
    bindings = {
        "claude-weekly": "claude", "claude-fable": "claude", "claude-api": "claude-api",
        "codex-personal": "codex-personal", "codex-personal-5h": "codex-personal",
        "devin": "devin", "devin-flash": "devin-flash", "glm-lite": "zai", "gemini": "gemini",
        "antigravity": "agy", "dot": "dot", "instinct": "instinct", "local": "codex-local",
        "grok": "grok", "cursor": "cursor", **dict.fromkeys(("openai-api", "google-workspace",
        "lm-studio", "ollama", "grok-bot")),
    }
    resources = registry.get("resources") if isinstance(registry, dict) and registry.get("schema") == "custom-resources.v1" else None
    custom = {}
    if isinstance(resources, list) and len(resources) <= 32:
        for row in resources:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str): continue
            key = "custom:" + row["id"]
            custom[key] = row if key not in custom else None
    valid_id = re.compile(r"[a-z][a-z0-9-]{1,30}")
    floors = {}
    ids = [r.get("id") for r in rows if isinstance(r, dict)]
    for row in rows:
        if not isinstance(row, dict): continue
        lane, resource, floor = row.get("id"), row.get("resource"), row.get("floor", 0)
        if (not isinstance(lane, str) or not valid_id.fullmatch(lane) or ids.count(lane) != 1
                or lane in ("unknown", work_market.RETIRED_LANE) or row.get("authorized") is not True
                or type(floor) is not int or not 0 <= floor <= 2**53 - 1
                or not isinstance(resource, str) or not re.fullmatch(r"(?:custom:)?[a-z0-9][a-z0-9-]{0,62}", resource)):
            continue
        slot = slots.get(lane)
        if (not isinstance(slot, dict) or slot.get("executor_ready") is not True or slot.get("auth_failed") is True
                or type(slot.get("target")) is not int or slot["target"] < 0
                or any(type(slot.get(k)) is not int or slot[k] <= 0 for k in ("ceiling", "hard_cap"))
                or (lane not in DEFAULT and not isinstance(slot.get("capabilities"), list))):
            continue
        if slot.get("resource_id", resource if bindings.get(resource) == lane else None) != resource: continue
        if resource.startswith("custom:"):
            entry = custom.get(resource)
            if not entry or entry.get("kind") not in ("subscription", "promo-credit", "metered", "local", "bot"): continue
            if not all(isinstance(entry.get(k), str) and 0 < len(entry[k].strip()) <= 80 for k in ("name", "provider")): continue
            if entry.get("source") not in ("official-endpoint", "cli-status", "agent-check"): continue
            if entry.get("unit") not in ("percent", "acu", "usd", "points", "models"): continue
            if entry["kind"] == "metered" and entry.get("metered_opt_in") is not True: continue
            expiry = entry.get("expires_at")
        elif resource in bindings:
            expiry = "2026-12-01T05:00:00Z" if resource == "devin-flash" else None
        else: continue
        if expiry is not None:
            if not isinstance(expiry, str) or not expiry.endswith("Z"): continue
            try:
                if datetime.datetime.fromisoformat(expiry[:-1] + "+00:00").timestamp() <= NOW: continue
            except (ValueError, OverflowError): continue
        floors[lane] = floor
    return floors

os.makedirs(RUN, exist_ok=True); os.makedirs(Q + "/prompts", exist_ok=True)
slots = jload(Q + "/slots.json", {})
slots.pop(work_market.RETIRED_LANE, None)
_ashlr_home = os.environ.get("ASHLR_HOME", "")
if not os.path.isabs(_ashlr_home): _ashlr_home = H + "/.ashlr"
_absent = object()
_pool = profile_json(_ashlr_home + "/node-pool/config.json", 4096, _absent)
_leader = profile_json(_ashlr_home + "/fleet-leader.json", 4096, _absent)
if _leader is _absent and (_pool is _absent or isinstance(_pool, dict) and _pool.get("role") == "primary"):
    try: work_market.apply_repo_priority_requests(H)
    except OSError as exc: ev("repo priority requests unavailable: " + type(exc).__name__)
_missing_profile = object()
_profile = profile_json(_ashlr_home + "/fleet-profile.json", 64 * 1024, _missing_profile)
_profile_floors = None if _profile is _missing_profile else configured_floors(
    _profile, profile_json(_ashlr_home + "/custom-resources.json", 32 * 1024), slots)
for lane, entry in list(slots.items()):
    if (lane not in DEFAULT and isinstance(entry, dict) and entry.get("executor_ready") is True
            and re.fullmatch(r"[a-z][a-z0-9-]*", lane) and isinstance(entry.get("capabilities"), list)
            and all(type(entry.get(k)) is int and entry[k] >= 0 for k in ("target", "ceiling", "hard_cap"))):
        if _profile_floors is None: LANES.append(lane)
        DEFAULT[lane] = {"target": 0, "floor": 0, "ceiling": entry["ceiling"], "hard_cap": entry["hard_cap"]}
if _profile_floors is not None:
    LANES = list(_profile_floors)
_stored_floors = {lane: slots[lane].get("floor", DEFAULT[lane]["floor"]) for lane in LANES} if _profile_floors is not None else {}
for k in LANES:
    v = DEFAULT[k]
    s = slots.setdefault(k, dict(v)); [s.setdefault(a, b) for a, b in v.items()]; s.setdefault("last_change", 0)
    if _profile_floors is not None: s["floor"] = _profile_floors[k]
def _cap(v, d):   # a hard_cap is a non-negative int; anything else (missing, bool, garbage) falls back to the default
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else d
# The retired fixed cap was seeded into slots.json as hard_cap 18; drop that seed once, when the controller first
# starts. Any other value is the operator's ceiling. A malformed value fails closed to the legacy 18.
CONC_PATH = Q + "/concurrency.json"
if not os.path.exists(CONC_PATH) and slots.get("hard_cap") == concurrency.LEGACY_CAP:
    slots.pop("hard_cap"); ev("CONCURRENCY legacy hard_cap %d seed retired; the adaptive controller owns the fleet cap" % concurrency.LEGACY_CAP)
elif "hard_cap" in slots: slots["hard_cap"] = _cap(slots["hard_cap"], concurrency.LEGACY_CAP)
def clamp_lane(lane):   # hard_cap wins over floor, ceiling and target, whoever last wrote them (overrides reload included)
    s_ = slots[lane]; hc = s_["hard_cap"] = _cap(s_.get("hard_cap"), DEFAULT[lane]["hard_cap"])
    if lane == "omlx": hc = s_["hard_cap"] = min(hc, OMLX_CAP)
    s_["ceiling"] = min(s_["ceiling"], hc); s_["floor"] = min(s_["floor"], s_["ceiling"]); s_["target"] = min(s_["target"], hc)
for _l in LANES: clamp_lane(_l)
# Single writer: every lane target or hold change from here on goes through W, which holds an exclusive lock and clamps to
# the hard_cap as it stands now. A second controller exits instead of racing this one.
W = fc.SlotWriter.acquire(Q + "/fleet-controller.lock", slots, {_l: slots[_l]["hard_cap"] for _l in LANES}, NOW)
if W is None: raise SystemExit(0)
def tgt(l):   # the target a lane may launch against: the controller's effective target, never above the stored one
    s_ = slots[l]; e = s_.get("effective_target")
    if e is None: return s_["target"]
    return min(s_["target"], e) if isinstance(e, int) and not isinstance(e, bool) and e >= 0 else min(s_["target"], s_["floor"])   # garbage: floor
# ---- usage backoff (RQ-USAGE-BACKOFF-11 rev2): auto-hold a pool on a provider CLI usage/quota error line.
# Only exact provider error lines (anchored) count, and only on a failed or EMPTY run.
# Only held_by == "autobackoff" entries are ever auto-unheld or extended; manual holds are never touched.
# Nothing from the log is stored or logged: only a fixed pattern id, lane, job, until and src.
AB_BY = "autobackoff"; AB_TAIL = 16384; AB_CAP = 86400   # rev5: 7d max removed (Security: log merges model stdout, any line is forgeable)
AB_DEF = 6 * 3600
_Q = r"(?:'|\u2019)"; _CX = r"^(?:\[[0-9T:.\-]+Z?\]\s*)?ERROR: "
AB_RX = {"codex": [("codex_usage_limit", re.compile(r"(?im)" + _CX + r"you" + _Q + r"ve hit your usage limit\b.*$")),
                   ("codex_credits_exhausted", re.compile(r"(?im)" + _CX + r"(?:credits? (?:are |have been )?(?:exhausted|depleted)|out of credits|insufficient credits)\b.*$")),
                   ("codex_rate_limit_429", re.compile(r"(?im)" + _CX + r"(?:unexpected status |stream error: )?429\b.{0,200}\brate_limit.*$"))],
         "anthropic": [("claude_usage_limit", re.compile(r"(?im)^Claude AI usage limit reached(?:\|\d{10})?\s*$")),
                       ("claude_rate_limit_error", re.compile(r"(?im)^API Error: 429\b.{0,200}\"type\":\s*\"rate_limit_error\".*$")),
                       ("claude_credit_balance", re.compile(r"(?im)^(?:API Error: \d{3} .{0,200})?Credit balance is too low\b.*$")),
                       ("claude_oauth_expired", re.compile(r"(?im)^Failed to authenticate: OAuth session expired and could not be refreshed\s*$"))],
         "devin": [("devin_acu_exhausted", re.compile(r"(?im)^(?:ERROR|Error): (?:ACU (?:limit|quota) (?:reached|exceeded)|ACUs? (?:are |have been )?(?:exhausted|depleted)|out of ACUs)\b.*$")),
                   ("devin_usage_limit", re.compile(r"(?im)^weekly usage quota has been exhausted\s*$")),
                   ("devin_weekly_quota", re.compile(r"(?im)^Error: Agent error: Your weekly usage quota has been exhausted\s*$"))]}
AB_PROV = {"codex-personal": "codex", "claude": "anthropic", "claude-api": "anthropic", "devin": "devin"}
_MON = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
def _et():
    try:
        from zoneinfo import ZoneInfo; return ZoneInfo("America/New_York")
    except Exception: return None
def ab_reset(txt, now):   # txt = the matched CLI line only. -> epoch or None. Regex only, no eval.
    import datetime as dt
    tz = _et()
    try:
        m = re.search(r"usage limit reached\|(\d{10})\s*$", txt)
        if m: return float(m.group(1))
        m = re.search(r"\b(20\d\d-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))", txt)
        if m: return dt.datetime.fromisoformat(m.group(1).replace("Z", "+00:00")).timestamp()
        m = re.search(r"(?i)\b(?:try again|resets?|available again)\s+in\s+(?:(\d{1,3})\s*d(?:ays?)?\s*)?(?:(\d{1,3})\s*h(?:ours?|rs?)?\s*)?(?:(\d{1,4})\s*m(?:in(?:ute)?s?)?)?", txt)
        if m and any(m.groups()): return now + int(m.group(1) or 0) * 86400 + int(m.group(2) or 0) * 3600 + int(m.group(3) or 0) * 60
        m = re.search(r"(?i)\b(?:try again|resets?|available again)\s+(?:at|on)\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(20\d\d),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*([AaPp]\.?[Mm]\.?)?", txt)
        if m and tz is not None:
            hh = int(m.group(4)); mm = int(m.group(5) or 0); ap = (m.group(6) or "").lower().replace(".", "")
            if ap == "pm" and hh < 12: hh += 12
            if ap == "am" and hh == 12: hh = 0
            if hh > 23 or mm > 59: return None
            n = dt.datetime.fromtimestamp(now, tz)
            if m.group(1):
                mon = _MON.get(m.group(1).lower()[:3])
                if not mon: return None
                t = dt.datetime(int(m.group(3) or n.year), mon, int(m.group(2)), hh, mm, tzinfo=tz)
                if not m.group(3) and t.timestamp() <= now: t = t.replace(year=n.year + 1)   # no year, already passed: next year
            else:
                t = n.replace(hour=hh, minute=mm, second=0, microsecond=0)
                if t.timestamp() <= now: t += dt.timedelta(days=1)
            return t.timestamp()
    except Exception: return None
    return None
def ab_iso(t):
    import datetime as dt
    return dt.datetime.fromtimestamp(t, _et() or dt.timezone.utc).isoformat(timespec="seconds")
def ab_epoch(s_):
    import datetime as dt
    try: return dt.datetime.fromisoformat(str(s_)).timestamp()
    except Exception: return None
GITSAFE = R + "/bin/git-safe-env.sh"; GITSAFE_SHA = "7ecf153b007bf8254bb31ac51be9c1d4774178540d5cb1e93b1afc925453b544"   # RQ-GIT-SAFE rev4.1, dispatchd rev6.1
def ab_contained(w):   # REAPER-10 K2 containment of the .base worktree path, before any git call
    try:
        if not w.startswith("/") or any(c in (".", "..") for c in w.split("/")): return False
        if os.path.islink(w) or not os.path.isdir(w) or os.path.realpath(w) != w.rstrip("/"): return False
        root = os.path.realpath(WTROOT); par, name = os.path.split(w.rstrip("/"))
        if par != root or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9._-]*", name): return False
        deny = [os.path.realpath(x) for x in (R, H + "/.codex", H + "/.codex-2", H + "/.phantom", H + "/Library/Keychains")]
        if any(w == d or w.startswith(d + "/") for d in deny): return False
        return not re.search(r"(?i)vault|/\.ashlr-runs/|/g1-pass/|/quarantine/", w + "/")
    except Exception: return False
def ab_gs_ok():   # rev4 B1: helper must be a regular non-symlink file with the pinned sha, else the outcome is unknown
    import hashlib, stat
    try:
        st = os.lstat(GITSAFE)
        if not stat.S_ISREG(st.st_mode): return False
        with open(GITSAFE, "rb") as f: return hashlib.sha256(f.read()).hexdigest() == GITSAFE_SHA
    except Exception: return False
def ab_git(wt, *a):   # read-only git through the pinned helper (gitlink/commondir, config and attribute checks first)
    import hashlib
    with open(GITSAFE, "rb") as f:
        if os.path.islink(GITSAFE) or hashlib.sha256(f.read()).hexdigest() != GITSAFE_SHA: raise RuntimeError("git-safe sha")
    env = {"HOME": H, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C"}
    r = _run(["/bin/bash", GITSAFE, "run", wt] + list(a), 30, env=env)
    if r.returncode or r.stdout.startswith("UNSAFE"): raise RuntimeError("git-safe refused")
    return r.stdout
def ab_run(j, b):   # -> (failed, work, src). src: None | "outcome_unreadable" (counted failed, hold capped 6h) | "unknown" (no hold)
    res = (re.findall(r"(?m)^RESULT .*$", rd("%s/%s.publish" % (R, j))) or [""])[-1]
    failed = res.startswith(("RESULT ABORT", "RESULT DENIED"))
    if res.startswith("RESULT PR "): return (failed, True, None)
    if res.startswith("RESULT EMPTY"): return (failed, False, None)
    if not ab_contained(b[2]): return (False, False, "unknown")   # rev3: refuse, no hold decision
    if not ab_gs_ok(): return (False, False, "helper_unavailable")   # rev4 B1: unknown, no hold
    if not re.fullmatch(r"[0-9a-f]{7,40}", b[0]): return (True, False, "outcome_unreadable")
    try:
        n = ab_git(b[2], "rev-list", "--count", b[0] + "..HEAD")
        st_ = ab_git(b[2], "status", "--porcelain", "-uall")
        dirty = [x for x in st_.splitlines() if not x.endswith("BRIDGE_NOTES.md")]
        return (failed, int(n.strip() or 0) > 0 or bool(dirty), None)
    except Exception: return (True, False, "outcome_unreadable")
def ab_unhold():
    for lane, s_ in slots.items():
        if _profile_floors is not None and lane not in _profile_floors: continue
        if not isinstance(s_, dict) or not s_.get("held") or s_.get("held_by") != AB_BY: continue
        u = ab_epoch(s_.get("held_until"))
        if u is not None and u > NOW: continue
        W.unhold(lane, "autobackoff", "expired"); ev("LANE_UNHOLD %s autobackoff expired" % lane)
def ab_scan(lane, alive_):
    s_ = slots[lane]; pats = AB_RX.get(AB_PROV.get(lane, ""))
    if not pats or (s_.get("held") and s_.get("held_by") != AB_BY): return   # manual hold: never touch
    for bp in glob.glob(R + "/*.base"):
        j = os.path.basename(bp)[:-5]
        if not JID.match(j) or j in alive_: continue
        b = rd(bp).split()
        if len(b) < 4 or b[3] != lane: continue
        lp = "%s/%s.log" % (R, j); mk = "%s/%s.autobackoff.seen" % (RUN, j)
        try:
            if os.path.getmtime(lp) < NOW - 1800 or os.path.exists(mk): continue
        except Exception: continue
        tail = "\n".join(logtail(lp, AB_TAIL).splitlines()[-60:])
        hit = next(((pid, m) for pid, rx in pats for m in [rx.search(tail)] if m), None)
        if not hit: continue
        pid, m = hit
        open(mk, "w").close()
        failed, work, osrc = ab_run(j, b)
        if osrc == "unknown":
            ev("USAGE_LIMIT_SEEN %s %s %s: worktree path refused (containment), no hold" % (lane, j, pid)); continue
        if osrc == "helper_unavailable":
            ev("USAGE_LIMIT_SEEN %s %s %s: helper_unavailable, no hold" % (lane, j, pid)); metric({"event": "autobackoff_skip", "lane": lane, "job": j, "pattern": pid, "src": "helper_unavailable"}); continue
        # Preserve an advisory packet pointer even when partial work prevents a lane hold.
        # No replay, worktree cleanup, routing or live launcher behavior changes here.
        if (failed or not work) and osrc != "outcome_unreadable":
            advice = handoff_advice(j, lane, "rate-limit")
            if advice: metric(advice)
        if work and not failed:
            ev("USAGE_LIMIT_SEEN %s %s %s: run produced work, no hold" % (lane, j, pid)); continue
        ln = re.sub(r"^\[[0-9T:.\-]+Z?\]\s*", "", m.group(0))[:600]   # log timestamp prefix dropped
        rs = ab_reset(ln, NOW); src = "cli_line"
        if rs is None or rs <= NOW: rs = NOW + AB_DEF; src = "default"
        rs = min(rs, NOW + AB_CAP)   # rev5: every pattern, Claude |<epoch> included, capped at 24h
        if osrc == "outcome_unreadable": rs = min(rs, NOW + AB_DEF); src = "outcome_unreadable"   # rev3: own tag, <= 6h
        if s_.get("held"):   # existing auto hold: only ever extend
            cur = ab_epoch(s_.get("held_until"))
            if cur is not None and cur >= rs: continue
        until = ab_iso(rs)
        W.hold(lane, "autobackoff", "autobackoff %s job=%s until=%s src=%s" % (pid, j, until, src), held_by=AB_BY, until=until)
        ev("LANE_HOLD %s autobackoff pattern=%s job=%s until=%s src=%s" % (lane, pid, j, until, src))
        metric({"event": "autobackoff_hold", "lane": lane, "job": j, "pattern": pid, "until": until, "src": src})
# ---- auth backoff (RQ-LANERECOVERNOV1Q8): hold a lane on REPEATED authentication failures. Usage/quota
# lines hold on one match because the provider names the reset; a dead credential names none, so the bar
# is higher: at least AB_AUTH_MIN distinct failed or EMPTY finishes on the lane whose log tails carry a
# provider auth-error line inside the 30-minute window. One transient or forged line never holds; a run
# that produced work never counts if it did not fail.
# Per-job verdicts persist in <job>.authfail.seen ("<verdict> <pattern>"), so the streak accumulates
# across ticks while git re-evaluation stays once per job. The hold is autobackoff-attributed and
# bounded by AB_DEF like every software hold: it never touches credential storage, and ab_unhold's
# expiry is the recovery probe; a rotated credential resumes on the next launch, a still-dead one
# re-arms after two more failures. Eligible work on healthy lanes keeps dispatching the whole time.
AB_AUTH_MIN = 2
_A_TOK = (r"401\b|unauthorized|authentication(?:_error| failed)?|invalid_grant|refresh token|"
          r"re-?authenticate|session expired|token (?:has )?expired|"
          r"credentials? (?:are )?(?:expired|invalid|revoked)|not logged in|"
          r"please (?:re-?)?(?:log ?in|authenticate)|invalid (?:x-)?api[-_ ]?key")
AB_AUTH_RX = {
    "codex": [("codex_auth_failure", re.compile(r"(?im)" + _CX + r"[^\n]*(?:" + _A_TOK + r")[^\n]*$"))],
    "devin": [("devin_auth_failure", re.compile(r"(?im)^(?:\[[0-9T:.\-]+Z?\]\s*)?(?:ERROR|Error): [^\n]*(?:" + _A_TOK + r")[^\n]*$"))],
    "anthropic": [("claude_auth_401", re.compile(r"(?im)^API Error: 401\b[^\n]*$")),
                  ("claude_not_logged_in", re.compile(r"(?im)^Not logged in(?: [·-] [^\n]*)?\s*$")),   # the CLI's own line, not any line containing the words
                  ("claude_auth_error", re.compile(r"(?im)^[^\n]*(?:authentication_error|invalid (?:x-)?api[-_ ]?key|"
                                                  r"oauth token (?:has )?expired|please (?:re-?)?log ?in)[^\n]*$"))],
}
def ab_auth_scan(lane, alive_):
    s_ = slots[lane]; pats = AB_AUTH_RX.get(AB_PROV.get(lane, ""))
    if not pats or (s_.get("held") and s_.get("held_by") != AB_BY): return   # manual hold: never touch
    newest, count = None, 0
    for bp in glob.glob(R + "/*.base"):
        j = os.path.basename(bp)[:-5]
        if not JID.match(j) or j in alive_: continue
        b = rd(bp).split()
        if len(b) < 4 or b[3] != lane: continue
        lp = "%s/%s.log" % (R, j); mk = "%s/%s.authfail.seen" % (RUN, j)
        try:
            if os.path.getmtime(lp) < NOW - 1800: continue
        except Exception: continue
        mark = rd(mk).strip().split(" ", 1)
        verdict, pid = mark[0], (mark[1] if len(mark) > 1 else None)
        if verdict not in ("fail", "work", "skip"):
            tail = "\n".join(logtail(lp, AB_TAIL).splitlines()[-60:])
            hit = next(((p, m) for p, rx in pats for m in [rx.search(tail)] if m), None)
            if not hit: continue
            pid, m = hit
            failed, work, osrc = ab_run(j, b)
            if osrc == "helper_unavailable":
                ev("AUTH_FAILURE_SEEN %s %s %s: helper_unavailable, no hold" % (lane, j, pid))
                metric({"event": "authbackoff_skip", "lane": lane, "job": j, "pattern": pid, "src": "helper_unavailable"}); continue
            if osrc == "unknown":
                ev("AUTH_FAILURE_SEEN %s %s %s: worktree path refused (containment), no hold" % (lane, j, pid))
            produced = work and not failed
            verdict = "skip" if osrc == "unknown" else "work" if produced else "fail"
            if produced: ev("AUTH_FAILURE_SEEN %s %s %s: run produced work, no hold" % (lane, j, pid))
            try: open(mk, "w").write("%s %s\n" % (verdict, pid))
            except Exception: pass
        if verdict != "fail": continue
        count += 1
        if newest is None or os.path.getmtime(lp) > newest[0]: newest = (os.path.getmtime(lp), j, pid)
    if count < AB_AUTH_MIN or newest is None: return
    pid, j = newest[2] or "auth_failures", newest[1]
    rs = min(NOW + AB_DEF, NOW + AB_CAP)   # no provider reset to parse: a bounded probe window only
    if s_.get("held"):
        cur = ab_epoch(s_.get("held_until"))
        if cur is not None and cur >= rs: return
    until = ab_iso(rs)
    W.hold(lane, "authbackoff", "autobackoff %s job=%s until=%s src=default (%d auth-failed runs)" % (pid, j, until, count),
           held_by=AB_BY, until=until, auth_failed=True)
    ev("LANE_HOLD %s autobackoff pattern=%s job=%s until=%s src=default (%d auth-failed runs)" % (lane, pid, j, until, count))
    metric({"event": "autobackoff_hold", "lane": lane, "job": j, "pattern": pid, "until": until, "src": "default", "auth_failures": count})
ab_unhold()
# ---- resource autopilot (RQ-RESOURCE-AUTOPILOT): read-only disk, inode, swap-growth and devin readings
def _autopilot():
    try:
        return json.loads(subprocess.run(["/usr/bin/python3", R + "/bin/autopilot.py"], capture_output=True, text=True, timeout=20).stdout)
    except Exception: return None
# ---- memory
def mem():
    free = swap = None
    try:
        out = subprocess.run(["memory_pressure"], capture_output=True, text=True, timeout=10).stdout
        m = re.search(r"free percentage:\s*(\d+)", out); free = int(m.group(1)) if m else None
        out = subprocess.run(["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True, timeout=5).stdout
        m = re.search(r"used = ([\d.]+)M", out); swap = float(m.group(1)) / 1024 if m else None
    except Exception: pass
    return free, swap
def _daemon_tick_age():   # -> (seconds since lastTickAt | None, lastTickAt | None, why)
    import datetime as dt
    try:
        r = subprocess.run(["ashlr", "daemon", "status", "--json"], capture_output=True, text=True, timeout=GATE_STATUS_TIMEOUT, stdin=subprocess.DEVNULL)
        v = json.loads(r.stdout).get("lastTickAt")
        if not isinstance(v, str): return (None, None, "no lastTickAt")
        return (max(0.0, NOW - dt.datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()), v, None)
    except Exception as e: return (None, None, type(e).__name__)
def api_pace():   # claude-api: slot target comes from the credit burn plan, not memory pressure
    try:
        return json.loads(subprocess.run(["/usr/bin/python3", R + "/bin/claude-api.py", "pace", "--json"], capture_output=True,
                                         text=True, timeout=20).stdout)
    except Exception: return {"target": 0, "held": True, "reason": "claude-api.py pace failed"}
def _claude_report():
    try:
        return json.loads(subprocess.run(["/usr/bin/python3", R + "/bin/claude-api.py", "report", "--json"],
                                         capture_output=True, text=True, timeout=20).stdout)
    except Exception: return {}
def _eval_report():
    # Read-only, no model or GitHub calls. A missing CLI/ledger is unknown quality.
    try:
        cmd = ["phm", "fleet", "eval-report", "--jobs", R + "/metrics/jobs.jsonl", "--days", "30", "--json"]
        # Optional host-supplied gh-shaped observation evidence.
        # Never refresh the apparent age of a stale export by rebuilding its report.
        prs = R + "/metrics/eval-prs.json"
        if os.path.exists(prs) and 0 <= time.time() - os.stat(prs).st_mtime <= 900:
            cmd += ["--prs", prs]
        result = _run(cmd, timeout=8)
        return json.loads(result.stdout) if result.returncode == 0 else None
    except Exception: return None
from process_snapshot import capture as capture_process_snapshot, read_start_time as read_process_start_time
# RQ-SWE5-LOOP-BENCH: these are independent read-only subprocesses; run in
# sequence they cost ~0.5-1.5 s of every tick. Start all of them now and collect
# each result at its original decision point. Probe behavior is unchanged.
_PROBES = ThreadPoolExecutor(max_workers=7)
AP_F = _PROBES.submit(_autopilot)
MEM_F = _PROBES.submit(mem)
PS_F = _PROBES.submit(capture_process_snapshot, timeout=5)
TICK_AGE_F = _PROBES.submit(_daemon_tick_age)
PACE_F = _PROBES.submit(api_pace)
REPORT_F = _PROBES.submit(_claude_report)
EVAL_F = _PROBES.submit(_eval_report)
tick_phase("budget_read", 25)
AP = AP_F.result()
# The separately scheduled disk sampler never blocks a dispatcher tick.
_disk_growth = jload(Q + "/disk-growth.json", {})
if isinstance(_disk_growth, dict) and _disk_growth:
    if not isinstance(AP, dict): AP = {}
    _existing_disk = AP.get("disk")
    AP["disk"] = {**(_existing_disk if isinstance(_existing_disk, dict) else {}), **_disk_growth}
# Lane disk gate (green|freeze|halve|yellow), NOT the cleanup level: compact_level only drives compact.sh.
# Missing or unknown (older autopilot, failed read) is yellow: raises frozen, no halving.
DISK_GATE = (AP or {}).get("lane_disk_gate") or "yellow"
if DISK_GATE not in ("green", "freeze", "halve"): DISK_GATE = "yellow"
PREV_DISK_GATE = rd(R + "/.autopilot-disk-gate").strip() if os.path.exists(R + "/.autopilot-disk-gate") else ""
if AP and "devin" in LANES:
    lim = AP.get("devin", {}).get("limits") or {}
    for a in ("floor", "ceiling"):
        if (a != "floor" or _profile_floors is None) and isinstance(lim.get(a), int): slots["devin"][a] = lim[a]
    clamp_lane("devin")   # RQ-LOADGATE-1: the overrides floor/ceiling are reapplied every tick, so hard_cap is reapplied right after
hold = set(rd(R + "/HOLD").split())
if "zai" in LANES and not work_market.zai_credential_configured(H):
    hold.add("zai")
def _ph_check():   # auto-release PUBLISH_HOLD once org Actions backlog < 50 queued runs; checks at most every 10 min
    ph, st = R + "/PUBLISH_HOLD", R + "/PUBLISH_HOLD.checked"
    if not os.path.exists(ph): return
    try:
        if time.time() - os.path.getmtime(st) < 600: return
    except FileNotFoundError: pass
    open(st, "w").close()
    # RQ-SWE5-LOOP-BENCH: the seven queued-run counts are independent; fetch them
    # concurrently. Any failure still abandons the check (nothing is written).
    repos = ("phantom", "phantom-secrets", "locus", "lexicon", "ashlr-md", "ashlr-stack", "ashlr-plugin")
    def queued(rp):
        try: return int(_run(["gh", "api", "repos/ashlrai/%s/actions/runs?status=queued&per_page=1" % rp, "--jq", ".total_count"], 20).stdout.strip())
        except Exception: return None
    with ThreadPoolExecutor(max_workers=len(repos)) as ex:
        counts = list(ex.map(queued, repos))
    if any(c is None for c in counts): return
    n = sum(counts)
    open(R + "/PUBLISH_HOLD.queued", "w").write("%d %d\n" % (int(time.time()), n))
    if n < 50: os.replace(ph, ph + ".released-%d" % int(time.time()))
try: _ph_check()
except Exception: pass
pause = rd(R + "/PAUSE").strip() if os.path.exists(R + "/PAUSE") else ""
# ---- RQ-DISKGUARD-DRIP (a): below DISK_REUSE_ONLY_GB free on the runs volume, launch only kinds that reuse a worktree.
# Kind = the job id prefix after an optional "RQ-" (same convention as _prio). The PAUSE hard gate above is unchanged.
def _rc(j):   # RQ-FINISH-SIGNAL A: agent exit status written by launch.sh; missing or garbage -> None
    try:
        v = rd(RUN + "/" + j + ".rc").strip()
        return int(v) if re.fullmatch(r"-?[0-9]{1,6}", v) else None
    except Exception: return None
def devin_failure(exit_code, empty, tail):
    """Fixed labels only; a silent failure cannot prove that no remote work started."""
    if exit_code is None or exit_code == 0: return None
    if empty is not True: return "failed_with_work" if empty is False else "failed_diff_unknown"
    if any(rx.search(tail) for _, rx in AB_AUTH_RX["devin"]): return "authentication"
    if any(rx.search(tail) for _, rx in AB_RX["devin"]): return "quota"
    return "failed_empty_unknown"
def _kind(j, kinds): return re.match(r"(?:RQ-)?(?:%s)(?:[-_]|$)" % "|".join(kinds), j) is not None
REUSE_KINDS = ("FIXUP", "LAND", "SALVAGE")
try: DISK_REUSE_ONLY_GB = float(os.environ.get("DISK_REUSE_ONLY_GB", "100"))
except ValueError: DISK_REUSE_ONLY_GB = 100.0
try:
    _sv = os.statvfs(R); disk_free_gb = _sv.f_bavail * _sv.f_frsize / 1e9
    if os.path.exists(R + "/DISKGUARD_TEST") and os.environ.get("DISKGUARD_FREE_GB"): disk_free_gb = float(os.environ["DISKGUARD_FREE_GB"])
except Exception: disk_free_gb = 0.0   # unreadable: fail closed to reuse-only
disk_reuse_only = disk_free_gb < DISK_REUSE_ONLY_GB
# RQ-TERA-LANE: hard stop, below DISK_HARD_STOP_GB free no launches at all (reaps still run, they free disk)
try: DISK_HARD_STOP_GB = float(os.environ.get("DISK_HARD_STOP_GB", "30"))
except ValueError: DISK_HARD_STOP_GB = 30.0
disk_hard_stop = disk_free_gb < DISK_HARD_STOP_GB
# ---- RQ-DISKGUARD-DRIP (b): phantom publish drip. While ashlrai/phantom has >= 400 open PRs, publish (reap) only
# LAND, FIXUP, CONSOLIDATE, CLOSE-* and PHX jobs there; others stay finished and local. Count cached 10 min in
# $R/phantom-open-prs ("<epoch> <n>"), fetched with the same gh CLI as _ph_check; unavailable -> filter on.
PH_DRIP_KINDS = ("LAND", "FIXUP", "CONSOLIDATE", "CLOSE-[A-Z0-9-]+", "PHX"); PH_DRIP_MAX = 400; _ph_open = []
def _ph_open_prs():
    if _ph_open: return _ph_open[0]
    cp = R + "/phantom-open-prs"; n = None
    try:
        t, v = rd(cp).split()[:2]
        age = time.time() - float(t); count = int(v)
        if 0 <= age < 600 and count >= 0: n = count
    except Exception: n = None
    if n is None:
        try:
            n = int(_run(["gh", "api", "search/issues?q=repo:ashlrai/phantom+is:pr+is:open&per_page=1", "--jq", ".total_count"], 20).stdout.strip())
            if n < 0: raise ValueError("invalid PR count")
            open(cp + ".tmp", "w").write("%d %d\n" % (int(time.time()), n)); os.replace(cp + ".tmp", cp)
        except Exception: n = None
    _ph_open.append(n); return n
def _ph_drip_hold(j):   # True = hold this finished job in place (not dropped)
    repo = (rd(RUN + "/" + j + ".line").split("\t") + ["", ""])[1].strip()
    if repo and repo != "phantom": return False   # RQ-FINISH-SIGNAL C: missing/empty .line repo fails closed (filtered)
    if _kind(j, PH_DRIP_KINDS): return False
    n = _ph_open_prs(); return n is None or n >= PH_DRIP_MAX

free, swap = MEM_F.result()

if not desktop_update_interlock.held(H):
    tick_phase("orphan_mcp_reap", 30)
    orphan_mcp = mcp_reaper.reap(
        enabled=lambda: not desktop_update_interlock.held(H),
        on_signal=lambda sig, count: ev("ORPHAN_MCP_REAP %s count=%d" % (sig.name, count)),
    )
    if not orphan_mcp["known"]:
        log("orphan MCP inventory unavailable")

tick_phase("liveness", 25)
# ---- liveness: map processes to jobs by cmdline and cwd
alive, publishing, cwdjobs = set(), set(), set()
pat_wt = re.compile(re.escape(WTROOT) + r"/([A-Za-z0-9._-]+)")
pat_pr = re.compile(re.escape(R) + r"/([A-Za-z0-9._-]+?)\.prompt\b")
pat_ln = re.compile(r"launch\.sh ([A-Za-z0-9._-]+) ")
pat_pb = re.compile(r"(?:(?:publish|reap-one)\.sh|postrun_pr\.py) ([A-Za-z0-9._-]+)")
pat_lj = re.compile(r"(?:launch\.sh|local_job\.py) ([A-Za-z0-9._-]+) ")   # session leaders spawned by the launch phase
job_leaders = {}   # job -> (pid, start time) identities of its launch wrapper
ps_result = PS_F.result()
jsave(Q + "/process-snapshot.json", {"observed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                                    "known": ps_result.returncode == 0,
                                    "reason": ps_result.stderr if ps_result.returncode else None})
if ps_result.returncode:
    log("PROCESS_SNAPSHOT unknown; preserving every worker and queue claim")
    raise SystemExit(0)  # Unknown ownership is never permission to reap or launch.
ps = ps_result.stdout
process_start_times = ps_result.start_times
for line in ps.splitlines():
    if "dispatchd.py" in line: continue
    m = pat_pb.search(line)
    if m: publishing.add(m.group(1)); continue
    m = pat_lj.search(line); f_ = line.split(None, 1)[0] if line.strip() else ""
    if m and f_.isdigit():
        pid = int(f_)
        job_leaders.setdefault(m.group(1), set()).add((pid, process_start_times.get(pid)))
    for p in (pat_wt, pat_pr, pat_ln):
        m = p.search(line)
        if m: alive.add(m.group(1))
worker_worktrees = any(len(rd(x).split()) >= 4 and os.path.isdir(rd(x).split()[2]) for x in glob.glob(R + "/*.base"))
if worker_worktrees:
    lo_result = _run(["lsof", "-nP", "-w", "-d", "cwd", "-Fn"], 20)
    if lo_result.returncode or not lo_result.stdout.strip():
        jsave(Q + "/process-snapshot.json", {"observed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                                            "known": False, "reason": "worker cwd inspection unavailable"})
        log("PROCESS_SNAPSHOT unknown cwd; preserving every worker and queue claim")
        raise SystemExit(0)
    for line in lo_result.stdout.splitlines():
        if line.startswith("n"):
            m = pat_wt.match(line[1:])
            if m: cwdjobs.add(m.group(1))
for j in cwdjobs:
    b = rd("%s/%s.base" % (R, j)).split()
    if len(b) >= 4: alive.add(j)
reaping = {os.path.basename(p)[:-8] for p in glob.glob(RUN + "/*.reaping")}
publish_processes = set(publishing)   # a publisher may remove .base before its final auto-merge call
_reconcile_only = desktop_update_interlock.held(H)
_receipt_owners = alive | publish_processes | cwdjobs | set(job_leaders)
if _reconcile_only:
    desktop_update_interlock.retire_completed_reaps(R, RUN, _receipt_owners, NOW, GRACE)
publishing = {j for j in publishing if os.path.exists("%s/%s.base" % (R, j))}
alive -= (reaping | publishing)   # publish.sh children run inside the worktree
for p in glob.glob(RUN + "/*.dispatched"):   # launch grace (fetch/worktree add before agent starts)
    j = os.path.basename(p)[:-11]
    if NOW - os.path.getmtime(p) < GRACE: alive.add(j)

# ---- RQ-JOB-MAX-RUNTIME-1: per-job max runtime. A live-but-wedged child (dead socket, hung model call) never writes
# .rc/.fin and is never an orphan, so its lane slot would leak forever. Past the limit: write .rc=124, emit
# `REAP TIMEOUT`, SIGTERM the launch wrapper's process group; if it survives 30 s, SIGKILL it on a later tick. The next
# tick then reaps it through the normal finish path (exit_code 124), so the queue can recut the job.
# Limit: slots.json <lane>.max_runtime_s, else top-level max_runtime_s, else ASHLR_JOB_MAX_RUNTIME_S, else 2 h.
# 0 disables; a nonzero value is clamped to >= 300 s. Start time is the launch receipt (.dispatched), else .line.
JOB_MAX_RUNTIME_S = 7200; JOB_MAX_RUNTIME_MIN_S = 300; JOB_KILL_GRACE_S = 30
def _max_runtime(lane):
    ls_ = slots.get(lane)
    for v in (ls_.get("max_runtime_s") if isinstance(ls_, dict) else None,
              slots.get("max_runtime_s"), os.environ.get("ASHLR_JOB_MAX_RUNTIME_S")):
        try: v = float(v)
        except (TypeError, ValueError): continue
        if v != v or v < 0: continue
        return 0 if v == 0 else max(JOB_MAX_RUNTIME_MIN_S, v)
    return JOB_MAX_RUNTIME_S
def _kill_leaders(leaders, sig, job, expected=None):
    signalled = []
    for pid, start_time in sorted(leaders, key=lambda identity: identity[0]):
        if not isinstance(start_time, str) or not start_time:
            ev("REAP TIMEOUT %s skip identity-mismatch" % job)
            continue
        if expected is not None and (pid, start_time) not in expected:
            ev("REAP TIMEOUT %s skip identity-mismatch" % job)
            continue
        try:
            if pid <= 1 or pid == os.getpid() or os.getpgid(pid) != pid or pid == os.getpgrp(): continue
            try: current_start = read_process_start_time(pid)
            except Exception: current_start = None
            if not current_start or current_start != start_time:
                ev("REAP TIMEOUT %s skip identity-mismatch" % job)
                continue
            # PID reuse can still occur in the sub-millisecond gap before killpg.
            os.killpg(pid, sig)
            signalled.append((pid, start_time))
        except OSError: pass
    return signalled

def _maxruntime_identity_alive(identity):
    pid, start_time = identity
    try:
        os.getpgid(pid)
    except ProcessLookupError:
        # The leader PID is gone, but its group may still hold workers; only
        # an empty group (non-signalling probe) counts as gone.
        return not _maxruntime_group_absent(pid)
    except OSError:
        return True
    try: current_start = read_process_start_time(pid)
    except Exception: current_start = None
    return not current_start or current_start == start_time

def _maxruntime_group_absent(pgid):
    """Non-signalling group-existence check: True only when no process
    remains in the group (signal 0 probes without delivering a signal)."""
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False

def _maxruntime_pid_absent(pid):
    """Affirmative absence: the pid is gone AND its process group is empty.
    An exited leader with surviving workers is not absent; a missed snapshot
    or failed start-time probe never counts as absence either."""
    try:
        os.getpgid(pid)
        return False
    except ProcessLookupError:
        pass
    except OSError:
        return False
    return _maxruntime_group_absent(pid)

def _maxruntime_identities(marker):
    identities = set()
    try:
        with open(marker) as f: lines = f.read().splitlines()
    except OSError: return identities
    for line in lines:
        if line == "KILL": continue
        try: row = json.loads(line)
        except (TypeError, ValueError): continue
        if not isinstance(row, dict): continue
        if row.get("pending") is True: continue
        pid, start_time = row.get("pid"), row.get("start")
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 and isinstance(start_time, str) and start_time:
            identities.add((pid, start_time))
    return identities
def _maxruntime_escalated(marker):
    try:
        with open(marker) as f: return "KILL" in {line.strip() for line in f}
    except OSError: return True
def _maxruntime_unresolved(j):
    """True while a timed-out job's watchdog escalation is unfinished: slot
    accounting and the reaper must treat the job as live until group absence
    is verified. Fails closed: an existing but unreadable marker is unresolved,
    never escalated."""
    mk = RUN + "/" + j + ".maxruntime"
    try:
        with open(mk) as f: escalated = "KILL" in {line.strip() for line in f}
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return not escalated
def _maxruntime_done_identities(marker):
    done = set()
    try:
        with open(marker) as f: lines = f.read().splitlines()
    except OSError: return done
    for line in lines:
        try: row = json.loads(line)
        except (TypeError, ValueError): continue
        if not isinstance(row, dict) or row.get("done") is not True: continue
        pid, start_time = row.get("pid"), row.get("start")
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 and isinstance(start_time, str) and start_time:
            done.add((pid, start_time))
    return done
def _maxruntime_killsent_identities(marker):
    """Identities already sent SIGKILL. Escalation must not re-signal them,
    and they stay unresolved until group absence is confirmed."""
    killsent = set()
    try:
        with open(marker) as f: lines = f.read().splitlines()
    except OSError: return killsent
    for line in lines:
        try: row = json.loads(line)
        except (TypeError, ValueError): continue
        if not isinstance(row, dict) or row.get("killsent") is not True: continue
        pid, start_time = row.get("pid"), row.get("start")
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1 and isinstance(start_time, str) and start_time:
            killsent.add((pid, start_time))
    return killsent

def _maxruntime_pending_identities(marker):
    """TERM candidates the first pass could not verify; a later non-pending
    row for the same identity -- or the same pid for an unknown-start
    candidate -- supersedes them."""
    pending, termed = set(), set()
    try:
        with open(marker) as f: lines = f.read().splitlines()
    except OSError: return pending
    for line in lines:
        if line == "KILL": continue
        try: row = json.loads(line)
        except (TypeError, ValueError): continue
        if not isinstance(row, dict): continue
        pid, start_time = row.get("pid"), row.get("start")
        if not (isinstance(pid, int) and not isinstance(pid, bool) and pid > 1):
            continue
        identity = (pid, start_time if isinstance(start_time, str) and start_time else None)
        if row.get("pending") is True: pending.add(identity)
        elif row.get("done") is not True: termed.add(identity)
    return {(pid, start) for pid, start in pending
            if not any(tpid == pid and (start is None or start == tstart) for tpid, tstart in termed)}

def _maxruntime_pending_identity_alive(identity, leaders):
    pid, start_time = identity
    if isinstance(start_time, str) and start_time:
        return _maxruntime_identity_alive(identity)
    # Unknown-start candidate: alive while its pid still leads the job; absent
    # only on affirmative proof (no process group), never on a failed probe.
    if any(leader_pid == pid for leader_pid, _ in leaders): return True
    return not _maxruntime_pid_absent(pid)
def _write_maxruntime_identities(marker, identities, pending=()):
    with open(marker, "w") as f:
        for pid, start_time in sorted(identities, key=lambda identity: identity[0]):
            f.write(json.dumps({"pid": pid, "start": start_time}, separators=(",", ":")) + "\n")
        for pid, start_time in sorted(pending, key=lambda identity: identity[0]):
            f.write(json.dumps({"pid": pid, "start": start_time, "pending": True}, separators=(",", ":")) + "\n")
def job_watchdog():
    jobs = set(job_leaders)
    jobs.update(os.path.basename(path)[:-len(".maxruntime")] for path in glob.glob(RUN + "/*.maxruntime"))
    for j in sorted(jobs):
        leaders = job_leaders.get(j, set())
        if not JID.match(j) or j in reaping or j in publishing: continue
        try:
            ln = rd(RUN + "/" + j + ".line").strip().split("\t")
            lane = ln[2].strip() if len(ln) > 2 else ""
            limit = _max_runtime(lane)
            if not limit: continue
            src = RUN + "/" + j + (".dispatched" if os.path.exists(RUN + "/" + j + ".dispatched") else ".line")
            age = NOW - os.path.getmtime(src)
            mk = RUN + "/" + j + ".maxruntime"
            if os.path.exists(mk):   # marker identities are the SIGTERM set; KILL marks completed escalation
                if not _maxruntime_escalated(mk):
                    # Candidates the first TERM could not verify stay pending
                    # in the marker; retry them each tick so a recovered
                    # identity is TERM'd and recorded before escalation ends.
                    pending_ids = sorted(_maxruntime_pending_identities(mk), key=lambda identity: (identity[0], identity[1] or ""))
                    retry_known = [identity for identity in pending_ids if isinstance(identity[1], str) and identity[1]]
                    retry_unknown = [identity for identity in pending_ids if identity[1] is None]
                    termed_now = _kill_leaders(retry_known, signal.SIGTERM, j) if retry_known else []
                    leader_pids = {pid for pid, _ in leaders}
                    if retry_unknown:
                        wanted = {pid for pid, _ in retry_unknown}
                        current = [identity for identity in leaders
                                   if identity[0] in wanted and isinstance(identity[1], str) and identity[1]]
                        termed_now += _kill_leaders(current, signal.SIGTERM, j)
                        gone_unknown = []
                        for pid, _start in retry_unknown:
                            if pid in leader_pids: continue
                            if _maxruntime_pid_absent(pid): gone_unknown.append(pid)
                        if gone_unknown:
                            with open(mk, "a") as f:
                                for pid in gone_unknown:
                                    f.write(json.dumps({"pid": pid, "start": None}, separators=(",", ":")) + "\n")
                    if termed_now:
                        with open(mk, "a") as f:
                            for pid, start_time in sorted(termed_now):
                                f.write(json.dumps({"pid": pid, "start": start_time}, separators=(",", ":")) + "\n")
                        ev("REAP TIMEOUT %s SIGTERM retry" % j)
                if not _maxruntime_escalated(mk) and NOW - os.path.getmtime(mk) >= JOB_KILL_GRACE_S:
                    expected = _maxruntime_identities(mk)
                    done = _maxruntime_done_identities(mk)
                    killsent = _maxruntime_killsent_identities(mk)
                    # SIGKILL delivery is asynchronous: a successful killpg only
                    # means the signal was sent, not that the group is gone.
                    # Record killsent (never done) so the unresolved check
                    # below keeps the slot until group absence is confirmed.
                    pending = [identity for identity in sorted(expected) if identity not in done and identity not in killsent]
                    signalled = _kill_leaders(leaders, signal.SIGKILL, j, expected=set(pending)) if pending else []
                    if signalled:
                        with open(mk, "a") as f:
                            for pid, start_time in signalled:
                                f.write(json.dumps({"pid": pid, "start": start_time, "killsent": True}, separators=(",", ":")) + "\n")
                        ev("REAP TIMEOUT %s SIGKILL" % j)
                    unresolved = [identity for identity in expected if identity not in done and _maxruntime_identity_alive(identity)]
                    unresolved += [identity for identity in _maxruntime_pending_identities(mk)
                                   if _maxruntime_pending_identity_alive(identity, leaders)]
                    if not unresolved:
                        with open(mk, "a") as f: f.write("KILL\n")
                        if not signalled:
                            ev("REAP TIMEOUT %s escalation-complete group-gone" % j)
                    else:
                        ev("REAP TIMEOUT %s identity-unknown retry" % j)
                continue
            if age < limit: continue
            if not os.path.exists(RUN + "/" + j + ".rc"):
                t = "%s/%s.rc.tmp.%d" % (RUN, j, os.getpid()); open(t, "w").write("124\n"); os.replace(t, RUN + "/" + j + ".rc")
            ev("REAP TIMEOUT %s lane=%s age=%ds limit=%ds" % (j, lane or "?", age, limit))
            term_identities = _kill_leaders(leaders, signal.SIGTERM, j)
            if term_identities:
                termed_set = set(term_identities)
                pending = [identity for identity in leaders if identity not in termed_set]
                _write_maxruntime_identities(mk, term_identities, pending)
            else:
                ev("REAP TIMEOUT %s identity-unknown retry" % j)
        except Exception as e: log("job_watchdog err %s %s" % (j, type(e).__name__))
if not desktop_update_interlock.held(H):
    job_watchdog()

keep = set(rd(Q + "/keep.txt").split())
def result(j):
    r = [l for l in rd("%s/%s.publish" % (R, j)).splitlines() if l.startswith("RESULT")]
    return r[-1] if r else None
def base(j):
    b = rd("%s/%s.base" % (R, j)).split()
    return b if len(b) >= 4 else None
def published_current_attempt(j):
    """Only a valid completion receipt for this launch releases its slot."""
    if not re.match(r"RESULT (PR https://[^\s/]+/\S+|EMPTY)(\s|$)", result(j) or ""): return False
    try:
        boundary = os.path.getmtime(R + "/" + j + ".base")
        dispatched = RUN + "/" + j + ".dispatched"
        if os.path.exists(dispatched): boundary = max(boundary, os.path.getmtime(dispatched))
        return os.path.getmtime(R + "/" + j + ".publish") >= boundary
    except OSError: return False   # an unreadable receipt is not terminal evidence

# ---- batching (RQ-QUEUE-BATCH-1, per-line since RQ-BATCH-SESSIONS-2): up to 10 related ready lines share one session,
# each with its own lease (<job>.batched, O_EXCL), worktree (batch-launch.sh) and PR (the normal per-job reap).
# queue/BATCH_OFF is the off switch; a missing bin/batch-launch.sh also keeps every line solo.
BS_CFG = batch_sessions.load_config(R + "/bin/batch-sessions.json")
BATCH_LAUNCH = R + "/bin/batch-launch.sh"
BATCHING = not os.path.exists(Q + "/BATCH_OFF") and os.path.isfile(BATCH_LAUNCH)
os.makedirs(Q + "/batches", exist_ok=True)
BATCH_TUNING_PATH = Q + "/batch-tuning.json"; batch_tuning = batcher.load_tuning(BATCH_TUNING_PATH)
_bstats = None
def batch_stats():   # throughput per lane and mode from jobs.jsonl, read once per tick and only when needed
    global _bstats
    if _bstats is None: _bstats = batcher.throughput(JOBS, NOW)
    return _bstats
def batch_attempts(j):
    try: return int(rd(RUN + "/" + j + ".batch-attempts", "0").strip() or 0)
    except ValueError: return batcher.MAX_ATTEMPTS
def batch_manifest(j):
    if not j.startswith(batcher.BATCH_PREFIX) or not JID.fullmatch(j): return None
    m = jload(Q + "/batches/" + j + ".json", None)
    return m if isinstance(m, dict) and m.get("schema") == batcher.SCHEMA and isinstance(m.get("members"), list) else None
# A lease whose bundle manifest is gone can never be reaped; free it so the line is not stuck (the line itself left
# ready.tsv at claim time, so the restocker re-adds it from router-queue.md).
for _lp in glob.glob(RUN + "/*.batched"):
    _m = os.path.basename(_lp)[:-8]; _owner = rd(_lp).strip()
    if JID.fullmatch(_m) and not (_owner.startswith(batcher.BATCH_PREFIX) and os.path.isfile(Q + "/batches/" + _owner + ".json")):
        try: os.remove(_lp); ev("LEASE_ORPHANED %s owner=%s released" % (_m, _owner or "?"))
        except FileNotFoundError: pass
def bundle_member_of(j):   # the live bundle leasing j, or None. Leased members are not sessions of their own yet.
    return batch_sessions.lease_owner(RUN, j) if os.path.exists(RUN + "/" + j + ".batched") else None

def _git(args, timeout=30):
    try: return _run(["git"] + args, timeout)
    except (OSError, subprocess.SubprocessError) as e: return subprocess.CompletedProcess(args, 1, "", type(e).__name__)
def retire_member_worktree(m, bid, repo):
    """Undo batch-launch.sh for one member that will not publish. Only a worktree the wrapper recorded for this
    bundle is touched. A clean one is removed; one with changes is detached and moved under wt/.bundle-failed so
    nothing is lost and the job path and branch are free for its solo retry. The branch is deleted only when it
    has no unpublished commits."""
    for x in (".prep-failed",):
        try: os.remove(RUN + "/" + m + x)
        except FileNotFoundError: pass
    if rd(RUN + "/" + m + ".bundle-wt").strip() != bid: return "untouched"
    wt = WTROOT + "/" + m; rp = H + "/Projects/ashlrai/" + repo; br = "codex-bridge/" + m; how = "gone"
    if os.path.isdir(wt):
        st = _git(["-C", wt, "status", "--porcelain", "--untracked-files=all"])
        if st.returncode: return "kept (status failed)"
        if not st.stdout.strip():
            if _git(["-C", rp, "worktree", "remove", wt]).returncode: return "kept (remove failed)"
            how = "removed"
        else:
            dest = WTROOT + "/.bundle-failed/" + m + "-" + str(int(NOW)); os.makedirs(WTROOT + "/.bundle-failed", exist_ok=True)
            if _git(["-C", rp, "worktree", "move", wt, dest]).returncode: return "kept (move failed)"
            _git(["-C", dest, "checkout", "-q", "--detach"]); how = "moved to " + dest
    ahead = _git(["-C", rp, "rev-list", "--count", br, "--not", "--remotes"])
    if ahead.returncode == 0 and ahead.stdout.strip() == "0": _git(["-C", rp, "branch", "-D", "-q", br])
    for x in (".bundle-wt",):
        try: os.remove(RUN + "/" + m + x)
        except FileNotFoundError: pass
    try: os.remove(R + "/" + m + ".base")
    except FileNotFoundError: pass
    return how
def requeue_member(x, bid, repo, into=None):   # the member's original ready line; its prompt may have been cleaned up since the claim
    why = retire_member_worktree(x["job"], bid, repo)
    if why.startswith("kept"):   # RQ-BATCH-SESSIONS-2: the line still goes back alone. A solo launch reuses the kept
        ev("BUNDLE_MEMBER_KEPT %s %s %s" % (bid, x["job"], why))   # worktree, so nothing in it is lost and the lease
    batch_sessions.release_lease(RUN, x["job"], bid)              # never outlives its bundle.
    if not isinstance(x.get("line"), str): return False
    pf = x["line"].split("\t")[4:5]
    if pf and not os.path.isfile(pf[0]) and os.path.realpath(pf[0]).startswith(Q + "/prompts/") and isinstance(x.get("prompt"), str):
        open(pf[0], "w").write(x["prompt"])
    (requeue if into is None else into).append(x["line"]); return True
def _members(m):
    return [x for x in m["members"] if isinstance(x, dict) and JID.fullmatch(str(x.get("job", "")))]
def _handled(m, j, job, outcome):
    """Record one member as finished in the manifest before the next one starts, so a reap that a maintenance
    deadline interrupts resumes where it stopped instead of requeueing (and duplicating) members it already handled."""
    m.setdefault("handled", {})[job] = outcome; jsave(Q + "/batches/" + j + ".json", m)
def release_batch(j, why, into=None, deferred=None):   # a bundle that never started: every member goes back as it was, attempt refunded
    m = batch_manifest(j)
    if not m or m.get("reaped"): return
    done = m.get("handled") if isinstance(m.get("handled"), dict) else {}
    for x in _members(m):
        if x["job"] in done: continue
        open(RUN + "/" + x["job"] + ".batch-attempts", "w").write(str(max(0, batch_attempts(x["job"]) - 1)))
        if deferred is None:
            requeue_member(x, j, m.get("repo", ""), into)
        else:
            lines = []
            requeue_member(x, j, m.get("repo", ""), lines)
            desktop_update_interlock.persist_requeue(deferred, lines)
        _handled(m, j, x["job"], "released")
    m.update(reaped=NOW, released=why); jsave(Q + "/batches/" + j + ".json", m)
    ev("BATCH_RELEASED %s %d tasks requeued (%s)" % (j, len(m["members"]), why))
def handoff_member(x, bid):
    """A done or skipped line becomes an ordinary finished job: its .base already exists, a .log pointing at the
    bundle marks it finished, and the next reap pass publishes it on its own (one PR per line)."""
    m = x["job"]
    open(RUN + "/" + m + ".bundled-in", "w").write(bid)
    if isinstance(x.get("line"), str): open(RUN + "/" + m + ".line", "w").write(x["line"] + "\n")   # repo and lane, as a solo claim
    with open(R + "/" + m + ".log", "a") as f: f.write("bundled in %s; session log: %s/%s.log\n" % (bid, R, bid))
    old = NOW - 600   # past the fresh-launch window, so the very next reap pass may publish it
    for p in (R + "/" + m + ".base", R + "/" + m + ".log"):
        try: os.utime(p, (old, old))
        except OSError: pass
    try: os.remove(RUN + "/" + m + ".bundle-wt")
    except FileNotFoundError: pass
    batch_sessions.release_lease(RUN, m, bid)
    bp = R + "/" + m + ".base"   # the candidate cache refreshes every 10 min; join it now so the line publishes promptly
    if bp not in _reap_candidates: _reap_candidates.append(bp); jsave(_reap_cache, _reap_candidates)
def member_prepared(job, bid):
    """batch-launch.sh gave this member its own worktree for this bundle. A .base alone is not proof: one left over
    from an earlier solo attempt survives when the wrapper refuses the member (path or branch already exists)."""
    return (rd(RUN + "/" + job + ".bundle-wt").strip() == bid and not os.path.exists(RUN + "/" + job + ".prep-failed")
            and os.path.isdir(WTROOT + "/" + job) and os.path.isfile(R + "/" + job + ".base"))
def reap_batch(j, wt, lane, wall_s):
    """Per-line outcomes from the session's BRIDGE_NOTES.md checklist. Done and skipped lines hand off to their own
    per-job publish; every other line releases only its lease and goes back to ready.tsv alone."""
    m = batch_manifest(j)
    if not m or m.get("reaped"): return None
    members = _members(m); repo = m.get("repo", "")
    notes = rd(wt + "/BRIDGE_NOTES.md")
    details = batcher.parse_details(notes, [x["job"] for x in members])
    outcomes = {job: detail["outcome"] for job, detail in details.items()}
    done = m.get("handled") if isinstance(m.get("handled"), dict) else {}
    retry = 0
    for x in members:
        if x["job"] in done:   # handled by an earlier, interrupted pass
            outcomes[x["job"]] = done[x["job"]]; continue
        o = outcomes[x["job"]]
        if o in ("done", "skipped") and not member_prepared(x["job"], j):
            o = outcomes[x["job"]] = "deferred"   # no worktree was prepared: nothing of its own to publish
            details[x["job"]] = {"outcome": o, "reason": "Member worktree was not prepared for this session."}
        metric({"event": "task_outcome", "job": x["job"], "batch": j, "lane": lane, "repo": repo, "outcome": o,
                "model": x.get("model"), "reason": details[x["job"]]["reason"]})
        if o in batcher.RETRY: retry += requeue_member(x, j, repo)
        else: handoff_member(x, j)
        m.setdefault("results", {})[x["job"]] = details[x["job"]]
        _handled(m, j, x["job"], o)
    old, new, why = batcher.tune(batch_tuning, lane, outcomes, wall_s, os.path.exists(RUN + "/" + j + ".timeout"), batch_stats(), NOW)
    batcher.save_json(BATCH_TUNING_PATH, batch_tuning)
    m.update(reaped=NOW, outcomes=outcomes); jsave(Q + "/batches/" + j + ".json", m)
    n = {o: sum(1 for v in outcomes.values() if v == o) for o in batcher.OUTCOMES}
    ev("BATCH_REAPED %s done=%d skipped=%d failed=%d deferred=%d unreported=%d requeued=%d size[%s] %d->%d (%s)" % (
        j, n["done"], n["skipped"], n["failed"], n["deferred"], n["unreported"], retry, lane, old, new, why))
    return len(members)
def retire_bundle_worktree(j, wt):
    """The bundle's own worktree only holds its checklist: keep the notes beside the manifest, then remove it.
    Anything else in it (an agent edited outside its lines) keeps it for a supervisor."""
    st = _git(["-C", wt, "status", "--porcelain", "--untracked-files=all"])
    left = [l for l in st.stdout.splitlines() if l.strip() and l[3:].strip() != "BRIDGE_NOTES.md"]
    if st.returncode or left:
        ev("KEPT %s bundle worktree has changes outside BRIDGE_NOTES.md" % j); return False
    try: open(Q + "/batches/" + j + ".notes.md", "w").write(rd(wt + "/BRIDGE_NOTES.md"))
    except OSError: pass
    rp = H + "/Projects/ashlrai/" + (batch_manifest(j) or {}).get("repo", "")
    if _git(["-C", rp, "worktree", "remove", "--force", wt]).returncode: ev("KEPT %s bundle worktree remove failed" % j); return False
    ahead = _git(["-C", rp, "rev-list", "--count", "codex-bridge/" + j, "--not", "--remotes"])
    if ahead.returncode == 0 and ahead.stdout.strip() == "0": _git(["-C", rp, "branch", "-D", "-q", "codex-bridge/" + j])
    try: os.remove(R + "/" + j + ".base")
    except FileNotFoundError: pass
    return True


# ---- per-job launch outcome (requeue PAUSED/HELD launches)
requeue = []; fork_seen = []; rl_seen = []
# RQ-QUEUERECOVERYQ8: bounded launch retries (launch_precheck.launch_failure); one ledger file, keyed per job.
from launch_precheck import (classify_launch_failure, classify_empty_failure, claude_recoveries, launch_hold, launch_failure, launch_ok,
                             park_key as _launch_key)
LAUNCH_RETRY_PATH = Q + "/launch-retries.json"
launch_state = jload(LAUNCH_RETRY_PATH, {})
if not isinstance(launch_state, dict): launch_state = {}
def launch_retry_key(job, pf):   # job + prompt only: a lane move or reroute must not reset the attempt count
    return _launch_key(job, rd(pf))
def launch_failed(j, ln, out, why_ev):
    """Classify, bound and receipt one failed solo launch. Requeues only while the budget lasts."""
    reason, retryable = classify_launch_failure(out, _rc(j))
    if not ln:   # no line to retry: nothing to bound, but the reason is still recorded
        metric({"event": "launch_failed", "job": j, "reason": reason, "action": "give_up", "attempt": 1}); return
    receipt = launch_failure(launch_state, j, launch_retry_key(j, ln.split("\t")[4] if ln.count("\t") > 3 else ""), NOW, reason, retryable)
    jsave(LAUNCH_RETRY_PATH, launch_state)
    metric(dict(receipt, event="launch_failed", lane=ln.split("\t")[2] if ln.count("\t") > 1 else None))
    if receipt["action"] == "retry":
        requeue.append(ln); ev("%s %s reason=%s attempt=%d/%d (requeued, retry in %ds)" % (
            why_ev, j, reason, receipt["attempt"], receipt["max_attempts"], max(0, receipt["retry_at"] - NOW)))
    else:
        ev("LAUNCH_GAVE_UP %s reason=%s class=%s attempts=%d (not requeued; see %s.launch)" % (
            j, reason, receipt["class"], receipt["attempt"], j))
# Lines a bundle reap requeued after ready.tsv was already written (the reap phase runs after launch), carried over
# when the lock was busy at the end of the previous tick.
_REQUEUE_PENDING = Q + "/requeue-pending.tsv"
_reconcile_only = _reconcile_only or desktop_update_interlock.held(H)
_update_deferred = Q + "/" + desktop_update_interlock.DEFERRED if _reconcile_only else None
if not _reconcile_only and os.path.exists(_REQUEUE_PENDING):
    requeue.extend(l for l in rd(_REQUEUE_PENDING).splitlines() if l.strip()); os.remove(_REQUEUE_PENDING)
for p in glob.glob(RUN + "/*.dispatched"):
    j = os.path.basename(p)[:-11]
    if j in alive or (_reconcile_only and j in _receipt_owners): continue
    out = rd("%s/%s.launch" % (R, j))
    requeue_start = len(requeue)
    if (ps_result.returncode and j.startswith("RQ-FIX-MAIN-") and _rc(j) is None and not result(j)
            and not re.search(r"^(PAUSED|HELD|SKIPPED):", out, re.M)):
        alive.add(j); continue   # unknown liveness during a long fetch, even before .base exists
    if "launched " in out:
        if launch_ok(launch_state, j): jsave(LAUNCH_RETRY_PATH, launch_state)
        os.remove(p); continue
    if re.search(r"^(PAUSED|HELD)", out, re.M):
        ln = rd(RUN + "/" + j + ".line").strip()
        if batch_manifest(j): release_batch(j, "launch held", deferred=_update_deferred)   # members go back alone; the bundle id never requeues
        elif ln: requeue.append(ln)
        ev("LAUNCH_DEFERRED %s %s (requeued)" % (j, out.split(":")[0].strip()))
    elif re.search(r"^SKIPPED: BRANCH_IN_WORKTREE", out, re.M):
        ev("LAUNCH_SKIPPED %s BRANCH_IN_WORKTREE (not a failure, not requeued; see %s.launch)" % (j, j))
        release_batch(j, "launch skipped", deferred=_update_deferred)
    elif not out.strip() and not base(j):
        ln = rd(RUN + "/" + j + ".line").strip()
        if batch_manifest(j): release_batch(j, "launch interrupted", deferred=_update_deferred); ev("LAUNCH_INTERRUPTED %s (requeued)" % j)
        else: launch_failed(j, ln, out, "LAUNCH_INTERRUPTED")
    else:
        ln = rd(RUN + "/" + j + ".line").strip()
        ev("LAUNCH_FAILED %s (see %s.launch)" % (j, j))
        if FORK_RX.search(out): fork_seen.append(NOW); ev("FORK_FAILED %s (concurrency backoff)" % j)
        if batch_manifest(j): release_batch(j, "launch failed", deferred=_update_deferred)
        else: launch_failed(j, ln, out, "LAUNCH_RETRY")
    metric(dict(event="launch_terminal", job=j, reason="launcher-exited"))
    if _update_deferred is not None:
        desktop_update_interlock.persist_requeue(_update_deferred, requeue[requeue_start:])
    os.remove(p)

if _reconcile_only:
    raise SystemExit(0)

# ---- (a) reap
running = {l: 0 for l in LANES}; kept = []; nreap = len(reaping); local_mid = 0
# A leftover .base is not evidence that an already merged attempt needs another
# publisher. A later launch starts a new attempt with the same job id.
_attempts = {}; _merged_urls = set()
_raw_rows = batcher.parse_rows(MD + "/jobs.jsonl")
JOBS_RAW.extend(_raw_rows); JOBS.extend(batcher.project_rows(_raw_rows))
for row in JOBS_RAW: update_launch_state(ACTIVE_LAUNCHES, row)
_JOBS_LIVE = True
for row in JOBS:
    if not isinstance(row, dict): continue
    event, job = row.get("event"), row.get("job")
    if row.get("outcome", row.get("status")) == "PUBLISHED":
        job = row.get("jobId", row.get("job", row.get("id")))
    if event == "outcome" and str(row.get("state", row.get("outcome", ""))).upper() == "MERGED":
        if isinstance(row.get("url"), str) and row["url"]: _merged_urls.add(row["url"].rstrip("/"))
    if not isinstance(job, str): continue
    if event == "launch": _attempts[job] = {"finished": False, "merged": False, "urls": set()}
    attempt = _attempts.setdefault(job, {"finished": False, "merged": False, "urls": set()})
    if event == "finish": attempt["finished"] = True
    url = row.get("url") if event == "publish" else None
    if row.get("outcome", row.get("status")) == "PUBLISHED": url = row.get("prUrl", row.get("pr"))
    if isinstance(url, str) and url: attempt["urls"].add(url.rstrip("/"))
    # URL-bearing outcomes may arrive after a later launch; match the PR, not
    # the job id, so reconciliation cannot complete the wrong attempt.
    if event == "outcome" and str(row.get("state", row.get("outcome", ""))).upper() == "MERGED" and not row.get("url"):
        attempt["merged"] = True
# A new marker covers the spawn-to-ps race. Old orphan markers still protect
# their own job, but must not stop every other publisher forever.
def _reap_starting(j):
    try: return NOW - os.path.getmtime(RUN + "/" + j + ".reaping") < GRACE
    except FileNotFoundError: return False   # the publisher completed after the process snapshot
publish_busy = bool(publish_processes) or any(_reap_starting(j) for j in reaping) or bool(reaping and ps_result.returncode)
def _is_local_mid(j): return (rd(RUN + "/" + j + ".line").split("\t") + ["", "", "", ""])[3].strip() == "mid"
# PUBLISH_DRIP (Masbot 22:30 Oct 26): pace pushes after the Actions stall; LAND/FIXUP first, <=10 per 5 min, none while queued runs >= 150
DRIP = os.path.exists(R + "/PUBLISH_DRIP"); DRIPLOG = RUN + "/publish-drip.tsv"; drip_budget = 10**6
if DRIP:
    try: dq = int((rd(R + "/PUBLISH_DRIP").split() or ["0"])[0])
    except Exception: dq = 0
    try: drecent = [float(x) for x in rd(DRIPLOG).split() if NOW - float(x) < 300]
    except Exception: drecent = []
    drip_budget = 0 if dq >= 150 else max(0, 10 - len(drecent))
PUBLISH_REPO_ORDER = {r: i for i, r in enumerate(("phantom", "phantom-secrets", "locus", "lexicon", "ashlr-md", "ashlr-stack", "ashlr-plugin"))}
PRIORITY_QUEUE = rd(Q + "/router-queue.md"); _sizes = {}
def _bucket(j):
    return (0 if j.startswith("RQ-FIX-MAIN-") else 1 if j.startswith("RQ-REL-") else
            2 if j.startswith("RQ-DESK-") else 3 if _kind(j, ("LAND", "FIXUP", "RECUT")) else 4)
def _job_repo(j):
    f = rd(RUN + "/" + j + ".line").strip().split("\t")
    b = base(j)
    return f[1] if len(f) >= 2 and f[1] else b[1] if b else ""
def _size_hint(j, prompt=None):
    key = (j, prompt)
    if key not in _sizes:
        # Only the task envelope supplies size, never a number mentioned in task prose.
        envelope = re.escape(j) + r"(?: r\d+)? \(([^)\n]*)\):"
        m = re.search(r"(?m)^- [A-Z][A-Z-]* (?:[A-Za-z0-9._:@/-]+ )*?" + envelope, PRIORITY_QUEUE)
        if not m:
            # Saved .line paths are metadata, so keep reads inside the prompt directory.
            if not prompt or not os.path.realpath(prompt).startswith(Q + "/prompts/"):
                prompt = Q + "/prompts/" + j + ".md"
            m = re.search(r"(?m)^" + envelope, rd(prompt) or rd(R + "/" + j + ".prompt"))
        hint = re.search(r"(?:^|[,;\s])size<=([0-9]+)(?=[,;\s]|$)", m.group(1)) if m else None
        try: _sizes[key] = int(hint.group(1)) if hint else math.inf
        except ValueError: _sizes[key] = math.inf
    return _sizes[key]
def _prio(bp):
    j = os.path.basename(bp)[:-5]
    f = rd(RUN + "/" + j + ".line").strip().split("\t")
    return (_bucket(j), PUBLISH_REPO_ORDER.get(_job_repo(j), len(PUBLISH_REPO_ORDER) + 2),
            _size_hint(j, f[4] if len(f) >= 5 else None), bp)

# A launch can still be fetching before its .base exists. Include the grace set,
# but release the repo as soon as the worker has an explicit terminal outcome.
fix_main_repos = {_job_repo(j) for j in alive if j.startswith("RQ-FIX-MAIN-")
                  and _rc(j) is None and not result(j)}
def drain_target(j, repo):
    # Only the refix producer's exact ID identifies a PR; other DRAIN jobs
    # must remain independent, including repos whose names contain hyphens.
    m = re.fullmatch(r"RQ-DRAIN-" + re.escape(repo) + r"-([1-9][0-9]*)-[0-9a-fA-F]{7}", j.removesuffix('-CR1')) if repo else None
    return (repo, m.group(1)) if m else None
drain_targets = {drain_target(j, _job_repo(j)) for j in alive if _rc(j) is None and not result(j)} - {None}
LANDONLY_PREFIXES = ("RQ-DESK-",)   # fixed strings in code; never read from the file
def _landonly_ids():   # exact tokens only (whitespace-split, as before); tokens that are not valid job ids are ignored
    return {t for t in rd(R + "/PUBLISH_LANDONLY").split() if JID.match(t)}
def _landonly_ok(j): return j in _landonly_ids() or j.startswith(LANDONLY_PREFIXES)
VERIFY_PR = re.compile(r"(?:RQ-)?VERIFY-PR(?:[-_]?([0-9]+)(?:[-_.][A-Za-z0-9._-]+)?)?")
_reported = {(r.get("job"), r.get("report_source")) for r in JOBS_RAW
             if r.get("event") == "report" and r.get("state") == "REPORTED"
             and isinstance(r.get("job"), str) and r.get("report_source") in ("queue", "worktree")}
_report_pr_states = None

def report_verification(job, repo, target, source):
    """Record observed PR state without invoking the maintainer App check or a publisher."""
    global _report_pr_states
    if (job, source) in _reported: return
    if _report_pr_states is None: _, _report_pr_states = admission_history(JOBS, NOW)
    number = target.group(1)
    if number and (len(number) > 10 or number.startswith("0")): number = None
    repo = repo.removeprefix("ashlrai/")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", repo): repo = None
    url = f"https://github.com/ashlrai/{repo}/pull/{number}" if repo and number else None
    metric(dict(event="report", state="REPORTED", job=job, repo=repo, report_source=source,
                pr_number=int(number) if number else None, pr_state=_report_pr_states.get(url, "unknown")))
    _reported.add((job, source))
    ev(f"REPORTED {job} [VERIFY-PR {source}]")

tick_phase("worktree_account", 5)
for bp in glob.glob(R + "/*.base"):
    j = os.path.basename(bp)[:-5]; b = base(j)
    if not b or not JID.match(j): continue
    wt, pool = b[2], b[3]
    if bundle_member_of(j): continue   # a leased bundle line: its bundle session holds the lane slot
    # Completion wins over launch grace, lingering processes and fresh artifacts —
    # but not over an unfinished watchdog escalation: a current-attempt receipt
    # keeps the slot until group absence is verified (KILL), like any live job.
    # Keep the worktree/receipts for the existing publisher and reconciliation.
    if published_current_attempt(j) and not _maxruntime_unresolved(j): continue
    if j in alive or _maxruntime_unresolved(j):
        if pool in running or _profile_floors is not None: running[pool] = running.get(pool, 0) + 1
        if pool == "codex-local" and _is_local_mid(j): local_mid += 1
        continue
    if not os.path.isdir(wt) or j in reaping or j in publishing: continue
    attempt = _attempts.get(j, {})
    if attempt.get("merged") or attempt.get("urls", set()) & _merged_urls: continue
    try: recent = max(os.path.getmtime(bp), os.path.getmtime("%s/%s.log" % (R, j)) if os.path.exists("%s/%s.log" % (R, j)) else 0)
    except Exception: recent = NOW
    if NOW - recent < 180 or not os.path.exists("%s/%s.log" % (R, j)):   # no completion evidence: retain cloud jobs without a local log
        if j.startswith("RQ-FIX-MAIN-") and _rc(j) is None and not result(j): fix_main_repos.add(_job_repo(j))
        if _rc(j) is None and not result(j):
            target = drain_target(j, _job_repo(j))
            if target: drain_targets.add(target)
        if pool in running or _profile_floors is not None: running[pool] = running.get(pool, 0) + 1
        if pool == "codex-local" and _is_local_mid(j): local_mid += 1
        continue

# RQ-DISPATCHD-POSTRUN-PR-1: a lane whose sandbox cannot read the gh config (EPERM) can commit locally and finish
# RESULT EMPTY with no PR. This step runs outside the sandbox: commits not on origin/master plus a finished-empty
# publish -> one detached postrun_pr.py child (PR lookup, then the unchanged publish.sh). The marker makes it once per job.
def postrun_pr_start(j, wt, b, res):
    mk = RUN + "/" + j + ".postrun"
    if not postrun_pr.eligible(res) or os.path.exists(R + "/" + postrun_pr.OFF_SWITCH): return False
    try:
        n = int(open(mk).read() or 0) if os.path.exists(mk) else 0
        if n and NOW - os.path.getmtime(mk) < postrun_pr.PUBLISH_TIMEOUT_S + 120 and not os.path.exists(RUN + "/" + j + ".postrun.json"): return True   # child still in flight
        if n >= postrun_pr.MAX_ATTEMPTS or os.path.exists(RUN + "/" + j + ".postrun.json"): return False
        if not ab_contained(wt) or not ab_gs_ok(): return False
        try: ahead = int(ab_git(wt, "rev-list", "--count", "HEAD", "^origin/master").strip() or 0)
        except Exception: ahead = int(ab_git(wt, "rev-list", "--count", b[0] + "..HEAD").strip() or 0)   # no origin ref in this tree
        if ahead <= 0: return False
        with open(mk, "w") as f: f.write(str(n + 1))
        spawn([sys.executable, "-I", "-B", R + "/bin/postrun_pr.py", j], stdin=subprocess.DEVNULL, start_new_session=True,
              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ev("POSTRUN_PR start %s ahead=%d attempt=%d" % (j, ahead, n + 1)); return True
    except Exception as e:
        log("postrun_pr err %s %s" % (j, type(e).__name__)); return False

def reap_worktrees():
    global nreap, publish_busy, drip_budget
    for bp in _reap_candidates:
        if desktop_update_interlock.held(H): return
        j = os.path.basename(bp)[:-5]; b = base(j)
        if not b or not JID.match(j): continue
        wt, pool = b[2], b[3]
        if j in alive or _maxruntime_unresolved(j) or bundle_member_of(j):
            continue
        if not os.path.isdir(wt) or j in reaping or j in publishing: continue
        attempt = _attempts.get(j, {})
        if attempt.get("merged") or attempt.get("urls", set()) & _merged_urls: continue
        try: recent = max(os.path.getmtime(bp), os.path.getmtime("%s/%s.log" % (R, j)) if os.path.exists("%s/%s.log" % (R, j)) else 0)
        except Exception: recent = NOW
        # A RESULT PR/EMPTY publish record means done even with no local log (Devin cloud jobs never have one); mirrors src/core/fleet/job-state.ts.
        published = published_current_attempt(j)
        if NOW - recent < 180 or (not os.path.exists("%s/%s.log" % (R, j)) and not published):   # fresh launch by anyone (routine or us): not finished
            if j.startswith("RQ-FIX-MAIN-") and _rc(j) is None and not result(j): fix_main_repos.add(_job_repo(j))
            if _rc(j) is None and not result(j):
                target = drain_target(j, _job_repo(j))
                if target: drain_targets.add(target)
            continue
        verification = VERIFY_PR.fullmatch(j)
        if verification:
            report_verification(j, b[1], verification, "worktree")
            kept.append(j)
            continue
        if work_market.FRESHNESS_JOB.fullmatch(j) and (_rc(j) == 0 or published):
            if os.path.realpath(wt) == os.path.join(os.path.realpath(WTROOT), j):
                repo = work_market.repo_key(b[1])
                finding = work_market.freshness_finding(j, repo, wt, NOW)
                if finding:
                    kind, record = finding
                    freshness = work_market.read_repo_freshness(Q)
                    if not isinstance(freshness.get(repo), dict): freshness[repo] = {}
                    previous = freshness[repo].get(kind)
                    if not isinstance(previous, dict) or type(previous.get("period")) is not int or previous["period"] < record["period"]:
                        freshness[repo][kind] = record
                        try: jsave(Q + "/repo-freshness.json", {"schema": "repo-freshness.v1", "repos": freshness})
                        except OSError: log("repo freshness snapshot unavailable")
        if batch_manifest(j):   # a bundle publishes nothing itself; its lines publish on their own next pass
            if over_budget() or os.path.exists(RUN + "/" + j + ".keptlogged"): continue
            try:
                lp = "%s/%s.log" % (R, j); tl = logtail(lp, 20000); usage = job_usage(pool, wt, lp, tl)
                wall_s = int(os.path.getmtime(lp) - os.path.getmtime(bp)) if os.path.exists(lp) else None
                bsize = reap_batch(j, wt, pool, wall_s)
                if bsize is not None and not os.path.exists(RUN + "/" + j + ".timeout"):
                    metric({"event": "finish", "job": j, "lane": pool, "wall_s": wall_s, "batch_size": bsize,
                            "exit_code": _rc(j), **usage, "cost": None})
            except Exception as e: log("batch reap err %s %s" % (j, type(e).__name__))
            if not retire_bundle_worktree(j, wt): open(RUN + "/" + j + ".keptlogged", "w").close()
            log("REAP %s (%s) bundle" % (j, pool)); continue
        res = result(j)
        if (j not in keep and res == postrun_pr.FORK_ABORT and not publish_busy
                and not os.path.exists(R + "/PUBLISH_HOLD") and not os.path.exists(R + "/PUBLISH_LANDONLY")
                and not over_budget() and not _ph_drip_hold(j) and (not DRIP or drip_budget > 0)
                and postrun_pr_start(j, wt, b, res)):
            publish_busy = True
            if DRIP:
                drip_budget -= 1; open(DRIPLOG, "a").write("%f\n" % NOW)
        if j in keep or (res and not res.startswith(("RESULT PR", "RESULT EMPTY"))):
            kept.append(j)
            mk = RUN + "/" + j + ".keptlogged"
            if not os.path.exists(mk):
                open(mk, "w").close()
                ev(("PUBLISH_ABORT_SECRET_SHAPE %s worktree kept for supervisor" if res and "PUBLISH-ABORT" in res
                    else "KEPT %s worktree kept for supervisor") % j)
            continue
        if os.path.exists(R + "/PUBLISH_HOLD"): continue   # Actions backlog: keep finished worktrees local, publish later
        if os.path.exists(R + "/PUBLISH_LANDONLY") and _bucket(j) > 3 and not _landonly_ok(j) and not os.path.exists(R + "/g1-pass/" + j + ".pass"): continue   # merge-rate first; only priority buckets, G1-passed and listed jobs publish
        # reap-one.sh owns publish.sh and must wait through auto-merge enablement.
        # Wait for its complete handoff before starting the next publisher;
        # concurrent children can reorder merge-queue entry regardless of spawn order.
        if publish_busy: continue
        if over_budget(): continue   # RQ-TICK-BUDGET: later reaps wait one tick
        if _ph_drip_hold(j):
            mk = RUN + "/" + j + ".phdrip"
            if not os.path.exists(mk): open(mk, "w").close(); ev("PHANTOM_DRIP hold %s open_prs=%s" % (j, _ph_open_prs()))
            continue
        if DRIP:
            if drip_budget <= 0: continue
            drip_budget -= 1; open(DRIPLOG, "a").write("%f\n" % NOW)
        try:
            lp = "%s/%s.log" % (R, j); tl = logtail(lp, 20000)
            usage = job_usage(pool, wt, lp, tl)
            nf, diff_lines, empty = job_diff_metrics(wt, b[0])
            wall_s = int(os.path.getmtime(lp) - os.path.getmtime(bp)) if os.path.exists(lp) else None
            if not attempt.get("finished") and not os.path.exists(RUN + "/" + j + ".timeout"):
                perr = next((c for c, rx in CLS if any(rx.search(t) for t in errlines(tl.splitlines()[-30:]))), None)
                metric({"event": "finish", "job": j, "lane": pool, "wall_s": wall_s,
                    "bundle": rd(RUN + "/" + j + ".bundled-in").strip() or None,
                    "exit_code": _rc(j), **usage, "cost": None,
                    "diff_files": nf, "diff_lines": diff_lines, "empty": empty,
                    "empty_class": classify_empty(empty, _rc(j), perr),
                    "failure_reason": classify_empty_failure(empty, _rc(j), perr, tl),
                    "failure_class": devin_failure(_rc(j), empty, tl) if pool == "devin" else None,
                    "pool_error": perr})
        except Exception as e: log("metric finish err %s %s" % (j, type(e).__name__))
        if postrun_pr_start(j, wt, b, res): publish_busy = True; continue   # the child runs publish.sh; reap-one.sh follows on a later tick
        os.mkdir(RUN + "/" + j + ".reaping"); nreap += 1; publish_busy = True
        spawn(["/bin/bash", R + "/bin/reap-one.sh", j], stdin=subprocess.DEVNULL,
                         stdout=open(RUN + "/" + j + ".reap.log", "a"), stderr=subprocess.STDOUT, start_new_session=True)
        log("REAP %s (%s)" % (j, pool))


tick_phase("admission", 10)
# ---- admission gate. Fixture signal overrides require the LOADGATE_TEST marker.
def _install_holder():   # the install-gate.py wrapper writes its holder JSON into queue/install.lock; a dead pid is no holder
    try:
        h = json.loads(rd(Q + "/install.lock") or "null")
        if isinstance(h, dict) and isinstance(h.get("pid"), int) and h["pid"] > 0: os.kill(h["pid"], 0); return h
    except PermissionError: return h   # exists, owned by another user
    except Exception: pass
    return None
def admission_gate():
    # queue/LOADGATE_OFF no longer waives anything: it is reported (off_switch_ignored) so an operator sees it is inert.
    g = {"tripped": False, "reasons": [], "warnings": [], "disabled": False, "off_switch_ignored": os.path.exists(Q + "/LOADGATE_OFF")}
    test = os.path.exists(R + "/LOADGATE_TEST")
    try: ncpu = int(os.environ["LOADGATE_NCPU"]) if test and os.environ.get("LOADGATE_NCPU") else (os.cpu_count() or 1)
    except ValueError: ncpu = os.cpu_count() or 1
    try: load1 = float(os.environ["LOADGATE_LOADAVG"]) if test and os.environ.get("LOADGATE_LOADAVG") else os.getloadavg()[0]
    except (ValueError, OSError): load1 = float("inf")   # unreadable load: reduce claims
    try:
        _l5, _l15 = ((float(os.environ.get("LOADGATE_LOAD5", load1)), load1) if test and "LOADGATE_LOADAVG" in os.environ else os.getloadavg()[1:])
    except (ValueError, OSError): _l5 = _l15 = None
    procs = sum(1 for l in ps.splitlines() if l.strip())
    wts = sum(1 for bp in glob.glob(R + "/*.base") if os.path.basename(bp)[:-5] in alive and (lambda b: bool(b) and os.path.isdir(b[2]))(base(os.path.basename(bp)[:-5])))
    age, last_tick, why = TICK_AGE_F.result()
    pressure = None
    try:
        pressure = int(os.environ["LOADGATE_PRESSURE"]) if test and "LOADGATE_PRESSURE" in os.environ else int(
            _run(["sysctl", "-n", "kern.memorystatus_vm_pressure_level"], 5).stdout.strip())
    except (ValueError, OSError, subprocess.SubprocessError): pass
    swap_gb = swap
    if test and "LOADGATE_SWAP_GB" in os.environ:
        try: swap_gb = float(os.environ["LOADGATE_SWAP_GB"])
        except ValueError: swap_gb = None
    samples = jload(Q + "/admission.json", {}).get("swap_samples", [])
    if not isinstance(samples, list): samples = []
    samples = [v for v in samples if isinstance(v, list) and len(v) == 2 and
               all(isinstance(x, (int, float)) for x in v) and NOW - GATE_SWAP_WINDOW_S <= v[0] <= NOW]
    growth = max(0, swap_gb - min(v[1] for v in samples)) if samples and swap_gb is not None else 0
    if swap_gb is not None: samples.append([NOW, swap_gb])
    load_max = GATE_LOAD_PER_CPU * ncpu
    wts_max = int(max(GATE_WORKTREES_MAX, GATE_WORKTREES_PER_CPU * ncpu))
    if load1 > load_max: g["reasons"].append("loadavg %.1f > %.1f (%g x ncpu)" % (load1, load_max, GATE_LOAD_PER_CPU))
    if g["off_switch_ignored"]: g["warnings"].append("LOADGATE_OFF present and ignored")
    if procs > GATE_PROCS_MAX: g["warnings"].append("procs %d > %d" % (procs, GATE_PROCS_MAX))
    if pressure is None: g["warnings"].append("memory_pressure_unavailable")
    elif pressure >= GATE_PRESSURE_MIN: g["reasons"].append("memory_pressure %d >= %g" % (pressure, GATE_PRESSURE_MIN))
    if swap_gb is None: g["warnings"].append("swap_unavailable")
    if growth > GATE_SWAP_GROWTH_GB: g["reasons"].append("swap_growth %gGB > %gGB" % (growth, GATE_SWAP_GROWTH_GB))
    if disk_hard_stop: g["reasons"].append("disk_free %gGB < %gGB" % (disk_free_gb, DISK_HARD_STOP_GB))
    g.update(memory_pressure=pressure, pressure_min=GATE_PRESSURE_MIN, swap_gb=swap_gb, swap_growth_gb=growth,
             swap_growth_max_gb=GATE_SWAP_GROWTH_GB, swap_window_s=GATE_SWAP_WINDOW_S, swap_samples=samples,
             disk_free_gb=disk_free_gb, disk_hard_stop_gb=DISK_HARD_STOP_GB, claim_limit=MAX_LAUNCH_PER_TICK,
             procs_max=GATE_PROCS_MAX, worktrees_max=wts_max, tick_max_s=GATE_TICK_MAX_S)
    if wts > wts_max: g["warnings"].append("worktrees %d > %d" % (wts, wts_max))
    if age is None: g["warnings"].append("daemon_status_unavailable (%s)" % why)
    elif age > GATE_TICK_MAX_S: g["warnings"].append("daemon_tick_stale %ds > %ds (Phantom daemon last tick: %s)" % (age, GATE_TICK_MAX_S, last_tick))
    g.update(load5=_l5, load15=_l15)
    g.update(load1=load1, ncpu=ncpu, load_max=load_max, procs=procs, worktrees=wts, daemon_tick_age_s=None if age is None else int(age), daemon_last_tick_at=last_tick)
    g["tripped"] = bool(g["reasons"])
    return g
GATE = admission_gate()

def observe_typed_route(gate, lane_slots, lane_running, ready_lines):
    """One bounded advisory sample per tick. Output has no path into launch state."""
    import tempfile
    row = next((line.split("\t") for line in ready_lines
                if len(line.split("\t")) >= 4 and line.split("\t")[3] in TIERS), None)
    if row is None: return
    request = {"task_class": "other", "repo": row[1], "tier_hint": row[3], "lane_candidates": LANES,
               "quota_state": {lane: "exhausted" if lane_slots[lane].get("held") or lane in hold else "available" for lane in LANES},
               "machine_state": {"admit": not (gate["tripped"] or pause), "running_by_lane": dict(lane_running)}}
    # The sampled row's job id is the shadow chain's outcome join key:
    # route.shadow-request.v1 keeps the request verbatim, the sync's
    # route.shadow.v1 records inherit request.job, and every downstream
    # fold (buildShadowPolicyReport's outcome join, the router-tune
    # cohort shadow block, the shadow backlogs) resolves records by job
    # id against readRouterOutcomes. Without it each production record
    # is job:null — structurally unjoinable, the starvation
    # route-shadow-starvation-backlog reports. Parked rows name no
    # running job and an id outside the request schema's alphabet would
    # fail the whole decide call, so both stay out; the same alphabet
    # safe_id applies to the decision fields below. The row's declared
    # work_class (spec column) groups outcomes the way the market's own
    # route_decision rows record it; absent or off-vocabulary values
    # leave the tier-derived default.
    if (not row[0].startswith("PARKED-") and not row[2].startswith("PARKED-")
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", row[0])):
        request["job"] = row[0]
    if len(row) > 5:
        try:
            spec = json.loads(row[5])
        except Exception:
            spec = None
        if isinstance(spec, dict) and spec.get("work_class") in ("bulk", "standard", "judgment"):
            request["work_class"] = spec["work_class"]
    record = {"schema": "route.explain.v1", "event": "route.explain", "ts": NOW, "advisory": True}
    try:
        # Existing CLI owns schema checks, loopback-only transport, Jev budget and fallback.
        # No shell interpolation, prompt text, credentials, queue writes or target mutations.
        with tempfile.TemporaryFile(mode="w+") as source:
            json.dump(request, source); source.seek(0)
            result = _run([H + "/.local/bin/phm", "route", "decide", "--input", "-", "--root", R, "--json"],
                          0.9, stdin=source)
        if result.returncode != 0 or len(result.stdout) > 8192: raise ValueError("unavailable")
        decision = json.loads(result.stdout)
        if not isinstance(decision, dict) or decision.get("schema") != "route.decision.v1" or decision.get("advisory") is not True:
            raise ValueError("invalid decision")
        # Allowlist the typed vocabulary before persisting anything from a subprocess.
        safe_id = lambda v: v is None or isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", v)
        reasons = {"local-fast", "jev", "local-strong", "schema-invalid", "schema-retry", "backend-unavailable", "deadline",
                   "deterministic-fallback", "admission-blocked", "no-candidates", "single-candidate", "adequate-tier"}
        if (not all(safe_id(decision.get(k)) for k in ("lane", "model"))
                or decision.get("effort") not in (None, "low", "medium", "high", "xhigh", "max")
                or decision.get("speed_tier") not in (None, "everyday", "workhorse", "premium")
                or not isinstance(decision.get("reason_codes"), list) or not 1 <= len(decision["reason_codes"]) <= 16
                or any(not isinstance(v, str) or v not in reasons for v in decision["reason_codes"])):
            raise ValueError("invalid decision")
        fields = [decision.get(k) for k in ("lane", "model", "effort", "speed_tier")]
        if not (all(v is None for v in fields) or all(v is not None for v in fields)):
            raise ValueError("incomplete decision")
        record["decision"] = {k: decision[k] for k in ("lane", "model", "effort", "speed_tier", "reason_codes")}
        for key in ("duration_ms", "attempts", "candidate_count"):
            value = decision.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 1000000: record[key] = value
        record["status"] = "observed"
    except Exception:
        record["status"] = "unavailable"
    try:
        with open(MD + "/route.explain.jsonl", "a") as audit: audit.write(json.dumps(record) + "\n")
    except OSError: pass  # Observation can never hold admission or launching.

# An explicit nonnegative override fixes the cap; malformed values fall back to the load-aware default.
try: LOCAL_MID_CAP = max(0, int(os.environ["LOCAL_MID_CAP"])) if "LOCAL_MID_CAP" in os.environ else None
except ValueError: LOCAL_MID_CAP = None
if LOCAL_MID_CAP is None: LOCAL_MID_CAP = 1 if GATE["tripped"] else (4 if GATE["load1"] < GATE["ncpu"] else 2)
def lane_target_sum():   # held lanes launch nothing so they add nothing
    return sum(tgt(l) for l in LANES if not (slots[l].get("held") or l in hold))
def global_cap():   # min(sum of unheld lane targets, adaptive cap, operator hard_cap)
    return max(0, min([lane_target_sum(), CONC["cap"]] + ([slots["hard_cap"]] if "hard_cap" in slots else [])))

# ---- (c) adapt
def ratelimited(lane, since):
    for bp in glob.glob(R + "/*.base"):
        j = os.path.basename(bp)[:-5]; b = base(j)
        if not b or b[3] != lane: continue
        lp = "%s/%s.log" % (R, j)
        try:
            if os.path.getmtime(lp) <= max(since, NOW - 1800): continue
            with open(lp, "rb") as f:
                f.seek(0, 2); n = f.tell(); f.seek(max(0, n - 6000))
                tail = errlines(f.read().decode("utf-8", "replace").splitlines()[-30:])
            for c, rx in CLS:
                if any(rx.search(t) for t in tail):
                    mk = RUN + "/" + j + "." + c + ".seen"
                    if os.path.exists(mk): continue
                    open(mk, "w").close(); return (j, c)
        except Exception: pass
    return None

# ---- precheck: returns (code, reason) to skip, None to launch. Timeout/error/usage -> launch.
PC_MAX = 8
from launch_precheck import (precheck as shared_precheck, dupcheck as shared_dupcheck, add_check_line, DUPCHECK_CODE, park_key, parked, park,
                             attempt_identity, empty_reason, empty_retry_blocks, read_attempts, with_prompt)
PARK_PATH = Q + "/precheck-parked.json"
park_state = jload(PARK_PATH, {})
if not isinstance(park_state, dict): park_state = {}

def precheck(j, repo, pf):
    return shared_precheck(j, repo, rd(pf), H, R, _run)

def dupcheck_gate(j, repo, pf):
    return shared_dupcheck(j, repo, pf, H, R, _run)

def market_metric(decision):
    # Separate event stream keeps existing lifecycle consumers compatible.
    row = dict(decision, ts=NOW)
    fd = os.open(MD + "/work-market.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as stream: stream.write(json.dumps(row, separators=(",", ":")) + "\n")

# Route proposals arrive as ready.tsv pool changes; receipts outlive queue removal.
def route_decision(record, proposed, now, hard_down=False, launched=False):
    if record is None:
        return {"pool": proposed, "decided_at": now, "moves": [], "launched": launched}, None
    record = dict(record)
    record["launched"] = record.get("launched", False) or launched
    record["moves"] = [t for t in record["moves"] if t > now - 21600]
    if proposed == record["pool"]: return record, None
    reason = ("launched" if record["launched"] else "move_cap" if len(record["moves"]) >= 2
              else "minimum_residency" if now - record["decided_at"] < 3600 and not hard_down else None)
    if reason: return record, reason
    record.update(pool=proposed, decided_at=now, moves=record["moves"] + [now])
    return record, None

# Only included subscription pools may use this projection; metered pools never boost.
def waste_risk(projection, lane):
    if lane not in ("claude", "codex-personal"): return None
    if not isinstance(projection, dict) or projection.get("known") is not True or projection.get("stale") is not False: return None
    risk = projection.get("waste_risk")
    return risk if risk in ("medium", "high") else None

class TierUpgrade(TypedDict):
    job: str
    lane: str
    from_tier: str
    to_tier: str
    reason: str

def pace_behind(projection):
    if (not isinstance(projection, dict) or projection.get("known") is not True
            or projection.get("stale") is not False or type(projection.get("behind")) is not bool): return None
    return projection["behind"]

def waste_boost(projection, lane, tier, executor, ceiling=None):
    # A tier change never grants paid usage or bypasses the selected executor's contract.
    # A job's max_tier is binding: spare capacity never lifts it past its declared ceiling.
    if ceiling and tier == ceiling: return None
    if (executor.get("cost_class") != "included" or executor.get("held")
            or executor.get("auth_failed") or executor.get("backoff") or executor.get("quota") == 0): return None
    boosted = {"mid": "work", "work": "frontier"}.get(tier)
    if not boosted or boosted not in executor.get("tiers", []): return None
    if tier == "work" and pace_behind(projection) is True:
        return boosted, "use-it-all behind pace: work -> frontier (yield policy)"
    risk = waste_risk(projection, lane)
    if not risk: return None
    return boosted, "use-it-all %s waste risk: %s -> %s" % (risk, tier, boosted)

# The host-owned projection is advisory and expires after two minutes.
UIA = {}
try:
    probe = _run(["/usr/bin/python3", "-I", R + "/bin/use-it-all.py"], 3)
    projection = json.loads(probe.stdout)
    if (probe.returncode == 0 and isinstance(projection, dict) and projection.get("schema") == "use-it-all.v1"
            and type(projection.get("ts")) is int and abs(NOW - projection["ts"]) <= 120
            and isinstance(projection.get("lanes"), dict)):
        UIA = projection["lanes"]
except (OSError, ValueError, subprocess.SubprocessError): pass

def live_allowance(sidecar, resource_id, now):
    if not isinstance(sidecar, dict) or sidecar.get("schema") != "resource-live.v1":
        return None
    readings = sidecar.get("readings")
    if not isinstance(readings, list):
        return None
    row = next((r for r in readings if isinstance(r, dict) and r.get("id") == resource_id), None)
    if not row or row.get("verified") is not True:
        return None
    obs, stale = (work_market._epoch(row.get(k)) for k in ("observed_at", "stale_after"))
    if obs is None or stale is None or not 0 <= now - obs < 900 or not now < stale:
        return None
    return row

def antigravity_window(sidecar, seats, now):
    seat = seats.get("agy") if isinstance(seats, dict) else None
    if seat != {"account_kind": "personal", "plan": "google-ai-ultra"}:
        return None
    row = live_allowance(sidecar, "antigravity", now)
    if not row or row.get("unit") != "percent" or row.get("lane") != "agy":
        return None
    obs, start, reset = (work_market._epoch(row.get(k)) for k in ("observed_at", "window_start", "reset_at"))
    if start is None or reset is None or not start <= obs <= now < reset or reset - start != 18000:
        return None
    return subscription_window(sidecar, row, reset)

def subscription_window(sidecar, row, reset):
    plan = sidecar.get("burn_down")
    entries = plan.get("allowances") if isinstance(plan, dict) else None
    projected = next((r.get("projected_unused") for r in entries if isinstance(r, dict)
                      and r.get("id") == row["id"] and r.get("deadline_at") == row["reset_at"]), None) if isinstance(entries, list) else None
    return dict(known=True, stale=False, used_pct=row.get("used_pct"), reset_at=reset, projected_unused_pct=projected)

def zai_window(sidecar, now):
    row = live_allowance(sidecar, "glm-lite", now)
    if not row or row.get("unit") != "percent" or row.get("lane") != "zai" or row.get("source") != "zai-lane-resources":
        return None
    observed, reset = (work_market._epoch(row.get(k)) for k in ("observed_at", "reset_at"))
    if observed is None or reset is None or not now < reset <= observed + 5 * 3600:
        return None
    return subscription_window(sidecar, row, reset)

def promo_window(sidecar, lane, now):
    row = live_allowance(sidecar, lane, now)
    if not row or row.get("class") != "metered-included" or row.get("unit") != "usd":
        return None
    expiry = work_market._epoch(row.get("expires_at"))
    used, limit = work_market.number(row.get("used")), work_market.number(row.get("limit"))
    if expiry is None or expiry <= now or used is None or limit is None or not 0 <= used < limit:
        return None
    return dict(known=True, stale=False, used_pct=used / limit * 100, expires_at=expiry, reset_at=row.get("reset_at"))

_RESOURCE_LIVE = jload(R + "/state/resource-live.json", {})
if "agy" in LANES and "agy" not in UIA:
    agy = antigravity_window(_RESOURCE_LIVE, jload(Q + "/subscription-seats.json", {}), NOW)
    if agy is not None: UIA["agy"] = agy
_ZAI_WINDOW = zai_window(_RESOURCE_LIVE, NOW) if "zai" in LANES and "zai" not in hold else None
if _ZAI_WINDOW and work_market.number(_ZAI_WINDOW.get("used_pct")) == 100:
    hold.add("zai")
_API_LANES = {"claude-api", "openai-api"}.intersection(LANES)
_PROMOS = {lane: promo_window(_RESOURCE_LIVE, lane, NOW) for lane in _API_LANES}
_RESOURCE_TARGETS = work_market.advisory_targets(jload(Q + "/resource-capacity-advice.json", {}), NOW)

def dispatch_deadline(lane, executor):
    cost = executor.get("cost_class")
    if lane in _API_LANES:
        return work_market.deadline_priority(_PROMOS[lane], NOW, promotional=True)
    if cost != "included": return None
    if lane == "zai": return work_market.deadline_priority(_ZAI_WINDOW, NOW, short_window=True)
    return work_market.deadline_priority(UIA.get(lane), NOW, short_window=lane == "agy")

tick_phase("restock", 5)
# ---- restock trigger: a codex lane's queue below 3x its free slots -> Mac-side deterministic restocker (no LLM)
import queue_gate
_gate = queue_gate.read_gate(Q)
if _gate["depth"] is None:
    _gate = queue_gate.allowance(min(lane_target_sum(), slots.get("hard_cap", lane_target_sum())),
                                 rd(Q + "/ready.tsv"), set(rd(Q + "/RETIRED").split()))
ev("QUEUE_GATE allow=%s depth=%s target=%s src=dispatchd" % (_gate["allow"], _gate["depth"], _gate["target"]))
_ready_before_restock = rd(Q + "/ready.tsv").splitlines()
rate_parked = any("PARKED-MERGERATE." in l for l in _ready_before_restock)
_bp = jload(Q + "/backpressure.json", {})
def _bp_factor(lane):
    try:
        if (FC_ROUTE_ON and _bp.get("schema") == fc.BACKPRESSURE_SCHEMA and _bp.get("enforced") is True and NOW < _bp["expires"] and NOW >= _bp["ts"] - 60):
            return max(0.0, min(1.0, float(_bp["lanes"][lane]["factor"])))
    except (KeyError, TypeError, ValueError, AttributeError): pass
    return 1.0
for lane in LANES:
    sl = slots[lane]
    if sl.get("held") or lane in hold or (lane == "omlx" and sl["target"] == 0): continue
    _bpf = _bp_factor(lane)   # phase C producer backpressure from last tick's advice; 1.0 when absent, stale or not enforced
    if _bpf <= 0: continue
    qn = sum(1 for l in _ready_before_restock if not l.startswith("PARKED-") and l.split("\t")[2:3] == [lane])
    if _gate["allow"] and (rate_parked or qn < 3 * max(tgt(lane) - running[lane], 4) * _bpf) and os.path.exists(Q + "/router-queue.md") and not os.path.exists(Q + "/RESTOCK_OFF"):
        try:
            _run(["/bin/bash", R + "/bin/restock.sh"], 4)
        except (OSError, subprocess.SubprocessError):
            log("restock budget exhausted or unavailable; launching existing ready claims")
        break

tick_phase("queue_parse", 10)
# ---- queue
# RQ-READYLOCK-SCOPE: queue/ready.lock guards only the ready.tsv read and the ready.tsv rewrite, never the
# tick body (a slow tick held it 4+ min and blocked restock.py / sync-router-queue.py appends). Every taker
# polls LOCK_NB up to a timeout (ASHLR_READY_LOCK_TIMEOUT, default 10 s) and logs waits over 1 s and timeouts.
def qlock(who="dispatchd", timeout=None):
    timeout = float(os.environ.get("ASHLR_READY_LOCK_TIMEOUT", 10)) if timeout is None else timeout
    fd = open(Q + "/ready.lock", "a"); t0 = time.monotonic()
    while True:
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); break
        except OSError:
            if time.monotonic() - t0 >= timeout:
                fd.close(); ev("READY_LOCK_TIMEOUT %s waited %.1fs" % (who, time.monotonic() - t0)); return None
            time.sleep(0.05)
    if time.monotonic() - t0 > 1: ev("READY_LOCK_WAIT %s %.1fs" % (who, time.monotonic() - t0))
    return fd
lk = qlock("dispatchd-read")
if lk is None: log("ready.lock busy; tick skipped"); raise SystemExit(0)
if not desktop_update_interlock.held(H):
    desktop_update_interlock.restore_requeue(Q)
_raw = rd(Q + "/ready.tsv").splitlines()
# One recovery attempt gets its own id: never overwrite failed logs or move an
# immutable launched route. Persist before queueing so tick replay cannot multiply it.
recovery_path = Q + '/claude-recoveries.json'
recoveries = json.loads(rd(recovery_path)) if os.path.exists(recovery_path) else {}
for parent, evidence in claude_recoveries(JOBS_RAW, NOW).items():
    if over_budget(): break
    if parent in recoveries: continue
    child = parent + '-CR1'
    f = rd(RUN + '/' + parent + '.line').strip().split('\t')
    if (len(f) < 5 or f[0] != parent or f[1] != evidence[-1]['repo']
            or not os.path.realpath(f[4]).startswith(Q + '/prompts/') or not rd(f[4]).strip()
            or any(r.get('job') == child for r in JOBS_RAW)
            or os.path.exists(Q + '/prompts/' + child + '.md')): continue
    spec = work_market.requirements(f)
    spec['exclusive'] = True
    source = f[4]
    f[0], f[4] = child, Q + '/prompts/' + child + '.md'
    recoveries[parent] = dict(job=child, line='\t'.join(f[:5] + [json.dumps(spec)]),
                              reason='claude_exit_1_empty_repeated', evidence=evidence, done=False, source=source)
    jsave(recovery_path, recoveries)
    metric(dict(event='claude_recovery', parent_job=parent, **recoveries[parent]))
finished = {r.get('job') for r in JOBS_RAW if r.get('event') == 'finish'}
published = {r.get('job') for r in JOBS_RAW if r.get('event') == 'publish'
             or (r.get('event') == 'outcome' and r.get('state') == 'MERGED')}
for parent, recovery in recoveries.items():
    if (recovery['job'] in finished | published or parent in published
            or launch_state.get(recovery['job'], {}).get('gave_up')):
        recovery['done'] = True
    target = Q + '/prompts/' + recovery['job'] + '.md'
    if not recovery['done'] and not os.path.exists(target):
        prompt = re.sub(r'(?m)^(Job )?' + re.escape(parent) + r'(?= \()',
                        lambda m: (m[1] or '') + recovery['job'], rd(recovery['source']))
        open(target, 'w').write(prompt)
jsave(recovery_path, recoveries)
recovery_children = {r['job']: p for p, r in recoveries.items()}
requeue.extend(r['line'] for r in recoveries.values() if not r['done'])
def parked_row(line):
    fields = line.split("\t")
    return fields[0].startswith("PARKED-") or (len(fields) > 2 and fields[2].startswith("PARKED-"))
# Invalid persisted history must not silently reset the move budget.
try:
    route_state = json.loads(rd(Q + "/route-state.json")) if os.path.exists(Q + "/route-state.json") else {}
    assert isinstance(route_state, dict)
    for receipt in route_state.values():
        assert isinstance(receipt["pool"], str) and re.fullmatch(r"[a-z][a-z0-9-]*", receipt["pool"])
        assert type(receipt["decided_at"]) in (int, float) and math.isfinite(receipt["decided_at"])
        assert isinstance(receipt["moves"], list) and all(type(t) in (int, float) and math.isfinite(t) for t in receipt["moves"])
        assert all(key not in receipt or type(receipt[key]) is bool for key in ("assigned", "launched"))
except (ValueError, TypeError, KeyError, AssertionError):
    lk.close(); ev("ROUTE_STATE_INVALID tick held"); raise SystemExit(1)
routed = []
for line in _raw + requeue:
    f = line.split("\t")
    if parked_row(line) or len(f) < 5 or not JID.fullmatch(f[0]):
        routed.append(line); continue
    job, proposed = f[0], f[2]
    verification = VERIFY_PR.fullmatch(job)
    if verification:
        report_verification(job, f[1], verification, "queue")
        continue
    # Capture the enqueue hint before reconciling any external pool proposal.
    if len(f) == 5:
        match = re.search(r"(?m)^- [A-Z][A-Z-]* (?:[A-Za-z0-9._:@/-]+ )*?" + re.escape(job) + r"(?: r\d+)? \(([^)\n]*)\):", PRIORITY_QUEUE)
        try:
            spec = work_market.from_envelope(match.group(1)) if match else work_market.requirements(f)
            f.append(json.dumps(spec, separators=(",", ":")))
        except (ValueError, TypeError):
            # Validation in the launch phase records the rejection.
            f.append("null")
    previous = route_state.get(job)
    launched_line = rd(RUN + "/" + job + ".line").strip().split("\t")
    launched = os.path.exists(RUN + "/" + job + ".dispatched") or len(launched_line) >= 5
    if previous is None and len(launched_line) >= 5 and launched_line[2] in LANES:
        previous = {"pool": launched_line[2], "decided_at": NOW, "moves": []}
    if proposed not in LANES:
        if previous: proposed = previous["pool"]
        else:
            routed.append("\t".join(f)); continue
    current = slots.get(previous["pool"], {}) if previous else {}
    hard_down = work_market.hard_down(current, previous["pool"] in hold) if previous else False   # one definition shared with the work market (RQ-CONSTRAINT-AUDIT-1)
    record, reason = route_decision(previous, proposed, NOW, hard_down, launched)
    if previous is None and not launched: record["assigned"] = False
    route_state[job] = record
    if reason:
        ev("ROUTE_HOLD %s %s->%s reason=%s" % (job, record["pool"], proposed, reason))
    elif previous and previous["pool"] != record["pool"]:
        ev("ROUTE %s %s->%s" % (job, previous["pool"], record["pool"]))
    f[2] = record["pool"]; routed.append("\t".join(f))
jsave(Q + "/route-state.json", route_state)
lk.close()   # snapshot taken; writers may append from here on
lines = [l for l in routed if l.strip() and not l.startswith("#")]
# Record first observation even while admission is paused or a lane is held.
# Per-job receipts survive ticks and queue rewrites without rescanning the metrics log.
for l in lines:
    f = l.split("\t")
    if parked_row(l) or len(f) < 5 or not JID.fullmatch(f[0]) or f[3] not in TIERS: continue
    receipt = RUN + "/" + f[0] + ".enqueued"
    try:
        with open(receipt, "x") as out: out.write(str(time.time()))
    except FileExistsError: continue
    try: metric({"event": "enqueue", "job": f[0], "repo": f[1], "lane": f[2], "tier": f[3]})
    except Exception:
        os.remove(receipt)
        raise
qdepth = {l: 0 for l in LANES}
for l in lines:
    f = l.split("\t")
    if not parked_row(l) and len(f) >= 3 and f[2] in qdepth: qdepth[f[2]] += 1

_dv = None
def _devin_spike():   # DEVIN-LEVERAGE-20261026, computed in dispatchd itself (Masbot 21:19): the same
    global _dv          # last-10 devin finish scan bin/autopilot.py publishes, kept here so a down
    if _dv is None:     # autopilot never leaves the spike check unrun. Cached once per tick.
        rows = JOBS_RAW
        pub = {r.get("job") for r in rows if r.get("event") == "publish" and r.get("url")}
        fin = [r for r in rows if r.get("event") == "finish" and r.get("lane") == "devin"][-DEVIN_STEP["window"]:]
        _dv = {"last_n": len(fin), "last_job": fin[-1].get("job") if fin else None,
               "non_pr": sum(1 for r in fin if r.get("empty") or r.get("job") not in pub)}
        _dv["step_down"] = len(fin) >= DEVIN_STEP["window"] and _dv["non_pr"] > DEVIN_STEP["max_non_pr"]
    return _dv
tick_phase("controller_bus", 10)
# ---- fleet controller signal bus: the one readings struct for this tick. Built once; the concurrency AIMD, the shed level
# and the ledger all read it. Unreadable values stay None and fail closed in the planner (never zero).
_BUDGET_OV = jload(Q + "/budget-overrides.json", {})
FC_LANE_VIEW0 = fc.caps_snapshot(slots, LANES)
FC_STATE, FC_NOTE = fc.load_state(Q + "/fleet-controller.json", NOW)
_FC_PREV = FC_STATE["level"]
BUS = fc.build_readings(NOW, load=(GATE["load1"], GATE.get("load5"), GATE.get("load15")), ncpu=GATE["ncpu"], mem_free_pct=free,
    memory_pressure=GATE["memory_pressure"], swap_gb=GATE["swap_gb"], swap_growth_gb=GATE["swap_growth_gb"] if GATE["swap_gb"] is not None else None,
    swap_window_s=GATE_SWAP_WINDOW_S, procs=GATE["procs"], worktrees=GATE["worktrees"], disk_free_gb=disk_free_gb, disk_gate=DISK_GATE,
    limits={"swap_growth_gb": GATE_SWAP_GROWTH_GB, "procs": GATE_PROCS_MAX, "worktrees": GATE["worktrees_max"]},
    queue_by_lane=qdepth, queue_by_tier=fc.tier_depth([l for l in lines if not parked_row(l)], TIERS),
    quota=fc.lane_quota(_BUDGET_OV, LANES), merge=fc.merge_stats(JOBS_RAW, NOW), holds=sorted(hold))
FC_WOULD_LEVEL, FC_STATE, FC_WHY = fc.shed_level(BUS, FC_STATE, NOW)
if FC_NOTE == "state_unreadable": FC_WHY = ["fail_closed:state_unreadable"] + FC_WHY
if FC_WOULD_LEVEL != _FC_PREV: ev("FLEET_SHED level %d->%d (%s) mode=%s" % (_FC_PREV, FC_WOULD_LEVEL, "; ".join(FC_WHY), "enforce" if FC_SHED_ON else "shadow"))
FC_SHED = FC_WOULD_LEVEL if FC_SHED_ON else 0
tick_phase("adapt", 10)
for lane in LANES:
    try: ab_scan(lane, alive)
    except Exception as e: log("autobackoff err %s %s" % (lane, type(e).__name__))
    try: ab_auth_scan(lane, alive)
    except Exception as e: log("authbackoff err %s %s" % (lane, type(e).__name__))
for lane in LANES:
    s = slots[lane]
    if lane == "claude-api":
        ap = PACE_F.result(); nt = max(0, min(int(ap.get("target") or 0), s["ceiling"]))
        if nt != s["target"]: ev("SLOTS %s %d->%d paced (pool=%s need=$%s/h)" % (lane, s["target"], nt, ap.get("pool"), ap.get("need_usd_per_hour")))
        W.set_target(lane, nt, "api-pace", touch=False); W.annotate(lane, api_pool=ap.get("pool"), api_reason=ap.get("reason"))
        if s.get("held") or lane in hold: continue
        hit = ratelimited(lane, s["last_change"])
        if hit and hit[1] in ("rate_limit", "model_capacity"): rl_seen.append(NOW)
        if hit and hit[1] == "credits_exhausted":
            W.hold(lane, "credits", "credits exhausted (%s %s)" % (hit[0], TS))
            ev("LANE_HOLD %s credits exhausted (%s); supervisor clears held in slots.json" % (lane, hit[0]))
        continue
    if s.get("held") or lane in hold: continue
    hit = ratelimited(lane, s["last_change"])
    if hit and hit[1] in ("rate_limit", "model_capacity"): rl_seen.append(NOW)
    if hit:
        metric({"event": "pool", "lane": lane, "job": hit[0], "kind": hit[1], "mem_free_pct": free, "swap_gb": swap})
    if hit and hit[1] == "credits_exhausted":
        W.hold(lane, "credits", "credits exhausted (%s %s)" % (hit[0], TS))
        ev("LANE_HOLD %s credits exhausted (%s); supervisor clears held in slots.json" % (lane, hit[0])); continue
    if hit and hit[1] == "model_capacity":
        ev("MODEL_CAPACITY_SEEN %s %s (no slot change)" % (lane, hit[0])); hit = None
    if hit:
        nt = max(s["floor"], s["target"] // 2)
        s["last_change"] = NOW
        if nt != s["target"]:
            ev("SLOTS %s %d->%d %s seen (%s)" % (lane, s["target"], nt, hit[1], hit[0])); W.set_target(lane, nt, "ratelimit", hit[1], touch=False)
    elif (running[lane] >= s["target"] and qdepth[lane] > 0 and s["target"] < s["ceiling"]
          and DISK_GATE == "green" and not GATE["tripped"] and not FC_SHED   # LOADGATE: the ramp pauses while the gate is tripped or the controller sheds
          and (AP["memory"]["raise_ok"] if AP and AP.get("memory", {}).get("known")
               else (free is not None and free > 30))   # fallback when autopilot is unavailable: free memory only, no absolute swap block
          and NOW - s["last_change"] >= RAISE_GAP):
        nt = min(s["ceiling"], s["hard_cap"], s["target"] + 2)
        ev("SLOTS %s %d->%d (free=%s%% swap=%.1fG)" % (lane, s["target"], nt, free, swap or 0))
        W.set_target(lane, nt, "ramp")
    if lane == "devin":   # more than 3 of the last 10 devin runs without a PR: -2, floor 6, once per new finish
        dv = _devin_spike()
        if dv["step_down"] and dv["last_job"] and dv["last_job"] != s.get("step_seen"):
            nt = min(s["target"], max(DEVIN_STEP["floor"], s["target"] - DEVIN_STEP["step"]))
            s["step_seen"] = dv["last_job"]
            if nt != s["target"]:
                ev("SLOTS devin %d->%d step-down (%d of last %d without PR)" % (s["target"], nt, dv["non_pr"], dv["last_n"]))
                W.set_target(lane, nt, "devin-step")
    if lane != "claude-api" and DISK_GATE == "halve" and PREV_DISK_GATE != "halve":
        nt = max(s["floor"], s["target"] // 2)
        if nt != s["target"]: ev("SLOTS %s %d->%d disk gate halve" % (lane, s["target"], nt)); W.set_target(lane, nt, "disk-halve")
    if s["target"] < s["floor"]: W.set_target(lane, s["floor"], "floor", touch=False)
try:   # atomic; a failed write never breaks the tick (rev2 A4)
    _dl = R + "/.autopilot-disk-gate.tmp"; open(_dl, "w").write(DISK_GATE + "\n"); os.replace(_dl, R + "/.autopilot-disk-gate")
except Exception as e: log("autopilot disk-level write failed %s" % type(e).__name__)
tick_phase("controller", 10)
# ---- fleet controller plan: effective targets from the adapt result, the shed level and the lane quality weight. Any
# error freezes to floors (fail closed). Applied only in enforce mode; shadow applies the unshed plan and ledgers the rest.
FC_VIEW = {l: {"desired": slots[l]["target"], "floor": slots[l]["floor"], "bound": min(slots[l]["ceiling"], slots[l]["hard_cap"], W.pins[l]),
               "held": bool(slots[l].get("held") or l in hold), "held_by": slots[l].get("held_by")} for l in LANES}
try:
    FC_QUALITY = fc.lane_quality(BUS["merge"]) if BUS["merge"] else {}
    try: _eval = EVAL_F.result(timeout=0.25)
    except TimeoutError: _eval = None   # optional evidence cannot consume the controller phase
    _outcomes, FC_STATE["outcome_quality"], _receipts = fc.outcome_quality(
        _eval, FC_STATE.get("outcome_quality"), time.time(), LANES)
    PLAN_WOULD = fc.plan(BUS, FC_VIEW, FC_WOULD_LEVEL, FC_QUALITY, FC_WHY, _outcomes)
    _baseline = fc.plan(BUS, FC_VIEW, FC_WOULD_LEVEL, FC_QUALITY, FC_WHY)
    BUS["quality_receipts"] = [dict(r, mode="enforce" if FC_SHED_ON else "shadow",
        target_from=_baseline["lanes"][r["lane"]]["target"], target_to=PLAN_WOULD["lanes"][r["lane"]]["target"]) for r in _receipts]
    FC_STATE["quality_receipts"] = BUS["quality_receipts"]
    PLAN = PLAN_WOULD if FC_SHED_ON else fc.plan(BUS, FC_VIEW, 0, {}, ["shadow"] if FC_WOULD_LEVEL else [])
except Exception as e:
    log("fleet controller plan failed %s; freezing to floors" % type(e).__name__)
    FC_QUALITY = {}
    PLAN_WOULD = fc.frozen_plan(FC_VIEW, "controller_error:" + type(e).__name__)
    PLAN = PLAN_WOULD if FC_SHED_ON else fc.plan(BUS, FC_VIEW, 0, {}, [])
W.apply_plan(PLAN)
for _v in fc.verify_tighten_only(FC_LANE_VIEW0, slots, LANES):   # a cap rose or a target passed a cap: undo and say so
    ev("FLEET_CTL_VIOLATION " + _v)
for _l in LANES:
    _hc = FC_LANE_VIEW0[_l]["hard_cap"]
    if isinstance(_hc, int) and slots[_l].get("hard_cap") != _hc and not (isinstance(slots[_l].get("hard_cap"), int) and slots[_l]["hard_cap"] < _hc): slots[_l]["hard_cap"] = _hc
    clamp_lane(_l)
    if isinstance(slots[_l].get("effective_target"), int): slots[_l]["effective_target"] = min(slots[_l]["effective_target"], slots[_l]["target"])
try: fc.save_json(Q + "/fleet-controller.json", FC_STATE)
except OSError as e: log("fleet controller state write failed %s" % type(e).__name__)
_tiers_cap = fc.tier_capacity(PLAN, lambda lane, t: True, sorted(TIERS))
try: fc.save_json(Q + "/backpressure.json", fc.backpressure(PLAN, BUS["queue_by_tier"], _tiers_cap, NOW, enforced=FC_ROUTE_ON))
except OSError as e: log("backpressure write failed %s" % type(e).__name__)
FC_MOVES = []

# ---- adaptive concurrency (RQ-QUEUE-BATCH-1): one AIMD decision per tick, logged on every change
CONC_FLOOR, CONC_CEILING = concurrency.bounds(slots.get("hard_cap"))
CONC, _ = concurrency.load(CONC_PATH, max(CONC_FLOOR, min(concurrency.LEGACY_CAP, GATE["ncpu"], CONC_CEILING)), NOW)
CONC["fork_failures"] += fork_seen; CONC["rate_limits"] += rl_seen
def conc_adjusted(adj):
    if not adj: return
    ev(concurrency.describe(adj))
    metric({"event": "concurrency", "from": adj["from"], "to": adj["to"], "reason": adj["reason"], "zones": adj["zones"]})
_demand = sum(running.values()) >= CONC["cap"] and bool(lines) and lane_target_sum() > CONC["cap"]
conc_adjusted(concurrency.decide(CONC, fc.concurrency_signals(BUS, GATE_LOAD_PER_CPU, DISK_HARD_STOP_GB, GATE_SWAP_GROWTH_GB, GATE_PROCS_MAX),
    NOW, _demand, CONC_FLOOR, CONC_CEILING))

tick_phase("launch", 30)
# ---- (b) fill
launched = []; rest = []; bad = 0; batches = []
tier_upgrades: list[TierUpgrade] = []
GCAP = global_cap()

# Weekly quota pacing (RQ-PACE-TO-RESET): routine claims defer when a lane's
# weekly_used_pct is ahead of its reset window; P0/critical router lines may
# spend into the 95% critical reserve. Unknown usage or an unusable reset
# falls back to the 60% routine ceiling; missing readings never block.
def usage_verdict(row, now, critical=False):
    import datetime
    import math
    used = row.get("weekly_used_pct") if isinstance(row, dict) else None
    if isinstance(used, bool) or not isinstance(used, (int, float)) or not math.isfinite(used) or not 0 <= used <= 100:
        return {"admit": True, "reason": "usage unknown", "used_fraction": None, "elapsed_fraction": None, "limit": None}
    elapsed = None
    try:
        reset = row.get("reset_at")
        reset = float(reset) if isinstance(reset, (int, float)) else datetime.datetime.fromisoformat(str(reset).replace("Z", "+00:00")).timestamp()
        # weekly_used_pct describes a seven-day window; expired readings await refresh.
        if math.isfinite(reset) and now < reset <= now + 7 * 86400:
            elapsed = max(0, 1 - (reset - now) / (7 * 86400))
    except (TypeError, ValueError, OverflowError): pass
    limit = 0.95 if critical else (min(1, elapsed + 0.10) if elapsed is not None else 0.60)
    admit = used / 100 <= limit
    return {"admit": admit, "reason": ("critical reserve" if critical else "reset pacing" if elapsed is not None else "reset unknown: 60% fallback") + (": admit" if admit else ": defer"),
            "used_fraction": used / 100, "elapsed_fraction": elapsed, "limit": limit}

usage_rows = jload(Q + "/budget-overrides.json", {})
if not isinstance(usage_rows, dict): usage_rows = {}
lane_admission = {lane: {"routine": usage_verdict(usage_rows.get(lane, {}), NOW),
                         "critical": usage_verdict(usage_rows.get(lane, {}), NOW, True)} for lane in LANES}
_prev = jload(Q + "/admission.json", {}).get("gate_reason"); _now_reason = "; ".join(GATE["reasons"]) if GATE["tripped"] else None
if _now_reason and _prev != _now_reason: ev("LOADGATE tripped: " + _now_reason)
elif not _now_reason and _prev: ev("LOADGATE clear")
_pw = jload(Q + "/admission.json", {}).get("warnings") or []
if GATE["warnings"] and _pw != GATE["warnings"]: ev("LOADGATE warn (non-tripping): " + "; ".join(GATE["warnings"]))
if disk_hard_stop: ev("DISKGUARD hard_stop %.0fG < %.0fG, no launches" % (disk_free_gb, DISK_HARD_STOP_GB))
# codex-local's loopback probe runs lazily inside the launch phase; admission.json publishes the
# tick's verdict (None until a codex-local row or launch needs it) for the unfed market replay.
local_ok = None
if not pause and not desktop_update_interlock.held(H) and not disk_hard_stop and not GATE["tripped"]:
    cand = []
    for l in lines:
        if parked_row(l):
            rest.append(l); continue
        f = l.split("\t")
        ok = (len(f) >= 5 and JID.fullmatch(f[0]) and f[3] in TIERS
              and os.path.isdir(H + "/Projects/ashlrai/" + f[1]) and "/" not in f[1]
              and os.path.realpath(f[4]).startswith(Q + "/prompts/") and os.path.isfile(f[4]))
        if not ok:
            rest.append(l); bad += 1; continue
        try:
            spec = work_market.requirements(f)
            if len(f) == 5:
                match = re.search(r"(?m)^- [A-Z][A-Z-]* (?:[A-Za-z0-9._:@/-]+ )*?" + re.escape(f[0]) + r"(?: r\d+)? \(([^)\n]*)\):", PRIORITY_QUEUE)
                if match: spec = work_market.from_envelope(match.group(1))
        except (ValueError, TypeError):
            market_metric({"event": "route_decision", "schema": "work-market.v1", "job": f[0],
                    "chosen_lane": None, "rejected_lanes": [], "reason_codes": ["invalid_requirements"]})
            rest.append(l); bad += 1; continue
        # Retain the original preference even after writing the chosen lane back.
        f = f[:5] + [json.dumps(spec, separators=(",", ":"))]
        cand.append(f)
    market_models = jload(R + "/models.json", {})
    market_specs = {f[0]: work_market.requirements(f) for f in cand}
    # The key is global across pools; blocked jobs are retained below while
    # scanning continues, so a capped FIX-MAIN sibling cannot consume a claim.
    yield_groups, pr_states = admission_history(JOBS, NOW)
    admission = {f[0]: admission_rank(f[0], f[3], f[2], yield_groups) for f in cand}
    cand.sort(key=lambda f: (*work_market.priority(market_specs[f[0]]), -admission[f[0]]["score"], not bool(waste_risk(UIA.get(f[2]), f[2])), _bucket(f[0]),
                             _size_hint(f[0], f[4]), f[4]))
    completed = merged_jobs(JOBS)
    recuts = RecutAdmission(batcher.parse_rows(Q + '/recut-loop.jsonl'), completed, alive)
    for recut_job in recuts.identities:
        if bundle_member_of(recut_job) in alive: recuts.launched(recut_job, 'phantom')
    for f in cand:
        reason = ("already-merged" if (f[1], f[0]) in completed or (None, f[0]) in completed
                  else terminal_target(f[0], f[1], rd(f[4]), pr_states))
        if reason:
            admission[f[0]].update(reason=reason, outcome="DONE-NOOP")
            metric(dict(event="outcome", state="DONE-NOOP", job=f[0], repo=f[1], lane=f[2], reason=reason, launched=False))
            ev("DONE-NOOP %s [%s]" % (f[0], reason))
    jsave(Q + "/ranking.json", {"at": NOW, "decisions": list(admission[f[0]] for f in cand)})
    cand = [f for f in cand if admission[f[0]]["outcome"] != "DONE-NOOP"]
    repo_shares = work_market.repo_shares(
        ((work_market.repo_key(f[1]), f[0], market_specs[f[0]], admission[f[0]]["mergeRate"]) for f in cand),
        H, work_market.read_repo_freshness(Q), NOW)
    last_shares = jload(Q + "/repo-shares.json", {})
    if not isinstance(last_shares, dict) or last_shares.get("repos") != repo_shares:
        for share in repo_shares.values(): market_metric(share)
    jsave(Q + "/repo-shares.json", {"at": NOW, "repos": repo_shares})
    repo_turns = {}
    def repo_claim_key(f):
        # Keep explicit job urgency, then apportion that urgency band across repos.
        band = work_market.priority(market_specs[f[0]])[0]
        repo = work_market.repo_key(f[1])
        bucket = _bucket(f[0])
        key = (band, bucket, repo)
        repo_turns[key] = repo_turns.get(key, 0) + 1
        share = repo_shares.get(repo, {}).get("share", 0)
        return (band, bucket, repo_turns[key] / share if share else math.inf)
    cand.sort(key=repo_claim_key)
    seen = set(); pc_n = 0; market_rejects = {}
    claimed_requests = {}
    # A durable reservation survives missing process/worktree evidence. Use the
    # same ownership boundary for re-cut IDs as for retries of the original ID.
    request_owners = alive | ACTIVE_LAUNCHES
    active_claims = {row['job']: row for row in JOBS if isinstance(row, dict)
                     and row.get('event') == 'claim' and isinstance(row.get('job'), str) and row['job'] in request_owners}
    for owner, row in active_claims.items():
        hashes = row.get('request_hashes', [])
        if isinstance(hashes, list):
            claimed_requests.update((h, owner) for h in hashes if isinstance(h, str))
    empty_attempts = read_attempts(R); base_identities = {}
    def _local_healthy():   # one GET per tick; any error, timeout or non-200 -> unhealthy. Env proxies ignored.
        import urllib.request
        try:
            op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with op.open(urllib.request.Request(LOCAL_HEALTH, method="GET"), timeout=2) as r: return r.status == 200
        except Exception: return False
    # Launch-time re-check: a ready.tsv line can outlive its router line (claimed, then RETIRED by the EO).
    # Skip a job whose router line is RETIRED (exact id) or that is listed in queue/RETIRED (one id per line).
    # Fail closed for this check only: if router-queue.md is unreadable, skip launches this tick.
    rq = rd(Q + "/router-queue.md", None)
    retired_ids = set(rd(Q + "/RETIRED").split())
    def retired(j):
        if rq is None: return "router-queue.md unreadable"
        if j in retired_ids: return "listed in queue/RETIRED"
        if re.search(r"^- RETIRED (?:\S+ )*?%s[ \[(]" % re.escape(j), rq, re.M): return "RETIRED in router-queue.md"
        return None
    empty_gate_cache = {}
    def claim_identity(j, repo, prompt_path):   # task_hash joins re-cuts and re-routes of one task (launch_precheck)
        if repo not in base_identities:
            base_identities[repo] = attempt_identity(repo, "", H, _run)
        return with_prompt(base_identities[repo], j, rd(prompt_path))
    def empty_gate(j, repo, prompt_path, lane):
        key = (j, repo, prompt_path)
        if key not in empty_gate_cache:
            identity = claim_identity(j, repo, prompt_path)
            reason = empty_reason(j, identity, empty_attempts, NOW) if identity else None
            if reason:
                metric(dict(identity, event="skipped_empty", job=j, lane=lane, reason=reason))
                ev("SKIPPED_EMPTY %s %s" % (j, reason))
            empty_gate_cache[key] = reason
        return empty_gate_cache[key]
    # RQ-PACE-TO-RESET: P0/critical READY lines spend into the lane's critical
    # reserve; every other READY line paces against the routine limit.
    urgent_jobs = set()
    if rq:
        for r in rq.splitlines():
            m = re.match(r"^- READY ([A-Za-z0-9][A-Za-z0-9._-]*)", r)
            if m and re.search(r"(?i)\b(?:P0|critical)\b", r): urgent_jobs.add(m.group(1))
    def member_ok(f, lead=False):   # every check the loop below would apply to the job on its own, plus batch limits
        m = f[0]
        return (m not in recuts.identities and launch_hold(launch_state, m, launch_retry_key(m, f[4]), NOW) is None
                and not empty_retry_blocks(claim_identity(m, f[1], f[4]), empty_attempts, NOW)
                and not market_specs[m].get("needs") and not market_specs[m].get("exclusive")
                and not market_specs[m].get("min_tier") and not market_specs[m].get("max_cost_class")
                and not market_specs[m].get("max_tier") and not market_specs[m].get("data_class")
                and f[2] in LANES and batcher.batchable_id(m) and not is_land_job(m) and not drain_target(m, f[1]) and f[2] in batcher.BATCH_LANES and f[2] in BS_CFG["lanes"]
                and (lead or m not in seen) and not retired(m)
                and not (result(m) or "").startswith("RESULT PR") and not disk_reuse_only
                and m not in ACTIVE_LAUNCHES and m not in alive and m not in reaping and m not in publishing and m not in keep and m not in park_state
                and not os.path.isdir(WTROOT + "/" + m) and not os.path.exists(RUN + "/" + m + ".batched")
                and batch_attempts(m) < batcher.MAX_ATTEMPTS)
    _tasks = {}
    def task_info(f):   # prompts are read only for same-repo, same-tier candidates of a lead that can launch now
        if f[0] not in _tasks:
            text = rd(f[4])
            _tasks[f[0]] = {"job": f[0], "repo": f[1], "lane": f[2], "tier": f[3], "area": batcher.area_of(f[0], text),
                            "chars": len(text), "f": f, "prompt": text}
        return _tasks[f[0]]
    def form_batch(f):   # -> (members, lane, size target) or None to launch f on its own
        def solo(c):
            if c[2] == "devin":
                selected = market_models.get("devin." + c[3]) or market_models.get("devin")
                # A batch must not replace a free selected model with a differently priced model.
                if selected and batch_sessions.model_for("devin", c[3], rd(c[4]), BS_CFG)[0] != selected: return True
            return waste_risk(UIA.get(c[2]), c[2]) or waste_boost(UIA.get(c[2]), c[2], c[3], market_view.get(c[2], {}), market_specs[c[0]].get("max_tier"))
        if not (BATCHING and member_ok(f, lead=True)) or solo(f): return None
        pool = [task_info(c) for c in cand if c[1] == f[1] and c[2] == f[2] and c[0] != f[0] and member_ok(c) and not solo(c)]
        unique = []; hashes = {request_hash(f[0], f[1], rd(f[4]))}
        for c in pool:
            digest = request_hash(c['job'], c['repo'], c['prompt'])
            if digest and (digest in hashes or digest in claimed_requests): continue
            hashes.add(digest); unique.append(c)
        pool = unique
        rebase_order.assign_areas([task_info(f)] + pool)
        size = min(batcher.size_for(batch_tuning, f[2]), BS_CFG["max_lines"])
        picked = batcher.pick_members(task_info(f), pool, size, BS_CFG["min_lines"])
        if not picked: return None
        has_capacity = lambda l: (not (slots[l].get("held") or l in hold) and running[l] < tgt(l)
                                  and work_market.serves_repo(market_view.get(l, {}), f[1]))
        lane_ = batcher.choose_lane({c["lane"] for c in picked} & set(BS_CFG["lanes"]), batcher.lane_scores(batch_stats()), has_capacity, f[2])
        return (picked, lane_, size) if lane_ else None
    market_allowance = dict(_BUDGET_OV)
    market_allowance.pop("zai", None)   # GLM Lite ranks on its five-hour reading.
    market_allowance["devin"] = dict(weekly_acu=work_market.read_devin_allowance(H, os.environ.get("ASHLR_HOME")))
    bandit_mode = work_market_bandit.mode(os.environ.get("PHM_ROUTER_BANDIT_MODE"))
    bandit = None
    if cand and bandit_mode != "off":
        reward_path = os.path.join(os.environ.get("ASHLR_HOME") or H + "/.ashlr", "metrics", "reward-signals.jsonl")
        _, reward_rows = work_market_bandit.read_tail(reward_path)
        observations, _ = work_market_bandit.observations(JOBS_RAW, reward_rows, NOW)
        bandit = work_market_bandit.train(observations)
        credit_claims = work_market_bandit.reservations_by_lane(JOBS_RAW, NOW)
    market_view = work_market.lane_view(LANES, slots, running, {l: tgt(l) for l in LANES},
                                        hold, market_models, BUS["quota"], JOBS_RAW,
                                        jload(Q + "/adaptive.json", {}), NOW, allowance=market_allowance)
    # Fresh use-it-all evidence that a window is going to waste outranks a preserve default this tick.
    for _l in LANES:
        _waste = waste_risk(UIA.get(_l), _l)
        if market_view[_l]["cost_class"] == "included" and (_waste or pace_behind(UIA.get(_l)) is True):
            market_view[_l].pop("provenance", None)
            market_view[_l].update(posture="burn", posture_reason="use_it_all_waste_risk" if _waste else "use_it_all_behind")
    if any(isinstance(_BUDGET_OV.get(l), dict) for l in LANES) or market_view.get("devin", {}).get("target", 0) > 0:
        market_metric({"schema": "work-market.v1", "event": "posture", "lanes": {
            l: dict(lane=l, **v.get("provenance", {}), posture=v["posture"], posture_reason=v["posture_reason"],
                    projected_unused_pct=v["spend_down"]["projected_unused_pct"],
                    hours_to_reset=v["spend_down"]["hours_to_reset"], cost_class=v["cost_class"],
                    **{k: v[k] for k in ("cost_class_reason", "zero_cost", "allowance") if k in v}) for l, v in market_view.items()}})
    for f in cand:
        j, repo, lane, tier, pf = f[:5]; line = "\t".join(f)
        res = result(j)
        if j in seen: continue  # duplicate line
        if work_market.repo_priority(H, work_market.repo_key(repo)) == "pause":
            rest.append(line); seen.add(j); continue
        parent = recovery_children.get(j)
        if j in recoveries or (parent and recoveries[parent]['done']): continue
        if parent and (parent in alive | reaping | publishing | ACTIVE_LAUNCHES or os.path.isdir(WTROOT + '/' + parent)):
            rest.append(line); seen.add(j); continue
        if j in ACTIVE_LAUNCHES:
            metric(dict(event="dispatch_deferred", job=j, repo=repo, reason="active-attempt", repeatOf=j))
            rest.append(line); seen.add(j); continue
        why = retired(parent or j) or retired(j)
        if why:
            if rq is None: ev("SKIP_RETIRED_CHECK %s held (%s)" % (j, why)); rest.append(line); seen.add(j); continue
            ev("SKIP_RETIRED %s dropped from ready.tsv (%s)" % (j, why)); seen.add(j); continue
        recut = recuts.decide(j, repo)
        if recut:
            metric(dict(event="recut_admission", job=j, repo=repo, **recut))
            if recut['action'] != 'ready':
                if recut['action'] == 'defer': rest.append(line)
                else:
                    metric(dict(event="outcome", state="DONE-NOOP", job=j, repo=repo, lane=lane,
                                reason=recut['reason'], repeatOf=recut['repeatOf'], launched=False))
                seen.add(j); continue
        digest = request_hash(j, repo, rd(pf))
        owner = claimed_requests.get(digest)
        if owner and owner != j:
            metric(dict(event="dispatch_deferred", job=j, repo=repo, reason="duplicate-request", repeatOf=owner))
            rest.append(line); seen.add(j); continue
        if res and res.startswith("RESULT PR"):
            ev("SKIP_DONE %s already has a PR" % j); seen.add(j); continue
        target = drain_target(j, repo)
        if target and res and res.startswith("RESULT EMPTY"):
            ev("SKIP_DONE %s already finished empty" % j); seen.add(j); continue
        if os.path.exists(RUN + "/" + j + ".batched"):   # a running batch owns it and re-queues it unless done
            ev("SKIP_BATCHED %s owned by %s" % (j, rd(RUN + "/" + j + ".batched").strip())); seen.add(j); continue
        if disk_reuse_only and not _kind(j, REUSE_KINDS):
            mk = RUN + "/" + j + ".diskguard"
            if not os.path.exists(mk): open(mk, "w").close(); ev("DISKGUARD defer %s %dG" % (j, disk_free_gb))
            rest.append(line); seen.add(j); continue
        if j.startswith("RQ-FIX-MAIN-") and repo in fix_main_repos:
            rest.append(line); seen.add(j); continue
        if target and target in drain_targets:
            rest.append(line); seen.add(j); continue
        spec = market_specs[j]
        view = {dest: dict(v, running=running[dest]) for dest, v in market_view.items()}
        # Cost is model/tier-specific and every claim reserves another session cap.
        if "devin" in view: view.update(work_market.lane_view(["devin"], slots, running, {"devin": tgt("devin")}, hold,
                                         market_models, BUS["quota"], JOBS_RAW, now=NOW,
                                         allowance=market_allowance, tier=tier))
        retry_blocks = empty_retry_blocks(claim_identity(j, repo, pf), empty_attempts, NOW)
        for dest in LANES:
            view[dest]["deadline_priority"] = dispatch_deadline(dest, view[dest])
            if dest in _RESOURCE_TARGETS:
                advisory = min(_RESOURCE_TARGETS[dest], tgt(dest))
                view[dest]["advisory_target"] = advisory
                view[dest]["below_advisory_target"] = running[dest] < advisory
            if dest in _API_LANES and _PROMOS[dest] is None and view[dest]["cost_class"] == "included":
                view[dest]["cost_class"] = "metered"
            view[dest]["is_metered_api"] = dest in _API_LANES and view[dest]["cost_class"] == "metered"
            if view[dest]["is_metered_api"] and spec.get("max_cost_class") != "metered":
                view[dest]["unavailable"] = "metered_api_opt_in_required"
            # Recent empty failures exclude that lane. Only included capacity can
            # take the retry, and only an auth failure may leave residency early.
            if dest in retry_blocks and retry_blocks[dest] == "provider_authentication":
                view[dest]["auth_failed"] = True
            if not view[dest].get("unavailable"):
                if dest in retry_blocks:
                    view[dest]["unavailable"] = retry_blocks[dest]
                if retry_blocks and view[dest]["cost_class"] != "included":
                    view[dest]["unavailable"] = "empty_retry_requires_included_capacity"
            if parent and (dest in ('claude', 'claude-api') or view[dest]['cost_class'] == 'metered'):
                view[dest]['unavailable'] = 'claude_recovery_lane_excluded'
            if dest == "devin":
                size = _size_hint(j, pf)
                why = batch_sessions.devin_route(repo, None if size == math.inf else size, BS_CFG)
                if why and (spec.get("preferred_lane") != "devin" or any(
                        x in view and not view[x]["held"] for x in BS_CFG["devin"]["fallback_lanes"])):
                    view[dest]["unavailable"] = "devin_scope_unavailable"
            if dest == "omlx" and not OMLX_OK: view[dest]["unavailable"] = "local_unhealthy"
            if dest == "codex-local" and spec.get("preferred_lane") == dest:
                if local_ok is None: local_ok = _local_healthy()
                if not local_ok: view[dest]["unavailable"] = "local_unhealthy"
                elif _size_hint(j, pf) > 60 or (tier == "mid" and local_mid >= LOCAL_MID_CAP):
                    view[dest]["unavailable"] = "local_scope_unavailable"
        if bandit is not None:
            pace = "critical" if j in urgent_jobs else "routine"
            for dest, executor in view.items():
                reading = market_allowance["devin"]["weekly_acu"] if dest == "devin" else usage_rows.get(dest)
                executor["bandit_credit_safe"] = lane_admission[dest][pace]["admit"] and work_market_bandit.credit_safe(
                    dest, executor, reading if isinstance(reading, dict) else {}, credit_claims[dest], NOW)
        decision, receipt = work_market.choose(j, spec, tier, view, route_state.get(j), NOW, route_decision,
                                               bandit=bandit, mode=bandit_mode, size_lines=_size_hint(j, pf))
        market_rejects[j] = {} if decision["chosen_lane"] else {r["lane"]: r["reason_codes"] for r in decision["rejected_lanes"]}
        if len(launched) >= GATE["claim_limit"] or sum(running.values()) >= GCAP:
            decision["chosen_lane"] = None; decision["reason_codes"].append("global_admission")
            market_rejects[j] = dict.fromkeys(view, ["global_admission"])
        market_metric(decision)
        if view.get(f[2], {}).get("quota") == 0:
            advice = handoff_advice(j, f[2], "quota-exhausted", decision["chosen_lane"])
            if advice: market_metric(advice)
        if decision["chosen_lane"] is None:
            rest.append(line); seen.add(j); continue
        lane = decision["chosen_lane"]
        if spec.get("preferred_lane") == "devin" and lane != "devin":
            size = _size_hint(j, pf)
            why = batch_sessions.devin_route(repo, None if size == math.inf else size, BS_CFG)
            if why: ev("DEVIN_ROUTE %s %s -> %s" % (j, why, lane))
        if lane != f[2] and f[2] in LANES:
            FC_MOVES.append((j, f[2], lane))
            ev("FLEET_REBALANCE %s %s->%s (shared market: %s)" % (j, f[2], lane, (decision["override"] or {}).get("reason", "placement_moved")))
        f[2] = lane; line = "\t".join(f); s = slots[lane]
        # Persist at actual claim below, after prechecks and batch formation.
        if (len(launched) >= GATE["claim_limit"] or s.get("held") or lane in hold
                or running[lane] >= tgt(lane) or sum(running.values()) >= GCAP or j in alive or j in reaping or j in publishing):
            rest.append(line); seen.add(j); continue
        if lane == "omlx" and not OMLX_OK: rest.append(line); seen.add(j); continue
        # Weekly quota pacing: defer routine work ahead of its lane's reset
        # window; P0/critical lines may use the 95% critical reserve.
        if not lane_admission[lane]["critical" if j in urgent_jobs else "routine"]["admit"]:
            rest.append(line); seen.add(j); continue
        if lane == "codex-local":
            if _size_hint(j, pf) > 60:
                rest.append(line); seen.add(j); continue
            if tier == "mid" and local_mid >= LOCAL_MID_CAP: rest.append(line); seen.add(j); continue
            if local_ok is None:
                local_ok = _local_healthy()
                if not local_ok: ev("codex-local unhealthy (%s); codex-local jobs requeued this tick" % LOCAL_HEALTH)
            if not local_ok: rest.append(line); seen.add(j); continue
        wt = WTROOT + "/" + j
        if os.path.isdir(wt) and not (j in keep or (res and not res.startswith(("RESULT PR", "RESULT EMPTY")))):
            rest.append(line); seen.add(j); continue   # finished worktree awaiting reap: never double up
        seen.add(j)
        key = park_key(line, rd(pf))
        held = launch_hold(launch_state, j, launch_retry_key(j, pf), NOW)
        if held == "wait": rest.append(line); continue
        if held == "gave_up": continue   # budget spent on this exact line; a changed line or prompt resets it
        if parked(park_state, j, key, NOW):
            rest.append(line); continue
        # A due parked job must be checked even when optional prechecks ran out.
        # Defer it instead of accidentally launching unverified work.
        if j in park_state and (pc_n >= PC_MAX or over_budget()):
            rest.append(line); continue
        if repair_target(j, repo) or is_land_job(j):
            # Repairs and LAND sources cross freshness before claiming or batching.
            if pc_n >= PC_MAX or over_budget():
                rest.append(line); continue
            pc_n += 1
            freshness = land_freshness if is_land_job(j) else repair_freshness
            reason = freshness(j, repo, rd(pf), H, _run)
            if reason:
                metric(dict(event="outcome", state="DONE-NOOP", job=j, repo=repo, lane=lane,
                            reason=reason, launched=False))
                ev("DONE-NOOP %s [%s]" % (j, reason)); continue
        if empty_gate(j, repo, pf, lane): continue
        batch = None if bandit_mode == "enforce" else form_batch(f)
        if desktop_update_interlock.held(H):
            rest.append(line)
            continue
        if batch:   # leases first: a line another bundle already holds is dropped; too few left launches solo
            picked, blane, size = batch; area = picked[0]["area"]
            bid = batcher.batch_id(repo, area, [c["job"] for c in picked])
            batch_id0 = bid; held = [c for c in picked if batch_sessions.acquire_lease(RUN, c["job"], bid)]
            if len(held) != len(picked) and len(held) >= BS_CFG["min_lines"]:   # the member set, and so the id, changed:
                bid = batcher.batch_id(repo, area, [c["job"] for c in held])       # re-key each lease in place (atomic)
                held = [c for c in held if batch_sessions.rekey_lease(RUN, c["job"], batch_id0, bid)]
            if len(held) < BS_CFG["min_lines"]:
                for c in held: batch_sessions.release_lease(RUN, c["job"], bid)
                for c in picked: batch_sessions.release_lease(RUN, c["job"], batch_id0)
                batch = None
            else:
                picked = held; lane = blane
        if batch:
            if bid in ACTIVE_LAUNCHES:
                for c in picked: batch_sessions.release_lease(RUN, c["job"], bid)
                rest.append(line); continue
            tier = "work" if lane == "claude" else tier   # Sonnet orchestrates; hard lines get Opus subagents
            members = []
            for c in picked:
                model, why = batch_sessions.model_for(lane, c["tier"], c["prompt"], BS_CFG)
                members.append({"job": c["job"], "lane": c["lane"], "tier": c["tier"], "model": model, "model_reason": why,
                                "line": "\t".join(c["f"]), "prompt": c["prompt"]})
            pf = Q + "/prompts/" + bid + ".md"
            open(pf, "w").write(batch_sessions.render(bid, repo, area, members, WTROOT))
            jsave(Q + "/batches/" + bid + ".json", {"schema": batcher.SCHEMA, "id": bid, "repo": repo, "tier": tier, "lane": lane,
                  "area": area, "created_at": NOW, "size_target": size, "mode": "per-line", "members": members})
            for c in members:
                seen.add(c["job"])
                open(RUN + "/" + c["job"] + ".batch-attempts", "w").write(str(batch_attempts(c["job"]) + 1))
                metric({"event": "batch_claim", "job": c["job"], "batch": bid, "repo": repo, "lane": lane, "tier": c["tier"],
                        "area": area, "model": c["model"],
                        **({"lane_hint": c["lane"], "lane_override": "batch_session"} if c["lane"] != lane else {})})
            ev("BATCH %s %d tasks repo=%s area=%s lane=%s size_target=%d" % (bid, len(members), repo, area, lane, size))
            j = bid; s = slots[lane]; line = "\t".join([bid, repo, lane, tier, pf]); batches.append({"job": bid, "tasks": len(members)})
            batch = (members, lane, size)
        elif pc_n < PC_MAX and not over_budget():   # empty-run precheck (contrib/precheck.sh): no model call, fail open
            pc_n += 1; pc = precheck(j, repo, pf)
            if pc and pc[0] == 13:
                first = park(park_state, j, key, NOW, pc[0], pc[1])
                jsave(PARK_PATH, park_state)
                metric({"event": "precheck_parked", "job": j, "repo": repo,
                        "lane": lane, "code": 13, "reason": pc[1],
                        "retry_at": park_state[j]["retry_at"], "attempt": park_state[j]["count"]})
                if first:
                    ev("PARKED %s [precheck code=13 reason=%s]" % (j, pc[1]))
                rest.append(line); continue
            if j in park_state:
                park_state.pop(j); jsave(PARK_PATH, park_state)
            if not pc:   # pre-launch dupcheck (phm queue dupcheck --gate): skip a row that is already on master, warn on a likely one
                dc = dupcheck_gate(j, repo, pf)
                if dc and dc[0] == "skip":
                    pc = (DUPCHECK_CODE, dc[1])
                    metric({"event": "dupcheck_skip", "job": j, "repo": repo, "lane": lane, "reason": dc[1], "evidence": dc[2]})
                elif dc: add_check_line(pf, dc[1])
            if pc:
                open(Q + "/precheck-skips.tsv", "a").write("%s\t%s\t%d\t%s\n" % (TS, j, pc[0], pc[1]))
                metric({"event": "skipped_empty", "job": j, "repo": repo, "lane": lane, "code": pc[0]})
                ev("DONE-NOOP %s [precheck code=%d %s]" % (j, pc[0], pc[1])); continue
        if os.path.exists("%s/%s.publish" % (R, j)):   # relaunch on a kept worktree: archive old result
            os.replace("%s/%s.publish" % (R, j), "%s/%s.publish.prev-%d" % (R, j, NOW))
        if j in keep:
            keep.discard(j); open(Q + "/keep.txt", "w").write("\n".join(sorted(keep)) + "\n")
        for x in (".keptlogged", ".diskguard", ".phdrip", ".rc", ".timeout", ".maxruntime", ".bundled-in"):
            try: os.remove(RUN + "/" + j + x)
            except FileNotFoundError: pass
        identity = claim_identity(j, repo, pf)
        risk = waste_risk(UIA.get(lane), lane) if not batch else None
        boost = waste_boost(UIA.get(lane), lane, tier, view[lane], spec.get("max_tier")) if not batch and bandit_mode != "enforce" else None
        if boost and lane == "devin" and (market_models.get("devin." + boost[0]) or market_models.get("devin")) != (market_models.get("devin." + tier) or market_models.get("devin")):
            boost = None   # The cost receipt binds the selected model, not a differently priced tier.
        reason = boost[1] if boost else ("use-it-all %s waste risk: pool preferred" % risk if risk else None)
        requested_tier = tier
        if boost: tier = boost[0]
        for route_job in ([c["job"] for c in batch[0]] if batch else [j]):
            prior = route_state.get(route_job)
            if prior and not prior.get("assigned", True): prior = None
            hard_down = bool(prior and (work_market.hard_down(slots.get(prior["pool"], {}), prior["pool"] in hold)
                             or (not batch and retry_blocks.get(prior['pool']) == 'provider_authentication')))
            rec, why = route_decision(prior, lane, NOW, hard_down)
            if why and rec["pool"] != lane: raise RuntimeError("batch route violated hysteresis")
            rec.update(assigned=True, launched=True)
            route_state[route_job] = rec
        route_lk = qlock("market-claim")
        if route_lk is None:
            if batch: release_batch(j, "route lock busy", into=rest)
            else: rest.append(line)
            continue
        jsave(Q + "/route-state.json", route_state); route_lk.close()
        open(RUN + "/" + j + ".line", "w").write(line + "\n")
        open("%s/%s.launch" % (R, j), "w").close()  # discard the previous attempt before claiming
        open(RUN + "/" + j + ".dispatched", "w").write(str(int(NOW)))
        hashes = [request_hash(c['job'], repo, c['prompt']) for c in batch[0]] if batch else [digest]
        hashes = [h for h in hashes if h]
        # The job ledger says why a claim left its hinted lane; the full ranking stays in work-market.jsonl.
        override = decision["override"] if not batch and decision["override"] and decision["override"]["to"] == lane else None
        # Tick flock covers ledger replay, reservation and spawn: even a later
        # tick with no process/base evidence cannot launch this attempt twice.
        metric(dict(identity, event="claim", job=j, repo=repo, lane=lane, tier=tier, request_hashes=hashes, launch_dedupe=True,
                    **({"lane_hint": override["from"], "lane_override": override["reason"],
                        "lane_hint_blocked_by": override["preferred_lane_blocked_by"]} if override else {})))
        if bandit is not None:
            credit_claims[lane].append(NOW)
        env = {k: os.environ[k] for k in ("HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "LANG") if k in os.environ}
        launch_cmd = (["/usr/bin/python3", "-I", R + "/bin/local_job.py"] if lane in ("codex-local", "omlx")
                      else ["/bin/bash", BATCH_LAUNCH] if batch else ["/bin/bash", R + "/bin/launch.sh"])
        try:
            spawn(launch_cmd + [j, repo, lane, tier], stdin=open(pf),
                             stdout=open("%s/%s.launch" % (R, j), "w"), stderr=subprocess.STDOUT,
                             env=env, start_new_session=True, cwd=H)
        except OSError as e:   # EAGAIN/ENOMEM: the host is past its process or memory limit. Back off now, retry later.
            metric(dict(event="launch_terminal", job=j, reason="spawn-failed"))
            os.remove(RUN + "/" + j + ".dispatched")
            if batch: release_batch(j, "spawn failed", into=rest)   # members go back alone; the bundle id never queues
            else: rest.append(line)
            CONC["fork_failures"].append(NOW); ev("FORK_FAILED %s %s (concurrency backoff)" % (j, type(e).__name__))
            conc_adjusted(concurrency.backoff(CONC, NOW, "backoff fork", {"fork": ("danger", len(CONC["fork_failures"]))}, CONC_FLOOR, CONC_CEILING))
            GCAP = min(GCAP, global_cap()); continue
        claimed_requests.update((h, j) for h in hashes)
        recuts.launched(j, repo)
        if reason and "waste_reason" not in route_state[j]:
            route_state[j]["waste_reason"] = reason
            jsave(Q + "/route-state.json", route_state)
            ev("ROUTE_BOOST %s %s %s" % (j, lane, reason))
        if boost:
            tier_upgrades.append({"job": j, "lane": lane, "from_tier": requested_tier, "to_tier": tier, "reason": reason})
        if j.startswith("RQ-FIX-MAIN-"): fix_main_repos.add(repo)
        if target: drain_targets.add(target)
        fam = "codex" if lane.startswith("codex") and lane != "codex-local" else lane
        mj = jload(R + "/models.json", {}); model = mj.get(fam + "." + tier) or mj.get(fam)
        metric({"event": "launch", "job": j, "repo": repo, "lane": lane, "tier": tier, "model": model, "mem_free_pct": free, "swap_gb": swap,
                "batch_size": len(batch[0]) if batch else None,
                **({"lane_bandit": decision["lane_bandit"]} if not batch and "lane_bandit" in decision else {})})
        running[lane] += 1; local_mid += lane == "codex-local" and tier == "mid"; launched.append(j); ev("LAUNCH %s %s %s %s" % (j, repo, lane, tier))
    _waiting = [(market_specs[f[0]].get("preferred_lane"), market_rejects.get(f[0]))
                for f in (l.split("\t") for l in rest if not parked_row(l)) if f[0] in market_specs]
    _stopped = None
else:
    rest = lines
    _waiting = [(f[2] or None, None) for f in (l.split("\t") for l in rest if not parked_row(l))
                if len(f) >= 5 and JID.fullmatch(f[0]) and f[3] in TIERS]
    _stopped = "admission_stopped"
# Unfed capacity: executors left with free slots while runnable rows waited under another lane's hint.
# Counts and reason codes only. One audit row per tick, and only when some lane was unfed.
UNFED = work_market.unfed_capacity({l: {"running": running[l], "target": tgt(l), "held": bool(slots[l].get("held") or l in hold)}
                                    for l in LANES}, _waiting, _stopped)
if UNFED["unfed_lanes"]: market_metric(UNFED)
FC_MODE = "enforce" if FC_ENFORCE else "shadow"
FC_LEDGER = fc.ledger_record(NOW, BUS, PLAN, FC_MODE, W.mutations, FC_MOVES, fc.ambiguous_holds(slots, LANES),
                             shadow=PLAN_WOULD if PLAN_WOULD is not PLAN else None)
fc.append_ledger(MD + "/fleet-controller.jsonl", FC_LEDGER)
# Reconcile concurrent parked-row rewrites as well as appended rows.
lk = qlock("dispatchd-write", 30)
if lk is None:
    # RQ-BATCH-SESSIONS-2: requeued lines (held launches, released bundle members, last tick's carry-over) exist only
    # in memory until ready.tsv is rewritten. Carry the ones not launched or re-leased this tick to the next tick.
    _carry = [l for l in requeue if l.split("\t")[0] not in launched and not os.path.exists(RUN + "/" + l.split("\t")[0] + ".batched")]
    if _carry: open(_REQUEUE_PENDING, "a").write("".join(l + "\n" for l in _carry))
    log("ready.lock busy; ready.tsv rewrite skipped (launched jobs stay guarded by alive/worktree checks; %d requeued lines carried over)" % len(_carry))
    raise SystemExit(0)
from collections import Counter
current = rd(Q + "/ready.tsv").splitlines()
old_counts, current_counts = Counter(_raw), Counter(current)
removed = old_counts - current_counts
survivors = []
for l in rest:
    if parked_row(l) and removed[l]: removed[l] -= 1
    else: survivors.append(l)
rest = survivors
added = current_counts - old_counts
for l in current:
    if added[l] and l.strip() and not l.startswith("#"):
        rest.append(l); added[l] -= 1
t = Q + "/ready.tsv.tmp"; open(t, "w").write("".join(l + "\n" for l in rest)); os.replace(t, Q + "/ready.tsv")
lk.close()
jsave(Q + "/slots.json", {lane: dict(entry, floor=_stored_floors[lane]) if lane in _stored_floors else entry
                         for lane, entry in slots.items()})
concurrency.save(CONC_PATH, CONC)

# Finished-worktree discovery/sorting runs at most every ten minutes. Drain the
# cached priority list after launches each tick so cadence cannot throttle merges.
# Terminal cleanup is independent of publishing, even when publish is held.
# Helpers are installed only through reviewed host machinery; never run repo copies.
_disk_stamp = Q + "/.disk-maintenance.stamp"
if not desktop_update_interlock.held(H) and (not os.path.exists(_disk_stamp) or NOW - os.path.getmtime(_disk_stamp) >= 600):
    open(_disk_stamp, "w").close()
    for _helper, _args in [("disk-growth.py", ["--json"])] + [
            ("wt_closed_prune.py", ["--apply", "--json", "--wtroot", root])
            for root in (WTROOT, R + "/wt") if os.path.isdir(root)]:
        _script = R + "/bin/" + _helper
        if os.path.isfile(_script) and not os.path.islink(_script):
            try:
                with os.fdopen(os.open(Q + "/disk-maintenance.log", os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "a") as _output:
                    spawn([sys.executable, "-I", "-B", _script] + _args, stdin=subprocess.DEVNULL,
                          stdout=_output, stderr=subprocess.STDOUT, start_new_session=True)
            except OSError: log("disk maintenance unavailable: " + _helper)
# Stamp before
# starting so a timeout does not cause a costly retry on every dispatcher tick.
_reap_stamp = Q + "/.worktree-reap.stamp"
_reap_cache = Q + "/worktree-reap-candidates.json"
_reap_candidates = jload(_reap_cache, [])
if not isinstance(_reap_candidates, list): _reap_candidates = []
_reap_candidates = [p for p in _reap_candidates if isinstance(p, str) and os.path.dirname(p) == R and p.endswith(".base")]
tick_phase("worktree_reap", gate_limit("WORKTREE_REAP_BUDGET_S", 15))
_requeue_written = len(requeue)
try:
    # RQ-DISPATCHD-AUTOPUBLISH-1214: the cache is a priority order, never the membership. The full sort below is
    # stamped before it starts and saved only when it finishes, so a sort that overran its budget used to leave the
    # previous list in place for every later tick: a job that finished after the last complete sort was never a
    # candidate, so it got no finish row and no publisher. Membership now follows the .base files on every tick
    # (one glob, no per-job reads): vanished entries drop out and new ones join behind the cached order, priority
    # buckets first, until the next complete sort places them.
    _reap_cached = list(_reap_candidates)
    _reap_live = set(glob.glob(R + "/*.base")); _reap_known = set(_reap_candidates)
    _reap_candidates = [p for p in _reap_candidates if p in _reap_live] + sorted(
        _reap_live - _reap_known, key=lambda p: (_bucket(os.path.basename(p)[:-5]), p))
    if _reap_candidates != _reap_cached: jsave(_reap_cache, _reap_candidates)
    if not os.path.exists(_reap_stamp) or NOW - os.path.getmtime(_reap_stamp) >= 600:
        open(_reap_stamp, "w").close()
        _reap_candidates = sorted(_reap_candidates, key=_prio)
        jsave(_reap_cache, _reap_candidates)
    reap_worktrees()
except MaintenanceDeadline:
    log("worktree maintenance budget exhausted; deferred")
# Bundle lines that did not finish go back to ready.tsv now, appended under the same lock every writer uses.
_late = requeue[_requeue_written:]
if _late:
    _lk = qlock("dispatchd-requeue", 30)
    if _lk is None: open(_REQUEUE_PENDING, "a").write("".join(l + "\n" for l in _late))
    else:
        with open(Q + "/ready.tsv", "a") as f: f.write("".join(l + "\n" for l in _late))
        _lk.close()
tick_phase("status", 15)
if rate_parked: _ph_open_prs()

# ---- verified completion (RQ-SWE5-VERIFY-METRIC; mirror of src/core/fleet/agent-activity.ts foldVerifiedCompletion — keep in sync)
# A task counts as verified complete only when an independent check confirms it: the reconciled
# GitHub state of the PR it published (MERGED/CLOSED via metrics-outcomes), never the worker's own
# "done" report, a non-empty finish, or a publish event alone. Claims: `published` (non-batch job
# published >=1 github PR url in-window), `batch-member` (task_outcome done; resolves through the
# batch session's published PRs), `outcome` (bare outcome row, no publish observed). Coordination
# failures: duplicates (one attempt >1 PR, or one PR claimed by >1 job), false completions (every
# published PR CLOSED), unauthorized actions (PR repo != the job's routed repo). RQ-BATCH-* session
# jobs are infrastructure: their publishes resolve member claims but never form claims themselves.
VC_WINDOW_S = 24 * 3600
VC_LIFECYCLE = {"enqueue", "claim", "batch_claim", "queued", "launch", "finish", "publish", "outcome", "task_outcome"}
VC_QUEUE = {"enqueue", "claim", "batch_claim", "queued", "launch"}
VC_RESOLVED = {"MERGED", "CLOSED", "OPEN"}
VC_PR = re.compile(r"^https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([1-9][0-9]*)/?$", re.I)
VC_JOB = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$")
VC_LANE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$")
VC_LABEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$")
VC_BATCH_PREFIX = "RQ-BATCH-"
VC_MAX_DETAIL = 20

def _vc_pick(row, *keys):
    for k in keys:
        v = row.get(k)
        if isinstance(v, str) and v.strip(): return v.strip()
    return None

def _vc_num(row, *keys):
    for k in keys:
        v = row.get(k)
        if isinstance(v, bool): continue
        if isinstance(v, (int, float)) and math.isfinite(v): return v
        if isinstance(v, str) and v.strip():
            try: return float(v)
            except ValueError: pass
    return None

def _vc_ts(value):
    """ISO-8601 ts -> epoch seconds; None when absent/unparseable. Offset-aware; naive reads as local."""
    if not isinstance(value, str): return None
    s = value.strip()
    if not s: return None
    try:
        d = datetime.datetime.fromisoformat(s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s)
    except ValueError:
        m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2})(\d{2})$", s)   # -0500 without colon
        if not m: return None
        try: d = datetime.datetime.fromisoformat(m.group(1) + m.group(2) + ":" + m.group(3))
        except ValueError: return None
    try:
        return d.timestamp() if d.tzinfo is not None else time.mktime(d.timetuple()) + d.microsecond / 1e6
    except (OverflowError, OSError, ValueError): return None

def _vc_event(row):
    """Lifecycle event name, or None for operational rows. Eventless producer/reconciler rows
    infer from phase (eval-report/batcher convention): PUBLISHED -> publish, MERGED/CLOSED/OPEN -> outcome."""
    ev = _vc_pick(row, "event", "type", "kind")
    if ev is not None:
        if ev == "published": return "publish"
        return ev if ev in VC_LIFECYCLE else None
    ph = _vc_phase(row)
    if ph == "PUBLISHED": return "publish"
    if ph in ("MERGED", "CLOSED", "OPEN"): return "outcome"
    return None

def _vc_phase(row):
    v = _vc_pick(row, "outcome", "state", "status")
    return v.upper() if v else None

def _vc_pr(row):
    """Canonical PR identity (lowercase owner/repo key + repoLc) or None."""
    for k in ("url", "pr_url", "prUrl", "pr", "html_url"):
        v = row.get(k)
        if isinstance(v, str) and len(v) <= 512:
            m = VC_PR.match(v.strip())
            if m:
                o, r, n = m.group(1).lower(), m.group(2).lower(), m.group(3)
                return "https://github.com/%s/%s/pull/%s" % (o, r, n), "%s/%s" % (o, r)
    return None

def _vc_bounded(value, rx):
    return value if value is not None and rx.match(value) else None

def _vc_fresh():
    return {"boundary": float("-inf"), "finish": None, "publish_ts": None, "publish_lane": None,
            "urls": [], "url_set": set(), "task_outcome": None, "batch_id": None,
            "job_outcome": None, "outcome_ts": None, "lane": None, "repo": None}

def _vc_terminal(a):
    return a["finish"] is not None or a["publish_ts"] is not None or a["outcome_ts"] is not None or a["task_outcome"] is not None

def _vc_last_boundary(a):
    return max((a["finish"] or {}).get("ts", 0), a["publish_ts"] or 0, a["outcome_ts"] or 0, (a["task_outcome"] or {}).get("ts", 0))

def _vc_merge_meta(a, row):
    lane = _vc_bounded(_vc_pick(row, "lane", "pool"), VC_LANE)
    repo = _vc_bounded(_vc_pick(row, "repo"), VC_LABEL)
    if a["lane"] is None and lane: a["lane"] = lane
    if a["repo"] is None and repo: a["repo"] = repo

def _vc_url_edge(url_jobs, url, job, ts):
    by_job = url_jobs.setdefault(url, {})
    if job not in by_job or ts < by_job[job]: by_job[job] = ts

def _vc_verdict(urls, url_states):
    """MERGED wins; all-CLOSED fails; anything unresolved stays pending."""
    merged = closed = unresolved = False
    for u in urls:
        s = url_states.get(u)
        if s == "MERGED": merged = True
        elif s == "CLOSED": closed = True
        else: unresolved = True
    if merged: return "verified"
    if closed and not unresolved: return "failed"
    return "pending"

def _vc_repo_match(routed, url_repo_lc):
    """routed 'owner/name' matches exactly; basename routes match the repo name only."""
    r = routed.strip().lower()
    return r == url_repo_lc if "/" in r else r == url_repo_lc.rsplit("/", 1)[-1]

def verified_completion(mets, now, missing=False):
    cutoff = now - VC_WINDOW_S
    url_states, url_jobs, claim_urls = {}, {}, {}
    jobs, dropped = {}, 0
    for row in mets:
        if not isinstance(row, dict): dropped += 1; continue
        ev = _vc_event(row)
        if ev is None: continue
        job = _vc_pick(row, "job", "job_id", "jobId", "id")
        ts = _vc_ts(_vc_pick(row, "ts", "at", "time", "timestamp", "mergedAt", "closedAt", "recordedAt", "updatedAt"))
        if job is None or not VC_JOB.match(job) or ts is None: dropped += 1; continue
        j = jobs.setdefault(job, {"attempts": [], "current": _vc_fresh(), "repo": None})
        a = j["current"]
        if ev in VC_QUEUE:
            if _vc_terminal(a) and ts >= _vc_last_boundary(a):
                j["attempts"].append(a); a = j["current"] = _vc_fresh()
            if ts > a["boundary"]: a["boundary"] = ts
            _vc_merge_meta(a, row)
            if ev == "batch_claim":
                b = _vc_bounded(_vc_pick(row, "batch", "batch_id", "batchId"), VC_JOB)
                if b and a["batch_id"] is None: a["batch_id"] = b
            repo = _vc_bounded(_vc_pick(row, "repo"), VC_LABEL)
            if repo: j["repo"] = repo
            continue
        if ev == "publish":
            pr = _vc_pr(row); phase = _vc_phase(row)
            if phase in VC_RESOLVED:
                # Reconciler resolution row: PR state + claim evidence, never a new claim or attempt state.
                if pr: url_states[pr[0]] = phase; _vc_url_edge(url_jobs, pr[0], job, ts)
                continue
            if ts < a["boundary"]: continue
            if pr:
                if pr[0] not in a["url_set"]:
                    a["url_set"].add(pr[0]); a["urls"].append(pr[0])
                    claim_urls.setdefault(job, set()).add(pr[0])
                _vc_url_edge(url_jobs, pr[0], job, ts)
                if a["publish_ts"] is None:
                    a["publish_ts"] = ts
                    a["publish_lane"] = _vc_bounded(_vc_pick(row, "lane", "pool"), VC_LANE)
            _vc_merge_meta(a, row)
            continue
        if ev == "outcome":
            pr = _vc_pr(row); phase = _vc_phase(row) or "RECORDED"
            # A url's reconciled state is a fact about the PR, not the attempt: github timestamps can
            # predate a requeue boundary, so url_states/claim evidence update before the attempt guard.
            if pr: url_states[pr[0]] = phase; _vc_url_edge(url_jobs, pr[0], job, ts)
            if ts >= a["boundary"]:
                if not pr and (a["job_outcome"] is None or ts >= a["job_outcome"]["ts"]):
                    a["job_outcome"] = {"state": phase, "ts": ts}
                if a["outcome_ts"] is None or ts >= a["outcome_ts"]: a["outcome_ts"] = ts
                _vc_merge_meta(a, row)
            continue
        if ts < a["boundary"]: continue
        if ev == "finish":
            if a["finish"] is None:
                code = _vc_num(row, "exit_code", "exitCode")
                a["finish"] = {"ts": ts, "ok_nonempty": code == 0 and row.get("empty") is not True}
            _vc_merge_meta(a, row)
            continue
        # task_outcome — batch member result from the session's BRIDGE_NOTES.
        o = _vc_pick(row, "outcome")
        if o is not None and (a["task_outcome"] is None or ts >= a["task_outcome"]["ts"]):
            b = _vc_bounded(_vc_pick(row, "batch", "batch_id", "batchId"), VC_JOB) or a["batch_id"]
            a["task_outcome"] = {"outcome": o.lower(), "batch": b, "ts": ts}
        if a["outcome_ts"] is None or ts >= a["outcome_ts"]: a["outcome_ts"] = ts
        _vc_merge_meta(a, row)

    claims, multi_pr = [], set()
    completed_unpublished = 0
    for job, j in jobs.items():
        is_batch = job.startswith(VC_BATCH_PREFIX)
        wurls = set(); has_done = has_resolved = ok_finish = False
        for att in j["attempts"] + [j["current"]]:
            if att["publish_ts"] is not None and att["publish_ts"] >= cutoff: wurls.update(att["urls"])
            if att["finish"] and att["finish"]["ok_nonempty"] and att["finish"]["ts"] >= cutoff: ok_finish = True
            if att["task_outcome"] and att["task_outcome"]["outcome"] == "done": has_done = True
            if att["job_outcome"] and att["job_outcome"]["state"] in ("MERGED", "CLOSED"): has_resolved = True
            if is_batch: continue   # batch sessions are infrastructure, not tasks
            if att["publish_ts"] is not None and att["publish_ts"] >= cutoff and att["urls"]:
                claims.append({"job": job, "kind": "published", "lane": att["publish_lane"] or att["lane"],
                               "ts": att["publish_ts"], "verdict": _vc_verdict(att["urls"], url_states)})
            to = att["task_outcome"]
            if to and to["outcome"] == "done" and to["ts"] >= cutoff:
                bus = claim_urls.get(to["batch"]) if to["batch"] else None
                claims.append({"job": job, "kind": "batch-member", "lane": att["lane"], "ts": to["ts"],
                               "verdict": _vc_verdict(bus, url_states) if bus else "pending"})
            jo = att["job_outcome"]
            if (not att["urls"] and (not to or to["outcome"] != "done") and jo
                    and jo["state"] in ("MERGED", "CLOSED") and jo["ts"] >= cutoff):
                claims.append({"job": job, "kind": "outcome", "lane": att["lane"], "ts": jo["ts"],
                               "verdict": "verified" if jo["state"] == "MERGED" else "failed"})
        if len(wurls) > 1: multi_pr.add(job)
        if not is_batch and ok_finish and not claim_urls.get(job) and not has_done and not has_resolved:
            completed_unpublished += 1

    by_lane, false_jobs = {}, set()
    kind_count = {"published": 0, "batch_members": 0, "outcomes": 0}
    eligible = verified = failed = pending = 0
    for c in claims:
        eligible += 1
        kind_count[{"published": "published", "batch-member": "batch_members", "outcome": "outcomes"}[c["kind"]]] += 1
        if c["verdict"] == "verified": verified += 1
        elif c["verdict"] == "failed": failed += 1; false_jobs.add(c["job"])
        else: pending += 1
        lane = _vc_bounded(c["lane"], VC_LANE) or "unknown"
        r = by_lane.setdefault(lane, {"eligible": 0, "verified": 0, "failed": 0, "pending": 0})
        r["eligible"] += 1
        if c["verdict"] == "verified": r["verified"] += 1
        elif c["verdict"] == "failed": r["failed"] += 1
        else: r["pending"] += 1

    # Duplicate + unauthorized evidence: in-window url->job edges.
    shared, unauthorized_jobs = {}, set()
    shared_pr_urls = unauthorized_actions = 0
    for url, by_job in url_jobs.items():
        jobs_in_window = {job for job, ts in by_job.items() if ts >= cutoff}
        if len(jobs_in_window) > 1: shared_pr_urls += 1; shared[url] = jobs_in_window
        repo_lc = url[len("https://github.com/"):url.rindex("/pull/")]
        for job in jobs_in_window:
            routed = jobs.get(job, {}).get("repo")
            if routed and not _vc_repo_match(routed, repo_lc):
                unauthorized_actions += 1; unauthorized_jobs.add(job)

    return {"schema": "dispatchd.verified-completion.v1", "window_hours": VC_WINDOW_S // 3600,
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "source_state": "missing" if missing else ("degraded" if dropped else "healthy"),
            "scanned": len(mets), "dropped": dropped, "truncated": False,
            "eligible": eligible, "verified": verified, "failed": failed, "pending": pending,
            "rate": round(verified / (verified + failed), 3) if verified + failed else None,
            "claims": kind_count, "completed_unpublished": completed_unpublished,
            "duplicates": {"multi_pr_jobs": len(multi_pr), "shared_pr_urls": shared_pr_urls},
            "false_completions": failed, "unauthorized_actions": unauthorized_actions,
            "by_lane": by_lane,
            "detail": {"false_completion_jobs": sorted(false_jobs)[:VC_MAX_DETAIL],
                       "multi_pr_jobs": sorted(multi_pr)[:VC_MAX_DETAIL],
                       "shared_pr_urls": sorted(shared)[:VC_MAX_DETAIL],
                       "unauthorized_jobs": sorted(unauthorized_jobs)[:VC_MAX_DETAIL]}}

# ---- (d) status
qdepth = {l: 0 for l in LANES}
for l in rest:
    f = l.split("\t")
    if not parked_row(l) and len(f) >= 3 and f[2] in qdepth: qdepth[f[2]] += 1
pubs = []
for p in glob.glob(R + "/*.publish"):
    if NOW - os.path.getmtime(p) > 86400: continue
    m = re.search(r"RESULT PR (https://github.com/\S+/pull/\d+)", rd(p))
    if m: pubs.append((os.path.getmtime(p), os.path.basename(p)[:-8], m.group(1)))
pubs.sort(reverse=True)
# A legacy mkdir marker proves a claim, not an active reaper. Preserve it until
# all writers support fenced recovery; make that unknown ownership visible.
reap_markers = {os.path.basename(p)[:-8] for p in glob.glob(RUN + "/*.reaping")}
active_reaping = publish_processes | {j for j in reap_markers if _reap_starting(j)}
reap_blocked = [{"job": j, "reason": "ownership-unknown"} for j in sorted(reap_markers - active_reaping) if JID.fullmatch(j)]
for item in reap_blocked: ev("REAP_SKIP %s %s" % (item["reason"], item["job"]))
evs = logtail(EV, 65536).splitlines()[-25:]   # tail read: the events log grows unbounded
st = {"schema": "dispatchd.status.v1", "last_tick": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "paused": pause or None,
      "mem_free_pct": free, "swap_gb": round(swap, 2) if swap is not None else None,
      "autopilot": AP,
      "fleet_controller": {"mode": FC_MODE, "phases": "".join(sorted(FC_PHASES)), "shed_level": PLAN["level"], "shed": PLAN["level_name"],
                           "would_shed_level": PLAN_WOULD["level"], "reasons": PLAN_WOULD["reasons"], "objective_score": FC_LEDGER["objective_score"],
                           "reroutes": len(FC_MOVES), "ledger": "metrics/fleet-controller.jsonl", "ambiguous_holds": FC_LEDGER["ambiguous_holds"]},
      "lanes": {l: {"running": running[l], "target": slots[l]["target"], "floor": slots[l]["floor"],
                    "effective_target": tgt(l), "ceiling": slots[l]["ceiling"], "hard_cap": slots[l]["hard_cap"], "held": bool(slots[l].get("held") or l in hold),
                    "queued": qdepth[l], **({"healthy": OMLX_OK} if l == "omlx" else {})} for l in LANES},
      "queue_depth": len(rest), "invalid_queue_lines": bad, "launched_this_tick": launched,
      "tier_upgrades_this_tick": tier_upgrades,
      "unfed_capacity": UNFED,
      "use_it_all_behind": {l: pace_behind(UIA.get(l)) for l in LANES},
      "reaping": sorted(active_reaping), "reap_blocked": reap_blocked, "kept_worktrees": sorted(kept),
      "publishes_24h": len(pubs), "recent_publishes": [{"job": j, "url": u} for _, j, u in pubs[:20]],
      "recent_events": evs,
      "concurrency": {"cap": CONC["cap"], "floor": CONC_FLOOR, "ceiling": CONC_CEILING, "zones": CONC.get("zones"),
                      "trouble_cap": CONC.get("trouble_cap"), "settled_6h": concurrency.settled(CONC, NOW),
                      "last_adjustment": (CONC["history"] or [None])[-1]},
      "batching": {"enabled": BATCHING, "launched_this_tick": batches,
                   "size_target": {l: batcher.size_for(batch_tuning, l) for l in batcher.BATCH_LANES}}}
# budget per lane: overrides file (Grok Bot writes Mason's readings) + log-derived token burn
ov = _BUDGET_OV; budget = {}
mets = JOBS_RAW
def epoch(t):
    try: return time.mktime(time.strptime(t[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception: return 0
for l in LANES:
    o = dict(ov.get(l, {}))
    tok6 = sum((m.get("tokens_total") or 0) for m in mets if m.get("event") == "finish" and m.get("lane") == l and NOW - epoch(m.get("ts", "")) < 6 * 3600)
    o["tokens_per_hour_6h"] = int(tok6 / 6)
    bph = o.get("burn_pct_per_hour")
    if o.get("weekly_used_pct") is not None and bph:
        o["projected_exhaustion"] = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(NOW + (100 - o["weekly_used_pct"]) / bph * 3600))
    o.setdefault("projected_exhaustion", None); o["burn_per_hour"] = bph
    for k in ("weekly_used_pct", "credits_remaining", "reset_at", "source"): o.setdefault(k, None)
    budget[l] = o
try:
    budget["claude-api"].update(REPORT_F.result() or {})
except Exception: pass
st["budget"] = budget
# 24h rollup by lane and tier
out = {}
for m in mets:
    if m.get("event") == "outcome": out[m.get("url")] = m
pubj = {m["job"]: m.get("url") for m in mets if m.get("event") == "publish" and m.get("url")}
L24 = [m for m in mets if m.get("event") == "launch" and NOW - epoch(m.get("ts", "")) < 86400]
fin = {m["job"]: m for m in mets if m.get("event") == "finish"}
def roll(key):
    g = {}
    for m in L24:
        k = m.get(key); r = g.setdefault(k, {"jobs": 0, "finished": 0, "empty": 0, "empty_no_diff": 0, "empty_error": 0, "empty_unknown": 0,
                                           "merged": 0, "tokens_merged": 0, "ttm": []})
        r["jobs"] += 1; f = fin.get(m["job"])
        if f:
            r["finished"] += 1; r["empty"] += 1 if f.get("empty") else 0
            # rows written before empty_class existed are classified from their own exit_code/pool_error
            ec = f.get("empty_class") or classify_empty(f.get("empty") is True or None, f.get("exit_code"), f.get("pool_error"))
            if ec: r["empty_" + ec] += 1
        o = out.get(pubj.get(m["job"]))
        if o and o.get("state") == "MERGED":
            r["merged"] += 1; r["tokens_merged"] += (f or {}).get("tokens_total") or 0
            if o.get("ttm_s") is not None: r["ttm"].append(o["ttm_s"])
    for k, r in g.items():
        t = sorted(r.pop("ttm")); r["median_ttm_s"] = t[len(t) // 2] if t else None
        r["merge_rate"] = round(r["merged"] / r["finished"], 3) if r["finished"] else None
        tm = r.pop("tokens_merged"); r["tokens_per_merged_pr"] = int(tm / r["merged"]) if r["merged"] else None
        r["empty_rate"] = round(r["empty"] / r["finished"], 3) if r["finished"] else None
        # the lane-penalizing share: only empties that carry an infra failure; no_diff empties are healthy runs
        r["empty_error_rate"] = round(r["empty_error"] / r["finished"], 3) if r["finished"] else None
    return g
st["rollup_24h"] = {"by_lane": roll("lane"), "by_tier": roll("tier")}
st["verified_completion"] = verified_completion(mets, NOW, missing=not os.path.exists(MD + "/jobs.jsonl"))
stamp = MD + "/.outcomes.stamp"
if not desktop_update_interlock.held(H) and (not os.path.exists(stamp) or NOW - os.path.getmtime(stamp) > 600):
    open(stamp, "w").close()
    spawn(["/bin/bash", R + "/bin/metrics-outcomes.sh"], stdin=subprocess.DEVNULL, stdout=open(MD + "/outcomes.log", "a"),
                     stderr=subprocess.STDOUT, start_new_session=True)
# REPO-REAP-1: standing repo-content reaper, detached, at most every 30 min, never while paused. This call never passes
# --apply, so it is always a dry-run; going live is a separate Security-pinned change. Disable with $R/REPO_REAP_OFF.
_rr, _rs = R + "/bin/repo_reap.py", Q + "/.repo-reap.stamp"
if os.path.isfile(_rr) and not pause and not os.path.exists(R + "/REPO_REAP_OFF") and (not os.path.exists(_rs) or NOW - os.path.getmtime(_rs) > 1800):
    open(_rs, "w").close()
    _rcfg = R + "/repo-reap.json"
    spawn([sys.executable, "-I", "-B", _rr, "run"] + (["--config", _rcfg] if os.path.exists(_rcfg) else []), stdin=subprocess.DEVNULL,
          stdout=open(Q + "/repo-reap.log", "a"), stderr=subprocess.STDOUT, start_new_session=True)
_at_cap = "at_cap running %d >= cap %d" % (sum(running.values()), GCAP) if sum(running.values()) >= GCAP else None
_block = [x for x in (_now_reason, "paused" if pause else None, _at_cap) if x]   # same verdict `phm pool admission` computes
adm = {"schema": "dispatchd.admission.v2", "ts": st["last_tick"], "admit": not _block, "gate_reason": _now_reason, "warnings": GATE["warnings"], "reason": "; ".join(_block) or None,
       "disabled": GATE["disabled"], "load1": GATE["load1"], "ncpu": GATE["ncpu"], "load_max": GATE["load_max"], "procs": GATE["procs"], "worktrees": GATE["worktrees"],
       "daemon_tick_age_s": GATE["daemon_tick_age_s"], "local_mid_cap": LOCAL_MID_CAP, "local_mid": local_mid, "codex_local_healthy": local_ok, "cap": GCAP, "running": sum(running.values()), "hard_cap": slots.get("hard_cap"), "install_lock_holder": _install_holder(),
       "concurrency_cap": CONC["cap"], "concurrency_floor": CONC_FLOOR, "concurrency_ceiling": CONC_CEILING, "concurrency_zones": CONC.get("zones"),
       "lanes": lane_admission}
adm.update({k: v for k, v in GATE.items() if k != "tripped"})
adm["decision"] = "stop" if _block else "admit"
jsave(Q + "/admission.json", adm); st["admission"] = adm
observe_typed_route(GATE, slots, running, lines)
jsave(Q + "/status.json", st)
log("tick run=%s q=%d launched=%d reap=%d pause=%s wall=%.0fs" % (json.dumps(running), len(rest), len(launched), nreap, bool(pause), time.time() - NOW))
