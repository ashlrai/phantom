# Shared capability-routed work market

Jobs describe required capabilities and desired impact. They enter one shared
market. The dispatcher selects an available executor at claim time, using the
job's requirements, provider availability and measured outcomes. A lane or pool
on an older job is a preferred-lane hint. An absent or unknown hint leaves the
job open to every eligible executor. An explicit local executor remains local.

This is the source candidate in `contrib/mac/dispatchd.py`, supported by
`contrib/mac/work_market.py`. Live adoption requires Security review and re-pin,
then the sanctioned `contrib/mac/install.sh` path. Agents never install over
`~/.ashlr-runs/bin`. Publication remains fork-only through `publish.sh`.

## Recover a pushed job without a PR

Run `phm fleet republish --dry-run --json` (omit `--json` for one plain line per job).
It reads `~/.ashlr-runs/<job>.publish`, or `--runs-dir <dir>`, and checks public GitHub evidence.
Only an abort after the push marker, an exact surviving fork branch, and no open or merged PR
produce a READY proposal to cherry-pick the observed SHA onto fresh `master`. Nothing is queued or written.
JSON uses `fleet.republish.v1`; each job has `status`, `reason`, `head`, `sha`, `readyLine`, and `pr_state`
(`none`, `open`, `merged`, `closed`, or `unknown` when the PR lookup is unavailable).
Exit codes: 0 complete, 1 unknown evidence, 2 bad usage. Missing push links, unreadable/oversized
logs, private repositories, API failures and incomplete PR pages stay unknown. Logs are capped at 2 MiB.
This preview cannot establish cherry-pick compatibility or find recovery PRs under another head.

For the common case — the push landed but `gh pr create` never ran — the fleet finishes it
directly instead of re-running the job: `phm publish sweep` scans the local `<job>.publish`
logs for a confirmed push with no `RESULT PR` afterwards and, with `--apply`, opens the PR
through the same live checks as `phm publish resume` — but never arms auto-merge, because the
log cannot prove the branch is safe to arm; the merge queue's own gated path decides, exactly
as it does for every other PR. At most `--limit` (default 3, max 10) per pass, oldest first,
48-hour window, with `queue/publish-resume.json` remembering terminal and deferred outcomes.
`default-fetch` aborts stay with the planner-tick recovery-job requeue and
`integrated-receipt-consume` with the integrated-mode journal; both are reported under
`skipped`, never resumed. A dry run scans and reports only. The fleet self-tick runs the
same sweep inside every planner-tick pass (an applied tick resumes; a dry tick only scans).

## Job requirements

The live producer input is `queue/router-queue.md`. For example:

```text
- READY RQ-MARKET (P0, repo=phantom, tier=frontier, needs=git|gh|node, min_tier=work, max_cost_class=included, exclusive=true, impact=90): Implement the shared work market. Acceptance: routing tests pass.
- READY RQ-CLI (P1, repo=phantom, tier=work, preferred_lane=claude, needs=claude-cli|secrets:EXAMPLE_HANDLE): Complete the CLI integration.
```

`needs` is a list of capability names, including `git`, `gh`, `node`,
`codex-cli`, `claude-cli`, `browser`, or `secrets:NAME`. A secret capability is
only a host-advertised reference name. It never resolves credentials and grants
no new access. Missing required capabilities exclude a lane. Explicit CLI needs
stay binding even when the preferred executor is full. `min_tier` and `tier`
use `fast`, `mid`, `work`, `frontier`; a requested execution tier below its
minimum stays unrunnable. `max_cost_class` is `local`, `included`, or `metered`.
The ordering is a budget constraint, not a dollar estimate or spending authority.
`max_tier` is a tier ceiling: a row whose `tier` is above it is never runnable,
and spare-capacity upgrades stop at it. `data_class` is `public`, `internal`,
`confidential`, or `restricted`; only an executor cleared for that class or a
higher one may take the job. A job without `data_class` is unclassified and
keeps the earlier behavior. `work_class` is `bulk`, `standard`, or `judgment`.
It ranks resources and never excludes one. When absent it is derived: `frontier`
tier or `P0` is judgment, `fast` and `mid` are bulk, the rest is standard. The
row's repo column is the job's repo; a `repo` key in the requirements may only
restate it.
`exclusive=true` keeps a job out of combined agent sessions. It does not stop
unrelated workers. Priority (`P0` before `P1`, etc.) precedes descending numeric
impact. Existing repair, repository, size and use-it-all preferences break ties;
rebase work cannot jump ahead of a higher-priority runnable job.

`pool=` and `lane=` remain accepted hints; `preferred_lane=` takes precedence.
Restock retains legacy lane hints in the third TSV column for older readers and
carries the original requirements in a sixth JSON column. It never replaces an
unknown original hint with a hard executor constraint. Existing five-column
rows work unchanged. The full wire shape is:

```text
job<TAB>repo<TAB>lane-hint-or-empty<TAB>tier<TAB>prompt-path<TAB>requirements-json
```

For example, the sixth column can be:

```json
{"preferred_lane":null,"needs":["git","gh","node"],"min_tier":"work","max_tier":"frontier","max_cost_class":"included","data_class":"internal","work_class":"judgment","priority":"P0","impact":90,"exclusive":true}
```

Invalid requirement objects remain queued with `invalid_requirements`; they
never fall back to unrestricted execution. Prompt paths, retired jobs,
dependencies, prechecks, active worktrees, batch leases and the tick lock retain
their existing checks. Producers count lane-neutral and unknown-hint rows toward
the same global queue capacity, preventing over-admission.

## Executor admission and selection

Host-owned `queue/slots.json` supplies targets, bounds, holds, quota and optional
`capabilities`, `tiers`, `cost_class`, `repos`, `data_class`, `posture`, and
`free_until`. Existing executor contracts default to
`git`, `gh`, `node` and their own CLI where supported. Browser and secret names
must be advertised explicitly. Local models require explicit local selection,
loopback health and the existing size and concurrency checks.

Additional host-installed executors can join without another lane constant.
Their slots entry must set `executor_ready:true`, advertise `capabilities`, and
supply nonnegative integer `target`, `ceiling`, and `hard_cap` bounds. This is an
advertisement of an already installed launcher, not an installation or auth flow.
New executors also need explicit `tiers` and `cost_class`; unknown tier or cost
evidence excludes them. Advertise only supported `tiers`. Targets and operator
bounds remain enforced; no new fixed market concurrency limit is introduced.

`repos` is an allowlist of repository names the executor serves; absent or
`null` means every repo. `data_class` is the executor's clearance. Without it,
the remote built-in executors are cleared for `internal`, on-host models for
`restricted`, and any other advertised executor for `public` only. Malformed
values fail closed (no repos, `public`).

The market rejects capability, tier, tier-ceiling, repo, data-class and cost
mismatches, holds, auth failures,
exhausted quota, provider backoff, unhealthy local endpoints and saturated lanes.
It checks `models.json` tier availability, the fleet controller's budget quota
projection, and the effective targets after load shedding. Capacity is checked
again for every candidate so several jobs cannot reserve the same final slot.
The existing admission gate remains the authority for host load, processes,
worktrees, disk, adaptive global concurrency and the per-tick claim limit.

### Use spare subscription capacity for frontier work

When fresh `use-it-all.v1` evidence reports `known:true`, `stale:false` and
`behind:true`, a work job launches as frontier on its selected lane if that
executor supports frontier and its cost class is `included`. Holds, quota,
backoff and admission still apply. Eligible jobs run individually so batching
cannot substitute a work-tier model. Existing waste-risk upgrades remain.

`queue/status.json` exposes `tier_upgrades_this_tick`: typed records of `job`,
`lane`, `from_tier`, `to_tier` and a plain-language `reason`. The reason also
persists in `queue/route-state.json` as `waste_reason` and in `ROUTE_BOOST` events.
Run `phm route explain --json` to read it as `lines[].wasteReason`.
`use_it_all_behind` reports each lane's boolean reading or null for unknown,
missing or stale evidence. This bounded policy responds to measured work-tier
underperformance; it does not infer a causal yield gain or train a tier optimizer.

### Resource posture: the lane is a hint

Among otherwise eligible executors, a fresh unused allowance can put the
earliest reset or promotional expiry ahead of the lane hint and ordinary
posture scoring. Antigravity can be prioritized before a burn rate exists when
the enrolled personal Ultra seat has a verified five-hour window with capacity
left. The dispatcher reads that window from `use-it-all.v1` or the matching
`resource-live.v1` observation. Workspace evidence never substitutes for it.
Missing, stale, spent, or passed windows get no deadline preference. This is a
ranking rule for ready work, not a promise to launch without compatible demand.
API lanes classified as metered still require a job to declare
`max_cost_class=metered`. An executor already configured as included may
retain that classification for a fresh, unspent promotional window; missing
credit evidence is treated as metered. An observation never upgrades a
metered executor to included or authorizes spending.

Measured `work-market.v1` posture entries carry `lane`, `account_id`, `model`,
`window_start` and `reset_at`, with the journal row's `ts` proving freshness.
Only usage-derived posture carries reading provenance; host declarations, free
windows, previews and use-it-all overrides do not. Devin uses the weekly API
measurement's scope verbatim and drops a model that differs from the dispatcher
selection. Other lanes normalize budget-reading instants to UTC milliseconds.
Unknown scope is omitted, never invented; incomplete or mismatched receipts do
not establish allowance posture.

Each executor has a posture: `burn` (spend the window on volume), `preserve`
(keep the window for judgment work), or `balanced`. The default is `preserve`
for `codex-personal` and `claude`; every other
executor is `balanced`. The host overrides this with `posture` in `slots.json`.
A `free_until` instant (epoch seconds or an ISO date) reads as `burn` until it
passes, which is how a free-session window on an executor is declared. Nothing
is free by default. Fresh `use-it-all.v1` evidence that an executor's window is
at waste risk or behind pace also reads as `burn` for that tick, so a preserved
window that would otherwise expire unused takes volume.

Fresh measured `queue/budget-overrides.json` allowance also sets posture for
`included` subscriptions only (never metered/API-credit or local lanes).
Per-lane `weekly_used_pct` (0–100), finite nonnegative `burn_pct_per_hour`
(including measured zero), `reset_at` and `as_of` are required. Times accept
epoch seconds or ISO timestamps; observations older than 30 minutes, more than
60 seconds in the future, or already elapsed resets are unknown.
With hours remaining to reset, projected unused allowance is
`max(0, 100 - weekly_used_pct - burn_pct_per_hour * hours)` (see
[projected waste](AMPLIFY.md)). At least 10 percentage points unused selects
`burn` (`spend_down_projected_unused`); projected consumption above 110% selects
`preserve` (`spend_down_projected_exhaustion`); otherwise `balanced`
(`spend_down_on_pace`). Precedence is unexpired `free_until`, valid host-declared
`posture`, measured spend-down, then built-in defaults. Reasons are `free_until`,
`host_declared`, or the spend-down code; defaults retain `spend_down_unknown`
or `spend_down_not_subscription`. The existing use-it-all tick override remains
last, with reason `use_it_all_waste_risk` or `use_it_all_behind`.

