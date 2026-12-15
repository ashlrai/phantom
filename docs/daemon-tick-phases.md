# Daemon tick phases

Every awaited stage of a resident daemon tick now runs inside a bounded
**phase**. A phase has a deadline, an `AbortSignal`, exception capture, a
degrade path and a log line — so one wedged await can never freeze
`lastTickAt` again. This page is the operator reference for reading and
tuning that behavior.

## Read the phases

```sh
phm daemon status --json | jq .tick.phases
```

```json
[
  { "name": "tick hooks", "status": "ok", "durationMs": 412 },
  { "name": "mirror-prep", "status": "ok", "durationMs": 8031 },
  { "name": "backlog-refresh", "status": "ok", "durationMs": 96 },
  { "name": "self-heal", "status": "ok", "durationMs": 210 },
  { "name": "invent", "status": "skipped", "error": "no-frontier", "durationMs": 3 },
  { "name": "capacity", "status": "ok", "durationMs": 87 },
  { "name": "dispatch-plan", "status": "ok", "durationMs": 12 },
  { "name": "dispatch", "status": "timeout", "durationMs": 305004,
    "error": "phase exceeded its 5 min deadline; cancelled and left running detached" }
]
```

`.tick` also carries `lastTickAt`, `outcome` and `lastError`. While a tick is
in flight `tickInProgress` names the phase currently running.

## Phase statuses

| status      | meaning                                                        |
|-------------|----------------------------------------------------------------|
| `ok`        | the stage settled inside its deadline                          |
| `degraded`  | the stage threw or rejected; the tick continued and completed  |
| `timeout`   | the stage exceeded its deadline; cancelled, then left detached |
| `skipped`   | intentionally not run (`error` says why, e.g. `no-frontier`)   |
| `running`   | in-progress snapshot only — never persisted                    |
| `off-tick`  | work handed to a resident background job; the tick did not wait |

For `off-tick`, `durationMs: 0` is handoff metadata, not a work result.
`offTick` carries `state` (`started` or `running`), `run`, `since`, and the
previous settlement's `lastStatus`, `lastDurationMs`, `lastSettledAt` and
`lastError` when available. These entries do not affect the tick outcome.

