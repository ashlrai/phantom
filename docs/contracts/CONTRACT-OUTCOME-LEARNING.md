# Outcome learning

Status: source-complete. The dispatch log is the memory. There is no operator
setting for the weights, the exploration rate, or the failure threshold.

## Skill outcome content identity

An optional `skillContentHash` in each `TrajectorySkillOutcomeRow` carries
the recorded content digest when every joined observation for the revision
identifies the same content. Conflicting digests withhold the revision's
tallies. A missing digest leaves the historical tallies available without
the field. Improvement discovery requires this digest to match the current
card and requires agreement across all records of that current revision.

## What it records

`learnOutcomes` reads a dispatch event log. A finished job is an `ASSIGN` or
`LAUNCH` (with resource, model, job type, and repo) followed by an `OUTCOME`
(`merged`, `closed`, `dirty`, or `fixup`, plus usage, optional minutes, and
`breakage=0|1`). The same facts may arrive as JSON lines. Legacy
`LAUNCH job repo lane tier` rows are ignored. For each
(resource, model, job type, repo) the view reports merge rate, time to merge,
usage, and breakage rate.

`learnFleetOutcomes` folds the second evidence source the fleet actually
writes: the jobs ledger (`metrics/jobs.jsonl`, read as a bounded tail).
Dispatchd `launch` rows are the assigns — `lane` is the resource and `tier`
keys job type, the only work-shape field the ledger records — `finish` rows
supply the `tokens_total` usage reading joined by job id, and the
metrics-outcomes reconciler's `MERGED`/`CLOSED` rows are the verdicts.
A `finish` row that records `empty: true` — dispatchd's diff check found
nothing publishable, so no PR can ever carry a verdict — resolves its open
assign as a closed non-merge on the spot and charges the row's own
`tokens_total`; `empty` absent, `false`, or `null` (unmeasured) leaves the
attempt open for the reconciler, and `pool_error`/`failure_class` fields on
a non-empty finish never close it. Minutes-to-merge is the reconciler stamp
minus the launch stamp. An outcome
with no usage reading is charged the measured mean of its cell (the fleet
mean when the cell has none); when nothing anywhere reported usage, missing
readings stay uncharged rather than reading as zero spend. `phm fleet
outcomes` reads both sources by default; `--ledger <file>` overrides the
jobs-ledger path and `--events <file>` the dispatch log.

Usage readings carry their unit. `usage`/`meanUsage` sum every recorded
reading whatever its unit, which is what the cheapness posterior reads. Each
cell also reports `usageAllowance` — the summed dispatch-log `usage=`
readings in the allowance unit (roughly 0.04-1.2 per job) — and
`usageAllowanceKnown`, the count of attempts that contributed one.
Jobs-ledger `tokens_total` readings (thousands per job) and the imputed
reconcile/censor charges are never allowance readings, so a consumer
calibrated to the dispatch unit, like the selector's `estUsage`, cannot be
distorted by token counts.

Batch sessions count per member, not per session. A `batch_claim` row is the
member's dispatch record, held until the session's own `launch` row — which
carries the `RQ-BATCH-*` infrastructure id, never an attempt — opens one
attempt per recorded member at the session's stamp. A bundle released before
launch (spawn failure, route-lock busy) therefore counts nothing, matching a
solo launch that never wrote its `launch` row. A member's `task_outcome`
row closes its attempt as unmerged only for the requeue words
(`failed`/`deferred`/`unreported`); `done`/`skipped` members still publish
on their own and resolve on the reconciler verdict, and members get no
per-member `finish` row so their usage is charged like any unread outcome. A
`launch_failed`/`launch_terminal` row naming the session id closes every
member attempt it opened.

Termination-journal kills join as synthesized `job_terminated` rows.
`fleet/jobs-ledger-dialect.ts` emits them for deaths jobs.jsonl never
gets a terminal row for — the watchdog's `REAP TIMEOUT` verdict on the
runs-root dispatch-events.log, the stray-stop reaper's `by:'stuck-jobs'`
kills in `queue/job-stops.jsonl`, and its `ghost-closed` audit rows in
`queue/stuck-jobs.jsonl`. Every `learnFleetOutcomes` caller prepends
them ahead of the jobs tail through `readTerminationOutcomeRows` (or the
same dialect helper synchronously, on the learned-seat path), so
recorded jobs.jsonl verdicts stay authoritative. The fold treats them as
evidence, not lifecycle: a kill stamped between a job's previous launch
and its relaunch closes the superseded attempt as it is replaced, and a
kill stamped after a still-open attempt's own launch closes that attempt
in the post-pass — both as a plain `closed` non-merge, the same state
every other recorded death resolves to. A kill stamped at or before the
launch belongs to an earlier era and leaves the attempt open for its
real verdict or the censor. A `job_terminated` row never resolves a
verdict on its own and never counts malformed.

