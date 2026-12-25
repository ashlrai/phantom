# Phantom Bots

`agents/phantom-bot.ts` exports `phantomBotSchema`, `PhantomBot` and
`parsePhantomBot(value)` for strict provider-neutral `phantom-bot.v1` metadata.
`lanePolicy` uses queue requirements, rejects metered cost and lane/provider pins,
and defaults max cost to included. `listPhantomBots(home?)`,
`readPhantomBot(id, home?)`, `planPhantomBot(value, home?)` are read-only;
planning refuses existing ids. `writePhantomBot(value, home?)` exclusively creates
a private record. `explainPhantomBot(bot, runs?, now?)` returns primitives,
strict master-router eligibility, primary decision, fallback plan, rejected lanes
with master reason codes and posture evidence; no model calls, dispatch or writes.
`cli/bots.ts::runBotsCli(argv, out?, home?)` returns 0 on success, 1 on error/refusal.
Creation requires `--dry-run` and never calls the writer.

## Reward backlog evidence

`foldRewardJournal(text, nowMs, windowMs)` and `rewardCells(fold)`
(`src/core/improve/reward-backlog.ts`) expose `days` for all in-window
reward rows and `notHeldDays` for rows with `merged: false`, both based on
the UTC date of `recordedAt`. The latter supplies the recurrence day gate
and the dates quoted in discovery briefs.

## Fleet lane ledger

`parseUsageJournals(texts, asOfMs?)` (`src/core/fleet/lane-console.ts`) selects
the latest journal row per pool. The optional cutoff is inclusive and uses
epoch milliseconds. Rows after the cutoff are omitted without counting as
malformed. With no cutoff, all observation times are eligible.

`laneSupplyLane(view, nowMs, openRows?, launchHeadroom?)`
(`src/core/fleet/lane-supply.ts`) accepts an optional projected launch headroom.
Zero suppresses idle alarms and null preserves unknown headroom. When the
argument is omitted, the lane's target and running count supply headroom.
A lane reads out-of-usage when its badge `health.state` is `drained` or its
credit percent is spent.

`launchQuotaSpent(budget)` (`src/core/fleet/lane-console.ts`) mirrors the
launch gate's quota verdict for one `status.budget` entry: the minimum of the
`weekly_used_pct` remainder and `credits_remaining` over finite readings,
spent at zero or below — the same readings `work_market` refuses on
(`quota_exhausted`), with no freshness gate of its own. Missing or
non-numeric readings keep the lane unjudged.

`readStarved(...)` returns `StarvedRead.waiting_elsewhere` as a count of READY
rows hinted to held or drained lanes when any lane is starved. An unknown READY
count on a held or drained lane makes the total null — starved or not, since
the count itself is what is unknown. A snapshot with no starved lanes and a
known total returns zero. `noticeText(line, waitingElsewhere)` accepts a
nullable total and mentions waiting work only for a positive count. The CLI
returns null for `waiting_elsewhere` when the starvation snapshot is
unavailable.

`unfedTickLanes(row)` (`src/core/fleet/unfed-market.ts`) reads a decoded
`unfed_capacity` snapshot and returns its usable lane observations as
`{ lane, slots, blocked }`. Each observation requires positive headroom
and waiting work, and must agree with any recorded queue total and paired
running and target counts. Held lanes are excluded. Callers validate the
journal envelope and use the last usable snapshot for each tick timestamp.

`marketHintIsOpen(hint, knownLanes)` (`src/core/fleet/unfed-market.ts`)
answers whether a market-resolved lane hint reads as lane-open supply for
the caller's lane set (status.json's lanes): the market's `choose()` gives
a hint naming no lane in its view the same eligibility and ranking as an
open row — journaled `unknown_preference`, never hinted supply — so every
supply reader counts it as shared supply; the local-execution hints
(`codex-local`, `omlx`) are the exception and stay dead supply when their
lane is absent. `hint` is a resolved non-empty hint; callers bucket
`null`/empty themselves.

`foldLaneRewardAttempts(text, asOfMs?)` (`src/core/fleet/lane-reward.ts`)
accepts an inclusive millisecond cutoff for receipts and terminal timestamps.
The cutoff also applies to PR URL claims before ownership is resolved. Omitting
it folds the entire supplied text. Receipts without a parseable timestamp
remain eligible. A folded attempt has `outcomeDisputed: true` and a null
`outcome` when terminal receipts disagree at its latest recorded outcome
timestamp. The optional flag is absent once a newer dated verdict resolves it.

`parseJobsJsonl` (`src/core/fleet/lane-console.ts`) adds an optional
`LaneLedgerEvent.mergedAt` when a merge row carries a readable timestamp
with a timezone. The lane snapshot uses it for the merge window and falls
back to `at` when absent. `at` continues to carry the event timestamp.
Ledger timestamps accept `Z` and `±HH:MM`/`±HHMM` offsets — dispatchd writes
the colon-less form. Merge and launch rows that name no pool resolve their
lane through the same job's earlier ledger rows (last write wins) after the
queue's job→pool lookups, so outcome receipts still count per lane.
`sources.ledger.mergeWindow` reports whether the retained ledger bytes
provably cover the whole merge window: `complete` (a truncated tail still
counts when its first retained event predates the window and no rows were
dropped), `partial` (a zero merge count is unknown, not zero) or `absent`.
`mergesPerHour` is null exactly when no merge was observed and the window is
not `complete`.

`getFleetLaneSnapshot` exposes `mergesInWindow` on `FleetLaneSnapshot`.
It counts observed merges across lanes, including receipts with a PR or job
identity and no resolvable lane. Duplicate receipts fold by PR, then job.
The count is `null` unless the retained ledger provably covers the merge window.
`FleetLaneSnapshot.sources.dispatcher` reports the state of the dispatcher
running counts in `status.json`. `healthy` requires a tick at or before report
time and less than five minutes old, plus a nonempty lane map whose running
counts are all nonnegative safe integers. `missing` means the reader obtained
no file contents. Other snapshots are `degraded`. `FleetLaneSnapshot` carries
`readOnly: true`: the projection only reads queue, ledger, usage and budget
sources and writes nothing, matching the marker the sibling fleet read
reports set on their --json envelopes.

`parseReadyTsv` returns `unhintedRows` entries with `id`, `repo` and `tier`
for validated lane-open rows: dispatcher jobs whose resolved hint is open,
and status-first `READY` rows (`READY job lane tier repo prompt`) from
tolerant exports whose lane cell is empty — the same lane-open supply the
generic positional reader attributes to a named lane when one is present.
Its optional `routerQueue` argument
carries `queue/router-queue.md` text so a spec-less (five-column) dispatcher
row resolves its lane through the same `(attrs)` envelope the work market
reads — `preferred_lane` (or `lane`/`pool`) wins over the lane column, an
envelope naming no lane stays lane-open, and a malformed envelope or lane
cell is `invalid_requirements`, never supply. Without it the lane column
alone decides. The optional third argument `uniqueReady` defaults to `false`.
When true, the parser keeps the first valid READY row for each job ID across
hinted and lane-open rows in file order. Rows without an ID and rows with
other statuses retain their usual handling. `readyRowsForDepth`
(`src/core/fleet/leader-board.ts`) returns rows with a `status` and optional
`tier` for the tier tally, including lane-open jobs as `READY`, with READY
job IDs deduplicated by the parser. Its optional second argument passes
`queue/router-queue.md` text to the same requirements resolver.
An unreadable or oversized router queue leaves the tier tally unknown; a
missing file does not.

`parseReadyTsv` also returns `truncated`: true when its row bound stopped the
scan before the file's end, so every count it returns covers only a prefix of
the queue. Consumers must degrade — a `degraded` source state or an `unknown`
read — never present the prefix totals as exact. `readyRowsForDepthReport`
returns `{ rows, truncated }` for the tier tally, which reports
`queueDepthByTier` null on a truncated parse. `parseReadyRowsReport`
(`src/core/fleet/ready-row-edit.ts`) is the positional queue parser's report
form with the same flag; `rewriteReadyRows` refuses to commit a truncated
parse rather than drop unparsed rows, `phm queue` steering refuses with
`queue-too-large`, and `phm fleet reassign` refuses with the same code.
`readyTsvHeader(cells)` returns the canonical column map for a recognized
queue TSV header, or `null` for a data row. `conflictingPrIds(readyTsvText)`
reads rebase identifiers from the job ID field, including parked rows.
`outsidePrHourlyCounts(outcomes, closures, nowMs)`
(`src/core/fleet/leader-board.ts`) counts the outside-PR journal's deduped
rows inside the trailing hour — in-window outcome rows are merges, and a
closure superseded by a same-key in-window merge never counts; stamps that
do not parse or sit past the skew are skipped. The board's `outside` field
carries the read state and the two counts, null unless the journal read
succeeded.

`findStarvedLanes(statusJson, readyTsv, routerQueue?, now?, market?, diskGuarded?)`
(`src/core/fleet/lane-starve.ts`) accepts `null` for a missing ready snapshot
and an optional `router-queue.md` text that resolves spec-less dispatcher
rows' requirement envelopes. When supplied, `now` (epoch milliseconds) requires
a parseable `last_tick` within the inclusive 60-second window ending at `now`.
The live CLI supplies it and exits 2 if the snapshot fails this check.
The optional `market.hold` text contains whitespace-separated lane names
from the runs directory's `HOLD` file. Those lanes are omitted from the
verdict while queue attribution stays intact. A missing file means no
operator holds; an unreadable file makes the live CLI exit 2.
Dispatcher rows count toward the lane the work
market's hint resolves to — requirements `preferred_lane`, else the lane
column — while an explicit `null` or empty lane cell is lane-open shared
supply reported once as `openRows`, a hint naming no lane in the status
set is open-equivalent supply the market routes under an
`unknown_preference` override and counts the same way (the local-execution
hints `codex-local`/`omlx` excepted: with their lane absent they are
`local_execution_required` dead supply everywhere, never open work), and a
row the market would reject is
dead work, never counted; rows in other ready.tsv dialects keep the
tolerant lane-column read. `readyMarketLine(line, routerQueue?, promptTexts?, admission?, retryBlocks?, emptySkips?, deadJobs?, worktrees?, activeAttempts?, duplicateRequests?, repoPauses?, recoveryWaits?, terminalNoops?, precheckSkips?, launchHolds?, parks?, recuts?, targetWaits?, inflight?)`
(`src/core/fleet/unfed-market.ts`) is the shared per-line verdict behind
`parseReadyMarketRows`: `null` when the line is not a dispatcher market row,
`'invalid'` when the market would reject it, else the resolved row whose
`hint` is `null` for lane-open supply. `promptTexts` optionally maps job ids
to their prompt bodies so an envelope-less row's `sizeHint` resolves through
dispatchd's `_size_hint` prompt-file leg (`promptSizeHint`); a job absent
from the map keeps an unmodelled null size hint. `admission` optionally
carries dispatchd's candidate-gate verdicts (`ReadyAdmission`, keyed by
`readyAdmissionKey(repo, prompt)`) — the repo clone under
~/Projects/ashlrai, the prompt cell's realpath under the literal
queue/prompts/ prefix and the prompt file itself that the dispatcher probes
before requirements() — so a rejected pair is `'invalid'` here exactly
like dispatchd's `bad` count; absent keeps the gate unmodelled.
`retryBlocks` optionally carries dispatchd's per-job empty-retry lane
blocks (`ReadyRetryBlocks`, keyed by job id to a lane -> failure-reason
map) onto each row's `retryBlocks` field — null both when the caller
supplied no evidence and when the job has no live blocks, which
`derivedRowCodes` reads identically; absent keeps the gate unmodelled.
`emptySkips` optionally carries dispatchd's job-level empty-gate decline
codes (`emptyGateSkips`, keyed by job id to the recorded reason) onto
each row's `emptySkip` field — null both when the caller supplied no
evidence and when the job has no live verdict; a live verdict makes
`derivedRowCodes` emit the recorded reason on every lane view instead of
`deferred_after_selection`, so the row never counts as feedable or
launchable; absent keeps the gate unmodelled.
`deadJobs` optionally carries dispatchd's pre-market dead-supply drop
codes (`readReadyDeadJobs`, keyed by job id to `recovery_superseded`,
`recovery_done`, `retired`, `result_pr`, `result_empty` or
`batch_leased`) onto each row's `deadCode` field —
null both when the caller supplied no evidence and when the dispatcher
has no recorded drop for the job; a live code makes `derivedRowCodes`
emit it on every lane view instead of `deferred_after_selection`,
superseding even an `emptySkip` verdict since dispatchd drops the row
before the empty gate can run, so the row never counts as feedable or
launchable; absent keeps the gate unmodelled.
`worktrees` optionally carries dispatchd's finished-worktree deferral
codes (`readReadyWorktrees`, keyed by job id to `worktree_pending_reap`)
onto each row's `worktreeCode` field — null both when the caller
supplied no evidence and when the job carries no live mark; a live code
makes `derivedRowCodes` emit it instead of `deferred_after_selection`
on every lane view where the row would otherwise defer, so the row never
counts as feedable or launchable there. dispatchd consults the mark
after market selection, quota pacing and the codex-local scope gates —
a pacing-blocked row keeps `quota_pacing` and a row carrying rejections
was never chosen — while an `emptySkip` or `deadCode` verdict keeps its
earlier dead-supply precedence; absent keeps the gate unmodelled.
`activeAttempts` optionally carries dispatchd's ACTIVE_LAUNCHES
membership (`activeLaunchJobs`, a ReadonlySet of job ids) onto each
row's `activeAttempt` field — null both when the caller supplied no
evidence and when the job has no live attempt; a live membership makes
`derivedRowCodes` emit `active_attempt` on every lane view instead of
`deferred_after_selection`, ahead of the dead-supply, empty-gate,
pacing and worktree verdicts dispatchd's pre-market check precedes —
except the `recovery_superseded`/`recovery_done` dead codes, which
dispatchd's claude-recovery drop evaluates before ACTIVE_LAUNCHES and
which therefore keep their own earlier precedence — so
the row never counts as feedable or launchable; absent keeps the gate
unmodelled.
`duplicateRequests` optionally carries dispatchd's duplicate-request
owners (`readReadyDuplicateRequests`, a job id -> owner job id map built
from the jobs ledger's `request_hashes` claims intersected with
`activeLaunchJobs`) onto each row's `duplicateOwner` field — null both
when the caller supplied no evidence and when no live claim owns the
job's request hash; a live owner other than the row's own id makes
`derivedRowCodes` emit `duplicate_request` on every lane view instead
of `deferred_after_selection`, after the `retired` dead-supply verdict
and before the RESULT/lease codes dispatchd checks the digest between,
beside any genuine market rejections, so already-claimed duplicate work
never counts as feedable or launchable; absent keeps the gate
unmodelled.
`repoPauses` optionally carries dispatchd's repo-priority pause verdicts
(`readReadyRepoPauses`, a ReadonlySet of job ids) onto each row's
`repoPaused` field — null both when the caller supplied no evidence and
when the job's repo is not paused; a live verdict makes `derivedRowCodes`
emit `repo_paused` on every lane view instead of `deferred_after_selection`,
ahead of every other per-row gate verdict since dispatchd checks
`repo_priority(repo_key(repo)) == "pause"` first in its claim loop —
before the claude-recovery drop, ACTIVE_LAUNCHES, retired(), the
recut/duplicate/RESULT/lease checks, the empty gate and market selection —
so a paused repo's rows never count as feedable or launchable; absent
keeps the gate unmodelled.
`recoveryWaits` optionally carries dispatchd's parent-active deferrals
(`readReadyRecoveryWaits`, a ReadonlySet of job ids) onto each row's
`parentActive` field — true only for undone `-CR1` recovery children
whose parent is provably still active (`.reaping`, ACTIVE_LAUNCHES or a
live wt/<parent> dir; the ps-derived `alive`/`publishing` legs stay
unmodelled, a lower bound, never a guessed wait) — null both when the
caller supplied no evidence and when no modelled leg holds the parent; a
live verdict makes `derivedRowCodes` emit `parent_active` on every lane
view instead of `deferred_after_selection`, after the
`recovery_superseded`/`recovery_done` dead codes dispatchd evaluates
before it and before the `active_attempt` verdict it precedes, beside
any genuine market rejections, so a waiting recovery child never counts
as feedable or launchable; absent keeps the gate unmodelled.
`terminalNoops` optionally carries dispatchd's DONE-NOOP candidate
verdicts (`readReadyTerminalNoops`, a job id -> reason code map — the
ledger-fold prediction unioned with the launch fill's recorded
DONE-NOOP `outcome`/`launched:false` rows carrying a terminal
PR-state reason) onto
each row's `terminalCode` field — `already_merged` for a ready row whose
job already has a merged_jobs receipt, or `target_pr_merged` /
`target_pr_closed` / `source_prs_terminal` when `terminal_target` proves
every explicit target or LAND source PR reached a terminal state in the
fresh `admission_history` pr_states fold — null both when the caller
supplied no evidence and when the job is not terminal; a live verdict
makes `derivedRowCodes` emit the recorded reason on every lane view
instead of `deferred_after_selection`, before even the `repo_paused`
verdict since dispatchd removes DONE-NOOP rows from the candidate set
before the market ranks them, ahead of the repo-priority pause in its
claim loop, so already-landed work never counts as feedable or
launchable; absent keeps the gate unmodelled.
`precheckSkips` optionally carries dispatchd's coded precheck/dupcheck
DONE-NOOP declines (`precheckGateSkips`, a ReadonlySet of job ids whose
newest live skip-gate ledger verdict is a coded `skipped_empty`/
`precheck_skip` row — the decline dispatchd's launch fill records after
the empty gate and batch formation, the last per-job gate before claim)
onto each row's `precheckSkip` field — null both when the caller
supplied no evidence and when the job holds no live decline; a live
verdict makes `derivedRowCodes` emit `precheck_skip` on every lane view
instead of `deferred_after_selection`, after the empty gate's earlier
verdict when both stand and before the pacing/worktree verdicts the row
never meaningfully reaches, beside any genuine market rejections, so
dispatcher-declined work never counts as feedable or launchable; absent
keeps the gate unmodelled.
`launchHolds` optionally carries dispatchd's launch_hold verdicts
(`readReadyLaunchHolds`, a job id -> `launch_retry_wait`/
`launch_gave_up` map) onto each row's `launchHold` field — null both
when the caller supplied no evidence and when the job carries no live
hold. dispatchd checks the hold right after the finished-worktree mark
and before the parked and repair-freshness checks, so only
market-chosen, pacing-admitted, worktree-clear rows reach it: a live
verdict makes `derivedRowCodes` emit the recorded code instead of
`deferred_after_selection` on every lane view where the row would
otherwise defer — `launch_retry_wait` while the job's
queue/launch-retries.json entry still backs off toward `retry_at`,
`launch_gave_up` once its bounded attempt budget is spent and the row
drops out of ready.tsv — and the row never counts as feedable or
launchable there, while pacing, worktree and every earlier verdict keep
their precedence; absent keeps the gate unmodelled.
`parks` optionally carries dispatchd's precheck park verdicts
(`readReadyParks`, a job id -> lane map) onto each row's `parkedLane`
field — the lane whose normalized-line key still matches the job's
queue/precheck-parked.json entry while its `retry_at` backoff is
future. dispatchd checks the park right after launch_hold and before
the repair/land freshness checks, so only market-chosen,
pacing-admitted, worktree-clear, hold-clear rows reach it: a live
verdict makes `derivedRowCodes` emit `precheck_parked` instead of
`deferred_after_selection` — but only on the matching lane's view,
because `park_key` hashes the normalized line with the market's chosen
lane inside it, so the park holds only while dispatchd re-chooses that
lane — and the row never counts as feedable or launchable there, while
pacing, worktree, launch_hold and every earlier verdict keep their
precedence. The verdict is null both when the caller supplied no
evidence and when the key no longer matches or the backoff is due —
absent keeps the gate unmodelled.
`recuts` optionally carries dispatchd's recut admission verdicts
(`readReadyRecuts`, a job id -> `recut_already_merged`/
`recut_in_flight` map folded from queue/recut-loop.jsonl plus the
jobs-ledger merged_jobs receipts and ACTIVE_LAUNCHES) onto each row's
`recutCode` field — only the literal `phantom` repo column reaches
dispatchd's `RecutAdmission.decide`, and a job never defers against
itself. A live verdict makes `derivedRowCodes` emit the recorded code
on every lane view instead of `deferred_after_selection`, after
`retired()` and before the duplicate-request, RESULT/lease and
empty-gate verdicts dispatchd evaluates only after the check passes,
so merged or still-owned recut work never counts as feedable or
launchable; absent keeps the gate unmodelled.
`targetWaits` optionally carries dispatchd's fix_main/drain
same-target in-flight deferrals (`readReadyTargetInflight`, a job id
-> `fix_main_in_flight`/`drain_in_flight` map) onto each row's
`targetWaitCode` field. dispatchd rebuilds `fix_main_repos` and
`drain_targets` from its `alive` process set each tick — alive
`RQ-FIX-MAIN-*` jobs hold their `_job_repo`, other alive jobs hold
their `drain_target` `(repo, pr)` — filtered to jobs with no `.rc`
exit status and no RESULT publish line, then defers a ready
fix-main row whose repo joins the first set and a ready drain row
whose `(repo, pr)` joins the second before the market chooses. The
replay approximates `alive` from the queue/run `.dispatched` grace
marks and `.reaping` exclusions plus the runs-root `.base` records —
the ps/lsof process legs, the publishing set and the retain legs'
recency/merge conditions stay unmodelled — so the wait sets can miss
a job only its process proves and can keep a released one whose
`.base` the reaper has not collected yet; `ACTIVE_LAUNCHES` is not a
member source, matching dispatchd. A live verdict makes
`derivedRowCodes` emit the recorded code on every lane view instead
of `deferred_after_selection`, after the dead-supply codes and before
the empty-gate, pacing and worktree verdicts the pre-market check
precedes — a live `.diskguard` mark still rewrites it to the observed
`disk_guarded` — beside any genuine market rejections, so
same-target work never counts as feedable or launchable while its
sibling runs; absent keeps the gate unmodelled.
`inflight` optionally carries dispatchd's post-choose own-job in-flight
deferrals (`readReadyInflight`, a job id -> `job_in_flight` map) onto
each row's `inflightCode` field. dispatchd re-checks
`j in alive or j in reaping or j in publishing` right after the market
chooses a lane — ahead of the omlx, pacing, codex-local, worktree,
launch-hold, parked, freshness, empty-gate, batch and precheck legs —
and defers a chosen row whose own job is still live. The replay folds
the queue/run `*.reaping` markers and `*.dispatched` grace marks
verbatim plus runs-root `*.base` records still lacking a RESULT publish
line; the ps/lsof process legs, the publishing set and the retain
legs' merge-fold and artifact-freshness conditions stay unmodelled, so
the verdict is the same bounded approximation the sibling target gate
carries. A live verdict makes `derivedRowCodes` emit the recorded code
on every lane view instead of `deferred_after_selection` — only on
rows the market passed, ahead of the pacing, worktree, launch-hold and
park verdicts dispatchd consults after the check clears — beside any
genuine market rejections, so in-flight work never counts as feedable
or launchable; absent keeps the gate unmodelled.
`readReadyAdmission(root, ready, routerQueue?, options?)`
(`src/core/fleet/ready-admission.ts`) computes those verdicts from the live
filesystem and returns `undefined` off the dispatchd host (no
~/Projects/ashlrai checkout root) or without ready text, which every
consumer reads as unmodelled. `readReadyRetryBlocks(root, ready,
routerQueue, jobsText, options?)` (`src/core/fleet/empty-retry.ts`) computes
the retry blocks the same way dispatchd's `empty_retry_blocks` does —
latest claim/finish per job from the jobs ledger, an `empty` finish inside
24 hours with a typed provider/sandbox failure reason blocking its lane
for a matching `task_hash`/`prompt_hash` identity bound through the repo
clone's `refs/remotes/origin/HEAD` and the row's own prompt cell, plus the
`<job>.log` tail backfill that stamps `empty_capability_gh_unavailable` —
and returns `undefined` under the same unmodelled conditions (no ready
text or jobs ledger, or no ~/Projects/ashlrai checkout root); a repo whose
`origin/HEAD` does not resolve contributes no blocks, matching
dispatchd's fail-open identity. Its `io` seams (`isDirectory`,
`readPrompt`, `statFile`, `readTail`, `gitBase`) keep the whole read
hermetic. `readReadyDeadJobs(root, ready, routerQueue, runEntries,
options?)` (`src/core/fleet/ready-dead.ts`) computes the dead-supply
drops dispatchd applies before the market sees a row — `recovery_superseded`
for a job that owns a `queue/claude-recoveries.json` entry (superseded by
its `-CR1` child) and `recovery_done` for a `-CR1` child whose recovery
already finished, both from the same recoveries file dispatchd builds
`recovery_children`/`j in recoveries` from; `retired` from
queue/RETIRED plus `- RETIRED` router-queue.md lines, `result_pr` from a
publish receipt whose last RESULT line starts `RESULT PR`,
`result_empty` from a `RESULT EMPTY` receipt on an `RQ-DRAIN-<repo>-<pr>-
<sha>` job, and `batch_leased` from a `queue/run/<job>.batched` lease —
in dispatchd's first-match order, reading only runs-root files so it
evaluates on any host; a missing input degrades only its own leg. The
claude-recovery drop precedes retired()'s fail-close, so a null
router-queue returns the recovery verdicts alone rather than an empty
map, while every later leg still fails closed for the whole tick. It
returns `undefined` without ready text, and its `io.readText` seam keeps
the read hermetic.
`readReadyWorktrees(root, ready, routerQueue, options?)`
(`src/core/fleet/ready-worktree.ts`) computes the finished-worktree
deferral dispatchd applies after market selection — a job whose
`~/Projects/ashlrai/wt/<job>` directory still exists records
`worktree_pending_reap` unless `queue/keep.txt` names it (the one-shot
supervisor pass consumed at launch) or its publish receipt's last RESULT
line is neither `RESULT PR` nor `RESULT EMPTY` (PUBLISH-ABORT, FAIL and
friends mark work the supervisor still owns). The wt/ probes need the
dispatchd host's checkout root, so it returns `undefined` without
~/Projects/ashlrai or ready text like `readReadyAdmission`; an absent or
unreadable keep.txt reads as empty and a missing receipt as no RESULT
line, matching dispatchd's `rd()` defaults, and its `io.isDirectory` /
`io.readText` seams keep the read hermetic.
`readReadyDuplicateRequests(ready, routerQueue, jobsText, options?)`
(`src/core/fleet/duplicate-request.ts`) computes those owners the way
dispatchd's launch fill does — `request_hash` (a byte-exact port of
`launch_precheck.request_hash`, including the `ensure_ascii` JSON
encoding and Python's code-point `.` semantics) over each surviving
row's repo cell, sorted non-scheduling attrs, task text and prompt
before/after context, then the jobs tail's last `claim` row per
ACTIVE_LAUNCHES member supplies the claimed hash -> owner map — and
returns `undefined` without ready text or a jobs ledger; dispatchd's
owner set also includes host-process `alive` members the ledger cannot
see, so a duplicate owned only by process liveness stays unmodelled,
and a prompt cell that does not resolve contributes no verdict for its
row, matching `rd()`'s fail-open read; its `io.readPrompt` seam keeps
the read hermetic. `readReadyRepoPauses(root, ready, routerQueue?,
options?)` (`src/core/fleet/ready-repo-pause.ts`) computes those paused
job ids from the dispatcher's own published verdict —
`queue/repo-shares.json`'s per-repo `priority` field, the same nudge
`work_market.repo_priority` returned when `repo_shares` scored the
market — folded through `repoKey`, a byte-exact port of
`work_market.repo_key` (lowercase, prepend `ashlrai/` to a slash-free
label, keep only a fullmatching owner/name), onto each surviving row's
raw repo column with dispatchd's first-valid-row `seen` dedup. The
shares file is a runs-root read like the other market inputs, so the
gate evaluates on any host with a runs directory; an absent,
over-bound or shapeless snapshot yields `undefined` — unmodelled,
never a guessed pause — while a parsed snapshot pauses exactly the
repos it marks `pause`. Its `io.readText` seam keeps the read
hermetic. `readReadyRecoveryWaits(root, ready, routerQueue, runEntries,
activeAttempts, options?)` (`src/core/fleet/ready-recovery-wait.ts`)
computes the parent-active deferrals dispatchd applies right after the
claude-recovery drop — the job ids of undone `-CR1` recovery children
whose parent is still active — folding the same
`queue/claude-recoveries.json` relations, the caller's queue/run
listing (`*.reaping` markers), the ACTIVE_LAUNCHES set and, on the
dispatchd host only, a `~/Projects/ashlrai/wt/<parent>` directory probe.
The `alive`/`publishing` legs of dispatchd's parent union come from its
`ps`/`lsof` process scan, which the runs root never publishes, so those
parents stay unmodelled — the verdict is a lower bound on dispatchd's
wait set. It returns `undefined` without ready text and also when
undone children exist but none of the three legs is observable on the
host; an absent or malformed recoveries file yields no children and an
empty set, matching dispatchd's `{}` read. Its `io.isDirectory` /
`io.readText` seams and `home` option keep the read hermetic.
`readReadyTerminalNoops(ready, routerQueue, jobsText, nowMs, options?)`
(`src/core/fleet/ready-terminal.ts`) computes those DONE-NOOP verdicts
the way dispatchd's candidate pass does — `merged_jobs` over the same
jobs-ledger tail folds each `outcome`/`MERGED` receipt into repo-scoped
(`repo.removeprefix("ashlrai/")`) and fleet-wide (repo-less) job sets,
while `admission_history`'s pr_states fold keeps each outcome row's PR
URL -> MERGED/CLOSED/OPEN state under a timezone-aware, non-future
timestamp with MERGED sticky and CLOSED/OPEN decaying to `unknown` after
300 s — then `terminal_target` (a byte-exact port of
`launch_precheck.terminal_target`, `is_land_job`, `land_sources` and
`repair_target`) reads each surviving row's own prompt cell for the
explicit `pr=` envelope targets, the `RQ-DRAIN-<repo>-<pr>-<sha7>` id leg
and LAND source sets. Every valid market row is evaluated in ready
order — dispatchd's `for f in cand` has no `seen` dedup, so a job id
retires when ANY of its rows is terminal and the last terminal row's
reason wins — and only rows that survive the already-merged leg pay a
prompt read, matching `rd()`'s fail-open `''` on an unreadable cell; a
prompt-derived verdict simply stays unmodelled for that row. It returns
`undefined` without ready text or a jobs ledger to fold and an empty map
when nothing is terminal; its `io.readPrompt` seam keeps the read
hermetic. The returned map also unions `terminalNoopRecords(jobsText, nowSec)` —
the launch fill's own logged DONE-NOOP `outcome`/`launched:false` rows
whose `reason` is a terminal PR-state code (`already-merged` normalized
to `already_merged`, `target_pr_merged`, `target_pr_closed`,
`source_prs_terminal`), the live-`gh`-verified verdicts the bounded
pr_states fold cannot see; irreversible merge verdicts stay sticky while
close-based verdicts (`target_pr_closed`, `source_prs_terminal`) require
a valid, non-future timestamp within 300 s of `nowSec` so a historical
close never hides reopened work. The prediction keeps its reason on a
conflict and a recorded verdict only fills a ready-row gap, superseded
by any later claim/launch or resolution receipt.
`findStarvedLanes` returns
`{ lanes, openRows, openFiller, openReal }`, and its lanes plus the
`fleet.lane-starve.v1` CLI report expose `ready`, `filler`, and `real` as
nullable counts and `open_rows` split into `open_filler`/`open_real` (report:
`open_filler`/`open_real`) under the same `FILLER_ID` rule — lane-open supply
counts filler and real work separately, never a guessed zero. An empty
snapshot yields numeric zeroes.
The optional `market` argument carries the dispatcher's market inputs
(`slots`, `models`, `budget`, `adaptive`, `hold`, `routerQueue`,
`batchSessions`, `claudeRecoveries`, `resourceLive`, `promptTexts`,
`admission`, `retryBlocks`, `emptySkips`, `deadJobs`, `worktrees`,
`activeAttempts`, `duplicateRequests`, `repoPauses`, `recoveryWaits`, `terminalNoops`, `precheckSkips`, `nowMs`, `localMid`, `localMidCap`, `codexLocalHealthy` —
the same `UnfedMarketInputs` shape `phm fleet unfed` reads); `nowMs` defaults
to `now` so adaptive.json freshness is judged against the same instant. The
three gate inputs replay dispatchd's post-`lane_view` per-destination
writers: `bin/batch-sessions.json` scopes the `devin_scope_unavailable`
rejection, `queue/claude-recoveries.json` excludes active recovery children
from `claude`/`claude-api`/metered lanes as `claude_recovery_lane_excluded`,
and `state/resource-live.json` decides whether an API lane's advertised
`included` cost class survives the promo rewrite to `metered` (which then
records `metered_api_opt_in_required` for rows without the opt-in). The
admission-block scalars `localMid`, `localMidCap` and `codexLocalHealthy`
replay dispatchd's codex-local per-row gates: `local_unhealthy` on a
proven-false loopback verdict, ahead of `local_scope_unavailable`, which
the `mid`-tier `localMid >= localMidCap` count joins beside the oversize
prompt leg. `admissionLocalGates(admission, lastTick)`
(`src/core/fleet/unfed-market.ts`) extracts them from status.json's
same-tick admission block — a stale or foreign `ts` and each malformed
field read null, never a guessed verdict — and every replay consumer
fills them from the status document it already parsed. The
derived replay also applies dispatchd's `lane_admission` weekly-quota
pacing gate (`usage_verdict`): a lane whose budget-overrides
`weekly_used_pct`/`reset_at` reading paces routine claims behind its reset
window records `quota_pacing` for market-passed rows instead of
`deferred_after_selection` — `min(1, elapsed + 0.10)` inside a usable
seven-day window measured from `nowMs`, a flat 60% when the reset is
missing or unusable, and a 95% ceiling for jobs `urgentReadyJobs` marks
from P0/critical `- READY` router-queue.md lines; missing or out-of-domain
usage admits like dispatchd's "usage unknown", and a usable reset without
an evaluation instant admits rather than guessing the window. When
`queue/slots.json` parses, each starved lane also exposes `blocked`, a tally
of the work-market reason codes `derivedRowCodes` records for that lane's own
market-hinted ready rows (never lane-open supply, and never rows in other
ready.tsv dialects), and `scored`, how many ready rows the tally covers; both
stay `null` when the market inputs cannot be read.
The optional `diskGuarded` argument is a set of job ids carrying the
dispatcher's `.diskguard` mark under `queue/run/` — `diskGuardedJobIds`
extracts them from a directory listing; dispatchd writes the mark when its
disk reuse-only gate defers a non-reuse job before market selection and
clears it when the job launches. When a set is supplied, each starved lane
exposes `diskguarded`, how many of its market-evaluated ready rows carry the
mark (lane-open supply counts only in the total), the result exposes
`diskGuardedRows` across all market-evaluated rows, and the
`fleet.lane-starve.v1` CLI report exposes `disk_guarded_rows`; all stay
`null` when the `queue/run` listing cannot be read. The CLI report also
exposes `disk_gate` — the runs-volume reading behind the marks
(`free_gb`, `reuse_only_below_gb`, `reuse_only`): dispatchd's own
published `admission.disk_free_gb` sample when status.json carries it —
the frozen figure its reuse-only verdict derives from — else the live
`statvfs`/`DISK_REUSE_ONLY_GB`/`DISKGUARD_TEST` reading, both through
`src/core/fleet/disk-gate.ts` and matching the `diskGate` verdict
`fleet.unfed.v1` reports — null when neither source measured and null
fields when the volume cannot be measured. A carried mark is live
deferral evidence only while `reuse_only` is not false — on a recovered
volume the marks are stale leftovers, not a live block, and the text
footer says so; an unmeasured or absent gate keeps marks as evidence,
matching dispatchd's fail-closed disk read.

## Wiki context and ecosystem

`cloudBrainContext(githubRepo, checkout, taskText)` and
`fleetBrainContext(repoName, taskText)` return `{ text, nodeIds, freshness? }`;
text is bounded to 3,072 UTF-8 bytes. Freshness compares the pinned commit
with the local `origin/HEAD`, if known; neither reader fetches. Fleet drop jobs only append context that fits the
drop contract. `phm wiki brain stats --json` reports separate Fleet and Cloud
merge rates for explicitly measured jobs with resolved PRs.

`phm wiki ecosystem --json`, `phm_wiki_ecosystem`, and the local
`GET /api/verse/wiki/ecosystem` return `phantom.wiki.ecosystem.v1`. The graph
uses the active signed scope, local Git objects, and commit-pinned anchors;
repositories without an available local index remain visible as unindexed.

## Desktop appearance

`UiAppearance` (`src/core/verse/ui-appearance-file.ts`) includes
`brand: 'p' | 'ghost' | 'upload'` and an optional `brandAsset` digest
in `sha256:<hex>` form, carried only for an uploaded mark. Older records default to `p`.
`AppearanceSettings` and `phm settings appearance get --json` expose the
brand choice, not the asset digest. Use `set --brand p|ghost` for a built-in
mark or `set --brand-file <path>` to import an image together with any
other appearance flags.

`GET /api/verse/appearance/brand-image` returns the selected image under
the read-session boundary, or 404 when none is available. The response
does not allow caching, content sniffing, or active SVG. `POST` to the
same path requires dispatch and the mutation token, accepts a base64
SVG/PNG/WebP of at most 512 KiB decoded, and returns the updated
`UiAppearanceFile`. See [Customize Phantom Desktop](docs/APPEARANCE.md).

## Harness experiment adoption

`ExperimentResultV1` (`src/core/learn/harness-types.ts`) records the base and
candidate version IDs, the held-out task set, and the result of paired runs.
Its optional `families` field records candidate and incumbent pass counts,
rates, the rate difference, and a verdict per task expectation (`edit` or
`refuse`). Below three complete pairs in a family, its difference is null and
its verdict is `unknown`. A missing, null, or empty field means no family
evidence was recorded; legacy records remain readable but cannot authorize a
new adoption.

`evaluateAdoptionGate` rechecks the finished result before adoption. Every
family must improve or hold; a family regression rejects even if aggregate
lift is positive. The aggregate rules still apply: at least eight complete
pairs, a positive 95% lift interval lower bound, no individual refuse-task
regression, no increase in claimed changes without edits, and no cost
increase above 20%. Refusal leaves the active harness unchanged.

## External bot seats

`src/core/bots/seats.ts` exports `BotSeat`, `QuotaEvidence`, `SeatAdapter`,
`SeatState`, `SeatHandoff`, `SeatHandoffPlanEntry`, `SeatHandoffsPlan`,
`SeatHandoffsPlanFilter`, `SeatHandoffNoticeOwed`, `SeatHandoffNoticesRead`,
`SeatStoreFileSize`, `SeatStoreInspection`, `SeatStoreSizes`,
`SEAT_FILE_MAX_BYTES` and `SeatOptions`. The strict on-disk roster schema is
`phantom-bot-seats.v1` at `~/.phantom/bots/seats.json`; missing means empty.
Kinds are devin-bot, grok-bot, openai-bot, local and other; other requires a bus
provider, all others derive it. Secret handles are names only; secret-shaped
metadata is rejected. Unknown quota has no numeric usage value.

Exports:
- `transitionSeatState(prev: SeatState, state: SeatState['state'], now: string): SeatState`
  enforces active to draining to idle to active; invalid edges throw.
- `nextSeatState(prev, {quota, openWork, now}): SeatState` is pure. Fresh measured
  evidence below 100, newer than idle time and after any recorded exhausted
  reset, permits reactivation. Unknown evidence does not change state.
- `advisorySeatAdapter(seat: BotSeat, usage: () => Promise<QuotaEvidence>): SeatAdapter`
  is inert; local is loopback-only.
- `listSeats(opts?: SeatOptions)` returns `{schema:'phantom-bot-seats.v1', seats,
  handoffsSkipped}`.
  Each row includes provider, bus-v2 participant, state, acceptsNewWork, quota,
  claims, claimsOwner, inFlight, recent handoffs and advisory adapter status. Only lifecycle
  transitions may persist during listing; missing node stores stay missing.
  `handoffsSkipped` is the verified count of damaged `handoffs.jsonl` rows the
  tolerant journal parse dropped — the per-seat `handoffs` lists then cover
  only the records it verified, 0 on a clean or absent journal, never an
  estimate.
  Open work counts live coordination claims owned by `participantId` or by any
  other label of the same registered bus identity; an unreadable identity
  registry keeps exact-label matching. `claimsOwner` reports `{ref, identity,
  registry}`: the participant label, stable identity id (null when unresolved),
  and registry source (`missing`, `available` or `unavailable`).
- `filterBotSeatsRoster(view: BotSeatsRoster, seat: string): BotSeatsRoster`
  is the `phm bots seats --seat` read filter: keeps only rows whose seat id or
  bus participant label exactly equals the ref — the same exact-match rule
  `readSeatHandoffsPlan`'s `seat` filter applies. It narrows, never fabricates:
  a ref matching nothing returns the view with an empty `seats` list and the
  same `handoffsSkipped` the unfiltered read reports.
- `filterBotSeatsRosterByClaimKey(view: BotSeatsRoster, key: string): BotSeatsRoster`
  is the `phm bots seats --key` read filter: keeps only seats holding at least
  one live claim whose key overlaps the validated v2 claim key under the
  shared `claimKeysOverlap` verdict every bus read's `--key` applies. It
  selects seats, never narrows a seat's own claims, in-flight jobs, handoffs,
  quota evidence or lifecycle state; a key no seat's claims touch returns the
  view with an empty `seats` list and the same `handoffsSkipped`.
- `filterBotSeatsRosterByState(view: BotSeatsRoster, state: SeatState['state']): BotSeatsRoster`
  is the `phm bots seats --state` read filter: keeps only rows whose projected
  lifecycle state exactly equals the value — the same `SeatState['state']`
  vocabulary `phm bots handoffs --state` applies. It selects seats, never
  narrows a seat's own fields; a state no seat reports returns the view with
  an empty `seats` list and the same `handoffsSkipped`.
- `filterBotSeatsRosterByAcceptsNewWork(view: BotSeatsRoster, accepts: boolean): BotSeatsRoster`
  is the `phm bots seats --accepts-new-work`/`--not-accepting-new-work` read
  filter: keeps only rows whose `acceptsNewWork` verdict equals `accepts` —
  the same admission `seatMayClaim` applies. It selects seats, never narrows
  a seat's own fields; a verdict no seat reports returns the view with an
  empty `seats` list and the same `handoffsSkipped`.
- `seatMayClaim(id: string, opts?): Promise<boolean>` accepts only active seats
  with measured quota. The module acquires no claims.
- `seatParticipants(opts?): Promise<Participant[]>` projects poll participants;
  draining/idle map to idle. `phm agents bus id list` adds these as `participants`
  without modifying stored identities, channels or authority.
- `planSeatHandoff(id: string, opts?)` is a dry-run projection; active seats are
  refused. `planSeatHandoffs(opts?)` is the fleet-wide dry-run: one snapshot
  returns `{schema:'phantom-bot-handoffs-plan.v1', apply:false, seats}` with one
  `{seatId, participantId, state, eligible, handoffs}` entry per roster seat —
  `participantId` is the bus routing label the seat's claims and messages
  answer to — ineligible seats
  report `eligible:false` and no records rather than erroring, and pending
  handoff ids are the same deterministic ids the single-seat plan and apply
  journal. Both plans enforce the same eligibility rule (draining seats always;
  idle seats only while holding work or carrying handoff history). Neither
  writes state. A `handoffs.jsonl` holding rows the tolerant parse skipped
  refuses both plans and both applies with 'Seat handoff journal unreadable.'
  — dedup and eligibility decide against the complete journal, so a partial
  record never proves what is pending. A `handoff-notices.json` that is not
  the plain receipt object `saveReceipts` writes — malformed JSON or any
  non-object shape — makes `applySeatHandoff` throw and `applySeatHandoffs`
  report that seat `failed` with 'Seat handoff notices unreadable.' before
  anything persists, journals, releases or notifies: notice dedup cannot be
  proven from damaged evidence, and a non-object file would otherwise drop
  string-keyed receipts on the next save or throw mid-apply. The dry-run
  plan snapshots never read the receipts map; `readSeatHandoffsPlan` — the
  filtered read surface below — is the one that joins the notice-debt
  ledger read-only. `applySeatHandoff(id, opts?)` uses a stale-safe lock, fsyncs one
  `phantom-bot-handoff.v1` record per work/lease identity before releasing work,
  retries held releases on replay, declines node sessions and releases bus
  claims by source — `origin:'message'` claims first settle through the bus
  work-claims journal's owner-authorized release
  (`releaseBusWorkClaimForOwner` in `src/core/fleet/bus-work-claims.ts`), which
  drops the journal row and its coordination partner under the journal writer
  lock so the two stores cannot drift; a claim that cannot name a journal row
  still takes the by-source path alone. Source releases require the current
  owner; seat handoffs also match the captured stored lease generation. Team
  and board clears use owner-only fencing because acquisition may normalize
  the requested expiry. It returns
  `phantom-bot-handoff-plan.v1` with `apply`, state
  and handoffs; apply handoffs include `notifications: {bus, owner}` statuses.
  Only a confirmed receipt status — `posted`/`duplicate` on the bus note,
  `accepted`/`duplicate`/`sent` on the owner thread — suppresses a resend;
  every other recorded status (`failed`, `halted`, `refused`, `unavailable`,
  `unknown`) or a missing receipt is retried by the next apply,
  since both sends dedupe on stable keys (`seat-handoff:<handoffId>` for the
  owner notice, the handoff id as the bus envelope id). Crashes before
  receipt persistence retry the same way. Notification exceptions are
  value-free statuses, not post-release exceptions. `applySeatHandoff`
  also runs for a work-ineligible seat — active seats, or idle seats with
  no open work or handoff history — when the notice-debt ledger proves an
  owed notice: only the pending-notice resend path is reachable there,
  so no work is released and no new handoff is journaled; with no owed
  notice the same refusal the dry-run plan reports still throws.
  `applySeatHandoffs(opts?)`
  is the fleet-wide apply: one `planSeatHandoffs` snapshot picks the seats
  to attempt — work-eligible seats plus any seat the notice-debt ledger
  reports as owing a notice —
  then each runs the same `applySeatHandoff` serialized by the shared lock,
  returning `{schema:'phantom-bot-handoffs-apply.v1', apply:true, seats}` with
  per-seat `{seatId, participantId, eligible, outcome, state, handoffs, reason?}`
  — `eligible` the seat's work-handoff verdict even when a notice-debt
  retry ran it, so `eligible:false` may pair with `outcome:'applied'`;
  outcome `applied`/`skipped`/`contended`/`failed`, `reason` a fixed
  value-free phrase or 'unavailable' (never a raw error that could carry a
  path), `state` the apply's reported state on applied seats and the plan
  projection otherwise, `handoffs` the journaled `AppliedSeatHandoff` records
  with notification receipts on applied seats only. A throwing plan read
  propagates; a partial apply is safely re-run.
- `seatHandoffContainsMatch(handoff, needle)` is the shared `--contains`
  verdict for one seat-handoff record — the scrubbed, normalized
  ref+branch+pr haystack `work mine --job/--contains`, the fleet plan
  filter and the notice-debt slice apply; `handoff` is a
  `SeatHandoffMatchable` (`work` plus optional `branch`/`pr`), which a
  pending `SeatHandoff` and a journaled `SeatHandoffNoticeOwed` both
  satisfy — a notice record carries no branch/pr, so its haystack is the
  work ref alone; `needle` arrives already lowercased and
  whitespace-collapsed.
- `seatHandoffRecordMatch(handoff, job, needle, blockedJobIds?, key?,
  keyBlockedJobIds?, repo?)` is the
  shared per-record `--job`/`--contains`/`--key`/`--repo` verdict
  `filterSeatHandoffsPlan`,
  `work mine`'s seats section and its notice-debt slice all apply — a
  `node-job` ref matches the
  job id by equality, a `bus-claim` ref matches through the caller's
  claim-key citation (absent `blockedJobIds` it cites nothing and never
  matches), `key` matches a `bus-claim` ref on the shared
  `claimKeysOverlap` verdict — the ref is itself a claim key, so a
  `team:`/`board:`-shaped ref parses to no bus claim key and never
  matches — and a `node-job` ref through the caller's `keyBlockedJobIds`
  thunk of the feed job ids the key provably blocks (absent it a
  node-job cites nothing and never matches; the thunk runs lazily, only
  when a `node-job` record is evaluated), `repo` — the normalized
  lowercase `owner/name` key `busWorkFeedRepoKey` returns — matches a
  `bus-claim` ref on the shared `claimKeyRepoMatch` verdict, the ref
  being itself a claim key whose declared scope names the repo, and never
  matches a `node-job` ref, a job id proving no repo scope, and `needle`
  is the same
  pre-normalized contains text.
- `seatHandoffFeedCitation({root?, now?, readFeed?})` is the shared lazy
  work-feed join every seat-handoff job citation runs — `phm bots
  handoffs`, `work mine`'s seats section and the unified inbox's seats
  source all consume it so they can never disagree on what a `bus-claim`
  key cites. It returns the `(claimKey) => jobIds` citation: the feed read
  (`readBusWorkFeed`/`busWorkFeedJobIdsBlockedByKey`, or the caller's
  `readFeed` seam) fires once, on the first bus-claim ref, under the
  caller's own fleet root and frozen clock, and a feed that cannot complete
  leaves every citation absent — unproven stays out — rather than failing
  the read.
- `filterSeatHandoffsPlan(plan, filter?, blockedJobIds?, keyBlockedJobIds?)`
  narrows a
  `SeatHandoffsPlan` without re-reading stores: `seat`, `state`, `pending`
  and `eligible` select whole entries (a selected entry keeps its honest
  `eligible`/`handoffs` fields — `eligible` keeps only seats carrying that
  apply verdict, the `--eligible`/`--ineligible` pair), while `job`, `key`,
  `repo` and `contains` narrow
  each
  entry's pending records through `seatHandoffRecordMatch` and drop entries
  left with none. `job` matches a
  `node-job` ref by equality or a `bus-claim` ref through the caller's
  claim-key citation — absent `blockedJobIds` a bus-claim cites nothing and
  never matches; `key` matches a `bus-claim` ref on `claimKeysOverlap`
  directly and a `node-job` ref through `keyBlockedJobIds`, the caller's
  lazy thunk of the feed job ids the filter's claim key provably blocks —
  absent it a node-job cites nothing and never matches; `repo` matches a
  `bus-claim` ref on `claimKeyRepoMatch` — the same repo verdict every bus
  read's `--repo` applies — and never matches a `node-job` ref, needing no
  feed citation since a claim key's own text decides it. `since`/`before`
  are not seat-entry predicates — pending records carry no journal
  creation time — so this projection leaves them untouched; they narrow
  only the notice-debt ledger inside `readSeatHandoffsPlan`. The plan's
  `schema`/`apply:false` pass through untouched, and a `notices` ledger
  already on the plan passes through unfiltered — debt narrowing lives in
  `readSeatHandoffsPlan`, which owns the ledger join.
- `readSeatHandoffsPlan(filter?, opts?)` is the `phm bots handoffs`
  dry-run read: `planSeatHandoffs` under one frozen clock — the plan
  snapshot, the lazy work-feed join and the notice-debt ledger share the
  instant — then `filterSeatHandoffsPlan`, then the
  `readSeatHandoffNotices` join. Its result always carries `notices`, the
  `SeatHandoffNoticesRead` ledger narrowed by the same `seat` selector
  (seat id or roster participant label) and `job`/`key`/`repo`/`contains`
  record
  filters the pending records obey — a notice record satisfies
  `SeatHandoffMatchable`, its haystack the work ref alone — plus the
  `since`/`before` epoch-ms window on each owed record's journaled
  `createdAt` (the `[since, before)` rule every bus read applies; a
  pending plan record's `createdAt` is the plan clock, not a journal
  stamp, so the window never drops a seat's pending work and an owed
  record whose stamp is absent or unparseable stays out of the match) —
  while
  `state`/`pending`/`eligible` select pending-work candidacy and never
  narrow the debt ledger, since a seat owes its notices whether or not it
  still has work to hand off; `missing`/`unavailable` report the ledger's
  own honest status and `skipped` keeps the verified damaged-row count.
  Under `job` or `key` one shared feed citation
  (`seatHandoffFeedCitation` against the seat
  fleet root) runs once, on the first record the filter cannot decide on
  key text alone — a bus-claim ref for `job`, a node-job ref for `key`;
  a feed that cannot complete leaves those citations absent — unproven
  stays out. Read-only like the plan: no locks, no writes.
- `readSeatHandoffNotices(opts?: SeatOptions)` is the notice-debt read:
  `{status:'ok', owed, skipped}` lists every journaled `handoffs.jsonl`
  record whose bus or owner notice never reached a confirmed receipt status
  — exactly the set `applySeatHandoff` retries — each `SeatHandoffNoticeOwed`
  carrying the record's `handoffId`/`seatId`/`work`/`createdAt`, the `owed`
  channels and their last recorded statuses; `skipped` is the verified count
  of journal rows that cannot name a record. An absent journal is
  `{status:'missing'}` (no handoff was ever applied, so no notice can be
  owed); an absent receipts file reads as every record owing both channels;
  a receipts file that is not the plain object `saveReceipts` writes, or any
  file the shared safe-read refuses, is `{status:'unavailable'}` — never an
  empty debt passed off as fact. Read-only: no locks, no writes.
- `readSeatRoster(opts?: SeatOptions): Promise<BotSeat[]>` is the raw
  configured-roster read `sendSeatMessage` resolves both ends against —
  the same seats.json parse, returning the configured seats rather than
  the projected seat views `readBotSeats` computes. Read-only: no locks,
  no writes.
- `sendSeatMessage({from, to, text, kind?, thread?, refs?, replyTo?}, opts?)`
  delegates configured participants to unified bus DMs under the seat's fleet
  root and clock, or owner notices; `from`/`to` accept a seat id or
  participantId resolved the same way on both ends (a participantId wins over
  a seat id; `to: 'owner'` posts an owner-thread notice). The optional v2
  note fields ride the DM body like `sendDirectMessage`'s — `kind`
  `note`/`context`, `thread`, up to 32 `refs`, `replyTo` — and are refused on
  owner notices, which have no bus body. Unknown seats/secret-shaped text
  are refused.
- `inspectSeatStore(home?: string): SeatStoreInspection` is the synchronous,
  never-throwing file probe behind `agents bus status`'s seats section — the
  file half of the same `snapshot()` `planSeatHandoffs` reads plus the
  `handoff-notices.json` receipts map `applySeatHandoff` indexes and
  rewrites. It reports
  `source` (`missing` for an absent bots directory with real zero counts,
  `unavailable` when the directory or any present file fails the `safe()`
  checks or roster/journal/receipts-map validation, `available` otherwise)
  plus retained
  `seats`/`states`/`handoffs`/`notices` counts, each null only for the file
  that cannot
  be read or validated. It reads no seat contents, claims or quota evidence
  and writes nothing.
- `inspectSeatStoreSizes(home?: string): SeatStoreSizes` is the byte-size
  sibling of `inspectSeatStore` — the same `<home>/.phantom/bots`
  directory rule and per-file `lstat` checks, never throwing and never
  writing, but reporting each file's on-disk `stat.size` instead of parsed
  row counts and keeping that size even past `SEAT_FILE_MAX_BYTES` (the
  4 MiB bound `safe()` and `inspectSeatFile` enforce on every seat read
  and write) so the unified inbox's `store-capacity` leg can measure the
  wall instead of only tripping it. `source` is the directory verdict
  (`missing` an absent bots directory, `unavailable` a directory level
  `safe()` would refuse, `available` a probed one) and `seats`/`states`/
  `handoffs`/`notices` carry each file's `SeatStoreFileSize` — `missing`
  a verified-absent file, `available` its byte size (over-bound
  included), `unavailable` a path `safe()` would refuse that is not
  simply absent. It reads no seat contents and writes nothing.

`SeatOptions` injects home, runs, clock, fleet root, quota reader, node store,
node-release
port, owner-thread options, owner notice and bus post. `fleetRoot` overrides
the fleet root the coordination table and identity registry read (default
`<home>/.ashlr/fleet` with `home`, else the shared coordination root) so a
caller whose bus stores live under a different fleet root joins the same
table. Default coordination and
node storage use canonical roots; owner defaults use the same fixed
settings/runs construction as the comms CLI, mirror onto the seat fleet root
and retain KILL/pause checks.
Injected homes relocate storage for hermetic tests. Public handoff metadata
uses unknown/null when evidence is unavailable; tokens are never serialized.

`src/core/bots/devin-bot-adapter.ts` exports:
- `devinQuota(read?: () => Promise<DevinUsageResult>): Promise<QuotaEvidence>`
  maps the existing documented org-cycle consumption reader without guessing.
- `createDevinBotAdapter(options?: {secretHandle?: string; readUsage?: () => Promise<QuotaEvidence>}): SeatAdapter`
  exposes kind, message, status and usage. Status is unknown and messaging is
  advisory (`no-documented-bot-messaging-api`); default messaging never makes a
  network call. Missing/exhausted evidence refuses, and no evidence enables
  paid execution. Usage source is `devin-api-v3-org-cycle`, not per-Bot quota.

`GET /api/bots/seats` delegates to `listSeats()` through `handleBotTemplates`,
returns 503 with a value-free error if unavailable, and disallows mutation
methods. `/bots` consumes `botSeatsQuery` and renders accessible measured quota
meters, unknown evidence, claims/jobs and handoffs; there is no web apply route.
See [bot seats](docs/BOT-SEATS.md) for storage and API-gap boundaries.

# Landed-sweep git-only fallback (pending)

This contract describes the exports proposed in [PR #7764](https://github.com/ashlrai/phantom/pull/7764)
(`RQ-LANDEDSWEEPN22GQ8`, head `706b61180db`). The module and fallback are
not available on master until that implementation lands.

`src/core/fleet/landed-git-only.ts` exports:

- `GhFailureKind = 'missing' | 'signed-out' | 'offline' | 'error'` and
  `GhFailure { kind: GhFailureKind; reason: string }`.
- `describeGhFailure(run: { stderr: string; missing?: boolean; timedOut?: boolean }): GhFailure`
  is pure. An explicit missing flag takes precedence, followed by recognized
  authentication errors, then timeout/network errors. Reasons are respectively
  `gh not installed`, `gh not signed in`, and `network unreachable`. Other
  errors use `gh failed: <first nonblank stderr line>`, capped at 160 characters
  for that line, or `gh failed: no output`.
- `GitOnlyBranch { name: string; landed: boolean; ahead: number }` and
  `GitOnlyResult`, a union of `{ state: 'ok'; base: string; branches: GitOnlyBranch[] }`,
  `{ state: 'skipped'; reason: string }`, and `{ state: 'failed'; reason: string }`.
- `GitOnlyOptions { repoDir?: string; base?: string; git?: GitRunner }` and
  `gitOnlyLanded(options?: GitOnlyOptions): Promise<GitOnlyResult>`. Defaults
  are the process working directory, `master`, and `defaultGitRunner`. Each
  git invocation has a 60-second timeout. The function checks the clone, fetches
  `origin <base>` without tags, then inspects local and origin branch refs,
  excluding the base, `origin/<base>`, `origin`, and `origin/HEAD`. It returns
  `base: 'origin/<base>'`; a branch is landed only when its ahead count is zero.
  This tests commit reachability, not patch equivalence or PR closure. Missing
  git or a non-clone returns `skipped`; fetch, ref-list or invalid ahead-count
  results return `failed`. Fetch updates Git metadata; no branch or PR is
  closed or deleted and no worktree file is changed.

The same proposal adds `FleetDirtyLandedDeps.onGhFailure?: (failure: GhFailure) => void`
and `FleetLandedSweepDeps.repoDir?: string` / `git?: GitRunner` to the CLI seams.
The sweep falls back only for classified missing, signed-out or offline gh
failures. Its JSON adds `state: 'ok' | 'skipped' | 'failed'`,
`mode: 'gh' | 'git-only'`, optional `reason` and optional `landedBranches`.
Git-only results report branch counts and names, with zero planned/closed PRs
even under `--apply`. A skipped fallback exits 0; a failed fallback or other gh
error exits 1. Invalid CLI arguments retain exit 2. This contract grants no
execution, closure, merge or release authority.

# Codex model defaults

The source-owned Codex default is `gpt-6.2-sol` for work, mid, fast,
computer and generic selection; frontier selects `gpt-6.2-astra`.
`codexModelForTier` keeps this mapping independent of experimental Terra priors.
Explicit operator model pins and custom engine defaults still take precedence.
Legacy GPT-6/6.1 catalog identities remain available for exact fallback lookup.
The elite identity table recognizes the exact `gpt-6.2-sol` and
`gpt-6.2-astra` IDs for OpenAI engines; older model-specific grants do not
implicitly authorize either new version.
Batch `model_for(lane, tier, prompt, cfg)` keeps its signature and accepts optional
`models.codex.<tier>` overrides above `models.codex.default`. Legacy loaded configs
with only a Codex default retain that default for every tier. The issue router
keeps its separate Luna cheap slot. These defaults grant no provider access,
subscription allowance or spending authority.

# Gemini model catalog and provider

`ModelEntry` may carry `costPerMTokCachedIn` and `apiMaxOutputTokens`.
The `gemini:gemini-4-*` entries describe the metered Gemini API, not a
Foundry engine or subscription seat; they are excluded from implicit
`pickModel` selection. `chooseRoute` defaults an opted-in Gemini
escalation to `gemini-4-neon`. `getActiveClient` accepts the same explicit
cloud permission and owner key required for other metered providers;
it does not promote Gemini into the default chain. Catalog discovery for the
separate `agy` seat uses only IDs returned by `agy models`.

# Managed desktop upgrade

`phm desktop update status --json` and `fleet_desktop_update_status` read the
same bounded, private native observation (`desktop.native-update-status.v1`),
not upgrade admission or a live process check. Managed macOS resident starts
require the admitted running release to match the verified managed current
pointer. Resident status reports registration drift and known alternate CLI
copies; neither read mutates those installations or changes authority.

`src/core/desktop/consumer-upgrade.ts` exports `ConsumerUpgradeDependencies`
(the consumer install ports plus `smokeVersion` and lowering-only
`residentStop`), `ConsumerUpgradeOptions`, `ConsumerUpgradeResult`,
`createConsumerUpgradeDependencies`, `inspectConsumerDesktopUpgrade` and
`applyConsumerDesktopUpgrade`. Inspection returns frozen `desktop-upgrade.v1`
observations and stages verified paired public artifacts privately. Apply
consumes an invocation-owned admission once; it requires Stop/drain, stops the
resident, and replaces a verified older native app and the managed CLI in the
same rollback-aware transaction. An equal, verified CLI can repair only the
older app. `--require-app` refuses absence even at an equal version.
`desktop-upgrade-journal.v1` records the previous/current release and version
for explicit CLI-only rollback, which holds when an app is installed. Neither
mode grants authority or restarts the resident. `cmdDesktop` accepts optional upgrade dependencies as
its fifth parameter; `parseDesktopInstallArgs` preserves `{apply}` for plain
install and adds `mode`, `requireApp` and optional `to` for upgrade/rollback.
The native `DesktopUpdateDependencies` port retains read-only
`residentQuiescent` for manual Stop, which does not require a standing grant
or unregister the resident. With interlock support and a verified running
managed resident, verified apply may acquire its own transaction-bound local
Stop. It records the resident, grant and surface before switching. A verified
installation or abort can consume one in-process capability to restore that
resident on the corresponding managed release only while those proofs still
agree. Ownership, grant, surface and recovery failures return fixed holds.
On supported hosts, the updater prefers an empty dispatcher queue and
rechecks the verified stage while waiting. After five minutes it no longer
defers just for queued work; active or unknown jobs and leases still block
adoption. The owned pause has a 30-second pre-switch budget, with its last
10 seconds reserved for switch checks. Expiry before the first app move
aborts and restores verified previous state through the scoped capability.
Release-train pause provenance is local: the updater only removes its own
`RELEASE_AUTORUN_DESKTOP_UPDATE_OFF` marker, never `RELEASE_AUTORUN_OFF` or
operator Stop provenance.
For a covered `desktop install --upgrade` plan with a verified older app,
the CLI coordinates the normal quit instead of requiring the native updater
handoff. It waits for low activity, then verifies the app and its sidecar
have exited before taking the same scoped pause. The plan and result carry
`daemon.restart.ownerConfirmation: false` and
`coveredBy: {grantId, surfaceDigest, transaction}`. The stage records the
installation attempt before taking the pause; it is not reusable. A covered
resume or apply hold receives a deduplicated Agent Bus record.
At the custody boundary, `sign-desktop-update -` signs one update approval and
its prospective standing grant with one Touch ID gesture. The approval uses a
separate signing domain and binds the transaction ID, release digest, candidate
authority surface, expiry, and exact grant payload. The helper does not install
the grant, authorize resident startup, or consume an update stage. The desktop
coordinator must verify and consume the stage separately, and may accept a
replacement grant only after proving the paired installation.
An eligible CLI upgrade not covered by the current grant returns one
`ownerAction` (`reason`, `command`, `touchId: true`) and a
`next-low-activity-window` schedule hint. The command is
`phm desktop update sign-desktop-update --stage <id>`: it signs a
candidate-bound continuation of verifiable prior scope, or the normal
new-grant draft otherwise. The CLI records the attempt durably before quit
and switch. The enabled native update loop retries a signed, unused stage
every 30 seconds while it waits for idle. Active or unknown work still
blocks it. Only after proving the installed pair and writing terminal proof
does the updater accept the replacement grant. Rollback keeps the previous
grant and does not authorize a different resident. The resumed resident
passes normal grant checks. The owner ask, hold, and final outcome use
deduplicated Agent Bus IDs derived from the approval stage.
Durable grants: `StandingGrantV1.expiresAt` is `string | null`. `null` means
the grant holds until `phm authority revoke`, a newer grant or KILL; a dated
grant keeps the 30-day cap. `configuredGrantLifetimeMs` returns `null` when
`authority.grantLifetimeMs` is absent. Drafts are durable only when the custody
helper reports `grantFeatures` `durable` and `signed-release` (helper 1.4.0);
older helpers keep dated drafts. The optional signed field
`surfacePolicy: 'signed-release'` lets a grant carry to a different authority
surface only when `verifyReleaseAttestation` proves that surface came from a
minisign-verified paired update manifest for the installed managed release
(`release-records/<revision>.json`, written by the updater after the
installed-byte check) and its version is not below any version the grant
already ran. An unsigned, locally built or modified surface still voids it.
`verifyStandingGrant` returns `carried` (the attestation, or `null`),
`decideDeploy` accepts `carries`, and each first carry appends one
`grant:surface-carried` ledger event.
`phm desktop-update prepare --stage <id> --json` verifies the private staged
app and the original CLI archive before Stop, including the app inventory and
the candidate authority surface. It caches only the verified original package
in the stage and does not change installed files, fleet state, or authority.
`phm desktop update status --json` adds local interlock details under `drain`
and the hosted release train's read-only `hostedReleaseTrain` state
(`paused`, `enabled`, or `unknown`) to the native observation.
Where interlock compatibility is unproven it reports
`drain-interlock-unsupported`; on those hosts native installation still requires operator Stop.
`~/.ashlr/KILL` remains operator-owned and separate from
`~/.ashlr/DESKTOP_UPDATE_STOP`. The hosted status query never pauses or resumes
publishing.
On macOS, the CLI reports the dispatcher under `drain.hostCensus`. A missing
capability marker on any installed host launcher reports `unsupported`, and a
busy or unreadable census reports unknown work rather than idle. Qualified
updates count active and unknown dispatcher work alongside native execution
leases when the host supports the census. The dispatcher and its launchers
refuse new work while `DESKTOP_UPDATE_STOP` is present. These source changes
do not install or update any live host files; Security re-pinning still applies.
The install module also exports `ConsumerInstallHeld` for shared error
classification and the `directory`, `parents`, `owned`, `regular`, `write`,
`sha`, `ioRead` and `packageReady` guards.
The default inspection is non-mutating apart from private artifact staging.
`inspectConsumerDesktopInstall(input, apply = false)` and upgrade inspection
with `options.apply` can tighten eligible existing private directories and run
the quota collector's supported recovery before checking quiescence. The
results can carry `path`, `remedyCommand`, and `tightenedPaths`; upgrade
inspection puts failed quiescence codes in `stop.reason`, and apply reports
the code as the hold `reason`. The shared transaction's quiescence refusals
carry a fixed error `code` in addition to the local operator message.

# Lane allowance evidence

`src/core/usage/lane-allowance.ts` exports pure `projectLaneAllowance(inputs,
nowMs)` and read-only `readLaneAllowance({ runsDir?, weeklyFile?, nowMs? }?)`,
returning `LaneAllowanceSnapshot` (`v: 1`, `asOf`, `lanes`). Inputs combine
resource-live state/history, parsed posture evidence and published Devin weekly
capacity. Runs default to `ASHLR_RUNS_DIR` or `~/.ashlr-runs`; `weeklyFile`
overrides the Devin publication path. `LaneAllowanceInputs` and
`LaneAllowanceRow` describe nullable usage, reset, age, history, posture and
Devin preview evidence. `LaneAllowanceRow.windowStart` is the start the
measured reading reports for its window: null when the reading names none, is
not usable, or names a start at or after the reset; it is never derived.
Missing measurements stay null; stale values retain
their age and reason. Future observations have `freshness: invalid-future`,
null usage/age and an invalid-timestamp reason. A lane name alone never proves
cost. Fresh verified USD readings map to `api-credit`; included/metered receipt
classes require fresh matching provenance, and unrecognized classes stay unknown.
`GET /api/usage/lanes` returns this projection without refreshing providers.

`recordResetEvidence(runsDir, count, expiries, kind, observedAt, now?)`
atomically stores a complete, timestamped owner observation in
`resource-evidence.v1`; older observations cannot replace newer ones.
The personal Resource Live App Server poll records complete native reset-bank
observations in the same evidence row; missing details do not overwrite it.
`buildFleetResourcePlan(raw, nodes, status, ledger, now, custom?, resets?)`
returns allowance labels and a nullable `reset_proposal` from the recent
reset-bank and usage evidence. `GET /api/verse/world?resourcePools=1` exposes
a read-only `resourceCapacity` projection with lane targets, waste by
allowance deadline, and the proposal. Recording evidence or reading the
proposal never consumes a reset.

The Antigravity Resource Live row can carry `execution_context` and validated
quota `groups` with per-bucket 0–1 `remaining` and UTC `reset_at`. Both
resource JSON commands expose the `antigravity` projection; untrusted or
unavailable quota has null groups and a reason. Only current, identity-matched
GUI quota can set an Antigravity plan target to zero with
`quota_exhausted_until_reset`; this is advisory, not a dispatcher hold.
The resident uses the same Resource Live store for scheduled Antigravity
refreshes, two minutes before and at each reported bucket reset. Optional
Antigravity poll metadata `reset_checks` retains future UTC reset times for
scheduling across transient failures, never as quota evidence.

`postureEvidence(root)` is exported from `src/core/queue/route-explain.ts` for
the shared bounded journal parser. It preserves receipt `ts` (epoch seconds or
ISO timestamp) as optional `observedAt`, plus lane `lane`, `account_id`, `model`,
`window_start` and `reset_at` as `lane`, `accountId`, `model`, `windowStart` and
`resetAt`. Absent optional fields remain absent, including `freePreview` and
`previewExpiresAt`; parsing does not establish freshness or grant free status.
The resource-live reading parser preserves optional `account_id`, `model` and
`window_start`; weekly capacity also accepts optional `account_id` and `model`.
`ClaudeAccountStatusResult` and `ClaudeAccountUsageResult` include nullable
`accountScope`, an organization-only SHA-256 scope (`claude:` plus 16 lowercase
hex digits) from validated opaque native status `orgId`, never email. Usage
requires matching before/after scopes. `ClaudeQuotaReadingV1.accountId` is optional;
malformed scopes reject the reading, while legacy unscoped files remain valid.
The official Claude weekly resource-live source and sanctioned budget readings
forward it as optional `account_id`, without a model (the window covers all models).
`SanctionedReading` and `BudgetEntry` accept optional `account_id`; refresh owns
and clears it on unscoped re-reads or estimates, never borrowing prior scope.
When weekly capacity supplies the usage, its own scope is required, never
borrowed from a different sidecar reading. Receipt evidence must match that lane/account/model and window
(reset or fixed expiry, and window start when present), be within the reading's
15-minute freshness bound, and never be future-dated. Legacy unscoped receipts
remain readable in route explanations but cannot establish allowance posture
or cost; incomplete usage cannot establish posture.

A free preview requires a verified `devin-cli-models-list` models reading with
a positive count, a named Flash/Lightning model, a nonempty account matching
the lane reading, a fresh non-future observation and an unexpired preview window.
Receipt flags alone cannot grant it or extend the fixed preview deadline.
Granted previews include `evidence: { observedAt, accountId, model }` so cards
can age them out. Cards omit usage bars for missing usage and free countdowns
for unproven previews; future measurements show clock skew, not zero age.

# CI baseline evidence

Failure groups add `runs: {pr: number, head: string, runId: number, runAttempt?: number}[]`, linking
only the failed job evidence to its workflow run and current PR head.
`runAttempt`, when present, is the failed workflow attempt observed on that
run. Rerun journal rows may carry the same field. Verdict polling reads
`actions/runs/<runId>/attempts/<runAttempt+1>` when it is present and requires
the payload `run_attempt` to match; a receipt without it reads the run and
keeps the attempt-start guard.
`src/core/fleet/ci-rerun.ts` exports `CiRerunOptions` and
`runCiRerunMaintenance(opts)`: injectable repositories, cancellation, GitHub,
analyzer, clock, authority/KILL readers, queue and journal/status paths. Only
probable flakes are rerun, with durable pre-attempt deduplication and a global
hourly cap (default ten). Rerun attempt rows carry complete, secret-scrub-safe
test IDs of up to 400 characters. A run with an omitted test ID can still
produce a workflow verdict, with per-test attribution withheld. Successful
rerun calls are later resolved to `verdict` journal
rows (`pass`/`fail`/`inconclusive`) by reading the workflow run once it has
settled: attempts younger than five minutes are not trusted yet, unresolved
attempts older than 24 hours stop being polled, and each pass checks at most
eight pending reruns per repository. `success` maps to `pass`, `failure` and
`timed_out` to `fail`, other completed conclusions to `inconclusive`; runs
still in progress stay pending, as do reads without a matching run ID and
head SHA, a nonempty conclusion, a `run_attempt` equal to the requested next
attempt when the call receipt carried `runAttempt`, or a parseable update
time within the rerun's freshness guard.
The same module exports `observedAttempts(entries, nowMs)` for journal
consumers. It returns the earliest visible attempt per case-insensitive
repository and workflow run ID. Conflicting head SHAs or sets of triggering
test IDs clear both per-test fields while preserving the attempt count.
`observedVerdicts(entries, nowMs)` returns the earliest visible verdict per
case-insensitive repository and workflow run ID. Conflicting heads or verdicts
withhold the run, and conflicting tests withhold per-test attribution.
`attributedTestVerdicts(attempts, verdicts, nowMs)` takes these reconciled
observations and retains verdicts with a matching repository, head SHA, run ID
and single triggering test on an attempt inside the recurrence window and
at or before the verdict.
`src/core/fleet/ci-flakes.ts` exports `recurringFlakes(rows, opts?)`,
`flakeJobId(repo, test)` and `enqueueFlakeFixes(flakes, absoluteQueuePath)`:
a test probable-flaking on at least three distinct heads within seven days
becomes one `RQ-CIFLAKE-*` work-tier queue row per (repository, test), capped
at ten new rows per run; each flake also carries `verdicts` tallies of recorded
rerun outcomes inside the window and the brief names them when present.
`src/core/fleet/ci-fix-generations.ts` exports
`nextFixGeneration(queueText, baseJobId, opts?)` and `MAX_FIX_GENERATIONS`:
queue deduplication is generation-aware — open rows suppress queueing,
dropped/retired rows and unparsed mentions stay suppressed, and a family
whose generations all reached DONE re-queues as the next `-G<n>` id (cap
three) while fresh evidence persists. Shared-baseline and recurring-flake
queueing both require effective authority and inactive KILL. Cancellation
returns/persists `status: 'aborted'`.
`ciRerunPaths()` resolves journal/status files under the ASHLR state root;
`readCiReruns(path?, nowMs?)` returns bounded entries, recent entries, counts,
lastHour attempts, recurringFlakes and `verdicts` (`pass`/`fail`/`inconclusive`
tallies, `pending` unresolved fired reruns inside 24 hours, and
`resolutionRate` = pass/(pass+fail) or null when none resolved);
`readCiRerunStatus(path?)` returns the persisted status or null, whose per-repo
records gain `recurringFlakes`, `flakeFixesQueued`, `verdictsPending` and
`verdictsResolved` counts, plus `passError` — the scrubbed, capped marker
set only when that repo's whole pass threw (the analyzer's own `errors`
entries are partial-input markers, never a pass failure) — and the
analyzer's verdict-level evidence slices `prsFreshness`/`prsUnknown`
(freshness verdict counts), `masterKnown` (1/0) and `degradedReads`
(the analyzer's unreadable-runs-lists/job-logs/master-ref/unparsed-
failure-logs tallies), each absent when the report did not carry it. An optional
`verdictCursor` records the last
checked rerun (`at` from the successful call row, `repo`, `head`, and
`runId`). Polling resumes after that position in timestamp and identity
order and wraps to the oldest eligible rerun.
Top-level config `ciRerun` accepts enabled, intervalMinutes, repos and maxPerHour.
Resident off-tick ticks launch it only with repositories and an elapsed interval;
the job settles `skipped` on an aborted pass and `degraded` when any repo's
status record carries `passError`, so recurring per-repo pass failures reach
the tick-health feed instead of recording `ok` forever.
Attempt entries use `test` for a singleton or `tests` for multiple eligible
test IDs in the same workflow run. Each ID contributes to recurrence.
A multi-test rerun verdict contributes only to the workflow totals.
The CLI `ci reruns [--json]` reads recent journal entries, counts,
recurringFlakes and verdicts without mutation.
`observedCallResults(entries, nowMs)` folds visible call receipts by
case-insensitive repository and workflow run ID. It preserves the earliest
receipt, excludes conflicting heads or call outcomes, and removes test
attribution when the receipts disagree on the test.

`src/core/fleet/ci-baseline.ts` exports `analyzeCiBaseline(repo, gh?)`, a
read-only version 1 evidence report, and `parseBaselineFailures(log, repo?,
auditExceptions?)` for capped, scrubbed failure identities -- Vitest
`file > name` and suite-load
`file > (suite)`, TypeScript `<file> > (typecheck)`, check:docs
`<file> > (docs-check)`, node:test TAP `file > suite > test` /
`file > (suite)` resolved through the Actions checkout marker,
clean-tree `<file> > (generated)` rows from the stale-files porcelain dump
and launcher-digest check, the release-metadata gate
`scripts/sync-candidate-version.mjs > (version-sync)` from the build's
`check:version` drift JSON report or `sync-candidate-version: <message>`
error, the advisory perf gate's
`<budgets file> > (perf-budget) <target id>` rows from the
`ashlr.perf-budget-report.v1` JSON document (`fail` and `error` results
only), and the Dependency Audit job's
`<lockfile> > (dependency-audit) <package>` rows from npm audit v2 JSON
reports (advisories outside the exception fixpoint only) and from the
npm-transport-fallback OSV-Scanner table report (the pinned scanner's
own `IgnoredVulns` config has already filtered excepted advisories, so
those rows need no exception fixpoint), the
pack-smoke/artifact gate's
`.github/scripts/ci-pack-smoke.mjs > (pack-smoke)` /
`scripts/hosted-build-artifact.mjs > (hosted-artifact)` rows from the
scripts' `pack smoke refused:` / `hosted artifact refused:` stderr
prefixes, and the PR-visible trust gates'
`.github/tests/secret-shape/scrub.pl > (secret-shape)` /
`.github/workflows/ci.yml > (secret-scan)` /
`.github/workflows/ci.yml > (secret-shape-gate)` /
`.github/workflows/ci.yml > (secret-scan-gate)` /
`.github/scripts/release-version-provenance.mjs > (version-provenance)`
rows from the scrub.pl `<blocked> allowed=<n>` count, the gitleaks
`leaks found: <n>` summary, the scanners' pre-verdict bootstrap
failures (the pinned-hash `: FAILED` checklist lines naming
`scrub.pl`/`gitleaks.tar.gz`, `secret-shape base is missing`, fatal
perl diagnostics naming `scrub.pl`, and `secret scan refused an
incomplete commit range`) and the provenance `::error::` /
`check failed:` lines (nonzero counts and verdicts only), the
memory benchmark gate's
`scripts/benchmark-memory.ts > (memory-benchmark)` rows from the
`memory benchmark below floor:` stderr block and its two-space-indented
violation lines, and the `ci` job's Lint step eslint stylish output as
`<file> > (lint)` rows -- absolute checkout-marker file headers,
`line:col severity message ruleId` rows, `error` severity only and gated
on the `✖ N problems` run summary -- the same step's
`<file> > (realio-lane)` rows from the
`[check-realio-lane-membership]` section headers and their bare test
paths (missing-members reasons included; the soft-signal advisory
section stays unparsed) and `<file> > (verse-sync-io)` rows from the
`verse-sync-io: N synchronous call(s)` header and its
`<file>:<line>  <call>(…)  → <hint>` route-file rows, the first-paint
budget gate's
`scripts/check-first-paint-budget.mjs > (first-paint) chat` /
`> (first-paint) phone` rows from the `OVER BUDGET: <arm>
first-paint critical JS <kb> KB (budget <kb> KB)` verdicts and its
`> (first-paint) gate` row from the script's
`check-first-paint-budget: <message>` error lines, the scheduled
companion smoke's
`scripts/companion-workflow-smoke.mjs > (companion-smoke) <check-id>`
rows from the smoke's `FAIL <check-id>: <detail>` verdict lines --
counted only inside a log carrying the `N pass, N warn, N fail, N
skip` tally whose fail count equals the FAIL rows -- the scheduled
unrelated-PR recovery script's
`.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)
<reason>` rows from its `recover abort|refuse reason=<slug>` verdicts
and `> (unrelated-recover) mutation-<status>` rows from fatal
`recover result ... ok=false status=<s>` lines (status 0, 401, 403 or
5xx only, matching the script's own fatal set), the scheduled
preflight's `<file> > (preflight)` rows from the progress reporter's
`[test-ci-progress] end failed <file>` module verdicts -- counted only
inside a log carrying the run step's own `preflight run: red <n>,
unparsed <bool>` closing line -- and the whitelisted ci-script-gate
identities including the weekly release-flow-metrics recorder's
`.github/scripts/ci-release-metrics.mjs > (release-metrics)`, plus
summaries. `auditExceptions` is the optional
`DependencyAuditException[] | null` list (`{id, package, graph}` with
graph `full` or `raycast-production`); `null` leaves npm audit reports
unparsed but still parses OSV fallback tables, whose advisories the
scanner already filtered through its own ignore config. TAP `ok` results carry no
location, so TAP failures never resolve a master pass or flake
classification. Generated artifacts carry no import closure: `docs/llms.txt`
depends on its generator inputs and every public docs page from the master
tree listing (unreadable or truncated listings fail closed), and
`scripts/canonical-launcher-digests.json` on `bin/ashlr`. The version-sync
gate's dependency set is the script plus the ten metadata files it rewrites
(seeded as static inputs), and the vitest harness ambient set does not apply
to it. The perf gate's dependency set is the budgets file plus its direct
inputs (`bin/ashlr`, `scripts/perf-budget.mjs`,
`scripts/perf-mcp-tools-list.mjs`, seeded as static inputs); the measured
CLI graph has no enumerable closure, so the harness ambient set alone
decides manifest and toolchain touches. Each audited lockfile's dependency
set is its manifest, shrinkwrap, .npmrc, the lockfile itself,
`.github/dependency-audit-exceptions.json` and
`scripts/npm-audit-with-osv-fallback.sh` (seeded as static inputs), and the
harness ambient set does not apply to it either; the analyzer reads the
exception file once from master and an unreadable or malformed file
leaves npm audit reports unparsed rather than risk phantom groups for
accepted advisories (OSV fallback tables still parse). The pack-smoke gate's dependency set is
`package.json` and the artifact gate's `package.json` plus
`package-lock.json` (seeded as static inputs, since the measured dist/
graph has no enumerable closure), and the harness ambient set does not
apply to either; refusal continuations stay excerpt-free, empty
messages and release-only `* refused:` prefixes stay unparsed. The
secret-shape and secret-scan groups key on the scanner definition alone
(the diff and commit-range scans have no enumerable repo input, so a
shape carried inside a PR's own diff stays unattributed), the gate
bootstrap groups take the closed input lists of the repo files their
steps execute (`.github/workflows/ci.yml` plus `scrub.pl` for
secret-shape, plus `ci-fetch-range.mjs` for secret-scan's
merge-group/push scan-base path), and the
provenance group's dependency set adds `package.json` and
`.release-please-manifest.json` as static inputs; the harness ambient
set does not apply to any of these gates. The memory benchmark gate's
dependency set is the entry script's import closure -- the benchmark,
its floors file and the `src/core/memory` implementation -- plus
`package.json`, `package-lock.json` and `tsconfig.json` seeded as
static inputs for the toolchain files tsx reads, and the harness
ambient set does not apply to it either. The lint gate's dependency set
is `eslint.config.js`, `package.json` and `package-lock.json` -- never
the failing file's import closure, since eslint's rules are per-file --
and the harness ambient set does not apply to it either. The realio-lane guard's
dependency set is the checker script plus its imported lane manifests,
measured-fast allowlist and lane-inventory helper, and the
verse-sync-io guard's is the checker script alone -- closed input
lists, never the failing file's import closure, and the harness ambient
set does not apply to either. The first-paint budget gate's dependency
sets are likewise closed input lists -- the checker script,
`vite.config.web.ts`, `package.json`, `package-lock.json`,
`src/web-ui/tsconfig.json`, `src/web-ui/index.html`,
`src/web-ui/main.tsx` and the presentation-format modules the vite
config names, plus each arm's manifest roots
(`src/web-ui/app/VerseConsoleApp.tsx` and
`src/web-ui/routes/verse/sections/ChatSection.tsx` for chat,
`src/web-ui/app/VerseMobileApp.tsx` and
`src/web-ui/routes/verse/mobile/screens/HomeScreen.tsx` for phone; the
gate identity takes the union of both arms) -- never the failing
file's import closure, since the measured bundle graph has no
enumerable closure, and the harness ambient set does not apply to it
either. The companion smoke's dependency set is the closed input list
`scripts/companion-workflow-smoke.mjs` plus
`.github/workflows/companion-smoke.yml` -- the checks exercise
published companions and the ref's built `dist/` graph, which has no
enumerable closure -- and the harness ambient set does not apply to
it either. The unrelated-PR recovery script's dependency set is the
closed input list `.github/scripts/ci-unrelated-recover.mjs` plus
`.github/workflows/unrelated-pr-recover.yml` -- the script is
REST-only, so no import closure reaches its real inputs -- and the
harness ambient set does not apply to it either. The preflight
`(preflight)` identities are the exception among parenthesized gate
names: each names a real suite module, so its dependency set is the
ordinary vitest one -- the file's import closure plus the harness
ambient set. Parenthesized
gate identities other than `(suite)` can never resolve a master pass or
flake classification, even when their file is a test path a green-module
line could otherwise match. Groups also emit from master evidence
alone: a parsed failure on a verified master run that no open PR
reproduced -- scheduled or master-push workflow evidence such as the
companion smoke, or a suite break with no PR victim -- becomes a
`shared-baseline`/`queue-master-fix` group with empty `prs`, `runs` and
`unaffectedPrs`, `master: 'fail'` and a brief naming the master-run
provenance; a test id an open PR did observe keeps its observation
group and each id emits once. Master-only groups queue master fixes
through the same path but never produce update-branch plans or rerun
proposals.
`enqueueBaselineFixes(report,
absoluteQueuePath)` explicitly writes work-tier master-fix rows deduplicated
by queue state via `nextFixGeneration`: a failure whose prior fix generations
all reached DONE re-queues as the next `RQ-CIBASE-*-G<n>` id while the
failure is still observed on current evidence.
`applyBaselineUpdates(report, gh?)` explicitly applies expected-head guarded
updates only after current master test-pass and merged-fix ancestry evidence.
Unknown evidence never authorizes mutation. The report's `degradedReads`
object tallies the evidence reads the analysis could not complete —
`runsLists` (workflow-runs lists that returned null), `jobLogs` (job-log
evidence reads that returned null), `masterRef` (1 when the branches/master
read could not name the tip sha) and `failureLogs` (failure-conclusion logs
that parsed zero baseline failures) — the reads a freshness or master
verdict rests on when they fail, tallied so a sensor drifting dark is
visible as missing proof rather than clean. See [CI baseline](docs/CI-BASELINE.md).
# Frontier CLI discovery and daemon health

## Router catalog refresh

`DailyJobSpec` in `src/core/steward/schedule.ts` accepts optional `weekday`
(0=Sunday through 6=Saturday). When absent, daily unit output is unchanged.
When set, launchd receives Weekday and systemd receives a weekday-qualified
OnCalendar expression and Weekly timer description. Invalid weekdays throw.

`src/core/routing/catalog-refresh.ts` exports pure `diffCatalog(current,
sources, patterns, now, dryRun?)`, returning `{report, data}`, deterministic
`renderCatalog(data)` and `catalogPatch(before, after)`, and async
`refreshCatalog(options?, deps?)`. Refresh writes versioned report/patch
artifacts; only explicit apply writes the generated data file. Source runners,
fetch, seat discovery, current data and time are injectable. Source failures
are unknown; existing tiers and catalog entries are never removed or changed.
Only lite/normal pattern tiers may be assigned to additions. Reports use schema
`router.catalog-refresh.v1`.

`src/core/run/tool-path.ts` exports `resolveExecutable(name, {pathValue?, home?,
execPath?}?)`, returning `{path: string, source: 'path' | 'well-known'} | null`.
It rejects empty names and names containing `/`, searches PATH before common
tool directories, `~/.npm-global/bin`, and the Node executable directory, and
uses file metadata only (regular file with any execute bit). Options default to
process PATH, HOME, and execPath. Returned paths are absolute. Engine discovery
and absolute spawn-path resolution retain `which`/`where` first, then use this
fallback; this does not change service PATH or admission policy.

`src/core/daemon/guard-health.ts` exports `diagnoseFrontierClients(inventory,
lookup?)`; the injected lookup now returns the executable resolution above or
null rather than a boolean. Unavailable diagnoses retain `binaryOnPath` and add
nullable `binaryPath`, nullable `binarySource`, and `cause`: `binary-not-found`,
`auth-or-seat-not-admitted`, `policy-refused`, `resource-unavailable`,
`not-selected`, `non-loopback-refused`, `probe-timeout`, or `unavailable`.
Policy/resource/selection/refusal inventory reasons take precedence over binary
absence. Admission is inferred, never authenticated by this metadata lookup.
The health CLI bounds inventory discovery to 30 seconds; a timeout supplies a
sanitized frontier error and null resolved inventory, preserving unknown health
semantics and never itself recommending restart. See
[daemon revival](docs/DAEMON-REVIVE.md).

# Resident off-tick jobs

`buildBacklog` scans up to `BACKLOG_REPO_CONCURRENCY` (4) repositories at once,
aggregating scanner results in input repository order before existing ranking
and snapshot persistence. Each scanner has a 45-second sub-deadline, overridable
with `scannerDeadlineMs`. `signal` cancellation skips work not yet started.
`skippedScanners` records `scanner-deadline` and `phase-cancelled` skips alongside
unavailable observations. Skips are never cached as successful scans.

`createBacklogScanSnapshot()` creates a tick-local cache of in-flight remote gh
queries and scanner results. `buildBacklog({ snapshot, invalidate })` reuses
results except for `invalidate.repos` (all scanners) and `invalidate.scanners`
(all repos). Remote query promises survive scanner invalidation; ranking,
filters, proposal deduplication and persistence always run again. Without a
snapshot all reads are fresh. `runGhAsync`, `listIssuesAsync` and
`githubCiStatusAsync` are abortable, never-throw read APIs; synchronous GitHub
APIs retain their existing behavior. `runGhAsync` takes an optional per-call
timeout (default unchanged) for reads that legitimately outlast it.
`runGhAsyncOutcome` is the same read with the failure kept (`kind` exit /
timeout / spawn / signal, exit status, bounded stderr tail) so a caller can
tell gh's own API verdict — e.g. an HTTP 404 for an absent ref — from a
transport failure that must not be reported as "the resource does not
exist"; it is not snapshot-cached. CI-only reads do not fetch PR/issue
counts.

`SelfHealCycleResult.checkedRepos` lists repos whose detector ran or whose
self-heal queue projections were pruned during the cycle. Both cycle entry
points return an empty array on early exits. The cycle budget is two minutes;
the per-repo budget remains two minutes and the cursor resumes deferred work.
Post-self-heal tick refreshes invalidate these repos plus queued-autonomy for
every repo; a missing result conservatively invalidates all enrolled repos.

Ancillary observation work shares `ANCILLARY_OBSERVATION_BUDGET_MS` (60 seconds).
`runCounterfactualReplay`, `scanRealWorldOutcomes` and `sweepRejectionLearning`
accept optional `signal`, `deadlineAtMs` and `now` controls. Calls without these
controls retain their existing behavior. Interrupted replay does not persist
partial calibration; outcome/learning results mark `sourceComplete: false` and
include `skippedReason`. Outcome windows preserve their cursor on interruption.
Daemon state persists optional `counterfactualReplayPending` to retry interrupted
replay on the next eligible tick rather than waiting for its normal cadence.
The budget audits skips but drains active work cooperatively; credit release,
reflection and regression monitoring are not governed by this sub-budget.

`runTickPhase` accepts `detached?: boolean`: detached phases retain deadline,
abort and grace semantics but do not consume the tick budget, update progress,
or append to its ledger. `recordTickPhase(record)` appends metadata to an open
ledger. `DaemonTickPhaseStatus` includes `off-tick`, excluded from tick outcomes;
`DaemonTickPhase.offTick` carries run identity and previous settled metadata.
`launchOffTickJob(name, run, opts)` synchronously records an off-tick launch or
existing run. Jobs are single-flight until both bounded and inner work settle.
`offTickJobsSnapshot()` returns metadata only; `cancelOffTickJobs(graceMs?)`
aborts running jobs and bounds shutdown waiting. `settleOffTickSyncState(sync,
state, detail?)` maps a state-reporting producer sync's result onto the phase
outcome for the job's run function to return: `read`/`ok` settles clean,
`missing`/`skipped` settles `skipped` with the detail or `<sync>: <state>` as
the reason, and every other state throws so the run records `degraded` with
the detail as `lastError`.
Resident non-once ticks enable `offTickMaintenance` (ignored for dry runs):
self-heal and ancillary run single-flight in the background, and auto-merge
precedes backlog refresh. Direct and once ticks retain in-tick maintenance.

## Local console pairing

The dispatch-enabled loopback console enables `createReadSessionBoundary`'s
optional `pairingMutationToken`. Same-origin `POST /api/session/pairing`
requires a valid read cookie and client proof plus the mutation header. A new
code replaces the previous one and expires after two minutes.
`POST /api/session/pairing/redeem` takes that code in `X-Ashlr-Pairing-Code`
and a fresh read-client proof, consumes the code once, issues the normal
read-only cookie and returns the separate mutation token for the tab's
memory-only hold. Neither the raw read token nor a renewable credential is
returned. Phone gateway invitations retain Access, passkey and Mac approval.

# Advisory routing pairing

`routing/decision-schema.ts` exports `routeFailureKindSchema` (quota, 5xx,
timeout, near_reset). Strict `RouteRequest` accepts optional `job`, `needs`
(up to 32 capability names), `min_tier`, `max_cost_class`, `data_class` and
`fallback` (up to three unique strict `{lane,on}` pins). Old requests are unchanged.
`routeCandidateRejections(request,sources,nowMs,{failover?,pinned?}?)` returns
all exclusion reason codes for deduped sorted candidate lanes; empty means eligible.
`router/fallback.ts` exports `planFallbackChain`, `nextFailover`,
`recordFailover`, `readFallbackUsed` and `runFailover`. Plans are
`route.fallback.v1`, advisory, live:false, at most three entries, never primary.
`nextFailover` accepts failed_lane, failure and attempted, with an optional
fresh request/sources/nowMs recheck. Recording requires a job identifier and
appends sorted-key failover/refusal rows to metrics/jobs.jsonl without task text.
History reads only the bounded 256 KiB regular-file tail, newest last, max three
matching rows or null. `explainRoutes` adds nullable `fallback_chain` (non-fusion
decisions only) and `fallback_used` (job receipts). See [gates and inert status](docs/ROUTING.md#failover-chains).

`router/outcomes.ts` exports `foldRouterOutcomes(text, {passkFor?, workClassFor?, revertedPrKeys?, mergeEvents?, mergeEventsTruncated?, verdictAsOfMs?, verdictSinceMsFor?})`,
`authorityRevertedPrKeys(evidence)`, `foldSpendCosts(text, asOfMs?)`,
`foldSpendCalls(text, asOfMs?)`,
`foldRouteDecisionWorkClasses(text)` (implemented in the dependency-free
leaf `router/market-work-class.ts`, which report builders outside the
outcomes closure may import directly; outcomes.ts re-exports it),
`foldRouteDecisions(text)`,
`foldMarketHandoffAdvisories(text)`,
`foldQueueReroutes(text)`,
`foldEmptyTags(text, throughMs?)`, `foldMergeEvents(text)`,
`foldMergeEventsCiFirstPass(text, {truncated?, throughMs?})`,
`foldMergeQueueStages(text)`, `foldRewardSignals(text)`,
`foldLaunchCosts(text)`,
`readLedgerFile(path, limit?)`,
`readLedgerTail(path, maxBytes?)`,
`readLedgerTailSync(path, maxBytes?)` — the synchronous twin for callers
that cannot await, with the same window and refusals collapsed to a
null text,
`readTerminationOutcomeRows(runsDir, jobsText, nowMs)` — the synthesized
`job_terminated` rows the runs directory's termination journals carry
(runs-root dispatch-events.log REAP kills plus the queue reaper audit
ledgers), for callers to prepend ahead of the jobs-ledger tail — and
`readRouterOutcomes({runsDir?, lane?, ashlarDir?, authorityEvidence?})`,
producing `router.outcome.v1` records folded from `metrics/jobs.jsonl`
with the same synthesized termination rows joined ahead of the retained
tail (a missing or unreadable journal contributes no rows and reports
no state of its own).
`foldSpendCosts` defaults to an open time bound. A supplied epoch-millisecond
bound includes receipts at that instant and retains undated receipts.
If a nonblank line fails to decode as a JSON object, `foldSpendCosts` returns
an empty map because no per-job total has complete spend coverage.
`foldSpendCalls` applies the same row rules per call receipt rather than per
job total: each surviving receipt keeps its single parseable timestamp and USD
figure, and a job whose receipts cannot all be priced and dated — including
legacy rows carrying no timestamp field, which a per-attempt fold cannot
window, timestamp fields that disagree, or a partially future-dated row —
reports `poisoned` with no calls, because every window sum would be a lower
bound presented as complete. A nonblank undecodable line still empties the
whole fold.
`verdictSinceMsFor(job)` sets an inclusive lower timestamp bound for that job's
merge, close and revert ledger verdicts. An undefined return leaves the lower
bound open. `verdictAsOfMs` supplies an inclusive upper bound. If either bound
applies, the verdict must have a parseable timestamp. The jobs
ledger is append-only and unbounded, so the read retains the newest
`ROUTER_OUTCOME_LEDGER_LIMIT` (16 MiB) bytes via `readLedgerTail`: an
oversized ledger reports `truncated: true` and folds only the retained
window, a lower bound on history. One byte before the window establishes
whether the first line starts at a newline boundary. The read preserves
that line at the boundary and discards any partial prefix. An incomplete
read of the sized window reports `unreadable`. `cost_usd` is an explicit
`cost_usd`/`usd`/`cost` field on a jobs row when present; otherwise it is
the sum of `metrics/api-spend.jsonl`
call costs naming the job (`job`/`job_id`/`id`, same
`cost_usd`/`usd`/`cost` precedence the fleet spend readers use), read
under the same bound — spend rows without a job id are unattributable
and never counted, a job whose calls reported no cost stays `null`
(unknown, never zero), and `cost_estimated` rows still count because
they report a USD figure. The spend read degrades independently:
`RouterOutcomeRead.spend_state` reports its health and
`spend_truncated` marks a cut spend tail. A truncated read withholds
spend-derived costs. Explicit jobs-ledger costs and the reward-signal
fallback still apply. `work_class` joins the same bound of
`metrics/work-market.jsonl`: `foldRouteDecisionWorkClasses` collapses
`work-market.v1` `route_decision` rows to each job's newest-timestamp
decision and reads its recorded class. The fold's `workClassFor` option fills only
outcomes whose jobs rows recorded no class, so an explicit
jobs-ledger `work_class` always wins. With no decision row or an absent
or non-route-identifier class on the newest decision, the class stays null.
All decision receipts at the newest timestamp must agree on the class.
A missing or conflicting class at that timestamp withholds the market
fallback. A later timestamp can establish a new class.
Rows with a missing or non-finite `ts` or a wrong schema/event are skipped.
`foldRouteDecisionWorkClasses`, `foldRouteDecisions` and
`foldMarketHandoffAdvisories` accept an optional inclusive
`throughEpochSeconds` cutoff (unbounded by default). Router outcome reads
pass the report start time in epoch seconds to all three folds so future
market receipts cannot supply evidence or displace an eligible verdict.
The same newest-decision collapse also supplies the market's
recorded routing verdict: `foldRouteDecisions` returns each job's
latest `route_decision` row as `{lane, preferred, override, reasons,
rejected, views}` and the read joins it under the same `market_state` health as
`work_class` — `market_lane` is the recorded `chosen_lane`,
`market_preferred` the recorded `preferred_lane`, `market_override`
the override's recorded reason (`override.reason`), `market_reasons`
the recorded `reason_codes` list (deduplicated,
bounded reason-code shape, capped), `market_rejected` the recorded
`rejected_lanes` list — each entry `{lane, reasons}` where `lane` is
the rejected lane's bounded identifier and `reasons` its recorded
`reason_codes` under the same dedup/bound/cap rules (`null` when
missing or all-unrecognizable, `[]` when recorded empty) — and
`views` the recorded `ranking_inputs` snapshot keyed by bounded lane
id, each entry `{empty_rate, yield_rate, latency_s, cost_class,
posture, utilization, advisory_utilization, deadline_lead_s,
spend_down_projected_unused_pct}` under the bounded field shapes
(`utilization` the derived running/max(1, target) ratio the market's
own ranking sort reads, `advisory_utilization` the derived
running/max(1, advisory_target) ratio against the fleet resource
plan's advisory ceiling, `deadline_lead_s` the derived
`deadline_priority` epoch minus the decision row's `ts` in seconds
until the lane's soonest expiring quota window, each `null` when its
inputs are unrecorded or malformed; `spend_down_projected_unused_pct`
the recorded `spend_down.projected_unused_pct` [0, 100] percentage;
`views` itself `null` when the
row carried no ranking_inputs record). The join also sets
`market_view` — the `views` entry for the outcome's standing lane,
`{lane, ...view}` — only when a decision resolved, the outcome
recorded a lane and that lane's entry parsed; every field stays
`null` individually when unrecorded. A missing
field stays `null`;
a non-array or all-unrecognizable `reason_codes` reads as unrecorded
(`null`), while a recorded empty list stays `[]`; a `rejected_lanes`
member that is absent or whose every entry is malformed reads as
unrecorded (`null`), while a recorded empty list stays `[]`. Rows
naming jobs
outside the jobs window never create outcomes. The market ledger's
`session_handoff_advisory` rows join under the same health through
`foldMarketHandoffAdvisories` — each job's newest recorded advisory
(by finite epoch `ts`) supersedes the jobs-ledger
`handoff_trigger`/`handoff_lane`/`handoff_target` triple only when
its `ts` is strictly newer than the standing jobs-ledger advisory's
parseable timestamp; a market advisory fills the triple when no jobs
advisory exists, an unorderable jobs advisory leaves the jobs verdict
standing, and advisory rows naming jobs outside the jobs window join
nothing. The same market tail's `queue_reroute` rows — the Leader's
`routeExpiringCapacity` re-hints of READY rows toward under-target
included lanes ahead of an expiring quota deadline — join through
`foldQueueReroutes` under the same health and cutoff: each job's newest
receipt (by finite epoch `ts`, a same-timestamp later append replacing
the earlier one since these are move receipts, not re-evaluated
verdicts) supplies `queue_reroute_from` (the receipt's `preferred_lane`
hint the row carried, `null` for open work), `queue_reroute_to` (its
`target_lane`, required — a receipt without a bounded target is
skipped, never a routing move), `queue_reroute_reasons` (its
`reason_codes` under the same dedup/bound/cap rules as
`market_reasons`) and `queue_reroute_deadline_at` (its `deadline_at`
ISO timestamp, bounded and date-parseable). The receipt is queue-side
intent recorded before dispatch — independent of the route_decision
verdict, so it stamps whether or not a decision joined — and a job
absent from the map keeps every field null: unknown, not "no
re-route ever". The market read degrades
independently too:
`RouterOutcomeRead.market_state` reports its health and
`market_truncated` marks a cut tail; anything but `read` leaves
classes and verdict fields ledger-recorded only. `repo` is the repo
the job targeted, recorded on jobs rows as `repo` — dispatchd writes
the ready line's repo cell on its queue rows (enqueue/claim/launch/
skip/defer/outcome/task_outcome alike). It joins only in the bounded
repo-label shape — a bare fleet name (`phantom`, `lexicon`) or an
`owner/repo` pair, each segment a bounded identifier — with the
newest recognized value winning like `lane`/`model`/`tier`: a row
without `repo` or with a value outside the shape leaves the standing
record, so absolute paths, whitespace and deeper paths are skipped,
never recorded raw, and the field is never guessed from the job id
or PR URL. It stays `null` when no retained row recorded a bounded
repo — unknown, not "no repo". `area` is the batch's recorded
source-area label: a `batch_claim` row writes the shared batch's
`area` — batcher.area_of's output naming the source directory the
batch's prompts pointed at most (`src/<a>/<b>`, `<top>/<a>`,
`test/<a>`) or the `family:<PFX>` job-id fallback — on every member's
claim receipt, while solo `claim` rows record none. It joins only on
the newest `claim`/`batch_claim` row under the same newest-claim-stands
rule the lane-override pair follows: a later solo claim clears an
earlier batch's label, a row of every other event never touches it,
and the value validates through the same bounded label shape the
telemetry channel's `pr.areas` stamp applies — a malformed or absent
label drops to null, never recorded raw. It stays `null` when the
standing claim recorded no usable area — unknown, not "no area":
unbatched work carries no label. `batch` is the batch session the
job's work ran inside, recorded on jobs rows three ways:
`batch_claim` and `task_outcome` rows carry the shared `RQ-BATCH-*`
session id in `batch` (batcher.batch_id's output — the batch's
repo/area/digest slug naming the one session every member worked
inside), and a `finish` row's `bundle` carries the member's
`.bundled-in` handoff link — dispatchd writes the batch id for
done/skipped members handed to their own publish and an explicit
null for every other finish. The newest receipt wins like the claim
override pair: a later solo `claim` or a null-bundle finish clears
an earlier membership, a recognized id replaces it, and rows of
every other event never touch it. The value validates through the
bounded `RQ-BATCH-`-prefixed identifier shape — a malformed value is
skipped, never recorded raw. It stays `null` when no retained row
tied the job to a batch session — unknown, not "no batch": unbatched
work carries no receipt, and a member whose batch evidence aged out
of the tail window reads the same. `batch_size` is the member count
of the batch session `batch` names: the session's own recorded
`batch_size` — dispatchd's `launch` row for the `RQ-BATCH-*` id writes
the claimed member count and its `finish` row the reaped member
count — which member rows never carry (`batch_claim`, `task_outcome`
and member `finish`/`publish` rows have no `batch_size`), so the fold
joins it through the shared session id: the newest retained session
row carrying a positive safe-integer `batch_size` supplies the
standing session's size, newest wins like the other session scalars.
It stays `null` when the job recorded no batch membership or its
session rows aged out of the retained tail — unknown, never "size
one" and never guessed from the session id; solo jobs always read
null because their launch rows record `batch_size: null` explicitly.
`task_hash`, `prompt_hash`,
`base_sha` and `rebase_hash` are the job's recorded attempt identity:
dispatchd's `claim_identity` spreads launch_precheck's
`attempt_identity`/`with_prompt` digests onto the job's `claim` row
and the empty gate's `skipped_empty` decline (restock's own
`skipped_empty` receipts and every other event carry none).
`task_hash` is the sha256 of the normalized task text alone — job
id, scheduling attrs, case and whitespace excluded — so a re-cut
under a new job id, a re-route to another lane or a retry on a newer
base keeps the same identity (the same key the empty gate's
`task_empty_repeat_24h` count uses); `prompt_hash` is the whole
prompt file's sha256; `base_sha` is the upstream base commit the
identity was computed against; and `rebase_hash` is
launch_precheck.request_hash's digest, recorded only on phantom
`RQ-DRAIN-PHX-REB-*` rebase jobs. Each joins only in its bounded
lowercase hex shape — exactly 64 hex chars for the three sha256
digests, 40-64 for the object id — with the newest recognized value
winning like `model`/`tier`: a row without the field or with a value
outside the shape leaves the standing record, never recorded raw.
Batch members' `batch_claim`/`task_outcome` rows carry no identity
spread, so a job claimed only through its batch session reads null
here — a recorded floor, never a guessed identity. All four stay
`null` when no retained row recorded a bounded value — unknown,
never "no task". `sublane`, `ab` and `arm` are the
job's recorded dispatch-side labels: contrib/mac/dispatchd.py's
`metric()` stamps them on every jobs.jsonl row it writes for the job —
`sublane` the fleet's recorded sublane word (`fable` when the job's
`.base.meta` declares `SUBLANE claude:fable`, the claude pool's
recorded fable share) and `ab`/`arm` the
router-queue line's `ab=`/`arm=` attributes, the A/B experiment tag
and arm name. Each joins only in a bounded identifier shape that
admits the producers' mixed-case vocabulary (experiment ids like
`TERRA-AB-1` are uppercase, unlike the lowercase ledger-label shape),
with the newest recognized value winning like `model`/`tier`; a row
without the field or with a value outside the shape leaves the
standing record, never recorded raw. `arm` doubles as a lane alias in
this dialect — the lane read tries `lane|pool|arm` — so it joins as
the experiment-arm label only on rows that also record an explicit
`lane` or `pool`, where it cannot have served as the lane stand-in,
or on rows carrying the `ab=` experiment tag, where the stamped
`ab=`/`arm=` pair makes it the arm label by definition and keeps it
out of the lane fallback; on rows where `arm` was the lane fallback
the label stays untouched and `lane` already carries the value. All
three stay `null` when no retained row recorded a bounded value —
unknown, never "no experiment". `empty_tag` joins the same bound of
`metrics/empty-tags.jsonl`: `foldEmptyTags` collapses `job.empty-tag.v1`
rows — the `{schema, job, lane, tag, ts?}` records the daemon's
`empty-tag-sync` off-tick job and `phm jobs empty --record`
append from the fleet's final-output verdict (src/core/fleet/
empty-tags.ts, src/core/fleet/empty-tag-sync.ts) — to each job's recorded tag in the closed
`already_done`/`pool_cap`/`blocked`/`no_change_needed`/`unknown`
vocabulary, with the first eligible append in the retained bytes winning a repeat. New rows carry
a recording timestamp `ts`. The fold skips invalid timestamps and timestamps
after the optional epoch-millisecond cutoff. Legacy rows without `ts` remain
eligible. Router reports and discovery use their start time as the cutoff. Only rows with the exact
schema, a bounded job id and an in-vocabulary tag count; malformed JSON,
other schemas and unrecognized tags are skipped, never recorded raw. The
tag attaches to the job's outcome regardless of its standing finish
verdict — it is the fleet's post-hoc why-it-ended-empty triage, distinct
from the finish row's own `empty`/`empty_class` measures — and rows
naming jobs outside the jobs window never create outcomes. The tags read
degrades independently: `RouterOutcomeRead.empty_tag_state` reports its
health and `empty_tag_truncated` marks a cut tail; anything but `read`
leaves every `empty_tag` null — unknown, never a guessed cause, and a
recorded `unknown` tag stays distinct from missing evidence.
`dupcheck_action`/`dupcheck_confidence`/`dupcheck_tag` join the same
bound of `metrics/dupcheck.jsonl` — the `queue.dupcheck-event.v1`
rows the pre-launch duplicate screen records (src/core/queue/
dupcheck-gate.ts: `phm queue dupcheck --gate` appends the skip/warn/
launch decision with its confidence before the dispatcher claims a
row, and `recordDupcheckOutcomes` appends `action:"outcome"`
confirmations — `already_done` today — when a warned or launched job
finishes empty). `foldDupcheckEvents` keeps each job's newest
recognized decision row (action plus its in-vocabulary confidence,
joined independently so an unrecognized confidence leaves
`dupcheck_confidence` null while the action still stands) beside its
newest recognized outcome tag — the two evidence kinds folding
independently. Only rows with the exact schema, a bounded job id and
a recognized action count; decision actions are the gate's closed
skip/warn/launch vocabulary, outcome tags join as bounded lowercase
identifiers, and rows stamped after the report's start time are
excluded while undated rows keep ledger order behind dated evidence.
A job absent from the fold keeps every `dupcheck_*` field null —
unknown, never a guessed gate verdict — and the jobs-ledger
`dupcheck_skip` receipt stays excluded: its paired `skipped_empty`
row already carries the decline. The read degrades independently:
`RouterOutcomeRead.dupcheck_state` reports its health and
`dupcheck_truncated` marks a cut tail; anything but `read` leaves
every `dupcheck_*` field null.
`merge_queue` joins the same bound of `metrics/merge-events.jsonl` —
the fleet merge-latency observation journal the host merge observer and
`phm fleet merge-retry` append (src/cli/fleet-merge-latency.ts's closed
event vocabulary: `opened`/`queued`/`checks_passed`/`conflict`/
`recut_requested`/`retry_requested`/`retry_failed`/`merged`/`closed`/
`auto_merge_enabled`/`auto_merge_disabled`/`eligible`/`blocked`/
`check_observed`, keyed `repo`+`pr`). `foldMergeEvents` collapses the
rows to per-PR `owner/repo#n` evidence — the same prKey shape
`pullRequestKey` and `authorityRevertedPrKeys` produce — under the same
validation the merge-latency reader applies: a `blocked` row needs a
recorded in-vocabulary `reason` (`queue`/`required_checks`/`conflict`/
`review`/`other`), a `check_observed` row a recorded `conclusion`
(`success`/`failure`/`pending`, with `required` only as a boolean when
present), and every type outside the state/terminal set
(`auto_merge_*`/`merged`/`closed`) a parseable `at`; anything else is
skipped, never guessed. Identical timestamped JSONL lines (ignoring
surrounding whitespace) count once at their first position in the retained
ledger. Untimed rows keep their append order and count. The evidence
records `events` (qualifying row count), `blocked_reasons` (distinct recorded blockers, first-seen
order), `conflicts`, `check_failures` and `required_check_failures`
(failed `check_observed` rows, split on recorded `required: true`),
`checks_passed` (recorded all-required-green boundary rows) and
`check_observations` (recorded `check_observed` rows of any
conclusion — the coverage `check_failures` counts the failure subset
of), `retries`/`retry_failures` (distinct `at`+`head_sha` pairs, the
sibling reader's replay-dedupe), `recuts` and `auto_merge` (the last
recorded toggle in append order, `enabled`/`disabled`/`null`). The
fold's `mergeEvents` option joins each outcome's `merge_queue` through
the unambiguous canonical PR on the winning merge or close verdict.
A URL-less winning verdict can use a sole PR claim in the retained ledger.
An explicit contested or foreign verdict URL withholds the join.
Unresolved jobs use the newest unambiguous canonical PR claim.
Merge-events rows never create outcomes. GitHub pull URLs that differ only
in case or a trailing slash share one claim identity for URL-only jobs
rows and all PR evidence joins. Multiple jobs claiming that identity
count once in `ambiguous_urls` and receive no evidence through it. Other
URLs still match literally for URL-only jobs rows. When the supported URL
fields on one row identify different claims, a URL-only row stays
unattached. A row with a job ID retains its job-level evidence, but cannot
supply PR-scoped evidence. Each claim on that row still counts when
determining whether another job has an exclusive claim. The same joined check record
resolves `ci_first_pass` fill-only when the jobs ledger supplies no
attributable verdict. PR-scoped verdicts require a unique job claim and
must match the standing PR. Job-only verdicts are usable with no PR
claim or one unambiguous standing PR. Conflicting attributable
jobs-ledger boolean verdicts leave `ci_first_pass` unknown (`null`).
Replaying either verdict or joining queue observations cannot resolve
that conflict. For jobs without an attributable verdict,
any recorded `check_observed` failure — required or unrelated — reads
`false` even beside a later `checks_passed` boundary or a merge (a
rerun or a new head got it green, which is not a first pass). A
`checks_passed` boundary reads `true` with complete journal coverage
and no recorded failures, retries or recuts. A cut tail or a nonblank
line that fails to decode as a JSON object prevents inferred success
in `readRouterOutcomes`. Valid queue tallies and check failures still join.
`foldMergeEventsCiFirstPass` exposes that same per-PR verdict rule as a
standalone `owner/repo#n` → boolean map over the same parse and coverage
rules — resolved verdicts only, unknown PRs absent rather than null, and
the `truncated`/`throughMs` options mirroring the read's bounds — so
producers outside the router outcome join (the pr-telemetry sync stamps
`ciPassedFirstTry` on `pr.merged`/`pr.reverted` rows from it) apply
identical semantics instead of re-deriving them.
`foldMergeQueueStages` exposes each PR's standing queue-blocker stage as
a standalone `owner/repo#n` → `{stage, at}` map over the same parse and
validation rules: the stage-relevant rows (`queued`/`eligible`/`blocked`/
`conflict`/`checks_passed`/`check_observed`) group by parsed `at`
millisecond and replay oldest-first under mergeQueueStatus's transition
rules — `blocked` asserts its recorded reason, `conflict` asserts
`conflict`, `eligible` returns the PR to `queue`, `checks_passed` clears
only a `required_checks` stage, `queued` admits only from no recorded
stage and never clears a blocker, and a required non-success
`check_observed` asserts `required_checks` (re-asserting a standing
`conflict`). A group whose rows assert more than one distinct stage
withholds the PR's evidence entirely; `at` is the canonical ISO stamp of
the instant the standing stage began — the same `since`
mergeQueueStatus reports — so a consumer can order stage evidence
against a job's terminal stamp. Resolved stages only, unknown or
withheld PRs absent rather than null.
A merge verdict, including one filled from the reward journal, and
individual check observations leave CI first-pass evidence unknown
(`null`) when the all-required-checks-passed boundary is absent. The read degrades
independently: `RouterOutcomeRead.merge_events_state` reports its
health and `merge_events_truncated` marks a cut tail; anything but
`read` leaves every `merge_queue` null — unknown, never a guessed
queue history. A further ledger joins under the runs dir —
`metrics/red-master.jsonl`, the merge pipeline's post-merge
breakage incident journal the merge-bisect machinery appends
(src/core/fleet/merge-bisect.ts's `redMasterRow`,
src/core/improve/merge-bisect-backlog.ts's reader): rows carry
`{detected_et, culprit_sha, culprit_pr, fix_pr, fixed_et,
minutes_to_fix}` where the `*_et` stamps are
`YYYY-MM-DD HH:MM:SS EST|EDT` wall times (EST UTC-5, EDT UTC-4),
`fixed_et`/`minutes_to_fix` are null together or set together, and
unresolved incidents carry null fix fields. `foldRedMasterEvents`
collapses the tail to per-PR `owner/repo#n` evidence under the same
validation the backlog's own `parseRedMasterText` applies — a
parseable detection stamp, the fix triple's all-or-nothing rule, a
bounded culprit sha and null-or-positive culprit/fix PRs; anything
else is skipped, never guessed. Rows group by culprit identity +
detection stamp and the last row per incident stands, so a later
fix record resolves the incident it answers; each recorded culprit
PR then keeps its newest incident — detection instant descending,
ties to the later-appended incident — because a re-break is the
current state, not the history. The journal carries no repo
column — its rows describe this install's merge pipeline — so each
culprit PR claims under both of the hub repository's reviewed
labels, the same dual-key rule `redMasterBreakageKeys` applies. The
fold's `redMaster` option joins each outcome's `red_master` through
the same unambiguous standing-PR claim the merge-queue, cross-review
and review-load joins use; incidents detected after the report's
start read as still-unresolved (point-in-time honesty — a fix
stamped later cannot rewrite what the window saw). A recorded
culprit is proof the merge landed and broke the default branch —
advisory post-merge evidence that never feeds the merge verdict
itself, routing, ranking, admission or weight math. The read
degrades independently: `RouterOutcomeRead.red_master_state`
reports its health and `red_master_truncated` marks a cut tail;
anything but `read` leaves every `red_master` null — unknown,
never a guessed breakage verdict. A sixth ledger joins under the
ASHLR home root — the
same root `ashlarDir` resolves for the eval passk projection
(`ASHLR_HOME` honored): `<ashlr>/metrics/reward-signals.jsonl`, the
reward-signal substrate's per-job resolved-outcome rows
(`v:1` records the daemon's reward-sync feed and supervising bridges
append; src/core/metrics/reward-signal.ts).
`foldRewardSignals` collapses the tail to each job's recorded
`{merged, ttm_s, ci_wall_s, cost_usd, repo, pool_pct_used}` evidence —
first usable retained row winning a repeat in ledger order, only rows with `v:1`, a bounded
`jobId`, a boolean `merged` verdict and parseable `dispatchedAt`/
`recordedAt` stamps counting, consumed fields joining under their own
bounded shapes (milliseconds become seconds, `costUsd`/`pctUsedDelta`/
`repo` keep their recorded-value-or-null rule, and `pctUsedDelta`
joins only inside the [0, 100] percentage-point shape). The read fills
only fields the jobs fold left null — `merged`, `ttm_s` (only while
the standing verdict is a merge, the same gate the jobs-ledger dialect
applies), `ci_wall_s`, `cost_usd` (after the api-spend join), `repo` —
so persisted reward evidence recovers verdicts and cost figures the
bounded jobs tail dropped without ever overriding a recorded
jobs-ledger value; the reward row's `merged:false` covers its
closed-unmerged and reverted resolutions alike (the v1 schema has no
revert dimension — `reverted` still joins independently). Reward rows
naming jobs outside the jobs window never create outcomes.
`pool_pct_used` is the row's recorded subscription-pool percentage
points consumed (`cost.pctUsedDelta`) — the only per-job
subscription-quota cost figure, since subscription lanes record no
`cost_usd` and `acus` covers only the Devin lane's ACU spend; it is a
different unit than either and never summed with them, staying `null`
when the reward ledger was not read, no row named the job, or the
row's pool window reset or readings were missing (the producer leaves
the delta null — unknown stays unknown, never 0). The read degrades
independently: `RouterOutcomeRead.reward_state` reports its health
and `reward_truncated` marks a cut tail; anything but `read` leaves
every joined field at its jobs-ledger value — unknown, never a
guessed verdict or cost. A seventh ledger joins under the runs dir —
`<runsDir>/metrics/launch-cost.jsonl` (`ROUTER_LAUNCH_COST_LEDGER_RELATIVE`),
the bounded append-only `fleet.launch-cost.v1` journal the
`launch_cost.py` producer appends and `src/core/fleet/launch-cost.ts`
reads for fleet vitals: the fleet's recorded first-minute
process/CPU probe per launch attempt. `foldLaunchCosts` collapses the
tail to per-`launchId` evidence under the producer's closed contract —
exact schema, bounded lane/launchId identifiers, a null-or-parseable
`startedAt`, `windowSeconds` 60, bounded `sampledSeconds`/`samples`,
the `measured`/`partial`/`unknown` status vocabulary, metric figures
inside their recorded shapes (`unknown` rows carry none,
`measured`/`partial` rows carry all three plus a `startedAt` and at
least one sample and peak process, `measured` rows require
`sampledSeconds` >= 59 with >= 12 samples, and mean CPU never exceeds
peak). Entries iterate in the append order of their last valid receipt,
including when a launch ID repeats. Malformed rows are skipped.
The producer sets `startedAt` and appends a 12-character lowercase hex
claim hash to the job ID together. The read strips that suffix on receipts
with a recorded start, including claim-bound probes that recorded an
`unknown` verdict. A receipt with null `startedAt` uses its whole ID.
The join resolves the job before folding receipts in append order, so a
bare job ID can coexist with another job's claim ID of the same spelling.
The join fills `launch_cost_status`,
`launch_peak_processes`, `launch_mean_cpu_pct` and
`launch_peak_cpu_pct` — fields no jobs-ledger row supplies, the only
per-attempt resource-cost evidence subscription lanes record — with
the newest eligible recorded start standing, with distinct receipts at the
same start and undated receipts retaining append order. Dated receipts must
start by report time. Measured probes require the full 60-second window to
elapse, and partial probes require at least their recorded sampling duration
to elapse. Rows resolving
outside the jobs window join nothing and never create outcomes.
`RouterOutcomeRead.launch_cost_state` reports the ledger's health and
`launch_cost_truncated` marks a cut tail; anything but `read` leaves
every `launch_cost_*` field null — unknown, never a zeroed or guessed
resource figure. An eighth ledger joins under the ASHLR home root —
`<ashlr>/fleet/cross-review.jsonl`, the bounded append-only audit
journal the cross-provider review gate writes
(`CROSS_REVIEW_SCHEMA_VERSION` 1 rows; src/core/fleet/cross-review.ts
and cross-review-run.ts). The journal carries two row kinds: `review`
records — one per cross-model review of a standing PR, keyed
`repo`+`pr` — and `decision` records recording the merge-action the
review informed. `foldCrossReviews` collapses the tail to each PR's
newest `kind:'review'` row under the producer's closed contract:
`schemaVersion` 1, `kind` `review`, a `owner/repo`-shaped `repo`, a
positive integral `pr`, the `approve`/`reject`/`failed`/`skipped`
outcome vocabulary, and a bounded `at` stamp (unparseable stamps keep
the verdict but null the timestamp); decision rows, wrong-schema rows,
malformed rows and foreign kinds are skipped, never counted. A sibling
export, `foldCrossReviewDecisions(text)`, collapses the same tail's
`kind:'decision'` rows — the merge pipeline's recorded merge actions —
to each PR's newest decision under the same schema, repo/pr shapes and
`owner/repo#n` key: `{action, codes, at}` where `action` stays inside
the producer's `enable-auto-merge`/`escalate`/`reject`/`re-review`/`hold`
vocabulary, `codes` the bounded reason-code list in producer order, and
`at` the row's stamp or null when unparseable. Review rows,
wrong-schema rows, malformed rows, out-of-vocabulary actions and
off-shape code lists skip; the latest timestamp wins, conflicting
action/code receipts at that time withhold the PR's evidence, and
only-undated receipts leave the last appended decision standing. The
fold is join evidence for consumers such as `phm learn propose` — it
feeds no `foldRouterOutcomes` join and creates no outcomes. The
evidence records `{outcome, at, reasons}` — `reasons` the review
row's recorded reason codes filtered to the producer's closed
vocabulary, deduplicated in recorded order (a recorded empty list
stays `[]`; a missing or all-unrecognizable list reads `null` —
unrecorded, never guessed); the reviewer's pool/family and
semantic detail stay audit-side and never join. At the newest
parseable review time, conflicting verdicts or distinct valid
`reviewedHeadSha` values leave the review evidence unknown. A missing or
invalid head supplies no identity and cannot settle a conflict. The fold's
`crossReviews` option joins each outcome's `cross_review` through the
same PR identity as the merge-queue join. For a dated standing merge or close,
the latest review must have a recorded time at or before the verdict.
The ledger reader selects the latest dated review through that cutoff.
When only the reward journal supplies a merge verdict, its merge timestamp
bounds the review join and the job must have a single attributable PR.
With no eligible review, the join stays null. Review rows never create
outcomes. The join is fill-only
diagnostic context: it explains what the review gate recorded while
the merge verdict stayed unrecorded, and it never feeds routing,
ranking, admission or weight math. The read degrades independently:
`RouterOutcomeRead.cross_review_state` reports its health and
`cross_review_truncated` marks a cut tail; anything but `read` leaves
every `cross_review` null — unknown, never a guessed verdict, and an
empty readable ledger means zero recorded joins rather than missing
coverage. A sibling export, `foldCrossReviewRejects(text)`, folds the
same tail to the `owner/repo#n` → epoch-ms map of each PR's newest
`reject` verdict — `approve`/`failed`/`skipped` newest verdicts,
conflict-withheld evidence and undated rejects stay absent — the
evidence `learnFleetOutcomes`'s optional `reviewRejects` argument joins
into outcome-learning cells (see CONTRACT-OUTCOME-LEARNING.md). A
second sibling, `foldCrossReviewRejectEvidence(text)`, folds the same
tail once to the `owner/repo#n` → `{at, reasons}` map — the reject
stamp plus the verdict's own recorded reason codes (`null` when the
row carried no recognizable list) under the same membership rule —
which `foldCrossReviewRejects` now derives from and
`learnFleetOutcomes`'s optional `reviewRejectReasons` argument joins
as the cells' per-code reject-reason tally.
`review_load` is the standing pull request's newest recorded
Devin review-gate observation — the `v:1` rows of
`<ashlr>/devin/review-signals.jsonl`, the journal
`src/core/devin/review-signal.ts` appends one row per `fleetDevinReview`
call to. `reviewSignalReceipts` accepts only rows under the writer's
contract — the bounded repo/PR/head shapes, the `triggered`/`refused`
state vocabulary, the dedupe `key` exactly the lowercased
`repo#number@headSha` identity, a parseable `at` (every journaled
observation is dated; an undated row is off-contract), `findingsCount`
null or a nonnegative safe integer consistent with `findingsSampled`
(a null count implies a zero sample; a positive sample sits under a
count at least its size; a `refused` observation never carries
findings), and `headSha` in the writer's hex shape — and collapses them
to per-PR `owner/repo#n` receipts. The fold's `reviewLoads` option (or
the reader's receipt path) joins each outcome's `review_load` through
the same PR identity and resolvedAt cutoff as `cross_review`: the
newest dated observation at or before the standing merge or close
verdict, carrying `{state, findings, sampled, at}` where `findings` is
the recorded devin-bot item count (`null` when the fetch failed —
unknown, never 0), `sampled` the bounded sample size (item bodies are
untrusted PR text and never journaled), and conflicting observations at
the newest time withhold the evidence. Observation rows never create
outcomes. The join is advisory producer-side load context — how much
automated review the PR's head attracted, distinct from `cross_review`
(the independent verdict) — and it never feeds routing, ranking,
admission or weight math. The read degrades independently:
`RouterOutcomeRead.review_signal_state` reports its health and
`review_signal_truncated` marks a cut tail; anything but `read` leaves
every `review_load` null — unknown, never a guessed review load, and an
empty readable ledger means zero recorded joins rather than missing
coverage. The job-cost-model ledger joins under the same runs dir —
`<runsDir>/metrics/job-cost-model.jsonl`
(`ROUTER_JOB_COST_LEDGER_RELATIVE`), the ops-side cost projection's
`ashlr.job-cost-model/v1` journal (`growth_exports.py`, fleet
machinery not shipped in this repo): one row per finish pricing the
job's recorded token usage — `modeledValueUsd` against the model's
list price or plan-window share for subscription lanes,
`realSpendUsd` for the metered lane's verified api-spend figure.
`foldJobCosts` keeps each job's summed modeled value under a closed
check — exact schema, a bounded job identifier and a finite
non-negative `modeledValueUsd`; the producer's `realSpendUsd`
duplicates the api-spend `cost_usd` join and its reason, method,
inputs and confidence fields stay unconsulted — matching the
producer's own per-job aggregate, which sums the same rows. Rows
with a null modeled value (unpriced models, missing usage, the
metered lane's real-spend rows) contribute nothing and stay
indistinguishable from absent rows; malformed rows are skipped. The
join fills `modeled_cost_usd` — the only per-job dollar estimate
subscription lanes produce, since their finish rows carry no
`cost_usd`. The figure is a modeled estimate, never billed spend: a
different unit than `cost_usd`, `acus` and `pool_pct_used`, never
summed with them, and it never feeds routing, ranking, admission or
weight math. `RouterOutcomeRead.job_cost_state` reports the
ledger's health and `job_cost_truncated` marks a cut tail; anything
but `read` leaves `modeled_cost_usd` null — unknown, never a zeroed
or guessed cost. `passk` is the
lane+model's pass^k (`passPowK`) from the published `eval.lane-scores.v1`
projection (`~/.ashlr/eval/passk/lane-scores.json`, `ASHLR_HOME` honored);
it is `null` whenever the ledger lacks lane/model, the projection is
missing or degraded, the pair is duplicated, or the row's own pass^k is
null — unknown stays null, never estimated. `RouterOutcomeRead.eval_state`
reports the projection health (`healthy`/`missing`/`degraded`) so callers
can distinguish absent eval evidence from a real score. `reverted` folds
explicit revert evidence — a `reverted` boolean, a revert event name or
terminal REVERT/REVERTED state field, or a parseable `reverted_at`/
`revertedAt` stamp — plus the authority ledger's verified evidence index:
`authorityRevertedPrKeys` resolves each `revert:landed` row's
`revertsLandingId` to its `merge:landed` landing and yields the merged
PR's `owner/repo#n` key, and the fold marks an outcome reverted when the
job's own canonical github.com pull URL claim is unambiguous and
canonicalizes to one of those keys (ambiguous, foreign or non-canonical
claims never mark). `readRouterOutcomes` reads that index lazily through
`ledgerSnapshot('cached')` — only hash-verified rows contribute, a broken
chain still marks only its verified prefix, and any read failure degrades
to no join; `authorityEvidence: null` skips the authority join only and an
explicit array supplies the index. Before resolving landing IDs, the reader
filters authority rows with a supplied `at` timestamp to parseable times
at or before report start. Explicit structural evidence rows may omit
`at` for compatibility. A second, independent revert source joins
under the same claim rule: `improve/revert-outcomes.jsonl`, the bounded
append-only ledger `phm fleet reverts --record` and the cloud
scheduler's hourly `syncRevertOutcomes` mirror scan append from their
72h-window git-history detections. Its newest record per `owner/repo#n` key
decides — a later detection whose `relandedBy` is set clears the key —
and `RouterOutcomeRead.revert_ledger_state` reports the ledger's health
(`read`/`missing`/`unreadable`/`too-large`); anything but `read`
contributes no keys, so corrupt evidence never marks a merge reverted.
`RouterOutcomeRead.authority_state` reports the authority join's own
health (`read`/`missing`/`broken`/`unreadable`/`skipped`): `read` is a
complete verified index — a live chain `ok` snapshot or supplied rows —
`missing` an empty chain, `broken` a broken chain whose verified prefix
still contributed keys (post-break reverts stay invisible), `unreadable`
a failed live read and `skipped` the explicit `authorityEvidence: null`
opt-out, so partial or blind revert coverage is never mistaken for a
ledger that records no reverts. Revert evidence is sticky-true like
metrics-ingest, so a recorded revert is never contradicted by a later
`reverted:false`; it is `null` when neither source records anything
either way. Jobs rows also fold four productivity verdicts, newest
explicit row wins: `empty` (the recorded no-diff boolean), `exit_code`
(the worker's recorded exit status, negative signal exits included),
`failure_class` — the recorded failure classification, resolved
`failure_class`, then `failure_reason`, then `pool_error` on a finish row
(snake_case before camelCase within each, the precedence the skill-nudge
ledger reader shares) or the fixed `reason` on a `launch_failed` row
whose `action` is `give_up` — the dead launch's recorded cause, since
dispatchd drops the line when the retry budget is spent or the failure
is permanent; `action: 'retry'` receipts are transient backoff and
`launch_terminal` rows fire on requeues and skips, so neither mints a
classification — and accepted only as bounded identifier-shaped
labels; anything else is skipped, never recorded raw — and `empty_class`,
the finish row's recorded empty-diff classification in dispatchd's closed
`classify_empty` vocabulary (`no_diff`/`error`/`unknown`, snake_case
before camelCase; unrecognized spellings skipped, never recorded raw).
dispatchd writes
`failure_class` only for the devin pool, so the fallbacks carry every
other lane's classified cause (`launch_timeout`, `provider_*`,
`agent_exit_nonzero`, `exit_status_missing`, pool errors like
`rate_limit`), and the give_up reason carries the launch vocabulary
(`launch_timeout`, `local_backend_unavailable`, `authentication`,
`resource_exhausted`, `provider_unavailable`, `launch_interrupted`,
`launch_script_error`). All stay `null` when no jobs row recorded them —
the fold never infers a finish verdict from merge state, PR URLs or
event names.
Finish rows also fold dispatchd's `job_usage` block and
`job_diff_metrics` figures, newest explicit row wins like `wall_s`:
`acus` (the Devin lane's billed ACU spend — a different unit than
`cost_usd`, never summed with it; `acus`/`acus_consumed`/`acusConsumed`
spellings), the token breakdown `tokens_in`/`tokens_out`/
`tokens_cache_read`/`tokens_cache_write` (snake_case before camelCase),
the bounded identifier labels `usage_source` (the recorded measurement
path — `devin-sessions-db`/`claude-result-json`/`tokens-line`) and
`usage_missing` (the recorded capture-gap reason — `devin-*`/`claude-*`/
`tokens-line-*`), and the recorded diff size `diff_files`/`diff_lines`
(`diff_lines` stays `null` when untracked files made the line total
unmeasurable — recorded unknown, never a partial sum). All stay `null`
when no jobs row recorded them.
Batch sessions fold per member like the sibling fleet readers:
`RQ-BATCH-*` session rows (launch, finish, session-aggregate usage) are
infrastructure evidence counted in `RouterOutcomeFold.session_rows` —
they never mint outcomes and never claim PR URLs — while a member's
`task_outcome` event row supplies its recorded end-of-session word in
dispatchd's closed `batcher.OUTCOMES` vocabulary (`done`/`skipped`/
`failed`/`deferred`/`unreported`, `event`/`type`/`kind` = `task_outcome`,
word under `outcome`; unrecognized spellings and every other row's
`outcome` field skipped, never recorded raw). Members get no per-member
finish row, so their finish verdicts and usage stay `null` rather than
split from the session aggregate; `task_outcome` is the member's only
recorded productivity verdict and stays `null` for solo jobs.
Node session-pool rows (`fleet.session-pool.v1`,
src/core/fleet/session-pool.ts) resolve their job identity by the
producer's own contract: `job` is the unique per-attempt id
(`<sessionId>:<n>` — session machinery, never a job identity) and
`jobId` the logical queue id the attempt worked, so only `jobId` keys
an outcome under the same `job`/`job_id`/`jobId`/`id` dialect every
other row uses — the attempt id never mints a phantom outcome, a
queue job's launch/finish rows fold into one outcome whether one
session or a later retry ran them, and rows carrying `job` without
`jobId` stay unattached. `session_start`/`session_stop` carry no job
fields and never mint outcomes; `session_rotate`, `launch` and `finish`
carry the just-pulled task's ids and fold under the same rule.
Node-runner finish rows (`phm-node-runner.v1`,
src/core/drive/nodes/runner.ts — the multi-Mac node pool's pack
executor) resolve job identity by the same dual-id contract: `job` is
the unique per-claim id (`<jobId>:<token>` — the claim's fencing token
makes every attempt distinct) and `jobId` the logical node-queue id the
claim worked (`ready:<job>:<attempt>`, the node bridge's routerJobId),
so only `jobId` keys an outcome — the claim-scoped id never mints a
phantom outcome and a retried claim's finish rows fold into the same
outcome. The row's `outcome` is the runner's closed terminal verdict
vocabulary — `succeeded`/`fenced`/`failed` — an execution verdict for
the offloaded pack job, never a merge phase (node-pack jobs produce
result artifacts, not pull requests), so it folds as
`node_outcome`/`node_id`/`node_pack`: the verdict word plus the row's
`node` and `pack` in the bounded identifier shape (the producer's
validId alphabet at the file's standard bound; a malformed value drops
to null without discarding the recorded verdict). The row counts only
on the schema with an in-vocabulary `outcome`; the newest recognized
finish row replaces the triple wholesale, claim and leader fencing
tokens never join, and all three stay `null` when no recognized runner
row named the job — unknown, never "never ran on a node".
Session-pool finish rows (`fleet.session-pool.v1`,
src/core/fleet/session-pool.ts — the `phm fleet session run` node
session pool's per-task receipts) resolve job identity by the same
dual-id contract the node runner uses: `job` is the unique
per-attempt id (`<sessionId>:<n>` — session machinery) and `jobId`
the logical queue id the attempt worked
(`ready:<job>:<attempt>`), so only `jobId` keys an outcome and a
retried attempt's rows fold into the same outcome. The row's
`outcome` is the pool's closed two-word execution verdict —
`completed` (the attempt's run returned a result reference and the
queue accepted the completion) and `lease-expiry` (the pool stopped
or failed with the task still in flight; its claim expires and the
work becomes routable again uncompleted) — an execution verdict for
the pooled queue job, never a merge phase (pooled tasks produce
queue result references, not pull requests), so it folds as
`session_pool_outcome`/`session_pool_id`: the verdict word plus the
row's `sessionId` — the pool run that attempted the task — in the
bounded identifier shape (the producer's validId alphabet at the
file's standard bound; a malformed value drops to null without
discarding the recorded verdict). The row counts only on the schema
with a `finish` event and an in-vocabulary `outcome`; launch,
rotate and session lifecycle rows never carry the word, the newest
recognized finish row replaces the pair wholesale, the `job`
attempt id, `context` index and claim machinery never join, and
both stay `null` when no recognized finish row named the job —
unknown, never "never pooled".
`lane_hint_blocked_by` is the dispatch claim's recorded lane-hint
blocking codes — the third field of the claim's lane-override record.
A solo `claim` row that left its hinted lane spreads the work market's
`preferred_lane_blocked_by` here: the rejected preferred lane's
`reason_codes` (`quota_exhausted`, `saturated`, `held`,
`provider_backoff`, `hysteresis_*` and the rest of the market's closed
vocabulary) or `[]` when the preferred lane was unknown to the market
or merely outranked rather than rejected (`unknown_preference`,
`resource_fit`, hysteresis-held fallbacks). `batch_claim` rows never
carry the field — a member that moved lanes with its session has no
market blocking record — so it stays `null` there, unknown, never
`[]`. The list joins only alongside a well-formed `lane_override` on
the newest `claim`/`batch_claim` row under the same newest-claim-stands
rule the override pair follows: a later on-hint claim clears it, a
malformed reason or hint skips the row, and rows of every other event
never touch it. Entries join only in the bounded lowercase
reason-code shape, deduplicated in recorded order and capped; a
non-array value or a list whose entries are all unrecognizable reads
as unrecorded (`null`), while a recorded empty list stays `[]` — the
market's own "nothing blocked it" verdict, distinct from missing
evidence.
`skipped`/`skip_reason`/`skip_code` are the skip gate's recorded launch
decline: dispatchd's `empty_gate` and precheck skip paths write
`skipped_empty` rows (with `precheck_skip` the spelling the sibling
fleet readers — job-outcomes, empties, slot-yield, leader-batches —
honor for the same receipts), and a row whose `applied` is not `false`
marks the standing decline — the fleet chose not to launch the job.
A dry-run receipt (`applied:false`) records the job still launched, so
it never mints a decline and supersedes a standing one to `false`; a
later `claim`/`batch_claim`/`launch` dispatch row supersedes it the
same way, while `finish`/`publish`/`outcome` rows belong to attempts
already decided and never touch the verdict. The newest skip row
replaces the standing record wholesale: `skip_reason` is its recorded
label — `reason`, then `empty_reason`, then `skip_reason`, with a
bounded-string `code` as the last resort, accepted only in the bounded
identifier-label shape and skipped rather than replaced by a fallback
when malformed — and `skip_code` its recorded gate code
(`code`/`precheck_code` as a non-negative safe integer; a string `code`
joins `skip_reason` instead). `dupcheck_skip` never joins — it is the
detailed dupcheck receipt whose paired `skipped_empty` row already
carries the canonical decline. All three stay `null`/`false` when no
skip receipt stands: `skipped` is `null` before any skip or dispatch
row, `false` once superseded, and `skip_reason`/`skip_code` are `null`
whenever `skipped` is not `true` — a decline distinct from the finish
row's measured `empty` no-diff verdict, the batch member's
`task_outcome` word, and the terminal no-op verdict `noop` folds.
`deferred`/`defer_reason`/`defer_repeat_of` are the fleet's recorded
keep-queued launch verdict: dispatchd's launch loop writes
`dispatch_deferred` when a ready line's request digest is already
covered by an earlier job's claim (`duplicate-request`, with the
covering job under `repeatOf`), `recut_admission` rows carry the recut
coverage verdict under `action` — `defer` marks the standing deferral
(`recut-in-flight`, the in-flight or merged prior under `repeatOf`)
while `ready`/`skip` resolve the blocker — and `precheck_parked` marks
the precheck park (the bounded park reason under `reason`, no cover).
The verdict competes with the other launch-decision rows on row order
like the skip decline: the newest keep-queued receipt stands until a
later `claim`/`batch_claim`/`launch` dispatch row or a skip-gate
decline — the fleet's newer recorded decision about the same queued
job — supersedes it to `false`, while `finish`/`publish`/`outcome`
rows belong to attempts already decided and never touch it; an
unrecognized recut `action` or non-defer event leaves it alone.
`defer_reason` is the newest defer row's recorded label (`reason`,
then `defer_reason`, in the bounded identifier-label shape —
`duplicate-request`, `recut-in-flight`, the precheck park reasons —
malformed spellings skipped, never recorded raw) and
`defer_repeat_of` its recorded covering job (`repeatOf`/`repeat_of` in
the bounded job-id shape; a `precheck_parked` row parks the job itself
and records none). Both are replaced wholesale by the newest defer
row and cleared with the verdict; all three stay `null`/`false` when
no keep-queued receipt stands — distinct from `skipped` (the skip
gate's decline), `task_outcome` `deferred` (a batch member's requeue
word) and queue waits that write no receipt.
`noop`/`noop_reason`/`noop_repeat_of` are the fleet's recorded terminal
no-op verdict: an outcome-phase row whose resolved phase sits in the
canonical empty family the sibling readers share — `DONE-NOOP` (the
live spelling: dispatchd's already-merged/terminal-target admission,
recut-skip and repair-freshness verdicts and restock's precheck
retirements write `{event:'outcome', state:'DONE-NOOP'}` with
`launched:false` and the recorded `reason`), plus the defensive
`EMPTY`/`EMPTY_DONE`/`SKIPPED-EMPTY`/`NOOP` spellings
(skill-nudge's `EMPTY_PHASES`, lane-yield-verdict/weight's
`EMPTY_PHASES`, queue job-outcomes' `TERMINAL_EMPTY` and
launch_precheck's `_TERMINAL_EMPTY` vocabulary; `SKIPPED` stays out so
a batch member's `task_outcome` word never mints a job verdict). It
is the fleet's recorded "no publishable work needed" decision —
distinct from `empty` (the finish row's measured no-diff; these jobs
never ran), `skipped` (the skip gate's decline), `deferred` (kept
queued) and the merge lifecycle (`merged` stays `null`; the reward and
retro feeds deliberately never count `DONE-NOOP` as a merge
resolution). The verdict competes with the other launch-decision rows
on row order: the newest empty-family row marks it with its recorded
reason — `reason`, then `empty_reason`, then `noop_reason`, in the
bounded identifier-label shape (`already-merged`, `target_pr_merged`/
`target_pr_closed`/`target_pr_conflicts_resolved`/
`target_pr_checks_resolved`, `recut-already-merged`, the precheck
retirement labels; malformed
spellings skipped, never recorded raw) — and cover (`repeatOf`/
`repeat_of` in the bounded job-id shape, the recut verdict's prior
attempt; the admission, repair-freshness and restock rows record none),
while a standing `skipped`/`deferred` resolves to `false` since the
terminal verdict is the fleet's newest recorded decision about the
queued job (a `null` skip/defer stays `null` — no receipt was ever
recorded). Every newer launch-decision receipt — a
`claim`/`batch_claim`/`launch` dispatch, a skip-gate row, a
keep-queued receipt or a `recut_admission` verdict — supersedes it to
`false`; `finish`/`publish`/outcome rows of other phases and
non-decision events never touch it, and the newest no-op row replaces
reason and cover wholesale. All three stay `null` when no empty-family
row named the job — unknown, never a guessed verdict.
`handoff_trigger`/`handoff_lane`/`handoff_target` are the fleet's
recorded session-handoff advisory — dispatchd's
`session_handoff_advisory` rows (`session-failover.v1`, the
contrib/mac/session_handoff.py producer mirrored in the fold). The
producer's closed trigger vocabulary has two verdicts:
`rate-limit`, the once-per-attempt receipt dispatchd appends to
metrics/jobs.jsonl through `metric()` when a run's log tail matched
a usage-limit pattern and the attempt failed or produced no usable
work — the provider wall that names the lane whose run died,
distinct from the finish row's own exit/empty measures since a
walled run can exit cleanly and still produce nothing publishable —
and `quota-exhausted`, the pending-job verdict dispatchd writes
through `market_metric()` to metrics/work-market.jsonl when the
job's lane measured zero quota, carrying the market's chosen lane as
`target` — the market-side copy joins back through the
`foldMarketHandoffAdvisories` read under the `market_state` health,
superseding the jobs-ledger triple only when its recorded `ts` is
strictly newer than the standing jobs-ledger advisory's (no jobs
advisory fills the triple; an unorderable jobs advisory leaves the
jobs verdict standing). This fold keeps the producer's full
vocabulary so a quota-exhausted row landing in the jobs window
still joins under the same rules. The row counts only on the exact
`session-failover.v1`
schema and `session_handoff_advisory` event name (the
`event`/`type`/`kind` alias set) with a `trigger` inside the
producer's closed vocabulary; `handoff_trigger` joins only those two
labels, `handoff_lane` the advisory's `lane` and `handoff_target` its
`target` each only in the bounded lane-identifier shape — a malformed
trigger skips the row entirely, malformed lane/target values drop to
`null` without discarding the recorded trigger, and nothing is ever
recorded raw. The newest recognized advisory row replaces the triple
wholesale; the advisory is attempt evidence, not a launch decision,
so rows of every other event — including later `finish`/`claim`
receipts — leave it standing. All three stay `null` when no advisory
row named the job: the retained window recorded no provider-wall
verdict, which is unknown, not "no wall ever".
`provider_wall_trigger`/`provider_wall_pattern`/`provider_wall_lane`
are the fleet's recorded provider-wall lane hold — dispatchd's
`autobackoff_hold` receipts (jobs.jsonl rows the usage/quota and
auth backoff scanners append through `metric()` when a finished
run's log tail matched a provider error pattern and the lane was
held). A hold only lands on a failed or no-work run — the auth
scanner additionally requires its `auth_failures` streak — so the
receipt is the fleet's confirmed provider-wall verdict for the
attempt, covering the auth walls the session-handoff advisory never
sees and the usage walls whose hold landed where no advisory did
(an outcome-unreadable run, a still-standing earlier hold). The row
counts only on the `autobackoff_hold` event name (the
`event`/`type`/`kind` alias set, case-folded like the sibling
verdict folds) with a `pattern` id in the bounded
identifier-label shape — the payload field every producer hold row
carries; `provider_wall_trigger` joins in the fold's closed
two-label derivation (`usage-limit` for the usage/quota scanner's
pattern family, `auth-failure` for the auth scanner's — a recorded
`auth_failures` count marks the auth streak holds outright, and the
router keeps its own copy of the producer's `AB_RX`/`AB_AUTH_RX`
pattern tables so a producer-side rename can never leak an
unbounded label), `provider_wall_pattern` records the bounded
pattern id verbatim, and `provider_wall_lane` the held lane in the
bounded lane-id shape. An unrecognized pattern still records the
hold with trigger `null` rather than skipping the receipt or
guessing a family; a malformed lane drops to `null` without
discarding the hold; the `autobackoff_skip`/`authbackoff_skip`
helper-unavailable receipts — scans that recorded no verdict —
never join. The newest recognized hold row replaces the triple
wholesale; the hold is attempt evidence, not a launch decision,
so rows of every other event — including later `finish`/`claim`
receipts — leave it standing. All three stay `null` when no hold
row named the job: the retained window recorded no confirmed
provider wall, which is unknown, not "no wall ever".
`pool_kind`/`pool_mem_free_pct`/`pool_swap_gb` are the fleet's
recorded slot-throttle detection — dispatchd's `pool` receipts
(jobs.jsonl rows the per-tick `ratelimited()` scan appends through
`metric()` when a launched job's recent error-log tail matches a
provider-limit pattern; the contrib/mac/dispatchd.py producer
mirrored in the fold). The row is scan-time evidence, not a launch
or terminal verdict: the detector fires on a log-tail pattern match
for any job whose `.base` still stands, once per (job, class) via
the producer's `.seen` markers, so a recovered run, an in-flight
run and a finished run whose finish row never recorded `pool_error`
all carry the same receipt. `pool_kind` joins only in the
producer's closed CLS vocabulary — `credits_exhausted`,
`usage_limit`, `model_capacity`, `rate_limit`, the same classes the
finish row's `pool_error` and the friction ledger's quota-error set
share — `pool_mem_free_pct` the host free-memory percentage (only
inside [0, 100]) and `pool_swap_gb` the host swap figure (only
non-negative) the detector captured at detection time, each a
bounded number whose malformed value drops to `null` without
discarding the recorded class. The row counts only on the `pool`
event name (the `event`/`type`/`kind` alias set, case-folded like
the sibling verdict folds) with a `kind` inside the vocabulary; a
`kind` outside it skips the row entirely, never recorded raw. The
newest recognized pool row replaces the triple wholesale; the
receipt competes with nothing, so rows of every other event leave
it standing. All three stay `null` when no pool row named the job:
the retained window recorded no throttle detection, which is
unknown, not "no throttle ever".
`launch_mem_free_pct`/`launch_swap_gb` are the fleet's recorded host
resource posture at the job's last recorded launch — dispatchd's
`launch` receipts (jobs.jsonl rows the claim loop appends through
`metric()` only after the launcher spawn succeeds; the
contrib/mac/dispatchd.py producer mirrored in the fold). Every
launch in a tick carries that tick's `mem()` reading — the macOS
`memory_pressure` free percentage and the `vm.swapusage` used
figure — so the pair is the fleet's own record of how much host
memory headroom the dispatch ran under. The pair is dispatch-time
evidence, not a launch or terminal verdict: it competes with
nothing, the newest recognized launch row replaces it wholesale —
including a launch whose own readings came back unmeasured
(`mem_free_pct`/`swap_gb` absent on the row), which clears an
earlier launch's figures rather than attributing a stale posture
to the last dispatch — and rows of every other event leave it
alone. The row counts on the `launch` event name (the
`event`/`type`/`kind` alias set, case-folded like the sibling
verdict folds); each reading joins only as a bounded number —
`launch_mem_free_pct` inside [0, 100] like `pool_mem_free_pct`,
`launch_swap_gb` non-negative like `pool_swap_gb` — so a malformed
value drops to `null` without discarding the row's other reading,
never recorded raw. The reading describes the dispatching host:
lanes whose work executes off this machine (the devin lane's
cloud sessions, the node pool's `fleet.session-pool.v1`/
`phm-node-runner.v1` rows, which carry no host readings at all)
keep both `null` or record a posture that does not describe their
executor — consumers judge per lane. Batch members never get their
own `launch` rows (the shared RQ-BATCH-* wrapper does, and wrapper
rows are session infrastructure the fold never sees), so batched
work reads `null` here — a recorded floor, never a guessed
posture. Both stay `null` when no launch row named the job: the
retained window recorded no dispatch, which is unknown, not
"never launched under pressure".
`launch_fail_reason`/`launch_fail_class`/`launch_fail_action`/
`launch_fail_attempt` are the fleet's recorded launch-retry receipt
for the job — dispatchd's `launch_failed` rows (jobs.jsonl receipts
appended through `metric()` when a launch attempt dies before the
agent starts; the contrib/mac/dispatchd.py producer backed by
launch_precheck.launch_failure's receipt, mirrored in the fold).
`launch_fail_reason` joins the row's `reason` — the producer's
fixed cause labels (`launch_timeout`, `launch_interrupted`,
`local_backend_unavailable`, `authentication`,
`resource_exhausted`, `provider_unavailable`,
`launch_script_error`) — only in the bounded identifier-label
shape `failure_class` uses; `launch_fail_class` the receipt's
`class` in the producer's closed two-value vocabulary
(`retryable` — a later attempt can succeed — or `permanent` —
retrying cannot help until someone changes credentials or the
job); `launch_fail_action` the receipt's `action` in the closed
two-value vocabulary (`retry` — the line went back to ready.tsv
under backoff — or `give_up` — the bounded budget is spent or the
failure permanent and the line was dropped); and
`launch_fail_attempt` the receipt's recorded `attempt`, the
cumulative failure count under the job+prompt key, joining only
as a positive safe integer. This is the launch-side churn
evidence `failure_class` cannot carry: that field borrows only
the give_up row's `reason` as the job's terminal cause, so a job
that burned retries and then launched read identically to one
that never failed. The row counts only on the `launch_failed`
event name (the `event`/`type`/`kind` alias set, case-folded like
the sibling verdict folds) with a bounded `reason` — a row
without one is skipped entirely, never recorded raw — while
class, action and attempt join independently so a malformed
value drops to `null` without discarding the recorded reason.
The receipt is attempt evidence, not a launch or terminal
verdict: it competes with nothing, the newest recognized
launch_failed row replaces the quad wholesale — a
retried-then-relaunched job keeps its failure history, the churn
is the evidence — and rows of every other event leave it alone.
The row's `lane` already joins through the generic lane read;
`max_attempts`/`retry_at` are producer bookkeeping and never
join. All four stay `null` when no retained launch_failed row
named the job — the window recorded no classified launch
failure, which is unknown, not "every launch succeeded".
`recovery_parent`/`recovery_reason` and
`spawned_recovery`/`spawned_recovery_child` are the fleet's recorded
claude-recovery spawn link — dispatchd's `claude_recovery` receipts
(jobs.jsonl rows appended through `metric()` when
`claude_recoveries()` finds two fresh exit-1/empty claude finishes
on distinct attempts of one parent job and the dispatcher spawns the
`-CR1` recovery child; the contrib/mac/dispatchd.py producer
mirrored in the fold). The row's `job` field names the recovery
CHILD, so `recovery_parent` joins the row's `parent_job` — the job
the child retries — in the bounded job-id shape
`defer_repeat_of`/`noop_repeat_of` accept, and `recovery_reason` its
`reason` label in the bounded identifier-label shape
`failure_class`/`skip_reason` keep (`claude_exit_1_empty_repeated`
today; a malformed value drops to `null` without discarding the
recorded link, never recorded raw). The row counts only on the
`claude_recovery` event name (the `event`/`type`/`kind` alias set,
case-folded like the sibling verdict folds) with a `parent_job`
inside the id shape and distinct from the row's own job. The
receipt is spawn-time evidence, not a launch or terminal verdict:
it competes with nothing, the newest recognized row replaces the
pair wholesale, and rows of every other event leave it alone. The
parent side marks only parents the retained window already
resolved — `spawned_recovery === true` plus
`spawned_recovery_child` naming the spawned child — so a recovery
row never mints an outcome for a job the window dropped. The
receipt's `line`/`source` payloads (the raw queue line and prompt
path), its `done` flag and its `evidence` finish receipts never
join. All four stay `null` when no recovery row named the job on
either side: the retained window recorded no respawn, which is
unknown, not "never retried".
`merged` reads the jobs-ledger outcome dialect the sibling fleet readers
share: a terminal phase across
`phase`/`state`/`outcome`/`status`/`result`/`conclusion`, or a `merged` /
`closed` event name when no phase field resolves (a resolved phase stays
authoritative; `mergedAt`/`closedAt` stay the preferred terminal stamps),
with the `merged` boolean as before; every other spelling stays `null`.
A synthesized `job_terminated` row — the termination journals' recorded
kill evidence `readTerminationOutcomeRows` prepends to the jobs tail,
never a verdict the job reached — resolves `merged: false` in a closing
post-pass only for jobs every verdict source left unresolved and only
when the job's newest kill stamp postdates its last recorded attempt
boundary (`batch_claim`/`launch`): a kill that ended the standing
attempt is the recorded non-merge, a boundary stamped after the kill
belongs to a newer attempt still in flight, an unparseable boundary
leaves the ordering unknown, and any recorded jobs-ledger or
reward-ledger verdict stays authoritative.
`ttm_s` is the recorded opened-to-merged seconds (`ttm_s`/`ttmS`, the same
jobs-ledger dialect merge-pace, merge-graph, throughput, eval-report and
job-activity read): the fold takes it only from the row that last won the
merge verdict, only when that verdict is a merge, and the newest winning
row replaces it wholesale — a later close clears it and a merge row
without the field leaves it `null`. It is never derived from `wall_s` or
timestamps. `queue_wait_s` is the recorded queue-admission wait derived
once per job from the retained rows' boundary stamps — the latest
`enqueue`/`enqueued`/`queued` arrival at or before the job's earliest
`claim`/`batch_claim`/`launch` dispatch, in seconds across the
`ts`/`timestamp`/`at`/`time` dialect (the same boundaries job-latency's
queue_wait phase and reward-feed's dispatch set pair). A requeued job's
later arrivals never move its first-dispatch wait; a job with no recorded
arrival before its first dispatch — a direct dispatch or a batch member
claimed only through its session — stays `null`, unknown, never zero and
never another phase's duration. `ci_wall_s` is the recorded CI wall
seconds derived once per job from the same `ci_start`/`ci_complete`
boundary event pair the reward feed's ciWallMs, job-latency's `ci`
phase and visit-sync's check boundaries already read: exactly one start
and one complete stamp across the retained rows — identical repeated
stamps dedupe so a replayed append cannot fake ambiguity — across the
same `ts`/`timestamp`/`at`/`time` dialect, with the complete stamp not
preceding the start. A missing boundary, reversed stamps or a repeated
pair — a CI re-run — leaves the job absent so its outcome keeps `null`,
unknown, never a partial guess and never another phase's duration.
`publish_wait_s` is the recorded publish-station wait derived once per
job from the same `finish`/`publish` boundary pair job-latency's
`publish_wait` phase and visit-sync's publish station already read:
exactly one finish stamp and one publish stamp across the retained
rows — identical repeated stamps dedupe so a replayed append cannot
fake ambiguity, a retried attempt's second finish or a republish's
second publish makes the job ambiguous — across the same
`ts`/`timestamp`/`at`/`time` dialect, with the publish stamp not
preceding the finish. A resolved terminal phase stays authoritative
over the event name, so the outcomes reconciler's copied publish row
re-stamped `MERGED`/`CLOSED` is verdict evidence at verdict time and
never a second publish, while a `PUBLISHED` phase on any row — the
publish claim the reconciler consumes — counts with or without a
publish event name. A missing or repeated boundary, reversed stamps
or publish-before-finish ordering leaves the job absent so its
outcome keeps `null`, unknown, never a partial guess and never
another phase's duration. Conflicting PR identities on the finish and
publish receipts also withhold the duration, including conflicting claims
at the same timestamp. When the timing receipts name a PR and the standing
merge or close verdict includes a PR URL, that URL must resolve to the
same PR.
Both timings stay unknown when a job records a `batch_claim` at or between
the paired boundaries, or when that claim lacks a usable timestamp. In
these cases the router also withholds CI timing from the reward fallback.
`publish_class` is the publish station's recorded verdict for the job —
the `class` field of the jobs.jsonl publish receipts: reap-one.sh's
RESULT-line fold writes
`{"event":"publish","job","lane","url","class",...}` where `pr` records
a pull request opened, `archived`/`empty`/`denied`/`unknown` the recorded
non-PR verdicts and `abort_<word>` the publish gate's recorded refusal
(`abort_secret_shape` the secret-shape gate among them), and
PUBLISHED-phase rows from other producers carry the same field when they
record one. This is the publish station's own answer to "what did the
finished work become" — distinct from `merged` (the PR's later merge
verdict), `empty` (the finish row's measured no-diff) and `noop` (the
fleet's never-launched verdict): a job can finish with a diff and still
end `denied`, `archived` or secret-shape-aborted at publish, and until
now that verdict stopped at the ledger row. The value joins only in the
bounded lowercase label shape the producer's own sanitizer emits — a
leading letter then lowercase letters, digits, `_` or `-`, capped at 64
chars — with the newest publish row carrying a recognized class
replacing it wholesale like the other newest-explicit scalars: a
republish's newer verdict supersedes an earlier abort, a publish row
without a recognized class leaves the standing record (missing evidence
never erases a recorded verdict), and rows of every other event —
including the outcomes reconciler's terminal MERGED/CLOSED copies,
which are merge evidence stamped at verdict time, never a second
publish — never touch it. A row counts as publish evidence under the
same predicate the `publish_wait_s` boundary derivation applies: a
PUBLISHED phase on any row, or a `publish`/`published` event name whose
phase is not a terminal merge verdict. `publish_class` stays null when
no retained publish row recorded a bounded class — unknown, not "no
publish". `publish_inferred` is whether the standing publish verdict was
a reaper-inferred empty — reap-one.sh tags `inferred: true` on the
RESULT EMPTY lines it inferred through the 12.1 heuristic rather than
measuring, the weaker evidence class reports split from measured
empties. It joins only alongside a recognized `publish_class` on the
same newest publish row: `true` when that row recorded
`inferred: true`, `false` when it recorded any other value or none (a
direct verdict), replaced wholesale with the class; null whenever
`publish_class` is null.
`lane_hint`/`lane_override` are the
dispatch claim's recorded lane override: a `claim` or `batch_claim` row
writes the pair when the launch left its hinted lane — `lane_hint` the
preferred lane left (the market's `preferred_lane` on solo claims, the
member's own lane on `batch_claim` rows) and `lane_override` the
recorded reason in the work market's `resource_fit` /
`unknown_preference` / `preferred_lane_fallback` vocabulary or the
literal `batch_session` for a member that moved lanes with its session.
The newest claim row stands — a later claim that ran on its hint clears
an earlier override — and rows of every other event never touch the
pair. `lane_override` joins only in the bounded lowercase code shape and
`lane_hint` only in the bounded lane shape the fleet unfed claims fold
accepts; a malformed value is skipped, never recorded raw, and an
override reason without a recorded hint joins with `lane_hint` null.
Advisory `failover` receipts carry the same field names under a
different vocabulary (`failover_*` codes, hint = the failed lane) and
never join. Both stay `null` when no claim row recorded an override.
`claimed` is the claim receipt itself: true once the retained window
carries at least one `claim`/`batch_claim` row for the job — the
dispatchd claim metric that takes the job off the ready line into a
launch attempt or batch session — and it never clears, because a claim
is a historical dispatch fact preserved even when the attempt was
released or requeued. It is the evidence the override pair cannot
express: an on-hint claim leaves `lane_hint`/`lane_override` null yet
still claims the job, and a solo claim writes no `model`/`batch`/`area`
label the way a `batch_claim` does. It reads `false` when no retained
row recorded a claim — the same retained-tail lower bound every field
carries.
`tokens_total` is the finish row's recorded usage total
(`tokens_total`/`tokensTotal`): newest explicit row wins like `cost_usd`
and `wall_s`, and it
stays `null` when no jobs row recorded one — never derived from cost or
event names. The fold is read-only and advisory: it
never routes, ranks, tunes or writes.

`router/controller-quality.ts` exports `readControllerQuality({runsDir?})`,
`CONTROLLER_QUALITY_STATE_RELATIVE`, `CONTROLLER_QUALITY_RECEIPT_SCHEMA`
and the `ControllerQualityRead`/`ControllerQualityReceipt`/
`ControllerQualityState` types. It reads the fleet controller's recorded
lane-quality verdicts — the `route.quality.v1` receipts dispatchd's
`outcome_quality` pass stores as `quality_receipts` inside the atomic
`<runsDir>/queue/fleet-controller.json` state document — under the same
bounded regular-file rules as `readLedgerFile` (1 MiB limit, symlinks
refused). `runsDir` resolves like `readRouterOutcomes` (ASHLR_RUNS_DIR,
then `~/.ashlr-runs`) and must be absolute when given. The read state is
the shared `LedgerReadState` plus `'invalid'`: non-JSON content, a
non-object document, or a `quality_receipts` member that is not an array
reports `invalid`; a missing member means the controller never recorded
verdicts and reads as `read` with an empty list — a real measurement,
distinct from an absent or broken file. Each receipt must carry the v1
schema, a lane-shaped id and a finite `ts` to join at all; `score`,
`ci_adverse_delta`, `from`/`to` join only inside their recorded ranges,
`resolved`/`target_from`/`target_to`/`decided_at` only as bounded counts
or timestamps, `report_at` only as bounded text, and `reason`/`mode` only
inside the producer's closed vocabularies — anything else joins as `null`,
never echoed raw. When the file records a lane twice the newest `ts` wins
(ties go to the later row) and the result is sorted by lane, capped at 64
distinct lanes; `invalid_rows` counts rejected rows. The read feeds the
advisory `router.weight-proposals.v1` report: `buildRouterWeightProposalReport`
accepts `opts.controllerQuality` and reports `controller_quality_state`
(`'unreported'` when no read was supplied — distinct from `missing`),
`controller_quality` (the receipts, `null` unless state is `read`) and
`controller_quality_invalid_rows`. `phm fleet router-weights` performs the
read itself (a controller-read failure degrades to `unreadable`, never a
command failure) and renders the verdicts as advisory context alongside
the proposals. Nothing here routes, weights or applies anything.

`router/community-seats.ts` exports `readOutsidePrCommunitySeats`,
`foldCommunitySeats`, `foldCommunityAreas`,
`COMMUNITY_SEATS_JOURNAL_MAX_BYTES` (8 MiB),
`COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS` (30),
`COMMUNITY_SEATS_MAX_WINDOW_DAYS` (365), `COMMUNITY_SEATS_FUTURE_SKEW_MS`
(60 s), `COMMUNITY_SEATS_MAX_SEATS` (32) and
`COMMUNITY_SEATS_MAX_AREA_CELLS` (24), plus the
`OutsidePrCommunitySeatsRead`/`CommunitySeatOutcome`/
`CommunityAreaOutcome`/`CommunityAreaTally`/
`CommunitySeatsCoverage`/`CommunitySeatsState` types. It reads
`<runsDir>/metrics/outside-pr-outcomes.jsonl` — the
`fleet.outside-pr-outcome.v1`/`fleet.outside-pr-closed.v1`/
`fleet.outside-pr-scan.v1` journal
`outside-outcome-sync` writes — through `readLedgerTail`'s bounded
no-follow tail read and `parseOutsidePrOutcomeJournal`, resolving
`runsDir` like `readRouterOutcomes` (ASHLR_RUNS_DIR, then
`~/.ashlr-runs`); `journalPath` overrides the location and `runsDir`
must be absolute when given. The read state is `'read'` or the tail
read's `'missing'`/`'unreadable'`/`'not-file'`. The parser's optional
`throughMs` argument bounds receipts by their recorded `at` timestamp
(inclusive) before the last appended outcome per PR and scan are
selected; it also retains the newest `OUTSIDE_PR_SCAN_RETAINED` (128)
scan receipts in append order on `scans` (`scan` stays the newest
row) so coverage folds can see recurrence, not just the latest pass.
With the bound, unparseable receipt stamps count as ignored
rows, and future receipts are skipped. Without the argument the parser
reads all recognized receipts in append order. Community-seat reads and
outside-PR improvement discovery pass their report time as the bound.
On `'read'` `foldCommunitySeats(outcomeRows, closureRows, opts)` keeps
each PR's newest outcome row inside the `windowDays` window keyed
on `mergedAt` (unparseable stamps and stamps past `now` plus the
future-skew bound are skipped, never counted), tallies them per recorded
`agent` attribution (`null` = the unattributed bucket; `model` is the
seat's single declared "Agent used:" parenthesized model label when
every counted submission attributed to it — in-window merges and
non-superseded closures alike — recorded that same label, so a seat
whose rows declared different labels or only partly declared one
reports `null`, an honest unknown rather than a partial read presented
as unanimous; the label is author-declared evidence, never a
gh-verified claim), and reports the model evidence's coverage as
`model_known` (in-window merges carrying a journaled `model`) and
`closed_model_known` (counted closures carrying one) — the same
`_known` denominator rule the review/CI/diff tallies follow — and —
from the same-key `fleet.outside-pr-closed.v1` closure
rows windowed on `closedAt` under the same bounds — tallies each seat's
`closed` count of outside PRs closed without merging, excluding any
closure superseded by a same-key in-window merge whose `mergedAt` parses
at or after its `closedAt` (the close→reopen→merge lifecycle's stale
evidence; gh records no who-or-why on a close, so `closed` is honest
closed-unmerged evidence, never a rejection verdict). Seats sort by
recorded submissions (merges plus non-superseded closures) and cap at
32. Each seat also carries
the journaled merge evidence with honest denominators: `ttm_known`
counts rows whose `createdAt` parses at or before `mergedAt` and
`ttm_minutes_mean` is the mean open→merge minutes over them (`null`
when none qualify), while `reviews_known` counts rows carrying a
`reviews` object and `reviewed`/`unreviewed`/`approved`/
`changes_requested`/`review_required` tally its contents — journal rows
written before the fields existed, or gh rows missing them, read as
unknown denominators, never as zero reviews or zero latency. `ci_known`
counts rows carrying a journaled `ci` verdict (the check-rollup outcome
the sync's bounded per-PR `gh pr view` read recorded — `success`/
`failure`/`pending`/`none`, the same closed vocabulary
cloud/tracker.ts reports) and `ci_passed`/`ci_failed`/`ci_pending`/
`ci_none` tally its contents; a null `ci` — pre-fields rows, a failed
or capped read — never counts toward any verdict, matching the reviews
rule. `diff_known` counts rows carrying a journaled `diff` triple —
gh's recorded `additions`/`deletions`/`changedFiles` merge size, frozen
at merge — and `diff_lines_mean`/`diff_files_mean` are the mean lines
changed (additions plus deletions) and files touched over that
denominator (null when it is empty); a null or malformed `diff` never
counts, matching the same rule. `durability` is the seat's
merge-survival measure, comparable to a fleet group's `durability`:
`resolved` is kept+reverted — outside merges record no regressed or
follow-up verdict, and 'unknown' never enters the denominator —
`rate` is kept/resolved and `ci95` the Wilson interval on that
proportion; `rate` and `ci95` are null when `resolved` is 0 (every
merge unknown or none recorded), an honest unknown rather than 0.
`closed_ttc_known` counts closures
whose `createdAt` parses at or before `closedAt` and
`closed_ttc_minutes_mean` is the mean open→close minutes over them
(`null` when none qualify) — the same honest-denominator rule `ttm`
follows, extended to the closure rows. The counted closures' journaled
`reviews`/`ci`/`diff` evidence folds under `closed_reviews_known`/
`closed_reviewed`/`closed_unreviewed`/`closed_approved`/
`closed_changes_requested`/`closed_review_required`,
`closed_ci_known`/`closed_ci_passed`/`closed_ci_failed`/
`closed_ci_pending`/`closed_ci_none` and
`closed_diff_known`/`closed_diff_lines_mean`/`closed_diff_files_mean`
with the same denominators and honest-unknown rules the merge-side
fields follow — a seat whose PRs keep closing unmerged on failing
checks or standing changes-requested reviews reads as exactly that,
while pre-fields closures stay unknowns, never guessed zeros.
`foldCommunityAreas(rows, closures, opts)` folds the same in-window
merge and non-superseded-closure cohort into per-area tallies over the
journaled `areas` labels — the directory-surface labels the sync's
bounded per-PR files read derives through pr-areas.ts. Each cell
carries the label, the distinct seat buckets whose submissions touched
it, merge kept/reverted/unknown verdict counts and the non-superseded
closure count under the identical window and supersede rules the seat
fold applies; a submission touching several labels counts once per
label (cells are "touching" counts, not a partition). A submission's
`areas === null` tallies `unknown` (evidence never captured) while the
recorded `[]` tallies `empty` (gh's files read succeeded and named no
directory surface) — the same missing-vs-empty split every other field
keeps. Cells sort by submissions (prs + closed) descending then label
ascending and cap at `COMMUNITY_SEATS_MAX_AREA_CELLS`. The read
reports the tally as `areas` (`{cells, unknown, empty}` — on non-'read'
states cells is empty and both counts are null, unmeasured rather than
a guessed zero). `coverage` carries the
newest scan row's journaled `at` as `scan_at` — the collection pass's
own freshness signal, since the tallies' window bounds PR event stamps
rather than when gh was last queried — plus its `source_state`,
`revert_ledger` and bounded `degraded_repos`; `truncated`/`ignored_rows`
mark a cut tail and
contract-rejected lines. The read feeds the advisory
`router.weight-proposals.v1` report: `buildRouterWeightProposalReport`
accepts `opts.communitySeats` and reports `community_seats_state`
(`'unreported'` when no read was supplied — distinct from `missing`),
`community_seats` (the tallies, `null` unless state is `read`),
`community_seats_areas` (the per-area tallies over the same cohort,
`null` under the same rule),
`community_seats_coverage`, `community_seats_truncated`,
`community_seats_ignored` and `community_seats_window_days`.
`phm fleet router-weights` performs the read itself (a read failure
degrades to `unreadable`, never a command failure) and renders the seats
and coverage notes as advisory context alongside the proposals. Outside
PRs carry no lane or work_class, so the tallies never enter a proposal
group and the weight math is unchanged by them. Nothing here routes,
weights or applies anything.

`explainRoutes(root, nowSeconds)` returns nullable `posture` from the bounded
256 KiB tail of `metrics/work-market.jsonl` (regular files only, no symlink
following). Its `lanes` map contains `posture`, `postureReason`, nullable
`projectedUnusedPct` and nullable `hoursToReset`. The newest `work-market.v1`
posture event wins, falling back to the newest route decision's ranking inputs
only when no posture event exists. Missing or invalid evidence returns null.
Lane evidence may also include `costClass`, `costClassReason`, `zeroCost`, and
`allowance` with nullable numeric `used`, `limit`, `in_flight`, `reserve`,
`session_cap` and `headroom` ACUs, projected from `work-market.v1` receipts.
Devin's effective class is `included` only within measured weekly allowance
after reservations and reserve with room for one session, or for an unexpired
selected Lightning/Flash free preview (`zeroCost: true`); otherwise `metered`.
Unknown usage stays null. See [queue cost evidence](docs/QUEUE.md#resource-posture-the-lane-is-a-hint).

`router/typed-decisions.ts` exports `foldTypedDecisions(text, path, truncated)`,
`readTypedDecisions({runsDir?, limit?})` and
`typedDecisionSampleFrom(raw)`, producing a
`route.typed-decisions.v1` digest of the dispatcher's typed-routing audit
journal `<runsDir>/metrics/route.explain.jsonl` (`TYPED_DECISIONS_LEDGER_RELATIVE`).
`typedDecisionSampleFrom` validates one parsed journal value into a
`TypedDecisionSample` (`ts` epoch seconds, `status` `observed`/`unavailable`,
the allowlisted `JournalDecision` on observed rows — null on unavailable —
and the parsed `row` for optional metrics), returning null for anything
the producer could not have written; the digest and the improvement
backlog's recurring-failure fold share it so one contract decides validity.
The read retains the newest `TYPED_DECISIONS_LEDGER_LIMIT` (8 MiB) via
`readLedgerTail` — symlink and non-file refusals included — and reports
`state` (`read`/`missing`/`unreadable`/`not-file`), `truncated`, `records`,
`invalid_rows`, `observed`/`unavailable` counts, top-eight `lanes`,
`models` and `reason_codes` tallies, `{known, mean, max}` summaries for the
recorded `duration_ms`, `attempts` and `candidate_count` metrics, and the
`oldest_ts`/`newest_ts` epoch-second window (null when no valid rows). A row
counts only under the exact `route.explain.v1` producer contract — schema,
`route.explain` event (event/type/kind alias), `advisory: true`, finite
non-negative `ts`, `status` `observed`/`unavailable`, and for observed rows
a decision inside the producer's allowlist (bounded lane/model ids, the
effort/speed-tier enums, 1–16 in-vocabulary reason codes). Anything less is
`invalid_rows`, never a partial pick; malformed optional metrics stay
unrecorded (`known` counts well-formed figures only, means null when none
exist). Journal rows carry no job identity, so the digest is fleet-level
service evidence only. `explainRoutes(root, nowSeconds)` adds the digest as
`typed_decisions` on both the available and unavailable reports. Nothing
here routes, weights or applies anything. See
[typed routing](docs/ROUTING.md#dispatcher-observation).

`router/lane-auto-decisions.ts` exports `foldLaneAutoDecisions(texts, path, truncated)`,
`readLaneAutoDecisions({journalPath?, limit?})` and
`laneAutoReceiptFrom(raw)`, producing a `route.lane-auto-decisions.v1`
digest of the resident fleet's lane-auto receipt stream — the
`route.lane-auto.v1` `autoModel` receipts the runtime dispatch journal
(`~/.ashlr/fleet/runtime/runs.jsonl`, `runsJournalPath()`) carries when a
lane's `models.json` entry resolves `auto`. `laneAutoReceiptFrom` validates
one parsed `autoModel` value against the producer contract — schema
`route.lane-auto.v1`, lane in `FLEET_ENGINES`, tier in the routing-tier
vocabulary, `via` a bounded `models.json` key, `reason` in
`scored`/`threshold-fallback`/`held`, positive finite `minimumSamples`,
`model` null or bounded text (a non-string value folds as unnamed, never
fails the receipt), and a `candidates` array — returning null for anything
the producer could not have written. The read retains the newest
`LANE_AUTO_JOURNAL_LIMIT` (`RUNS_JOURNAL_MAX_BYTES`, 2 MiB) of the current
journal and its `.1.jsonl` rotation predecessor via `readLedgerTail` —
symlink and non-file refusals included, combined so any successful tail
reads — and reports `state` (`read`/`missing`/`unreadable`/`not-file`),
`truncated`, `dispatch_rows`, `receipts`, `invalid_rows`, per-config
(`lane`/`tier`/`via`) cells capped at 32 most-receipts-first with
`configs_omitted`, and the `oldest_at`/`newest_at` ISO window over
receipt-carrying rows (null when none recorded). A dispatch row counts
only under the writer's contract (`v: 1`, `type: 'dispatch'`, parseable
`at`, item id, `dispatched` boolean); `landing` rows are skipped as the
journal's other record kind. Each cell tallies `scored`,
`threshold_fallback` and `held` receipts and carries the newest valid
receipt's detail — `at`, `reason`, `model`, `minimum_samples`, up to
sixteen validated `candidates` score rows (`model`, `samples`,
`held_merge_rate`, `first_pass_ci_rate`, `usd_per_held_merge`) with
`candidates_omitted` for validated entries beyond the bound. Malformed
candidate entries drop while the receipt stands. `explainRoutes(root,
nowSeconds, journalPath?)` adds the digest as `lane_auto` on both the
available and unavailable reports; `journalPath` is the test seam since
the journal lives under the ASHLR home, not the runs dir. Nothing here
routes, weights or applies anything. See
[lane-auto scoring](docs/ROUTER-CATALOG.md).

`run/model-mode-data.ts` owns `ModeTier = lite|normal|ultra|fusion`, the exact
model classifications and their capability order. `ModelEntry.modeTier` is
required and excludes fusion (a composition). `RouteRequest.mode?` requests a
minimum model class, independently of queue `tier_hint`; unknown models need
`models.json["mode.<model>"]`. `RouteDecision.mode_tier` is the selected class
or null. `RouteReport` includes `requested_mode` and nullable capacity evidence.
`decideRoute(raw, sources, {backends?, signal?, nowMs?})` returns a
`RouteReport` or, for fusion, `route.pairing.v1` with `mode_tier: fusion`.
Fusion assigns ultra judgment and lite/normal implementation through
`decidePairing`. Assignments add nullable `model` and `mode_tier`.
`RouteSources` adds optional `capacity` and `request` snapshots, loaded from
`queue/route-capacity.json` and `queue/route-request.json`. `explainRoutes`
adds nullable `decision`, recomputed without model calls from those snapshots.
Among eligible lanes: closest future reset with positive allowance, then
zero marginal cost, then cheapest known marginal cost; unknown cost sorts last.
`ResetCalendarPool.costPerMTok?` is nonnegative marginal USD/M tokens, not
subscription sticker price. Reset-calendar lanes now sort by reset before pace.
`ResetCalendarPool.burnPerHour?` is the measured window percent per hour. With it,
`runway()` (`src/core/usage/runway.ts`, pure) puts the pool in `spend`, `pace`,
`starve` or `unknown`. `rankRouteCandidates(request, candidates, nowMs, familyYield?)`
drops `starve` lanes for non-frontier work unless the job kind's merged-per-launch
in `RouteSources.familyYield` is at least `JOB_KEEP_RATE`. It ranks `spend` lanes
first for non-frontier work. `routeCandidateRejections` adds `runway_starve`.
`src/core/routing/subscription-capacity.ts` (pure) exports `SUBSCRIPTION_CAPACITY`
(`SubscriptionSeatCapacity` rows: provider, lane, product, account_kind, plan,
cost_class, opt_in, models, refresh, daily_requests, weekly_cap, neon, label,
source; unknown caps null), `parseDeclaredSeats`, `seatCapacity`, `seatLabel`
and `googleSeatReadout` (`route.subscription-capacity.v1`, `phm route seats --json`).
`RouteSources.seats?` holds `queue/subscription-seats.json`; a Workspace `agy`
seat sets `RouteCandidate.seat_label` and `RouteReport.seat_label` to
`starter-quota`, and `rankRouteCandidates` ranks it after every other seat.
`readPoolRunway()` (`runway-read.ts`) returns `pool.runway.v1` for
`phm pool runway --json` and `GET /api/usage/runway`.
`planPoolShares(inputs)` (same file, pure) maps each pool's used percent, burn
percent per hour and hours to reset to `{pool, runway_hours, hours_to_reset,
used_percent, projected_percent_at_reset, state, suggested_share, rank, reason,
line}`; `state` is `starving` (runway under 80% of hours to reset), `wasting`
(projected use at reset under 90%), `on_pace`, or `unknown` (any input missing
or reset passed). `PaceSnapshot.shares` (`src/core/usage/pace.ts`) carries it as
`fleet.pools.v1` in `GET /api/verse/usage-resources` and `phm fleet pools --json`.
`readPoolGate(io)` (`src/core/usage/pool-gate.ts`) mirrors
`contrib/mac/pool_balance.py` `blocked_lanes` for `phm pool gate --json`
(`pool.gate.v1`): the pools-balance.v1 file state (missing, oversized,
unreadable, bad-schema, stale or ok), the effective freshness clamps, the
per-lane block verdicts the router applies this tick (promo lanes fail
closed, other pools fail open until `reset_at`), and the promo lanes left
eligible. Read-only; a missing or untrusted file blocks promo lanes only.

`decidePairing(lanes, nowMs, { bottleneck? })` in `src/core/routing/pairing.ts`
is pure and returns `route.pairing.v1` with `advisory: true`, nullable lead and
sidekick assignments, and closed `PairingReason` codes. Judgment stays frontier;
implementation escalates only for an explicit implementation bottleneck.
`explainRoutes(root, nowSeconds)` adds nullable `pairing` from the optional
`queue/pairing-lanes.json` evidence. See [routing](docs/ROUTING.md#advisory-leadsidekick-pairing).

# Outcome-driven router weight proposals

`src/core/router/tune.ts` exports `tuneRouterWeights({runsDir?, minSample?,
maxShift?, apply?, now?, communitySeats?, controllerQuality?})` returning
`router.tune.report.v1`.
It folds
`metrics/jobs.jsonl` through the `router.outcome.v1` reader and joins
`work-market.v1` `route_decision` rows by job for `work_class`/`chosen_lane`
fallback only, plus `route.shadow.v1` advisory evaluations by job for the
cohort `shadow` block; all three ledgers read bounded newest-bytes tails,
with
`inputs.outcomes.truncated`/`inputs.work_market.truncated`/
`inputs.route_shadow.truncated` marking cut
coverage. The report's `inputs.evidence` block carries the outcome fold's
own health for every side ledger it joined — eval lane-scores, api-spend,
work-market (the fold's own join read, distinct from the route_decision
fallback read `inputs.work_market` reports), empty-tags, dupcheck,
merge-events, red-master, revert-outcomes, the authority evidence index,
reward-signals, launch-cost, cross-review, review-signals and
job-cost-model — the same per-source states `router.weight-proposals`,
weight-replay and `eval dataset` surface, so a cohort tally reading empty
is distinguishable from a ledger that was missing, unreadable or cut.
Outcomes group into
`(work_class, lane)` cohorts; a cohort with
fewer than `minSample` resolved outcomes, or a zero/unmeasurable pool merge
rate, is refused with a status and `weight: null`, never guessed. Merge
evidence matches the sibling outcome folds: a recorded revert resolves the
outcome but never counts as a held merge — each cohort reports `reverted`,
and `merged`, `merge_rate`, the pool rate, `cost_per_merged_usd` and every
emitted weight rest on held merges only. Each cohort also reports three
decision-fidelity coverage counts over its members — `hinted` (standing
route_decision recorded a `preferred_lane`), `overridden` (recorded an
`override.reason`) and `diverged` (running lane differs from the decision's
`chosen_lane`, both recorded) — counts, not rates, honest zero when no member
carried the evidence. Each cohort also reports `market_decisions_known` and a
`market_decisions` block over the same newest `route_decision` verdict detail
`router.weight-proposals` tallies per group — any recorded
`market_lane`/`market_preferred`/`market_override`/`market_reasons`/
`market_rejected` field marks a decision that named the job: `lane_known`/
`lane_agree`/`lane_diverge`/`lane_none` split the recorded chosen lane against
the running lane (`lane_diverge` is the same count `diverged` reports;
members attributed through the chosen-lane fallback hold `lane_known`
coverage without an agree/diverge verdict), `lanes` tallies the chosen lanes,
`preferred_lanes`/`override_reasons` tally the declared hints and override
codes (`hinted`/`overridden` stay the coverage counts), `reasons_known`/
`reasons` tally the decision `reason_codes`, and `rejected_known`/
`rejected_reasons` tally the per-lane rejection codes each member
contributing once per distinct code — advisory context never folded into
the weight, the block null when no member recorded a decision. Each cohort
also reports `market_view_known` and a
`market_view` block over the market's recorded lane view the outcome fold
already joined — the newest `route_decision` row's `ranking_inputs` entry for
the lane that ran (`o.market_view`, the `lane_view()` snapshot `choose()`
sorted the eligible lanes on at decision time): per-signal coverage and means
for the derived `utilization` ratio, `empty_rate`, `yield_rate` and
`latency_s`, plus top-eight `postures`/`cost_classes` label tallies. The join
requires the outcome's standing lane, so every view in a cohort describes
that cohort's own lane — advisory context never folded into the weight, the
block null when no member recorded a view. Each cohort also tallies the
review evidence the
outcome fold already joined — `cross_review_known`/`cross_review`
(approve/reject/failed/skipped counts of the standing PR's newest recorded
cross-model verdict) and `review_load_known`/`review_load`
(triggered/refused gate-state counts plus `findings_mean` over the
observations that recorded a findings count, null when none did) — advisory
context beside the weight inputs, never folded into the weight. Each cohort
also reports a `non_held` block over its member outcomes that produced no
held merge (closed, reverted or still unresolved): verdict counts for empty
diffs, nonzero exits, launch-decision declines (`skipped`/`deferred`/`noop`)
and confirmed provider-wall holds, plus `publish_inferred` (members whose
standing publish verdict was a reaper-inferred empty) and the
`defer_covered`/`noop_covered` counts of keep-queued defers and terminal
no-ops whose standing verdict cited a non-self covering attempt, plus
top-eight label tallies for the
recorded `failure_class`, `empty_class`, `empty_tag`, `task_outcome`,
`publish_class`, `handoff_trigger`, `handoff_lane`, `handoff_target`,
`provider_wall_trigger`, `provider_wall_pattern`, `provider_wall_lane`
and `pool_kind`
evidence and the
launch-decision reasons behind the decline counts — `skip_reasons` (the
standing `skip_reason`, or `code:<skip_code>` for a gate-code-only decline),
`defer_reasons` and `noop_reasons`, with `unlabeled` marking a verdict row
that recorded no bounded reason — the same keys the sibling's
`unknown_skip_reasons`/`unknown_defer_reasons`/`unknown_noop_reasons`
tallies apply — the same advisory verdict surface
`router.weight-proposals` carries for its unknown cohort, never folded
into the weight. The block's nested `market` object carries the market's
recorded routing verdict on the same non-held members — the sibling's
`unknown_market_*` cluster: `decisions_known` counts members whose newest
`route_decision` named the job (any recorded `market_lane`/
`market_preferred`/`market_override`/`market_reasons`/`market_rejected`
field, the same gate `market_decisions` applies), `reasons_known`/`reasons`
tally the decision `reason_codes` over members that recorded a non-empty
list, `rejected` counts members whose decision recorded a non-empty
per-lane `rejected_lanes` list and `rejected_reasons` tallies the distinct
recorded rejection codes (each member contributes each code once however
many lanes rejected it for it), `lanes_known`/`lanes` tally the recorded
chosen lanes with `lane_agree`/`lane_diverge` splitting them against the
member's recorded running lane under the same recorded-lane gate
`market_decisions` applies, and `preferred_known`/`preferred` plus
`overrides`/`override_reasons` tally the declared lane hints and override
codes — queue-side routing-intent context, advisory and never folded into
the weight, the block null when no non-held member recorded a decision. The
block's nested `merge_queue` object carries the merge-events queue evidence
the outcome fold joined for the same non-held members' standing PRs — the
sibling's `unknown_merge_queue_*` cluster: `known` counts members whose
standing PR carried at least one recorded merge-events observation, `blocked`
counts members whose PR recorded at least one `blocked` reason and
`blocked_reasons` tallies the distinct recorded blocker codes (each member
contributes each reason once however many blocked rows recorded it), and
`check_failures`, `required_check_failures` (the merge-blocking `required: true`
subset), `checks_passed` (the observer's all-required-green boundary verdict),
`conflicts`, `retries` and `recuts` count members whose PR recorded at least
one of each signal — queue-side post-publish context naming what the merge
queue was doing with the cohort's unexplained work while its merge verdict
stayed unheld, advisory and never folded into the weight, the block null
when no non-held member recorded merge-queue evidence.
`empty_tags` tallies the fleet's recorded post-hoc
empty-job triage — the `job.empty-tag.v1` rows `phm jobs empty --record`
and the daemon's empty-tag-sync append to `metrics/empty-tags.jsonl`, the
closed `already_done`/`pool_cap`/`blocked`/`no_change_needed`/`unknown`
vocabulary — so an empty finish reads with its recorded cause beside the
finish row's own `empty_class`, the same `unknown_empty_tags` tally
`router.weight-proposals` carries. Each cohort also reports
`merge_queue_known`/`merge_queue` — the merge-events.jsonl queue evidence
the outcome fold joined for each member's standing PR: `blocked` and the
distinct `blocked_reasons` tally, `check_failures`,
`required_check_failures`, `checks_passed`, `conflicts`, `retries` and
`recuts` counts over members whose PR recorded each signal — the same
post-publish friction tallies `router.weight-proposals` carries, advisory
context never folded into the weight, with the block null when no member
recorded merge-queue evidence. Each cohort also reports
`red_master_known`/`red_master` — the red-master.jsonl incident evidence
the outcome fold joined for each member's standing PR: `unresolved`
counts members whose recorded incident still had no fix at report time
and `minutes_to_fix_mean` the mean recorded detection→fix span over the
resolved incidents, null when none resolved — the same post-merge
breakage tallies `router.weight-proposals` carries, advisory context
never folded into the weight, with the block null when no member
recorded red-master evidence. Each cohort also reports
`launch_failures_known`/`launch_failures` — the classified
launch_failed receipt the outcome fold joined for each member's newest
recognized attempt: `reasons`, `classes` and `actions` top-eight label
tallies over the recorded launch-death reason, retryable/permanent
class and retry/give-up action, plus `attempt_known` and
`attempt_mean` over the recorded cumulative attempt depths — the same
launch-churn tallies `router.weight-proposals` carries, advisory
context never folded into the weight, with the block null when no
member recorded launch-failure evidence. Each cohort also reports
`dupcheck_known`/`dupcheck` — the pre-launch duplicate screen's
evidence the outcome fold joined from `metrics/dupcheck.jsonl`'s
`queue.dupcheck-event.v1` rows: `actions` tallies the standing
skip/warn/launch decision words (the newest recognized decision
stands) and `tags` the post-hoc `already_done` outcome confirmations
(the newest recognized tag stands, folding independently of the
decision), top-eight label tallies over every member outcome — held
merges included, since the gate verdict is launch-side evidence about
the attempt — the same per-group figures `router.weight-proposals`
carries as `dupcheck_known`/`dupcheck_actions`/`dupcheck_tags`,
advisory context never folded into the weight, with the block null
when no member recorded dupcheck evidence. Each cohort also reports the
recorded host environment the outcome fold already joined — the same
per-group figures `router.weight-proposals` carries: `launch_probe_known`/
`launch_probe` tallies the launch-cost.jsonl `fleet.launch-cost.v1`
first-minute probe behind each member's standing `launch_cost_status`
(`measured` count plus per-figure coverage and means for peak processes
and mean/peak CPU percent of one core), and `launch_vitals_known`/
`launch_vitals` plus `pool_vitals_known`/`pool_vitals` carry the dispatch
`launch` receipts' and slot-throttle `pool` receipts' host
`mem_free_pct`/`swap_gb` readings as per-signal coverage and means plus a
`pressured` count of members whose recorded vitals crossed a
`MEMORY_GUARD` severe leg (free under `lowFreePct` or swap over
`swapBackstopGb`), once per member however many legs breach — the newest
receipt stands and a later unmeasured launch clears an earlier posture,
so each block describes the last recorded dispatch or detection
environment, never an average over attempts. Advisory context never
folded into the weight, each block null when no member recorded that
family's evidence. Each cohort also tallies the recorded composition
evidence the outcome fold already joined — the same per-group figures
`router.weight-proposals` carries, folded over every member outcome:
`repos_known`/`repos`, `models_known`/`models`, `tiers_known`/`tiers`
and `sublanes_known`/`sublanes` top-eight label tallies over the
bounded repo, executor-model (128-char bound), queue-tier (same bound)
and broker-share sublane words; `batch_members_known` over standing
`RQ-BATCH-*` session receipts plus `batch_size_known`/`batch_size_mean`
and `areas_known`/`areas` over the session's recorded member count and
the claim's source-area labels; and `experiment_arms_known`/
`experiment_arms` over the recorded `(ab, arm)` cells with a missing
half null — advisory context never folded into the weight, every
tally null or zero when no member recorded that evidence. Each cohort
also reports `passk_known`/`passk_mean` — the eval lane-scores
projection's standing `passPowK` the outcome fold already joined as
`o.passk`, the (lane, model) pair's pass^k score recorded only when
both halves resolved under a healthy projection and the pair was not
ambiguous — folded over every member outcome; the coverage count
reads exactly the members the eval evidence reached
(`inputs.evidence.eval` reports the projection's own health) and the
mean stays null when none recorded, advisory context never folded
into the weight. Each cohort
also tallies the recorded execution provenance the outcome fold
already joined — the same per-group figures `router.weight-proposals`
carries: `node_outcomes_known`/`node_verdicts` and
`session_pool_outcomes_known`/`session_pool_verdicts` count the members
carrying the node runner's `phm-node-runner.v1` and the session pool's
`fleet.session-pool.v1` finish verdicts and tally the recorded verdict
words, largest first (node-pack and pooled work produces artifacts or
queue result references rather than pull requests, so a recorded
verdict means the job reached its merge verdict through another path
after that attempt), and `recovery_children_known`/
`recovery_reasons`/`spawned_recovery_known` count the members carrying
the `claude_recovery` respawn link — the spawned children's recorded
causes (a child whose link recorded no usable cause counts toward
`recovery_children_known` but no reason cell) and the parents that
provably earned a respawn. Advisory provenance never folded into the
weight; the tallies stay zero and the label lists null when no member
recorded that evidence. Each cohort
also tallies the recorded attempt-identity evidence the outcome fold
already joined — the same per-group figures `router.weight-proposals`
carries: `task_hash_known`/`task_hash_repeat_jobs`,
`prompt_hash_known`/`prompt_hash_repeat_jobs` and
`rebase_hash_known`/`rebase_hash_repeat_jobs` count the members
carrying each launch_precheck digest and the subset whose digest at
least one other member also recorded — the same recorded identity on
two members is the dedupe machinery failing to keep one task to one
attempt, so a `merge_rate` over repeat members double-counts the same
work — while `base_sha_known` counts members carrying the upstream
base object id, a qualifier of the identity that tallies coverage
only and never repeats. Advisory context never folded into the
weight; every count is a real measurement over the retained window.
Each cohort also tallies the dispatch claim's own lane-move record the
outcome fold already joined — the launch-side sibling of the
`market_decisions` block, the same per-group figures
`router.weight-proposals` carries: `claimed_known` counts members
whose retained window still carries a `claim`/`batch_claim` receipt
(on-hint claims included), `lane_overrides_known`/
`lane_override_reasons` count the members whose newest claim left its
hinted lane and tally the recorded reason codes, `lane_hints_known`/
`lane_hints` keep the override cohort's recorded left-lane coverage
and top-eight lane labels (the market's `preferred_lane` on solo
claims, the member's own lane on `batch_claim` rows), and
`lane_blocked_known`/`lane_blocked_reasons` count members whose claim
recorded a non-empty `lane_hint_blocked_by` and tally the refused
preferred lane's blocking codes, each member once per distinct code —
a recorded empty list and `batch_claim` rows' absent field stay out,
the same gate the sibling applies. Advisory context never folded
into the weight; every tally null or zero when no member recorded
that evidence. Each cohort also reports `phase_times_known` and a
`phase_times` block over the recorded lifecycle phase durations the
outcome fold already joined — the same per-group means
`router.weight-proposals` carries as its
`ttm`/`queue_wait`/`ci_wall`/`publish_wait` evidence, folded over
every member outcome: `phase_times_known` counts members carrying at
least one recorded phase figure, and inside the block
`queue_wait_known`/`queue_wait_s_mean`,
`publish_wait_known`/`publish_wait_s_mean`,
`ci_wall_known`/`ci_wall_s_mean` and `ttm_known`/`ttm_s_mean` keep
each signal's own coverage and mean — the arrival → first-dispatch
admission wait, the finish → publish station wait, the
exactly-one-pair CI check wall and the standing merge verdict's
recorded opened-to-merged seconds (kept only on a merge verdict, so
its coverage is the merged subset). Each mean stays null when
nothing recorded that figure — never a zeroed duration and never
another phase's seconds — advisory context never folded into the
weight, the block null when no member recorded a phase figure. Each
cohort also reports `usage_known` and a `usage` block over the
recorded resource-consumption evidence the outcome fold already
joined — the same per-group figures `router.weight-proposals`
carries, folded over every member outcome: `tokens_known`/
`tokens_total_mean` over the finish row's `tokens_total`,
`token_mix_known` plus the four share means
(`token_fresh_input_share_mean`/`token_cache_read_share_mean`/
`token_cache_write_share_mean`/`token_output_share_mean`) under the
sibling fold's validity rule (all four breakdown figures recorded,
non-negative, a positive `tokens_total` and `cache_read +
cache_write <= tokens_in`), `acus_known`/`acus_mean` over the Devin
lane's billed ACU spend, `pool_pct_used_known`/`pool_pct_used_mean`
over the reward ledger's subscription percentage points,
`modeled_cost_known`/`modeled_cost_usd_mean` over the job-cost-model
ledger's modeled estimate, `usage_missing_known` over finishes whose
usage stayed unknowable with a recorded capture-gap label, and
`diff_files_known`/`diff_files_mean`/`diff_lines_known`/
`diff_lines_mean` over the finish row's recorded diff size. Beside the
block, `usage_sources_known`/`usage_sources` tally the finish row's
`usage_source` measurement-path label — which recorded path supplied
the cohort's usage figures — the same per-group top-labels
`router.weight-proposals` carries as `usage_sources`. Every
figure keeps its own unit and coverage — tokens, ACU, percentage
points, modeled USD, files and lines never sum or average together —
advisory context never folded into the weight (`cost_per_merged_usd`
covers only `cost_usd`-recording lanes; these are the subscription
lanes' consumption evidence), the block null when no member
recorded a consumption signal. Each cohort also reports
`shadow_known`/`shadow` — the `route.shadow.v1` advisory evaluations
`metrics/route.shadow.jsonl` records that tune joins by job itself
(the outcome fold does not read this ledger; `inputs.route_shadow`
reports the read's own state, valid row count and tail cut): the
newest recognized record per job under the sibling
`buildShadowPolicyReport`'s repo guard (an outcome whose recorded
repo differs from the evaluation's never joins) feeds `supported`
(members whose evaluation had enough same-class outcome evidence for
the class-failure-avoidance policy to form a pick), `disagreed`
(members whose recorded pick differed from the live lane — the
count reads "the fleet's own failure-avoidance replay would have
rerouted this work" beside the cohort's merge-rate inputs), `lanes`
(top-eight `shadow_lane` pick tallies) and `statuses` (top-eight
`support_status` tallies keeping `insufficient_support` and
`no_candidates` coverage apart from real picks) — advisory context
never folded into the weight, the journal observational by contract
(`dispatched:false`, the promotion gate requires prospective matched
evidence), the block null when no member recorded an evaluation.
The
report
also carries the outside-PR community-seat
tallies an optional `communitySeats` read supplies — an
`OutsidePrCommunitySeatsRead` (`readOutsidePrCommunitySeats` over
`metrics/outside-pr-outcomes.jsonl`, community-seats.ts), reported as
`community_seats_state`/`community_seats_truncated`/
`community_seats_ignored`/`community_seats_window_days` plus
`community_seats`/`community_seats_areas`/`community_seats_coverage`,
the same per-attributed-agent outside-PR tallies
`router.weight-proposals` carries. The journal is independent of the
jobs ledger: the seats report whenever a read was supplied, even when
the outcome fold found no usable jobs ledger, and outside PRs carry no
lane or work_class so the tallies are advisory context that never
enters a cohort or its weight; absent the option,
`community_seats_state` is 'unreported', distinct from 'missing'.
The report also carries the fleet controller's recorded lane-quality
verdicts an optional `controllerQuality` read supplies — a
`ControllerQualityRead` (`readControllerQuality` over
`queue/fleet-controller.json` `quality_receipts`,
controller-quality.ts), reported as `controller_quality_state`/
`controller_quality`/`controller_quality_invalid_rows` — the same
per-lane `route.quality.v1` newest-verdict list
`router.weight-proposals` carries — with each cohort's
`controller_quality` joining the verdict standing on its own lane.
Unlike the per-outcome tallies this is standing lane-level state, not
member evidence: every cohort on one lane carries the same verdict, a
lane with no recorded verdict reads null, and the verdicts never feed
the weight; absent the option, `controller_quality_state` is
'unreported', distinct from 'missing'. The state file is independent
of the jobs ledger: the verdicts report whenever a read was supplied,
even when the outcome fold found no usable jobs ledger.
Proposed
weights are the cohort
merge rate over the work-class pool merge rate clamped
to `1 ± maxShift` (defaults 5 and 0.1). `apply` appends deduplicated
`router.weights.v1` rows to `metrics/router-weights.jsonl` (0600); the journal
is advisory and no router consumes it. `phm router tune` is the thin
dispatcher. See [docs/router/tune.md](docs/router/tune.md).

# Phantom — shared core contract (M1/M2 baseline)

Resource-live sources accept optional `usage.liveSources` configuration (see
[resource evidence](docs/RESOURCE-EVIDENCE.md#publish-subscription-capacity)).
`ResourceLiveReading.confidence` is `high | medium | low | null`, derived from
the source tier; old sidecars without it remain readable. Observations may
carry `stale_after`, which can shorten but never extend the 15-minute TTL.
`DaemonCapacityPublisherDeps.refreshResourceLive?(cfg)` refreshes the rail after
a publisher cycle; production wiring is daemon-only and disabled in tests.
`OperatorUsagePageReader.read(provider, usageUrl)` returns a nullable observation;
the shipped implementation always returns null and is opt-in only.

This is the binding interface for Phantom's original index, launcher and
identity modules (the package was formerly named ashlr-hub). Do not change these
exported signatures without updating this file. Later milestones pin their own
contracts in `docs/contracts/`. All source is ESM/NodeNext:
**import sibling modules with `.js` extensions** (e.g.
`import { getGitStatus } from './git.js'`). Strict TypeScript.

The modules below use Node builtins only. The package as a whole declares a
small set of runtime dependencies in `package.json` (for example the MCP SDK,
`yaml`, `smol-toml`, `marked` and `tar`); do not add one without updating the
dependency contract and its verification together (see
[CONTRIBUTING.md](CONTRIBUTING.md)).

The canonical types are exported from **`src/core/types.ts`** — import them, never redefine.
That file is an entry point; the declarations live by domain in `src/core/types/`
(for example `config.ts`, `engines.ts`, `run.ts`).
Every module named below is implemented; the signatures are the required
baseline, and several have since gained optional trailing parameters (noted
inline).

The CLI ships as `phm` with the compatible `ashlr` alias (both run `bin/ashlr`).
The full, current command inventory is `phm help --all`.

## Headless ACP seats

`agents/acp-client.ts` exports `runAcpSeatTurn(opts: AcpSeatOptions,
deps?: AcpSeatDeps): Promise<AcpSeatResult>`. Options provide command, args,
cwd, prompt, exact model, async-capable qualifyModel, timeoutMs, optional signal
and permission (`read-only` by default, or `allow`). Dependencies inject spawn
and env. Results contain ok, code, text and optional message, sessionId and
stopReason. Qualification fails closed before spawning, with no paid fallback.
ACP config model selection defaults to exact values. Optional `planModelStep`
has signature `(target: string, configOptions: unknown): AcpModelStep`, returning
`{kind: 'set', configId, value}`, `{kind: 'done'}` or
`{kind: 'unplannable', reason}`. Each set replans from the response configOptions;
unplannable targets or more than four sets fail before prompting, without fallback.
No model control leaves selection to the agent's launch arguments.
Input lines and collected text are capped at 1 MiB each; stderr is discarded.
Timeout and abort notify session/cancel and terminate the child.

`devin/acp-seat.ts` exports `devinAcpSeatArgs(model): string[]`,
`devinQualifiedFreeModel(catalog: DevinModelCatalog, model: string, nowMs?: number): boolean`
and `runDevinAcpSeat(opts, deps?): Promise<AcpSeatResult>`. Wrapper options replace
command/args/qualifyModel/planModelStep with cliPath and catalog. The wrapper
uses nextDevinModelStep for family, effort and speed selection. Only exact free
ids from a native (`cli`) catalog with a parseable fetchedAt no older than
DEVIN_MODELS_MAX_AGE_MS and not in the future qualify (nowMs defaults to Date.now()).
Cache, fallback, aliases and lightning do not qualify.

## Bounded peer work dispatch (RQ-AGENTNET-DISPATCH-1)

`agents/bus-v2-schema.ts` retains `agent-bus.v2` and adds optional
`work.post.dispatch: {tier: fast|mid|work|frontier, scope, acceptance}` (4000/2000
character caps), and `work.result: {jobId, claimKey, queueId, receiptId, outcome,
reason?}`. Outcomes are `reserved|admitted|complete|failed`; reasons are bounded
codes. Queue/receipt IDs are `peer-work-<32 hex>` / `pw-<32 hex>`.
Existing work posts remain coordination-only without a dispatch payload.

`agentnet/work-dispatch.ts` exports
`consumePeerWork(session: PeerSession, input?: {apply?: boolean; after?: number;
filters?: PeerInboxFilterInput}, options?: PeerBusOptions)`. The host-owned
private `dispatch.json` beside peer
bindings supplies enabled state, peer allowlist, repository allowlist, tier ceilings
and exact permitted paths. See [Agent Bus dispatch](docs/AGENT-BUS.md#bounded-peer-dispatch).
`filters` is the optional `peers read` filter subset that can match a `work.post`
proposal (`from`, `excludeFrom`, `to`, `since`, `before`, `contains`, `id`,
`priority`, `job`, `key` — a `work.post` body declares `claimKeys`, so the
claim-key overlap can match it), parsed by the same `parsePeerInboxFilters` and applied by the
same `peerInboxMessageMatches` `peers read` uses; it only narrows which admitted
proposals are consume candidates — admission stays ledger/journal-proven, journal
reconciliation and the unpublished-result flush still cover every receipt, and a
proposal the filters drop stays pending on the bus. A malformed filter refuses the
whole call before any lock, journal or queue write.
Results contain status, dryRun, bounded results, `admitted` (the `work.post`
proposals the scanned page carried before the read filters narrow them),
`matched` (the `work.post` proposals the filters kept in that page), `skipped`
(the verified damaged-row count the tolerant bus scan proved — 0 on a clean
scan, so a dispatch over a partially-readable store never reports its
admitted/matched counts as complete coverage it did not verify), and a
cursor on success; a successful dispatch also reports `callsign`, the
enrolled callsign the session authenticated as — the consuming identity the
journal receipts name.
Only authenticated admission receipts qualify; labels and peer status messages
cannot authorize claims or prove completion. `readPeerInbox` admits a
`work.result` envelope only when the private journal proves this host published
that exact outcome body to the caller's callsign (latest sent outcome per
receipt), reports `workResults: missing|available|unavailable` for that
journal, reports `coordination: missing|available|unavailable` for the
private admission ledger — an unavailable ledger makes every non-`work.result`
admission unprovable, so the read answers `status:'unavailable'` rather than
serving journal-admitted mail alone — and echoes `callsign`, the enrolled
callsign the session authenticated as, on every returned page (ok or
degraded) so a multi-identity host confirms which inbox the read belongs to
without a separate `peers whoami` call. No shell,
engine, merge or spending is invoked. Queue task strings remain untrusted data
under existing worker gates.

`QueueJob` (RQ-SHARED-QUEUE-1) carries the optional market requirements
`max_tier` (tier ceiling; `tier` and `min_tier` may not exceed it), `data_class`
(`public|internal|confidential|restricted`) and `work_class`
(`bulk|standard|judgment`) beside `preferred_lane`, `needs`, `min_tier`,
`max_cost_class`, `exclusive` and `impact`; `validateQueue` refuses unknown
values, and `phm queue add` takes `--max-tier`, `--data-class` and
`--work-class`. `currentUnfed(statusJson, readyTsv, market?)`, `foldUnfedHistory(jsonl,
nowMs, windowHours)`, `foldMarketOverrides(jsonl, nowMs, windowHours)`,
`foldClaimOverrides(jsonl, nowMs, windowHours, truncated?)`,
`foldDecisionOutcomes(marketJsonl, jobsJsonl, nowMs, windowHours,
jobsTruncated?)`,
`foldRouteRejections(marketJsonl, nowMs, windowHours)`,
`foldReroutes(marketJsonl, nowMs, windowHours)` and
`renderUnfed(report)` in
`src/core/fleet/unfed-capacity.ts` and `src/core/fleet/unfed-market.ts` back
`phm fleet unfed` (`fleet.unfed.v1`). `currentUnfed` accepts `null` for an
unavailable ready queue, distinct from an empty string. In that case
`readyHinted` and `invalidRows` are null. `waiting` and a free, unheld lane's
`waitingElsewhere` and `unfed` are null where dispatcher counts are missing.
An object-valued dispatcher summary remains authoritative for tick counts
when its lane map is unavailable. A recorded zero waiting total establishes
zero waiting work for every lane.
`marketBlockedCodes(value, waitingElsewhere)` accepts a published reason count
only when it is positive and at most the lane's waiting-elsewhere count.
Live and historical readers keep valid reasons and lane counts when an
individual reason count fails this bound.
`unfedLanes` lists confirmed lanes and `unfedSlots` is null when the fleet-wide
bound cannot be established. Each resource's `feedable` counts the
waiting-elsewhere rows the lane does not reject — its
`deferred_after_selection` blocked count — and is null where per-row
eligibility was never evaluated (unknown waiting-elsewhere, or a lane that
recorded no blocked codes). `feedableLanes` lists unfed lanes with feedable
rows and `feedableSlots` is the fleet bound, null when any lane's feedable
count is unknown or the waiting total cannot bound a positive estimate.
Each resource's `hintedBlocked` carries the same derived per-row verdict for
ready rows whose resolved hint names that lane — the codes `blocked` records
for rows waiting elsewhere, including `deferred_after_selection` for hinted
rows the lane does not reject and the observed `disk_guarded`/fleet-stop
codes under the same rules — so a lane's own hinted work that quota, tier or
capability rules keep from launching is named instead of hiding behind
`readyHinted`. It is null where the lane's unfed evaluation never ran (a
published dispatcher verdict, a held/full/zero-target lane, missing
ready.tsv, or market inputs that leave no lane view) and an empty object
when the evaluation ran and no ready row hints the lane.
`currentUnfed`'s optional fourth argument is the set of job ids carrying the
dispatcher's `.diskguard` mark (`diskGuardedJobIds` over a `queue/run`
listing, the same evidence `phm fleet lane-starve` reads). When it is a set,
the derived blocked pass names each marked waiting-elsewhere row
`disk_guarded` — replacing `deferred_after_selection` for rows the market
would have passed, since the disk reuse-only gate deferred them before
market selection, and recorded beside a row's rejection codes otherwise —
so `feedable`/`feedableSlots` never count a row the disk gate holds. The
report's `diskGuardedRows` totals the marked market-evaluated waiting rows
and stays null when the listing or ready.tsv is unavailable; published
`unfed_capacity` verdicts are the dispatcher's own and are not folded with
the live mark set. `currentUnfed`'s optional fifth argument is the
`UnfedDiskGate` reading (`freeGb`, `reuseOnlyBelowGb`, `reuseOnly`) of the
runs volume behind those marks — the fallback live read, since the report
prefers dispatchd's own published `admission.disk_free_gb` sample when
status.json carries it (the frozen figure its `disk_reuse_only` verdict
derives from; a fresh `statvfs` can disagree with that frozen verdict in
both directions while the daemon keeps applying it): dispatchd writes a
mark only while its
reuse-only gate is active but leaves it in place after the volume recovers
until the job launches, so a carried mark is live evidence only while
`reuseOnly` is not false — on a recovered volume the mark is a stale
leftover that records ordinary market codes and can count as `feedable`,
while `diskGuardedRows` still totals the carried marks. An unmeasured gate
(`null`, or `reuseOnly: null`) keeps marks as evidence, matching dispatchd's
fail-closed disk read. The report exposes the reading as `diskGate` (null
when neither the published sample nor the caller's read measured);
`readUnfedReport` measures the runs root
with the same `statvfs`/`DISK_REUSE_ONLY_GB`/`DISKGUARD_TEST` +
`DISKGUARD_FREE_GB` seams dispatchd applies.
`unfedExitCode(report)` returns 2 when freshness
is unconfirmed. For fresh reports it returns 1 when any lane is confirmed
unfed, 2 when no lane is confirmed unfed and the bound is unknown, or 0
when the report establishes no unfed capacity. The report's `marketTruncated` boolean
is true when the bounded work-market journal read omitted older bytes.
History, overrides, rejections and decision outcomes may then be incomplete
for the requested window. The additive `resourcePlan` block compares the
advisory resource-plan target with running jobs and waiting work. Lane-open
jobs count as potential lane supply in the advisory comparison, and so do
rows whose hint names no lane the dispatcher runs — the market routes them
like open work under an `unknown_preference` override (`marketHintIsOpen`),
while an absent local-execution hint stays dead supply. It does
not reinterpret dispatcher decisions or change the exit status. A missing or unreadable journal is indicated by
the market folds' `available: false`. `foldMarketOverrides` collapses the
window's `route_decision` rows to each job's latest decision and tallies
`lane_override`s by reason and hinted-to-chosen lane; the report's
`overrides` field carries the counts (`available`, `decided`, `overridden`,
`byReason`, `lanes`). `foldClaimOverrides` tallies the window's jobs.jsonl
`claim`/`batch_claim` events — launches that actually left their hinted
lane, including `batch_session` moves decisions never record — into the
report's `claims` field (`available`, `truncated`, `claimed`, `overridden`,
`unclaimedLaunches`, `byReason`, `lanes`). A missing or unreadable jobs ledger sets `available`
to false and `claimed`, `overridden` and `unclaimedLaunches` to null. A readable ledger
with no matching evidence returns zero counts. `unclaimedLaunches` counts in-window
`launch` receipts no claim record could pair with — launch activity every
dispatcher version writes but only the dedupe protocol attributes, so
`claimed: 0` beside a positive count means overrides are unknown, not that
nothing launched. A `batch_claim` naming an `RQ-BATCH-*` session is held as
the same kind of reservation: dispatchd journals it before the route lock
and spawn, so it counts only when that session's own `launch` receipt
confirms the attempt, and a `launch_terminal` receipt or a release that
journals none leaves the member uncounted — the member's next claim is what
counts. An `RQ-BATCH-*` `launch` with no pending member claims stays
excluded like the session claim itself. Counts from a truncated tail
are lower bounds. `foldDecisionOutcomes` joins the same collapsed
latest-per-job decisions to the newest recorded outcome in the retained
jobs.jsonl tail through the router outcome fold, partitioning decided jobs
into `hinted`/`overridden`/`open`/`unrouted`/`unexplained` outcome tallies
(`decided`, `known`, `merged`, `unmerged`, `reverted`, `unresolved`) plus
`byReason` override-reason counts and per-`work_class` tallies in the
report's `decisionOutcomes` field (`available`, `jobsAvailable`,
`jobsTruncated`, `decided`); a missing jobs ledger leaves every decided
job `unresolved`, never a fabricated outcome. `foldRouteRejections` reads
the same collapsed decisions' `rejected_lanes` — every lane the market
refused each job, with its recorded reason codes — into the report's
`rejections` field (`available`, `decided`, `unrouted`, `lanes`,
`byReason`): `lanes` tallies rejected lanes per job with per-lane reason
counts, `byReason` counts each job once per reason across all its rejected
lanes, and malformed entries or codes are skipped rather than guessed.
`foldReroutes` reads the journal's `queue_reroute` rows — the Leader's own
re-hints of READY rows toward under-target included lanes ahead of an
expiring quota deadline, recorded outside the route_decision stream — into
the report's `reroutes` field (`available`, `receipts`, `jobs`, `byReason`,
`lanes`, `costClassPinned`): every valid receipt counts once since each is
one applied lane move rather than a re-stated decision, `jobs` collapses to
distinct job ids, `byReason` tallies receipts by expiring-quota reason code,
and `lanes` tallies hinted-to-target lane pairs (null `from` for open work)
with per-pair receipt and distinct-job counts; rows failing the writer's
contract — missing marker, no `expiring_*` code, malformed lane, deadline,
count or timestamp fields — are skipped rather than guessed. The writer's
additive `max_cost_class_before`/`max_cost_class_after` pair records the
cost-ceiling pin each re-hint applies to the row's requirements spec
(null `before` is the market's metered default); `costClassPinned` counts
the receipts whose before-ceiling was metered-permitting — null or
'metered' — and whose after-ceiling is 'included', i.e. re-hints that
revoked metered fallback, and stays null when no in-window receipt carried
the well-formed pair so pre-disclosure windows report unknown, never a
fabricated zero. The optional
`market` carries the
dispatcher's own input files (slots.json, models.json, budget-overrides.json,
adaptive.json, HOLD, router-queue.md, the envelope-less rows' prompt bodies
under queue/prompts/ with the runs-root <job>.prompt fallback, the
candidate-gate verdicts `readReadyAdmission` probes — the repo clone under
~/Projects/ashlrai, the prompt realpath under the literal queue/prompts/
prefix and the prompt file — the empty-retry blocks
`readReadyRetryBlocks` folds from the bounded metrics/jobs.jsonl tail,
each row's own prompt cell, the same origin/HEAD probes and the recent
empty attempts' <job>.log tails, plus the
per-job gate files
bin/batch-sessions.json, queue/claude-recoveries.json and
state/resource-live.json); when slots.json parses, a derived
report recomputes per-lane `blocked` reason codes with the same eligibility
rules as `contrib/mac/work_market.py` and dispatchd's post-choose
`unavailable` writers, reported as `derivedReasons: true`.
Ready rows are validated exactly like `work_market.requirements` — a malformed
job id, tier or requirements spec (including a spec-less row whose
router-queue.md `(attrs)` envelope fails `from_envelope`) is rejected before
the market sees it, so it is counted in the report's `invalidRows` and left
out of the normal `waiting`/unfed calculation. dispatchd's candidate gate
rejections — a missing repo clone, a prompt cell whose realpath escapes
queue/prompts/ or a prompt file that is not there — join the same count
when the read supplies admission verdicts, matching the dispatcher's `bad`
tally; off the dispatchd host (no ~/Projects/ashlrai checkout root) the
gate stays unmodelled and those rows keep counting as waiting. Ready-file counts and derived
blockers use the first valid row per job ID. For a derived admission-stopped
tick, the first row per job with a valid ID and tier supplies the raw lane
hint without validating requirements. Published tick counts retain the
dispatcher's row accounting.
Reports also carry `fleetStop` (`admission_stopped` | `global_admission` | null): the
tick's fleet-wide stop in the dispatcher's own codes, read from status.json's
`paused`/`admission` verdict for either source. Published `blocked` codes
provide fallback evidence, and derived per-lane reasons use the fleet-wide
stop when recorded. `fleetStopWhy` (`string | null`) names the recorded
reason the stop fired, assembled only from status.json's own fields: the
`paused` marker parsed like the PAUSE file (timestamp plus reasons), the
same-tick admission block's `gate_reason`/`reason`, or — when the
dispatcher kept no reason string — the running/cap and launched/claim_limit
comparisons; it is bounded plain text and stays null when the stop carried
no readable detail or no stop was recorded. The one market skip status.json
cannot record is dispatchd's desktop-update interlock
(`desktop_update_interlock.held(H)` on `~/.ashlr/DESKTOP_UPDATE_STOP`), so an
`admission_stopped` verdict that arrives with no recorded reason reports
`desktop update interlock held` when the caller probed the sentinel as held
(`UnfedMarketInputs.desktopInterlock`, which `readUnfedReport` fills from
`desktopUpdateInterlockPresent()`); an absent, released or unprobed sentinel
leaves the reason null rather than guessed. Every report carries `statusAsOf` (status.json's `last_tick`
as ISO-8601, or null) and `statusFresh` (boolean, or null when no evaluation
clock was supplied): fresh requires a `dispatchd.status.v1` schema, a
parseable non-future `last_tick`, and an age within the same two-minute
window the spend projection uses; a stale or untimestamped snapshot is
reported as the last published state, flagged rather than hidden.

`QueueStore.claim(id, owner, intake?: {job: QueueJob; guard: () => void})` may
atomically insert a new READY job and claim it under the existing queue lock.
The optional synchronous host guard runs under that lock; an existing ID or an
invalid intake fails without mutation. The two-argument claim contract is unchanged.
`queue/decompose.ts` exports its existing `promptText(field, value, max): string`
validator for shared bounded, printable, secret-free queue prompt validation.

`PeerRequest.work` is a `work.post` or `work.status` body, accepted only for a
directed task; it becomes the authenticated bus body with the same enrollment
and audience checks. The send verifies the shared work feed first: a proposal's
provider must be named or resolvable through the sender callsign's registered
runtime and its job id must be unannounced; a status must name a job the feed
shows and only the job owner — by label or shared registered identity, the
projection's own rule — may move it. An unreadable feed refuses — so a peer
body cannot post the receipt that would poison the projection for every reader.
An accepted `work.status` then runs the same post-accept effects every local
`work.status` send runs — the coordination `statuses` record
(`PeerResult.statusRecorded`) and, on a terminal status, the claim-holder wake
fan-out (`PeerResult.claimHoldersWoken`/`claimHolders`) — through the shared
`src/core/agents/bus-work-status-effects.ts` helpers, with the callsign
resolving through the identity registry for the poster's own-claim skip and
an unresolvable callsign degrading to exact owner-label matching.
The CLI adds `phm agentnet peers post <to> <work-json>` and
`phm agentnet peers dispatch [--after <cursor>] [--apply] [--json]`.
Dispatch is a read-only preview unless apply is exactly true. Results use only
the local bus and its current comms/participant allowlist, never a Slack send.

Devin autoland (additive): `src/core/devin/autoland.ts` exports
`runDevinAutoland({apply, cap?}, deps?) -> Promise<DevinAutolandResult>` and
`setDevinAutolandPaused(paused)`. Results carry v:1, ok, mode, passId,
decisions and landed count; scanned decisions aggregate skipped-session counts
by not-ours/already-archived/not-finished. Decisions include reason and optional session,
bundle attachment, PR, job, commit count and auto-merge metadata. Dependencies
inject API, self identity, landing, command runner, clock, KILL and home.
Cap defaults to 3 (1–10); dry runs never persist. Apply decisions append to
autoland.jsonl. The client adds optional serviceUserId/isArchived and
archiveSession(orgId, sessionId), returning a validated DevinSession using
create retry policy. `autoland-timer.ts` exports ensureDevinAutolandTimer(deps?)
and stopDevinAutolandTimer(); resident passes are single-flight and unrefed.
The CLI adds `phm devin autoland [--apply] [--cap N] [--json]` and pause/resume.

Devin landing (additive): `src/core/devin/land.ts` exports
`landDevinSession(request: DevinLandRequest, deps?: DevinLandDeps): Promise<DevinLandResult>`
and its parsers; `DevinClient` gains `listSessionAttachments(orgId, sessionId)`
and `downloadAttachment(orgId, uuid, name, maxBytes)` (the key is never sent past
the API's redirect), and `DevinFetch` init gains optional `redirect: 'manual'`.
The CLI adds `phm devin land --session <id> [--repo <name>] [--base <b>] [--job <id>]
[--bundle <name>] [--apply] [--json]`, a dry run unless `--apply`; it runs the
pinned `publish.sh` unchanged and refuses repos outside its allowlist.

---

## src/core/types.ts — THE CONTRACT (types only)

The shapes below are the baseline fields. `AshlrConfig` has since gained many
optional sections (`firm`, `phantom`, `locus`, `genome`, `notify`, `foundry`,
`daemon`, `plugins`, `pulse`, `user`, `fleet`, `comms`, `reasoning`, `devin`),
and `models` / `telemetry` gained optional keys; read `src/core/types/config.ts` and
[`schema/config.schema.json`](schema/config.schema.json) for the full shape.

```ts
export interface TidyRule { match: string; matchType: 'glob' | 'regex' | 'ext'; dest: string; description?: string }

export interface AshlrConfig {
  version: number;
  roots: string[];
  editor: 'cursor' | 'vscode';
  staleDays: number;
  categories: Record<string, string>;
  tidyRules: TidyRule[];
  keepers: string[];
  models: { lmstudio: string; ollama: string; providerChain: string[] };
  telemetry: { pulse?: string };
  tools: Record<string, string>;
}

export type ItemKind = 'repo' | 'doc-folder' | 'doc' | 'asset' | 'symlink' | 'other';

export interface GitStatus { branch: string; dirty: number; ahead: number; behind: number; lastCommit: string | null }

export interface IndexedItem {
  id: string; name: string; path: string; kind: ItemKind;
  category: string | null; description: string | null;
  org: string | null; remote: string | null; language: string | null;
  lastModified: string; active: boolean;
  sizeBytes?: number; git?: GitStatus; linkTarget?: string;
}

export interface AshlrIndex { version: number; generatedAt: string; root: string; items: IndexedItem[] }

export interface TidyMove { from: string; to: string; rule: string }
export interface TidyPlan { moves: TidyMove[]; skipped: { path: string; reason: string }[] }
```

---

## src/core/config.ts — config + path constants

Responsibility: own `~/.ashlr/`, load/save config, provide defaults seeded from the real Desktop layout.

```ts
export const CONFIG_DIR: string;                 // ~/.ashlr
export const CONFIG_PATH: string;                // ~/.ashlr/config.json
export const INDEX_PATH: string;                 // ~/.ashlr/index.json
export function defaultConfig(): AshlrConfig;     // seed roots/categories/keepers/tidyRules, resolve tool paths
export function loadConfig(): AshlrConfig;        // read CONFIG_PATH; create dir + write default if missing
export function saveConfig(c: AshlrConfig): void; // write CONFIG_PATH (mkdir -p CONFIG_DIR)
```

Imports: `node:os`, `node:fs`, `node:path`, `./types.js`.

---

## src/core/git.ts — git introspection

Responsibility: read git state without third-party deps (shell out to `git` via `node:child_process`).
Must tolerate repos where `.git` is a **file** (worktrees/submodules), missing upstream, and zero-commit repos.

```ts
export function isRepo(dir: string): boolean;
// True if `dir` contains a `.git` entry (directory OR file).

export function getGitStatus(repoPath: string): GitStatus | null;
// Branch, dirty count (porcelain), ahead/behind vs upstream, last-commit ISO.
// Returns null if not a repo or git unavailable. A zero-commit repo returns
// its branch with lastCommit null.

export function getRemoteOrg(repoPath: string): { remote: string | null; org: string | null };
export function getRemoteOrgAsync(repoPath: string): Promise<{ remote: string | null; org: string | null }>;
// Parse `origin` remote URL; extract org from ashlrai/*, masonwyatt23/*, evero-consulting/* style paths.
```

Imports: `node:child_process`, `node:fs`, `node:path`, `./types.js`.

---

## src/core/classify.ts — categorization + metadata

Responsibility: classify a path and extract cheap metadata. No git calls here (git.ts owns that).

```ts
export function categoryOf(path: string): string | null;
// Map an absolute path to a category by matching against cfg.categories folders / Desktop layout.
// NOTE: implementation may read config via loadConfig() OR accept it — keep signature path-only;
// resolve config internally.

export function describe(path: string): string | null;
// One-line description: README first H1, else package.json "description", else null.

export function primaryLanguage(path: string): string | null;
// Best-effort primary language (package.json => TS/JS, presence of go.mod, Cargo.toml, pyproject.toml, etc.).

export function kindOf(path: string): ItemKind;
// 'symlink' (lstat) > 'repo' (isRepo) > 'doc-folder'/'asset'/'doc'/'other' by name + dirent type.
```

Imports: `node:fs`, `node:path`, `./types.js`, `./git.js` (isRepo).

---

## src/core/index-engine.ts — scan + persist

Responsibility: walk roots (depth ~3), build IndexedItem[] using classify + git, persist/load index.json.
Must detect symlinks and NOT double-count symlink targets that point into `github/`.

```ts
export function buildIndex(cfg: AshlrConfig, opts?: BuildIndexOptions): AshlrIndex;
// Scan cfg.roots, classify each entry, attach GitStatus for repos, compute `active` from staleDays.
export function buildIndexAsync(cfg: AshlrConfig, opts?: BuildIndexOptions): Promise<AshlrIndex>;
// Same index, but repos' git reads run off the event loop, 8 repos at a time (CLI/onboard/doctor use this).

export function loadIndex(): AshlrIndex | null;   // read INDEX_PATH; null if absent/invalid
export function writeIndex(i: AshlrIndex): void;   // write INDEX_PATH (mkdir -p CONFIG_DIR)
```

Imports: `node:fs`, `node:path`, `./types.js`, `./config.js` (INDEX_PATH), `./classify.js`, `./git.js`.

---

## src/core/tidy.ts — loose-file tidy planner

Responsibility: plan and apply moves of loose top-level files per cfg.tidyRules. Honor `keepers` (never move),
skip symlinks, skip git repos, skip the indexed KEEPERS. Plan is always dry-run; apply is the only mutator.

```ts
export function planTidy(cfg: AshlrConfig): TidyPlan;
// Examine loose entries under roots; for each, first-matching tidyRule => TidyMove; else skipped w/ reason.

export function applyTidy(plan: TidyPlan): void;
// Execute plan.moves with fs.rename (mkdir -p dest). Idempotent/safe: skip if source gone or dest exists.
```

Imports: `node:fs`, `node:path`, `./types.js`.

---

## src/cli/open.ts — launchers

Responsibility: open a path in editor / Finder / Terminal. Best-effort, never throw on launch failure.

```ts
export function openInEditor(path: string, cfg: AshlrConfig): void;
// Build deep link from cfg.editor: cursor://file/<path> or vscode://file/<path>; `open` the URL.

export function openInFinder(path: string): void;   // `open <path>`
export function openInTerminal(path: string): void; // best-effort: open Terminal/tmux at path
```

Imports: `node:child_process`, `./../core/types.js`.

---

## src/cli/picker.ts — interactive selection

Responsibility: let the user choose one item. Use `fzf` ONLY if present on PATH; otherwise a
built-in `node:readline` numbered picker. **fzf is NOT installed by default — the builtin is the primary path.**

```ts
export function pick(items: IndexedItem[]): Promise<IndexedItem | null>;
// Resolve to the chosen item, or null if cancelled / empty input.
```

Imports: `node:child_process`, `node:readline`, `./../core/types.js`.

---

## src/cli/index.ts — CLI entrypoint

Responsibility: parse argv and dispatch. Invoked via `bin/ashlr` (installed as `phm`
and `ashlr`) -> `dist/cli/index.js`. No default export; runs on import (top-level).
The `switch (cmd)` in `main()` is the source of truth for top-level commands;
`src/cli/help.ts` (`HELP_ENTRIES`) and `src/cli/completions.ts` mirror it, and
`test/cli-registry-drift.test.ts` fails on drift. The baseline commands this
contract pins:

| command            | flags                | behavior |
| ------------------ | -------------------- | -------- |
| `index`            | `--refresh`          | build + writeIndex (force rebuild on --refresh) |
| `go [query]`       | `--open` \| `--cd`   | fuzzy-pick (or filter by query); --open in editor, --cd prints path for shell cd |
| `status`           |                      | summarize index: counts by kind/category, dirty/stale repos |
| `ls [category]`    |                      | list items, optionally filtered by category |
| `open <query>`     |                      | resolve query -> item -> openInEditor |
| `tidy`             | `--apply`            | planTidy (print); with --apply run applyTidy |
| `config`           | `get \| set \| path` | read/write config; `path` (or no subcommand) prints CONFIG_PATH |
| `help`             | `[<topic>] [--all]`  | topic-grouped usage; `--all` prints every command |

Imports: everything in `core/` + `cli/open.js` + `cli/picker.js`.

---

## src/raycast/* — Raycast extension (own package.json)

Lives in `src/raycast/`, excluded from the root tsconfig and eslint. Has its own `package.json`,
`tsconfig.json`, and Raycast dependencies. Reads the SAME `~/.ashlr/index.json` (do not re-scan in Raycast).

- `src/raycast/src/lib/index.ts` — load + parse `~/.ashlr/index.json` into `IndexedItem[]`
  (copy/share the `AshlrIndex`/`IndexedItem` types from `core/types.ts`).
- `src/raycast/src/lib/open.ts` — editor/Finder deep-link helpers mirroring `cli/open.ts`.
- Raycast command files (list view over IndexedItem, actions: open in editor, reveal in Finder, copy path).

Contract for the lib layer:

```ts
// src/raycast/src/lib/index.ts
export function loadIndex(): AshlrIndex | null;   // read ~/.ashlr/index.json
// src/raycast/src/lib/open.ts
export function openInEditor(path: string, editor: 'cursor' | 'vscode'): void;
export function openInFinder(path: string): void;
```

---

## M2 — identity & model awareness

M2 turns `~/.ashlr/config.json` into the unified source of truth and adds Phantom
Secrets identity (the separate `phantom` CLI) + local-model awareness. **Hard rules for every M2 build agent:**

- Zero runtime deps — Node builtins only (`node:child_process`, global `fetch`, `node:fs`, ...).
- **Probes NEVER throw.** Return a typed result with `up:false` / `error` on any failure.
- **Phantom is READ-ONLY and NEVER prints secret VALUES** — names/status only.
- doctor/providers MUST tolerate every endpoint being up OR down without crashing.
- `init` MUST be NON-TTY safe (no hang when piped / no stdin).
- Verify `phantom` subcommand flags at runtime via `phantom --help`; degrade gracefully.

### types.ts additions (already in THE CONTRACT)

```ts
export interface ProviderEndpoint { id: 'lmstudio' | 'ollama' | string; url: string; up: boolean; models: string[]; error?: string }
export interface ProviderRegistry { providers: ProviderEndpoint[]; activeProvider: string | null; chain: string[] }
export interface PhantomStatus { installed: boolean; version: string | null; initialized: boolean; secretNames: string[]; capability: PhantomCapabilitySnapshot; agentReport?: PhantomAgentReportRollup; error?: string }
export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';
export interface DoctorCheck { id: string; label: string; status: DoctorCheckStatus; detail: string; fix?: string }
export interface DoctorReport { generatedAt: string; checks: DoctorCheck[]; summary: { pass: number; warn: number; fail: number } }
// AshlrConfig also gains: phantom?: { enabled: boolean }   (models unchanged)
```

### src/core/providers.ts — local-model/provider registry + failover

Responsibility: probe local-model endpoints (LM Studio, Ollama), build a registry, resolve the
active provider via the configured chain. Pure probes; never throw.

```ts
export async function probeEndpoint(id: string, url: string): Promise<ProviderEndpoint>;
// fetch `url` (LM Studio: GET http://localhost:1234/v1/models -> data[].id;
// Ollama: GET http://localhost:11434/api/tags -> models[].name). On any error/timeout:
// { id, url, up:false, models:[], error }. On success: up:true with parsed model names.

export async function getProviderRegistry(cfg: AshlrConfig): Promise<ProviderRegistry>;
// Probe each provider implied by cfg.models (lmstudio/ollama) in cfg.models.providerChain order;
// chain = cfg.models.providerChain; activeProvider = first probed provider that is up, else null.

export async function resolveActiveProvider(cfg: AshlrConfig): Promise<string | null>;
// Convenience: id of the first up provider in chain order, or null when none are reachable.
```

Imports: global `fetch`, `./types.js`.

### src/core/phantom.ts — Phantom Secrets identity layer

Responsibility: read-only introspection of the `phantom` CLI. NAMES/STATUS ONLY — never values.

```ts
export function phantomInstalled(options?: { cwd?: string; timeoutMs?: number }): boolean;
// True if `phantom` binary resolves on PATH (e.g. spawnSync('phantom','--version') or 'which phantom').

export function getPhantomStatus(options?: { cwd?: string; timeoutMs?: number; includeAgentReport?: boolean }): PhantomStatus;
// SYNC. spawn phantom (spawnSync) read-only: version (`phantom --version`),
// initialized + secret NAMES (`phantom status` / `phantom list`; verify flags via `phantom --help`).
// NEVER capture or return secret values. On any failure: degrade gracefully with error set.
```

Imports: `node:child_process` (spawnSync), `./types.js`.

### src/core/doctor.ts — one-glance health check

Responsibility: aggregate config, phantom, and provider health into a single DoctorReport.

```ts
export async function runDoctor(cfg: AshlrConfig): Promise<DoctorReport>;
// Run checks (config present/valid, editor resolvable, phantom status, each provider endpoint,
// activeProvider resolvable, index freshness). Build DoctorCheck[] with pass/warn/fail + fix hints.
// generatedAt = new Date().toISOString(); summary = roll-up counts. Never throws.
```

Imports: `node:fs`, `./types.js`, `./config.js`, `./phantom.js`, `./providers.js`.

### src/cli/index.ts — M2 commands (extend existing dispatch)

Add to the argv dispatch (do not remove existing commands):

| command  | flags    | behavior |
| -------- | -------- | -------- |
| `doctor` |          | `runDoctor(loadConfig())` -> print checks + summary; exit non-zero if any `fail`. |
| `init`   | `--yes`  | idempotent onboarding: ensure config, detect+offer phantom + local models, set editor, `saveConfig`. **NON-TTY safe** — when stdin is not a TTY (or `--yes`), accept defaults and never prompt/hang. |

Both are implemented in `src/cli/doctor-init.ts` and loaded lazily from the dispatch switch.

---

## Native seat resolution — fresh authority vs historical display

`src/core/resources/native-profile.ts`, `account-identity-witness.ts`, `reading-cache.ts`.

- `resolveNativeSeatLaunch(options) -> NativeSeatLaunchResult` — **unchanged signature.**
  Every call reads the APFS volume identity afresh. Launch, admission, `captureEpoch`,
  `remember`, `witness`, `readResourceAccountLocalEpoch` and
  `recheckResourceAccountIdentitySnapshot` use only this path.
- `resolveNativeSeatDisplayMetadata({ accountsRoot, provider, seatId? }) -> NativeSeatDisplayMetadata | null` — **new.**
  Same manifest/launcher/directory/inode/template checks, but the volume identity may be
  a private per-device observation up to 60 s old (failures cached too, 32 entries).
  `NativeSeatDisplayMetadata` is `{ seatId, provider, command, nativeStatePath }`: no
  `ok`, `launch` or `executable`, so it is not a `NativeSeatLaunchResult`/`NativeSeatLaunch`.
- `readResourceAccountDisplayEpoch(accountsRoot, account) -> ResourceAccountDisplayEpoch | null` — **new.**
  `{ scope: 'historical-display-only', profileDigest, displayEpochDigest, accountDigest? }`;
  deliberately not assignable to `ResourceAccountLocalEpoch`.
- `createResourceReadingCache` gains optional `readDisplayEpoch`; `ResourceReadingCache.lastKnown`
  uses the display epoch and no longer calls `witness()`. `witness()` stays fresh, and cached
  volume data never mints a witness, capacity or financial evidence. Historical labels are unchanged.
- Consequence: after a volume change, `witness()`, `captureEpoch` and launch reject at once,
  while `lastKnown` display may stay historical for up to 60 s.

---

## Pools JSON gift-credit row

The gift-credit row of `pools.v1` (`phm pools --json`, `GET /api/app/pools`, built in
[`pools-view.ts`](src/core/fleet/pools-view.ts)) carries three fields. They appear only on rows
with `creditUnit: "usd"`.

- `creditAsOf` is the ISO 8601 timestamp of the last balance reading.
- `creditClosed` is `true` when the lane is closed and `false` otherwise.
- `daysLeft` is the whole number of days until the gift expires, `0` once it has expired.

An unknown `creditAsOf` or `daysLeft` is `null`. `creditClosed` is never `null`: it is
`false` unless the lane is known to be closed.

## Pools burn target, waste alert and watch

Every `pools.v1` row also carries `burnTargetPctPerHour` (remaining percent over the hours
to the reset; `null` when usage or the reset is unknown) and `wasteAlert` (`true` when a
current reading projects more than `POOLS_WASTE_ALERT_PCT` = 10% unused at the reset). A
reader of an older server treats an absent `burnTargetPctPerHour` as `null` and an absent
`wasteAlert` as `false`.

[`pools-watch.ts`](src/core/fleet/pools-watch.ts) exports `runPoolsWatch(options): Promise<number>`
(frames written), `formatPoolsWatchFrame(view, intervalS)`, `poolsWatchAlerts(view)`,
`parsePoolsWatchInterval(raw)` and the `POOLS_WATCH_{DEFAULT,MIN,MAX}_INTERVAL_S` bounds
(30, 5, 3600 seconds). `phm pools --watch` is the CLI over it; it never writes.

---

## Build / run

- `npm run build` → tsc → `dist/`
- `bin/ashlr` (chmod +x) → `import('../dist/cli/index.js')`
- Install: `npm install -g @ashlr/phantom` (provides `phm` and `ashlr`), or from a
  checkout run `./install.sh`, which builds and links `phm` and `ashlr` into `~/.local/bin`
- Config/index home: `~/.ashlr/` (created on first run)

## Fleet status API v1

`phm fleet status-api --json` emits one `fleet.status-api.v1` object and exits 0;
invalid arguments exit 2 and an unexpected read failure exits 1. It reads the
local `~/.ashlr-runs` dispatcher state only, without starting work. `sources`
reports `healthy`, `missing`, or `degraded` for status, claimed, queue and
metrics. Missing or degraded queue counts and incomplete hourly publication
counts are null (including when the 50-record publication cap is reached). `sessions` lists up to 200 validated claimed job identifiers,
lane, tier and claim time; this is a claim observation, not proof of a live
process. `lanes` lists up to 200 observed lanes, running and target counts,
held state, 24-hour merge count and available slots. Availability is null unless
status is healthy, unpaused and observed within 60 seconds; it is not a slot
reservation. Truncation flags describe each list. `observedAt` is the producer's
last tick; `generatedAt` is the read time. Recent outcomes are the producer's
24-hour lane merge counts and the number of publication records in the last hour
(null at the underlying 50-record cap). No free text, environment,
credentials, paths, or job contents are returned. Partial source health must be
checked before interpreting observations as complete. Each lane also carries
`effectiveTarget`, the fleet controller's load-shed ceiling from the
dispatcher's `effective_target` (null when the producer does not publish it).
Available slots count against the launch target — the configured target
tightened by `effectiveTarget`. Fresh, unpaused snapshots also bound each lane
by the shared remaining fleet slots when the embedded admission record provides
valid `cap` and `running` counts. An explicit admission stop reports zero.
The lane values share the same fleet ceiling and cannot be added together.
Missing or unusable fleet counts leave the lane-local calculation in place.
The runs-directory reader exposes the embedded record's remaining slots as
`admissionHeadroom`, with null for unavailable evidence.

## Lane target snapshot v1

`src/core/fleet/runs-lane-targets.ts` exports `readLaneTargets` and
`setLaneTarget`, returning `LaneTargetsV1` from `queue/slots.json`:

```ts
export interface LaneTargetRow {
  lane: string; target: number; floor: number; ceiling: number | null;
  hardCap?: number;
  held: boolean; heldReason: string | null; heldUntil: string | null;
  pausedFrom: number | null; lastChange: string | null; changedBy: string | null;
}
export interface LaneSkip { lane: string; reason: string }
export interface LaneTargetsV1 {
  v: 1; generatedAt: string; sourceState: 'healthy' | 'missing' | 'degraded';
  lanes: LaneTargetRow[]; skipped?: LaneSkip[];
}
```

A null or omitted on-disk `ceiling` projects as `ceiling: null`, meaning no
fixed ceiling. Numeric ceilings must be nonnegative safe integers at or above
the floor. `hardCap` is present when the lane has a nonnegative safe integer
`hard_cap` in the source. Target writes respect the floor and the smaller of the lane's
numeric `ceiling` and `hard_cap`, when present; without either cap there is no
fixed upper bound. Extra dispatcher fields are preserved.

Invalid lane rows are omitted from `lanes` and reported as `{lane, reason}` in
the optional `skipped` array, which is absent when no rows were skipped.
Per-row skips leave `sourceState: 'healthy'`; malformed or unsafe files still
report `degraded`, and missing files report `missing`. A malformed hold flag
or non-string global `last_change_by` makes the whole source unavailable.
Writes to a skipped lane fail with `LaneTargetError('unavailable')` (503).
`phm fleet lane-target --json` passes through this snapshot; text output shows
an unbounded ceiling as `none` and includes skipped-lane reasons.

## Persistent fleet worker sessions (RQ-CMP-ORG-RUNTIME-1)

`src/core/fleet/session-pool.ts` exports `sessionPoolPolicy(policy?:
SessionPoolPolicy): Required<SessionPoolPolicy>` and
`runSessionPool(ports: SessionPoolPorts, policy?: SessionPoolPolicy,
signal?: AbortSignal): Promise<SessionPoolResult>`.

- Policy fields: `tasks` (default 100, range 1–100), `rotateAfterTasks`
  (25, 1–100), `rotateAfterMs` and `taskTimeoutMs` (1,800,000 each,
  range 1–1,800,000), `renewEveryMs` (3,000, range 1–3,000). A context rotates
  between tasks; its maximum age is rotation age plus one task timeout.
- Ports: unique non-secret `id`, `now(): number`, `held(): boolean`,
  `heartbeat(): void`, `pull(): Pulled | null`, `renew(JobClaim): JobClaim | null`,
  `complete(JobClaim, resultRef: string): boolean`, `leave(): void`,
  `open(): SessionExecutor`, `emit(SessionPoolEvent): void`. Queue ports are
  synchronous authority transactions, matching the existing node pool. Lease
  periods must exceed the renewal interval plus transport latency.
- `SessionExecutor` provides `run(Pulled, AbortSignal): Promise<string>` and
  synchronous `close(): void`, which must fence/terminate outstanding work.
  One context handles sequential tasks; only one task is claimed at a time.
- Result: `{ completed: number, contexts: number, reason:
  'limit' | 'empty' | 'aborted' | 'held' | 'failed' }`. After valid setup the pool
  owns cleanup, including failure paths. Invalid policy/identity throws.
- Node, leader and task fences remain authoritative. Renew before execution,
  periodically during execution and before completion. Death, cancellation,
  timeout or lost authority stops the batch. Unfinished tasks become routable
  at claim expiry (30 seconds by default), including after SIGKILL or failed
  leave. Completed tasks never requeue. External effects require sink-side
  fencing; this does not promise exactly-once effects.
- `SessionPoolEvent`: schema `fleet.session-pool.v1`, ISO `ts`, `sessionId`,
  `context` number and `event` (`session_start`, `session_rotate`, `launch`,
  `finish`, `session_stop`). Task rows include unique attempt `job` and logical
  `jobId`; finish `outcome` is `completed` or `lease-expiry`. No prompts, output,
  credentials or fencing tokens are logged. Metrics failure stops admission.

The host adapter exports `openSessionRunner(runner: string): SessionExecutor`
and `runHostSessionPool(runner: string, policy: SessionPoolPolicy,
signal?: AbortSignal): Promise<SessionPoolResult>`. The latter validates the
operator-owned executable, requires existing node-pool configuration and local
provider login, honors host pause/KILL/capacity, joins with one slot, and appends
to `~/.ashlr-runs/metrics/jobs.jsonl`. It refuses jobs requiring secret access.

`phm fleet session run --runner /absolute/owned/runner --tasks 100
--rotate-after 25 --json` invokes a persistent `runner session` process per
context. Stdin carries one JSON line `{protocol: "phm-session-worker/v1", job,
claim}` per task. Stdout must return exactly one line `{protocol:
"phm-session-worker/v1", jobId, token, resultRef}` (at most 4 KiB), matching
that task's fence. Only an ID-shaped result reference is retained. Stderr is
ignored. The runner must sandbox provider work, fence each effect at its sink,
retain context between tasks, and terminate on stdin EOF. A new process resets
context. Arbitrary queued commands are never executed. This protocol requires
a compatible host runner; existing one-shot `runner run` programs need an
adapter. Exit codes: 0 drained/batch limit, 1 held/interrupted/failed, 2 usage.
Existing `fleet session <job> --json [--follow]` behavior is preserved.

## Fleet merge-batch action compiler v1

`src/core/fleet/merge-batch-runner.ts` exports these pure signatures and types:

```ts
const MERGE_BATCH_RUN_SCHEMA: 'fleet.merge-batch-run.v1';
type MergeBatchRiskTier = 'low' | 'standard' | 'protected' | 'unknown';
type MergeBatchActionKind = 'enqueue-merge' | 'rebase' | 'close-review' | 'wait';
function classifyMergeBatchRisk(pr: MergeBatchPr, testsImportingTier1?: ReadonlySet<string>): MergeBatchRiskTier;
function runMergeBatch(input: MergeBatchRunInput): MergeBatchRun;
```

`MergeBatchRunInput` requires `plan: MergeBatchPlan` (`fleet.merge-batch.v1`)
and `prs: readonly MergeBatchPr[]` from the same snapshot. Optional inputs are
`snapshotComplete: boolean`, `hold: ReadonlySet<string>` (short/full repo or
`*#number`), `existing: readonly RebasePlanExistingJob[]`, and
`testsImportingTier1: ReadonlySet<string>`. At most 5,000 PRs and existing jobs
are accepted; mismatched membership or readiness evidence throws. No clock or
I/O is used. `generatedAt` comes from the input plan. Snapshot parsing now adds
`MergeBatchPr.filesComplete?: boolean`; false preserves absent, capped or invalid
wire file evidence that normalization would otherwise erase.
`MergeBatchPr.supersededBy?: number` retains explicit merged-replacement evidence
from hygiene reports for close-review, including reports without file data.

`MergeBatchRun` contains `schema`, `v: 1`, `repo`, `generatedAt`, counts keyed by
`MergeBatchActionKind`, and `actions` in planned order. Every `MergeBatchAction`
contains `number`, `batch`, `headSha`, `kind`, `reason`, `ready`, `afterMerged`,
`riskTier`, `ci: 'targeted' | 'full'`, and `job: MergeBatchRebaseJob | null`.
Only merge/rebase actions may be ready. Complete file evidence and an exact
40-hex head are required; merges additionally require non-draft MERGEABLE/CLEAN.
Dirty, conflicting and behind heads rebase. Known holds and active jobs wait.
Explicit recut/rebase replacements flag close-review; overlap or title equality
alone never justifies closure. Existing one-attempt rebase refusals remain.

`MergeBatchRebaseJob` contains `id` (the existing `RQ-REBASE-<short>-<pr>-<head7>`
convention), full `repo`, `number`, `headRef`, `headSha`, `pool: 'any'`,
`tier: 'work'`, `status: 'READY' | 'WAITING'`, `afterMerged: number[]`, and
`securityPinRequired: boolean`. This is structured dispatch input, not an
already-written queue row. Dependencies name PRs that must **merge**, not jobs
that merely finish rebasing. Refresh the snapshot and replan after each merge
or rebase; never dispatch WAITING jobs against the old base. Disjoint file sets
can act concurrently; each shared file carries its last predecessor, bounding
the dependency list to fewer than 300 entries per action.

Risk classification checks protected paths (including Tier-1 tests) and pinned
machinery before docs/test-only detection. `low` recommends targeted CI;
standard/protected/unknown recommend full CI. This path-only hook grants no
check bypass: required checks, secret scans, diff-level test-tamper checks,
Security pins and the scheduled full suite remain governed by existing policy.
Consumers must revalidate repository/head/base, holds and current coverage
before execution. Close-review always requires content/evidence review.

`src/cli/fleet-merge-batch-run.ts` exports
`cmdFleetMergeBatchRun(args: string[], deps?: FleetMergeBatchRunDeps): Promise<number>`.
Its dependencies extend `FleetMergeBatchDeps` with optional `existing` and `hold`
injections. `phm fleet merge-batch-run --input open-prs.json --repo ashlrai/phantom --json`
reads the same bounded snapshots as `fleet merge-batch`; JSON is the default.
Use a gh open-PR snapshot with `headRefOid`, `mergeable`, `mergeStateStatus`,
`isDraft`, and `files` for executable recommendations. Reports without those
fields produce waits. Piped stdin and `<root>/fleet/open-prs.json` also work.
The CLI reads `<root>/queue/{router-queue.md,ready.tsv,hold-list.txt}` and reports
queue/hold source health; missing evidence is disclosed, never execution authority.
It shares the existing read-only queue parser through
`readRebaseCoverage(queueDir: string, readText: (path: string) => Promise<string>): Promise<CoverageRead>`
in `src/cli/fleet-rebase-plan.ts`; `CoverageRead` has `state: 'ok' | 'missing' | 'degraded'`
and `jobs: RebasePlanExistingJob[]`. Exit 0 emits actions, 1 emits an empty error
report for unusable/incomplete input, and 2 indicates invalid arguments.

The CLI also emits `train: GreenMergeTrain | null`. The pure
`planGreenMergeTrain(prs: readonly MergeBatchPr[], run: MergeBatchRun, rows: readonly unknown[]): GreenMergeTrain`
in `src/core/fleet/green-merge-train.ts` consumes the same validated snapshot and
action report, with healthy hold/coverage reads required by its caller. A train
has `authority: 'proposal-only'`, `validation: 'required-checks-on-combined-commit'`,
`baseRef: string | null`, `members: {number, headSha}[]` and `deferred: {number, reason}[]`.
It selects at most 16 ready enqueue actions in PR-number order, with one base,
disjoint files, explicit OPEN/non-draft identities, matching full head OIDs,
complete files confirmed by changedFiles, and nonempty, uncapped observed checks
with no failures/pending entries and at least one success (completed skipped/neutral
lanes are allowed). Missing/unhealthy queue or hold evidence produces null in the CLI.
This proposes combined validation only: consumers must recheck head/base identities,
required-check names/App identities, review, holds and Security policy through the
existing protected merge queue. It grants no CI reuse or permission to merge.
Nothing invokes gh, merges, closes, dispatches jobs or changes CI configuration.

## Feedback-to-fix pipeline — RQ-GROK-FEEDBACKLOOP-1

`src/core/fleet/feedback-triage.ts` exports pure `triageFeedback(signal, existing)`:
`FeedbackSignal {source, text, refs}` becomes an ignored reason or a classified
`TriageResult {kind, priority, suggestedLane, suggestedTier, dedupeKey, promptSeed}`.
`feedback-ingest.ts` exports bounded dependency-injected `ingestFeedback`.
`feedback-cycle.ts` exports `runFeedback` and pure `feedbackDigest`.
`src/cli/fleet-feedback.ts` exports `cmdFleetFeedback`; scan previews by default,
apply uses existing drop admission, and digest reports twelve-hour observations.
No merge, publish, send or scheduler authority is added. The full limits,
dedupe, protected-scope and failure contract is in the
[feedback pipeline contract](docs/contracts/CONTRACT-RQ-GROK-FEEDBACKLOOP-1.md).

## Fleet merge queue snapshots

The `mergeQueueAge(input, now?)` snapshot API and optional revision pins are
specified in [Merge queue age from a snapshot](docs/FLEET-API.md#merge-queue-age-from-a-snapshot).
The `prepareMergeQueue` result contract is in
[Local lookahead preparation](docs/FLEET-MERGE-BATCH.md#local-lookahead-preparation).

## Fleet chief-of-staff v1

`src/core/fleet/chief-of-staff.ts` exports `FleetSnapshot`, `ChiefOfStaffPlan`,
`CHIEF_OF_STAFF_SCHEMA = 'fleet.chief-of-staff.v1'`,
`CHIEF_OF_STAFF_LIMITS: { lanes: 64; jobs: 200; outcomes: 1000; brief: 12000 }`,
`parseFleetSnapshot(value: unknown): FleetSnapshot` and
`planChiefOfStaff(snapshot: FleetSnapshot): ChiefOfStaffPlan`.
`src/cli/fleet-chief-of-staff.ts` exports `FleetChiefOfStaffDeps` (optional
`read(path): Promise<string>`, `runsDir`, `now(): Date`, `out(text)` and `err(text)`)
and `cmdFleetChiefOfStaff(args: string[], deps?: FleetChiefOfStaffDeps): Promise<number>`.
The [v1 schema contract](docs/contracts/CONTRACT-FLEET-CHIEF-OF-STAFF-V1.md)
defines bounds, deterministic rules, read-only capture and literal advisory
authority. Core has no I/O or ambient clock; the CLI never applies a plan.
## Fleet proof artifacts

`fleet.proof.v1` carries bounded claims, evidence provenance, command exits,
diff statistics, risk classification and a reviewer checklist. The bridge
publisher captures actual staged Git and runner artifacts before publication;
`phm fleet proof verify <resultRef>` checks the local digest-bound bundle without
executing commands. Agent assertions alone never establish proof. See
[the fleet proof contract](docs/contracts/CONTRACT-FLEET-PROOF-V1.md) for schema,
trust boundary, bounds, redaction and Security-pinned deployment requirements.

## Maintainer PR dependency preparation

`MaintainerRunEvidence.nodeDependencies` is a list of
`MaintainerNodeReceipt` values (`v: 1`, `recipe: 'node-locked-v1'`, manager,
source tree, lockfile SHA-256, package count, and installed `node_modules`
tree SHA-256). `needsMaintainerNode(commands)` selects `pnpm`, `bun`, `npm`,
`npx`, and `yarn` verification commands. The host validates every selected
lockfile before network access, then runs only frozen/clean installs with
lifecycle scripts disabled, a temporary credential-free home/cache, and a
scrubbed environment. `MaintainerNodeAttachment.assertCurrent(worktree)` binds
lockfile bytes and installed dependency-tree identity across each confined
command; `close()` removes the temporary cache root. Tool directories are
granted read-only confinement only when required by the selected package
manager. `prepareMaintainerNodeDependencies` accepts the exact worktree, source
tree, base-derived commands, cancellation signal, and authorization check; its
optional resolver/subprocess dependencies are injection seams for hermetic
callers, not alternate production authority. The detailed `verify-pr` operator
contract is in
[the releasing guide](docs/RELEASING-HISTORICAL.md#verify-an-existing-maintainer-pr).

## Bridge publisher diff scope (`contrib/mac/publish.sh`)

The publisher stages only the job's change set, never ambient worktree state.
Change set = paths whose worktree content differs from the job's fork point
(`git merge-base BASE HEAD`) plus untracked, non-ignored files that are not
scratch-shaped (`*.backup *.bak *.orig *.rej *.patch *.diff *.swp *~ .DS_Store`).
An optional manifest `~/.ashlr-runs/<job>.files` (one repo-relative path per
line, written ops-side from the work claim) is authoritative: only listed paths
are staged; a malformed manifest aborts (`scope-manifest-invalid`). The index is
reset to BASE before staging, so a stale fork point cannot re-revert main.
Excluded paths are reported as `NOTE SCOPE_EXCLUDED`. The integrated-merge
profile is unchanged. Secret-shape, G1 and protected-path gates are unchanged.
Live install needs a Security re-pin.
## Fleet outcome measurement and advisory policy v1

`buildOutcomeMetrics` in `src/core/fleet/outcome-metrics.ts` folds injected job
events into attempt-cohort lane/model-tier rates, measured USD estimates,
repo merge velocity, seven-day revert rates and merge-time percentiles.
Missing evidence stays null; sample counts and event references accompany
measurements. `suggestOutcomePolicy` returns bounded, evidence-backed
`PolicySuggestion` advice with `suggestOnly: true`; it never applies changes.
`generateWeeklySelfReport` produces Markdown for chief-of-staff attachment.

`phm fleet metrics report --hours 24 --json`, `suggest --json` and `weekly`
read the jobs ledger only, keeping its newest bounded tail on oversized
ledgers and marking cut evidence degraded. Weekly defaults to 168 hours. The
[full contract](docs/contracts/CONTRACT-FLEET-OUTCOME-METRICS.md) defines
cohorts, observation coverage, unknowns, thresholds and exit codes.

## Agent peer mesh

[CONTRACT-AGENTNET-PEERBUS](docs/contracts/CONTRACT-AGENTNET-PEERBUS.md) pins
session-bound callsigns, team-only peer messages, Slack provisioning drafts,
the approval-gated broker and bounded chief-of-staff delegation.
`phm agentnet peers read` additionally accepts post-admission filters
(`--from`, `--exclude-from`, `--to`, `--with`, `--since`, `--before`,
`--contains`,
`--id`, `--kind`, `--body-kind`, `--priority`, `--peer-kind`, `--thread`,
`--reply-to`, `--job`, `--result`, `--key`) owned by
`agentnet/peer-inbox.ts`; they narrow the admitted page only and never affect
admission or cursor semantics. `--key` keeps bodies whose declared claim keys
overlap the query under the shared `claimKeysOverlap` verdict every other bus
read's `--key` applies — a `work.post` body's `claimKeys` entry or a
`work.result`/`work.claim`/`work.release` body's own `claimKey`, validated by
the same `parseClaimKey` grammar; `peers dispatch` accepts it in its
work.post-matchable filter subset for the same reason. `--matched` adds the session's true filtered
total — `countPeerInboxMatches` walks every live retained receipt after the
page's cursor under the identical admission proofs and filters, reporting
`null` when the count cannot be proven (an unreadable dispatch journal leaves
the work.result admission half unprovable) and never an invented 0.
## Persistent specialist identities (RQ-GROK-SPECIALISTS-1)

`src/core/fleet/roster.ts` owns `fleet-specialist-roster.v1`: named identities,
feature domains, lane/model preferences, relative memory paths, current-job
metadata and outcome statistics. `src/core/fleet/specialist-memory.ts` appends
markdown job outcomes and renders bounded, scrubbed context for future prompts.
`src/cli/fleet-roster.ts` exposes `phm fleet roster list|show|assign|note --json`.
The live session roster stays separate. Storage, exported functions, failure
behavior and verification are pinned in
[the specialist roster contract](docs/contracts/CONTRACT-SPECIALIST-ROSTER.md).

## Fleet orchestration cycle (`fleet.orchestration.v1`)

`phm fleet orchestrate [--snapshot <path|auto>] [--top <1..8>] [--apply] [--json]`
composes chief-of-staff, roster/memory, authenticated peer bus, weekly outcome
metrics and the owner thread. Default top is three. Preview performs reads only.
Apply requires fresh (at most 60 seconds old), available fleet evidence and the
existing host peer session; it never dispatches, merges, edits the queue or applies
policy. Run the command again to observe subsequent dispatch outcomes and plan
the next cycle. This command does not install a daemon or change lane execution.

PLAN retains chief-of-staff ordering and attaches weekly metrics suggestions with
`suggestOnly: true`. DELEGATE chooses idle roster identities with an explicit
matching lane allowlist, in stable identity order, and includes bounded historical
memory and relevant outcome advice. Existing peer authentication, audience,
approval, rate and KILL/pause gates remain binding. EXECUTE belongs to existing
dispatch; a handoff is no claim or proof of execution. MEASURE reads the jobs
ledger afresh each cycle; unknown evidence remains unknown. REPORT records one
bounded leader verdict/brief through `postOwnerNotice` in the desktop owner thread;
it does not add a transport or send an unsolicited external reply.

`orchestrateFleet` in `src/core/fleet/orchestrate.ts` accepts fixture snapshot/events
and host options. Apply serializes using the existing roster lock and reserves
`orchestration.json` receipts before peer sends. Job/lane/queue-time receipts dedup
retries, including drafts and uncertain delivery; a crash reservation stays visible.
A later matching finish releases only this loop's current-job metadata, without
claiming merge/proof acceptance. Undated reused job IDs remain deduplicated. The
private journal is capped at 2,000 receipts and fails closed at capacity; state
repair/archival is an operator task. Exit 0 means the cycle completed without
attention items, 1 means incomplete/refused evidence or delivery, 2 means usage.
Hermetic end-to-end coverage lives in `test/fleet-orchestrate.test.ts`.

## Fleet memory shed plan (`fleet.shed-plan.v1`)

`planFleetShed(input, nowMs = Date.now())` takes a dispatcher status snapshot
and an optional evaluation time in epoch milliseconds. The snapshot's
`last_tick` must parse to a time within the inclusive 60-second window ending
at `nowMs`. Outside that window, including missing or invalid timestamps,
numeric measurements are `null` and pressure and lane recommendations are
`unknown`. Lane names and kinds remain available, and `gaps` explains the
freshness requirement.

## Per-lane measured history

`resource-live/store.ts` exports `resourceHistoryPath`, `readResourceHistoryFile`,
`parseResourceHistory`, `appendResourceHistory`; `history.ts` exports
`summarizeHistory`, `projectLaneHistory`, `readLaneHistory`. Types:
`ResourceHistoryPoint`, `ResourceHistoryFile`, `LaneHistory`, `RESOURCE_HISTORY_SCHEMA`.
The private `<runs>/state/resource-live-history.json` (`resource-live.history.v1`)
stores seven days, at most 2016 points per allowance, spaced at least five minutes.
`ResourceLiveFeed.history` and `loadSensorReport().history` carry lane-keyed history;
`WorldProjectInput.laneHistory` projects optional `WorldModel.sensors.lanes[].history`
with hourly real points, measured burn, exhaustion and reset. CLI: `cmdUsageHistory`.

## Devin Review

`DevinClient.triggerPrReview(orgId, prUrl): Promise<DevinPrReview>` posts a manual
review (create retry policy); `getPrReview(orgId, prUrl, commitSha?)` reads the
latest review. `parseDevinPrReview(unknown)` fails closed to null.
`DevinPrReview` retains the required provider fields: status, repo_path,
pr_number, commit_sha and created_at. `DevinApiError.errorCode: string | null`
is a scrubbed provider ProblemDetail code, limited to 64 safe characters.

`src/core/devin/pr-review.ts` exports `parseDevinPrRef`, `DevinPrRef`,
`planDevinPrReview`, `devinPrReviewKey`, `triggerDevinPrReviewOnce`,
`DevinPrReviewDeps`, `DevinPrReviewResult`, `DevinPrReviewReason`,
`readDevinReviewFindings`, `DevinReviewFindings`, `DevinReviewSignal` and
`fleetDevinReview`. Requests reserve a repo/PR/head key under a local store lock
before contact; ambiguous outcomes cannot be retried. Unknown weekly allowance
refuses contact; quota errors stop further requests that local day.
Config `devin.review.maxPerDay` defaults to 5; 0 disables review requests.
`MergeAutopilotPr.devinReview?: DevinReviewSignal | null` and injectable
`MergeAutopilotDeps.devinReview` expose advisory evidence only: classification
and merge gates are unchanged. Dry runs neither contact Devin nor journal.
`src/core/devin/review-signal.ts` exports `recordDevinReviewSignal`,
`reviewSignalJournalPath`, `DevinReviewSignalRecord`, `DevinReviewSignalInput`
and `DevinReviewSignalOptions`: each applied merge-autopilot `fleetDevinReview`
observation appends one bounded `review-signals.jsonl` row under the Devin home —
the gate outcome, the devin-bot findings count on the verified head (bodies
never journaled) and the merge-state producer attribution — accumulating the
per-producer review-load evidence the self-improvement loop folds. 'planned'
predictions and off-contract identities journal nothing; every failure returns
false rather than breaking the sweep.

## Devin weekly capacity

`DevinWeeklyInput` and `DevinWeeklyDeps` accept optional `accountId` and `model`.
`DevinWeeklyCapacity` emits optional `account_id` and `model`: the connected Devin
org ID and configured fleet model, omitted when unknown. Explicit dependencies
override these defaults. `devinWeeklyObservation` forwards these and `window_start`.
`ResourceLiveObservation` accepts optional `account_id`, `model`, `window_start`;
the engine retains them in verified readings and normalizes window instants like
`reset_at`. Preview observations carry the first matched free model ID, never an
account ID (the CLI catalog exposes none).

`src/core/devin/weekly-capacity.ts`: `measureDevinWeekly`, `readDevinWeeklyCapacity`,
`publishDevinWeeklyCapacity`, `readPublishedDevinWeekly`, `devinWeeklyObservation`,
`devinPreviewObservation`, `devinWeeklyWindow`, `devinWeeklyAllowance`, `devinWeeklyLine`
and `DevinWeeklyCapacity { used, limit, remaining, limit_source, window_start, reset_at,
burn_rate_per_hour, sessions, source, observed_at, state, reason }`. Unknown fields are
`null`. `DevinSession.createdAtMs` (optional) and `devinInstantMs` come from
`core/devin/client.ts`. Config: `devin.weeklyAcuAllowance`, `devin.weeklyResetAt`.
`ResourceLiveSourceOptions` gains `readDevinWeekly`, `readDevinPublished` and
`readDevinModels`. See [Devin weekly allowance](docs/RESOURCE-EVIDENCE.md#devin-weekly-allowance).

## Node host capacity

`src/core/drive/nodes/admission.ts` (pure) is the one per-node admission
function the node worker, both `phm node join` paths, the router and
`phm nodes` share. `admissionPolicy(ramBytes, override?)` returns
`AdmissionPolicy { maxSlots, minFreeMemoryPercent, maxSwapGb,
maxSwapoutsPerMin, minFreeDiskGb, maxLoadPerCore }` scaled by RAM (up to
12 GiB: 1 slot, 20% free memory, 4 GiB swap, 1.5 load per core; up to
24 GiB: 3 slots, 6 GiB swap; up to 48 GiB: 8 slots, 15%, 12 GiB swap, 2 per
core; larger: `nodeRamSlots`, 15%, memguard's 48 GiB backstop, 2 per core;
every tier 20 GiB disk and memguard's 100 swap-outs per minute). An override
never lifts `maxSlots` past `nodeRamSlots`. `admitNode(node, pressure,
policy, running?)` admits only when every whole-host gate in `HostPressure`
holds (free memory, kernel pressure level, used swap, swap-out rate, free
disk, one-minute load per core) and returns `NodeAdmission { node, admit,
slots, maxSlots, running, held, detail, reason }`; `reason` is plain words
such as `muse: swap 8.5 GB used (ceiling 4 GB), refusing`. A `null` reading
holds memory, swap, kernel pressure and disk; an absent one skips that gate.
`pressureFromHostStats(stats)` maps beat telemetry. `nodeRamSlots` and
`packRamBytes` moved here and stay re-exported from `capacity.ts`.

`assessNodeCapacity(ramBytes, memory, freeDiskBytes, light?, options?)` and
`readNodeCapacity(light?, options?)` delegate to `admitNode` and accept
optional `CapacityOptions` with a trusted pack name/resource hint
(`memory-bound` or `cpu-bound`), injected CPU (`readCpu`), memory-headroom
(`readMemory`), free-disk (`readDisk`) and swap-out counter (`readSwapouts`)
readers, `swapoutsPerMin`, `node` (named in the reason and used to find the
fleet-profile override) and `policy` (a partial `AdmissionPolicy`).
`NodeCapacity` gains optional `reason`; the beat sample never carries it.
Load gates every pack once a reading exists; CPU-bound packs also require
finite nonnegative load averages and a positive integer
`availableParallelism`, with one-minute load plus one fitting parallelism.
The light profile is `min(2, slots)`. `readNodeCapacity` samples memory
through `allocatableMemoryHeadroom` (macOS `memory_pressure` free share with
kernel telemetry, Linux /proc meminfo plus PSI, Windows CIM) and derives
the swap-out rate between its own samples (`swapoutRate`); other platforms
read nothing and hold `memory-unmeasured`. `readHostCpu()` and
`readHostPressure()` are the platform readers; `nodeSlotBudget(ramBytes,
policy?)` is the admission slot cap the host-slot lease registry shares.

`NodeProfile` (`fleet.profile.v1`) gains optional `minFreeDiskGb`,
`maxLoadPerCore` and `maxSwapoutsPerMin`; `profileAdmission(profile)` maps a
profile to an override (`maxCliAgents`, `memoryFloorPercent`, `maxSwapGb`
always) and `profileAdmissionLookup(profiles?)` gives one per node id.
`assessProfileCapacity` is removed. `planRoutes(state, now, owner?,
policyFor?)` skips a node whose fresh beat telemetry (`routerAdmission(node,
now, policy?)`, under 2 minutes old) is over a whole-host gate and names the
gate in the capacity fix; the store passes the fleet-profile lookup. The
`phm nodes` row (`NodeRow.admission?`) carries the reason, and a peer over
its gate reads `held`.

`readNodeCapacity` applies `shareNodeCapacity(capacity, options?)`, with optional
injected `HostSlots` registry/owned `HostSlotLease`. The physical host's existing
advertised RAM budget is shared by every worker identity on the OS account,
independent of `ASHLR_HOME` and `HOME`. `HostSlots.acquire(budget)` atomically
leases the lowest available slot; `lease.release()` requires ownership. Workers
acquire before pull, check the actual pack before spawn and retain leases through
runner close. Full occupancy never revokes an existing lease.

New `NodeCapacity.held` values are `host-slots-exhausted`,
`host-slots-unmeasured`, `cpu-pressure`, and `cpu-unmeasured`, always with zero
slots. Pool `status` includes local `capacity`; worker results report holds.
The private registry uses native hardware digest/boot identity (macOS
IOPlatformUUID and boot-session UUID, Linux machine-id and kernel boot_id, or
Windows MachineGuid and a SHA-256-derived boot UUID from LastBootUpTime ticks,
each under a separate digest domain); missing identity,
unsafe paths or corrupt state hold admission. Leases have no time-based expiry:
a crashed worker's reservation remains until verified offline cleanup or reboot.
See [node admission](docs/NODES.md#small-mac-enrollment-and-admission).

## Node provider binaries and runner errors

`src/core/drive/nodes/provider-binary.ts` exports `NODE_PROVIDERS`,
`isNodeProvider`, `providerBinaryCandidates(provider, deps?)`,
`binaryCandidates(name, deps?)`, `executableFile(path)`,
`resolveProviderBinary(provider, deps?) => string | null`, the single absolute
allowlist resolver (no `PATH` lookup), `providerSessionEnv() => NodeJS.ProcessEnv`,
the scrubbed session environment provider-CLI probes and node-runner spawns
receive (allowlisted identity/locale/temp/CLI-home names only, `HOME` pinned to
the resolved home, `USER`/`LOGNAME` falling back to the OS account), plus
`COMMUNITY_CLI_CANDIDATES`, `installedAgentClis(deps?) => string[]`, the bare join's
installed-community-CLI probe (file presence at the same allowlist only — no
execution, sign-in check or credential read), and `unverifiedCliCaps(caps,
deps?) => string[]`, the explicit `--caps` honesty check naming advertised
caps whose agent CLI — or provider-suffixed pack cap (`pack:codex-file`,
`pack:claude-worktree`, the `-file`/`-worktree` packs the bridge generates for
codex/claude lanes) — has no binary at the allowlist; other `pack:*` names are
runner-declared and unchecked. `providerLaneCap(cap) => NodeProvider | null`
maps a cap to the provider CLI it executes — the lane itself or a provider
pack — or null; the standalone `phm node join --caps` pays the per-provider
sign-in probe (`providerSignIn` in the reply) only when an advertised cap
maps to one. `signedOutProviderCaps(caps, signedOut) => string[]` names the
advertised caps whose provider — through the same `providerLaneCap` mapping —
is in the `signedOut` provider set, sorted and deduped; contributor status's
`signedOutLanes` and `phm node status`/`list`'s `signed-out-caps=` annotation
share it so both surfaces strand the same caps for the same verdicts. The
allowlist covers macOS and
user-level locations first, then version-manager shims and Linux system
locations (`/usr/bin`, `/bin`, `/snap/bin`); appended locations only resolve
when nothing earlier exists. `provider-binary.ts` also exports
`PROVIDER_LOGIN_COMMANDS`, the login command each sign-in-probed provider's
own CLI documents. `worker.ts` adds
`probeProviderBinaries(run?, deps?) => ProviderBinaries`,
`probeProviderStates(run?, deps?, providers?) => ProviderProbe[]` — the same
exit-code-only
sign-in probe kept per provider (`signIn` `ok`/`failed`/`unknown`/`absent`,
`binary` the resolved path or null), narrowed to `providers` when given so a
caller pays only for the providers it needs verdicts for, so the bare
`phm node join` reply can name
an installed CLI whose sign-in check did not pass —
`classifyRunnerReply(code, fenced, stdout)`, `PACK_FAILURE_LIMIT` (2), and an
optional third `binaryDeps` argument to `probeNodeLanes`. `NodeRunnerRequest` gains
optional `providerBinaries`; `NodeRunnerDeps` gains `resolveBinary`.
`codex-pack.ts` exports `CODEX_OUTPUT_LIMIT` (48 KiB), `nodeWorkDir`, `codexFileArgv`
and `runCodexFilePack`, which writes a mode-0600 `node-results/<jobId>.json` artifact on success only.
See [node runner](docs/NODES.md#reference-runner-security-review-before-installation).

## Node cap spelling suggestions

`src/core/drive/nodes/cap-suggest.ts` exports
`capSpellSuggestions(caps) => Record<string, string>`, the explicit
`phm node join --caps` and `phm node enqueue --requires` "did you mean"
check: each cap that near-misses a known lane spelling — the sign-in
providers, the community harnesses, `gh`, the `LOCAL_MODEL_CAPS` oMLX names
and the four `pack:<provider>-file|-worktree` caps — maps to that spelling
(`{ 'gkemini': 'gemini' }`). Capability names are an open namespace, so the
join and the enqueue stand as typed: exact known spellings,
`phm-<version>` stamps, caps under three characters, strict prefixes of four
characters or fewer (`code` for `codex`), and ambiguous near-ties never
appear. The standalone
join reply carries the map as `capSuggestions` in `--json` and names each
pair plus the leave+rejoin fix in text; a bare join's machine-detected caps
are never checked. A fresh enqueue (`enqueued: true`) carries the same map
for its `--requires` — an idempotent retry does not, since the stored spec
governs routing — and text names each pair with the new-job-id remedy,
because job ids are single-use and the stored requires cannot change. The
standing reads re-run the same pure check so the one-shot warning cannot be
the only flag: `phm node status`/`list` text annotates each affected node
`cap-suggest=<typed>-><suggested>` (live and expired records alike — an
expired node's rejoin restores the same caps), `phm nodes` tags each row
`cap suggestions <typed>-><suggested>` including peers (the check reads only
the advertised names, so it needs no machine probe), `phm nodes doctor`
adds a non-blocking caveat per affected computer (never a gap — `ready`
does not wait on a spelling guess), and `phm node contributor status`'s
`localNodes` rows carry the map as `capSuggestions` in `--json` plus a
`cap-suggest=` text clause. See
[add a computer](docs/add-a-computer.md).

## Node route fleet footprint costs

`src/core/drive/nodes/autoscale-router.ts` exports `fleetFootprints(docs)`.
For each harness it returns the maximum `mem_bytes_max` and maximum measured
`cpu_cores_per_session` across the supplied documents. The maxima can come
from different nodes. CPU stays `null` when all supplied costs are unknown.
`planAutoscaleRoutes` supplies only fresh, non-conflicting snapshots and uses
the aggregate when the candidate node has no footprint for that harness.
The same module exports `fleetRunnable(docs, nowMs)`, the fleet-wide rollup
`phm node route` reports as `fleet_runnable` in its `phantom.node-route.v1`
JSON envelope and as a `fleet runnable now:` line in text: additional
sessions each harness could start right now, summed over the newest
plausible snapshot per node under the same freshness, conflict,
measured-memory, footprint-expiry and host-stop rules the planner applies.
A harness no eligible node can answer for reports `null`, never zero.

## Node route lane outcomes (`phantom.node-route-outcomes.v1`)

`src/core/drive/nodes/route-outcomes.ts` exports `ROUTE_OUTCOMES_SCHEMA`,
`foldRouteLaneOutcomes(outcomes)` and `readRouteLaneOutcomes({runsDir?})`.
The fold turns `router.outcome.v1` records into the `{provider: {attempts,
merged}}` tallies `planAutoscaleRoutes` consumes: one record is one attempt
only when its merge verdict is known (`merged` true or false); `merged: null`
is excluded from both sides, never counted as a failure. A merge recorded as
reverted (`reverted: true`) counts as an attempt but not as a held merge,
matching `proposeRouterWeights`. `readRouteLaneOutcomes`
wraps the bounded `readRouterOutcomes` ledger read: 'read' carries the tallies,
'missing' is an absent journal with empty tallies, and 'unreadable'/'not-file'
report unusable evidence. The report's `authority_state` mirrors the
underlying read's authority-join health (`read`/`missing`/`broken`/
`unreadable`/`skipped`): anything but 'read' means authority-recorded
reverts — which the held-merge tallies exclude — joined partially or not
at all, so merge rates may read optimistic. `phm node route --outcomes-ledger [--runs-dir <dir>]`
passes ledger tallies as `RouterInput.outcomes` and explicit file entries as
the optional `RouterInput.outcomeOverrides` map. A provider override needs a
positive safe integer attempt count and a safe integer merge count from zero
through attempts. Otherwise the planner uses that provider's ledger tally.
The command reports `outcomes_ledger` state, truncation, the authority
join's `authority_state` and provider count in its JSON plan, and names a
non-'read' authority join in text so a partial revert fold never passes as
complete merge-rate evidence.
For a placed job, the `phantom.node-route.v1` fields `mergeRate`,
`mergesPerMTok` and `mergesPerHour` require at least one recorded attempt
with valid outcome counts. Otherwise they are `null`, and the placement
score uses the neutral prior. See
[measured capacity and routing](docs/NODE-ROUTER.md#measured-capacity-and-node-provider-model-routing).

## Node pool join readiness note

`src/core/drive/nodes/pool-readiness.ts` exports
`poolJoinReadinessNote(lanes, capacity, options)` where `options` may carry
`installedClis` (community agent CLI caps file-presence found on the joining
machine) and `nodeId` (the id the explicit re-join command names). A pool
`phm node join` enrollment that registers but reports `ready: false` carries
a `note` naming why the node will sit idle: no detected codex/claude sign-in
or enabled local model lane (the join advertised no capabilities), a reported
capacity hold, or both — each with its fix. The empty-lanes fix names the
installed community CLIs as `--caps` candidates and prints the explicit join
(`phm node join --node <id> --caps <caps> --slots <n> --json`) that advertises
them, alongside signing in to a provider CLI or configuring a lane and
re-running `phm node join --json`; a capacity hold points at `phm node
measure`. The enrollment reply also carries `installedClis` when the probe
finds community agent CLIs — the same field name and meaning as the
standalone join's reply: installed `--caps` candidates, never advertised
lanes. A ready join carries no readiness note; when both apply it shares the
reply's `note` field with the probe-session release warning.

The same module exports `poolJoinCapsHint(lanes, installedClis)` — the
sorted union of the probed lanes and the installed CLI caps, or `null` when
the probe found no CLIs — and `poolJoinCapsNote(lanes, installedClis,
options)` where `options` may carry `nodeId` and `slots` for the explicit
re-join command it prints. The enrollment reply reports the hint as
`capsHint` whenever the installed-CLI probe finds candidates — the same
field name as the standalone join's reply, but the value keeps the full
probed lane set (local-model caps included) because the pool-side join
takes `--caps` verbatim and re-derives nothing. The caps note joins the
reply's `note` only when the join advertised lanes: with none, the
readiness note's empty-lanes fix already prints the same explicit join, so
the note stays quiet rather than print the command twice. A ready join with
installed CLIs therefore carries the caps note even though it carries no
readiness note.

## Router calibration

`src/core/routing/calibration.ts` returns schema-version-1 calibration reports.
Each `CalibrationArm` includes `observedMergeRate: number | null`, the number
of recorded positive merge outcomes divided by `resolved`. The field is null
when the arm has no resolved outcomes. `mergeRate` and `brier` use the
prediction-paired population. Baseline comparisons expose
`delta.observedMergeRate` as current minus baseline, or null when either
rate is unavailable.

Calibration rejects a receipt when its explicit merge verdict disagrees
with its terminal lifecycle state. A false merge flag on a nonterminal
publish receipt leaves the outcome unresolved.

When calibration joins dispatch receipts with reward signals, the standalone
launch supplies the arm. For a batch member without a standalone launch,
exactly one distinct observed claim lane supplies the arm. Missing or ambiguous
dispatch attribution stays `unknown`. The reward pool supplies the arm only
for jobs represented solely by reward and outcome evidence. A reward's merge
verdict still takes precedence over the lifecycle verdict.

## Router queue generation

`runQueuegenCycle` takes explicit repository scope in `QueuegenOptions.repos`.
Omitted scope is empty. In the dispatch adapter, `signedQueueRepos` projects
AshlrAI repositories from the effective signed rollout policy.
`QueuegenIo.appendQueueLine(line, repo)` receives the qualified repository
identity so the adapter can check active scope again before writing.
The adapter enables `QueuegenOptions.freshness` and implements
`QueuegenIo.readActiveFreshnessIds` to prevent duplicate work across weekly
windows. Existing repair and freshness emissions share the configured cycle cap.

## Ready queue to node bridge (`phantom.node-bridge.v1`)

`src/core/drive/nodes/ready-bridge.ts` exports `runNodeBridge`, `planNodeBridge`,
`parseReadyRow`, `remoteLaneCap` (defined in `src/core/fleet/unfed-market.ts`
alongside `LOCAL_LANES` and re-exported here), `remotePackFor`, `bridgeLeaseOwner`,
`nodeBridgeReadiness`, `nodeBridgeInertFix`, `nodeBridgeHeldFix`, `flockDispatcher`, `localBridgeRouter`, `poolBridgeRouter`,
the constants `NODE_BRIDGE_SCHEMA`, `NODE_BRIDGE_LEASE_PREFIX`,
`NODE_BRIDGE_READ_ONLY_KINDS`, `NODE_BRIDGE_WORKTREE_PACK_ENABLED`,
`NODE_BRIDGE_PENDING_TTL_MS`, `NODE_BRIDGE_MAX_PER_PASS` and
`NODE_BRIDGE_HOST_BOUND` (the ready-row prefixes bound to this host), and the types
`NodeBridgeReport`, `BridgeRowDecision`, `BridgeNodeView`, `BridgeLeaseView`,
`BridgeRouter`, `ReadyRow`, `NodeBridgeHost`, `NodeBridgeOptions`,
`DispatcherLock` and `AcquireDispatcherLock`.
`BridgeRouter.scope` is a stable, non-secret identity of the canonical router
store location; `localBridgeRouter(nodes, storeDirectory)` and
`poolBridgeRouter(call, storeDirectory)` derive it from the real store path.
The `BridgeRouter.view(owner)` result and `planNodeBridge(input)` input may
include `routes: RouteAssignment[]` alongside the scoped node and job lists.
The planner takes `now` in epoch milliseconds to check capacity samples against
the two-heartbeat freshness window. Each `BridgeNodeView` reports the node's
full advertised `caps` — the set offload `requires` (lane cap, `pack:*`,
`needs`) tests — beside `lanes`, the codex/claude/omlx model-lane subset.
Assigned routes reserve slots on their destination node and host. Scoped
status nodes may carry `routingLive`. The bridge excludes `routingLive: false`
even while the session lease is valid, and treats an absent field as `live`.
`NodeView.routerSlots` counts running claims and assigned routes across owner
scopes, including a shared host. The bridge subtracts those counts once.
Older views that omit them use scoped claims and routes, or capability-based
reservation estimates when routes are absent.
The `BridgeRouter.view(owner)` result may also carry `hostLatency`, a map from
physical host id to that host's trailing-24-hour completed-job latency —
`samples`, `medianMs` (null until a completion measures the host, never a
fabricated 0) and `windowMs` — the same `nodeCapacityView` fold `planRoutes`
scores pool placement with. `DriveNodes.view(owners)` is the producer and
filters the map to hosts the scoped read already shows as nodes, so another
owner's host ids and execution stats stay out exactly like its jobs and node
records; the latency values remain the host-level aggregate, the same
cross-owner counting `routerSlots.hostRunning` already reports for a shared
host. `planNodeBridge` ranks each row's candidate hosts by free slots per
median execution millisecond — an unmeasured host scores at the mean of the
measured medians across that row's eligible hosts that had room at plan
start — and falls back to free host slots alone, the pre-latency order, when
the field is absent.
Bridge manifests bind `owner` and
optional `routerScope`; reconciliation holds owner mismatches as
`hold-owner-mismatch` and missing or changed scopes as `hold-router-mismatch`,
without withdrawing or requeueing those leases.
`src/core/drive/nodes/ready-bridge-run.ts` exports `readNodeBridgeConfig`,
`runConfiguredNodeBridge`, `NodeBridgeConfig` and `NodeBridgeRunOptions`.
`DriveNodes.withdraw(jobId, owner)` returns a `WithdrawOutcome`
(`withdrawn | held | completed | absent`). It fences a pending or lapsed job
with a fresh token (`WITHDRAWN_RESULT`) and persists `producerWithdrawn: true`;
a `held` answer also carries `claimedBy` (the node whose live claim still owns
the job) and `expiresAt` (that claim's lease expiry — the moment a later
withdraw succeeds), the same pair `heldClaims` and `leave`'s fenced list
report. `held` answers a running job whose claim is still actionable under the
same authority test `renew`/`complete`/`release` apply — including a leader lease
lapsed but pending renewal while its recorded session still lives. That marker,
not the result or node ID, distinguishes a producer withdrawal
from an accepted completion. `JobView.producerWithdrawn` exposes the marker,
and `JobView.claimedBy` names the node whose live session can still act on a running claim.
`DriveNodes.jobOutcome(jobId, owner)` is the read-only counterpart `phm node
result` serves: a `JobOutcome` (`pending | running | completed | absent`) with
`result`, `completedBy` and `completedAt` for an accepted completion,
`claimedBy` and `expiresAt` (that claim's lease expiry — the same pair
`withdraw`'s `held`, pull's `heldClaims` and `leave`'s fenced list report)
for a live running claim and `producerWithdrawn` for a producer
fence. The owner match is `withdraw`'s, so another scope's job answers
`absent`; the read never mutates state or exposes fencing tokens.
`QueueJobV1.enqueuedAt` stamps each job's enqueue time in witness-clock
milliseconds at `enqueue`; jobs written before the field existed simply lack
it. `DriveNodes.view(owners)` and `jobOutcome` both return `asOf`, the
read's own clock in the same units, and the status `JobView` plus
`JobOutcome` carry `enqueuedAt` when the job has one — pull's job payload
deliberately omits it, since that feeds the runner's closed request
protocol — so a pending job's wait age is `asOf - enqueuedAt`, never
`Date.now` against stored state. The status `JobView` also carries `route`,
the job's own `planRoutes` assignment inlined as `{ nodeId, fix? }` — the
assigned node, or `nodeId: null` with the same unroutable `fix` `routes[]`
reports — so a `--json` consumer reads the routing verdict on the job itself
instead of joining `jobs[]` to `routes[]` by id. It is present only for jobs
the plan routed this read (a completed, ownerless or out-of-scope job keeps it
absent rather than reading as unrouted) and pull's job payload omits it for
the same closed-protocol reason `enqueuedAt` does. A status `NodeView` carries `session`, the
session number `beat`, `pull`, `renew`, `release`, `complete` and `leave`
accept, only while the node is live (`expiresAt` ahead of `asOf`); an expired
record omits it rather than hand out a dead session. A status `NodeView` also
carries `openJobs` on a standalone registry: the routable jobs in the
intersection of the node's owner scopes and the caller's requested scopes
that carry no cap, auth or decline fence — the same eligibility count `beat`'s
`open` and an empty `pull` report, independent of the node's own liveness. A
pool witness's jobs claim through the pool worker rather than `phm node pull`,
so the field stays absent there exactly as `beat` omits `open`. A status
`NodeView` also carries `fenced` on a standalone registry: the complement of
`openJobs`, the routable jobs in the same scope intersection that carry at
least one cap, auth or decline fence, broken down as `{ jobs, caps, auth,
declined, capsNeeded, capsLanePlan?, capsVersion? }` — the same counts and sorted caps
union an empty `pull`'s `fenced` block reports (`capsNeeded` excludes
join-managed caps — `phm-<version>` build markers and the local-model lane
caps the join's lane plan owns — which no honest `--caps` list can
advertise; `capsLanePlan`, present only when non-empty, names that
local-model half so an empty `capsNeeded` still says which caps a
`phm node lanes` re-derivation would serve; `capsVersion`, present only
when non-empty, names the `phm-<version>` build half so the same count
still says which build the node must run). It is absent on a pool
witness and whenever `openJobs` is. A `beat` reply carries the same `fenced`
complement beside its `open` count, in the empty `pull`'s shape — `capsNeeded`
omitted while empty — present only when at least one scoped routable job is
fenced, so a keep-alive pass reads a fenced queue apart from an empty one; it
is absent on a pool witness exactly as `open` is. A status
`NodeView` carries both slot readings: `slots`, the effective admission
bound measured beats can move (a capacity hold reports 0), and `slotsBound`,
the durable `--slots` the join or last rejoin advertised — the same
projection `nodeProfile` applies, present only when the record carries one.
`phm node contributor status`'s `localNodes` rows carry the same `slots`/
`slotsBound` pair off the same record, so a contributor-readiness consumer
reads the bound a rejoin restores without parsing the `recovery` command.
Those rows also carry `usage`, the live load the node last self-reported on a
heartbeat in permille (0-1000) — the same `usage` `phm node status`/`list`
report and `planRoutes` seeds its placement load with — present only when a
beat recorded one, so an absent field reads "never self-reported", never a
guessed 0. Those rows also carry `fenced`, the same fenced complement the
`NodeView` field carries: the routable jobs in the record's own owner scopes
that carry at least one cap, auth or decline fence, as `{ jobs, caps, auth,
declined, capsNeeded, capsLanePlan?, capsVersion? }` — present only when at least one job
is fenced, so an
`openJobs: 0` beside it names work waiting behind a fence the node does not
satisfy while `openJobs: 0` without it reads an empty queue. The standalone
registry always computes the count, so an absent field is a verified empty,
never an unmeasured zero. `phm node contributor status` also carries
`nodePool: true` only when the machine is configured into the team node
pool — the same `hasNodePool` `node-pool/config.json` check the node
verbs delegate on — disambiguating `localNodes`' `null`: beside it the null
is the known pool state (nodes live on the primary's witness, this store is
not the authority), while an absent field keeps null's unreadable-store
unknown; the field is absent on every non-pool machine and when the pool
module cannot load, and status text swaps the standalone `join --watch`
compute pointer — refused on a pool Mac — for the pool verbs.
`localNodesStore` names that unreadable-store unknown: it carries the store's
own failure reason (`corrupt`, `unsafe`, `capacity`, `invalid` or
`unreadable`) only when the real registry read threw on a non-pool machine —
the one `localNodes: null` that is a broken `~/.ashlr/nodes` store every
`phm node` verb refuses on, where the pool witness's null and a healthy
read's `[]`/rows carry no verdict. It is absent on a never-joined machine, a
pool Mac and a dep-injected `localNodes` seam (which owns its answer);
status text prints the reason and the repair the fleet verbs name.
Every `localNodes` row also carries `leave`, the `phm node leave --node
<nodeId> --session <session>` command that retires that record — present on
every row since leave matches the record without a liveness check, the
retire counterpart to the row's conditional `recovery` restore command; an
injected seam that does not set it carries no command, the same "seam owns
its answer" rule the enrichment fields follow. A row whose node the
router's own `planRoutes` assigns work to on this read also carries `pull`,
the `phm node pull --node <nodeId> --session <session>` command that claims
that job — `pull` takes the first plan assignment naming the node, so the
field is present exactly when the command returns work rather than an empty
answer; the plan only ever assigns live nodes, so presence already implies
`routingLive`, and a row the plan passes over (a better-loaded peer took
every job in its scopes) carries no field. The command names what the plan
supports now, never a reservation — a later beat, enqueue or expiry can
still move the assignment before the pull runs; an injected seam that does
not set it carries no command, the same "seam owns its answer" rule.
`phm node plan`'s routed `RouteAssignment`s carry the same `pull` field for
the same reason: plan's reply has no nodes array to hang a per-node command
on, so each assigned route names its own `phm node pull --node <nodeId>
--session <session>` — the session read off the routed node's live record,
present exactly when that record proves a live session on a pool-less store
(the plan only ever assigns live nodes, and this path only ever runs on the
standalone registry where `phm node pull` is the claim verb — a pool
witness's jobs claim through the pool worker), absent on an unrouted route
(`nodeId: null`) or a node whose live session cannot be proven. Text mode
prints the same command as a ` — pull:` clause once per node, since the
command is node-scoped rather than job-scoped. `phm node plan --owner`
takes the same comma-separated scope list `join`, `status` and `list` take
(or a single scope, or nothing for every scope): `DriveNodes.plan` and
`planRoutes` accept `string | readonly string[]`, normalize it to a scope
set, and still scope the returned preview only after every owner's jobs
reserved shared slots — a multi-scope node's `plan --owner acme,beta`
answers exactly `view(['acme','beta']).routes`.
Profile-restoring rejoin hints (`phm node status`/`list`, `phm nodes`,
`phm node contributor status`, `phm node self-update`, the lanes refresh
reports) print `slotsBound`, never the measured `slots`, so a transient
sample is never pinned as the operator's bound.
`DriveNodes.rejoin(nodeId, profile)` is the standalone watch keep-alive's
session-expired recovery: in one transaction it adopts the live record's
current session (never replacing a newer join's profile), replaces an expired
record exactly like `join` under the caller-refreshed profile, and answers
null when no record exists — a `leave`d node is never resurrected. It returns
the session number to beat with, or null when the node is gone; the profile
faces the same validation as `join`.
`DriveNodes.heldJobs(nodeId)` is the read-only held-work read: the running
jobs whose stored claim still passes the same `currentClaim` fence `release`,
`renewClaim` and `complete` enforce — unexpired, live leader authority and a
live node session — so a lapsed or fenced lease reads as already-gone work
the router may re-dispatch, never as held.
`src/core/drive/nodes/runner-packs.ts` exports
`probeRunnerPacks(runner, run?)`, which returns `pack:<name>` caps from
`<runner> packs`. `runner.ts` exports `NODE_RUNNER_PACKS` and
`NODE_RUNNER_PROTOCOL`, and `phm node run-once packs` prints them.
`ready-bridge-child.ts` is the spawned entry for the daemon phase, and
`resolution-observer-scheduler.ts` now exports `childRuntimeArgs`.
`TICK_PHASE_NODE_BRIDGE_MS` bounds the `node-bridge` phase. See
[docs/NODE-ROUTER.md](docs/NODE-ROUTER.md#ready-queue-bridge).

## Fleet job latency Git observations (`fleet.job-latency.v1`)

Git contention reporting and improvement discovery count timestamped
Git-operation receipts with identical JSON fields and values once, regardless
of field order or whitespace. `gitOperationReceiptKey(row, line)` uses the
trimmed input line when the parsed row cannot be canonically encoded.

`phm fleet job-latency --json` and `phm pulse merge-latency --json` read
only the local jobs ledger. Both default to `metrics/jobs.jsonl` under
an absolute `ASHLR_RUNS_DIR`, or `~/.ashlr-runs` otherwise.
`--jobs` selects an explicit input. The TypeScript Git observers append to
the same default ledger. The reports use the first non-blank string from
`job|job_id|jobId|id` and `event|type|kind`, trim both values, and
match event names case-insensitively. Timestamps follow the shared
jobs-ledger parser, including space-separated datetimes with UTC offsets.
Per-job phase totals and job counts exclude
`RQ-BATCH-*` session wrappers and node-pool telemetry
(`fleet.session-pool.v1` and `phm-node-runner.v1`). Both reports also skip
receipts explicitly marked `launched: false`. Other receipts for the same
job remain eligible. Batch member rows
still contribute their own recorded boundaries. Excluded rows do not
(`fleet.session-pool.v1` and `phm-node-runner.v1`). Receipts explicitly
marked `launched: false` also contribute neither jobs nor boundaries.
Other receipts for the same job and batch members' own execution
receipts still contribute their recorded boundaries. Excluded rows do not
count as ignored events. Merge and close verdicts across
`outcome|state|status|phase|result|conclusion` take precedence over a publish
claim, even when that claim is carried in an earlier field. The `merge` phase
and `phm pulse merge-latency`'s `open_to_merge` phase take their merge boundary
from the first parseable `mergedAt`, `pr_merged_at`, or `merged_at`. An explicit
`merged` event may also supply its event timestamp, unless the receipt names the
publish event or comes from the metrics outcomes reconciler. Every other
status-only merge receipt, including those two, ignores a generic timestamp. A
status-only merge receipt without a parseable merge time stays in the job count,
increments `ignored_events`, and records no merge boundary, so a later row that
supplies a merge time can still measure the job. A publish-named or reconciler
receipt whose merge or close time is missing or invalid still contributes its
PR identity as undated evidence. A close receipt that names the publish event
or comes from the metrics outcomes reconciler requires a parseable `closedAt`.
A phase is
unmeasured when a recorded launch falls
after its start and at or before its end, or when a launch has no usable
timestamp. A launch tied with the start also makes the phase unmeasured
unless launch is itself the start boundary. A phase that ends at launch instead requires a unique, dated
launch boundary. This keeps retries that reuse a job ID from
joining timestamps across dispatch attempts. Publish, CI and merge boundaries
also retain canonical GitHub PR identities from their URL aliases. A phase
is unmeasured when its two boundaries collectively name more than one PR,
including when equal-timestamp receipts carry conflicting PRs. The
publish-to-merge span also considers PR identities from CI receipts dated
within the span and CI receipts with no usable timestamp. Boundaries
without a PR URL remain eligible when the other timing evidence is usable. The
`git_contention` section reports nearest-rank p90 for paired checkout
boundaries and the manual recovery rate per 100 measured checkouts that
explicitly record `manual_checkout_recovery: true|false` on
`checkout_complete`. The denominator and measured checkout count are separate.

Optional `event: "git_operation"` records name a `machine` and `lane`
(operator-chosen non-secret aliases), and an `operation`: `index.lock`,
`worktree_add`, `worktree_remove`, `fetch` or `push`. Record one row per
observation. `elapsed_ms` is the measured lock wait or operation latency
(whole milliseconds); `ts` is the observation's end. For lock outcomes
record `failed` as a boolean; for fetch/push record `retries` as the count
of additional attempts. Concurrent retries include only intervals that
positively overlap another recorded Git interval on the same machine in a
different lane; this does not imply a retry was caused by the overlap.
Unknown fields and sample counts are `null`; observed zero is valid.
Rows may also carry `repo`, the repository folder name (never a full path);
rows without it fold into one `repo: null` entry. Fetch and push rows may also
carry `timed_out` as a boolean when the call hit its own timeout budget.
`git_contention.repositories` lists, per repository, `fetches`,
`timed_fetches`, `slow_fetches` (at or above `slow_fetch_ms`, 5000),
`repeated_fetch_timeouts` (timed-out fetch rows whose recorded retries is a
positive integer), `fetch_timeout_events` (all timed-out fetch rows),
`slow_operations` (all timed operations at or above `slow_fetch_ms`),
`fetch_total_ms`, `fetch_p90_ms`, `fetch_max_ms`, `index_lock_failures` and
`concurrent_index_lock_failures` (another lane's timed operation spans the
failure, or another lane failed at the same instant). The per-machine lane fold
adds, on `fetch`, `timed_out`, `repeated_timeouts` and `slow_operations` sums.
`phm fleet job-latency --git [--json]` prints only this view as
`fleet.git-diagnostics.v1`.

The report neither instruments Git nor starts an experiment. Existing ledgers
without fine-grained records leave those measurements unknown. To compare
current and isolated warmed worktrees prepared from the same pinned base,
use separate, bounded local exports with `--jobs` for the two arms.

## Fleet compute observation (`fleet.compute.v1`)

`GET /api/verse/fleet/control/compute` serves the read-only projection in
`src/core/fleet/compute-view.ts`: local OS readings, registered node heartbeat
observations, fenced job placement and dispatcher lane hard caps. All missing
measurements are null and source failures are explicit. No parameters or writes
are accepted. Node beats may carry the closed numeric `HostStats` schema defined
in `src/core/drive/nodes/state.ts`; legacy beats remain valid. This telemetry
never changes routing authority. Node `state` is cadence-based: `ready` within
max(90 s, 3 × the heartbeat cadence), `stale` until max(300 s, twice that),
`offline` after. The additive `machines` array groups nodes per physical Mac,
and lane `quotaOk` falls back to the pools-balance gate for promo lanes. See
[machine telemetry](docs/MACHINE-TELEMETRY.md#unified-fleet-compute-map).

## Fleet session map (`fleet.sessions.v1`)

`GET /api/verse/fleet/control/sessions` composes the existing
`GET /api/fleet/sessions` dispatch inventory with `fleet.compute.v1` through
`src/core/fleet/sessions-view.ts`. It accepts no query parameters or mutations.
The existing sessions endpoint and its schema remain compatible.

The map projection preserves inventory source states, counts, sessions and
recent rows unchanged, and adds `computeAt`, `mapSessions` and `mapRecent`. Map
rows contain `nodeId`, `placement`, `mapState`,
`branch`, `worktree`, `activity` and `detailSources`, alongside job/lane/model,
status, elapsed and outcome fields. Counts describe the local
dispatch inventory; claim-only remote rows are additional observations, with
unknown lane/model/status and null elapsed time. Placement uses a unique fenced
node claim or a confirmed local worker process. Conflicting claims or a remote
claim conflicting with a local process yield null placement. Queue membership
alone never establishes a node. Map states group launching/running/publishing
as running, exited as idle (awaiting reap), parked as held, queued as queued,
and stale/unknown/finished as unknown. No absence establishes idle capacity.

Only local inventory rows receive bounded, scrubbed job details (at most 100,
eight concurrent readers); omitted evidence stays null and limits set
`truncated`. Worktree `recorded` means branch metadata exists in the base
receipt, not that the directory still exists or is clean. Paths are withheld;
no worktree traversal, provider calls or raw prompt reads occur. Activity is
the last retained scrubbed log excerpt, capped at 160 characters, with unknown
activity time; it is not a semantic completion claim. Remote claims never read
local artifacts with matching job names. Missing sources and telemetry remain
explicit; the map renders unknown placement and empty inventories without
seeded sessions. All reads use the existing bounded regular-file readers.
## Live sessions (`fleet.live-sessions.v1`)

`src/core/fleet/live-sessions.ts` exports `buildLiveSessions(map, now,
filter)`, `renderLiveSessionsText`, `flatTree` and `spoke` (all pure;
`sessionsByLane` is removed); `src/core/fleet/live-sessions-read.ts` exports
`readLiveSessions(options)` with injectable `readMap` and `readSubagents`.
`phm sessions [--lane] [--repo] [--json] [--live]` and
`GET /api/verse/fleet/control/live-sessions` (optional `lane`, `repo`,
`live=1`, each at most once; read session required) serve it. The list gains
`live` and `tree`, a `fleet.session-tree.v1` document (`version` 1) built by
the pure `buildSessionTree(records, now)` in `src/core/fleet/session-tree.ts`
from `sessionRecords(rows, map, subagents, now, options)`: leader, then
workers, then subagents, running first and then most recent, with sessions
whose parent is missing under `unknown parent`. The filter gains `live` and
`subagents` (null means unreadable). `src/core/subagent/spawn.ts` exports
`readSubagentRecords(options, limit)`. It projects the session map above;
the only source it adds is the leader's own files, for the leader row.
The filter takes an optional `leader` (`LeaderSessionFacts` from
`session-tree.ts`: `lastPassAt`, `lastReplyAt`, `lastReply`, each null when
unknown; null or absent when unread), and `sessionRecords` takes the same as
`options.leader`. The pure `leaderRecord(facts, now)` builds the row: `idle`
while the newest plan-log pass is at most `LEADER_PASS_FRESH_MINUTES` (120)
old (`leaderPassFresh`), otherwise `unknown`; `lastMessage` is the newest
reply to the owner on one line, at most `LEADER_REPLY_EXCERPT_CHARS` (240);
lane, model and start stay unknown. With facts and no lane or repo filter the
leader is listed even when no worker is. `leaderGaps(facts, now)` in
`live-sessions.ts` words what the row could not show; with no fact it is the
single line older readers print. `readLiveSessions` gains an injectable
`readLeader`, defaulting to `readLeaderSessionFacts(options)` in
`live-sessions-read.ts` (plan-log heading time and `leader.replies.v1`,
bounded tails, never throws); the HTTP route reads it at most once per 15 s. The session map gains `localNodeId`, and
`fleet.sessions.v1` rows gain optional `lastOutputAt` (the `<job>.log` lstat
mtime; absent from older servers). Rows cover launching, running, publishing
and claim-only (`unknown`) sessions. Unknown text fields read `unknown`, unknown
times are null, and `unknown` names the reason for each. `quiet` is true after
10 minutes without output and null when that time is unknown.
`throttledLiveMap` is now generic over its value type.

## Session threads (`fleet.session-threads.v1`)

`src/core/fleet/session-threads.ts` exports the pure
`buildSessionThreads(list, parts, now)`, `renderSessionThreadsText(read)`,
`threadSessions(list)`, the limits `THREADS_MAX` (40 sessions),
`THREADS_MESSAGES_SHOWN` (3) and `THREADS_TEXT_CHARS` (400), `THREAD_STATES`
and the types `SessionThreadsV1`, `SessionThreadsEntry`,
`SessionThreadsMessage`, `SessionThreadsServes`, `SessionThreadsWork` and `SessionThreadsParts`,
and the pure `workOf(activity)`. It also exports the pure
`pickSessions(nodes, max)`, which returns `{kept, left}`: the sessions a
bounded read keeps, in the list's order, and a `SessionsLeftOut` count
(`running`, `ended`, `unknown`) of the rest. A list within `max` is kept
whole. A longer one gives up finished sessions first (longest silent first),
then failed ones, then ones whose state is neither running nor ended, and a
running one only when more than `max` are running; the leader is always kept.
`threadSessions(list)` returns that count as `left`, the read carries it as
`counts.unshown` (after `states`; all zero when nothing was left out), and
`leftOutWords(left)` gives the words the gap sentence uses ("3 running, 2
ended"). `findSessions` in `session-find.ts` picks its 120 the same way. `parts` is
`{sessionsRead, bus, activity, replies?, owner?, orders?}`, where `activity`
maps a job id to its activity read (null when that read failed, no key when it
was not asked for), `owner` is the Leader inbox, handed to the leader's and
every worker's thread and to no helper's, and `orders` is the order trace
(`OrderTraceV1`), handed to the leader's thread and to every worker's that has
a job, and `controls` is the job control file (`readonly JobControlLedgerRow[] | null`,
undefined when not asked for), handed to every thread whose session has a job.
`SessionThreadsV1.sources` is `{sessions, bus, owner, replies, orders, controls}`. Each entry is built by
`buildSessionThread`, so its session, summary, sources, gaps and `reply`
(the `SessionThreadReply` of `session-reply.ts`) equal the
single-session thread for the same records. Before `reply`, an entry carries
`control: SessionThreadControl | null`, the single thread's own answer (the
newest request for the session's job that was not refused; null when none
stands, for a session with no job, and when the control file was not read).
After `reply` comes `serves`:
`{key, at, source, text, truncated, jobs}` for a worker whose job the order
trace ties to a message of Mason's (the newest such message; `key` is shared
by every entry serving it, `at` is the inbox's Eastern minute, `text` is null
when the message is not among the inbox entries read, `jobs` counts every job
the trace ties to the message), otherwise null.
An entry's last key is `work: SessionThreadsWork | null`, built by
`workOf` from the job's activity read: `{commands, files, step}` with
`commands: number | null` (null when the log's commands were not read
healthy), `files: {count, added, removed, partial} | null` (null when no
change read answered, `partial` for a degraded one) and
`step: {event, summary, at} | null` (the newest recorded step; `at` null
when it does not parse). These are the values the summary's "commands seen,
files changed" and "Latest step" sentences state. `work` is null for a
session with no job, a job whose activity was not asked for and a failed
activity read.
Pull request outcome (additive): `work` opens with the key
`pr: SessionThreadPr | null`, `{state, mergeSeconds, at}` with
`state: 'merged' | 'closed' | 'open'`, `mergeSeconds: number | null` (the
ledger's `ttm_s`, opened to merged, whole seconds; null when not recorded
and for a state that is not merged) and `at: string | null` (the outcome
row's own time, null when it does not parse). The same key leads the single
thread's `work`. `src/core/fleet/session-pr.ts` exports the type, the pure
`sessionPr(activity)` (rows before the job's newest `launch` are set aside;
a recorded merge stands, otherwise the newest row answers; null when no row
records an outcome), `prSentence(pr)`, `prWords(pr)`, `PR_SENTENCE_START`
and `SESSION_PR_STATES`. `summaryOf` appends `prSentence` after the "Latest
step" sentence when an outcome is recorded. In
`src/core/fleet/runs-job-activity.ts`, `FleetJobActivityEventEntry` gains
the optional key `pr?: FleetJobPrFate` (`{state, mergeSeconds}`), present
only on a row `rowPrFate(row, event)` reads as an outcome: an `outcome` row
whose state is MERGED, CLOSED or OPEN, or a `merged` or `closed` event. An
event entry's `summary` may now also carry `state=` and `ttm_s=`.
`src/core/fleet/session-threads-read.ts` exports `readSessionThreads(options)`
with `lane`, `repo`, `live` and injectable `readMap`, `readSubagents`,
`readLeader`, `readActivity`, `readBus`, `readOwner`, `readReplies` and
`readOrders`; the list, the bus, the Leader inbox, the leader's replies and
the order trace are read once and each shown job's activity once.
`src/cli/sessions.ts` exports `cmdSessionThreads(args, read)` for
`phm sessions threads [--lane <lane>] [--repo <repo>] [--live] [--json]` (exit
0 read, 1 list unreadable, 2 usage).
`src/core/verse/fleet-session-threads-api.ts` exports
`createFleetSessionThreadsApi(read)`, `defaultSessionThreadsRead()`,
`handleFleetSessionThreadsApi` and `SESSION_THREADS_PATH` for
`GET /api/verse/fleet/control/session-threads` (read session required; 200,
400, 401, 405, 503). It adds no source and writes nothing. Fields are listed
in `docs/FLEET-API.md`.

## Session thread (`fleet.session-thread.v1`)

`src/core/fleet/session-thread.ts` exports the pure
`buildSessionThread(list, id, parts, now)`, `renderSessionThreadText(thread)`,
`sessionBusMessages(session, messages)`,
`sessionOwnerMessages(session, entries)`, `SESSION_ID_RE`, the
`THREAD_*_SHOWN` limits, `THREAD_OWNER_WINDOW` and the types
`SessionThreadV1`, `SessionThreadSession`, `SessionThreadMessage`,
`SessionThreadParts`, `SessionThreadOwnerRead`, `SessionThreadState` and
`SessionThreadSource`. `parts` is
`{sessionsRead, activity?, bus, owner?, replies?}`: null means that read
failed, absent means it was not asked for. `owner` is the Leader inbox as
`readInboxEntries` returns it. Additive: messages gain the kind `owner` (key
`owner:<id>`) and `sources` gains `owner`; no field was removed.
Routing (additive): `parts` gains optional `orders` (`OrderTraceV1 | null`,
from `readOrderTrace`), messages gain the kinds `order` and `routing` (keys
`order:<id>`, `routing:<id>`), `sources` gains `orders`, the module exports
`THREAD_ORDERS_SHOWN` and `THREAD_ROUTED_SHOWN`, and `readSessionThread`
takes an injectable `readOrders`. `OrderTraceV1` gains the optional key
`inboxTailTruncated` (true only when the inbox read covered just the bounded
tail of MASON-INBOX.md): `sources.inbox` then reports `'degraded'` — bounded
coverage, not a failed read — while the orders the window did observe still
list, and consumers that can use partial data name the bound as "may be
incomplete" rather than "could not be read". `OrderTraceJob` gains the
optional key `mergedAt` (ISO time of the job's merge evidence — the
earliest parseable stamp across its merge rows, never later than the
read's clock; set only on merged jobs whose evidence carried a stamp,
absent means unknown), so consumers that need a merge's age read it off
the same fold that proved the merge instead of re-reading
metrics/jobs.jsonl.
Reply (additive): the document gains a last top-level key
`reply: {to: 'leader' | 'job' | 'none', mention: string | null, hint: string}`,
built by the pure `sessionReply(session | null)` that the new import-free
`src/core/fleet/session-reply.ts` exports with `SessionThreadReply`,
`SessionReplySubject` and `AIMABLE_JOB_RE`; `session-thread.ts` re-exports
`sessionReply` and `SessionThreadReply`, and `renderSessionThreadText` gains
a "To write to it" line.
Output (additive): `parts` gains optional `output`
(`SessionThreadOutputRead | null`: `source`, `lines`, `truncated`, the shape
`scanJobLog` returns), messages gain the kind `output` (key `output`, the
newest `THREAD_OUTPUT_LINES` non-blank lines of the session's job log, each
cut to `THREAD_OUTPUT_LINE_CHARS`), `sources` gains a last key `output`, and
the `latest` message is left out when the output already ends with it. The
module exports `sessionOutputLines(lines)` and both limits;
`session-thread-read.ts` exports `readSessionOutput(job)` and
`readSessionThread` takes an injectable `readOutput`, asked for a session with
a job. In `fleet.session-threads.v1` a thread's `output` message keeps its
newest `THREADS_OUTPUT_LINES` lines; `SessionThreadsParts` gains optional
`output` (a map by job id), `threadSessions` entries gain `running`, and
`readSessionThreads` takes `readOutput`, asked only for running sessions.
Control (additive): `src/core/fleet/job-control.ts` exports the read-only
`readJobControlLedger({runsDir?})`, the control file as
`JobControlLedgerRow[]` (oldest first, one row per `requestId`, the last
status winning; a missing file is no rows), and
`src/core/fleet/job-control-types.ts` exports that row type
(`requestId`, `action`, `job`, `lane`, `status`, `reason`, `at`, `by`) and
`jobControlRecordLabel(row)`. In the thread, `parts` gains optional
`controls` (`readonly JobControlLedgerRow[] | null`), messages gain the kind
`control` (key `control:<requestId>`, side `record`, the newest
`THREAD_CONTROLS_SHOWN` requests for the session's job), `sources` gains a
last key `controls`, the summary gains a line for the request that stands,
and the document gains a last top-level key
`control: SessionThreadControl | null` (`action`, `lane`, `status` of
`requested` or `applied`, `at`): the newest request not refused.
`readSessionThread` takes an injectable `readControls`, asked for a session
with a job. `fleet.session-threads.v1` reads the control file once for the
whole document when a shown session has a job (`readSessionThreads` takes an
injectable `readControls`): each such entry carries the same `control`,
control messages and `sources.controls` as its single thread, and a failed
read is `sources.controls: 'unavailable'` with one line in `gaps`.
Depth (additive): `session-thread.ts` exports `SessionThreadDepth`
(`'recent' | 'full'`), `SESSION_THREAD_DEPTHS`, `SessionThreadLimits` and
`THREAD_LIMITS` (the limits for each depth; `recent` is the constants above).
`buildSessionThread(list, id, parts, now, depth = 'recent')` takes the depth
as an optional fifth argument and `sessionOutputLines(lines, shown =
THREAD_OUTPUT_LINES)` the number of lines to keep. The document gains two
last top-level keys: `depth` and `deeper: boolean` (true only for a
`recent` thread in which a limit left out something `full` would show).
`SessionThreadReadOptions` gains `depth`, and the default reply read asks
for one reply more than the depth shows. `cmdSessionThread(args, read)`
accepts `--all` and calls `read(id, 'full')` for it, `read(id)` otherwise;
`SessionThreadRead` is `(id, depth?) => Promise<SessionThreadV1>`, and the
route accepts `depth=recent|full` at most once, passing `'full'` on only
when asked. `renderSessionThreadText` adds a note naming `--all` when
`deeper` is true.
Work (additive): the document gains a top-level key between `gaps` and
`reply`, `work: SessionThreadWork | null`: `{commands, files, step}` as
described for an entry of `fleet.session-threads.v1` above, null for a
session with no job, a job whose activity was not asked for, a failed
activity read and an unknown id. `session-thread.ts` exports the type and
the pure `sessionWork(activity)` that builds it; in `session-threads.ts`,
`SessionThreadsWork` is now an alias of that type and `workOf` of that
function, so an entry and its single thread give the same answer. The last
four top-level keys stay `reply`, `control`, `depth`, `deeper`.
Task (additive): the document gains a top-level key between `summary` and
`messages`, `task: SessionThreadTask | null`, and each entry of
`fleet.session-threads.v1` gains the same key in the same place.
`src/core/fleet/session-task.ts` exports the type (`{line, from,
truncated}`), `SessionTaskFrom` (`'title' | 'queue' | 'opening'`),
`SESSION_TASK_FROM`, `TASK_LINE_CHARS` (160) and the pure
`sessionTask(activity, jobId?)`, `briefPastContext(text)` and
`taskWords(task)`; `session-thread.ts` re-exports `sessionTask` and the type. `sessionTask` quotes the first
non-blank line of the job's brief after the dispatcher's fleet view
(`briefPastContext` removes a leading `## CONTEXT` … `## END CONTEXT` block
and returns null when it never closes): a markdown heading gives
`from: 'title'` with its marks, and the job's own id in brackets at its end,
removed; a router envelope line ("Job <id> (…). Task from the Ashlr router
queue, verbatim:") followed by that job's queue row `<id> (<attrs>): <task>`
gives `from: 'queue'` and the row's task (a `DEPENDENCY GATE:` line between
them is skipped); any other line is carried as written with
`from: 'opening'`. It
returns null without an `ok` brief or a line to quote, and the builders give
null for a session with no job. `renderSessionThreadText` and
`renderSessionThreadsText` print `taskWords` ("Task: …" or "Brief opens: …")
under the session's line. In `fleet.session-threads.v1` a `brief` message
whose text opened with a closed fleet view starts after it, labelled
"Brief, after its fleet view" with `truncated` true.
`src/core/fleet/session-thread-read.ts` exports `readSessionThread(id,
options)` with injectable `readMap`, `readSubagents`, `readActivity`,
`readBus`, `readOwner` and `readReplies`; each read is guarded on its own and the result is
sanitized like the session list. `src/cli/sessions.ts` exports
`cmdSessionThread(args, read)` for `phm sessions thread <id> [--json]` (exit 0
read, 1 list unreadable, 2 usage or unknown id).
`src/core/verse/fleet-session-thread-api.ts` exports
`createFleetSessionThreadApi(read)`, `defaultSessionThreadRead()`,
`handleFleetSessionThreadApi` and `SESSION_THREAD_PATH` for
`GET /api/verse/fleet/control/session-thread?id=<id>` (read session required;
200, 400, 401, 404, 405, 503). It adds no source and writes nothing. Fields
are listed in `docs/FLEET-API.md`.

**Team org planning.** Without an org configuration file, `phm org plan --json`
exits 0 with `schema: "org.plan.v1"`, `state: "not-configured"`, `file` naming
the org.toml path probed (the `--file` override when given, else the default),
`message` carrying the same remediation text mode prints, and `generatedAt`,
`leader`, `budgets`, `roles`, `assignments`, `unassigned`, `held` and `joinsDir`
all null. The answer also carries the self-serve contributor pointer set as
fields — `repo`, `repoUrl`, `workDiscovery`, `readiness`, `nodeJoin`, `guide`
and `guideUrl`, the same spellings `phm node contributor`'s plan and `phm
fleet supply`'s unreadable-metrics report emit — so a --json consumer acts on
the works-today paths without parsing `message` prose; they appear only on the
not-configured answer. Text mode appends the same guidance `org join` and
`org show` print for a missing file: where a copy comes from and how to start
a new org with `phm org init`. Consumers, including the leader, skip team
assignment planning without treating this as an empty plan or changing solo
fleet capacity. Present but invalid or unreadable files still return
`org.error.v1` with `code: "rejected"`. Configured plans keep their existing
shape.

**Org not-configured error.** `phm org join` and `phm org show` on a machine
with no org.toml cannot proceed, so they still exit 1 — but the missing file
is missing setup, not a refused request, so `org.error.v1` carries
`error.code: "not-configured"` (not `"rejected"`) and `error.file` naming the
org.toml path probed (the `--file` override when given), the same fields
`org.plan.v1`'s `state: "not-configured"` answer exposes. The envelope also
carries that answer's self-serve contributor pointer fields at top level —
`repo`, `repoUrl`, `workDiscovery`, `readiness`, `nodeJoin`, `guide` and
`guideUrl` — since join and show are the entry-point verbs a first run tries
before plan, so a --json consumer acts on the works-today paths without
parsing `error.message` prose. A present but
invalid or unreadable file keeps `code: "rejected"`. Because a machine with
no org.toml may be an outside contributor with no org leader to copy one
from, the not-configured `message` — on `org.error.v1`, `org.plan.v1`'s
`message` field and text mode alike — also names the self-serve paths the
contributor surfaces carry: `phm fleet supply --contributor --json`,
`phm node contributor status --json` and `phm node join --owner <scope>
--watch`, with `docs/CONTRIBUTE-WITH-AN-AGENT.md` as the guide.

**Org leave.** `phm org leave --member <id> --machine <id>` revokes this
computer's opt-in by removing the `<member>.<machine>.json` join record from
the joins directory, so `phm org show`/`plan` run here stop counting it. It
reads no org.toml and does not require the pair to be declared — a record for
a member or machine the file dropped still counts and leave is the only CLI
that removes it. `--member`/`--machine` must be org-id shaped or the record
path could escape the joins directory. Success prints `org.leave.v1` with
`left: true`, the removed `lanes`, `recordFile` and a `next` re-join at the
recorded shares; no record prints `left: false` (exit 0, no `next`). Removal
is per-computer: a copy already delivered to another joins directory keeps
counting there until the same leave runs on that computer.

**Org tree states (RQ-ORGVIEWN18BQ8).** `fleet.org.v1` gains `version: 1` and,
on the leader, every lane and every job, `state` (`OrgState`: `running`,
`idle`, `held`, `done`, `unknown`) and `doing` (plain words). The leader gains
`provider` and `model`; lanes gain `model` and `heldReason`. Additive: no field
was removed. `fleet.sessions.v1` rows gain optional `published` (the publish
record has a `RESULT` line written since this dispatch), `FleetMapNode` gains
optional `published`, and a published job is `done` and leaves its lane's
`running` count. `readFleetOrgSources(minutes, readers?)` and
`readFleetOrgMap(minutes, readers?)` take an optional `Partial<FleetOrgReaders>`
(`live`, `sessions`, `runs`, `ledger`, `models`, `messages`, `now`); defaults
are exported as `fleetOrgReaders`. `OrgTreeInputs` gains optional `models`.

**Org chart (RQ-ORGCHARTN18PQ8).** `fleet.org.v1` gains optional `planners`
(`OrgTreePlanner[]`: `id` `OrgPlannerId`, `label`, `role`, `state`, `doing`,
`lastActivityAt`), built only from the dispatch events and message edges the
tree already reads. `OrgTreeJob` gains `tier`, `ageSeconds` and `goal`;
`FleetMapNode` gains optional `tier` and `goal`. `ORG_PLANNER_QUIET_MS` is
exported. Lane `doing` for idle and held lanes now names the reason. Additive;
`version` stays 1.

**Org health and message times (RQ-ORGMAPN20QQ8).** `fleet.org.v1` lanes gain
`health` (`LaneHealth | null`, the lane badge from `getFleetLaneSnapshot`; null
when that read had no verdict) and each `messages[]` row gains optional `lastAt`
(ISO, newest message on the line). `OrgTreeInputs.laneHealth` and
`FleetOrgReaders.laneHealth` are new. Additive; `version` stays 1.

**Fleet replica.** `fleet.org.v1` and the live snapshot may carry a
`FleetReplicaSource` (`machine`, `via`, `asOf`, `ageSeconds`, `stale`,
`reason`). Org and live lanes can name their source machine; peer org lanes
carry their observation time. Live lane counts use `FleetLiveLaneState` so
`slots` and `busy` can be null when the leader is unreachable. The live
snapshot's `state` is also null in this case. The authority journal's
`FleetLaneState` is unchanged, and replica observations are never used as
authority. See [Fleet API](docs/FLEET-API.md#org-tree).

## Session find (`fleet.session-find.v1`)

`src/core/fleet/session-find.ts` exports the pure
`buildSessionFind(list, parts, words, now)`, `findWords(query)`,
`findSessions(list)`, `renderSessionFindText(read)`, `SESSION_FIND_SCHEMA`,
`FIND_SESSIONS_MAX` (120), `FIND_HITS_SHOWN` (5), `FIND_TEXT_CHARS` (240),
`FIND_QUERY_CHARS` (200), `FIND_WORDS_MAX` (8) and the types `SessionFindV1`,
`SessionFindResult` and `SessionFindHit`. `parts` is the `SessionThreadsParts`
the session threads builder takes. Key order: `schema`, `generatedAt`,
`words`, `filter` (`lane`, `repo`, `live`), `counts` (`sessions`, `searched`,
`found`), `results`, `sources` (`sessions`, `bus`, `owner`, `orders`), `gaps`.
A result: `session`, `summary`, `hits`, `hitCount`, `messageCount`. A hit:
`key`, `kind`, `side`, `label`, `at`, `text`, `truncated`. Each session is
searched as its `full` depth thread, after that thread is scrubbed.
`src/core/fleet/session-threads-read.ts` exports `readSessionFind(query,
options)`, `readSessionFindParts(options)` and `SessionThreadsPartsRead`,
with the injectable reads `readSessionThreads` takes. `src/cli/sessions.ts`
exports `cmdSessionFind(args, read)` for
`phm sessions find <words> [--lane <lane>] [--repo <repo>] [--live] [--json]`
(exit 0 read, 1 list unreadable, 2 usage).
`src/core/verse/fleet-session-find-api.ts` exports
`createFleetSessionFindApi(read)`, `defaultSessionFindRead(readParts)`,
`handleFleetSessionFindApi` and `SESSION_FIND_PATH` for
`GET /api/verse/fleet/control/session-find?q=<words>` (read session required;
200, 400, 401, 405, 503). It adds no source and writes nothing. Fields are
listed in `docs/FLEET-API.md`.

## Runtime-dynamic fleet config (RQ-DYNCONFIG-1)

`src/core/fleet/dynconfig.ts` exports `createConfigReader`, `sharedConfigReader`,
`liveOverride`, `setLiveOverride`, `clearLiveOverride`, `readConfigAudit`,
`classifyKey`, `validateOverride`, `RESTART_REQUIRED`, `MUTABLE_KEY_PATTERNS`,
`PINNED_DEFAULTS`, `DynConfigError` and the types `ResolvedConfig`, `LiveEntry`,
`LiveConfigFile`, `AuditEntry`, `ConfigAuditReport`. `src/cli/fleet-config.ts`
exports `cmdFleetConfig(args: string[]): Promise<number>`.

Precedence (low to high): pinned defaults < slots.json < budget-overrides.json <
`queue/live-config.json` < one-shot CLI. Writes are lock + temp + rename; the audit
line in `queue/live-config-audit.jsonl` (`fleet.config.audit.v1`) records
who/when/why. Restart-required keys (security pins, paid-model blocks, credential
paths, GATES files) are refused by the writer and ignored by the resolver. See
[docs/FLEET-CONFIG.md](docs/FLEET-CONFIG.md).

## Agent Bus v2 foundation

`src/core/agents/bus-v2-schema.ts` owns the `agent-bus.v2` body, participant,
claim and work-feed schemas described in [Agent Bus v2](docs/AGENT-BUS.md#v2),
plus `busBodyThread(body)`, the read-side predicate that returns the `thread`
label a `note`/`context` body carries (null for every other kind and shape),
`busBodyResultOutcome(body)`, the read-side predicate that returns the
`outcome` a `work.result` body reports (null for every other kind and
shape — a `work.release` body's own `released`/`completed` vocabulary stays
out), `busBodyClaimKeys(body)`, the read-side list of claim keys a body
declares verbatim — a `work.post` body's `claimKeys` entries or a
`work.result`/`work.claim`/`work.release` body's own `claimKey`, empty for
every other kind and shape — and `busBodyClaimKeyMatch(body, key)`, the
predicate that reports whether any declared key overlaps `key` under
`claimKeysOverlap`, the same verdict claim acquire and every bus read's
`--key`/`key` filter applies, `claimKeyRepoMatch(claimKey, repo)`, the
predicate that reports whether one claim key provably scopes to the
lowercase `owner/name` repo key — a `repo:` key's parsed repo, or a
`path:`/`pr:` key's parsed repo matching it (`queue:` keys and
unparseable keys never match), `busBodyRepo(body)`, the read-side
`repo` field a `work.post` body carries verbatim (null for every other
kind and shape), `busBodyRepoMatch(body, repo)`, the predicate that
reports whether a body provably scopes to the repo — its own `work.post`
`repo` field or any declared claim key `claimKeyRepoMatch` proves —
`canonClaimPath(path)`, the canonical repo-relative form claim-scope
comparisons share — leading `./`/`/` runs and trailing `/` stripped, `.`
segments and empty segments dropped so `a/./b` and `a//b` scope like `a/b`,
`..` kept verbatim for callers' own guards — and the exported
`repoSlugSchema` — the `owner/name` slug `work.post` and
`workJob` enforce and `busWorkFeedRepoKey` validates `--repo` feed filters
against. `BUS_OPERATION_BODY_KINDS`, `busOperationBodyKind(body)` and
`busOperationBodyRefusal(kind)` name the five v2 body kinds that are bus
operations rather than mail — `work.post`, `work.status`, `work.result`,
`work.claim`, `work.release` — so the raw mail-append surfaces
(`POST /api/verse/agent-bus`, `phantom_agent_bus_post`, `comms bus post
--file`, `comms bus post-batch`) can refuse them in favour of the guarded
verbs while `appendBusInbox` itself stays unguarded for internal
producers. `note`/`context` bodies may also carry `inReplyTo`, the printable
envelope-id citation naming the message they answer — the same field
`postBusReply` and `comms bus post --reply-to` stamp and `busReplyCitations`,
the conversation projection and the pending-work sections already credit.
Routing labels, repo slugs and claim tokens reject trailing newlines; claim keys
reject ASCII controls including DEL. Claims grant no execution authority.

`projectBusWorkFeed(receipts: readonly unknown[], participants?: readonly Participant[], providerFor?: WorkFeedProviderFor, ownerKeyFor?: WorkFeedOwnerKeyFor)`
in `src/core/agents/bus-work-feed.ts` returns `WorkFeedResult`: either
`{status:'ok', feed:{v:2,jobs:WorkJob[]}, citations:ReadonlyMap<string,WorkFeedCitation>}`
or `{status:'refused',reason, receipt?}`. `WorkFeedCitation` is `{post, status, result?}` — the
wire ids of the retained `work.post` receipt that announced the job and of
the newest accepted `work.status` receipt (`status` is null while none has
moved it), plus — when a schema-clean `work.result` citing the job is
retained — `result`, a `WorkFeedResultCitation` (`{id, from, outcome,
reason?, receivedAt}`: the result receipt's wire id, reporting label,
outcome, optional bounded reason code and receipt time), keyed by job id,
so every job cites the envelopes its state came from; `agents bus show
<id>` resolves them. A `work.result` is reported outcome evidence only —
it never moves the job's status, detail or `updatedAt`, which only the
announcer's `work.status` does — and a malformed or orphan result is
ignored like any other non-feed body, never a projection refusal. `receipt` is a
`WorkFeedRefusalReceipt` (`{id, receivedAt, ttl}` — the wire id, receipt time
and TTL of the retained envelope whose processing refused the projection),
present on the body-level refusals (`invalid-body`, `missing-provider`,
`duplicate-job`, `owner-mismatch`) and absent when no single well-formed
receipt is the cause (`invalid-receipts`, `invalid-participants`).
It validates at most the bus store's retained bound (`BUS_INBOX_MAX_MESSAGES`
receipts) in strictly increasing cursor order and refuses a snapshot that
would emit more than the feed's 1024-job wire bound;
legacy and unrelated bodies stay opaque. Posts start queued with `owner=from`,
`to` set to the announcement envelope's routing label, and the announcement's
own `title`, optional `dispatch` spec and P0..P3 envelope `priority` band
carried onto the job so the feed names the work it lists and its urgency
under the same `--priority` rule every other bus read applies;
provider comes from the post, explicit participant metadata, or the
injected `providerFor` resolver — schema-checked, never guessed (missing is refused).
Statuses update only retained jobs from the same owner: exact sender-label
equality, or — when the injected `ownerKeyFor` resolver maps both labels to one
nonempty key — any labels of that identity; labels the resolver cannot place
still require exact label equality. Orphan statuses are ignored. Duplicate job
posts and malformed work bodies refuse the projection. Latest cursor wins; `updatedAt` is its receipt time, and the job's optional `detail` is the newest status body's own `detail` text — a status that omits it clears the field so a stale reason never rides a newer state. Jobs retain post order.
This is a pure retained-snapshot projection, not a historical ledger or
authentication check. It performs no I/O, transport, claim mutation or execution. Existing v1
journals/readers remain unchanged; feed output is explicitly versioned `v:2`.
`readBusWorkFeed` (`src/core/agents/bus-work-feed-read.ts`) is the bounded
read-only reader over the local inbox; `GET /api/verse/agent-bus/work-feed`
(`src/core/verse/agent-bus-api.ts`, read session required) serves its
`BusWorkFeedReadResult` as `{v:1, ...}` — `ok` and `refused` answer
200 with the projection's own status, `unavailable`/`retryable`/`invalid`
answer 503. Its query is the feed CLIs' filter set: `claims=true` adds the
claims hold join, `open=true`/`claimable=true`/`holder=<agent>` imply it like the CLI flags,
and `status`, `job`, `repo`, `provider`, `priority`, `tier`, `to`, `with`, `owner`,
`excludeOwner`, `holder`, `since`,
`before`, `contains`, `channel`, `topic`, `result`, `diverged`, `id` and `key`
narrow the answer through the same
`projectBusWorkFeedView` the
CLIs use — jobs answer newest-first, `to`/`owner` resolve through the
server-side identity registry with exact-label fallback, `with` keeps only
the two-way exchange the `to` agent and one peer name and requires `to`,
`diverged=true` keeps only jobs whose newest retained `work.result`
citation reports a terminal outcome (`complete`/`failed`) newer than the
job's last status move while the job still reads open — the
`busWorkJobDivergedResult` verdict, needing no claims join —
`channel` is the
strict channel-name grammar prefix-matching `group:<channel>:` on the
announcement address, `topic` is the same grammar matched as the topic
component of a well-formed `group:<room>:<topic>` announcement address
through the shared `groupAddressTopicOf` parse, `id` keeps only jobs whose retained envelope
citations (`postId`/`statusId`/`result.id`, the `busWorkFeedJobCitesEnvelope`
match the feed `--id` flag and `work mine --id` share), `key` keeps only
jobs declaring a claim key overlapping that v2 claim key under the same
`claimKeysOverlap` verdict `claim list --key` and claim acquire apply —
validated by the `parseClaimKey` grammar the feed `--key` flags share —
and `repo`,
`since` and `contains` share the CLI normalization. `limit` (1–200,
`BUS_WORK_FEED_LIMIT_MAX`) pages the filtered view through the shared
`sliceBusWorkFeedView`, reporting `matched`/`omitted`; absent, the whole
filtered view answers. Every parameter is a
single value validated by the shared `parseBusWorkFeedQuery`
(`src/core/agents/bus-work-feed-query.ts`) rules; repeated, unknown or
malformed parameters or values are a 400, and no caller-supplied root or
path is accepted — the read always uses the server-side fleet root.

`readBusWorkFeed({root?, now?, claims?, participants?, providerFor?, ownerKeyFor?})` in `src/core/agents/bus-work-feed-read.ts`
reads the bounded bus inbox through the same tolerant `scanBusInbox` snapshot
every sibling bus view uses — no writes — and returns ok/refused/unavailable/
retryable/invalid with receipt count, `asOf` and `skipped`: the verified count
of damaged retained rows the scan dropped (0 on a clean or verified-missing
store, reported on `ok` and `refused` alike) so a partial feed never passes as
complete; a damaged file header, unsafe path or invalid clock still answers
`unavailable`, never an invented feed. A `refused` result carries
the projection's `receipt` (`WorkFeedRefusalReceipt`) when it named one. On `ok` each job is a
`BusWorkFeedJob` (`WorkJob` plus `postId` — the announcing `work.post`
envelope's wire id — `statusId` — the newest accepted `work.status`
envelope's wire id, null while none has moved the job — and `result?` —
the citation's `WorkFeedResultCitation` when a `work.result` citing the
job is retained), so feed consumers can
`agents bus show` the receipts behind a job without a second scan; filters
keep the citation fields with their job. `runtimeProvider(identity)` is the exported newest-runtime provider
lookup both the feed hints and `announceWork` share. Omitted post providers fall back
to the sender identity's newest registered runtime in the agent registry beside
the bus store (`resolveAgent` over handle, `agent:<handle>`, stable id and
aliases), and `ownerKeyFor` falls back to that identity's stable id so statuses
posted under any of one identity's labels update its jobs; an absent or
unreadable registry hints nothing, and explicit `providerFor`/`ownerKeyFor`
replace the registry fallbacks. With `claims:true` the ok result
adds `claims:{source,holds,truncated}`: holds list each live coordination lease
blocking a job's declared claim keys (`jobId`, `claimKey`, `owner`,
`leaseUntil`, `origin`, `sourceId` — tokens never leave the store); `source` is
`missing`, `available` or `unavailable`, and holds are unknown, not empty, when
the table is unavailable. Holds cap at 1024 with `truncated` set. Open jobs
(`BUS_FEED_OPEN_STATUSES`) additionally carry `freeKeys`, `heldKeys` and
`claimable` — the same per-key hold coverage `work mine` reports, computed by
the shared `busWorkFeedJobHold`/`busWorkFeedHoldIndex` helpers in the same
module: `freeKeys`/`heldKeys` are null unless the coverage proves them and
`claimable` is true only on a provably free key, false only when every declared
key is provably held, and null whenever coverage is `truncated` or `unknown`.
Non-open jobs and reads without `claims` carry none of the fields, and the
human feed line prints `claimable=yes|no|unknown` on annotated jobs.
`BUS_FEED_OPEN_STATUSES` is the exported set of feed statuses that still mean
open for a worker (`queued`, `rescheduled`); the comms inbox pending-work view
and `claimBusWorkJob` share it so "claimable" means one thing.

`--open` on `phm fleet work-feed` and `phm agents bus work feed` implies
`--claims` and keeps queued/rescheduled jobs with declared claim keys. Complete
hold coverage excludes jobs whose every key is held; unavailable, absent or
truncated coverage keeps candidates visible with their existing claim
annotations. `--claimable` still requires proof of a free key. Both filters
compose with the existing feed filters. The unified inbox uses the same complete
hold coverage rule and reports incomplete coverage as degraded.

`coordinationRowBlocks(row, key)` in `src/core/agents/claim-store.ts` is the
exported read-only overlap predicate; acquisition and observation now share one
structural overlap rule. `projectBusWorkFeedView(result, filters?)` applies the
client-side feed filters (`{status?, jobId?, repo?, provider?, tier?, claimable?, open?,
diverged?,
since?, before?, toMatch?, withMatch?, ownerMatch?, excludeOwnerMatch?, holderMatch?, contains?, channel?, topic?, result?, id?, claimKey?}`),
newest-first order and per-job hold regrouping; `repo` is the lowercase
`owner/name` key `busWorkFeedRepoKey(repo)` normalizes a `--repo` argument to
(undefined for a non-slug, so callers reject it as usage) and matches a job's
announced repo case-insensitively, `provider` keeps jobs announced for that
provider, `tier` keeps only jobs whose `work.post` declared that dispatch
tier from `WORK_TIERS` — a job carrying no dispatch spec declares none and
never matches — `since` is an epoch-ms cutoff that keeps jobs whose `updatedAt` —
the newest accepted `work.status` receipt time, or the `work.post` receipt
time while no status has moved the job — is at or after it (the same
inclusive `>=` rule every `--since` bus read applies), `before` is the
exclusive `<` bound on the same `updatedAt` field so `since`/`before`
read one closed `[since, before)` window and `--before` at the oldest
shown job's `updatedAt` reaches the older jobs the newest-first
`--limit` cap hides, and `claimable:true`
keeps only jobs whose tri-state `claimable` is
provably true — a read without the claims join carries no field to match, so
it answers an honest empty view. `toMatch` is the predicate
`busWorkFeedPendingToMatcher(to, {root?})` builds, called with a job's `to`
address and its `owner` (announcement sender) label — the pending-work
addressed-to-agent rule `bus next`, `bus-follow`, handoff receive and
`agents bus inbox` share: the literal label, every label of one agent
identity, and `group:<channel>:<topic>` addresses of registry channels the
identity belongs to, minus channel posts the identity sent itself.
`withMatch` is the predicate `busWorkFeedExchangeMatcher(agent, peer,
{root?})` builds for the `--with` exchange read — called with a job's `to`
address and its `owner` (announcement sender) label, it keeps only jobs
whose two endpoints pair one agent-identity label with the peer's in
either direction under the same `agentRefAddressMatcher` rule every bus
`--with` read shares, replacing `toMatch` so both legs list; a room
address or third-party announcement never pairs, and an unresolvable ref
or unreadable registry keeps exact-label matching, never widening.
`ownerMatch` is the predicate `busWorkFeedOwnerMatcher(owner, {root?})`
builds over a job's `owner` (announcer) label — matching literally and
under every label of one agent identity the owner ref resolves to exactly
through `resolveAgent` (an unresolvable ref or unreadable
registry keeps exact-label matching for both). `holderMatch` is the
predicate `busWorkFeedHolderMatcher(holder, {root?})` builds over a hold
row's recorded `owner` label — the same identity-label contract `ownerMatch`
applies — and `projectBusWorkFeedView` keeps a job only when one of the
claims join's bounded hold rows on that job names an owner the predicate
accepts: the holder-side counterpart of `ownerMatch`, decided over
`result.claims.holds` so a read without the claims join (or one whose hold
table is unavailable/truncated) answers an honest empty view, never a
guessed holder. `contains` is the `--contains` needle normalized once
(lowercase, whitespace collapsed, trimmed) and matched as a case-insensitive
substring over the job's descriptive text — the announcement title, the
newest status detail and the declared dispatch scope/acceptance, each
scrubbed, single-lined and clipped at the same bounds `formatBusWorkFeedJob`
renders — so ids, claim keys, statuses and routing labels stay structured
fields with their own filters, never search text, and a secret-shaped value
is scrubbed before the match. `channel` keeps only jobs whose announcement
`to` carries `group:<channel>:` — the room's whole traffic under every
topic, the same raw address prefix `agents bus inbox --channel`, `channel
read` and `phm messages --channel` match; the value is the strict
channel-name grammar and matching needs no registry. `topic` keeps only
jobs whose announcement `to` is a well-formed `group:<room>:<topic>`
address carrying that exact topic component — the `groupAddressTopicOf`
parse `work next --topic` and `comms bus next --topic` share, matched on
the raw routing label across every room so it needs no registry and
composes with `channel` into one room AND one topic; an agent address, a
bare label or a `group:<room>` without a topic never matches. `result` keeps only
jobs whose newest retained `work.result` citation carries that outcome —
one of the `WORK_RESULT_OUTCOMES` codes (`reserved`, `admitted`,
`complete`, `failed`) — reported evidence that never moved the job's
status, so a job with no retained result never matches. `diverged` keeps
only jobs whose newest retained `work.result` citation reports a terminal
outcome (`complete`/`failed`) NEWER than the job's last status move while
the job still reads open — the `busWorkJobDivergedResult` verdict the
unified inbox's reconciliation items share: a result the last status
already reflects or predates, an in-flight `reserved`/`admitted` outcome
and a job already terminal never match, the verdict needs no claims join,
and an honest empty view means nothing diverges. `claimKey` keeps only
jobs declaring a claim key overlapping that v2 claim key under
`claimKeysOverlap` — the same overlap verdict `claim list --key`,
`work statuses --key`, `work claim-next --key` and claim acquire apply: a
`repo:` query matches `repo:`/`path:` declarations in that repo, a `path:`
query matches overlapping path globs in that repo plus the covering
whole-repo `repo:` claim, and `queue:`/`pr:` queries match same-kind keys
only — other kinds never cross. The match reads each job's announced
`claimKeys`, never live holds, so it needs no claims join: "which announced
jobs declare claim scope colliding with mine" is one filtered read of the
live feed — the feed-side answer `work statuses --key` gives on the
durable registry after the receipts roll off. The value is a validated
claim key — every query parser rejects what `parseClaimKey` cannot parse
before this filter ever runs — and a well-formed key nothing overlaps is
an honest empty match, never a widened one; a job declaring no keys never
matches. `sliceBusWorkFeedView(result, limit)` pages an
ok view newest-first to `limit` jobs (1–`BUS_WORK_FEED_LIMIT_MAX`, 200),
reporting `matched` as the true filtered total before the slice and
`omitted` as the rest while claims holds regroup under the shown jobs only;
non-ok results pass through untouched, and `BusWorkFeedPaged` is the ok
result plus those two counts. `formatBusWorkFeed(result)` renders the shared human
lines — each job as `<id> <status> "<title>" detail="<why>" owner=… to=… provider=… repo=… [tier=… scope="…" acceptance="…"] keys=<claim keys> claimable=… updated=… post=<postId> [status=<statusId>] [result=<outcome> [reason=<r>] by=<from> at=<iso> receipt=<id>] [ diverged]`
with title, detail, the optional dispatch spec and keys scrubbed, single-lined
and display-clipped (JSON keeps the full values; `detail=`, `status=`, the
dispatch fields and the result suffix appear only when present, `post=`
always) — the result suffix is `busWorkJobResultSuffix(job)`, the shared
helper `work mine`'s jobs and announced lines also append so every surface
renders the newest `work.result` report identically; a job whose newest
retained result diverges from its last status move — the same
`busWorkJobDivergedResult` verdict `--diverged` filters on — ends the line
with a trailing ` diverged`, the marker convention `work mine`'s job lines
already keep, absent otherwise and never a `diverged=no` — a refused read's
footer adds `receipt=<id>` when the projection blamed a retained envelope,
and a paged read's footer adds `matched=N omitted=M` —
both feed CLIs use them, and both accept `--to <label>`, `--with <peer>`,
`--owner
<agent>`, `--job <id>`, `--repo <owner/name>`, `--provider <p>`,
`--channel <name>`, `--topic <topic>`, `--result <reserved|admitted|complete|failed>`, `--diverged`, `--id <envelope-id>`, `--key <claimKey>`, `--claimable`, `--since <15m|2h|1d|ISO>`, `--before <15m|2h|1d|ISO>`, `--contains <text>` and
`--limit <1-200>` beside
`--status`; `--with` requires `--to` — with no addressed agent there is
no exchange for the peer to pair with, the same rule every bus `--with`
read enforces — `--claimable` and `--diverged`
are flag-style like `--open` — `--claimable`
implies the claims join while `--diverged` needs none — `--since` and `--before` parse through the shared `parseSince`
grammar — `since` inclusive, `before` exclusive on `updatedAt` — `--limit` runs `sliceBusWorkFeedView` after the filters (absent,
the whole filtered view answers), `--id` keeps only jobs whose retained
envelope citations include that wire id — the `work.post` announcement,
newest `work.status` receipt or newest `work.result` receipt, the same
`busWorkFeedJobCitesEnvelope` match `work mine --id` applies — `--key`
keeps only jobs declaring a claim key overlapping that v2 claim key under
the same `claimKeysOverlap` verdict `claim list --key` and claim acquire
apply, validated by the `parseClaimKey` grammar (wider than the
printable-label bound — a `path:` glob may carry spaces) — and
`--contains` takes a non-empty needle of at most
`BUS_WORK_FEED_CONTAINS_MAX` (512) characters, refusing unparseable or
overlong values as usage errors.
`phm fleet work-feed [--claims]
[--to <label>] [--with <peer>] [--owner <agent>] [--job <id>] [--repo <owner/name>]
[--provider <p>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--diverged] [--claimable] [--key <claimKey>] [--since <15m|2h|1d|ISO>] [--limit <1-200>]` and
`phm agents bus work feed [--status] [--claims] [--claimable] [--diverged] [--to <label>]
[--with <peer>] [--owner <agent>] [--job <id>] [--repo <owner/name>] [--provider <p>] [--priority P0..P3]
[--channel <name>] [--topic <topic>] [--key <claimKey>] [--since <15m|2h|1d|ISO>] [--limit <1-200>]` print the same
projection — hold lines plus a `claims=` footer — and non-ok reads print
`jobs=unknown` rather than a fabricated count.

`src/core/agents/bus-claims.ts` executes the v2 claim protocol bodies. Exports:
`BusClaimOptions` (`root?`, `now?`), `BusClaimResult` (the `{v:2, ...}` result
union: `acquired`/`renewed` carry claim details including the fencing `token`,
`released`/`completed` carry `claimKey`, `conflict` carries `holder` without a
token, and `mismatched-token`/`expired`/`lost`/`invalid`/`unavailable`/`full`
are bare statuses), `executeBusClaimBody(body, opId, options?)` (returns
undefined for non-claim bodies so opaque mail still appends),
`BUS_CLAIM_HTTP_STATUS`, `busClaimExitCode(result)` and `newBusClaimOpId()`.
`busClaimJobRef(BusWorkFeedJob)` projects one announced feed job to the
`BusClaimJobRef` claim views share — id, announcer, status, title, newest
detail and the `postId`/`statusId` receipt citations.
`busClaimJobLabel(job)` renders one `BusClaimJobRef` (plus an optional
`dispatch` spec) as the shared
`RQ-1(running) "title" detail="…" [dispatch] post=<id> [status=<id>]`
label — secrets scrubbed, control characters flattened, fields
display-clipped — that `claim list --jobs`, the `work claim`/
`work claim-next` result lines and every fleet claims-list spelling
print identically.
`formatBusClaimsList(result, {jobs?})` renders the whole claims-list
page — one line per live claim (key, owner label, origin, lease expiry,
source id, the `--jobs` blocked-job join when asked) plus the
`claims=… source=… as-of=…` summary carrying the owner/excludeOwner
resolution reports, the feed/job/diverged/result/provider/status/tier/
announcer/excludeAnnouncer/to/priority/channel/topic/id scope counts and
the matched/omitted page counts — shared by `phm agents bus claim list`
and `ashlr fleet bus-claims` so the surfaces can never disagree on a
row's text; a non-ok result prints its own `… claims=unknown … as-of=…`
state line.
`busClaimRepoMatch(row, repo)` is the exported read-only repo-scope
predicate `listBusClaims`'s `repo` filter and `work mine --repo`'s
claims post-filter share: the claim row provably scopes to the
lowercase `owner/name` key through `claimKeyRepoMatch` on its own claim
key or a recorded team `repo` target equal case-insensitively — `queue:`,
`board:` and repo-less rows never match, the same "unknown stays out"
rule every bus `--repo` read applies.
`listBusClaims(BusClaimsListOptions)` (`root?`, `now?`, `key?`, `owner?`,
`excludeOwner?`, `contains?`, `since?`, `before?`, `origin?`, `repo?`, `job?`, `jobs?`, `diverged?`, `result?`, `provider?`, `status?`, `tier?`, `announcer?`, `excludeAnnouncer?`, `to?`, `priority?`, `channel?`, `topic?`, `id?`, `limit?`) is the
read-side companion: it returns the live coordination claims as
`CoordinationView` rows (fencing tokens never leave the store) with `source`
of `missing` (verified empty), `available` or `unavailable` (holds unknown,
not free), plus `asOf`. A malformed `key`, `owner`, `excludeOwner`,
`contains`, `origin`, `repo`, `job`, `since`, `before`, `result`,
`provider`, `status`, `tier`, `announcer`, `excludeAnnouncer`, `to`,
`priority`, `channel`, `topic`, `id` or `limit` answers
`invalid`; a set
`key` narrows the list through the same `coordinationRowBlocks` overlap rule
an acquire applies, previewing the claims that would block it. A set `owner`
narrows to one holder: a handle, `agent:<handle>`, stable id or alias that
resolves through the identity registry matches every label of that identity;
an unresolvable ref or unreadable registry falls back to the exact owner
label, and the result's `owner` field (`ref`, resolved `identity` or null,
`registry` state) reports which mode applied so a label match is never
mistaken for identity proof. A set `excludeOwner` drops one holder under the
same identity-label rule, inverted — the result's `excludeOwner` field
reports the same resolution — so "what do the other seats hold" is one
read. A set `contains` keeps claims whose `key`, `owner`, `origin`,
`sourceId` or `repo`/`branch`/`path` target fields carry the needle as a
case-insensitive substring — every text field the row renders, the same
all-text-fields rule `work claims --contains` and `work statuses
--contains` keep — the same `busReadContains`/`busReadContainsMatch` rule
every bus read's `--contains` applies. A set `since`/`before` keeps claims whose
recorded `started` — the lease's ISO acquisition time, stable across
renewals — lands inside the `[since, before)` window: `since` is the
inclusive `>=` bound and `before` the exclusive `<` bound every bus read's
time filters share, on the same field `work mine`'s claims section already
bounds; a claim whose `started` is null or unparseable — team, message and
board claims and pre-stamp resource rows keep no start time — is unknown
and never matches, the same "unknown stays out" rule every other section's
missing timestamp follows. A set `origin` narrows to one claim class —
`resource`, `message`, `team` or `board`, the `CoordinationOrigin` values
`COORDINATION_ORIGINS` lists (queue path observations are never live and
never list). A set `repo` narrows to claims scoped to one repo — an
`owner/name` slug normalized through `busWorkFeedRepoKey`, the same
lowercase key the work feed's `--repo` filter applies — matched against
each claim's own scope: a `repo:`, `path:` or `pr:` claim key naming it,
or a team claim whose recorded `repo` target equals it
case-insensitively; `queue:` keys, `board:` keys and claims recording no
repo name no provable repo and never match. With `jobs:true` each claim
gains an optional
`jobs` list of the announced work-feed jobs its keys block (`{id, owner,
status, title, detail?, postId, statusId}` per job — `postId`/`statusId`
the retained `work.post`/`work.status` receipt wire ids `agents bus show`
reads, the reverse of the feed's `--claims` hold join) and the
result's `feed` field reports the feed read state; a non-`ok` feed leaves
`jobs` absent so blocked work stays unknown, never an empty list. With
`job` set the list narrows to the live claims that block the one named
feed job — the same `coordinationRowBlocks` overlap the feed's holds join
and `key` apply, decided over every claim key the job's `work.post`
announcement declared — and the result's `job` field (`{id, announced,
claimKeys}`) reports how the id resolved once the feed read completes. A
set `diverged` keeps only the live claims that block at least one
DIVERGED feed job — a job whose newest retained `work.result` citation
reports a terminal outcome (`complete`/`failed`) newer than the job's
last status move while the job still reads open, the same
`busWorkJobDivergedResult` verdict `work feed --diverged` and the
unified inbox's reconciliation items apply — narrowed through the same
`coordinationRowBlocks` overlap over every claim key every diverged
job's `work.post` announcement declared, composing conjunctively with
`job` (a claim must block the named job AND a diverged one); the ok
result's `divergedJobs` counts how many feed jobs the verdict flagged,
so an empty page distinguishes "nothing diverged" from "diverged work
no live claim blocks". A set `result` keeps only the live claims that
block at least one feed job whose NEWEST retained `work.result` citation
carries that one `WORK_RESULT_OUTCOMES` outcome — the same status-blind
outcome match `work feed --result` and every sibling bus read's
`--result` apply, so a reconciled terminal result and the in-flight
`reserved`/`admitted` outcomes count exactly as the feed's own `--result`
page counts them — narrowed through the same `coordinationRowBlocks`
overlap over every claim key every matching job's `work.post`
announcement declared, composing conjunctively with `job` and
`diverged`; the ok result's `resultJobs` counts how many feed jobs carry
a newest result with the outcome, so an empty page distinguishes
"nothing reported that outcome" from "outcome-reporting work no live
claim blocks". A set `provider` keeps only the live claims that block at
least one feed job announced for that one `PROVIDERS` member — the
provider the job's `work.post` announcement resolved to, the same
verdict `work feed --provider`, `work statuses --provider` and `work
claims --provider` apply — narrowed through the same
`coordinationRowBlocks` overlap over every claim key every matching
job's `work.post` announcement declared, composing conjunctively with
`job`, `diverged` and `result`; the ok result's `providerJobs` counts
how many feed jobs carry the provider. A set `status` keeps only the
live claims that block at least one feed job sitting in that one
`WORK_STATUSES` member — the job's newest accepted `work.status`
receipt's state, the same verdict `work feed --status`, `work statuses
--status` and `work claims --status` apply — narrowed the same way,
composing conjunctively with `job`, `diverged`, `result` and
`provider`; the ok result's `statusJobs` counts how many feed jobs
carry the status. A set `tier` keeps only the live claims that block at
least one feed job whose `work.post` announcement declared that one
`WORK_TIERS` dispatch tier — a job announcing no dispatch spec declares
no tier and never matches, the same "unknown stays out" rule the feed
keeps — narrowed the same way, composing conjunctively with `job`,
`diverged`, `result`, `provider` and `status`; the ok result's
`tierJobs` counts how many feed jobs declared the tier. A set
`announcer` keeps only the live claims that block at least one feed job
announced by that routing ref — the job's `owner` label matched through
the same `busWorkFeedOwnerMatcher` identity-label rule `work feed
--owner`/`--exclude-owner` and `work claim-next --announcer`/
`--exclude-announcer` apply, a ref resolving through the registry
matching every label of that identity and an unresolvable ref or
unreadable registry keeping exact-label matching — narrowed through the
same `coordinationRowBlocks` overlap over every claim key every matching
job's `work.post` announcement declared, composing conjunctively with
`job`, `diverged`, `result`, `provider`, `status` and `tier`; named
`announcer`, not `owner`, because `owner`/`excludeOwner` already name the
claim holder on this read, the same disambiguation `work claim-next
--announcer` keeps against its lease `--owner`. A set `excludeAnnouncer`
keeps only the live claims that block at least one feed job announced by
a ref OTHER than that one — the same matcher applied inverted exactly as
the feed `--exclude-owner` filter inverts `ownerMatch` — so "which live
claims hold work agent X did NOT announce" is one filtered read. A set
`to` keeps only the live claims that block at least one feed job whose
announcement was addressed to that routing ref — the job's `to`/`owner`
pair matched through the same `busWorkFeedPendingToMatcher` pending-to
rule `work feed --to`, `work statuses --to` and `work claims --to` apply,
the addressed agent's labels plus its registry channel addresses minus
its own channel posts — narrowed through the same
`coordinationRowBlocks` overlap over every claim key every matching
job's `work.post` announcement declared, composing conjunctively with
the other feed filters; the ok result's `toJobs` counts how many feed
jobs the addressed rule matched. A set `priority` keeps only the live
claims that block at least one feed job whose announcement envelope
carried that one `BUS_PRIORITIES` band — the job's `priority` field
under the same `envelope.priority` equality `work feed --priority`,
`work statuses --priority` and `work claims --priority` apply, a job
carrying no priority never matching — narrowed the same way; the ok
result's `priorityJobs` counts how many feed jobs carry the band. A set
`channel` keeps only the live claims that block at least one feed job
announced to `group:<channel>:*` — the raw room-prefix match `work feed
--channel`, `work statuses --channel` and `work claims --channel` apply
on the job's `to` label — narrowed the same way; the ok result's
`channelJobs` counts how many feed jobs the room prefix matched. A set
`topic` keeps only the live claims that block at least one feed job
announced under that exact `groupAddressTopicOf` topic component — the
same match `work feed --topic`, `work statuses --topic` and `work
claims --topic` apply, composing with `channel` into one room and one
topic — narrowed the same way; the ok result's `topicJobs` counts how
many feed jobs the topic matched. A set `id` keeps only the live claims
that block at least one feed job whose retained envelope citations —
the `postId`/`statusId`/`result.id` wire ids `busWorkFeedJobCitesEnvelope`
reads — include that id, the same match `work feed --id`, `work
statuses --id` and `work claims --id` apply — narrowed the same way; the
ok result's `idJobs` counts how many feed jobs cite the envelope. Each
attribute filter is an independent "blocks at least one job in its set"
scope —
a claim need not block one job carrying every attribute — and each
count lets an empty page distinguish "nothing announced with that
attribute" from "matching work no live claim blocks". The
same work-feed read serves `job`, `jobs`, `diverged`, `result`,
`provider`, `status`, `tier`, `announcer`, `excludeAnnouncer`, `to`,
`priority`, `channel`, `topic` and `id`, so `feed`
reports its state
whenever any was given; a feed that reads ok but names no such job leaves
the list provably empty, a feed that cannot complete while claims remain
listed answers `unavailable` with `feed` carrying the feed's own state
(never an unfiltered or invented-empty list), and a claim table already
empty keeps its proven-empty list under the reported `feed` state.
Whenever that feed read ran far enough to prove its scan coverage the
result also carries `feedSkipped` — the tolerant scan's verified
damaged-row count, 0 on a clean or verified-missing store — so a `job`,
`jobs`, `diverged`, `result`, `provider`, `status`, `tier`, `announcer`,
`excludeAnnouncer`, `to`, `priority`, `channel`, `topic` or
`id`
resolution decided on partial coverage (a skipped `work.post` or
`work.status` could have changed the answer) reports how complete its
verdict was; a feed that never scanned leaves `feedSkipped` absent, never
an invented zero. A set
`limit` keeps only the first `limit` claims of the fully filtered and
joined list in the store's own order — a safe integer 1..1024, the
coordination table's own row bound `BUS_CLAIMS_LIST_LIMIT_MAX`, so a page
can always cover the whole live set — and the result then reports
`matched`, the filtered total before the slice, and `omitted`, the claims
beyond the shown page: the same honest-truncation pair `work feed
--limit` reports, so a cut page never passes a truncated slice off as the
whole table. `matched`/`omitted` are present only when `limit` was given;
absent `limit` returns the whole filtered list exactly as before.
`phm agents bus claim list [--key] [--owner] [--exclude-owner] [--origin] [--contains] [--since] [--before] [--job] [--jobs] [--diverged] [--result] [--provider] [--status] [--tier] [--announcer] [--exclude-announcer] [--to] [--priority] [--channel] [--topic] [--id] [--limit]`
and `ashlr fleet bus-claims` (the same flags plus `--root`/`--frame`)
print it through `formatBusClaimsList`.
`listBusWorkStatuses(BusWorkStatusesOptions)` (`root?`, `now?`, `job?`,
`owner?`, `excludeOwner?`, `holder?`, `status?`, `provider?`, `repo?`, `claimKey?`,
`since?`, `before?`, `contains?`, `claims?`, `open?`, `claimable?`,
`result?`, `diverged?`, `to?`, `with?`, `priority?`, `tier?`,
`channel?`, `topic?`, `id?`,
`limit?`) is the read-side
companion over the
coordination
`statuses` table — the durable per-job registry every accepted
`work.status` post writes through `setWorkStatus`, one row per job id
(`WorkStatusView` `{jobId, owner, provider, repo, claimKeys, status,
updatedAt}`) that survives feed retention, so the last recorded status of
a job the feed no longer shows still answers. It returns the rows sorted
newest `updatedAt` first (job id breaking ties) with `source` of
`missing` (verified empty), `available` or `unavailable` (statuses
unknown, not absent), plus `asOf`. A malformed `job`, `owner`,
`excludeOwner`, `status`, `provider`, `repo`, `claimKey`, `contains`,
`since`, `before`, `to`, `with`, `priority`, `tier`, `channel`,
`topic`, `id` or `limit` answers `invalid`; a set `job` keeps one
exact job
id, `status` one `WORK_STATUSES` member, `provider` one `PROVIDERS`
member under the same closed enum and exact match `work feed
--provider` applies, `repo` an `owner/name` slug normalized
through `busWorkFeedRepoKey` and compared case-insensitively against the
stored slug, `claimKey` a v2 claim key `parseClaimKey` validates —
`claimKeysOverlap` keeps only rows whose declared claim keys overlap it
under the same verdict `claim list --key` and claim acquire apply, so
"which feed-forgotten jobs declare claim scope colliding with mine" is
one filtered read on the durable registry and a well-formed key nothing
overlaps is an honest empty match — and `since`/`before` bound
`updatedAt` as the same
`[since, before)` window every bus read's time filters share. A set
`owner`/`excludeOwner` resolves through the identity registry under the
same label rule `listBusClaims` applies — a ref matching every label of
one identity, an unresolvable ref or unreadable registry falling back to
the exact owner label — and the result's `owner`/`excludeOwner` fields
(`ref`, resolved `identity` or null, `registry` state) report which mode
applied. A set `holder` resolves under the same identity-label rule but
applies post-join over the claims hold set — the `work feed --holder`
answer on the durable registry: a row lists only when at least one live
hold on its declared claim keys records an owner label the ref matches,
so "which feed-forgotten jobs is this agent or seat holding" is one
filtered read after the feed's retained receipts roll off. `holder`
implies the claims join exactly like `open`/`claimable` (the hold verdict
needs live holds), decides over the same bounded hold set the join emits
— a `BUS_WORK_HOLDS_MAX`-truncated scan lists only the holds it provably
saw and `claims.truncated` reports the cut, never a fabricated holder —
reads each hold's recorded `owner` label rather than the row's announcer
so it composes with `owner`/`excludeOwner` as include-then-exclude, and
the result's `holder` field reports the resolution in the same
`{ref, identity, registry}` shape. A set `contains` keeps rows whose rendered fields — `jobId`,
`owner`, `provider`, `repo`, `status` and each `claimKeys` entry — carry
the needle under the shared `busReadContains`/`busReadContainsMatch` rule,
so a match is always visible in the row it selects; every field is
structured, so no free-text detail ever leaves the store. A set `claims`
joins the live coordination holds the same `listCoordination` read already
carries — the `work feed --claims` join applied to registry rows — reusing
the shared `busWorkFeedClaimOverlapIndex`/`busWorkFeedHoldIndex`/
`busWorkFeedJobHold` helpers and the exported `BUS_WORK_HOLDS_MAX` bound the
feed's hold list caps at: the ok result then carries `claims` as
`{source, holds, truncated}` (`BusWorkFeedClaims` — every live lease
blocking a listed row's declared claim keys as `{jobId, claimKey, owner,
leaseUntil, origin, sourceId}`, tokens never leaving the store, holds
regrouped under the shown page so a hold never names a row `--limit` hid)
and open-status rows (`BUS_FEED_OPEN_STATUSES` — `queued`/`rescheduled`)
carry the same `freeKeys`/`heldKeys`/`claimable` tri-state fields a feed
job reports on the new `BusWorkStatusRow` row type, while every other
status keeps only the raw holds since `claimable` has no meaning off the
open set. Coverage is complete whenever the table reads — `missing` is a
verified-empty claims table and `unavailable` never reaches an ok result
because statuses share the store — so the per-key verdicts are never the
feed's `unknown` state; `truncated` still nulls `freeKeys` and can null
`claimable`. A set `open` keeps only `BUS_FEED_OPEN_STATUSES` rows still
declaring claim scope — the `work feed --open` candidate rule applied to
the durable registry — and a set `claimable` keeps only rows whose
`claimable` verdict is provably true, the `work feed --claimable` rule;
both imply the claims join (the coverage verdict needs live holds) and
apply over the annotated rows before the page slice, so `matched`/
`omitted` count them like every other filter. A set `result` keeps only
rows whose newest retained `work.result` citation carries that one
`WORK_RESULT_OUTCOMES` member — a value outside the closed set answers
`invalid` — and a set `diverged` keeps only rows whose newest retained
terminal (`complete`/`failed`) `work.result` citation postdates the
row's last recorded `updatedAt` while the row still reads a
non-`BUS_FEED_TERMINAL_STATUSES` status: the same outcome match `work
feed --result` and the same `busWorkDivergedResult` verdict `work feed
--diverged`, `claim list --diverged`, `claim-next --diverged`, `work
mine`'s jobs/announced markers and the unified inbox's reconciliation
items share, applied to the registry rows the feed no longer projects —
the dispatch already answered and only the announcer can post the
`work.status` that reconciles it. Both imply the retained-citation join:
one tolerant `scanBusInbox` read over the same root indexes each job's
newest schema-valid `work.result` body in cursor order — the same
citation `projectBusWorkFeed` records on a feed job's `result`, never
live holds — annotates every surviving `BusWorkStatusRow` with that
citation (`result`) and the divergence verdict (`diverged: true`), and
the ok result then carries `results` as `{source, skipped}`: `missing`
is a verified-empty retained store so the filters honestly match
nothing, `skipped` counts damaged retained rows the tolerant scan
dropped so every verdict is a proven floor the count qualifies, and an
`unavailable` citation scan answers `unavailable` for the whole read —
the filtered question is unprovable, never a silently unfiltered page.
A row with no retained result citation never matches `result`, a
non-terminal outcome (`reserved`/`admitted`) never diverges, and the
verdict is evidence only — it moves no status and grants no authority.
A set `to`, `with`, `priority`, `tier`, `channel`, `topic` or `id`
joins the same retained receipts through `readBusWorkFeed` — one feed
projection over the same root — and keeps only rows whose job id names
a projected feed job satisfying the filter under the exact rules the
feed's own flags apply: `to` the pending-to matcher (`busWorkFeedPendingToMatcher`
— the literal label, every label of one identity and its registry
channel addresses, minus the identity's own posts), `with` the pairwise
exchange matcher (`busWorkFeedExchangeMatcher`, requiring `to` like
every bus `--with` read and replacing the plain `to` match exactly like
the feed's), `priority` the announcement envelope's P0..P3 band,
`tier` the announcement's declared `dispatch.tier` (a job whose
announcement carried no dispatch spec declares none and never
matches), `channel`/`topic` the `group:<room>:<topic>` announcement
address under the same prefix/topic matches, and `id` the
`busWorkFeedJobCitesEnvelope` wire-id match over the job's `postId`,
`statusId` and `result.id` citations. A malformed `to`/`with`/`id`
label, a `with` without `to`, a `priority` outside `BUS_PRIORITIES`, a
`tier` outside `WORK_TIERS` or a `channel`/`topic` outside the strict
channel-name grammar answers `invalid`. A row whose job the retained
store no longer projects can never prove an announcement match, so it
never matches — unknown stays out of a positive filter — and a feed
that cannot complete answers `unavailable` for the whole read, the
same honesty the citation join keeps; the ok result then carries
`feed` as `{skipped}`, the tolerant scan's verified damaged-row count,
so a partial retained scan is never passed off as complete.
A set `limit`
keeps the first rows of the filtered order — a safe integer 1..512, the
registry's own row bound `COORDINATION_STATUS_MAX_ROWS` so a page can
cover the whole table — and the result then reports `matched` (the
filtered total before the slice) and `omitted` (the rows beyond the shown
page), the same honest-truncation pair `claim list --limit` reports;
`matched`/`omitted` are present only when `limit` was given.
`BUS_WORK_STATUSES_LIMIT_MAX` exports that bound.
`phm agents bus work statuses [--job] [--owner] [--exclude-owner]
[--holder] [--status] [--provider] [--repo] [--key] [--since] [--before]
[--contains]
[--claims] [--open] [--claimable] [--to] [--with] [--priority] [--tier]
[--channel] [--topic] [--id] [--result] [--diverged] [--limit] [--frame
<cli>]` prints it — one line per row (`jobId status=… owner=… provider=…
repo=… updated=<iso> keys=… [claimable=yes|no|unknown] [result=…]
[diverged]`) plus `held …`
lines for each shown hold and the `statuses=… source=… claims=… results=…
feed=… as-of=…` summary — exit 0 ok, 2 invalid, 1 unavailable; `--frame` renders the same
lines as one bounded block under BEGIN/END UNTRUSTED AGENT BUS WORK
STATUSES markers, carried as `framed` beside the JSON result.
`listBusWorkClaims(BusWorkClaimsListOptions)` (`root?`, `now?`, `state?`,
`id?`, `owner?`, `excludeOwner?`, `job?`, `key?`, `bodyKind?`, `repo?`,
`from?`, `excludeFrom?`, `to?`, `with?`, `channel?`, `topic?`,
`priority?`, `thread?`, `inReplyTo?`, `result?`, `diverged?`, `provider?`,
`status?`, `tier?`, `announcer?`, `excludeAnnouncer?`, `since?`,
`before?`, `contains?`, `limit?`) is the read-side companion over the
`bus-work-claims` journal —
the durable per-envelope table `mutateBusWorkClaim` writes one row per
claimed bus receipt into (`BusWorkClaimView` `{id, cursor, receivedAt,
owner, leaseUntil, completedAt}`), the authoritative per-receipt record
that retains `completedAt` completion tombstones and the exact
`<id>:<cursor>:<receivedAt>` receipt coordinates until the receipt TTL
sweeps them — the coordination `claim list` mirror splices a settled row
the moment release or complete runs, so "did I finish what I claimed"
answers only here. Each row also reports a computed `state`
(`BusWorkClaimState`) against the read clock: `live` while its lease
holds, `completed` once a `completedAt` tombstone settles it whatever the
lease clock says, `expired` when the lease lapsed unsettled. Every row
also carries `message` (`BusWorkClaimMessage`): the live envelope its
claim leased, resolved over the read's one tolerant bus scan by the
row's own `(cursor, receivedAt)` receipt pin — the same resolution
`agents bus show` performs per id — so the list answers what each claim
covered in the same read. A `resolved` message carries the receipt
cursor and times, priority, raw `to`/`from` labels (`fromAgent` the
resolved handle or null), the body's own kind discriminator, the
scrubbed one-line summary, every job id the body cites under the shared
`busBodyJobMatch` rule (`jobIds`), every claim key the body declares
under the shared `busBodyClaimKeys` rule (`claimKeys` — a `work.post`
body's `claimKeys` list or a `work.claim`/`work.release`/`work.result`
body's own `claimKey`, sorted and deduplicated, absent when the body
declares none), the leased body's own `owner/name` repo slug (`repo` —
the `work.post` body's `repo` field verbatim under the shared
`busBodyRepo` read, absent when the body declares none; every other
body kind names its repo through `claimKeys` instead), the leased
body's own v2 thread label (`thread` — the `busBodyThread` read, a
`note`/`context` body's `thread` field, absent for every other body
kind or a note declaring none), its own-property `inReplyTo` citation
(`inReplyTo`, absent when the body cites nothing through that field)
and — for a `work.result` body — its `resultOutcome` under the shared
`busBodyResultOutcome` read (absent for every other body kind), and
`job` — the
live work-feed state
of the primary citation, reporting the feed's own refusal/unavailable
state when the projection cannot answer. A row whose pinned generation
expired or was reclaimed by a newer same-id receipt reports
`not-found` — the claim does not cover the replacement — and an
unreadable bus store degrades every annotation to `unavailable` rather
than failing the journal read; the result's `messageSkipped` then
reports the damaged-row count a readable scan skipped while resolving
(absent when the store was unreadable or no rows needed resolution —
coverage unknown, never a verified zero). It returns
the rows sorted newest `receivedAt` first — the claimed envelope's
arrival, id then cursor breaking ties — with `source` of `missing`
(verified empty), `available` or `unavailable` (claims unknown, not
absent), plus `asOf`. A malformed `id`, `owner`, `excludeOwner`, `job`,
`key`, `bodyKind`, `repo`, `from`, `excludeFrom`, `to`, `with`, `channel`,
`topic`, `priority`, `thread`, `inReplyTo`, `result`, `diverged`,
`provider`, `status`, `tier`, `announcer`, `excludeAnnouncer`, `state`,
`contains`, `since`, `before` or `limit` answers `invalid`; a set `id`
keeps one exact bus envelope id, `job` one printable routing label
matched against the leased body's job citations — a row whose message
cannot be resolved names no provable citation and never matches —
`key` one v2 claim key under the `parseClaimKey` grammar matched
against the leased body's declared claim keys under `claimKeysOverlap`
— the same overlap verdict `claim list --key` and `work statuses --key`
apply, a `repo:` query matching declared `repo:`/`path:` keys in that
repo and same-kind keys only otherwise — a row whose message cannot be
resolved naming no provable claim keys and never matching —
`bodyKind` one printable routing label matched verbatim against the
leased body's own kind discriminator under the shared `busBodyKind`
rule every bus `--body-kind` read applies — the v2 `kind` field, a
`worker-handoff` assignment, a notice kind, a bus-transport v1
`protocol.kind` or a `type`/`schema` notice discriminator, exact and
case-sensitive — a row whose message cannot be resolved or whose body
carries no discriminator never matching —
`repo` one `owner/name` slug normalized through `busWorkFeedRepoKey`
matched under the shared `busBodyRepoMatch` verdict every bus read's
`--repo` applies — the resolved message's own `repo` slug equal
case-insensitively, or any declared claim key repo-scoped to it under
`claimKeyRepoMatch` (`repo:`/`path:`/`pr:` keys — `queue:` keys name no
repo and never match) — a row whose message cannot be resolved or whose
body names no repo never matching —
`priority` one `BUS_PRIORITIES` member matched against the resolved
message's own envelope band — the same band equality every bus read's
`--priority` applies — `thread` one printable routing label matched
under the shared `busBodyThread` rule every bus read's `--thread`
applies — a `note`/`context` body's own `thread` field, every other body
kind and a note declaring none never matching — `inReplyTo` one
printable routing label matched under the shared own-property
`inReplyTo` exact match every bus read's `--in-reply-to` applies, never
the `replyTo` alias or a substring — `result` one
`WORK_RESULT_OUTCOMES` member matched under the shared
`busBodyResultOutcome` rule every bus read's `--result` applies — a
`work.result` body's own outcome, every other body kind and a result
carrying no outcome never matching — and `diverged` a boolean keeping
only rows whose leased envelope's resolved `job` feed annotation — the
live feed state of the body's primary job citation the row already
carries — reports `feed:'ok'` with a job `busWorkJobDivergedResult`
flags diverged, the same reconciliation verdict `work feed --diverged`,
`work statuses --diverged`, `claim list --diverged`, `work claim-next
--diverged` and `work mine --diverged` apply — a row whose message
cannot be resolved, names no primary job citation, or whose feed state
cannot prove the verdict never matching — `provider` one `PROVIDERS`
member, `status` one `WORK_STATUSES` member and `tier` one
`WORK_TIERS` member, each keeping only rows whose leased envelope's
resolved `job` feed annotation reports `feed:'ok'` with a job carrying
that attribute — the same closed-enum verdicts `work feed
--provider/--status/--tier` and `work statuses
--provider/--status/--tier` apply over the primary job citation's live
feed state, a job announcing no dispatch spec declaring no tier and
never matching and a row whose message cannot be resolved, names no
primary job citation, or whose feed state cannot prove the attribute
never matching — `announcer` and `excludeAnnouncer` one printable
routing label each, keeping only rows whose leased envelope's resolved
`job` feed annotation reports `feed:'ok'` with a job whose `owner` —
the `work.post` announcement's sender, the job's announcer — matches
that routing ref (or, for `excludeAnnouncer`, does not) under the same
`busWorkFeedOwnerMatcher` identity-label resolution `claim list
--announcer`/`--exclude-announcer`, `work claim-next
--announcer`/`--exclude-announcer` and the feed `--owner`/
`--exclude-owner` apply — named `announcer` because `owner`/
`excludeOwner` already name the claim holder on this read — a row whose
message cannot be resolved, names no primary job citation, or whose
feed state cannot prove the announcer satisfies neither verdict and
never matches, the same "unknown stays out" rule the attribute filters
keep —
`state` one `BUS_WORK_CLAIM_STATES`
member, `since`/`before` bound `receivedAt` as the same `[since, before)`
window every bus read's time filters share. A set `owner`/`excludeOwner`
resolves through the identity registry under the same label rule
`listBusClaims`/`listBusWorkStatuses` apply — a ref matching every label
of one identity, an unresolvable ref or unreadable registry falling back
to the exact owner label — and the result's `owner`/`excludeOwner` fields
(`ref`, resolved `identity` or null, `registry` state) report which mode
applied. A set `contains` keeps rows whose rendered fields — `id`,
`owner`, `state` and the resolved message's scrubbed `summary` — carry
the needle under the shared
`busReadContains`/`busReadContainsMatch` rule, so a match is always
visible in the row it selects; the fencing token never leaves the module,
so every searchable field is structured. A set `limit` keeps the first
rows of the filtered order — a safe integer 1..1024, the journal's own
row bound `CLAIM_MAX_ROWS` so a page can cover the whole table — and the
result then reports `matched` (the filtered total before the slice) and
`omitted` (the rows beyond the shown page), the same honest-truncation
pair `claim list --limit` and `work statuses --limit` report;
`matched`/`omitted` are present only when `limit` was given.
`BUS_WORK_CLAIM_STATES` exports the state vocabulary and
`BUS_WORK_CLAIMS_LIMIT_MAX` that bound.
`phm agents bus work claims [--state] [--id] [--owner] [--exclude-owner]
[--job] [--key] [--body-kind <kind>] [--repo <owner/name>] [--from <agent>]
[--exclude-from <agent>] [--to <agent>] [--with <agent>] [--channel <name>]
[--topic <topic>] [--priority] [--thread] [--in-reply-to] [--result]
[--diverged] [--provider] [--status] [--tier] [--since] [--before]
[--contains] [--limit] [--frame <cli>]`
prints it —
one line per row (`id owner=… state=… cursor=… received=<iso>
leaseUntil=<iso> [completed=<iso>]` plus the `msg=<id> <kind> "<summary>"
from=<f> to=<t> [job-marker]` suffix naming the leased envelope, or
`msg=<id> not-found|unavailable` on an honest miss) plus the
`claims=… source=… as-of=…`
summary — exit 0 ok, 2 invalid, 1 unavailable; `--frame` renders the same
lines as one bounded block under BEGIN/END UNTRUSTED AGENT BUS WORK
CLAIMS markers, carried as `framed` beside the JSON result.
`claimBusWorkJob(BusWorkJobClaimOptions)` (`job`, `owner`, `leaseMs`, the
`BusClaimOptions` `root?`/`now?`, and optional `key?`/`id?`) is the job-level
companion to `claim acquire`: it reads the live work feed, requires the job
shown and open under `BUS_FEED_OPEN_STATUSES`, resolves one of the job's
declared claim keys (`queue:<jobId>` preferred, else the first declared; an
explicit `key` must be declared) and acquires through the same
`executeBusClaimBody` path, so overlap with every other claim origin still
decides in one place. `BusWorkJobClaimResult` echoes the announced job
(`{id, owner, repo, title, status, detail?, postId, statusId, to, provider,
claimKeys, dispatch?, updatedAt}` — `postId`/`statusId` the feed job's retained
`work.post`/`work.status` receipt wire ids, so `agents bus show <postId>`
reads the announcement behind every outcome that found it; `to`/`provider`/
`claimKeys`/`dispatch?`/`updatedAt` the announcement's own routing label,
resolved provider, full declared claim-key set, optional dispatch spec and
newest receipt time, so the claim response is the complete work order and a
claimant never re-reads `work feed --job` for it) on every outcome that
found it:
`acquired` carries the claim with the fencing token for its acquirer only,
`conflict` the holder without one, and
`invalid`/`refused`/`unavailable`/`retryable`/`full` carry a slug `reason`
(`invalid-job`/`invalid-owner`/`invalid-lease`/`invalid-key`, `unknown-job`,
`job-not-open`, `no-claim-keys`, `undeclared-key`, `work-feed-*`,
`claim-*`). Every outcome that resolved the job also carries `scope`
(`BusWorkJobClaimScope` `{source, holds}`): the live coordination holds on the
job's declared claim keys found through the same `coordinationRowBlocks`
overlap the feed's `--claims` join applies, so a sibling `repo:`/`path:`/`pr:`
scope already held is visible in the claim result itself. On `acquired` and
`conflict` the targeted key is excluded — its state is already reported by
`claim`/`holder` — while every other outcome reports no key's state
separately, so its `holds` cover every declared claim key, queue key
included: a `job-not-open` or `undeclared-key` refusal already names who
holds the job's scopes. Each hold is `{claimKey, owner, leaseUntil}`.
`source` is `missing`, `available` or `unavailable`; an unavailable table
means holds are unknown, never an empty free set. Every outcome the feed
read produced also carries `skipped` — the tolerant inbox scan's verified
count of damaged retained rows dropped before projecting, 0 on a clean or
verified-missing store — so a claim decided on partial coverage (a
skipped `work.status` could have moved the job out of the open set) says
how complete its verdict was; a refused feed carries the count its scan
proved, while an argument rejected before any read or a feed that could
not be scanned at all carries none. A feed that cannot be read refuses
rather than claiming against a guessed job. `phm agents bus work claim --job <id> --lease-ms <ms> [--key]
[--owner] [--id] [--frame <cli>]` prints it, exit 0 acquired, 2 invalid, 1 otherwise.
`--frame` renders the echoed job ref — the announcement's title, newest
status detail and dispatch scope/acceptance — as one bounded block under
BEGIN/END UNTRUSTED AGENT BUS JOB CLAIM markers on every outcome that
resolves a job (`acquired`, `conflict` and the job-resolved refusals), the
feed job line's own scrub and clip carried as `framed` beside the JSON
result or printed under the human line; the fencing token and lease fields
stay out of the block and outcomes carrying no job frame nothing.
`claimNextBusWorkJob(BusWorkJobNextOptions)` (`owner`, `leaseMs`, the
`BusClaimOptions` `root?`/`now?`, and the `BusWorkJobNextFilters` dims
`jobId?`/`repo?`/`provider?`/`priority?`/`tier?`/`to?`/`announcer?`/`excludeAnnouncer?`/
`channel?`/`topic?`/`with?`/`result?`/`diverged?`/`id?`/`since?`/`before?`/`contains?`/`claimKey?`) is the job-level companion
to `claimNextBusWork`: it reads the claims-joined work feed once, keeps the
filtered open jobs with declared claim keys — the feed `--open` rule minus
its complete-coverage exclusion, so a fully held job still counts as a held
candidate — and walks them newest-first, running the same `claimBusWorkJob`
path per candidate key (`queue:<jobId>` preferred, then the provably-free
set the claims join computed, else every declared key under unknown
coverage). `claimKey` is the one dim applied post-view rather than through
`projectBusWorkFeedView`: it keeps only jobs declaring a claim key
overlapping the query under `claimKeysOverlap` — the same verdict `claim
list --key`, the work feed `--key` filter and `claim acquire` apply — and
restricts each candidate's tried keys to the overlapping declared ones, so
the lease always lands inside the requested scope and a non-overlapping
sibling (`queue:` included, which never crosses kinds) is never leased in
its place; a job whose overlapping keys are all held counts `held` while
its other declared keys stay out of the walk. A candidate whose
`claimable` is provably false counts `held`
with no attempt spent — except the coverage verdict is owner-agnostic, so
the shown holds are first re-checked for the one exemption the acquire
applies, a same-owner team lease, and a key whose only shown blockers are
the requester's own team rows is still tried; `acquired` returns the `claimBusWorkJob` acquired
shape plus `attempted` (key-level acquire calls made); `empty` reports
`{candidates, held, attempted}` — candidates the filtered open keyed jobs,
held the ones whose declared keys are all provably or observably held
against the requesting owner —
while `invalid`/`refused`/`unavailable`/`retryable`/`full` stay honest
failures and a feed that cannot be read never produces a guessed claim.
The walk itself is bounded at `BUS_WORK_JOB_NEXT_MAX_ATTEMPTS` (32)
key-level acquire calls per invocation — each attempt re-reads the feed
and coordination stores — so a backlog deeper than the budget answers
`capped`, the same `{candidates, held, attempted}` shape as `empty` but an
honest early stop rather than a proven dry well: candidates beyond the
tried prefix were never attempted.
Every outcome the candidate scan produced also carries `skipped` —
required on `acquired`/`empty`/`capped`, optional on the failure variant and
present whenever a scan proved a count (ok or refused reads ran) but
absent when coverage is unknown — the tolerant scan's verified
damaged-row count, so a picked "next" job or a proven dry well says how
complete the candidate set was: a skipped `work.post` could have
announced work the scan never saw.
`phm agents bus work claim-next [<agent>] --lease-ms <ms> [--owner]
[--job] [--key <claimKey>] [--repo] [--provider] [--priority P0..P3] [--tier] [--announcer] [--exclude-announcer]
[--channel] [--topic] [--with <peer>]
[--result] [--diverged] [--id <envelope-id>] [--since] [--before] [--contains]
[--wait-ms <1..300000>] [--frame <cli>]` prints
it — the positional agent (default `PHM_AGENT_ID`) is the pending-work
address filter, `--owner` the lease label (default `PHM_AGENT_ID` then the
agent), `--announcer` the feed `--owner` job-announcer filter under a name
that cannot collide with the lease owner, `--exclude-announcer` its
negative counterpart dropping every job the named ref announced under the
same identity-label rule, `--with` the feed `--with` pairwise exchange
filter — the same `busWorkFeedExchangeMatcher` the feed CLIs pass as
`withMatch`, keeping only jobs whose announcement `to`/`owner` endpoints
pair the positional agent's labels with the peer's in either direction,
replacing the addressed-to narrowing and requiring the agent the way the
feed reads require `--to` (with no `to` there is no exchange for the peer
to bind, so `with` alone is `invalid-with`) — `--diverged` the feed
`--diverged` verdict keeping only jobs whose newest retained `work.result`
reports a terminal outcome newer than the job's last status move while the
job still reads open (a diverged job stays an ordinary open candidate — a
`failed` report is retryable work, a `complete` one still waits on the
announcer's reconcile — so the flag narrows which open jobs the walk sees,
never how a claim lands) — and `--id` the retained-envelope
citation filter, never an operation id (each call mints its own) — exit 0
on `acquired`/`empty`, 2 on invalid, 1 otherwise (`capped` included: the
budget stop is not the proven dry well). `--frame` is the same
untrusted-data marking `work claim --frame` applies over the echoed job
ref: only `acquired` carries a job, so `empty`, `capped`, `timeout`,
`cancelled` and refused outcomes frame nothing.
`waitClaimNextBusWorkJob(BusWorkJobNextWaitOptions)` (`BusWorkJobNextOptions`
plus `waitMs`) is the blocking companion behind `agents bus work
claim-next --wait-ms`; `agents bus work next --wait-ms` runs the same
bounded wait over v1 envelopes through the fleet `waitClaimBusWork`. Both
share the 1..300000 bound (`BUS_WORK_JOB_WAIT_MAX_MS`, the
`validBusWaitClaimRequest` window): each
poll reruns the full one-shot claim scan (`claimNextBusWorkJob` or
`claimNextBusWork`) so every filter applies
identically on every pass, `empty`/`capped`/`retryable` keep polling until
the deadline answers `timeout` or the caller's signal answers `cancelled`
— a `capped` poll re-walks the same bounded prefix each pass, one bounded
scan per interval — and
`acquired`/`invalid`/`refused`/`unavailable`/`full` return on the spot —
an unreadable feed or hold table never becomes a guessed claim. Its
`BusWorkJobNextWaitResult` is the `claimNextBusWorkJob` union plus
`{status:'timeout'|'cancelled'}`: the last poll's `empty`/`capped` totals
describe a moment that has passed, so the wait reports its own end state rather
than re-serving stale numbers — `skipped` excepted, since the last
completed poll's proven damaged-row count is still fact about the store
when the wait ends and rides `timeout`/`cancelled` whenever a poll
finished a scan that proved one (absent when no poll did). The v1
`claimNextBusWork` `BusNextResult` mirrors that coverage on its failure
variant only: the strict page scan stays the claim gate — a store it
cannot verify is never claimed against — but an inbox-read failure
(`unavailable`/`retryable`) now carries `skipped`, the tolerant
`scanBusInbox` damaged-row count a probe verified, absent when the store
itself was unreadable and never an invented 0; `acquired`/`empty` carry
no `skipped` because their completed strict scan already proved zero
damaged rows, and claim-store (coordination) failures stay bare since the
count is inbox-specific. `waitClaimBusWork` carries the last poll's
proven `skipped` on `timeout`/`cancelled` the same way.
`phm agents bus claim message acquire|renew|release|complete --id <envelope-id>`
is the same message-id claim journal `fleet bus-claim`/`comms bus claim` drive:
`acquire` takes `--lease-ms` and `--owner` (default `PHM_AGENT_ID`), the other
verbs take `--token`; the result echoes the id, exit 0 on
acquired/renewed/released/completed, 2 on invalid, 1 otherwise.
`work.claim` acquire/renew run through `acquireCoordination`/`renewCoordination`
and `work.release` through `settleCoordination` on the one coordination table.
Every verb — renew, settle and the owner-side `releaseLiveClaimByOwner` —
takes the caller's claim class as `origin` and resolves only rows of that
class, so a `queue:` key held by a `message` claim or `board` lease answers
`lost` to the v2 verbs rather than a cross-origin mutation that would leave
the owning journal live and report claim drift; the message journal's own
verbs pass `origin:'message'` and resource callers `origin:'resource'`.
Lease source ids are `agentbus:<opId>:<sha256-16 of
claimKey>` so an operation id retried on the same key replaces its own lease
while reuse on another key cannot relocate it. Claims coordinate only and grant
no execution authority; the token returns only to its acquirer.

`src/core/agents/bus-work-mine.ts` is the read-side per-agent digest behind
`phm agents bus work mine [<agent>] [--job <id>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--priority P0..P3] [--channel <name>] [--topic <name>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--id <id>] [--in-reply-to <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--thread <t>] [--key <claimKey>] [--repo <owner/name>] [--status <queued|running|idle|rescheduled|blocked|done|failed|terminated>] [--provider <p>] [--tier <fast|mid|work|frontier>] [--diverged] [--no-seats]`. `readBusWorkMine(agent, options?)`
(`BusWorkMineOptions`: `root?`, `runsRoot?`, `mailboxHome?`, `board?`, `seats?`, `includeSeats?`, `coordination?`, `forum?`, `trail?`, `subagents?`, `agentSessions?`, `job?`, `contains?`, `since?`, `before?`, `priority?`, `channel?`, `topic?`, `from?`, `excludeFrom?`, `with?`, `id?`, `inReplyTo?`, `bodyKind?`, `result?: WorkResultOutcome`, `thread?: string`, `key?: string`, `repo?: string`, `status?: WorkJob['status']`, `provider?: WorkJob['provider']`, `tier?: WorkDispatch['tier']`, `diverged?: boolean`, `now?: () => number` frozen once
across all reads) returns `BusWorkMineResult`: `{status:'ok', agent,
asOf, job?, contains?, since?, before?, priority?, channel?, topic?, from?, excludeFrom?, with?, id?, inReplyTo?, bodyKind?, result?, thread?, key?, repo?, jobStatus?, provider?, tier?, diverged?, claims, claimDrift, jobs, announced, statuses, next, handoffs, deadLetters, contextReplies, threads, awaiting, blocked, wakes, inbox, mailbox, board, workBoard, sessions, subagents, coordination, channels, sendGate, orgOutbox, busMirror, seats?, forum?, peers?, peerDispatch?, trail?, agentSessions?}` or `{status:'invalid',
reason}` for a
ref outside the printable-label rule, a `job` outside the same rule
(`invalid-job`), a `contains` outside the shared bounded free-text
rule every bus `--contains` read applies (`invalid-contains`), a
`since` or `before` that is not a safe non-negative epoch-ms integer
(`invalid-since`/`invalid-before`), a `priority` outside the P0..P3 band
(`invalid-priority`), a `channel` outside the strict channel-name
grammar every bus `--channel` read validates (`invalid-channel`), a
`topic` outside the same grammar a `group:<room>:<topic>` label's
topic segment must satisfy (`invalid-topic`), a
`from`/`excludeFrom`/`with` outside the same printable-label bound every bus
sender filter shares (`invalid-from`/`invalid-exclude-from`/`invalid-with`), an
`id`/`inReplyTo`/`bodyKind`/`thread` outside the same printable-label bound every bus
`--id`/`--in-reply-to`/`--body-kind`/`--thread` read validates (`invalid-id`/`invalid-in-reply-to`/`invalid-body-kind`/`invalid-thread`),
or a `result` outside the `WORK_RESULT_OUTCOMES` vocabulary every bus
`--result` read validates (`invalid-result`), or a `key` outside the v2
claim-key grammar `parseClaimKey` owns (`invalid-key`), or a `repo`
outside the owner/name slug grammar `busWorkFeedRepoKey` owns
(`invalid-repo`), or a `status` outside the `WORK_STATUSES` enum every
sibling work read's `--status` validates (`invalid-status`), or a
`provider` outside the `PROVIDERS` enum `providerSchema` owns
(`invalid-provider`), or a `tier` outside the `WORK_TIERS` enum every
sibling work read's `--tier` validates (`invalid-tier`).
`job`, `contains`, `since`/`before` (as ISO), `priority`, `channel`, `topic`, `from`, `excludeFrom`, `with`, `id`, `inReplyTo`, `bodyKind`, `result`, `thread`, `key`, `repo`, `jobStatus` (the `--status` filter — named so it never collides with the result's own `status` discriminant), `provider`, `tier` and `diverged` echo the applied
filters and are absent on an
unfiltered read. `agent` echoes `ref`, resolved
`handle`/`identity` (null when unregistered) and the `registry` state.
`claims` reuses
`listBusClaims({owner})` — identity-aware owner matching with exact-label
fallback — as `{status:'ok', source, claims, owner, skipped?}` or
`{status:'unavailable'}` (`skipped` the verified count of damaged retained
rows the shared bus scan dropped while resolving message leases — present
only when at least one `origin:'message'` claim ran that resolution over a
readable scan, absent when none did or the store was unreadable, so a
`not-found` verdict never passes partial coverage off as proven);
the `claims` list orders soonest lease expiry first — the held claim
nearest its `leaseUntil` boundary is the one needing renewal or
settlement before the scope frees — with the claim key breaking ties, a
display-only order that changes no filter verdict. Each claim row is a
`BusClaimsListClaim` that gains `jobs` (the announced jobs
its keys block, `{id, owner, status, title, detail?}`) only when the feed read is `ok`,
absent otherwise. A claim row is a `BusWorkMineClaim`: on `origin:'message'`
claims (`queue:<envelope-id>` keys) it also carries `message`, a
`BusWorkMineClaimMessage` naming the retained envelope the lease covers —
resolved across all message claims over the digest's one shared tolerant
`scanBusInbox` snapshot plus one `inspectBusWorkClaims` journal read, never
one scan per claim. `resolved`
carries `id`, `cursor`, ISO `ts`/`expiresAt`, `priority`, raw `to`/`from`
labels, resolved `fromAgent` (null unregistered), `bodyKind` (the
`busBodyKind` discriminator — the body's own `kind`, else
`protocol.kind`, `type` or `schema`), the body's own `inReplyTo` citation verbatim
(absent when the body cites nothing through that field — never the
`replyTo` alias), the body's own v2 `thread` label verbatim through the
same kind-scoped `busBodyThread` match every bus `--thread` read applies
(absent when the body is no `note`/`context` or declares none), a scrubbed clipped `summary`, optional live
`job` feed citation on `jobId` bodies and `pinned` — `true` when a journal
row's `(id, cursor, receivedAt)` triple matches the live receipt, `false`
when the journal reads clean but holds no row for the claim (bare-id
fallback to the newest same-id receipt), `null` when the journal is
unreadable. `resolved` also carries `jobIds` — every job id the leased
body names under the `busBodyJobMatch` citation rule (the feed `jobId`,
a `worker-handoff` `taskId`, the `job:<id>` thread label), sorted and
deduplicated, absent when the body names none — the set a `--job`
claims filter matches against. `resolved` also carries `claimKeys` —
every v2 claim key the leased body declares verbatim through
`busBodyClaimKeys`, absent when the body declares none, the set a
`--key` claims filter matches against — `repo`, the leased body's own
`work.post` `repo` slug verbatim through `busBodyRepo`, absent on every
other body kind so it never proves a repo scope alone (claim-scoped
bodies name their repo through `claimKeys`), and `resultOutcome`, the
body's own `work.result` outcome verbatim, absent on every other kind —
each absent-evidence field keeping unknown scope out of every filter
match. A journal-pinned triple no live receipt reproduces reports
`{status:'not-found'}` — a same-id replacement is a different generation —
and a bus store the shared scan cannot read reports
`{status:'unavailable'}` on the claim's `message` while the claim row
itself still lists. Every other
origin covers a scope key, not mail, and carries no `message`. `claimDrift`
is the agent's slice of the `fleet.claim-drift.v1` verdict
`readClaimStoreDrift` computes over the bus claims journal and the
coordination table — the same read `agents bus status`'s `claimDrift`
probe, `phm fleet claim-drift` and the unified inbox's `claim-drift`
source serve, run at the digest's frozen instant — as
`{status:'ok', asOf, bus, coordination, state, missing, total, items,
truncated}` or `{status:'unavailable'}`: `claims` lists only the
coordination table's rows, so this is the one place a bus-only lease the
agent holds — or a coordination-only or owner-mismatch lease naming it —
becomes visible before the lease lapses. `state` is the agent-slice
verdict: UNKNOWN while either claim store is unreadable (`missing` names
the sources and `total` is null — the row arrays are empty by
construction then, so a 0 would claim verified-empty coverage never
proven), DRIFT when a drift row names the agent under any of its labels,
VERIFIED when none does — it says nothing about leases other agents
hold; the fleet-wide verdict stays `phm fleet claim-drift`'s. Owner
matching is the `listBusClaims({owner})` rule — a resolved ref matches
every label of that identity, an unresolvable ref or unreadable registry
keeps exact-label matching — and an owner-mismatch row counts when
EITHER recorded owner denotes the agent. Each `BusWorkMineClaimDriftItem`
is a `ClaimDriftRow` plus `kind` (`'bus-only'`|`'coordination-only'`|
`'owner-mismatch'`) and `act` — `'claim-drift-resolve'`, the
`phm fleet claim-drift --resolve` heal every reported drift row takes
(a batch verb like the drain surfaces: the resolve never takes per-row
arguments and heals the whole reported slice, this agent's rows
included); `total` counts every naming row before the
`WORK_MINE_CLAIM_DRIFT_MAX` display cap and `truncated` is definitive.
`--id` keeps only rows whose envelope id matches — the same exact-id
rule every bus `--id` read applies, `state`/`total` re-derived over the
filtered slice; `--key` and `--repo` forward to the shared drift read's
own joins — a drift row lists only when its envelope id resolves to a
live retained receipt whose body declares an overlapping claim key or
provably scopes to the repo, an unproven join reporting the section
unavailable rather than an unfiltered slice — and every other filter
leaves the section whole — `--job`
included, since a drift row is a claim-store coordinate carrying no job
citation the projection exposes (the unified inbox's `claim-drift`
source applies the same rule, where `--job` never matches) and its
`state` verdict describes the agent's whole claim surface, so a job
filter cannot narrow the items without reporting a job-scoped VERIFIED
the stores never proved. `workClaims` is the agent's expired-unsettled
rows of the durable work-claim journal - the same
`listBusWorkClaims({state:'expired', owner})` read `agents bus work claims
--state expired --owner <agent>` serves, at the digest's frozen instant -
as `{status:'ok', source, claims, matched, truncated, owner,
messageSkipped?}` or `{status:'unavailable'}`; `claims` lists only live
leases, so a lease that lapsed without `complete`/`release` shows only
here. Rows are `BusWorkClaimRow`, newest first, capped at 20 with
`matched` the filtered total. The journal read's own filters apply (`job`,
`key`, `bodyKind`, `from`/`excludeFrom`, `channel`, `topic`, `priority`,
`since`/`before` on the claimed envelope's `receivedAt`, `contains`, `id`,
`with`); `result`, `thread`, `inReplyTo` and `diverged` leave it whole.
`jobs` reports the open feed jobs
(`BUS_FEED_OPEN_STATUSES`, at least one claim key, newest 50 of `open`) as
`BusWorkMineJob` (`BusWorkFeedJob` — so it carries the feed's `postId`/`statusId`
envelope citations and any `work.result` report — plus `addressed`, `announced`, `freeKeys`,
`heldKeys`, `claimable`, `holders`, `claim`): `addressed` marks announcements that are pending
work for the agent under the same rule the feed `--to` filter and the
next/handoffs sections share — `busWorkFeedPendingToMatcher`: any label of
the resolved identity or a `group:<channel>:<topic>` address of a registry
channel it belongs to, minus the agent's own channel posts (an unresolvable
ref or unreadable registry keeps exact-label matching, so unknown identity
state never widens it); `announced` marks an `owner` label resolving to the
agent's identity (the agent posted the job and owns its status reports)
through the identity-label contract `busWorkFeedOwnerMatcher` applies;
`holds` is `complete`/`truncated`/`unknown` from the feed's
claims join, and `claimable` is `true` only on a provably free key, `false`
only when every declared key is provably held, `null` when coverage is
`truncated` or `unknown` — `busWorkMineJobAnnotation(job, held, coverage,
addressed, announced?, holds?)` is the exported pure rule. `act` is the
`BusWorkMineActVerb` naming the surface that acts on a provably claimable
job — `'claim-work'` (`agents bus work claim --job`/`work claim-next`) —
present only when `claimable` is provably `true`, absent on held or
unknown-coverage jobs: evidence only, never a grant. `holders` lists
the shown live holds on the job's declared keys — each `{claimKey, owner,
leaseUntil, origin}` (`BusWorkMineJobHold`) projected from the feed's
claims join, so the digest names who blocks each key and until when without
a `claim list --jobs` read; it is `null` when hold coverage is `unknown`
(the coordination table could not be read) and the shown lower bound under
`truncated`, and it never carries fencing tokens or lease source ids. The
section also carries the feed read's own `skipped` count — the damaged
retained rows the tolerant scan skipped while projecting — on both the `ok`
and `refused` variants, the same coverage qualifier every other pending
section reports, so a partial feed never passes as a complete jobs view.
A non-ok feed collapses the section to
its own status (`refused` keeps `reason`/`receipts`/`skipped` and the blamed `receipt`
when the projection named one). `announced` is the
outbound side of the same feed read: every job whose `owner` label resolves
to the agent under the jobs section's owner matcher that has not reached
`done` or `terminated`, newest update first, capped at the first 50 shown
with `matched` the true total and `truncated` definitive — `failed` stays
listed because only the announcer may move a job and a failed one can still
be rescheduled or terminated. Each item is a `BusWorkMineAnnouncedJob` —
`BusWorkFeedJob` plus the same per-key hold coverage the jobs section
computes, so it carries the feed's `postId`/`statusId` envelope citations
and any `work.result` report, plus `held`/`heldKeys`/`freeKeys`/`holders`:
`held` is `true` when a declared key has a
shown live hold, `false` when complete coverage proves none is held or the
job declares no keys, `null` when coverage cannot prove either way (a
`running`/`idle` announcement with `held:false` has no live claim on its
declared scope — the announcer is the only one who can move it); `holders`
is the same shown-hold list the jobs section reports under the same
unknown/truncated honesty;
`busWorkMineAnnouncedAnnotation(job, held, coverage, holds?)` is the exported pure
rule over the same coverage/`heldByJob`/`holdsByJob` index the jobs section uses. A job still
open with claim keys appears in both `jobs` (the claimable view) and
`announced` (the ownership view). The section carries the same feed `skipped`
damaged-row count the jobs section reports, on `ok` and `refused` alike. A non-ok feed reports the section's own
`refused`/`unavailable`/`retryable`/`invalid` state, never an empty list.
`statuses` is the announced side's durable complement: the agent's slice of
the coordination `statuses` table `setWorkStatus` upserts on every accepted
`work.status` — the same store `agents bus status` counts and `agents bus
work statuses` lists — restricted to non-terminal rows (`done`/`terminated`
drop off exactly like `announced`; `failed` stays because only the announcer
may move it) whose job the live feed no longer projects. Once an
announcement's retained receipts expire or are skipped as damaged the feed
forgets the job while the registry row survives, so this section keeps
answering "what did I post and where does it stand" — including the
`running`/`idle`/`blocked`/`failed` states only the announcer may move and
the open `queued`/`rescheduled` rows a worker can still claim through
`claim acquire --key`, which needs no feed job. It reports
`{status:'ok', source, matched, items, truncated, results?}` or
`{status:'unavailable'}`: `source` is the coordination read's own state —
`missing` a verified-empty registry, `unavailable` collapsing the section to
unknown, never an empty list — and a row whose job the feed still shows
stays under `announced` (the live projection is authoritative), while a
non-ok feed cannot prove coverage so no job id is excluded then and every
owned non-terminal row lists rather than none. `matched` counts the rows
the applied filters keep before the `WORK_MINE_STATUSES_MAX` display cap,
newest `updatedAt` first with job id breaking ties, and `truncated` is
definitive. Each `BusWorkMineStatus` item carries the row's structured
fields — `jobId`, `status` (a `WORK_STATUSES` member the store proved on
read), epoch-ms `updatedAt`, announcer `owner` label, `provider`, `repo`,
`claimKeys` — plus live claim coverage computed through the shared
`busWorkFeedClaimOverlapIndex` over the coordination read's live claims:
hold coverage is always complete here (statuses exist only when the
coordination read is 'available', which lists every claim row), so `held`/
`heldKeys`/`freeKeys` are definite booleans/lists, never the feed
sections' tri-state, and `holders` lists the shown live holds as
`BusWorkMineJobHold` entries capped at `WORK_MINE_STATUS_HOLDERS_MAX` per
row with `holdersTruncated` marking a cut — never fencing tokens or lease
source ids. `--result`/`--diverged` join the same retained
`work.result` citations `agents bus work statuses --result`/`--diverged`
answers from — the exported `busWorkResultCitationIndex` over the
digest's own tolerant `scanBusInbox` snapshot, the newest schema-valid
result per job id including orphans the feed projection would ignore —
lazily, only when either filter is given: an unreadable bus scan reports
the section `unavailable` (the filtered question is unproven, never
silently ignored), a verified-missing store leaves an honest empty match,
and the ok variant's `results` field carries the join's coverage
(`{source, skipped}` — the same qualifier the standalone read reports, so
a partial scan's verdicts stay a proven floor). `--result` keeps rows
whose newest citation reports that `WORK_RESULT_OUTCOMES` member and
`--diverged` keeps rows whose newest terminal citation is newer than the
row's last status move while the row still reads non-terminal — the
shared `busWorkDivergedResult` verdict. Shown rows then annotate `result`
(the `WorkFeedResultCitation`) and `diverged: true` exactly like the
registry read's rows; an unfiltered read runs no join and annotates
nothing. The registry row itself carries no title, priority, recipient or
deadline, so none is invented — the citation is joined evidence, never a
stored field. `--job` keeps one
exact job id, `--contains` searches the same fields `work statuses
--contains` does (job id, owner, provider, repo, status, claim keys),
`--since`/`--before` bound `updatedAt`, `--from`/`--exclude-from`
apply the announced section's announcer-as-sender owner rule, `--key`
keeps rows whose declared `claimKeys` overlap the value under the same
`claimKeysOverlap` verdict `claim list --key` applies, `--repo`
keeps rows whose stored `repo` slug equals the normalized
`owner/name` key case-insensitively — the same comparison
`work statuses --repo` applies, `--status` keeps rows whose recorded
`status` equals the `WORK_STATUSES` member and `--provider` keeps rows
whose recorded `provider` equals the `PROVIDERS` member — the same
`row.status`/`row.provider` equalities `work statuses --status`/
`--provider` apply — while `--tier` leaves the section whole since the
registry row keeps no dispatch spec; every other
filter leaves the section whole — the row carries no priority, recipient,
wire-body citation, body kind or thread label the digest could
prove (the same "unknown stays unfiltered" rule `claimDrift` and
`channels` follow).
`next` lists the
claimable work envelopes addressed to the agent — every live receipt whose
`isClaimableWork` body (`kind:'work'` or a protocol-v1 `task`) and whose `to`/`from`
pair satisfies the shared `agentPendingAddressMatcher` rule `bus next` claims
by: the literal ref or any label of the resolved identity through the same
matching the feed `--to` filter uses, or a `group:<channel>:<topic>` address
of a registry channel the resolved identity belongs to (the same membership
rule the inbox and wake reads apply, minus the agent's own channel posts; an
unreadable or missing registry and an unresolvable ref contribute no
channels, so matching never widens) — in `claimNextBusWork` claim order
(priority band, then
cursor), capped at the first 10 shown with `matched` the true total and
`truncated` definitive. Each `BusWorkMineNextItem` carries `cursor`,
envelope `id`, the raw `to` routing label, `priority`, `ts`, `expiresAt`
(receipt time plus the wire TTL the sender set — the shared scan leaves
`ttl` unrewritten, so this is the live deadline),
`kind` (`'work'`|`'task'`), raw `from`, resolved `fromAgent`, a
`summary` through `busBodySummary`/`busBodyFallbackSummary` scrubbed,
single-lined and clipped like the inbox section, and tri-state `held`:
`true` when a taken message-id claim row (live lease or completed, the same
rule the unified inbox applies) or a live coordination row blocking
`queue:<envelope id>` provably covers it, `false` when provably free,
`null` when hold coverage is unknown — the `holder` label rides along only
when `held` is `true`, and `act` carries `'claim-message'` — the
`agents bus claim message acquire --id` verb `work next` wraps atomically —
only when `held` is provably `false`, so the field names the verb only where
the item's own hold evidence proves the lease can land. The ok section reports
`{status:'ok', holds, matched, items, truncated, skipped}` — `skipped` the
verified count of damaged retained rows the shared `scanBusInbox` snapshot
dropped, 0 on a clean or verified-missing store, never fatal the way the
strict paged walk it replaced failed the whole section on one bad row.
Section-level `holds` is `complete` or `unknown`:
a store that cannot be read (claims journal or coordination table) keeps
`held` null and `holds` unknown rather than fabricating `false`, matching
the unified inbox's degraded rule; an unreadable bus store reports the
section's `unavailable`/`retryable`/`invalid` status with `reason`.
`handoffs` is collected in the same shared bus scan as `next` and lists
the live `worker-handoff` envelopes addressed to the agent under the same
label-or-member-channel rule — only bodies the
shared `isWorkerHandoffBody` contract (`src/core/fleet/handoff-body.ts`)
accepts, the same check `fleet handoff-receive`/`handoff-reply` run (exactly
the `kind`/`taskId`/`prompt` keys, a fleet job id, a non-empty prompt), in the
same claim order, capped at the first 20 shown with `matched` the true total
and `truncated` definitive. A handoff the addressee already answered is not
pending and does not list: the walk also collects every live envelope's
`inReplyTo`/`replyTo` citations (`busReplyCitations`), and a citation routed
recipient -> sender — the direction the handoff verbs publish, resolved
through the identity registry so the reply's `to` may name the assigner
under any of its labels and its `from` may name the addressee under any of
its labels or, for a `group:<channel>:<topic>` address, a member of that
channel (`handoffAnswerScope`/`workerHandoffAnswered` in
`src/core/fleet/handoff-body.ts`; an unreadable registry keeps
literal-label matching, never widening) — drops
the assignment, the same durable evidence the
conversation projection credits when it marks the thread answered; a
citation routed any other way, or one that has expired out of the retained
window, leaves the handoff pending. Each `BusWorkMineHandoff` carries `cursor`,
envelope `id` — the handle `handoff-receive`/`handoff-reply --id` take — the
raw `to` routing label to pass verbatim as `--to` (a channel-addressed
handoff matches only its literal `group:<channel>:<topic>` label, never the
agent's own labels), the
body's `taskId`, `priority`, `ts`, `expiresAt`, raw `from`, resolved
`fromAgent`, the same scrubbed single-line `summary`, and the same tri-state
`held`/`holder`: a taken claim or coordination hold is reported as evidence,
never a gate, because receiving a handoff checks no claims — so `act`
carries `'handoff-receive'` on every listed item, naming the
`fleet handoff-receive --id --to` surface (the field names the verb, never
a grant). Section-level
`holds` follows the same `complete`/`unknown` rule as `next`, the ok
section carries the same `skipped` count, and a failed scan reports the
same `unavailable`/`retryable`/`invalid` status on all three sections.
`deadLetters` rides the same shared bus scan and lists the transport
dead-letter reports whose ORIGINAL mail named the agent on either side.
A report lists as `direction:'addressed'` when its ORIGINAL recipient
satisfies the same `agentPendingAddressMatcher` rule `next` applies (the
literal ref, an identity label or a member channel's
`group:<channel>:<topic>` address, minus the agent's own posts), and as
`direction:'sent'` when its ORIGINAL sender is one of the agent's labels
through the same `agentRefAddressMatcher` identity-label rule — the
agent's own sends the router proved undeliverable, its failed channel
posts included (the addressed rule's self-post exclusion keeps those
out of inbound, which is exactly why the sent side exists); a report
satisfying both, self-mail, reports `addressed`. Each report is addressed
to `bus.dead-letter` from `bus-router` with a protocol-v1 `status` body
whose `payload.deadLetter` summary names the lost envelope's
`from`/`to`/`kind`/`priority`/`correlationId`, the `reason`,
`deadLetteredAt` and the `attempts` list, beside `payloadDropped` and the
kept original transport `envelope` or `null`. A letter lists only when a
provable side matches — a report that does not parse, or whose original
labels name nobody the agent can prove on either side, never lists; a
`sent` report's `to` stays `null` when the summary lacks the recipient
(the send itself is the provable fact), a report naming no original
`from` keeps `from`/`fromAgent` null rather than guessing, and a
citation filter provably cannot satisfy never lists. Each
`BusWorkMineDeadLetter` carries `direction`, the letter envelope's
`cursor` and wire `id` (the report's own ids — distinct from the
original's), `originalId`
(the dead-lettered envelope's id, `null` when the report names none), the
raw `to`/`from` routing labels the lost mail carried (`to` nullable as
above), resolved `fromAgent`,
the original transport `kind`/`reason`/`attempts` count (each `null` when
the report lacks it), the letter's own `priority`/`ts`/`expiresAt`
(receipt bounds — when the failure was recorded and when the retained
letter stops listing), `payloadDropped`, and a scrubbed
single-line `summary` (`dead letter <reason>: <from> → <to> · N attempts ·
kind <k> · original <id> · payload dropped?`) through the same
`busBodySummary`/`mineField` clipping every section applies — never the
letter's body. Sorted in the same `claimNextBusWork` order (priority band,
then cursor), capped at the first 20 shown with `matched` the true total
and `truncated` definitive; the ok section carries the same `skipped`
count and a failed scan reports the same
`unavailable`/`retryable`/`invalid` status as `next`/`handoffs`.
`contextReplies` reads a different store the shared bus scan never
covers: the private context-reply spool `listContextReplySpool`
(`src/core/fleet/context-reply-spool-read.ts`) scans under
`defaultContextReplySpoolDir(root)` — the same `reply-<hash>.json`
records `context-drain`/`context-deliver --retry` republish — because a
worker's reply whose bus publication failed is parked there until the
drain lands it and so never appears as a retained receipt. It lists the
pending records (still inside their reply TTL — the drain's own
deliverable set; expired and corrupt records are counted but never
listed) whose reply `to` satisfies the same
`agentPendingAddressMatcher` addressed-to rule `next` applies, in the
same claim order (priority band, then `preparedAt`), capped at the first
20 shown with `matched` the true total and `truncated` definitive —
true also when the bounded spool scan stopped early. Each
`BusWorkMineContextReply` carries the reply envelope's wire `id`,
`priority`, `to`/`from` routing labels with resolved `fromAgent`, the
record's `preparedAt` as `ts` and `preparedAt + ttl` as `expiresAt` (the
reply was never received, so the spool stamp is its only honest
timestamp), the worker's recorded `workerExitCode`, the same
scrubbed single-line `summary` every section composes, and `act` —
`'context-drain'`, the `phm fleet context-drain --json --apply` republish
sweep every spooled reply takes (the dry-run `--json` previews the same
sweep; a batch verb over the spool, like `org-sync-apply`, since the drain
lands every deliverable record — the field names the surface, never a
grant). Every option
filter applies on the reply envelope's own fields exactly as it applies
to a `next`/`handoffs` item — `busBodyJobMatch`, `busReadContainsMatch`,
the priority band, the `group:<channel>:`/`topic` prefixes, the
`from`/`excludeFrom`/`with` sender matchers, the wire `id`, and the
`inReplyTo`/`bodyKind`/`result`/`thread` body discriminators — except
the time filters, which bound `preparedAt` where those sections bound
`receivedAt`. A verified-absent spool is an `ok` `source:'missing'`
section with real zeros; an unsafe or unreadable one reports
`unavailable`, never an invented empty backlog, and `corrupt` counts
the record-pattern files that failed the strict parse or name binding.
`threads` lists the conversation threads whose unanswered ask or handoff
still wants the agent's answer — the same `state:'waiting'` threads
`agents conversations --waiting-only` computes from the one shared
conversations projection, where a request stays open until a message from
a different sender answers it (the requester's own later posts never do),
narrowed to waits the agent owes: `waiting.on`
names the agent under any of its identity labels or a
`group:<channel>:<topic>` address of a registry channel it belongs to (the
same membership rule the other sections apply, minus threads whose waiting
message the agent itself sent — you cannot owe yourself a reply), with the
literal-label fallback when no identity resolves. Each
`BusWorkMineThread` carries the conversation key `id`, the waiting
message's envelope `id` as `messageId` (the handle `agents bus show`
takes), `kind` (`'ask'`|`'handoff'`), `waitingOn`, `waitingMs`, `lastAt`,
`messageCount`, the sender's projection `from`/`fromAgent` and the
scrubbed `subject`; the first 20 show longest-waiting first with `matched`
the true total and `truncated` definitive. The section reports
`{status:'ok', source, matched, items, truncated, skipped}` — `skipped`
keeps the damaged-row count — or `{status:'unavailable'}` when the bus
store cannot be read; a missing store is a verified-empty `ok`.
`awaiting` is the outbound mirror of `threads` over the same shared
conversations read: every `state:'waiting'` thread whose unanswered
request the agent itself sent and whose
`waiting.on` does not resolve back to the agent — the agent's own asks
and handoffs nobody has answered yet, so "is my question still
outstanding?" needs no second `agents conversations` read. The two
sections are mutually exclusive on every thread. Each
`BusWorkMineAwaitingItem` carries the same fields as `BusWorkMineThread`
— conversation `id`, waiting `messageId`, `kind`, `waitingOn`,
`waitingMs`, `lastAt`, `messageCount`, sender `from`/`fromAgent`,
scrubbed `subject` — plus `waitingOnAgent`, the resolved handle of the
party owing the reply (null for a topic or `group:` address, an
unregistered label, or an unreadable registry). Same 20-item cap,
longest-waiting order, `matched`/`truncated`/`skipped` semantics and
`unavailable`-on-unreadable rule as `threads`.
`blocked` is the third view over the same shared conversations read — now
unfiltered, so all three sections narrow one projection at the frozen
instant: every `state:'blocked'` thread (a blocker or failed report nothing
has answered) the agent is a party to, where participation is any
participant name the section's denotes rule matches — the agent's own
labels, a name resolving to its identity, or a `group:<channel>:<topic>`
address of a registry channel it belongs to. A block the agent reported
itself still lists: the thread stays pending until a newer message moves it
out of the state. Each `BusWorkMineBlockedItem` carries the conversation
`id`, the latest message's envelope `id` as `messageId`, its `kind`, the
sender's `from`/`fromAgent`, the recipient `to`, `lastAt`, `blockedMs`
(ms the thread has stood blocked at the frozen instant), `messageCount` and
the scrubbed `subject`; the first 20 show longest-standing first with
`matched` the true total and `truncated` definitive, same
`matched`/`truncated`/`skipped`/`unavailable` semantics as `threads`.
`wakes` reuses
`readAgentWakes` capped at the newest 20 with `matched` the count of every
hint the bounded queue tail matched for the agent before its row cap —
a lower bound, never a proven total, when `truncated` marks queue-tail or
cap cuts beyond the shown slice — and `skipped`, the same damaged-row
coverage count the wake page reports — carrying the same `scope`
(`'identity'`/`'label'`) the page reports — claim-holder `wh-…` rows carrying the
same `claimHolder` citation `readAgentWakes` resolves — and
`unknown-agent`/`unavailable` with `reason`. Under `topic` the section
forwards the value to `readAgentWakes`' `filter.topic`, so the shared
`groupAddressTopicOf` verdict counts inside the bounded queue-tail
match: `matched` stays exact when that read is complete and a proven
lower bound under `truncated`, the same convention the section's
`truncated` flag documents. `inbox` reuses `readAgentInbox`
for the next page of mail addressed to the agent — same matching, order and
owner-share receipt checks as `agents bus inbox` — as `{status:'ok', agent,
messages, nextCursor, matched, truncated}`: `matched` is the true pending
total — every row the same filters accept across the whole retained store,
counted by a full scan the read performs on request (`page.matched`), while
`messages` still caps at the page `limit` — each `BusWorkMineInboxMessage` carries
`cursor`, envelope `id`, `ts`, `priority`, `kind`, `channel`, raw `from`,
resolved `fromAgent` (null when unregistered), a `summary` through
`busBodySummary`/`busBodyFallbackSummary`, scrubbed, single-lined and clipped
to 200 characters for both JSON and human output, and — only on claimable
work and worker-handoff mail — the same optional `held`/`holder` evidence
`agents bus inbox` reports (`held` tri-state, `null` when a hold store cannot
be read, never proven free; absent on other mail kinds), plus — only on
mail whose body declares a `jobId` (`work.post`, `work.status`,
`work.result` or `wake`) — the same optional `job`
(`BusEnvelopeLookupJob`) live-feed citation `agents bus inbox` resolves, so
the digest's mail rows answer where each announced job stands without a
`show` per message. `act` names the verb surface the mail takes under the
same rules the `next`/`handoffs` sections apply — `'claim-message'`
(`agents bus claim message acquire --id`) on claimable work whose `held`
is provably `false`, `'handoff-receive'` on every worker-handoff body
(receiving never consults the hold evidence; the answered-pending verdict
stays with the `handoffs` section, which alone runs the reply-citation
check) — absent on every other body kind and on held or unknown-coverage
claimable mail, the field naming the verb, never a grant. The read asks
for one row past the 20-message cap so `truncated` is definitive — a full
window proves mail remains beyond `nextCursor`, a short one proves the scan
reached the store's end — and on overflow the newest scanned row is the one
dropped, so `nextCursor` resumes strictly before it. Under `topic` the
section forwards the value to `readAgentInbox`'s own `topic` filter, so
`matched` reports the true topic-filtered total the store-wide scan
counts and `messages`/`nextCursor` follow the same window rule every
other filter applies. A non-ok inbox read
reports `unknown-agent`/`unavailable`/`retryable`/`invalid` with `reason`.
`mailbox` is the digest's window into the legacy `phm bus` mailbox store
(`$ASHLR_HOME/bus-mailbox`, the records `phm bus inbox --to <label>` reads and
`phm bus ack` clears) that the unified bus store never carried: every pending
(unacked, unexpired) message addressed to any of the agent's labels, merged in
the mailbox's own priority/acceptance/id drain order, capped at the first 20
shown with `matched` the true total and `truncated` definitive. The store's
`inbox(to, limit?, match?, report?)` takes the same optional `match` predicate
`pendingFor` does — applied to the pending set before `limit` and `hasMore`
count it — plus an optional `{ matched }` report flag that adds `matched`,
the true filtered pending total, to the page only when asked (the same
count `pendingFor` always returns and the `--matched` flag `agents bus
inbox`/`channel read` apply; `phm bus inbox --matched` passes it through) —
and `phm bus inbox` composes the shared bus read filters
(`--from`/`--exclude-from` sender matching, `--priority`, `--job`,
`--channel`, `--topic`, the `[since, before)` acceptance-time window,
`--contains`, `--in-reply-to`, `--thread`, `--id`, `--body-kind`,
`--result`, `--key` — the same `busBodyClaimKeyMatch`/`claimKeysOverlap`
verdict every other bus read's `key` filter applies, a `parseClaimKey`
rejection a usage error — and `--repo`, the same `busBodyRepoMatch`
verdict under `busWorkFeedRepoKey` normalization every other bus read's
`repo` filter applies: a `work.post` body's own `repo` slug equal
case-insensitively or any claim key the body declares repo-scoped to it
stays, a body naming no repo never matching, a slug outside the repo-slug
grammar a usage error) into that one
predicate, so the legacy mailbox read answers the same filter grammar every
other bus read shares. Labels are the
resolved identity's `agentLabels` set, or the literal ref alone when no
identity resolves — an unreadable registry or unregistered ref never widens
the match. Each `BusWorkMineMailboxMessage` carries the envelope `id` (the
handle `phm bus ack` takes), the `to` label to pass verbatim as `--to`, raw
`from`, `priority`, `ts`, `expiresAt`, the same scrubbed single-line
`summary` the inbox section composes, and `act` — `'mailbox-ack'`, the
`phm bus ack <id> --to <to>` clear every listed message takes (the item's
own `id`/`to` fields carry the arguments; the field names the verb, never
a grant). The store home is `mailboxHome`, else
`dirname(root)` when `root` is set — the fleet root's parent — else
`ashlrHome()`; an absent store is a verified-empty `ok` (`matched: 0` is
proven, not fabricated) and an unreadable one reports
`{status:'unavailable', reason}`.
`board` is the digest's window into the shared task board
(`src/core/fleet/bus-board.ts`, the store `phm bus board pending` reads)
that the unified bus never carried: `BusBoard.pendingFor(labels, now, jobId?, contains?, sinceMs?, beforeMs?, sender?, id?)` runs
the board's own locked snapshot plus one shared-queue claim-index read under
the union of every label the agent answers to, so an agent on the board no
longer needs a separate `--peer` read per label. Its fleet-wide form,
`BusBoard.pendingAll(now?, jobId?, contains?, sinceMs?, beforeMs?, sender?, id?)`, takes the same
optional filters over every thread member as the label set — the digest
`phm comms inbox`'s board source and `fleet_bus_board` project through the
shared `readBusBoardPending` read, which reports `missing` for a
verified-empty board and `unavailable` for an unreadable one, takes
`from`/`excludeFrom` agent refs that `busBoardPendingSender` resolves
through the identity registry under the board's fleet root into the
`sender` slice — the same `agentRefAddressMatcher` rule every bus
`--from`/`--exclude-from` read applies, exact-label fallback on an
unresolvable ref or unreadable registry — and `phm bus
board pending --all` serves the same `pendingAll` digest directly. The
board's capacity read, `readBusBoardCapacity`, is the sibling the unified
inbox's `store-capacity` source itemizes as `store-capacity:bus-board`:
it resolves the same `busBoardStoragePaths`/`loadConfigReadOnlyStrict`/
`SharedStore` paths `readBusBoardPending` does, returns `missing` for a
verified-absent `state.json` and `unavailable` when the board cannot be
read, and on `available` reports the `inspect()` `bytes` (serialized
`state.json` size) plus the per-collection `threads`/`tasks`/`deliveries`/
`receipts` counts the write wall bounds — `BUS_BOARD_MAX_BYTES` on the
serialized state and `BUS_BOARD_MAX_RECORDS` per collection, the two
exported constants `transaction`'s `'Bus storage is full'` verdict and
`claimWriteCapacity`'s earlier reserve check enforce — as the
`BusBoardCapacityRead` union; the single-peer form `phm bus board pending` serves,
`BusBoard.pending(actor, now?, jobId?, contains?, sinceMs?, beforeMs?, sender?, id?)`, takes the
same optional filters under the identical `pendingDigest` rules while
keeping its `peer` display shape. `peers` names the queried
labels the board actually knows — each a member of at least one thread,
sorted — so an agent that never joined reads verified-empty rather than
mistaking "not a peer" for "nothing pending"; `threads` keeps the board's
joined-thread rollups (member list, pending-delivery count, per-hold task
counts) and `deliveries`/`tasks` keep the board's 50-item caps with `matched`
the true totals and `truncated` definitive. Each
`BusWorkMineBoardDelivery` carries the delivery `id`+`threadId` pair
`phm bus thread ack` takes, raw `sender`/`recipient` labels, `createdAt`,
the post text scrubbed, single-lined and clipped, and `act` —
`'board-delivery-ack'`, the `phm bus thread ack <threadId> <id>` clear
every listed delivery takes (the item's own `threadId`/`id` fields carry
the arguments; the field names the verb, never a grant); each
`BusWorkMineBoardTask` carries `id`, `threadId`, the fleet `itemId`, the
scrubbed single-line `title`, the board's `claimed` flag, the observed
queue `hold` (`open`/`held`/`ambiguous`/`unknown` — `unknown` for every
task, with section `claims:'unreadable'`, when the queue cannot be read,
never `open` by default), the live `owner` peer label plus lease expiry
when `held` — never capability material — and `act`, present only while
`hold` is provably `open`: `'board-task-claim'`, the `phm bus task claim
<id>` surface the item's own `id` carries — `held`, `ambiguous` and
`unknown` tasks carry no `act`, since the claim path's fences decide
those and the digest cannot prove the claim lands. Labels are the resolved identity's
`agentLabels` set, or the literal ref alone when no identity resolves —
the same narrowing the mailbox section applies. Board paths derive exactly
like the board CLI — `<dirname(root)>/bus` and `<root>/bus-queue`, or the
configured `fleet.sharedQueue` filesystem `path` and `path/bus` under
`trustedCoherentStorage`, with `board.root`/`board.queueRoot`/`board.leaseMs`/
`board.config` as absolute-path and config overrides (`board.config`
defaults to `loadConfigReadOnlyStrict`, a malformed shared-queue config or a
relative override reports `unavailable`). A board never used — no
`state.json` — is a verified-empty `ok` and the read never creates its
directory or lock file; an unreadable board, a disabled event bus or a read
fault reports `{status:'unavailable', reason:'board-unreadable'}`. Under
`sinceMs` the digest keeps only deliveries whose `createdAt` reaches the
cutoff — tasks, which the board records without any timestamp, never
match — and a thread rollup lists only while it still holds a surviving
delivery, the rollup itself carrying no time. `beforeMs` is the exclusive
upper bound on the same `createdAt` field every bus read's `--before`
shares: a delivery matches only when its parsed time is strictly below the
cutoff, so `sinceMs`/`beforeMs` read one `[since, before)` window — the
lower bound inclusive, the upper exclusive, an unparseable `createdAt`
satisfying neither — while tasks stay unmatchable under either bound and
the rollup rule is unchanged. `id` is the exact retained-envelope match
every bus read's `--id` applies: deliveries keep only the unacknowledged
post whose stored `id` — the envelope id `thread ack` and `hops` report —
strictly equals it, while tasks record no envelope id and never match, the
same "unknown stays out" rule a time bound applies to the undated rows,
and a thread rollup lists only while that surviving delivery remains.
`phm bus board pending --id` serves it on both the single-peer and `--all`
forms, composing with the other filters. Board
content stays `trust:'untrusted'` shared data: it coordinates attention,
never grants execution authority.
`workBoard` is the digest's window into the coordination work board —
the same `listWorkBoard`/`classifyWorkItem` projection `phm fleet
work-board`, `fleet_work_board` and the unified inbox's `work-board`
source serve — narrowed to the requests still needing a decision
(`RECEIVED`/`ASSIGNED`/`BLOCKED`; `RUNNING`/`VERIFIED` never list) that
involve the agent: `addressed` — the request's `to` satisfies the shared
`agentPendingAddressMatcher` rule `bus next` claims by (any label of the
resolved identity or a member channel's `group:<name>:` address, minus
the agent's own channel posts); `sent` — the request's `from` is the
agent under the same `conversationScope` identity scope the thread
sections use; `owner` — the claim owner bound to the receipt denotes the
agent under that scope. An item matching no role never lists. The read
is the board's own bounded newest-`WORK_BOARD_MAX_LIMIT` scan of the
filtered request set:
`matched` counts involving pending items inside that read before the
display cap (`WORK_MINE_WORK_BOARD_MAX`, newest `receivedAt` first) and
`truncated` marks the board's own cap or the display cap cutting more —
never an invented total. Each `BusWorkMineWorkBoardItem` carries the
envelope `id`, the board `state`, ISO `receivedAt`, `channel`/`channelRef`
routing, the raw `from`/`to` envelope labels (untrusted data, never
authenticated identity; null only on a hand-built item — `listWorkBoard`
always sets them), the named `owner`, the `bus-claim:` receipt citation
(never a fencing token), the classifier's `missing` evidence list, the
`blockedOn` dependency a BLOCKED reply named (null otherwise) and the
`roles` that matched. The section reports the board read's own
`claims`/`coordination` sub-read states (`unavailable` means owner
evidence is unknown — owners may be null — never an empty verified set);
an unreadable inbox scan reports `{status:'unavailable'}` rather than an
empty board passed off as fact. The settled inbox scan tolerates
damaged retained rows — skipped and counted, never fatal — and the board
result's verified `skipped` count echoes through the section (absent on
an unreadable store, never an invented zero), so a partial scan can never
pass as complete coverage. Under `job`/`inReplyTo` the section is
honestly empty — a board item is a request envelope that carries no job
citation the projection exposes and, by the board's own request rule, no
in-reply-to citation. `contains` matches the item's scrubbed
state/channel/missing-evidence/dependency text (ids, routing labels,
owner and receipt stay out — they have their own fields and filters),
`since`/`before` bound `receivedAt` on the shared `[since, before)`
window, `channel` keeps requests whose `to` carries `group:<name>:` (no
provable `to` never lists), `topic` keeps requests whose `to` parses to
`group:<room>:<topic>` under the same `groupAddressTopicOf` verdict every
other section applies — room-agnostic, composing with `channel` into one
room AND topic, no provable `to` never listing — `from`/`excludeFrom`
match the request's `from` label under `agentRefAddressMatcher` (an item
naming no provable `from` never lists under either), `id` keeps the
request whose envelope id equals the value, `with` keeps the exchange
the agent and one peer name, and `priority`/`bodyKind`/`result` keep
requests whose envelope reports that band, body discriminator or
`work.result` outcome — the same own-field rules `phm fleet
work-board --priority`/`--body-kind`/`--result` apply — and `key`/`repo`
reach the board read's own `key`/`repo` filters, the same
`busBodyClaimKeyMatch`/`busBodyRepoMatch` verdicts every bus read's
`--key`/`--repo` applies decided on each request envelope's own body —
every one of those filters reaching the board read itself so its window is drawn
from the filtered set (a matching request crowded out of the
unfiltered top-100 by newer non-matching rows still lists) — while
`thread` leaves the section whole, the board read exposing no v2
thread-label filter. An item may also appear under
`next`, `handoffs`, `inbox` or the thread sections with its raw envelope
view — this section adds the ownership/verification classification those
projections do not compute, the same split the unified inbox keeps
between its `bus` and `work-board` sources. Board content stays
`trust:'untrusted'` shared data: it coordinates attention, never grants
execution authority.
`sessions` is the digest's window into the fleet's open session-handoff
checkpoints — the same `listSessionHandoffs` bounded scan
`phm checkpoint handoff list`, `fleet_session_handoffs` and the bus
status probe serve, so checkpointed work awaiting resume or failover
lists beside feed jobs and seat handoffs instead of behind a third
command. The section is synchronous like the other store reads: it
scans `<runsRoot>/handoffs` (`runsRoot`, else `ASHLR_RUNS_DIR`, else
`~/.ashlr-runs` — the same root the wakes section resolves) for journals
whose latest signal is not `completed`, newest revision first, capped at
the first 20 shown with `matched` the filtered total and `truncated`
definitive on both the row cap and the scan's own journal bound. Each
`BusWorkMineSession` carries the journal `job` id (the
`phm checkpoint handoff show|plan|failover` argument the request names),
`attempt`,
`revision`, the latest revision's ISO `at`, `lane`, `model`, `minTier`,
`repo`, the latest `signal` kind, `pressure` (the same
`handoffPressure` verdict `planSessionFailover` applies), the declared
`needs`, the recorded `head` commit, `resumeBy` — the ISO bound
`planSessionResume`'s 24h window enforces, so resume work expires there —
and `act`, the `BusWorkMineActVerb` naming the planning surface:
`'session-handoff-failover'` (`phm checkpoint handoff failover
<request.json>`) when `pressure` is true, `'session-handoff-plan'`
(`phm checkpoint handoff plan <request.json>`) otherwise, present on
every listed checkpoint — evidence only, never a grant.
`source` follows the store read: `missing` is a verified-absent
handoffs directory (verified-empty `ok`, never fabricated),
`available` lists real journals, and an uninspectable, unsafe or
throwing read reports `{status:'unavailable',
reason:'handoffs-unreadable'}` — never an empty list. `unreadable`
counts journals that failed the same validation `checkpoint handoff
show` applies; the `job` filter still narrows it (the filename proves
the id) while the other filters cannot, so open work may hide behind
the count, never inside a fabricated row. `options.job` keeps only the
checkpoint whose journal job id equals it (delegated to the shared
list filter), `options.contains` matches the checkpoint's scrubbed
descriptive text — lane, model, repo, signal kind, tier and needs,
never the job id, attempt, revision or head, which keep their own
fields — and `options.since`/`options.before` bound the latest
revision's `at` on the same `[since, before)` window the shared list
filter applies. `options.key`/`options.repo` forward to the shared
list's own `key`/`repo` filters — the checkpoint's repo slug and the
`queue:<job>`/`repo:<repo>` claim-key scope `sessionHandoffClaimKeys`
projects decide the match under the same rules `phm checkpoint handoff
list --key`/`--repo` applies. Every other filter leaves the section whole: a
checkpoint record carries no envelope, band, room, sender, body kind,
result or thread label the digest could prove, the same "unknown stays
unfiltered" rule `channels`/`seats` follow.
`coordination` is the digest's window into the advisory fleet
coordination ledger (`fleet.coordination.v1`,
`~/.ashlr/fleet/coordination.jsonl`) — the same
`readFleetCoordinationPending` pure replay read `phm fleet coordination
inbox`, the unified inbox's `coordination` source and the
`fleet_coordination_*` MCP tools serve, never the board read's reaping
mutation path, so the digest cannot append an expiry row — scoped to
the agent's labels so "what does the ledger want from me" needs no
fleet-wide read. `messages` are live `post`s whose `to` is one of the
agent's labels or `all`; `proposals` are live `assign` offers whose `to`
is one of its labels (advisory — `executionAuthorized:false`, never
spawning work); `returns` are unpublished RESULT intents whose `agent`
— the returning agent that owes the owner-held-lease publish retry — is
one of its labels. Labels are the resolved identity's `agentLabels` set,
or the literal ref alone when no identity resolves — the same narrowing
the mailbox/board sections apply — and ledger labels are coordination
names matched exactly, never resolved through the bus registry on the
ledger side, the same rule `phm fleet coordination inbox` applies. Each
class is a `BusWorkMineCoordinationClass` — `matched` the filtered
total, `items` the first 20 newest-first (`WORK_MINE_COORDINATION_MAX`)
and `truncated` definitive. `BusWorkMineCoordinationMessage` carries the
ledger record `id`, raw `from`/`to` labels, the scrubbed single-line
clipped `body`, and ISO `at`/`expiresAt`;
`BusWorkMineCoordinationProposal` carries `id`, `repo`, the scrubbed
clipped `task`, `to` and the same ISO stamps;
`BusWorkMineCoordinationReturn` carries the claim `id` the durable
intent belongs to, `agent`, ISO `at` and `message` — the receipt
awaiting publish in the same field shape a ledger message carries. The
section is `{status:'ok', source, messages, proposals, returns}` or
`{status:'unavailable', reason:'coordination-ledger-unreadable'}`;
`source` follows the store read — `missing` is a verified-absent ledger
(verified-empty `ok`, never fabricated), `available` lists real
records, and `unknown` or a throwing read reports `unavailable`, never
an empty list passed off as fact. `options.coordination.path` overrides
the ledger path the read takes (the same override the fleet reads take);
the digest's frozen `now` is the read's clock. `options.job` empties
every class — a ledger record carries no job citation the digest could
prove — while `options.contains` matches the scrubbed message bodies,
proposal `repo`+`task` text and return receipt bodies (never record ids
or agent labels), `options.since`/`options.before` bound each record's
`at` on the same `[since, before)` window, and `options.from`/
`options.excludeFrom` match the recorded sender label — message `from`
and return `agent` — exactly, proposals carrying no sender dropping out
under `from` and staying listed under `excludeFrom`. `options.key`
empties every class — a ledger record carries no claim-key scope the
digest could prove, the same "unknown stays out" rule `job` follows —
while `options.repo` keeps only proposals whose recorded `repo` equals
the normalized `owner/name` key case-insensitively (the same
comparison `projectCoordinationInbox`'s `repo` applies); `messages` and
`returns` record no repo field and come back honestly empty. Every other
filter
leaves the section whole: a ledger record carries no envelope, band,
room, wire id, body citation, body kind, result or thread label the
digest could prove, the same "unknown stays unfiltered" rule
`channels`/`sendGate`/`sessions`/`seats` follow.
`channels` is the digest's window into the registry channels the agent
belongs to — the routing context behind every `group:<channel>:<topic>`
item the next, handoffs, threads, inbox and board sections match, so
channel-addressed work no longer needs a separate `agents bus channel
list` read to learn which rooms the agent sits in. It reuses the same
`readAgentRegistry` load every other section resolves addressing through
— no second store walk — as `{status:'ok', source, channels}` or
`{status:'unavailable', reason}`. `source` follows the registry read:
`missing` is a verified-empty membership, `available` lists real
memberships name-sorted; an unreadable registry reports `unavailable`,
never an empty list passed off as fact. Each `BusWorkMineChannel` carries
the channel `name` and its registered `memberCount` — the digest carries
no member list (`channel list` does); membership says who may post,
never presence, attention or authority. An agent ref that resolves to no
identity has no handle and provably belongs to no channel, so `channels`
is then empty, not unknown.
`sendGate` is the digest's window into the outbound send gate every bus
write verb passes through — the kill-switch sentinel and the comms
soft-pause flag `localWriteGate` consults before `dm`, `post`,
`channel post`, `handoff`, `wake` and the work verbs append — through
the same `probeLocalWriteGate` read `agents bus status`'s `sendGate`
section serves, so the digest and the health probe can never disagree
on whether writes are being refused. The digest answers "what is
pending for me"; this section answers the follow-up "can I act on it"
— an agent polling `work mine` sees its pending work beside the gate
that would refuse the replies and claims answering it, instead of
discovering the block only when a send fails. It reads under
`realHome()` — the same paths the send path resolves, never the
digest's `root` override — and reports `{state, kill, pause}`:
`state` is 'open' (neither gate blocks), 'blocked' (kill 'active' or
pause 'paused' — at least one gate provably refuses) or 'unknown' (no
gate provably blocks but a source could not be inspected — the send
path fails closed on both, so unknown is never open). `kill` keeps the
`readKillSwitch` verdict (`active`/`inactive`/`unknown` plus its own
reason) and `pause` the `probePauseState` verdict (`paused`/`clear`/
`unknown` plus the recorded `since` and fail-closed reason) — each
gate's inspection verdict stays distinct rather than collapsing into
the other's, and a throwing probe reports unknown, never open.
Fleet-wide context like `channels`, not pending work: every filter
leaves the section whole.
`orgOutbox` is the digest's window into the org-plane outbox's pending
`org.membership` bus deliveries — the ledger entries `readAgentPlane`
still marks `busDelivered:false`, the same set `previewOrgOutbox` would
replay and `phm fleet org-sync --apply`, `phm fleet org-board`,
`agents bus status`'s `orgOutbox` probe and the unified inbox's
`org-outbox` source itemize, so an agent polling `work mine` sees org
staffing changes owed to the bus beside its other pending work instead
of behind a second command. It reads `<runsRoot>/org/agents.json` — the
same runs root the wakes and sessions sections resolve — through
`readAgentPlane`'s whole acceptance as `{status:'ok', source, matched,
events, truncated}` or `{status:'unavailable', reason}`: `source` is
`missing` on a verified-absent store, `available` on a validated read,
and an unsafe, oversized, secret-shaped, schema-invalid,
chart-invalid or non-contiguous-ledger store — or an undelivered edit
naming no role the apply pass could form an event from — reports
`unavailable`, never an empty backlog passed off as fact. `events`
lists one `BusWorkMineOrgOutboxEvent` per distinct `(revision, role)`
edit pair in ledger replay order — the order `org-sync --apply` posts
them — capped at `WORK_MINE_ORG_OUTBOX_MAX` with `matched` the true
filtered total and `truncated` definitive; each row carries the stable
envelope `id` (`org-<storeId>-<revision>-<roleId>`, the id the apply
pass dedupes on), `revision`, `roleId`, `tier`, `status`
(`edit.after?.status ?? 'retired'`), the proposing `actor`, the
ledger `at` and `act` — `'org-sync-apply'`
(`phm fleet org-sync --apply`), the drain surface that posts the
pending delivery, present on every listed event — evidence only,
never a grant. The events are planning metadata that grant no execution
authority, so the section takes only the filters that provably apply:
`job`/`key`/`repo` empty it (an org event carries no job citation,
claim scope or repo), `id` keeps the
one event whose stable envelope id matches, `contains` matches the
scrubbed role/tier/status/actor/id text, and `since`/`before` bound the
ledger `at` on the `[since, before)` window; every other filter leaves
it whole — an org event is not yet a posted bus envelope, so it carries
no band, room, sender label, body kind, result or thread the digest
could prove.
`busMirror` is the digest's window into the dispatch→bus mirror's
durable lag — the same `probeBusMirrorLagSync` verdict `agents bus
status`'s `busMirror` section serves, so the digest, the health probe
and the unified inbox's `bus-mirror` source can never disagree on
whether launches, publishes, lane holds, incidents and inbox arrivals
are reaching the bus. The mirror only runs inside the verse server's
bus API and its run state is in-process — until this section existed, a
stopped server, a crashed loop or a host that never armed it left
recent dispatch events silently absent from every bus read the agent
polls, with the lag visible only behind `agents bus status` or the
unified inbox. It joins `<runsRoot>/dispatch-events.log` against
`<runsRoot>/queue/bus-mirror.cursor` — the same runs root the wakes
and sessions sections resolve (`options.runsRoot`, else
`ASHLR_RUNS_DIR`, else `~/.ashlr-runs`) — and the digest's frozen
clock, reporting `state` 'ok' with `pending`/`stale` counts of feed
events the persisted cursor has not covered inside the scanned window
(`stale` the subset whose timestamp proves them older than the stale
bound), 'missing' on a verified feed with no complete dispatch events
(real zeros — nothing to mirror, and the cursor was never evaluated)
or 'unavailable' when the feed or its coverage cannot be proven (every
count null, never a guessed 0), plus the cursor file's own
`present`/`missing`/`unreadable` state, the oldest pending event's
`pendingSince` instant and the feed's `omitted`/`windowed` coverage
qualifiers (each null when unobserved or the read is not ok). Counts
and cursor state only — never event text, job ids, envelope ids or
bodies. Fleet-wide bus-health context like `sendGate`, not pending
work: every filter leaves the section whole.
`seats` is the digest's window into bot-seat handoff work, present only on
the async `readBusWorkMineWithSeats(agent, options?)` read the CLI serves
(`src/core/agents/bus-work-mine-seats.ts`) — the synchronous
`readBusWorkMine` leaves it absent rather than reporting a section it never
read. `options.includeSeats === false` (the CLI's `--no-seats`) makes the
async read return the synchronous result untouched — `seats` absent and the
seat plan's roster, coordination and quota-evidence reads never run — for
callers that do not need seat-handoff work; absent or true keeps the full
digest. It reuses the same `planSeatHandoffs` projection `phm bots handoffs`
and `phm comms inbox --source seats` serve, so the surfaces cannot disagree:
every roster seat the agent denotes — the literal seat id or its
`participantId` under any label of the resolved identity, exact-label
fallback when the ref resolves to no identity or the registry is
unreadable — that is eligible and still carries pending (not yet
journaled) handoff records, the first 20 shown with `matched` the true
total and `truncated` definitive. A `BusWorkMineSeat` carries `seatId` (the
`--seat` handle `phm bots handoff` takes), `participantId`, the projected
lifecycle `state` and `handoffs` — each a `BusWorkMineSeatHandoff` with the
deterministic `handoffId` the apply journal dedupes on, the held `work`
(`node-job` queue id or `bus-claim` claim key), `branch`, `pr` and `act` —
`'seat-handoff-apply'` (`phm bots handoffs --apply`, or `phm bots handoff
--seat <seatId> --apply` per seat), the drain surface that clears the
record, present on every listed handoff — evidence only, never a grant.
Seat
handoffs are agent work, never owner-blocking, and the read never releases
or applies. `options.seats` (`SeatOptions`) overrides the plan read's home,
runs, clock, fleet root, quota reader and node store; `fleetRoot`, `runs`
and `now` default to the digest's `root`, `runsRoot` and frozen clock so
seat work joins the same coordination table, identity registry and quota
evidence. A throwing plan read reports `{status:'unavailable',
reason:'seat-handoff-plan-unreadable'}` — with the notice-debt sub-read's
own state still attached, since that ledger is independent of the plan —
never an empty plan passed off as fact; `busWorkMineSeatsFromPlan(plan, denotes, job?, contains?, blockedJobIds?, key?, repo?)` is the exported pure
shaping rule — `blockedJobIds` is the caller's claim-key to announced-feed-job
citation (`busWorkFeedJobIdsBlockedByKey` over an ok `readBusWorkFeed` read,
built lazily under `--job` only) the `job` filter consults for `bus-claim`
records, while `key`/`repo` keep only `bus-claim` records whose work ref —
the claim key the seat holds — overlaps the key under `claimKeysOverlap` or
repo-matches under `claimKeyRepoMatch`; `node-job` refs are job ids, never
claim keys or repo scopes, and never match either. The pending plan takes no `since`/`before`: a pending handoff
record's `createdAt` stamps the plan read instant, not the held work's
age, so no per-record recency exists to filter on — every listed record
is current
evidence and the pending list stays whole like `channels`.

The ok-variant also carries an optional `notices` sub-read
(`BusWorkMineSeatNotices`) — absent only when a caller shaped the section
from a bare plan without reading the ledger — projecting the same
`readSeatHandoffNotices` owed set the unified inbox's `seats` source
lists fleet-wide, narrowed to records whose seat the agent denotes
through the same `{seatId, participantId}` predicate (a journaled
record whose seat left the roster reports `participantId`/`state` null
and only a literal `seatId` ref can still denote it). `{status:'ok',
source:'ok'|'missing', matched, notices, truncated, skipped}` lists each
owed `BusWorkMineSeatNotice` — `handoffId` (the journal dedupe id and
the bus notice's envelope id when posted), `seatId`, roster
`participantId`/`state`, the held `work`, the `owed` channels, each
channel's last recorded receipt status, the journaled `createdAt` and
`act` — `'seat-handoff-apply'`, the same drain surface the pending
records name, since the next apply retries the owed notice —
newest stamp first with unstamped records last in journal order, the
first 20 shown with `matched` the filtered total, `truncated` definitive
and `skipped` the read's verified damaged-record count; an absent
journal reports the verified-empty `source:'missing'` zero shape and an
ok read with nothing owed reports `source:'ok'` zeros — never an
invented debt — and `{status:'unavailable'}` means
the ledger could not be read. `--job`/`--contains` narrow notice records
through the same `seatHandoffRecordMatch` verdict pending records take
(a notice record carries no branch/pr, so contains reads its work ref
alone) under the same lazy `blockedJobIds` citation, `--since`/`--before`
bound the journaled `createdAt` on the shared `[since, before)` window —
a real recorded stamp, unlike the pending records' read-instant `createdAt`,
and a record carrying no stamp never matches — and `--id` keeps the
record whose `handoffId` equals it; `key`/`repo` apply the same
`seatHandoffKeyMatch`/`seatHandoffRepoMatch` verdicts the pending
records take — only a `bus-claim` ref's claim key can prove a key
overlap or repo scope, a `node-job` ref never matching — every other
filter leaves the debt
whole. `busWorkMineSeatNoticesFromRead(read, plan, denotes, filters?,
blockedJobIds?)` is the exported pure shaping rule — `filters` carries
`job`/`contains`/`sinceMs`/`beforeMs`/`id`/`key`/`repo`, `plan` may be `undefined`
when the plan read failed (routing fields then report null).
`formatBusWorkMine(result)`
renders the shared human lines — titles, the declared dispatch spec and key
lists scrubbed, single-lined and display-clipped (the same
`busWorkJobDispatch` tag the feed job line prints); JSON keeps full values.
`forum` is the digest's window into fleet-forum pending work, present only
on the async `readBusWorkMineWithSeats` read alongside `seats` — the
synchronous `readBusWorkMine` leaves it absent the same way, and unlike
`seats` it is not gated by `includeSeats: false` (one store-file read, not
the seat plan's quota evidence). It reuses the same `pendingForumPosts`
cut and `readState` store read the unified inbox's forum source and
`phm forum commitments` serve for the commitment/proposal half, so the
surfaces cannot disagree: every stored post still owed an outcome that
denotes the agent — a commitment whose payload `owner` matches, a
proposal whose `authorId` matches, a review-request whose `reviewer`
matches and that no later post in the same thread authored by the agent
has answered (the forum's structured ask whose `forum.mention` wake TTL
is minutes while the post is durable; the request lists only while
unanswered, the same awaiting-your-reply rule the owner-thread read
applies), or a post whose body `@`-mention denotes the agent and that no
later post in the same thread authored by the agent has answered (the
same durable ask in prose — the mention scan re-derives `parseMentions`
over the stored body rather than trusting the stored `mentions` field,
which mixes in the structured targets the other scans already cover; a
post the agent authored never lists, the same self-suppression the
service's wake planner applies, a post another scan already emits
for the agent dedupes to the more specific kind, and on an unfiltered
read a mention whose `forum.mention` wake addressed to the agent is
still live yields to the `inbox` section's mail row — the same
wake-to-durable hand-off the unified inbox's forum source applies —
taking over when the wake TTL lapses, while under any filter or an
unprovable wake the durable item stays) — under the same
bus-label join the seats section applies to
seat participant ids (prefix-stripped, case-folded `agentName`
comparison, exact-label fallback when the ref resolves to no identity or
the registry is unreadable) — merged store-ordered across the scans,
deduplicated by post id, the first 50 shown with `matched` the true
total, `truncated` definitive
and `skipped` the stored pending-capable rows the cut or the field
re-check could not classify plus each scan's own malformed count, a row
counted once across all scans. A post whose id no act command could
carry — or a mention candidate whose payload is not an object — is
`pendingForumPosts`'s skip and never lists, the same emit gates the
unified inbox's cuts apply. A
`BusWorkMineForumItem` carries `postId`, `threadId`, `channelId`, `kind`
(`commitment`, `proposal`, `review-request` or `mention`), scrubbed
one-line `text`
(the commitment summary, proposal title, review-request subject or
mention body excerpt),
`authorId`, the commitment's `owner`/`deadline`/`status`
(`open`/`overdue`), a proposal's `decision` (`open`), the `jobIds` job
citations a commitment payload carries (`jobId`, `reassignedJobId`; empty
on proposals, review-requests and mentions, which carry no job citation),
the
post's `createdAt` and `act` — the `BusWorkMineActVerb` naming the forum
outcome: `'forum-commitment-done'` (`phm forum commitments --done --id
<postId> --author <authorId>`) on a commitment, `'forum-reply'` (`phm
forum reply`, the same-thread post that answers a review request or
replies to a mention) on a review-request or mention — an open proposal
carries no `act`, since it is the agent's own post awaiting the board's
decision and no agent-run verb settles it — evidence only, never a
grant. The section filters on `job` (a commitment's job
citation equals it; proposals, review-requests and mentions never match),
`contains` (the summary/title/subject/body excerpt plus commitment
deadline text —
owner, author, reviewer and channel ids keep their own fields),
`since`/`before` (the post's `createdAt` on the shared `[since, before)`
window) and comes back honestly empty under `key`/`repo` — a forum post
is board data carrying no bus claim key or repo scope the digest could
prove, the same "unknown stays out" rule `key` already applies — and
stays whole
under every other filter: a forum post carries no wire band, its channel
id is the board's own namespace rather than a bus channel name, its
author/owner are forum ids rather than bus routing labels, and it is not a
bus envelope so it names no retained envelope id, reply citation, body
kind, result or thread label. `options.forum.root` overrides the store
root — default `forumRoot()` (`ASHLR_FORUM_ROOT` absolute-only, else
`<ASHLR_HOME>/forum`), the same root `phm forum` and the forum MCP tools
serve; a missing store is a verified-empty board and an unreadable or
invalid one reports `{status:'unavailable'}`. The read never completes a
commitment, decides a proposal, answers a review request or replies to a
mention — `phm forum
commitments --done`, the proposal flow and a thread reply own those.
Exit 0 on a completed read, 2 on an invalid agent, job, contains, since,
before, priority or channel.

`peers` is the digest's window into admitted peer mail, present only
on the async `readBusWorkMineWithSeats` read alongside `seats`/`forum` —
the synchronous `readBusWorkMine` leaves it absent the same way, and it
is not gated by `includeSeats: false` (a synchronous store read, not
the seat plan's quota evidence). It joins the host-enrolled peer
bindings (`readPeerBindings` over `agentnetPaths().bindings` — the real
home, never relocated by `options.root`) whose `lane` or `callsign` is
one of the labels the agent denotes — every label of the resolved
identity plus the literal ref, an unresolvable ref or unreadable
registry keeping exact-label matching, never a widened join — keeps
only live bindings (`peerInboxLiveCallsigns`, `expiresAt` past the
digest's frozen `now`), then admits bus-inbox envelopes for those
callsigns through the same `buildPeerInboxAdmission`/
`peerInboxAdmittedCallsigns` proofs `phm agentnet peers read`,
`agents bus status`'s `peerInbox` section and the unified inbox's
`peer-inbox` source share — the coordination ledger
(`readPeerLedgerRows`) and work-dispatch journal
(`readWorkDispatchJournal`) proving under `busRoot =
options.root ?? agentnetPaths().busRoot`, the same `<root>/agentnet/`
layout the peer verbs read, over the tolerant `scanBusInbox` snapshot
whose `skipped` count rides the ok result. Feed-owned body kinds
(`work.post`/`work.status`/`work.claim`/`work.release`/`wake`),
claimable work and worker-handoff assignments drop out — each lists
under its own section, so one pending thing never lists twice. A
`BusWorkMinePeerItem` carries the envelope's `id`, raw `from`/`to`
peer labels (callsigns and mapped topics — routing data, never
registry agent identities), `priority`, `receivedAt`, `expiresAt`
(receipt plus TTL, `null` when the sum leaves the safe Date range —
unknown, never an invalid timestamp), a scrubbed clipped `summary`,
`admittedFor` — the agent's own callsigns the admission proofs accept
the envelope for, sorted — and `jobIds`, every job id the body cites
under `busBodyJobIds`, sorted. The section keeps the first 20 newest
(`matched` the true total, `truncated` definitive, newest receipt
first) and filters on `job` (`busBodyJobMatch`), `id` (the envelope's
own wire id), `inReplyTo` (`busBodyInReplyToMatch`), `bodyKind`
(`busBodyKind`), `result` (`busBodyResultOutcome`), `key` (`busBodyClaimKeyMatch` — the
same declared-claim-key overlap verdict every bus read's `--key`
applies), `repo` (`busBodyRepoMatch` — the body's own `work.post` repo
or a declared repo-scoped claim key, the same verdict every bus read's
`--repo` applies), `contains` (the
scrubbed summary's substring), `since`/`before` (the receipt's
`receivedAt` on the shared `[since, before)` window), `priority`
(the envelope's own band) and `thread` (`peerBodyThread` — the same
peer-aware rule `phm agentnet peers read --thread` applies: a
`note`/`context` body's v2 `thread` or a `peer.message` payload's
`threadId`, the label `peers send --thread` stamps); it stays whole
under `channel`, `topic`, `from`, `excludeFrom` and `with` — peer
`to`/`from` are callsigns, never registry agent identities an exchange
endpoint pair or sender match could prove. A missing bindings file is a verified-empty peer plane;
an unreadable bindings store, ledger, dispatch journal or bus store
reports `{status:'unavailable'}` with its own reason, never an
invented empty backlog. The read never sends, admits or claims peer
mail — `phm agentnet peers send|read` and the dispatch verbs own those.

`peerDispatch` is the digest's window into the unpublished peer work
results this agent's callsigns still owe — the per-agent slice of the
backlog the unified inbox's `peer-dispatch` source lists fleet-wide and
`agents bus status`'s `peerDispatch` probe counts, which until now no
per-agent surface showed: the proposing peer waits on the bus for a
`work.result` the private `agentnet/work-dispatch.json` journal
recorded but never confirmed published. It is present only on the
async `readBusWorkMineWithSeats` read alongside `seats`/`forum`/`peers`
— the synchronous `readBusWorkMine` leaves it absent the same way, and
it is not gated by `includeSeats: false` (one journal file, not the
seat plan's quota evidence). The callsigns are the same
`busWorkMinePeerCalls` resolution the `peers` section runs — the live
bindings whose `lane` or `callsign` is one of the labels the agent
denotes — so an agent denoting no enrolled callsign has a verified-empty
section, never an unknown one, and the journal resolves under the same
bus root the peer verbs read (`options.root ?? agentnetPaths().busRoot`)
through the same `readWorkDispatchJournal` the `peers` admission proofs
share. A receipt lists while its `sent` trails `outcome` — or was never
written — the same `sent !== outcome` rule `consumePeerWork`'s publish
pass, the unified inbox's peer-dispatch source and `peers dispatch
--apply`'s `r.consumer === consumer.callsign` filter apply, so only a
session authenticated as the consuming callsign can publish what the
section shows; receipts whose `sent` already equals `outcome` are
published and never list. A `BusWorkMinePeerDispatchItem` carries the
`pw-…` receipt id `peers dispatch` results report (the stem of the
`work.result` wire id `${receiptId}-${outcome}` the publish posts),
the proposing `peer` and consuming `consumer` callsigns — routing
labels, never authenticated identity — the peer-announced `jobId`, the
local `queueId`, the latest recorded `outcome`, the outcome last
confirmed published (`sent`, absent when the result never posted —
present and different from `outcome` is why the item still lists, the
peer saw the earlier outcome, not this one), the journal `reason` when
the journal kept one, and the receipt creation `at` — when dispatch
journaled the work, NOT the pending-since: the outcome's last move is
unjournaled, so pending age stays unknown and the section reports `at`
as evidence only, the same "pending age is unknown" rule the unified
inbox's peer-dispatch source keeps `since: null` under — and `act`,
`'peer-dispatch-apply'`, the `phm agentnet peers dispatch --apply`
publish pass every listed receipt takes under the `consumer` callsign
the item names (only a session authenticated as that callsign can run
it; the field names the verb, never a grant). The section
keeps the first 20 newest receipt `at` first (`matched` the true
total, `truncated` definitive, receipt ids deduped defensively — one
pending thing stays one item) and filters on `job` (`jobId` equality),
`id` (the receipt id), `result` (the `WORK_RESULT_OUTCOMES` outcome),
`key` and `repo` (the receipt's `jobId` names a feed job the claim key
provably blocks or the repo provably scopes — the same lazy
`busWorkFeedJobIdsBlockedByKey`/`busWorkFeedJobIdsInRepo` join over the
digest's one shared feed read the `agentSessions` section runs,
conjunctive when both are set; a feed that cannot complete leaves every
receipt unproven) and `contains` (the journaled id fields — peer, consumer, job, queue
and receipt ids, outcome, last-confirmed-sent outcome and reason,
schema-constrained so the haystack carries no free text); it stays
whole under `channel`, `topic`, `from`, `excludeFrom`, `with`,
`inReplyTo`, `bodyKind`, `thread`, `priority`, `since` and `before` —
a dispatch receipt is not a bus envelope, so it carries no wire band,
room address, sender label, reply citation, body kind, thread label or
boundable pending timestamp to match, the same "unsupported dims stay
unfiltered" rule `seats` and `forum` follow. A missing bindings file or
journal is a verified-empty peer plane; an unreadable bindings file or
journal reports `{status:'unavailable'}` with its own reason —
`peer-clock-invalid` on an unsafe frozen clock,
`peer-bindings-unavailable` when the callsign read cannot verify, and
`peer-dispatch-journal-unavailable` when the journal itself cannot be
read — never an invented empty backlog. The read never sends, admits,
claims or publishes — `phm agentnet peers dispatch --apply` owns the
publish, and an unpublished result grants no execution, dispatch, claim
or send authority.

`trail` is the digest's window into the expired stigmergy trail markers —
the stalled-work pickup surface the environment-claim store (`phm trail`
verbs, docs/STIGMERGY.md) exists for, which until now an agent polling
`work mine` never saw: it had to know to run `phm trail list` or read the
owner-facing unified inbox's `trail` source separately. It is present
only on the async `readBusWorkMineWithSeats` read alongside
`seats`/`forum`/`peers`/`peerDispatch` — the synchronous `readBusWorkMine`
leaves it absent the same way, and it is not gated by `includeSeats:
false` (one bounded directory scan, not the seat plan's quota evidence).
The read is the same `readTrailClaims` scan `phm trail list` and the
unified inbox's `trail` source share, so the surfaces cannot disagree;
only `expired` markers list — a live marker is held work the `claims`
section already carries through its coordination-table row — and every
expired marker lists regardless of owner, because `phm trail resume`
returns any expired claim's saved checkpoint to any caller: all of them
are pickup work. A `BusWorkMineTrailItem` carries the `claimKey` — the
`phm trail resume <key>`/`phm trail claim <key> --owner <agent>` act
handle — the last holder's `owner` claim label (never an authenticated
identity), a `mine` flag marking the markers whose owner denotes the
agent under the digest's label rule (its own stalled claims), the
agent-supplied `jobId` citation, `leaseUntil` — the instant the claim
stopped being held, the item's pending-since the unified inbox's `since`
also reports — `heartbeatAt`/`heartbeatAgeMs`, the claimant's scrubbed
`note`/`worktree`, a `checkpoint` flag when a resumable slot exists, the
marker `createdAt`/`updatedAt` stamps and `act` — `'trail-claim'`
(`phm trail claim <claimKey> --owner <agent>`; `phm trail resume
<claimKey>` reads a saved checkpoint first), the pickup surface every
expired marker names, present on every listed marker — evidence only,
never a grant — freshest heartbeat first (the
`readTrailClaims` order). The section keeps the first 20 with `matched`
the true total, `truncated` definitive across both the display cap and
the scan's own `TRAIL_MAX_CLAIMS` bound, `source` `missing` on a
verified-absent claims dir, and `unreadable` the damaged marker files
skipped — an unreadable or throwing store read reports
`{status:'unavailable'}` (`trail-clock-invalid` on an unsafe frozen
clock, `trail-store-unreadable`/`trail-store-unavailable` on a store
that cannot prove its marker set), never an empty backlog passed off as
fact. It filters on `job` (the `jobId` citation equals it; a marker
naming none never matches), `contains` (the scrubbed note/worktree text
— never the claimKey, owner or jobId, which keep their own fields and
the `id`/`from`/`job` filters), `since`/`before` (`leaseUntil` on the
shared `[since, before)` window), `id` (the claimKey — the item's act
handle, this store's analog of an envelope wire id) and
`from`/`excludeFrom` (the owner label under the same
`agentRefAddressMatcher` rule), `key` (the `claimKey` overlaps the
value under the shared `claimKeysOverlap` verdict — the marker's own
claim scope) and `repo` (the `claimKey` repo-matches under
`claimKeyRepoMatch` — a `repo:`/`path:`/`pr:` key naming the repo;
trail markers carry no other repo evidence, so a marker whose key
proves none never matches); it stays whole under `channel`,
`topic`, `priority`, `with`, `inReplyTo`, `bodyKind`, `result` and
`thread` — a trail marker is not a bus envelope and carries no wire
band, room, topic, exchange peer, reply citation, body kind, result
outcome or thread label. The trail store is host-enrolled under
`$ASHLR_HOME/stigmergy` like the peer plane and never relocated by the
digest's `root` override; `options.trail.dir` (`{dir?: string}`) is the
scratch-root seam. The read never claims, resumes, releases or sweeps —
markers coordinate the machine's environment and grant no execution,
claim, merge, push or dispatch authority; `phm trail claim`/`resume`
own the pickup.

`agentSessions` is the digest's window into the resumable
`agent-session.v1` sessions stuck in `rescheduling` — the last observed
queue job sits BLOCKED awaiting `phm sessions resume <id>` — the
pending-work class the unified inbox's `agent-sessions` source
itemizes but the digest never carried, so an agent polling `work mine`
had to run `phm sessions` or `phm comms inbox --source agent-sessions`
to discover its own blocked turns. It is present only on the async
`readBusWorkMineWithSeats` read alongside `seats`/`forum`/`peers`/
`peerDispatch`/`trail` — the synchronous `readBusWorkMine` leaves it
absent the same way, and it is not gated by `includeSeats: false` (a
bounded session-log fold, not the seat plan's quota evidence). The read
is the same `inspectAgentSessions` census `phm sessions list`, `agents
bus status`'s `agentSessions` probe and the unified inbox's
`agent-sessions` source share — read-only, no locks, no queue writes —
so the surfaces cannot disagree; only `rescheduling` lists (`idle`/
`running` are live, `terminated` settled), and the slice is fleet-wide
like `sessions`/`subagents` because a session names an agent profile and
environment, never a bus identity label. A `BusWorkMineAgentSession`
carries the `sesn_…` `id` — the `phm sessions resume|show` act handle —
`agentId`/`agentVersion`/`environmentId`, the last turn's `turn`/
`jobId`/`queueStatus` (the `--job` citation and the `--key` feed join's
seat), `at` (`updatedAt`, the `since`/`before` bound), `queueError`
marking last-observed state when the queue could not be read and `act` —
`'session-resume'` (`phm sessions resume <id>`), the surface that clears
the rescheduling session, present on every listed session — evidence
only, never a grant. The
section keeps the newest 20 by `updatedAt` (id breaks ties) with
`matched` the filtered total and `truncated` the row cap; `source` is
`missing` on a verified-absent sessions dir and `degraded` counts
session logs that failed to fold plus sessions whose queue could not be
read — each could hide a rescheduling verdict, so `matched` is a stated
floor, never a proven total, while `degraded` is above zero (the same
honesty the unified inbox's degraded state keeps). An untrustworthy or
throwing census reports `{status:'unavailable'}`
(`agent-sessions-unreadable`), never an empty list passed off as fact.
It filters on `job` (the last turn's `jobId` equals it; a session with
no recorded turn cites no job and never matches), `id` (the `sesn_…`
id — the item's own id evidence, this store's analog of an envelope
wire id), `contains` (the scrubbed agent/environment labels, last-turn
job id and queue status — never the session id), `since`/`before`
(`updatedAt` on the shared `[since, before)` window), `key` (the
last turn's `jobId` names a feed job the claim key provably blocks —
the same `busWorkFeedJobIdsBlockedByKey` join the unified inbox's
`agent-sessions` `jobIds` cite, resolved lazily over one feed read so a
feed that cannot complete leaves every session unproven) and `repo`
(the last turn's `jobId` names a feed job the repo provably scopes —
the same `busWorkFeedJobIdsInRepo` join over that one shared feed
read, conjunctive with `key` when both are set); every other
filter leaves the section whole — a session record is not a bus
envelope and carries no wire band, room, topic, sender pair, reply
citation, body kind, result outcome, thread label or exchange endpoint.
The session store is host-enrolled under
`$ASHLR_HOME/agent-sessions` like the peer plane and never relocated by
the digest's `root` override; `options.agentSessions.dir` (`{dir?:
string}`) is the scratch-root seam. The read never resumes, terminates
or rewrites a session — sessions coordinate resumable work and grant no
execution, claim, merge, push or dispatch authority; `phm sessions
resume` owns the retry.

`options.job` narrows the whole digest to one job id under the same
`busBodyJobMatch` citation rule the inbox/channel `job` filters apply —
a feed `jobId` body, a `worker-handoff` `taskId`, or the `job:<id>`
thread label — joined with the feed-id and board `itemId` identity
citations each section already makes: `jobs`/`announced` match feed job
ids, `claims` keep a row only when it provably relates — declared-key
overlap with an announced job (`claim.jobs`, present only on an ok feed)
or a resolved leased message whose body names the job (`message.jobIds`)
— `next`/`handoffs` filter the shared pending-work walk by
`busBodyJobMatch` (claimable `kind:'work'`/protocol-`task` receipts name
no job citation, so `next` comes back empty under `--job` while
worker-handoffs keep their `taskId` hits), `deadLetters` reports
honestly empty — a transport envelope's protocol-v1 body carries no job
citation the digest could prove — `contextReplies` apply
`busBodyJobMatch` to the reply body the same way, keeping only a reply
whose body cites the job —
`threads`/`awaiting`/`blocked` pass `job` into the one shared
conversations read, `wakes`/`inbox` pass it to `readAgentWakes`/
`readAgentInbox`, `mailbox` applies the same body predicate through
`BusMailbox.pendingFor`'s `match` argument (applied before `matched` and
`limit` count, so the filtered total is the filtered total), and `board`
passes it to `BusBoard.pendingFor`, which scopes the digest to threads
carrying a task whose `itemId` equals the job id — the fleet item and
bus job share the id namespace — with that thread's deliveries and
rollup riding along while `tasks` list only on the per-item citation.
The `seats` section keeps `node-job` handoff records whose ref is
the job id plus `bus-claim` records whose claim key provably overlaps one of
the announced job's declared claim keys — the same `claimKeysOverlap`
verdict `claim list --job` applies, decided on key text alone, so a `team:`
or `board:` key that parses to no claim kind cites nothing — read lazily
from the work feed only when a `bus-claim` record meets the filter and left
uncited when the feed cannot complete; seats left with no records drop out
of `matched`.
`sessions` keeps only the open checkpoint whose journal job id equals
it, delegating to the shared list filter, `coordination` reports
honest empties — a ledger record carries no job citation the digest
could prove — `workBoard` reports the same honest empty: a board
item's projected fields expose no job citation either, and `orgOutbox`
reports it too — an `org.membership` event carries no job citation the
projection exposes.
Every count stays the filtered total — `matched`/`open`/`truncated` all
measure the filtered sets — and a row whose job relation cannot be
proven (a scope-key claim, an unreadable feed, an unresolvable message)
stays out of the match rather than padding it.

`options.contains` narrows the whole digest to the rows whose displayed
descriptive text carries the needle — the same case-insensitive
substring rule every other bus `--contains` read applies, normalized
once through `busReadContains` and matched over scrubbed one-line
display text, never raw bodies, ids, claim keys as keys, statuses or
routing labels: `jobs`/`announced` match `busWorkFeedJobSearchText` (the
feed's own title/detail/dispatch haystack), `claims` keep a row only
when its displayed evidence carries the needle — a blocked announced
job's title or newest status detail (`claim.jobs`) or a resolved leased
message's summary, with a claim whose evidence cannot be read naming no
provable text — `next`/`handoffs` apply `busReadContainsMatch` to the
envelope body inside the shared pending-work walk, `contextReplies`
apply it to the reply body the same way, `deadLetters` match
the report's descriptive facts — failure reason, attempt count, original
kind and the dropped-payload flag, never the parties or original id,
which keep their own `from`/`channel`/`id` filters — `threads`/`awaiting`/
`blocked` pass `contains` into the one shared conversations read (member
-message subjects, the same query `agents conversations --contains`
serves), `wakes` pass it to `readAgentWakes`' `filter.contains`,
`inbox` passes it to `readAgentInbox`, `mailbox` ANDs
`busReadContainsMatch` into `BusMailbox.pendingFor`'s `match` predicate,
`board` passes it to `BusBoard.pendingFor` (deliveries match
`busBoardDeliveryText`, tasks and thread titles match theirs, and a
thread rollup survives on a matching title or a surviving member item —
with per-thread pending counts measuring matching items only and `peers`
still reporting board membership independent of the text filter), and
`seats` keeps only handoff records whose held-work `ref`/`branch`/`pr`
carries the needle — the only descriptive fields a seat record holds —
and `sessions` matches the checkpoint's lane, model, repo, signal kind,
tier and needs, `workBoard` matches the item's scrubbed state, channel,
missing-evidence and blocked-dependency text — never the envelope id,
routing labels, owner or receipt citation, which keep their own fields —
and `coordination` matches the scrubbed ledger message
bodies, proposal `repo`+`task` text and return receipt bodies — never
record ids or agent labels, and `orgOutbox` matches the event's
scrubbed role, tier, status, actor and envelope-id text — never the
revision or the ledger `at`. `channels` is registry context and
`sendGate` the outbound gate
verdict — neither is pending work — and both stay unfiltered like
`channels` does under `job`. Every count stays the filtered total, and a
row whose text cannot be proven never matches.

`options.since` narrows the whole digest to pending items whose recorded
time reaches the epoch-ms cutoff — the shared `--since` grammar and the
inclusive `>=` match every bus read applies (the wakes read's own
strictly-after boundary included, since the section delegates to it), so
a polling agent reads the delta since
its last check instead of re-reading the whole pending set; each section
keys on the timestamp its own store keeps: `claims` match the lease's
recorded `started` ISO (a null start is unknown and never matches),
`jobs`/`announced` match the feed job's `updatedAt`, `next`/`handoffs`
match the envelope `receivedAt` inside the shared pending-work walk (a
since-filtered handoff still sees its answer in the reply-citation
scan), `deadLetters` match the letter envelope's `receivedAt` the same
way, `contextReplies` bound the spool record's `preparedAt` — the reply's
only honest timestamp, the receipt time its never-published envelope
never earned — `threads`/`awaiting`/`blocked` pass `since` into the one shared
conversations read (thread `lastAt`, the same query
`agents conversations --since` serves), `wakes` pass it as `sinceAt` to
`readAgentWakes` — the same boundary `agents bus wakes --since` serves —
`inbox` passes it to `readAgentInbox`, `mailbox` ANDs
`acceptedAt >= since` into `BusMailbox.pendingFor`'s `match` predicate,
`board` passes it to `BusBoard.pendingFor` (deliveries match `createdAt`,
tasks never match for want of a recorded time, and a thread rollup lists
only while a surviving delivery remains), `sessions` match the
journal's latest revision `at`, `coordination` bounds each ledger
record's own `at`, `workBoard` bounds each request's `receivedAt` on
the same inclusive `>=` rule, `orgOutbox` bounds the ledger entry's
recorded `at` the same way, and `seats` stays unfiltered —
a pending handoff record's `createdAt` stamps the plan read instant, not
the held work's age, so no per-record recency exists to filter on.
`channels` is registry
context and `sendGate` the outbound gate verdict — both stay
unfiltered like they do under
`job`/`contains`. A pending item older than the cutoff is still pending
but is not new; every count stays the filtered total, and an item whose
store keeps no timestamp never matches — the same "unknown stays out"
rule the unified inbox's `--since` applies.

`options.before` narrows the whole digest to pending items whose recorded
time is strictly below the epoch-ms cutoff — the exclusive upper bound
every bus read's `--before` shares on the same grammar — composing with
`options.since` into one `[since, before)` window (lower inclusive, upper
exclusive, an item stamped exactly at either bound excluded from the
excluded side) so "what was pending before time T" and "what changed in
the window" are one filtered digest. Each section keys on the same
per-store timestamp `since` uses: `claims` match the lease's recorded
`started` ISO strictly below the cutoff (a null start is unknown and
never matches), `jobs`/`announced` match the feed job's `updatedAt`,
`next`/`handoffs` match the envelope `receivedAt` inside the shared
pending-work walk (a before-filtered handoff still sees its answer in
the reply-citation scan), `deadLetters` match the letter envelope's
`receivedAt` the same way, `contextReplies` bound the spool record's
`preparedAt` on the same exclusive upper bound, `threads`/`awaiting`/`blocked` pass `before`
into the one shared conversations read (thread `lastAt`, the same query
`agents conversations --before` serves), `mailbox` ANDs
`acceptedAt < before` into `BusMailbox.pendingFor`'s `match` predicate,
and `board` passes it to `BusBoard.pendingFor` (deliveries match
`createdAt`, tasks never match for want of a recorded time). `inbox`
and `wakes` delegate both bounds to their shared reads —
`readAgentInbox`'s `before` on `receivedAt` and `readAgentWakes`'s
`filter.before` on the hint's queue time — each the same exclusive
upper bound every other bus read's `--before` applies, so the cutoff
reaches them like every other section; `sessions` bound the journal's
latest revision `at` on the same `[since, before)` window,
`coordination` bounds each ledger record's own `at` the same way,
`workBoard` bounds each request's `receivedAt` on the same exclusive
window, `orgOutbox` bounds the ledger entry's recorded `at` the same
way, while
`channels`, `sendGate` and `seats` carry no
per-item historical timestamp at all and stay unfiltered. Every count
stays the filtered total, and an item whose store keeps no timestamp or
is stamped at or after the cutoff never matches — the same "unknown
stays out" rule the other time bound applies.

`options.priority` narrows the whole digest to pending items stamped
with that exact P0..P3 band — the same match every bus read's
`--priority` applies — across the sections whose items carry a wire
band: `next`/`handoffs` keep envelopes of that priority inside the
shared pending-work walk, `contextReplies` keep reply envelopes of that
band, `deadLetters` keep reports on letter envelopes
of that band (the letter copies the original's priority, so the band is
the lost mail's own), `inbox` passes it to `readAgentInbox`,
`mailbox` ANDs `envelope.priority === priority` into
`BusMailbox.pendingFor`'s `match` predicate, `wakes` pass it to
`readAgentWakes`' `filter.priority` (the resolved referent's band —
`unresolved`/`unknown` referents never match), and `claims` keep only
message claims whose resolved leased envelope reports that band
(`claim.message.status === 'resolved'` and `message.priority` equal) —
a claim with no resolved message, a scope-key claim or an
unresolvable/unreadable lease names no provable band and never lists,
the same "unknown stays out" rule the `job` filter applies, and
`workBoard` keeps requests whose envelope reports that band — the same
`envelope.priority` equality the board read's own `--priority` applies
inside its bounded scan.
`jobs`/`announced` (feed jobs carry no wire band in the projection),
`threads`/`awaiting`/`blocked` (a thread mixes bands), `board` (board
rows carry no per-item band), `channels`, `sendGate`, `orgOutbox`, `sessions`,
`coordination`
and `seats` stay
unfiltered —
registry context, gate verdicts and band-less projections, like
`channels` under every
filter. Every count stays the filtered total, and a row whose band
cannot be proven never matches.

`options.channel` narrows the whole digest to pending items provably
addressed to `group:<name>:*` of one bus channel — the same room prefix
every bus read's `--channel` matches, validated by the strict
channel-name grammar and matched as a raw `to` prefix that needs no
registry and never widens on unknown state: `jobs`/`announced` keep
announcements whose `to` carries the prefix (the feed `--channel`
rule), `next`/`handoffs` keep envelopes whose `to` carries it inside
the shared pending-work walk (a channel-filtered handoff still sees
its answer in the reply-citation scan), `contextReplies` keep reply
envelopes whose `to` carries the prefix, `deadLetters` keep reports
whose ORIGINAL `to` carries the prefix — the room the lost mail was
bound for, matched on the kept routing label rather than the letter's
own `bus.dead-letter` address — `claims` keep only message
claims whose resolved leased envelope's `to` carries it — a claim
with no resolved message, a scope-key claim or an unresolvable/
unreadable lease names no provable room and never lists, the same
"unknown stays out" rule `priority` applies — `threads`/`awaiting`/
`blocked` keep threads whose latest message — the wait's own
recipient for waiting threads, the block report's recipient for
blocked ones — is addressed to the room, `wakes` pass `channel` to
`readAgentWakes`' `filter.channel` (the hint's own `to` prefix),
`inbox` passes it to `readAgentInbox` (the member-channel rule — a
room the agent does not belong to simply has no mail to show), and
`mailbox` ANDs the `to` prefix into `BusMailbox.pendingFor`'s `match`
predicate, and `workBoard` keeps requests whose `to` carries the
`group:<name>:` prefix — a request naming no provable `to` never
listing. `board`, `channels`, `sendGate`, `orgOutbox`, `sessions`,
`coordination`
and `seats`
carry no per-item
room in
their projections and stay unfiltered, like they do under `priority`.
Every count stays the filtered total, and a row whose room cannot be
proven never matches.

`options.from` narrows the whole digest to pending items provably sent
by the named agent — the same sender rule every bus `--from` read
applies, validated by the printable-label bound and matched through
`agentRefAddressMatcher` identity-label matching (an unresolvable ref
or unreadable registry keeps exact-label matching, never widened):
`jobs`/`announced` keep announcements whose `owner` resolves to the
ref — the announcer is the sender of a `work.post`, matched by the
same `busWorkFeedOwnerMatcher` the feed `--owner` filter applies —
`next`/`handoffs` keep envelopes whose `from` the matcher accepts
inside the shared pending-work walk, `contextReplies` keep reply
envelopes whose `from` the matcher accepts, `deadLetters` keep reports whose
ORIGINAL `from` the matcher accepts — the sender the lost mail carried,
a report naming no original `from` never listing, the same "unknown
stays out" rule — `mailbox` ANDs the `from` match
into `BusMailbox.pendingFor`'s `match` predicate on the envelope's own
`from`, `claims` keep only message claims whose resolved leased
envelope's `from` matches — a claim with no resolved message, a
scope-key claim or an unresolvable/unreadable lease names no provable
sender and never lists, the same "unknown stays out" rule `priority`
applies — `threads`/`awaiting`/`blocked` pass `from` into the shared
`readAgentConversations` query's own member-message sender filter so a
thread survives on any member message the matcher accepts, `wakes`
passes it to `readAgentWakes`' `filter.from` and `inbox` to
`readAgentInbox`'s `from`, and `board` passes a `BusBoardSenderFilter`
to `BusBoard.pendingFor`/`pendingAll`'s new trailing `sender` argument
— deliveries keep only posts whose `sender` peer label the matcher
accepts while tasks, which record no author, never match under `from`
and thread rollups keep only while a surviving delivery or task
remains. `coordination` keeps only ledger records whose recorded sender
label equals the ref exactly — message `from` fields and return `agent`
labels, proposals carrying no sender never matching — the same
exact-label rule `phm fleet coordination inbox --from` applies, never
resolved through the bus registry, `workBoard` keeps requests whose
`from` label the matcher accepts — a request naming no provable `from`
never listing — while `sessions` checkpoints, `seats`
handoff records, `orgOutbox` events, `channels` and `sendGate`
carry no per-record
sender in their projections and stay unfiltered, like they do under
`priority`. Every count stays the filtered total, the result echoes
`from`, and a row whose sender cannot be proven never matches.
`options.excludeFrom` inverts the same match — a section keeps an item
unless its sender evidence resolves to the excluded ref, so a sender
that cannot be proven excluded is never dropped: `jobs`/`announced`
keep announcements whose `owner` does not resolve to the ref,
`next`/`handoffs`/`mailbox` keep envelopes whose `from` the matcher
does not accept for the excluded ref, `contextReplies` drop reply
envelopes whose `from` resolves to the excluded ref, `deadLetters` drop only reports
whose ORIGINAL `from` resolves to the excluded ref — a report naming
no provable original sender stays listed — `claims` keep only resolved
message claims whose leased envelope's `from` does not match (the same
"unknown stays out" rule — a claim with no provable sender never
lists), the thread sections pass `excludeFrom` into the shared
conversations read, `wakes`/`inbox` pass it to their own reads, and
`board` deliveries drop posts whose `sender` resolves to the excluded
ref while board tasks stay listed — nothing proves a task came from
the excluded sender — `coordination` drops only ledger records
whose recorded sender label equals the excluded value, proposals
carrying no sender staying listed, and `workBoard` drops requests
whose `from` label resolves to the excluded ref — a request naming no
provable `from` stays listed. The two compose in the same
include-then-exclude
order every bus read applies — a sender both included and excluded
matches nothing; every count stays the filtered total, and the result
echoes `excludeFrom`.

`options.with` narrows the whole digest to the two-way exchange the
agent and one peer name — the same pairwise rule `readAgentInbox`'s
`with`, `readAgentConversations`' `agent`+`with` and `phm messages
--with` apply: an item lists only when its exchange endpoints provably
pair an agent-identity label with the peer's labels in either
direction, a `group:` room address never standing as either side, and
an item naming no provable endpoint pair never listing — unknown stays
out, never a widened match. The peer ref resolves through the registry
through the same `agentRefAddressMatcher` identity-label rule `from`
applies, an unresolvable ref keeping exact-label matching and never
widening. `jobs`/`announced` keep announcements whose `owner`/`to`
labels pair the two identities in either direction; `next`/`handoffs`/
`mailbox` keep envelopes whose `to` is the agent's own identity label
while `from` matches the peer, or the reverse — a room-addressed `to`
never pairing; `contextReplies` apply the same pairwise verdict to the
reply's own `to`/`from`; `deadLetters` apply the same verdict to the ORIGINAL
`to`/`from` the lost mail carried, a report naming no provable pair
never listing; `claims` keep only resolved message claims whose leased
envelope's endpoints pair the two — a scope-key claim or an
unresolvable lease names no provable pair and never lists; `wakes` and
`inbox` pass `with` to their own reads' exchange filters;
`threads`/`awaiting`/`blocked` pass `agent`+`with` into the one shared
`readAgentConversations` query, which keeps a thread only while a
member message pairs the two; `coordination` keeps only ledger
messages and pending returns whose recorded `from`/`to` labels pair
the agent's own labels with the peer exactly, proposals carrying no
endpoints reporting honestly empty; `board` deliveries keep posts
whose `sender` peer label matches — the recipient is always the
agent's own label — composed into the same sender slot `from` fills,
while board tasks and thread rollups, which record no endpoints,
never match under a positive `with` the same way they drop under
`from`; `workBoard` keeps requests whose recorded `from`/`to`
endpoints pair the agent's own labels with the peer's in either
direction — a request the agent meets only through a third party or
a room names no agent↔peer pair and never lists. `sessions`, `channels`,
`sendGate`, `orgOutbox` and `seats` carry no exchange endpoint
pair in their projections and stay unfiltered, like they do under
`from`; every count stays the filtered total, the result echoes `with`,
and an invalid peer ref is refused before any store read.

`options.bodyKind` narrows the whole digest to pending items whose body
carries that exact kind discriminator — the same `busBodyKind` match
every bus read's `--body-kind` applies (the body's own `kind`, else
`protocol.kind`, `type` or `schema`; exact and case-sensitive, a body
carrying none never matching), validated by the same printable-label
bound: `next`/`handoffs`/`mailbox` keep envelopes whose body reports
that kind inside the shared pending-work walk and `BusMailbox.pendingFor`'s
`match` predicate — claimable `work`/`task` receipts answer under
`work`/`task`, `worker-handoff` assignments under `worker-handoff`, and
kindless legacy mail never matches — `contextReplies` keep reply
envelopes whose body reports that kind the same way — `claims` keep only message claims
whose resolved leased envelope reports that kind (the resolved message's
own `bodyKind`, the same `busBodyKind` evidence its display field
carries; a claim with no resolved message, a scope-key claim or an
unresolvable/unreadable lease names no provable kind and never lists,
the same "unknown stays out" rule `priority` applies) — `inbox` passes
it to `readAgentInbox`'s `bodyKind`, `wakes` to `readAgentWakes`'
`filter.bodyKind` (the resolved referent's kind), `deadLetters` keep
reports whose ORIGINAL transport `kind` equals the value — the kind the
arrived mail's protocol-v1 body would report — and
`threads`/`awaiting`/`blocked` pass it into the one shared
`readAgentConversations` query's `bodyKind` (a thread survives on any
member message whose body carries it). `jobs`/`announced` keep the feed
jobs citing at least one retained receipt of that kind — the feed fixes
each citation slot's kind, so `work.post` keeps every job (each cites
its announcement), `work.status` keeps jobs a status receipt has moved
(`statusId` non-null), `work.result` keeps jobs a result receipt cites,
and any other kind is an honest empty match. `workBoard` keeps requests
whose body the `busBodyKind` rule accepts — the same own-field match
the board read's own `--body-kind` applies inside its bounded scan —
while `board`, `channels`, `sendGate`,
`sessions`, `coordination`, `orgOutbox` and `seats` carry no per-item retained body
in their
projections — board
post bodies are `{threadId, text}` records, session checkpoints keep no
retained envelope body, coordination ledger records keep no bus-envelope
body, org.outbox events are not yet posted envelopes and seat handoff
records keep
no per-record body — and stay unfiltered, like they do under `priority`.
Every count stays the filtered total, the result echoes `bodyKind`, and
a kind nothing on the bus carries is an honest empty match, never an
error and never a widened one.

`options.result` narrows the whole digest to pending items tied to a
`work.result` receipt reporting that one outcome — the same
`WORK_RESULT_OUTCOMES` vocabulary (`reserved`, `admitted`, `complete`,
`failed`) and kind-scoped `busBodyResultOutcome` own-field match every
bus read's `--result` applies, validated by that vocabulary rather than
the printable-label bound: `jobs`/`announced` keep the feed jobs whose
newest retained `work.result` citation carries that outcome — the feed's
own `--result` rule, where a job with no result receipt never matches —
`next`/`handoffs`/`mailbox` keep envelopes whose body is a `work.result`
reporting it inside the same shared pending-work walk and
`BusMailbox.pendingFor` `match` predicate (claimable `work`/`task`
receipts, `worker-handoff` assignments and every other body kind never
match, so those sections are provably empty under the filter),
`contextReplies` keep reply envelopes whose body is a `work.result`
reporting it the same way, `claims` keep only message claims whose resolved leased envelope's body
reports it (the resolved message's verbatim `resultOutcome`, absent when
the body is not a `work.result` or reports no outcome — a claim naming
no resolved message, a scope-key claim or an unresolvable/unreadable
lease names no provable outcome and never lists, the same "unknown stays
out" rule `priority` applies) — `inbox` passes it to `readAgentInbox`'s
`result` and `wakes` to `readAgentWakes`' `filter.result`, and the
`threads`/`awaiting`/`blocked` sections pass it into the one shared
`readAgentConversations` query's `result` — a thread survives on any
member message that is a `work.result` receipt reporting that outcome,
the same whole-thread member match `agents conversations --result`
applies — `deadLetters` report honestly empty, a transport envelope's
protocol-v1 bus body never being a `work.result` — while `workBoard`
keeps requests whose body is a `work.result` reporting it, the same
`busBodyResultOutcome` own-field match the board read's own `--result`
applies inside its bounded scan (the item's own `result` field stays
the classifier's verified-proof or blocked-dependency evidence, never
a wire outcome citation), and `board`, `channels`, `sendGate`,
`sessions`,
`coordination`, `orgOutbox` and
`seats`
carry no per-item result evidence the digest can prove — board post
bodies are `{threadId, text}` records, session checkpoints keep no
retained envelope body, coordination ledger records keep no
`work.result` citation, org.outbox events are not yet posted envelopes
and seat handoff records keep no
per-record body — and stay unfiltered, like they do under `priority`.
Every count stays the filtered total, the result echoes `result`, and an
outcome nothing on the bus reports is an honest empty match, never an
error and never a widened one.

`options.thread` narrows the whole digest to pending items tied to one
v2 conversation thread label — the same kind-scoped `busBodyThread`
own-field match every bus read's `--thread` applies (the `thread`
field a `note`/`context` body carries; every other body kind and a
note declaring none never matching), validated by the same
printable-label bound: `next`/`handoffs`/`mailbox` keep envelopes whose
body carries the label inside the shared pending-work walk and
`BusMailbox.pendingFor`'s `match` predicate — claimable `work`/`task`
receipts and `worker-handoff` assignments declare no thread label, so
those sections come back honestly empty — `contextReplies` keep reply
envelopes whose body carries the label the same way (a `note`/`context`
reply is exactly the body kind that declares one) — `claims` keep only message
claims whose resolved leased envelope's body carries it (the resolved
message's verbatim `thread`, absent when the body is no `note`/`context`
or declares none — a claim naming no resolved message, a scope-key
claim or an unresolvable/unreadable lease names no provable thread and
never lists, the same "unknown stays out" rule `priority` applies) —
`inbox` passes it to `readAgentInbox`'s `thread`, `wakes` to
`readAgentWakes`' `filter.thread` (the resolved referent's label), and
the `threads`/`awaiting`/`blocked` sections pass it into the one shared
`readAgentConversations` query's `thread` — a thread survives on any
member message whose declared conversation bucket equals the label, the
same whole-thread member match `agents conversations --thread` applies —
`deadLetters` report honestly empty, a transport envelope's protocol-v1
bus body declaring no thread label. `jobs`/`announced` keep no per-item
thread evidence — the feed's citing
receipts are strict `work.post`/`work.status`/`work.result` bodies that
carry no `thread` field — `board` post bodies are `{threadId, text}`
records whose `threadId` is the shared board's own thread namespace,
never a bus thread label — `workBoard` items expose no thread label in
the board projection — and `channels`/`sendGate`/`sessions`/`coordination`/`seats`/`orgOutbox`
carry no per-item
thread either, so those sections stay unfiltered, like they do under
`priority`. Every count stays the filtered total, the result echoes
`thread`, and a label nothing on the bus carries is an honest empty
match, never an error and never a widened one.

`options.repo` narrows the whole digest to pending items provably
scoped to one `owner/name` repo — the same `busWorkFeedRepoKey`
normalization and lowercase comparison every sibling bus read's
`--repo` applies (`work feed`, `work statuses`, `claim list`,
`claim-next`), validated by the same slug grammar so a malformed value
answers `invalid-repo` before any store read and the normalized key
echoes as `repo` on the ok result. `claims` keep a row only when
`busClaimRepoMatch` proves the claim's own scope — a `repo:`/`path:`/`pr:`
claim key naming the repo or a team claim's recorded `repo` target
equal case-insensitively — or, on a resolved message claim, the leased
body's own `work.post` `repo` or a declared repo-scoped claim key proves
it under `busBodyRepoMatch`/`claimKeyRepoMatch` (the resolved message's
`repo`/`claimKeys` evidence `BusWorkMineClaimMessage` now carries); a
claim naming neither never lists, the same "unknown stays out" rule
`key` follows — `jobs`/`announced` keep feed jobs whose announced
`repo` equals the key, `statuses` rows whose stored `repo` slug equals
it, `inbox` forwards it to `readAgentInbox`'s own `repo` filter,
`mailbox` decides each pending envelope's body under
`BusMailbox.pendingFor`'s `match`, `next`/`handoffs` come back honestly
empty (claimable `work`/`task` receipts and `worker-handoff`
assignments declare no repo), `deadLetters` decide on the original
retained body, `contextReplies` on the reply body, `peers` on each
admitted envelope's body under `busBodyRepoMatch`, `sessions` forward
it to `listSessionHandoffs`' `repo`, `workBoard` forwards it to
`listWorkBoard`'s `repo` inside the board read's own bounded window,
`coordination` keeps only proposals whose recorded `repo` equals the
key while `messages`/`returns` record no repo field and come back
honestly empty, `seats` keep `bus-claim` records whose ref
`claimKeyRepoMatch` places in the repo (`node-job` refs name a job id,
never a repo), `trail` keeps expired markers whose `claimKey`
repo-matches, `agentSessions`/`peerDispatch` keep records whose cited
job names a feed job `busWorkFeedJobIdsInRepo` proves in-repo — the
same lazy feed join `key` runs over the digest's one shared feed read,
conjunctive when both are set — and `wakes` keep hints whose resolved
referent provably scopes to the repo (claim-holder hints through the
statuses `repo`, `bus.send` hints through `busBodyRepoMatch`), while
`forum`/`subagents`/`orgOutbox`/`board` come back honestly empty the
same way they do under `key`. The `threads`/`awaiting`/`blocked`
conversation sections pass the normalized repo into the one shared
`readAgentConversations` query's `repo` — the same `busBodyRepoMatch`
verdict decomposed over each member message's verbatim `repo` slug and
declared claim keys, so a thread survives only when a member message's
body provably scopes to the repo, the same whole-thread member match
`agents conversations --repo` applies — `claimDrift` forwards the value to the shared drift read's `repo` join —
a drift row lists only when its envelope id resolves to a live retained
receipt whose body provably scopes to the repo — while `channels`,
`sendGate` and `busMirror` stay whole — the shared registry and gate
reads expose no repo-scoped filter a row's repo scope could be proven
through — the same "unknown stays unfiltered" rule every
section-scoped filter follows. Every count stays the filtered total, and a repo nothing on
the bus carries is an honest empty match, never an error and never a
widened one. `busWorkMineRepoKey(options)` is the exported normalizer
every repo-scoped section shares — `options.repo` through
`busWorkFeedRepoKey`, undefined when no repo filter is set — so the
digest's sections can never disagree on the key they compare against.

`options.status` narrows the digest's three job-derived sections —
`jobs`, `announced` and `statuses` — to the feed-job and registry rows
whose recorded work status is that one `WORK_STATUSES` member, the same
closed enum `work feed --status`, `work statuses --status`, `claim
list --status`, `work claims --status` and `claim-next`'s feed-job join
validate; a value outside the enum answers `invalid-status` before any
store read and the applied value echoes as `jobStatus` on the ok result
(`status` is the result's own discriminant, so the echo takes the
`jobStatus` name the sibling parsers already use for the `--status`
value).
`jobs` keeps only open-status feed jobs anyway (`queued`/`rescheduled`),
so a status outside those two answers an honest empty jobs list — the
claimable view never lists a running job — `announced` keeps the agent's
own non-terminal announcements recording it (`queued`, `rescheduled`,
`running`, `idle`, `blocked` or `failed`; `done`/`terminated` drop off
the section by design, so `done`/`terminated` answer an honest empty
announced list) and `statuses` keeps the durable registry rows
recording it — the same `row.status` equality `work statuses --status`
applies, the section's own non-terminal bound meaning a terminal status
answers an honest empty list there too. Every other section's
projection carries no work-status field the digest can prove — claims
are coordination leases, `next`/`handoffs`/`mailbox`/`contextReplies`
are envelope-level reads, and `board`, the thread sections, `sessions`,
`forum`, `peers`, `peerDispatch`, `trail`, `agentSessions`,
`orgOutbox`, `sendGate`, `busMirror`, `claimDrift`, `workBoard`,
`subagents` and `channels` have no feed-job or status-registry row to
scope — so those stay unfiltered, the same "unknown stays unfiltered"
rule `priority`/`channel` and `diverged` follow. Every count stays the
filtered total, and a status nothing on the bus carries is an honest
empty match, never an error and never a widened one.

`options.provider` narrows the same three sections to the feed-job and
registry rows announced for or recorded under that one `PROVIDERS`
member — the provider the `work.post` announcement declared for the
dispatch, the same closed enum `providerSchema` owns and the same
`job.provider`/`row.provider` equality `work feed --provider`, `work
statuses --provider`, `claim list --provider`, `work claims --provider`
and `claim-next --provider` apply; a value outside the enum answers
`invalid-provider` before any store read and the applied value echoes
as `provider` on the ok result. `jobs`/`announced` keep feed jobs whose
announced `provider` equals it and `statuses` keeps registry rows whose
recorded `provider` equals it — the same three sections `status`
scopes. Every other section's projection carries no provider field the
digest can prove — a claimable work or worker-handoff envelope declares
none, mail and thread items expose no `work.post` provider, and the
claims, board, session, forum, peer and context sections have no
feed-job row to scope — so those stay unfiltered, the same "unknown
stays unfiltered" rule `status`/`tier` follow. Every count stays the
filtered total, and a provider nothing on the bus carries is an honest
empty match, never an error and never a widened one.

`options.tier` narrows `jobs` and `announced` to the feed jobs whose
`work.post` announcement declared that one `WORK_TIERS` dispatch tier —
the same closed enum and `dispatch.tier` equality `work feed --tier`,
`work statuses --tier`, `claim list --tier`, `work claims --tier` and
`claim-next --tier` apply; a value outside the enum answers
`invalid-tier` before any store read, a job announcing no dispatch spec
declares no tier and never matches, and the applied value echoes as
`tier` on the ok result. `statuses` stays unfiltered under `tier`: the
durable registry row records status, provider, repo and claim keys but
not the announcement's dispatch spec — the same announcement-scoped
field `priority`, `channel` and `topic` carry that the section already
leaves whole — and every other section's projection likewise carries no
dispatch tier the digest can prove, so those stay unfiltered too. Every
count stays the filtered total, and a tier nothing on the bus declares
is an honest empty match, never an error and never a widened one.

`options.diverged` narrows the digest to the feed jobs whose newest
retained `work.result` citation diverges from the job's last status
move — the same `busWorkJobDivergedResult` verdict `work feed
--diverged`, `claim list --diverged`, `claim-next --diverged`, the
peers work-feed read and the unified inbox's reconciliation items
share: a terminal outcome (`complete`/`failed`) reported NEWER than
the job's `updatedAt` while the job still reads non-terminal, so the
dispatch already answered and only the announcer can post the
`work.status` that reconciles it. `jobs` and `announced` keep only the
flagged feed jobs — the verdict needs no claims join, reading each
job's own citations — while every other section stays unfiltered: a
`statuses` row is a registry record carrying no result citation, the
pending-work and mail sections are envelope-level reads, and the
board, thread, registry and context sections have no feed-job
projection at all, so no per-item divergence evidence exists for them
to prove — the same "unknown stays unfiltered" rule every
section-scoped filter follows. The marker rides every read, filter or
not: a `jobs`/`announced` item whose verdict fires carries
`diverged: true` (absent otherwise, never a `false` passed off as a
verdict) and its human line a trailing ` diverged`, so an unfiltered
digest still shows which feed jobs await reconciliation; an applied
filter echoes `diverged` in the result and the human header. Every
count stays the filtered total, and a feed with nothing diverged is
an honest empty match, never an error and never a widened one.

### Unified agent bus (RQ-BUS-UNIFY-1)

`src/core/agents/bus-identity.ts`: `stableAgentId(handle): string` (`agt_` + 20 hex),
`agentAddress(handle)`, `resolveAgent(registry, ref)`, `agentLabels(identity)`,
`agentIdentityRunsOnProvider(identity, provider)` (the `phm agents bus id
list --provider` read predicate: true when any runtime the identity recorded
runs on the provider — the whole card stays, never a narrowed runtime list —
so an identity that ran on several providers answers under each; seat
participants match on their own `provider` field and registry channels stay
unfiltered context),
`agentIdentityRunsOnCli(identity, cli)` (the `phm agents bus id
list --cli` read predicate: true when any runtime the identity recorded ran
on the CLI — the same whole-card rule — while seat participants carry no
cli and stay unfiltered context beside the channels),
`agentIdentityContainsMatch(identity, needle)` and
`agentParticipantContainsMatch(participant, needle)` (the `phm agents bus
id list --contains` read predicates: `needle` arrives already normalized
by `busReadContains` and each name field is normalized the same way — an
identity matches when the needle is a case-insensitive substring of any
label `agentLabels` reports or its display name, a participant when it is
a substring of its participantId or displayName; the CLI narrows the
channels section by channel name under the same `channel list --contains`
rule, and a rejected needle answers `invalid` before the store is read),
`agentIdentityKeys(options?)`,
`agentRefAddressMatcher(ref, registry, identityOf?)` (the read-filter
predicate every caller-supplied agent ref shares — `inbox`/`channel read`
`from`/`excludeFrom`, `comms bus read|watch` `--to`/`--from`/`--exclude-from`,
`fleet bus-follow` `--from`/`--exclude-from`, `fleet_bus_inbox`'s `to`/`from`/
`excludeFrom`, the classified-messages reads' `to` (`phm messages`,
`phm agents messages`, `phm bus recent`, `phm fleet map messages`,
`phm fleet messages`, their API params and the `fleet_agent_messages` MCP
`to`), the conversations read's `to` (`phm agents conversations --to`,
its `/api/verse/fleet/control/agent-conversations` `to` param and the
`fleet_agent_conversations` MCP `to` — member-level, whole threads),
the work-feed `--owner` announcer match and request/handoff
correlation refs: the literal ref or any label of the identity `resolveAgent`
proves it to be — the ref itself never case-folds, so a spelling like `Devin`
naming no registered label keeps exact-label matching rather than inheriting
handle `devin`'s label set, while envelope-side labels still fold exact-first
then lowercase through `identityOf`, defaulting to `identityKeysFor(registry)`;
an unreadable registry or unresolvable ref matches the literal ref only, so
unknown identity state never widens a filter),
`agentPendingAddressMatcher(ref, registry)` (the shared addressed-to-agent
predicate the `bus next` claim scan and the `work mine` next/handoffs
sections apply: the literal ref or any label of its resolved identity, or a
`group:<channel>:<topic>` address of a registry channel the identity belongs
to — minus channel posts the identity sent itself; an unreadable registry
passed as undefined or a ref resolving to no identity contributes no channels
and no labels beyond the literal ref, so matching never widens on unknown
state; the predicate takes the envelope's `to` and `from` labels),
`RESERVED_PREFIXES` (the `agent:`/`group:`/`dm:`/`handoff:` label prefixes no
alias and no label post may claim),
`readAgentRegistry(options?)`, `registerAgentIdentity(input, options?)`,
`createAgentChannel(input, options?)`, `joinAgentChannel(name, agent, options?)`,
`leaveAgentChannel(name, agent, options?)`. Results are status objects
(`created|updated|unchanged`, or `invalid|conflict|full|not-found|unavailable|retryable`
with a `reason`); they never throw for bad input or storage faults.

`src/core/agents/bus-unified.ts`: `sendDirectMessage`, `postChannelMessage`,
`postChannelHeartbeat`, `postLabelMessage`, `sendHandoff`, `sendWakeRequest`, `announceWork`,
`updateWorkStatus` (all `Promise<UnifiedSendResult>`: `posted|duplicate` with `id`,
`cursor`, `to`, `wake`, or a refusal with `reason`; the posted shape may also
carry `claimHoldersWoken`, `claimHolders` and `statusRecorded`; the three conversational sends accept `replyTo`,
stamped as the body's `inReplyTo` citation after the same printable-label
check `thread` gets, and `kind` — `note` or `context`, the v2 conversational
body kind `postLabelMessage` already exposed, now shared by all three so a
DM or channel post can carry reference material too; `postChannelHeartbeat`
takes `{from, channel, topic?, state, id?}` and posts the fixed
`{kind:'group.presence', state}` observation at P3 with the five-minute
presence TTL to `group:<channel>:<topic>` (default `general`) under the
same registered-sender and channel-membership gate `postChannelMessage`
applies — the member named is always the sender's own `agent:<handle>`
label, `state` is `online`|`offline`, and priority/ttl/wake inputs do not
apply), `readAgentInbox(ref, {after, limit, thread?, from?, excludeFrom?, with?, priority?, kind?, job?, matched?, since?, before?, channel?, topic?, contains?, inReplyTo?, id?, bodyKind?, result?, key?, repo?}, options?)`
(`thread` keeps only `note`/`context` bodies carrying that v2 thread label,
`from` filters by sender through identity-label matching, an unresolvable ref
keeping exact-label matching, `excludeFrom` drops mail sent under every
registered spelling of one identity through the same matcher — an
unresolvable ref keeping exact-label matching — composing with `from` so a
sender both included and excluded matches nothing, `with` keeps only the
two-way exchange the addressed agent and one peer name — the peer's labels
on the sender side against the agent's own labels on the addressed side,
the same pairwise rule `phm messages --with` and `agents conversations
--with` apply, so channel posts and channel-addressed handoffs whose `to`
is a room address never match while every `dm`, `legacy` and
label-addressed `handoff` the peer sent remains — the ref resolving through
the same `agentRefAddressMatcher` with an unresolvable ref keeping
exact-label matching, `priority` keeps only envelopes stamped
with that exact P0..P3 band — the same match `comms bus read --priority`
applies, `kind` keeps only one delivery kind — `dm`, `channel`,
`handoff` or `legacy`, the same kind each inbox row reports, and `channel`
keeps only mail addressed to `group:<name>:*` of one registry channel the
agent belongs to — channel posts and channel-addressed handoffs alike,
matched on the delivery address rather than the reported kind, so it
composes with `kind` and a channel the agent is not a member of simply
has no mail to show; `topic` keeps only mail whose `to` parses to that
exact topic component of a well-formed `group:<room>:<topic>` address —
the same `groupAddressTopicOf` verdict `phm messages --topic`, `channel
read --topic` and the wakes reads apply, grammar-validated by the shared
channel-name rule, room-agnostic like `channel`'s prefix but narrowed to
the topic segment so it composes with `channel` into one room AND one
topic, decided on the delivery address alone so it needs no registry,
counted inside the store-wide `matched` scan, and a DM, legacy label or
deeper `group:` address that parses to no topic never matching; `job` keeps
only mail that names one job — a `work.post`/`work.status`/`work.result`/`wake`
body declaring that `jobId`, a `worker-handoff` assigning that fleet job id
through `taskId`, or a `note`/`context` body carrying the
`job:<id>` v2 thread label, the same bucket the messages and conversations
projections group under `job:<id>`; `since` keeps only mail received at
or after that epoch-ms cutoff — the same inclusive `receivedAt >= since`
match `phm messages --since` applies; `before` keeps only mail received
strictly before that epoch-ms cutoff — the exclusive upper bound every
bus read's `--before` applies — composing with `since` into one
`[since, before)` window on `receivedAt`; `contains` keeps only mail whose
scrubbed one-line summary — the same text the frame renders per row —
carries the needle as a case-insensitive substring, matching the rendered
summary rather than the raw body so a secret-shaped value stays
unfindable; `inReplyTo` keeps only mail whose object body cites that
envelope id through its own `inReplyTo` field — the shared
`busBodyInReplyToMatch` own-property exact match, never the `replyTo`
alias or a substring — so "which of my pending mail answers envelope X"
is one filtered read; `id` keeps only the row whose own wire id is
strictly equal to the value — the same exact-envelope match `comms bus
read|watch --id`, `fleet bus-follow --id` and `fleet_bus_inbox`'s `id`
apply, never a substring or a body citation — so "is envelope X still
pending for me" is one filtered read; `bodyKind` keeps only mail whose
body carries that discriminator — the same one `busBodySummary` switches
on, read verbatim by `busBodyKind`: the v2 `kind` (`note`, `context`,
`work.post`, `work.result`, `wake`, `worker-handoff`, …), else a
bus-transport v1 `protocol.kind`, else the `type`/`schema` a kindless
notice keys on — matched exactly and case-sensitively like every other
own-field filter, an unrecognized but printable value an honest empty
match and a body with no discriminator never matching, so "only the
`work.post` announcements" or "only `worker-handoff` assignments" is one
filtered read; `key` keeps only mail whose body declares a claim key
overlapping the query — the same `busBodyClaimKeyMatch`/`claimKeysOverlap`
verdict `comms bus read|watch --key`, `fleet job --bus --key`,
`fleet_bus_inbox`'s `key` and `claim list --key` apply, read verbatim
through `busBodyClaimKeys` (a `work.post` body's `claimKeys` list, a
`work.result`/`work.claim`/`work.release` body's own `claimKey`; every
other body kind declares none and never matches) — the value taking the
v2 claim-key grammar `parseClaimKey` owns (wider than the
printable-label bound: a `path:` glob may run to 256 chars and carry
spaces), a malformed key answering `invalid`, never an error or a
silently widened match; `repo` keeps only mail whose body provably
scopes to that `owner/name` repo — the same `busBodyRepoMatch` verdict
every bus read's `--repo` applies (a `work.post` body's own `repo`
slug equal case-insensitively, or any claim key the body declares
repo-scoped to it under `claimKeyRepoMatch`; every other body kind
names no repo and never matches), the value normalized through
`busWorkFeedRepoKey` like every sibling `--repo` read, a malformed
slug answering `invalid` the same way; `matched: true` scans the whole retained store
and returns `matched`, the count of every filter-matched row, while
`messages` still caps at `limit` and `omitted` reports the matched rows
beyond the shown page — 0 when every match is shown; `group.presence`
heartbeats are observations
with their own read and never appear as mail of any kind; claimable work and
worker-handoff items
additionally carry `held`/`holder` — the same hold evidence
`readBusEnvelopeById` reports, read once per page, `held` null when a hold
store cannot be read — and items whose body declares a `jobId`
(`work.post`, `work.status`, `work.result` or `wake`) additionally
carry `job` (`BusEnvelopeLookupJob`), the live feed state of the job
they cite resolved through the same feed read and job mapping
`readBusEnvelopeById` applies — one claims-joined feed read per page, only
when a returned message cites a jobId, so the citation answers where its
job stands (status, claim coverage, `job:null` on an orphaned citation, or
the feed's own refused/unavailable state) without a `show` per message),
`readAgentWakes(ref, sinceAt, options?, filter?)` (the ok page carries `scope` —
`'identity'` when the ref resolved through the registry and every spelling
that resolves to that identity — exact label first, then lowercase — plus
its member channels matched, `'label'` when the ref
resolved to no identity and only hints whose `to` is the queried label
verbatim matched, the same exact-label fallback the claim/next/owner
filters keep so bare coordination labels like claim-owner fan-out targets
stay readable; `agent` reports the resolved handle or the queried label —
plus `matched`,
every hint the bounded queue tail accepted for the agent before its row
cap, `truncated`, true when the 256 KiB observation window or the cap
cut matches beyond the returned slice — `matched` is then a lower bound,
never a proven total — and `skipped`, the verified count of damaged
queue rows the observed tail window held (malformed lines, non-wake
shapes and torn tails — 0 on a clean or verified-missing queue), so a
partial hint page never passes as complete coverage; claim-holder `wh-…` hints additionally carry
`claimHolder` — the live terminal `work.status` receipt re-derived as the
hint's citation as `{statusId, jobId, status, detail?}`, `'unresolved'`
when no live receipt reproduces it, `'unknown'` when the bus store cannot
be read; every other `bus.send` hint additionally carries `message` — the
live envelope its id refers to, `resolved` with the receipt's summary,
priority, sender handle, channel and the same `held`/`job` evidence an
inbox row reports for claimable work or a `jobId` citation, `'unresolved'`
when the store was read and holds no live envelope with that id, `'unknown'`
when the store cannot be read; `filter.job` keeps only hints that provably
name one job — the same `busBodyJobMatch` rule the inbox/channel `job`
filters apply, decided on the resolved referent (a feed `jobId` citation,
a `worker-handoff` `taskId` or a `job:<id>` thread label) or on the
`jobId` a claim-holder hint's citing status carries, with `unresolved`/
`unknown` referents never matching, `matched` counting the proven matches
on the resolved page, an unreadable bus store answering `unavailable`
rather than an empty page, and a malformed job id answering `invalid`;
`filter.contains` keeps only hints whose resolved referent text — a
`bus.send` hint's live message summary or a claim-holder hint's citing
`work.status` detail, the same scrubbed one-line text the row reports —
carries the normalized needle as a case-insensitive substring, with
`unresolved`/`unknown` referents never matching (they name no provable
text), `matched` counting the proven matches on the resolved page, an
unreadable bus store answering `unavailable`, and a malformed contains
value answering `invalid`;
`filter.from` keeps only hints whose recorded `from` label matches one
agent through the same `agentRefAddressMatcher` identity-label rule
`readAgentInbox`'s `from` applies — a handle, `agent:<handle>`, stable id
or alias matching every label of that identity, an unresolvable ref
keeping exact-label matching — over the hint row's own `from` (the
triggering envelope's sender on a `bus.send` hint, the posting identity's
`agent:<handle>` on a claim-holder `wh-…` hint), with a malformed sender
filter answering `invalid`; `filter.excludeFrom` drops hints sent under
every registered spelling of one identity through the same matcher and
exact-label fallback, composing with `from` so a sender both included
and excluded matches nothing — the drop runs inside the queue-tail
match, so `matched` stays the count the whole filter set accepts, with a
malformed exclusion answering `invalid`; `filter.to` keeps only hints
addressed to one ref through the same `agentRefAddressMatcher`
identity-label rule `filter.from` applies on the sender side — a handle,
`agent:<handle>`, stable id or alias matching every label of that
identity, an unresolvable ref or unreadable registry keeping
exact-label matching — decided on the hint row's own `to` label inside
the same queue-tail match, so it needs no referent resolution, counts
in `matched` with the rest, composes with the addressee scope (on the
addressed read it intersects the agent's own addressing, so a different
addressee is an honest empty page) and with every other filter, with a
malformed addressee answering `invalid`; `filter.with` keeps only the
two-way exchange the addressee and one peer name — the same pairwise
rule `readAgentInbox`'s `with` applies, decided on the hint row's own
`to`/`from` endpoints: the `to` must resolve to the queried identity's
label (a member-channel `group:` address is a room, never the peer —
the inbox's addressed-to rule — and under label scope the literal `to`
label stands in) and the `from` must match the peer's registered
labels through the same `agentRefAddressMatcher` identity-label rule,
an unresolvable peer ref keeping exact-label matching and unknown
identity state never widening — the verdict needs only the queue row,
so it counts inside the queue-tail match like `from`/`channel`, never
fails closed on an unreadable bus store, and a malformed peer answers
`invalid`; `filter.channel` keeps only
hints whose own `to` label sits under `group:<name>:*` — the same room
prefix `readAgentInbox`'s `channel` and `phm messages --channel` match,
grammar-validated by the shared channel-name rule and decided on the
hint's address alone, so it needs no referent resolution, composes with
the addressee scope (a per-agent read narrows to one room's hints for
that agent) and with every other filter, `matched` counting it inside
the queue-tail match, a name no hint addresses matching nothing rather
than erroring, and a malformed channel name answering `invalid`;
`filter.topic` keeps only hints whose own `to` label parses to that
exact topic component of a well-formed `group:<room>:<topic>` address —
the same `groupAddressTopicOf` verdict `readAgentInbox`'s `topic` and
`phm messages --topic` apply, grammar-validated by the shared
channel-name rule and decided on the hint's address alone so it needs
no referent resolution, composes with the addressee scope and with
`channel` into one room AND one topic, `matched` counting it inside
the queue-tail match, a topic no hint addresses matching nothing rather
than erroring, and a malformed topic answering `invalid`;
`filter.priority` keeps only
hints in one exact P0..P3 band — the same match every other bus read's
`--priority` applies — decided on the resolved referent's own band (the
live message a `bus.send` hint points at, or the citing `work.status`
receipt's band behind a claim-holder `wh-…` hint), with
`unresolved`/`unknown` referents never matching, `matched` counting the
proven matches on the resolved page, an unreadable bus store answering
`unavailable`, and a band outside P0..P3 answering `invalid`;
`filter.thread` keeps only hints whose resolved referent is a
`note`/`context` body carrying that v2 thread label — the same
`busBodyThread` own-field match the inbox and channel reads' `thread`
apply to the message a hint refers to — with claim-holder `wh-…` hints
never matching (a `work.status` receipt carries no thread label) and
`unresolved`/`unknown` referents never matching, `matched` counting the
proven matches on the resolved page, an unreadable bus store answering
`unavailable`, and a malformed label answering `invalid`;
`filter.inReplyTo` keeps only hints whose resolved referent body cites
that envelope id through its own `inReplyTo` field — the same
own-property exact match the inbox/channel `inReplyTo`, `phm messages
--in-reply-to`, `comms bus read|watch --in-reply-to`, `fleet
bus-follow --in-reply-to` and `fleet_bus_inbox`'s `inReplyTo` apply,
never the `replyTo` alias or a substring — with claim-holder hints and
`unresolved`/`unknown` referents never matching under the same
unreadable-store/`matched` rules, and a malformed id answering
`invalid`;
`filter.bodyKind` keeps only hints whose resolved referent body carries
that exact kind discriminator — the same `busBodyKind` match the
inbox/channel `bodyKind` filters apply, decided on the resolved
referent (the v2 `kind` field, a `worker-handoff` assignment, a
bus-transport v1 `protocol.kind` or a `type`/`schema` notice
discriminator, exact and case-sensitive) — with a resolved claim-holder
`wh-…` hint matching only `work.status` (its citing receipt provably
carries that kind) and `unresolved`/`unknown` referents never matching,
`matched` counting the proven matches on the resolved page, an
unreadable bus store answering `unavailable`, and a malformed value
answering `invalid`;
`filter.result` keeps only hints whose resolved referent is a
`work.result` body reporting that one outcome — the same
`WORK_RESULT_OUTCOMES` codes and kind-scoped `busBodyResultOutcome`
own-field match the inbox/channel `result` filters apply, decided on
the resolved referent — with a claim-holder `wh-…` hint never matching
(its citing receipt is a `work.status` body, which provably reports no
result outcome) and `unresolved`/`unknown` referents and a `work.result`
carrying no outcome or one outside the vocabulary never matching,
`matched` counting the proven matches on the resolved page, an
unreadable bus store answering `unavailable`, and an outcome outside
`WORK_RESULT_OUTCOMES` answering `invalid`;
`filter.key` keeps only hints whose resolved referent provably declares
a claim key overlapping that v2 claim key — the same
`busBodyClaimKeyMatch`/`claimKeysOverlap` verdict every bus read's `key`
filter applies: an ordinary `bus.send` hint matches when the live
message it points at declares an overlapping key (a `work.post` body's
`claimKeys` entry or a `work.claim`/`work.release`/`work.result` body's
own `claimKey`), and a resolved claim-holder `wh-…` hint matches when
the job its citing `work.status` names declares an overlapping key in
the durable statuses registry — the same `claimKeys` `work statuses
--key` reads, joined once per page only when the page holds a resolved
holder hint — with `unresolved`/`unknown` holders and messages never
matching, `matched` counting the proven matches on the resolved page,
an unreadable bus store answering `unavailable` and an unreadable
coordination store failing the read closed the same way when a
resolved holder hint needs the statuses join, and a value
`parseClaimKey` rejects answering `invalid`;
`filter.repo` keeps only hints whose resolved referent provably scopes
to one `owner/name` repo — the same `busBodyRepoMatch` verdict and
`busWorkFeedRepoKey` normalization every bus read's `--repo` applies:
an ordinary `bus.send` hint matches when the live message it points at
provably scopes to the repo (a `work.post` body's own `repo` slug equal
case-insensitively, or any claim key the body declares repo-scoped to
it), and a resolved claim-holder `wh-…` hint matches when the job its
citing `work.status` names records that repo in the durable statuses
registry — the same `row.repo` `work statuses --repo` reads, joined
once per page only when the page holds a resolved holder hint — with
`unresolved`/`unknown` holders and messages and bodies or rows naming
no repo never matching, `matched` counting the proven matches on the
resolved page, an unreadable bus store answering `unavailable` and an
unreadable coordination store failing the read closed the same way
when a resolved holder hint needs the statuses join, and a value
outside the `owner/name` slug grammar answering `invalid`;
`filter.referent` keeps only hints whose own resolution verdict equals
the given state — the same verdict the row's `message` and `claimHolder`
annotations report — a `bus.send` hint's verdict its `message` status
(`resolved` while the triggering envelope is retained, `unresolved`
once the store was read and holds none), a claim-holder `wh-…` hint's
verdict its citation resolution (`resolved` when a live `work.status`
receipt reproduces it, `unresolved` when none does); `unknown` — the
verdict only an unreadable bus store produces — is never a filter value
because that store makes the read `unavailable` first under the same
fail-closed rule every resolved-referent filter applies, `matched`
counting the proven matches on the resolved page, and a value outside
`resolved|unresolved` answering `invalid`;
`filter.before` keeps only hints recorded strictly before that
epoch-ms cutoff — the exclusive upper bound every bus read's `--before`
applies on the hint's own queue time, composing with `sinceAt`'s
strictly-after boundary into one `(since, before)` window, decided on
the queue row's `at` alone so it counts inside the queue-tail match
like `channel`/`from`/`excludeFrom`, never fails closed on an
unreadable bus store, and answers `invalid` outside epoch-ms);
`filter.id` keeps only the hint whose own id is strictly equal to the
value — the triggering envelope's wire id on a `bus.send` hint, the
`wh-…` claim-holder id on those — the same exact-id match the inbox
and channel reads' `id` apply, decided on the queue row alone inside
the queue-tail match so it counts in `matched` and needs no referent
resolution, a malformed id answering `invalid`),
`readAllWakes(sinceAt, options?, filter?)` (the fleet-wide companion —
every hint the bounded queue tail holds with no addressee scope, so
hints queued under bare coordination or routing labels the
claim-holder fan-out writes appear beside registered identities' hints,
each row's own `to` naming its addressee; the ok page carries
`scope:'fleet'`, `wakes`, `matched`, `truncated` and `skipped` under the
same queue-tail semantics `readAgentWakes` documents — `skipped` the
verified damaged-row count inside the observed window — and the same
`job`/`from`/`excludeFrom`/`to`/`with`/`channel`/`topic`/`contains`/`priority`/`before`/`thread`/`inReplyTo`/`bodyKind`/`result`/`key`/`repo`/`referent`/`id` filter set validates
and resolves referents identically — sender matchers resolve through
the registry with exact-label fallback, `with` names no addressee on
the fleet read so the agent side of the pair can never be proven and
every hint fails the match — an honest empty page (`matched: 0`),
never a widened one, the same rule `readAgentConversations`' `with`
without `agent` reports — `channel` keeps only hints whose
own `to` label sits under `group:<name>:*` inside the queue-tail match,
`topic` keeps only hints whose own `to` label parses to that exact
topic component of a well-formed `group:<room>:<topic>` address under
the same `groupAddressTopicOf` verdict,
filtered verdicts fail closed
`unavailable` on an unreadable bus store, and malformed filter values
answer `invalid`; an unreadable registry or wake queue answers
`unavailable`, never an empty page passed off as "no wakes"),
`listBusChannels(agent, options?, contains?)`
(the registry channels name-sorted with `createdBy`, `createdAt` and member
handles in join order — all of them, or only those one resolved identity
belongs to, optionally narrowed to names carrying the `contains` needle
as a case-insensitive substring under the shared `busReadContains`
normalization; `source` is `missing` for a verified-empty registry or
`available`, `agent` the resolved handle or null, `contains` the applied
needle on `ok` so a filtered roster never passes as the whole directory,
and an unknown ref, unreadable registry or rejected needle answers
`unknown-agent`/`unavailable`/`invalid`, never an empty list), `readAgentChannel(name, {topic, from, excludeFrom, with, thread, priority, job, matched, since, before, contains, inReplyTo, id, bodyKind, result, key, repo, after, limit}, options?)`
(one oldest-first page of a registry channel's live posts addressed to
`group:<name>:*` — or one topic — with `group.presence` heartbeats
excluded; `from` filters by sender through identity-label matching,
`excludeFrom` drops posts sent under every registered spelling of one
identity through the same matcher — an unresolvable ref keeping
exact-label matching — composing with `from` so a sender both included
and excluded matches nothing, `with` keeps the peer's side of an
exchange in the room — the room analog of every other bus read's
`--with`, since a transcript has no addressed agent for the pairwise
`to`↔peer rule to bind: posts the peer authored under any registered
label, plus posts whose body cites through its own `inReplyTo` field any
retained envelope the peer authored, wherever that envelope was
addressed, the peer's authored-envelope ids collecting across the
retained scan ahead of each row so a reply resolves its citation even
outside the shown slice or another topic while an expired,
never-retained or forward citation, a `replyTo` alias and a substring
never match and an unresolvable ref keeps exact-label matching, `thread`
keeps only `note`/`context` bodies carrying that v2 thread label,
`priority` keeps only posts stamped with that exact P0..P3 band, and `job`
keeps only posts that name one job — the same `busBodyJobMatch` rule
`readAgentInbox`'s `job` applies: a `work.post`/`work.status`/`work.result`/`wake`
body declaring that `jobId`, a `worker-handoff` assigning that fleet job id
through `taskId`, or a `note`/`context` body carrying the `job:<id>` v2
thread label; `since` keeps only posts received at or after that epoch-ms
cutoff — the same `receivedAt >= since` match `readAgentInbox`'s `since`
applies; `before` keeps only posts received strictly before that epoch-ms
cutoff — the exclusive upper bound every bus read's `--before` applies —
composing with `since` into one `[since, before)` window on `receivedAt`;
`contains` keeps only posts whose scrubbed one-line summary —
the same text the inbox frame renders per row — carries the needle as a
case-insensitive substring, the same rendered-summary rule
`readAgentInbox`'s `contains` applies; `inReplyTo` keeps only posts whose
object body cites that envelope id through its own `inReplyTo` field —
the shared `busBodyInReplyToMatch` own-property exact match
`readAgentInbox`'s `inReplyTo` applies, never the `replyTo` alias or a
substring — so "which room posts answer envelope X" is one filtered read;
`id` keeps only the post whose own wire id is strictly equal to the
value — the same exact-envelope match `readAgentInbox`'s `id` and the
raw bus reads' `--id` apply, never a substring or a body citation — so
"did envelope X reach the room" is one filtered read; `bodyKind` keeps
only posts whose body carries that discriminator — the same
`busBodyKind` read `readAgentInbox`'s `bodyKind` applies: the v2 `kind`,
else a bus-transport v1 `protocol.kind`, else the `type`/`schema` a
kindless notice keys on, matched exactly and case-sensitively, a body
with no discriminator never matching — so "only the room's `work.result`
posts" is one filtered read; `result` keeps only posts whose body is a
`work.result` receipt reporting that one `WORK_RESULT_OUTCOMES` outcome —
the kind-scoped `busBodyResultOutcome` own-field match, every other body
kind and an outcome-less result never matching; `key` keeps only posts
whose body declares a claim key overlapping that validated v2 claim key —
a `work.post` body's `claimKeys` entry or a
`work.claim`/`work.release`/`work.result` body's own `claimKey`, read
verbatim through `busBodyClaimKeys` under the same
`busBodyClaimKeyMatch`/`claimKeysOverlap` verdict `comms bus group read
--key`, `comms bus read|watch --key`, `work statuses --key`,
`work claim-next --key`, `claim list --key`, `phm comms inbox --key` and
`fleet_bus_inbox`/`fleet_bus_group`'s `key` apply — a body declaring no
key never matching and a malformed value an `invalid` page, never a
silent empty transcript; `repo` keeps only posts whose body provably
scopes to that one `owner/name` repo — a `work.post` body's own `repo`
slug equal case-insensitively, or any claim key the body declares
repo-scoped to it (`repo:`/`path:`/`pr:` keys; `queue:` keys name no
repo and never match) — the same `busBodyRepoMatch` verdict and
`busWorkFeedRepoKey` normalization `readAgentInbox`'s `repo` and the
work feed's `--repo` apply, every other body kind naming no repo and
never matching, and a value outside the owner/name grammar an `invalid`
page;
`matched: true` scans the whole retained store and returns `matched`, the
count of every filter-matched post, while `messages` still caps at
`limit` and `omitted` reports the matched posts beyond the shown page —
0 when every match is shown; claimable work and worker-handoff posts
additionally carry
`held`/`holder` — the same hold evidence `readAgentInbox` and
`readBusEnvelopeById` report, read once per page, `held` null when a hold
store cannot be read, never proven free — and bodies that declare a
`jobId` (`work.post`, `work.status`, `work.result` or `wake`)
additionally carry `job` (`BusEnvelopeLookupJob`), the live feed state of
the cited job resolved through the same one-read-per-page annotation
`readAgentInbox` applies; `nextCursor` covers every scanned row, a missing
registry answers
`unknown-channel`, and an unreadable registry or store answers
`unavailable`/`retryable`, never an empty page passed off as history),
`readAgentBusHops(filters?, options?)` (the bounded hop-log tail read —
`{from?, to?, excludeFrom?, with?, id?, channel?, topic?, limit?}` where
the four ref filters resolve through `agentRefAddressMatcher` under the
same identity-label rule `readAgentInbox`'s `from` applies — `with`
keeps only the peer→`to` leg of the named exchange (the hop's `from`
must satisfy the peer's labels while `to` keeps its own predicate,
composing with `from`/`excludeFrom` like every other sender filter) and
requires `to`, the same refusal `fleet_bus_hops` applies since with no
addressed recipient there is no exchange for the pairwise rule to bind —
`id` keeps only the hop whose message id is strictly equal, `channel`
keeps only hops addressed to `group:<name>:*` and `topic` only hops whose
`to` parses to that exact topic component — the same raw-label
room/topic match `fleet_bus_hops` and every bus read's channel/topic
filters apply, decided with no registry dependence and validated by the
strict channel-name grammar — and `limit` pages the newest matches
oldest-first, default 20 bounded by `AGENT_BUS_HOPS_MAX_LIMIT` = 50;
answers `{status:'ok', source:'missing'|'available', hops, matched,
returnedHops, omitted, skippedRows, truncated, usageSummary, asOf}` — `hops` rows
carry `{id, from, to, inputTokens, outputTokens}` with null token counts
where the send recorded no usage, `matched` the filter hits inside the
bounded tail before the page slice, `omitted` the matched hops beyond the
shown page (`matched = returnedHops + omitted` on every read, the same
pair `fleet_bus_hops` reports), `truncated` the honest cut beyond
the window or page, `skippedRows` malformed-row evidence inside the
window, and `usageSummary` the `summarizeBusHops` token projection over
the returned rows only (null on a verified-missing log); a verified-absent
log answers `ok`/`source:'missing'` with real zeros, an unreadable one
`unavailable`, and a bad limit, label, `with` without `to` or channel/
topic grammar `invalid` — hop rows are
send-attempt evidence only, never bodies, delivery verdicts or proof the
receiver saw anything),
`readAgentChannelPresence(name, {topic?}, options?)`
(the channel's live `group.presence` snapshot — the read `channel read`
points at when it excludes heartbeats — folding every heartbeat under
`group:<name>:*`, or the one `topic`, with the shared `groupChannelPresence`
rules: latest heartbeat per (topic, member) wins, `offline` removes until a
later `online`, observations past the five-minute TTL, malformed addresses
and non-member labels never count, and only `online` members list grouped
per topic with `memberAgent` — the resolved handle beside the raw label,
null when the label names no identity; the fold scans the tolerant
whole-store snapshot under one frozen clock, so the ok page carries `asOf`
and `skipped` — the damaged retained rows the scan bypassed — and a
partial snapshot never passes as complete; the channel must be a registry
channel like `readAgentChannel` (`unknown-channel` otherwise) but reading
needs no identity and no membership, an unreadable registry or store
answers `unavailable`, never an empty snapshot passed off as
"nobody is here"),
`readBusEnvelopeById(id, options?)` (one retained envelope by its wire id —
the key wake hints, claim operations and `work mine` items cite — via the
same bounded page walk; live rows only so an expired or never-posted id
answers `not-found`, an unreadable store `unavailable`/`retryable`, the read
needs no identity, and `fromAgent` sender decoration is best-effort so an
unreadable registry never hides the envelope; claimable work and
worker-handoff bodies also report `held`/`holder` — whether a taken
message-id claim or live coordination hold covers the exact receipt, the
same rule `work mine` next/handoffs and the unified comms inbox apply —
with `held` null when a hold store cannot be read, never proven free. A
body that declares a `jobId` (`work.post`, `work.status`, `work.result` or
`wake`) also reports `job` (`BusEnvelopeLookupJob`):
`{jobId, feed:'ok', job}` with the claims-joined `BusWorkFeedJob` — `job`
null when the feed is healthy but projects no live job with the id, an
orphaned citation — `{jobId, feed:'refused', reason, receipt?}` when the
projection refuses, or `{jobId, feed:'unavailable'|'retryable'|'invalid'}`
when it cannot be read; the lookup still succeeds either way and an open
job's `claimable` stays the same tri-state `work feed --claims` reports.
A body that declares claim keys also reports `claimKeys` — the `work.post`
`claimKeys` entries or the `work.claim`/`work.release`/`work.result`
`claimKey` read verbatim and unvalidated through `busBodyClaimKeys`, the
same extraction every claim-key filter judges — present only when the body
declares at least one key, absent on every other body kind, so the
envelope's declared claim scope is visible beside the live held/job
evidence without a feed read. A claim-holder `wh-…` wake-hint id that names no live envelope resolves
through the wake queue and the live terminal `work.status` receipts that
could have generated it — the same re-derivation `wakes` annotates — to
the citing receipt, returned with a `wakeHint` citation (`to` holder
label, `statusId`, `jobId`, `status`, optional `detail`); a hint with no
retained row or no reproducing receipt answers `not-found`, an unreadable
wake queue `unavailable`, never a guessed receipt. Envelope ids are
caller-chosen, so a real receipt always wins over hint interpretation),
`shouldWake(priority, requested, handoff?)`
and `busBodySummary(body)` — a pure, secret-scrubbed read of a bus body for
inbox surfaces (`note`/`context`/`worker-handoff` return their message text,
possibly multi-line; every other recognized kind — the v2 work/wake bodies
plus the channel, leader, peer, group, cos and incident notices that share
the store — composes one `<kind> <subject>: <payload>` line, and protocol-v1
transport bodies summarize their `protocol` kind/topic/ref), null when the
body has no typed content; `busBodyFallbackSummary(body)` is the shared
bounded fallback for bodies it does not know — string bodies as their
scrubbed single-line text, anything else as a secret-scrubbed raw JSON
render clipped to 512 characters. `workFeedJobId(body)` returns the
`jobId` a feed-citing body (`work.post`, `work.status`, `work.result` or
`wake`) declares, undefined for every other kind, and
`busBodyJobMatch(body, job)` is the shared job-scoped read rule — a
feed-citing `jobId`, a `worker-handoff` `taskId`, or the `job:<id>` thread
label — that `readAgentInbox`, `readAgentChannel`, `comms bus
read`/`watch --job` and `followBusStream` (`fleet bus-follow --job`) all
apply;
`busBodyJobIds(body)` is its set form — every job id the body names under
the same rule, sorted and deduplicated, so a body matches `--job` exactly
when the id is in the set — and the unified comms inbox carries it on each
item's `jobIds` (feed jobs by their id, bus/mailbox bodies by their
citations, board tasks by `itemId` with deliveries riding their thread's
citations, conversations by `thread.jobs`, wake hints by their cited job —
a claim-holder hint's `jobId` or a resolved referent's feed citation —
teammate tasks by `jobId`, seat
handoffs by `node-job` refs plus the feed jobs each `bus-claim` ref's key
provably blocks (`busWorkFeedJobIdsBlockedByKey`, read lazily through the
bus source's `readFeed` seam and absent when the feed cannot complete),
peer-dispatch receipts by their peer-announced
`jobId`, session-handoff items by their journal's job id, router-queue rows
by their own READY id, jobs-stuck markers by their own job id, queue-parked
rows by their own job id plus the gate ids they name, queue-defect rows by
their own job id when the row's first cell is a dispatchd-valid non-status
id, stuck-fix
rows by their own FIXUP-MAIN job id, stranded-work rows by their own job
id, stranded-branches rows by their own job id, dispatch-stuck rows by
their own job id, job-control requests by
their own job id and leader-office assignments by their `rq`) for `comms
inbox --job` to match against,
absent when no job relation is provable; `busReadContains(value)` and
`busReadContainsMatch(body, needle)` — bounded by `BUS_READ_CONTAINS_MAX` —
are the shared `--contains` validation and match every bus read applies:
`readAgentInbox`, `readAgentChannel`, `comms bus read`/`watch --contains`
and `followBusStream` (`fleet bus-follow --contains`) all run the same
case-insensitive whitespace-collapsed substring over the scrubbed
one-line summary, never the raw body, so a secret-shaped value stays
unfindable and protocol-v1 payloads stay opaque; `busBodyInReplyToMatch(body, inReplyTo)`
is the shared reply-citation match every bus read's `inReplyTo` filter
applies — an object body's own `inReplyTo` field strictly equal to the
cited envelope id, exact and case-sensitive, never the `replyTo` alias,
a substring or a non-object/array body — shared by `readAgentInbox`,
`readAgentChannel`, `readAgentMessages` (`phm messages`), `comms bus
read`/`watch --in-reply-to`, `followBusStream` (`fleet bus-follow
--in-reply-to`), `fleet_bus_inbox`'s `inReplyTo` and the
`fleet_agent_inbox`/`fleet_bus_channel`/`fleet_agent_messages` MCP
filters, so "who answered envelope X" can never disagree about what
counts as the answer; `busBodyForumMention(body)` is the shared
`forum.mention` wake-field read — the `postId`, `threadId`, `channelId`
and `excerpt` a mention body carries under the same `busBodyKind`
discriminator gate, each field independently null when absent, blank or
non-string so a partial mention yields only what it provably carries —
shared by the unified inbox's bus source (which keys its live-wake
`mentionWakes` hand-off on `postId` and names `threadId`/`channelId` in
the item) and `work mine`'s forum section (whose `liveMentionPostIds`
yields a durable mention while the agent's wake is live), so the wake's
wire contract can never disagree between them; `busPageResumeCursor(page)`
is the one honest resume cursor every paged bus read's consumer reports —
a plain page's `nextCursor` already resumes strictly before the first
unshown row, but a `matched` page scans the whole retained store so its
raw cursor is the store's end and resuming there would skip every unshown
match, so when `matched` exceeds the shown rows the helper answers the
newest shown row's cursor instead (every unshown match sits beyond it,
every shown one at or before it) while a `matched` total that fits the
page keeps the store-end cursor — `phm agents bus inbox`, `phm agents bus
channel read` and the `fleet_agent_inbox`/`fleet_bus_channel` MCP adapters
all report this same cursor, so a matched read never disagrees about
where to resume; and `comms inbox
--contains` (`UnifiedInboxFilter.contains`, bounded by
`UNIFIED_INBOX_CONTAINS_MAX`) keeps only items whose scrubbed
`title`/`detail` — the text the row shows, never the `act` command links —
carries the needle as a case-insensitive whitespace-collapsed substring;
`UnifiedInboxFilter.kind` (`comms inbox --kind`, validated by
`isUnifiedInboxKind` over `UNIFIED_INBOX_KINDS`) keeps only items of that
stored kind — the item's own classification, finer than `source` where one
source emits several kinds (the `bus` source's
`bus-work`/`bus-handoff`/`bus-dead-letter` split, the `board` source's
`board-delivery`/`board-task` split, the `work-board` source's
`work-board-received`/`work-board-assigned`/`work-board-blocked` pending-state
split) — and
ANDs with every other view dimension while the per-source `pending`
reports stay the unfiltered store truth;
and
`jobAnnotationFromFeed(feed, jobId)` maps one already-read
`BusWorkFeedReadResult` to the `BusEnvelopeLookupJob` every citing read
shares — the inbox page, `readBusEnvelopeById`, wake referents and the
`agent-messages.v1` `jobState` field.
`annotateLiveEvidence(messages, options)` is the page-level live-evidence
pass those reads share — `readAgentInbox`, `readAgentChannel` and the
`fleet bus-thread`/`fleet_bus_thread` `liveEvidence` read apply it to
their message rows in place: claimable work and worker-handoff bodies get
`held`/`holder` — the same exact-receipt message-id-claim and
`queue:<id>` coordination coverage `readBusEnvelopeById` reports, the two
hold stores read once per page and only when a candidate is present —
and bodies naming a job (`work.post`/`work.status`/`work.result`/`wake`
`jobId`, a `worker-handoff` `taskId`) get `job` through
`jobAnnotationFromFeed` on one claims-joined feed read, again only when a
citation is present; a store that cannot be read degrades the field to
unknown (`held:null`, `job.feed` naming the failure), never to free or
empty. `labelIdentityOf(registry)` binds one
already-read `AgentRegistry` into the label→identity-key lookup every
sender filter shares — `readAgentInbox`/`readAgentChannel` `from` and
`excludeFrom`, `comms bus read`/`watch --from` and
`followBusStream` (`fleet bus-follow
--from` and `--exclude-from`, the latter dropping every label of the named
identity exactly as `readAgentInbox`/`readAgentChannel`
`excludeFrom`, `comms bus read`/`watch --exclude-from` and
`fleet_bus_inbox`'s `excludeFrom` do) — the value-side half of
`agentRefAddressMatcher`: retained envelope labels resolve through handle,
`agent:` address, stable id or
alias (exact match first, then lowercase), so a filter naming any registered
spelling of one identity matches every label of that identity, while the
caller-supplied ref itself resolves through `resolveAgent` exactly — a
case-variant or otherwise unregistered spelling keeps exact-label matching
and never inherits an identity's label set. `followBusStream` (`fleet bus-follow`)
applies the same narrowing the bus page reads share, so the stream and
`comms bus read|watch`/`fleet_bus_inbox` can never disagree about what a
filter keeps: besides the routing, job, priority, thread, since/before
window and contains dimensions above — `before` the exclusive
`receivedAt < before` upper bound composing with `since` into one
`[since, before)` window, the same match `comms bus read|watch --before`
and `fleet_bus_inbox`'s `before` apply — it also takes `id`/`inReplyTo` — the exact
envelope-id and own-property reply-correlation matches — `kind`/`topic` —
the protocol-v1 `protocolOf(body)?.kind` and `topicMatches` rules —
`bodyKind`, the `busBodyKind` own-field discriminator match the addressed
inbox/channel/wakes/conversations reads, `phm messages` and `comms bus
read|watch` share (the v2
inbox/channel/wakes/conversations reads, `phm messages` and the raw bus
page reads — `comms bus read|watch --body-kind`, `fleet bus-follow
--body-kind`, `phm bus inbox --body-kind` and `fleet_bus_inbox`'s
`bodyKind` — share (the v2
`kind`, else `protocol.kind`, else the `type`/`schema` a kindless notice
keys on; exact and case-sensitive, a kindless body never matching) —
`result`, the `busBodyResultOutcome` own-field outcome match the
`WORK_RESULT_OUTCOMES` vocabulary `phm messages --result`, `agents
messages --result`, `fleet messages`, `bus recent`, `phm bus inbox
--result`, `comms bus read|watch --result`, `fleet_bus_inbox`'s `result`,
`fleet_agent_messages`'s `result` and the work feed's `--result` share
(only `work.result` bodies whose own `outcome` strictly equals the code
emit; a `work.release` body's own `released`/`completed` outcome, every
other body kind and a result carrying no outcome never match, and a value
outside the vocabulary is an invalid request) — `key`, the
`busBodyClaimKeyMatch`/`claimKeysOverlap` claim-key overlap match every
raw bus read's `key` filter shares (`comms bus read|watch --key`,
`fleet job --bus --key`, `fleet_bus_inbox`'s `key`, `agents bus inbox
--key`, `work statuses --key`, the work feed's `--key`): a `work.post`
body's `claimKeys` entry or a `work.claim`/`work.release`/`work.result`
body's own `claimKey`, a `repo:` query also matching declared `path:`
keys in that repo, every other body kind and a body declaring no key
never matching, and a value `parseClaimKey` rejects an invalid request —
`repo`, the `busBodyRepoMatch` verdict under `busWorkFeedRepoKey`
normalization every other bus read's `repo` filter shares (`comms bus
read|watch --repo`, `fleet bus-follow --repo`, `fleet_bus_inbox`'s
`repo`, `ashlr_agent_bus_page`'s `repo`, `agents bus inbox --repo`, the
work feed's `--repo`): a `work.post` body's own `repo` slug equal
case-insensitively or any claim key the body declares repo-scoped to it
(a `repo:`, `path:` or `pr:` key; a `queue:` key names no repo), every
other body kind and a body naming no repo never matching, and a value
outside the owner/name slug grammar an invalid request —
and
`channel`, the raw `group:<channel>:` `to`-prefix the unaddressed bus reads
share (`comms bus read|watch --channel`, `fleet bus-follow --channel`,
`fleet_bus_inbox`'s `channel`, `wakes --channel`, `phm messages --channel`,
the work feed's `--channel`; the addressed `agents bus inbox --channel`
resolves the same prefix only across the agent's member channels), strict
channel-name grammar with no registry dependence — and
`groupTopic` / `--group-topic`, the exact topic component of a well-formed
`group:<room>:<topic>` address under the channel-name grammar, which
composes with `channel` and the protocol-v1 body `topic` filter — and
`with`, the pairwise exchange filter `agents bus inbox --with`, `agents bus
follow --with`, `phm messages --with` and `agents conversations --with`
share: `--with` requires `--to`, and an envelope emits only when its `to`
is an identity label of the `--to` agent — the strict match that excludes
the member-channel posts `--to` alone streams — and its `from` matches
every registered spelling of the peer through the same
`agentRefAddressMatcher` rule `--from`/`--exclude-from` apply, an
unresolvable ref on either side and an unreadable registry keeping
exact-label matching — each
skipping non-matching rows while checkpoints still advance past them,
except that while the identity registry is unreadable the `--to`,
`--from` and `--with` include matchers degrade to exact labels and the
checkpoint holds behind the first row only they reject — the scan still
advances and later matches still emit — so a resume after recovery
replays that span instead of skipping mail that might have matched.
`bus-page-filters.ts` (`src/core/fleet/`) owns the one page-filter
contract the durable-store reads share: `BusPageFilters` (the scalar and
body dimensions — `id`, `inReplyTo`, `priority`, `kind`, `topic`,
`thread`, `job`, `key`, `repo`, `channel`, `groupTopic`, `bodyKind`, `result`,
`since`, `before`, `contains`), `BusPageAddressRefs`/`BusPageMatchers` (the
`to`/`from`/`excludeFrom` labels resolved through
`busPageAddressMatchers`, the same registry read with exact-label
fallback), `busPageRowMatch`/
`filterBusInboxPage` (the single row predicate and page narrow that keep
the scanned page's own `nextCursor`, so a filtered page that matches
nothing still advances without replay) and `parseBusPageQuery`/
`BUS_PAGE_QUERY_PARAMS` — the string validation `GET
/api/verse/agent-bus` (`src/core/verse/agent-bus-api.ts`) applies, so the
raw HTTP page takes the identical filter set `comms bus read|watch`,
`fleet bus-follow` and `fleet_bus_inbox` (`src/mcp/fleet-inbox.ts`, which
resolves its args into the same `BusPageFilters`/`busPageAddressMatchers`
pair) do; an unknown, repeated or malformed parameter or value is a 400,
never a silently ignored filter. Those raw page reads scan the retained
store through `scanBusInboxPage` (`src/core/fleet/bus-inbox.ts`), the
tolerant sibling of the strict `listBusInboxAfter`: the same cursor page,
TTL rewrite and `nextCursor` resume contract, except a damaged retained
row is skipped and counted in the page's `skipped` (0 on a clean scan)
rather than failing the whole page — `nextCursor` still lands on the
limit-th live receipt's cursor or the store high-water mark, so a resume
never replays or skips a valid receipt across the holes a damaged row
leaves, and `skipped` stays absent when the store itself is unreadable.
The claim scan's whole-store sibling is `listBusInboxLive`
(`src/core/fleet/bus-inbox.ts`): the same strict read over ONE snapshot —
every live receipt in cursor order with the same TTL rewrite, the store
high-water mark as `nextCursor`, a damaged row failing the whole read as
`unavailable` and concurrent-append churn answering `retryable` — so
`claimNextBusWork` sees the complete live set in a single parse instead of
paging `listBusInboxAfter` once per BUS_INBOX_MAX_READ live rows, the same
candidate set the page walk visited.
The two bounded follow streams poll the same tolerant coverage:
`followBusStream` (`fleet bus-follow`) pages through `scanBusInboxPage`
and `followAgentBus` (`agents bus follow`) through `readAgentInbox`, and
every checkpoint record and final result carries the page scan's
verified `skipped` count — 0 on a clean or verified-absent store,
absent only until an ok page first verifies the store — so a stream
parked on a partially damaged store never passes as complete coverage.
`followBusStream`'s optional `untilReply` is the bounded wait-for-reply
`comms bus watch --until-reply` provides: it requires `inReplyTo`, ends the
stream `replied` on the first page that emits a match — every delivered row
already cites the awaited id — keeps `expired` as the no-reply terminal
state, emits the final resume checkpoint on both, and the CLI exits 0 on
`replied`, 1 when the window closes without one.
The `matched` totals those reads report come from the bounded count walks
(`countBusPageMatches`, `countGroupMatches`, `countGroupExchangeMatches`),
which keep the last page scan's store-wide `skipped` as their own
`skipped` result field — surfaced beside `matched` as `matchedSkipped`,
null when the count cannot prove coverage — so a filtered total never
passes as complete coverage over damaged rows.
Writers, claim lookups and transport polls stay
on the strict read: a store they cannot verify is never rewritten,
claimed against or drained.
Claim tokens and `work.result`
queueId/receiptId never appear in a summary.
`parseUnifiedInboxQuery` (`src/core/comms/unified-inbox-query.ts`) is the
shared validation `GET /api/verse/comms/inbox`
(`src/core/verse/comms-inbox-api.ts`) applies to its query — `limit`
(1–200, default 50) plus the `UnifiedInboxFilter` dimensions `source`,
`kind`, `severity`, `priority` (`now`/`today`/`this-week`/`whenever` — the
item's computed attention priority, the `[priority]` tag and rank-order
value, never a bus envelope's `P0..P3` band), `blocking` (`true`/`false`),
`id`, `job`, `key`, `repo`, `since`, `before`, `contains`, `channel` and
`topic`, each at
most once — `channel` requires an exact channel name in the item's
`channels`
citations, derived from recorded bus `group:<name>:<topic>` recipients
rather than display labels or owner-thread channels — `id` (`UnifiedInboxFilter.id`,
`comms inbox --id`, `isUnifiedInboxItemId` bounded by
`UNIFIED_INBOX_ID_MAX`) keeps only the item whose stable `<source>:<ref>`
id strictly equals the value — the same exact-id match every bus read's
`--id` applies, the one dimension that pinpoints a single projected item
since `--contains` searches title/detail only and `--job` matches the
citation set — `since` the inclusive appearance-time
lower bound, `before` (`UnifiedInboxFilter.before`, `comms inbox --before`)
the exclusive `<` upper bound composing with it into one
`[since, before)` window under the same `parseSince` grammar every bus
read applies, an item exactly on a boundary or unable to prove its time
staying out of the match — `key` (`UnifiedInboxFilter.key`,
`comms inbox --key`, validated by `parseClaimKey`) keeps only items that
provably cite a job whose feed-declared claim keys overlap the v2 claim
key under the same `claimKeysOverlap` verdict every bus read's key
filter applies, an item naming no job, a job the feed no longer
projects or a feed that could not be read staying out — `repo`
(`UnifiedInboxFilter.repo`, `comms inbox --repo`, validated by
`busWorkFeedRepoKey`) keeps only items that provably cite a feed job
announced for that `owner/name` repo under the same `job.repo` scope
the work feed's `--repo` filter applies, an item naming no job, a job
the feed no longer projects or a feed that could not be read staying
out — so the HTTP
read narrows by exactly the
rules `phm comms inbox` and `fleet_comms_inbox` apply and passes the
resulting `filter` to `readUnifiedInbox`, echoing the report's applied
`filter` on the response; an unknown, repeated or malformed parameter or
value is a 400, never a silently ignored filter. The human view the CLI
spellings print — `phm comms inbox`'s bare view and `phm fleet
comms-inbox`, the fleet-CLI spelling of the same `readUnifiedInbox`
projection with the same filter grammar, `--watch` stream and
`--runs-dir`/`--root` retargets — renders through the one
`unifiedViewLines` export (`src/core/comms/unified-inbox.ts`):
priority-ordered `[priority] source  title` rows with scrubbed detail
and `act` deep links, degraded-source `note:` lines and the `N pending
[matching …] (unfiltered: per-source counts) · M omitted` summary, so the
two spellings can never disagree on what pending work looks like, and
`--frame` wraps the same lines through `frameUnifiedInbox` under the
UNIFIED COMMS INBOX markers; a read that cannot complete answers
`unavailable: comms-inbox-unreadable`, never an invented empty inbox.
Every send is one `appendBusInbox` post; wakes go through `createBusWakeHook`.
`announceWork(WorkAnnouncementInput)` posts a schema-checked v2 `work.post` to
`DEFAULT_WORK_ADDRESS` (`leaders`, overridable per send — the `to` label
refuses `bus.dead-letter`, the transport sink only the router files letters
under) at P2 with a 7-day
TTL; its provider is the explicit input or the sender identity's newest
runtime provider (`runtimeProvider`), and it refuses `conflict` when the live
feed already shows the job id. `updateWorkStatus(WorkStatusInput)` posts a
v2 `work.status` only for a job the feed shows, and only from the identity
that announced it (resolved through any of its labels), under the same `to`
rule. Both read
`readBusWorkFeed` before appending and propagate a refused, retryable,
invalid or unavailable feed as a refusal — they never post unchecked and never
dispatch, claim or execute. A terminal `work.status` (`done`, `failed`,
`terminated`) additionally queues one routing-only wake hint per distinct live
claim owner whose coordination keys overlap the job's claim keys — capped at
32, deduped by a deterministic per-envelope-and-holder id, skipped for the
poster's own identity, and suppressed by `--no-wake`; the posted result's
`claimHoldersWoken` counts hints present afterwards and `claimHolders` the
full distinct live-holder total before the cap, so a bounded fan-out never
reads as complete — both `null` when the claim table is unreadable. `updateWorkStatus` also records the job's latest status in the shared coordination `statuses` table (`setWorkStatus`) on a newly-posted envelope — the durable per-job registry `listBusWorkStatuses`/`agents bus work statuses` lists, `claimBoard` returns and `agents bus status` counts beside live claims, surviving feed retention. The registry is bounded inside the shared table — `COORDINATION_STATUS_MAX_ROWS` (512, half the table's row budget) caps its rows and it keeps only the byte share the serialized claims leave of the store's byte cap, newest `updatedAt` surviving and oldest dropping first under either pressure — so status history yields to live leases rather than wedging claim writes behind the table's full budget. `announceWork` does not record: `queued` is already the feed's projection of `work.post`, and a locked coordination write on every announcement is too costly for a state the feed already shows. A duplicate post adds no cursor so it never overwrites a newer feed status with a stale one, and the posted result's `statusRecorded` reports the write (`true` written, `false` on a definitive refusal such as a full store, `null` when the outcome is unknown). A store fault never fails the posted send. `sendWakeRequest(WakeRequestInput)` posts a
schema-checked v2 `wake` body to `agent:<handle>` for a registered recipient
and always records the routing-only wake hint for that same address — the
body's purpose is the hint, so `wake: false` is refused — with `reason` capped
at 512 characters and an optional `jobId` that only threads the message, never
a feed lookup. `postLabelMessage(LabelPostInput)` posts a schema-checked v2
`note` (or `context` with `kind`) to any printable routing label outside
`RESERVED_PREFIXES` and the `bus.dead-letter` transport sink — the
sink/topic mail the identity and channel verbs cannot carry — under the
same registered-sender, scrub, wake and dedupe rules;
a `to` that resolves to a registered identity — any of its labels, exact
first then lowercase — lands in its inbox as
legacy mail.

`src/core/agents/bus-provider-send.ts` is the dispatch that makes the
provider send bridges reachable: `sendBusProviderMessage(input, deps?)`
(`BusProviderSendInput`: `provider`, `to`, `text`, optional `thread`,
`task`, `org`, `session`; `BusProviderSendDeps`: `exec?`, `client?`,
`sendTracked?`, `policy?`) validates the request shape — `provider` one of
`BUS_SEND_PROVIDERS` (`codex`, `devin`, `grok`, `claude`), `to` a printable
label of at most 256 characters, `text` 1-`CODEX_MESSAGE_MAX` characters
without NUL, codex requiring `thread` and refusing `task`/`org`/`session`,
devin taking `task` or `org` with `session` (never mixed, never `thread`,
`org` and `session` always paired) and grok/claude refusing every
coordinate — returning `{status:'invalid', reason}` before any policy
read, `~/.ashlr` touch, keychain read or executor. A valid request loads
the host send policy (`readLocalSendPolicy` unless `deps.policy` supplies
it) and calls `sendProviderBridge` with `recipientId` = `to`, passing the
verdict through untouched: `sent`, `drafted` (communication approval
unconfirmed) or `refused`, each with the bridge's own reason — the same
kill-switch, pause, scrub, team-allowlist and Mason-confirmation gate
every outbound path applies. The Devin REST client defaults to the stored
connection (`connectedClient`) resolved at send time, so an unconnected
host fails closed inside the bridge; `external` is never set, so only
non-external team sends can pass the policy. `agents bus send` is the thin
CLI dispatch: `--provider` takes the bridge names (distinct from the work
verbs' `PROVIDERS` vocabulary), `--to`/`--text` are required,
`--thread`/`--task`/`--org`/`--session` carry the coordinates, and the exit
code is 0 on `sent`, 1 on `drafted`/`refused`, 2 on `invalid` or usage.

`src/core/agents/bus-follow.ts`: `followAgentBus(request, options?, deps)`
is the bounded streaming watch over one identity's addressed inbox —
`agents bus follow`'s core. Each poll runs the same `readAgentInbox`
projection `agents bus inbox` serves (every inbox filter applies
unchanged, minus the paging fields) and emits one
`AgentBusFollowRecord` per accepted row: `{type:'message'}` carries the
`InboxMessage` fields plus `summary`, the same scrubbed one-line text
`busBodySummary`/`busBodyFallbackSummary` render for the `--frame` read,
and `{type:'checkpoint', cursor}` marks every advance of the scan
position, offered only after every preceding message record was
accepted — so the returned cursor is always a safe at-least-once resume
point for `--after`. Every checkpoint and the result carry `skipped`, the
damaged retained rows the latest successful page scan passed over — the
same verified count `readAgentInbox` reports (0 on a clean or
verified-absent store), absent only until an ok page first verifies the
store, so a stream over a partially damaged store never passes as complete
coverage. `AgentBusFollowRequest` requires `agent` and a
mandatory bounded `durationMs` (1..`BUS_FOLLOW_MAX_DURATION_MS`), takes
optional `after`/`intervalMs` (the shared `fleet bus-follow` bounds),
the full inbox filter set and an optional `untilReply` boolean — the
bounded wait-for-reply `fleet bus-follow --until-reply` and `comms bus
watch --until-reply` already provide: it requires `inReplyTo` (without
it the request is `invalid`), and the stream ends `replied` on the first
page that emits a match while a `durationMs` deadline that passes first
still ends `expired`, both emitting the final resume checkpoint — with
`validAgentBusFollowRequest` the shared
validator. A page that fills its row cap re-polls without sleeping so a
retained backlog drains inside the same deadline; a short page waits one
interval, and `retryable` pages pause and re-read rather than ending the
stream. The result is `expired`/`replied`/`cancelled` on deadline,
reply or abort,
`invalid` on a malformed request, `unknown-agent` for an unregistered
ref, `source-unavailable` when the store cannot be read and
`output-unavailable` when the output stream rejects a record — an output
failure ends the stream rather than skipping rows, and an expired stream
emits one final checkpoint so the last accepted cursor is always on the
wire. Read-only local observation: routing labels are data, never
authenticated identity.

`src/core/agents/bus-cli-adapters.ts`: `listBusCliAdapters()`, `getBusCliAdapter(cli)`,
`busCliAdapterLines(adapters)` (the one padded human row per adapter both
`agents bus adapters` and `fleet bus-adapters` print, so the spellings can
never disagree), `detectBusCli(env)`, `attachBusCliSession(input, env, options?)`, `busSelfFromEnv(env, options?)`,
`busAgentView(ref?, env, options?)` (the `agents bus id show [<ref>]` read — the
registered identity one ref resolves to plus its `agent:<handle>` address and
member-channel names, or the PHM_AGENT_ID self view that also reports the
detected session CLI; statuses `ok` with `self`/`ref`/`identity`/`channels`/
`address` (`cli` only on self), `unknown` for a well-formed unregistered ref,
`invalid` for a non-label ref, `unavailable` for an unreadable registry and
`unset` when the self path has no PHM_AGENT_ID — resolution is `resolveAgent`'s
exact-label rule, never case-folded, and the read is read-only),
`frameBusInbox(cli, messages)` renders each body through `busBodySummary`,
falling back to `busBodyFallbackSummary` for unrecognized bodies; items
carrying `held` show it inside the line's bracket, and items carrying `job`
show the shared `busInboxJobMarker` (`job=<id>:<state>` plus `result=<outcome>`
when the feed job cites a `work.result`, `claimable=`
when the claims join computed it, and a trailing ` diverged` when the
job's newest retained result diverges from its last status move — the same
`busWorkJobDivergedResult` verdict `work feed --diverged` and `work mine`'s
job lines mark) the same way. `frameBusChannelRead(cli,
channel, messages)` renders a channel page through the same markers, scrub
and bound, each bracket naming `#<channel>:<topic>`. `frameBusWakes(cli,
wakes)` renders a wake-hint page (`agents bus wakes [--all] --frame <cli>`)
through the same markers, scrub and bound: each line leads with the
resolved referent's own priority — the live message a `bus.send` hint
points at or the citing `work.status` receipt behind a claim-holder `wh-…`
hint — names the hint id, its recorded sender and addressee labels and the
same held/holder/job bracket evidence, and carries the resolved summary or
the claim-holder detail as payload; a hint whose referent is `unresolved`
or `unknown` shows that state with no invented band or payload, so the
claim-holder hints an inbox frame can never carry still reach a CLI's next
turn as untrusted data. `frameBusWorkMine(cli, lines)` renders one agent's
`work mine` digest (`agents bus work mine --frame <cli>`) — the
already-formatted `formatBusWorkMine` lines — through the same markers'
discipline, scrub and 32 KiB bound under BEGIN/END UNTRUSTED AGENT BUS WORK
DIGEST markers, newline and tab flattened so one digest line never opens a
second framed row and the cut stated; `--json` carries it as `framed`
beside the full projection. `frameBusWorkFeed(cli, lines)` renders the
fleet work feed (`agents bus work feed --frame <cli>`) — the
already-formatted `formatBusWorkFeed` lines, job rows, hold rows and the
honest `jobs=… feed=…` summary — through the same shared line renderer
under BEGIN/END UNTRUSTED AGENT BUS WORK FEED markers, so a refused or
unavailable feed frames its own state line and never an invented job
list; `--json` carries it as `framed` beside the full projection the same
way. `frameBusThread(cli, lines)` renders one reply chain for both CLI
thread reads — `agents bus thread <id> --frame <cli>` feeds it the
already-formatted `threadHuman` lines (verdict header and per-receipt
summary and held/holder/job evidence rows) and `fleet bus-thread --id
<id> --frame <cli>` feeds it that read's own verdict header and
per-envelope lines — through the same shared line renderer under
BEGIN/END UNTRUSTED AGENT BUS THREAD markers, so the whole exchange
reaches a CLI's next turn as marked-untrusted data in a single block
and a thread block can never pass for an inbox page, a digest or a
feed; `--json` carries it as `framed` beside the full projection the
same way, and a proven miss frames its own not-found verdict.
`frameBusClaims(cli, lines)` renders the live-claims list
(`agents bus claim list --frame <cli>`) — the already-formatted claim
rows with their `--jobs` blocked-job labels and the honest
`claims=… source=… as-of=…` summary — through the same shared line
renderer under BEGIN/END UNTRUSTED AGENT BUS CLAIMS markers, so the
whole held-scope table reaches a CLI's next turn as marked-untrusted
data in a single block; `--json` carries it as `framed` beside the full
projection the same way, and a read that cannot complete still answers
its own status line rather than an invented claim list.
`frameBusWorkJobClaim(cli, job)` renders the announced job a `work claim`
or `work claim-next` result echoes (`--frame <cli>` on either verb) — the
job-level counterpart of the claimed receipt `work next --frame` marks —
through the same shared line renderer under BEGIN/END UNTRUSTED AGENT BUS
JOB CLAIM markers: the job ref renders as the identical
`formatBusWorkFeedJob` line the feed read prints, announcement title,
status detail and dispatch scope/acceptance scrubbed, single-lined and
display-clipped the same way, while the fencing token and lease fields —
the acquirer's own coordination data — stay out of the block; `--json`
carries it as `framed` beside the full result the same way, and outcomes
carrying no job frame nothing.
`frameBusDeadLetters(cli, lines)` renders the transport dead-letter
list (`agents bus dead-letters --frame <cli>`) — the already-formatted
letter lines and the `matched=… shown=… omitted=… source=… as-of=…`
summary —
through the same shared line renderer under BEGIN/END UNTRUSTED AGENT
BUS DEAD LETTERS markers, so the whole delivery-failure backlog reaches
a CLI's next turn as marked-untrusted data in a single block; `--json`
carries it as `framed` beside the full projection the same way, and a
verified-missing store frames its own missing line rather than an
invented letter. `frameBusShow(cli, lines)` renders one resolved
envelope (`agents bus show <id> --frame <cli>`) — the
already-formatted show lines, the cursor/priority/id/parties receipt
row, the scrubbed body summary and the held/holder/job/wake-hint
evidence rows — through the same shared line renderer under
BEGIN/END UNTRUSTED AGENT BUS ENVELOPE markers, so the receipt a
citation names reaches a CLI's next turn as marked-untrusted data in
a single block and an envelope block can never pass for an inbox
page, a chain or a feed; `--json` carries it as `framed` beside the
full lookup the same way, and a not-found or unreadable lookup
answers its own status rather than an invented envelope.
`frameBusIdentities(cli, lines)` renders the identity-registry reads
(`agents bus id list --frame <cli>` and `agents bus id show [<ref>]
--frame <cli>`) — the already-formatted identity and participant rows
`id list` prints (plus its honest `No identities registered.` empty
line) or the `id show` identity card — through the same shared line
renderer under BEGIN/END UNTRUSTED AGENT BUS IDENTITIES markers, so
the directory every bus label resolves through reaches a CLI's next
turn as marked-untrusted data in a single block; `--json` carries it
as `framed` beside the full projection the same way, and a read that
cannot complete — `unknown`, `invalid`, `unavailable`, `unset` or
`unknown-agent` — answers its own status rather than an invented
roster. `frameBusChannelList(cli, lines)` renders the channel-roster
read (`agents bus channel list [--agent <handle>] --frame <cli>`) —
the already-formatted `#name members=… createdBy=… createdAt=…` rows
and the honest `channels=… source=… agent=…` footer — through the same
shared line renderer under BEGIN/END UNTRUSTED AGENT BUS CHANNELS
markers, so the "which rooms exist and who may post" directory reaches
a CLI's next turn as marked-untrusted data in a single block and a
roster block can never pass for a channel transcript, which frames
under the inbox MESSAGES markers; `--json` carries it as `framed`
beside the full projection the same way.
`frameOwnerThread(cli, lines)` renders the owner-thread reads
(`phm comms thread --frame <cli>`, its fleet-CLI spelling `phm fleet
owner-thread --frame <cli>` and `phm fleet owner-history
--frame <cli>`) — the already-formatted `seq at channel direction
text` rows with their awaiting/undelivered/receipt annotations and
the live read's `matched=`/`omitted=` filtered-total footer, or
the `#seq` archive row plus the `archives: …, skipped: …, matched: …,
omitted: …` tail —
through the same shared line renderer under BEGIN/END UNTRUSTED
OWNER THREAD markers, so channel-relayed message text reaches a
CLI's next turn as marked-untrusted data in a single block; `--json`
carries it as `framed` beside the full view the same way, an empty
thread frames its own `(empty)` line and an unreadable one its
unavailable state — never an invented conversation.
`frameBusMailbox(cli, messages)` renders one `phm bus inbox` page of
the durable mailbox (`--frame <cli>`) — the pending `BusEnvelope`
list — through the same markers, scrub and bound under BEGIN/END
UNTRUSTED AGENT BUS MESSAGES, each line the raw `from`/`to` routing
labels with the envelope id, priority and scrubbed one-line summary;
`--json` carries it as `framed` beside the page and an empty page
frames its own marker pair. Identities
are routing names and grant no authority.
`frameTeammateTexts(cli, lines)` renders the unanswered iMessage texts
allowlisted teammates sent that still wait for a reply
(`phm fleet teammate-texts --frame <cli>`) — the already-formatted
`<age>m <rowid> <senderId> <preview>` rows plus a tail carrying the
observed `N waiting` count and the honest `sourceState=` — through the
same shared line renderer under BEGIN/END UNTRUSTED TEAMMATE TEXTS
markers, so channel-relayed text reaches a CLI's next turn as
marked-untrusted data in a single block and a texts block can never
pass for a bus page, an inbox or the owner thread; `--json` carries it
as `framed` beside the full read the same way, a missing or degraded
ledger names its state on the tail rather than an invented empty inbox,
and `--frame` is refused with `--answered`, which stays a write.
`frameFleetTeammates(cli, lines)` renders the teammate roster read
(`phm fleet teammates --frame <cli>`) — the already-formatted table
lines: the column header, one padded row per configured counterpart,
declared teammate or allowlisted non-self iMessage handle with its
channel, masked handle, observed inbound/outbound times, unanswered
count and roster source, plus the `chat.db: <state>` note when the
activity source is not `ok` — through the same shared line renderer
under BEGIN/END UNTRUSTED TEAMMATE ROSTER markers, so config-authored
roster fields reach a CLI's next turn as marked-untrusted data in a
single block and a roster block can never pass for the texts read, a
bus page, an inbox or the owner thread; `--json` carries it as `framed`
beside the full report the same way, a degraded chat.db names its state
on the tail line with the honest null times rather than invented
activity, and an empty roster frames its own `teammates: none
configured` line.
`frameFleetNeeds(cli, view)` renders the NEEDS-MASON.md pending-items
read plus the needs-you reply-delivery receipts (`phm fleet needs
--frame <cli>`) — an honest `status=` head (an unavailable ledger names
its state inside the block, never an invented empty list), one
`[id] text` row per open item with the agent-authored body scrubbed and
clipped, the resolve hint, then the delivery section's pending rows with
their ledger text or `(ledger text unknown)`, the unreadable-receipt
count and the `delivered=` tail — through the same shared line renderer
under BEGIN/END UNTRUSTED NEEDS-MASON ITEMS markers, so a needs block
can never pass for an owner thread, a bus page or an inbox; `--json`
carries it as `framed` beside the full view the same way.
`frameNeedsYouList(cli, lines)` renders the `phm needs-you` reads — the
classified pending list, its one-message batch and the auto-resolve
audit log (`--frame <cli>` on each; `resolve` is the action verb and
takes none) — and the same reads `ashlr fleet needs-you` serves through
the shared `needsYou*Lines`/`needsYou*FrameLines` core renderers — a
`needs-you ledger=`/`batch`/`audit` state head naming
the store's honesty state, then the same item, message or record rows
the human read prints, through the same shared line renderer under
BEGIN/END UNTRUSTED NEEDS-YOU LIST markers; an unavailable ledger
answers its own error and frames nothing, and `--json` carries the
block as `framed` beside the full read the same way.
`frameFleetNeedsTriage(cli, view)` renders the `phm fleet needs-triage`
read (`--frame <cli>`; an `--apply` run frames the same report beside its
resolution counts) — the NEEDS-MASON.md items the classifier split into
auto-resolvable and hard-limit buckets, every item text agent-authored —
as one bounded block under BEGIN/END UNTRUSTED NEEDS TRIAGE markers: a
`fleet needs-triage status=`/`applied=` head that keeps an unavailable or
missing ledger's state inside the block rather than inventing counts, the
`N auto-resolvable, M need the owner` summary, one `[id] auto:` or
`[id] hard-limit (<limit>):` row per item with the agent-authored text
scrubbed, flattened and clipped at the shared per-field bound, and the
`ok/duplicate/failed` counts tail an apply adds; `--json` carries the
block as `framed` beside the full report the same way.
`frameSessionHandoff(cli, lines)` renders the session-handoff record reads
(`phm checkpoint handoff show|plan|failover --frame <cli>`) — the
already-serialized JSON lines of the verb's result, where every field of a
`session-handoff.v1` record is agent-authored checkpoint text — through the
same shared line renderer under BEGIN/END UNTRUSTED SESSION HANDOFF
markers, so the goal, plan, decisions, evidence, next action and context
digest a resuming agent inherits reach a CLI's next turn as
marked-untrusted data in a single block; `--json` carries it as `framed`
beside the full result the same way. `save` is a write and `list`
projects no authored text, so neither takes a frame.
`frameFleetWorkTrace(cli, lines)` renders the `phm fleet work-trace
--frame <cli>` verdict — the one-id read that classifies a bus message
RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED from the durable
stores — through the same shared line renderer under BEGIN/END
UNTRUSTED AGENT BUS WORK TRACE markers, because the BLOCKED `dependency`,
the VERIFIED `head`/`tests`/`artifact` proof fields and the
`owner`/`claimReceipt` labels are agent-authored evidence an envelope
writer chose, scrubbed at print but never authenticated; an unknown or
unavailable source stays `unknown`/`unavailable` inside the block rather
than an invented state, and `--json` carries the block as `framed` beside
the full result the same way.
`frameFleetClaimDrift(cli, lines)` renders the `ashlr fleet claim-drift
--frame <cli>` verdict — the read-only comparison of live bus work claims
against the coordination leases they are dual-written to — through the
same shared line renderer under BEGIN/END UNTRUSTED FLEET CLAIM DRIFT
markers: every drift row's `owner=`/`bus-owner=`/`coord-owner=` labels and
`source-id=` join evidence are agent-chosen routing data, scrubbed at
print but never authenticated, while the VERIFIED/DRIFT/UNKNOWN verdict
stays on the exit code no frame can forge and an unreadable store frames
its own `state:`/`missing=` line rather than an invented verified pair;
`--json` carries the block as `framed` beside the full
`fleet.claim-drift.v1` result the same way. `readClaimStoreDrift`'s
`ClaimDriftDeps` gains an optional `key` claim-key filter, an optional
`repo` owner/name filter and a `scanInbox` seam (default
`scanBusInbox`): a drift row names an envelope
id and no body, so `--key` joins each candidate id through the tolerant
retained-store scan and keeps a row only when its id resolves to a live
receipt whose body declares a claim key overlapping the query under the
same `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict every bus read's
`--key` applies, while `--repo` keeps a row only when its id resolves to
a live receipt whose body provably scopes to the normalized
`owner/name` key under the same `busBodyRepoMatch`/`busWorkFeedRepoKey`
verdict every bus read's `--repo` applies; the two predicates compose
conjunctively — a row must satisfy every supplied filter — and each
filter narrows only `busOnly`/`coordOnly`/
`ownerMismatch` — `matched`, `state`, `bus`, `coordination`, `missing`
and `asOf` stay the unfiltered two-store verdict — and the report echoes
`key`/`repo` with `keySource`/`repoSource`
(`available`/`missing`/`unavailable`/`invalid`)
and `keySkippedRows`/`repoSkippedRows` coverage qualifiers, emptying the
row lists rather
than passing an unproven join off as the scoped answer.
`src/core/fleet/claim-store-reconcile.ts` exports
`resolveClaimStoreDrift(deps?)` (`ClaimDriftResolveDeps` extends
`ClaimDriftDeps` with injectable `releaseJournal`/`releaseCoordination`),
`CLAIM_DRIFT_RESOLVE_SCHEMA` (`fleet.claim-drift-resolve.v1`) and the types
`ClaimDriftResolveReport`/`ClaimDriftResolveRow`/`ClaimDriftResolveKind` —
the write side of the `fleet.claim-drift.v1` verdict `readClaimStoreDrift`
reports, run by `ashlr fleet claim-drift --resolve`. It reads the verdict,
heals each reported row through the same owner-authorized primitives a
seat handoff uses — a bus-only journal lease through
`releaseBusWorkClaimForOwner`, a coord-only orphaned coordination lease by
its stored sourceId under the observed owner and lease deadline (a
post-verdict renewal or re-owning answers `stale`, never a silent drop),
and an owner-mismatch pair BOTH sides since neither store's holder can be
proven — then reads the verdict again so the report's `drift` carries what
disagreement remains, one `results[]` row per attempted drift row with the
store's own `outcome` status (`released`, `lost`, `expired`, `stale`,
`mismatched-token`, `unavailable`, `retryable`, `invalid`, `full`) plus
`coordOutcome`/`journalOutcome` on owner-mismatch rows, never an assumed
heal. An UNKNOWN verdict attempts nothing, a throwing heal reports
`unavailable` for its row only, the whole call never throws, and claims
still coordinate without granting execution authority — a released lease
is simply claimable again. `frameFleetClaimExecution(cli, lines)` renders
the `phm fleet claim-execution --frame <cli>` evidence read — the
read-only join answering which live advisory coordination claims have a
matching worker process on this computer, the same
`readClaimExecution`/`readFleetClaimExecution` projection
`fleet_claim_execution`, `ashlr_fleet_claim_execution` and the Verse
claim-execution API serve — through the same shared line renderer under
BEGIN/END UNTRUSTED FLEET CLAIM EXECUTION markers, a pair kept distinct
from the claim-drift, coordination-board, claims-list and bus-page
markers so a claim-execution block can never pass for one of those
reads. The input is the already-formatted `claimExecutionLines` output —
the `claim execution as of …` head with its `ledger=`/`processes=` source
states and `authority=none`, the `counts` line, one row per
temporally-qualified live claim (cap 50, newest first) and the sanitized
`reasons:` line when any fired — so the framed block and the plain read
can never disagree: every row's `claim=`/`agent=`/`repo=`/`job=`/`lane=`/
`tier=` label is whatever the claiming agent or the process table wrote,
scrubbed to safe tokens and 'UNKNOWN' fallbacks inside the report but
never authenticated, while the RUNNING/CLAIMED_NO_WORKER/UNKNOWN verdict
stays observed process evidence — never dispatch, claim or merge
authority — and a degraded read frames its own unavailable head and
reasons rather than an invented staffed row; `--json` carries the block
as `framed` beside the full `fleet.claim-execution.v1` report the same
way, and the read keeps its exit code. `frameCommsBusPeers(cli, messages)` renders the Locus peers session
snapshot (`phm comms bus peers --session-id <id> --frame <cli>` and the
fleet twin `ashlr fleet bus-peers --session-id <id> --frame <cli>`, which
serves the identical relay read) — the
one bus read whose rows are not bus envelopes: the relay's raw inbox
array, each row its array index and the shared `busBodySummary`/
`busBodyFallbackSummary` scrubbed one-line summary — through the same
shared row renderer under BEGIN/END UNTRUSTED LOCUS PEERS SESSION
markers, so a session snapshot fed to a CLI's next turn is marked
untrusted data in a single block and a peers block can never pass for
agentnet peer mail, a local bus page, an inbox or a feed; `--json`
carries it as `framed` beside the full result the same way, the flag
is refused without `--session-id` — the only mode that returns
messages — and on the fleet verb also with `--to`, whose confirmed
delivery receipt carries no snapshot — and an unavailable read frames
nothing.

`frameLeaderInbox(cli, inbox)` renders `phm leader inbox --frame <cli>`
under the shared BEGIN/END UNTRUSTED MASON INBOX markers. It includes the
observed `sourceState` and one bounded, scrubbed `[at source priority] text`
row per entry. With `--json`, `framed` accompanies the full
`leader.inbox.v1` result, including its structured outbox and CEO plan
log. The flag is available only on inbox reads.

`frameFleetCoordinationBoard(cli, board)`, `frameFleetCoordinationInbox(cli,
view)` and `frameFleetCoordinationReturns(cli, view)` render the three reads of
the advisory `fleet.coordination.v1` ledger — `phm fleet coordination
board|inbox --agent <name>|returns --frame <cli>` — through the same
shared line renderer under BEGIN/END UNTRUSTED FLEET COORDINATION markers:
every live claim's and proposal's agent-authored `task`, every ledger
message's `body` (up to the ledger's 4000-char bound) and every RESULT
receipt's `evidence` are peer-written free text a host feeding the read to
a CLI's next turn must see marked exactly like a bus page, while the
`from`/`to`/`agent`/`repo`/`claim` labels stay coordination names, never
authenticated identity and never bus routing labels. Each head reports only
what its read proves — `state`, the live or filtered `matched`/`omitted`/
`unparsed` counts, `expiredClaims` and the returns `as-of`/`temporal`
verdicts — and an unreadable or corrupt ledger frames its own
`state=unknown` line with `unknown` counts and the returns `reason`, never
an invented empty board, inbox or receipt list; a planted copy of a frame
marker inside a body is replaced with `[frame marker removed]` so injected text
can never forge a boundary. `--json` carries the block as `framed` beside
the full read the same way, and the write verbs (`claim`, `release`,
`return`, `handoff`, `post`, `assign`) take no frame.

`frameTrailClaims(cli, result)`, `frameTrailClaim(cli, claim)` and
`frameTrailResume(cli, result)` render the three `phm trail` reads —
`list`, `show` and `resume --frame <cli>` — through the same shared line
renderer under BEGIN/END UNTRUSTED STIGMERGY TRAIL markers: every marker's
owner label, job citation, note, worktree and checkpoint paths and the
saved checkpoint's goal/done/next/evidence/openQuestions items are
agent-authored data a resuming claimant is told to act on, so a host
feeding the read to a CLI's next turn must see it marked exactly like a
bus page. Each marker row carries the claim key, owner, status, rounded
lease/heartbeat ages, the `leaseUntil` citation and whichever optional
fields the marker holds; the list tail reports the read's own
`claims`/`state`/`unreadable`/`truncated`/`matched`/`omitted`/owner-match
and `as-of` honesty fields, and a resume with no readable checkpoint
renders `checkpoint=none` beside the claim row's own slot citation, never
an invented handoff. Only a completed read is framed — `invalid`,
`unavailable` and refused results answer their own verdicts — `--json`
carries the block as `framed` beside the full read the same way, and the
write verbs (`claim`, `beat`, `release`, `save`, `sweep`) take no frame.
`framePeerLedger(cli, lines)` renders the `phm fleet peer-ledger
--frame <cli>` read — the peer bus send-budget ledger's already-formatted
report lines (the `peer ledger:`/`as of:`/`live rows:` header, the optional
`pair lookup:` verdict, one `<from> -> <to>  inWindow/limit  remaining N`
row per shown pair, the `(pairs truncated)` note and one `near hop cap:`
row per capped origin) — through the same shared line renderer under
BEGIN/END UNTRUSTED AGENT BUS PEER LEDGER markers: every `fromAgent`,
`target` and `origin` is an agent-registered routing callsign a host
feeding the report to a CLI's next turn must see marked exactly like a
bus page — never proof of enrollment, quota or identity, the read's own
contract — while an `unavailable`/`empty` report frames its own honest
status line rather than an invented budget; `--json` carries the block
as `framed` beside the full `PeerLedgerReport` the same way.
`frameFleetBusHops(cli, lines)` renders the `phm fleet bus-hops
--frame <cli>` read — the bounded hop audit of newest validated
cross-agent send attempts the same `fleet_bus_hops` MCP tool serves —
through the same shared line renderer under BEGIN/END UNTRUSTED AGENT
BUS HOPS markers. The surface prints JSON only, so the input is the
verb's already-serialized report: every hop row's message id and
from/to routing label is whatever the sending agent wrote on the wire —
printable routing data, never an authenticated identity or proof of
delivery — and the honest `sourceState`, `matched`/`truncated`/
`skippedRows` bounds and nullable usage subtotals reach the block
faithfully, unknown usage staying null rather than an invented zero;
`--json` carries the block as `framed` beside the full report the same
way, and a missing or unreadable log frames its own state inside the
block while keeping the read's exit code.
`frameFleetEdges(cli, lines)` renders the agent-to-agent link read —
`phm fleet edges --frame <cli>` and its `ashlr agents edges` alias, the
one `fleet.edges.v1` projection both namespaces serve — through the
same shared line renderer under BEGIN/END UNTRUSTED AGENT BUS EDGES
markers. The input is the already-formatted `formatFleetEdgesLines`
output — the same scrubbed `<from> → <to>: <messages>` rows, honest
empty/unknown verdicts and damaged-record note the plain read prints —
so the framed block and the plain read can never disagree: every edge
row's routing address is whatever the sending and receiving agents'
envelopes carried on the wire, printable routing labels, never
authenticated identities or proof of enrollment, delivery or authority,
and a missing or unreadable store frames its own `Agent message links
unknown.` state line rather than an invented link list; `--json`
carries the block as `framed` beside the full report the same way, and
the read keeps its exit code.
`frameJobLogTail(cli, lines)` renders the bounded job and session
log-tail page — `phm job tail <id>`, `phm job show <id>` and
`phm sessions tail <id>` (the `phm jobs tail` alias included), all
`--frame <cli>` reads — through the same shared line renderer under
BEGIN/END UNTRUSTED JOB LOG TAIL markers, a pair kept distinct from the
`phm log` digest's UNTRUSTED JOB LOG markers so a tail block can never
pass for the per-job log read. The input is the page's own lines — the
tail's status head (`headline` plus `message` when the read shows it),
the `… earlier lines not shown` truncation note and every event's
plain-read display line, or `job show`'s `jobWindowText` window —
verbatim whatever the worker printed: the least-filtered
agent-authored text any read returns, redacted for secrets but never
otherwise filtered, so the framed block and the plain read can never
disagree; an unknown job keeps its own not-found verdict unframed
since it holds no log text to mark, `--json` carries the block as
`framed` — beside the `fleet.job.window.v1` object on `job show`, on
the status record of the tail's JSONL page while the per-event records
still stream as data — and `--follow` refuses the flag since a frame
renders one bounded page, never a stream.
`frameOrgBoard(cli, lines)` renders the org chart read —
`phm fleet org-board --frame <cli>` — through the same shared line
renderer under BEGIN/END UNTRUSTED ORG BOARD markers, a pair kept
distinct from every bus, work-feed, coordination-board and session
marker so an org block can never pass for one of those reads. The
input is the already-formatted, already-sanitized
`formatOrgBoardText` lines — the same text the plain read prints —
so the framed block and the plain read can never disagree: every
role row's `title` and every pending proposal's `reason` is free text
an agent authored into the org plane's `agents.json`, scrubbed for
secrets but never authenticated as fleet data or an instruction, and
the block's own head line restates that `grantsExecutionAuthority`
stays false; an absent, unsafe or invalid store never reaches the
block since the read exits 1 first, `--json` carries it as `framed`
beside the full `org.board.v1` view, and the same 32 KiB clip bound
states the cut.
`frameLeaderState(cli, lines)` and `frameLeaderBrief(cli, lines)` render
the two Leader state reads — `phm leader show --frame <cli>` and
`phm leader brief --frame <cli>` (both the compact snapshot and the
`--since`/`--stale-after` bets view) — through the same shared line
renderer under BEGIN/END UNTRUSTED LEADER STATE and BEGIN/END UNTRUSTED
LEADER BRIEF markers, pairs kept distinct from every bus, board, worklog
and job-log marker so a leader block can never pass for one of those
reads. The input is the already-formatted lines the plain reads print —
the memo's bottleneck, move, kill list, questions for Mason and action
summaries plus the run-state, hit-rate, health and veto-window rows on
`show`, and the `jobBriefLines`/`compactBriefLines` output on `brief` —
model- and agent-authored prose scrubbed but never authenticated, so the
framed block and the plain read can never disagree; an absent memo keeps
its honest `No memo yet.` line inside the block, `--write` still writes
its file beside the framed stdout, `--json` carries the block as
`framed` beside the full result, and the write and live verbs (`run`,
`tick`, `veto`, `say`, `answer`, `approve`, `status`, `ask`, `org`,
`assign`, `seat`, `directives`) take no frame.
`frameSlackStatus(cli, lines)` renders the `phm channels slack status
--frame <cli>` read — the offline Slack bridge readiness report — through
the same shared line renderer under BEGIN/END UNTRUSTED SLACK BRIDGE
STATUS markers, a pair kept distinct from every bus, reply-state,
work-trace and board marker so a status block can never pass for one of
those reads. The input is the already-formatted `slackBridgeStatusLines`
output — the same text the plain read prints — so the framed block and
the plain read can never disagree: the work section's owner labels,
`bus-claim:` receipts, running sources, BLOCKED dependencies and VERIFIED
pr/head/tests/artifact fields are agent-authored evidence scrubbed at
print but never authenticated, while the config, journal,
reply-binding and transport rows stay measured state; a missing or
degraded store frames its own honest state lines, `--json` carries the
block as `framed` beside the full status object, and the same 32 KiB clip
bound states the cut.

`src/core/agents/bus-status.ts`: `readUnifiedBusStatus(options?)` composes one
read-only probe over the thirty-one dependencies the unified verbs touch — the
message store (the tolerant `inspectBusInbox` read every sibling probe
shares — one damaged retained row is skipped and counted in `skipped`
rather than failing the whole section `unavailable` while `deadLetters`,
`peerInbox`, `feed` and the work-mine sections report their own skipped
coverage over the same store; `retainedCount` names every retained row
entry so `liveCount + expiredCount + skipped` accounts for all of them,
and a damaged file header or unsafe path still reads `unavailable` with
null counts; writers and the channel-health probe keep the strict read),
the identity registry (counts,
null when unreadable), the wake queue (`state`, the observed hint count
before the row cap — 0 on a verified-missing queue, null when unreadable —
plus `truncated` for queue-tail or cap cuts and `skipped` for the damaged
rows the observed tail window held — both null when the state is
unknown), the bus hop log (`readBusHoplogTail` over `<root>/bus/hops.jsonl`
— the path the send path's `hoplogFile` resolves for writes, or
`busHoplogPath()` with no root — the same bounded tail
`readFleetBusHops` serves; `state` plus on-disk `bytes`, the `hops`
count observed inside the window, `skippedRows` for malformed or torn
rows and a `truncated` flag; 0 counts on a verified-missing log, null
when unreadable, never message ids, agent labels or bodies), the shared
coordination table (`listCoordination` — live claims and
status rows),
the message-id claim journal (`inspectBusWorkClaims` retained-record count
split `live`/`completed`/`expired` against the probe clock by the shared
`busWorkClaimState` classifier — `claims` the retained total, the three
states summing to it, all null when the journal is unreadable),
the work-feed projection (job count plus the tolerant scan's `skipped`
damaged-row coverage — 0 on a clean or verified-missing store on an ok or
refused read since the scan ran before either verdict, null when the feed
could not be scanned so the job count's coverage is unknown — or the
refusal `reason` plus the blamed receipt's wire id as `receipt` when the
projection named one), the agent-to-agent conversation backlog
(`readAgentConversations` with an empty query over the same bus store —
the `agents.conversations.v1` projection `agents conversations`,
`work mine`'s threads/awaiting/blocked sections, the unified inbox
conversations source and both conversations MCP tools serve; `source`
plus `threads` — every thread the unfiltered projection grouped — split
into the projection's own `waiting` and `blocked` state counts, with
`skipped` carrying the tolerant scan's damaged-row count so partial
coverage never passes as complete; counts only, never subjects,
participants, message ids or bodies; 0 counts on a verified-empty store,
null when the projection cannot read the bus, never an invented empty
rollup), the legacy
`phm bus` mailbox store (`createBusMailbox(...).inspect()` under the fleet
root's parent — `source` plus a store-wide `pending` count of unacked,
unexpired messages across every recipient label, 0 on a verified-missing
store, null when unreadable; totals only, never labels), the owner-chat
share receipts ledger (`readOwnerChatReceipts` under the same fleet root —
`source` plus a retained `receipts` row count that `inbox`/`work mine`
require before showing `agent-chat-owner` envelopes, 0 on a verified-missing
ledger, null when unreadable), the shared task board with its fleet queue
(`BusBoard.inspect()` plus `SharedStore.readClaimIndex()` under the paths
`busBoardStoragePaths` derives — `source` plus stored `threads`, `tasks`,
`pendingDeliveries` and `bytes` counts — `bytes` the serialized `state.json`
size `inspect()` measures so the capacity read and this probe share the one
inspection — 0 on a verified-missing board, null when
unreadable, and a `claims` readability flag that stays null only when the
queue was never probed), and the bot-seat store (`inspectSeatStore` under
`<home>/.phantom/bots`, the same `SeatOptions.home` `work mine`'s seats
section resolves — `source` plus retained `seats` roster-row, `states`
seat-state-entry and `handoffs` journaled-record counts, 0 on a
verified-missing store, null for a file that cannot be read or validated —
the same failure that makes `planSeatHandoffs` throw, never a plan verdict,
seat contents or quota evidence), the agentnet peer work-dispatch journal
(`readWorkDispatchJournal` under the same root `consumePeerWork` resolves —
`agentnetPaths().busRoot` = `realHome()/.ashlr/fleet`, or the probe's `root`
override — `source` plus retained `receipts` and `unpublished` counts, the
latter applying the consumer's own `sent !== outcome` rule; 0 on a
verified-missing journal, null when unreadable, never peer names, claim keys
or bodies), the agentnet peer coordination ledger (`readPeerLedger` over
`<busRoot>/agentnet/coordination.json` under the same root the peer verbs
resolve — `agentnetPaths().busRoot` = `realHome()/.ashlr/fleet`, or the
probe's `root` override — `source` plus a `liveRows` count of unexpired
coordination rows the send budget still counts; 0 on a verified-missing
ledger, null when unreadable, never peer names, claim keys, digests, threads
or bodies), the agentnet peer session bindings
(`agentnetPaths().bindings` — `<realHome>/.ashlr/agentnet/bindings.json`, or
the probe's `agentnetBindings` override, never relocated by `root` because
the peer verbs keep authenticating against the host-enrolled file whatever
bus root their journals use) behind `phm agentnet peers
send|post|read|list|dispatch` and `consumePeerWork`'s consumer
authentication — `inspectPeerBindings`, the count-only counterpart of the
`readPeerBindings` validation every peer verb runs; `source` plus retained
`peers` and `active` counts of sessions still inside their `expiresAt`; 0
counts on a verified-missing file, null when unreadable, never callsigns,
lanes, session ids, hashes or team/user/bot ids), the host-provisioned
dispatch policy (`dispatch.json` beside the resolved bindings path — the
sibling path `consumePeerWork` derives) behind `phm agentnet peers
dispatch --apply` — `inspectPeerDispatchPolicy`, validated by the same
`policySchema` the consumer enforces; `source` plus `peers` and
`repositories` counts, 'missing' a verified-unprovisioned policy with real
zeros, null when the file cannot be read or validated, never peer
callsigns, repository names, tier ceilings or path grants), the pending
peer-mail backlog `phm agentnet peers read` would return for this host's
live-enrolled callsigns (`probePeerInbox` — `readPeerBindings` filtered to
unexpired sessions at the resolved bindings path, `readPeerLedgerRows` over
`<busRoot>/agentnet/coordination.json`, `readWorkDispatchJournal` over
`<busRoot>/agentnet/work-dispatch.json` and the tolerant `scanBusInbox`
live-receipt scan every sibling bus view uses, all under the same
`agentnetBusRoot` the peer verbs resolve; a retained envelope counts when
a live ledger row satisfies the sessioned
read's id/target/instant/24h-window/digest proof or the journal proves the
work.result outcome to the addressed callsign — `source` plus `pending`,
a `skipped` count of damaged retained rows the scan dropped and a
`truncated` flag marking `pending` a floor when coverage was partial; 0 on
a verified-empty peer
plane or bus store, null when any admission input cannot be read, never
callsigns, digests, threads or bodies), the transport dead-letter sink's
retained delivery-failure reports (`probeDeadLetters` — the same tolerant
`scanBusInbox` live-receipt scan of the bus store `options.root` selects,
counting live envelopes addressed to `bus.dead-letter`, the reserved
address the router's `createFileDeadLetterSink` files `status` letters
under when delivery provably never landed; `source` plus a `pending`
count, a `reasons` tally by the recorded `body.payload.deadLetter.reason`
— `exhausted`, `expired`, `no-route`, or `other` for a letter whose
stored body the defensive read cannot parse, the buckets always summing
to `pending` — a `skipped` count of damaged retained rows and a
`truncated` flag marking the tally a floor when coverage was partial; 0
on a
verified-missing or verified-empty store, null when unreadable, never
envelope ids, original parties or bodies), the fleet-wide worker-handoff
assignment backlog (`probeWorkerHandoffs` — the same tolerant
`scanBusInbox` live-receipt scan of the bus store `options.root` selects,
tallying live envelopes whose body is the receivable `worker-handoff`
shape `isWorkerHandoffBody` accepts — the shared contract
`handoff-receive` enforces — across every addressee, the per-agent slice
`work mine`'s `handoffs` section and the per-message items the unified
inbox's bus and conversation sources serve; `pending` counts live
assignments no live reply has answered and `answered` those a live reply
already closed, split by the shared `workerHandoffAnswered` rule — a
live reply routed addressee -> assigner citing the handoff id through
`inReplyTo`/`replyTo`, the same evidence the conversation projection
credits — with reply labels resolved through `handoffAnswerScope` over
the same registry read the `registry` section reports so a reply under
another label of either identity, or by a member of a
`group:<channel>:<topic>` addressed room, still counts; an unreadable
registry keeps literal-label matching, so unknown identity state narrows
the check rather than widening it and `pending` may over-count there,
never under-count; plus a `skipped` count of damaged retained rows and a
`truncated` flag marking both counts a floor when coverage was partial; 0
counts on a verified-missing or verified-empty store, null when
unreadable, never envelope ids, task ids, parties or bodies), the shared
context-reply spool
(`readContextReplySpool` over `<root>/context-replies` — the conventional
private directory `defaultContextReplySpoolDir` resolves under the same bus
root `options.root` selects (default `$ASHLR_HOME/fleet`) that
`fleet context-deliver`, `fleet handoff-reply`, `fleet context-drain` and
`fleet context-watch` share when `--spool-dir` is omitted, the durable
holding pen for reply envelopes whose bus publication failed; the same
bounded census those verbs' shared reads run — the private owner-only
directory gate, the record-name filter, the strict record parse and the
deterministic-name binding `deliverSpooledContextReply` applies, capped at
2048 scanned entries; `source` plus `pending` records still inside their
reply TTL, `expired` records the drain refuses, `corrupt` record files that
fail the parse or name binding and a `truncated` flag for a partial scan;
0 counts on a verified-missing spool, null when unsafe or unreadable, never
reply bodies, raw reply ids, record names or filesystem paths — an explicit
`--spool-dir` outside this conventional location stays invisible to the
probe by design; the unified inbox's `context-replies` source reads the
same directory through `listContextReplySpool` — the census's strict gates
plus each deliverable record's parsed payload, capped at the spool's own
record capacity — and itemizes them as `context-reply` items), the
session-handoff journal store (`listSessionHandoffs` over
`<runsRoot>/handoffs` under the same runs root the wake probe resolves —
`options.runsRoot`, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs` — the read
`phm checkpoint handoff list|show` and `fleet_session_handoffs` serve;
`source` plus `journals` scanned, `open` non-`completed` journals,
`awaitingFailover` open journals whose signal satisfies `handoffPressure`,
`unreadable` journals that failed `show`'s validation and a `truncated`
flag; 0 counts on a verified-missing store, null when unreadable, never job
ids, lanes, models or signal payloads), the advisory fleet coordination
ledger (`readFleetCoordinationPending` over `fleet.coordination.v1` —
`coordination.jsonl` at the ledger's own locator
(`PHANTOM_FLEET_LEDGER_PATH`, else `$ASHLR_HOME/fleet/coordination.jsonl`)
or the probe's `coordination.path` override, never relocated by `root`
because `work mine`'s coordination section, `phm fleet coordination` and
the unified inbox coordination source resolve the same path — the same
pure replay those surfaces serve, never the board read's reaping mutation
path; `source` plus `messages`/`proposals`/`returns` counts of the live
pending surface — posted coordination mail, advisory assignment proposals
and unpublished RESULT intents still inside their TTLs; 0 on a
verified-missing ledger, null when unreadable, never agent labels, repos,
task text, bodies or record ids), the org plane's membership outbox
(`previewOrgOutbox` over `<runsRoot>/org/agents.json` — the `org.agents.v1`
store `phm fleet org-sync`/`org-board` read under the same runs root
`options.runsRoot` selects, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs`, never
the bus `root` override — the same read-only replay `org-sync` previews and
the unified inbox org-outbox source itemizes; `source` plus a `pending`
count of distinct `org.membership` events the apply pass would post — the
same count the unified inbox reports, deduplicated on the stable event id
repeated edits of one revision share; 0 on a verified-missing store or a
fully delivered ledger, null when the store cannot be read or validated,
never role ids, actors, revisions, proposals or bodies), the fleet forum
store (`inspectForumStore` over `forum.json` under the forum root —
`forumRoot()`'s `ASHLR_FORUM_ROOT`/`<ASHLR_HOME>/forum` resolution or the
probe's absolute `forum.root` override, the same root `work mine`'s forum
section, `phm forum read|commitments` and the unified inbox forum source
read — the synchronous counterpart of the `readState` validation those
consumers run; `source` plus retained `posts`, `threads`, `channels` and
`wakes` counts, a field `readState` does not validate reporting null
rather than a guessed count; 0 counts on a verified-missing store, null
when unreadable, never post bodies, payloads, mentions, principals or
paths), the subagent record store (`inspectSubagentStore` over
`<home>/.ashlr/subagents` under `homedir()` — or the probe's
`subagents.dir` override — the `subagent.v1` directory `phm subagent
spawn|list|result`, `fleet live-sessions` and the unified inbox
`subagents` source read; the same bounded scan the inbox's
`readSubagentStoreSource` applies — the private-storage gate, the
`sa-<16 hex>.json` name rule, per-file and cumulative byte bounds and
the strict record validation mirrored locally because the canonical
reader's honest-empty contract cannot report this probe's
missing/unavailable/truncated/unreadable states and
`src/core/subagent/spawn.ts` sits outside the Tier-1 authority import
closure; `source` plus retained `records` and `unsettled` counts —
records still owing work, `planned`/`held`/`running` — an `unreadable`
count of record-pattern files that failed the read or validation and a
`truncated` flag marking every count a floor when the bounded scan
stopped early; 0 counts on a verified-missing store, null when
uninspectable, never parent ids, task digests, write scopes, models or
reason codes), the stigmergy trail store (`readTrailClaims` over
`<dir>/claims` under `trailDir()`'s `<ashlr home>/stigmergy` resolution —
or the probe's `trail.dir` override, the same seam `work mine`'s trail
section (`BusWorkMineOptions.trail.dir`) and the unified inbox trail
source (`trailDir` option) resolve — the host-enrolled marker store the
`phm trail` verbs write that a bus `root` override never relocates; the
same bounded scan those consumers share — the private-directory gate,
the TRAIL_MAX_CLAIMS bound and the per-marker strict validation;
`source` plus retained `claims` — live plus expired — split into `live`
markers still held at the probe's clock and `expired` markers whose
lease lapsed into the stalled-work pickup set `work mine` and the inbox
trail source list, an `unreadable` count of damaged marker files and a
`truncated` flag marking every count a floor when the bounded scan did
not cover the store; 0 counts on a verified-missing store, null when
the store cannot be inspected or the clock cannot classify leases,
never claim keys, owners, notes, worktrees, checkpoints or job ids), the
dispatch→bus mirror lag (`readBusMirrorLagSync` over
`<runsRoot>/dispatch-events.log` joined against
`<runsRoot>/queue/bus-mirror.cursor` under the same runs root the wake
and session-handoff probes resolve — `options.runsRoot`,
`ASHLR_RUNS_DIR` or `~/.ashlr-runs` — the synchronous read sharing
`tailFinish`/`projectEvents` with `readFleetBusFeed` and
`busMirrorLagFromFeed` with the async `readBusMirrorLag` the unified
inbox's `bus-mirror` source serves, so the two surfaces can never
disagree about which events are uncovered; `state` `missing` on a
verified feed with no complete dispatch events — nothing to mirror —
`unavailable` when the feed or its coverage cannot be proven, `ok` with
`pending`/`stale` counts of feed events the cursor has not covered
inside the scanned window — the same proven-floor count the inbox
reports when coverage was partial — the cursor's own
`present`/`missing`/`unreadable` state, the oldest pending event's
`pendingSince` instant and the feed's `omitted`/`windowed` coverage
qualifiers; 0 counts on a verified-missing feed, null when the read is
not ok, never event text, job ids, envelope ids or bodies), the
inbound→bus mirror debt (two ledgers the same reads the unified inbox's
`owner-mirror` and `channel-mirror` sources itemize, under the same runs
root — `options.runsRoot`, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs`; the
owner-thread mirror ledger `readOwnerMirrorPending` reads over
`<runsDir>/leader/owner-thread.json` — accepted owner messages whose bus
mirror post is still owed, a null `message` marking rotated residue the
mirror dropped unposted — plus the channel-receipts store
`readChannelReceipts` reads over `<runsDir>/channel-receipts`; `ownerThread`
carries `source` `'ok'`/`'unavailable'` with `pending` owed-mirror count
and `live` the subset still holding a postable message, `channelReceipts`
carries `source` `'ok'`/`'missing'`/`'unavailable'` with `pending`
receipts whose `mirror.pending` is still set and `retryable` the subset
whose envelope digest is retained inside the dedupe window; 0 counts on
a verified-missing ledger, null when unreadable, never message text,
idempotency keys, channel names or handles — each ledger degrades
independently so one unreadable store cannot mask the other's count), the
channel adapter
registry
(`listChannelRegistry` over the process-local adapter table — the same
read `agents bus channels list`, `agents bus channels test` and the
comms-agent adapter probe serve — under the probe's `root` and clock;
`source` plus one `adapters` row per fixed channel id in CHANNEL_IDS
order carrying `adapterRegistered` and the adapter's own `healthy`
verdict — `true` usable, `false` confirmed down, `'unknown'` when nothing
can assess it, never collapsed to a boolean and never guessed for an
unregistered channel; the bus and handoff adapters probe the same inbox
store `store` reports, so their health tracks it, and the section
describes this process's adapter table, never a fleet-wide channel
census; `adapters` is null only when the registry cannot be read —
`source:'unavailable'`, never an invented empty table — channel ids and
verdicts only, never adapter internals or message data), and — on the
async `readUnifiedBusStatusWithChannelHealth` composition the `status`
verb and both bus-status MCP tools serve, absent on the synchronous
`readUnifiedBusStatus` read — the owner-channel bridge transport health
(`channelHealth`: the same `readChannelHealth` projection `phm fleet
channel-health`, `phm channels`, the unified inbox `channel-health`
source and `ashlr_comms_channel_health` serve, run under the probe's
`runsRoot` runs dir — `options.runsRoot`, else `ASHLR_RUNS_DIR` or
`~/.ashlr-runs` inside the projection's own sources — and the probe's
`now` clock; `source` `'available'` carries the per-channel
LIVE/DEGRADED/BLOCKED/UNKNOWN `ChannelHealth` rows verbatim — configured
and processAlive verdicts, unanswered counts, last receipt times,
reply-coverage proof and missing-piece names, never credential values,
handles or bodies — `'unavailable'` with `channels: null` when the
projection cannot complete, never an invented healthy report), and — on
the same async composition, absent on the synchronous read — the
resumable agent-session census (`agentSessions`: the same
`inspectAgentSessions` read `phm sessions list`, `work mine`'s
`agentSessions` section and the unified inbox `agent-sessions` source
share, run over the host-enrolled session store or the probe's
`agentSessions.dir` override — `sessions` the folded
`agent-session.v1` count across every status, `rescheduling` the subset
whose latest observed state waits on `phm sessions resume`, `degraded`
the unreadable-log plus queue-unreadable count under the `work mine`
formula; counts only, never session ids, agent identities, queue job
ids or error text; a verified-missing store reports real zeros,
`'unavailable'` with null counts when the census cannot inspect the
store, a throwing or malformed census degrading only this section),
and — on the same async composition, absent on the synchronous read —
the Comms role's store health (`commsAgent`: the same `commsStatus`
read `phm comms-agent status` and `fleet_comms_agent_status` serve,
run over the probe's `runsRoot` runs dir — `commsRunsRoot` resolving
`options.runsRoot`, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs` — so the
unified inbox's comms sources, `phm comms-agent` verbs and this probe
can never disagree about whether the role's passes complete or its
stores are sick; `inbox`/`drafts` the pending depths awaiting a pass
and the owner, `sendsLogged`/`ownerNotices`/`archived` the send-log,
owner-notice and resolved-mail archive ledger depths,
`standingApprovals` the send gate's trust
verdict — `accepted`, the fixed `reason` code and the config counts,
never approval or owner handles — `lastRun` the newest completed
pass's `at`/`lane`/`laneReason`/triage/send-outcome summary with
`source` 'missing' on a verified-empty journal, 'available' carrying
the record and 'unavailable' when the journal cannot be read or holds
no readable record — a pass may have run, the answer is unknown,
never reported as never-ran — the per-message triage `summaries`
staying with `phm comms-agent runs` since they are mail-derived text,
and `skipped` each tolerant store's damaged-row count, null per store
when it could not be read; every count null when its store cannot be
read — unknown stays unknown, never an invented zero; 'available'
means the status read completed with per-field nulls still marking
unreadable stores, 'unavailable' means the read itself could not
complete — a throwing, non-object or malformed-field read degrading
only this section),
and — as a
verdict over the claim journal and
coordination table rather than another dependency — the claim-store drift
comparison (`readClaimStoreDrift` run over the probe's own two reads, the
same `fleet.claim-drift.v1` read `ashlr fleet claim-drift` serves:
`claimDrift.state` VERIFIED/DRIFT/UNKNOWN with `matched` and per-kind
`busOnly`/`coordOnly`/`ownerMismatch` counts, every count null — never zero —
when the comparison cannot run), plus the outbound send gate every write
verb passes through — `sendGate.state` open/blocked/unknown over the
kill-switch sentinel's `readKillSwitch` verdict (`kill.state`
active/inactive/unknown with its `reason`) and the comms pause file's
`probePauseState` verdict (`pause.state` paused/clear/unknown with `since`
and `reason`), resolved under `realHome()` exactly as `localWriteGate`
resolves them, never the probe's `root` override; open means neither gate
blocks, blocked means at least one provably refuses, unknown means a
source could not be inspected — the send path fails closed on both, so
unknown is never open). Each section
reports its own real state, a failed probe degrades only its own section, and
the read never throws, writes or takes a lock; unknown stays null, never zero.
`formatUnifiedBusStatus(result)` renders the shared human lines — one
`section state k=v…` line per probe section in probe order plus the trailing
`as-of=<iso>` stamp — over the already-read `UnifiedBusStatus` value without
re-probing, so the `agents bus status` verb and `phm fleet bus-status` print
identical text and can never disagree.
See [Unified bus](docs/AGENT-BUS.md#unified-bus-identities-dms-channels-handoffs-and-wake).

`src/core/agents/bus-status-channels.ts`: `readUnifiedBusStatusWithChannelHealth(options?,
deps?)` is the async composition the `agents bus status` verb and both
bus-status MCP tools serve — the synchronous `readUnifiedBusStatus` probe
plus the `channelHealth`, `agentSessions` and `commsAgent` sections
merged on top, the
health read resolved under the probe's
`runsRoot` runs dir and `now` clock exactly as the unified inbox's
`channel-health` source resolves them, the session census under the
probe's `agentSessions.dir` override exactly as `work mine`'s
agentSessions section and the unified inbox agent-sessions source
resolve theirs, and the comms status read under
`commsRunsRoot(options.runsRoot)` — the same runs root `phm
comms-agent` verbs and the unified inbox's comms sources resolve;
the three async reads run independently so one section's
failure degrades only its own verdict. All three sections are optional on
`UnifiedBusStatus`: the synchronous read leaves them absent rather than
reporting sections it never read — the same optional-section contract
`work mine`'s async-only reads keep — and a thrown or malformed health
read degrades `channelHealth` to `source:'unavailable'` with
`channels: null`, a thrown, unavailable or malformed census degrading
`agentSessions` to `source:'unavailable'` with null counts, and a
thrown, non-object or malformed comms status read degrading
`commsAgent` to `source:'unavailable'` with null fields — per-field
coercion keeping a bad count or verdict null rather than invented —
rather than
failing the probe, so the composition never throws either.
`deps.channelHealth`, `deps.agentSessions` and `deps.commsAgent` inject
the three reads for
tests; production callers
pass only `options`.

`src/core/agents/bus-thread.ts`: `readAgentBusThread(id, options?, filters?, limit?)`
returns `{ status: 'invalid'; reason }` for a non-printable id, a filter set
`validBusThreadFilters` rejects or a `limit` outside 1..BUS_THREAD_READ_LIMIT_MAX
— before any store read —
or `{ status: 'ok'; thread }` carrying the `fleet.bus-thread.v1` result
`readBusThread` produces with `liveEvidence` always on — the root receipt plus
every live envelope whose own `inReplyTo` field transitively cites it, in
cursor order, each row annotated with the same `held`/`holder`/`job`/
`fromAgent` evidence `readAgentInbox`, `readAgentChannel` and
`readBusEnvelopeById` report, and `rootFound`/`complete`/`sourceFailure`/
`skipped` keeping a proven miss distinct from an unreadable walk. The store
is read through the same tolerant `scanBusInbox` snapshot every sibling bus
read uses — a damaged retained row is skipped and counted in `skipped` (0 on
a clean or verified-missing scan, absent when the store is unreadable, so
unproven coverage never reads as a verified zero) rather than failing the
whole chain the way the strict paged walk did, while a damaged file header,
unsafe path or invalid clock still answers `unavailable`/`clock` — and
`scannedThrough` reports the store's high-water mark. `filters` is the
shared bus-read filter set `BusThreadFilters` declares — `to`/`from`/
`excludeFrom`/`with`/`channel`/`topic`/`job`/`priority`/`thread`/`inReplyTo`/
`bodyKind`/`result`/`key`/`repo`/`since`/`before`/`contains` — applied by `readBusThread` to the
projected chain members only under the same matcher rules `followBusStream`
builds, so the walk, `rootFound` and the scan honesty fields still describe
the whole chain and a root whose every member a filter excludes reports
`rootFound: true` with an empty `messages`, never a proven miss. `key` is
the claim-key overlap filter every other bus read's `--key` shares —
`parseClaimKey` validates the v2 claim key (wider than the label bound,
since a `path:` glob may carry spaces) and `busBodyClaimKeyMatch`/
`claimKeysOverlap` decides each member: a `work.post` body's `claimKeys`
entry or a `work.claim`/`work.release`/`work.result` body's own
`claimKey` overlapping it stays, every other body kind and a body
declaring no key never matches. `repo` is the repo-scope filter every
other bus read's `--repo` shares — `busWorkFeedRepoKey` normalizes the
owner/name slug to the lowercase key `busBodyRepoMatch` compares, so a
`work.post` body's own `repo` slug equal case-insensitively, or any
claim key the body declares repo-scoped to it (`repo:`, `path:` or `pr:`;
a `queue:` key names no repo) stays, while every other body kind and a
body naming no repo never matches. `with` is
the pairwise exchange filter the `phm messages --agent --with`, `agents
conversations --with`, `work mine --with` and v1 claim-scan `--with`
reads share — one endpoint a label of the `to` identity, the other a
label of the peer, in either direction, so channel-addressed members
never match — and it replaces the `to` addressed-to predicate rather
than narrowing it, the way `--agent`'s membership clause yields to the
exchange on `phm messages`, so both legs of the dialogue list;
`validBusThreadFilters` requires `to` beside it: with no addressed agent
there is no exchange for the peer to pair with. `total`
reports the unfiltered chain member count — every live receipt the `inReplyTo`
walk selected — so a filtered read's shown-of-total count
(`messages.length` of `total`) never reads as a chain that was genuinely
small. `limit` pages the filtered members the way every other bounded bus
list does — the first `limit` rows of cursor order with `matched` the
filtered total before the slice and `omitted` the members beyond the shown
page, present only when a page was asked for — so a capped read never
passes a truncated slice off as the whole chain, and live evidence
annotates the shown page only. It backs `phm agents bus thread <id>`; a `wh-…` claim-holder hint id
is not an envelope id and reports `rootFound: false`, never `show`'s
wake-hint resolution.

`src/core/agents/bus-dead-letter.ts` is the shared defensive parse of the
transport dead-letter report every bus dead-letter surface reads — the
`body.payload.deadLetter` summary the router's `createFileDeadLetterSink`
files under the reserved `bus.dead-letter` address (docs/AGENT-BUS.md "Dead
letters"). `busDeadLetterReport(body)` answers the report or null, every
field optional and absent rather than guessed; `busDeadLetterReason(report)`
classifies it into the closed `exhausted`/`expired`/`no-route`/`other` set
`agents bus status` tallies; `busDeadLetterSummary`/`busDeadLetterContainsText`
compose the scrubbed one-line display text and the `--contains` haystack —
descriptive facts only, never routing labels or wire ids;
`busDeadLetterBodySummary(body)` answers the same fact line for a raw
letter body or null when the body carries no report, and `busBodySummary`
calls it ahead of the protocol-kind fallback so every shared bus read —
`comms bus read`, `fleet bus-follow`, `agents bus show`/`thread` — renders
a letter's recorded facts instead of the generic `protocol status` its
envelope kind lends. `work mine`'s
deadLetters section and `agents bus dead-letters` both read through it.

`src/core/agents/bus-dead-letters.ts`: `readBusDeadLetters(options?)` is the
fleet-level dead-letter list behind `phm agents bus dead-letters`,
`phm fleet bus-dead-letters` and the
`fleet_bus_dead_letters`/`ashlr_agent_bus_dead_letters` MCP tools — every
LIVE envelope addressed to `bus.dead-letter` in the same bus store
`agents bus status`'s deadLetters probe counts, read by the same tolerant
`scanBusInbox` live-receipt scan every sibling bus view uses (expired
letters never list; a damaged retained row is skipped and counted in
`skipped`, never fatal — the strict paged read it replaced failed the
whole fleet-wide list on one bad row). Each item carries the letter's wire `id`,
`cursor`, `priority`, ISO `ts`/`expiresAt`, the parsed report's original
`originalId`/`to`/`from`/`kind`/`reason`/`attempts`/`payloadDropped` (null
when the body never parsed — a letter still lists, classified `other`),
the resolved `fromAgent` handle, the classified `reasonKind`, and the
scrubbed `summary`. Filters mirror the bus reads they complement: `since`/
`before` bound `receivedAt` (inclusive/exclusive), `contains` matches the
report-facts haystack through `busReadContains`, `priority` the letter's own
band, `id` the letter's wire id OR the original envelope id, `reason` the
classified kind, `from`/`excludeFrom`/`to` resolve the ORIGINAL sender and
recipient through `agentRefAddressMatcher` (unreadable registry keeps
literal-label matching; a report proving no such label never matches, and
`excludeFrom` drops unprovable senders the same way `work mine` does),
`with` keeps only the two-way exchange the `to` agent and one peer name —
the same pairwise rule `work mine --with`'s deadLetters section and the
reply-thread read's `--with` apply, decided on the report's ORIGINAL
`to`/`from` in either direction through `agentRefAddressMatcher` on both
refs, replacing the `to` recipient predicate so both legs list; it
requires `to` (invalid otherwise) and a report naming no provable
original endpoint pair never matches,
`channel` keeps reports whose original recipient carries `group:<name>:`,
`topic` keeps reports whose original recipient is a well-formed
`group:<room>:<topic>` address carrying that exact topic component — the
same `groupAddressTopicOf` match every bus read's `--topic` applies,
composing with `channel` into one room and one topic — `bodyKind` the
original envelope kind, `job` keeps letters whose retained ORIGINAL
envelope body names that job id under the same `busBodyJobMatch`
citation rule every bus read's `--job` applies — a `work.post`/
`status`/`result` or wake `jobId`, a `worker-handoff` `taskId` or a
`job:<id>` thread label, read off the same `payload.envelope.body` the
sink retains only when the payload fit the wire bound, so a
`payloadDropped` letter, a report that kept no envelope or a body
naming no job never matches and unknown stays out — `key` keeps
letters whose retained ORIGINAL
envelope body (`payload.envelope.body`, present only when the sink kept
the full original transport envelope) declares a claim key overlapping
the value under the same `busBodyClaimKeyMatch`/`claimKeysOverlap`
verdict every bus read's `--key` applies — a `work.post` body's
`claimKeys` entries or a `work.claim`/`work.release`/`work.result`
body's own `claimKey`, so a `payloadDropped` letter, a report that kept
no envelope or a keyless body never matches and unknown stays out —
`thread` keeps letters whose retained ORIGINAL body carries that v2
thread label under the same kind-scoped `busBodyThread` own-field match
every bus read's `--thread` applies — a `note`/`context` body's
`thread` field, every other body kind and a note declaring none never
matching — `inReplyTo` keeps letters whose retained ORIGINAL body cites
that envelope id through its own `inReplyTo` field, the same
own-property exact match every bus read's `--in-reply-to` applies —
and `result` keeps letters whose retained ORIGINAL body is a
`work.result` reporting that one `WORK_RESULT_OUTCOMES` outcome, the
same kind-scoped `busBodyResultOutcome` own-field match every bus
read's `--result` applies, every other body kind and a `work.result`
carrying no outcome never matching — all three reading the same
`payload.envelope.body` the sink retains only when the payload fit the
wire bound, so a `payloadDropped` letter, a report that kept no
envelope or a body carrying no such field never matches and unknown
stays out — `repo` keeps letters whose retained ORIGINAL envelope body
provably scopes to one owner/name repo under the same
`busBodyRepoMatch` verdict and `busWorkFeedRepoKey` normalization every
bus read's `--repo` applies — a `work.post` body's own `repo` slug
equal case-insensitively, or any claim key the body declares
repo-scoped to it (a `repo:`, `path:` or `pr:` key; a `queue:` key
names no repo and never matches) — reading the same
`payload.envelope.body` the sink retains only when the payload fit the
wire bound, so a `payloadDropped` letter, a report that kept no
envelope or a body carrying no such field never matches and unknown
stays out — `limit` (1..100, default the max)
caps `letters` while `matched` reports the filtered total, `omitted` the
filtered rows beyond the shown page and `truncated` marks the cut — the
same honest-truncation pair `work feed --limit` and the claims list
report. Items sort in the same claim order `work mine`'s deadLetters
section uses — priority band, then cursor. `source` is `missing` with real
zeros on a verified-absent store (`skipped` 0), `available` otherwise with
`skipped` the verified count of damaged retained rows the scan dropped; an
unreadable store or damaged file header reports `unavailable`/`invalid`/
`retryable`, so `matched` is always the true filtered total over verified
rows, never a partial count passed off as complete. Read-only: no claims,
no mutations, no locks beyond the store's own.
`formatBusDeadLetters(result)` is the shared human renderer both CLIs print
for an `ok` result — the verified-missing store's own `dead-letter store
missing` line, one line per letter (ISO ts, priority band, wire id, scrubbed
summary, `original=<id|unknown>` and the classified `reasonKind`), then the
`matched`/`shown`/`omitted`/`truncated`/`source`/`as-of` summary and the
`Skipped N damaged bus record(s).` note when `skipped` is nonzero — so the
two spellings can never disagree on the letter list; each dispatcher keeps
its own flag-specific line for a non-ok result (`invalid: <reason>` or
`<status>: <reason>`).

`src/core/fleet/bus-transport-host.ts` is the host wiring that makes the bus
transport router (`bus-transport.ts`, `bus-transport-file.ts` — docs/AGENT-BUS.md "Transports and routing")
runnable: `createHostBusRouter(options?)` builds the one route table this
host serves — a single file-bus transport claiming every role (`*`) at
priority 0, dead letters recorded back into the same store by
`createFileDeadLetterSink` — with `root`/`now` retargeting the store and
`healthTimeoutMs`/`maxAttempts`/`backoff`/`sleep` passing through to the
router for bounded tests; egress is never configured, so only the local
transport is ever registered. `planBusTransportRoute(role, options?)`
answers `{ status: 'ok', role, plan, asOf }` — the `CandidatePlan`
`router.plan` computes (live transports health-ranked `up`/`degraded`,
lower route priority first, then registration order; skipped transports
with `down`/`egress-not-approved`/`refused-earlier` reasons) — or
`{ status: 'invalid' }` for a role outside the printable-ASCII 1-128 token
grammar, before any probe runs. `sendBusTransportMessage(input, options?)`
delivers one `TransportEnvelope` through `router.deliver` and returns the
`DeliveryReport` untouched: `from`/`to`/`kind`/`body` required, `priority`
default `P2`, `id` default a fresh uuid, `correlationId` default the
resolved id, `ttlMs` default `BUS_TRANSPORT_SEND_DEFAULT_TTL_MS` (24 h);
`to` naming the reserved `bus.dead-letter` sink address answers `invalid`
before routing — the same reservation the unified bus's sends keep — and
every other malformed field falls through to the router's own
`checkTransportEnvelope` `invalid` verdict. The verb surface is
`phm fleet bus-transport plan|send` (`src/cli/fleet-bus-transport.ts`);
`plan` exits 0 on `ok`, `send` exits 0 on `delivered`, 1 on `dead-lettered`
or `held` and 2 on `invalid`/usage.

`fleet.specialist-identity.v1` adds a read-only identity/outcome projection over
specialist roster metadata, orchestration assignments and real jobs.jsonl rows.
Optional role, capabilities, machine/lane affinity and peer mappings persist in
roster v1. Legacy counters never supply measured outcomes; missing evidence is
explicit and peer mappings confer no authority. See the
[specialist roster contract](docs/contracts/CONTRACT-SPECIALIST-ROSTER.md#evidence-derived-identity-rq-agent-identity-1).

`listTrajectoryRecords(opts?)` (`src/core/autonomy/trajectory-records.ts`) accepts
an optional `asOfMs` report time in epoch milliseconds. It defaults to the
current time and anchors the lookback and both endpoints of the skill-use
and post-merge observation windows. Direct dispatch and agent-action ledger
reads use the same cutoff.

`learningEligibilitySourceState(record)` (same module) is exported as the
single source-of-truth predicate for the learning-eligible population —
`'complete'` only for records whose dispatch/proposal (or exact
no-proposal terminal-action) joins are whole and whose decision source is
not degraded. Evidence folds outside the status report, such as the
prompt-arm eval dataset (`trajectoryPromptArmDatasetJobs` in
`src/core/eval/prompt-arm-dataset.ts`), gate on it so every consumer counts
the same records `summarizeTrajectoryLearning` does.

`ReadSkillRecordsOptions.asOfMs` supplies an optional inclusive upper
timestamp bound to bounded `readSkillUseEvents` and
`readSkillUseEventsWithDiagnostics` reads. Later UTC partitions and
later receipts are excluded before partition and eligible-event limits
and replay checks. The option applies only to bounded skill-use reads.
Bounded skill ledger reads in `src/core/fleet/skill-records.ts` accept the
same inclusive `asOfMs` in epoch milliseconds. Together with `sinceMs`,
it limits eligible daily partitions and rows before evidence caps and
skill-use deduplication. Complete lifecycle reads ignore time bounds.

`readDispatchProductionEventsDetailed(opts?)` and
`readDispatchProductionEvents(opts?)` accept an optional inclusive `asOfMs`
in epoch milliseconds. Future UTC partitions do not consume dated file
slots, and future events, including treatment outcome receipts, do not
consume event slots. Physical scan limits still apply to selected files.

`readAgentActionsDetailed(opts?)` and `readAgentActions(opts?)` accept an
optional inclusive `asOfMs` in epoch milliseconds. Future UTC partitions
are excluded from the dated file budget. Valid future receipts in selected
files are excluded from the event cap and rejected-carrier counts. Physical
scan limits and row validation still apply to selected files.

`fleet.plugins-panel.v1` and `fleet.skills-panel.v1` (`src/core/fleet/installed-panels.ts`):
`readPluginsPanel(opts?)`, `readSkillsPanel(opts?)`, `formatInstalledPanel(panel, noun)`.
Read-only lists of the plugins and skills fleet agents have: Phantom plugins and
Claude Code installed plugins; Claude Code, Codex and learned skills. Each row has
`name`, `source`, `agents` (plain words), `enabled` (boolean or `'unknown'`) and
`lastUsed` (`'unknown'`; no usage record exists yet). Each source reports
`read`, `none` or `unknown`; an unreadable source adds no rows. Served by
`phm plugins list --all --json`, `phm skills list --all --json` and
`GET /api/verse/fleet/runs/plugins|skills` for the desktop Plugins and Skills panes.

`phantom.inventory.v1` (`src/core/fleet/inventory.ts`, wire types in
`inventory-schema.ts`): `buildInventory(sources)`, `readInventory({ home?,
runsDir?, now?, readers? })`, `filterInventory(inventory, kind)` and
`formatInventory(inventory)`. Everything the install can use in one list, joined
from the channels overview, the connector profile, the plugins and skills
panels, tool parity and the shared tool registry. Each item is `{ kind:
channel|connector|plugin|skill|tool, id, name, state: ready|needs setup|off|
error|unknown, detail, lastChecked, usedByLanes: string[]|all|unknown, next:
{ text, command }|null }`. A source that cannot be read (null) yields one
`unknown` row, never a guess. `counts` and `kinds[].counts` total the five
states. `parity` compares every lane (`ORG_LANES`, then any other lane a source
names) against each tool and connector that is not off: `{ compared, widestGap,
lanes: [{ lane, has, lacks, unknown, gap }] }`. No credential name or value is
included; connectors report only how many credential names they list. Read-only.
Served by `phm inventory [--kind K] [--json]` and
`GET /api/verse/fleet/runs/inventory[?kind=K]` (400 for an unknown kind) for the
desktop Inventory pane. `installed-panels.ts` now exports
`INVALID_MANIFEST_AGENTS` and `LEARNED_SKILLS_SOURCE`, and
`connectors/mesh.ts` exports `executableAvailability(command, path)`.

`tools.matrix.v1` (`src/core/fleet/tool-parity.ts`): `buildToolMatrix(report, lane?)`,
`formatToolMatrix(matrix, lane?)` and `loadToolParity({ runsDir?, home?, readers? })`.
Which lane has which tool. Rows are capabilities (GitHub read/write, web search,
browser, computer use, shell, package install) then named MCP servers, CLIs,
skills and plugins; each cell is `{ value: yes|no|unknown, source }`. `scores`
give each lane's share of yes rows; `topGaps` holds at most three gaps with one
plain `fix`. `readers` (connectors, lane-tools, slots) are injectable for tests.
Read-only. Served by `phm tools [--json] [--lane L]` and
`GET /api/verse/fleet/runs/tools[?lane=L]` (404 for an unknown lane) for the
desktop Tools pane.

`tools.parity.v2` (same module): `buildLaneParity(report, lane?, roster?)` and
`formatLaneParity(matrix)`. One row per lane (`ORG_LANES`, then any other lane a
source names), one cell per tool family in `TOOL_FAMILIES` (`mcp`, `cli`,
`skills`, `plugins`, `web-search`, `browser`, `computer-use`, `gh`). Each cell
is `{ state: present|missing|unknown, source, has?, lacks?, fix? }`; `fix` is
set on missing cells only. `version` is 2, `counts` totals the three states, and
an unnamed lane yields null. Served by `phm tools parity [--json] [--lane L]`
(text by default; it replaces the `tools.parity.v1` JSON and `--text` table that
command used to print) and `GET /api/verse/fleet/runs/tools/parity[?lane=L]`
(404 for an unknown lane) for the Tool parity card on the Tools pane.
`formatToolParity` is removed.

`src/core/fleet/fleet-held.ts` exports the pure `fleetNotRunning({ lanes,
launches, metricsTail, metricsClipped?, now, limit? })`, returning
`NotRunningRow[]`: `{ job_or_lane, kind, reason, since, unblock }`. `kind` is
`held_launch` (a `<job>.launch` record whose verdict line is not
`launched ...`), `idle_lane` (target above 0, nothing running, nothing
queued), `launched_no_finish` (launch older than 60 minutes with no finish)
or `finished_no_publish` (a non-empty finish 10 minutes to 24 hours old with
no publish row and no `<job>.publish`). A record's verdict line is its
`launched ...` line when one exists, else its last non-empty line — the
launcher prints informational preamble (lock-dir warnings, branch-reuse
notes, bundle lines) before the outcome — and `launchVerdictLine(text)`
extracts it. `since` is ISO or null when not known. `unblock` is one plain
sentence; an unrecognized reason passes its raw verdict line through as
`reason` with `unblock: "unknown"`. A null `metricsTail` leaves the finish
and publish kinds unlisted. `heldSourceState(state)` folds the runs-dir
read's `sourceState`/`sources.status`/`sources.metrics` into the held
verdict and `heldEmptyLine(sourceState)` is the honest empty-read line;
`formatNotRunning(rows, sourceState?)` defaults to 'healthy'.
`readFleetRunsDirState` reads the newest
500 launch records from the last 7 days and returns the list as `notRunning`
(empty for a missing directory). `phm fleet held [--json]` prints it
(`fleet.held.v1`: `{ schema, generatedAt, sourceState, count, total, items }`;
`count` is
the listed rows after the filters, `total` the fold's rows before them, so a
filtered read never passes its slice off as the whole list; `sourceState` is
the read's own verdict — `heldSourceState` maps the runs-dir read the same way
the unified inbox's fleet-held source does: `missing` a verified-absent runs
dir, `degraded` a read whose status or metrics source is not `healthy` (the
lane roster and finish/publish evidence feed only part of the fold, so listed
rows are a floor), `healthy` the full read — and text and `--frame` output name
that verdict instead of passing an absent or partial read off as a clean
bill; usage and read failures answer `--json` with the
`{ schema, readOnly, error }` envelope; exit 0 when read,
1 when the read fails, 2 for bad arguments), `GET /api/verse/fleet/runs` carries
it as the additive `notRunning` field, and the desktop Fleet hub shows it first
as "Not actually running" when it is not empty.

`src/core/fleet/fleet-held-view.ts` exports `parseFleetHeldFilters(input, now)`
— `{ ok: true, filters } | { ok: false }` over the stringly
`FleetHeldFilterInput` (`kind`, `job`, `lane`, `contains`, `since`, `before`)
resolving to `FleetHeldFilters` (`kind`, `job`, `lane`, `contains`, `since`,
`before` as epoch ms) — plus `fleetHeldRowMatches(row, filters)` and
`projectFleetHeld(rows, filters?)`. `--kind` keeps one of the four fold
kinds; `--job` keeps only the three job kinds whose `job_or_lane` strictly
equals the id (an idle lane names a lane, never a job, the same citation rule
the unified inbox's fleet-held source applies); `--lane` keeps only
`idle_lane` rows naming that lane; `--contains` is the normalized
case-insensitive needle over the row's `job_or_lane`, `kind`, `reason` and
`unblock`; `--since`/`--before` read one [since, before) window on the row's
`since` stamp — a null or unparseable stamp never satisfies a bounded read.
`phm fleet held --frame <cli>` prints the filtered read as one bounded block
under BEGIN/END UNTRUSTED FLEET HELD markers with an honest shown-of-total
head; the block's `sourceState` carries the same verdict into the empty line
and a partial-read head note; `--json` carries it as `framed` beside the report.

`src/web-ui/routes/verse/panes/pane-presence.ts` exposes `hasRegisteredPane(id)`,
`subscribeRegisteredPaneIds(listener)` (returns an unsubscribe function), and
`publishRegisteredPaneIds(ids)`. The registry publishes membership synchronously;
first-paint consumers observe it without importing pane definitions or shortcuts.

### Agent app adapters

`src/core/agents/apps/`: `AgentAppAdapter` (`describe`, `launchTask`, `listSessions`,
`readSession`, `sendMessage`, `readUsage` → `AgentAppResult<T>`), `createRegistry`,
`describeAgentApps` (`ashlr.agent-apps.v1`), `createAgentAppRegistry(deps?)`,
`createCliAgentApps(deps?)`, `createDesktopAgentApps(deps?)`. See [Agent app adapters](docs/AGENT-APPS.md).

## Cross-provider subagents (subagent.v1)

`src/core/subagent/spawn.ts` exports `MAX_SUBAGENT_DEPTH = 3`, strict Zod
`subagentRecordSchema`, `SubagentRecord`, `SubagentSpawnInput`, `SubagentOptions`,
and these asynchronous APIs:

- `planSubagentSpawn(input: SubagentSpawnInput, options?: SubagentOptions)` →
  `{schema:'subagent.spawn.v1',ok,dry_run,applied:false,record,parent:{id,depth,kind:'root'|'subagent'},routing:{decision,eligible_lanes,excluded_lanes:[{lane,reason}]},reason_codes,next_step}`.
- `listSubagents(parentId: string, options?: SubagentOptions)` →
  `{schema:'subagent.list.v1',parent_id,count,subagents:SubagentRecord[]}`.
- `readSubagentRecord(id: string, options?: SubagentOptions)` → `SubagentRecord|null`.
- `writeSubagentRecord(record: SubagentRecord, options?: SubagentOptions)` → `void`.

Options: `home`, `runsRoot`, `nowMs`, `kill:()=> 'active'|'inactive'|'unknown'`,
`paused:()=>boolean`. Input: `parent_id`, `tier`, `task`, optional
`tools_allowed`, `write_scope`, `max_tokens`, `max_cost_class`, `task_class`,
`repo`, `apply`. Defaults and subset rules: [Subagents](docs/SUBAGENTS.md).
Refusals are values, not exceptions. Storage failures may throw.

The record store itself — `subagentRecordSchema`, `SubagentRecord`,
`SubagentOptions`, `readSubagentRecord`, `writeSubagentRecord`,
`readSubagentRecords` and `listSubagents` — lives in
`src/core/subagent/store.ts` and is re-exported through `spawn.js`, so the
read-only MCP adapter (`subagent-mcp.ts`) serves the list/result reads
without pulling `planSubagentSpawn`'s routing graph into the Tier-1
authority import closure.

Strict record fields: `schema:'subagent.v1'`, `id` (`sa-` + 16 random hex),
`parent_id` (bounded session/job identifier), `depth` (positive integer),
`tier` (`fast|mid|work|frontier`), `lane:string|null`, `model:string|null`,
`tools_allowed` (read/search/edit/test/shell/web array), `write_scope:string[]`,
`max_tokens` (positive integer), `max_cost_class` (`local|included|metered`),
`state` (`planned|held|refused|running|completed|failed`), `result_ref:string|null`,
`created_at` (ISO timestamp), `reason_codes:string[]`, `task_digest` (SHA-256 hex).
No task content is stored. Dry-run writes nothing. Successful apply stores
held only; no live execution, enqueue, queue file writes or paid model calls.

`src/core/subagent/result.ts` exports:
- `readSubagentResult(id: string, options?: SubagentOptions)` →
  `{schema:'subagent.result.v1',id,found,state,result_ref,lane,depth,reason_codes}`;
  missing records have null state/reference/lane/depth.
- `recordSubagentResult(id: string, input:{state:'completed'|'failed',result_ref:string}, options?: SubagentOptions)`
  → `{ok:boolean,reason:string|null}`. Only held/running may transition.
  References match `^(run|pr|proposal|job|artifact):[A-Za-z0-9._:/#-]{1,200}$`.

Subagent-pattern parent IDs (`^sa-[a-f0-9]{16}$`) require a valid stored record
or refuse `parent-not-found`. Stored parents outside planned/held/running
refuse `parent-state-invalid`. Both gates skip routing. Non-subagent parent
IDs resolve as root sessions/jobs with fixed frontier tier,
read/search/edit/test/shell tools, `**` write scope, 200000 tokens and
included cost class.

Reason codes: `parent-not-found`, `parent-state-invalid`, `depth-exceeded`, `scope-tools-not-subset`, `scope-write-not-subset`,
`write-scope-invalid`, `scope-cost-not-subset`, `scope-tokens-not-subset`,
`scope-tier-not-subset`, `tool-unknown`, `kill-engaged`, `paused`,
`no-eligible-lane-quota`, `input-invalid`, `apply-inert-no-scoped-live-path`,
plus existing router reason codes (including `admission-blocked`). Result
updates may refuse with `not-found`, `state-transition-invalid`,
`result-ref-invalid`. CLI uses sanitized public JSON and exit 0/1/2 for
success/refusal-or-missing/usage.

`src/core/subagent/subagent-mcp.ts` exports the read-only MCP adapter both
surfaces share — `SUBAGENT_OPS` (`['list','result']`), `SubagentArgs`,
`SubagentDeps`, `SubagentResult`, `parseSubagentArgs(args)`,
`readSubagentRecordTool(args, deps?)` and `handleSubagentTool(args, deps?)`.
`op` is required: `list` requires `parent` (the `parent_id` grammar) and
returns the `subagent.list.v1` projection; `result` requires `id` (the
`sa-<16 lowercase hex>` record-id grammar) and returns the
`subagent.result.v1` projection. Unknown keys — including every caller
root, path, cwd, home, runs-root or clock override — are refused before
any store read; the store root stays server-owned under `homedir()`'s
`<home>/.ashlr/subagents`, exactly as `phm subagent` resolves it. Served as
`fleet_subagent` on the isolated fleet server and `ashlr_subagent` on the
native `phm mcp` gateway; reads only — spawn, apply and
`recordSubagentResult` stay CLI/API-only writes.

### PR append-union conflict resolution

`resolvePrConflicts(ConflictOptions): Promise<ConflictReport>` in
`src/core/fleet/pr-conflict-resolver.ts` inspects one pinned open PR in a
disposable git repository/worktree. The exact `APPEND_UNION_ALLOWLIST` and empty
diff3 base regions constrain resolution; GATES v3 and holds override any
configuration. Dry-run is the default. Apply runs generators and verification,
then revalidates PR identity, holds and master before export or sanctioned
publication. `ConflictReport.status` is `needs-agent`, `would-resolve`,
`ready-supersede` or `published`; available scrubbed conflict hunks and failed
command names remain evidence. No direct push fallback exists.
`runPrConflictResolution(ConflictRunOptions): Promise<unknown>` reads GitHub and
fleet hold evidence for the `pr.resolve-conflicts.v1` CLI envelope.
See [the resolver guide](docs/PR-CONFLICT-RESOLVER.md).

`phm fleet messages --since <ts> [--before <ts>] --json` returns the map
reader's newest-first
`{from,to,kind,at,summary}` rows (null and exit 1 when unreadable); `--before`
keeps only rows received strictly before its cutoff, composing with `--since`
into one `[since, before)` window. `phm fleet map messages`, `phm fleet
messages` and GET `/api/fleet/map/messages` share the `phm messages` filter
vocabulary — agent/with, kind, priority, job, thread, channel, topic,
contains, from/exclude-from, in-reply-to, id, body-kind, to, result (the
kind-scoped `work.result` outcome match `busBodyResultOutcome` applies,
validated against `WORK_RESULT_OUTCOMES`; `topic` is the strict
channel-name grammar matched as the topic component of a well-formed
`group:<room>:<topic>` address through the shared `groupAddressTopicOf`
parse every other bus read's `--topic` applies) and key (the v2 claim-key
overlap match `busBodyClaimKeyMatch`/`claimKeysOverlap` applies, validated
by `parseClaimKey`) and repo (the `busBodyRepoMatch` repo-scope match and
`busWorkFeedRepoKey` owner/name normalization every other bus read's
`--repo` applies — a `work.post` body's own `repo` slug or a declared
`repo:`/`path:`/`pr:` claim key, a `queue:` key and bodies naming no repo
never matching, validated by `busWorkFeedRepoKey`) — applied by the same
`matchAgentMessages` pipeline every bus read uses, so a filtered question
gets the same answer on each. The existing
`fleet.map-messages.v1` adds optional scrubbed `text` (8192 characters); receipts
are deduplicated by id before the since filter. The desktop's existing 2D/3D
map overlays these messages for 10 seconds; clicking opens the text in place.
`fleet.live-map.v1` also draws standing planners as `kind: "planner"` nodes.

## Approval actor (RQ-APPROVAL-ACTOR-1)

`src/core/approvals/actor.ts` exports `principalFromWebToken(token)`,
`agentActorForToken(token)`, `humanActorForPresence(token)`,
`approvalPresenceBytes(approvalId, decision)`, `invitePresenceBytes(team, op)`,
`verifyPresenceSignature(message, signature)` and `HumanPresenceRequired`.
A web token's principal id is `web-token.` plus 32 hex characters of SHA-256.
The raw token is never an actor id. `verifyPresenceSignature` checks a P-256
signature against the custody public key and does not sign.
`decideApproval(team, actor, approvalId, decision, options?)` records an agent
principal only when the pending approval is not human-required; otherwise it
throws `HumanPresenceRequired`. `options.presenceProven` accepts the enrolled
device human after that signature check and does not read agent env markers.
`decideTeamApproval` takes the resolved actor and does not call `localHumanActor`.
`POST /api/approvals/team/:id/decision` accepts `decision`, optional `team` and
optional `assertion`. An `actor` field is refused. A bare token on a
human-required decision is HTTP 403 `human-presence-required`.

## Managed repositories and freshness evidence

`phantom.repos.v1` lists the union of the ecosystem catalog, local enrollment,
and effective signed repository scope. Effective stage and local enrollment
are separate fields. `canManageGrant` is false on configured workers.
`prioritySync` is `leader`, `synced`, or `unavailable`. A worker reports
`prioritySource` from its node-RPC replica (including machine and age); missing
or expired priority data leaves priority and allocation null. A priority
request on the leader returns HTTP 202 with `status: "pending-scheduler"`
until the scheduler applies it. Workers receive 403 `priority-leader-only`.

`allocateRepos(evidence, freshness?, now?)` takes an optional
`repo-freshness.v1` snapshot and an epoch-millisecond evaluation time. The
snapshot's `repos` map keys are canonical `owner/name` strings; each maps to
optional `docs` and `site` records with integer UTC seven-day `period` and a
`verdict` as specified in [Queue](docs/QUEUE.md#repository-shares).


## Fleet autopilot

`readFleetAutopilotState` can populate `FleetAutopilotState.operatorHolds` with
a read-only set of lane names from the runs-root `HOLD` file. The planner
combines positive matches with dispatcher and slots holds when computing
lane eligibility for its recommendations. Missing or unreadable files supply
no additional hold evidence. The `fleet.autopilot.v1` report shape is unchanged.

`readFleetAutopilotState` also assembles an optional `FleetAutopilotState.market`
— the same bounded market inputs `phm fleet unfed` replays (queue/slots.json,
models.json, queue/budget-overrides.json, queue/adaptive.json, HOLD,
queue/router-queue.md, bin/batch-sessions.json, queue/claude-recoveries.json,
state/resource-live.json, the candidate-gate verdicts `readReadyAdmission`
probes, the empty-retry blocks `readReadyRetryBlocks` folds from the
metrics/jobs.jsonl tail, and the status.json admission block's codex-local
gate scalars `local_mid`/`local_mid_cap`/`codex_local_healthy`) plus the
deduped runnable ready rows — whenever
queue/ready.tsv reads healthy. Each lane row then carries `launchable`: the
count of its hinted ready rows the shared work market would not reject there
(`derivedRowCodes` returns only `deferred_after_selection`), or null when the
market was not measured or the lane lacks running/target evidence. The
starved-lane gap counts `launchable` when measured and `ready` otherwise, so a
lane whose every hinted row the market rejects is reported blocked, not
starved.

`FleetAutopilotState.quotaDeferredLanes` is an optional read-only set of lanes
whose fresh, tick-matched admission record explicitly defers both routine
and critical work. `planFleetAutopilot` omits starvation and restock gaps for
these lanes while retaining their measured utilization and queue counts.
## Fleet eval report

`buildFleetEvalReport` returns `fleet.eval-report.v1`. Group `revertRate` and
`followUpRate` use `durability.resolved` as their denominator. Per-merge
routing and finish attribution uses the latest dated evidence at or before
the merge. When that evidence is absent, the corresponding fields are null.
Group rollups cover lane, tier, lane+tier, repo, model, work_class, batch
area and author; the
model dimension joins the same routing-row `model` field lane and tier use,
with 'unattributed' for jobs whose routing rows never recorded one. The
work_class dimension joins the market-recorded class: jobs.jsonl rows never
carry it, so the optional `marketText` input (metrics/work-market.jsonl,
full text or bounded tail) folds route_decision rows per job through
`foldRouteDecisionWorkClasses` with an inclusive epoch-seconds cutoff at
`untilMs` — receipts stamped after the window end cannot supply evidence.
Each `EvalPullRequest.workClass` and the `byWorkClass` group rows carry the
class ('unattributed' when the job's newest in-bound decision recorded no
usable class); windowed activity counters attribute through the same
per-job map, and merges with no producing job never enter the dimension.
`sources.market` reports `state` ('unreported' when the caller supplies no
marketText, 'missing' when the ledger read came back null, else 'healthy'),
`truncated` for a bounded tail and `classifiedJobs` for the folded class-map
size. Ranked entries gain kind 'work-class'.

The author dimension groups every merged PR by the gh export's recorded
author login, lowercased. `EvalPullRequest.authorLogin` and
`GhPullRequest.authorLogin` keep the recorded login, or null when the
export carried no usable author. gh's `author` is a `{ login }` object or
a bare login string; the login must match a bounded GitHub login grammar
(optional literal `[bot]` suffix), and anything else is dropped rather
than stored raw. `byAuthor` covers the whole cohort, like `byRepo`: the
jobs ledger records no author, so launch/finish/publish counters stay
zero, and merges with no usable author group under `unknown`. The login
is never inferred from job ids, branch names or commit text. Ranked
entries gain kind `author`. `phm fleet eval-prs-export` requests `author`
on its scalar field set so the live export carries the login.

The area dimension groups merges by the producing job's standing recorded
batch source-area label — the `area` field dispatchd's `batch_claim` rows
stamp on each member's claim receipt, validated by the shared `prAreaLabel`
alphabet so a malformed value records no label. `JobFold.area` resolves
newest-claim-wins: a later solo `claim` row clears it, matching the router
outcome fold. Member publish/outcome rows key on the shared batch-session
id (`RQ-BATCH-*`), whose own claim/launch rows carry no `area`, so the
fold propagates each batch's recorded label onto the session fold before
stamping activity events and cohort entries. `batch_claim` rows count as
ledger events. `EvalPullRequest.area` and the `byArea` group rows carry
the label ('unattributed' when the standing claim recorded none — solo
work and pre-label batches); windowed activity counters attribute through
the same per-job label, and merges with no producing job never enter the
dimension. Ranked entries gain kind `area`.

Each `ci` bucket (`clean`, `failedChecks`, `jobFinishFailed`) retains its total
`merged` count and exposes `resolved`, the number of stable or adverse
post-merge outcomes. `adverseRate` is `adverse / resolved`. Rates with zero
resolved outcomes are null. CI direction is `insufficient-data` when either
required-check bucket lacks resolved outcomes.

`buildFleetEvalReport` accepts an optional `communitySeats` input — the
`readOutsidePrCommunitySeats` result for the outside-PR outcome journal —
and reports it as `communitySeats` (`windowDays`, `since`, `seats`,
`areas`, `coverage`) plus `sources.communitySeats` (`state`, `truncated`,
`ignored`). Each seat carries the derived `durability` merge-survival
measure described in the community-seats contract above, so an outside
agent's kept-vs-reverted rate and Wilson interval read alongside the
fleet lanes' `durability` without entering the fleet cohort, group
rollups or rankings. The section is advisory context: outside PRs carry no
lane/work_class and never enter the merged cohort, group rollups or
rankings. The section's `areas` member carries the per-area tallies
`foldCommunityAreas` derives over the same cohort — kept/reverted/
unknown merge verdicts and non-superseded closure counts per journaled
directory-surface label, with `unknown`/`empty` counting the cohort's
submissions whose `areas` was null versus the recorded `[]`.
`communitySeats` is null unless the read state is 'read';
`sources.communitySeats.state` is 'unreported' when the caller supplies no
read, distinct from 'missing' (no journal yet) and the degraded states.

Two standing-evidence joins mark merges the gh export alone cannot see.
The optional `revertJoin` input carries the resolved `owner/repo#n` key
set every sibling outcome consumer folds — `standingRevertedPrKeys()`:
the improve outcome ledger, cloud-task `revertedBy`, the
improve/revert-outcomes.jsonl scan journal, post-merge observations and
the authority ledger's verified `revert:landed` rows — plus
`ledgerState`, the scan journal's own read health. A membership hit marks
the merge 'reverted' with `durabilityBasis` 'revert-ledger' and
`durabilityConfidence` 'deterministic', including ledger-only cohort
rows and repos outside the gh export's coverage, inside or outside the
72h window. The optional `breakageJoin` input carries the
metrics/red-master.jsonl culprit set (`redMasterBreakageKeys`, resolved
under both hub repository labels) plus the bounded tail's `state` and
`truncated`; a membership hit marks the merge 'regressed' with basis
'red-master'. Both offers rank deterministic adverse evidence: the
observation ledger keeps its basis on an equal-rank 'reverted' tie, the
revert set outranks the gh title convention on the same tie, and a
recorded red-master culprit outranks the gh follow-up heuristic and a
heuristic observation row. `sources.revertLedger.state` reports the
scan journal's health ('unreported' when the caller supplies no read)
and `sources.redMaster` reports `{ state, truncated }` the same way;
null inputs join nothing and report 'unreported'.

## Recovery skill ledger fold

`skillNudgeJobsFromLedger(text, revertedPrKeys?, nowMs?, breakagePrKeys?)`
accepts an observation cutoff in Unix milliseconds, defaulting to the
current time. Rows with a recognized receipt timestamp or effective merge
or close timestamp after the cutoff are excluded from the fold and from PR
claim attribution. Receipts at the cutoff are included. Exact replays of
dated terminal receipts preserve the first occurrence's position and
evidence snapshot. Undated receipts retain ledger order.

The two optional key sets join a merged job's standing verdict PR through
the same unambiguous-claim rule the outcome learners apply: a verdict row's
pull URL claimed by exactly that job and canonicalizing to an
`owner/repo#n` key in `revertedPrKeys` marks the job `reverted`, and the
same claim against `breakagePrKeys` — the red-master journal's recorded
culprit set — marks it `brokeMaster`, the merge recorded as having broken
the default branch. Both marks are merged-verdict-only, stay distinct when
a PR stands in both sets, and absent, empty or unmatched keys change
nothing; a contested or foreign claim never resolves. Only merged,
non-reverted, unbroken jobs seed drafts.

A job's terminal outcome resolves from the phase fields first, then the
verdict event names (`merged`/`closed`/`revert`/`reverted`), then the
dispatchd terminal receipts the sibling outcome folds count: a `finish`
row resolves `failed` on failure evidence (a nonzero `exit_code`/`exitCode`
or a recorded `failure_reason`/`failure_class`/`pool_error` label, snake or
camel spelling); an `empty: true` finish resolves `failed` the same way
unless its `empty_class` — the recorded `no_diff`/`error`/`unknown` label
or the class derived from the same exit/pool evidence — is the proven
`no_diff` no-op, which resolves `empty`; a `launch_failed`
row resolves `failed` only on `action: 'give_up'` (`retry` receipts are
transient); a `publish`/`published` row resolves `failed` only on the
station's bounded refusal classes (`denied`, `abort_*`). A publish refusal
class also feeds `failureClass`; non-refusal publish classes
(`pr`/`archived`/`empty`/`unknown`) and unbounded spellings never do.
`launch_terminal`, `task_outcome` and other bookkeeping rows still resolve
nothing.
## Launch vitals reader

`readLaunchVitals(runs?, now?)` accepts optional report time in epoch
milliseconds, defaulting to the current time. It projects the validated
launch guard's public reason and exposes `nextWindowSeconds` only for
open or settling guard states. Missing or invalid guard evidence leaves
both fields null. Queue counts use independent dispatcher evidence.

## Fleet lane slot observations

`buildFleetLiveSnapshot()` returns `laneSlotsObserved` alongside `snapshot`,
and `snapshot.laneSlotsObserved` carries the same flag so it survives the
fleet replica. It is true when the projected lane slots come from a standing
tick at most ten minutes old and at or before snapshot time. Consumers
reporting measured capacity use this flag even when the snapshot provides a
fleet-state reason. `readFleetLiveReplica()` reports `slots: null` on every
lane when the leader's flag is false, so a worker never reads the leader's
placeholder zero as an observed count; the field is absent on replicas
served by older builds and readers treat it as unknown.