The state-reporting producer syncs — `reward-sync`, `pr-telemetry-sync`,
`session-telemetry-sync`, `outside-pr-telemetry-sync`, `tool-telemetry-sync`,
`telemetry-sync`, `skill-nudge`, `empty-tag-sync`, `model-cap-sync`,
`swapout-sync`, `visit-sync`, `ci-boundary-sync`, `learn-propose`,
`weight-replay-sync`, `tune-weights-sync`, `prompt-eval-sync`,
`judge-playbook-sync`, `experiment-stamp`, `experiment-policy-apply`,
`route-shadow-eval-sync`,
`retro-sweep-sync`, `test-supply-probe` and `eval-prs-export` — never
throw; they return a `state` (or, for
`experiment-stamp` and `visit-sync`, per-source read states) describing the
health of the ledger or journal they folded. Each job settles its off-tick
phase from that report through `settleOffTickSyncState`
(`src/core/daemon/off-tick-jobs.ts`) or an equivalent translation at the
launch site: `read`/`ok` settles clean, a designed absence (`missing`,
`skipped`) settles `skipped` with its reason, and every degraded state
(`unreadable`, `not-file`, `not-dir`, `too-large`, `telemetry-unreadable`)
or `error` throws inside the job so the run records `degraded` with the
detail as `lastError`. Bespoke vocabularies translate first:
`swapout-sync`'s `no-sample` skips only when the memstat read was `missing`
or `healthy` (a `degraded` memstat throws), `weight-replay-sync`'s
`unavailable` skips only when the jobs ledger is genuinely `missing`,
`prompt-eval-sync`'s `empty`, `judge-playbook-sync`'s `disabled` and
`retro-sweep-sync`'s `fresh`/`busy`/`disabled`/`stopped` are designed
absences, `tune-weights-sync`'s `unavailable` follows the same
jobs-ledger rule as `weight-replay-sync`'s while its `ledger-blocked`
(the weights journal's dedup read failed, so no append was verifiable)
is always degraded, `visit-sync` and `experiment-stamp` derive the
verdict from their
secondary read states (an unreadable dedup journal or queue degrades even
when the jobs ledger read fine), and `eval-prs-export` treats `error` and
`degraded` reports as failures rather than skips. `ci-rerun` returns a
per-repo status object rather than a `state`: an aborted pass settles
`skipped`, and any repo whose maintenance threw — marked `passError` on
its status record, distinct from the analyzer's own `errors`
partial-input markers — settles the run `degraded` naming each failed
repo. Every completed pass also journals one bounded `{v:1, at, state,
signals[], detail}` row to `metrics/improve-ci-rerun.jsonl`
(`src/core/improve/ci-rerun-pass-journal.ts`) — healthy passes included,
so the journal doubles as the pass's heartbeat — carrying the summed
per-repo tallies (groups/attempted/ok/failed plus the dedup, cap,
queueing, recurring-flake and verdict tallies) and the pass's own
signals: `repo-pass-error` (one or more repos' whole maintenance threw
into `passError`), `repo-errors` (analyzer reports carrying `errors[]`
degraded-evidence markers on repos whose pass completed — a throwing
repo's `errors[]` also holds its passError message, so it stays the
repo-pass-error cell), `repo-degraded-reads` (completed repos whose
analyzer `degradedReads` tallies — unreadable runs lists, job logs,
the master ref, unparsed failure logs — came back nonzero),
`repo-master-unproven` (completed repos whose `masterKnown` recorded
0 — master evidence could not prove the tip's checks) and
`repo-prs-unverified` (completed repos whose every freshness verdict
read `unknown` — no PR check evidence reached the grouping, the
dark-sensor signature a renamed or disabled workflow leaves), plus
`pass-error` (the pass threw before
reporting, journaled by `appendCiRerunPassError`); `ci-rerun-pass-backlog.ts` folds recurring
ones — three adverse rows across two UTC days, the signal still seen
inside the last day, no clean pass since — into `improve discover`.
There is no stall item: the job launches only while off-tick
maintenance is enabled with `ciRerun.repos` configured and the
interval elapsed, so silence is a designed absence. `model-race` reports a `ModelRaceSyncResult` `reason` rather than a
`state`: a `raced` pass settles ok, the pre-spend gate reasons
(`disabled`, `aborted`, `daily-cap`, `min-interval`, `no-candidates`,
`no-judge`, `engine-unavailable:*`) settle `skipped`, and
`journal-incomplete`/`race-error` — plus any reason a future revision
adds — settle `degraded`, so a wedged racing journal or a throwing race
runner cannot record `ok` forever. Before this mapping the
result was discarded and every pass recorded `ok`, so a persistently
failing evidence pipeline looked healthy; recurring `degraded` runs are
what the tick-health backlog feed counts into work. Every completed
pass also journals one bounded `{v:1, at, state, signals[], detail}`
row to `metrics/improve-model-race.jsonl` under the runs dir
(`src/core/improve/model-race-pass-journal.ts`) — healthy and
designed-absence passes included, so the journal doubles as the
pass's heartbeat — carrying the sync's own `reason` plus the race
tallies when one ran; a pass that throws before reporting journals a
`pass-error` row instead. The starving gate reasons (`no-judge`,
`engine-unavailable:*`, `journal-incomplete`, `no-candidates`,
`race-error`) signal on their rows, and
`model-race-pass-backlog.ts` folds recurring ones — three adverse
rows across two UTC days, the signal still seen inside the last day,
no clean pass since — into `improve discover`, so a sampler starving
on an unresolvable judge or a wedged racing journal stops looking
identical to a healthy quiet window. There is no stall item: the job
launches only while `foundry.modelRacing.enabled` is set on the
cadence, so silence is a designed absence.

`reflection` reports through `runReflectionCycle`'s result object rather
than a `state` string, and likewise never throws — each stage's failure
rides the result instead. The job settles degraded when the report
snapshot write was refused (`reportPath` null under `selfImprove`), when
the playbook distillation pass never completed (`didPersist` false), when
fewer playbooks persisted to the genome hub than were distilled, or when
the tuning/hypothesis derivation threw (`tuning` absent); an aborted pass
settles `skipped`. Discarding the result used to record every cycle `ok`,
so a dead learn-write-back pipeline looked healthy on the ledger. Every
completed armed pass now also journals one bounded row to
`metrics/improve-reflection.jsonl`
(`src/core/improve/reflection-pass-journal.ts`) — healthy passes included,
so the journal doubles as the pass's heartbeat — carrying the report's
swarms/done/failed/success-rate/cost tallies, the distilled-vs-persisted
playbook counts, the tuning suggestion/hypothesis counts and per-stage
signals (`report-not-persisted`, `playbook-distill-failed`,
`playbook-persist-partial`, `tuning-failed`, `empty-report`; stage
tallies a failed stage discarded stay unreported, never zeroed);
`reflection-pass-backlog.ts` folds recurring ones — three adverse rows
across two UTC days, the signal still seen inside the last day, no clean
pass since — into `improve discover`, complementing
`reflection-report-backlog.ts` (which reads the persisted snapshots a
failed-before-persist cycle never produces). There is no stall item:
the job launches only while `foundry.selfImprove` is armed on the
cadence, so silence is a designed absence.

The on-tick maintenance wrappers — `auto-merge`, `self-heal`, `invent` and
`backlog-refresh` — settle a thrown callee the same way. Each catch still
logs its `console.warn` line and settles its stage observation `failed`,
then rethrows so `runTickPhase` records the phase `degraded` rather than
`ok`. Every call site runs inside `runPhase`, so the tick itself still
continues and the caller sees exactly what the old swallow returned — a
`null` merge result, an empty backlog, no post-heal refill — but the phase
ledger now carries the failure for the tick-health backlog to fold into
work. This matters for `runAutoMergePass` in particular: its "never
throws" contract does not cover the unguarded dynamic
`standing-merge-pass` import, so a module-load or standing-pass failure
used to record `ok` on every tick it hit.

Resident non-dry-run ticks keep self-heal and ancillary maintenance in-tick.
Self-heal holds the outward mutation fence while verifying repositories, and
its post-heal backlog refresh runs before selection. Ancillary's regression
sentinel also holds that fence across verification and any bisect/revert.
Reflection is a separate single-flight off-tick job in resident ticks; it
writes only learning reports and append-only genome entries and does not take
the outward mutation fence. On the same self-improvement cadence a
`reward-sync` off-tick job folds the jobs-ledger tail into the append-only
reward-signal ledger (`src/core/metrics/reward-feed.ts`), discounting merges
the standing revert set proves did not hold. The fold reads the first
`MERGED` or `CLOSED` verdict across `phase`, `state`, `outcome`, `status`,
`result` and `conclusion`. A `merged` or `closed` event supplies the verdict
when those fields contain only blanks, missing values or `unknown`.
A standing revert requires
an exclusive job claim on the merge's PR. The claim check uses the lowercase
`owner/repo#n` key, so repository case and a trailing slash do not distinguish
claims. Future-dated claims can contest attribution once their receipt time
is reached. A standalone revert can contest a claim once both its receipt
time and effective revert time are reached. A merge or close receipt can
still establish a claim while its revert metadata is future-dated. Undated
claims can still make attribution ambiguous.
Ledger revert receipts with a PR link apply only to that PR, including links
under `html_url`. An unparseable link supplies no revert evidence. A receipt
without a PR link can still supply job-wide revert evidence.
The fold takes the lane and dispatch
time from the latest dispatch at or before the outcome, using GitHub's
merge timestamp when available for a held merge. A closed-unmerged PR uses
`closedAt` or `closed_at` to select the dispatch and bound CI timing. If
neither field has a parseable time, the fold uses the receipt timestamp.
Merge or close receipts tied on both resolution time and receipt time
retain all their PR claims. Conflicting claims withhold PR-specific revert
attribution and CI timing, and conflicting repositories leave the reward's
repository unknown. Replaying one of the tied receipts cannot break the tie.
Closures dated after the observation time are ignored. The fold skips jobs
without an eligible dispatch and jobs with an undated dispatch receipt, which
could supersede a dated one. The job is best-effort, never throws, and writes only
under `~/.ashlr/metrics`. A `pr-telemetry-sync`
off-tick job on the same cadence folds the same tail into the telemetry
journal's `pr.opened`/`pr.merged`/`pr.reverted` rows
(`src/core/metrics/pr-lifecycle.ts`) — the PR-lifecycle kinds the scoring,
quality and capture feeds read but no producer ever wrote. A merge emits
only on an authoritative MERGED verdict whose pull request is claimed by
exactly one job; a merge the ledger's revert receipts or the standing
revert set proves did not hold still records its merge row plus a
`pr.reverted` row, and `deployedToProduction` is set only because the
fleet's merge machinery lands on the default branch. A publish/open
receipt — a named `publish`/`published` event or a `PUBLISHED`/`OPEN`
phase on a pull-URL row that is not a resolution — emits a `pr.opened`
row under the same unambiguous-claim rule, the earliest stamp per claimed
PR, so an opened PR counts as funnel-top evidence even when its merge
verdict sits outside the tail or never lands. First-write-wins
dedup on `(kind, session, repo#n)` keeps appends idempotent, an
unreadable telemetry journal fails closed rather than risk double-counting,
and the job is best-effort, never throws, writing only under
`~/.ashlr/metrics`. A `session-telemetry-sync`
off-tick job on the same cadence folds the same tail into the telemetry
journal's run-lifecycle rows (`src/core/metrics/session-lifecycle.ts`):
each recorded `launch` becomes a `session.started` row, each `finish`
a `session.ended` row carrying the finish's own outcome verdict
(success/failure/abandoned — launch timeouts and verdict-less empty
finishes are `abandoned`, never guessed) and wall time (`wall_s`, else
the launch-to-finish stamp delta; no honest wall time means no ended
row), each `launch_failed` — the dispatcher's classified dead-launch
verdict — a `session.ended` row with outcome `abandoned` and the
launch-to-failure stamp delta as its wall (`launch_terminal` stays
unfolded: it also fires on deferrals, skips and spawn failures, queue
machinery rather than session deaths), and a `usage` row only when the
finish recorded an honest token measure (the input/output split, or a
total-only reading). Every emitted
row also carries `taskType` when the job's newest work-market
`route_decision` receipt recorded a `work_class`. Batch session wrappers
and node-pool rows never session; first-write-wins dedup on
`(kind, sessionId, ts)` and the
same fail-closed unreadable-journal rule apply, and the job is
best-effort, never throws, writing only under `~/.ashlr/metrics`. An
`outside-pr-telemetry-sync`
off-tick job on the same cadence folds the outside-PR outcome journal
the cloud scheduler's hourly sync writes
(`<runs>/metrics/outside-pr-outcomes.jsonl`,
`src/core/metrics/outside-pr-lifecycle.ts`) into the same telemetry
PR-lifecycle kinds — the community-merge half of the outcome channel
the jobs-ledger fold cannot see. Each journaled merged outside PR emits
a `pr.merged` row under the pseudo-session `outside-pr:<repo>#<n>`
carrying the recorded agent attribution ('unknown' when none matched)
and, when the journal's declared "Agent used:" line recorded a
consistent model label, that declared model — author-declared evidence,
never a gh-verified claim — gh's merge stamp, the recorded diff
size and `deployedToProduction` under the same fleet-repo convention
pr-telemetry-sync applies; a newest verdict of 'yes' adds a
`pr.reverted` row stamped at the journal's record time, while 'no' and
'unknown' emit none. gh's recorded `createdAt` is the open stamp on both
row kinds — an outcome row whose `createdAt` parses at or before
`mergedAt` and a closed-without-merge row whose `createdAt` parses at or
before `closedAt` each emit a `pr.opened` row under the same
pseudo-session, so an opened PR that never converted is funnel-top
evidence the merge-only rows cannot show. First-write-wins dedup on
`(kind, session, repo#n)`, the same fail-closed unreadable-journal rule
and the same bounded best-effort posture apply, and the job writes only
under `~/.ashlr/metrics`. A `pr-rating-sync`
off-tick job on the same cadence folds unjudged `pr.merged` telemetry rows
into sampled `pr.rated` rows (`src/core/metrics/pr-rating-sync.ts` calling
the `metrics/pr-rating.ts` producer) — the async sampled grading
`docs/architecture/metrics.md` describes, previously reachable only through
the caller-driven rating verb. Each run fetches at most five
candidate title/bodies via `gh pr view`, grades them through
`localModelRater` over the model router under the same deterministic
`sampled()` gate the verb uses, and appends `pr.rated` rows; PRs already
carrying an llm-judge rating are skipped inside the producer, so every
merge is rated once. gh misses, rater failures and writer refusals are
counted by the producer, never fabricated. The producer module is resolved
lazily: were it absent the job would settle `skipped` rather than failing,
and a producer error settles `degraded` — both visible in the off-tick
history, never a tick outcome. Every completed pass also journals one bounded row
to `metrics/improve-pr-rating-sync.jsonl` like the sibling producers —
a missing producer module, a dead events-journal dedup read, recurring gh
fetch failures or rater/write-boundary drops used to look identical to a
healthy pass over a quiet window because the sync's whole verdict was
dropped except for the ok/error bit. It is best-effort, never throws, and
writes only under `~/.ashlr/metrics`. A
`tool-telemetry-sync`
off-tick job on the same cadence folds the Verse session event logs
(`~/.ashlr/verse/sessions/<id>.events.jsonl` tails and their whole-turn
`.events.archive.jsonl` archives,
`src/core/metrics/tool-lifecycle.ts`) into `tool.called` telemetry rows —
the per-tool verdict channel the tool-called backlog feed reads but
nothing wrote. Only paired `tool-use`/`tool-result` calls emit, with the
session record's engine as `agent` ('unknown' when the record cannot be
read); arguments and outputs never leave the log. First-write-wins dedup
on the emitted content, the same fail-closed unreadable-journal rule and
the same bounded best-effort posture apply, and the job writes only under
`~/.ashlr/metrics`. A
`skill-nudge`
off-tick job on the same cadence folds the same tail into candidate shadow
skill cards (`src/core/fleet/skill-nudge.ts`), discounting merges the
standing revert set proves did not hold; it writes only candidate
records under `~/.ashlr/skills`. Every completed pass also journals one
bounded row to `metrics/improve-skill-nudge.jsonl`
(`src/core/improve/skill-nudge-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the fold's per-ledger read states (`metrics/jobs.jsonl`, the runs-root
`dispatch-events.log`, `queue/job-stops.jsonl` and
`queue/stuck-jobs.jsonl`, whose missing/unreadable/not-file answers used
to collapse into the same null a healthy empty one gave) and tallies; a
dark evidence pipeline (a missing or unreadable ledger, an empty fold
over readable ones, a reported failure) now leaves recurring adverse
rows that `skill-nudge-pass-backlog.ts` folds into `improve discover`
instead of looking identical to a healthy quiet window. There is no
stall item: the job launches only while self-improvement is armed on the
cadence, so silence is a designed absence. An `empty-tag-sync` off-tick
job on the
same cadence folds the tail's windowed worker empty finishes into
`metrics/empty-tags.jsonl` and the matching dupcheck outcome rows
(`src/core/fleet/empty-tag-sync.ts`) — the records `phm jobs empty
--record` appends by hand, now automatic; it is best-effort, never throws,
and writes only under the runs dir. Precheck skips stay out of both
the log-classification budget and the dupcheck outcome feed.
A `model-cap-sync` off-tick job on the same cadence folds the same tail's
current-attempt finishes into `metrics/model-caps.json`
(`src/core/fleet/model-cap-sync.ts`) — the per-model usage-cap marks
`phm pools` lists and `pickModel` falls back on, which had readers but no
producer while the finish-time recording call lived in pinned dispatcher
code. Each candidate's `<job>.log` tail feeds `capFromLog` for
model-specific limit marks stamped with the finish row's own time; an
explicit non-empty finish clears marks for the model its `.base.meta`
`SUBLANE`/`MODEL` lines (or the launch row's `sublane`/`model` when meta is
gone) prove ran, in finish order so a later success ends only older marks.
It is best-effort, never throws, writes only under the runs dir, and skips
the pass entirely when the caps ledger is unreadable rather than risking
dropped marks. Both `empty-tag-sync` and `model-cap-sync` journal every
completed pass to `metrics/improve-<job>.jsonl` under the runs dir
(`src/core/improve/fleet-evidence-pass-journal.ts`) — healthy passes
included, so each journal doubles as its pass's heartbeat — carrying
the jobs ledger's read state, the secondary ledger's read state
(`tagsState` for empty-tags.jsonl, `capsState` for model-caps.json) and
the fold/write tallies, plus a `pass-error` row for a pass that reported
or threw a failure (`EmptyTagSyncResult`/`ModelCapSyncResult` now carry
the bounded error text). Both syncs gate their WHOLE pass on that
secondary ledger — an unreadable or non-file empty-tags.jsonl stops all
tag and dupcheck-outcome recording rather than risk duplicate evidence,
and an unreadable model-caps.json stops all cap refresh rather than risk
dropping live marks — while the result's state stays 'read' and the
phase records ok, so a dark evidence pipeline now leaves recurring
adverse rows (`pass-error`, `src-jobs-<state>`, `src-tags-<state>`,
`src-caps-<state>`; 'missing' on either secondary ledger is a designed
first-run absence and emits no signal) that
`fleet-evidence-pass-backlog.ts` folds into `improve discover` — three
adverse rows across two UTC days, still seen inside the last day, no
clean pass from the same sync since — instead of looking identical to a
healthy pass over a quiet window. There is no stall item: both jobs
launch only while self-improvement is armed on the cadence, so silence
is a designed absence.
A `visit-sync` off-tick job on the
same cadence folds the same jobs-ledger tail plus the live READY rows of
`queue/router-queue.md` into the queue visit journal
(`src/core/queue/visit-sync.ts`) — the records `phm queue visits-sync
--apply` appends by hand, now automatic, so `phm queue stats` and
`/api/queue/stats` stay fed; it is best-effort, never throws, dedups
against the journal and skips the append when the journal is unreadable.
Every completed pass also journals one bounded row to
`metrics/improve-visit-sync.jsonl`
(`src/core/improve/visit-sync-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying the
jobs ledger's read state (the result's own `state`), the live queue
file's, the visit journal's dedup read state and the merge-events
tail's, plus the fold and append tallies; a dark evidence pipeline (a
missing or unreadable jobs ledger, a degraded `router-queue.md`, a
visit-journal dedup read that skips the whole append while the phase
records ok, a degraded merge-events tail, invalid derived visits) or a
reported failure now leaves recurring adverse rows
(`pass-error`, `src-jobs-<state>`, `src-queue-<state>`,
`src-journal-unreadable`, `src-mergeevents-<state>`, `invalid-rows`)
that `visit-sync-pass-backlog.ts` folds into `improve discover` —
three adverse rows across two UTC days, still seen inside the last day,
no clean pass since — instead of looking identical to a healthy pass
over a quiet window. Designed absences emit no signal: a missing queue
file or merge-events ledger on an install that never produced them, a
truncated tail, and dedup tallies. There is no stall item: the job
launches only while self-improvement is armed on the cadence, so
silence is a designed absence.
A `telemetry-sync` off-tick job on the
same cadence folds the same jobs-ledger tail into the agent-quality
telemetry journal (`src/core/metrics/telemetry-feed.ts`) — the
`session.started`/`usage`/`session.ended`/`pr.merged`/`pr.reverted` rows
`scoring.ts`, `phm metrics recommend` and the telemetry-quality backlog
read but nothing wrote. Emission is first-write-wins per job and event
signature, deduplicated by markers in `metrics/telemetry-feed.jsonl`
(the rollup sums usage events, so a replayed pass must never re-emit);
a changed terminal verdict emits a corrective `session.ended` row.
Jobs without dispatch evidence or still awaiting a merge verdict emit
nothing, unrecorded fields stay absent, and `deployedToProduction` is
never claimed; it is best-effort, never throws, and writes only under
`~/.ashlr/metrics`.
The six outcome-evidence producers — `reward-sync`,
`pr-telemetry-sync`, `session-telemetry-sync`,
`outside-pr-telemetry-sync`, `tool-telemetry-sync` and `pr-rating-sync` —
journal every
completed pass the same way: one bounded `{v:1, at, state, signals[],
detail}` row per pass to `metrics/improve-<job>.jsonl` under the runs
dir (`src/core/improve/metrics-producer-pass-journal.ts`), healthy
passes included so each journal doubles as its pass's heartbeat, plus a
`pass-error` row for a pass that threw before reporting. The row
carries the sync's own verdict the tick wrapper used to drop — the
jobs ledger's read state, degraded join sources (api-spend,
work-market), the Verse sessions dir's read state,
`telemetry-unreadable` dedup failures, `invalid` recordEvent refusals
at the write boundary, reward-writer `conflicts`, outside-journal
`ignored` rows and, for `pr-rating-sync`, the producer's own tallies —
merged/alreadyRated/sampled/fetched/rated beside its `fetchFailed` gh
misses and `dropped` rater/write-boundary refusals — classified once
into bounded
signals (`pass-error`, `src-<name>-<state>`, `invalid-rows`,
`conflicts-rows`, `ignored-rows`, `producer-missing`, `dropped-rows`,
`fetch-failed`). Designed absences emit no signal: a
missing join ledger, a missing outside-PR journal on an install that
never synced one, a missing Verse sessions dir on an install that never
ran a session, dedup tallies and truncated tails. For `pr-rating-sync`
the producer's `journal-unreadable` journals as `telemetry-unreadable`
→ `pass-error` (the events journal read-back failed so `alreadyRated`
dedup cannot run), `producer-missing` is adverse now that
`metrics/pr-rating.ts` ships (a lazy-import miss is build/install
damage), and a quiet pass over a fleet with no unjudged `pr.merged`
rows stays a clean `ok` heartbeat. Recurring adverse
signals fold into `improve discover` through
`metrics-producer-pass-backlog.ts` — three adverse rows across two UTC
days, still seen inside the last day, no clean pass from the same
producer since — so a dark evidence pipeline or a producer dropping
every candidate at the write boundary stops looking identical to a
healthy pass over a quiet window. There is no stall item: the jobs
launch only while self-improvement is armed on the cadence, so silence
is a designed absence.
Every completed pass also journals one bounded row to
`metrics/improve-telemetry-sync.jsonl`
(`src/core/improve/telemetry-sync-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the jobs-ledger read state, the fold and emission tallies and the
recordEvent refusal count the result now reports; a dark evidence
pipeline (a missing or unreadable jobs ledger, a marker journal over
its read cap), write-boundary refusals or a pass capped with planned
events still deferred now leaves recurring adverse rows that
`telemetry-sync-pass-backlog.ts` folds into `improve discover`
instead of looking identical to a healthy quiet window — state:'ok'
either way, and before the journal the refusal count was not even
reported. There is no stall item: the job launches only while
self-improvement is armed on the cadence, so silence is a designed
absence.
A `swapout-sync` off-tick job runs on every resident tick — outside the
`selfImprove` cadence, since it is host evidence rather than queue work —
and folds the bridge's latest `memstat.json` sample into
`metrics/swapout-rate.jsonl` (`src/core/fleet/swapout-sync.ts`), the tuning
ledger `lane-autopilot.ts`'s MEMORY_GUARD constants name but nothing wrote.
Sample time is the sample's own timestamp, dedup by `sampled_at` keeps
appends at the bridge's cadence, and an unreadable ledger blocks the
append rather than risking a duplicate row; it is best-effort, never
throws, and writes only under the runs dir. `phm fleet vitals` reads the
ledger back into its `swapout_rate` evidence so the distribution the
thresholds should be tuned against is visible; with the lane-autopilot
thresholds injected, each `memoryGuard` share reports how often a
MEMORY_GUARD condition would have fired across the samples carrying that
field — the calibration denominator the constants' tune-from-the-ledger
note asks for, advisory only and never a routing input; unknown stays
unknown. Every completed pass also journals one bounded row to
`metrics/improve-swapout-sync.jsonl`
(`src/core/improve/swapout-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat (this job
launches on every resident tick, so the row cadence is the tick
cadence, not the self-improvement cadence the sibling pass journals
keep) — carrying the pass's state, the memstat and dedup-ledger
read states and the sampledAt/appended/duplicate tallies, plus a
`pass-error` row for a pass that reported or threw a failure; a
reported `error` now carries the sync's bounded failure text where
the result previously discarded it. A dark evidence pipeline (a
missing or degraded memstat producer file, a parsed document with no
usable measurement, an unreadable dedup ledger refusing every
append, a sample timestamp stalled past a day while passes keep
recording ok on the same deduped sample, a reported failure) now
leaves recurring adverse rows (`pass-error`, `src-memstat-<state>`,
`memstat-no-measurement`, `src-ledger-<state>`, `ledger-blocked`,
`sample-stale`; a missing first-run ledger, a truncated tail and an
already-recorded duplicate emit no signal) that
`swapout-pass-backlog.ts` folds into `improve discover` — three
adverse rows across two UTC days, still seen inside the last day, no
clean pass since. There is no stall item: the job launches on every
resident tick while off-tick maintenance is enabled, so silence is a
designed absence.
A `runs-history-sample` off-tick job on the same `selfImprove` cadence
offers `sampleIfDue` (`src/core/fleet/runs-history.ts`), which appends one
counts-only `RunsSample` — per-lane running/target/queued/held plus worker,
leader and paused readings — to `~/.ashlr/fleet/runs-history.jsonl`, the
journal the runs-history API window, the stall-window projection, the
console capacity panes and the runs-history improvement-backlog feed
read. Before this job the ONLY writer trigger was a read of
`GET /api/verse/runs-history`, so journal freshness depended on someone
viewing the console and every consumer went dark together; now the
resident daemon keeps the series fed whether or not the console is open.
The sampler self-throttles to one sample per minute against the persisted
journal (not in-process state), so it is safe beside the route's own
demand-driven calls and never backfills — gaps still mean neither driver
was active, and the stall-window projection's 150-second continuity rule
still limits stall evidence to densely sampled stretches. It is
best-effort and single-flight; an append failure degrades the phase
record rather than the tick. Every completed pass also journals one
bounded row to `metrics/improve-runs-history-sample.jsonl`
(`src/core/improve/runs-history-sample-pass-journal.ts`) — sampled AND
designed-absence ('not due', inside the sampler's own 60-second
throttle) rows included, so the journal doubles as the pass's
heartbeat — carrying the appended sample's recorded tallies (lane
count, paused, workers, leaders) plus the three source states the
job captures through `collectRunsSample`'s own injection seams:
`dirState`/`statusSource` from `readFleetRunsDirState` (the
`queue/status.json` source behind the sample's lanes and paused
fields) and `workersState` from `listLiveWorkers` (the `/bin/ps`
process-table read behind workers/leaders). That capture exists
because the sample collapses degraded sources into nullable fields:
a runs-dir read that throws, a degraded `status.json` and an
unavailable process-table read all still append and still return
true, so `lanes:[]` `paused:null` `workers:null` filled the journal
while every consumer read an empty fleet and the phase recorded ok.
A dark evidence pipeline now leaves recurring adverse rows
(`pass-error`, `src-dir-unreported`, `src-status-missing`,
`src-status-degraded`, `src-status-unreported`,
`src-workers-unavailable`, `src-workers-unreported`; a missing runs
dir is a designed first-run absence that suppresses the status
cells, and 'not due' passes carry no source tallies) that
`runs-history-sample-pass-backlog.ts` folds into `improve discover` —
three adverse rows across two UTC days, still seen inside the last
day, no clean pass from the same sampler since — instead of looking
identical to a healthy pass over a quiet window. There is no stall
item: the job launches only while self-improvement is armed on the
cadence, so silence is a designed absence.
A `ci-boundary-sync` off-tick job on the same `selfImprove` cadence
polls each published fleet job's pull request via
`gh pr view --json statusCheckRollup` and appends the check suite's real
`startedAt`/`completedAt` envelope into `metrics/jobs.jsonl` as
`ci_start`/`ci_complete` rows (`src/core/fleet/ci-boundary-sync.ts`) —
the boundary dialect job-latency's check_wait/ci/merge phases,
visit-sync's pr-ci and merge-queue stations and reward-feed's ciWallMs
already read but nothing produced. Stamp time is the check's own
timestamp, never the sync clock; dedup is the `metrics/ci-boundaries.json`
state file plus the ledger tail, first stamp wins per job even when the
PR head moves, gh reads per pass and per-job misses are capped, and an
unreadable jobs ledger blocks every append. It is best-effort, never
throws, and writes only under the runs dir. Every completed pass also
journals one bounded row to `metrics/improve-ci-boundary-sync.jsonl`
(`src/core/improve/ci-boundary-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the jobs-ledger tail read state, the dedup state file's read state and
the pass's gh/stamp/settle/pending/malformed tallies; a dark evidence
pipeline (a ledger the pass cannot read — blocking every append — or
one missing under an armed fleet, a degraded dedup state file, gh
reads failing wholesale or saturating the per-pass budget with work
still pending, malformed ledger lines, a reported failure) now leaves
recurring adverse rows (`pass-error`, `src-ledger-<state>`,
`ledger-blocked`, `src-statefile-<state>`, `gh-all-failed`,
`gh-cap-saturated`, `ledger-malformed`; 'missing' on the dedup state
file is a designed first-run absence and emits no signal) that
`ci-boundary-pass-backlog.ts` folds into `improve discover` — three
adverse rows across two UTC days, still seen inside the last day, no
clean pass since — instead of looking identical to a healthy pass over
a quiet fleet. There is no stall item: the job launches only while
self-improvement is armed on the cadence, so silence is a designed
absence.
A `judge-playbook-sync` off-tick job on the same `selfImprove` cadence —
launched only while `foundry.acePlaybook` is enabled — folds the
judge-trace ledger's qualified verdict/outcome record into `judge`
playbook lessons (`src/core/fleet/judge-playbook-sync.ts`), the producer
the manager's JUDGE_SYSTEM playbook render had been missing. Only a
healthy, complete trace read produces lessons; recurring evidence bars
(same adverse-count and distinct-day minimums the judge backlog feed
applies) gate each lesson, `addDelta`'s near-duplicate dedupe bumps hits
on re-derived lessons, and the same pass runs the only `curate('judge')`
call. It is best-effort, never throws, and writes only under the user's
`~/.ashlr/vision` playbook store. Every completed pass also journals one
bounded row to `metrics/improve-judge-playbook-sync.jsonl`
(`src/core/improve/judge-playbook-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying the
pass state and, on a `read`, the trace/engine/resolved/lesson tallies; a
reported `error` now carries the sync's bounded failure text where the
catch previously discarded it. A dark evidence pipeline (an
untrustworthy bounded trace read that writes no lessons and leaves
judge-backlog reading the same degraded source as empty, a reported or
thrown failure) now leaves recurring adverse rows (`pass-error`,
`src-traces-degraded`; `disabled` and `missing` are designed absences —
the acePlaybook gate closing mid-tick and a fleet that has never recorded
a judge verdict — and emit no signal) that
`judge-playbook-pass-backlog.ts` folds into `improve discover` — three
adverse rows across two UTC days, still seen inside the last day, no
clean pass since — instead of looking identical to a healthy pass over a
quiet judge window. There is no stall item: the job launches only while
self-improvement is armed and acePlaybook is enabled on the cadence, so
silence is a designed absence.
A `scorecard-snapshot` off-tick job on the same `selfImprove` cadence
calls `snapshotScorecardIfDue`
(`src/core/fleet/scorecard.ts`), which appends the daily '7d' and '30d'
fleet scorecard snapshots to `~/.ashlr/scorecard-history/<YYYY-MM>.jsonl`
— the journal `readScorecardTrend`, the Growth charts, the fleet-history
API and the scorecard trend/history/source backlog feeds all read. Until
now the Verse fleet-history service was the journal's only caller, so
freshness depended on someone viewing the console; the daemon cadence
makes it independent. The snapshot self-throttles to one append per 24h
against the persisted journal, so most launches are a bounded history
read; it is best-effort, never throws, and writes only under
`~/.ashlr`. The sync reports why a pass ended — `wrote`, `fresh` (both
windows already inside the interval), `unsupported` (win32 withholds
persistence), `append-failed` (a due append returned false, with the
failed window(s)) or `error` — and the job settles it like the sibling
syncs: `wrote` records ok, `fresh`/`unsupported` record skipped, and a
refused or thrown pass records degraded with the state as `lastError`,
so a dead persistence path no longer reads as a healthy `ok`. Every
completed pass also journals one bounded `{v:1, at, state, signals[],
detail}` row to `metrics/improve-scorecard-snapshot.jsonl`
(`src/core/improve/scorecard-snapshot-pass-journal.ts`) — healthy
passes included, so the journal doubles as the pass's heartbeat —
carrying the pass's own state word and, on `append-failed`, the failed
window list; a refused append lands an `append-failed` signal row and
a pass that reported or threw an error lands `pass-error`, so a dead
persistence path stops looking identical to a healthy throttle check.
The journal sits on the pass-journal cadence feed's watch list, so a
producer that stops being recorded surfaces as a staleness item; the
scorecard-history backlog feeds keep owning the frozen-journal
consequence fold — which cannot distinguish a refused append from a
pass that never ran — while `scorecard-snapshot-pass-backlog.ts` folds
the journal's recurring adverse signals (`pass-error`,
`append-failed`) into `improve discover` — three adverse rows across
two UTC days, still seen inside the last day, no clean pass since.
An `eval-prs-export` off-tick job refreshes
`<runs>/metrics/eval-prs.json` — the gh-shaped merged-PR export
dispatchd's eval-report probe feeds `phm fleet eval-report --prs` and,
through it, the fleet controller's post-merge quality weights — on a
wall-clock interval (default 10 min, `evalPrsExport.intervalMinutes`,
inside dispatchd's 900 s freshness bound; `evalPrsExport.enabled: false`
opts out). One bounded `gh pr list --state merged` read per discovered
fleet repo with the light scalar field set — the heavy
`files`/`statusCheckRollup`/`commits` fields exceed GitHub's GraphQL
node budget at fleet merge volume, so commit-subject and check evidence
stay honestly absent while `stable` durability, gh-revert title refs,
mergeCommit joins and the recorded author login resolve
(`src/core/fleet/eval-prs-export.ts`). The
write is atomic under `metrics/`. A failed, incomplete, over-cap, or
cancelled pass leaves the previous complete export in place.
`phm fleet eval-prs-export` runs the same producer by hand
(dry-run default, `--apply` writes).
Every completed pass also journals one bounded row to
`metrics/improve-eval-prs-export.jsonl`
(`src/core/improve/eval-prs-export-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the report's state, apply flag, per-repo read tally and
rows/fetchedRows/droppedRows/bytes tallies; a pass that reported or
threw an error journals a `pass-error` row, and a degraded report
carries `export-degraded` while a zero-row export over clean reads
carries `empty-export`
(`src/core/improve/eval-prs-export-pass-backlog.ts` folds the
recurring adverse signals into `improve discover`). Before the
journal the tick wrapper kept only the ok/degraded/skipped verdict,
so a dark export lane looked identical to a healthy pass over a quiet
window. There is no stall item: the job launches on its own
wall-clock interval while off-tick maintenance is enabled, so
silence is a designed absence.
A `learn-propose` off-tick job on the same `selfImprove` cadence runs the
`phm learn propose` dry-run fold — the last 7 days of `metrics/jobs.jsonl`,
the dispatch event log, the reaper's termination journals, the merge
pipeline's `metrics/red-master.jsonl` culprit set, the cross-review
ledger's recorded reject verdicts, the merge-events ledger's recorded
check failures and standing queue-blocker stages and the standing revert
sets (`improve/reverted.ts`
`revertedPrKeys`: outcome ledger, cloud tasks, the revert-outcomes scan
ledger, post-merge observations and the authority ledger's
revert:landed evidence) clustered by
engine / tier / failure theme —
and records the surviving bounded harness patch hypotheses as OPEN in the
harness registry (`src/core/learn/propose-sync.ts`), the same DATA-only
write the reflection cycle's tuning derivation uses. Hypothesis ids are
content-stable (`loop-<digest>` over cluster key and patch), so a cadence
re-deriving the same evidence is refused 'already recorded' rather than
accumulating daily duplicates; no experiment is started, nothing is
adopted, and cluster scoring runs without lane health — each engine's
score weights by its in-window failure share instead of raw counts
(`laneHealthKnown: false`). It is best-effort, never throws, and
writes only the harness store when the state actually changed.
Every completed pass also journals one bounded row to
`metrics/improve-learn-propose.jsonl`
(`src/core/improve/learn-propose-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the fold's per-source ledger read states and tallies; a dark
evidence pipeline (a missing or unreadable ledger, an empty fold
over readable ones, a reported failure) now leaves recurring
adverse rows that `learn-propose-pass-backlog.ts` folds into
`improve discover` instead of looking identical to a healthy empty
window. There is no stall item: the job launches only while
self-improvement is armed on the cadence, so silence is a designed
absence.
A `hypothesis-promote` off-tick job on the same `selfImprove` cadence is
the OPEN pool's road to the experiment queue
(`src/core/learn/experiments.ts` `promoteOpenHypotheses`): Leader memos
auto-promote only their own `hyp-*` hypotheses, so `loop-*`, `tuning-*`
and insight hypotheses recorded by the producers above had no automated
promotion path. The pass walks the OPEN pool oldest-first and calls
`startExperiment` as `daemon` for at most 3 exercisable hypotheses per
pass, and only while fewer than 4 experiments are queued or running —
queue-only, never adopts, never spends; the idle/overnight runner and
the adoption gate are unchanged. Unexercisable patches, configs already
queued or running, and configs already measured to a verdict on the
held-out task set are counted in their own buckets and stay OPEN (a
cancelled or failed run stays re-queueable); `startExperiment` refusals
are recorded verbatim. It is best-effort, never throws, and writes only
through `startExperiment`'s own store mutation.
A `judge-lessons` off-tick job on the same `selfImprove` cadence —
launched only when `foundry.acePlaybook` is on, the flag that gates the
judge playbook's render — folds the judge-trace store's qualified
verdict→outcome pairs into ACE judge lessons
(`src/core/vision/judge-lessons.ts`): a verdict class that keeps landing
on its surprising outcome (a `ship` later reverted/rejected, a `noise` or
`harmful` that merged anyway) earns one stable `addDelta('judge', ...)`
lesson the manager's JUDGE_SYSTEM then renders, closing the
judge-starved producer gap. Only systematic patterns clear the sample
and share bars; unqualified or in-flight outcomes never fold, a missing
or degraded trace source withholds every lesson, and stable lesson text
lets addDelta's dedupe reinforce a recurring pattern through hits. It is
best-effort, never throws, and writes only the playbook journal.
An `experiment-stamp` off-tick job on the same `selfImprove` cadence is
the queue/dispatch writer `src/core/improve/activation.ts` names as the
remaining consumer (`src/core/improve/experiment-stamp.ts`): for every
`improve.experiment.v1` record the digest-chained journal verifies in
live exposure (canary or expanded — the only states that may carry
`candidatePermille`) whose kind has a per-job dispatch surface —
`experiments.ts` `EXPERIMENT_PER_JOB_KINDS`, today routing and prompt; a
skill or loop policy is not a property of one dispatched job, so both
arms would run identical behavior and the fold would tally task-mix
noise — it resolves each queued task's arm through
`experimentArmForTask` and stamps the `ab=<id> arm=<candidate|control>`
labels into the job's `router-queue.md` attribute envelope, which
dispatchd's metric writer copies onto the jobs.jsonl rows the per-arm
outcome fold tallies into `completedPerArm`. Only READY/CLAIMED lines
with no `ab=`/`arm=` token and no execution-or-terminal jobs-ledger row
are stamped — RUNNING lines, already-dispatched jobs and previously
labeled lines are never touched, and concurrent live experiments share
the single label slot through a deterministic per-job partition that
spans only the per-job kinds. Live exposure on the other kinds stays
journaled but is reported `noSurface` — `phm improve experiment stamp`
prints `noSurface=N` and marks each such experiment `jobSurface:false` —
and `phm improve experiment observe <id>` flags the same boundary so a
zero labeled cohort never reads as a starving channel. The
journal is verified before anything is planned, so corrupt or absent
exposure stamps nothing; queue rewrites go through the dispatcher's
`ready.lock` plus a whole-file before-snapshot check. It is best-effort,
never throws, and writes only `queue/router-queue.md` under the runs
dir; `phm improve experiment stamp [--apply] [--json]` runs the same
pass by hand. Every completed pass also journals one bounded
`{v:1, at, state, signals[], detail}` row to
`metrics/improve-experiment-stamp.jsonl`
(`src/core/improve/experiment-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the chain-verified experiment journal, queue and jobs-ledger read
states plus the live-experiment and stamp-plan tallies; a missing jobs
ledger (the executed-set comes back empty, so stamps can land on
already-dispatched work), an unverifiable experiment journal or a
degraded queue read now leaves adverse rows (`pass-error`,
`src-journal-<state>`, `src-queue-<state>`, `src-jobs-<state>`; a
missing journal or queue stays a designed absence) instead of looking
identical to a healthy pass over a quiet window.
An `experiment-policy-apply` off-tick job on the same `selfImprove`
cadence is the consumer that turns a stamped arm into behavior
(`src/core/improve/experiment-policy-apply.ts`): for every live
`improve.experiment.v1` record of a per-job kind it resolves each
READY/CLAIMED `router-queue.md` line's stamped `ab=`/`arm=` labels
through the sibling `improve.policy-document.v1` store — the candidate
arm's `candidate.policyDigest`, the control arm's `base.policyDigest` —
and appends the document's prompt fragment, delimited and bounded, to
the job's dispatch prompt file (`queue/prompts/<job>.md`, the file
restock generates and dispatchd reads at claim) before launch, so the
two arms run prompts that actually differ and `completedPerArm` measures
a real policy delta instead of task-mix noise. Only the stamp's own
labels allocate overlays (never re-derived), jobs with an
execution-or-terminal jobs-ledger row are skipped exactly like the
stamp pass skips them, a digest with no stored document resolves
`default` and runs the incumbent prompt, and an unreadable store leaves
every resolution `unknown` — nothing applies rather than a guessed
policy. Prompt writes are tmp+rename inside `queue/prompts/` and
idempotent through the overlay's `ab=<id>` marker, so a file restock
regenerates or a pass that races a launch self-heals on the next tick;
`phm improve experiment apply [--apply] [--json]` runs the same pass by
hand. Every completed pass also journals one bounded
`{v:1, at, state, signals[], detail}` row to
`metrics/improve-experiment-policy-apply.jsonl` (same module) —
healthy passes included — carrying the experiment journal, policy-
document store, queue and jobs-ledger read states plus the live-
experiment counts, plan tallies and prompt-file apply tallies; a
missing store while live 'prompt' experiments exist (every arm
resolution goes `unknown`, so no overlay ever applies), an
unverifiable journal or a degraded read now leaves adverse rows
(`pass-error`, `src-journal-<state>`, `src-store-<state>`,
`src-queue-<state>`, `src-jobs-<state>`; a missing store with no live
prompt experiment stays a designed absence) instead of looking
identical to a healthy pass over a quiet window — plus `write-failed`,
which marks a planned overlay's tmp+rename write under
`queue/prompts/` throwing: every source can read clean and the pass
still settles `ok` while the overlay never lands, so
`experiment-backlog.ts` folds the journal's recurring `write-failed`
rows (the feed's three-row/two-day bar, last sighting inside a day,
no signal-free pass since) into an `improve discover` item — the one
apply outcome no source-state signal or current-state cell can name;
the journal's other signals stay owned by tick-health and this feed's
own cells. The stamp pass's journal rows are owned the same way —
`pass-error` by tick-health, `src-journal-*`/`src-queue-*`/`src-jobs-*`
by this feed's journal-health, queue-stamps and live-exposure cells —
so `experiment-backlog.ts` adds only the degraded-source item for it:
a present-but-unreadable `improve-experiment-stamp.jsonl` emits one
`improve discover` item instead of going dark, since the cadence feed
defers exactly that case to a pass-backlog degraded item. Both
experiment pass
journals sit on the pass-journal cadence feed's watch list, so a dark
producer surfaces as a staleness item. `routing`-kind exposure still
stamps and tallies but has no consumer — its arms run identical
policy until a dispatch-side lane decision consumer lands.
and applies the document before launch, so the two arms run behavior
that actually differs and `completedPerArm` measures a real policy
delta instead of task-mix noise. For `prompt` experiments the
document's prompt fragment is appended, delimited and bounded, to the
job's dispatch prompt file (`queue/prompts/<job>.md`, the file restock
generates and dispatchd reads at claim). For `routing` experiments the
document's lane hint is written onto the job's `preferred_lane`
surfaces — the `router-queue.md` envelope attrs (which restock and
dispatchd's `from_envelope` read for spec-less rows) and the
`ready.tsv` spec cell (which `requirements()` reads directly) — so the
work market's `choose()` sees a hint that differs per arm; the lane
value must satisfy the market's `[a-z][a-z0-9-]*` vocabulary and may
not name a local lane (`codex-local`, `omlx` — a local pin would
strand the arm's jobs behind `local_execution_required`) or the `any`
no-preference sentinel. Only the stamp's own labels allocate overlays
(never re-derived), jobs with an execution-or-terminal jobs-ledger row
are skipped exactly like the stamp pass skips them, a digest with no
stored document resolves `default` and runs the incumbent policy, and
an unreadable store leaves every resolution `unknown` — nothing
applies rather than a guessed policy. Prompt writes are tmp+rename
inside `queue/prompts/` and idempotent through the overlay's
`ab=<id>` marker; routing writes go through the dispatcher's
`ready.lock` with a whole-file before-snapshot check and retry, and a
surface already carrying the arm's lane counts covered, so a file
restock regenerates, a pass that races a launch, or a queue rewrite
self-heals on the next tick; `phm improve experiment apply [--apply]
[--json]` runs the same pass by hand.
A `weight-replay-sync` off-tick job on the same `selfImprove` cadence
folds the same bounded outcome projection `phm eval dataset` uses into a
router-eval.v1 dataset, replays the learned weight table
`phm fleet router-weights` proposes, the recorded `router.weights.v1`
tune-weights journal table (`phm router tune --apply` /
`tune-weights-sync` writes, rescaled `0.5 * weight` into eval-weight
space), and the complete builtin policy suite — `logged` (the
recorded-choice baseline), `strict-pool` (the counterfactual
pool-faithful routing verdict), `cheapest` (the counterfactual
cost-greedy verdict) and `hold-all` (the harness's negative control)
— through the eval harness, and appends one `router.weight-replay.v1` row
to `<runs>/metrics/router-weight-replay.jsonl`
(`src/core/router/weight-replay-sync.ts`) — the counterfactual verdict
those commands could only produce by hand, now recorded on real traffic.
The comparison is in-sample evidence (the weights were computed from the
same window — an upper bound on fit, never held-out proof), changed
decisions replay `unobserved` since live folds carry no counterfactual
arms, dedup is by content hash rather than clock so an unchanged evidence
window — outcome fold or tune journal — appends nothing, a tune-journal
read failure degrades to a null `policies.tune_weights` slice with its
journal state recorded rather than failing the pass, and
`phm fleet router-weights` surfaces the
newest row as `latest_replay`. It is best-effort, never throws, and
writes only under the runs dir. Every completed pass also journals one
bounded row to `metrics/improve-weight-replay-sync.jsonl`
(`src/core/improve/weight-replay-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the outcome fold's jobs-ledger read state, the replay journal's read
state, every side source's join state (the outcome fold's fourteen
side ledgers plus the recorded tune-weights journal read — the
`WEIGHT_REPLAY_SOURCE_NAMES` contract in
`src/core/router/weight-replay-sources.ts`, reported on the sync
result's `sources` exactly as the replay row's own `sources` block
spells them) and the fold/append tallies; a dark evidence pipeline
(a missing
or unreadable jobs ledger, an unverifiable replay journal that blocks
every append, a present-but-broken side-ledger join — a failed revert
or authority read lets reverted merges count as clean counterfactual
evidence — zero dataset jobs over a readable one, a reported failure)
now leaves recurring adverse rows (`pass-error`,
`src-ledger-<state>`, `src-journal-<state>`,
`src-<source>-<state>` for the fifteen side sources, `empty-dataset`;
'missing' on the replay journal or a side ledger is a designed
absence — first run or a channel with no evidence yet — and emits no
signal, a truncated tail is normal on a busy fleet, and a dark market
join suppresses `empty-dataset` since zero jobs may be its artifact)
that `weight-replay-pass-backlog.ts` folds into `improve
discover` — three adverse rows across two UTC days, still seen inside
the last day, no clean pass since — instead of looking identical to a
healthy pass over an unchanged evidence window. There is no stall
item: the job launches only while self-improvement is armed on the
cadence, so silence is a designed absence.
A `tune-weights-sync` off-tick job on the same `selfImprove` cadence
runs the learned-weight proposal fold `phm router tune --apply` could
only run by hand (`src/core/router/tune-weights-sync.ts`): the same
`tuneRouterWeights` computation over the bounded outcome, work-market
and route-shadow reads appends deduplicated `router.weights.v1` rows to
`<runs>/metrics/router-weights.jsonl` — the journal the
route-shadow-eval-sync's `tune-weights` shadow policy replays against
live `route decide` requests, so recorded proposals accrue the
prospective matched evidence its promotion gate requires instead of
waiting for a manual run. The pass uses the documented
`--min-sample`/`--max-shift` defaults and supplies no community-seat or
controller-quality reads (those advisory tallies never feed a weight),
and `apply` is gated on the journal's own dedup read: a readable or
genuinely absent journal appends the fresh proposal keys, while an
unreadable, non-file or oversized journal computes the fold but records
nothing rather than append unverifiable duplicates (`ledger-blocked`,
degraded). The journal stays advisory — no router, bandit, queue or
spend path routes on it. It is best-effort, never throws, writes only
under the runs dir, and settles through the same state vocabulary as
`weight-replay-sync`: `ok`, `skipped` on a missing jobs ledger,
`degraded` on an unreadable ledger or a blocked journal. Every completed
pass also journals one bounded row to
`metrics/improve-tune-weights-sync.jsonl`
(`src/core/improve/tune-weights-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying
the outcome fold's jobs-ledger read state, the weights journal's read
state, every side source's join state (the outcome fold's fourteen
side ledgers plus tune's own work-market and route-shadow reads — the
`TUNE_WEIGHTS_SOURCE_NAMES` contract in
`src/core/router/tune-weight-sources.ts`) and the
cohort/proposal/append tallies; a dark evidence pipeline
(a missing or unreadable jobs ledger, an unverifiable weights journal
that blocks every append, a present-but-broken side-ledger join — a
failed revert or authority read lets reverted merges count as held —
zero cohorts over a readable one, a reported
failure) now leaves recurring adverse rows (`pass-error`,
`src-ledger-<state>`, `src-journal-<state>`, `src-<source>-<state>`
for the sixteen side sources, `empty-cohorts`; 'missing'
on the weights journal or a side ledger is a designed absence —
first run or a channel with no evidence yet — and emits no
signal, a truncated tail is normal on a busy fleet) that
`tune-weights-pass-backlog.ts` folds into `improve
discover` — three adverse rows across two UTC days, still seen inside
the last day, no clean pass since — instead of looking identical to a
healthy pass over an unchanged evidence window. There is no stall
item: the job launches only while self-improvement is armed on the
cadence, so silence is a designed absence.
A `prompt-eval-sync` off-tick job on the same `selfImprove` cadence runs
the scheduled prompt-variant eval refresh (`src/core/eval/prompt-eval-sync.ts`)
— the path `phm eval dataset --prompt-arms` + `phm eval prompts --promote`
could only run by hand: it folds the same bounded trajectory read into a
prompt-arm router-eval.v1 dataset, replays `PROMPT_AB_DEFAULT_SPEC`
through `evaluatePromptExperiment`, and merges the verdicts into
`~/.ashlr/eval/prompts/promotions.json` through `mergePromotions`, narrowed
to classes the fresh eval actually measured. Trajectory-folded lines carry
no counterfactual `arms`, so a live cohort can only produce
`thin-coverage`/`insufficient-data` verdicts today — unmeasured verdicts
preserve prior promoted and held rows rather than retiring a winner on
evidence that never measured it, and a first run that measures nothing
never creates a verdict-free registry (an existing file is what activates
mid-experiment A/B bucketing). The write dedups on decision content, so an
unchanged evidence window rewrites nothing. It is best-effort, never
throws, and writes only the promotions registry. Every completed pass also
journals one bounded row to `metrics/improve-prompt-eval-sync.jsonl`
(`src/core/improve/prompt-eval-pass-journal.ts`) — healthy and
designed-absence passes included, so the journal doubles as the pass's
heartbeat — carrying the fold's skip tallies, the dataset/eval
counts and the registry write decision; a reported failure now keeps its
bounded error text instead of vanishing into the catch. Recurring adverse
rows (`pass-error`, `invalid-stamps` — stamped trajectory records whose
arm/classId/mode fail the fold's `RoutePromptVariant` contract, live
per-arm evidence the eval must decline) fold into `improve discover`
through `prompt-eval-pass-backlog.ts` at the sibling feeds' recurring
bars — three adverse rows across two UTC days, still seen inside the last
day, no clean pass since — while designed absences (`empty` on an
unstamped fleet, `skipped` on abort, `duplicate`/`empty-registry` writes,
unmeasured thin-cohort verdicts) emit no signal. There is no stall item:
the job launches only while self-improvement is armed on the cadence, so
silence is a designed absence.
A `route-shadow-eval-sync` off-tick job on the same `selfImprove` cadence
replays the `route.shadow-request.v1` rows `phm route decide` appends per
dispatchd-typed-route sample — the production request stream — past its
`metrics/route.shadow-eval.json` byte-offset watermark through
`evaluateShadowPolicy` on fresh route sources, router outcomes and
controller-quality receipts, appending the advisory `route.shadow.v1`
records (`dispatched:false`) the shadow report, `phm route explain`'s
`shadow_comparison`, the router-tune cohort shadow block and the shadow
backlogs read
(`src/core/router/shadow-request-sync.ts`). Every registered policy the
run's evidence supports evaluates each request —
`class-failure-avoidance`, `tokens-per-merge`, `ci-first-pass`,
`wall-time-per-merge`, `review-acceptance`, `merge-latency`,
`empty-finish-rate`, `merge-queue-friction`, `review-load`,
`launch-failure-rate`, `provider-wall-rate`, `empty-error-rate`,
`pool-throttle-rate`, `queue-wait`, `nonzero-exit-rate`,
`revert-rate`, `publish-yield`, `empty-starvation-rate`,
`pool-pct-per-merge`, `publish-wait`, `diff-size`,
`session-handoff-rate`, `launch-give-up-rate`, `break-master-rate`,
`ci-wall`, `batch-retry-rate`, `noop-rate`, `cost-per-merge`,
`cache-write-share`, `recovery-respawn-rate`,
`launch-footprint`, `cpu-footprint`, `memory-headroom`,
`passk`, `node-failure-rate`,
`session-pool-lease-rate`, `quota-wall-rate`,
`modeled-cost-per-merge`, `review-defect-rate`,
`skip-decline-rate`, `defer-rate`,
`preferred-lane-keep-rate`,
`usage-coverage`,
`already-done-rate`,
`repeat-task-rate`,
`failure-class-coverage`,
`merge-conflict-rate`,
`acus-per-merge`,
`merge-check-failure-rate`,
`merge-recut-rate`,
`hint-execution-rate`,
`merge-retry-rate`,
`merge-review-block-rate`,
`review-unjudged-rate`,
`launch-local-failure-rate` and
`diff-breadth`
always (all fifty-six rank
on the outcome fold the run
already reads), `tune-weights` whenever the
`router.weights.v1` journal retains a class-scoped proposal — capped per
run, abortable, and deferred rather than guessed when the evidence reads
fail; the watermark never passes a row still awaiting evaluation. The
default per-run budget floors at `MAX_SHADOW_REQUESTS_PER_RUN` (10)
fully-evaluated request rows at the run's policy count, so the drain
rate holds as the registry grows — the flat `MAX_SHADOW_EVALS_PER_RUN`
(100) record cap admitted barely one request per cadence at ~56
policies; an explicit `maxEvals` override stays record-denominated. It is
best-effort, never throws, and writes only the shadow ledger and watermark
under the runs dir. Every completed pass also journals one bounded row to
`metrics/improve-route-shadow-eval-sync.jsonl`
(`src/core/improve/route-shadow-eval-pass-journal.ts`) — healthy and
designed-absence passes included, so the journal doubles as the pass's
heartbeat — carrying the request-journal read state and the
seen/invalid/evaluated/failed/deferred tallies; a pass that threw before
reporting journals a `pass-error` row. Recurring adverse rows
(`pass-error`, `src-requests-<state>` for an unreadable or non-file
request journal — 'missing' is the designed absence on an install whose
dispatchd never sampled a ready row, `evidence-deferred` when the
sources/outcomes/quality bundle read failed with valid rows pending,
`invalid-rows` for request rows failing the producer contract,
`rows-failed` for valid rows whose evaluate/record calls threw — a
'still read' pass that settled ok while `route.shadow.jsonl` starved —
and `deferred-rows` for valid rows left past the per-run cap) fold into
`improve discover` through `route-shadow-eval-pass-backlog.ts` at the
sibling feeds' recurring bars. There is no stall item: the job launches
only while self-improvement is armed on the cadence, so silence is a
designed absence.
A `retro-sweep-sync` off-tick job on the same `selfImprove` cadence runs the
retro sweep and the nightly retro (`src/core/learn/retro/sweep-sync.ts`) —
the producers whose only schedulers were the Verse console's hourly timer and
the Lessons endpoints, all inside the console process, while the daemon is
where approved knowledge is consumed at dispatch. The sync shares the sweep's
freshness gate — a completed sweep younger than the hourly interval, stamped
in `retro-sweep.json` by any caller — so it and the Verse timer interleave
rather than double up, attempts the self-gated nightly retro every pass, and
honors the same `ASHLR_RETRO_SWEEP_TIMER` kill switch and test-runner
default. It is best-effort, never throws, and writes only under
`~/.ashlr/learn/`. Every completed pass also journals one bounded row to
`metrics/improve-retro-sweep-sync.jsonl`
(`src/core/improve/retro-sweep-pass-journal.ts`) — healthy and
designed-absence passes included, so the journal doubles as the pass's
heartbeat — carrying the pass state and, where the pass measured them, the
sweptAt stamp, the nightly status and counts (counts print only on a
`completed` night — every other status zero-fills them), the sweep tallies
and its unavailable-source labels; a reported `error` now carries the
sync's bounded failure text where the catch previously discarded it.
Recurring adverse rows (`pass-error`, `sweep-busy` — a sweepRetros promise
that never settled, deferring every later pass as `busy`/`skipped` while the
learning pipeline starved; `fresh`, `disabled` and `stopped` are designed
absences and emit no signal, and per-source sweep degradation stays owned by
the retro-sweep and nightly-retro journals) fold into `improve discover`
through `retro-sweep-pass-backlog.ts` at the sibling feeds' recurring bars.
A `test-supply-probe` off-tick job on the same `selfImprove` cadence runs
the scheduled consumer docs/TEST-SUPPLY.md named as missing: it spawns
`src/core/driver/test-supply-probe-child.ts` by path in a child process
(the fleet checkout's `inventoryTestCases` scan is a synchronous
multi-second parse that must never block the tick loop — the same
spawn-by-path pattern `node-bridge` uses), dry-runs the
supply gate — the same scan the `--emit-*` flags use, the agent-derived
candidates journal (`metrics/test-supply-candidates.jsonl`, folded in
after the todo declarations) and the same bounded
queue read through the pure `planTestSupply` preview — and journals one bounded
row per pass to `metrics/improve-test-supply-probe.jsonl`
(`src/core/improve/test-supply-probe-pass-journal.ts`), 'fresh'
heartbeats included. The scan self-throttles to one per
`TEST_SUPPLY_PROBE_MIN_INTERVAL_MS` (24h) against the journal's newest
scanned row, so most cadence passes journal `fresh` without spawning;
the supply block carries counts only, never titles, paths or queue
text. `missing` (no fleet checkout) and `fresh` settle `skipped` as
designed absences, a `queue-dark` pass skips only when the queue is
genuinely absent and degrades on `unreadable`/`not-file`/`too-large`,
and `error` or a child that never reported journals `pass-error` and
degrades. While `foundry.testSupplyApply === true` the daemon arms the
apply half — it passes `ASHLR_TEST_SUPPLY_APPLY=1` to the child and the
same pass that minted batches persists them through `restockTestQueue`
under the shared research-digest queue lock, the outcome riding the
supply block as `applyState`/`applied`; unset (the default) the pass
writes nothing. Recurring adverse rows (`pass-error`, `src-queue-<state>`,
`src-candidates-<state>`, `apply-busy`, `apply-failed`, `scan-truncated`)
fold into `improve discover` through
`test-supply-probe-pass-backlog.ts` at the sibling feeds' recurring
bars, and the starvation feed quotes the newest measured supply.
Inside the same ancillary maintenance, the regression-sentinel block
(`foundry.regressionSentinel`-gated) runs `observePostMergeStability` for the
monitored repo on each pass that ends in a fresh green observation — the
stable-window witness producer whose signed cohorts are release witness #4
for post-merge credit. Every completed observation also journals one bounded
row to `metrics/improve-post-merge-stability.jsonl`
(`src/core/improve/post-merge-stability-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying the
result's measured tallies (attempted/stable/alreadyStable/adverse/
inconclusive/witnesses/cohorts/replayed) and, on a degraded return, the
pass's own signals: `write-failed` (recordStableWindowWitnesses lost proven-
stable witnesses), `candidate-limit` (the inspectable backlog outgrew the
one-inspection-per-pass bound) and `source-incomplete` (the umbrella
`sourceComplete:false` — a green observation failing the observer's stricter
checks, degraded stores, a failed re-read or an internal fault; the observer
catches every internal failure into that flag, so there is no pass-error
row). Recurring adverse rows fold into `improve discover` through
`post-merge-stability-pass-backlog.ts` at the sibling feeds' recurring bars
with a 72-hour recency bound — observations can be days apart on a quiet
fleet — and no stall item, since the observer runs only inside a sentinel
pass that produced a fresh green observation.
The same ancillary maintenance's outcome-watcher stage
(`foundry.outcomeWatcher`-gated) runs `scanRealWorldOutcomes` — the
detector that inspects auto-merged proposals' merge windows for post-merge
reverts and follow-up fixes and writes the signed post-merge observations
judge calibration and router weights consume, self-throttled to one real
scan per six hours through the monitoring cursor. Every completed scan also
journals one bounded row to `metrics/improve-outcome-watcher.jsonl`
(`src/core/improve/outcome-watcher-pass-journal.ts`) — healthy passes
included, throttled deferrals marked `throttled=1`, so the journal doubles
as the pass's heartbeat — carrying the scan's measured tallies
(scanned/reverts/followUps/skipped plus the enrolled-repo count) and, on a
degraded return, the pass's own signals: `pass-interrupted` (the shared
ancillary budget or a phase cancel cut the scan short), `candidate-limit`
(more inspectable merge windows than the 25-per-pass bound — a degraded
scan never re-arms the throttle, so the pass re-runs every maintenance
tick yet still cannot drain the backlog) and `source-incomplete` (the
umbrella `sourceComplete:false` — degraded trace/proposal/cursor reads and
every skipped candidate funnel here; the scan catches every internal
failure into that flag, so the only pass-error row is a throw ahead of the
scan's own catch, journaled by `appendOutcomeWatcherPassError`). Recurring
adverse rows fold into `improve discover` through
`outcome-watcher-pass-backlog.ts` at the sibling feeds' recurring bars with
a 24-hour recency bound — a persistent degraded condition lands a row every
maintenance tick — and no stall item, since the stage's gates (the
outcomeWatcher flag, the maintenance cadence, the metered and shared
ancillary budgets, a stopped daemon) are designed silences the fold cannot
see.