Node-pool producer rows are a different jobs-ledger dialect and never
count here: `fleet.session-pool.v1` and `phm-node-runner.v1` rows carry
the per-attempt id in `job` and the logical `ready:*` queue id in
`jobId`, and none carries the repo/lane/model/tier assign fields a cell
needs — so they skip like other operational rows instead of counting
malformed (a session-pool `launch` reuses the dispatchd event name) or
keying usage on a phantom claim id. The router outcome fold consumes
the same rows keyed on `jobId`; see `readRouterOutcomes`.

Revert evidence discounts merges exactly the way the reward feed and slot
yield already read it (`hasRevertEvidence`: `reverted:true`, a parseable
`reverted_at`/`revertedAt` stamp, or a `revert`/`reverted` event or state
name; explicit `reverted:false` is not evidence). The fold reads the newest
revert-evidence line per job across the retained window before resolving
verdicts: a `MERGED` verdict at or before that line resolves as `reverted` —
a failed attempt that still spent its recorded usage, counted in `attempts`
and the cell's `reverted` total, never in `merges` or `goodMerges`. Revert
evidence older than the verdict belongs to an earlier merge era and leaves
the merge held, so a later merge is a fresh held merge. An attempt still
open at the end of the window whose job carries revert evidence recorded
after its own launch resolves `reverted` too: the revert proves a merge
existed and did not hold, so the attempt is a recorded failure rather than
missing data for the censor horizon. The dispatch-log dialect has no revert
signal and is unchanged.

A second revert source joins when the caller supplies the standing keys
resolved from `$ASHLR_HOME/improve/revert-outcomes.jsonl` — the detections
`phm fleet reverts --record` and the cloud scheduler's hourly
`syncRevertOutcomes` pass append for merges only git history proves,
which the jobs ledger and dispatch log never record. `learnFleetOutcomes`
takes them as an optional fourth argument (`revertedPrKeys`,
`owner/repo#n`); the CLI callers (`phm fleet outcomes`, `phm select`),
the fleet-learning/seat-evidence readers and the fleet context pack
resolve them through `standingRevertedPrKeys` (improve/reverted.ts) —
the `revertedPrKeys()` union every sibling outcome consumer joins:
the scan journal plus the outcome ledger's reverted outcomes, cloud-task
`revertedBy` claims, post-merge observations and the authority ledger's
`revert:landed` records, each store read guarded on its own so one
unreadable ledger withholds only its own evidence and a thrown read
contributes an empty set — corrupt evidence never discounts a
merge. The fleet context pack feeds the same keys to both the merges
section's `reverted` flag and this join, so a merge the pack marks
reverted can never read as a clean ship in its own outcome fold. A `MERGED` verdict whose own PR URL is claimed by exactly that job
(the same unambiguous-claim rule the router outcome fold applies) and
whose key stands in the set resolves `reverted` instead of a held merge.
Because the check reads the verdict row's own URL, a recut relaunch's
merge of a different PR stays held exactly like the in-ledger era rule,
and a contested or foreign claim never discounts. Absent, empty or
unmatched keys change nothing.

