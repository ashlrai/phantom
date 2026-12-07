"""Shared-pool job router (Mason t1269u, Nov 1 2026). Jobs are not bound to a lane: at launch time
pick(...) chooses the resource for each job from live state. Pure function, no network, no secrets.

Score per available resource (higher wins):
  + headroom: free slots / target (0..1) * 3
  + burn-before-reset: usage_left_frac / max(hours_to_reset, 1)   (use what resets soonest, spread the rest)
  + capability fit: tier frontier/work need a strong resource; local and claude-api only take mid/fast
  + small stickiness to the job's original lane (+0.3) so stable queues do not churn
Unavailable = held, in HOLD, at target, local unhealthy, or memory PAUSE (handled by caller).
Critical jobs (REL/FIXUP/LAND/RECUT/DESK, or tier frontier) may take any strong resource and never wait.
Pinned jobs (queue/PINNED ids, or a 6th ready.tsv field 'pin') keep their lane.
Resource facts come from queue/resources.json (optional): {lane: {"used_frac":0..1, "reset_epoch":N}}.
Balance gate (POOL-GATE-1): state/pools-balance.json (Eng Ops reader, see POOLS-BALANCE.md) marks lanes exhausted for the
tick via pool_balance.py. Promo credit lanes fail closed: no fresh balance plus a confirmed hard limit means no work.
"""
import json, os, re, time
STRONG = ("codex-personal", "codex-cmp", "claude", "devin")
WEAK_OK = ("codex-local", "claude-api")
# Cost weight per resource (t1297u, Nov 1): lower = cheaper; prepaid/local/flat-rate first, Ultra-adjacent lanes last.
# Override per lane with resources.json {lane: {"cost": N}}. Score subtracts COST_K * cost on fast/mid/default; frontier ignores cost.
COST = {"codex-local": 0.0, "claude": 1.0, "claude-api": 1.5, "codex-personal": 1.5, "devin": 2.0, "codex-cmp": 3.0}
COST_K = 1.5
CRIT = re.compile(r"^(RQ-)?(REL|FIXUP|LAND|RECUT|DESK)[-_]")

def _gated(res, q):
    """res with balance-gated lanes marked exhausted. If pool_balance.py cannot load, promo lanes stay blocked (fail closed)."""
    try:
        import importlib.util as iu
        sp = iu.spec_from_file_location("pool_balance", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pool_balance.py"))
        pb = iu.module_from_spec(sp); sp.loader.exec_module(pb)
        path = pb.default_path(q)
        doc, _why = pb.read(path)
        max_age, skew = pb.freshness(doc)
        return pb.apply(res, pb.blocked_lanes(path, max_age=max_age, skew=skew))
    except Exception:
        return dict(res, **{l: dict(res.get(l) or {}, used_frac=1.0, pool_gate="pool_balance unavailable", pool_gate_hard=True) for l in ("claude-api", "codex-api")})

def load(q):
    try: res = json.load(open(q + "/resources.json"))
    except Exception: res = {}
    if not isinstance(res, dict): res = {}
    res = _gated(res, q)
    try: pinned = set(open(q + "/PINNED").read().split())
    except Exception: pinned = set()
    return res, pinned

def _num(v, default):
    """Numeric resource fact or default when missing/null/garbage (null reset_epoch = unknown, Core Nov 9)."""
    try: return default if v is None else float(v)
    except (TypeError, ValueError): return default

def critical(j, tier): return bool(CRIT.match(j)) or tier == "frontier"

def reserved(j, res):
    """No automatic reserve: only an observed exhausted subscription prevents new work.

    Mason's current policy uses the full included allowance before its actual reset.
    Work is prioritized for useful outcomes separately, without withholding capacity.
    """
    u = _num((res.get("codex-personal") or {}).get("used_frac"), 0.0)
    return u >= 1.0

# ROUTER-NOGH (leader n21x, Nov 20): the claude sandbox cannot run gh (claude.sb denies ~/.config/gh). Rows that
# orch-ingest moved off claude for that reason (RED*/RECUT*, ORCH-NOGH) sit on codex-personal; with Codex at
# used_frac 1.0, reserved() skips it and pick() sent them straight back to claude, where REDTESTFIXC696-698 and
# REDTYPEFIXC697 each ended EMPTY in ~28 s (claude empty_rate 0.90). pick() now never chooses claude for a job whose
# prompt runs a backticked gh command, or whose id is RQ-PHX-RECUT*/RED*. Unreadable prompt fails open.
# Rollback: bin/router.py.bak-n21x.
NEEDS_GH = re.compile(r"`gh (pr|api|issue|run|release|search|repo)\b")
GH_ID = re.compile(r"^RQ-PHX-(RECUT|RED)")
def needs_gh(j, fields):
    if GH_ID.match(j): return True
    try:
        with open(fields[4]) as fh: return bool(NEEDS_GH.search(fh.read(65536)))
    except Exception: return False

def pick(j, tier, lane0, fields, avail, res, pinned, now=None):
    """avail: {lane: (free_slots, target)} for lanes able to launch right now. Returns lane or None (wait)."""
    now = now or time.time()
    if j in pinned or (len(fields) > 5 and fields[5] == "pin"):
        if (res.get(lane0) or {}).get("pool_gate_hard"): return None   # promo credit is never spent unconfirmed, pinned or not
        return lane0 if lane0 in avail else None
    crit = critical(j, tier); best, bs = None, -1e9
    _gh = None
    for l, (free, tgt) in avail.items():
        if free <= 0: continue
        if l == "claude":
            if _gh is None: _gh = needs_gh(j, fields)
            if _gh: continue
        if l == "codex-personal" and reserved(j, res): continue
        if l in WEAK_OK and tier in ("frontier", "work") : continue
        if l == "codex-local" and crit: continue
        r = res.get(l) or {}; left = 1 - _num(r.get("used_frac"), 0.5)
        if left <= 0: continue   # exhausted or invalid (e.g. claude-api used_frac 1.0) never takes work
        cost = _num(r.get("cost"), COST.get(l, 2.0)); cw = 0 if tier == "frontier" else COST_K * cost
        hrs = max((_num(r.get("reset_epoch"), now + 5 * 86400) - now) / 3600, 1)   # unknown reset -> neutral 5-day horizon
        sc = 3 * free / max(tgt, 1) + 10 * left / hrs + (0.3 if l == lane0 else 0) + (0.5 if crit and l in STRONG else 0) - cw
        if sc > bs: best, bs = l, sc
    return best