The same ancillary maintenance's counterfactual-replay stage
(`foundry.counterfactual`-gated) runs `runCounterfactualReplay` — the
fleet's judge-drift measurement that re-judges judged proposals carrying a
realized outcome with the current frontier judge and persists a
secret-scrubbed `CounterfactualReport` to `~/.ashlr/fleet/calibration.json`,
on roughly a every-twentieth-tick cadence with a pending-flag retry after an
interrupted pass. Every completed replay also journals one bounded row to
`metrics/improve-counterfactual-replay.jsonl`
(`src/core/improve/counterfactual-replay-pass-journal.ts`) — healthy passes
included, so the journal doubles as the pass's heartbeat — carrying the
report's measured tallies (replayed/agreements/disagreements plus the
per-engine and per-source cell counts) and, on an empty run, the
`no-replay` signal (replayed=0 with explanatory notes); a pass that throws
before reporting journals `pass-error` via `appendCounterfactualReplayPassError`.
Until the journal the whole report was awaited and dropped, so a replay that
ran but measured nothing — or threw — left no pass-level trace while the
persisted report only reaches `improve discover` on a successful write.
Recurring adverse rows fold into `improve discover` through
`counterfactual-replay-pass-backlog.ts` at the sibling feeds' recurring bars
with a 24-hour recency bound and no stall item, since the stage's gates (the
counterfactual flag, the maintenance cadence, the metered and shared ancillary
budgets, a stopped daemon) are designed silences the fold cannot see; the
persisted report's own degraded kappa/source cells stay owned by
`counterfactual-calibration-backlog.ts`, which this feed deliberately does
not re-item.
A job that ignores
cancellation remains single-flight until its work settles; shutdown cancels
running jobs with bounded waiting. Once ticks keep reflection in-tick;
dry-run ticks skip maintenance.
Resident non-dry-run ticks run auto-merge before backlog-refresh; backlog scans
at most four repositories concurrently, aggregating results in repository
input order before existing ranking.

