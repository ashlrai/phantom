# pools-balance.json: balance gate for the shared-pool router (POOL-GATE-1)

Eng Ops' read-only reader writes `~/.ashlr-runs/state/pools-balance.json` (next to `resource-pool.json`; override with
`ASHLR_POOLS_BALANCE`). `router.load()` reads it once per dispatchd tick through `pool_balance.py` and marks every
blocked lane `used_frac: 1.0` in the in-memory resources dict, so the existing exhausted-lane checks in `pick()` and in
dispatchd's explicit-lane path skip it. Nothing is written back to `queue/resources.json`.

## Schema `pools-balance.v1`

```json
{
  "schema": "pools-balance.v1",
  "generated_at": "2026-12-07T05:30:00Z",
  "pools": [
    {"pool": "anthropic-org-promo", "remaining": 112.0, "unit": "USD", "reset_at": "2027-01-01T00:00:00Z",
     "hard_limit_confirmed": true, "hard_limit": 200.0, "read_at": "2026-12-07T05:29:41Z"},
    {"pool": "claude", "remaining": 0, "unit": "percent_of_weekly_window", "reset_at": "2026-12-11T23:00:00Z",
     "hard_limit_confirmed": null, "read_at": "2026-12-07T05:29:41Z"}
  ]
}
```

| field | type | meaning |
| --- | --- | --- |
| `generated_at` | ISO-8601 or epoch seconds | when the reader wrote the file; required |
| `pool` | string | pool name; for non-promo pools it is the router lane (`claude`, `codex-personal`, ...) |
| `lane` | string, optional | router lane when it differs from `pool` |
| `kind` | `"promo"`, optional | marks promo credit not in the builtin map |
| `remaining` | number or null | balance left in `unit`; null means unknown |
| `unit` | string | `USD`, `percent_of_weekly_window`, ... (informational) |
| `reset_at` | ISO-8601 or epoch, or null | when the balance refills |
| `hard_limit_confirmed` | boolean | true only when the reader verified a provider-side hard spend limit |
| `hard_limit` | number, optional | the limit the reader saw (informational) |
| `read_at` | ISO-8601 or epoch | when this pool was read |

`pools` may also be an object keyed by pool name. A reading is fresh for 900 seconds (60 seconds of clock skew allowed).

## Builtin promo pools

`anthropic-org-promo` routes to lane `claude-api`, `openai-org-promo` to lane `codex-api`.

## Gate

| situation | promo pool | other pool |
| --- | --- | --- |
| file missing, oversized, unparseable, wrong schema, or older than 900 s | blocked | current routing |
| no row for the pool | blocked | current routing |
| row older than 900 s | blocked | current routing |
| `remaining` null or not a number | blocked | current routing |
| `remaining <= 0` | blocked until a fresh reading shows a balance | blocked until `reset_at` has passed (unknown `reset_at`: while the reading is fresh) |
| `hard_limit_confirmed` not exactly `true` | blocked | not required |
| fresh, balance above 0, hard limit confirmed | eligible | eligible |

A pinned job is also refused on a blocked promo lane. Pinned jobs on other lanes keep their lane as before.

## Freshness and `cadence_s`

If the file carries `cadence_s` (the reader's interval in seconds), the router computes
`max_age = 3 * cadence_s`, clamped to 300..1800, and passes that `max_age` and the skew into
`blocked_lanes`. `clock_skew_s` is clamped to 0..60. Missing, negative, NaN, inf, bool or
non-numeric values fall back to 60. `blocked_lanes` and `_fresh` apply the same clamps to
caller overrides, so a huge `max_age` or `clock_skew_s` cannot widen the window. A file
without `cadence_s` keeps the 900 second bound. A reading is fresh while
`-clock_skew_s <= now - generated_at <= max_age` (and the same bound applies to each row's `read_at`).

## Promo lanes

Any row whose resolved lane is `claude-api` or `codex-api` is treated as promo, regardless of
`pool` name or `kind`. A row that only sets `lane` to a promo lane cannot clear the gate without
a fresh balance and `hard_limit_confirmed: true`.

