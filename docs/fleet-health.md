```sh
ashlr fleet doctor
```

Start here. Doctor checks whether each worker engine is installed, signed in
and ready. `phm fleet health` runs the operational checks below together and
prints one ok/warn/red line per reader — the same report `phantom_fleet_doctor`
serves over MCP. Then use the matching read-only check to investigate a problem.
For agents, run `ashlr fleet doctor --json` or `ashlr fleet health --json`; every
example below also uses `--json`.
`phm` is an alias for `ashlr`.

# Fleet health

Read results in plain words:

- **ok**: the available evidence looks healthy.
- **warn**: something needs attention, or evidence is missing, stale or unknown.
  Unknown does not mean healthy.
- **red**: a reported failure or blocked engine needs fixing.

These are reading guidelines, not shared JSON values. Each verb keeps its own
fields and thresholds. Doctor returns engine readiness rows (`ready`, `installed`,
`authed`) followed by a `name: "guardian"` row with `level`, `reason` and one
`nextStep`. Guardian is red when status is over 30 minutes old, its service is
unloaded, its last exit failed, or the bounded log tail has errors from the last
24 hours. Missing or uncertain evidence is warn. Follow `nextStep`, then rerun
doctor. It never starts services or repairs files. Read the result,
not just the exit code: several report commands exit 0 even with problems.