Backlog discovery uses asynchronous, abortable GitHub reads (CI discovery reads
only repository identity and workflow status, not PR or issue counts). Each
scanner has a 45-second sub-deadline. A missed deadline produces no items and an
unavailable `scanner-deadline` observation; phase cancellation records
`phase-cancelled` and prevents new scanners from starting. `skippedScanners` and
the refresh audit summary report these skips.

One scan snapshot is shared by all refreshes within a tick. Proposal repair
invalidates the local queued-autonomy scanner. Post-self-heal refreshes invalidate
that queue and all scanners in `checkedRepos`, including repos with pruned queue
items. Only a missing self-heal result falls back to all enrolled repos. Invent conservatively invalidates
all scanner results because it can change local inputs. Remote GitHub query
promises remain shared for the tick; ranking, filters and persistence always
run again. Fence-bound maintenance remains on-tick.

Tick hooks keep KILL revocation, mirror preparation and enrollment reconciliation
ahead of intake. Leader work overlaps the cloud-intake → Devin sequence, retaining
its 15-second wait limit; intake and Devin retain their 90-/60-second limits.
Ledger, journal and waiting-verification evidence reads overlap, with PR
observations following the ledger. Holds/cooldown writes and post-merge watch
remain serial, outside these groups. Timeouts still audit and continue without
waiting for detached work; these limits do not cancel those producers.

