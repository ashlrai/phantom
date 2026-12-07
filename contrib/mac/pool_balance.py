"""Balance gate for the shared-pool router (POOL-GATE-1).

Eng Ops' read-only balance reader writes state/pools-balance.json (schema pools-balance.v1, see POOLS-BALANCE.md). The
router asks this module which lanes may not take new work and treats those lanes as exhausted for the tick.

Rules, all fail closed for promo credit and fail open (current routing) for everything else:
  * A promo pool (builtin map below, or a row with kind "promo") is eligible only with a fresh reading that shows a
    positive balance AND hard_limit_confirmed true. A missing, stale or unparseable file, or a missing row, blocks it.
  * Any other pool is skipped while a fresh reading shows remaining <= 0 and its reset_at is still ahead (or unknown).
    After reset_at it is eligible again. A stale reading or a null balance never blocks it.
  * A missing, oversized, unparseable or stale file never blocks a non-promo lane.

Pure functions and one bounded file read; no subprocesses, no writes, no network, no secrets.
"""
import json
import math
import os
import time
from datetime import datetime

SCHEMA = "pools-balance.v1"
MAX_AGE_S = 900        # same freshness bound as resource-pool.json and resource-live
CLOCK_SKEW_S = 60      # a reader clock slightly ahead of ours is not stale
MAX_BYTES = 1 << 20
# pool name -> router lane for the promo credit pools ($200/mo OpenAI and Anthropic org promo credits).
PROMO_POOLS = {"anthropic-org-promo": "claude-api", "openai-org-promo": "codex-api"}
PROMO_LANES = frozenset(PROMO_POOLS.values())


def default_path(queue_dir):
    return os.environ.get("ASHLR_POOLS_BALANCE") or os.path.join(os.path.dirname(os.path.abspath(queue_dir)), "state", "pools-balance.json")


def _ts(v):
    """Epoch seconds from an epoch number or an ISO-8601 string; None when absent or unreadable."""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(v) else None
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _num(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        return None
    return float(v)


def _fresh(read_at, now, max_age):
    t = _ts(read_at)
    return t is not None and -CLOCK_SKEW_S <= now - t <= max_age


def read(path):
    """Parsed document, or (None, reason) when it cannot be trusted."""
    try:
        if os.path.getsize(path) > MAX_BYTES:
            return None, "oversized"
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except FileNotFoundError:
        return None, "missing"
    except (OSError, ValueError):
        return None, "unreadable"
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA:
        return None, "bad-schema"
    return doc, None


def _rows(doc):
    rows = doc.get("pools")
    if isinstance(rows, dict):
        rows = [dict(v, pool=k) for k, v in rows.items() if isinstance(v, dict)]
    return [r for r in rows if isinstance(r, dict) and isinstance(r.get("pool"), str)] if isinstance(rows, list) else []


def _lane(row):
    lane = row.get("lane")
    return lane if isinstance(lane, str) and lane else PROMO_POOLS.get(row["pool"], row["pool"])


def _verdict(row, now, max_age):
    """(blocked_reason or None, hard) for one row. hard marks promo credit, which not even a pinned job may spend unconfirmed."""
    promo = row.get("kind") == "promo" or row["pool"] in PROMO_POOLS
    rem, fresh = _num(row.get("remaining")), _fresh(row.get("read_at"), now, max_age)
    if promo:
        if not fresh:
            return "promo reading missing or stale", True
        if rem is None:
            return "promo balance unknown", True
        if rem <= 0:
            return "promo balance exhausted", True
        if row.get("hard_limit_confirmed") is not True:
            return "promo hard limit not confirmed", True
        return None, True
    if not fresh or rem is None or rem > 0:
        return None, False
    reset = _ts(row.get("reset_at"))
    if reset is not None and reset <= now:
        return None, False
    return "exhausted until reset", False


def blocked_lanes(path, now=None, max_age=MAX_AGE_S):
    """{lane: (reason, hard)} for lanes the router must not use this tick."""
    now = time.time() if now is None else now
    doc, why = read(path)
    if doc is not None and not _fresh(doc.get("generated_at"), now, max_age):
        doc, why = None, "stale"
    if doc is None:
        return {lane: ("pools-balance " + why, True) for lane in PROMO_LANES}
    out = {lane: ("no promo row", True) for lane in PROMO_LANES}
    seen = set()
    for row in _rows(doc):
        lane = _lane(row)
        reason, hard = _verdict(row, now, max_age)
        if reason is None:
            if lane in seen:   # two rows for one lane: the stricter one wins
                continue
            out.pop(lane, None)
        else:
            out[lane] = (reason, hard)
        seen.add(lane)
    return out


def apply(res, blocked):
    """Copy of the router resources dict with every blocked lane marked exhausted (used_frac 1.0) and annotated."""
    out = dict(res)
    for lane, (reason, hard) in blocked.items():
        out[lane] = dict(res.get(lane) or {}, used_frac=1.0, pool_gate=reason, pool_gate_hard=hard)
    return out