A third evidence source joins the same way when the caller supplies the
per-PR merge-queue map `foldMergeEvents` produces from
`metrics/merge-events.jsonl` — `learnFleetOutcomes`'s optional fifth
argument (`mergeQueue`, `owner/repo#n` → evidence). Each verdict's own
unambiguously claimed PR contributes its recorded friction to the
attempt: conflicts, recuts or a conflict `blocked` reason set the attempt's
`mergeDirty` flag, and required-check failures or failed retries set
`mergeFixup`. The flags are additive like `breakage` — the attempt keeps
its merged/closed/reverted state and still counts its merge — and the
fold adds them to the cell's `dirty`/`fixups` totals, so those rates and
the dirty/fixup improvement patterns finally see fleet evidence instead of
only the dispatch log's exclusive `dirty`/`fixup` outcome states.
Non-required check observations, plain retry requests, pending checks and
PRs no verdict claims unambiguously contribute nothing, and absent, empty
or unmatched evidence changes nothing. `phm fleet outcomes` reads the
ledger's bounded tail by default (`--merge-events <file>` overrides) and
passes the fold; `phm improve discover`'s fleet-learning backlog items read
the same bounded tail (`mergeEventsPath` overrides the
`<runsDir>/metrics/merge-events.jsonl` default) so the dirty/fixup
improvement patterns reach the self-improvement backlog. `phm select`
does not consume the friction fields and passes nothing; the fleet
context pack passes the same fold through the shared evidence reader
(`readFleetOutcomeEvidence`) so its recurring-pattern digest sees them.