The Devin CLI lane derives an allowance-bounded cost class instead of trusting
a `slots.json` cost override. It reads the existing published
`~/.ashlr/devin/weekly-capacity.json` measurement (`phm capacity publish`),
`devin.weeklyAcuAllowance` (falling back to the local budget's `acuBudgetTotal`),
and the configured recurring `devin.weeklyResetAt` anchor. The measurement must
be live, at most 15 minutes old, and belong to the configured window with a
future reset. Unknown ACU values stay null. It counts as `included` only when
`allowance - measured usage - reservations - reserveAcu >= maxAcuPerSession`.
Reservations conservatively hold the full cap of unsettled local Devin tasks
(including suspended/dismissed sessions and ambiguous creates), plus one cap
per running dispatcher session. This can double-reserve a tracked worker;
it protects usage since the weekly observation. Claims in the same tick each
reserve another cap before the next decision. Missing budget or task inventory
makes reservations unknown. No allowance, reset, measurement or sufficient
headroom means `metered`, which cannot burn, including through host posture
or use-it-all overrides. This classification grants no launch authority and
does not change billing, plan settings or the launcher's spending gates.

Selected SWE-2 Lightning/Flash CLI preview models are `included` with
`zero_cost: true` and posture `burn` until 2026-12-01 05:00 UTC (the shared
resource-live expiry). They need no ACU reservation. At expiry they become
`metered`; `free_until` cannot extend them. Tier-specific model picks apply per
job; a batch or tier boost cannot silently substitute a differently priced
Devin model for the cost receipt's selected model.

Devin receipts add `cost_class_reason`, `zero_cost` and nullable ACU `allowance`
evidence. Reasons are `devin_within_allowance`, `devin_allowance_headroom`,
`devin_usage_unknown`, `devin_usage_stale`, `devin_reset_unknown`,
`devin_reset_expired`, `devin_allowance_unknown`, `devin_reservations_unknown`,
`devin_free_preview` and `devin_preview_expired`.

`work-market.v1` routing receipts include `posture_reason` and `spend_down` in
each lane's ranking inputs. When allowance readings exist, one `event: posture`
snapshot per market tick records all lane postures and projections, including
ticks without a routing decision. `phm route explain --json` returns nullable
`posture.lanes` with `posture`, `postureReason`, `projectedUnusedPct` and
`hoursToReset`, using the newest posture snapshot in a bounded 256 KiB journal
tail, or the newest routing decision if no snapshot exists. Missing or invalid
evidence stays null. These ranking inputs never grant quota or eligibility.
Devin's cost evidence is exposed there as `costClass`, `costClassReason`,
`zeroCost` and `allowance` (ACU keys retain their receipt names).

| Posture | bulk | standard | judgment |
| --- | --- | --- | --- |
| `burn` | best | best | neutral |
| `balanced` | neutral | neutral | neutral |
| `preserve` | last | neutral | best |

Fit ranks ahead of the lane hint. Bulk work hinted at a preserved window runs
on a burnable executor that has a free slot, and the decision records
`resource_fit`. Within one fit class the hinted lane wins. When the better-fit
executors are full, held or otherwise unavailable, the job still runs on any
eligible executor, so an idle preserved lane is fed rather than left empty.
Posture is a ranking input only. It never grants a capability, a cost class,
quota, clearance or a slot, and weekly pacing, holds and spend rules apply
unchanged.

Among eligible executors, resource fit comes first, then the hint, followed by utilization,
measured empty rate and yield, cost class, known remaining quota, measured model
latency and stable executor order. Recent finish events supply empty-rate and
`model_s` latency observations, with measured `wall_s` session duration as a
fallback. Audit `latency_source` distinguishes a model phase from total session
time; it never labels total time as model-only latency. An optional `queue/adaptive.json` projection may
supply `{ts,lanes:{"lane-name":{empty_rate,yield_rate,model_latency_s,backoff}}}`;
only observations at most 300 seconds old are used. Missing measurements stay
null in audit data. Advisory observations cannot advertise capabilities, change
a target, clear a hold or enable spending. Unknown model mappings do not invent
a price. Cost classes come from host executor metadata.

## Routing receipts and JSON audit

The weight reported by `phm lanes yield` counts a timestamped launch receipt
once at its first occurrence. JSON key order and whitespace do not change
receipt identity. Distinct launches remain separate observations, and receipts
without a usable timestamp retain their ledger order.
Launch receipts marked `launched: false` are excluded from the window and
cannot receive outcome credit. Node-pool attempt telemetry is excluded from
both the launch sample and outcome attribution.

### Repository shares

The Mac shared queue starts flat: no repository has a fixed rank or guaranteed
top share. Within existing job urgency and safety bands, restock and dispatch
interleave candidates by repository score. Ready depth, CI repair work, bug and
research jobs, and declared mission impact increase the bounded score; dispatch
also considers observed merge rates for comparable work. Recent weekly findings
add 0.35 for docs drift, 0.45 for a stale site, or 0.65 for an unhealthy site,
with reason codes `docs_freshness_drift`, `site_freshness_stale`, and
`site_freshness_unhealthy`. `boost` multiplies the
score by 1.25, `normal` leaves it alone, and `pause` keeps work pending without
admitting new claims on this queue. The leader scheduler applies owner requests
before ranking work; workers read the applied values from the leader replica.
These settings do not change authority, cancel running work or bypass execution
constraints.

When shares change, dispatch records `work-market.v1` events named `repo_share`
in `metrics/work-market.jsonl`, with `repo`, `score`, `share` and
`reason_codes` (for example `default_branch_ci_fix_ready` or
`historical_solution_yield`). The allocation displayed in [Repos manager](./ECOSYSTEM-ONBOARDING.md#manage-ecosystem-repositories)
is the target, not guaranteed throughput: runnable capacity, safety gates and
work availability still govern claims. The historical `phm repos rank` report
does not control this queue.


Every evaluated decision appends a private JSON record to
`metrics/work-market.jsonl`. Lifecycle events remain in `metrics/jobs.jsonl`.
The decision shape is:

```json
{"schema":"work-market.v1","event":"route_decision","job":"RQ-MARKET","chosen_lane":"claude","preferred_lane":"codex-personal","work_class":"judgment","override":{"from":"codex-personal","to":"claude","reason":"preferred_lane_fallback","preferred_lane_blocked_by":["saturated"]},"rejected_lanes":[{"lane":"codex-personal","reason_codes":["saturated"]}],"reason_codes":["healthy_capacity","preferred_lane_fallback"],"ranking_inputs":{"claude":{"running":0,"target":2,"quota":null,"empty_rate":null,"yield_rate":null,"cost_class":"included","latency_s":null,"posture":"preserve","fit":0}}}
```

`override` is null unless the job runs somewhere other than its hinted lane.
Its `reason` is `resource_fit` (the hinted lane could run it, another resource
suits the work better), `preferred_lane_fallback` (the hinted lane could not;
`preferred_lane_blocked_by` lists why) or `unknown_preference`. The same reason
is written to the job ledger: the `claim` row in `metrics/jobs.jsonl` gains
`lane_hint`, `lane_override` and `lane_hint_blocked_by` when the claim left its
hint, and a member that joins a combined session on another lane records
`lane_override:"batch_session"` on its `batch_claim` row. The event log line is
`FLEET_REBALANCE <job> <from>-><lane> (shared market: <reason>)`; the reason is
`placement_moved` when the row declared no lane and only its provisional
lane column changed.

Advisory [failover receipts](ROUTING.md#failover-chains) use `lane_override`
codes `failover_quota`, `failover_5xx`, `failover_timeout` and
`failover_near_reset` on `failover` rows. These do not wire the live dispatcher.

Other reason codes include `missing_capability`, `tier_unavailable`,
`tier_ceiling_exceeded`, `repo_unserved`, `data_class_exceeded`,
`cost_class_exceeded`, `quota_exhausted`, `provider_backoff`, `held`,
`no_runnable_lane`, `global_admission`, and `hysteresis_*`. An evaluated job with
no eligible executor records `chosen_lane:null`. No task text or credentials
appear in these records. This versioned event is also an input seam for the Jev
typed-decision learner; it does not itself activate a learner.

Each row's `ranking_inputs` records every lane's market view at that instant —
the running/target/quota posture plus the `empty_rate`, `yield_rate`,
`cost_class`, `latency_s`, `latency_source`, `posture`, `spend_down` and `fit`
fields `choose()` sorts eligible lanes on. Rows of one tick share its timestamp.
`phm route explain --json` reads the newest row's snapshot; `phm improve
discover` also folds the journal's recurring per-lane trends in the three
quality sort inputs — yield below the market's own 0.5 neutral, empty_rate at
the fleet's low-yield bar, latency far above the same-instant fleet median —
into self-improvement backlog items.

Actual assignments persist under `ready.lock` in `queue/route-state.json`.
Enqueue hints have `assigned:false` until a runnable claim. Existing receipts
without that field remain binding. Assigned routes keep the 60-minute residency
and two moves per six hours. Only explicit auth failure or numeric zero quota
permits early movement; congestion and manual holds do not. A recovered or new
launch receipt fixes the pool permanently, including each batch member.
Changing preferences cannot move a running job. See
[route hysteresis](ROUTE-HYSTERESIS.md).

```sh
phm route explain --json
phm pool admission --json
```

### Contextual lane routing

The Mac work market runs the lane bandit in shadow mode by default. Its
route decision receipt records the current router's pick, the bandit's pick,
and the credit-safe lanes it could choose from. The bandit learns from settled
launches using the task's declared line limit, repository, tier and preferred
pool. Sparse contexts borrow evidence from broader groups.

Set `PHM_ROUTER_BANDIT_MODE=enforce` in the reviewed dispatcher configuration
to apply the sampled lane. Set it to `off` to turn off sampling. The existing
market checks capabilities, repo and data access, local opt-in, lane health
and capacity first. The bandit also requires quota pacing and residency to
allow the claim. Enforce mode defers work with no credit-safe lane and starts
jobs individually at the selected tier.

Local and verified free execution need no credit reservation. Devin uses
its verified whole-session ACU allowance and reserve. Other included lanes
need a fresh `as_of`, a future `reset_at`, `credits_remaining` and a
`session_cap` in `queue/budget-overrides.json`. Use the same units for both
credit quantities and set the cap to the launcher-enforced maximum. The
router reserves full caps for in-flight claims and claims made since the last
reading. Unknown or stale headroom and metered execution cannot be sampled.

Compare both policies on recorded outcomes in the
[lane routing replay](observability/README.md#lane-routing-replay).

## Utilization and unfed capacity

The Leader board's `queueDepthByTier` groups parsed ready rows under `frontier`,
`work`, `mid`, `fast`, and the legacy `low` tier. Rows with missing or
unrecognized tiers count under `unknown`, including experimental `bet:` tiers.
The entire field is `null` when `ready.tsv` is unavailable.
`phm fleet launch-stall-why` treats quota usage as unknown once its recorded
reset time is at or before report time. A hold still reported by the dispatcher
remains visible and prompts a check of the current hold status.

`phm fleet autopilot --once --json` requires a healthy `ready.tsv` read to
identify starved lanes or propose restock. When that read is missing or
degraded, per-lane `ready` stays null. The dispatcher’s `queued` count remains
visible for fresh ticks and can include parked work.
When the dispatcher's work-market inputs are readable, autopilot replays each
lane's hinted ready rows through the shared market (`phm fleet unfed`'s
eligibility port, prompt-file `size<=` declarations included) and reports
the survivors as the lane's `launchable` count.
A starved-lane gap then counts launchable rows, so a lane whose every hinted
row the market rejects — exhausted quota, missing capability, tier or cost
class — is blocked rather than starved. Without that evidence starvation
falls back to the queue's ready count.
Autopilot uses dispatcher snapshots whose `last_tick` is at most 60 seconds
old and no later than report time. A missing, invalid, future or older tick
degrades the dispatcher source. Dispatcher counts and lane headroom stay
unknown, suppressing starvation and restock proposals. Ready supply, configured
slots and independent dependency or rebase evidence remain available.
When the embedded admission record includes `ts`, it must match the
dispatcher snapshot's `last_tick`. A mismatch degrades the dispatcher
source even when `last_tick` is fresh.
The admission record must carry a boolean `admit` or a `decision` of `admit`
or `stop`. When both are present, they must agree. Missing, invalid or
contradictory decisions also degrade the dispatcher source.
Autopilot honors holds from dispatcher status, configured slots and the
operator's `HOLD` file at the runs root. The file lists whitespace-separated
lane names. A newly held lane is excluded from starvation, restock and
suggestions to hold a sibling while the dispatcher catches up.
For utilization, starvation and restock, autopilot uses the lower of the
configured lane target and the last fresh tick's launch target (which includes
any controller shed). The configured ceiling and hard cap further bound that
target. Lowering either bound can reduce headroom before the next tick.
A higher launch target needs dispatcher confirmation.
For `codex-local`, measured free memory bounds additional starts. Autopilot
adds the workers that fit in free memory to the dispatcher’s running count
before applying that bound to the lane target. If either count is unknown,
autopilot uses the available dispatcher and configuration evidence alone.

When the fresh tick's timestamped admission record explicitly defers both
routine and critical work for a lane, autopilot excludes that lane from
starvation and restock recommendations. Its running, ready and headroom
counts remain visible. Either class admitting work, or an incomplete
verdict, leaves the usual gap checks in place.

Autopilot reports empty ready queues against lane-local headroom. A restock
proposal is limited to the smaller of that headroom and the remaining shared
fleet slots. A full fleet cap or closed admission gate yields a no-op while
the empty-queue gap stays visible.
When the fleet is at or above its global cap, autopilot suggests holding an
over-deep sibling only if its running jobs, combined with the jobs already
draining on held lanes, could bring the fleet below the cap. If jobs on
existing held lanes can already drain the fleet below the cap, autopilot reports a
capacity-bound no-op and waits for those jobs to finish. It also reports a
capacity-bound no-op when no additional sibling qualifies.
The shared fleet queue projection counts a job once in ready supply, using
the first valid READY row for its lane hint or lane-open status. Later copies
add no ready supply. Parked rows are still reported separately.
A job with a valid READY row is excluded from dependency recovery, even when
the same snapshot also contains a PARKED-DEP row for that job. This applies
to lane-hinted and lane-open READY rows in either file order.
The Leader's compact brief follows the same first-valid-row rule when
counting hinted and lane-open supply for its starvation headline. Lane-open
rows count toward that headline only for lanes that accept open work;
`codex-local` and `omlx` require an explicit hint, so they starve on hinted
supply alone.
The Fleet lane console uses the same rule for its ready-file queue depth
fallback and lane-open supply.
The Leader board's tier totals validate five-column dispatcher rows against
their matching requirements envelopes when `router-queue.md` is readable.
An invalid envelope excludes the row. When the envelope file is unavailable,
the tier tally falls back to the row's own fields.
`phm fleet ready-supply` uses the same rule for hinted and lane-open jobs.
The fleet truth `queued` count and the repos manager's per-repo `queueDepth`
follow it too, so repeated READY rows cannot inflate either.
The planner uses those counts for its supply floor, so repeated READY rows
cannot inflate the backlog. Parked rows are counted separately.
Planner autorun measures lane headroom against the configured target capped
by the dispatcher snapshot's `effective_target` when present. A readable
queue below the critical supply floor can still trigger a pass with zero
headroom.

An executor is unfed when it has free slots while runnable rows wait under
another lane's hint. Each tick the dispatcher computes this after its launches
and publishes it as `unfed_capacity` in `queue/status.json`: per lane `running`,
`target`, `held`, `utilization`, `headroom`, `waiting_elsewhere`, `unfed`, and
`blocked`, a count per reason code saying why those rows did not run there
(`missing_capability`, `data_class_exceeded`, `provider_backoff`,
`global_admission`, `deferred_after_selection`, `not_evaluated`, and the other
decision codes; `admission_stopped` when the load gate, a pause, the disk
guard or the desktop-update interlock stopped the whole tick). Held, full and zero-target lanes are never
unfed. When at least one lane is unfed the same record is appended to
`metrics/work-market.jsonl` as an `unfed_capacity` event, one row per tick. It
holds counts and codes only: no job ids, task text or credentials.

```sh
phm fleet unfed
phm fleet unfed --window 6 --json
```

`phm fleet unfed` prints each resource's utilization and its unfed capacity
now. Lane headroom uses the configured target, tightened by any valid lower
`effective_target` reported in the same tick. A missing or invalid configured
target makes the snapshot unusable for this calculation.
When the dispatcher omits its unfed block, the derived report also bounds
headroom using any valid lower lane `target` or `hard_cap` in
`queue/slots.json`. A target increase requires dispatcher confirmation.
Published unfed blocks use their own tick's targets.
The fleet-wide `unfedSlots` upper bound sums each unfed lane's smaller
count of headroom and rows waiting elsewhere, capped by total waiting rows
because lanes can see the same work. Each unfed lane also reports `feedable`:
the waiting-elsewhere rows it does not reject — the `deferred_after_selection`
blocked count, rows eligible on paper that still waited (deferral, batch
limit, tick end, or a pre-choose gate). `feedableLanes` lists the unfed lanes
with at least one such row and `feedableSlots` bounds the slots feedable work
could fill the same way `unfedSlots` bounds unfed headroom. Each lane also
reports `hintedBlocked` in the derived view: the same per-row verdict for
ready rows whose hint names that lane, so a lane's own hinted work that
quota, tier or capability rules keep from launching is named beside its
`readyHinted` count instead of hiding behind it — `deferred_after_selection`
for hinted rows the lane does not reject, `disk_guarded` under the same live
mark rules, and the fleet-stop code stamped for hinted rows exactly as
`blocked` stamps it for elsewhere rows. `hintedBlocked` is null where the
lane's unfed evaluation never ran (a published dispatcher verdict, a
held/full/zero-target lane, missing `ready.tsv`, or market inputs that leave
no lane view) and an empty object when the evaluation ran and no ready row
hints the lane. Waiting rows the
dispatcher's disk reuse-only gate deferred before market selection carry the
observed `disk_guarded` blocked code instead of `deferred_after_selection` —
the `queue/run/<job>.diskguard` mark names the gate, the same evidence
`phm fleet lane-starve` reads — so they never count as feedable while the
gate is live, and the report totals the carried marks as `diskGuardedRows`
(null when `queue/run` cannot be listed). The gate writes a mark only while
it is active but leaves it in place after the volume recovers until the job
launches, so a carried mark counts as live evidence only while the volume
still reads below the reuse-only threshold: the report's `diskGate`
carries the `freeGb`, `reuseOnlyBelowGb` and `reuseOnly` verdict —
dispatchd's own published `admission.disk_free_gb` sample when
status.json carries it (the frozen figure its `disk_reuse_only` verdict
derives from, since the daemon's verdict stays frozen while the volume
moves), else the same live `statvfs`/`DISK_REUSE_ONLY_GB` read dispatchd
applies — and on a
recovered volume the marks are stale leftovers that record ordinary market
codes and can count as feedable. An unmeasured volume keeps marks as
evidence rather than guessing. An unfed lane
whose every elsewhere row carries a rejection code — `cost_class_unknown`,
`tier_unavailable`, `quota_exhausted` — adds headroom to `unfedSlots` but
nothing to `feedableSlots`; when no unfed lane can take a waiting row the
text report says so, unless a fleet stop rather than lane eligibility kept
the rows from running. `feedable` stays null where no per-row eligibility
evidence exists: an unknown waiting-elsewhere count, or a lane that recorded
no blocked codes at all. If `ready.tsv` is unavailable, queue-derived
counts show as unknown. Published dispatcher counts still apply, and a free
lane with no waiting evidence has an unknown unfed verdict. A readable empty
queue supplies measured zero counts in the derived report. A partial dispatcher
block remains the source for tick counts even when its lane map is missing or
invalid. A missing tick total stays unknown. Missing lane counts also stay
unknown for lanes with spare capacity unless the tick recorded zero waiting
rows. A lane count above the tick's total is invalid, so it follows
the same fallback and its blocker counts are omitted. A separate ready-file read
still supplies current hint counts.
Published lane demand and blockers also use that fallback when the lane
record disagrees with the same tick's running count, launch target, headroom
or hold state. Older lane records may omit these cross-check fields.
The dispatcher counts waiting work only for lanes that were unheld with
headroom in that tick, and sets `unfed` only when that count is positive. A
record that breaks either rule is rejected. For a lane held or full in the
tick, that leaves zero waiting rows and no blockers, so its codes cannot
supply a fleet stop.
Actual placement depends on eligibility
and admission. The command then folds the unfed ticks of the last `--window` hours (default 24, at
most 168): ticks unfed and slot-ticks lost per lane, with the leading reasons.
The history includes both endpoints of the trailing window and excludes ticks
timestamped after the report time.
Each historical lane needs an unfed flag, positive headroom and waiting work
elsewhere. The fold excludes held lanes, counts of waiting work that exceed
the recorded tick total, and headroom that disagrees with the recorded running
count and target. Older rows can contribute when those cross-check fields are
missing. A tick counts when at least one lane has usable evidence.
If several snapshots share a tick timestamp, the last one with usable unfed
lane evidence supplies that tick's lane counts, slot-ticks and blocker counts.

The live report applies the operator's `HOLD` file to both published and
derived summaries, so a newly held lane stops contributing to unfed capacity
before the next dispatcher tick. A hold recorded in the dispatcher tick
still applies until a later tick clears it. The derived report also honors
holds in `queue/slots.json`. A lane missing from `queue/slots.json` gets the
dispatcher's defaults. A lane entry that is present but is not an object has
unknown derived eligibility reasons. Its holds, waiting counts and a recorded
fleet stop still apply. Held lanes can show physical headroom, and the
published waiting counts and blocker reasons still describe the observed tick.
An embedded admission record with a `ts` must match the status `last_tick`
to supply the fleet stop verdict. When supplied, `admit` must be a boolean and
`decision` must be `admit` or `stop`. Both fields must agree when present
together. If the embedded record fails these checks, the status pause marker
and published blocked reasons can still supply evidence.
Live ready-file counts use the first valid row per job ID, including when
estimating waiting work and blockers without a dispatcher summary. If
admission stopped before the market ran, the fallback uses the first row per
job with a valid ID and tier and takes its hint from the raw lane column.
Published waiting and blocker counts come directly from the dispatcher tick.
The live report and journal readers discard individual blocker counts above
the lane's waiting-elsewhere count. A job may contribute to several distinct
reasons, so the sum across reasons can exceed the number of waiting jobs.

The separate `resourcePlan` comparison uses the same advisory lane targets as
`phm resources plan` and shows how many additional slots could draw from
other lane hints after allowing for rows hinted here and lane-open rows.
Lane-open rows count as potential supply for each lane that accepts them in
this independent comparison; local executors require an explicit hint, so an
open row never covers a local lane's unfilled plan slots. The advisory
`unfedSlots` count stays null when plan
capacity is unknown, dispatcher status is stale, or `ready.tsv` is missing.
When the resource planner has an eligibility view of the ready queue, only
lanes covered by that view can reserve shared slots. A lane outside the view
can display its dispatcher queue count, but that count cannot establish
eligible demand or a positive slot recommendation.
Both the lane hint counts and the total waiting work for this comparison count
each job once, using its first valid row in the same `ready.tsv` read.
An observed empty ready file yields zero
advisory unfed slots because there is no waiting work to move. Dispatcher counts,
reason codes and the command's exit status still describe the actual market.
The same window's `route_decision` rows are folded into `overrides`:
each waiting job counts once, by its latest in-window decision — how many
jobs the market decided and how many left their hinted lane, by reason
(`resource_fit`, `preferred_lane_fallback`, `unknown_preference`) and by
hinted-to-chosen lane. An override counts when its endpoints match the
decision's declared preference and chosen lane, and those lanes differ.
Both lane fields must contain a valid lane or an explicit null. Null
`preferred_lane` records open work and null `chosen_lane` records an unrouted
decision. If global admission clears the chosen lane, the job counts as
unrouted even when the journal retains its proposed override. The dispatcher's `invalid_requirements` receipt records an unrouted
decision with no `preferred_lane`, because validation failed before the hint
could be read. It can supersede an earlier decision for the same job. Other
rows with missing or malformed lane fields are skipped before selecting the
latest decision. The dispatcher stamps decisions with the tick timestamp.
When timestamps match, the last valid decision appended for the job wins
across overrides, rejections and decision outcomes.
Decision and claim windows include both endpoints and exclude events
timestamped after the report time.
The improvement backlog also excludes future decisions and uses the last
valid append for a job when tick timestamps match. It requires an explicit
null chosen lane to count a job as unrouted and checks override endpoints
against the decision's preferred and chosen lanes before proposing work for
an unknown preference.
The same collapsed decisions also fold their
`rejected_lanes` into `rejections`: every lane the market refused each job,
with the reason codes that say why (`missing_capability`, `quota_exhausted`,
`saturated`, `lower_rank`, ...). `lanes` tallies each rejected lane per job
with its reason counts and `byReason` counts each job once per reason
across all its rejected lanes; `unrouted` counts decisions that chose no
lane at all. A lane contributes only if it differs from the chosen lane and
has at least one valid reason code. The first usable entry for each lane wins.
When the final decision has no chosen lane and records `global_admission`,
the fleet cap or per-tick launch limit blocked the job. The report counts it
once under `byReason.global_admission` and omits its provisional lane rejections
from the lane totals.
The same window's `claim` and `batch_claim` rows in
`metrics/jobs.jsonl` fold into `claims`: launches that actually left their
hinted lane, counted as events — a re-launched attempt is another real
launch — by `lane_override` reason and by hinted-to-launched lane. This is
the launch record the decision fold cannot see: `batch_session` moves a
combined session makes after each member's own decision appear here and
nowhere in `overrides`, and a decision overridden on paper but deferred
before launch never counts. Batch members count through their own
`batch_claim` events, and the synthetic `RQ-BATCH-*` session claim is excluded
from the total. A `batch_claim` naming an `RQ-BATCH-*` session is a
reservation like `launch_dedupe`: dispatchd journals it before the route
lock and spawn, so it counts only when the session's own `launch` receipt
confirms the attempt; a `launch_terminal` receipt, or a release that
journals no receipt (a busy route lock), leaves the member uncounted and
the member's next claim is what counts. Member rows under one session id
keep only the newest claim, and a `batch_claim` without a session id counts
as before. A `claim` marked `launch_dedupe: true` is a reservation.
It supplies the override only when a subsequent `launch` receipt for the
same job and lane confirms the attempt, with no intervening terminal
launch receipt or replacement claim. The launch timestamp determines the
report window, so a reservation just before the window can still qualify.
Legacy claims without the marker count as before. Receipts explicitly marked
`launched: false` are excluded. A claim whose hint and launch lane match counts
as a launch only, even if it carries an override code.
A missing or unreadable jobs ledger leaves `claims.claimed` and
`claims.overridden` unknown (null in JSON). A readable ledger with no
matching events supplies zero counts.
`claims.truncated` is true when the ledger
exceeded the retained tail, so those counts are a lower bound.
Every dispatcher version writes a `launch` receipt per launch, but only the
dedupe protocol writes the `claim` row that carries hint and override detail.
A `launch` receipt no claim record can pair with — an older pinned
dispatcher, or a launch outside the market's claim path — counts under
`claims.unclaimedLaunches`: launch activity is real while its lane-override
accounting stays unknown, so `claimed: 0` beside a positive count never
reads as "nothing launched".
The same window's `queue_reroute` rows fold into `reroutes`: the Leader's
own lane moves, which the route_decision stream never records — each
receipt is one applied re-hint of a READY row toward an under-target
included lane ahead of an expiring quota deadline, so every valid receipt
counts once while `jobs` reports the distinct jobs touched. `byReason`
tallies receipts by expiring-quota reason (`expiring_included_quota`,
`expiring_reset_bank`) and `lanes` tallies hinted-to-target lane pairs —
null `from` for open work — with per-pair receipt and distinct-job
counts. Rows that fail the writer's contract (missing
`resource_plan_under_target` marker, no `expiring_*` code, malformed lane,
deadline, count or timestamp fields) are skipped rather than guessed.
Each re-hint also pins the moved row's `max_cost_class` to `included`, so
the writer records the ceiling transition as `max_cost_class_before` /
`max_cost_class_after` on the receipt (null `before` is the market's
metered default); `costClassPinned` counts the receipts whose
before-ceiling was metered-permitting — null or `metered` — and whose
after-ceiling is `included`, the re-hints that revoked metered fallback.
Receipts written before the pair existed carry neither field, so a window
with no disclosing receipt reports `costClassPinned` as null — unknown,
never a fabricated zero.
The jobs and work-market journal readers retain the first line at a byte
cutoff when it starts on a line boundary. When the cutoff lands inside a
line, they discard its fragment, including when no newline follows it.
The same collapsed decisions also join the retained tail of
`metrics/jobs.jsonl` into `decisionOutcomes`: each decided job counts once,
by how its latest decision treated the hint — `hinted` (chose the declared
preferred lane), `overridden` (recorded a well-formed `lane_override`),
`open` (chose a lane with no declared preference), `unrouted` (chose no
lane) or `unexplained` (left a declared preference with no well-formed
override record) — then to the newest recorded outcome through the same
fold `phm router outcomes` uses. The fold tries timestamp fields in
precedence order until one parses. A parseable `mergedAt`, `closedAt`
or explicit revert timestamp takes precedence over the general row timestamp
for its verdict. This report considers dated merge, close and revert evidence
from the job's latest decision through report time, inclusive. An earlier
attempt's terminal evidence leaves the latest decision unresolved until a
merge or close is observed in that range. `byReason` recounts
overridden jobs by override reason and `byClass` tallies outcomes per
recorded `work_class` (`unclassified` when absent or outside the market's
closed values). The text report prints those tallies after the route groups
in market order (`bulk`, `standard`, `judgment`), followed by `unclassified`.
A missing jobs ledger leaves every decided job `unresolved`, and
`jobsTruncated` marks a tail-bound lower bound on outcomes.
`marketTruncated` flags a read that omitted older work-market journal bytes.
History, overrides, rejections and decision outcomes then cover only retained
evidence and may be incomplete for the requested window. Text output flags
the same limitation. Each fold's `available` flag still indicates whether
its journal was readable.
`--json` prints `fleet.unfed.v1`. `source` is `dispatcher` when status.json
carries the block and `derived` when the running dispatcher predates it; a
derived report compares lane counts with `ready.tsv` hints; when
`queue/slots.json` also parses it recomputes the same eligibility reason codes
the dispatcher would record (`derivedReasons: true` in `--json`), otherwise
reasons stay unknown. For API lanes whose derived cost class is metered, rows
without `max_cost_class=metered` receive `metered_api_opt_in_required`. The
derived view reads the same `state/resource-live.json` promo windows the
dispatcher does: an API lane advertised `included` flips to `metered` exactly
when no verified, fresh metered-included USD allowance with headroom covers
it, so the opt-in code appears and disappears with the window. The derived
view also replays dispatchd's other published per-destination gates:
`queue/claude-recoveries.json` marks active recovery children, which the
dispatcher excludes from `claude`, `claude-api` and every metered lane as
`claude_recovery_lane_excluded`; `bin/batch-sessions.json` scopes Devin, so
an out-of-scope repo — or a declared `size<=N` over `sm_max_lines` —
records `devin_scope_unavailable` (a devin-hinted row only while a
fallback lane stays open); and a codex-local-hinted row records
`local_scope_unavailable` when its declared `size<=N` exceeds 60 or —
for `mid`-tier rows — when the admission block's `local_mid` count
reaches `local_mid_cap`. The size bound
resolves exactly like dispatchd's `_size_hint`: the row's
router-queue.md `(attrs)` envelope first, then — only when no envelope
matches — the job's prompt body read from its `queue/prompts/` path (or
the canonical `queue/prompts/<job>.md`, with the runs-root `<job>.prompt`
serving an empty read), so an envelope-less row with no declaration
anywhere reads as unbounded, never as a guessed pass. The derived view also
replays dispatchd's post-choose in-flight deferral: right after the market
chooses a lane — ahead of the omlx, pacing, codex-local, worktree,
launch-hold, parked, freshness, empty-gate, batch and precheck legs — the
launch fill re-checks `j in alive or j in reaping or j in publishing` and
defers (`rest.append`) a market-chosen row whose OWN job is still live,
recording `job_in_flight` instead of `deferred_after_selection` on every
lane view where the row would otherwise defer, so it never counts as
feedable or launchable there. The replay folds the same runs-root
evidence the sibling target gate reads — the queue/run `*.reaping`
markers and `*.dispatched` launch-grace marks verbatim (raw membership,
no completion filter: a relaunch's grace mark must not be filtered by
the previous attempt's publish receipt, which claim archives to
`.publish.prev-*`), plus runs-root `*.base` records still lacking publish
evidence — a `.publish` receipt whose last RESULT line exists drops the
job, matching dispatchd's worktree-account retain leg. The ps/lsof
process legs, the publishing set and the retain legs' merge-fold and
artifact-freshness conditions stay unmodelled, so the verdict is the
same bounded approximation the sibling carries: it can miss a job alive
only through its process and can keep a released one whose `.base` the
reaper has not collected yet. A row carrying market rejections was never
chosen and keeps them; absent evidence keeps the gate unmodelled.
`phm fleet lane-starve`, `phm fleet launchable`, `phm fleet autopilot`
and `phm fleet unfed` feed the same evidence into their market replays.
The derived view also
replays dispatchd's weekly-quota pacing gate (`usage_verdict` /
`lane_admission`, RQ-PACE-TO-RESET): once the market passes a row, a lane
whose `queue/budget-overrides.json` `weekly_used_pct` sits ahead of its
`reset_at` window records `quota_pacing` instead of
`deferred_after_selection`. The routine limit is `min(1, elapsed + 0.10)`
inside a usable seven-day reset window — elapsed being the fraction of
that window already past at `nowMs` — and a flat 60% when the reset is
missing,
expired or beyond the window; jobs whose `- READY <id>` router-queue.md
line names P0 or critical may instead spend into the lane's 95% reserve.
Missing or out-of-domain usage readings admit exactly like dispatchd's
"usage unknown", and a usable reset reading without an evaluation instant
admits rather than guessing the window. dispatchd probes
codex-local's loopback before the scope check and publishes the tick's
verdict as admission `codex_local_healthy` beside `local_mid` and
`local_mid_cap`: a proven `false` records `local_unhealthy` on
codex-local-hinted rows instead, matching the dispatcher's elif order,
while an absent or non-boolean reading stays unknown and leaves the
scope verdicts standing. Gates with no
published reading stay unmodelled: per-tick fallback evaluation.
The derived view reads the same status.json lane records the report already
trusts, so a published `healthy: false` on omlx — the dispatcher's per-tick
loopback verdict — records `local_unhealthy` on that lane exactly as the
dispatcher's per-destination gate does, replacing `invalid_capability_advertisement`
(the lane keeps one `unavailable` code, last writer wins); a missing or
non-boolean reading stays unknown and blocks nothing.
The derived view also replays dispatchd's per-job empty-retry lane blocks.
`metrics/jobs.jsonl` folds each job's latest claim/finish — a newer claim
invalidates older finish evidence — and an `empty` finish inside 24 hours
whose `capability_failure` or `failure_reason` names a typed provider or
sandbox failure blocks that attempt's lane for the same task
(`task_hash`) or prompt (`prompt_hash`) until superseded; the identity
binds through the repo clone's `refs/remotes/origin/HEAD` under
`~/Projects/ashlrai` and the row's own prompt cell, and a finish row with
no typed reason can still gain `empty_capability_gh_unavailable` from a
fresh `<job>.log` tail whose mtime agrees with the finish. On a blocked
included-cost lane the row records the specific reason
(`provider_rate_limit`, `provider_authentication`, and the rest of the
typed set); `provider_authentication` additionally raises
`auth_failed_or_zero_quota`, and any live block closes every non-included
lane as `empty_retry_requires_included_capacity` — like the other
destination gates it never overwrites an earlier `unavailable` verdict,
so the recovery, Devin-scope and local gates still win when they apply.
The derived view also replays dispatchd's job-level empty gate
(`launch_precheck.empty_reason`): each candidate evaluation the gate
declines appends a `skipped_empty` row to `metrics/jobs.jsonl` and drops
the ready line, so a job restock re-mints keeps arriving as dead supply.
The same jobs tail folds each job's newest reason decline —
`task_empty_repeat_24h`, `prompt_empty_same_base_24h`,
`upkeep_empty_same_base`, the `rebase_*` verdicts — into a per-job code
the market replay attaches to every lane view: the row records the
recorded reason beside any genuine rejections and never
`deferred_after_selection`, so it cannot count as feedable or launchable.
Numeric-`code`/`precheck_code` rows are precheck DONE-NOOP declines, not
the empty gate; an `applied:false` row is the gate's dry run and vetoes
the verdict; a later finish, launch-terminal, publish, task-outcome or
resolved outcome supersedes it (claims and launches do not — an
in-flight attempt has produced no new finish evidence, and dispatchd's
DONE-NOOP `outcome` rows carry `launched:false` and do not supersede
either). Verdicts carry no freshness bound of their own: the gate
re-emits one per evaluation and reasons like `upkeep_empty_same_base`
have no 24-hour evidence horizon, so the bounded tail read is the
window. The retry-block fold consumes the same bounded jobs-ledger tail
the claims fold uses; off the dispatchd host, without a readable ledger,
or when a repo's `origin/HEAD` does not resolve that gate stays
unmodelled and rows score exactly like before, while the empty-gate
verdict fold needs only the ledger itself. `phm fleet lane-starve`,
`phm fleet launchable` and `phm fleet autopilot` feed the same evidence
into their market replays.
The same jobs tail also folds dispatchd's coded precheck/dupcheck
DONE-NOOP declines — the `skipped_empty` rows carrying a numeric
`code`/`precheck_code` the launch fill writes when `precheck()` or
`dupcheck_gate()` refuses a candidate, and the `precheck_skip` rows the
staged candidate dialect writes for the same verdicts
(jobs-ledger-dialect's `isPrecheckSkipRow`). dispatchd runs that gate
after the empty gate and batch formation — the last per-job check
before claim — and drops the ready line, so a job restock re-mints
keeps arriving as dead supply the empty-gate fold deliberately excludes.
The fold keeps the job's newest coded decline until dispatch evidence
supersedes it: a later `claim`, `batch_claim` or `launch` receipt proves
the candidate passed the gate (or was batched past it), a `finish`,
`launch_terminal`, `publish`, `task_outcome` or resolved `outcome`
proves the attempt ended, and an `applied:false` row on either
skip-gate spelling vetoes the verdict as the gate's dry run.
DONE-NOOP `outcome` rows carry `launched:false` — refused, not
resolved — and never supersede, while a newer reason-flavor
`skipped_empty` is the empty gate's own verdict and reports through
that fold instead. Verdicts carry no freshness bound of their own:
dispatchd re-emits one per candidate evaluation and the bounded tail
read is the window. A live verdict makes `derivedRowCodes` emit
`precheck_skip` on every lane view — after the empty gate's earlier
verdict when both stand, before the pacing and worktree verdicts the
row never meaningfully reaches — beside any genuine market rejections,
so it never counts as feedable or launchable. Like the empty-gate fold
it is a pure jobs-ledger read needing only the ledger itself, and
`phm fleet lane-starve`, `phm fleet launchable`, `phm fleet autopilot`
and `phm fleet unfed` feed the same evidence into their market
replays.
The derived view also replays dispatchd's ACTIVE_LAUNCHES gate — the
check the launch fill applies to each candidate before the retired,
recut, duplicate-request and dead-supply drops and before the market
itself chooses a lane. `update_launch_state` folds the whole jobs
ledger into a per-job attempt set: a `launch` receipt or a `claim`
carrying `launch_dedupe` reserves the job, and a `finish` or
`launch_terminal` receipt releases it — a plain claim reserves
nothing. A ready row naming a job still in that set defers every tick
(`dispatch_deferred` with reason `active-attempt`) so re-queued work
never double-launches while its earlier attempt is in flight, and the
replay records `active_attempt` instead of `deferred_after_selection`
on every lane view — ahead of the dead-supply, empty-gate, pacing and
worktree verdicts the pre-market check precedes, except the
`recovery_superseded`/`recovery_done` drops dispatchd evaluates before
ACTIVE_LAUNCHES — beside any genuine
market rejections, so it never counts as feedable or launchable. The
fold is a pure jobs-ledger read over the same bounded tail the other
gate folds consume — no host probes — so it evaluates wherever a
ledger tail is readable; dispatchd folds the full ledger, so an
attempt whose launch receipt aged out of the tail reads unmodelled,
the same lower-bound caveat the sibling folds carry. `phm fleet
lane-starve`, `phm fleet launchable`, `phm fleet autopilot` and
`phm fleet unfed` feed the same evidence into their market replays.
The derived view also replays dispatchd's pre-market dead-supply drops —
the checks the launch fill applies to each candidate before the market
sees it. A job that owns a `queue/claude-recoveries.json` entry records
`recovery_superseded` (superseded by its `-CR1` child), and a `-CR1`
recovery child whose entry already reads `done` records `recovery_done`;
a job listed in `queue/RETIRED` or named by a `- RETIRED` line
in `queue/router-queue.md` records `retired`; a publish receipt
(`<job>.publish`) whose last RESULT line starts `RESULT PR` records
`result_pr`, and a `RESULT EMPTY` receipt records `result_empty` only on
an `RQ-DRAIN-<repo>-<pr>-<sha>` job, matching dispatchd's `drain_target`
shape; and a `queue/run/<job>.batched` lease records `batch_leased`.
First match wins in dispatchd's order — the two recovery codes,
`retired`, `result_pr`, `result_empty`, `batch_leased` — and a live code
replaces `deferred_after_selection` on every lane view, superseding even
an empty-gate verdict since the row is dropped before that gate runs, so
it never counts as feedable or launchable. Every leg reads runs-root
files only, so the gate evaluates on any host with a runs directory;
dispatchd's claude-recovery drop precedes retired()'s fail-close, so an
unreadable router-queue.md still yields the recovery verdicts while
every later leg holds the whole tick — an absent queue read otherwise
yields no dead verdicts rather than partial ones, and
a missing recoveries file, RETIRED list, receipt or run listing degrades
only its own leg. `phm fleet lane-starve`, `phm fleet launchable`, `phm fleet
autopilot` and `phm fleet unfed` feed the same evidence into their
market replays.
The derived view also replays dispatchd's fix_main/drain same-target
in-flight deferrals — the checks the launch fill applies after the
RESULT/lease dead-supply drops and the disk reuse-only mark but before
the market chooses a lane. Each tick dispatchd rebuilds two target
sets from its `alive` process set: `fix_main_repos`, the `_job_repo`
of every alive `RQ-FIX-MAIN-*` job carrying no `.rc` exit status and
no RESULT publish line, and `drain_targets`, the `(repo, pr)` pairs
`drain_target` extracts from the other alive jobs under the same
completion filter — then defers (`rest.append`) a ready
`RQ-FIX-MAIN-*` row whose repo cell joins the first set and a ready
`RQ-DRAIN-<repo>-<pr>-<sha7>` row whose `(repo, pr)` joins the second,
one target one agent. The replay approximates `alive` from runs-root
evidence — the queue/run `.dispatched` launch-grace marks and
`.reaping` exclusions plus the runs-root `.base` worktree records,
filtered by the same `.rc`/RESULT completion reads and `_job_repo`'s
`.line`-then-`.base` repo resolution — because the ps/lsof process
legs, the publishing set and the retain legs' recency/merge conditions
stay unmodelled: the wait sets can miss a job only its process proves
and can keep a released one whose `.base` the reaper has not collected
yet. `ACTIVE_LAUNCHES` is not a member source — dispatchd builds both
sets from `alive` alone, so a claimed-but-not-yet-launched sibling
holds the target only once its grace mark, worktree record or process
appears. The codes report `fix_main_in_flight`/`drain_in_flight`
instead of `deferred_after_selection` on every lane view — after the
dead-supply codes and before the empty-gate, pacing and worktree
verdicts the pre-market check precedes — beside any genuine market
rejections, and a live `.diskguard` mark still rewrites either to the
observed `disk_guarded` since dispatchd consults it first. `phm fleet
lane-starve`, `phm fleet launchable`, `phm fleet autopilot` and `phm
fleet unfed` feed the same evidence into their market replays.
The derived view also replays dispatchd's parent-active deferral — the
check the launch fill applies to each surviving candidate right after
the claude-recovery drop and before ACTIVE_LAUNCHES. A ready row that
is an undone `-CR1` recovery child defers every tick (`rest.append`)
while its parent job is still active, because dispatchd requeues every
non-done recovery entry each tick — the child waits on every lane until
the parent's attempt finishes, and the replay records `parent_active`
instead of `deferred_after_selection` on every lane view, beside any
genuine market rejections, so it never counts as feedable or
launchable. dispatchd's parent union is `alive | reaping |
publishing | ACTIVE_LAUNCHES` plus a `~/Projects/ashlrai/wt/<parent>`
directory probe; the replay models the three observable legs — the
queue/run `*.reaping` listing, the jobs-ledger ACTIVE_LAUNCHES fold and
the host worktree probe (evaluated only where `~/Projects/ashlrai`
exists, like the finished-worktree gate) — while the `alive` and
`publishing` legs come from dispatchd's `ps` scan and `lsof` cwd probe,
none of which the runs root publishes, so a parent active solely
through them stays unmodelled: the verdict is a lower bound on
dispatchd's wait set, never a guessed one. A child whose recovery entry
already reads `done` never reaches this gate — the claude-recovery
drop removes it first and the replay records `recovery_done` — and a
recoveries file that is absent or malformed yields no children, so the
gate stays inert rather than guessed; when undone children exist but
none of the three legs is observable on the host the gate stays
unmodelled entirely. `phm fleet lane-starve`, `phm fleet launchable`,
`phm fleet autopilot` and `phm fleet unfed` feed the same evidence into
their market replays.
The derived view also replays dispatchd's finished-worktree deferral —
the check the launch fill applies after market selection, quota pacing
and the codex-local scope gates, ahead of launch_hold, the parked and
repair-freshness checks and the empty gate. A ready row whose job's
`~/Projects/ashlrai/wt/<job>` directory still exists defers every tick —
"finished worktree awaiting reap: never double up" — and records
`worktree_pending_reap` instead of `deferred_after_selection` on every
lane view where the row would otherwise defer, so it never counts as
feedable or launchable. Two exemptions mirror dispatchd's: a job named
in `queue/keep.txt` (the one-shot supervisor pass the launch consumes)
and a publish receipt whose last RESULT line is neither `RESULT PR` nor
`RESULT EMPTY` — PUBLISH-ABORT, FAIL and friends mark work the
supervisor still owns, while PR/EMPTY receipts and no receipt at all
stay deferred. The wt/ probes need the dispatchd host's checkout root,
so the gate evaluates only where `~/Projects/ashlrai` exists — like the
candidate gate it stays unmodelled elsewhere — while an absent or
unreadable keep.txt reads as empty and a missing receipt as no RESULT
line, matching dispatchd's `rd()` defaults. A pacing-blocked row keeps
`quota_pacing` and a row carrying rejections was never chosen, exactly
like dispatchd's order; an empty-gate or dead-supply verdict keeps its
earlier precedence since the recorded decline is the job's terminal
truth once the worktree clears. `phm fleet lane-starve`, `phm fleet
launchable`, `phm fleet autopilot` and `phm fleet unfed` feed the same
evidence into their market replays.
The derived view also replays dispatchd's recut admission gate — the
`RecutAdmission.decide` check the launch fill applies to each surviving
candidate right after `retired()` and before the duplicate-request
check, and only for the literal `phantom` repo column. The recut loop
publishes `RQ-PHX-RECUT<pr>L<k>` jobs for stale conflicting PRs and
appends one `queue/recut-loop.jsonl` row per durable write carrying the
PR number, the immutable head SHA and, on pre-publication reservations
only, a `leaseUntil` fence; the gate folds that ledger into job-id ->
(pr, headSha) identities — the `id` must fullmatch
`RECUT([1-9][0-9]*)L[1-9][0-9]*`, stay within 64 chars, `pr` must equal
the RECUT number as an int, `headSha` must be 40 lowercase hex and
`leaseUntil` must be absent, and a job whose rows disagree on the key
is dropped entirely since an ambiguous identity can never satisfy new
work — then asks each phantom-column ready row whether its key already
merged or is still owned. A key whose last-sorted identity job has a
`merged_jobs(JOBS)` receipt records `recut_already_merged` — the skip
leg drops the row like the other dead-supply verdicts — and a key a
different identity job still holds active records `recut_in_flight`,
the defer leg that requeues the line every tick until the owner
finishes (`owner != j`, so a job never defers against itself, like the
duplicate-request check); a merged verdict outranks a live owner
exactly like `decide()`. Both codes report instead of
`deferred_after_selection` on every lane view — after `retired()` and
before the duplicate-request, RESULT/lease and empty-gate verdicts
dispatchd evaluates only after the check passes — beside any genuine
market rejections. The owner set's modelled leg is ACTIVE_LAUNCHES,
the same jobs-ledger fold the sibling gates read: dispatchd's `alive`
process scan, the `bundle_member_of`/`recuts.launched` batch-member
leg and same-tick launches stay unmodelled, so `recut_in_flight` is a
lower bound on dispatchd's defer set while a stale unreleased launch
receipt can hold one dispatchd would release — the same
ledger-vs-process caveat the sibling folds carry — and the skip leg
needs no liveness at all. `batcher.parse_rows`' fail-open read means a
missing, unreadable or malformed recut-loop.jsonl yields dispatchd's
empty ledger and no verdicts, never a guessed admission, and the
merged fold reads the same bounded jobs tail so an aged-out receipt
reads unmodelled. `phm fleet lane-starve`, `phm fleet launchable`,
`phm fleet autopilot` and `phm fleet unfed` feed the same evidence
into their market replays.
The derived view also replays dispatchd's duplicate-request deferral —
the `launch_precheck.request_hash` identity plus the `claimed_requests`
fold the launch fill builds before the market chooses. Each surviving
candidate's request — repo cell, the sorted non-scheduling `(attrs)`
tokens (`P\d+` and `pool=`/`tier=`/`repo=` excluded), the task text
after `): ` and the prompt's before/after context around the task line,
with the standard router-queue preamble stripped — hashes to the digest
the claim row's `request_hashes` list records at launch;
`RQ-DRAIN-PHX-REB-<n>` jobs on the phantom repo normalize their own id
to `<job>` and `RQ-(FIXUP|REBASE|RECUT)-<repo>-<pr>` repair targets
carry their kind/pr identity. A ready row whose digest an active claim
already owns defers every tick (`dispatch_deferred` with reason
`duplicate-request`, `repeatOf` naming the owner) unless the owner is
the row's own job, and the replay records `duplicate_request` instead
of `deferred_after_selection` on every lane view — after the `retired`
drop and recut admission check and before the RESULT/lease dead-supply
codes, exactly dispatchd's order — beside any genuine market
rejections, so already-claimed
duplicate work never counts as feedable or launchable. The owner set is
`alive | ACTIVE_LAUNCHES`; the replay sees only the ledger-evidenced
half — claims whose job `activeLaunchJobs` still counts in flight — so
a duplicate owned solely by host-process liveness stays unmodelled, the
same lower-bound caveat the sibling folds carry. The hash needs each
row's own prompt cell (`rd(f[4])` semantics: strict UTF-8, universal
newlines, `''` on failure — a cell that does not resolve produces no
verdict, never a guessed duplicate), and the fold reads the same
bounded jobs tail plus those cells, so it stays unmodelled without
ready text or a readable ledger. `phm fleet lane-starve`, `phm fleet
launchable`, `phm fleet autopilot` and `phm fleet unfed` feed the same
evidence into their market replays.
The derived view also replays dispatchd's repo-priority pause — the
first per-row gate in the launch fill's claim loop, ahead of the
claude-recovery drop, ACTIVE_LAUNCHES, retired(), the recut and
duplicate-request checks, the RESULT/lease drops, the empty gate,
market selection, quota pacing, the finished-worktree mark,
launch_hold, the parked/repair freshness checks and the batch and
desktop-interlock legs. The owner steers per-repo throughput through
`~/.ashlr/repo-priority/<owner>@<repo>` (`boost`, `normal` or `pause`,
promoted from `repo-priority-requests/` each tick), and dispatchd
publishes the verdict it used as `queue/repo-shares.json` — one
`repo_share` row per `repo_key()` of a surviving candidate whose
`priority` is the same nudge `work_market.repo_priority` returned. A
ready row whose repo column `repo_key()`s to a `pause` repo defers
every tick on every lane until the owner unpauses, and the replay
records `repo_paused` instead of `deferred_after_selection` on every
lane view — ahead of every other per-row gate verdict, even the
`recovery_superseded`/`recovery_done` dead codes dispatchd evaluates
only after the pause check passes — beside any genuine market
rejections, so a paused repo's rows never count as feedable or
launchable. `repo_key` is ported exactly (lowercase, prepend
`ashlrai/` to a slash-free label, keep only a fullmatching
owner/name), each job's first valid ready row decides like
dispatchd's `seen` dedup, and the shares file is a runs-root read so
the gate evaluates on any host with a runs directory — an absent,
over-bound or shapeless snapshot stays unmodelled rather than
guessed. `phm fleet lane-starve`, `phm fleet launchable`, `phm fleet
autopilot` and `phm fleet unfed` feed the same evidence into their
market replays.
The derived view also replays dispatchd's DONE-NOOP candidate gate —
the check the launch fill applies to every surviving candidate before
the market ranks them, ahead of the repo-priority pause and every later
per-row gate. A ready row is retired when its work already landed: the
jobs-ledger `merged_jobs` fold keeps each `outcome`/`MERGED` receipt as
a `(repo.removeprefix("ashlrai/"), job)` pair plus a fleet-wide set for
repo-less receipts, and the row's raw repo cell plus job id matching
either leg records `already_merged`; otherwise `terminal_target` reads
the row's own prompt cell for the explicit `pr=` envelope targets, the
`RQ-DRAIN-<repo>-<pr>-<sha7>` id leg and the refix `repair_target` id,
and retires the row as `target_pr_merged` or `target_pr_closed` when
their fresh `admission_history` pr_states fold proves the single named
target PR terminal — or as `source_prs_terminal` for a LAND job whose
every `land_sources` PR is MERGED or CLOSED. The pr_states fold keeps
only timezone-aware, non-future outcome rows, lets MERGED stay sticky
while CLOSED/OPEN decay to `unknown` after 300 seconds, and the
already-merged leg needs no prompt read at all — only surviving rows
pay one `rd()`-semantics cell read, so an unreadable prompt simply
leaves that row's prompt-derived verdict unmodelled. dispatchd's
`for f in cand` evaluates every valid row with no `seen` dedup, so a
job id retires when ANY of its rows is terminal and the last terminal
row's reason wins; the replay evaluates in the same ready order and
records the reason instead of `deferred_after_selection` on every lane
view, beside any genuine market rejections, so already-landed work
never counts as feedable or launchable. The fold reads the same
bounded jobs-ledger tail the sibling gates consume, so it stays
unmodelled without ready text or a readable ledger. The same tail's
recorded DONE-NOOP `outcome` rows — `state:"DONE-NOOP"`,
`launched:false`, a terminal-work `reason` — union into the verdict:
the launch fill logs one when the candidate gate, the recut skip leg
or the repair/land freshness legs (`gh pr view` through the host's
scoped identity, which the pr_states fold cannot see) refuse a ready
row whose work already landed. Only the terminal PR-state reasons fold
(`already-merged` normalized to `already_merged`, `target_pr_merged`,
`target_pr_closed`, `source_prs_terminal`); the non-terminal
`target_pr_conflicts_resolved`/`target_pr_checks_resolved` freshness
verdicts stay unmodelled, and the recut gate's recorded `recut-*`
skip-leg reasons stay out of this union too — that gate replays from
`queue/recut-loop.jsonl` directly — irreversible merge
verdicts (`already_merged`, `target_pr_merged`) stay sticky while
close-based verdicts (`target_pr_closed`, `source_prs_terminal`) expire
after 300 s so a historical close never hides reopened work, a later
claim, launch or resolution supersedes the decline, and the prediction
keeps its reason on a conflict — so a live-verified terminal verdict the
bounded ledger evidence missed still keeps the row out of feedable and
launchable supply.
`phm fleet lane-starve`, `phm fleet launchable`, `phm fleet autopilot`
and `phm fleet unfed` feed the same evidence into their market replays.
The derived view also replays dispatchd's launch_hold gate — the check
the launch fill applies right after the finished-worktree mark and
before the parked and repair-freshness checks, so only market-chosen,
pacing-admitted, worktree-clear rows ever reach it. A failed launch is
not dropped: `launch_failure` records the attempt in
`queue/launch-retries.json` and requeues the ready line while the
bounded budget lasts — at most `LAUNCH_MAX_ATTEMPTS` (3) tries with
doubling `LAUNCH_BACKOFF_S` (120s) backoff, then a permanent `gave_up`
receipt — and only a change to the queue input resets the count, since
the state's `key` is `launch_retry_key(job, prompt)`:
`park_key`'s sha256 of the job id, a NUL and the prompt cell's text
(`rd(f[4])` semantics — strict UTF-8, universal newlines, `''` on
failure), so a lane move or reroute keeps the same attempt history
while an edited prompt starts it over. A `wait` verdict requeues the
line until `retry_at`; a `gave_up` verdict drops it from ready.tsv
entirely — dead supply on every lane until the line or prompt changes.
The replay records `launch_retry_wait` and `launch_gave_up` instead of
`deferred_after_selection` on every lane view where the row would
otherwise defer, exactly like pacing and the worktree mark — a
pacing-blocked or worktree-marked row keeps its earlier verdict since
dispatchd consults the hold only after those checks clear, and a row
carrying rejections was never chosen — while every recorded
dead-supply, empty-gate and precheck verdict keeps its precedence, the
same terminal-truth rule the sibling post-selection gates follow. The
state file is a runs-root read so the gate evaluates on any host with
a runs directory; `jload`'s fail-open semantics carry over — a
missing, unreadable, malformed or non-object file reads as the empty
hold table and every absent input degrades to no verdicts, never a
guessed hold — and only jobs the ledger actually tracks pay one
prompt-cell read, with each job's first valid ready row deciding like
dispatchd's `seen` dedup. `phm fleet lane-starve`, `phm fleet
launchable`, `phm fleet autopilot` and `phm fleet unfed` feed the same
evidence into their market replays.
The derived view also replays dispatchd's precheck park gate — the check
the launch fill applies right after launch_hold and before the
repair/land freshness checks, the empty gate, batch formation, the
desktop interlock and the precheck itself, so only market-chosen,
pacing-admitted, worktree-clear, hold-clear rows ever reach it. A
market-chosen row whose empty-run precheck returns code 13 is not
dropped: `park()` records `{key, count, retry_at, code, reason}` under
the job id in `queue/precheck-parked.json` and requeues the line on
exponential backoff — 1, 2, 4 … capped at 60 minutes, count capped at
7 — while `parked()` defers the row (`rest.append`) every tick until
`retry_at`, and a successful precheck pops the entry. The entry's `key`
is the queue-input identity: `park_key`'s sha256 of the NORMALIZED ready
line dispatchd built for the claim — the row's five original cells with
the lane column overwritten by the market's chosen lane plus the sixth
cell re-dumped as `json.dumps(spec, separators=(",",":"))` — a NUL
separator and the prompt cell's text (`rd(f[4])` semantics). Any change
to the line — a lane move or reroute included, since the chosen lane is
inside the hash — the spec or the prompt produces a different key,
`parked()` pops the stale entry and the job runs its precheck again
instead of waiting out the backoff. Because the key embeds the chosen
lane the verdict is per-lane: `readReadyParks` returns the job id ->
lane whose normalized-line key still matches while `retry_at` is
future, and `derivedRowCodes` emits `precheck_parked` only on that
lane's view — the same lane dispatchd must re-choose for the park to
keep holding — replacing `deferred_after_selection` there like the
other post-selection gates while pacing, worktree, launch_hold and
every earlier verdict keep their precedence. Reproducing the key
byte-exact means re-dumping the requirements spec the way
`work_market.requirements`/`from_envelope` leave it — member order
preserved, `preferred_lane`/`needs` setdefault-appended, the repo fixup
restating the row's bare repo column last, `impact` rendered from its
JSON lexeme so `2` stays `2` and `2.0` stays `2.0` — and a row whose
spec cannot be re-dumped that way contributes no verdict rather than a
guessed park. The state file is a runs-root read with `jload`'s
fail-open semantics, so every absent or malformed input degrades to no
verdicts; the due-entry leg — a passed `retry_at` deferred only while
the tick's precheck budget is spent — is tick-transient like every
other budget gate and stays unmodelled.
Ready rows are validated exactly like the dispatcher's
`work_market.requirements`: a malformed job id, tier or requirements spec —
including a spec-less row whose `queue/router-queue.md` `(attrs)` envelope
fails validation — never reaches the market, so the report counts it in
`invalidRows` and excludes it from `waiting` and the unfed math, matching the
dispatcher's `_waiting` set. dispatchd's candidate gate runs even earlier:
before requirements it requires the repo clone under
`~/Projects/ashlrai`, the prompt cell's realpath under the literal
`queue/prompts/` prefix and the prompt file itself, and rows failing any
leg join the same `invalidRows` count — the read replays those probes
through `readReadyAdmission` whenever the checkout root exists, and off
the dispatchd host the gate stays unmodelled rather than guessed. Tiers, cost classes and data classes must use
their declared values. On an admission-stopped tick the dispatcher
counts every JID+tier-valid row by its raw lane column instead, and the
derived report follows that. Independently of `source`, `fleetStop` names the
tick's fleet-wide stop in the dispatcher's own codes — `admission_stopped`
when the PAUSE file, disk guard, load gate or desktop-update interlock kept
the market from running, `global_admission` when the launch budget or fleet
cap was spent — or `null`
when no stop is recorded. `fleetStopWhy` names the recorded reason when
status.json kept one: the PAUSE file's parsed reasons, the admission gate's
reasons, the joined admission reason, or the cap/launch-budget comparison;
it stays null when the stop kept no readable detail — except that the
desktop-update interlock is the one market skip status.json cannot record
(dispatchd's `desktop_update_interlock.held(H)` reads only the
`~/.ashlr/DESKTOP_UPDATE_STOP` sentinel), so an `admission_stopped` verdict
that arrives with no recorded reason reports `desktop update interlock held`
when the sentinel reads held at report time, and stays unexplained when it
does not. The verdict comes from
status.json's `paused`
and `admission` fields even when no lanes have blocked rows. Published
`blocked` codes provide fallback evidence. An `admission_stopped` code from
either source outranks `global_admission` from the other. When the published
codes raise the status verdict this way, `fleetStopWhy` is null unless the
interlock sentinel supplies the missing reason, because
status.json recorded the reason for a different stop. Derived per-lane reasons use
the fleet-wide stop when one is recorded. Each resource's `feedable` counts
the waiting-elsewhere rows the lane does not reject — its
`deferred_after_selection` blocked count — and `feedableLanes`/`feedableSlots`
roll the same bound up fleet-wide; both stay null where per-row eligibility
was never evaluated, matching the `unfed`/`unfedSlots` unknown-stays-unknown
rule. Rows carrying the dispatcher's `.diskguard` mark record `disk_guarded`
instead and never count as feedable while the runs volume still reads below
the reuse-only threshold (`diskGate.reuseOnly`); `diskGuardedRows` totals the
carried marks across the waiting set either way.
`--json` also carries `statusAsOf` (status.json's `last_tick` as ISO-8601, or
null) and `statusFresh`: the snapshot is fresh only when `last_tick` parses,
is not in the future, and is within the same two-minute window the spend
projection applies; with no evaluation clock freshness stays `null` (unknown),
and a stale or untimestamped snapshot is still reported — flagged, never
hidden — as the dispatcher's last published state. Text output prints the same
caveat after the utilization summary.
It exits 1 when fresh status shows at least one unfed lane and 0 when fresh
status establishes that none are unfed. Exit 2 means the current verdict is
unknown because status is unreadable or stale, or because the report has
unknown lane verdicts and no confirmed unfed lane. The report is read-only.
The resource plan uses the same bounded local host and Tailnet evidence as
the resource planning command. A fresh dispatcher lane hold or fleet pause
sets `additional_slots` to zero for the affected reported lane, even when
queue depth or concurrency limits are unknown. `target_concurrency` follows
the observed running count and stays unknown when that count is missing.
The isolated fleet
MCP server's `fleet_unfed` tool serves the same `fleet.unfed.v1` assembly —
the same `readUnfedReport` read this command and the tool share — with
`windowHours` taking the `--window` bound; see
[the fleet tool catalog](MCP-TOOLS.md#phantom-fleet--isolated-fleet-server-phm-mcp-fleet).

The Leader records these targets and the projected unused quota per deadline
on the Fleet Board. On a live tick it may also re-hint eligible READY rows
toward under-target included lanes, earliest verified deadline first. A
supported reset proposal may affect that order, but does not spend a reset.
Before moving a hint, the Leader caps the plan's lane target by the dispatcher
tick's configured target, its effective launch target when valid, and any
valid lower target in the current `queue/slots.json`. A target increase takes
effect only after the dispatcher reports it.
Both the planning read of eligible READY rows and the locked re-hint pass
require an admitting dispatcher snapshot: the embedded admission record's
`admit`/`decision` pair must be consistent, and only an explicit admit —
`admit: true` or `decision: "admit"` — unlocks the read. If the record
includes `ts`, it must match the snapshot's `last_tick`. On a mismatch, a
contradictory verdict or a missing admit verdict the advisory plan supplies
no queue-demand evidence — `queued_jobs` stays unknown rather than trusting
dispatcher counts that can include parked work — and the Leader leaves the
ready file untouched. Older snapshots may omit `admission.ts`.
The Leader only edits the existing `queue/ready.tsv` under the dispatcher
and ready-file locks. Eligible rows may move off a lane with exhausted
credits, automatic provider backoff or a quota-pacing block even when that
lane has an earlier deadline. Operator-held lanes, parked, retired,
exclusive and legacy rows without an explicit requirements cell stay put.
Active attempts observed in the jobs ledger are excluded, and each READY
job is considered once. A re-hinted row cannot
fall back to metered execution. Dispatch still decides whether and where to
launch. During the locked read, rerouting caps the planned lane target by
both the dispatcher tick's launch target and the configured target in
`queue/slots.json`, when present. A target decrease takes effect immediately
for rerouting. A target increase needs dispatcher confirmation. The move is
recorded with the capped target in `metrics/work-market.jsonl` as
`work-market.v1` / `queue_reroute` with `resource_plan_under_target` and
`expiring_included_quota` or `expiring_reset_bank`; these are not claim or
route-decision events, so `phm fleet unfed` accounts for them in its own
`reroutes` fold rather than in `overrides` or `claims`. Each receipt also
carries `max_cost_class_before` / `max_cost_class_after` — the row's
declared cost ceiling before the rewrite (null when the spec leaves it
undeclared, the market's metered default) and the `included` it is pinned
to — so the journal records the whole spec mutation the re-hint applied,
not only the lane move.

## Dispatch-neutral queue snapshot

The Leader board's `queueDepthByTier` counts READY work across the fleet,
including rows with an empty lane column or an explicit
`"preferred_lane": null` in the requirements. The first valid READY row in
file order supplies each job's tier, whether it has a lane hint or is open.
Open jobs have no per-lane attribution.
For five-column dispatcher rows, the board uses matching requirements
envelopes from `router-queue.md` and excludes rows with invalid requirements.
If the Markdown file is absent, the parser uses the lane column. If the file
exists but cannot be read within the 32 MiB bound, tier depth is unknown.

The Leader board estimates the number of conflicting PRs from rebase job IDs
in `ready.tsv`. It includes ready, waiting, blocked, held and parked rebase
jobs, and rows from exports without a status. It excludes in-flight and
historical rows (`RUNNING`, `DONE`, `FINISHED`, `LANDED`, `MERGED`, `FAILED`,
`CANCELLED`, `SPLIT-PARENT`, and the same words under `status=` or `state=`).
It expands batches into their member PRs, and counts each PR once across job
IDs. When the row carries repo evidence — a header repo column, a
`repo=`/`repository=`/`project=` cell, or the positional repo slot — the
batch id's embedded repo anchors the member split, so digit-suffixed repo
names and three-or-more-member batches count every member under the right
repo. Rows without agreeing repo evidence keep the conservative unanchored
read, which may under-count a larger batch but never invents PRs. Queuegen's
`-retry<N>` rebase retries resolve to their base job's PRs —
a retry is the same conflict, not a new one. References in titles, prompts,
and requirements do not contribute to the estimate.

The board groups reported tiers by the [router tier vocabulary](#tier-values)
after trimming whitespace and folding case, and also keeps the legacy `low`
bucket the ready-queue reader still counts. READY rows with missing or
unsupported tier labels are counted under `unknown`.

The Leader board's conflict trend compares distinct observations in timestamp
order. A retry at the same timestamp replaces the earlier observation for that
tick. After a clock rollback, samples dated after the current tick are dropped.
The delta and trend are unknown until the current count has an earlier
observation to compare against.

`phm queue` owns the separate `queue.v1` coordination snapshot at
`~/.ashlr-runs/queue/queue.v1.json`. `--dir <directory>` selects an isolated store.
The CLI accepts and round-trips the same requirements. Adding to this snapshot
does not append to `ready.tsv` or start a worker. There is no second scheduler
cutover here; live production remains the router Markdown and dispatcher path.
Do not dispatch the same jobs through two schedulers.

## Commands

```sh
phm queue import router-queue.md --json
phm queue list --json
phm queue add RQ-EXAMPLE --priority P0 --tier frontier --needs git,gh,node \
  --repo phantom --scope 'Implement the feature' --acceptance 'Tests pass' \
  --deps RQ-PREREQUISITE --json
phm queue claim RQ-EXAMPLE --owner worker-1 --json
phm queue done RQ-EXAMPLE --owner worker-1 --pr-url https://github.com/ashlrai/phantom/pull/123 --json
phm queue done RQ-EXAMPLE --owner worker-1 --json
phm queue block RQ-OTHER --owner worker-2 --reason 'Waiting for prerequisite' --json
phm queue export --json > queue-backup.json
phm queue export --md --json
```

`claim` requires READY and all dependencies present and DONE. Missing dependencies
fail closed. `done --pr-url` records PR-OPEN without releasing the claim; `done`
without a PR URL records DONE. These are operator-reported states, not evidence
of GitHub merge checks. `block` records BLOCKED and closes the active claim.
Completion and blocking require the last active claim's owner. This is local
coordination, not an authentication boundary. There is no automatic reclaim,
retry, promotion of HOLD/PROPOSED, dispatch, or merge.

`--help` is side-effect free. Unknown commands, flags, irrelevant options and
missing operands fail before mutation. All commands support `--json`, including
errors; failures return exit code 1. `list` and JSON export do not create files.

Under `--json`, a failure prints the standard command envelope
`{schemaVersion:1, command, error:{code, message, fix}}` on stdout — the same
shape the node, fleet and org verbs answer — for the job commands and every
other `phm queue` verb (`stuck`, `supply`, `stats`, `report`, `yield`, `wait`,
`batches`, `autofill`, `visits-sync`, `dedupe`, `dupcheck`, `coalesce`,
`supersede`, `top`, `lane`, `drop`). Argument refusals carry `code: "usage"`;
the steering verbs keep their refusal vocabulary (`job-not-found`,
`lane-closed`, `queue-missing`, `queue-busy`, `queue-too-large`) as
`error.code`. Text mode is unchanged: the message on stderr, the same exit
code.

## Contract and interoperability

The canonical TypeScript contract and runtime validator are in
[`schema.ts`](../src/core/queue/schema.ts). A document contains `schema: "queue.v1"`
and a `jobs` array. Each job has a unique `id`, status
`READY|CLAIMED|PR-OPEN|BLOCKED|HOLD|PROPOSED|SPLIT-PARENT|FIXUP|LAND|DONE|RETIRED|DROPPED`,
`priority`, `tier`, `repo`, `deps`, `scope`, `acceptance`, and `claims`.
The optional compatibility `pool` defaults to `any` when adding a job. Optional `preferred_lane`, `needs`,
`min_tier`, `max_tier`, `max_cost_class`, `data_class`, `work_class`, `exclusive`, and `impact` carry the market contract;
JSON import, replay, and Markdown exports preserve them.
Claims record `owner`, `claimedAt`, and optional `finishedAt`. Jobs optionally
carry `prUrl` and `blockedReason`. Timestamps are ISO dates, PR URLs are
credential-free HTTPS, and self-dependencies and duplicate dependency IDs are
refused. Cyclic dependencies cannot be claimed because all dependencies must be
DONE. A document may also carry `raw` (unparsed job-shaped lines kept verbatim
with a reason) and `warnings` (non-fatal import observations).

The store API is a clean seam for a future scheduler: `read`, `add`, `import`,
`claim`, `finish`, and `mirror`. No executor is imported. Status changes happen
inside the same transaction that checks readiness and dependencies.

Markdown import accepts one job per line in either direction of the live
router format: fields may sit before or after the id, and operational tokens
(timestamps, worker names, pool names) may precede the id:

```text
- READY RQ-EXAMPLE (P0 FLAGSHIP, pool=codex-personal, tier=frontier, repo=phantom, deps=RQ-A|RQ-B, EO 13:45): Scope text. Acceptance: criteria.
- CLAIMED 14:26 dispatchd codex-personal RQ-EXAMPLE (P0, pool=codex-personal, tier=frontier, repo=phantom): Scope text.
- PR-OPEN (https://github.com/ashlrai/phantom/pull/123, bridge 12:23, EO 12:40) RQ-EXAMPLE: Scope text.
```

Bullets are optional; status may use brackets or Markdown bold and IDs may be
bold. Job IDs use the `RQ-` prefix; the job id is the last `RQ-*` token in the
header (everything before the first `:` that follows the first `RQ-*` token),
excluding tokens claimed by a dependency or `children`/`parent` keyword. Field
groups are balanced parentheses, so inner `(...)` pairs do not truncate them.
Fields accept comma or semicolon separators. Routing fields (`priority`, `pool`, `preferred_lane`, `needs`,
`min_tier`, `max_tier`, `max_cost_class`, `data_class`, `work_class`, `exclusive`, `impact`, `tier`, `repo`, `deps`) come only from parenthesized groups; `pool` may also be
inferred from a known pool name in the pre-id tokens. Dependencies use `|`, `+`,
commas, or spaces within the field (CLI `--deps` uses commas), and are also
collected from prose (`deps=`, `depends on`, `after`, `waits for`, `blocked by`,
`needs`, `requires`) anywhere on the line. On the Mac restocker, unmet `after=`
deps become `PARKED-DEP.<lane>` rows whose prompts carry `DEPENDENCY GATE: <ids>`;
restock unparks them when every id has a `MERGED` outcome in `jobs.jsonl` (see
[Mac queue scripts](../contrib/mac/README.md)). `phm fleet dep-gate --json` is the
read-only gate over the same evidence: it scans non-PARKED `ready.tsv` rows and
exits 1 when a queued prompt's declared gate ids are not all MERGED.
`children=`/`parent=` tokens mark
related ids, never the job id or a dependency. `worker=`/`owner=` plus a
`claimed=`/`claimedAt=` ISO timestamp import as a real claim; `reason=`,
`blocked=`, `PR=` and `BASE_OVERRIDE=` text stays intact in `source`. Unknown
fields, headings, comments, whitespace, line endings, and the original text are
retained in `source`. Absent routing fields become `unspecified`, priority
defaults to P2, and absent acceptance becomes an empty string. Such jobs need
operator review before scheduler cutover. Imported CLAIMED and PR-OPEN jobs
without importable claim fields retain their status but have no invented owner
or timestamps, so they cannot be finished through this CLI; jobs that depend on
them cannot be claimed until they are resolved.

Job-shaped lines that cannot be parsed (an unknown status, no `RQ-` id, or a
duplicate id) never abort the import: each becomes a `raw` record with its
line number, verbatim text and reason, and a warning is collected on the
document and printed to stderr by `phm queue import`. Plain prose lines are
left as `source` text, not raw records. Self-dependencies are dropped with a
warning, and an unbalanced `(` is treated as literal text with a warning.
JSON import validates the same schema. Import requires an empty queue; it never
replaces live state. Use a separate directory to inspect a later snapshot.

### Tier values

A router-queue line's `tier=` must be one of `frontier`, `work`, `mid` or
`fast`. dispatchd skips any other value without an error, so the job never
runs. `queuegen` refuses to write a line with another tier, and
`router-lint` reports such an admission line as `invalid` with reason
`unknown-tier`. The refusal names the allowed values and, where one is near,
the closest match: `standard` means `work`, `medium` means `mid`, `low` means
`fast` and `high` means `frontier`. Nothing is accepted by alias; write the
tier name itself. The vocabulary lives in
[`queue-tier.ts`](../src/core/drive/queue-tier.ts). Keep it identical to
`TIERS` in `contrib/mac/dispatchd.py`.

The resident TypeScript daemon can resolve a configured `auto` model at
dispatch time; see [resident lane auto](ROUTER-CATALOG.md#resident-lane-auto).
Keep its runs directory separate from the Mac queue until the launcher
has been reviewed and re-pinned. The Mac launcher falls back to the
existing tier default and does not run the resident scorer.

### Tier-scaled session scope

Choose a job's tier for the model that will actually run it. Use `frontier`
for complete features spanning related concerns on models such as
`gpt-6-astra`, Opus or `swe-2-max`; keep small models on `fast`. A model name
or pool alone never upgrades a task's tier. Check the launcher's selected model
before assigning a larger brief.

| Tier | Files per PR | Changed-line budget | Top-level areas in admission lint |
| --- | ---: | ---: | ---: |
| `frontier` | 40 | 600 | 8 |
| `work` | 15 | 200 | 1 |
| `mid` | 8 | 120 | 1 |
| `fast` | 2 | 80 | 1 |

`QUEUE_TIER_SCOPE` in `src/core/drive/queue-tier.ts` defines these planning
budgets. Queuegen FIXUP and REBASE envelopes emit `max-files=` and `size<=`.
The Mac restocker and launcher candidate emit matching scope and acceptance:
finish the complete feature, not the minimum demo; add tests, run them, and
update docs. Frontier briefs can combine related concerns, with **one mergeable
PR per job**. Narrower explicit task limits and named-file restrictions win.
The local-model lane always receives the fast prompt budget.

Admission lint checks declared `EST-LINES` against the tier's line budget
and checks the union of declared and inferred top-level areas. A tierless
envelope uses work defaults. An explicit `size<=` can lower the estimate cap;
`max-files=` can lower the file planning budget. JSON results include effective
`scope: {tier, maxFiles, maxLines, maxAreas}` on valid admission lines. File
counts are prompt budgets, not a measurement of the eventual diff. Missing
estimates remain `review`; unknown or conflicting tiers remain `invalid`.
Unbounded scope is still rejected. Explicit operator `--max-lines` and
`--max-areas` options override tier defaults, with narrower envelope caps retained.

Copy-paste an offline admission example after building the source:

```sh
printf '%s\n' '- READY RQ-FEATURE (pool=devin, tier=frontier, repo=phantom, max-files=40, size<=600): Finish src/feature.ts with test/feature.test.ts and docs/feature.md EST-LINES=600' | node scripts/router-lint.mjs --json
python3 contrib/mac/restock.py --dry-run --json
```

The second command reads local queue state and includes `scope_budgets` in its
JSON plan. Neither command launches work. The restocker and launcher are
repository candidates; Security must review and re-pin them before any live
installation. Existing secret, sandbox, hold-list, publish and merge controls
still apply. Work-only supply writers keep `size<=200`; empty-job retries
retain their deliberately smaller recovery brief. No tracked general prompt
template contains the literal `Under 15 files`; explicit owner-authored caps
are preserved verbatim.

### Queuegen dedupe and empty-outcome suppression

`queuegen` ([`queuegen.ts`](../src/core/drive/queuegen.ts), run by
`scripts/queuegen.mjs`) emits one `- READY` FIXUP or REBASE line per fleet
PR per 24 h, deduped on `<repo>#<pr>` — but evidence-aware: each emission
records the headSha it was minted against, so a moved head releases the
suppression while an unchanged head holds it. Each emission also records
the failure signature (the failing check, or `merge-tree`, plus the
resolved file). When `jobs.jsonl` shows the last two same-signature
attempts all came back empty, the candidate is suppressed instead of
minting another empty job; a changed check or file is a different
candidate and recovers. Missing, unreadable or out-of-window outcome
evidence never suppresses — suppression is advisory and fails open. The
ledger read is tail-bounded via `--metrics` (default
`~/.ashlr-runs/metrics/jobs.jsonl`).

Queuegen reads repositories from the verified, effective standing policy.
Both proposal and merge stages can receive work. An inactive policy or Stop
parks generation. The Mac launcher currently takes AshlrAI checkout names.

Each active repo receives two P2 freshness jobs per seven-day UTC window.
The docs job checks documented commands and examples against current code
and CLI help. The site job checks the configured production deployment and
records its revision and health, including when no site is configured or
the evidence is unreadable. The jobs share queuegen's cycle cap. An active
job carries over into the next window without a duplicate.

Each job reports one standalone `FRESHNESS: <verdict>` line in its worktree's
`BRIDGE_NOTES.md`. Docs verdicts are `clean`, `drift`, or `unknown`; site
verdicts are `healthy`, `stale`, `unhealthy`, `unknown`, or `not-configured`.
Before reaping finished worktrees, the Mac dispatcher saves the latest valid
weekly verdict per repo and kind in `queue/repo-freshness.json`. Only the
current and previous UTC windows count. Missing, unknown, and out-of-window
findings add no weight. The snapshot stores no notes, endpoints, or revisions.

The recut loop ([`recut-loop.ts`](../src/core/fleet/recut-loop.ts)) applies
the same rule to the drop jobs it mints for conflicting fleet PRs: when the
last two attempts it wrote for one PR on the *same head* all finished empty
in `jobs.jsonl`, the candidate is skipped with reason `empty-yield` and the
tick reports it in `skipped` rather than launching a third identical
attempt. A moved head is different work and recovers; a missing ledger
entry, an unmeasured, productive or merged outcome, or outcome evidence
older than seven days each fail open.

The same empty-streak rule guards relaunch at the dispatcher: see
[`contrib/mac/README.md`](../contrib/mac/README.md) for launch-precheck
code 14.

### Merge-queue throughput loop

`merge-queue-loop` ([`merge-queue-loop.ts`](../src/core/drive/merge-queue-loop.ts),
run by `node scripts/merge-queue-loop.mjs cycle [--dry-run]`) makes one pass
over the fleet PRs of the seven approved repos. A green, mergeable PR is
added to the default branch's GitHub merge queue (`gh pr merge --auto` with
`--match-head-commit`, so a moved head is refused); the queue still runs every
required check on the merge group. A BEHIND PR gets `updatePullRequestBranch`
with the MERGE method (a base merge commit, never a rewrite or force-push) only
where it helps: in a repo without a merge queue, or when its head reports no
checks at all; the queue tests against the latest base itself. A conflicting PR first gets one mechanical-resolution
attempt (`scripts/merge-queue-resolve.mjs` →
[`merge-queue-resolve.ts`](../src/core/fleet/merge-queue-resolve.ts) over
[`conflict-resolve.ts`](../src/core/fleet/conflict-resolve.ts)): the PR head is
checked out in a throwaway worktree off a bare cache under
`~/.ashlr-runs/mergeq`, lockfile/generated-doc/changelog conflicts are resolved
and the merge commit is pushed to the same-repo head branch (fast-forward
only). Every doubt — a real conflict path, a fork head, a moved head, any git
or push failure — falls back to the agent lane. Only what stays conflicting
gets one fix-forward line per head
under the same `RQ-DRAIN-<repo>-<pr>-<sha7>` id refix-loop uses, so the two
never double-append; `--no-resolve` skips the attempt. Red checks stay with refix-loop. Repos without a merge
queue are never auto-enqueued, and PRs touching Security-pinned paths (or with
a truncated file list) are reported as `pinned`, not enqueued. Each action is
written ahead, spaced 15 minutes apart, capped at 3 per PR per 24 h and 20
per cycle.

The same cycle recovers eligible PRs stranded outside the queue, including
those with auto-merge already armed. Live PR or repository claims in the
coordination ledger report `owned`; unreadable ownership stops that repo.
JSON `repos[].latency` reports each PR's head, state, state entry time (`since`),
observation time (`observedAt`, both epoch milliseconds) and cumulative `stateMs`. Times are sampled
at successful reads: intervals belong to the preceding observed state, not
exact GitHub transition times. New heads, failed reads and backward clocks
reset the timing window; closed PRs are removed. Dry runs report without saving.
The same typed report includes `blockers` (`conflict`, `stale`, `checks`,
`review`) and sampled `blockerMs`, even for `queued` or `owned` PRs. These
durations overlap: pending checks and a stale branch can occupy the same
interval, so never add them to obtain total wait. Blockers start at zero in
each timing window; old state files start measuring on their next successful read.
`checks` reflects the reported head check rollup, not merge-group check results.
`stale` means GitHub reports BEHIND, not that a queued PR needs rebasing.
After an hour continuously observed as queued, `repos[].stalled` lists the
entry. The cycle refreshes its head, holds, ownership, reviews and check status
before using GitHub's `dequeuePullRequest` and the same head-pinned auto-merge
path to restart eligible entries. `repos[].recovered` records successful
re-enrollment requests, not completed merges. Recovery shares enqueue retry
budgets; a failed re-enrollment is retried on a later cycle. New heads, failed
reads and backward clocks reset the observation window. Dry runs only report.
A stalled conflicting entry is released only after its head and eligibility
are rechecked. Once GitHub confirms release, the normal conflict repair path
runs and the repaired head can rejoin the queue when its checks pass.
`repos[].conflictRetryExhausted` lists conflicts that have used their resolve
budget for the current 24-hour window.
The typed `MergeQueueOptions.stalledMs` controls the timeout; required checks
and reviews remain enforced by GitHub. Dequeueing loses the entry's position
and restarts its merge-group checks, so the timeout is deliberately long.

Each real cycle also feeds the merge-events ledger
(`~/.ashlr-runs/metrics/merge-events.jsonl`, the file `phm fleet
merge-latency`, `phm queue wait` and the router's `merge_queue` outcome join
read) with the transitions it sampled: `eligible`, `queued` and
`checks_passed` at most once per PR, `conflict` once per observed head,
`blocked` when the dominant blocker reason changes (`conflict` > `review` >
`required_checks`; a stale-branch-only wait records nothing), `check_observed`
on each head-rollup change (`required` is never claimed — the rollup does not
identify required checks), and `auto_merge_enabled`/`auto_merge_disabled` on
observed auto-merge toggles tracked across heads — including drops caused by
a pushed head. The toggles feed `phm fleet merge-latency`'s
`pending_auto_merge` and `queue_retries` verdicts; drops the loop can fix are
re-armed by the normal gated enqueue path. Every row's `at`
is the sample instant, never an exact GitHub transition time; dry runs and
`--no-events` record nothing, and `--events PATH` retargets the sink. A sink
failure logs `MERGEQ_EVENTS_ERROR` and never fails the cycle.

A cycle with event recording also runs the bounded merge-retry sweep
(`mergeRetrySweep` in `scripts/merge-queue-loop.mjs`): the same
`phm fleet merge-retry` pass over the same ledger, so a queue-attributed
auto-merge drop the enqueue path cannot re-arm — a `blocked` merge state is
not enqueueable — is re-armed on the pipeline's own cadence instead of
waiting for an operator to run the command. The command's bounds apply
unchanged (at most three requests per sweep, three distinct retries per PR
ever, live state/hold/conflict re-reads, the predicted-conflict skip), the
sweep targets the cycle's `--events` ledger because `retry_requested` /
`retry_failed` rows are the dedupe that makes the bound honest, a
`--dry-run` cycle previews without `--apply`, and `--no-events` skips the
sweep entirely. The compact result lands in the summary's `mergeRetry`
field (`ok`, `known`, `dryRun`, `queue_wait`, per-action counts) and a
constant `MERGEQ_RETRY` line; a sweep failure reports `ok:false` and never
fails the cycle.

The same ledger then feeds the gate-times fold (`syncGateTimes` in
[`gate-times.ts`](../src/core/drive/gate-times.ts)): each hub-repo PR's
once-per-PR `queued` → `checks_passed` span — the merge queue's
required-check gate, the stage `phm fleet merge-latency` names "required
checks are queued to checks_passed" — becomes one `gateTimeRow` in
`gate-times.jsonl` beside the events ledger, the journal the merge-bisect
backlog's slow-gate and gate-latency-regression items read. Rows carry no
repo column, so only the hub repository's PRs fold (both hub labels count);
other repos' queue latency stays in merge-events.jsonl where the repo
label exists. A PR needs both boundaries with `checks_passed` at or after
`queued` — a still-waiting, dequeued-early or already-green PR records
nothing — and a PR already carrying a row is skipped, so the fold is
idempotent. A `--dry-run` cycle reports `wouldAppend` without writing,
`--no-events` skips the fold, and the result lands in the summary's
`gateTimes` field with a constant `MERGEQ_GATE_TIMES` line; a fold failure
reports `ok:false` and never fails the cycle.

Within each repository, ready PRs enter the queue before branch updates and
conflict resolution. Each group keeps PR-number order; already queued PRs
keep auto-merge armed unless eligible for timed recovery. The offline scheduling
fixture in
`test/merge-queue-loop.test.ts` models a 60-second update and a 90-second
conflict resolution: two ready PRs enroll after 0.1 and 0.2 seconds instead
of 150.1 and 150.2 seconds, including when the update fails. These are fixture
times, not measured production latency; repository reads and enrollment API
latency still apply.

`node scripts/merge-queue-loop.mjs metrics --repo OWNER/NAME=CLONE ...`
counts merged PRs per UTC day from each clone's first-parent history
([`merged-per-day.ts`](../src/core/drive/merged-per-day.ts)) and appends
`fleet.merged-per-day.v1` rows to `~/.ashlr-runs/metrics/merged-per-day.jsonl`.
A row is `verified` only when the ref tip closes the day, first-parent dates
are ordered and no PR repeats; a shallow clone that stops inside the day is
reported as `history-short`, not as a low count. The self-improvement
discovery feed folds the journal's newest row per (repo, day): recurring
verified days with `direct > 0` (first-parent commits naming no PR —
default-branch landings outside the pull-request path) and recurring
`verified: false` days become backlog items targeting the measured repo.

### Stage delegation (bottleneck-only)

Router/leader policy: frontier lanes plan and verify; cheap lanes implement;
only the stage that is the actual bottleneck earns delegated extra capacity.
`plan` and `verify` are judgment stages — they never take the free-first
implement ordering in `tierPreference`, whatever the labelled difficulty,
because a cheap verify proves nothing. `implement` (router task kinds `code`
and `bulk`) is the cheap-lane stage and escalates to frontier ordering only
when it is the declared bottleneck. A delegated run may declare its stage in
`DelegationScope.stage` (`plan` | `implement` | `verify`), which the worker
prompt renders with the stage's lane class. The vocabulary and lane-class
policy live in
[`stage-delegation.ts`](../src/core/routing/stage-delegation.ts) and
[`delegation.ts`](../src/core/types/delegation.ts); the stage-aware ranking is
in [`router.ts`](../src/core/routing/router.ts).

`exportMarkdown` round-trips unchanged imports byte-for-byte. State changes
update the status while retaining original text and append a comment with claim,
PR and block metadata. JSON export is the complete backup and restore format.
`export --md` writes `queue.mirror.md` with a read-only notice and mode 0444 on
POSIX. It never overwrites `router-queue.md`; the mirror is not an input channel.

## Self-decomposition (spawn.v1)

A worker that holds a CLAIMED or PR-OPEN job may propose bounded children
through a `spawn.v1` document — agent self-decomposition without dispatch
authority. The proposer names `parent` and `owner` (which must hold the
parent's active claim) plus 1-8 `jobs` carrying `scope`, `acceptance`,
optional `deps` (existing or sibling ids, never self), and optional `tier`
and `priority` fields. Child ids are `RQ-*`; omitting `id` derives a
deterministic content hash so replays dedup. Intake is atomic: any policy
violation fails the whole proposal, while ids already present in the queue
(any status) or in the `jobs.jsonl` merged ledger are skipped as duplicates.

Children land as PROPOSED with `parent` and `depth` lineage recorded on the
job and emitted as `parent=`/`depth=` fields on exported lines. The intake
is fail-closed bounded: at most 8 children per parent ever, at most 4
accepted proposals per parent per 24 h (a `spawn-proposals.jsonl` journal
beside the snapshot; a corrupt journal refuses rather than unlocking the
cap), and a decomposition depth cap of 2 — grandchildren cannot spawn
further. There is no credential or lane escalation: children always inherit
the parent's `pool` and `repo`, may only take an equal-or-lower tier
(`fast < work < mid < frontier`) and equal-or-lower urgency (`P0`-`P9`, the
digit must not beat the parent's), and must satisfy the standing pool-kind
routing policy. Scope and acceptance are prompt data: bounded to 4 000 and
2 000 characters, free of control characters, and refused outright when they
carry secret-shaped material — the rejection never echoes the text.

```sh
phm queue spawn ./spawn.json --dir <queue-directory> --json
cat spawn.json | phm queue spawn - --json
phm queue serve --port 8471 --token-file ~/.ashlr-runs/queue/spawn-ingest.token --json
```

`phm queue serve` exposes the same planner as a small loopback-only ingest
API (`POST /v1/spawn` on 127.0.0.1, `GET /v1/health` for liveness), gated by
a bearer token kept in a mode-0600 file that is created on first run and
never printed. The API is value-blind: request bodies are never logged and
error bodies carry rejection codes only (`invalid-document`,
`unknown-parent`, `parent-not-active`, `owner-mismatch`, `depth-cap`,
`children-cap`, `rate-limited`, `tier-escalation`, `priority-escalation`,
`pool-routing`, `unknown-dep`) — never submitted text. PROPOSED children are
not claimable; promotion to READY is the operator act `phm queue promote <id>`,
and no ready.tsv or dispatchd wiring is implied.

## Specialist coordination and teammate reservations

The [orchestration cycle](FLEET-COORDINATION.md#leader-orchestration) proposes
specialist assignments from existing queue and outcome evidence. Applying it
records advisory peer messages and a journal; the existing dispatcher still
claims and executes jobs. A journal status of `admitted` is not execution proof.

[iMessage teammate tasks](IMESSAGE.md#fleet-teammate-tasks-and-evidence) reserve
an exclusive CLAIMED job for `imsg:<peer>` when enqueue is applied. They do not
enter the ordinary READY worker pool. A matching peer DONE result settles the
local claim, while BLOCKED/FAILED, expiry or an allowed unsent withdrawal
settles it as BLOCKED. These are local bookkeeping outcomes; independently
verify peer-reported work before relying on a completion claim.

## Storage and failure behavior

Every mutation and mirror export acquires `queue.v1.lock` with exclusive file
creation, then reads and validates the snapshot under that lock. Concurrent
callers wait up to five seconds. Updates use a unique private temporary file,
fsync its contents, and atomically rename it over the snapshot. Readers observe
a whole old or new snapshot. Files use mode 0600 and newly created directories
use 0700. The existing dispatchd directory's permissions are not changed.
Corrupt snapshots fail closed instead of becoming empty queues.

## Check ready work against free slots

Use these read-only reports when a lane has room but jobs are not starting:

```sh
phm fleet lane-starve
phm fleet lane-starve --json
phm fleet launchable
phm fleet launchable --json
phm fleet launchable --failover --json
```

Use `phm fleet launchable --failover` to see jobs blocked on their preferred
lane, the reasons, and eligible alternatives with free slots. The diagnostic
keeps each job's tier, capability, repo, data clearance, local execution and
cost requirements, and requires explicit metered opt-in for a metered alternative.
Each alternative is an independent estimate of current capacity. JSON adds a
`failover` array of `{job, lane, tier, reasons, alternatives: [{lane, free}]}`
rows. An empty array means no blocked preferred lanes, an empty `alternatives`
array means no eligible capacity, and `null` means the live verdict is unknown.
Exit 1 means blocked jobs, 0 means none, and 2 means unknown or unreadable inputs.
The command reads the queue and status files and makes no changes.

`lane-starve` lists lanes below their launch target with queued work. Its
`ready` count splits into `filler` and `real` rows. It counts bare job rows
and rows explicitly marked `READY` in the first column. Other recognized
statuses such as `CLAIMED`, `RUNNING`, and `DONE` are excluded, as are rows
with a `PARKED` marker in either the first column or the lane column.
Dispatcher rows (`job repo lane tier prompt [requirements]`) count toward
the lane the work market's hint resolves to — the requirements cell's
`preferred_lane`, or the matching `router-queue.md` `(attrs)` envelope for a
spec-less row, wins over the lane column; an explicit `null` or empty lane
cell is lane-open shared supply reported once as `open_rows`, split into
`open_filler`/`open_real` under the same `FILLER_ID` rule each lane's
`filler`/`real` split uses (`openRows`/`openFiller`/`openReal` in the core
result, and `openRows` in `fleet.launchable.v1`), a hint naming no lane in
the status set is open-equivalent supply the market routes under an
`unknown_preference` override and counts the same way (an absent
local-execution hint stays dead supply), and a row the
market would reject is dead work, never counted. Rows in any other dialect
keep the tolerant lane-column read. Each job contributes once, using its first
valid ready row across all supported formats, including lane-open rows.
`queued` comes from the status snapshot,
so it can differ from `ready`. When `ready.tsv` is missing, the split reads
`unknown` in text, all three counts (`ready`, `filler`, `real`) are `null`
in JSON, and `open_rows` is `null`. An empty file yields zero counts. Lane
selection and the exit code still use the status snapshot.
When the market inputs are readable — `queue/slots.json`, `models.json`,
`queue/budget-overrides.json`, `queue/adaptive.json`, `HOLD`,
`bin/batch-sessions.json`, `queue/claude-recoveries.json` and
`state/resource-live.json` under the
runs root — each starved lane also reports `blocked`, a tally of the
work-market reason codes its own market-hinted ready rows are rejected
for (the same `derivedRowCodes` rules `phm fleet unfed` replays, including
the Devin scope, recovery-lane and promo cost-class gates), and
`scored`, how many ready rows the tally covers. On the dispatchd host the
same read also replays dispatchd's candidate gate — the repo clone under
`~/Projects/ashlrai`, the prompt realpath under `queue/prompts/` and the
prompt file — so a row missing any of them is dead work, never counted. Envelope-less rows also
resolve their `size<=` bound from the prompt body exactly like
`phm fleet unfed` — `queue/prompts/<job>.md` (or the row's own prompt
path under that directory) with the runs-root `<job>.prompt` fallback —
so the local and Devin scope gates see the same declared sizes the
dispatcher does; a row with no declaration anywhere reads unbounded.
Lane-open rows and rows in
other ready.tsv dialects are never scored. `blocked` and `scored` stay
`null` when `slots.json` is absent or unreadable, and the text output says
`blocked unknown`; an unreadable optional input never fails the report.
Each starved lane also reports `diskguarded`, how many of its
market-evaluated ready rows carry the dispatcher's `.diskguard` mark in
`queue/run/`: dispatchd writes `<job>.diskguard` when its disk reuse-only
gate defers a non-reuse job before market selection, and removes it when
the job launches, so a waiting row that still carries the mark was
deferred by the disk gate — live evidence only while the volume still
reads below the reuse-only threshold. The report totals the
marks across every market-evaluated row — lane-open supply included — as
`disk_guarded_rows`, and carries the runs-volume reading behind
them as `disk_gate` (`free_gb`, `reuse_only_below_gb`, `reuse_only` —
dispatchd's own published `admission.disk_free_gb` sample when
status.json carries it, the frozen figure its verdict derives from, else
the same live `statvfs`/`DISK_REUSE_ONLY_GB` verdict `phm fleet unfed`
reports as `diskGate`; null fields when the volume cannot be measured,
null when no
reading is supplied). On a recovered volume the marks are stale leftovers,
not a live block, and the text output says so; an unmeasured volume keeps
marks as evidence. The text output adds a per-lane `disk-guarded N`
clause plus a footer explaining the mark when any row carries one.
Tolerant ready.tsv dialects are not dispatcher jobs and never count, and
the mark counts stay `null` when `queue/run` cannot be listed.
Lanes with `held: true` in the dispatcher snapshot or an exact lane name in
the runs directory's whitespace-separated `HOLD` file are excluded. Operator
holds take effect before the next dispatcher tick. A missing `HOLD` file
means no operator holds. An unreadable file produces an error and exit 2.
A dispatcher pause, an explicit admission stop, or a full shared fleet cap
suppresses all lane verdicts and yields exit 0. The lane-open row count is
still reported. The report names the recorded stop so the empty lane list
never reads as an evaluated all-clear: `fleet_stop`/`fleet_stop_why` carry
the same verdict `phm fleet unfed` reports as `fleetStop`/`fleetStopWhy`
(`admission_stopped` for a pause or tripped launch gate, `global_admission`
for a spent fleet cap, launch budget, explicit stop or declined admission,
with the reason assembled only from status.json's own fields), and
`admission_closed` marks the ticks whose pause or admission evidence
actually suppressed the verdicts — a spent launch budget records
`global_admission` while leaving the lanes evaluated, so `lanes: []` is the
stop's verdict only when `admission_closed` is true. Text mode prints the
stop line in place of `No starved lanes.` whenever verdicts were
suppressed. Legacy snapshots without usable fleet admission evidence
retain lane-local verdicts. If admission publishes a timestamp, it must
match `last_tick` to affect the verdict.
`lane-starve` requires a readable `last_tick` at most 60 seconds old and no
later than report time. Missing, invalid, stale or future timestamps produce
an error and exit 2, with no lane verdict.

`launchable` compares each lane's `free` slots with ready rows whose prompt
file exists. A row counts toward the lane its market hint resolves to: the
requirements cell's `preferred_lane` — or the matching `router-queue.md`
`(attrs)` envelope for a spec-less row — wins over the lane column, an
explicit `null` — or an empty lane cell — is lane-open, and a row the market
would reject (bad job id, repo, tier or spec) is dead work, never launchable.
On the dispatchd host the same candidate gate `phm fleet unfed` replays —
the repo clone under `~/Projects/ashlrai`, the prompt realpath under
`queue/prompts/` and the prompt file — rejects those rows before the market
even sees them.
Lane-open rows are shared supply for the lanes that accept open work —
never the local lanes, which need an explicit hint — and are reported once
as `openRows` (the text output names the count). The first eligible row for each
job ID determines its hint in this report. Duplicate copies cannot fill
additional slots or contribute to both lane-hinted and lane-open supply.
The report also excludes parked rows,
jobs marked `drop` or `defer` in `skipped-empty.tsv`, and filler while
`FILLER_HOLD` exists. Both commands use the launch target described below and
read `~/.ashlr-runs/queue` (including `router-queue.md` for spec-less row
envelopes);
set `ASHLR_RUNS_DIR` to inspect another runs directory.

When the market inputs are readable — the same `queue/slots.json`,
`models.json`, `queue/budget-overrides.json`, `queue/adaptive.json`,
`HOLD`, `bin/batch-sessions.json`, `queue/claude-recoveries.json`,
`state/resource-live.json` and prompt-body size reads under the runs
root `phm fleet lane-starve` reads — each lane
replays its surviving rows through the shared work market
(`derivedRowCodes`, the per-lane view `phm fleet unfed` derives):
`launchable` then counts only the hinted rows the market would not
reject on that lane, `openSupply` counts the lane-open rows it would
take there, and `blocked`/`scored` carry the rejection-code tally and
the number of rows it covers — a quota-exhausted, capability-less or
held lane reads blocked, not supplied, and the under-supply verdict
compares `free` against `launchable` plus that lane's own `openSupply`.
A hold the market view can see — a `slots.json` `held` flag or the
operator `HOLD` file — also zeroes the lane's `free` a tick before
`status.json` publishes it. When `slots.json` is absent or unreadable
the market stays unmeasured: `launchable` keeps the prompt-filtered
count, `blocked`, `scored` and `openSupply` stay `null`, and the verdict
falls back to the global `openRows` — the status-quo approximation,
never a guessed zero. An unreadable optional input never fails the
report; the text output adds a `blocked <codes>` clause when a lane has
rejections.
Inside the measured replay the same `.diskguard` evidence `phm fleet
unfed` and `phm fleet lane-starve` weigh also applies: a surviving row
whose `queue/run/<job>.diskguard` mark is live under dispatchd's disk
reuse-only gate was deferred before market selection, so it cannot start
on any lane — it never counts as `launchable` or `openSupply`, and its
post-selection deferral codes record the observed `disk_guarded` verdict
in `blocked` instead. The mark is live evidence only while the volume
still reads below the reuse-only threshold — status.json's published
`admission.disk_free_gb` sample when it carries one, else the live
`statvfs`/`DISK_REUSE_ONLY_GB` read — so a mark on a recovered volume is
a stale leftover and its row counts normally again, while an unmeasured
gate keeps marks as evidence. An unlistable `queue/run` leaves the marks
unweighed, the same optional-evidence degradation the other gates use.

`launchable` reports zero free slots for a lane with `held: true`, while
keeping its published occupancy, launch target and ready supply visible.
Each lane's free slots are also bounded by the dispatcher snapshot's remaining
shared fleet slots. A pause or admission stop reduces them to zero while
preserving ready supply. A timestamped admission record must match
`last_tick`. With no usable admission evidence, the report uses the lane's
own headroom. The bounds describe each lane individually and share the same
fleet slots.

The report carries the snapshot's `last_tick` as `statusAsOf` and flags
`statusFresh` false when the tick is missing, unparseable, in the future,
older than two minutes, or the document is not a `dispatchd.status.v1`
status — the same freshness rule `phm fleet unfed` applies. A stale
snapshot still prints the last published counts, but the under-supply
verdict is then unknown rather than live.

The leader's compact brief (`leader.compact-brief.v1`) counts each lane's
`queued`/`queuedReady` by the same market-resolved hint, reports lane-open
rows once as `openRows`, and credits that shared supply before calling a
lane supply-starved; `null` stays unknown when `ready.tsv` cannot be read.
Each lane's `target` is the launch target described below — the configured
target tightened by the controller's `effective_target` shed — so a shed
lane has no phantom room in the supply-starved headline or the idle
explanations.

`lane-starve` exits 1 when it finds a starved lane; `launchable` exits 1 when
a fresh snapshot shows any lane with more free slots than launchable rows
plus lane-open supply — a lane is under-supplied only when even all open
rows the market would place on it could not fill it (every open row when
the market is unmeasured and the lane accepts open work; the local lanes
never take lane-open rows). Both exit 0 otherwise and 2 for invalid arguments,
unreadable required data, or — for `launchable` — a snapshot whose
`statusFresh` is not true.
Their JSON schemas are `fleet.lane-starve.v1` and `fleet.launchable.v1`.
Neither report launches work or removes a hold.

## Inspect the processes using this computer

```sh
phm fleet hostload
phm fleet hostload --json
```

This read-only report shows up to eight process families, ordered by CPU,
with child builds and tests counted with their parent job. It also lists up
to five unrecognized executable names with process counts, CPU and RSS memory;
command arguments stay private. JSON includes `families`, `unknownCommands`,
`fleetCpuPercent` and `totalCpuPercent`. CPU uses the process convention where
100% is one core, so totals can exceed 100% on a multicore computer.

An unknown executable is a classification gap, not proof that it belongs to
the fleet. If process data cannot be read, `state` is `unknown` and the command
exits 1; a known reading exits 0. Use the admission report below to see whether
load is blocking new jobs.

## Load-aware admission

`phm pool admission [--json]` is a read-only report of the dispatchd load gate:
1-min loadavg and its limit, `ncpu`, process and live-worktree counts, the daemon
tick age, the global running cap, running jobs, the `queue/install.lock` holder and
`admit` true or false with the reason. It claims and launches nothing. The gate
logic itself lives in `contrib/mac/dispatchd.py`; see `contrib/mac/README.md`.
The global cap is adaptive (RQ-QUEUE-BATCH-1). dispatchd raises it while load,
memory, swap, disk, process count and provider rate limits have headroom, and backs
off before they run out. The report shows it as `adaptiveCap`. An operator
`hard_cap` in `slots.json` is optional; without one, `hardCap` is `null`. The same
change batches related ready tasks into one agent session. See
[adaptive concurrency and batching](../contrib/mac/README.md#adaptive-concurrency-and-batching).

`ashlr fleet admission` shows one line explaining job starts from
`~/.ashlr-runs/queue/admission-ctl.json`. The Fleet overview's **Job starts** card
uses the same reader through `GET /api/verse/fleet/admission`. `--json` returns
the typed measurements, `nextStartSeconds` and `startsPerHourCap` (`3600 / settle_s`;
null for zero settle, which imposes no pacing cap). Missing, invalid or older-than-five-minute
observations are unknown. The guard timestamp may be Unix seconds, ISO 8601
with an explicit time zone (including offsets such as `-0500`), or the
dispatcher's local wall-clock `YYYY-MM-DD HH:MM:SS` form. The `why` field is
classified by its first word, so guard reasons that carry detail
(`over_host load1=38.3 ...`) still name the block. The dispatcher
writes a different report to `queue/admission.json`; use `phm pool admission`
for the dispatcher load gate, not `ASHLR_ADMISSION_CTL_PATH` pointed at that file.
Host blocks show the pacing window separately: its
expiry does not promise a launch while the host remains busy. Exit codes are
0 open, 1 blocked or settling, 2 unknown or bad arguments.
`ASHLR_ADMISSION_CTL_PATH` overrides the admission file; `ASHLR_RUNS_DIR`
overrides its default runs directory. This is a read-only observation of the
launch guard; lane holds and other dispatcher gates can still prevent work.

`ashlr fleet admission --details [--json]` preserves the earlier lane report
and JSON shape. It reads that stored verdict from `queue/status.json`
and says why each lane is waiting: held, at target, admission closed (the
dispatcher is not admitting — load gate tripped or paused), blocked by the global
cap, or ok. `global.closed` is the fleet verdict (cap, gate or pause) and
`global.non_cap_closed` marks a block the cap cannot explain. It does not probe
the host or launch work. It exits 1 when any lane is admission closed or blocked
by the global cap with 5 or more jobs queued. Its verdict needs a fresh
`status.json`: `last_tick` must parse, not be in the future, and be within two
minutes of now — the same freshness rule `fleet unfed` applies. `--json` carries
`statusAsOf` and `statusFresh`; a stale or untimestamped snapshot is still listed
as the last published state, flagged never live, and the command exits 2.
Other waits are
`ashlr fleet lane-idle`, which explains each under-target lane from the same verdict as held, nothing queued, admission closed, blocked by the global cap, or queued work not launching. Its verdict needs a fresh `status.json`: `last_tick` must parse, not be in the future, and be within two minutes of now — the same freshness rule `fleet unfed` applies. `--json` carries `statusAsOf` and `statusFresh`; a stale or untimestamped snapshot is still listed as the last published state, flagged never live, and the command exits 2.

These lane reports count availability against the **launch target**: the lane's
configured `target` tightened by the `effective_target` the fleet controller
publishes after load shedding (`min(target, effective_target)`, the configured
target when the shed is absent or unreadable). A lane running at its shed ceiling
has no phantom room, so `fleet admission --details`, `fleet lane-idle`, `fleet lane-share`,
`fleet lane-starve`, `fleet starved`, `fleet launchable`, `fleet idle-lanes`,
`fleet trim`, the leader's compact brief and the idle-lane checks in `fleet doctor`
and the bottleneck ideas
all measure "under target", "full" and "starved" against it. `fleet trim`'s
`SLOTS` suggestion still retunes the configured target it would change.

`ashlr fleet idle-lanes` takes the newest event for each lane at or before
report time from the bounded tails of `metrics/jobs.jsonl` and the legacy
`queue/jobs.jsonl` under the runs directory. Events need a lane or pool and a
timestamp with a timezone offset. A lane without a matching event has unknown
age and cannot be marked stuck. The lane verdict needs a fresh `status.json`:
`last_tick` must parse, not be in the future, and be within two minutes of now —
the same freshness rule `fleet unfed` applies. `--json` carries `statusAsOf` and
`statusFresh`; a stale or untimestamped snapshot is still listed as the last
published state, flagged never live, and exits 2.

`ashlr fleet lane-share [--json]` reads the same file and prints each lane's share
of the fleet: one line per lane with running of launch target and queued, marked `starved`
(10 or more queued, none running, launch room above zero and no hold — a lane the
controller shed to a zero launch target or an operator held is parked, not starved)
or `full` (running equals a positive launch target), then one
line with fleet running against the admission cap. It exits 1 when a lane is
starved while the admission reason starts with `at_cap` — queued work parked
because the whole fleet is full, the case `ashlr fleet trim` suggests a slot move for.
The verdict needs a fresh `status.json`: `last_tick` must parse, not be in the
future, and be within two minutes of now — the same freshness rule
`ashlr fleet starved` applies. `--json` carries `statusAsOf` and `statusFresh`; a
stale or untimestamped snapshot is still reported, flagged never live, with the
same caveat line last, and the command exits 2.

`ashlr fleet starved [--json]` reads the same file and prints only the lanes that
still have queued work: running of launch target and queued, marked `starved` when a lane
is below its launch target while the admission reason starts with `at_cap`, then one line
with the admission running, cap and reason. It exits 1 when any lane has 10 or
more jobs queued and none running.

`--json` also carries `statusAsOf` (status.json's `last_tick` as ISO-8601, or
null) and `statusFresh`: the snapshot is fresh only when `last_tick` parses,
is not in the future, and is within the same two-minute window
`ashlr fleet unfed` applies. A stale or untimestamped snapshot is still
reported — flagged, never hidden — as the dispatcher's last published state,
with the same caveat line after the admission count. Because a verdict drawn
from a dead tick would read as live, the command exits 2 whenever the
snapshot is not fresh, alongside missing, unreadable or invalid status.

It also names a lane that has free slots and nothing ready to run on them, the
reverse case: `claude: 8 free slots, 0 ready rows for 42 min; next step: add work
for claude`. Those lines come first, followed by the count of READY rows waiting on
a held or drained pool. The count describes where work is waiting. Executor
eligibility depends on each job’s requirements and available resources.
`--json` adds
`starved_lanes`, `waiting_elsewhere` and `open_rows` under the `fleet.starved.v1`
schema. `waiting_elsewhere` is null when the lane snapshot is unavailable or
a held or drained lane has an unknown READY count — the total is unknown
whether or not a lane is starved; with no starved lane and a known total it
reports zero.
The command exits 1 when a lane is starved. The same data is the `starved` object of the
`fleet.lanes.v1` read (`phm fleet lanes --json`, `GET /api/fleet/lanes`), whose envelope
carries `readOnly: true` — the projection writes nothing: per lane
`free_slots` (slot target minus running, 0 when held or drained), `ready_rows` and `starved_since`,
plus read-level `open_rows` — the lane-open READY rows (no lane hint) the market
may place on eligible executors that accept open work. Open supply keeps a free
lane that accepts it from reading as starved.
Usage-journal quota expires at its recorded reset even if the reading's
freshness deadline is later. Once it expires, remaining quota stays unknown
unless another source supplies a usable reading, and the expired reading no
longer suppresses starvation as drained.
Both ready counts come from a `ready.tsv` read whose every dropped row is one
the market itself rejects (`invalid_requirements`): dead work that is supply
for no lane, hinted or open, so it leaves the parsed counts exact while still
marking `sources.queue` degraded — the dead subset reports as `invalid`
alongside `dropped`. For dispatcher rows
without a requirements cell, the lane view resolves the hint from the matching
`router-queue.md` envelope when present. If the envelope file is absent, it uses
the lane column. A missing or unreadable `ready.tsv` or `router-queue.md`, or a
row no dialect could parse, leaves both counts null and suppresses the
starvation verdict. The lane's
separate queue depth can include parked work from dispatcher totals. A lane
must be unheld and below its slot target to be starved. A hold from configured
slots, a fresh dispatcher tick, or the runs root's whitespace-separated `HOLD`
file suppresses starvation and its Leader notice. The lane view reads `HOLD`
directly so new operator holds take effect between ticks. A configured hold
retains its recorded reason. An unreadable `HOLD` file adds a degraded source
note, and the other hold sources still apply. The lane view
uses the lowest known ceiling from the configured target and the fresh
dispatcher's `target` and `effective_target`. A configured decrease takes
effect immediately, while an increase waits for the dispatcher to catch up.
The starvation view bounds each lane's free slots by the remaining shared
fleet slots. A dispatcher pause, closed admission gate or full fleet cap
suppresses starvation and its notice when the tick is at most 60 seconds old
and no later than report time. Admission timestamps, when present, must match
the enclosing tick. A confirmed fleet stop, lane hold, exhausted quota or zero launch target
reports zero free slots even when lane occupancy or the configured target is
unknown. The missing lane measurements stay null. Without usable fleet admission
evidence, the starvation view uses lane-local headroom.
`phm fleet lane-supply` and the Fleet lane-supply API use the same free-slot
measurement for their idle alarms. The report carries `readOnly: true` beside
`fleet.lane-supply.v1` — the marker the sibling fleet read reports set on
their `--json` envelopes, since it only reads the lane console snapshot and
the self-tick record and writes nothing. A confirmed fleet stop clears the alarm,
and limited shared capacity bounds the reported free slots. The lane's target
and running count remain visible separately.
An idle alarm also requires a known zero lane-open READY count. If shared
queue evidence is missing or degraded, a lane with free slots and zero
queued jobs reports unknown lane-open supply and raises no idle alarm.
The market requires an explicit lane hint for `codex-local` and `omlx`.
Lane-open rows still appear in the shared count, and those rows leave local
starvation verdicts, idle alarms and autopilot restock proposals in effect
when their other conditions are met.
The desktop lane
card (Ops, Lanes on this Mac) shows the same line. The Leader posts one chat notice
when a lane has been starved for 30 minutes, at most once per lane every 6 hours,
and remembers first sightings in `~/.ashlr/vision/leader/starved-lanes.json`. The
router queue is never written.

Usage-journal quota percentages expire at their recorded reset, even when
their freshness deadline is later. An expired reading leaves remaining quota
unknown unless another source supplies a current reading, so it cannot keep a
lane marked drained after reset.

Each lane in the `fleet.lanes.v1` read also carries one `health` verdict:
`{ state, reason, number }` with `state` one of `ok`, `held`, `starved`, `wasteful`,
`drained` or `unknown` and a one-line reason that starts with the state, for
example `starved: 5 free slots, 0 ready rows for 40 min`. When two apply the
order is drained, held, starved, wasteful. `ok` is earned by measured activity —
a lane whose queue depth, live jobs, launches and merges all read absent has no
evidence any detector could run on, so its verdict is `unknown` rather than a
green ok the missing sources cannot support; any one measured signal is enough
to earn `ok`, and the evidence-backed verdicts above still win on partial
reads. A lane is drained when its credit is spent —
the display percent at zero, or the launch gate's own quota verdict: the
`status.budget` entry's `weekly_used_pct` remainder or `credits_remaining` at
zero, the same minimum the market applies without a freshness gate of its own,
so a stale zero still spends the lane. A lane is wasteful when it started 5 or more jobs
(distinct `launch` events in `jobs.jsonl`, new `startsInWindow` field) in the merge
window and fewer than 1 PR per 5 starts merged. The schema id stays `fleet.lanes.v1`:
`health` and `startsInWindow` are additive. `fleet.live-map.v1` lane nodes carry the
same `health`, which the 2D map, the 3D map and the desktop lane card show as a
colored badge with the reason as its tooltip; `phm fleet lanes` prints a line for
each lane that is not ok.

`ashlr fleet lane-stall [--min-minutes N] [--json]` lists unfinished jobs older
than N minutes (default 45) on lanes whose status.json reports running 0,
grouped by lane; age is the `.line` marker's modification time under
`queue/run`. It exits 1 when it finds stalls or cannot read the markers, 0 when
none, and 2 on bad usage or a missing, unreadable, invalid or stale
status.json. The verdict needs a fresh `status.json`: `last_tick` must parse,
not be in the future, and be within two minutes of now — the same freshness
rule `fleet unfed` applies. `--json` carries `statusAsOf` and `statusFresh`; a
stale or untimestamped snapshot still lists the last published state, flagged
never live, and the command exits 2.

Locks are never stolen on age or PID heuristics. If a writer crashes, an operator
must confirm that no writer is running before removing its orphaned
`queue.v1.lock`. A busy lock leaves the snapshot unchanged. A crash before rename
can leave an unused temporary file; it is never read as queue state. Atomicity
assumes a local filesystem with exclusive creation and atomic rename. Directory
entries are not fsynced, so sudden power loss is outside the durability guarantee.

The host dispatchd README was not accessible in the implementation workspace.
`test/fixtures/queue/router-queue-live.md` is a scrubbed snapshot covering every
status prefix and line shape observed in the live queue; the suite imports it
with zero unparsed lines and round-trips it byte-for-byte. Verifying the real
snapshot end to end remains a required cutover step, not a claimed validation.

## Replay failed attempts

`ashlr queue replay --failed --since 2026-11-02T00:00:00Z --query repair --dry-run --json`
lists proposed READY runs without writing. Remove `--dry-run` to persist them.
Failed means BLOCKED with a finished claim; `--since` filters that completion
instant inclusively and `--query` matches job ID, repo, scope, acceptance or reason
(case insensitive). Omit either filter to include all failed attempts.
`--mode replay_failed` is the default. `--mode replay_failed_and_dependents`
includes transitive dependents in dependency order and maps their dependencies
to replay runs. Active original dependents must finish before replay. Claims still require
all dependencies DONE. Each new run records `replayOf` (the original run ID)
and `replayedAt`; original runs remain unchanged. Concurrent or repeated requests
reuse active READY, CLAIMED or PR-OPEN replays. Completed replays allow a later
explicit replay. Queue snapshots persist lineage across process restarts.

## Group failed jobs by error

`ashlr issues` (also `phm issues`) reads the queue and groups failed jobs (BLOCKED
with a finished claim) by their error text. Ids, timestamps and long numbers are
ignored, so one problem counts once. Each group shows a count and a few sample
job ids. It never writes unless you add `--retry`, which queues one READY retry per
failed job using the same lineage as `queue replay` (repeats do not duplicate).
Add `--json` for `{ v, failed, groups: [{ error, count, samples, jobs }] }`, or
`{ v, retried: [{ id, retry }] }` with `--retry`. Use `--dir` to pick a queue directory.
# Lane queue counts

Run `phm fleet queue-counts --json` for ready, parked and running counts and
the oldest wait per lane, plus merges in the last hour. The `fleet.queue-counts.v1`
report shows measured zeros as `0` and unavailable counts as `null`.
`freshness` carries the dispatcher tick and its state, the modification time
of the ready queue, and the latest dated ledger event at or before the report
time. A timestamp is `null` when its source provides no usable reading.
A dispatcher snapshot with valid running counts for
every published lane can supply the fleet total even when the queue files are
absent. Its tick must be at or before report time and less than five minutes
old. A partial snapshot can still supply individual measured lane counts.
A ready queue with no running evidence leaves the running count unknown. The
fleet-wide `totals.ready` includes lane-open (open-hint) READY jobs from the
shared work market. Those jobs can go to any eligible lane and have no per-lane
count. Each job counts once, and its first valid READY row determines whether
it also counts toward a lane. Per-lane ready counts include only jobs with a
lane hint. `oldestWaitSeconds` covers ready and parked jobs and
measures each job's current queue dwell in `~/.ashlr-runs/metrics/jobs.jsonl`:
`enqueue`/`queued` rows, `launch_failed` retries, retried `task_outcome`
rows and `launch_terminal` rows are arrivals, while `claim`, `batch_claim`,
`launch` and `launch_failed` give-ups end a dwell, so a re-queued job's wait
restarts at its re-arrival rather than its first-ever enqueue. dispatchd
writes `launch_terminal` for every solo launch that ends without launching —
deferred, spawn-failed, retried and interrupted attempts — and requeues the
line on all but the give-up and skip endings, so the stamp evidences those
requeues; a give-up ending suppresses the terminal that follows it because
that attempt dropped the line. The lane report replays dated queue events in
timestamp order, using ledger order for equal timestamps. It is `null` when
there are no waiting jobs, the queue or metrics are unavailable, or any
waiting job's arrival is unevidenced — including silent requeues (released
batches, row-less re-adds) that leave no ledger row naming the job.
A departure or retry with a missing or unreadable timestamp clears the
previous wait. A later dated arrival establishes a new wait. These waits
also appear on the Leader board. The
command reads up to 2 MiB at each end of the metrics ledger — the oldest
events near the head and the newest at the tail — so a job whose arrival
event falls between the windows counts as missing evidence, never as a
shorter wait. Without `--json`, the same command prints a plain-language
report. Use `--root /path` to inspect a different runs directory.

Trailing-hour merge counts require evidence of a completed merge.
Duplicate receipts for the same PR count once across the queue and metrics ledgers.
The report uses a readable, timezone-qualified `mergedAt` on
merge ledger rows when available. Older rows and rows with an unreadable
`mergedAt` use the existing ledger event timestamp unless a retained receipt
records a readable `mergedAt` for the same PR, or the same job for a row without
a PR identity. This applies even when the explicit merge time is outside the
reporting window. Matching job-only `LAND` queue rows also defer to that time.
When a timed merge borrows a lane from another merge receipt, that receipt
must have a readable merge or event timestamp at or before report time.
When the merge ledger is missing or degraded, a lane with no observed merges
reports `null`. Observed counts remain visible and may be incomplete. The
fleet-wide total, including the Leader board total, requires a healthy ledger
and includes unique PR or job receipts whose lane cannot be resolved. These
merges do not appear in any lane's count, so the total can exceed their sum.

Blocked jobs are the parked ones. Each lane has `blockedReasons`
(`[{ reason, count }]`, biggest first, e.g. `DEP` or `HOLD`) and `stale`, the
parked dependency jobs whose gates all show MERGED but were never unparked
(capped at 50 per run). `totals` carries the same two fields across lanes. The
top-level `sources` (`ready`, `running`, `ledger`: `healthy`, `missing` or
`degraded`) and `notes` describe each count’s evidence. Missing or unreadable
`ready.tsv` leaves ready, parked and stale counts `null`; an observed empty
file reports zeros. A readable queue with malformed rows reports observed
counts with a note that they may be incomplete.

`phm fleet queue-shape [--json]` folds the same `ready.tsv` plus the queue's
`slots.json` lane targets into per-lane depth (`ready` against `target`,
`ratio`, `overDeep` when ready is deeper than `--factor` times target —
default 3 — or any ready row sits against a 0 target) and the repos
filling each lane. Its `v:1` report always carries `sourceState`
(`healthy`, `missing` or `degraded`): an absent `ready.tsv` answers exit 0
with zeroed fields and `sourceState: "missing"`, and an unreadable one exits
1 with `sourceState: "degraded"` — under `--json` both still print the
report shape, never prose.

## Incident pipeline

`phm incident report --kind error --repo ashlrai/phantom --message "<text>"` turns a
production signal (`error`, `log-anomaly` or `bug-notice`) into one bounded READY fix
job. The message is scrubbed and fingerprinted like `phm issues` (ids, times and long
numbers ignored), so repeats join the open incident instead of queueing again. Severity
comes from `--severity` or is inferred from the text and `--count`: sev1 is P0 frontier,
sev2 P1 mid, sev3 P2 fast, and sev4 is only recorded. Each repo may open 2 jobs an hour
and the fleet 6 (sev1 skips the repo cap and may use a hard cap of 12). `phm incident
receipts` messages the reporter once per incident whose job is DONE; a recurrence within
24 hours reopens it as a regression (`INC-<fingerprint>-<n>`). Messages go to Telegram
only when proactive comms are on. State lives in `~/.ashlr-runs/incidents`; `--dir` picks
the queue directory. Both verbs take `--json`.

Pass `--target-revision <full-git-sha>` to scope recovery to an exact revision
(40 or 64 hex characters). Concurrent repeats for the same repository, failure
and revision share one active job. A changed revision permits a new job and keeps
the old revision's deduplication history. Omitting the flag retains the existing
revisionless scope. A finished failed attempt queues a retry one severity higher,
up to sev1; holds and unfinished blockers remain duplicates. Hourly caps still
apply. Agents use the same path through `ingestSignal({ targetRevision, ... }, deps)`.

## Repeated single-case work

When the dispatcher's 24-hour `codex-personal` empty rate exceeds 25%, the
Mac restocker admits at most one active author-filler job for a repository and
explicitly named test file when the task says it adds one test case. Other
matching rows remain READY for a later pass, with the skip reason
`duplicate-single-case-test-file`. Guardian jobs, substantive jobs, different
files, and an unknown rate are unaffected. This groups admission by test file;
it does not merge task text or mark skipped rows complete. The current narrow
match uses filler IDs ending in `A` plus at least six digits and `Q8`, and
`.test` or `.spec` paths. Restocker changes need a Security re-pin before live
installation.

## Plan restock batches

Run `phm fleet restock plan --json` to check READY candidates in
`~/.ashlr-runs/queue/router-queue.md` and plan one job per 6–10 eligible items
from the same repository. This is read-only: it does not enqueue or launch jobs.
The planner runs the dispatcher's installed `bin/precheck.sh` before grouping;
code 13 items are excluded, not declared completed. Unavailable checks also
exclude items for this plan. Re-run planning after restoring the precheck.

The typed `fleet.restock-plan.v1` response contains `readOnly: true`,
`jobs` (stable job ids, repository, original items and combined prompt),
`excluded` (id plus structured precheck context: code, reason,
classification, action, retryable flag, and a small context object naming
which target failed without copying raw precheck output), `held` (ids waiting
for enough items), and `invalid` (admission lint drops). This lets tests and
operators distinguish invalid targets, duplicate work, transient failures, and
unproven completion evidence without logging secrets. Groups smaller than six
wait for more work. No candidate task text is executed by the planner. The
planner does not install or change host scripts. A missing or unreadable
`router-queue.md` answers the same schema with `readOnly` and an `error`
message naming the probed path — under `--json` on stdout, otherwise on
stderr — and exits 1.

## Find repeated router jobs

Run `phm queue dedupe --json` to preview repeated READY jobs in the local router queue. Add `--apply` to mark repeats `SUPERSEDED-BY-<first id>`, or `--file <path>` to inspect another router queue. The first READY or CLAIMED line wins. Matching uses the repository, first named target file, and either normalized acceptance text or the same quoted acceptance phrase. Lines missing evidence are reported as unknown. This is a partial, text-based check; review quoted matches for different intended outcomes.

Run `phm queue dupcheck <job-id|prompt-file> [--json]` before launching a job to see whether its work is already on master or already queued under another job. It pulls the commands (a `phm`-prefixed name like `foo bar`), flags, file paths and panel names out of the goal and looks each up in the CLI command list, `docs/CLI-REFERENCE.md`, the file tree, queued prompts in `queue/ready.tsv`, and the pull requests merged in the last 7 days in `metrics/jobs.jsonl`. It prints `duplicate`, `likely_done`, `partial`, `new` or `unknown` (the goal names nothing to look up) with the matching queued job, file or PR; a job id is read from `queue/ready.tsv`. `--json` carries `schema: "queue.dupcheck.v1"`. Read-only; the dispatcher can call `dupcheckJob` from `src/core/queue/dupcheck.ts`. An existing file alone never proves the work is done.

The dispatcher runs the same check as a gate before it claims a row: `phm queue dupcheck <prompt-file> --gate --json` (schema `queue.dupcheck-gate.v1`). High confidence (this job id already merged, the same work is already queued, or every named command, flag and file is there and a named flag exists) means `skip`: the row is dropped as `DONE-NOOP`, never launched, and the reason and evidence (matching queued job, file, command or merged job) are recorded. Medium confidence (`likely_done` without that proof) means `warn`: the row launches and `contrib/mac/launch_precheck.py` adds one `Check this first:` line to its prompt. Everything else launches as before. Each decision is one row in `metrics/dupcheck.jsonl`; the daemon's `empty-tag-sync` job and `phm jobs empty --record` add an `outcome` row when a launched or warned job ends EMPTY `already_done`. `phm queue dupcheck --stats [--json]` (schema `queue.dupcheck-stats.v1`) shows skips, warned and plain launches, launches that ended `already_done`, and false skips (a job whose first recorded decision was skip and later received a launch or warn decision). Unrecognized actions are excluded from the stats and backlog discovery. The gate fails open: if `phm` is missing, slow or answers anything unexpected, the row launches.

When the empty-tag journal exceeds the tail read limit, the daemon scans
the full journal for tags belonging to the current candidates. An older
recorded tag still governs the dupcheck outcome and uses no classification
slot. If that scan fails, the daemon defers recording until a later pass.
When duplicate tag rows exist, the daemon uses the first valid recorded
tag in journal order for the dupcheck outcome.


`phm ideas list` reads the same ledger as its `dupcheck-gate` signal: two or more skipped jobs that were launched later become a `dupcheck-gate:false-skips` idea, and jobs the gate let through (launch or warn) that still ended `already_done` become a `dupcheck-gate:missed-duplicates` idea once at least 3 did so and they are at least 10% of let-through decisions. A missing or unreadable ledger leaves the signal unknown.

Run `phm queue autofill --lane <lane> [--min <n>]` to keep a lane from running dry. When the lane has fewer than `--min` ready jobs (default: its slot target) it drafts the gap in this order: open items from `phm ideas` (`source: "idea"`), then "Not built:" / "Gaps:" lines from the logs of jobs that ended empty in the last 72 hours (`"follow-up"`), then `phm bets propose` (`"bet"`). It skips anything already queued, running or shipped, and any job family that `phm jobs empty --by-family` marks `stop` for the lane. Every queued prompt starts with "Step 0: search master, deliver only the delta; end with no change if it already exists." and the ship-partial rule. It prints `{schema: "queue.autofill.v1", lane, running, target, queued, drafted: [{id, source, goal, prompt, ...}], skipped}`. A source that cannot be read adds nothing. It is a dry run; `--apply` adds each draft as a READY job through the normal queue add path. The `queued` count is the market-resolved READY rows routed to the lane — the same count the starved verdict reads — not the dispatcher's lane-column depth, which also counts rows whose requirements or router-queue envelope resolved to another lane. A full lane prints "Lane is full."; counts that cannot be read stay `null` and nothing is drafted.

`phm fleet self-tick` runs the same fill for you: in its planner-tick step, the starvation-based fill runs with `--apply`, at most 4 bets per lane and 12 in all per rolling hour. Verified lane-open READY rows suppress that fill for shared-market lanes, not for local lanes that require explicitly routed work. Each run that did or refused something is one `AUTOFILL {...}` line in `queue/dispatch-events.log` with `{schema: "queue.autofill.event.v1", ts, lane, drafted, applied, skipped, reason}`; a lane at its cap is skipped with reason "hourly cap". `phm queue autofill --status [--json]` prints `{schema: "queue.autofill.status.v1", ts, off, cap, last_runs}`: the last runs and the bets left this hour (`off` is `null` when the live config cannot be read). Kill switch: `phm fleet config set autofill.off 1 --reason "<why>"` makes the tick skip with reason "autofill off"; `phm fleet config unset autofill.off --reason "<why>"` turns it back on. Bets are read from the checkout the timer runs in.

Run `phm queue supersede` to list queued jobs that a newer cycle of the same job replaces, for example `RQ-PHX-RECUTCOREC541` once `RQ-PHX-RECUTCOREC544` is queued. Jobs match when they share a repo and an id that differs only in its cycle: `C<number>`, `<number>S` or `<number>C` at the end, with two or more digits. Only the newest cycle stays; ids without a cycle, parked rows and running jobs are left alone, and a claimed or running newer cycle still replaces an older queued one. It reads `ready.tsv` and `router-queue.md` and changes nothing by default. Add `--apply` to copy the older `ready.tsv` rows to `superseded.tsv` beside it, mark their router lines `SUPERSEDED-BY-<newer id>` so restock does not add them again, remove the rows, and append one `SUPERSEDED <id> by <newer id>` line per job to `dispatch-events.log`. Nothing is deleted: to restore a job, paste its row back from `superseded.tsv`. A second run finds nothing to do. `--json` prints the typed `queue.supersede.v1` report (`applied`, `queued`, `count`, `superseded[]` with `id`, `repo`, `family`, `cycle`, `supersededBy`), and `phm queue batches` shows the count as `superseded`.

Restock also checks semantic goal overlap before admitting READY rows. Within the same repo, a shared explicit file/module and normalized token Jaccard score of at least 0.5 marks `DUPLICATE-OF-<id>`; CLAIMED/RUNNING rows take precedence, then the first READY row. Different explicit PR targets stay separate. Paths, stop words and generic single-case scaffolding do not count as goal tokens; fewer than three tokens is unknown. `phm queue dedupe --json` exposes these matches as `reason: "semantic-goal-overlap"` with `jaccard`, and restock JSON includes `dedupe.repeats` and `dedupe.unknown`. This partial check uses router-queue text, not external running-process or PR inventories; other ingest paths are not covered. Live restock adoption still requires Security review and re-pinning.

### Suggest work for an idle lane

Run `phm fleet supply --lane codex-personal --n 5 --json` from the Phantom
checkout. It suggests READY lines from open TODO issues, issues carrying the
project's community agent-pickable labels (`good first issue` and
`help wanted` — the maintainer-applied starter-queue marks CONTRIBUTING.md
names for new contributors — or `agent-ready`, the triage lane's mark that
the expected outcome and a way to verify it are clear),
unchecked `ROADMAP.md` and `docs/ROADMAP*.md` items and `// TODO(owner)` source comments. The
checkout-local sources resolve the `@ashlr/phantom` checkout containing the
working directory — a subdirectory of the checkout works the same — and report
`unknown` outside one, so a foreign repository's files are never emitted as
`repo=phantom` work. It reads
`queue/router-queue.md` under the resolved runs dir (`ASHLR_RUNS_DIR`, else
`~/.ashlr-runs`) to skip matching title hashes; it does
not add lines to the queue — the text report names that same
`queue/router-queue.md` path as the paste target and writes nothing.
`--lane` takes a lane id — a leading letter, then letters, digits and
hyphens. A digit-bearing name cannot ride the queue's `pool=` tag (restock
reads it as letters and hyphens only, so `pool=lane2` would route as `lane`),
so those lines carry the name as `preferred_lane=` with `pool=any`; every
other name stays a `pool=` tag. The JSON
reports the requested count, emitted lines, gap, each source's status and
the in-flight skips described below. An
unavailable source is `unknown` and carries a `fix` naming what would let it
read — the same remediation `--contributor` prints, `checkoutElsewhere`
field included when the elsewhere probe finds a conventional-location
clone — though absent roadmap files are not
unavailable: they are a positive read of zero unchecked items (`ok`, count 0),
the same missing-file split an absent `router-queue.md` gets below; if the
queue file exists but cannot be read — unreadable or over the 32 MiB
read bound — no lines are emitted because deduplication cannot
be verified. An absent `router-queue.md` is an empty queue (nothing was ever
proposed), so a first run still emits its candidates. The issue scan reads open issues through the public issue-search
API — pull requests are excluded server-side, so the repo's open PRs cannot
push real issues past the scan bound — and may be unavailable or incomplete.
When the anonymous read fails — most often the shared per-IP search quota —
the scan retries each page through `gh api` under the machine's own GitHub
login, and reports `unknown` only when both transports fail.
The same open-pull-request scan the `--contributor` view marks in flight
also vets the lane suggestions: an issue candidate an open pull request
already closes — a `Fixes #N`-style reference in the PR's title or body —
is claimed work, fleet or community, so it never reaches a READY line.
`sources.prs` reports that scan (`ok` with the PRs read, or `unknown` when
it could not run — in which case no candidate is excluded on a check that
never ran), and the skipped candidates are named under `inFlight` as
`{issue, prs}` pairs — `claimActivity` added when the scan verified a
claiming pull request's `updated_at`, the freshest update among them so a
live claim and a possibly abandoned one stop reading identically — so the
held-back work stays visible instead of
reading as a silent shrink of `found`. READY lines are work orders, so —
unlike `--contributor`, which lists claimed items with their marks for a
person to judge — the lane path drops them before `planSupply`.
The same per-issue timeline read `--contributor` runs for its `mergedRefs`
marks also vets the lane suggestions — here covering every open issue
candidate, because the ranking needs the verdict before the page bound. An
issue a merged pull request referenced without a closing keyword — a `#N`
mention, a `part of` note, a PR merged before the `Fixes` convention —
stays open and unclaimed, so the open-PR scan cannot see possibly-landed
work; the timeline still records the reference. A candidate carrying
merged references is weaker supply than a verified-clean one — the work
may already be partly or fully on master — so it ranks behind every clean
candidate instead of dropping: when clean supply runs short the landed
candidate still emits, last, and its READY line appends a verify-first
note naming up to three of the merged PRs to check against. The same
walk's closed-unmerged half is reported separately as `unmergedRefs`: a
pull request that referenced the issue, closed, and never merged is a
completed attempt that landed nothing — for a still-open issue the work
either arrived another way or the approach was rejected, so it is
check-first evidence, never a landed-work verdict and never a demotion.
A candidate carrying only closed-unmerged references keeps its tier, and
its READY line appends a prior-attempt note naming up to three of the PRs
to check before assuming untouched supply.
`sources.timelines` reports that read (`ok` with the issue timelines read,
`unknown` when none could be read — in which case `mergedRefs` and
`unmergedRefs` stay empty rather than guessing nothing referenced), the
report's `mergedRefs` names every checked candidate found with merged
references as `{issue, prs}` pairs — `truncated: true` when the walk hit
its page bound, the found set a lower bound on what referenced the issue —
`unmergedRefs` names every checked candidate found with closed-unmerged
references in the same `{issue, prs}` shape under the same `truncated`
rule, covering candidates the page bound kept off the list too, and
`mergedRefsUnknown` names the checked issues whose timeline did not
complete, so an absent `mergedRefs` or `unmergedRefs` entry is an unrun
check, never a verified-clean one. Text mode names the landed set once
when the check finds merged references, the prior-attempt set once when
it finds closed-unmerged references, and the incomplete checks once,
beside the in-flight skip notice.
The same tracker vetting marks `--contributor` reports also vet the lane
suggestions, here as a ranking verdict rather than a per-item caveat: an
issue the tracker has assigned, whose conversation is locked, or that
carries a triage-hold label (`needs-info`, `needs-triage`) or a
not-workable label (`duplicate`, `invalid`, `question`, `wontfix`) beside
its supply label may be owned, frozen, not ready or already judged
unpickable — possibly-stale marks, so flagged candidates demote rather
than drop, trailing even possibly-landed supply as the strongest doubt
the scan carries short of an open closing claim. An emitted flagged line
appends a verify-first note naming the marks to check — the issue may
have been assigned, re-triaged or closed-out since the labels were read —
and the report's `flagged` names every checked issue candidate carrying
marks as `{issue, assigned?, locked?, triageHold?, notWorkable?}` entries,
the same field vocabulary the contributor items use, sorted by issue, so
the held-back doubt stays visible for candidates the page bound kept off
the list. Text mode names the flagged set once beside the other vetting
notices. Checkout-local candidates never flag — they carry no tracker
row.
Lines suggested from open issues carry `data_class=public` in their attrs:
the issue text is public tracker data, so the suggestion arrives classified
for the public contributor path, which fails closed on unclassified work.
`public` is the market's floor data class — it can never exclude a lane — so
the stamp changes eligibility for nobody today. Their acceptance also points
at `docs/CONTRIBUTE-WITH-AN-AGENT.md`: "GitHub issue #N" names no file, and
restock lint's `no-file-path` admission would otherwise drop the line before
it ever reached the queue. The same clause carries the issue's own
`Reference "Fixes #N" in the PR body` instruction — the convention the
improve loop's issue prompts already use — so a merged pull request closes
the issue on merge instead of leaving completed work listed as open supply.
The suggestion order is ranked before the bound: landed candidates —
issue work the timeline check found a merged pull request referencing —
trail every verified-clean candidate regardless of marks, tracker-flagged
candidates trail both tiers, closed-unmerged attempts change no tier and
only annotate the emitted line, and within each of those three tiers a
candidate whose issue carries the maintainer's
`good first issue` label — the small, well-scoped starter mark — is
suggested ahead of the tier's other candidates, which keep scan order
behind it, so bounded starter work is not crowded off the page by tracker
rank and possibly-landed or tracker-flagged work never leads it; text mode names the landed
ranking once when the check finds merged references, the prior-attempt
set once when it finds closed-unmerged references, the flagged set
once when any candidate carries vetting marks, and the starter
ranking once when an emitted line in the leading tier carries the mark —
a starter that only reached the landed or flagged tiers still counts
under `promoted` but never leads, so it makes no first-place claim — and
the JSON report counts the starter lines under `promoted` (zero when
every marked candidate was already queued or deduped away) and the
leading-tier starters under `promotedLeading` — the count behind the
text notice's first-place claim, which `promoted` alone cannot express
since READY lines carry no per-line starter mark. Checkout-local suggestions
(ROADMAP items, TODO comments) stay unclassified
and keep their `file:line` source as the path evidence: their privacy
depends on which checkout they were read from.
Without `--lane` and `--n`, `fleet supply` retains its batch activity report,
which reads `metrics/jobs.jsonl` under the same resolved runs dir.

`--contributor` is the same scan aimed at an outside contributor's agent
instead of an idle lane: `phm fleet supply --contributor [--n <n>] [--skip <n>] [--good-first] [--json]`
lists the deduplicated candidates as items — `kind` (`issue`, `roadmap` or
`todo`), `ref` (the issue number, a `ROADMAP*.md` file:line or `file:line`), `title`,
the producing scan's `guidance` when it attached one, a fetchable `url`
(the issue's page for issue items, the file's `blob/master` URL `#L<n>`
anchored to the ref's line for checkout-local `file:line` refs — absent when
a checkout-local ref does not parse as a repo path, and also absent when the
checkout's git remotes prove it does not track `ashlrai/phantom`: a
fork-only clone passes the checkout test while its ROADMAP/TODO content may
diverge from upstream, so pairing its local `file:line` ref with an
upstream blob URL could point at content the read never saw — those items
keep only their `ref`, and the report's `checkoutRemotes` field names the
GitHub `owner/name`s the checkout's remotes resolved to, the evidence behind
the decision, while its `checkoutRemoteFix` field names the remediation that
proven divergence implies — no remote tracks `ashlrai/phantom`, so the
checkout cannot serve the contribution flow's diff base either
(`node scripts/verify-changed.mjs` diffs against `origin/master`, which must
be the upstream repo, not the fork a first-time contributor naturally
clones), and the fix points at cloning upstream as `origin` per
`docs/CONTRIBUTE-WITH-AN-AGENT.md`; text mode prints the same fix under a
`checkout remotes:` line, and an empty `checkoutRemotes` — no `.git`, an
unreadable config, or no GitHub remote — is no canonical evidence either
way, not proof of divergence, so the links stay and no fix is claimed), and,
for issues
only, `excerpt` — the issue body's opening, whitespace-flattened to one
line and bounded to 280 characters with an ellipsis marking the cut, so
the contributor or their agent can judge the work before opening the
issue page, which still carries the full text (absent when the body is
empty or failed validation) — together with the issue's `labels` (the issue's own tracker label names,
sorted, so the maintainer-applied curation the scan matched on —
`good first issue`, `help wanted`, `agent-ready` — stays visible on the
item) and its activity triple `createdAt`/`updatedAt`/`commentCount` (when
the issue was filed, when it was last touched — every comment, label and
cross-reference bumps `updated_at` — and how many comments it carries, so a
fresh, discussed issue reads differently from one untouched since it was
filed; a field whose tracker value failed validation is absent, never
guessed), and, for issues only, `assigned` — a boolean that is `true` when
the tracker row named at least one assignee, the issue's own "someone owns
this" mark (assignee identities never reach the report; a missing or
malformed field carries no mark rather than guessing "unassigned") — and,
for issues only, `locked` — a boolean that is `true` when the tracker
reports the issue's conversation locked, commenting disabled, so the
contributor cannot ask clarifying questions or report problems on the
issue and must judge the work from the issue text and its existing
comments alone (the lock reason stays on the issue page; a missing or
malformed field carries no mark rather than guessing "unlocked") — and
`goodFirstIssue` — `true` when the item's cleaned label names carry the
maintainer's `good first issue` mark, emitted as the ranking verdict
itself — the same case-insensitive match that lists the item ahead of
scan order — rather than left for a `--json` consumer to re-derive from
`labels`, whose spellings keep tracker casing, so `Good First Issue`
promotes identically while a case-sensitive `labels` check would miss it
(present only when the mark matched; it follows the item's own labels
whatever the kind, and real scans never label checkout-local work) — and,
for issues only, `triageHold` — the canonical sorted names of the triage
hold labels the issue carries, `needs-info` or `needs-triage`,
docs/COMMUNITY.md's "not ready yet" half of the supply vocabulary (labels
are independent marks, so a hold label can sit beside a supply label when
the ready marks are stale or the report is being re-triaged; absent when no
hold label matched) — and, for issues only, `notWorkable` — the canonical
sorted names of the close-out labels the issue carries, `duplicate`,
`invalid`, `question` or `wontfix`, the tracker's own "probably not
workable" vocabulary (labels are independent marks, so one can sit beside a
supply label when the ready marks are stale or the negative mark is;
absent when none matched) — and, for issues only, `authorAssociation` — the
issue author's GitHub `author_association` value, reported verbatim when
it is one of the documented spellings (OWNER, MEMBER, COLLABORATOR,
CONTRIBUTOR, FIRST_TIMER, FIRST_TIME_CONTRIBUTOR, NONE, MANNEQUIN): the
provenance half of the trust signals — `labels` and `triageHold` say how
the work was vetted, this says who filed it, so a maintainer-filed spec
and a community-filed report that earned the supply marks read
differently to a contributor deciding where to invest (a missing or
unrecognized value carries no field rather than a guessed association),
and, for issues only, `reactionCount` — the issue's tracker reaction
total (`reactions.total_count` on the search row): how many people
reacted to the report, the community-interest signal docs/COMMUNITY.md's
"votes as evidence" names when deciding what to work on (a missing or
malformed reactions object carries no field rather than a guessed count;
a validated 0 reports verbatim in the JSON while text mode prints the
count only when positive, since zero reactions is the unremarkable
default) —
under
schema `fleet.supply-contributor.v1` — `readOnly: true`, the marker the
sibling fleet read reports carry, since the listing only reads and writes
nothing — whose `guide`
field names `docs/CONTRIBUTE-WITH-AN-AGENT.md`, whose `guideUrl` field
carries that doc's fetchable `blob/master` URL, whose `readiness` field
names the `phm node contributor status --json` command that reports this
machine's contributor-readiness verdicts — the same `readiness` pointer the
contributor plan, every verb answer and `phm node join`'s reply carry, so a
consumer that lands on this work-discovery report still gets the "is my
machine ready" read — and whose `nodeJoin` field names the
`phm node join --owner <scope> --watch` works-today compute enrollment the
same surfaces carry as `nodeJoin`, so the report names the other
self-serve contribution — offering this machine's compute — beside the
code path its items list, and text mode prints the same command in the
footer beside the readiness pointer. The report also names the
tracker every repo-relative string resolves against: `repo` is
`ashlrai/phantom` and `repoUrl` is `https://github.com/ashlrai/phantom`, the
same repo/repoUrl pair the contributor plan carries for its doc paths, so a
`--json` consumer on a machine with no clone never guesses which repository
the `guide` path and item refs belong to. Issue items carry the same
`Reference "Fixes #N" in the PR body` instruction the READY lines append, so
a contributor's merged pull request closes the issue on merge instead of
leaving completed work listed as open supply. The page is ranked before the
bound: an item whose issue a merged pull request referenced — the
`mergedRefs` evidence below — trails every verified-clean item regardless
of marks, because related work may already be on master; an item carrying
tracker vetting marks — `assigned`, `locked`, a `triageHold` or a
`notWorkable` label — trails both tiers, the same demotion `--lane`
applies, because the marks can be stale yet are the strongest supply
doubt the scan carries short of an open closing claim, and a
flagged+landed item lands in the flagged tier; and within each of those
three tiers an item carrying the `good first issue` label — the
maintainer's mark for small, well-scoped starter work — lists ahead of the
tier's other items, which keep scan order behind it, so possibly-landed
and tracker-flagged work never leads the page and a landed or flagged
starter never outranks clean ordinary work; nothing drops, since a
merged-PR mention is weaker than an open closing claim and the vetting
marks can be stale — when cleaner supply runs short the doubtful item
still lists, last. The report's `flagged` names every checked issue
candidate carrying marks as `{issue, assigned?, locked?, triageHold?,
notWorkable?}` entries sorted by issue — the same field vocabulary the
items use and the same coverage `mergedRefs` keeps for checks the page
bound held off the list. Text mode names the landed ranking once when the
check finds merged references, the flagged set once when any candidate
carries vetting marks, and the starter ranking once when an unlanded,
unflagged item on the page carries the mark — a marked item that only
reached the landed or flagged tier lists last, so it makes no first-place
claim. It takes no `--lane` (there is
no fleet lane to hint) and never reads `queue/router-queue.md`, so a missing
or oversized queue file cannot degrade it; `--n` bounds the page and defaults
to 20, and `--skip <n>` reads the next window of the same ranked list past
the first page — the report's `skip` field echoes the offset and `nextSkip`
names the `--skip` that reaches the following window while supply remains,
so items ranked past `--n` stay reachable instead of `available` counting
work no flag could emit. `--good-first` narrows the whole scan to issues carrying the
`good first issue` label before any ranking or marking runs (roadmap and TODO
suggestions carry no labels and drop out), so the marks, the page and
`available`/`emitted`/`gap` describe the filtered pool; the report's `goodFirst`
field echoes the filter, and the flag is refused without `--contributor`. The report also carries `inFlight`: the open pull requests whose title
or body closes one of the listed issues (`Fixes #N`, `Closes: #N`,
`Resolves https://github.com/ashlrai/phantom/issues/N` — the same closing
keywords GitHub itself honors, with the optional colon separator and the
`#N`, `owner/repo#N` or issue-URL reference spellings), so an item somebody
already has a PR for reads as
claimed work instead of untouched supply. Each `inFlight` entry also carries
`claimActivity` when the scan verified a claiming pull request's
`updated_at` — the freshest update among them, so a claim touched yesterday
reads as live work to check carefully while one untouched for months reads
as possibly abandoned; text mode prints it as a `claim activity` date beside
the pull request links, and an entry whose claims reported no valid
timestamp carries no field rather than a guessed date. `sources.prs` reports that scan's
health — `ok` with the number of open PRs read and the tracker's reported
open-PR `total` beside it when the response carried one (`partial: true`
beside the count when GitHub flagged the search's `incomplete_results`, so
the marks are a lower bound on the claims), `unknown` when the tracker
could not be read, in which case `inFlight` stays empty rather than guessing
nothing is in flight. The `assigned` item flag is the claim signal neither
PR scan can see before a PR exists: an issue the tracker itself has assigned
already has an owner, so text mode prints an `assigned on the tracker` line
under the item and the contributor checks the assignee and comments before
starting. The `locked` item flag is the tracker-state mark of the same
vocabulary: an issue whose conversation the tracker has locked takes no
new comments — clarifying questions and problem reports have nowhere to
go — so text mode prints a `conversation locked on the tracker` line
under the item and the issue text and its existing comments are all the
information there is, read before starting. The `triageHold` item field is
the readiness half of the same
vocabulary: an issue still carrying `needs-info` or `needs-triage` beside a
supply label may not be ready — the ready marks can be stale or the report
is being re-triaged — so the item names the hold labels and text mode
prints a `triage hold:` line under it, and the contributor checks the issue
and its latest comments before investing. The `notWorkable` item field is
the same check-first caveat for the tracker's close-out vocabulary: an
issue still carrying `duplicate`, `invalid`, `question` or `wontfix` beside
a supply label may already have been judged unpickable — or the mark may be
stale — so the item names the labels and text mode prints a `not workable:`
line under it. Neither mark excludes the item, but both demote it into the
flagged tier behind verified and possibly-landed supply — trailing even a
landed starter — because the marks can be stale yet are the strongest
supply doubt the scan carries; the caveat is still for the reader to
judge, not a verdict the scan can prove. The report's `mergedRefs` is the landed-work half of
the same honesty: for each issue candidate it reads the issue's timeline —
the ranking needs the verdict before the page bound, the same coverage
`--lane` applies — and collects the merged pull requests that
cross-referenced it, so work that arrived through a `#N` mention or any
other non-closing reference, which leaves the issue open and unclaimed,
still records on the timeline. An item with merged references may already
be partly or fully on master, so it ranks behind verified-clean supply,
text mode prints a `merged PR #N … references this issue` line under it,
and the contributor verifies the acceptance criteria before starting; a
still-open PR never counts as landed work, because `merged_at` is what
separates landed work from a reference that delivered nothing. The same
walk's closed-unmerged half is reported separately as `unmergedRefs`: a
pull request that referenced the issue, closed, and never merged is a
completed attempt that did not land through it — for a still-open issue
the work either arrived another way or the approach was rejected, so the
item names the PRs, text mode prints an `unmerged PR #N … referenced this
issue but closed without merging` line, and the contributor checks master
and the closed PR before assuming untouched supply. Unlike `mergedRefs`
it never demotes — nothing landed through that PR, so the item keeps its
tier and the mark stays check-first evidence.
`sources.timelines` reports that per-issue read — `ok` with the number of
issue timelines read, `unknown` when none could be read, in which case
`mergedRefs` and `unmergedRefs` stay empty rather than guessing no
references; a partial read reports the real count. `mergedRefs` names
every checked candidate found with merged references — including issues
the page bound kept off the list, so the demotion's evidence stays
inspectable — and `mergedRefsUnknown` names the checked issues whose
timeline check did not complete — the read failed, or the walk hit its
page bound with later pages unread: for those, the absence of a
`mergedRefs` entry is an unrun check, not a verified-clean one, and text
mode prints a `merged-refs unknown` caveat under each listed item
affected plus a footer notice counting every unchecked candidate. A walk
that found references inside the bound before truncating still marks,
but its `mergedRefs` entry carries `truncated: true` — the found set is a
lower bound on what referenced the issue, never the whole set — and text
mode prints the mark as partial. `unmergedRefs` names every checked
candidate found with closed-unmerged references in the same `{issue, prs}`
shape — `truncated: true` under the same page-bound rule — covering issues
the page bound kept off the list too, so the attempt evidence stays
inspectable. The same evidence also rides each emitted item in `--json` —
`inFlightPrs` (with `claimActivity`) for an open-PR
claim, `landedRefs` for merged references, `unmergedRefs` for
closed-unmerged references and `mergedRefsUnknown` when the issue's
timeline check did not complete — so a consumer need not join the report
arrays by parsing each item's `ref`; the arrays still
cover every checked candidate, including issues the page bound kept off
the list. Each `sources` entry that reports `unknown` also
carries `fix`, naming what would let that scan read — the GitHub scans
(`issues`, `prs`, `timelines`) need the anonymous REST read or `gh api`
under `gh auth login`, while the checkout-local scans (`roadmap`, `todos`)
name the file and split on where the run happened: outside a phantom
checkout they never ran, so the fix is to run inside the clone — or, when
the conventional-location probe finds a phantom clone the machine already
has (the same bounded candidate read `phm node contributor status` applies
for its `foundElsewhere` hint), the fix names that path and the report
carries it as `checkoutElsewhere`, present only on that absent-checkout
verdict; inside a checkout a failed read is a file problem. The find is a
hint layered on the unknown verdict, never a substitute read — the sources
stay `unknown` either way, and a probe that cannot complete degrades to
the generic fix with no path claimed. Text mode prints the same fixes
under the source list, so a bare `unknown` never reads as an empty source.
A `sources` entry that reports `ok` can still carry `partial: true`: the
two GitHub search scans (`issues`, `prs`) pass through the tracker's own
`incomplete_results` flag — set when a query timed out or the search
backend could not cover the matching set — while `timelines` reads the
core API per issue and carries `partial` for a different reason: when
some of those per-issue reads did not complete (the read failed, or the
walk hit its page bound), the `mergedRefs`/`landedRefs`/`unmergedRefs`
marks derived from it are a lower bound on the references that exist —
`mergedRefsUnknown` still names which issues had no complete check. The
returned rows are real — the scan did read — but the matching set is
larger than what came back, so the count and every item, mark or
in-flight exclusion derived from it are a lower bound, never proof of
coverage. Text mode prints `(partial)` on the source line and a caveat
naming which verdict to doubt; a retry can return the full set.
A `sources` entry can also carry `total`: each GitHub search scan reports
the tracker's own `total_count` for its query — `issues` counts every open
issue the client-side supply filter narrowed `count` down from, and `prs`
counts every open pull request the in-flight scan's `count` of rows read
came from — so `count: 5` beside `total: 847` reads as thin labeling on a
large tracker rather than a small one, and a partial `prs` scan reads
"57 of 340 open" as how much of the claim check it could see. The value
is reported verbatim even when it disagrees with the rows read, a
`partial` source already marks that coverage as a lower bound, and the
field stays absent when the response carried no usable total — unknown
stays absent, never a guessed 0. Text mode prints it as `of <total>
open` on the source line (`issues: 5 of 847 open`). The empty-supply
note reads the issues total too: a reported `total: 0` means the tracker
has no open issues at all, while a nonzero total with zero supply
candidates means open work exists but none carries a supply mark — so
the note names asking for the `agent-ready` label on a well-scoped
existing issue as the faster route before filing a new one.
Text mode prints one `ref — title` line per item with
the item's URL, opening excerpt, labels, activity dates, author association
and guidance
beneath it and an
`in flight:` line naming the
claiming PRs when there are any, then the requested/found/available/gap
counts — `found` is the emitted page while `available` is the whole
deduplicated pickable supply, so a page that fills `--n` reads as a slice
of a larger list rather than the whole of it — each
source's status and a footer naming the repository and the contribution
flow's fetchable URL. It writes nothing: the contributor picks an item and
works it on a fork per
[Contribute with an agent](CONTRIBUTE-WITH-AN-AGENT.md).

### Generator yield

Run `phm queue yield --since 24h --json` to compare generators from the local
`metrics/jobs.jsonl` ledger. The Metrics screen shows the same 24-hour report.
Events in the window are joined by job ID. Job lifecycle evidence comes from
`jobs.jsonl` and draft or rejection decisions come from `generation.jsonl`.
Each journal is read only through its newest bounded tail — 32 MiB of
`jobs.jsonl`, 4 MiB of `generation.jsonl` — and when older rows were cut the
report sets `jobsTruncated`/`generationTruncated` and the text view says so,
so window counts are a disclosed lower bound rather than silently partial.
Decision rows use their own timestamps even if they carry outcome fields.
An observed `src` takes precedence
over the job ID pattern. A missing or case-insensitive `unknown` source
leaves earlier source evidence intact. The fold uses
recorded timestamps, with ledger order breaking ties. Late arrivals with
older timestamps cannot overwrite newer recorded measurements. Jobs and
generation decisions use the first parseable timestamp in ledger field order.
Rows without any parseable timestamp count as malformed. Merge and
close receipts use their parseable `mergedAt` or `closedAt` timestamps when
available, including when a reconciliation row still carries its original
publish timestamp. Window placement and merge credit use the first terminal
verdict in `state`, `outcome`, `status`, `phase`, `result` or `conclusion`.
A `merged` or `closed` event supplies the verdict when those fields carry
no terminal value. PR counts include jobs with a canonical GitHub pull request
link in any supported URL field or an explicit merge verdict. Links to issues,
workflow runs and other resources do not supply PR evidence. Merge counts use
recorded merge verdicts. A batch member counts as launched
when the window contains its `batch_claim` and the matching worker's launch
receipt has an equal or later recorded timestamp. Each member counts once.
Batch worker totals and node-pool attempt
telemetry are excluded from generator yield. Jobs-ledger receipts explicitly
marked `launched: false` do not create jobs or contribute execution evidence.
Other receipts for the same job and generation-journal decisions still count.
Empty rate uses jobs with a recorded
empty or nonempty result on their latest observed attempt. A launch, batch
claim or launch reservation (`claim` with `launch_dedupe: true`) supersedes
earlier results. A reservation leaves the empty result unknown until new
outcome evidence arrives and supplies no launch credit. Replayed job receipts keep their first
position when timestamps tie, including when JSON key order or whitespace
changes. A replay cannot replace a later receipt's source, empty result,
diff size or token total at the same timestamp. Median diff lines uses
recorded `diff_lines`.
Tokens per merged PR is the sum of recorded job tokens divided by merged PRs; it is unknown if any
job in the group lacks a token total or no PR merged. Missing measurements are
unknown, and malformed lines are skipped and counted. The report describes
recorded evidence, not necessarily every job or PR.

The same command reports `drafted`, `rejected`, `launched` and `prs` by
generator, with `rejections` counts by reason. Autofill `--apply` records
decisions in `metrics/generation.jsonl` with job ID, timestamp, `src`
(`autofill:idea`, `autofill:follow-up`, `autofill:bet`), event and rejection
reason. Dry runs expose `trace` in their JSON without writing metrics.
Drafted means accepted for queueing; an hourly cap is a rejection. Duplicate
and completed targets retain their source; targets without an ID use a title
hash. Counts deduplicate by source and target within the window; stages can
overlap. The latest explicit `src` on a job receipt takes precedence over draft
evidence. Without an explicit job source, a single recorded draft source receives
credit for the job's launches and PRs. Competing observed draft sources leave
that credit under `unknown`, while each source retains its own draft count.
Decisions with missing or case-insensitive `unknown` sources count in the
`unknown` bucket and leave job attribution to the observed sources or job ID
pattern.
Rejections never claim another generator's results. `generationKnown: false`
means the generation ledger is unavailable; `jobsKnown` does the same for the
jobs ledger. If either journal is missing or unreadable, the report still
includes evidence from the readable journal. Interpret counts using the
availability flag for the journal they depend on.

Empty-tag backlog discovery and the daemon's empty-tag sync both use
finishes from each job's latest observed dispatch attempt in their ledger
windows. Discovery generates empty-tag briefs only for `ashlrai/phantom`
or its bare `phantom` shorthand, matching case-insensitively.
A launch, batch claim or launch reservation (`claim` with
`launch_dedupe: true`) supersedes earlier finishes. A retry awaiting its own
finish stays out of the backlog's empty and untagged counts and cannot produce
an empty-tag or dupcheck outcome receipt from the previous attempt.
Other `claim` receipts leave earlier finishes eligible. Receipts marked `launched: false` supply neither dispatch nor
finish evidence. Explicit precheck skips still count toward the separate
gate-skip tally. Receipt timestamps determine the order, with ledger
order breaking ties.
Batch session wrappers and node-pool telemetry supply neither dispatch nor
finish evidence for empty-tag discovery or recording. Batch members still
contribute their individual job receipts.
Receipts with the same JSON fields and values keep their first position,
even when a replay changes key order or whitespace. A replay at the same
timestamp cannot move a finish across a dispatch boundary.
If the bounded jobs-ledger read drops older receipts, discovery withholds
the untagged-majority brief. Recurring recorded `blocked` and `unknown` tags
can still produce briefs, with counts labeled as covering the retained
receipts.

The self-improvement discovery feed targets `ashlrai/phantom` and its bare
`phantom` shorthand, matching case-insensitively. It queues recurring refusals after four
distinct recorded rejection observations for one source and reason across
at least two UTC days in the last seven days, through the evaluation time
inclusive. Future-dated rejections and drafts enter the counts only once
their recorded time falls within that window. Replayed decisions with the
same job, source, event, reason and recorded instant count once in both the
recurrence threshold and the refusal share. Later observations for the
same job still count. When the bounded journal read clips older decisions,
the brief labels the counts as retained evidence and withholds the
full-window refusal share. Malformed JSON lines and generation decisions
with missing, invalid or unattributed evidence also withhold the share when
they could affect the window. Missing sources or reasons and
case-insensitive `unknown` values withhold the share and cannot establish
a recurring refusal. Attributed decisions can still establish recurrence.

Run `phm fleet lane-reward --json` to see reward and measured token usage by
lane. The report carries `readOnly: true` beside `fleet.lane-reward.v1` —
the marker the sibling fleet read reports set on their `--json` envelopes,
since it only reads the jobs ledger and writes nothing. The report attributes a PR outcome that carries only a URL when exactly
one distinct job in the retained jobs ledger claims that PR. GitHub PR URLs
match across repository casing and a trailing slash. Other URL forms require
an exact match. Each job receipt contributes claims from all populated URL
fields (`url`, `pr_url`, `prUrl`, `pr` and `html_url`). A URL-only outcome
must identify one distinct PR across those fields. When it names multiple PRs
or several jobs claim the same PR, the outcome remains unattributed.
Rows that identify a job directly
still apply to that job. An `unknown` lane field leaves the last observed lane
in place or allows a valid `pool` or `arm` alias on the same row. Jobs with no
observed lane appear under `unattributed`.
Batch session wrappers, node-pool telemetry and receipts explicitly marked
`launched: false` are excluded from attempt counts, token totals and PR URL
ownership. A batch member's `batch_claim`
receipt counts toward its job's attempt even before a finish is recorded.
The last usable batch claim lane supplies a fallback for jobs with no lane
on other eligible receipts. Token usage still requires a measured finish.
The latest timestamped finish with valid token usage supplies the
measurement. Conflicting token totals at that timestamp leave usage
unknown until a newer measured finish arrives. For jobs with only undated
measurements, the last valid finish in ledger order supplies usage.
The report uses the first merge or close verdict in `state`, `outcome`,
`status`, `phase`, `result` or `conclusion`. If none of those fields
records a terminal verdict, a `merged` or `closed` event name can supply it.
When merge and close receipts share the latest terminal timestamp for a job,
the attempt is unscored (`disputed-outcome`) and its measured tokens still
count. Only a newer dated terminal receipt resolves the dispute. If all
terminal receipts for a job are undated, the last one in ledger order applies.
A closed attempt needs a publish event, a published phase, or a recorded
PR reference to receive the published reward of zero. Without publication
evidence it stays unscored with reason `publication-unobserved`, and any
measured tokens still count toward spend.
The report uses receipts through its generation time, inclusive. Future-dated
receipts and terminal merge or close timestamps are excluded before PR URL
ownership is resolved. Receipts without a parseable timestamp remain eligible.

Reward backlog discovery targets `ashlrai/phantom` or the bare `phantom`
shorthand, matching case-insensitively. It uses resolved jobs across all
repositories in the fleet's reward ledger. A brief requires six or more resolved jobs in a pool
within the evidence window. At least four must have not-held outcomes,
those outcomes must form a strict majority, and they must have been
recorded on at least two distinct UTC dates. The brief lists dates with
not-held outcomes. Held merges count toward the denominator.
The window ends at the evaluation time, inclusive. A reward receipt becomes
eligible once that time reaches its recording, dispatch and any merge timestamp.
Discovery takes the first eligible receipt per job in ledger order, then applies
the lower window bound to its recording timestamp.

## Fleet resource capacity advice

`phm resources plan --json` joins verified allowance deadlines and remaining
quota to registered machines, their current CPU and memory headroom and free
slots, dispatcher lane caps and ready counts, and recent finishes in
`metrics/jobs.jsonl`. It models **additional** work: already-running jobs
occupy slots but are not credited with future quota spend. Headroom must be
observed and positive for a machine to offer extra slots; a shared slot can
only be allocated once. When the dispatcher publishes an effective target below
a lane's configured target, the plan caps additional work at that reduced limit
and leaves unused slots available to other lanes. A dispatcher pause or
admission stop leaves no additional slots. When the dispatcher reports fleet
cap and running counts, the plan shares the remaining fleet slots across lanes
in deadline order. Admission evidence explicitly dated to another tick is
ignored. When the planner can evaluate the ready file, it counts eligible rows
for included lanes, including explicitly routable open rows. A checked lane
with no eligible work has zero demand. A lane omitted from that evaluation has
unknown demand and cannot support extra-slot advice or a banked reset proposal
using its raw dispatcher count. Dispatcher counts remain the fallback when the
ready-file evaluation is unavailable. Future arrivals are outside the projection.

Waste is in the allowance's own units. Where there is a quota change and
matching finishes inside the observation interval, the estimate uses the
observed quota per token times measured tokens per job, or observed quota per
finish when token coverage is incomplete. It is a projection, not billing
attribution: shared accounts can have usage outside Phantom. Throughput samples
exclude bundle finishes and their member receipts. If a quota observation
interval contains either kind of receipt for the allowance's lane, the
per-job estimate is unknown because the quota change includes bundled work.
Missing data stays
`null`. A fresh snapshot does not guarantee the same resource headroom later.
If the usage counter decreases within the sampled window or observations at
the same instant disagree, the quota-per-job estimate and its measured job
count stay unknown. That allowance supplies no evidence for adding slots.
The quota sample count is zero only when a covered interval contains no
matching finishes. It stays `null` without two distinct observation times,
when the interval starts outside the seven-day finish window, or when the
retained ledger tail cannot establish coverage back to the first observation.
These cases also leave quota per job unknown.
An embedded admission record with a `ts` must match the status snapshot's
`last_tick` for the planner to count reroutable ready rows or redirect them
toward expiring quota. When the timestamps differ, the plan uses the
dispatcher-reported lane queue counts and leaves ready rows in place.

`phm resources plan --json --write-advice` explicitly publishes a private
queue sidecar, and the Leader's board tick republishes the same sidecar from
its own per-tick resource plan whenever the recorded `generated_at` is older
than a minute — so the file stays inside the dispatcher's five-minute
freshness bound without an operator. The dispatcher uses it as a tie-break
among otherwise eligible lanes at the same deadline, cost posture and fit,
favoring lanes below their advised concurrency. It cannot raise actual
targets or bypass holds, spend policy, quota, job constraints, or machine
admission.

The expiring-quota rerouter requires a valid configured target for a lane.
A valid lower `effective_target` from the same dispatcher snapshot tightens
the launch limit. An absent, invalid or higher ceiling leaves the configured
target in effect.

Live queue eligibility and expiring-capacity reroutes require a fresh admitting
dispatcher snapshot. When its admission record carries `ts`, it must match the
snapshot's `last_tick`. A mismatch leaves the ready queue and reroute journal
untouched. Older records that omit the admission timestamp still use
`last_tick` for freshness.

## Is each pool fed?

Run `phm queue supply` for one plain line per pool: usage left, hours to reset, jobs queued for the pool, its starts
per hour over the last 6 hours, and the hours of work queued (the pool's hinted ready jobs plus lane-open rows, divided by starts per hour). Pools that need work
come first: "Claude: 0 jobs queued, 16% left, about 3 hours of usage idle" or "codex-personal: 104 jobs queued, plan used
up until Sat 3:30 PM". `--json` returns `queue.supply.v1` for agents. It is read-only and built from `phm pools`, the
ready queue and the dispatch events. A figure that cannot be read is `null` and shown as unknown — including the idle
time, which stays unknown when the pool's burn rate has too few readings rather than reporting the bare time to reset. A missing `ready.tsv`
leaves the ready count unknown and suppresses the `supply_low` alert. An observed empty file counts as zero. Ready jobs
are counted by the lane the work market resolves for the row — its requirements `preferred_lane`, read from the row's
spec or its router-queue.md envelope when the row carries no spec, else the lane column. Lane-open rows are shared
supply the pools that accept open work may take: they count toward each accepting pool's hours of work — never a
local pool's, which runs explicitly hinted jobs only — and are reported once as `open_rows`, never
inside a pool's own `ready`. Rows the market would reject never count as supply and are reported as `invalid_rows`.
The first valid dispatcher row for each job ID determines its hint, including
when the hint leaves the job lane-open. Duplicate copies add no supply.
A resolved hint is format-checked, not membership-checked: a job can name a lane no pool row reports (a mistyped or
unprovisioned lane). Those jobs are counted under `ready_unpooled` with the lane names under `unpooled_lanes`, named
in `gaps` and printed as a closing `Unpooled:` line — supply no pool can claim, never silently dropped.

The hourly digest adds a `supply_low` line, naming the pool, when a pool that is behind (or has waste risk high or
medium) has under an hour of work queued. The alert uses the observed ready and launch counts at full precision.
JSON retains that precision for `starts_per_hour` and `hours_queued`. Text rounds estimated durations for display.
The launch reader scans at most 2 MiB of the local dispatch log. If that
cuts off the beginning, the first complete retained event must precede the
six-hour window. Otherwise the launch rate and the duration of a nonempty
queue stay unknown. A nonempty queue with unavailable launch coverage or zero
observed starts has an `unknown` supply verdict and suppresses the
`supply_low` alert. If `phm pools waste` flags that pool for quota waste, it
suggests checking the lane and shows the jobs that pool could take, hinted
rows plus shared lane-open supply. An observed empty ready queue, with no
lane-open rows, still has zero hours of work.

## Which producer earns its slots?

The fleet brief's Git merge-latency fallback uses job publication receipts
from the jobs ledger. It ignores receipts marked `launched: false`, batch
session wrappers and node-pool attempt telemetry when pairing publications
with merges or estimating how long unpaired publications have been open.

The launch-based `phm fleet yield` and `phm jobs yield` reports credit a
merge to the launch that published the PR URL named by the outcome receipt.
A reconciler receipt that repeats the publish event preserves an existing
claim for that URL. If the outcome URL has no matching claim, credit falls
back to the latest launch with a PR claim, then the latest launch. A later
revert replaces the merge credit in subsequent reports.

Launch-based yield uses evidence through the report time, inclusive. A
future receipt or future merge or close timestamp cannot change the tally.
A recorded merge with a future revert timestamp keeps its merge credit
until that timestamp. Undated evidence retains its ledger-order behavior.

Run `phm jobs yield --by source` for a scoreboard per producer over the last 24 hours (`--since 7d` for a week). Each row
has launches, PRs opened, merged, empty, aborted, merged per launch and median minutes to merge; the lowest merged per
launch comes first, under one plain verdict line such as "filler: 2 merged of 40 launches, consider stopping it". A job's
source is its `src=` tag on the queue line, else its id prefix: `leader` (ids ending `N<day><letter>Q8`), `core`
(`RQ-PHX-`), `cl-stream` (`RQ-CL-`), `guardian` (`FIXUP-`), `filler` (one-test ids such as `RQ-MD3A111800Q8`), or `other`.
`--by lane` ranks lanes the same way; `--by family` is the per-job-kind view with keep, watch and stop verdicts, which is
also the default. `--json` returns `jobs.yield-by.v1`. A median that cannot be worked out is `null`, shown as unknown. A
source needs 5 launches before it is judged. The hourly digest adds a `yield_low` line carrying the worst source.

## Waiting to launch

Run `phm queue stuck --json` to list READY router jobs whose current wait has no recorded launch. It reads `queue/router-queue.md` and `dispatch-events.log` under the runs directory (`ASHLR_RUNS_DIR`, else `~/.ashlr-runs`), the same resolution the other fleet readers use. `age_s` uses the enqueue epoch, or the first timestamped dispatch event for the job; `age: "unknown"` means neither is available — a READY row re-queued after a recorded launch reports unknown unless its own `enq=` stamp postdates that launch, the only evidence that bounds the new wait. If dispatch events are unavailable, `eventsAvailable` is false and the list may include jobs that have launched. The desktop Queue view shows the same reading. The dispatch-events log is append-only and unbounded, so it is folded line by line: memory stays flat however large the log grows, and every event still counts.

### Retry empty jobs

Run `phm jobs retry-empty --dry-run` to preview READY lines for empty jobs from
 the last 24 hours whose notes or logs identify an overly broad task or slow or
 timed-out tests. Run `phm jobs retry-empty --apply` to append the same kind of
 lines to the router queue. `--json` returns the planned lines for agents;
 `--file <path>` selects a queue file. Each retry keeps the original repo and
 route and asks for one independently shippable part. Jobs without one
 unambiguous original queue line are skipped, as are duplicates and work
 already done. The queue directory's `empty-retry-receipts` records each retry
 permanently, including if the queue line is later removed. Keep that directory
 when moving the queue. A crash between recording a receipt and writing the
 queue can leave a job unqueued; inspect the queue before manual recovery.

## Coalesce small jobs into batches

Run `phm queue coalesce <file>` (or pipe queue lines on stdin) to merge small
READY lines for the same repo into batch jobs, so one session takes several
related tasks instead of one launch slot each. Lines join a batch only when
they share repo, pool and tier and declare `size<=200` or less; a batch holds
at most 8 tasks and the rest form the next batch. A batch id is derived from
its member ids, and each batch lists the ids it replaces. P0 lines,
`tier=frontier` lines, FIXUP ids, `src=leader` lines and lone lines stay as
they are. Malformed READY lines stay as they are and are reported.

Each batch also has a prompt: a numbered checklist of the tasks with their
acceptance, then fixed rules (skip a task that is already covered and say so,
ship the finished subset, end with no changes only when every task is already
covered, run only the touched tests).

The default is a dry run: one plain line per batch, or `--json` for the
`phantom.queue-coalesce.v1` report. `--apply --out <directory>` first saves
`router-queue.original.md`, then writes `router-queue.md` and
`prompts/<batch id>.md` there. It never replaces existing files and never
edits the input queue.

## Steer the queue

Run `phm queue` to list the queued jobs in the order they launch: position, id,
repo, lane, tier, age and, when a newer cycle of the same job is queued, the id
that replaces it. A row's lane is the hint the work market resolves — the
requirements cell's `preferred_lane`, a spec-less row's router-queue.md
envelope, or the lane column when neither names one — matching Queue health
below. Each job also reports the work-market requirements its row declares —
`needs` capabilities, `dataClass`, `minTier`/`maxTier` bounds and the
`maxCostClass` ceiling — resolved exactly like the dispatcher; the text list
appends them when declared, and `market` is null when the row's spec would
keep it out of the market entirely (the dispatcher drops such rows before
they can launch). `phm queue --json` returns the same list as the `launch`
field (schema `queue.order.v1`, `version` 1) beside the batch report.

Three actions change one queued job. Each takes `--dry-run`, which prints the
change and writes nothing, and `--json` (schema `queue.action.v1`):

- `phm queue top <id>` moves the job to the front.
- `phm queue lane <id> <lane>` moves it to another lane. Held and unknown lanes are refused. The row's lane column and its requirements cell's `preferred_lane` move together — the market prefers the spec hint, so a column-only rewrite would leave the job on its old lane. A spec-less row has no requirements cell: its spec comes from the matching `queue/router-queue.md` `(attrs)` envelope, so the steer materializes that spec — every envelope attr preserved — with `preferred_lane` set to the new lane, the same cell the dispatcher's routed pass writes on its next tick. With no matching envelope the lane column is the hint and the rewrite stays column-only.
- `phm queue drop <id>` takes it out. The row is copied to `queue/dropped.tsv` and its router line is marked `DROPPED`.

Every write holds `queue/ready.lock`, edits a fresh read of `queue/ready.tsv` and
keeps the earlier text in `queue/ready.tsv.bak`. If the dispatcher was in the
middle of a run and wrote the old queue back, the command says so and exits 1;
run it again. A `ready.tsv` past the parser's row bound is refused with
`queue-too-large` — the command never rewrites a partial parse. The Queue
pane in the desktop app uses the same calls through
`GET` and `POST /api/verse/fleet/queue/order`.

## Batch session results

Run `phm queue batches` to see one plain summary of batch sessions, or
`phm queue batches --json` for the typed `phantom.queue-batches.v1` report.
`phm queue --json` also returns this report. Use `--runs <directory>` with
`batches` to inspect a fixture or another local runs directory.
This is read-only. The same report backs both forms.

The report also carries `routeSkips`: ready jobs whose prompt needs something
their lane is declared unable to do, each with the typed code
`route_skip: lane lacks gh` and one plain sentence. The human form adds one
line only when such jobs exist. It is a forecast from `queue/ready.tsv` and
`queue/prompts`; it moves nothing. Unreadable files report `unknown`, never an
empty all-clear. See [lane capability fit](ROUTING.md#lane-capability-fit).

`emptyPrefixes` reports the top five job-ID prefixes by empty `finish` rows in
the last 24 hours, with counts and a total. Retries count separately; filler
counters and trailing incident hashes are removed while lane names remain.
No-op outcomes before launch do not inflate this count. Missing, unreadable or
oversized (over 16 MiB) metrics have `evidence: "unknown"` and `total: null`;
malformed or unmeasured rows give partial counts and `malformedLines`.
Restock records `DONE-NOOP` before admission for explicit merged/recently closed
PR targets and exact filler requests with merge evidence. Unknown evidence
keeps work eligible. Host-only generators still require their own prechecks.

The dispatcher already groups related READY lines in one repository into bounded
sessions. `batch-sessions.json` sets `max_lines` (up to 10); every line retains its
own lease, worktree, subagent, tests and PR through the normal guarded publisher.
Failed lines retry individually. See [batch operation](../contrib/mac/README.md#adaptive-concurrency-and-batching)
for configuration and exclusions.

Each report session has `id`, `repo`, `area` and one `outcomes` entry per member:
`job`, `outcome` (`pr`, `empty`, `failed`, `unknown`), `pr`, `reason` and
`autoMerge` (`armed`, `off`, `unknown`). Checklist reasons persist in the batch
manifest and task outcome journal. A worker's `done` alone never proves a PR.
PRs and empty results require the matching per-line publisher handoff and a
receipt newer than the session; `AUTO_MERGE on|off` supplies auto-merge evidence.
Reasons are scrubbed before display. The report never returns worker prompts.

Gaps: local receipts do not verify current GitHub state. Missing, stale or
unreadable receipts remain unknown. Unavailable manifests return `totals: null`;
invalid manifests or more than 1000 files mark the report partial, with counts
only for readable sessions. Old sessions whose handoff markers were superseded
may have unknown publication results. These changes require Security review and
re-pinning before dispatcher installation; no live cutover is part of this change.

### Queue health

Run `phm fleet parked --json` for the read-only `health` summary
(`fleet.queue-health.v1`). It separates ready and parked counts and groups
repeated precheck skips, including `RESTOCK`, by job, code and reason over the
last 24 hours. Each job counts once in each side: a repeated READY row or a
duplicated parked hold counts at its first valid row, so `parked`, `byLane`,
`groups`, `total` and the health parked count all name jobs, not lines. A READY row's lane hint resolves like `work_market.requirements`:
the requirements JSON's `preferred_lane` wins over the lane cell and explicit
`null` is lane-open, while an absent key falls back to the lane cell. A row
carrying no requirements cell resolves its spec from the matching
`queue/router-queue.md` `(attrs)` envelope instead — the dispatcher's routed
pass writes that spec into the requirements cell before launch, so the
envelope's `preferred_lane`, `lane` or `pool` attr is the hint and the lane
cell is never consulted: an envelope naming no lane attr is lane-open, and a
malformed envelope is `invalid_requirements`. With no matching envelope the
requirements fallback applies, and a lane cell that is not a lane id fails
the row the same way. Rows the market resolves to no lane —
explicit `preferred_lane: null`, an envelope naming no lane attr, or no
spec preference with an empty lane cell — are the market's open
hint: they count in `ready`/`total`/`unhinted` and in the health ready count,
but stay unattributed in `byLane` and `nextUp`. A row the market rejects
(`invalid_requirements`: malformed spec, invalid `preferred_lane` or lane cell,
or a repo cell the dispatcher's ok-check refuses — it must name a checkout
under `~/Projects/ashlrai`, so a `/` is dead work)
is dead work — counted in `malformed`, never open supply. A repeat means at
least two matching records; it does not prove
a job is still blocked. `phm fleet ready-supply` reports the same lane-open
rows as `unhinted` (`total`, `phantom`, `filler` split by the `RQ-PHX-` id
rule): supply the market can place on any lane that accepts open work, which the planner counts
toward its supply floor. The field is `null` when the count cannot be proven —
a missing or over-bound `ready.tsv`, a parse the row bound cut short, or a
dropped row no market-invalid verdict explains can each hide open rows — never
a fabricated zero; a healthy empty queue still reports a measured zero. The plain-text command shows the same repeat counts.
Counts cover the bounded readable queue and log snapshot, before display
limits; check `sources` for missing or degraded evidence. Unavailable health
counts are `null`; a readable empty source counts as zero. Lane filters omit
unattributed repeat details; health counts remain global. Nothing is unparked,
restocked or changed by reading the report.

## Why a PR is waiting

Run `phm queue wait --json` for the oldest recorded queued PR and its current wait
reason. Omit `--json` for plain words. It reads the local merge-event ledger;
`--events <file>` selects another [merge-event ledger](FLEET-MERGE-LATENCY.md).
The typed `queue.wait.v1` report contains `state` (`queued`, `empty`, `unknown`)
and `oldestQueued` (repo, PR number, enqueue time, seconds waiting, reason and
reason start time), or null. Merged and closed PRs have no current wait. Missing,
invalid or repeated enqueue evidence leaves the oldest unknown; conflicting
blocker observations leave the reason unknown. Exit codes: 0 known, 1 unknown,
2 invalid arguments. This reads recorded evidence, not live GitHub state, and
does not populate the ledger. Required checks and merge-queue rules stay enforced.