| Check | Example command | What to read |
| --- | --- | --- |
| Engines | `ashlr fleet doctor --json` | `ready: true` is ok; unknown authentication is warn; a missing or blocked engine is red. Does not start workers. |
| Fleet overview | `ashlr fleet status --json` | Daemon, queue and engine evidence; inspect missing or degraded sources before trusting totals. |
| Fleet health (all checks) | `ashlr fleet health --json` | Composite ok/warn/red per reader — leader, heartbeat, stuck-prs, slow-prs, waste, kept, worktrees, guardian, lanes, repos — each with its reason; exits 1 when any check is red, 2 on bad usage. `ashlr fleet doctor` is the separate worker-engine readiness probe. |
| Lanes | `ashlr fleet lanes --json` | Lane capacity, queue depth and live jobs; unknown readings need attention. |
| Idle lanes | `ashlr fleet idle-lanes --json` | **Ok** means a readable report with no listed lanes. **Warn** means a held lane has queued work. **Red** means an unheld lane has queued work and `running < target`, and exits 1. The launch target is the configured target tightened by `effective_target`. Idle lanes and Fleet Doctor suppress red when the snapshot records a dispatcher pause, an admission stop, or a full shared fleet cap. An embedded admission timestamp must match the status tick. A red lane quiet for at least 30 minutes is marked `stuck` when a usable ledger event exists. Missing lane age is unknown. Missing, invalid or stale status exits 2: a stale `last_tick` is reported as the last published state (`statusFresh: false`), never as live. |
| API pools | `ashlr fleet api-pools --json` | No color status or health thresholds. Ok: pacing figures and `slot_target` are known. Warn: any figure is unknown (`null`); missing cost or ceiling can leave the target unknown. Red: observations cannot be read; exits 1. Reports open Claude API pools only; a readable empty list is not proof of healthy pools. |
| Host load | `ashlr fleet load --json` | Ok: all measurements are known and there are no warnings. Warn: load exceeds `load_max`, worktrees exceed 40, measurements are unknown or admission warnings exist. Red: load exceeds twice `load_max`, the daemon tick is over 1800 seconds old or admission data is unavailable; exits 1. Red takes priority over warn. |
| Job starts | `ashlr fleet admission --json` | Same reading as the Fleet overview card: host block, settling, open, or unknown when missing/stale. Includes settle seconds, load, running counts, countdown and starts-per-hour pacing cap. Exits 0 open, 1 waiting, 2 unknown. |
| Admission lanes | `ashlr fleet admission --details --json` | Ok: no lane is admission closed or blocked by the global cap with 5 or more queued. Red: a lane has queued work, is under its launch target (configured target tightened by the controller's `effective_target` shed), is not held, and admission is closed by the load gate or a pause — or global running is at the cap — with 5 or more queued; exits 1. Missing, invalid or stale evidence exits 2: a stale `last_tick` is reported as the last published state (`statusFresh: false`), never as live. For other waits, use `ashlr fleet lane-idle`. |
| Lane share | `ashlr fleet lane-share --json` | Ok: each lane prints running of launch target and queued against the admission cap. Mark `starved`: 10 or more queued, none running, launch room above zero and no hold — a lane shed to a zero launch target or held is parked, not starved. Mark `full`: running equals a positive launch target (configured target tightened by the controller's `effective_target` shed). Red: a starved lane while the admission reason starts with `at_cap`; exits 1. Missing, invalid or stale evidence exits 2: a stale `last_tick` is reported as the last published state (`statusFresh: false`), never as live. |
| Leader | `ashlr fleet leader-health --json` | Failures in a row, hours since success, last bet and cause. Unknown means no evidence; exits 1 at two consecutive failures. |
| Queue and supervisors | `ashlr fleet heartbeat --json` | `stale: false` is fresh. Older than 30 minutes, missing or unreadable is stale; exits 1 if any source is stale. |
| Default branches | `ashlr fleet main-health --json` | Repo `state`, failing check and fix jobs. Red means failing checks; also inspect `stale`, `source` and `guardianOff`. Add `--strict` for exit 1 on red, stale or unavailable evidence. |
| Guardian freshness | `ashlr fleet health-age --json` | `fresh` means at most 30 minutes old. Stale, missing or invalid evidence exits 1. |
| Sign-in holds | `ashlr fleet login-health --json` | Expired-login holds and whether a later nonempty finish was observed. Top-level `status: ok` means the ledger was read, not that all logins work. |
| Stuck PRs | `ashlr fleet stuck-prs --json` | Lists PRs still recorded open after 60 minutes. An empty list with an error is unknown, not healthy. |
| PR hygiene | `ashlr fleet pr-hygiene --json` | Triage audit of open PRs: `close-candidate` (superseded), `refix` (conflicting) and `review` (stale or file-overlapping) lanes. `reads.open: 'failed'` (exit 1) means the backlog could not be read — unknown, not clean. |
| Wasted runs | `ashlr fleet waste --json` | Last six hours of skips, empty finishes, pool errors and runs without a PR. Counts overlap; unavailable totals stay unknown. |
| Old worktrees | `ashlr fleet worktree-stale --json` | Lists cleanup candidates, oldest first. This example only lists; do not add `--apply` for a health check. |
| Brain activity | `ashlr fleet brains --json` | Last recorded action; stale after 90 minutes, missing log is unknown. |
| Disk | `ashlr fleet disk --json` | Read-only free-space consumption in decimal GB per hour and estimated hours to 150 GB free, using the first and last readings in the past 12 hours. Flat or growing free space has no estimated arrival; missing readings are unknown. Also lists the largest runs folders. |
| Memory | `ashlr fleet memory --json` | Recorded free memory, swap and memory guard state; check the sample age. |
| Judge | `ashlr fleet judge-health --json` | Recorded calibration, verdict distribution and warnings. Leave out `--degradation` to avoid running new judge evaluations. |
| Evidence source | `ashlr fleet evidence doctor decisions --json` | Source state and reason; healthy, cold-start and recovered retry exit 0. Other states exit 1; cold-start still means little evidence. |

Follow the reason in the affected result, fix that problem, then rerun that check.
Idle-lane ages come from pooled, dated events in `~/.ashlr-runs/queue/jobs.jsonl`.
If the ledger is missing, unreadable, oversized or has no usable pooled event,
age fields are omitted. A lane without a matching event has null age and is not
marked stuck; this does not establish that it is healthy.
These commands inspect health; they do not authorize dispatch, cleanup or merge.
See [all fleet verbs](FLEET-VERBS.md) for other fleet tools.