A fourth evidence source joins the same way when the caller supplies the
standing `owner/repo#n` keys of PRs a red-master incident recorded as the
culprit — `learnFleetOutcomes`'s optional sixth argument
(`breakagePrKeys`). The source is `metrics/red-master.jsonl`, the
RQ-MERGE-THROUGHPUT-2 incident journal `redMasterRow` appends to: each
contract-valid row's `culprit_pr` resolves through
`redMasterBreakageKeys` (improve/merge-bisect-backlog.ts) to the hub
repository's keys under BOTH reviewed labels (`ashlrai/phantom` and its
pre-rename `ashlrai/ashlr-hub` — one repositoryId). The journal names no
repo because its rows describe this install's own merge pipeline, so a
jobs-ledger verdict claimed by exactly that job through its own PR URL
and standing in the set resolves `breakage: 1` on a MERGED verdict —
the merge broke the default branch whether the incident was later
reverted or fixed forward, the failure mode the reverted join cannot
see. The flag is additive like the friction flags: the attempt keeps its
merged/reverted state and merge count while the cell's `breakages`
total rises and the held merge stops counting a `goodMerge`, so
`breakageRate`, the `breakage` improvement pattern and every
good-merge posterior (seat penalties, per-cell routing, selector
ranking) finally see fix-forward breakage instead of reading it as a
clean ship. Only MERGED verdicts carry it — a CLOSED row never counts a
breakage — and absent, empty or unmatched keys change nothing.
`phm fleet outcomes` reads the journal's bounded tail by default
(`--red-master <file>` overrides), `phm select` and
`learned-seat-evidence` (the seat router's pooled penalty) read the same
default path, and `phm improve discover`'s fleet-learning items read it
through `redMasterPath`. The fleet context pack passes the same keys
through the shared evidence reader — its recurring-pattern digest, not
the finished count, is what consumes them.

A fifth evidence source joins the same way when the caller supplies the
per-job WHY tags folded from `metrics/empty-tags.jsonl` —
`learnFleetOutcomes`'s optional seventh argument (`emptyTags`, the
`foldEmptyTags` map `job.empty-tag.v1` receipts produce, written by the
daemon's `empty-tag-sync` job and `phm jobs empty --record`). An
`empty: true` finish close whose job carries a recorded `pool_cap` tag —
the fleet's post-hoc "model limit or quota" verdict — resolves with the
attempt's `poolCap` flag, counted in the cell's `poolCaps` and read by the
`pool-cap` improvement pattern: a quota death the class-derived
`emptyFailures` count cannot name. A recorded `already_done` or
`no_change_needed` tag resolves with `emptyNoop`, counted in the cell's
`emptyNoops` evidence beside the failure counts — a healthy no-op is not
a defect, so no pattern reads it. The tag ledger keeps one verdict per
job, so the first recorded empty close consumes it and a relaunch's
repeated empties never double-count; `blocked`, `unknown` and foreign
tags set neither flag, and absent, empty or unmatched evidence changes
nothing. `phm fleet outcomes` reads the ledger's bounded tail by
default, and `phm improve discover`'s fleet-learning items read it
through `emptyTagsPath` so the `pool-cap` pattern reaches the
self-improvement backlog. `phm select` and `learned-seat-evidence`
pass nothing — the tag only feeds named-cause counts and the pattern
view, never the pooled seat score; the fleet context pack passes it
through the shared reader for the same pattern view.

A sixth evidence source joins the same way when the caller supplies the
per-PR newest cross-review reject stamps `foldCrossReviewRejects`
produces from `<ashlr>/fleet/cross-review.jsonl` — the fleet's journal of
independent cross-model review verdicts on every pull request.
`learnFleetOutcomes`'s optional eighth argument (`reviewRejects`,
`owner/repo#n` → the reject verdict's epoch ms) carries only PRs whose
latest recorded verdict is `reject`: `approve`, `failed` and `skipped`
newest verdicts, conflict-withheld evidence and undated rejects — which
cannot order causality — stay absent. A CLOSED verdict whose own PR URL
is unambiguously claimed by its job and whose key's stamp lands at or
before the verdict's own timestamp resolves with the attempt's
`reviewReject` flag, counted in the cell's `reviewRejects` and read by
the `review-reject` improvement pattern — the review-bounce failure the
generic `closed` state cannot tell from an operator close: the pull
request drew independent rejection and then closed without merging. The
stamp orders causality the same way the standing-revert join does — a
reject recorded after the close cannot have caused it — and only CLOSED
verdicts count: a MERGED verdict that landed after review iteration is
not a failure, and a merge that later reverted is a different failure
the reverted join already names. `reviewRejectRate` reports the count
over the cell's attempts. A companion map joins the same verdicts'
own recorded reason codes: `learnFleetOutcomes`'s optional tenth
argument (`reviewRejectReasons`, `owner/repo#n` → the reject
verdict's recorded codes or null) carries the codes
`foldCrossReviewRejectEvidence` resolves from the same journal tail —
the reviewer's closed-vocabulary labels on exactly the PRs
`reviewRejects` stamps, so the two views can never disagree about
membership. An attempt that resolves with `reviewReject` also carries
the verdict's usable codes — bounded labels only, deduplicated —
tallied per cell in `reviewRejectReasons` (count-descending, capped at
the top eight, `null` when no member recorded a usable list) and named
in the `review-reject` improvement job's task, so the recurring fix
family — a logic defect, a missing test bar, an out-of-scope ask — is
evidence the job text can point at instead of a generic "review keeps
refusing". The map never marks an attempt on its own: it is read only
where the stamp join already fired, an unrecorded or unusable code
list leaves the mark but names nothing, and absent evidence changes
nothing. `phm fleet outcomes` reads the journal's bounded tail by
default (`--cross-review <file>` overrides) and `phm improve
discover`'s fleet-learning items read the same default
(`crossReviewPath` overrides); `phm select` and
`learned-seat-evidence` pass nothing — the count and code tallies feed
named-cause evidence and the pattern view, never the pooled seat
score; the fleet context pack passes them through the shared reader
for the same pattern view.

A seventh evidence source joins the same way when the caller supplies
the per-PR resolved CI first-pass verdicts
`foldMergeEventsCiFirstPass` produces from
`metrics/merge-events.jsonl` — `learnFleetOutcomes`'s optional ninth
argument (`ciFirstPass`, `owner/repo#n` → boolean), the merge queue's
own record of each watched pull request's check observations and the
same verdict the router outcome fold applies to `outcome.ci_first_pass`.
Only resolved verdicts appear upstream: a recorded check failure reads
false, a clean `checks_passed` boundary on uncut, retry-free,
recut-free coverage reads true, and absent, truncated or unproven
coverage has no entry — unknown stays unknown, never a guessed pass or
fail. A verdict whose own PR URL is unambiguously claimed by its job
resolves with the attempt's `ciFirstPass` flag whatever the merge
state — merged, closed and reverted attempts' pull requests all went
through the same recorded checks — counted in the cell's
`ciFirstPassKnown` and `ciFirstPasses` tallies, with
`ciFirstPassRate` reporting passes over known verdicts (`null` when
none recorded). The evidence reaches verdicts the merge-queue friction
flags cannot see: unrelated check failures count a failed first pass,
and clean passes give the cell its only positive CI evidence. The
`ci-failure` improvement pattern fires when recorded first-pass
failures reach the same three-attempt recurring bar, so a seat whose
pull requests keep going red in CI surfaces as named work even when
every affected attempt still reads merged. `phm fleet outcomes` and
`phm improve discover`'s fleet-learning items build the map from the
same bounded merge-events tail they already read (`--merge-events`
overrides the path); `phm select` and `learned-seat-evidence` pass
nothing — the tallies feed named-cause evidence and the pattern view,
never the pooled seat score; the fleet context pack passes them
through the shared reader for the same pattern view.

An eighth evidence source joins without any caller argument — the jobs
ledger's own provider-wall receipts are rows of the same text
`parseJobsLedgerEvents` already parses, the same join learn/propose.ts's
`providerWallReceipt` makes: the session-handoff advisory's `rate-limit`
verdict (schema `session-failover.v1` — a run attempt's log tail matched a
usage-limit pattern AND the attempt failed or produced no usable work) and
the autobackoff scanners' `autobackoff_hold` receipts (a bounded pattern
id — a confirmed usage/quota or auth wall hold written only after the
run's outcome was proven failed or workless). The advisory's
`quota-exhausted` verdict — a pending-job market decision about dispatch,
not a run failure — the slot-throttle `pool` rows — scan-time log-tail
detections that fire on recovered and in-flight runs alike — foreign
schemas, unbounded pattern labels and `RQ-BATCH-*` session ids never join.
The scanners write after the run ends, so a receipt cannot be ordered
against the terminal stamp the way the revert and standing-key joins order
theirs: the fold attributes each receipt to the attempt whose launch era —
its launch line through the line before the job's next launch — contains
it, which covers the post-resolution receipt the scanners normally write.
A closed attempt with any in-era receipt resolves with the attempt's
`wallDeath` flag and `wallCause`, the newest in-era receipt's label — the
advisory's `rate-limit` trigger or a hold's bounded pattern id, the
producers' own words — counted in the cell's `wallDeaths` and tallied per
cause in `wallCauses` (count-descending, label-ascending, capped at the
top eight, null when none recorded) and read by the `provider-wall`
improvement pattern. Only CLOSED resolutions count: a merged or reverted
attempt keeps its verdict because a wall during shipped work is episode
evidence — the same rule the learn propose re-theme applies — and a
receipt outside every recorded attempt era (before the first in-window
launch, inside a later attempt's window, or for a job with no recorded
launch) stays unattributed rather than guessed. `wallDeathRate` reports
the count over the cell's attempts; it is jobs-ledger evidence only — the
dispatch log carries no such rows, so dispatch-dialect cells report 0 —
and like every named-cause count it feeds the pattern view, never the
pooled seat score.

Dead-attempt evidence names why an attempt produced nothing, additively
like the friction flags — the attempt keeps its `closed` state while the
cell's named-cause counts record the reason. An `empty: true` finish
counts the cell's `emptyFailures` only when its empty class is
infrastructure failure: the recorded `empty_class` when it carries the
closed vocabulary, else re-derived from the row's own `exit_code` and
`pool_error` exactly like dispatchd's `classify_empty` — a pool error or
nonzero exit is `error`, a clean zero exit is the healthy `no_diff`
no-op, and a missing exit status is `unknown`. No-op and capture-gap
empties never count, matching the lane penalty's rule that only
infra-failed empties are evidence. The same `empty: true` close also
carries the finish row's own recorded `failure_reason` — dispatchd's
`classify_empty_failure` label naming why the run produced nothing (a
provider wall, sandbox denial, missing tool, launch timeout, exit-status
capture gap or the residual nonzero-exit bucket) — which the cell
tallies per label as `failureReasons`, sorted by count descending then
label and capped at eight entries, `null` when no empty close recorded
a cause. The label joins only in the bounded identifier shape and each
empty close contributes its own row's cause, so a relaunch's repeated
empties count each attempt honestly — unlike the per-job post-hoc tag's
consume-once rule — and the `unknown`-class finishes `emptyFailures`
deliberately skips still record their cause, which is the only signal
those capture gaps ever produce. A `launch_failed`/`launch_terminal`
row — `retry` and `give_up` actions alike, on a solo job or a dead batch
session closing its member attempts — resolves its open assign as
`closed` and counts the cell's `launchDeaths`; batch-member
`task_outcome` requeues and reverted closes are not launch deaths, and a
requeued relaunch is a fresh assign exactly like the attempt count
already treats it. The publish station's own verdict resolves the same
way: reap-one.sh writes a bounded `class` on its `publish` row (`pr`,
`archived`, `empty`, `denied`, `unknown`, `abort_<word>`) and
PUBLISHED-phase rows carry the same field when they record one, and the
fold keeps the newest bounded class per job. An attempt still open at
the end of the window whose newest class is a recorded non-PR
disposition — `empty`, `archived`, `denied` or an `abort_*` gate abort —
resolves `closed` and counts the cell's `publishDeaths`, a recorded
failure carrying the attempt's recorded spend instead of waiting out
the censor horizon or staying pending forever. A recorded `pr` class
vetoes the close — the station already reported a pull request, so only
the reconciler's verdict may resolve the attempt — and `unknown` and
foreign labels record no disposition. A closed attempt whose job carries
a provider-wall receipt inside its launch era additionally counts the
cell's `wallDeaths` — a confirmed usage-limit, quota or auth wall the
generic `closed` state cannot name — while merged and reverted attempts
keep their verdicts. `emptyFailureRate`/
`launchDeathRate`/`publishDeathRate`/`poolCapRate`/`reviewRejectRate`/
`wallDeathRate` report each count over the cell's attempts; all six are
jobs-ledger evidence only — the dispatch log carries no such rows, so
dispatch-dialect cells report 0. Beside `reviewRejectRate`, the cell's
`reviewRejectReasons` tallies the recorded reason codes on those same
reject verdicts per code — evidence for the pattern's task text, never
a rate and never the pooled seat score.

## How it routes

`routeLearnedJob` draws a Thompson sample from a Beta success posterior and a
Gamma cheapness posterior. Success is a merge that did not break main.
Cheapness is the inverse of usage, so the draw favors the cheapest resource
that ships. A cold resource still wins some draws; that is the exploration.

When a resource's observed time to merge is longer than the time left before
its allowance resets, it cannot take the job. Among resources that can finish,
one whose allowance resets sooner gets a higher score, which is the
usage-before-reset balance. A critical job never returns `wait`: if something
can take it now, it is sent there; if nothing can, the action is `nowhere`.

The plain-language reason names the constraint that decided the assignment,
for example `Sent to Devin because CMP Codex resets in 40 min with 5% left.`

`learnedSeatPenalty` turns the same posterior means into seat-router penalties
for one (job type, repo) cell. `learnedFleetSeatPenalty` pools every recorded
cell per resource across models, job types and repos because a seat-router
request carries no fleet job type or repo. It scores the posterior good-merge
rate and includes an allowance cost factor only when every pooled resource
has at least one recorded allowance reading. The cost factor uses the sum
and count of those readings. Jobs-ledger token totals and imputed usage
contribute no allowance evidence. When any resource's allowance is unknown,
all resources are scored on the posterior good-merge rate alone.
Both normalize the same way: the best resource's penalty is 0 and every other
resource's stays inside [0, 1].

`learnedRepoSeatPenalty` is the middle granularity for callers that know the
repo but not the job type: it pools only that repo's cells per resource and
scores them exactly like `learnedFleetSeatPenalty`, but a resource earns a
repo-scoped score only when its repo cells carry at least
`REPO_SEAT_MIN_ATTEMPTS` (3) recorded attempts — thinner records keep the
fleet-wide prior rather than a one-job verdict, and the function returns {}
when nothing clears the floor. Cells key repos by the bare ledger name;
callers pass any identity form and both sides join on the last path segment,
lowercased — the granularity the ledger itself can distinguish.

`learned-seat-evidence.ts` is the production join that was missing: it reads
the same bounded evidence `phm fleet outcomes` folds — the dispatch event
log (first readable canonical candidate, newest 8 MiB tail) and the
jobs-ledger tail (`ROUTER_OUTCOME_LEDGER_LIMIT`), plus the standing revert
keys and the router censor config — through synchronous bounded readers, and
hands `routeSeat` the pooled penalty and a one-line provenance note via
`LeaderSeatDeps.route` (`loadDefaultLeaderSeatDeps`) and via the budget
surface's preview and shadow route calls (`routing/budget-api.ts`), so the
Fleet Router pane ranks seats the way production dispatch does. The
daemon's beside-dispatch shadow (`shadowSeatRouteBeside` in
`daemon/loop.ts`) scores its `routeSeat` call with the same evidence, so
the shadow decision recorded for non-standing dispatches ranks on the
router configuration its evidence-bearing surfaces actually run — a
learned reordering can no longer read as a router-vs-actual disagreement
that never happened. The result
is cached
hands `routeSeat` the pooled penalty and a one-line provenance note. Two
routeSeat consumers supply it: `LeaderSeatDeps.route`
(`loadDefaultLeaderSeatDeps`, which the router gateway reuses) and the
fleet tick's dispatch router (`LiveHooksDeps.learnedSeatEvidence`, default
`learnedSeatRouteEvidence`, spread into the tick's `DispatchRouterContext`
once per `beforeTick` so every `routeWorkItem` call — fleet job dispatch —
ranks seats by the same record, refined per item by `penaltyForRepo`: the
repo's own cells override the pooled penalty for resources with enough
recorded attempts on it (`learnedRepoSeatPenalty`), and a repo with no
usable evidence keeps the fleet-wide prior). The result is cached
for `LEARNED_SEAT_EVIDENCE_TTL_MS` (15 minutes) because planning calls
`route` once per seat variant; a changed `ASHLR_RUNS_DIR` invalidates
immediately. Every read failure degrades to `{ learnedPenalty: {} }` —
missing, unreadable, oversized or non-regular files contribute nothing, so
with no usable evidence the seat ranking is byte-identical to the weights
alone and no note is appended. Penalty keys are fleet resource names; a seat
whose id does not match a recorded resource simply takes no penalty. The
daemon's beside-dispatch shadow (`shadowSeatRouteBeside` in
`src/core/daemon/loop.ts`) reads the same cached evidence so the shadow
journal records the routeSeat configuration production routing actually
runs; its rows carry the same provenance note when evidence exists.