Ancillary observation work shares `ANCILLARY_OBSERVATION_BUDGET_MS` (60 seconds):
counterfactual replay, real-world outcome scanning and rejection learning check
the same deadline and phase cancellation. Exhausted stages audit
`daemon:ancillary-skip` with `ancillary-budget` or `phase-cancelled`. Replay
passes cancellation to its judge and never publishes interrupted calibration.
Outcome windows cap their git deadline to the remaining budget; an interrupted
window does not advance the existing monitoring cursor or arm the six-hour
throttle. Learning stops between items and relies on existing written-lesson
dedup on retry. Interrupted replay persists a pending flag in daemon state to
retry next eligible tick, then returns to its every-20-ticks cadence. Other
eligible work retries next tick. Cancellation is cooperative: synchronous metadata I/O and
an in-progress atomic write must finish, never detach while holding authority.
Credit release, reflection scheduling and regression/bisect/revert are outside
this sub-budget and unchanged; the whole ancillary phase is not a 60-second
hard bound. A stage that throws is still isolated — the remaining stages run —
but the failure is named (`<stage>: <error>`) and the `ancillary` phase settles
`degraded` at the end of the pass, so a producer that breaks every tick reaches
the tick-health backlog instead of dying in `console.warn`.

## Tick outcomes

`.tick.outcome` folds the phases plus whole-tick failure into one word:

- `ok` — every awaited phase settled clean (off-tick handoffs are excluded).
- `degraded` — at least one phase threw.
- `timeout` — at least one phase hit its deadline, or the whole tick was
  abandoned at the resident deadline.
- `failed` — `tick()` threw before it could produce a record.

`lastTickAt` advances on every outcome — including `failed` and `timeout`.
A frozen `lastTickAt` was the original incident shape: one never-settling
await inside `tick()` kept `recordTick` unreachable forever. `runDaemon` now
wraps each `tick()` call in a 60-minute backstop (`DAEMON_TICK_DEADLINE_MS`)
and persists the outcome in a `finally`, whatever `tick()` did.

## Deadlines

| phase            | default deadline | what bounds it                                          |
|------------------|------------------|---------------------------------------------------------|
| `tick hooks`     | ~26 min          | `boundedBeforeTick` (25 min + grace)                    |
| `mirror-prep`    | prep + abort grace + 30 s | wraps the existing per-repo mirror deadline      |
| `backlog-refresh`| 5 min            | `TICK_PHASE_BACKLOG_REFRESH_MS`                         |
| `self-heal`      | 5 min            | `TICK_PHASE_MAINTENANCE_MS`; 2 min cycle budget, 2 min per repo |
| `invent`         | 3 min            | `TICK_PHASE_INVENT_MS`; frontier probe ≤30 s; journals each pass to `metrics/improve-invent.jsonl` |
| `ancillary`      | 5 min            | `TICK_PHASE_MAINTENANCE_MS`                             |
| `reflection`     | 3 min            | `TICK_PHASE_REFLECTION_MS`; separate resident off-tick job |
| `reward-sync`    | 1 min            | `TICK_PHASE_REWARD_SYNC_MS`; resident off-tick reward-ledger feed |
| `pr-telemetry-sync` | 1 min         | `TICK_PHASE_PR_TELEMETRY_SYNC_MS`; resident off-tick telemetry PR-lifecycle feed |
| `session-telemetry-sync` | 1 min    | `TICK_PHASE_SESSION_TELEMETRY_SYNC_MS`; resident off-tick telemetry session/usage feed |
| `outside-pr-telemetry-sync` | 1 min | `TICK_PHASE_OUTSIDE_PR_TELEMETRY_SYNC_MS`; resident off-tick telemetry outside-PR merge feed |
| `tool-telemetry-sync` | 1 min   | `TICK_PHASE_TOOL_TELEMETRY_SYNC_MS`; resident off-tick telemetry tool-call feed |
| `pr-rating-sync`  | 3 min            | `TICK_PHASE_PR_RATING_SYNC_MS`; resident off-tick sampled pr.rated feed |
| `skill-nudge`    | 1 min            | `TICK_PHASE_SKILL_NUDGE_MS`; resident off-tick shadow skill-card feed |
| `empty-tag-sync` | 1 min            | `TICK_PHASE_EMPTY_TAG_SYNC_MS`; resident off-tick empty-tag/dupcheck evidence feed |
| `model-cap-sync` | 1 min            | `TICK_PHASE_MODEL_CAP_SYNC_MS`; resident off-tick worker-log/meta → model-caps.json feed |
| `visit-sync`     | 1 min            | `TICK_PHASE_VISIT_SYNC_MS`; resident off-tick queue-visit journal feed |
| `telemetry-sync` | 1 min            | `TICK_PHASE_TELEMETRY_SYNC_MS`; resident off-tick jobs-ledger → telemetry events feed |
| `swapout-sync`   | 1 min            | `TICK_PHASE_SWAPOUT_SYNC_MS`; resident off-tick memstat → swapout-rate ledger feed |
| `runs-history-sample` | 1 min       | `TICK_PHASE_RUNS_HISTORY_SAMPLE_MS`; resident off-tick runs-history.jsonl sampler feed |
| `ci-boundary-sync` | 2 min          | `TICK_PHASE_CI_BOUNDARY_SYNC_MS`; resident off-tick gh → jobs.jsonl CI-boundary feed |
| `judge-playbook-sync` | 1 min       | `TICK_PHASE_JUDGE_PLAYBOOK_SYNC_MS`; resident off-tick judge-trace → playbook lesson feed, acePlaybook-gated |
| `scorecard-snapshot` | 2 min          | `TICK_PHASE_SCORECARD_SNAPSHOT_MS`; resident off-tick fleet scorecard → scorecard-history journal feed |
| `eval-prs-export` | 2 min          | `TICK_PHASE_EVAL_PRS_EXPORT_MS`; interval-gated resident off-tick gh → metrics/eval-prs.json feed |
| `learn-propose`   | 1 min            | `TICK_PHASE_LEARN_PROPOSE_MS`; resident off-tick jobs-ledger → harness-hypothesis feed |
| `hypothesis-promote` | 1 min        | `TICK_PHASE_HYPOTHESIS_PROMOTE_MS`; resident off-tick OPEN harness hypotheses → bounded experiment-queue drain |
| `judge-lessons`  | 1 min            | `TICK_PHASE_JUDGE_LESSONS_MS`; resident off-tick judge-trace → ACE judge-playbook lesson feed (acePlaybook only) |
| `experiment-stamp` | 1 min       | `TICK_PHASE_EXPERIMENT_STAMP_MS`; resident off-tick live-exposure → router-queue.md arm-label writer |
| `experiment-policy-apply` | 1 min | `TICK_PHASE_EXPERIMENT_POLICY_APPLY_MS`; resident off-tick stamped 'prompt'-arm → prompts/<job>.md policy-fragment writer and 'routing'-arm → preferred_lane queue-surface hint writer |
| `weight-replay-sync` | 2 min        | `TICK_PHASE_WEIGHT_REPLAY_SYNC_MS`; resident off-tick learned-weight replay feed |
| `tune-weights-sync` | 2 min          | `TICK_PHASE_TUNE_WEIGHTS_SYNC_MS`; resident off-tick learned-weight proposal → router-weights.jsonl writer feed |
| `prompt-eval-sync` | 2 min          | `TICK_PHASE_PROMPT_EVAL_SYNC_MS`; resident off-tick prompt-arm eval → promotions-registry refresh feed |
| `retro-sweep-sync` | 5 min           | `TICK_PHASE_RETRO_SWEEP_SYNC_MS`; resident off-tick retro sweep + nightly retro, freshness-gated |
| `test-supply-probe` | 3 min          | `TICK_PHASE_TEST_SUPPLY_PROBE_MS`; selfImprove off-tick child-process supply-gate dry run, 24h scan throttle; journals each pass to `metrics/improve-test-supply-probe.jsonl` |
| `model-race`      | 30 min           | `TICK_PHASE_MODEL_RACE_MS`; sampled local-vs-frontier race, `foundry.modelRacing`-gated; journals each pass to `metrics/improve-model-race.jsonl` |
| `ci-rerun`       | 5 min            | `TICK_PHASE_CI_RERUN_MS`; optional resident off-tick flake maintenance; journals each pass to `metrics/improve-ci-rerun.jsonl` |
| `auto-merge`, `proposal-repair` | 5 min | `TICK_PHASE_MAINTENANCE_MS`                   |
| `capacity`       | 30 s             | `TICK_PHASE_CAPACITY_MS`; internally probed             |
| `node-bridge`    | 30 s             | `TICK_PHASE_NODE_BRIDGE_MS`; resident single-flight background job, no abort grace; journals each pass to `metrics/node-bridge.jsonl` |
| `dispatch-plan`  | 60 s             | `TICK_PHASE_DISPATCH_PLAN_MS`                           |
| `dispatch`       | worst-case turns | `tasks / slots` × (turn watchdog + grace)               |
| `dispatch-hook`  | 60 s             | per-item `afterDispatch` hooks                          |