## Improvement jobs

A failure pattern becomes an improvement job when it has happened at least
three times and, for a low merge rate, good merges are the minority. The
`breakage` pattern counts the cell's `breakages` — merges the red-master
journal recorded as the default-branch culprit, whether the incident was
reverted or fixed forward — so recurring main breakage surfaces as
improvement work even when every affected attempt still reads merged; its
rate is the share of the cell's attempts carrying `breakage: 1`. The
`revert` pattern counts the cell's `reverted` attempts — merges the fleet's
own evidence proved did not hold — so recurring undone merges surface as
improvement work even when the cell's held-merge rate looks healthy; its
rate is the share of the cell's attempts that resolved `reverted`. The
`dirty` and `fixup` patterns count both the dispatch log's exclusive
outcome states and the merge-queue friction flags above, so recurring
merge conflicts and required-check failures surface as improvement work
even though every affected attempt still merged. The `empty-failure`,
`launch-death`, `publish-death` and `pool-cap` patterns count the
dead-attempt evidence above at the same three-attempt threshold, so a
seat that repeatedly produces infrastructure-dead finishes, loses
launches before a run starts, keeps dying at the publish station, or
keeps finishing empty on the recorded "model limit or quota" cause
surfaces as named work. The `provider-wall` pattern counts the cell's
`wallDeaths` — closed attempts whose own launch era holds a recorded
provider-wall receipt — so a seat that keeps dying on confirmed
usage-limit, quota or auth walls surfaces as named work even though
every affected attempt reads the same generic `closed`; its task names
the cell's dominant recorded wall causes from `wallCauses`, and its rate
is the share of the cell's attempts carrying the flag. The `empty-cause`
pattern reads the cell's `failureReasons` tally instead: when its dominant
pattern-eligible recorded cause reaches the same three-attempt count —
every recorded label except the residual `agent_exit_nonzero` bucket the
generic `emptyFailures` count already covers — the job names that cause in
its title and task, lists the cell's other recorded causes, and adds the
fix direction the label family implies, so a recurring provider wall,
sandbox denial, missing tool, launch timeout or exit-status capture gap
surfaces as named work even when the class counts cannot see it. Its rate
is the dominant cause's count over the cell's attempts. The
`review-reject` pattern counts the cell's
`reviewRejects` — closed-unmerged verdicts whose own pull request's
newest recorded cross-review verdict was `reject` stamped at or before
the close — so a seat whose pull requests keep dying in independent
review surfaces as named work even though every affected attempt reads
the same generic `closed`; its rate is the share of the cell's attempts
carrying the flag, and its task names the cell's recorded
`reviewRejectReasons` codes — the reviewer's own recorded objections —
when any were recorded, so the job points at the recurring fix family
the codes imply. The `ci-failure` pattern counts the cell's recorded
first-pass CI failures — `ciFirstPassKnown` minus `ciFirstPasses` — so
a seat whose pull requests keep going red in the merge queue's own
check observations surfaces as named work even when every affected
attempt still reads merged; its rate is the failed share of the
recorded verdicts. All of these fire alongside the low-merge pattern
when good merges stay the minority. The `slow-merge` pattern is the one
efficiency signal: it reads the cell's recorded `meanMinutesToMerge`
against the merges-weighted mean of its own job type's cells — a cell
fires when it recorded at least three merges (`SLOW_MERGE_MIN_MERGES`)
and its mean merge minutes reach three times that baseline
(`SLOW_MERGE_RATIO`), so a seat whose work ships but lands far slower
than its job type's fleet pace surfaces as named work even when every
attempt reads merged; a job type with no timed merges contributes no
baseline and a lone cell is its own baseline, so neither can flag.
Its rate is the cell's own mean minutes to merge, which ranks the
slowest outlier first inside the pattern. The jobs are data. This
module does not enqueue them, spend, or merge.

## Surfaces

`phm fleet outcomes` and `phm fleet outcomes route` print the view. `--json`
is the same object the CLI and desktop read from
`src/core/routing/outcome-learning.ts`. Route mode adds `route` (the
`routeLearnedJob` assignment) and `seatPenalty` — the `learnedSeatPenalty`
per-resource penalties pooled over the same (repo, jobType) cells the route
matched, lower is better with the best resource at 0; it is `null` in
report mode and an empty map when no finished job on the pair is on record.
The fleet context pack
(`phm fleet context-pack build`) folds the same sources through
`learnFleetOutcomes` — the dispatch log plus the jobs-ledger tail (the
dispatch log alone carries no stamped outcome lines, so the ledger is
what makes the count real; a missing or unreadable ledger degrades to
dispatch-log evidence and `sources.metrics` reports the ledger's
health), the standing revert keys its merges section already resolves,
and the same side-ledger evidence bundle `phm fleet outcomes` and
`phm improve discover` read through the shared
`readFleetOutcomeEvidence` helper (merge-queue friction and CI
first-pass verdicts, red-master breakage keys, empty-tag WHY tags and
cross-review rejects — each degrading to absent evidence independently,
never a failed pack). Its fleet row reports the fold's `finished`
count and a bounded `patterns` digest: up to three of the view's
improvement jobs — the recurring failure patterns the fleet's own
recorded evidence keeps producing — with patterns recorded on the
pack's own lane leading and the view's severity order filling the
rest. Each pattern row names `pattern`, `resource`, `model`, `repo`,
`jobType` and `attempts` (the recurrence count); rates stay with
`phm fleet outcomes`, whose units differ per pattern. Its `merges`
section reads the same ledger tail for MERGED verdicts (reconciler terminal
rows and the merged/outcome dialects, newest first, one row per job with
job, PR, repo, lane and stamp) ahead of any stamped merge lines still
present in the events log; without the ledger the section keeps only those
stamped lines. A verdict whose recorded revert evidence proves the merge
did not hold carries `reverted: true` — the same two sources and era rule
the outcome folds apply: in-ledger revert evidence (`hasRevertEvidence`)
stamped at or after the verdict's own stamp, or a standing
`owner/repo#n` key from `improve/revert-outcomes.jsonl` claimed by exactly
that job through the verdict row's own PR URL. Revert evidence older than
the verdict belongs to an earlier merge era and leaves the merge a fresh
held merge, absent or unmatched keys change nothing, a contested or
foreign claim never resolves, and a verdict with no job id stays unmarked
rather than guessed.

## Skill-use report window

`ReadSkillRecordsOptions.asOfMs` is an optional inclusive upper bound in
Unix milliseconds for bounded ledger reads. The reader excludes UTC
partitions starting after that bound and rows timestamped after it before
applying file and row limits or checking skill-use event-ID conflicts.
Complete corpus reads ignore the window options. Fleet status and skill
outcome reports supply their report timestamp as the upper bound.