All phases of one tick also share a whole-tick budget, `TICK_BUDGET_MS`
(12 min, under the 15 min admission staleness bound). A phase that starts
inside the budget gets at most what is left of it. A phase that starts after
it is skipped and recorded as `skipped: tick-budget-exhausted`; the next tick
picks the work up. `dispatch` and `dispatch-hook` are exempt, because their
runs are already admitted. When a `backlog-refresh` times out, the scan keeps
running detached, so later refreshes in the same tick are skipped rather than
stacked on top of it. The 60-minute `DAEMON_TICK_DEADLINE_MS` remains the
backstop for an await that is not a phase.

`~/.ashlr/daemon-tick-progress.json` always says `"authority": "none"`. That
marks the file as observational, meaning it grants nothing. It is not the
standing grant; read that with `phm authority status`.

At a deadline the phase's `AbortSignal` fires; it then gets a 5-second grace
(`TICK_PHASE_GRACE_MS`) to wind down. Still-running work is left **detached**
and its late rejection is swallowed — never an unhandled rejection, never a
record leaking into the next tick's ledger.

## Self-heal is incremental

One self-heal cycle used to verify every enrolled repo in turn, at up to
90 s per verify command, and start again at the first repo every tick. With
enough repos it hit the 5-minute phase deadline every time (`301740ms` on the
owner's Mac). Now:

- the cycle stops starting repos when less than 15 s of its 2-minute budget
  (`SELF_HEAL_CYCLE_BUDGET_MS`) is left, so the phase settles `ok`;
- each repo gets at most `SELF_HEAL_REPO_BUDGET_MS` (2 min); every verify
  command's timeout is capped at what is left of it, and a repo cut short is
  reported unverified, never green;
- `~/.ashlr/self-heal-cursor.json` names the last repo reached, and the next
  cycle starts after it. A large enrollment is covered over several ticks.
  The result reports `deferred` (repos not reached) and `budgetExhausted`.
- each rotation also appends one `fleet.self-heal-cycle.v1` line to
  `metrics/self-heal-cycles.jsonl` under the fleet runs directory
  (`~/.ashlr-runs` or `$ASHLR_RUNS_DIR`): enrolled/checked counts, the broken
  checkout paths, heal proposals, `deferred` and `budgetExhausted`.
  `phm improve discover` folds recurring deferred tails and persistently
  broken repos into the self-improvement backlog; targeted
  `runSelfHealCycleForRepos` verification re-checks do not journal.

## Idle parking backs off

A continuous loop with nothing to dispatch parks `daemon.idleBackoffMs`
(default 5 s) after the first idle tick, then doubles the park on each
consecutive idle tick up to `daemon.idleBackoffMaxMs` (default 60 s). Any
dispatch resets it to the base. An idle hour runs about 64 full ticks instead
of 720. New work waits at most one ceiling. Set `idleBackoffMaxMs` equal to
`idleBackoffMs` to keep a fixed park. The KILL sentinel is still polled every
50 ms; the daemon lock's ownership is re-read once a second.

## A stopped tick loop is a liveness state

The lock heartbeat runs on its own timer, so a resident whose loop stopped
moving still reported `alive` (5.6 h on the owner's Mac). The loop now writes
`~/.ashlr/daemon-tick-loop.json` each time it moves: when a tick starts, when
post-tick work starts, and before each park, with the time it expects to move
next. `phm daemon status --json` and `phm daemon doctor --json` report
`liveness.tickLoop.state`:

| state     | meaning                                                                 |
|-----------|-------------------------------------------------------------------------|
| `ticking` | in a tick, in post-tick work, or between ticks on schedule              |
| `parked`  | parked on purpose; `reason` says why (`paused`, `authority-withdrawn: …`, `budget-exhausted`) |
| `stalled` | alive, but more than 3 intervals (`TICK_LOOP_STALL_INTERVALS` × max(interval, 60 s)) past its expected move |
| `unknown` | no beacon from this daemon pid                                          |

`phm daemon doctor` exits 1 on `stalled`. An in-process watchdog checks the
same assessment every minute. On a stall it audits `daemon:tick-loop-stalled`
and wakes the loop out of its park. If the loop still has not moved one
threshold later, it stops with terminal failure `daemon-tick-loop-stalled`,
and launchd's `KeepAlive` (`SuccessfulExit: false`) starts a fresh resident.

## Health says why no frontier client resolved

`phm daemon health --json` lists each unresolved client in
`frontierClientsUnavailable`, with its inventory `reason` and `binaryOnPath`
for the `codex` and `claude` CLIs. `supervisor.detail` names the cause of a
`frontier-unavailable` or unreadable-inventory verdict, for example
`claude: unavailable-or-not-admitted ('claude' not on PATH)`. The PATH check
reads file metadata only. Resolution stays off the tick's critical path: the
tick's own `invent` probe is bounded at 30 s and skips the phase without a
client.

## Dispatched runs never block the tick

`superviseFleetTurn` bounds every turn — not just llama-server ones — at
`localFleet.taskTimeoutMs` (default 20 min, config
`daemon.localFleet.taskTimeoutMs`). Past that the turn is detached with a
`turn-deadline` outcome and the dispatch phase completes. The detached run
keeps its own engine backstops and stall monitor; the tick does not kill it.

A second resident tick refuses to start while a previously abandoned tick is
still open (`refused-open`), so two ticks can never race over shared state.

## Child processes on the tick path

Verification subprocesses (typecheck / test / build via
`runVerifyCommandAsync`) already run with hard timeouts, SIGTERM → SIGKILL
process-group escalation, and bounded drain. A phase deadline now also flows
into them as an `AbortSignal` — cancellation terminates the child process
group instead of waiting on it.

`log stream` denial watchers are file-polled, lifecycle-managed and never
awaited for exit: start blocks ≤ `STREAM_READY_TIMEOUT_MS` (3 s), the
end-of-run barrier waits ≤ `BARRIER_TIMEOUT_MS` (3 s), and `finish()` /
`abort()` stop the watcher with `SIGTERM`. Run disposal always aborts the
watcher, so it cannot leak past the run.

## No frontier client ⇒ invent is skipped

`invent` probes `resolvePlanningClient` against a 30-second bound. `null`
records `skipped: no-frontier`; a wedged probe records `timeout`. Neither
holds the tick open, so "no frontier client available" can never freeze
`lastTickAt` again. A wedged probe also journals a `pass-error` row before
the phase throws.

Every completed `runInventCycle` pass also journals one bounded row to
`metrics/improve-invent.jsonl`
(`src/core/improve/invent-pass-journal.ts`) — healthy passes included, so
the journal doubles as the pass's heartbeat — carrying the result's own
`observation` verdict (`disabled`, `unauthorized`, `no-repos`,
`goal-deferred`, `ran`, `error`), its tallies and, on `ran`, the degraded
counters `repoErrors`/`authoritySkips`/`persistRefusals`; a pass that
reported `error` or threw before reporting leaves a `pass-error` row, and
an aborted or stop-requested pass journals nothing — a designed absence,
not evidence. Until the journal existed the result was read for one bit
(`enqueued > 0` → rescan the backlog) and dropped, so a cycle whose every
repo's invent call threw (the per-repo catch swallows by design), whose
enqueues the persist gate refused, or whose authority lapsed mid-loop
looked identical to a healthy quiet cycle; now a recurring adverse
signal (`pass-error`, `authority-refused`, `no-repos`, `repo-errors`,
`authority-skips`, `persist-refusals`) emits a backlog item through
`invent-pass-backlog.ts` at the usual recurring bars — three adverse rows
across two UTC days inside the window, still seen inside the last day,
no clean pass since. There is no stall item: the phase runs only while
`foundry.generative` is armed with a resolvable frontier client on the
tick cadence, so silence is a designed absence.

## Mirror prep

`hooks.beforeTick`'s mirror preparation is wrapped as one `mirror-prep`
phase whose bound is the per-repo mirror deadline plus abort grace plus 30 s
of slack. The per-repo mirror internals (each git call bounded at 10 min,
the bounded repo lease, dependency installs) keep their own guarantees; this
phase only ensures the whole stage cannot outlive the tick.

## Budget

`phm daemon status` labels `--budget` "legacy --budget metered cap": it gates
metered USD spend only. $0 subscription and local-model work continues under
their own admission checks; the metered cap is not a stop for them.
