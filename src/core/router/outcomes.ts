import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { canonicalJson } from '../authority/canonical-json.js';
import { HUB_REPOSITORY_IDENTITY } from '../authority/repository-binding.js';
import { ashlrHome } from '../cloud/store.js';
import { readLaneScores, type LaneScoresRead } from '../eval/passk.js';
import { parseEmptyTagReceipt } from '../fleet/empty-tag-receipt.js';
import { DISPATCH_EVENTS_LEDGER, JOB_STOPS_LEDGER, ledgerEventTs, STUCK_JOBS_LEDGER, TERMINATION_ROW_EVENT, terminationOutcomeLedgerRows } from '../fleet/jobs-ledger-dialect.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { prAreaLabel } from '../metrics/telemetry.js';
import { foldRouteDecisionWorkClasses, recordedWorkClass } from './market-work-class.js';

// Read-only recorded job outcomes from the newest ROUTER_OUTCOME_LEDGER_LIMIT
// bytes of <runs>/metrics/jobs.jsonl, joined with the per-call spend ledger
// <runs>/metrics/api-spend.jsonl and the work-market decision journal
// <runs>/metrics/work-market.jsonl under the same bound. Recovered from the
// router-outcome slice of #6794 (head f9e484e87ec2). Scope is deliberately
// bounded: no routing, ranking, tuning, weights, or network. `passk` joins
// each outcome's (lane, model) to the published eval.lane-scores.v1
// projection — advisory evidence only; a missing, degraded or ambiguous
// score leaves passk null. jobs.jsonl rows never carry work_class, so the
// fold fills it from each job's latest work-market route_decision row — the
// market's own recorded classification — while an explicit jobs-row
// work_class always wins. The same newest route_decision row also supplies
// the market's recorded routing verdict as market_lane/market_preferred/
// market_override/market_reasons — decision-side intent and reason codes
// (no_runnable_lane, hysteresis_*, global_admission) distinct from the
// claim rows' launch record. jobs.jsonl queue rows also carry the
// dispatcher's recorded repo cell (`repo` — a bare fleet name or an
// owner/repo pair), which folds as `repo` newest-explicit-wins in the
// bounded repo-label shape: the repo the job targeted reaches
// router.outcome.v1 instead of stopping at the ledger, so per-repo
// outcome mixes can be read beside the per-lane and per-class ones.
// `batch_claim` rows additionally carry the shared batch's recorded
// source-area label (`area` — batcher.area_of's output: `src/<a>/<b>`,
// `<top>/<a>`, `test/<a>` or `family:<PFX>`), which folds as `area`
// under the same newest-claim-stands rule the lane-override pair
// follows: the standing claim's usable label wins, a solo `claim`
// records none and clears it, and rows of every other event never
// touch it — the batch's code-area grouping reaches
// router.outcome.v1 so per-area outcome mixes can be read beside the
// per-repo ones.
// The same rows also record WHICH batch session a member's work ran
// inside — `batch_claim`/`task_outcome` carry the shared RQ-BATCH-*
// id in `batch` and a member's `finish` row carries its `.bundled-in`
// handoff link in `bundle` (the id for done/skipped members, an
// explicit null for every other finish) — which folds as `batch`
// newest-explicit-wins: a solo `claim` or a null-bundle finish clears
// an earlier membership, and the value joins only in the bounded
// prefix-locked session-id shape, so batched and solo outcome mixes
// can finally be compared on the same verdicts. The same claim-side
// rows also carry the job's recorded attempt identity — dispatchd's
// claim_identity spreads launch_precheck's `attempt_identity`/
// `with_prompt` digests onto `claim` rows and the empty gate's
// `skipped_empty` declines — which folds as task_hash/prompt_hash/
// base_sha/rebase_hash newest-recognized-wins in bounded lowercase
// hex shapes: task_hash names the normalized task text alone (job
// id, attrs, case and whitespace excluded), so re-cuts under new job
// ids and re-routes across lanes share one identity — the same key
// the empty gate's task_empty_repeat_24h count uses — and the per-task
// attempt history reaches router.outcome.v1 instead of stopping at
// the per-job rows. The
// ledgers are append-only and unbounded, so each
// read retains a tail window: an oversized ledger reports truncated:true (or
// spend_truncated/market_truncated for the joined sources) and folds only
// the retained rows, never a refused read. jobs.jsonl finish rows carry
// cost:null by design, so cost_usd is populated from api-spend rows naming
// the job — the same job|job_id|id attribution and cost_usd|usd|cost
// precedence the fleet spend readers already use — and stays null when no
// call reported a cost. `reverted` also joins the authority ledger's verified
// evidence index: a `revert:landed` row undoing a `merge:landed` landing marks
// the merged PR's outcome reverted through its unambiguous jobs-ledger PR URL
// claim — the fleet's own revert record, which jobs.jsonl rows never carry.
// Batch sessions fold per member like the sibling fleet readers: RQ-BATCH-*
// session rows are infrastructure evidence counted in session_rows, never
// outcomes or URL claims, and a member's task_outcome row supplies its
// recorded end-of-session word — members get no per-member finish row, so
// their finish verdicts and usage stay null rather than split from the
// session's aggregates. Node session-pool rows (fleet.session-pool.v1)
// resolve job identity by the producer's own contract: `job` is the
// per-attempt id and `jobId` the logical queue id, so only `jobId` keys an
// outcome — the attempt id never mints a phantom outcome, and a queue
// job's launch/finish rows fold together whether one session or a later
// retry ran them. Node-runner finish rows (phm-node-runner.v1) carry the
// same dual-id contract — `job` is the per-claim id (<jobId>:<token>)
// and `jobId` the logical node-queue id the claim worked — so only
// `jobId` keys their outcome either, and the runner's recorded verdict
// folds as node_outcome/node_id/node_pack: the fleet's recorded
// succeeded/fenced/failed word for the offloaded pack job plus the node
// and pack that ran it — the node pool's execution evidence reaching
// router.outcome.v1 instead of stopping at the attempt-scoped id.
// Finish rows also carry dispatchd's job_usage block
// (acus — the Devin lane's billed spend, the token breakdown, and the
// usage_source/usage_missing provenance labels) plus job_diff_metrics'
// diff_files/diff_lines: the fold keeps each recorded figure
// newest-explicit-wins like tokens_total, so a lane's ACU spend — the only
// cost evidence subscription lanes record — its usage capture gaps and its
// change size reach router.outcome.v1 instead of stopping at the ledger.
// The skip gate's launch-decline receipts (`skipped_empty`/`precheck_skip`
// event rows, `applied:false` dry runs excluded) fold as
// skipped/skip_reason/skip_code: the newest decline stands until a later
// claim/batch_claim/launch row supersedes it, so a job the fleet chose not
// to launch stops reading as an unexplained unknown. The fleet's
// keep-queued receipts — `dispatch_deferred` (a duplicate request an
// earlier job already covers), `recut_admission` defer/ready/skip verdicts
// and `precheck_parked` — fold the same way as
// deferred/defer_reason/defer_repeat_of: the newest keep-queued verdict
// stands until a later dispatch or skip-gate decline supersedes it, so a
// job the fleet recorded keeping queued stops reading as unexplained
// unknown too. The fleet's recorded terminal no-op verdicts — outcome-phase
// rows in the canonical empty family (DONE-NOOP plus the defensive
// EMPTY/EMPTY_DONE/SKIPPED-EMPTY/NOOP spellings the sibling readers
// share) — fold as noop/noop_reason/noop_repeat_of under the same
// row-order competition: dispatchd's already-merged/terminal-target
// admission, recut-skip and repair-freshness verdicts and restock's
// precheck retirements record that the job needed no publishable work,
// the verdict resolves a standing skip or deferral, and every newer
// launch-decision receipt supersedes it — so a job the fleet recorded
// needing no work stops reading as unexplained unknown as well.
// `empty_tag` joins a fourth bounded ledger, <runs>/metrics/empty-tags.jsonl:
// the `job.empty-tag.v1` rows `phm jobs empty --record` appends beside the
// job ledger — the fleet's own recorded WHY for a job that finished empty
// (already_done/pool_cap/blocked/no_change_needed/unknown, the closed
// empty-tags vocabulary). The tag is evidence an empty finish was recorded
// fleet-side; it attaches to the job's outcome regardless of the standing
// finish verdict, stays null when no tag row named the job, and rows for
// jobs outside the jobs window never create outcomes — the same join rule
// spend costs and market classes follow. The same newest route_decision row
// also carries the market's per-lane rejection record — `rejected_lanes`,
// every lane the market would not run the job on with its reason_codes —
// which folds as market_rejected: the per-lane why behind a
// no_runnable_lane/global_admission verdict that market_reasons only names
// in aggregate. jobs.jsonl `session_handoff_advisory` rows — dispatchd's
// session-failover.v1 provider-wall receipts (rate-limit verdicts land
// here through metric(); the producer's quota-exhausted verdicts land in
// work-market.jsonl through market_metric(), where the read joins them
// back newest-ts-wins against the standing jobs-ledger advisory) —
// fold as
// handoff_trigger/handoff_lane/handoff_target: the fleet's recorded
// verdict that a run attempt died on a usage-limit wall or that a
// pending job's lane measured zero quota, the
// once-per-attempt evidence the finish row's own classification can
// miss when a walled run exits cleanly. The advisory is evidence about
// an attempt, not a launch decision, so it competes with nothing: the
// newest recognized advisory row replaces the triple wholesale and
// every other event leaves it alone. jobs.jsonl `autobackoff_hold`
// rows — dispatchd's confirmed provider-wall lane holds, the
// usage/quota and auth backoff scanners' hold receipts appended
// through the same `metric()` path — fold as
// provider_wall_trigger/provider_wall_pattern/provider_wall_lane: the
// fleet's recorded verdict that the job's finished run log tail
// matched a provider error pattern and the lane was held, covering
// the auth-failure walls the session-handoff advisory never sees and
// the usage walls whose hold landed where no advisory did (an
// outcome-unreadable run, a still-standing earlier hold). Like the
// advisory it is attempt evidence, not a launch decision: the newest
// recognized hold row replaces the triple wholesale and every other
// event leaves it alone; the skip receipts (helper-unavailable scans
// that recorded no verdict) never join. jobs.jsonl `pool` rows —
// dispatchd's slot-throttle detector receipts, appended through the
// same `metric()` path when the per-tick `ratelimited()` scan finds a
// launched job's recent error-log tail matching a provider-limit
// pattern — fold as pool_kind/pool_mem_free_pct/pool_swap_gb: the
// fleet's recorded throttle class for the attempt (`kind` in the
// producer's closed CLS vocabulary — credits_exhausted, usage_limit,
// model_capacity, rate_limit — the same classes the finish row's
// pool_error and the friction ledger's quota vocabulary share) plus
// the host memory readings (`mem_free_pct`/`swap_gb`) the detector
// captured at detection time. The receipt is scan-time evidence, not
// a launch or terminal verdict: `ratelimited()` fires on a log-tail
// pattern match for any job whose `.base` still stands — a run that
// recovered, is still in flight, or already finished without the
// finish row's own pool_error all carry the same receipt — so like
// the market and merge-queue evidence it competes with nothing: the
// newest recognized pool row replaces the triple wholesale and every
// other event leaves it alone. The row counts only on the `pool`
// event name (the `event`/`type`/`kind` alias set) with a `kind`
// inside the closed vocabulary; `mem_free_pct` joins only as a
// bounded percentage and `swap_gb` only as a non-negative figure — a
// malformed value drops to null without discarding the recorded
// class, and a `kind` outside the vocabulary skips the row entirely,
// never recorded raw. All three stay null when no pool row named the
// job: the retained window recorded no throttle detection, which is
// unknown, not "no throttle ever". jobs.jsonl `launch` rows —
// dispatchd's per-dispatch receipts, appended through the same
// `metric()` path only after the launcher spawn succeeds — fold as
// launch_mem_free_pct/launch_swap_gb: the host resource posture the
// dispatcher measured at that tick (`mem()`'s memory_pressure free
// percentage and vm.swapusage figure) stamped on every launch the
// tick made. The pair is dispatch-time evidence, not a launch or
// terminal verdict: it competes with nothing, the newest recognized
// launch row replaces it wholesale — including a launch whose own
// readings came back unmeasured, which clears an earlier launch's
// figures rather than attributing a stale posture to the last
// dispatch — and every other event leaves it alone. Each value joins
// only as a bounded number — `mem_free_pct` inside [0, 100] like the
// pool reading, `swap_gb` non-negative — so a malformed value drops
// to null without discarding the row's other reading, and a dialect
// whose launch rows carry no host readings (the node session pool's
// `launch` events, remote executors) leaves both null — unknown,
// never a guessed posture. All stay null when no launch row named
// the job: the retained window recorded no dispatch, which is
// unknown, not "never launched under pressure". jobs.jsonl
// `claude_recovery` rows —
// dispatchd's exit-1-empty respawn receipts, appended through the
// same `metric()` path when `claude_recoveries()` finds two fresh
// exit-1/empty claude finishes on distinct attempts of one parent job
// and the dispatcher spawns the `-CR1` recovery child — fold as
// recovery_parent/recovery_reason on the spawned child and
// spawned_recovery/spawned_recovery_child on the parent: the fleet's
// recorded verdict that a job's claude-lane attempts produced the
// measured failure pattern twice and earned a respawn. Like the
// market and pool evidence it is attempt-family evidence, not a
// launch or terminal verdict: it competes with nothing, the newest
// recognized row replaces the pair wholesale, and every other event
// leaves it alone. The row's `job` field names the child, so the
// link joins the child's outcome while the parent side marks only
// parents the retained window already resolved — a recovery row
// never mints an outcome for a job the window dropped. The receipt's
// `line`/`source` payloads (the raw queue line and prompt path),
// its `done` spawn flag and its `evidence` finish receipts never
// join outcome evidence.
// `merge_queue` joins a fifth bounded ledger, <runs>/metrics/merge-events.jsonl:
// the fleet merge-latency observation journal (repo+pr keyed rows the
// host merge observer and `phm fleet merge-retry` append — opened,
// queued, eligible, blocked, conflict, check_observed, retry_*,
// recut_requested, auto_merge_* and the merged/closed terminals). The
// join uses each job's standing PR claim, so a
// job's recorded merge-queue friction (blocked reasons, conflicts,
// failed checks, dropped auto-merges, recuts, retries) reaches
// router.outcome.v1 instead of stopping at the merge-latency report.
// Rows for PRs no jobs outcome claims unambiguously join nothing, and
// a missing or cut merge-events tail leaves every merge_queue null —
// unknown, never a guessed queue history. The same check record also
// resolves `ci_first_pass` fill-only when no jobs row recorded a
// verdict: any recorded check failure reads false, a `checks_passed`
// boundary reads true in the absence of a recorded failure, and
// anything else stays null.
// `merged`, `ttm_s`, `ci_wall_s`, `cost_usd`, `repo` and the new
// `pool_pct_used` additionally join a sixth ledger,
// <ashlr>/metrics/reward-signals.jsonl — the reward-signal substrate
// (`v:1` rows the daemon's reward-sync feed and supervising bridges
// append: resolved merge verdicts, dispatch-to-merge and CI-wall
// milliseconds, metered pool cost) that persists resolved per-job
// outcome evidence far longer than the bounded jobs tail. The join
// fills only fields the jobs fold left null — a recorded jobs-ledger
// verdict or measurement always wins, and ttm_s fills only while the
// standing merge verdict is a merge — so the substrate recovers
// verdicts and cost evidence the retained window dropped without ever
// contradicting the ledger. `pool_pct_used` is the row's recorded
// subscription-pool percentage points consumed (cost.pctUsedDelta) —
// the only per-job subscription-quota cost figure, since subscription
// lanes record no cost_usd and acus covers only the Devin lane's ACU
// spend; it is a different unit than either and never summed with
// them. A missing, unreadable or cut reward tail degrades the same
// way the other side ledgers do: reward_state reports its health and
// every joined field stays at its jobs-ledger value — unknown, never
// a guessed outcome.
// A seventh ledger joins under the same runs dir —
// <runs>/metrics/launch-cost.jsonl, the bounded append-only
// fleet.launch-cost.v1 journal (src/core/fleet/launch-cost.ts; the
// contrib/mac/launch_cost.py producer): the fleet's recorded
// first-minute process/CPU probe per launch attempt. `foldLaunchCosts`
// validates each row under the producer's closed contract and the read
// joins it as launch_cost_status/launch_peak_processes/
// launch_mean_cpu_pct/launch_peak_cpu_pct — the only per-attempt
// resource-cost evidence subscription lanes record, since their
// finish rows carry no cost_usd. The producer keys measured rows by
// `<job>-<12 lowercase hex claim hash>` (one row per attempt) and
// unknown probes by the bare job id, so the join resolves each
// launchId against the folded job window: a launchId that is itself a
// folded job id keys itself (a job id may legitimately end in a
// 12-hex segment), a measured/partial row's `-<12hex>` suffix strips
// to the job it measured, and an unknown-status row prefers an exact
// job-id match before trying the stripped prefix. Rows resolving
// outside the jobs window join nothing and never create outcomes;
// several attempts for one job leave the last appended row standing.
// `launch_cost_state` reports the ledger's health and
// `launch_cost_truncated` marks a cut tail; anything but 'read' leaves
// every launch_cost_* field null — unknown, never a zeroed or guessed
// resource figure.
// An eighth ledger joins under the ASHLR home root —
// <ashlr>/fleet/cross-review.jsonl, the audit journal
// src/core/fleet/cross-review-run.ts appends each recorded cross-model
// review verdict and merge decision to. `foldCrossReviews` keeps the
// `kind:'review'` rows' per-PR verdicts (approve/reject/failed/skipped)
// and the fold joins each outcome's `cross_review` through the job's
// standing PR claim, carrying the verdict and its `at` timestamp.
// `cross_review_state` reports the ledger's health and
// `cross_review_truncated` marks a cut tail; anything but 'read' leaves
// every cross_review null — unknown, never a guessed review.
// The job-cost-model ledger joins under the same runs dir —
// <runs>/metrics/job-cost-model.jsonl, the ops-side cost projection's
// ashlr.job-cost-model/v1 journal (growth_exports.py, fleet machinery
// not shipped in this repo): one row per finish pricing the job's
// recorded token usage — `modeledValueUsd` against the model's list
// price or plan-window share for subscription lanes, `realSpendUsd`
// for the metered lane's verified api-spend figure. `foldJobCosts`
// keeps each job's summed modeled value (the producer's own per-job
// aggregate sums the same rows) and the read joins it as
// modeled_cost_usd — the only per-job dollar estimate subscription
// lanes produce, since their finish rows carry no cost_usd. The
// figure is a modeled estimate, never billed spend: a different unit
// than cost_usd, acus and pool_pct_used, never summed with them.
// `job_cost_state` reports the ledger's health and
// `job_cost_truncated` marks a cut tail; anything but 'read' leaves
// modeled_cost_usd null — unknown, never a zeroed or guessed cost.

/** Newest-bytes bound retained from the append-only jobs ledger. */
export const ROUTER_OUTCOME_LEDGER_LIMIT = 16 * 1024 * 1024;
export const ROUTER_OUTCOME_LEDGER_RELATIVE = join('metrics', 'jobs.jsonl');
export const ROUTER_SPEND_LEDGER_RELATIVE = join('metrics', 'api-spend.jsonl');
export const ROUTER_MARKET_LEDGER_RELATIVE = join('metrics', 'work-market.jsonl');
export const ROUTER_EMPTY_TAGS_LEDGER_RELATIVE = join('metrics', 'empty-tags.jsonl');
export const ROUTER_DUPCHECK_LEDGER_RELATIVE = join('metrics', 'dupcheck.jsonl');
export const ROUTER_MERGE_EVENTS_LEDGER_RELATIVE = join('metrics', 'merge-events.jsonl');
export const ROUTER_RED_MASTER_LEDGER_RELATIVE = join('metrics', 'red-master.jsonl');
/**
 * The reward-signal ledger's path relative to the ASHLR home root —
 * `<ashlr>/metrics/reward-signals.jsonl`, the same root the eval
 * passk projection resolves under (ASHLR_HOME honored). Unlike the
 * runs-dir ledgers it is not joined under runsDir.
 */
const ROUTER_REWARD_LEDGER_RELATIVE = join('metrics', 'reward-signals.jsonl');
/**
 * The launch-cost ledger's path relative to the runs dir —
 * `<runs>/metrics/launch-cost.jsonl`, the bounded append-only
 * fleet.launch-cost.v1 journal src/core/fleet/launch-cost.ts reads for
 * fleet vitals. Like the other runs-dir side ledgers it is not joined
 * under the ASHLR home root.
 */
export const ROUTER_LAUNCH_COST_LEDGER_RELATIVE = join('metrics', 'launch-cost.jsonl');
/**
 * The job-cost-model ledger's path relative to the runs dir —
 * `<runs>/metrics/job-cost-model.jsonl`, the ops-side cost projection's
 * ashlr.job-cost-model/v1 journal. Like the other runs-dir side
 * ledgers it is not joined under the ASHLR home root.
 */
export const ROUTER_JOB_COST_LEDGER_RELATIVE = join('metrics', 'job-cost-model.jsonl');
/**
 * The cross-review ledger's path relative to the ASHLR home root —
 * `<ashlr>/fleet/cross-review.jsonl`, the audit journal
 * src/core/fleet/cross-review-run.ts appends each recorded cross-model
 * review verdict and merge decision to (the same root the eval passk
 * projection and reward-signals ledger resolve under, ASHLR_HOME
 * honored). Unlike the runs-dir side ledgers it is not joined under
 * runsDir.
 */
export const ROUTER_CROSS_REVIEW_LEDGER_RELATIVE = join('fleet', 'cross-review.jsonl');
/**
 * The Devin review-observation ledger's path relative to the ASHLR home
 * root — `<ashlr>/devin/review-signals.jsonl`, the bounded append-only
 * journal src/core/devin/review-signal.ts appends one row per
 * `fleetDevinReview` gate call to (devinHome() is `<ashlr>/devin`, the
 * same root the eval passk projection, reward-signals and cross-review
 * ledgers resolve under, ASHLR_HOME honored). Unlike the runs-dir side
 * ledgers it is not joined under runsDir. Local copy of the writer's
 * reviewSignalJournalPath() location — the producer module lives under
 * src/core/devin and this reader stays dependency-free of it.
 */
export const ROUTER_REVIEW_SIGNAL_LEDGER_RELATIVE = join('devin', 'review-signals.jsonl');

export interface RouterOutcome {
  schema: 'router.outcome.v1';
  job_id: string;
  lane: string | null;
  model: string | null;
  tier: string | null;
  /**
   * work_class recorded on a jobs.jsonl row when present; otherwise the
   * class agreed on by the job's newest work-market route_decision receipts;
   * null when no class can be established.
   */
  work_class: string | null;
  /**
   * The repo the job targeted, recorded on jobs.jsonl rows as `repo` —
   * dispatchd writes the ready line's repo cell on its queue rows
   * (enqueue/claim/launch/skip/defer/outcome/task_outcome alike). The
   * value joins only in the bounded repo-label shape — a bare fleet
   * name (`phantom`, `lexicon`, `ashlr-md`) or an `owner/repo` pair —
   * and the newest recognized value wins like lane/model/tier: a row
   * without `repo` or with a value outside the shape leaves the
   * standing record, so absolute paths, whitespace and deeper paths
   * are skipped, never recorded raw, and never guessed from the job
   * id or PR URL. Null when no retained row recorded a bounded repo —
   * unknown, not "no repo". The reward-signal ledger's recorded `repo`
   * fills it when the jobs fold left it null (same bounded shape).
   */
  repo: string | null;
  /**
   * The batch's recorded source-area label — the `area` a `batch_claim`
   * row writes for each member: batcher.area_of's output naming the
   * source directory the shared batch's prompts pointed at most
   * (`src/<a>/<b>`, `<top>/<a>`, `test/<a>`) or the job-id family
   * fallback (`family:<PFX>`). Solo `claim` rows record no area, so
   * the label joins only on the newest `claim`/`batch_claim` row under
   * the same newest-claim-stands rule the lane-override pair follows:
   * a later solo claim clears an earlier batch's label, a row of every
   * other event never touches it, and the value validates through the
   * same bounded label shape the telemetry channel's pr.areas stamp
   * applies (prAreaLabel) — a malformed value drops to null, never
   * recorded raw. Null when the standing claim recorded no usable
   * area — unknown, not "no area": unbatched work carries no label.
   */
  area: string | null;
  /**
   * The batch session the job's work ran inside, recorded on
   * jobs.jsonl rows under three receipts: `batch_claim` and
   * `task_outcome` rows carry the shared `RQ-BATCH-*` session id in
   * `batch` (batcher.batch_id's output — the batch's repo/area/digest
   * slug naming the one session every member worked inside), and a
   * `finish` row's `bundle` carries the member's `.bundled-in`
   * handoff link — dispatchd writes the batch id for done/skipped
   * members handed to their own publish and an explicit null for
   * every other finish. A solo `claim` row records no batch, so the
   * newest receipt decides like the claim override pair: a later
   * solo claim or a null-bundle finish clears an earlier membership,
   * a recognized `batch`/`bundle` id replaces it, and rows of every
   * other event never touch it. The value validates through the
   * bounded `RQ-BATCH-`-prefixed identifier shape — a malformed
   * value is skipped, never recorded raw. Null when no retained row
   * tied the job to a batch session — unknown, not "no batch":
   * unbatched work carries no receipt, and a member whose batch
   * evidence aged out of the tail window reads the same.
   */
  batch: string | null;
  /**
   * The member count of the batch session `batch` names — the
   * session's own recorded `batch_size`: dispatchd's `launch` row for
   * the RQ-BATCH-* id writes `len(batch[0])` (the members claimed into
   * the session) and its `finish` row writes `len(members)` (the
   * members the reap processed), the same count under both receipts.
   * Member rows never carry the field — `batch_claim`, `task_outcome`
   * and member `finish`/`publish` rows have no `batch_size` — so the
   * fold joins it through the shared session id: the newest retained
   * session row carrying a positive safe-integer `batch_size`
   * supplies the standing session's size, newest wins like the other
   * session scalars. A job with no recorded batch membership, or a
   * member whose session rows aged out of the retained tail while its
   * `batch` receipt survived, keeps null — unknown, never "size one"
   * and never guessed from the session id. Solo jobs always read null:
   * their launch rows record `batch_size: null` explicitly.
   */
  batch_size: number | null;
  /**
   * The dispatch claim's recorded lane override — the pair a `claim` or
   * `batch_claim` row writes when the launch left its hinted lane.
   * `lane_hint` is the preferred lane the claim left (the market's
   * `preferred_lane` on solo claims, the member's own lane on
   * `batch_claim` rows) and `lane_override` the recorded reason code —
   * dispatchd writes the work market's closed `resource_fit` /
   * `unknown_preference` / `preferred_lane_fallback` vocabulary on solo
   * claims and the literal `batch_session` when a batch member moved
   * lanes with its session (contrib/mac/dispatchd.py, docs/QUEUE.md).
   * The newest claim row stands: a later claim that ran on its hint —
   * or a batch member whose session lane matched its own — clears an
   * earlier override, and rows of every other event never touch the
   * pair. `lane_override` joins only in the bounded lowercase code
   * shape the fleet unfed claims fold accepts and `lane_hint` only in
   * the bounded lane shape; a malformed hint or reason is skipped,
   * never recorded raw, and an override reason without a recorded hint
   * still joins with `lane_hint` null. Advisory `failover` receipts
   * carry the same field names under a different vocabulary
   * (`failover_*`, hint = the failed lane) and never join — they are
   * not claim routing decisions. Both stay null when no claim row
   * recorded an override.
   */
  lane_hint: string | null;
  lane_override: string | null;
  /**
   * The job's recorded dispatch claim — true when the retained jobs
   * ledger window carries at least one `claim` or `batch_claim` receipt
   * for the job: dispatchd's claim metric is the fleet's dispatch-side
   * claim evidence (the job taken off the ready line into a launch
   * attempt or batch session, contrib/mac/dispatchd.py), written on
   * every solo launch claim and every batch member's claim. Sticky-true
   * like `model`: a later claim re-affirms it and rows of every other
   * event — launch, finish, decline and terminal verdicts alike —
   * never clear it, because a claim is a historical dispatch fact the
   * fold preserves even when the attempt was released or requeued. It
   * reads false when no retained row recorded a claim — the same
   * retained-tail lower bound every field carries — and it is the claim
   * receipt `lane_hint`/`lane_override` cannot express: those join only
   * when the launch left its hinted lane, while an on-hint claim leaves
   * the pair null yet still claims the job.
   */
  claimed: boolean;
  /**
   * The job's recorded dispatch-side labels — the tags
   * contrib/mac/dispatchd.py's metric() stamps on every jobs.jsonl row
   * it writes for the job. `sublane` is the fleet's recorded sublane
   * word (`fable` when the job's .base.meta declares
   * `SUBLANE claude:fable` — the claude pool's recorded fable share).
   * `ab` and `arm` copy the
   * router-queue line's `ab=`/`arm=` attributes — the A/B experiment
   * tag and arm name the TERRA-AB-1 experiment vocabulary carries.
   * Each joins only in a bounded identifier shape that admits the
   * producers' mixed-case vocabulary (experiment ids like
   * `TERRA-AB-1` are uppercase, unlike the lowercase ledger-label
   * shape), with the newest recognized value winning like
   * `model`/`tier`: a row without the field or with a value outside
   * the shape leaves the standing record, never recorded raw. `arm`
   * doubles as a lane alias in this dialect — the lane read tries
   * `lane|pool|arm` — so it joins as the experiment-arm label only on
   * rows that also record an explicit `lane` or `pool`, where it
   * cannot have served as the lane stand-in, or on rows carrying the
   * `ab=` experiment tag, where dispatchd's stamped `ab=`/`arm=` pair
   * makes it the arm label by definition and keeps it out of the lane
   * fallback; on rows where `arm` was the lane fallback the label
   * stays untouched and `lane` already carries the value. All three
   * stay null when no retained row recorded a bounded value —
   * unknown, never "no experiment".
   */
  sublane: string | null;
  ab: string | null;
  arm: string | null;
  /**
   * true on explicit MERGED merge evidence — a MERGED terminal phase across
   * phase|state|outcome|status|result|conclusion, or a 'merged' event name
   * when no phase field resolves — or merged:true; false on CLOSED evidence
   * likewise or merged:false; else null. A resolved phase stays
   * authoritative over the event name, and mergedAt/closedAt stay the
   * preferred stamps on terminal rows. The reward-signal ledger's
   * resolved verdict fills it when the jobs fold recorded none — the
   * substrate persists resolved merge evidence the bounded tail drops;
   * a recorded jobs-ledger verdict always wins, and the reward row's
   * merged:false covers its closed-unmerged and reverted resolutions
   * alike (the v1 schema has no revert dimension — `reverted` still
   * joins independently). A synthesized `job_terminated` row — the
   * termination journals' recorded kill evidence, never a verdict the
   * job reached — resolves merged:false in a closing post-pass only
   * for jobs every verdict source left unresolved and only when the
   * newest kill postdates the job's last recorded attempt boundary:
   * a kill that ended the standing attempt is the recorded non-merge,
   * while a relaunch boundary after it belongs to a newer attempt
   * still in flight and any recorded verdict — jobs-ledger or
   * reward-ledger — stays authoritative.
   */
  merged: boolean | null;
  /**
   * true on explicit revert evidence — reverted:true, a revert event name or
   * terminal REVERT/REVERTED state, a parseable reverted_at/revertedAt stamp,
   * or a verified authority-ledger revert:landed undoing the merge the job's
   * unambiguous PR URL claim names; false only on an explicit reverted:false
   * with no positive evidence; else null. Sticky-true like metrics-ingest: a
   * recorded revert is never contradicted by a later reverted:false.
   */
  reverted: boolean | null;
  /**
   * The job's recorded CI first-pass verdict — a jobs-row boolean wins;
   * otherwise the joined merge-queue check record resolves it fill-only
   * (any recorded check failure reads false, a `checks_passed` boundary
   * reads true in the absence of a recorded failure, and
   * everything else stays null — unknown, never guessed).
   */
  ci_first_pass: boolean | null;
  /**
   * USD cost recorded for the job: an explicit cost field on a jobs.jsonl row
   * (cost_usd|usd|cost) wins; otherwise an untruncated api-spend.jsonl supplies
   * the sum of call costs naming the job. The reward-signal row's `cost.costUsd` is the
   * last resort when neither reported one. Null when no source reported a
   * cost — a job whose calls carried no cost is unknown, never zero. May
   * include collector-estimated costs (cost_estimated rows still report a
   * USD figure).
   */
  cost_usd: number | null;
  /**
   * Recorded subscription-pool percentage points the job consumed — the
   * reward-signal row's `cost.pctUsedDelta`, the only per-job
   * subscription-quota cost figure: subscription lanes record no
   * cost_usd and acus covers only the Devin lane's ACU spend. Joins
   * only from <ashlr>/metrics/reward-signals.jsonl in the bounded
   * [0, 100] percentage-point shape; null when the reward ledger was
   * not read, no row named the job, or the row's pool window reset or
   * readings were missing (the producer leaves the delta null —
   * unknown stays unknown, never zero). A different unit than
   * cost_usd and acus: never summed with either.
   */
  pool_pct_used: number | null;
  wall_s: number | null;
  /**
   * Recorded usage total in tokens — the finish row's `tokens_total`/
   * `tokensTotal` spelling. Newest explicit row wins like cost_usd and
   * wall_s. Null when no jobs row recorded one; never derived from cost
   * or event names.
   */
  tokens_total: number | null;
  /**
   * The finish row's recorded usage block — dispatchd's job_usage spread,
   * the same fields every finish metric carries. `acus` is the Devin
   * lane's billed ACU spend: the only cost figure subscription lanes
   * record, in a different unit than cost_usd and never summed with it.
   * `tokens_in`/`tokens_out`/`tokens_cache_read`/`tokens_cache_write` are
   * the token breakdown behind tokens_total. `usage_source` names the
   * recorded measurement path (dispatchd's devin-sessions-db /
   * claude-result-json / tokens-line vocabulary) and `usage_missing` the
   * recorded reason usage stayed unknowable (its devin-, claude- and
   * tokens-line- capture-gap vocabulary); both join as bounded
   * identifier labels, never raw text. Newest explicit row wins like
   * tokens_total — a later finish row without a recognized value keeps
   * the earlier one. All stay null when no jobs row recorded them.
   */
  acus: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  usage_source: string | null;
  usage_missing: string | null;
  /**
   * Recorded opened-to-merged seconds — the jobs-ledger `ttm_s`/`ttmS`
   * dialect the fleet's merge-pace, merge-graph, throughput, eval-report and
   * job-activity readers share. It belongs to the merge verdict, not to the
   * job's rows in general: the fold takes it from the row that last won the
   * merge verdict (the same newest-timestamp rule `merged` uses), only when
   * that verdict is a merge, and a later winning verdict replaces it
   * wholesale — a close clears it and a newer merge row without the field
   * leaves it null rather than keeping a stale figure. The
   * reward-signal row's recorded `timeToMergeMs` fills it when the
   * jobs fold recorded none and the standing merge verdict is a merge
   * — the feed's mergedAt−dispatchedAt, the same dispatch-to-merge
   * measure eval-report derives when the ledger lacks ttm_s. Null
   * when no standing merge recorded one; never derived from wall_s
   * or timestamps.
   */
  ttm_s: number | null;
  /**
   * Recorded queue-admission seconds — the jobs-ledger arrival stamp
   * (`enqueue`/`enqueued`/`queued`, the boundary job-latency's queue_wait
   * phase names `queued`) to the job's first dispatch (`claim`/
   * `batch_claim`/`launch`, the same dispatch set reward-feed pairs), both
   * read across the retained rows' `ts`/`timestamp`/`at`/`time` dialect.
   * The fold derives it once per job: the earliest dispatch stamp minus
   * the latest arrival stamp at or before it, so a requeued job's later
   * arrivals never move its first-dispatch wait and a same-tick
   * admission records a real 0. Null when the job recorded no arrival at
   * or before its first dispatch — a direct dispatch, a member claimed
   * only through its batch session, or rows that never wrote the
   * boundary — unknown, never zero and never another phase's duration.
   */
  queue_wait_s: number | null;
  /**
   * Recorded CI wall seconds — the jobs-ledger `ci_start`/`ci_complete`
   * event pair the reward feed's ciWallMs, job-latency's `ci` phase and
   * visit-sync's check boundaries already read. The fold derives it once
   * per job under the same rule those readers apply: exactly one start
   * and one complete stamp across the retained rows (identical repeated
   * stamps dedupe, a re-run's second pair makes the job ambiguous), both
   * read across the `ts`/`timestamp`/`at`/`time` dialect, and the
   * complete stamp must not precede the start. Anything else — a missing
   * boundary, reversed stamps or repeated pairs — leaves the job absent
   * here so its outcome keeps null: unknown stays unknown, never a
   * partial guess and never another phase's duration. The
   * reward-signal row's recorded `ciWallMs` fills it when the jobs
   * fold recorded none — the feed computes it under the same
   * exactly-one-boundary-pair rule, so a persisted row carries the
   * same evidence the retained tail may have dropped.
   */
  ci_wall_s: number | null;
  /**
   * Recorded publish-station wait seconds — the jobs-ledger finish →
   * publish boundary pair job-latency's publish_wait phase and
   * visit-sync's publish station already read: how long finished work
   * sat waiting for the publisher. The fold derives it once per job
   * under the same rule those readers apply: exactly one finish stamp
   * and one publish stamp across the retained rows (identical repeated
   * stamps dedupe, a retried attempt's second finish or a republish's
   * second publish makes the job ambiguous), both read across the
   * `ts`/`timestamp`/`at`/`time` dialect, the publish stamp not
   * preceding the finish, and terminal lifecycle phases authoritative
   * over event names — the outcomes reconciler copies the publish row
   * and only swaps the outcome, so its `{event:'publish',
   * outcome:'MERGED'}` row is merge evidence stamped at verdict time,
   * never a second publish. Anything else leaves the job absent so its
   * outcome keeps null: unknown stays unknown, never a partial guess
   * and never another phase's duration.
   */
  publish_wait_s: number | null;
  /**
   * Recorded productivity verdicts, newest explicit row wins like cost_usd
   * and wall_s. `empty` is the boolean a finish row records for its diff
   * check (true = the run produced no diff); `exit_code` is the worker's
   * recorded exit status — negative values are signal exits and stay
   * recorded; `failure_class` is the recorded failure classification — a
   * finish row's `failure_class`, then `failure_reason`, then `pool_error`
   * (the precedence the skill-nudge ledger reader shares), or a
   * `launch_failed` row's fixed `reason` when its `action` is `give_up`
   * (the launch budget is spent or the failure permanent, so the job
   * never reaches a finish; retry receipts and `launch_terminal` rows
   * never join) — accepted only in the bounded identifier shape (values
   * outside it are skipped, never guessed or recorded raw); `empty_class`
   * is the finish row's recorded empty-diff classification in dispatchd's
   * closed classify_empty vocabulary. All stay null when no jobs row
   * recorded them — unknown, never inferred from merged state, PR URLs or
   * event names.
   */
  empty: boolean | null;
  /**
   * The finish row's recorded diff size — dispatchd's job_diff_metrics
   * file count and line total for the job's final tracked tree against
   * its launch base (BRIDGE_NOTES.md excluded). `diff_lines` stays null
   * when untracked files made the line total unmeasurable: recorded
   * unknown, never a partial sum. Newest explicit row wins like wall_s.
   */
  diff_files: number | null;
  diff_lines: number | null;
  exit_code: number | null;
  failure_class: string | null;
  /**
   * The finish row's recorded empty-diff classification — dispatchd's
   * `classify_empty` verdict (contrib/mac/launch_precheck.py), the same
   * triage its 24h rollup uses for `empty_error_rate`: `no_diff` is a
   * clean exit that produced nothing publishable (a healthy no-op),
   * `error` is a nonzero exit or pool error (the lane-penalizing
   * infrastructure share), `unknown` means no exit status was recorded
   * (a possible capture gap, not blamed on the prompt). The vocabulary is
   * closed — unrecognized spellings are skipped, never recorded raw — and
   * like failure_class the newest row carrying a recognized value wins;
   * a later finish row without one keeps it. Null when no jobs row
   * recorded one.
   */
  empty_class: string | null;
  /**
   * The fleet's recorded WHY for a job that ended empty — the
   * `job.empty-tag.v1` row `phm jobs empty --record` appends to
   * metrics/empty-tags.jsonl from empty-final-reason's verdict (src/core/
   * fleet/empty-tags.ts): the closed five-tag vocabulary
   * already_done/pool_cap/blocked/no_change_needed/unknown. Unlike
   * empty_class — the finish row's own no_diff/error/unknown measure —
   * the tag is the fleet's post-hoc triage of the job's final output, so
   * it attaches to the outcome whether or not the finish row's
   * empty_class resolved. The newest tag row for the job stands
   * (recordEmptyTags dedups by job id, so repeats are rare); rows naming
   * jobs outside the jobs window never create outcomes, and a missing,
   * unreadable or truncated tags ledger leaves every tag null — unknown,
   * never a guessed cause.
   */
  empty_tag: string | null;
  /**
   * The pre-launch dupcheck gate's standing recorded decision for the
   * job — the `queue.dupcheck-event.v1` decision rows
   * `phm queue dupcheck --gate` appends to metrics/dupcheck.jsonl
   * (src/core/queue/dupcheck-gate.ts, run by the dispatcher before it
   * claims a row): `skip` is the high-confidence already-on-master
   * decline, `warn` the medium-confidence launch-with-check-first
   * verdict, `launch` the clean pass. The newest recognized decision
   * row stands — a skip later superseded by a warn or launch reads as
   * that later verdict, matching the gate's own relaunch accounting.
   * Null when no decision row joined — unknown, never a guessed gate
   * verdict. The jobs-ledger `dupcheck_skip` receipt is deliberately
   * not this field: it is the decline's paired detail row, already
   * covered by skipped/skip_reason/skip_code.
   */
  dupcheck_action: 'skip' | 'warn' | 'launch' | null;
  /**
   * The standing decision row's recorded confidence — the gate's
   * closed high/medium/low/none vocabulary. Joins independently of
   * dupcheck_action: an out-of-vocabulary or absent confidence leaves
   * this null while the action still stands. Null when no decision
   * row joined or none recorded a recognized confidence.
   */
  dupcheck_confidence: 'high' | 'medium' | 'low' | 'none' | null;
  /**
   * The dupcheck ledger's recorded post-hoc outcome tag for the job —
   * the `action:"outcome"` rows `recordDupcheckOutcomes` appends when a
   * warned launch finishes empty, confirming the gate's already-done
   * suspicion (`already_done` today; the bounded tag pattern admits
   * the producer's future words without leaking arbitrary text).
   * Independent of the decision triple: a job can carry a warn
   * decision and an already_done confirmation, or a launch decision
   * and no outcome row. Null when no outcome row joined.
   */
  dupcheck_tag: string | null;
  /**
   * The batch member's recorded end-of-session word — a `task_outcome`
   * event row's `outcome` field in dispatchd's closed batcher.OUTCOMES
   * vocabulary (`done`/`skipped` handed the member to its own publish;
   * `failed`/`deferred`/`unreported` requeued it). This is the member's
   * finish boundary: batch members get no per-member finish row, so the
   * word is the only recorded per-member productivity verdict. Newest
   * explicit recognized row wins like the other finish fields;
   * unrecognized spellings and non-task_outcome rows never set it. Null
   * for solo jobs and when no task_outcome row recorded a word — unknown,
   * never inferred from merge state or event names.
   */
  task_outcome: string | null;
  /**
   * The dispatch claim's recorded lane-hint blocking codes — the third
   * field of the claim's lane-override record. A solo `claim` row that
   * left its hinted lane spreads the work market's
   * `preferred_lane_blocked_by` here (contrib/mac/dispatchd.py,
   * docs/QUEUE.md): the rejected preferred lane's `reason_codes` —
   * `quota_exhausted`, `saturated`, `held`, `provider_backoff`,
   * `hysteresis_*` and the rest of the market's closed vocabulary — or
   * `[]` when the preferred lane was unknown to the market or merely
   * outranked rather than rejected (`unknown_preference`,
   * `resource_fit`, hysteresis-held fallbacks). `batch_claim` rows
   * never carry the field — a member that moved lanes with its session
   * has no market blocking record — so it stays `null` there, unknown,
   * never `[]`. The list joins only alongside a well-formed
   * `lane_override` on the newest `claim`/`batch_claim` row — the same
   * newest-claim-stands rule the override pair follows: a later
   * on-hint claim clears it, a malformed reason or hint skips the row,
   * and non-claim rows never touch it. Entries join only in the bounded
   * lowercase reason-code shape, deduplicated in recorded order and
   * capped; a non-array value or a list whose entries are all
   * unrecognizable reads as unrecorded (`null`), while a recorded empty
   * list stays `[]` — the market's own "nothing blocked it" verdict,
   * distinct from missing evidence.
   */
  lane_hint_blocked_by: string[] | null;
  /**
   * The skip-gate's recorded launch decline — dispatchd's `empty_gate`
   * and precheck skip paths and restock's empty gate write
   * `skipped_empty` (with `precheck_skip` the spelling the sibling fleet
   * readers honor for the same receipts) when they decline a ready line
   * instead of launching it: `reason` carries the empty-gate vocabulary
   * (`upkeep_empty_same_base`, `prompt_empty_same_base_24h`,
   * `task_empty_repeat_24h`), `code` the precheck gate's exit status.
   * The verdict competes with the dispatch rows on row order like the
   * claim override pair: the newest decline stands until a later
   * `claim`/`batch_claim`/`launch` row — or the skip gate's own
   * `applied:false` dry-run receipt, which records the job still
   * launched — supersedes it to `false` ("a decline was recorded but
   * the job dispatched after all"). `finish`/`publish`/`outcome` rows
   * belong to attempts already decided and never touch it, and a
   * `dupcheck_skip` receipt never joins — its paired `skipped_empty`
   * row already carries the canonical decline. `null` means no skip
   * evidence — never declined or only dry-run receipts — distinct from
   * `empty`, the finish row's measured no-diff, from a batch member's
   * `task_outcome` word, and from the queue's terminal no-op verdict.
   */
  skipped: boolean | null;
  /**
   * The standing skip verdict's recorded reason — the newest skip row's
   * `reason`, then `empty_reason`, then `skip_reason`, with a
   * bounded-string `code` as the last resort (sibling readers treat a
   * string code as the skip's label; integer codes join `skip_code`
   * instead). Accepted only in the bounded identifier-label shape
   * `failure_class` uses — the empty-gate vocabulary and bounded code
   * strings like `open_pr`/`dup` fit; unrecognized spellings are
   * skipped, never recorded raw. The newest skip row replaces it
   * wholesale and a superseding dispatch clears it; `null` whenever
   * `skipped` is not `true` — including precheck-code-only declines,
   * whose reason stays unrecorded rather than guessed.
   */
  skip_reason: string | null;
  /**
   * The standing skip verdict's recorded gate code — the newest skip
   * row's `code`/`precheck_code` as a non-negative safe integer
   * (dispatchd's precheck exit-status vocabulary, including the
   * `EMPTY_CODE`/`DUPCHECK_CODE` 14 receipts). String `code` values
   * join `skip_reason` instead; anything else is skipped, never
   * recorded raw. Replaced wholesale by the newest skip row and cleared
   * by a superseding dispatch; `null` whenever `skipped` is not `true`.
   */
  skip_code: number | null;
  /**
   * The fleet's recorded keep-queued launch verdict — dispatchd evaluated
   * this ready job and kept it queued instead of launching it, with a
   * recorded reason: a `dispatch_deferred` row (another job's claim
   * already covers the same request digest — `duplicate-request`), a
   * `recut_admission` row whose `action` is `defer` (an in-flight recut
   * attempt covers the job — `recut-in-flight`), or a `precheck_parked`
   * row (the precheck park — the job retries at its recorded retry_at).
   * `recut_admission` `ready`/`skip` actions are the recorded blocker
   * resolving or the job ending, and supersede a standing deferral to
   * `false` like a dispatch does. The verdict competes with the other
   * launch-decision rows on row order: the newest keep-queued receipt
   * stands until a later `claim`/`batch_claim`/`launch` dispatch row or
   * a skip-gate decline — the fleet's newer recorded decision about the
   * same queued job — supersedes it to `false` ("a deferral was recorded
   * but the job dispatched or was declined after all").
   * `finish`/`publish`/`outcome` rows belong to attempts already decided
   * and never touch it. `null` means no keep-queued evidence — never
   * deferred, only resolved verdicts, or rows that write no receipt
   * (launch_hold waits, lane-admission rejects and market rejections
   * keep the job queued silently) — distinct from `skipped` (the skip
   * gate's decline, a different launch decision), `task_outcome`
   * `deferred` (a batch member's requeue word) and `empty` (the finish
   * row's measured no-diff).
   */
  deferred: boolean | null;
  /**
   * The standing keep-queued verdict's recorded reason — the newest
   * defer-family row's `reason`/`defer_reason` in the bounded
   * identifier-label shape `failure_class` uses (`duplicate-request`,
   * `recut-in-flight`, the precheck park reasons like
   * `files_and_tests_exist`/`unproven_completion`/
   * `invalid_or_unknown_receipt`). A malformed label joins `null`,
   * never recorded raw; the newest defer row replaces it wholesale and
   * a superseding dispatch or decline clears it; `null` whenever
   * `deferred` is not `true`.
   */
  defer_reason: string | null;
  /**
   * The standing keep-queued verdict's recorded covering job — the
   * defer row's `repeatOf`/`repeat_of` in the bounded job-id shape:
   * `dispatch_deferred`'s duplicate-request owner and
   * `recut_admission`'s in-flight or merged prior attempt. A
   * `precheck_parked` row parks the job itself and records no cover,
   * so it stays `null` there; malformed values are skipped, never
   * recorded raw. Replaced wholesale by the newest defer row and
   * cleared with the verdict; `null` whenever `deferred` is not `true`.
   */
  defer_repeat_of: string | null;
  /**
   * The fleet's recorded terminal no-op verdict — an outcome-phase row
   * whose resolved phase sits in the canonical empty family
   * (`DONE-NOOP`, `EMPTY`, `EMPTY_DONE`, `SKIPPED-EMPTY`, `NOOP`, the
   * vocabulary skill-nudge's EMPTY_PHASES, lane-yield-verdict/weight's
   * EMPTY_PHASES, queue job-outcomes' TERMINAL_EMPTY and
   * launch_precheck's _TERMINAL_EMPTY share; `SKIPPED` stays out so a
   * batch member's task_outcome word never mints a job verdict).
   * dispatchd writes it as `{event:'outcome', state:'DONE-NOOP'}` when
   * its admission check finds the job already merged or its target PR
   * terminal (`already-merged`, `target_pr_merged`,
   * `target_pr_closed`), when a recut already merged
   * (`recut-already-merged`), and when a repair target's freshness
   * resolves (`target_pr_conflicts_resolved` and kin); restock writes
   * the same row when precheck retires the line — always with
   * `launched:false` and the recorded `reason`. It is the fleet's
   * recorded "no publishable work needed" verdict, distinct from
   * `empty` (the finish row's measured no-diff — these jobs never ran),
   * `skipped` (the skip gate's decline — the job may be re-evaluated),
   * `deferred` (kept queued) and the merge lifecycle fields (the
   * reward feed and retro feed deliberately never count DONE-NOOP as a
   * merge resolution). The verdict stands until the fleet's newer
   * recorded launch decision — a `claim`/`batch_claim`/`launch`
   * dispatch, a skip-gate receipt, a keep-queued receipt or a
   * `recut_admission` verdict — supersedes it to `false`, and a
   * standing skip or deferral clears when the no-op verdict lands,
   * since the terminal verdict resolves the queued job. `null` when no
   * empty-family phase row named the job — unknown, never a guessed
   * verdict.
   */
  noop: boolean | null;
  /**
   * The standing no-op verdict's recorded reason — the newest
   * empty-family row's `reason`, then `empty_reason`, then
   * `noop_reason`, in the bounded identifier-label shape
   * `failure_class` uses (`already-merged`, `target_pr_merged`,
   * `target_pr_closed`, `target_pr_conflicts_resolved`,
   * `target_pr_checks_resolved`, `recut-already-merged`, the precheck
   * retirement labels).
   * Malformed labels are skipped, never recorded raw; the newest
   * no-op row replaces it wholesale and a superseding launch decision
   * clears it; `null` whenever `noop` is not `true`.
   */
  noop_reason: string | null;
  /**
   * The standing no-op verdict's recorded covering attempt — the
   * no-op row's `repeatOf`/`repeat_of` in the bounded job-id shape:
   * the recut verdict's in-flight or merged prior attempt, which the
   * recut-skip DONE-NOOP row carries through from its
   * `recut_admission` receipt. The dispatchd admission,
   * repair-freshness and restock retirements record no cover, so it
   * stays `null` there; malformed values are
   * skipped, never recorded raw. Replaced wholesale by the newest
   * no-op row and cleared with the verdict; `null` whenever `noop`
   * is not `true`.
   */
  noop_repeat_of: string | null;
  /**
   * The work market's recorded routing verdict for the job — the newest
   * `work-market.v1` `route_decision` row's `chosen_lane`, the lane the
   * market last decided to send the job to (`null` inside a recorded
   * decision when it routed nowhere — `no_runnable_lane`,
   * `global_admission` or `invalid_requirements`). This is decision-side
   * intent, not the launch record: the claim rows' `lane` is where the
   * job actually ran, and a later hysteresis release, batch move or lane
   * change can legitimately diverge from the market's pick. Joins only
   * in the bounded lane-id shape; a malformed value is skipped, never
   * recorded raw. `null` when no decision row named the job or the
   * market ledger was not read — unknown, never a guessed lane.
   */
  market_lane: string | null;
  /**
   * The market decision's recorded `preferred_lane` — the job's declared
   * lane hint the market evaluated (an open hint records `null` inside
   * the decision). Same bounded lane-id shape and newest-decision rule
   * as `market_lane`; `null` when unrecorded or no decision exists.
   */
  market_preferred: string | null;
  /**
   * The market decision's recorded override reason — `override.reason`
   * on the newest `route_decision` row, the market's own
   * `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
   * verdict for picking a lane other than the hint (the same closed
   * vocabulary the claim-side `lane_override` carries, minus
   * `batch_session`, which only a claim can record). Joins only in the
   * bounded lowercase reason-code shape; a malformed reason or a
   * decision with no override stays `null` — the pair
   * (`market_preferred` → `market_lane`) already names the move, so
   * only the reason joins here. `null` when no decision recorded one.
   */
  market_override: string | null;
  /**
   * The market decision's recorded `reason_codes` — why the newest
   * `route_decision` row resolved as it did: `preferred_lane` or
   * `healthy_capacity` behind a chosen lane, `no_runnable_lane` when no
   * executor could take the job, `hysteresis_*` residency/move-cap
   * holds, `hard_down`/`residency_elapsed` prior-pool switches, and
   * dispatchd's appended `global_admission`/`invalid_requirements`
   * verdicts. Entries join only in the bounded lowercase reason-code
   * shape, deduplicated in recorded order and capped; a recorded empty
   * list stays `[]` while a missing or all-unrecognizable list reads as
   * unrecorded (`null`) — the same recorded-empty-vs-missing-evidence
   * distinction `lane_hint_blocked_by` keeps. `null` when no decision
   * row named the job or the market ledger was not read.
   */
  market_reasons: string[] | null;
  /**
   * The market decision's recorded rejected lanes — the newest
   * `route_decision` row's `rejected_lanes` list: every lane the market
   * would not run the job on, each entry's `reason_codes` carrying the
   * recorded why (ineligible codes like `quota_exhausted`, `saturated`,
   * `held`, `provider_backoff`, `cost_class_*` and the `unavailable`
   * verdicts; `hysteresis_*` holds; `lower_rank` for eligible lanes
   * ranked below the chosen one). This is the per-lane detail behind a
   * `no_runnable_lane`/`global_admission` verdict that `market_reasons`
   * names only in aggregate, and it joins whether or not a lane was
   * chosen. Entries join only in the bounded lane-id shape with reasons
   * in the bounded reason-code shape — malformed entries are skipped,
   * never recorded raw; a recorded empty list stays `[]` while a
   * missing or all-unrecognizable list reads as unrecorded (`null`),
   * the same distinction `market_reasons` keeps. `null` when no
   * decision row named the job or the market ledger was not read —
   * unknown, never a guessed rejection set.
   */
  market_rejected: { lane: string; reasons: string[] | null }[] | null;
  /**
   * The market's recorded view of the lane that ran the job — the
   * newest route_decision row's `ranking_inputs` entry for the
   * outcome's standing lane (`o.lane`): the lane_view() snapshot
   * choose() sorted the eligible lanes on at that instant —
   * `empty_rate`/`yield_rate` (recorded 0..1 fractions),
   * `latency_s` (recorded model-latency seconds), `cost_class` and
   * `posture` (bounded labels) and the derived `utilization`
   * (recorded running/target). This is decision-time market
   * evidence about the executor, not the launch record: it joins
   * only when a route_decision resolved for the job, the outcome
   * recorded a standing lane and that lane's entry parsed —
   * `market_view.lane` records which lane the view describes.
   * Unlaunched outcomes (no standing lane), jobs whose lane the
   * decision never named, rows without ranking_inputs and an
   * unread market tail all keep `market_view` null — unknown,
   * never a guessed market reading.
   */
  market_view: MarketViewEvidence | null;
  /**
   * The fleet's recorded queue re-route for the job — the newest
   * `work-market.v1` `queue_reroute` row's `preferred_lane`, the
   * ready.tsv lane hint the Leader's `routeExpiringCapacity` pass
   * moved the job off (the resource-queue-route.ts producer: on each
   * live tick it rewrites under-target lanes' free slots toward
   * lanes whose included quota or reset bank expires soonest and
   * appends one receipt per moved row). This is queue-side intent,
   * recorded before dispatch — not the launch record: the claim
   * rows' `lane` is where the job actually ran, and the market's
   * own `route_decision` still evaluates the rewritten hint, so a
   * later market pick, hysteresis release or lane change can
   * legitimately diverge from the re-route's target. Joins only in
   * the bounded lane-id shape; `null` inside a recorded receipt
   * means the moved row carried no hint — open work. `null` when no
   * receipt named the job or the market ledger was not read —
   * unknown, never a guessed lane.
   */
  queue_reroute_from: string | null;
  /**
   * The queue re-route receipt's recorded `target_lane` — the
   * under-target lane the re-route pointed the job at, in the same
   * bounded lane-id shape and newest-receipt rule as
   * `queue_reroute_from`. The producer only writes a receipt when a
   * valid target existed, so a joined receipt always records this
   * half; `null` when no receipt named the job.
   */
  queue_reroute_to: string | null;
  /**
   * The queue re-route receipt's recorded `reason_codes` — why the
   * re-route resolved as it did: `resource_plan_under_target` behind
   * every move plus `expiring_included_quota` or
   * `expiring_reset_bank` naming the allowance deadline driving it.
   * Entries join only in the bounded lowercase reason-code shape,
   * deduplicated in recorded order and capped — a recorded empty
   * list stays `[]` while a missing or all-unrecognizable list
   * reads as unrecorded (`null`), the same distinction
   * `market_reasons` keeps. `null` when no receipt named the job.
   */
  queue_reroute_reasons: string[] | null;
  /**
   * The queue re-route receipt's recorded `deadline_at` — the
   * ISO timestamp of the expiring allowance that drove the move,
   * verbatim in the producer's bounded timestamp shape (a string
   * no longer than 64 chars). The receipt always writes it; a
   * missing or over-long value reads as unrecorded (`null`), never
   * guessed. `null` when no receipt named the job.
   */
  queue_reroute_deadline_at: string | null;
  /**
   * The fleet's recorded session-handoff advisory verdict for the job —
   * dispatchd's `session_handoff_advisory` rows (`session-failover.v1`,
   * the contrib/mac/session_handoff.py producer mirrored here). The
   * producer's closed trigger vocabulary has two verdicts:
   * `rate-limit`, the once-per-attempt receipt dispatchd appends to
   * metrics/jobs.jsonl through `metric()` when a run's log tail matched
   * a usage-limit pattern AND the attempt failed or produced no usable
   * work (docs/SESSION-HANDOFF.md) — the provider wall that names the
   * lane whose run died, distinct from the finish row's own
   * exit/empty measures since a walled run can exit cleanly and still
   * produce nothing publishable; and `quota-exhausted`, the
   * pending-job verdict dispatchd writes through `market_metric()` to
   * metrics/work-market.jsonl when the job's lane measured zero quota,
   * carrying the market's chosen lane as `target`. That market-side
   * copy lives in a different ledger, so `readRouterOutcomes` joins it
   * back under the same `market_state` health as the route_decision
   * verdicts: `foldMarketHandoffAdvisories` collapses the market
   * tail's advisory rows to each job's newest recorded verdict, and a
   * market advisory supersedes the jobs-ledger triple only when its
   * recorded `ts` is strictly newer than the standing jobs-ledger
   * advisory's — no jobs advisory means the market verdict fills the
   * triple, an unorderable jobs advisory (no parseable `ts`) leaves
   * the jobs verdict standing, and market rows naming jobs outside
   * the jobs window join nothing. This fold keeps the producer's
   * full vocabulary so a quota-exhausted row that lands in the jobs
   * window still joins under the same rules. `handoff_trigger` joins
   * only in the producer's closed
   * vocabulary (`rate-limit`, `quota-exhausted`); `handoff_lane` the
   * advisory's lane in the bounded lane-id shape and `handoff_target`
   * its target lane when one was recorded (the market's chosen lane
   * on quota-exhausted verdicts; the rate-limit producer records
   * none). The newest recognized advisory row stands like the other
   * newest-explicit fields — the triple replaces wholesale — and rows
   * of every other event never touch it; a malformed trigger, lane or
   * target is skipped, never recorded raw. All stay null when no
   * advisory row named the job — the retained window recorded no
   * provider-wall verdict, which is unknown, not "no wall ever".
   */
  handoff_trigger: string | null;
  handoff_lane: string | null;
  handoff_target: string | null;
  /**
   * The fleet's recorded provider-wall lane hold for the job —
   * dispatchd's `autobackoff_hold` receipts (jobs.jsonl rows the
   * usage/quota and auth backoff scanners append through `metric()`
   * when a finished run's log tail matched a provider error pattern
   * and the lane was held; the contrib/mac/dispatchd.py producer
   * mirrored here). A hold only lands on a failed or no-work run —
   * the auth scanner additionally requires a streak of
   * `auth_failures` — so the receipt is the fleet's confirmed
   * provider-wall verdict for the attempt, covering the auth walls
   * the session-handoff advisory never sees and the usage walls
   * whose hold landed where no advisory did. `provider_wall_trigger`
   * joins in the fold's closed two-label derivation — `usage-limit`
   * for the usage/quota scanner's pattern family, `auth-failure` for
   * the auth scanner's (a recorded `auth_failures` count marks the
   * auth streak holds outright) — `provider_wall_pattern` records
   * the producer's pattern id in the bounded identifier-label shape
   * and `provider_wall_lane` the held lane in the bounded lane-id
   * shape. The row counts only on the `autobackoff_hold` event name
   * (the `event`/`type`/`kind` alias set) with a bounded pattern id —
   * the payload field every producer hold row carries; an
   * unrecognized pattern still records the hold with trigger null
   * rather than skipping the receipt, a malformed lane drops to null
   * without discarding it, and the `autobackoff_skip`/`authbackoff_skip`
   * helper-unavailable receipts — scans that recorded no verdict —
   * never join. The newest recognized hold row stands like the other
   * newest-explicit fields — the triple replaces wholesale — and rows
   * of every other event never touch it. All stay null when no hold
   * row named the job: the retained window recorded no confirmed
   * provider wall, which is unknown, not "no wall ever".
   */
  provider_wall_trigger: string | null;
  provider_wall_pattern: string | null;
  provider_wall_lane: string | null;
  /**
   * The fleet's recorded slot-throttle detection for the job —
   * dispatchd's `pool` receipts (jobs.jsonl rows the per-tick
   * `ratelimited()` scan appends through `metric()` when a launched
   * job's recent error-log tail matches a provider-limit pattern;
   * the contrib/mac/dispatchd.py producer mirrored here). The row is
   * scan-time evidence, not a launch or terminal verdict: the
   * detector fires on a log-tail match for any job whose `.base`
   * still stands, once per (job, class) via the producer's `.seen`
   * markers, so a recovered run, an in-flight run and a finished run
   * whose finish row never recorded `pool_error` all carry the same
   * receipt. `pool_kind` joins only in the producer's closed CLS
   * vocabulary — `credits_exhausted`, `usage_limit`,
   * `model_capacity`, `rate_limit`, the same classes the finish
   * row's `pool_error` and the friction ledger's quota vocabulary
   * share — `pool_mem_free_pct` the host free-memory percentage and
   * `pool_swap_gb` the host swap figure the detector captured at
   * detection time, each only as a bounded number (a malformed
   * value drops to null without discarding the recorded class). The
   * row counts only on the `pool` event name (the
   * `event`/`type`/`kind` alias set, case-folded like the sibling
   * verdict folds); a `kind` outside the vocabulary skips the row
   * entirely, never recorded raw. The newest recognized pool row
   * replaces the triple wholesale and every other event leaves it
   * alone — the receipt competes with nothing, like the market and
   * merge-queue evidence. All three stay null when no pool row named
   * the job: the retained window recorded no throttle detection,
   * which is unknown, not "no throttle ever".
   */
  pool_kind: string | null;
  pool_mem_free_pct: number | null;
  pool_swap_gb: number | null;
  /**
   * The fleet's recorded host resource posture at the job's last
   * recorded launch — dispatchd's `launch` receipts (jobs.jsonl rows
   * the claim loop appends through `metric()` only after the launcher
   * spawn succeeds; the contrib/mac/dispatchd.py producer mirrored
   * here). Every launch in a tick carries that tick's `mem()`
   * reading — the macOS `memory_pressure` free percentage and the
   * `vm.swapusage` used figure — so the pair is the fleet's own
   * record of how much host memory headroom the dispatch ran under,
   * the environmental evidence every other outcome field lacks: a
   * job launched while the host was memory-pressured is a different
   * bet than the same job launched into headroom, and until now that
   * difference stopped at the ledger row. The pair is dispatch-time
   * evidence, not a launch or terminal verdict: it competes with
   * nothing, the newest recognized launch row replaces it wholesale —
   * a later launch whose `mem()` readings came back unmeasured
   * (`mem_free_pct`/`swap_gb` null on the row) clears an earlier
   * launch's figures rather than attributing a stale posture to the
   * last dispatch — and rows of every other event leave it alone.
   * `launch_mem_free_pct` joins only inside [0, 100] like
   * `pool_mem_free_pct`, `launch_swap_gb` only as a non-negative
   * figure like `pool_swap_gb`; a malformed value drops to null
   * without discarding the row's other reading, never recorded raw.
   * The reading describes the dispatching host: lanes whose work
   * executes off this machine (the devin lane's cloud sessions, the
   * node pool's `fleet.session-pool.v1`/`phm-node-runner.v1` rows,
   * which carry no host readings at all) keep both null or record a
   * posture that does not describe their executor — consumers judge
   * per lane. Batch members never get their own `launch` rows (the
   * shared RQ-BATCH-* wrapper does, and wrapper rows are session
   * infrastructure the fold never sees), so batched work reads null
   * here — a recorded floor, never a guessed posture. Both stay null
   * when no launch row named the job: the retained window recorded
   * no dispatch, which is unknown, not "never launched under
   * pressure".
   */
  launch_mem_free_pct: number | null;
  launch_swap_gb: number | null;
  /**
   * The fleet's recorded launch-retry receipt for the job — the
   * `launch_failed` rows dispatchd's launch_failed() appends through
   * `metric()` when a launch attempt dies before the agent starts
   * (contrib/mac/dispatchd.py, the launch_precheck.launch_failure
   * receipt vocabulary mirrored here). This is the launch-side churn
   * evidence every other outcome field lacks: `failure_class` borrows
   * only the give_up row's `reason` as the job's terminal cause, so a
   * job that burned two retries and then launched reads identically
   * to one that never failed — and a job that gave up reads only its
   * reason, never how deep the bounded retry budget went or whether
   * the fleet judged the failure retryable at all.
   * `launch_fail_reason` joins the row's `reason` — launch_precheck's
   * fixed cause labels (`launch_timeout`, `launch_interrupted`,
   * `local_backend_unavailable`, `authentication`,
   * `resource_exhausted`, `provider_unavailable`,
   * `launch_script_error`) — only in the bounded identifier-label
   * shape `failure_class` uses; `launch_fail_class` the receipt's
   * `class` in the producer's closed two-value vocabulary
   * (`retryable` — a later attempt can succeed: host pressure,
   * timeout, local backend down — or `permanent` — retrying cannot
   * help until someone changes credentials or the job); and
   * `launch_fail_action` the receipt's `action` in the closed
   * two-value vocabulary (`retry` — the line went back to ready.tsv
   * under backoff, `give_up` — the bounded budget is spent or the
   * failure permanent and the line was dropped). `launch_fail_attempt`
   * is the receipt's recorded `attempt` — the cumulative failure
   * count under the job+prompt key, 1..`max_attempts` — joining only
   * as a positive safe integer. The row counts only on the
   * `launch_failed` event name (the `event`/`type`/`kind` alias set,
   * case-folded like the sibling verdict folds) with a bounded
   * `reason` — the payload field every producer launch_failed row
   * carries; a row without one is skipped entirely, never recorded
   * raw, while class, action and attempt join independently so a
   * malformed value drops to null without discarding the recorded
   * reason. The receipt is attempt evidence, not a launch or
   * terminal verdict — like the pool and provider-wall joins it
   * competes with nothing: the newest recognized launch_failed row
   * replaces the quad wholesale (a retried-then-relaunched job keeps
   * its failure history — the churn is the evidence), and rows of
   * every other event — including later `claim`/`launch` dispatches
   * and `launch_ok`'s state clear, which are producer bookkeeping,
   * not ledger rows — leave it alone. The row's `lane` already joins
   * through the generic lane read; `max_attempts`/`retry_at` are
   * producer bookkeeping and never join. All four stay null when no
   * retained launch_failed row named the job — the window recorded
   * no classified launch failure, which is unknown, not "every
   * launch succeeded".
   */
  launch_fail_reason: string | null;
  launch_fail_class: string | null;
  launch_fail_action: string | null;
  launch_fail_attempt: number | null;
  /**
   * The node runner's recorded execution verdict for the job — a
   * `phm-node-runner.v1` finish row's `outcome` word in the producer's
   * closed three-value vocabulary (src/core/drive/nodes/runner.ts):
   * `succeeded` (the pack completed and staged its result artifact),
   * `fenced` (the claim's lease was lost mid-run — renewal failed,
   * expiry passed or the node was demoted) and `failed` (the pack
   * errored or its result could not be staged). This is the offloaded
   * node-pack job's terminal execution verdict — the node pool's
   * answer to "did the work run" — distinct from every merge and
   * launch-decision field: node-pack jobs produce result artifacts,
   * not pull requests, so none of the three words is a terminal merge
   * phase and `merged` stays null. The row counts only on
   * the `phm-node-runner.v1` schema with an `outcome` inside the
   * vocabulary; the newest recognized finish row replaces the triple
   * wholesale and every other row leaves it alone. `node_id` joins the
   * row's `node` — the machine that ran the pack — and `node_pack`
   * its `pack` reference, each only in the bounded identifier shape
   * the producer's validId alphabet allows (a malformed value drops
   * to null without discarding the recorded verdict, and is never
   * recorded raw). Claim and leader fencing tokens on the same rows
   * are machinery, never outcome evidence, and never join. All three
   * stay null when no recognized runner row named the job — the
   * retained window recorded no node execution verdict, which is
   * unknown, not "never ran on a node".
   */
  node_outcome: string | null;
  node_id: string | null;
  node_pack: string | null;
  /**
   * The session pool's recorded execution verdict for the job — a
   * `fleet.session-pool.v1` finish row's `outcome` word in the
   * producer's closed two-value vocabulary
   * (src/core/fleet/session-pool.ts): `completed` (the task's run
   * returned a result reference, the lease renewed and the queue
   * accepted the completion) and `lease-expiry` (the pool stopped or
   * failed with the task still in flight — its claim expires and the
   * work becomes routable again without a recorded completion). This
   * is the session-pooled node-queue job's terminal execution
   * verdict — the pool's answer to "did the attempt finish the work"
   * — distinct from every merge and launch-decision field: pooled
   * tasks produce queue result references, not pull requests, so
   * neither word is a terminal merge phase and `merged` stays null.
   * The row counts only on the `fleet.session-pool.v1` schema with a
   * `finish` event and an `outcome` inside the vocabulary; the newest
   * recognized finish row replaces the pair wholesale and every other
   * row leaves it alone. `session_pool_id` joins the row's
   * `sessionId` — the pool run that attempted the task — only in the
   * bounded identifier shape the producer's validId alphabet allows
   * (a malformed value drops to null without discarding the recorded
   * verdict, and is never recorded raw). The row's `job` attempt id
   * (`<sessionId>:<n>`), `context` index and claim machinery are
   * session internals, never outcome evidence, and never join. Both
   * stay null when no recognized finish row named the job — the
   * retained window recorded no session-pool verdict, which is
   * unknown, not "never pooled".
   */
  session_pool_outcome: string | null;
  session_pool_id: string | null;
  /**
   * The fleet's recorded claude-recovery spawn link for the job — a
   * jobs.jsonl `claude_recovery` row (the contrib/mac/dispatchd.py
   * producer's exit-1-empty respawn receipt, appended through
   * `metric()` when `claude_recoveries()` finds two fresh
   * exit-1/empty claude finishes on distinct attempts of one parent
   * job and the dispatcher spawns the `-CR1` recovery child). The
   * row's `job` field names the recovery CHILD, so
   * `recovery_parent` joins the row's `parent_job` — the job this
   * outcome retries — in the bounded job-id shape
   * `defer_repeat_of`/`noop_repeat_of` use, and `recovery_reason`
   * its `reason` label in the bounded identifier-label shape
   * failure_class and skip_reason keep (a malformed value drops to
   * null without discarding the recorded link, never recorded raw).
   * The row counts only on the `claude_recovery` event name across
   * the `event`/`type`/`kind` alias set, case-folded like the
   * sibling verdict folds; a `parent_job` outside the id shape or
   * equal to the row's own job skips the row entirely. The receipt
   * is spawn-time evidence, not a launch or terminal verdict: it
   * competes with nothing, the newest recognized row replaces the
   * pair wholesale, and every other event leaves it alone. The
   * row's `line` and `source` payloads (the raw queue line and
   * prompt path), its `done` flag and its `evidence` finish
   * receipts never join — unknown stays unknown. Both stay null
   * when no recovery row named the job as a child: the retained
   * window recorded no respawn of it, which is unknown, not "never
   * retried".
   */
  recovery_parent: string | null;
  recovery_reason: string | null;
  /**
   * The parent side of the same claude_recovery join:
   * `spawned_recovery === true` when a recognized spawn receipt
   * named this job's `parent_job` — the fleet's recorded verdict
   * that the job's claude-lane attempts produced the measured
   * exit-1/empty pattern twice and earned a respawn — and
   * `spawned_recovery_child` joins the spawned child's job id in
   * the same bounded shape, so the retry pair reads both ways from
   * the outcome set alone. The marker lands only on parents the
   * retained window already resolved — a recovery row never mints
   * an outcome for a job the window dropped, the same side-ledger
   * rule every observation join keeps. Both stay null when no
   * spawn receipt named the job: the retained window recorded no
   * respawn of it, which is unknown, not "no recovery ever needed".
   */
  spawned_recovery: boolean | null;
  spawned_recovery_child: string | null;
  /**
   * The job's recorded merge-queue evidence — the merge-events.jsonl
   * observations for the job's standing PR claim
   * (`owner/repo#n`, the same prKey the authority revert join uses),
   * joined by readRouterOutcomes under `merge_events_state`. See
   * MergeQueueEvidence for the field semantics. Null when the merge
   * ledger was not read, the job never claimed a canonical github.com
   * pull URL unambiguously, or no merge-events row named that PR —
   * unknown. For resolved jobs the standing PR follows the winning
   * merge or close verdict. Unresolved jobs use their latest
   * unambiguous canonical claim.
   */
  merge_queue: MergeQueueEvidence | null;
  /**
   * The job's standing pull request's newest recorded cross-model review
   * verdict — the `kind:'review'` rows of the cross-review ledger
   * (`<ashlr>/fleet/cross-review.jsonl`, the audit journal
   * src/core/fleet/cross-review-run.ts appends), joined by
   * readRouterOutcomes under `cross_review_state` through the job's
   * standing PR claim (`owner/repo#n`, shared with the merge-queue join). `outcome` is
   * the review record's verdict in the producer's closed vocabulary —
   * `approve`/`reject` are the independent reviewer's recorded verdicts,
   * `failed`/`skipped` the recorded non-verdicts (the reviewer could not
   * run, or the change escalated before a model was asked) — `at`
   * the review record's own timestamp for staleness judgment (`null`
   * when the row's `at` was not a parseable timestamp), and `reasons`
   * the reviewer's recorded reason codes in the producer's closed
   * vocabulary (`null` when the row carried no recognizable list —
   * unrecorded, never guessed). The newest
   * recorded review for the PR stands if it can be placed at or before
   * the standing merge or close when that verdict is dated. Only
   * `kind:'review'` rows supply a verdict. Null when the cross-review
   * ledger was not read, the job never claimed a canonical github.com
   * pull URL unambiguously, or no review row named that PR — unknown,
   * never a guessed review. A verdict binds to the head the reviewer
   * saw (`reviewedHeadSha`); the outcome carries no current-head field
   * to compare it against, so `at` is the staleness signal a consumer
   * judges.
   */
  cross_review: CrossReviewEvidence | null;
  /**
   * The job's standing pull request's newest recorded Devin review-gate
   * observation — the `v:1` rows of the review-observation ledger
   * (`<ashlr>/devin/review-signals.jsonl`, the journal
   * src/core/devin/review-signal.ts appends one row per
   * `fleetDevinReview` call to), joined by readRouterOutcomes under
   * `review_signal_state` through the job's standing PR claim
   * (`owner/repo#n`, shared with the merge-queue and cross-review
   * joins). `state` is the observation's gate verdict in the journaled
   * vocabulary — `triggered` (the review gate fired on the observed
   * head) or `refused` (the gate declined; the row then carries no
   * findings by contract) — `findings` the recorded devin-bot item
   * count pinned to that observation's headSha (`null` when the
   * findings fetch failed — unknown, never 0), `sampled` how many item
   * bodies the bounded sample carried (≤20, never the bodies
   * themselves), and `at` the observation's own timestamp, the
   * staleness signal a consumer judges. The newest dated observation
   * for the PR stands if it can be placed at or before the standing
   * merge or close when that verdict is dated; conflicting observations
   * at the newest time withhold the evidence. Only `v:1` rows under
   * the writer's contract join — the dedupe `key`, bounded repo/PR/head
   * shapes, the state vocabulary and the findings count/sample
   * consistency rules the journal's own validator enforces. Null when
   * the review-signal ledger was not read, the job never claimed a
   * canonical github.com pull URL unambiguously, or no observation
   * named that PR — unknown, never a guessed review load. This is
   * producer-side load evidence — how much automated review the PR's
   * head attracted — distinct from `cross_review` (the independent
   * verdict): it never feeds routing, ranking, admission or weight
   * math.
   */
  review_load: ReviewLoadEvidence | null;
  /**
   * The job's standing pull request's recorded red-master incident
   * evidence — metrics/red-master.jsonl's ops-side merge-pipeline
   * journal (redMasterRow in src/core/fleet/merge-bisect.ts), joined
   * by readRouterOutcomes under `red_master_state` through the same
   * standing PR claim (`owner/repo#n`) the merge-queue, cross-review
   * and review-load joins use. The journal carries no repo column —
   * its rows describe this install's merge pipeline — so each
   * recorded culprit PR claims under both of the hub repository's
   * reviewed labels, the same dual-key rule redMasterBreakageKeys
   * applies. See RedMasterEvidence for the field semantics: the
   * newest incident detected for the PR stands, its fix fields null
   * while unresolved. Null when the red-master ledger was not read,
   * the job never claimed a canonical github.com pull URL
   * unambiguously, or no incident named that PR — unknown, never a
   * guessed breakage verdict. Advisory post-merge evidence only: a
   * recorded culprit is proof the merge landed and broke the default
   * branch, but the field never feeds the merge verdict itself,
   * routing, ranking, admission or weight math.
   */
  red_master: RedMasterEvidence | null;
  /**
   * The fleet's recorded first-minute launch resource probe for the
   * job — metrics/launch-cost.jsonl's fleet.launch-cost.v1 rows
   * (the contrib/mac/launch_cost.py producer, read for fleet vitals by
   * src/core/fleet/launch-cost.ts), joined by readRouterOutcomes under
   * `launch_cost_state`. The producer keys measured rows by
   * `<job>-<12 lowercase hex claim hash>` — one row per launch
   * attempt — and unknown probes by the bare job id; the read resolves
   * each launchId against the folded job window (see the module
   * comment) and the first usable retained row for a resolved job stands.
   * `launch_cost_status` is the standing row's recorded probe verdict —
   * `measured` (nearly-full 60-second window, at least 12 samples),
   * `partial` (shorter recorded coverage) or `unknown` (the probe ran
   * but recorded no metrics — missing custody, an invalid claim or
   * unavailable process data) — the only per-attempt resource-cost
   * evidence subscription lanes record, since their finish rows carry
   * no cost_usd. `launch_peak_processes`, `launch_mean_cpu_pct` and
   * `launch_peak_cpu_pct` are the row's recorded first-minute figures
   * (peak process count; mean and peak CPU as percent of one core),
   * each null unless the standing row recorded it — an `unknown` row
   * carries none by contract. All four stay null when no launch-cost
   * row resolved to the job or the ledger was not read — unknown,
   * never a zeroed or guessed resource figure.
   */
  launch_cost_status: 'measured' | 'partial' | 'unknown' | null;
  launch_peak_processes: number | null;
  launch_mean_cpu_pct: number | null;
  launch_peak_cpu_pct: number | null;
  /**
   * The job-cost-model ledger's summed modeled USD estimate for the
   * job — metrics/job-cost-model.jsonl's ashlr.job-cost-model/v1 rows
   * (the ops-side growth_exports.py cost projection), joined by
   * readRouterOutcomes under `job_cost_state`. Each recorded row
   * prices one finish's token usage — `modeledValueUsd` against the
   * model's list price or plan-window share — so a job's finishes sum
   * into this figure, matching the producer's own per-job aggregate.
   * Rows that recorded no modeled value (unpriced model, missing
   * usage, the metered lane's real-spend rows) contribute nothing and
   * stay indistinguishable from absent rows. A modeled estimate,
   * never a billed figure: a different unit than cost_usd, acus and
   * pool_pct_used, never summed with them. Null when no row for the
   * job recorded a modeled value or the ledger was not read —
   * unknown, never a zeroed or guessed cost.
   */
  modeled_cost_usd: number | null;
  /**
   * The job's recorded attempt identity — the `attempt_identity`/
   * `with_prompt` spread contrib/mac/dispatchd.py's `claim_identity`
   * stamps on the job's `claim` row and on the empty gate's
   * `skipped_empty` decline (restock's own `skipped_empty` receipts
   * and every other event carry none): `task_hash` is
   * launch_precheck.task_hash's sha256 of the normalized task text —
   * job id, scheduling attrs, case and whitespace excluded, so a
   * re-cut under a new job id or a re-route to another lane keeps the
   * same identity (the same key the empty gate's
   * `task_empty_repeat_24h` count uses); `prompt_hash` is the whole
   * prompt file's sha256; `base_sha` is the upstream base commit the
   * identity was computed against (a git object id); and
   * `rebase_hash` is launch_precheck.request_hash's digest, recorded
   * only on phantom `RQ-DRAIN-PHX-REB-*` rebase jobs whose durable
   * retry cap counts resolved claims under it. Each joins only in
   * its bounded lowercase hex shape — exactly 64 hex chars for the
   * three sha256 digests, 40-64 for the object id — with the newest
   * recognized value winning like `model`/`tier`: a row without the
   * field or with a value outside the shape leaves the standing
   * record, never recorded raw. Batch members' `batch_claim`/
   * `task_outcome` rows carry no identity spread, so a job claimed
   * only through its batch session reads null here — a recorded
   * floor, never a guessed identity. All four stay null when no
   * retained row recorded a bounded value — unknown, never "no
   * task".
   */
  task_hash: string | null;
  prompt_hash: string | null;
  base_sha: string | null;
  rebase_hash: string | null;
  /**
   * The publish station's recorded verdict for the job — the `class`
   * field of the jobs.jsonl publish receipts: reap-one.sh's
   * RESULT-line fold writes `{"event":"publish","job","lane","url",
   * "class",...}` where `pr` records a pull request opened,
   * `archived`/`empty`/`denied`/`unknown` the recorded non-PR
   * verdicts, and `abort_<word>` the publish gate's recorded refusal
   * (`abort_secret_shape` the secret-shape gate among them), and
   * PUBLISHED-phase rows from other producers carry the same field
   * when they record one. This is the publish station's own answer to
   * "what did the finished work become" — distinct from `merged`
   * (the PR's later merge verdict), `empty` (the finish row's measured
   * no-diff) and `noop` (the fleet's never-launched verdict): a job
   * can finish with a diff and still end `denied`, `archived` or
   * secret-shape-aborted at publish, and until now that verdict stopped
   * at the ledger row. The value joins only in the bounded lowercase
   * label shape the producer's own sanitizer emits — the fixed
   * classes plus `abort_` suffixes restricted to `[a-z-]` — with the
   * newest publish row carrying a recognized class replacing it
   * wholesale like the other newest-explicit scalars: a republish's
   * newer verdict supersedes an earlier abort, a publish row without
   * a recognized class leaves the standing record (missing evidence
   * never erases a recorded verdict), and rows of every other event —
   * including the outcomes reconciler's terminal MERGED/CLOSED copies,
   * which are merge evidence stamped at verdict time, never a second
   * publish — never touch it. Null when no retained publish row
   * recorded a bounded class — unknown, not "no publish".
   */
  publish_class: string | null;
  /**
   * Whether the standing publish verdict was a reaper-inferred empty —
   * reap-one.sh tags `inferred: true` on the RESULT EMPTY lines it
   * inferred through the 12.1 heuristic rather than measuring, the
   * weaker evidence class reports split from measured empties.
   * Joins only alongside a recognized `publish_class` on the same
   * newest publish row: `true` when that row recorded
   * `inferred: true`, `false` when it recorded any other value or
   * none (a direct verdict), replaced wholesale with the class;
   * `null` whenever `publish_class` is null.
   */
  publish_inferred: boolean | null;
  /** The lane+model's pass^k (passPowK) from the latest eval.lane-scores.v1 projection; null when unknown. */
  passk: number | null;
}

export type LedgerReadState = 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large';
export type LedgerTailState = Exclude<LedgerReadState, 'too-large'>;

export type LedgerRead = { state: 'read'; text: string } | { state: Exclude<LedgerReadState, 'read'> };

export type LedgerTailRead =
  | { state: 'read'; text: string; truncated: boolean }
  | { state: Exclude<LedgerTailState, 'read'> };

export function tailTruncated(read: LedgerTailRead): boolean {
  return read.state === 'read' && read.truncated;
}

export function defaultRouterRunsDir(runsDir?: string): string {
  return runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
}

export function resolveRouterRunsDir(runsDir?: string): string {
  const resolved = defaultRouterRunsDir(runsDir);
  if (!isAbsolute(resolved)) throw new RangeError('runsDir must be an absolute path');
  return resolved;
}

/** Safe append of one JSONL line with O_NOFOLLOW (when exposed) and mode 0600. */
export async function appendLedgerLine(path: string, line: string, invalidMessage: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const noFollow = constants.O_NOFOLLOW || 0;
  const fd = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollow | constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!(await fd.stat()).isFile()) throw new Error(invalidMessage);
    await fd.writeFile(`${line}\n`);
  } finally {
    await fd.close();
  }
}

async function openLedger(path: string): Promise<
  { state: 'opened'; handle: Awaited<ReturnType<typeof open>> } |
  { state: 'missing' | 'unreadable' | 'not-file' }
> {
  const noFollow = constants.O_NOFOLLOW || 0;
  try {
    const flags = constants.O_RDONLY | noFollow | constants.O_NONBLOCK;
    if (noFollow) return { state: 'opened', handle: await open(path, flags) };

    // Windows does not expose O_NOFOLLOW. Verify the name and descriptor before reading.
    const before = await lstat(path, { bigint: true });
    if (before.isSymbolicLink()) return { state: 'unreadable' };
    if (!before.isFile()) return { state: 'not-file' };
    const handle = await open(path, flags);
    let verified = false;
    try {
      const opened = await handle.stat({ bigint: true });
      const named = await lstat(path, { bigint: true });
      verified = opened.isFile() && named.isFile() &&
        opened.dev === before.dev && opened.ino === before.ino &&
        named.dev === opened.dev && named.ino === opened.ino;
      return verified ? { state: 'opened', handle } : { state: 'unreadable' };
    } finally {
      if (!verified) await handle.close();
    }
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

/**
 * Bounded read of one regular file. Refuses a symlink at the final path
 * component (reported as 'unreadable'); only ENOENT is 'missing'. Anything past `limit`
 * bytes is 'too-large', never truncated and parsed.
 */
export async function readLedgerFile(path: string, limit = ROUTER_OUTCOME_LEDGER_LIMIT): Promise<LedgerRead> {
  const opened = await openLedger(path);
  if (opened.state !== 'opened') return { state: opened.state };
  const { handle } = opened;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { state: 'not-file' };
    if (stat.size > limit) return { state: 'too-large' };
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return length > limit ? { state: 'too-large' } : { state: 'read', text: bytes.subarray(0, length).toString('utf8') };
  } catch {
    return { state: 'unreadable' };
  } finally {
    await handle.close();
  }
}

/**
 * Bounded read of the newest `maxBytes` of one regular file, same symlink and
 * file-type refusals as readLedgerFile. When the file exceeds the bound the
 * byte before the window distinguishes a complete first line from a cut
 * line. Only the cut prefix is dropped. `truncated` signals older bytes
 * outside the returned window.
 */
export async function readLedgerTail(path: string, maxBytes = ROUTER_OUTCOME_LEDGER_LIMIT): Promise<LedgerTailRead> {
  const opened = await openLedger(path);
  if (opened.state !== 'opened') return { state: opened.state };
  const { handle } = opened;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { state: 'not-file' };
    const truncated = stat.size > maxBytes;
    const start = truncated ? stat.size - maxBytes - 1 : 0;
    const length = stat.size - start;
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(bytes, offset, length - offset, start + offset);
      if (!bytesRead) return { state: 'unreadable' };
      offset += bytesRead;
    }
    const newline = truncated ? bytes.indexOf(0x0a) : -1;
    const text = truncated && newline < 0 ? '' : bytes.subarray(newline + 1).toString('utf8');
    return { state: 'read', text, truncated };
  } catch {
    return { state: 'unreadable' };
  } finally {
    await handle.close();
  }
}

/**
 * Synchronous twin of readLedgerTail for callers that cannot await (the
 * seat router's routeSeat path, the checkout-free observe pass): the same
 * newest-`maxBytes` window with the byte before it proving whether the
 * first kept line is whole, the same symlink and file-type refusals, and
 * the same short-read failure. Every refusal collapses to null — sync
 * consumers fold evidence, so a missing or untrusted file contributes
 * nothing rather than a guess.
 */
export function readLedgerTailSync(path: string, maxBytes = ROUTER_OUTCOME_LEDGER_LIMIT): string | null {
  const noFollow = constants.O_NOFOLLOW || 0;
  const flags = constants.O_RDONLY | noFollow | constants.O_NONBLOCK;
  let fd: number;
  try {
    if (noFollow) {
      fd = openSync(path, flags);
    } else {
      // Windows does not expose O_NOFOLLOW. Verify the name and descriptor before reading.
      const before = lstatSync(path, { bigint: true });
      if (before.isSymbolicLink() || !before.isFile()) return null;
      fd = openSync(path, flags);
      const opened = fstatSync(fd, { bigint: true });
      const named = lstatSync(path, { bigint: true });
      const verified = opened.isFile() && named.isFile() &&
        opened.dev === before.dev && opened.ino === before.ino &&
        named.dev === opened.dev && named.ino === opened.ino;
      if (!verified) {
        try { closeSync(fd); } catch { /* already closed */ }
        return null;
      }
    }
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const truncated = stat.size > maxBytes;
    const start = truncated ? stat.size - maxBytes - 1 : 0;
    const length = stat.size - start;
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, bytes, offset, length - offset, start + offset);
      if (n === 0) return null;
      offset += n;
    }
    const newline = truncated ? bytes.indexOf(0x0a) : -1;
    return truncated && newline < 0 ? '' : bytes.subarray(newline + 1).toString('utf8');
  } catch {
    return null;
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * The synthesized `job_terminated` outcome rows a runs directory's
 * termination journals carry, as one jobs-ledger JSONL text to prepend
 * ahead of the jobs.jsonl tail — the same evidence
 * fleet/jobs-ledger-dialect.ts terminationOutcomeLedgerRows folds for
 * learn/propose and the learned-skills consumers, now shared by every
 * learnFleetOutcomes caller. Reads the runs-ROOT dispatch-events.log
 * (the job-verdict stream the watchdog's REAP kills land on — never
 * queue/dispatch-events.log, the planner's separate stream) plus the
 * stray-stop reaper's queue/job-stops.jsonl and queue/stuck-jobs.jsonl
 * audit ledgers, each through the same bounded tail read. A missing or
 * unreadable journal contributes nothing; null when no journal produced
 * a row, so the caller's ledger text passes through unchanged. Recorded
 * jobs.jsonl rows stay authoritative because the synthesized rows are
 * meant to precede the tail.
 */
export async function readTerminationOutcomeRows(
  runsDir: string,
  jobsText: string | null,
  nowMs: number,
): Promise<string | null> {
  const read = async (relative: string): Promise<string | null> => {
    const tail = await readLedgerTail(join(runsDir, relative));
    return tail.state === 'read' ? tail.text : null;
  };
  const [eventsText, stopsText, ghostsText] = await Promise.all([
    read(DISPATCH_EVENTS_LEDGER),
    read(JOB_STOPS_LEDGER),
    read(STUCK_JOBS_LEDGER),
  ]);
  return terminationOutcomeLedgerRows(jobsText, eventsText, stopsText, ghostsText, nowMs);
}

type Row = Record<string, unknown>;

export function isLedgerRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseJsonObjectLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isLedgerRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export function firstTrimmedString(row: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function nonNegativeSafeInt(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

export function incrementTally(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

export function rankTallyEntries<T>(
  map: ReadonlyMap<string, number>,
  limit: number,
  build: (key: string, count: number) => T,
): T[] {
  return [...map.entries()]
    .sort(([aKey, aCount], [bKey, bCount]) => bCount - aCount || aKey.localeCompare(bKey))
    .slice(0, limit)
    .map(([key, count]) => build(key, count));
}

const str = firstTrimmedString;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const count = nonNegativeSafeInt;
/** Exit statuses are safe integers of either sign — dispatchd records signal exits as negatives. */
const exitStatus = (v: unknown): number | null => Number.isSafeInteger(v) ? v as number : null;
/** Recorded ledger labels (failure classifications, usage provenance) join only bounded identifier-shaped values; anything else is skipped, never recorded raw. */
const LEDGER_LABEL = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
/** Event names across the event|type|kind dialect spelling. */
const EVENT_NAME_KEYS = ['event', 'type', 'kind'] as const;
/**
 * The recorded failure classification, in the skill-nudge precedence:
 * `failure_class`, then `failure_reason`, then `pool_error` (snake_case
 * before camelCase within each). dispatchd writes `failure_class` only for
 * the devin pool, so without the fallbacks every other lane's classified
 * cause — launch_timeout, provider_*, agent_exit_nonzero,
 * exit_status_missing, or a pool error like rate_limit — folded to null.
 * A `launch_failed` row whose `action` is `give_up` supplies the same kind
 * of evidence from the launch side: dispatchd drops the line when the
 * bounded retry budget is spent or the failure is permanent, so the row's
 * fixed `reason` label (launch_precheck's launch_timeout /
 * local_backend_unavailable / authentication / resource_exhausted /
 * provider_unavailable / launch_interrupted / launch_script_error
 * vocabulary) is the job's recorded cause for never reaching a finish.
 * `action: 'retry'` receipts are transient backoff — the job is still in
 * flight — and `launch_terminal` rows fire on requeues and skips too, so
 * neither mints a classification. The receipt's `class` field describes
 * retryability, not cause, and never joins either.
 */
const FAILURE_CLASS_KEYS = ['failure_class', 'failureClass', 'failure_reason', 'failureReason', 'pool_error', 'poolError'] as const;
const failureClass = (r: Row): string | null => {
  const v = str(r, ...FAILURE_CLASS_KEYS);
  if (v !== null && LEDGER_LABEL.test(v)) return v;
  if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === 'launch_failed' &&
      str(r, 'action')?.toLowerCase() === 'give_up') {
    const reason = str(r, 'reason');
    if (reason !== null && LEDGER_LABEL.test(reason)) return reason;
  }
  return null;
};

/**
 * The finish row's recorded usage provenance labels — `usage_source` names
 * the measurement path that supplied the usage block (dispatchd's
 * devin-sessions-db / claude-result-json / tokens-line vocabulary) and
 * `usage_missing` names why usage stayed unknowable (its devin-, claude-
 * and tokens-line- capture-gap vocabulary). Both join in the same bounded
 * identifier shape failure_class uses — dispatchd's vocabulary is closed
 * today, but the fold records whatever bounded label a producer wrote
 * rather than second-guessing it; snake_case before camelCase.
 */
const usageLabel = (r: Row, ...keys: string[]): string | null => {
  const v = str(r, ...keys);
  return v !== null && LEDGER_LABEL.test(v) ? v : null;
};

/**
 * The recorded repo label — a bare fleet name or an `owner/repo` pair,
 * each segment a bounded identifier (`phantom`, `ashlr-md`,
 * `ashlrai/phantom` all fit; absolute paths, whitespace and deeper
 * paths do not). dispatchd's repo cell is a repo name, not a path, so
 * anything outside the shape is skipped rather than recorded raw.
 */
const REPO_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
const repoLabel = (r: Row): string | null => {
  const v = str(r, 'repo');
  return v !== null && REPO_LABEL.test(v) ? v : null;
};

/**
 * The dispatch-stamped job labels (`sublane`/`ab`/`arm`) join in a
 * bounded identifier shape that admits mixed case — the A/B experiment
 * vocabulary writes uppercase ids like `TERRA-AB-1`, unlike the
 * lowercase ledger-label shape failure_class and the usage provenance
 * labels use. Anything else is skipped, never recorded raw.
 */
const JOB_TAG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const jobTag = (r: Row, key: string): string | null => {
  const v = str(r, key);
  return v !== null && JOB_TAG.test(v) ? v : null;
};

/**
 * The recorded attempt-identity values — launch_precheck's sha256
 * hexdigests (`task_hash`/`prompt_hash`/`rebase_hash`, exactly 64
 * lowercase hex chars) and the git base object id (`base_sha`,
 * 40-64 lowercase hex — sha1 or sha256 object ids). dispatchd's
 * claim_identity spreads them onto claim and empty-gate
 * skipped_empty rows; anything outside the shape is skipped, never
 * recorded raw.
 */
const HEX_DIGEST = /^[0-9a-f]{64}$/;
const GIT_OBJECT_ID = /^[0-9a-f]{40,64}$/;
const hexField = (r: Row, key: string, shape: RegExp): string | null => {
  const v = str(r, key);
  return v !== null && shape.test(v) ? v : null;
};

/**
 * The publish receipt's recorded verdict class. reap-one.sh's RESULT-line
 * fold emits a closed set — `pr`, `archived`, `empty`, `abort_secret_shape`,
 * `denied`, `unknown` — plus `abort_<word>` built from `tr -cd 'a-z-'`, so
 * the whole producer vocabulary sits inside one bounded lowercase label
 * shape: a leading letter then lowercase letters, digits, `_` or `-`,
 * capped at 64 chars. The shape admits producer vocabulary drift as its
 * own visible cell rather than dropping it, while whitespace, uppercase,
 * paths and unbounded text never join — the same tolerance
 * failure_class and skip_reason keep.
 */
const PUBLISH_CLASS = /^[a-z][a-z0-9_-]{0,63}$/;

function rewardForOutcome(
  outcome: RouterOutcome,
  rewards: ReadonlyMap<string, RewardOutcomeEvidence> | undefined,
  prKey: string | undefined,
): RewardOutcomeEvidence | undefined {
  const reward = rewards?.get(outcome.job_id);
  const jobsRepo = outcome.repo;
  const rewardRepo = reward?.repo;
  if (rewardRepo?.includes('/')) {
    const expected = rewardRepo.toLowerCase();
    if (jobsRepo?.includes('/') && jobsRepo.toLowerCase() !== expected) return undefined;
    if (prKey !== undefined && prKey.slice(0, prKey.lastIndexOf('#')) !== expected) return undefined;
  }
  return reward;
}

/**
 * The finish row's recorded empty-diff classification. dispatchd writes
 * `empty_class` from launch_precheck.classify_empty — a closed three-value
 * vocabulary (EMPTY_NO_DIFF/EMPTY_ERROR/EMPTY_UNKNOWN), so unlike
 * failure_class the fold accepts only those labels: an unrecognized
 * spelling is not evidence of a known class and stays null. snake_case
 * before camelCase, the same dialect tolerance the other finish fields use.
 */
const EMPTY_CLASS_KEYS = ['empty_class', 'emptyClass'] as const;
const EMPTY_CLASSES: ReadonlySet<string> = new Set(['no_diff', 'error', 'unknown']);
const emptyClass = (r: Row): string | null => {
  const v = str(r, ...EMPTY_CLASS_KEYS);
  return v !== null && EMPTY_CLASSES.has(v) ? v : null;
};

/**
 * RQ-BATCH-* ids are batch-session infrastructure, not jobs: dispatchd runs
 * related ready lines as one session whose members arrive through
 * `batch_claim` rows and close through per-member `task_outcome` rows,
 * while the session id's own launch/finish rows carry session-aggregate
 * evidence no single job owns (members get no per-member finish row, so
 * their usage stays unmeasured — the same call the fleet outcome readers
 * make). The sibling readers already skip the prefix; the fold does the
 * same so a session never mints a phantom outcome or a PR-URL claim.
 */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/**
 * The recorded batch-session id shape — batcher.batch_id's output:
 * `RQ-BATCH-` plus the repo/area slugs and the manifest digest
 * (`RQ-BATCH-<REPO24>-<AREA24>-<hex8>`, uppercase slug segments with
 * the lowercase digest tail). The `batch`/`bundle` fields a member's
 * `batch_claim`, `task_outcome` and `finish` rows carry join only in
 * this bounded prefix-locked shape; a malformed value is skipped,
 * never recorded raw.
 */
const BATCH_SESSION_ID = /^RQ-BATCH-[A-Za-z0-9][A-Za-z0-9-]{0,120}$/;
const batchSessionId = (r: Row, key: string): string | null => {
  const v = str(r, key);
  return v !== null && BATCH_SESSION_ID.test(v) ? v : null;
};
/**
 * The node session pool's ledger schema (src/core/fleet/session-pool.ts,
 * CONTRACT.md RQ-CMP-ORG-RUNTIME-1). Its task rows carry two ids under the
 * producer's own contract: `job` is the unique per-attempt id
 * (`<sessionId>:<n>` — session machinery, never a job identity) and `jobId`
 * the logical queue id the attempt worked (`ready:<job>:<attempt>`, the
 * node bridge's routerJobId). Only `jobId` may key an outcome: the
 * standard dialect would otherwise mint one phantom outcome per attempt
 * and never attach the attempt's launch/finish rows to the queue job
 * they actually ran. `session_start`/`session_stop` carry no job fields
 * and stay unattached either way; `session_rotate` carries the
 * just-pulled task's ids like `launch`/`finish` do.
 */
const SESSION_POOL_SCHEMA = 'fleet.session-pool.v1';
/**
 * The node runner's ledger schema (src/core/drive/nodes/runner.ts —
 * the multi-Mac node pool's pack executor). Its finish rows carry the
 * same dual-id contract the session pool uses: `job` is the unique
 * per-claim id (`<jobId>:<token>` — the claim's fencing token makes
 * every attempt distinct) and `jobId` the logical node-queue id the
 * claim worked (`ready:<job>:<attempt>`, the node bridge's
 * routerJobId). Only `jobId` may key an outcome: the standard dialect
 * would otherwise mint one phantom outcome per claim token and never
 * attach the finish rows to the queue job they actually ran, and a
 * retried claim's rows fold into the same outcome like the session
 * pool's. The row's `outcome` is the runner's closed terminal verdict
 * vocabulary — `succeeded` (the pack completed and staged its result
 * artifact), `fenced` (the lease was lost mid-run — renewal failed,
 * expiry passed or the node was demoted) and `failed` (the pack errored
 * or its result could not be staged) — an execution verdict, never a
 * merge phase: node-pack jobs produce result artifacts, not pull
 * requests, so none of the three words resolves a merge verdict and
 * `merged` stays null. The producer writes exactly one row shape
 * (`event: 'finish'`); the fold keys the verdict on the schema plus
 * the bounded outcome word and lets `node`/`pack` join independently
 * in the producer's id shape.
 */
const NODE_RUNNER_SCHEMA = 'phm-node-runner.v1';
const NODE_RUNNER_OUTCOMES: ReadonlySet<string> = new Set(['succeeded', 'fenced', 'failed']);
/**
 * Bounded identifier shape for the runner's `node` and `pack` fields —
 * the producer validates both through drive/nodes/state.ts's validId
 * (`[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}`); the fold keeps the same
 * alphabet at the 63-character bound the file's other id fields use.
 * A malformed value drops to null rather than skipping the recorded
 * verdict, and anything outside the shape is never recorded raw.
 */
const NODE_RUNNER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
/**
 * The session pool's finish-row verdict vocabulary
 * (src/core/fleet/session-pool.ts SessionPoolEvent.outcome):
 * `completed` — the attempt's run returned a result reference and the
 * queue accepted the completion — and `lease-expiry` — the pool
 * stopped or failed with the task still in flight, so its claim
 * expires and the work becomes routable again uncompleted. Only
 * `finish` rows carry the word; launch, rotate and session lifecycle
 * rows never do. An execution verdict for the pooled queue job, never
 * a merge phase.
 */
const SESSION_POOL_OUTCOMES: ReadonlySet<string> = new Set(['completed', 'lease-expiry']);

/**
 * The batch member's recorded end-of-session word — the `task_outcome`
 * row's `outcome` field in dispatchd's closed batcher.OUTCOMES vocabulary:
 * `done`/`skipped` handed the member to its own publish, while
 * `failed`/`deferred`/`unreported` requeued it. Only `task_outcome`
 * events carry the word; every other row's `outcome` field stays a
 * merge-phase spelling and never sets it. snake_case before camelCase on
 * the event name, the same dialect tolerance the other event reads use.
 */
const TASK_OUTCOME_EVENTS: ReadonlySet<string> = new Set(['task_outcome']);
const TASK_OUTCOME_WORDS: ReadonlySet<string> = new Set(['done', 'skipped', 'failed', 'deferred', 'unreported']);
const taskOutcome = (r: Row): string | null => {
  const event = str(r, ...EVENT_NAME_KEYS);
  if (event === null || !TASK_OUTCOME_EVENTS.has(event)) return null;
  const word = str(r, 'outcome');
  return word !== null && TASK_OUTCOME_WORDS.has(word) ? word : null;
};

/**
 * The claim events that can carry lane-routing evidence — `claim` for
 * solo launches, `batch_claim` for batch members. The same pair the
 * lane-override fold reads; kept under its own name so each fold binds
 * the evidence it consumes.
 */
const LANE_BLOCKED_CLAIM_EVENTS: ReadonlySet<string> = new Set(['claim', 'batch_claim']);
/**
 * The recorded blocking-code and hint shapes — the same bounds the
 * lane-override fold applies to its pair: each blocked-by entry joins
 * only as a lowercase bounded reason code and the claim's hint only as
 * a bounded lane id. Anything else is skipped, never recorded raw.
 */
const LANE_BLOCKED_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const LANE_BLOCKED_HINT = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Bound on recorded blocking codes per claim — the market's per-lane rejection list never approaches it. */
const LANE_BLOCKED_MAX = 32;

/**
 * The claim row's recorded lane-hint blocking codes. dispatchd spreads
 * the market's `preferred_lane_blocked_by` onto solo `claim` rows whose
 * launch left its hinted lane — the rejected preferred lane's
 * `reason_codes`, possibly empty when the lane was unknown to the
 * market or merely outranked (`resource_fit`/`unknown_preference`/
 * hysteresis-held fallbacks record `[]`). `batch_claim` rows never
 * carry the field. Entries join only in the bounded reason-code shape,
 * deduplicated in recorded order and capped; a non-array value or a
 * list whose entries are all unrecognizable reads as unrecorded
 * (`null`), while a recorded empty list stays `[]` — the market's own
 * "nothing blocked it" verdict, distinct from missing evidence.
 */
const laneHintBlockedBy = (r: Row): string[] | null => {
  const v = r['lane_hint_blocked_by'];
  if (!Array.isArray(v)) return null;
  if (v.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of v) {
    if (out.length >= LANE_BLOCKED_MAX) break;
    if (typeof entry === 'string' && LANE_BLOCKED_CODE.test(entry) && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out.length === 0 ? null : out;
};

/**
 * Queue-admission boundary spellings. Arrival rows are the queue wait's
 * start — dispatchd's `enqueue` plus the `enqueued`/`queued` aliases
 * job-latency's boundaryEvent folds to its `queued` phase start. Dispatch
 * rows are its end — `claim`/`batch_claim`/`launch`, the same set
 * reward-feed's DISPATCH_EVENTS pairs for dispatch evidence. Event names
 * compare case-insensitively across the event|type|kind dialect, the same
 * tolerance failure_class and the revert names use.
 */
const QUEUE_ARRIVAL_EVENTS: ReadonlySet<string> = new Set(['enqueue', 'enqueued', 'queued']);
const QUEUE_DISPATCH_EVENTS: ReadonlySet<string> = new Set(['claim', 'batch_claim', 'launch']);

/**
 * The claim events that carry the dispatch routing decision — `claim`
 * for solo launches, `batch_claim` for batch members. `launch` rows
 * re-state the lane but record no override pair, and advisory `failover`
 * receipts write the same field names under a different vocabulary
 * (`failover_*` codes, hint = the failed lane) — neither is a claim
 * routing decision, so both stay out.
 */
const CLAIM_EVENTS: ReadonlySet<string> = new Set(['claim', 'batch_claim']);
/**
 * The recorded lane-override shapes, the same bounds the fleet unfed
 * claims fold applies to this field pair: the reason joins only as a
 * lowercase bounded code (the market's resource_fit /
 * unknown_preference / preferred_lane_fallback codes and the literal
 * batch_session all fit; foreign bounded codes join as written) and the
 * hint only as a bounded lane id. Anything else is skipped, never
 * recorded raw.
 */
const LANE_OVERRIDE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const LANE_OVERRIDE_HINT = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;

/**
 * The skip-gate event names — dispatchd's `empty_gate` and precheck skip
 * paths write `skipped_empty`, and `precheck_skip` is the spelling the
 * sibling fleet readers (empties, job-outcomes, slot-yield,
 * leader-batches) honor for the same receipts, including the
 * `applied:false` dry-run guard: a dry run records the job still
 * launched, so it never mints a decline. `dupcheck_skip` stays out —
 * it is the detailed dupcheck receipt whose paired `skipped_empty`
 * row already carries the canonical decline.
 */
const SKIP_GATE_EVENTS: ReadonlySet<string> = new Set(['skipped_empty', 'precheck_skip']);

/**
 * The standing skip verdict's recorded reason label — the newest skip
 * row's `reason`, then `empty_reason`, then `skip_reason`, with a
 * bounded-string `code` as the last resort (sibling readers treat a
 * string code as the skip's label; integer codes join `skip_code`
 * instead). Accepted only in the bounded identifier-label shape
 * `failure_class` uses; the first recorded spelling decides, so a
 * malformed reason is skipped rather than replaced by a fallback.
 */
const SKIP_REASON_KEYS = ['reason', 'empty_reason', 'skip_reason', 'code'] as const;
const skipReason = (r: Row): string | null => {
  const v = str(r, ...SKIP_REASON_KEYS);
  return v !== null && LEDGER_LABEL.test(v) ? v : null;
};

/**
 * The standing skip verdict's recorded gate code — the newest skip
 * row's `code`/`precheck_code` as a non-negative safe integer
 * (dispatchd's precheck exit-status vocabulary). String `code` values
 * join `skip_reason` instead; anything else is skipped, never
 * recorded raw.
 */
const skipCode = (r: Row): number | null => count(r['code']) ?? count(r['precheck_code']);

/**
 * The keep-queued event names — dispatchd's launch loop writes
 * `dispatch_deferred` when a ready line's request digest is already
 * covered by an earlier job's claim, and `precheck_parked` when the
 * precheck parks the job for a bounded retry (the row only exists for
 * the park verdict — code 13 — so every receipt is a deferral).
 * `recut_admission` rows carry the recut coverage verdict under an
 * `action` field and fold separately: `defer` marks the standing
 * deferral while `ready`/`skip` resolve it.
 */
const DEFER_EVENTS: ReadonlySet<string> = new Set(['dispatch_deferred', 'precheck_parked']);
const RECUT_ADMISSION_EVENT = 'recut_admission';
/**
 * The standing keep-queued verdict's recorded reason label — the
 * defer row's `reason`, then `defer_reason`, in the same bounded
 * identifier-label shape `failure_class` uses. The writers' vocabulary
 * is closed today (`duplicate-request`, `recut-in-flight`, the
 * precheck park reasons), but the fold records whatever bounded label
 * a producer wrote rather than second-guessing it; anything else is
 * skipped, never recorded raw.
 */
const DEFER_REASON_KEYS = ['reason', 'defer_reason'] as const;
const deferReason = (r: Row): string | null => {
  const v = str(r, ...DEFER_REASON_KEYS);
  return v !== null && LEDGER_LABEL.test(v) ? v : null;
};
/**
 * The standing keep-queued verdict's recorded covering job — the defer
 * row's `repeatOf`/`repeat_of` in the bounded job-id shape the reward
 * ledger accepts. `precheck_parked` rows carry no cover field, so they
 * join `null` here; a malformed value is skipped, never recorded raw.
 */
const DEFER_REPEAT_OF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const deferRepeatOf = (r: Row): string | null => {
  const v = str(r, 'repeatOf', 'repeat_of');
  return v !== null && DEFER_REPEAT_OF.test(v) ? v : null;
};

/**
 * The terminal no-op phase vocabulary — the fleet's canonical empty
 * family across the sibling readers: skill-nudge's EMPTY_PHASES,
 * lane-yield-verdict/weight's EMPTY_PHASES, queue job-outcomes'
 * TERMINAL_EMPTY and launch_precheck's _TERMINAL_EMPTY. DONE-NOOP is
 * the live spelling — dispatchd's admission, recut-skip and
 * repair-freshness verdicts and restock's precheck retirements write
 * `{event:'outcome', state:'DONE-NOOP'}`; the rest are defensive dialect
 * coverage. `SKIPPED` stays out on purpose: a `task_outcome` row's
 * `outcome` field resolves to it, and a batch member's session word
 * must never mint a job-level verdict.
 */
const TERMINAL_NOOP_PHASES: ReadonlySet<string> = new Set([
  'DONE-NOOP', 'EMPTY', 'EMPTY_DONE', 'SKIPPED-EMPTY', 'NOOP',
]);
/**
 * The standing no-op verdict's recorded reason label — the newest
 * empty-family row's `reason`, then `empty_reason`, then `noop_reason`,
 * in the same bounded identifier-label shape `failure_class` uses. The
 * writers' vocabulary is closed today (`already-merged`,
 * `target_pr_merged`/`target_pr_closed`,
 * `target_pr_conflicts_resolved`, `recut-already-merged`, the precheck
 * retirement labels), but the fold records whatever bounded label a
 * producer wrote rather than second-guessing it; anything else is
 * skipped, never recorded raw.
 */
const NOOP_REASON_KEYS = ['reason', 'empty_reason', 'noop_reason'] as const;
const noopReason = (r: Row): string | null => {
  const v = str(r, ...NOOP_REASON_KEYS);
  return v !== null && LEDGER_LABEL.test(v) ? v : null;
};

/**
 * The session-handoff advisory's row schema and closed trigger
 * vocabulary, mirrored from the producer (contrib/mac/
 * session_handoff.py): `session_handoff_advisory` rows carry
 * `schema: 'session-failover.v1'` and a `trigger` of `rate-limit`
 * (a run attempt died on a usage-limit wall) or `quota-exhausted`
 * (a pending job's lane measured zero quota). dispatchd appends the
 * rate-limit verdict to metrics/jobs.jsonl through the same `metric()`
 * path every other job receipt takes and the quota-exhausted verdict
 * to metrics/work-market.jsonl through `market_metric()`; the router
 * keeps its own copy of the vocabulary so a producer-side rename can
 * never leak an unbounded label into router.outcome.v1.
 */
const HANDOFF_SCHEMA = 'session-failover.v1';
const HANDOFF_EVENT = 'session_handoff_advisory';
const HANDOFF_TRIGGERS: ReadonlySet<string> = new Set(['rate-limit', 'quota-exhausted']);

/**
 * One validated session-handoff advisory row's recorded verdict. The
 * producer's closed trigger vocabulary gates the whole row — a
 * malformed trigger skips it entirely — while lane and target join
 * independently in the bounded lane-id shape, so a malformed value
 * drops to null rather than discarding the recorded trigger. Shared
 * by the jobs-ledger fold, the market-ledger advisory fold and the
 * jobs-side ordering scan so all three apply the producer's contract
 * identically.
 */
const handoffAdvisory = (r: Row): { trigger: string; lane: string | null; target: string | null } | null => {
  if (r['schema'] !== HANDOFF_SCHEMA) return null;
  if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() !== HANDOFF_EVENT) return null;
  const trigger = str(r, 'trigger');
  if (trigger === null || !HANDOFF_TRIGGERS.has(trigger)) return null;
  const lane = str(r, 'lane');
  const target = str(r, 'target');
  return {
    trigger,
    lane: lane !== null && LANE_BLOCKED_HINT.test(lane) ? lane : null,
    target: target !== null && LANE_BLOCKED_HINT.test(target) ? target : null,
  };
};

/**
 * The autobackoff lane-hold receipt's event name and the producer's
 * pattern-id tables, mirrored from contrib/mac/dispatchd.py: the
 * usage/quota scanner's `AB_RX` ids classify `usage-limit` walls and
 * the auth scanner's `AB_AUTH_RX` ids classify `auth-failure` walls —
 * the router keeps its own copy of both tables so a producer-side
 * rename can never leak an unbounded label into router.outcome.v1.
 * `claude_oauth_expired` sits in the usage table producer-side (the
 * usage scanner's own OAuth-expiry line), so it classifies
 * `usage-limit` here exactly as the producer's scan order implies.
 * A recorded `auth_failures` count marks the auth scanner's streak
 * holds outright — the producer writes it on every auth hold and
 * never on a usage hold — so the derivation stays honest even if a
 * pattern id is renamed; a pattern outside both tables still records
 * the bounded id with trigger null rather than guessing a family.
 */
const WALL_HOLD_EVENT = 'autobackoff_hold';
const WALL_TRIGGER_USAGE = 'usage-limit';
const WALL_TRIGGER_AUTH = 'auth-failure';
const USAGE_WALL_PATTERNS: ReadonlySet<string> = new Set([
  'codex_usage_limit', 'codex_credits_exhausted', 'codex_rate_limit_429',
  'claude_usage_limit', 'claude_rate_limit_error', 'claude_credit_balance',
  'claude_oauth_expired',
  'devin_acu_exhausted', 'devin_usage_limit', 'devin_weekly_quota',
]);
const AUTH_WALL_PATTERNS: ReadonlySet<string> = new Set([
  'codex_auth_failure', 'devin_auth_failure',
  'claude_auth_401', 'claude_not_logged_in', 'claude_auth_error',
]);
const wallTrigger = (r: Row, pattern: string): string | null => {
  const authFailures = r['auth_failures'];
  if (typeof authFailures === 'number' && Number.isFinite(authFailures) && authFailures >= 0) {
    return WALL_TRIGGER_AUTH;
  }
  if (AUTH_WALL_PATTERNS.has(pattern)) return WALL_TRIGGER_AUTH;
  if (USAGE_WALL_PATTERNS.has(pattern)) return WALL_TRIGGER_USAGE;
  return null;
};

/**
 * The slot-throttle detector's receipt event name and closed class
 * vocabulary, mirrored from the producer (contrib/mac/dispatchd.py):
 * the per-tick `ratelimited()` scan matches a launched job's recent
 * error-log tail against `CLS` — credits_exhausted, usage_limit,
 * model_capacity, rate_limit, in the producer's own order — and the
 * first unmarked match appends a `pool` row carrying the class under
 * `kind` plus the host `mem_free_pct`/`swap_gb` readings. The router
 * keeps its own copy of the vocabulary so a producer-side rename can
 * never leak an unbounded label into router.outcome.v1; the same four
 * classes are the finish row's `pool_error` values and the friction
 * ledger's quota-error set. `mem_free_pct` is a percentage and joins
 * only inside [0, 100]; `swap_gb` joins only as a non-negative
 * figure — both through the same bounded-number rule the other
 * measured fields use.
 */
const POOL_EVENT = 'pool';
const POOL_KINDS: ReadonlySet<string> = new Set([
  'credits_exhausted', 'usage_limit', 'model_capacity', 'rate_limit',
]);
/**
 * The dispatch launch receipt's event name — dispatchd's
 * `metric({"event":"launch", job, repo, lane, tier, model,
 * mem_free_pct, swap_gb, batch_size})` row, appended only after the
 * launcher spawn succeeds. The node session pool's `fleet.session-pool.v1`
 * dialect writes `launch` events of its own under the same name; those
 * rows carry no host readings, so the vitals pair joins null there —
 * unknown, never a guessed posture.
 */
const LAUNCH_EVENT = 'launch';
/** A recorded free-memory percentage joins only inside its physical range. */
const memFreePct = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n <= 100 ? n : null;
};

/**
 * The launch-retry receipt's event name and closed vocabularies,
 * mirrored from the producer (contrib/mac/dispatchd.py's
 * launch_failed(), backed by launch_precheck.launch_failure's
 * receipt): every classified launch death appends a `launch_failed`
 * row carrying the fixed `reason` label, the retryability `class`,
 * the cumulative `attempt` count, the `max_attempts` budget, the
 * `action` (`retry` requeues the line under backoff, `give_up`
 * drops it) and `retry_at`; the no-line give_up shape writes
 * reason/action/attempt only. The fold keeps its own copies of the
 * vocabularies so a producer-side rename can never leak an
 * unbounded label into router.outcome.v1: `reason` joins in the
 * same bounded identifier-label shape failure_class uses (the
 * producer's labels are fixed today, but the fold records whatever
 * bounded label a producer wrote rather than second-guessing it —
 * and a row without one is not a recognized receipt), `class` and
 * `action` only inside their closed two-value sets, and `attempt`
 * only as a positive safe integer — the receipt's 1-based count
 * under the job+prompt key (`max_attempts`/`retry_at` are producer
 * bookkeeping and never join).
 */
const LAUNCH_FAIL_EVENT = 'launch_failed';
const LAUNCH_FAIL_CLASSES: ReadonlySet<string> = new Set(['retryable', 'permanent']);
const LAUNCH_FAIL_ACTIONS: ReadonlySet<string> = new Set(['retry', 'give_up']);
const launchFailAttempt = (v: unknown): number | null =>
  Number.isSafeInteger(v) && (v as number) >= 1 ? v as number : null;

/**
 * The claude-recovery spawn receipt's event name — dispatchd's
 * `metric(dict(event='claude_recovery', parent_job=…, job=child, …))`
 * row. The row's `job` field names the spawned `-CR1` child and
 * `parent_job` the job it retries; `reason` is the producer's
 * recorded spawn cause (`claude_exit_1_empty_repeated` today),
 * joined only in the bounded identifier-label shape so a producer
 * vocabulary addition degrades to bounded evidence, never a guessed
 * family. `line`, `source`, `done` and `evidence` are spawn payload
 * and measurement detail the outcome fold never reads.
 */
const CLAUDE_RECOVERY_EVENT = 'claude_recovery';
/** Bounded job-id shape for the recovery link fields — the same alphabet defer_repeat_of/noop_repeat_of accept. */
const RECOVERY_JOB_ID = DEFER_REPEAT_OF;

// Revert evidence uses the same field vocabulary the fleet ledger readers
// already honor: event names (event/type/kind), terminal state fields
// (phase/state/outcome/status/result/conclusion) and the reverted_at /
// revertedAt stamps (ask status stream and outcome metrics dialects).
const REVERT_NAMES: ReadonlySet<string> = new Set(['revert', 'reverted']);
/**
 * jobs.jsonl terminal-phase dialect: phase|state|outcome|status plus the
 * producer aliases result|conclusion — the same field set and order the
 * fleet's shared ledgerPhase accessor and sibling outcome readers accept.
 * Merge and revert resolution share it.
 */
const PHASE_KEYS = ['phase', 'state', 'outcome', 'status', 'result', 'conclusion'] as const;
const hasRevertName = (r: Row, keys: readonly string[]): boolean =>
  keys.some(k => {
    const v = r[k];
    return typeof v === 'string' && REVERT_NAMES.has(v.trim().toLowerCase());
  });
const hasRevertStamp = (r: Row): boolean =>
  ['reverted_at', 'revertedAt'].some(k => {
    const v = r[k];
    return typeof v === 'string' && v.trim() !== '' && Number.isFinite(Date.parse(v));
  });

/**
 * Event names that carry a terminal merge verdict when no phase field
 * resolves — the job-outcomes convention ('merged'/'closed'). A resolved
 * phase always stays authoritative over the event name, and every other
 * event or phase spelling resolves nothing: unknown stays unknown.
 */
const OUTCOME_EVENT_STATES: Readonly<Record<string, string>> = { merged: 'MERGED', closed: 'CLOSED' };

/** Uppercased terminal phase for merge resolution; the event name only when no phase field resolves. */
const mergePhase = (r: Row): string => {
  const phase = (str(r, ...PHASE_KEYS) ?? '').toUpperCase();
  if (phase !== '') return phase;
  return OUTCOME_EVENT_STATES[(str(r, 'event', 'type', 'kind') ?? '').toLowerCase()] ?? '';
};

/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

/** `owner/repo#n` (lowercase repo) for a pull URL; null when the URL is not that shape. */
function pullRequestKey(url: string): string | null {
  const m = GITHUB_PULL_URL.exec(url);
  return m ? `${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}#${m[3]}` : null;
}

function addTimingPrKeys(keys: Set<string>, row: Row): void {
  for (const url of [row.url, row.pr_url, row.prUrl, row.pr, row.html_url]) {
    const key = typeof url === 'string' ? pullRequestKey(url.trim()) : null;
    if (key !== null) keys.add(key);
  }
}

/** Landing ids are `${repo}#${prNumber}@${mergeSha12}` (fleet/host-merge.ts landingId()). */
const LANDING_PR = /^([^#@\s]+)#([1-9]\d*)@/;

/**
 * The evidence-row fields the authority revert join reads — a structural
 * subset of the authority ledger's LedgerEvidenceRow, declared locally so
 * callers and tests never import the Tier-1 ledger module for a read-only
 * join. LedgerEvidenceRow rows are assignable as given.
 */
export interface RouterOutcomeEvidenceRow {
  kind: string;
  at?: string;
  landingId: string | null;
  revertsLandingId?: string | null;
}

/**
 * prKey-form (`owner/repo#n`, lowercase repo) identities of merged PRs the
 * authority ledger records as reverted: a `revert:landed` evidence row whose
 * `revertsLandingId` resolves to a `merge:landed` row's landing id. The rows
 * are the chain-verified index — a broken chain still contributes only
 * hash-verified prefix entries. Unparseable landing ids, reverts targeting
 * non-merge landings and merge rows reclassified as reverts contribute
 * nothing: unknown stays unknown.
 */
export function authorityRevertedPrKeys(evidence: readonly RouterOutcomeEvidenceRow[]): Set<string> {
  const merges = new Map<string, string>();
  for (const row of evidence) {
    if (row.kind !== 'merge:landed' || row.landingId === null) continue;
    const m = LANDING_PR.exec(row.landingId);
    if (m) merges.set(row.landingId, `${m[1]!.toLowerCase()}#${m[2]}`);
  }
  const keys = new Set<string>();
  for (const row of evidence) {
    if (row.kind !== 'revert:landed') continue;
    const target = row.revertsLandingId;
    if (target == null) continue;
    const key = merges.get(target);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

export interface RouterOutcomeFold {
  outcomes: RouterOutcome[];
  /** Non-blank lines that were not a JSON object. Skipped, never attached. */
  malformed_rows: number;
  /** Rows with no job identity that could not be attached. */
  unattached_rows: number;
  /** PR URLs claimed by more than one job; URL-only rows for them are not attached to any job. */
  ambiguous_urls: number;
  /**
   * Rows keyed by an RQ-BATCH-* session id — batch-session infrastructure
   * evidence (launch, finish, session-aggregate usage). They never form
   * outcomes and never claim PR URLs; member jobs fold through their own
   * batch_claim/task_outcome/publish/verdict rows instead.
   */
  session_rows: number;
}

export interface RouterOutcomeFoldOptions {
  /** Require dated jobs-ledger merge, close and revert verdicts at or before this time. */
  verdictAsOfMs?: number;
  /** Inclusive lower bound on dated jobs-ledger verdicts for a job. */
  verdictSinceMsFor?: (job: string) => number | undefined;
  /** Resolve the advisory pass^k score for a (lane, model) pair; absent or null stays null. */
  passkFor?: (lane: string, model: string) => number | null;
  /**
   * Resolve the market-recorded work_class for a job id; consulted only
   * when no jobs.jsonl row carried one. Absent or null/empty stays null.
   */
  workClassFor?: (jobId: string) => string | null;
  /**
   * `owner/repo#n` (lowercase repo) identities of merged PRs recorded as
   * reverted — e.g. `authorityRevertedPrKeys` over the authority ledger's
   * verified evidence index. A standing merge whose unambiguous PR
   * identity matches one of these keys is marked `reverted: true`.
   * Absent means no side-ledger revert join.
   */
  revertedPrKeys?: ReadonlySet<string>;
  /**
   * `owner/repo#n` (lowercase repo) → recorded merge-queue evidence, e.g.
   * `foldMergeEvents` over metrics/merge-events.jsonl. The fold joins each
   * outcome's standing PR claim to its summary as `merge_queue`; a job with
   * no unambiguous claim or no recorded events keeps null. The joined
   * check record also resolves `ci_first_pass` fill-only — any recorded
   * check failure reads false, a `checks_passed` boundary reads true in
   * an uncut ledger with no recorded failure, and anything else stays null.
   * Absent evidence leaves merge_queue null and preserves the jobs-row verdict.
   */
  mergeEvents?: ReadonlyMap<string, MergeQueueEvidence>;
  /** A cut merge-events tail cannot establish the absence of earlier check failures. */
  mergeEventsTruncated?: boolean;
  /**
   * `owner/repo#n` (lowercase repo) → the PR's newest recorded cross-model
   * review verdict, e.g. `foldCrossReviews` over
   * <ashlr>/fleet/cross-review.jsonl. The fold joins each outcome's
   * standing PR claim (shared with `mergeEvents`) to its summary as
   * `cross_review`; a job with no unambiguous claim or no recorded review
   * keeps null. Absent means no cross-review join — every cross_review
   * stays null.
   */
  crossReviews?: ReadonlyMap<string, CrossReviewEvidence>;
  /**
   * `owner/repo#n` (lowercase repo) → the PR's newest recorded Devin
   * review-gate observation, e.g. a `foldReviewSignals`-style fold over
   * <ashlr>/devin/review-signals.jsonl. The fold joins each outcome's
   * standing PR claim (shared with `mergeEvents`/`crossReviews`) to its
   * summary as `review_load`; a job with no unambiguous claim or no
   * recorded observation keeps null. Absent means no review-signal join —
   * every review_load stays null.
   */
  reviewLoads?: ReadonlyMap<string, ReviewLoadEvidence>;
  /**
   * `owner/repo#n` (lowercase repo) → the PR's standing red-master
   * incident evidence, e.g. `foldRedMasterEvents` over
   * <runs>/metrics/red-master.jsonl. The fold joins each outcome's
   * standing PR claim (shared with `mergeEvents`/`crossReviews`/
   * `reviewLoads`) to its summary as `red_master`; a job with no
   * unambiguous claim or no recorded incident keeps null. Absent
   * means no red-master join — every red_master stays null.
   */
  redMaster?: ReadonlyMap<string, RedMasterEvidence>;
}

/** Folds JSONL text into one outcome per job. Explicit fields only; nothing inferred. */
export function foldRouterOutcomes(text: string, opts: RouterOutcomeFoldOptions = {}): RouterOutcomeFold {
  return foldRouterOutcomesWithCiCoverage(text, opts, new Set());
}

function foldRouterOutcomesWithCiCoverage(
  text: string, opts: RouterOutcomeFoldOptions, ambiguousCiJobs: Set<string>,
  mergeEventCoverage?: MergeEventCoverage,
  rewardJournal?: RewardJournalEvidence,
  throughMs = Infinity,
  spendCosts?: ReadonlyMap<string, number>,
  reviewReceipts?: ReadonlyMap<string, readonly CrossReviewReceipt[]>,
  reviewLoadReceipts?: ReadonlyMap<string, readonly ReviewSignalReceipt[]>,
): RouterOutcomeFold {
  const rewards = rewardJournal?.rewards;
  const rows: Row[] = [];
  let malformed = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) {
      malformed++;
      continue;
    }
    if ((ledgerEventTs(row, null) ?? -Infinity) <= throughMs) rows.push(row);
  }
  // fleet.session-pool.v1 and phm-node-runner.v1 rows resolve their job
  // identity differently: `job` is the per-attempt id and `jobId` the
  // logical queue id, so the attempt id must never key an outcome (see
  // SESSION_POOL_SCHEMA and NODE_RUNNER_SCHEMA).
  const jobId = (r: Row) => r['schema'] === SESSION_POOL_SCHEMA || r['schema'] === NODE_RUNNER_SCHEMA
    ? str(r, 'jobId')
    : str(r, 'job', 'job_id', 'jobId', 'id');
  const prUrlKeys = ['url', 'pr_url', 'prUrl', 'pr'] as const;
  const prUrl = (r: Row) => str(r, ...prUrlKeys);
  const claimKey = (url: string) => {
    const prKey = pullRequestKey(url);
    return prKey === null ? `url:${url}` : `pr:${prKey}`;
  };

  // A PR resolves to a job only when exactly one job claims its identity,
  // including across URL spellings. Other URLs still match literally. Batch
  // session rows are infrastructure: they never claim URLs themselves.
  const claims = new Map<string, Set<string>>();
  const soleClaimByJob = new Map<string, string | null>();
  const conflictingUrls = new Set<Row>();
  for (const r of rows) {
    const keys = new Set<string>();
    for (const field of prUrlKeys) {
      const url = str(r, field);
      if (url !== null) keys.add(claimKey(url));
    }
    if (keys.size > 1) conflictingUrls.add(r);
    const j = jobId(r);
    if (!j || j.startsWith(BATCH_SESSION_PREFIX)) continue;
    for (const key of keys) {
      const jobs = claims.get(key) ?? new Set<string>();
      jobs.add(j);
      claims.set(key, jobs);
      const prior = soleClaimByJob.get(j);
      if (prior === undefined) soleClaimByJob.set(j, key);
      else if (prior !== key) soleClaimByJob.set(j, null);
    }
  }
  const ambiguous = new Set([...claims].filter(([, jobs]) => jobs.size > 1).map(([u]) => u));
  const claimToJob = new Map([...claims].filter(([key]) => !ambiguous.has(key))
    .map(([key, jobs]) => [key, [...jobs][0]!] as const));

  const claimantFor = (r: Row, url = prUrl(r)) =>
    url === null || conflictingUrls.has(r) ? undefined : claimToJob.get(claimKey(url));
  const attributedJobId = (r: Row) => jobId(r) ?? claimantFor(r);

  // Queue-admission evidence, derived once per job from the same boundary
  // stamps job-latency's queue_wait phase pairs: arrival rows (enqueue/
  // enqueued/queued) start the wait, dispatch rows (claim/batch_claim/
  // launch) end it. queue_wait_s is the earliest dispatch minus the latest
  // arrival at or before it — a requeue's later arrivals never move the
  // first-dispatch wait, and a job with no recorded arrival before its
  // first dispatch stays absent here so its outcome keeps null.
  const attemptBoundaries = new Map<string, (number | null)[]>();
  const queueMarks = new Map<string, { arrivals: number[]; dispatches: number[] }>();
  for (const r of rows) {
    const j = attributedJobId(r);
    if (!j || j.startsWith(BATCH_SESSION_PREFIX)) continue;
    const event = str(r, ...EVENT_NAME_KEYS);
    if (event === null) continue;
    const name = event.toLowerCase();
    const arrival = QUEUE_ARRIVAL_EVENTS.has(name);
    if (!arrival && !QUEUE_DISPATCH_EVENTS.has(name)) continue;
    const at = ledgerEventTs(r, null);
    if (name === 'batch_claim' || name === 'launch') {
      if (at === null) ambiguousCiJobs.add(j);
      const boundaries = attemptBoundaries.get(j) ?? [];
      boundaries.push(at);
      attemptBoundaries.set(j, boundaries);
    }
    if (at === null) continue;
    const marks = queueMarks.get(j) ?? { arrivals: [], dispatches: [] };
    (arrival ? marks.arrivals : marks.dispatches).push(at);
    queueMarks.set(j, marks);
  }
  const queueWaitS = new Map<string, number>();
  for (const [j, marks] of queueMarks) {
    if (marks.arrivals.length === 0 || marks.dispatches.length === 0) continue;
    const firstDispatch = Math.min(...marks.dispatches);
    let admission = Number.NEGATIVE_INFINITY;
    for (const a of marks.arrivals) if (a <= firstDispatch && a > admission) admission = a;
    if (admission === Number.NEGATIVE_INFINITY) continue;
    const waitMs = firstDispatch - admission;
    if (waitMs >= 0) queueWaitS.set(j, waitMs / 1000);
  }

  const crossesAttemptBoundary = (job: string, start: number, end: number) =>
    attemptBoundaries.get(job)?.some(at => at === null || (start <= at && at <= end)) === true;

  // Receipt and update stamps can date legacy rows, but the event-time
  // aliases must agree when more than one records the boundary.
  const hasConflictingEventTime = (row: Row, at: number): boolean =>
    ['ts', 'timestamp', 'at', 'time'].some((key) => {
      const stamp = parseLedgerTs(row[key]);
      return stamp !== null && stamp !== at;
    });

  // CI-boundary evidence, derived once per job from the same ci_start/
  // ci_complete event pair the reward feed's ciWallMs and job-latency's
  // ci phase read: exactly one of each boundary yields the recorded CI
  // wall seconds, identical repeated stamps dedupe so a replayed append
  // cannot fake ambiguity, and a missing, reversed or repeated boundary
  // set leaves the job absent so its outcome keeps null.
  const ciMarks = new Map<string, { starts: Set<number>; completes: Set<number>; prKeys: Set<string> }>();
  for (const r of rows) {
    const j = attributedJobId(r);
    if (!j || j.startsWith(BATCH_SESSION_PREFIX)) continue;
    const event = str(r, ...EVENT_NAME_KEYS);
    if (event === null) continue;
    const name = event.toLowerCase();
    if (name !== 'ci_start' && name !== 'ci_complete') continue;
    const at = ledgerEventTs(r, null);
    if (at === null || hasConflictingEventTime(r, at)) {
      ambiguousCiJobs.add(j);
      continue;
    }
    const marks = ciMarks.get(j) ?? { starts: new Set<number>(), completes: new Set<number>(), prKeys: new Set<string>() };
    (name === 'ci_start' ? marks.starts : marks.completes).add(at);
    addTimingPrKeys(marks.prKeys, r);
    ciMarks.set(j, marks);
  }
  const ciWallS = new Map<string, number>();
  for (const [j, marks] of ciMarks) {
    if (marks.prKeys.size > 1 || marks.starts.size > 1 || marks.completes.size > 1) ambiguousCiJobs.add(j);
    if (ambiguousCiJobs.has(j) || marks.starts.size !== 1 || marks.completes.size !== 1) continue;
    const start = [...marks.starts][0]!;
    const complete = [...marks.completes][0]!;
    if (complete < start || crossesAttemptBoundary(j, start, complete)) {
      ambiguousCiJobs.add(j);
      continue;
    }
    ciWallS.set(j, (complete - start) / 1000);
  }

  // Publish-station evidence, derived once per job from the same
  // finish -> publish boundary pair job-latency's publish_wait phase
  // and visit-sync's publish station read: exactly one finish stamp
  // and one publish stamp across the retained rows yields the recorded
  // publish wait — identical repeated stamps dedupe so a replayed
  // append cannot fake ambiguity, and a retried attempt's second
  // finish, a republish's second publish or an ambiguous boundary
  // leaves the job absent so its outcome keeps null. Terminal lifecycle
  // phases stay authoritative over the event name: the outcomes reconciler copies
  // the publish row and only swaps the outcome, so its
  // {event:'publish', outcome:'MERGED'} row is merge evidence stamped
  // at verdict time, never a second publish — while a PUBLISHED phase
  // on any row is the publish claim itself, event name or not.
  const publishMarks = new Map<string, { finishes: Set<number>; publishes: Set<number>; prKeys: Set<string> }>();
  const ambiguousPublishJobs = new Set<string>();
  for (const r of rows) {
    const j = attributedJobId(r);
    if (!j || j.startsWith(BATCH_SESSION_PREFIX)) continue;
    const event = str(r, ...EVENT_NAME_KEYS)?.toLowerCase() ?? null;
    const phase = mergePhase(r);
    const terminal = phase === 'MERGED' || phase === 'CLOSED';
    const finish = event === 'finish' && !terminal && phase !== 'PUBLISHED';
    const publish = phase === 'PUBLISHED' || ((event === 'publish' || event === 'published') && !terminal);
    if (!finish && !publish) continue;
    const at = ledgerEventTs(r, null);
    if (at === null || hasConflictingEventTime(r, at)) {
      ambiguousPublishJobs.add(j);
      continue;
    }
    const marks = publishMarks.get(j) ?? { finishes: new Set<number>(), publishes: new Set<number>(), prKeys: new Set<string>() };
    (finish ? marks.finishes : marks.publishes).add(at);
    addTimingPrKeys(marks.prKeys, r);
    publishMarks.set(j, marks);
  }
  const publishWaitS = new Map<string, number>();
  for (const [j, marks] of publishMarks) {
    if (ambiguousPublishJobs.has(j) || marks.finishes.size !== 1 || marks.publishes.size !== 1 || marks.prKeys.size > 1) continue;
    const finish = [...marks.finishes][0]!;
    const publish = [...marks.publishes][0]!;
    if (publish >= finish && !crossesAttemptBoundary(j, finish, publish)) {
      publishWaitS.set(j, (publish - finish) / 1000);
    }
  }

  // Batch-session member counts: the RQ-BATCH-* wrapper's own launch and
  // finish rows carry `batch_size` (the claimed/reaped member count)
  // while member rows never do, so the size joins through the shared
  // session id — the newest retained session row carrying a valid
  // count wins, like the other session scalars. Member outcomes
  // resolve it post-fold from their standing `batch` receipt.
  const batchSizes = new Map<string, number>();
  for (const r of rows) {
    const j = jobId(r);
    if (j === null || !j.startsWith(BATCH_SESSION_PREFIX)) continue;
    const v = r['batch_size'];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1) batchSizes.set(j, v);
  }

  const jobPrKeys = new Map<string, string>();
  // A terminal verdict binds side-ledger evidence to its own PR. Missing
  // legacy URLs can only use a sole claim, and explicit invalid URLs
  // withhold the join entirely.
  const verdictPrKeys = new Map<string, string | null>();

  const outcomes = new Map<string, RouterOutcome>();
  const unlaunchedLanes = new Map<string, string>();
  const mergedAt = new Map<string, number>();
  // Synthesized job_terminated rows are kill evidence, not lifecycle:
  // the row pass records each kill's stamp per job and resolves nothing,
  // and the post-pass below closes only the attempts no verdict source
  // resolved — the same rule every learnFleetOutcomes caller applies.
  const terminationKills = new Map<string, number[]>();
  const revertVerdicts: { job: string; pr: string | null; reverted: boolean }[] = [];
  const ciVerdicts: { job: string; pr: string | null; passed: boolean }[] = [];
  let unattached = 0;
  let sessionRows = 0;
  // claude_recovery spawn links awaiting their parent side: parent job
  // id -> spawned child job id, newest recognized row per parent.
  const recoverySpawns = new Map<string, string>();
  for (const r of rows) {
    const u = prUrl(r);
    const claimant = claimantFor(r, u);
    const j = jobId(r) ?? claimant;
    if (!j) { unattached++; continue; }
    if (j.startsWith(BATCH_SESSION_PREFIX)) { sessionRows++; continue; }
    const rowPrKey = u !== null && claimant === j ? pullRequestKey(u) : null;
    if (rowPrKey !== null) jobPrKeys.set(j, rowPrKey);
    const o: RouterOutcome = outcomes.get(j) ?? {
      schema: 'router.outcome.v1', job_id: j, lane: null, model: null, tier: null, work_class: null,
      repo: null, area: null, batch: null, batch_size: null,
      lane_hint: null, lane_override: null, claimed: false,
      sublane: null, ab: null, arm: null,
      merged: null, reverted: null, ci_first_pass: null, cost_usd: null, pool_pct_used: null, wall_s: null,
      tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
      tokens_cache_read: null, tokens_cache_write: null,
      usage_source: null, usage_missing: null,
      ttm_s: null, queue_wait_s: queueWaitS.get(j) ?? null, ci_wall_s: ciWallS.get(j) ?? null,
      publish_wait_s: publishWaitS.get(j) ?? null,
      empty: null, diff_files: null, diff_lines: null,
      exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
      dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
      task_outcome: null, lane_hint_blocked_by: null,
      skipped: null, skip_reason: null, skip_code: null,
      deferred: null, defer_reason: null, defer_repeat_of: null,
      noop: null, noop_reason: null, noop_repeat_of: null,
      market_lane: null, market_preferred: null, market_override: null, market_reasons: null,
      market_rejected: null, market_view: null,
      queue_reroute_from: null, queue_reroute_to: null, queue_reroute_reasons: null,
      queue_reroute_deadline_at: null,
      handoff_trigger: null, handoff_lane: null, handoff_target: null,
      provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
      pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
      launch_mem_free_pct: null, launch_swap_gb: null,
      launch_fail_reason: null, launch_fail_class: null,
      launch_fail_action: null, launch_fail_attempt: null,
      node_outcome: null, node_id: null, node_pack: null,
      session_pool_outcome: null, session_pool_id: null,
      recovery_parent: null, recovery_reason: null,
      spawned_recovery: null, spawned_recovery_child: null,
      merge_queue: null, cross_review: null, review_load: null, red_master: null,
      launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
      modeled_cost_usd: null,
      task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
      publish_class: null, publish_inferred: null,
      passk: null,
    };
    // `arm` doubles as a lane alias in this dialect — the lane read tries
    // lane|pool|arm — except on rows carrying the experiment `ab=` tag:
    // dispatchd's metric() stamps the router-queue line's ab=/arm=
    // attributes as a pair, so there `arm` is the experiment-arm label
    // and never the lane stand-in (the same reading the improve
    // backlog's stamp-label fold applies). The tag decides per row.
    const abTag = jobTag(r, 'ab');
    const lane = abTag === null ? str(r, 'lane', 'pool', 'arm') : str(r, 'lane', 'pool');
    if (lane !== null) {
      if (r['launched'] === false) unlaunchedLanes.set(j, lane);
      else o.lane = lane;
    }
    o.model = str(r, 'model') ?? o.model;
    o.tier = str(r, 'tier') ?? o.tier;
    o.work_class = recordedWorkClass(str(r, 'work_class')) ?? o.work_class;
    o.repo = repoLabel(r) ?? o.repo;
    // The claim's recorded attempt identity joins like the other
    // newest-recognized scalars: claim and empty-gate skipped_empty
    // rows carry the launch_precheck digests, every other event leaves
    // the standing record, and a malformed value is skipped rather
    // than recorded raw.
    o.task_hash = hexField(r, 'task_hash', HEX_DIGEST) ?? o.task_hash;
    o.prompt_hash = hexField(r, 'prompt_hash', HEX_DIGEST) ?? o.prompt_hash;
    o.base_sha = hexField(r, 'base_sha', GIT_OBJECT_ID) ?? o.base_sha;
    o.rebase_hash = hexField(r, 'rebase_hash', HEX_DIGEST) ?? o.rebase_hash;
    o.sublane = jobTag(r, 'sublane') ?? o.sublane;
    o.ab = abTag ?? o.ab;
    // `arm` joins as the experiment-arm label on rows that record an
    // explicit lane or pool — where it cannot have served as the lane
    // stand-in — and on rows carrying the `ab=` experiment tag, where
    // the stamped pair makes it the arm label by definition. On rows
    // where `arm` was the lane fallback with no experiment tag the
    // label stays untouched; `o.lane` already carries it.
    if (str(r, 'lane') !== null || str(r, 'pool') !== null || abTag !== null) {
      o.arm = jobTag(r, 'arm') ?? o.arm;
    }
    // The claim rows are the job's routing decisions: the newest one
    // stands, so a later claim that ran on its hint clears an earlier
    // override, and every non-claim row leaves the pair alone. A
    // malformed reason or hint is skipped — the pair cannot be named
    // honestly — while an override reason without a recorded hint still
    // joins with lane_hint null, the same tolerance the unfed claims
    // fold applies.
    const claimEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    if (claimEvent !== undefined && CLAIM_EVENTS.has(claimEvent)) {
      // The claim receipt itself is dispatch evidence independent of the
      // override pair below: every claim/batch_claim row claims the job,
      // on-hint or overridden alike, and the flag never clears.
      o.claimed = true;
      const reason = str(r, 'lane_override');
      if (reason === null) {
        o.lane_hint = null;
        o.lane_override = null;
      } else if (LANE_OVERRIDE_CODE.test(reason)) {
        const hint = str(r, 'lane_hint');
        if (hint === null || LANE_OVERRIDE_HINT.test(hint)) {
          o.lane_override = reason;
          o.lane_hint = hint;
        }
      }
      // The batch claim's recorded source-area label competes on the
      // same newest-claim-stands rule: `batch_claim` rows carry the
      // shared batch's area_of label for every member while solo
      // `claim` rows record none, so the standing claim's usable label
      // wins and a later solo claim clears it. The value validates
      // through the telemetry channel's own area-label shape — a
      // malformed or absent label drops to null, never recorded raw —
      // and rows of every other event leave it alone.
      o.area = prAreaLabel(r['area']);
    }
    const verdictSince = opts.verdictSinceMsFor?.(j);
    const state = mergePhase(r);
    const merged = state === 'MERGED' ? true : state === 'CLOSED' ? false : typeof r['merged'] === 'boolean' ? r['merged'] : null;
    if (merged !== null) {
      const verdictAt = ledgerEventTs(r, merged ? 'MERGED' : 'CLOSED');
      const ts = verdictAt ?? Number.NEGATIVE_INFINITY;
      if (ts <= throughMs
        && (verdictSince === undefined || (verdictAt !== null && verdictAt >= verdictSince))
        && (opts.verdictAsOfMs === undefined || (verdictAt !== null && verdictAt <= opts.verdictAsOfMs))
        && ts >= (mergedAt.get(j) ?? Number.NEGATIVE_INFINITY)) {
        o.merged = merged;
        mergedAt.set(j, ts);
        if (u === null) verdictPrKeys.delete(j);
        else verdictPrKeys.set(j, rowPrKey);
        // ttm_s is merge evidence: only the row that stands as the merge
        // verdict supplies it, so a close clears it and a non-merge row's
        // figure is never attached (the sibling fleet readers gate the same
        // way). The newest winning row replaces it wholesale.
        o.ttm_s = merged === true ? num(r['ttm_s']) ?? num(r['ttmS']) : null;
      }
    }
    // A synthesized job_terminated row never resolves a verdict here —
    // its state is the kill's TIMEOUT/FAILED word, not a merge phase —
    // so the row pass only records the kill's stamp for the post-pass.
    // Rows already bounded to throughMs by the parse filter above, so
    // every recorded stamp orders inside the window; an unparseable
    // stamp records nothing and the kill stays invisible, never guessed.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === TERMINATION_ROW_EVENT) {
      const killAt = ledgerEventTs(r, null);
      if (killAt !== null) {
        const kills = terminationKills.get(j) ?? [];
        kills.push(killAt);
        terminationKills.set(j, kills);
      }
    }
    const revertEvidence = r['reverted'] === true || hasRevertStamp(r) || hasRevertName(r, EVENT_NAME_KEYS) || hasRevertName(r, PHASE_KEYS);
    if ((revertEvidence || r['reverted'] === false) && (u === null || rowPrKey !== null)) {
      const revertAt = parseLedgerTs(r['reverted_at']) ?? parseLedgerTs(r['revertedAt']) ?? ledgerEventTs(r, null);
      if ((revertAt ?? -Infinity) <= throughMs
        && (verdictSince === undefined || (revertAt !== null && revertAt >= verdictSince))
        && (opts.verdictAsOfMs === undefined || (revertAt !== null && revertAt <= opts.verdictAsOfMs))) {
        revertVerdicts.push({ job: j, pr: rowPrKey, reverted: revertEvidence });
      }
    }
    const ciFirstPass = r['ci_first_pass'];
    if (typeof ciFirstPass === 'boolean' && (u === null || rowPrKey !== null)) {
      ciVerdicts.push({ job: j, pr: rowPrKey, passed: ciFirstPass });
    }
    o.cost_usd = num(r['cost_usd']) ?? num(r['usd']) ?? num(r['cost']) ?? o.cost_usd;
    o.wall_s = num(r['wall_s']) ?? o.wall_s;
    o.tokens_total = num(r['tokens_total']) ?? num(r['tokensTotal']) ?? o.tokens_total;
    o.acus = num(r['acus']) ?? num(r['acus_consumed']) ?? num(r['acusConsumed']) ?? o.acus;
    o.tokens_in = num(r['tokens_in']) ?? num(r['tokensIn']) ?? o.tokens_in;
    o.tokens_out = num(r['tokens_out']) ?? num(r['tokensOut']) ?? o.tokens_out;
    o.tokens_cache_read = num(r['tokens_cache_read']) ?? num(r['tokensCacheRead']) ?? o.tokens_cache_read;
    o.tokens_cache_write = num(r['tokens_cache_write']) ?? num(r['tokensCacheWrite']) ?? o.tokens_cache_write;
    o.usage_source = usageLabel(r, 'usage_source', 'usageSource') ?? o.usage_source;
    o.usage_missing = usageLabel(r, 'usage_missing', 'usageMissing') ?? o.usage_missing;
    if (typeof r['empty'] === 'boolean') o.empty = r['empty'];
    o.diff_files = num(r['diff_files']) ?? num(r['diffFiles']) ?? o.diff_files;
    o.diff_lines = num(r['diff_lines']) ?? num(r['diffLines']) ?? o.diff_lines;
    o.exit_code = exitStatus(r['exit_code']) ?? exitStatus(r['exitCode']) ?? o.exit_code;
    o.failure_class = failureClass(r) ?? o.failure_class;
    o.empty_class = emptyClass(r) ?? o.empty_class;
    o.task_outcome = taskOutcome(r) ?? o.task_outcome;
    // The same claim rows carry the hinted lane's recorded blocking
    // codes — the third field of the dispatch override record. The
    // newest claim stands under the same rule the override pair
    // follows: a later claim that ran on its hint clears the codes, a
    // malformed reason or hint skips the row entirely, and every
    // non-claim row leaves them alone.
    const blockedEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    if (blockedEvent !== undefined && LANE_BLOCKED_CLAIM_EVENTS.has(blockedEvent)) {
      const blockedReason = str(r, 'lane_override');
      if (blockedReason === null) {
        o.lane_hint_blocked_by = null;
      } else if (LANE_BLOCKED_CODE.test(blockedReason)) {
        const blockedHint = str(r, 'lane_hint');
        if (blockedHint === null || LANE_BLOCKED_HINT.test(blockedHint)) {
          o.lane_hint_blocked_by = laneHintBlockedBy(r);
        }
      }
    }
    // The batch session the job's work ran inside joins from the
    // receipts that record it, newest-explicit-wins like the claim
    // override pair: `batch_claim` and `task_outcome` rows carry the
    // shared RQ-BATCH-* session id in `batch` (the member's claim and
    // end-of-session receipts — the outcome row preserves membership
    // when the claim aged out of the tail window), a `finish` row's
    // `bundle` is the publish-time `.bundled-in` handoff link — the
    // batch id for a member handed to its own publish, an explicit
    // null for every other finish — and a solo `claim` records none,
    // so a later solo dispatch clears an earlier membership. Every
    // other event leaves the field alone, and the value validates
    // through the bounded RQ-BATCH-*-prefixed shape: a malformed id
    // is skipped, never recorded raw.
    const batchEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    if (batchEvent === 'batch_claim' || batchEvent === 'task_outcome') {
      const bid = batchSessionId(r, 'batch');
      if (bid !== null) o.batch = bid;
    } else if (batchEvent === 'claim') {
      o.batch = null;
    } else if (batchEvent === 'finish' && r['bundle'] !== undefined) {
      if (r['bundle'] === null) o.batch = null;
      else {
        const bid = batchSessionId(r, 'bundle');
        if (bid !== null) o.batch = bid;
      }
    }
    // The skip-gate's launch-decline receipts compete with the dispatch
    // rows on row order like the claim override pair: a
    // skipped_empty/precheck_skip row (applied !== false — a dry run
    // records the job still launched) marks the standing decline with
    // its recorded reason/code, while a later claim/batch_claim/launch
    // row or a dry-run receipt supersedes it to false. finish/publish/
    // outcome rows belong to attempts already decided and never touch
    // the verdict; non-skip, non-dispatch rows leave it alone.
    const skipEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    if (skipEvent !== undefined && SKIP_GATE_EVENTS.has(skipEvent)) {
      if (r['applied'] !== false) {
        o.skipped = true;
        o.skip_reason = skipReason(r);
        o.skip_code = skipCode(r);
      } else if (o.skipped === true) {
        o.skipped = false;
        o.skip_reason = null;
        o.skip_code = null;
      }
    } else if (skipEvent !== undefined && QUEUE_DISPATCH_EVENTS.has(skipEvent) && o.skipped === true) {
      o.skipped = false;
      o.skip_reason = null;
      o.skip_code = null;
    }
    // The keep-queued receipts compete with the other launch-decision
    // rows on row order like the skip decline: a
    // dispatch_deferred/precheck_parked row or a recut_admission 'defer'
    // marks the standing deferral with its recorded reason/cover, a
    // recut_admission 'ready'/'skip' resolves the blocker, and a later
    // claim/batch_claim/launch dispatch or skip-gate decline — the
    // fleet's newer recorded decision about the same queued job —
    // supersedes it to false. finish/publish/outcome rows belong to
    // attempts already decided and never touch the verdict; an
    // unrecognized recut action or non-defer event leaves it alone.
    const deferEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    if (deferEvent !== undefined && DEFER_EVENTS.has(deferEvent)) {
      o.deferred = true;
      o.defer_reason = deferReason(r);
      o.defer_repeat_of = deferRepeatOf(r);
    } else if (deferEvent === RECUT_ADMISSION_EVENT) {
      const action = str(r, 'action')?.toLowerCase();
      if (action === 'defer') {
        o.deferred = true;
        o.defer_reason = deferReason(r);
        o.defer_repeat_of = deferRepeatOf(r);
      } else if ((action === 'ready' || action === 'skip') && o.deferred === true) {
        o.deferred = false;
        o.defer_reason = null;
        o.defer_repeat_of = null;
      }
    } else if (deferEvent !== undefined && o.deferred === true &&
        (QUEUE_DISPATCH_EVENTS.has(deferEvent) || SKIP_GATE_EVENTS.has(deferEvent))) {
      o.deferred = false;
      o.defer_reason = null;
      o.defer_repeat_of = null;
    }
    // The fleet's recorded terminal no-op verdict competes with the other
    // launch-decision rows on row order like the skip and keep-queued
    // verdicts: an outcome-phase row whose resolved phase sits in the
    // canonical empty family (DONE-NOOP and kin — dispatchd's
    // already-merged/terminal-target, recut-skip and repair-freshness
    // verdicts, restock's precheck retirements) marks the standing
    // verdict with its recorded reason/cover and resolves any standing
    // skip or deferral — the terminal verdict is the fleet's newest
    // recorded decision about the queued job (a null skip/defer stays
    // null: no receipt was ever recorded, so none is superseded). Every
    // newer launch-decision receipt — a claim/batch_claim/launch
    // dispatch, a skip-gate row, a keep-queued receipt or a
    // recut_admission verdict — supersedes it to false ("a no-op
    // verdict was recorded but the job was decided again after all").
    // finish/publish/outcome rows of other phases and non-decision
    // events never touch it; the newest no-op row replaces reason and
    // cover wholesale.
    if (TERMINAL_NOOP_PHASES.has(state)) {
      o.noop = true;
      o.noop_reason = noopReason(r);
      o.noop_repeat_of = deferRepeatOf(r);
      if (o.skipped === true) {
        o.skipped = false;
        o.skip_reason = null;
        o.skip_code = null;
      }
      if (o.deferred === true) {
        o.deferred = false;
        o.defer_reason = null;
        o.defer_repeat_of = null;
      }
    } else if (o.noop === true && deferEvent !== undefined &&
        (QUEUE_DISPATCH_EVENTS.has(deferEvent) || SKIP_GATE_EVENTS.has(deferEvent) ||
         DEFER_EVENTS.has(deferEvent) || deferEvent === RECUT_ADMISSION_EVENT)) {
      o.noop = false;
      o.noop_reason = null;
      o.noop_repeat_of = null;
    }
    // The session-handoff advisory is the fleet's recorded provider-wall
    // verdict for the job — evidence about an attempt, not a launch
    // decision, so it competes with nothing: the newest recognized
    // advisory row replaces the triple wholesale and every other event
    // leaves it alone. The row counts only on the exact
    // session-failover.v1 schema and event name with a trigger inside
    // the producer's closed vocabulary; lane and target join
    // independently in the bounded lane-id shape, so a malformed value
    // drops to null rather than skipping the recorded trigger, and a
    // malformed trigger skips the row entirely — never recorded raw.
    const advisory = handoffAdvisory(r);
    if (advisory !== null) {
      o.handoff_trigger = advisory.trigger;
      o.handoff_lane = advisory.lane;
      o.handoff_target = advisory.target;
    }
    // The autobackoff lane-hold receipt is the fleet's confirmed
    // provider-wall verdict for the job — the usage/quota and auth
    // backoff scanners' hold decision recorded beside the
    // session-handoff advisory. It is likewise attempt evidence, not
    // a launch decision, so it competes with nothing: the newest
    // recognized hold row replaces the triple wholesale and every
    // other event leaves it alone. The row counts only on the
    // autobackoff_hold event name with a bounded pattern id — the
    // payload field every producer hold row carries; the trigger
    // derives from the producer's mirrored pattern tables (a recorded
    // auth_failures count marks the auth streak holds outright), the
    // lane joins independently in the bounded lane-id shape, and an
    // unrecognized pattern still records the hold with trigger null
    // rather than skipping the receipt — a producer-side pattern
    // addition degrades to bounded evidence, never a guessed family.
    // The autobackoff_skip/authbackoff_skip helper-unavailable
    // receipts record no verdict and never join.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === WALL_HOLD_EVENT) {
      const pattern = str(r, 'pattern');
      if (pattern !== null && LEDGER_LABEL.test(pattern)) {
        const lane = str(r, 'lane');
        o.provider_wall_trigger = wallTrigger(r, pattern);
        o.provider_wall_pattern = pattern;
        o.provider_wall_lane = lane !== null && LANE_BLOCKED_HINT.test(lane) ? lane : null;
      }
    }
    // The slot-throttle detector's receipt is the fleet's recorded
    // provider-limit detection for the job — scan-time evidence like
    // the market and merge-queue joins, not a launch or terminal
    // verdict, so it competes with nothing: the newest recognized
    // pool row replaces the triple wholesale and every other event
    // leaves it alone. The row counts only on the `pool` event name
    // with a `kind` inside the producer's closed CLS vocabulary —
    // the payload field every producer pool row carries; the host
    // memory readings join independently as bounded numbers, so a
    // malformed value drops to null rather than skipping the
    // recorded class, and a `kind` outside the vocabulary skips the
    // row entirely — never recorded raw.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === POOL_EVENT) {
      const kind = str(r, 'kind');
      if (kind !== null && POOL_KINDS.has(kind)) {
        o.pool_kind = kind;
        o.pool_mem_free_pct = memFreePct(r['mem_free_pct']);
        o.pool_swap_gb = num(r['swap_gb']);
      }
    }
    // The launch receipt is the fleet's recorded host resource
    // posture at dispatch — attempt evidence like the pool join, not
    // a launch or terminal verdict, so it competes with nothing: the
    // newest recognized launch row replaces the pair wholesale —
    // including a launch whose own readings came back unmeasured,
    // which clears an earlier launch's figures rather than
    // attributing a stale posture to the last dispatch — and every
    // other event leaves it alone. The row counts on the `launch`
    // event name (the `event`/`type`/`kind` alias set,
    // case-folded like the sibling verdict folds); the readings join
    // independently as bounded numbers, so a malformed value drops
    // to null without discarding the row's other reading, and a
    // dialect whose launch rows carry no host readings (the node
    // session pool's `launch` events) leaves both null — unknown,
    // never a guessed posture.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === LAUNCH_EVENT) {
      o.launch_mem_free_pct = memFreePct(r['mem_free_pct']);
      o.launch_swap_gb = num(r['swap_gb']);
    }
    // The launch_failed receipt is the fleet's recorded launch-retry
    // verdict for the job — attempt evidence like the pool and
    // provider-wall joins, not a launch or terminal decision, so it
    // competes with nothing: the newest recognized row replaces the
    // quad wholesale and every other event leaves it alone. The row
    // counts only on the launch_failed event name (the
    // event|type|kind alias set, case-folded like the sibling verdict
    // folds) with a bounded `reason` — the payload field every
    // producer launch_failed row carries; a row without one is
    // skipped entirely, never recorded raw — while class, action and
    // attempt join independently in their closed vocabularies, so a
    // malformed value drops to null without discarding the recorded
    // reason. Unlike the standing launch-decision verdicts a later
    // successful launch does not supersede it: the receipt records
    // that a classified launch failure happened, and the churn —
    // retryable or permanent, first attempt or budget spent — is the
    // evidence the outcome exists to keep.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === LAUNCH_FAIL_EVENT) {
      const reason = str(r, 'reason');
      if (reason !== null && LEDGER_LABEL.test(reason)) {
        const cls = str(r, 'class');
        const action = str(r, 'action');
        o.launch_fail_reason = reason;
        o.launch_fail_class = cls !== null && LAUNCH_FAIL_CLASSES.has(cls) ? cls : null;
        o.launch_fail_action = action !== null && LAUNCH_FAIL_ACTIONS.has(action) ? action : null;
        o.launch_fail_attempt = launchFailAttempt(r['attempt']);
      }
    }
    // The node runner's finish receipt is the fleet's recorded
    // execution verdict for an offloaded node-pack job — attempt
    // evidence like the market and pool joins, not a launch or merge
    // decision, so it competes with nothing: the newest recognized
    // runner row replaces the triple wholesale and every other row
    // leaves it alone. The row counts only on the
    // phm-node-runner.v1 schema with an `outcome` inside the
    // producer's closed vocabulary — succeeded/fenced/failed; a word
    // outside it skips the row entirely, never recorded raw — while
    // `node` and `pack` join independently in the bounded id shape,
    // so a malformed value drops to null without discarding the
    // recorded verdict. The row's `job`/`token`/`leaderToken` fields
    // are claim machinery and never join.
    if (r['schema'] === NODE_RUNNER_SCHEMA) {
      const verdict = str(r, 'outcome');
      if (verdict !== null && NODE_RUNNER_OUTCOMES.has(verdict)) {
        const node = str(r, 'node');
        const pack = str(r, 'pack');
        o.node_outcome = verdict;
        o.node_id = node !== null && NODE_RUNNER_ID.test(node) ? node : null;
        o.node_pack = pack !== null && NODE_RUNNER_ID.test(pack) ? pack : null;
      }
    }
    // The session pool's finish receipt is the fleet's recorded
    // execution verdict for a pooled node-queue task — attempt
    // evidence like the node-runner join, not a launch or merge
    // decision, so it competes with nothing: the newest recognized
    // finish row replaces the pair wholesale and every other row
    // leaves it alone. The row counts only on the
    // fleet.session-pool.v1 schema with a `finish` event and an
    // `outcome` inside the producer's closed vocabulary —
    // completed/lease-expiry; a word outside it, or the word on any
    // other event, skips the row entirely, never recorded raw —
    // while `sessionId` joins independently in the bounded id shape,
    // so a malformed value drops to null without discarding the
    // recorded verdict. The row's `job` attempt id, `context` index
    // and session lifecycle fields are machinery and never join.
    if (r['schema'] === SESSION_POOL_SCHEMA) {
      const verdict = str(r, 'outcome');
      if (verdict !== null && SESSION_POOL_OUTCOMES.has(verdict) &&
          (str(r, 'event') ?? '').toLowerCase() === 'finish') {
        const sessionId = str(r, 'sessionId');
        o.session_pool_outcome = verdict;
        o.session_pool_id = sessionId !== null && NODE_RUNNER_ID.test(sessionId) ? sessionId : null;
      }
    }
    // The claude-recovery spawn receipt is the fleet's recorded
    // exit-1-empty respawn link — attempt-family evidence like the
    // market and pool joins, not a launch or merge decision, so it
    // competes with nothing: the newest recognized row replaces the
    // pair wholesale and every other event leaves it alone. The row
    // counts only on the claude_recovery event name (the
    // event|type|kind alias set, case-folded like the sibling
    // verdict folds) with a parent_job inside the bounded job-id
    // shape and distinct from the row's own job — the row's `job`
    // field names the recovery child the producer spawned, so the
    // pair joins the child's outcome while the parent side collects
    // into recoverySpawns for the post-loop pass, which marks only
    // parents the retained window already resolved. The reason
    // joins independently in the bounded identifier-label shape — a
    // malformed value drops to null rather than skipping the
    // recorded link, the same tolerance failure_class and
    // skip_reason keep — and the row's `line`/`source`/`done`/
    // `evidence` payloads never join, the ledger's own rule that
    // receipt bodies stay out of outcome evidence.
    if (str(r, ...EVENT_NAME_KEYS)?.toLowerCase() === CLAUDE_RECOVERY_EVENT) {
      const parent = str(r, 'parent_job');
      if (parent !== null && parent !== j && RECOVERY_JOB_ID.test(parent)) {
        const reason = str(r, 'reason');
        o.recovery_parent = parent;
        o.recovery_reason = reason !== null && LEDGER_LABEL.test(reason) ? reason : null;
        recoverySpawns.set(parent, j);
      }
    }
    // The publish station's recorded verdict is attempt evidence like
    // the pool and node joins — it competes with nothing: the newest
    // publish row carrying a recognized class replaces the pair
    // wholesale and every other row leaves it alone. The row counts
    // under the same predicate the publish_wait boundary derivation
    // applies — a PUBLISHED phase on any row, or a publish/published
    // event name whose phase is not a terminal merge verdict (the
    // outcomes reconciler's {event:'publish', outcome:'MERGED'} copies
    // are merge evidence stamped at verdict time, never a second
    // publish) — and the class joins only in the bounded lowercase
    // label shape the producer's sanitizer emits, so a malformed value
    // skips the row rather than discarding the standing verdict.
    // `inferred` rides the same row: true only when the standing
    // publish verdict was a reaper-inferred empty, false on every
    // other recorded verdict.
    const publishEvent = str(r, ...EVENT_NAME_KEYS)?.toLowerCase();
    const isPublishRow = state === 'PUBLISHED' ||
      ((publishEvent === 'publish' || publishEvent === 'published') &&
        state !== 'MERGED' && state !== 'CLOSED');
    if (isPublishRow) {
      const publishClass = str(r, 'class');
      if (publishClass !== null && PUBLISH_CLASS.test(publishClass)) {
        o.publish_class = publishClass;
        o.publish_inferred = r['inferred'] === true;
      }
    }
    outcomes.set(j, o);
  }
  // The parent side of each recorded claude_recovery spawn: mark only
  // parents the retained window already holds an outcome for — a
  // recovery row never mints an outcome for a job the window dropped.
  for (const [parent, child] of recoverySpawns) {
    const outcome = outcomes.get(parent);
    if (outcome === undefined) continue;
    outcome.spawned_recovery = true;
    outcome.spawned_recovery_child = child;
  }
  const matchesStandingPr = (job: string, pr: string | null): boolean => {
    const verdictPr = verdictPrKeys.get(job);
    const soleClaim = soleClaimByJob.get(job);
    const standingPr = verdictPr === undefined && !(mergedAt.has(job) && soleClaim === null)
      ? jobPrKeys.get(job) : verdictPr ?? null;
    // Legacy job-only evidence can stand with no PR claim or a single
    // verified PR identity. Explicit evidence must match the standing PR.
    return pr !== null ? pr === standingPr
      : standingPr !== null && (soleClaim === undefined || soleClaim === `pr:${standingPr}`);
  };
  // A positive verdict stays sticky among receipts for the standing PR.
  for (const { job, pr, reverted } of revertVerdicts) {
    if (!matchesStandingPr(job, pr)) continue;
    const outcome = outcomes.get(job)!;
    if (outcome.reverted !== true) outcome.reverted = reverted;
  }
  const disputedCiFirstPass = new Set<string>();
  for (const { job, pr, passed } of ciVerdicts) {
    if (disputedCiFirstPass.has(job) || !matchesStandingPr(job, pr)) continue;
    const outcome = outcomes.get(job)!;
    if (outcome.ci_first_pass === null || outcome.ci_first_pass === passed) {
      outcome.ci_first_pass = passed;
    } else {
      outcome.ci_first_pass = null;
      disputedCiFirstPass.add(job);
    }
  }
  for (const o of outcomes.values()) {
    o.lane ??= unlaunchedLanes.get(o.job_id) ?? null;
    o.batch_size = o.batch === null ? null : batchSizes.get(o.batch) ?? null;
    const verdictPr = verdictPrKeys.get(o.job_id);
    const ciPrs = ciMarks.get(o.job_id)?.prKeys;
    if (verdictPr !== undefined && ciPrs?.size &&
        (verdictPr === null || !ciPrs.has(verdictPr))) {
      o.ci_wall_s = null;
      ambiguousCiJobs.add(o.job_id);
    }
    const publishPrs = publishMarks.get(o.job_id)?.prKeys;
    if (verdictPr !== undefined && publishPrs?.size &&
        (verdictPr === null || !publishPrs.has(verdictPr))) {
      o.publish_wait_s = null;
    }
  }
  if (opts.passkFor || opts.workClassFor) {
    for (const o of outcomes.values()) {
      if (opts.passkFor && o.lane !== null && o.model !== null) {
        const score = opts.passkFor(o.lane, o.model);
        o.passk = typeof score === 'number' && Number.isFinite(score) ? score : null;
      }
      if (opts.workClassFor && o.work_class === null) {
        const workClass = opts.workClassFor(o.job_id);
        if (typeof workClass === 'string') o.work_class = recordedWorkClass(workClass.trim());
      }
    }
  }
  if (rewards || spendCosts || opts.mergeEvents !== undefined || opts.crossReviews !== undefined || reviewReceipts !== undefined || opts.reviewLoads !== undefined || reviewLoadReceipts !== undefined || opts.redMaster !== undefined || opts.revertedPrKeys?.size) {
    for (const o of outcomes.values()) {
      const latestClaim = jobPrKeys.get(o.job_id);
      const verdictClaim = verdictPrKeys.get(o.job_id);
      const prKey = verdictClaim === null ? undefined : verdictClaim ?? latestClaim;
      const solePrClaim = prKey !== undefined && soleClaimByJob.get(o.job_id) === `pr:${prKey}`;
      const rewardPr = verdictClaim !== undefined || solePrClaim ? prKey : undefined;
      const reward = rewardForOutcome(o, rewards, rewardPr);
      const rewardMerge = o.merged === null && reward?.merged === true;
      const recordedVerdict = o.merged;
      o.cost_usd ??= spendCosts?.get(o.job_id) ?? null;
      if (reward !== undefined) {
        o.merged ??= reward.merged;
        if (o.merged === true) o.ttm_s ??= reward.ttm_s;
        if (!ambiguousCiJobs.has(o.job_id)) o.ci_wall_s ??= reward.ci_wall_s;
        o.cost_usd ??= reward.cost_usd;
        o.repo ??= reward.repo;
        o.pool_pct_used = reward.pool_pct_used;
      }
      // A null verdict claim records an explicit URL that could not be joined.
      if (prKey === undefined) continue;
      if (verdictClaim === undefined && recordedVerdict !== null && !solePrClaim) continue;
      // Reward rows resolve the job but carry no PR identity of their own.
      if ((recordedVerdict === true || (rewardMerge && solePrClaim)) && opts.revertedPrKeys?.has(prKey)) o.reverted = true;
      if (opts.mergeEvents !== undefined) {
        const evidence = opts.mergeEvents.get(prKey);
        if (evidence !== undefined) {
          o.merge_queue = { ...evidence, blocked_reasons: [...evidence.blocked_reasons] };
          // Queue observations only fill gaps where the jobs ledger
          // supplied no attributable explicit verdict.
          if (o.ci_first_pass === null && !disputedCiFirstPass.has(o.job_id)) {
            const incomplete = opts.mergeEventsTruncated === true ||
              mergeEventCoverage?.unattributed === true || mergeEventCoverage?.incompletePrs.has(prKey) === true;
            o.ci_first_pass = mergeQueueCiFirstPass(evidence, incomplete);
          }
        }
      }
      // The red-master join names the PR the merge pipeline recorded as
      // a red-default-branch culprit — post-merge breakage evidence on
      // the same standing claim merge_queue uses. Detection is
      // post-merge by nature, so no verdict-time cutoff applies: the
      // fold already bounded rows to the report start, and the newest
      // incident for the PR stands.
      if (opts.redMaster !== undefined) {
        const evidence = opts.redMaster.get(prKey);
        if (evidence !== undefined) o.red_master = { ...evidence };
      }
      // Reward merges carry a timestamp but no PR identity of their own.
      if (rewardMerge && !solePrClaim) continue;
      const resolvedAt = mergedAt.get(o.job_id) ??
        (rewardMerge ? rewardJournal?.mergeTimes.get(o.job_id) : undefined);
      const review = reviewReceipts === undefined ? opts.crossReviews?.get(prKey)
        : latestCrossReview(reviewReceipts.get(prKey) ?? [], resolvedAt);
      if (review !== undefined && (resolvedAt === undefined || !Number.isFinite(resolvedAt) ||
          (review.at !== null && Date.parse(review.at) <= resolvedAt))) {
        o.cross_review = { ...review };
      }
      // The review-signal join resolves the same standing PR claim and
      // the same resolvedAt cutoff: the newest dated Devin review-gate
      // observation at or before the standing merge or close verdict.
      // Like cross_review it is advisory load evidence — it never feeds
      // the merge verdict and never creates outcomes.
      const load = reviewLoadReceipts === undefined ? opts.reviewLoads?.get(prKey)
        : latestReviewLoad(reviewLoadReceipts.get(prKey) ?? [], resolvedAt);
      if (load !== undefined && (resolvedAt === undefined || !Number.isFinite(resolvedAt) ||
          Date.parse(load.at) <= resolvedAt)) {
        o.review_load = { ...load };
      }
    }
  }
  // Termination kills resolve nothing during the row pass, so they run
  // last — after every verdict source (jobs-ledger rows and the
  // reward-ledger fill) has stood or fallen. A job still unresolved
  // whose newest recorded kill postdates its last attempt boundary died
  // in that attempt: the plain recorded non-merge every sibling outcome
  // consumer counts. A batch_claim/launch boundary stamped after the
  // kill belongs to a newer attempt still in flight, an unparseable
  // boundary leaves the ordering unknown, and a job with no recorded
  // boundary at all — its launch rows aged out of the retained window —
  // reads the kill as its standing death, the same close the sibling
  // folds apply. merged stays untouched for every other outcome:
  // recorded verdicts are authoritative and unknown stays null.
  if (terminationKills.size > 0) {
    for (const [job, kills] of terminationKills) {
      const o = outcomes.get(job);
      if (o === undefined || o.merged !== null) continue;
      const killAt = Math.max(...kills);
      const relaunched = attemptBoundaries.get(job)
        ?.some((at) => at === null || at > killAt) === true;
      if (!relaunched) o.merged = false;
    }
  }
  return {
    outcomes: [...outcomes.values()],
    malformed_rows: malformed,
    unattached_rows: unattached,
    ambiguous_urls: ambiguous.size,
    session_rows: sessionRows,
  };
}

/**
 * Folds api-spend.jsonl text into per-job USD cost sums — the dispatch
 * collector's per-call spend feed. A row attributes to a job through
 * job|job_id|id and reports cost as cost_usd|usd|cost, the precedence the
 * fleet spend readers (runs-job-cost, runs-resource-ledger) already use.
 * An undecodable nonblank receipt leaves every job total unknown because
 * it cannot be attributed or dated. Decoded rows that name no job are
 * skipped. A job with any attributed call that lacks a usable price stays
 * absent from the map. An attributed call with timestamp fields but no
 * parseable timestamp also leaves that job's total unknown. Legacy calls
 * without any timestamp field remain eligible.
 * Estimated costs (cost_estimated) report a USD figure and count toward the sum.
 * Receipts dated only after asOfMs are excluded before checking price
 * coverage. Conflicting dates across the cutoff leave the total unknown.
 */
export function foldSpendCosts(text: string, asOfMs = Infinity): Map<string, number> {
  const costs = new Map<string, number>();
  const incomplete = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = parseJsonObjectLine(line);
    if (r === null) return new Map();
    const timestampKeys = ['ts', 'at', 'timestamp'] as const;
    const dates = timestampKeys.map((key) => parseLedgerTs(r[key])).filter((at) => at !== null);
    const hasFutureDate = dates.some((at) => at > asOfMs);
    if (hasFutureDate && dates.every((at) => at > asOfMs)) continue;
    const j = str(r, 'job', 'job_id', 'id');
    if (!j || incomplete.has(j)) continue;
    const invalidTimestamp = hasFutureDate || (dates.length === 0 && timestampKeys.some((key) => key in r));
    const cost = num(r['cost_usd']) ?? num(r['usd']) ?? num(r['cost']);
    const total = cost === null || invalidTimestamp ? null : (costs.get(j) ?? 0) + cost;
    if (total === null || !Number.isFinite(total)) {
      incomplete.add(j);
      costs.delete(j);
      continue;
    }
    costs.set(j, total);
  }
  return costs;
}

/** One priced, dated api-spend call receipt attributed to a job. */
export interface SpendCallCost {
  /** The receipt's parseable timestamp (epoch ms) — every kept call is datable. */
  ms: number;
  /** The USD figure the row reported; `cost_estimated` receipts count, same as foldSpendCosts. */
  cost: number;
}

export interface JobSpendCalls {
  /** The job's surviving call receipts in ledger order. */
  calls: SpendCallCost[];
  /**
   * True when any attributed receipt could not be placed: missing or
   * unusable price, no parseable timestamp (including legacy rows that
   * carry no timestamp field at all — a per-attempt fold cannot window
   * them), timestamp fields that disagree, or a partially future-dated
   * row. A poisoned job reports no calls: every attempt window would be
   * a lower bound presented as a complete cost.
   */
  poisoned: boolean;
}

/**
 * Folds api-spend.jsonl text into per-job dated call costs — the per-call
 * companion to foldSpendCosts for consumers that must attribute spend to a
 * point in time (the session telemetry usage rows). Row rules match
 * foldSpendCosts — same job/cost/timestamp keys, same cost_estimated
 * inclusion, same all-or-nothing answer to an undecodable line — except a
 * receipt that cannot be dated poisons its job rather than joining an
 * undated job total, because a per-attempt window cannot place it. Timed
 * receipts that land outside every reported window are simply not
 * attributed; they poison nothing.
 */
export function foldSpendCalls(text: string, asOfMs = Infinity): Map<string, JobSpendCalls> {
  const jobs = new Map<string, JobSpendCalls>();
  const sums = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = parseJsonObjectLine(line);
    if (r === null) return new Map();
    const timestampKeys = ['ts', 'at', 'timestamp'] as const;
    const dates = timestampKeys.map((key) => parseLedgerTs(r[key])).filter((at): at is number => at !== null);
    const hasFutureDate = dates.some((at) => at > asOfMs);
    if (hasFutureDate && dates.every((at) => at > asOfMs)) continue;
    const j = str(r, 'job', 'job_id', 'id');
    if (!j) continue;
    let e = jobs.get(j);
    if (e === undefined) {
      e = { calls: [], poisoned: false };
      jobs.set(j, e);
    }
    if (e.poisoned) continue;
    const cost = num(r['cost_usd']) ?? num(r['usd']) ?? num(r['cost']);
    const sum = cost === null ? NaN : (sums.get(j) ?? 0) + cost;
    if (cost === null || !Number.isFinite(sum) || hasFutureDate
      || dates.length === 0 || new Set(dates).size > 1) {
      e.poisoned = true;
      e.calls = [];
      continue;
    }
    sums.set(j, sum);
    e.calls.push({ ms: dates[0]!, cost });
  }
  return jobs;
}

// foldRouteDecisionWorkClasses lives in ./market-work-class.js — a leaf
// module report builders outside the router outcomes closure (the fleet
// eval report's byWorkClass rollup) can import without pulling this file's
// dependency graph. Re-exported here for existing callers.
export { foldRouteDecisionWorkClasses };

/**
 * One rejected lane inside a route_decision's `rejected_lanes` record —
 * the market's per-lane why for not running the job there. `reasons` is
 * the entry's `reason_codes` under the same bounded-code rule
 * `reason_codes` follows on the decision itself: a recorded empty list
 * stays `[]`, a missing or all-unrecognizable list reads as unrecorded
 * (`null`).
 */
export interface MarketRejectedLane {
  lane: string;
  reasons: string[] | null;
}

/**
 * One lane's recorded market view inside a route_decision row's
 * `ranking_inputs` — the lane_view() snapshot choose() sorted the
 * eligible lanes on at that instant (contrib/mac/work_market.py).
 * Only the bounded quality, capacity and quota-window signals the
 * outcome join consumes are kept; quota stays out because the
 * producer's figure mixes percentage and credit units under one
 * min(), the provenance labels (`posture_reason`, `cost_class_reason`,
 * `latency_source`) are measurement metadata rather than lane state,
 * `fit` is a pure function of the kept posture and work_class,
 * `allowance` is the Devin lane's unit-specific reservation internals,
 * and `zero_cost`'s only true state was the Devin free-preview window
 * the producer's own expiry constant has since closed. Of the
 * `spend_down` projection only `projected_unused_pct` joins — the
 * projected unspent subscription-allowance magnitude; its `posture`
 * sibling folds into the kept `posture` label and `reason`/
 * `hours_to_reset` duplicate the deadline lead or stay provenance.
 * Every field stays null when the row recorded none — unknown,
 * never a guessed market reading. `utilization`,
 * `advisory_utilization` and `deadline_lead_s` are derived, not
 * recorded: utilization is the row's `running`/`target` pair under
 * the market's own `max(1, target)` clamp when both parse, else null
 * — the same ratio the ranking sort reads, `running >= target`
 * landing >= 1; advisory_utilization is `running` over
 * `max(1, advisory_target)`, the utilization against the fleet
 * resource plan's advisory ceiling (`below_advisory_target`'s own
 * `running < advisory` verdict lands under 1), null when the plan
 * recorded no target for the lane; deadline_lead_s is the recorded
 * `deadline_priority` epoch minus the decision row's own `ts` — the
 * seconds until the lane's soonest expiring quota window the market
 * projects will leave capacity unused (the sort's first key), null
 * when the lane recorded no deadline and able to read slightly
 * negative when the window's end precedes the row's timestamp.
 */
export interface MarketLaneView {
  /** ranking_inputs[lane].empty_rate — the lane's recorded empty-finish fraction in [0, 1]. */
  empty_rate: number | null;
  /** ranking_inputs[lane].yield_rate — the lane's recorded yield estimate in [0, 1]. */
  yield_rate: number | null;
  /** ranking_inputs[lane].latency_s — the lane's recorded model-latency estimate in seconds. */
  latency_s: number | null;
  /** ranking_inputs[lane].cost_class — the lane's recorded cost-class label. */
  cost_class: string | null;
  /** ranking_inputs[lane].posture — the lane's recorded resource posture. */
  posture: string | null;
  /** Derived running/max(1, target) utilization — the ratio the market's own ranking sort reads; null when either figure was unrecorded or malformed. */
  utilization: number | null;
  /** Derived running/max(1, advisory_target) — utilization against the fleet resource plan's advisory ceiling; null when the plan recorded no advisory target for the lane or running was unrecorded. */
  advisory_utilization: number | null;
  /** Derived deadline_priority minus the decision row's ts — seconds until the lane's soonest expiring quota window projected to leave capacity unused; null when the lane recorded no deadline_priority. */
  deadline_lead_s: number | null;
  /** ranking_inputs[lane].spend_down.projected_unused_pct — the lane's recorded projected unspent subscription allowance in [0, 100] percent; null when no fresh spend-down projection was recorded. */
  spend_down_projected_unused_pct: number | null;
}

/**
 * The market's recorded view of the lane that ran the job — the
 * newest route_decision row's `ranking_inputs` entry for the
 * outcome's standing lane, carried on `o.market_view`. `lane`
 * records which lane the view describes (the outcome's own lane at
 * join time) so the label never guesses; the nine signals stay null
 * individually when the decision recorded none for that lane.
 */
export interface MarketViewEvidence extends MarketLaneView {
  /** The lane the view describes — the outcome's standing lane when the join ran. */
  lane: string;
}

/**
 * One job's newest work-market route_decision verdict — the decision-side
 * routing record the outcome's market_* fields carry. `lane` is the
 * market's `chosen_lane` (null inside a recorded decision when it routed
 * nowhere), `preferred` its `preferred_lane` hint, `override` the
 * `override.reason` code when the market picked off-hint, `reasons` its
 * `reason_codes` list, `rejected` its `rejected_lanes` per-lane
 * rejection record and `views` its `ranking_inputs` per-lane market
 * snapshot. Every field stays null when the row recorded none —
 * unknown, never guessed.
 */
export interface MarketRouteDecision {
  lane: string | null;
  preferred: string | null;
  override: string | null;
  reasons: string[] | null;
  rejected: MarketRejectedLane[] | null;
  /**
   * The decision row's `ranking_inputs` — every lane's recorded
   * market view at that instant, keyed by bounded lane id. `null`
   * when the row carried no ranking_inputs record (the
   * invalid_requirements verdict writes none, and pre-fields rows
   * predating the snapshot lack it); an empty object means the
   * record was present but no lane entry parsed — recorded, not
   * unrecorded.
   */
  views: Record<string, MarketLaneView> | null;
}

/** Bound on recorded rejected lanes per decision — the dispatcher's lane set never approaches it. */
const MARKET_REJECTED_MAX = 32;
/** Bound on recorded ranking-input lanes per decision — same dispatcher lane set. */
const MARKET_VIEW_MAX_LANES = 64;
/** Bounded label shape for the recorded cost_class/posture words (the producer's lowercase vocabulary). */
const MARKET_VIEW_LABEL = /^[a-z][a-z0-9_-]{0,31}$/;

/** A recorded rate figure in the producer's bounded [0, 1] shape; anything else reads unrecorded. */
const marketViewRate = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
/** A recorded latency figure in seconds; negative or non-finite reads unrecorded. */
const marketViewLatency = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
/** A recorded bounded label (cost_class/posture); anything outside the shape reads unrecorded. */
const marketViewLabel = (v: unknown): string | null =>
  typeof v === 'string' && MARKET_VIEW_LABEL.test(v) ? v : null;
/** A recorded non-negative finite figure (running counts); anything else reads unrecorded. */
const marketViewCount = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
/**
 * The derived utilization figure — the same ratio the market's own
 * ranking sort reads: the row's recorded `running` over
 * `max(1, target)` when both parse as non-negative finite figures
 * (target clamped at 1 exactly as work_market.py's sort key does,
 * so a zero-target lane reads its running count — the market's own
 * `running >= target` saturation verdict). Anything else reads
 * unrecorded.
 */
const marketViewUtilization = (entry: Record<string, unknown>): number | null => {
  const running = marketViewCount(entry['running']);
  const target = marketViewCount(entry['target']);
  return running !== null && target !== null ? running / Math.max(1, target) : null;
};
/**
 * The derived advisory-utilization figure — the same ratio shape
 * against the fleet resource plan's advisory ceiling: the row's
 * recorded `running` over `max(1, advisory_target)` when both parse.
 * `advisory_target` joins only as a positive finite figure — the
 * producer writes `min(plan target, configured target)`, always a
 * positive count — so a recorded 0 or malformed value reads
 * unrecorded rather than dividing by a guessed ceiling. The market's
 * own `below_advisory_target` verdict (`running < advisory`) lands
 * under 1 on this ladder. Anything else reads unrecorded.
 */
const marketViewAdvisoryUtilization = (entry: Record<string, unknown>): number | null => {
  const running = marketViewCount(entry['running']);
  const advisory = entry['advisory_target'];
  const advisoryTarget = typeof advisory === 'number' && Number.isFinite(advisory) && advisory > 0 ? advisory : null;
  return running !== null && advisoryTarget !== null ? running / Math.max(1, advisoryTarget) : null;
};
/**
 * The derived deadline-lead figure — the lane's recorded
 * `deadline_priority` epoch (the market's first ranking-sort key:
 * the soonest expiring quota window still projected to leave
 * capacity unused) minus the decision row's own `ts`, in seconds.
 * The priority joins only as a positive finite epoch — a deadline
 * is always a future timestamp under the producer's contract — and
 * the lead keeps its recorded sign so a window whose end precedes
 * the row's timestamp reads slightly negative rather than clamped.
 * Null when the lane recorded no usable deadline_priority.
 */
const marketViewDeadlineLead = (entry: Record<string, unknown>, ts: number): number | null => {
  const priority = entry['deadline_priority'];
  return typeof priority === 'number' && Number.isFinite(priority) && priority > 0 ? priority - ts : null;
};
/**
 * The recorded spend-down projection's `projected_unused_pct` — the
 * lane's projected unspent subscription allowance as a [0, 100]
 * percentage (work_market.py's spend_down() bounds `unused` to that
 * range by construction). The `spend_down` member joins only as a
 * record; a missing member, a non-record value or an out-of-range
 * figure reads unrecorded. Non-subscription lanes record the
 * projection's null pct — the no-projection cohort, never a zero.
 */
const marketViewSpendDownUnused = (entry: Record<string, unknown>): number | null => {
  const spendDown = entry['spend_down'];
  if (!isLedgerRecord(spendDown)) return null;
  const pct = spendDown['projected_unused_pct'];
  return typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
};
/**
 * One ranking_inputs lane entry under the bounded field shapes. The
 * entry joins as a record — a lane whose every field reads unrecorded
 * still yields an all-null view (recorded lane, unmeasured signals),
 * distinct from a lane the row never named. `ts` is the decision
 * row's own recorded epoch-seconds timestamp, the reference the
 * deadline lead derives against.
 */
const marketLaneView = (v: unknown, ts: number): MarketLaneView | null => {
  if (!isLedgerRecord(v)) return null;
  return {
    empty_rate: marketViewRate(v['empty_rate']),
    yield_rate: marketViewRate(v['yield_rate']),
    latency_s: marketViewLatency(v['latency_s']),
    cost_class: marketViewLabel(v['cost_class']),
    posture: marketViewLabel(v['posture']),
    utilization: marketViewUtilization(v),
    advisory_utilization: marketViewAdvisoryUtilization(v),
    deadline_lead_s: marketViewDeadlineLead(v, ts),
    spend_down_projected_unused_pct: marketViewSpendDownUnused(v),
  };
};
/**
 * The decision row's `ranking_inputs` record — every lane's market
 * view at that instant. `null` when the value is not a record (the
 * field absent on invalid_requirements and pre-fields rows); a
 * present record yields the parsed lane map even when every entry
 * drops — recorded, not unrecorded. Lane keys join only in the
 * bounded lane-id shape and entries only as records; malformed
 * entries skip entry-by-entry, never guessed.
 */
const marketLaneViews = (v: unknown, ts: number): Record<string, MarketLaneView> | null => {
  if (!isLedgerRecord(v)) return null;
  const views: Record<string, MarketLaneView> = {};
  for (const [lane, entry] of Object.entries(v)) {
    if (Object.keys(views).length >= MARKET_VIEW_MAX_LANES) break;
    if (!LANE_BLOCKED_HINT.test(lane)) continue;
    const view = marketLaneView(entry, ts);
    if (view !== null) views[lane] = view;
  }
  return views;
};

/**
 * A recorded reason-code list under the bounded reason-code shape:
 * entries deduplicated in recorded order and capped; a recorded empty
 * list stays `[]`, a missing, non-array or all-unrecognizable list
 * reads as unrecorded (`null`) — the same distinction
 * lane_hint_blocked_by and market_reasons keep.
 */
const boundedReasonList = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  if (v.length === 0) return [];
  const collected: string[] = [];
  const seen = new Set<string>();
  for (const code of v) {
    if (collected.length >= LANE_BLOCKED_MAX) break;
    if (typeof code === 'string' && LANE_BLOCKED_CODE.test(code) && !seen.has(code)) {
      seen.add(code);
      collected.push(code);
    }
  }
  return collected.length === 0 ? null : collected;
};

/**
 * The decision row's `rejected_lanes` record — the market's per-lane
 * rejection list. Each entry joins only as an object whose `lane`
 * matches the bounded lane-id shape; its `reason_codes` joins under
 * the same bounded-code rule `reason_codes` follows (recorded empty
 * stays `[]`, missing or all-unrecognizable reads `null`). A recorded
 * empty list stays `[]`, a missing or non-array value reads as
 * unrecorded (`null`), and a non-empty list whose every entry is
 * malformed reads as unrecorded too — never a guessed rejection set.
 */
const marketRejectedLanes = (v: unknown): MarketRejectedLane[] | null => {
  if (!Array.isArray(v)) return null;
  if (v.length === 0) return [];
  const collected: MarketRejectedLane[] = [];
  for (const entry of v) {
    if (collected.length >= MARKET_REJECTED_MAX) break;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const lane = (entry as Row)['lane'];
    if (typeof lane !== 'string' || !LANE_BLOCKED_HINT.test(lane)) continue;
    collected.push({ lane, reasons: boundedReasonList((entry as Row)['reason_codes']) });
  }
  return collected.length === 0 ? null : collected;
};

/**
 * Folds work-market.jsonl route_decision rows into each job's newest
 * recorded routing verdict. The dispatcher re-decides every waiting job
 * each tick, so rows collapse to the newest timestamp per job — the same
 * latest-decision rule foldRouteDecisionWorkClasses and the unfed
 * report's latestRouteDecisions apply, but without the work_class
 * requirement: a decision row counts on its bounded job id and finite
 * epoch-seconds ts alone, and each field joins only when it parses in
 * its bounded shape. `chosen_lane`/`preferred_lane` join in the bounded
 * lane-id shape the claim folds use, `override.reason` in the bounded
 * lowercase reason-code shape, `reason_codes` entries deduplicated
 * in recorded order and capped — a recorded empty list stays `[]`
 * while a missing or all-unrecognizable list reads as unrecorded
 * (`null`), the same distinction lane_hint_blocked_by keeps — and
 * `rejected_lanes` entries joining per lane under the same shapes: a
 * recorded empty list stays `[]`, a missing or all-unrecognizable
 * list reads as unrecorded (`null`), and a non-empty list whose every
 * entry is malformed reads as unrecorded too. `ranking_inputs` folds
 * under the same newest-decision rule into `views` — each lane's
 * recorded market view (empty_rate, yield_rate, latency_s, cost_class,
 * posture, the derived running/target utilization, the derived
 * advisory-target utilization, the derived deadline lead and the
 * recorded spend-down projected-unused percentage) under the
 * bounded field shapes, so the outcome join can attach the market's
 * recorded view of the lane that ran each job. Rows with a missing or
 * non-finite ts, a wrong schema/event, or a malformed job id are
 * skipped. Conflicting verdicts at the newest timestamp leave the job
 * absent from the map, so every market verdict field stays null.
 */
export function foldRouteDecisions(text: string, throughEpochSeconds = Infinity): Map<string, MarketRouteDecision> {
  const latest = new Map<string, { ts: number; decision: MarketRouteDecision | null }>();
  for (const line of text.split('\n')) {
    // Cheap prefilter: route decisions are the bulk of the file.
    if (!line.includes('"route_decision"')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schema'] !== 'work-market.v1' || row['event'] !== 'route_decision') continue;
    const job = row['job'];
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const ts = row['ts'];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts > throughEpochSeconds) continue;
    const prev = latest.get(job);
    if (prev !== undefined && prev.ts > ts) continue;
    const lane = row['chosen_lane'];
    const preferred = row['preferred_lane'];
    const override = row['override'];
    const overrideReason = isLedgerRecord(override) ? override['reason'] : undefined;
    const reasons = boundedReasonList(row['reason_codes']);
    const rejected = marketRejectedLanes(row['rejected_lanes']);
    const views = marketLaneViews(row['ranking_inputs'], ts);
    const decision: MarketRouteDecision = {
      lane: typeof lane === 'string' && LANE_BLOCKED_HINT.test(lane) ? lane : null,
      preferred: typeof preferred === 'string' && LANE_BLOCKED_HINT.test(preferred) ? preferred : null,
      override: typeof overrideReason === 'string' && LANE_BLOCKED_CODE.test(overrideReason) ? overrideReason : null,
      reasons,
      rejected,
      views,
    };
    if (prev?.ts === ts) {
      if (!isDeepStrictEqual(prev.decision, decision)) prev.decision = null;
    } else {
      latest.set(job, { ts, decision });
    }
  }
  const decisions = new Map<string, MarketRouteDecision>();
  for (const [job, { decision }] of latest) {
    if (decision !== null) decisions.set(job, decision);
  }
  return decisions;
}

/**
 * One job's newest recorded market-side session-handoff advisory —
 * dispatchd's `quota-exhausted` verdicts, which `market_metric()`
 * appends to work-market.jsonl beside the route decisions (the
 * rate-limit verdicts take the jobs.jsonl `metric()` path instead).
 * `ts` is the advisory row's recorded epoch-seconds timestamp,
 * carried only so the read can order it against the jobs-ledger
 * advisory's own timestamp — it never becomes an outcome field.
 */
export interface MarketHandoffAdvisory {
  trigger: string;
  lane: string | null;
  target: string | null;
  ts: number;
}

/**
 * Folds work-market.jsonl `session_handoff_advisory` rows into each
 * job's newest recorded advisory verdict. The dispatcher re-evaluates
 * every waiting job's quota each tick, so rows collapse to the newest
 * timestamp per job under the same latest-decision rule
 * foldRouteDecisions applies. Row recognition, trigger vocabulary and
 * lane/target bounding are the producer contract `handoffAdvisory`
 * mirrors — shared with the jobs-ledger fold so the two ledgers can
 * never disagree on what counts as a recorded advisory. Rows with a
 * missing or non-finite `ts`, a wrong schema/event, an out-of-vocabulary
 * trigger, or a malformed job id are skipped, never guessed; a job
 * absent from the map keeps whatever the jobs-ledger fold recorded.
 */
export function foldMarketHandoffAdvisories(text: string, throughEpochSeconds = Infinity): Map<string, MarketHandoffAdvisory> {
  const latest = new Map<string, { ts: number; advisory: MarketHandoffAdvisory }>();
  for (const line of text.split('\n')) {
    // Cheap prefilter: the advisory value string appears under whichever
    // event-alias key the row carries.
    if (!line.includes('"session_handoff_advisory"')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const job = row['job'];
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const ts = row['ts'];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts > throughEpochSeconds) continue;
    const advisory = handoffAdvisory(row);
    if (advisory === null) continue;
    const prev = latest.get(job);
    if (prev !== undefined && prev.ts >= ts) continue;
    latest.set(job, { ts, advisory: { ...advisory, ts } });
  }
  return new Map([...latest].map(([job, entry]) => [job, entry.advisory]));
}

/**
 * The parseable timestamp of each job's standing jobs-ledger
 * session-handoff advisory — the last recognized advisory row in
 * append order, the same row the fold's wholesale-replace rule keeps,
 * with its timestamp parsed by the same ledger reader as the report cutoff. The
 * market-side advisory join orders against this: a market advisory
 * supersedes the jobs-ledger triple only when its recorded ts is
 * strictly newer. A job whose standing advisory carries no parseable
 * timestamp maps to null — ordering evidence that does not exist —
 * and the jobs-ledger verdict then stands rather than a guessed
 * ordering. A job absent from the map recorded no advisory at all.
 */
function latestJobsHandoffAdvisoryMs(text: string, throughMs: number): Map<string, number | null> {
  const latest = new Map<string, number | null>();
  for (const line of text.split('\n')) {
    if (!line.includes('"session_handoff_advisory"')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (handoffAdvisory(row) === null) continue;
    const at = ledgerEventTs(row, null);
    if (at !== null && at > throughMs) continue;
    const job = str(row, 'job', 'job_id', 'jobId', 'id');
    if (job === null) continue;
    latest.set(job, at);
  }
  return latest;
}

/**
 * One job's newest recorded queue re-route — the Leader's
 * `routeExpiringCapacity` receipt (src/core/fleet/resource-queue-route.ts)
 * `market_metric()` appends to work-market.jsonl beside the route
 * decisions: on each live tick the pass rewrites under-target lanes'
 * free ready.tsv slots toward the lane whose included quota or reset
 * bank expires soonest and journals one `queue_reroute` row per moved
 * row. `from` is the receipt's `preferred_lane` — the hint the row
 * carried before the rewrite (null inside a recorded receipt means
 * open work); `to` its `target_lane`; `reasons` its `reason_codes`;
 * `deadline_at` its `deadline_at` ISO timestamp. Every field joins
 * only in its bounded shape — a row whose `target_lane` is missing
 * or malformed, whose `preferred_lane` is neither null nor a bounded
 * lane id, or whose `ts`/`job` fails the shared receipt checks is
 * skipped, never guessed: a re-route receipt without a recorded
 * target is not a routing move.
 */
export interface QueueRerouteReceipt {
  from: string | null;
  to: string;
  reasons: string[] | null;
  deadline_at: string | null;
}

/**
 * The recorded `deadline_at` shape — the producer's ISO timestamp,
 * bounded like the other recorded strings: a string that parses as
 * a date and stays under the field cap. Anything else reads as
 * unrecorded.
 */
const REROUTE_DEADLINE_MAX = 64;
const rerouteDeadline = (v: unknown): string | null =>
  typeof v === 'string' && v.length <= REROUTE_DEADLINE_MAX && !Number.isNaN(Date.parse(v)) ? v : null;

/**
 * Folds work-market.jsonl `queue_reroute` rows into each job's
 * newest recorded re-route receipt. The Leader's board hook runs the
 * pass on every live tick and a job can be re-hinted more than once
 * while it waits, so rows collapse to the newest timestamp per job —
 * the same latest-receipt rule foldRouteDecisions applies, except a
 * same-timestamp later append replaces the earlier one: these are
 * move receipts, not re-evaluated verdicts, so append order is the
 * honest ordering. Rows with a missing or non-finite `ts`, a wrong
 * schema/event, a malformed job id, a missing or malformed
 * `target_lane`, or a `preferred_lane` that is neither null nor a
 * bounded lane id are skipped, never guessed; a job absent from the
 * map keeps whatever earlier evidence named it — no receipt is
 * unknown, not "no re-route ever".
 */
export function foldQueueReroutes(text: string, throughEpochSeconds = Infinity): Map<string, QueueRerouteReceipt> {
  const latest = new Map<string, { ts: number; receipt: QueueRerouteReceipt }>();
  for (const line of text.split('\n')) {
    // Cheap prefilter: re-route receipts are a minority of rows.
    if (!line.includes('"queue_reroute"')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schema'] !== 'work-market.v1' || row['event'] !== 'queue_reroute') continue;
    const job = row['job'];
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const ts = row['ts'];
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts > throughEpochSeconds) continue;
    const to = row['target_lane'];
    if (typeof to !== 'string' || !LANE_BLOCKED_HINT.test(to)) continue;
    const preferred = row['preferred_lane'];
    if (preferred !== null && preferred !== undefined
      && !(typeof preferred === 'string' && LANE_BLOCKED_HINT.test(preferred))) continue;
    const prev = latest.get(job);
    if (prev !== undefined && prev.ts > ts) continue;
    latest.set(job, {
      ts,
      receipt: {
        from: typeof preferred === 'string' ? preferred : null,
        to,
        reasons: boundedReasonList(row['reason_codes']),
        deadline_at: rerouteDeadline(row['deadline_at']),
      },
    });
  }
  return new Map([...latest].map(([job, entry]) => [job, entry.receipt]));
}

/**
 * Folds empty-tags.jsonl text into each job's recorded empty tag. The
 * first eligible append in the supplied ledger bytes wins for each job.
 * Legacy rows lack timestamps.
 * Timestamped rows require a parseable time at or before the cutoff.
 * Only rows with the exact job.empty-tag.v1 schema, a bounded job id and a tag in the closed EMPTY_TAGS vocabulary count;
 * malformed JSON, other schemas, out-of-vocabulary tags and non-object
 * rows are skipped, never guessed. A job with no tag row stays absent from
 * the map so its outcome keeps empty_tag null — the recorded-unknown tag
 * is itself evidence, distinct from missing evidence.
 */
export function foldEmptyTags(text: string, throughMs = Infinity): Map<string, string> {
  const tags = new Map<string, string>();
  for (const line of text.split('\n')) {
    const receipt = parseEmptyTagReceipt(line, throughMs);
    if (receipt && !tags.has(receipt.job)) tags.set(receipt.job, receipt.tag);
  }
  return tags;
}

/**
 * The dupcheck event ledger's schema — `queue.dupcheck-event.v1`, the
 * rows `recordDupcheckGate` and `recordDupcheckOutcomes` append to
 * metrics/dupcheck.jsonl (src/core/queue/dupcheck-gate.ts). Kept as a
 * local literal for the same reason the merge-event vocabulary is:
 * a producer-side rename can never leak an unrecognized row into
 * router.outcome.v1.
 */
const DUPCHECK_EVENT_SCHEMA = 'queue.dupcheck-event.v1';
/** The decision actions `phm queue dupcheck --gate` records; `outcome` rows are the post-hoc confirmations. */
const DUPCHECK_DECISION_ACTIONS: ReadonlySet<string> = new Set(['skip', 'warn', 'launch']);
/** The gate's closed confidence vocabulary (DupcheckConfidence). */
const DUPCHECK_CONFIDENCES: ReadonlySet<string> = new Set(['high', 'medium', 'low', 'none']);
/**
 * Outcome tags join as bounded lowercase identifiers — `already_done`
 * today. The producer types `tag` as an open string, so the fold keeps
 * a shape bound (1-64 chars, `[a-z0-9_]`) rather than a closed
 * vocabulary: a future tag word joins honestly, arbitrary text never
 * does.
 */
const DUPCHECK_TAG = /^[a-z0-9_]{1,64}$/;

/**
 * One job's joined dupcheck evidence — the standing gate decision
 * (action + confidence, newest recognized decision row wins) beside
 * the newest recognized outcome tag, the two evidence kinds folding
 * independently so a warn decision and an already_done confirmation
 * can stand together.
 */
export interface DupcheckEvidence {
  action: 'skip' | 'warn' | 'launch' | null;
  confidence: 'high' | 'medium' | 'low' | 'none' | null;
  tag: string | null;
}

/**
 * Folds metrics/dupcheck.jsonl text into each job's recorded dupcheck
 * evidence. Only rows with the exact queue.dupcheck-event.v1 schema, a
 * bounded job id and a recognized action count; malformed JSON, other
 * schemas and out-of-vocabulary actions are skipped, never guessed.
 *
 * Ordering: each evidence kind keeps its newest recognized row. A
 * parseable `at` at or before the cutoff dates the row; rows without
 * one sort oldest (-Infinity) so dated evidence always stands over
 * undated, while undated rows still order among themselves by ledger
 * position — append order is the ledger's own chronology. Ties at the
 * same timestamp resolve to the later appended row. The decision
 * triple and the outcome tag fold independently: an `action:"outcome"`
 * row never touches the decision, and a decision row never touches
 * the tag. Confidence joins only in the gate's closed vocabulary —
 * absent or unrecognized stays null while the action still stands.
 * A job absent from the map carries no dupcheck evidence at all, so
 * its outcome keeps every dupcheck_* field null — unknown, never a
 * guessed gate verdict.
 */
export function foldDupcheckEvents(text: string, throughMs = Infinity): Map<string, DupcheckEvidence> {
  const decisions = new Map<string, { at: number; action: 'skip' | 'warn' | 'launch'; confidence: 'high' | 'medium' | 'low' | 'none' | null }>();
  const tags = new Map<string, { at: number; tag: string }>();
  for (const line of text.split('\n')) {
    // Cheap prefilter: every recognized row carries the event schema.
    if (!line.includes('dupcheck-event')) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schema'] !== DUPCHECK_EVENT_SCHEMA) continue;
    const job = row['job'];
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const at = ledgerEventTs(row, null);
    const atMs = at ?? -Infinity;
    if (atMs > throughMs) continue;
    const action = row['action'];
    if (action === 'outcome') {
      const tag = row['tag'];
      if (typeof tag !== 'string' || !DUPCHECK_TAG.test(tag)) continue;
      const prev = tags.get(job);
      if (prev !== undefined && prev.at > atMs) continue;
      tags.set(job, { at: atMs, tag });
      continue;
    }
    if (typeof action !== 'string' || !DUPCHECK_DECISION_ACTIONS.has(action)) continue;
    const confidence = row['confidence'];
    const conf = typeof confidence === 'string' && DUPCHECK_CONFIDENCES.has(confidence)
      ? confidence as 'high' | 'medium' | 'low' | 'none' : null;
    const prev = decisions.get(job);
    if (prev !== undefined && prev.at > atMs) continue;
    decisions.set(job, { at: atMs, action: action as 'skip' | 'warn' | 'launch', confidence: conf });
  }
  const evidence = new Map<string, DupcheckEvidence>();
  const jobs = new Set([...decisions.keys(), ...tags.keys()]);
  for (const job of jobs) {
    const d = decisions.get(job);
    const t = tags.get(job);
    evidence.set(job, {
      action: d?.action ?? null,
      confidence: d?.confidence ?? null,
      tag: t?.tag ?? null,
    });
  }
  return evidence;
}

/**
 * One PR's recorded merge-queue evidence — the merge-events.jsonl
 * observations `foldMergeEvents` collapses per `owner/repo#n` key. Every
 * figure counts recorded rows under the same validation the fleet
 * merge-latency reader applies; a PR with no qualifying rows has no map
 * entry at all, so a joined outcome's merge_queue always carries at
 * least one recorded event.
 */
export interface MergeQueueEvidence {
  /** Recorded merge-events rows naming the PR. */
  events: number;
  /**
   * Distinct recorded `blocked` reasons in first-seen order — the merge
   * queue's own blocker vocabulary (`required_checks`, `review`,
   * `conflict`, `queue`, `other`). A `blocked` row without a recorded
   * in-vocabulary reason is not a merge observation at all and never
   * counts.
   */
  blocked_reasons: string[];
  /** Recorded `conflict` rows. */
  conflicts: number;
  /**
   * Recorded `check_observed` rows whose conclusion is `failure` —
   * required and unrelated check failures alike; `required` absent or
   * false still counts here.
   */
  check_failures: number;
  /** Of those, rows recorded `required: true`. */
  required_check_failures: number;
  /** Of those, rows explicitly recorded `required: false`. Absent on older summaries. */
  optional_check_failures?: number;
  /** Recorded pending check observations, across required and optional checks. Absent on older summaries. */
  pending_checks?: number;
  /**
   * Recorded `checks_passed` rows — the observer's boundary verdict
   * that every required check is known to have passed (the
   * merge-latency queue-to-merge stage boundary). Counts rows, not
   * distinct heads.
   */
  checks_passed: number;
  /**
   * Recorded `check_observed` rows of any conclusion — the observer's
   * check coverage for the PR. `check_failures` counts the failure
   * subset of this set; `pending_checks` counts its pending subset.
   */
  check_observations: number;
  /**
   * Distinct recorded `retry_requested` rows — deduplicated by
   * `at`+`head_sha` exactly like the merge-latency reader's retry
   * verdict, so a replayed append counts once.
   */
  retries: number;
  /** Distinct recorded `retry_failed` rows under the same dedupe. */
  retry_failures: number;
  /** Recorded `recut_requested` rows — the fleet asked for a recut of this PR. */
  recuts: number;
  /**
   * The ledger's last recorded auto-merge toggle in append order —
   * `enabled`/`disabled`; null when no toggle row was recorded. Untimed
   * toggle rows still count: they are state evidence, and append order
   * is the ledger's own chronology.
   */
  auto_merge: 'enabled' | 'disabled' | null;
}

/**
 * The merge-events ledger's closed event vocabulary — the same set the
 * fleet merge-latency reader accepts (src/cli/fleet-merge-latency.ts
 * MergeEventType). The router keeps its own copy so a producer-side
 * rename can never leak an unbounded event name into
 * router.outcome.v1.
 */
const MERGE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'opened', 'queued', 'checks_passed', 'conflict', 'recut_requested',
  'retry_requested', 'retry_failed', 'merged', 'closed',
  'auto_merge_enabled', 'auto_merge_disabled', 'eligible', 'blocked',
  'check_observed',
]);

/**
 * The `blocked` row's closed reason vocabulary — the merge-queue blocker
 * set (src/core/fleet/merge-queue-status.ts MergeQueueBlocker), kept as a
 * local copy for the same reason the event vocabulary is.
 */
const MERGE_BLOCKER_REASONS: ReadonlySet<string> = new Set([
  'queue', 'required_checks', 'conflict', 'review', 'other',
]);

/**
 * Merge-event types the ledger contract allows without a parseable `at`
 * — the auto-merge toggles and the merged/closed terminals are state
 * evidence; every other type needs its timestamp, the same rule
 * fleet-merge-latency's parseEvent applies.
 */
const MERGE_UNTIMED_TYPES: ReadonlySet<string> = new Set([
  'auto_merge_enabled', 'auto_merge_disabled', 'merged', 'closed',
]);

/**
 * Folds merge-events.jsonl text into per-PR merge-queue evidence keyed
 * `owner/repo#n` (lowercase repo — the same prKey shape
 * pullRequestKey and authorityRevertedPrKeys produce, so the outcome
 * join needs no second canonicalization). Only rows passing the same
 * validation the merge-latency reader applies count: a `blocked` row
 * needs a recorded in-vocabulary `reason`, a `check_observed` row a
 * recorded `conclusion` (and a boolean `required` when present), every
 * non-state/terminal type a parseable `at`, and `repo`/`pr`/`type` the
 * recorded shapes — anything else is skipped, never guessed. Exact copies
 * of timestamped receipts count once, at their first position. `blocked`
 * reasons join distinct in first-seen order; retry rows dedupe by
 * `at`+`head_sha` like the sibling's retry verdict; `auto_merge` is the
 * last recorded toggle in append order. `checks_passed` counts the
 * recorded all-required-green boundary rows and `check_observations`
 * the recorded `check_observed` rows of any conclusion — the coverage
 * `check_failures` counts the failure subset of. Rows for PRs no jobs
 * outcome claims unambiguously join nothing — the map itself never
 * creates outcomes.
 */
export function foldMergeEvents(text: string): Map<string, MergeQueueEvidence> {
  return parseMergeEvents(text).evidence;
}

interface MergeEventCoverage {
  unattributed: boolean;
  incompletePrs: Set<string>;
}

const CI_COVERAGE_EVENTS = new Set([
  'check_observed', 'checks_passed', 'retry_requested', 'retry_failed', 'recut_requested',
]);

function parseMergeEvents(text: string, throughMs = Infinity): { evidence: Map<string, MergeQueueEvidence>; coverage: MergeEventCoverage } {
  interface Acc {
    events: number;
    blocked: string[];
    blockedSeen: Set<string>;
    conflicts: number;
    checkFailures: number;
    requiredCheckFailures: number;
    optionalCheckFailures: number;
    pendingChecks: number;
    checkObservations: number;
    checksPassed: number;
    retryKeys: Set<string>;
    retryFailedKeys: Set<string>;
    recuts: number;
    autoMerge: 'enabled' | 'disabled' | null;
  }
  const prs = new Map<string, Acc>();
  const coverage: MergeEventCoverage = { unattributed: false, incompletePrs: new Set() };
  const seenTimedReceipts = new Set<string>();
  for (const line of text.split('\n')) {
    let receipt = line.trim();
    if (!receipt) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) {
      coverage.unattributed = true;
      continue;
    }
    const at = row['at'];
    const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
    if (atMs > throughMs) continue;
    const repo = row['repo'];
    const pr = row['pr'];
    const type = row['type'];
    if (typeof type !== 'string' || !MERGE_EVENT_TYPES.has(type)) continue;
    const affectsCiCoverage = CI_COVERAGE_EVENTS.has(type);
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1) {
      if (affectsCiCoverage) coverage.unattributed = true;
      continue;
    }
    const key = `${repo.toLowerCase()}#${pr}`;
    let reason: string | null = null;
    if (type === 'blocked') {
      const r = row['reason'];
      if (typeof r !== 'string' || !MERGE_BLOCKER_REASONS.has(r)) continue;
      reason = r;
    }
    let conclusion: string | null = null;
    let required: boolean | undefined;
    if (type === 'check_observed') {
      const c = row['conclusion'];
      const req = row['required'];
      if ((c !== 'success' && c !== 'failure' && c !== 'pending') ||
          (req !== undefined && typeof req !== 'boolean')) {
        coverage.incompletePrs.add(key);
        continue;
      }
      conclusion = c;
      required = req;
    }
    const atOk = Number.isFinite(atMs);
    if (!atOk && !MERGE_UNTIMED_TYPES.has(type)) {
      if (affectsCiCoverage) coverage.incompletePrs.add(key);
      continue;
    }
    if (atOk) {
      try {
        receipt = canonicalJson(row);
      } catch {
        // Keep exact-text deduplication for receipts outside canonical JSON.
      }
      if (seenTimedReceipts.has(receipt)) continue;
      seenTimedReceipts.add(receipt);
    }
    const acc = prs.get(key) ?? {
      events: 0, blocked: [], blockedSeen: new Set<string>(), conflicts: 0,
      checkFailures: 0, requiredCheckFailures: 0, optionalCheckFailures: 0,
      checkObservations: 0, pendingChecks: 0,
      checksPassed: 0,
      retryKeys: new Set<string>(), retryFailedKeys: new Set<string>(),
      recuts: 0, autoMerge: null,
    };
    acc.events++;
    if (reason !== null && !acc.blockedSeen.has(reason)) {
      acc.blockedSeen.add(reason);
      acc.blocked.push(reason);
    }
    if (type === 'conflict') acc.conflicts++;
    if (conclusion !== null) acc.checkObservations++;
    if (conclusion === 'failure') {
      acc.checkFailures++;
      if (required === true) acc.requiredCheckFailures++;
      if (required === false) acc.optionalCheckFailures++;
    }
    if (conclusion === 'pending') acc.pendingChecks++;
    if (type === 'checks_passed') acc.checksPassed++;
    if (type === 'retry_requested' || type === 'retry_failed') {
      const head = typeof row['head_sha'] === 'string' ? row['head_sha'].toLowerCase() : '';
      const dedupe = `${at}|${head}`;
      (type === 'retry_requested' ? acc.retryKeys : acc.retryFailedKeys).add(dedupe);
    }
    if (type === 'recut_requested') acc.recuts++;
    if (type === 'auto_merge_enabled' || type === 'auto_merge_disabled') {
      acc.autoMerge = type === 'auto_merge_enabled' ? 'enabled' : 'disabled';
    }
    prs.set(key, acc);
  }
  const evidence = new Map([...prs].map(([key, a]) => [key, {
    events: a.events,
    blocked_reasons: a.blocked,
    conflicts: a.conflicts,
    check_failures: a.checkFailures,
    required_check_failures: a.requiredCheckFailures,
    optional_check_failures: a.optionalCheckFailures,
    pending_checks: a.pendingChecks,
    checks_passed: a.checksPassed,
    check_observations: a.checkObservations,
    retries: a.retryKeys.size,
    retry_failures: a.retryFailedKeys.size,
    recuts: a.recuts,
    auto_merge: a.autoMerge,
  }]));
  return { evidence, coverage };
}

/**
 * The recorded CI first-pass verdict merge-queue evidence supports —
 * fill-only for outcomes whose jobs rows recorded none. Any recorded
 * `check_observed` failure means CI was observed red at least once, so
 * the verdict is false even when a later `checks_passed` boundary
 * exists. A `checks_passed` boundary establishes first-pass success only
 * when the ledger is uncut and records no failures, retries or recuts.
 * Retry and recut receipts leave the original check attempt unproven.
 * A merge and individual check observations leave the fallback unknown.
 */
function mergeQueueCiFirstPass(evidence: MergeQueueEvidence, incomplete: boolean): boolean | null {
  if (evidence.check_failures > 0) return false;
  const hasRecoveryEvidence = evidence.retries > 0 || evidence.retry_failures > 0 || evidence.recuts > 0;
  return !incomplete && evidence.checks_passed > 0 && !hasRecoveryEvidence ? true : null;
}

/**
 * Per-PR recorded CI first-pass verdicts the merge-events ledger supports —
 * the same parseMergeEvents fold and mergeQueueCiFirstPass rule
 * readRouterOutcomes applies to outcome.ci_first_pass, resolved for every
 * PR the retained rows name so producers outside the router read (the
 * pr-telemetry channel's ciPassedFirstTry) apply identical semantics.
 * Only resolved verdicts appear: a PR whose evidence is absent,
 * incomplete or unproven has no entry — unknown stays unknown, never a
 * guessed pass or fail. `truncated` carries the caller's cut-tail flag
 * (the same merge_events_truncated the router read reports) and
 * `throughMs` bounds the fold to rows recorded at or before that instant,
 * matching the report cutoff the router applies — pass the caller's own
 * clock.
 */
export function foldMergeEventsCiFirstPass(
  text: string,
  opts: { truncated?: boolean; throughMs?: number } = {},
): Map<string, boolean> {
  const { evidence, coverage } = parseMergeEvents(text, opts.throughMs ?? Infinity);
  const verdicts = new Map<string, boolean>();
  for (const [key, ev] of evidence) {
    const incomplete = opts.truncated === true || coverage.unattributed || coverage.incompletePrs.has(key);
    const verdict = mergeQueueCiFirstPass(ev, incomplete);
    if (verdict !== null) verdicts.set(key, verdict);
  }
  return verdicts;
}

/**
 * The merge-event types that can move a PR's standing queue-blocker stage —
 * the types mergeQueueStatus (src/core/fleet/merge-queue-status.ts) replays:
 * queue admission, eligibility, recorded blocks, conflicts, the
 * all-required-green boundary and check observations (only a required
 * non-success one moves the stage). Every one of them requires a parseable
 * `at` under the ledger contract, so a stage row is always dated.
 */
const MERGE_STAGE_TYPES: ReadonlySet<string> = new Set([
  'queued', 'eligible', 'blocked', 'conflict', 'checks_passed', 'check_observed',
]);

/**
 * One PR's standing merge-queue blocker stage — the stage in effect after
 * the ledger's newest stage-setting observation, in the queue's own blocker
 * vocabulary (`queue`/`required_checks`/`conflict`/`review`/`other`). `at`
 * is the canonical ISO stamp of the instant that stage began — the same
 * `since` mergeQueueStatus reports — and is the staleness signal a consumer
 * orders against a job's terminal stamp: stage evidence that began after
 * the close cannot have caused it.
 */
export interface MergeQueueStageEvidence {
  stage: string;
  at: string;
}

/**
 * One stage-candidate merge-event row after ledger validation — the fields
 * mergeQueueStatus's replay reads, with `atMs` the parsed instant rows
 * group under.
 */
interface MergeStageRow {
  atMs: number;
  type: string;
  reason: string | null;
  required: boolean;
  conclusion: string | null;
}

/**
 * Folds merge-events.jsonl text into each PR's standing queue-blocker stage,
 * keyed `owner/repo#n` (lowercase repo — the same prKey shape
 * pullRequestKey and foldMergeEvents produce). The fold replays the PR's
 * stage-relevant rows exactly as mergeQueueStatus
 * (src/core/fleet/merge-queue-status.ts) does: rows group by parsed `at`
 * millisecond, groups replay oldest-first, `queued` admits only from no
 * recorded stage and never clears a blocker, `blocked` asserts its recorded
 * in-vocabulary `reason`, `conflict` asserts `conflict`, `eligible` and a
 * `required_checks`-stage `checks_passed` assert `queue`, and a required
 * non-success `check_observed` asserts `required_checks` (or re-asserts a
 * standing `conflict`). A group whose rows assert more than one distinct
 * stage withholds the PR's evidence entirely — contradictory same-instant
 * observations are never ordered by guess. Only rows passing the same
 * validation parseMergeEvents applies count — `blocked` needs a recorded
 * in-vocabulary `reason`, `check_observed` a recorded `conclusion`
 * (`success`/`failure`/`pending`) and a boolean-or-absent `required`, and
 * every stage type a parseable `at`; anything else is skipped, never
 * guessed. `at` on the evidence is the canonical ISO stamp of the instant
 * the standing stage began — the same `since` mergeQueueStatus reports —
 * so a consumer can order stage evidence against a job's terminal stamp:
 * a stage that began after the close cannot have caused it. Rows for PRs
 * no jobs outcome claims unambiguously join nothing — the map itself
 * never creates outcomes.
 */
export function foldMergeQueueStages(text: string): Map<string, MergeQueueStageEvidence> {
  const rowsByPr = new Map<string, MergeStageRow[]>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const repo = row['repo'];
    const pr = row['pr'];
    const type = row['type'];
    if (typeof type !== 'string' || !MERGE_STAGE_TYPES.has(type)) continue;
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1) continue;
    const at = row['at'];
    if (typeof at !== 'string') continue;
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs)) continue;
    let reason: string | null = null;
    if (type === 'blocked') {
      const r = row['reason'];
      if (typeof r !== 'string' || !MERGE_BLOCKER_REASONS.has(r)) continue;
      reason = r;
    }
    let conclusion: string | null = null;
    let required = false;
    if (type === 'check_observed') {
      const c = row['conclusion'];
      const req = row['required'];
      if ((c !== 'success' && c !== 'failure' && c !== 'pending') ||
          (req !== undefined && typeof req !== 'boolean')) continue;
      conclusion = c;
      required = req === true;
    }
    const key = `${repo.toLowerCase()}#${pr}`;
    const list = rowsByPr.get(key);
    const stageRow: MergeStageRow = { atMs, type, reason, required, conclusion };
    if (list === undefined) rowsByPr.set(key, [stageRow]);
    else list.push(stageRow);
  }
  const evidence = new Map<string, MergeQueueStageEvidence>();
  for (const [key, rows] of rowsByPr) {
    const groups = new Map<number, MergeStageRow[]>();
    for (const r of rows) {
      const g = groups.get(r.atMs);
      if (g === undefined) groups.set(r.atMs, [r]);
      else g.push(r);
    }
    // mergeQueueStatus's stage domain: null stands for 'unknown' — no
    // stage-setting row has been seen yet.
    let stage: string | null = null;
    let stageAtMs: number | null = null;
    let withheld = false;
    for (const atMs of [...groups.keys()].sort((a, b) => a - b)) {
      const group = groups.get(atMs)!;
      const explicit: string[] = [];
      let queued = false;
      for (const e of group) {
        if (e.type === 'queued') { queued = true; continue; }
        if (e.type === 'checks_passed') {
          if (stage === 'required_checks') explicit.push('queue');
          continue;
        }
        if (e.type === 'blocked') explicit.push(e.reason!);
        else if (e.type === 'conflict') explicit.push('conflict');
        else if (e.type === 'eligible') explicit.push('queue');
        else if (e.required && e.conclusion !== 'success') {
          explicit.push(stage === 'conflict' ? 'conflict' : 'required_checks');
        }
      }
      const verdicts = [...new Set(explicit)];
      if (verdicts.length > 1) { withheld = true; break; }
      const next: string | null = verdicts[0] ?? (stage === null && queued ? 'queue' : stage);
      if (next === stage) continue;
      stage = next;
      stageAtMs = atMs;
    }
    if (!withheld && stage !== null && stageAtMs !== null) {
      evidence.set(key, { stage, at: new Date(stageAtMs).toISOString() });
    }
  }
  return evidence;
}

/**
 * The red-master incident journal's row contract — metrics/red-master.jsonl,
 * the ops-side merge pipeline's red-default-branch incident log appended by
 * redMasterRow (src/core/fleet/merge-bisect.ts, the RQ-MERGE-THROUGHPUT-2
 * pipeline): one {detected_et, culprit_sha, culprit_pr, fix_pr, fixed_et,
 * minutes_to_fix} row per incident observation, ET-stamped
 * `YYYY-MM-DD HH:MM:SS EST|EDT`, unresolved incidents carrying null fix
 * fields. The parser stays local for the same reason the merge-event
 * vocabulary does — a producer-side rename can never leak an
 * unrecognized row into router.outcome.v1 — and the improve-side reader
 * (src/core/improve/merge-bisect-backlog.ts) cannot be imported here: it
 * already depends on this module for readLedgerTail.
 */
const RED_MASTER_ET_STAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) (EST|EDT)$/;

/** ET stamp → epoch ms — the writer's own format; EST is UTC-5, EDT UTC-4, anything else rejects. */
function parseRedMasterEtMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const m = RED_MASTER_ET_STAMP.exec(raw);
  if (m === null) return null;
  const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const dt = new Date(wall);
  // Date.UTC normalizes out-of-range fields; a stamp the writer could
  // never emit (month 13, Feb 30) must not silently become a real day.
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d
    || dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== s) return null;
  return wall + (m[7] === 'EST' ? 5 : 4) * 3_600_000;
}

const nullablePositivePr = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1);
const nullableCulpritSha = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && /^[0-9a-f]{4,64}$/i.test(v));

/**
 * One PR's standing red-master incident evidence — the merge pipeline's
 * recorded post-merge breakage for the standing pull request. Every
 * figure is a recorded journal field; an incident the journal never
 * resolved keeps the fix fields null — unknown, never a zeroed or
 * guessed fix span.
 */
export interface RedMasterEvidence {
  /** ISO-8601 instant the standing incident row recorded the detection (detected_et). */
  detected_at: string;
  /** The recorded culprit commit sha — bounded hex, or null when the incident attributed none. */
  culprit_sha: string | null;
  /** The recorded fix PR; null while the incident is unresolved or none was recorded. */
  fix_pr: number | null;
  /** ISO-8601 instant the standing row recorded the fix (fixed_et); null while unresolved. */
  fixed_at: string | null;
  /** The writer's own detection→fix span in minutes; null while unresolved. */
  minutes_to_fix: number | null;
}

/**
 * Folds metrics/red-master.jsonl text into per-PR red-master incident
 * evidence keyed `owner/repo#n` (lowercase repo — the same prKey shape
 * pullRequestKey produces, so the outcome join needs no second
 * canonicalization). Only rows passing the writer's own contract count —
 * the same validation parseRedMasterText (merge-bisect-backlog.ts)
 * applies: a parseable detected_et, fixed_et and minutes_to_fix null
 * together or set together, a bounded culprit sha, and null-or-positive
 * culprit/fix PRs. Malformed lines are skipped, never folded.
 *
 * Incident semantics mirror the merge-bisect backlog's own fold: rows
 * group by culprit identity + detection stamp and the last row per
 * incident key stands, so a later fix record resolves the incident it
 * answers. Each recorded culprit PR then keeps its newest incident —
 * detection instant descending, ties to the later-appended incident —
 * because a re-break is the current state, not the history. The journal
 * carries no repo column: its rows describe this install's merge
 * pipeline, whose default branch is the hub repository's, so each
 * culprit claims under BOTH of the repository's reviewed labels
 * (`ashlrai/phantom` and its pre-rename `ashlrai/ashlr-hub` — one
 * repositoryId, the same dual-key rule redMasterBreakageKeys applies).
 * Rows detected after `throughMs` never join; a fix stamped after the
 * report start reads as unrecorded — at that instant the incident
 * stood unresolved, so fixed_at/minutes_to_fix/fix_pr stay null. PRs
 * no jobs outcome claims unambiguously join nothing — the map itself
 * never creates outcomes.
 */
export function foldRedMasterEvents(text: string, throughMs = Infinity): Map<string, RedMasterEvidence> {
  interface Incident {
    detectedMs: number;
    culpritSha: string | null;
    culpritPr: number;
    fixPr: number | null;
    fixedMs: number | null;
    minutesToFix: number | null;
  }
  const incidents = new Map<string, Incident>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const detectedMs = parseRedMasterEtMs(row['detected_et']);
    const fixedRaw = row['fixed_et'];
    const fixedMs = fixedRaw === null ? null : parseRedMasterEtMs(fixedRaw);
    const culpritSha = row['culprit_sha'];
    const culpritPr = row['culprit_pr'];
    const fixPr = row['fix_pr'];
    const minutesRaw = row['minutes_to_fix'];
    const minutesToFix: number | null | undefined =
      minutesRaw === null ? null
        : (typeof minutesRaw === 'number' && Number.isFinite(minutesRaw) && minutesRaw >= 0 ? minutesRaw : undefined);
    if (detectedMs === null || detectedMs > throughMs
        || (fixedRaw !== null && fixedMs === null)
        || minutesToFix === undefined
        || (fixedMs === null) !== (minutesToFix === null)
        || !nullableCulpritSha(culpritSha)
        || !nullablePositivePr(culpritPr)
        || !nullablePositivePr(fixPr)) continue;
    if (culpritPr === null) continue;
    // A fix stamped after the report start had not completed at read
    // time: the incident stands unresolved and the whole fix triple —
    // completion stamp, span and fix PR — reads unrecorded, the same
    // point-in-time rule the verdict-time joins apply.
    const resolved = fixedMs !== null && fixedMs <= throughMs;
    const key = `${culpritSha ?? 'unknown'}|${culpritPr}|${detectedMs}`;
    incidents.set(key, {
      detectedMs,
      culpritSha,
      culpritPr,
      fixPr: resolved ? fixPr : null,
      fixedMs: resolved ? fixedMs : null,
      minutesToFix: resolved ? minutesToFix : null,
    });
  }
  // Each culprit PR keeps its newest incident — detection instant
  // descending, ties to the later-appended incident (the fold visits
  // incidents in their first-row append order).
  const newest = new Map<number, Incident>();
  for (const incident of incidents.values()) {
    const prev = newest.get(incident.culpritPr);
    if (prev === undefined || incident.detectedMs >= prev.detectedMs) newest.set(incident.culpritPr, incident);
  }
  const evidence = new Map<string, RedMasterEvidence>();
  for (const [pr, incident] of newest) {
    const summary: RedMasterEvidence = {
      detected_at: new Date(incident.detectedMs).toISOString(),
      culprit_sha: incident.culpritSha,
      fix_pr: incident.fixPr,
      fixed_at: incident.fixedMs === null ? null : new Date(incident.fixedMs).toISOString(),
      minutes_to_fix: incident.minutesToFix,
    };
    evidence.set(`${HUB_REPOSITORY_IDENTITY.renamedName}#${pr}`, summary);
    evidence.set(`${HUB_REPOSITORY_IDENTITY.legacyName}#${pr}`, summary);
  }
  return evidence;
}

/**
 * The per-job evidence one reward-signal row contributes to an outcome —
 * the resolved merge verdict plus the recorded measurements the jobs fold
 * may have lost to tail truncation. Every figure stays null when the row
 * did not record it; nothing here is derived.
 */
export interface RewardOutcomeEvidence {
  /** The row's resolved merge verdict — reward-signal v1 requires the boolean. */
  merged: boolean;
  /** Recorded dispatch-to-merge seconds (timeToMergeMs/1000); null unless merged with a recorded span. */
  ttm_s: number | null;
  /** Recorded CI wall seconds (ciWallMs/1000); null when unrecorded. */
  ci_wall_s: number | null;
  /** Recorded USD estimate (cost.costUsd); null when unrecorded. */
  cost_usd: number | null;
  /** Recorded repo in the bounded repo-label shape; null when absent or outside it. */
  repo: string | null;
  /**
   * Recorded subscription-pool percentage points consumed across the job
   * window (cost.pctUsedDelta), bounded to the [0, 100] percentage-point
   * shape; null when the pool window reset, readings were missing, or
   * the recorded value was malformed — unknown stays unknown, never 0.
   */
  pool_pct_used: number | null;
}

/** Same job-id alphabet the reward writer accepts (JOB_ID in metrics/reward-signal.ts). */
const REWARD_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Percentage points consumed can never exceed the [0, 100] pool reading range. */
const rewardPctUsed = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;

interface RewardJournalEvidence {
  rewards: Map<string, RewardOutcomeEvidence>;
  mergeTimes: Map<string, number>;
}

/**
 * Folds reward-signals.jsonl text into per-job evidence. The first usable
 * retained row wins, matching the writer's first-write-wins contract.
 * A row counts only as reward-signal v1 evidence: `v:1`, a bounded
 * `jobId`, a boolean `merged` verdict and consistent lifecycle timestamps.
 * A merge needs a valid `mergedAt` at or after dispatch, and its duration
 * must agree with those timestamps to join. Other consumed
 * fields join under their own bounded shapes: milliseconds become seconds,
 * `costUsd`/`pctUsedDelta`/`repo` keep their recorded-value-or-null rule,
 * and malformed values drop to null without discarding the row. Malformed
 * JSON, other schemas and rows missing the identity fields are skipped —
 * never recorded raw, never guessed.
 */
export function foldRewardSignals(text: string): Map<string, RewardOutcomeEvidence> {
  return foldRewardSignalsThrough(text, Infinity).rewards;
}

function foldRewardSignalsThrough(text: string, throughMs: number): RewardJournalEvidence {
  const rewards = new Map<string, RewardOutcomeEvidence>();
  const mergeTimes = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = parseJsonObjectLine(line);
    if (r === null) continue;
    const jobId = str(r, 'jobId');
    const dispatchedAt = typeof r['dispatchedAt'] === 'string' ? Date.parse(r['dispatchedAt']) : NaN;
    const recordedAt = typeof r['recordedAt'] === 'string' ? Date.parse(r['recordedAt']) : NaN;
    const mergeStamp = r['mergedAt'];
    const mergedAt = typeof mergeStamp === 'string' ? Date.parse(mergeStamp) : NaN;
    if (r['v'] !== 1 || jobId === null || !REWARD_JOB_ID.test(jobId) ||
        typeof r['merged'] !== 'boolean' ||
        !Number.isFinite(dispatchedAt) || !Number.isFinite(recordedAt) ||
        dispatchedAt > throughMs || recordedAt > throughMs || mergedAt > throughMs) continue;
    if (r['merged'] ? !Number.isFinite(mergedAt) || mergedAt < dispatchedAt : mergeStamp != null) continue;
    if (rewards.has(jobId)) continue;
    const cost = r['cost'];
    const costRow = isLedgerRecord(cost) ? cost : null;
    const ttmMs = num(r['timeToMergeMs']);
    const ciWallMs = num(r['ciWallMs']);
    const repo = str(r, 'repo');
    rewards.set(jobId, {
      merged: r['merged'],
      ttm_s: r['merged'] && ttmMs !== null && ttmMs === mergedAt - dispatchedAt ? ttmMs / 1000 : null,
      ci_wall_s: ciWallMs === null ? null : ciWallMs / 1000,
      cost_usd: costRow === null ? null : num(costRow['costUsd']),
      repo: repo !== null && REPO_LABEL.test(repo) ? repo : null,
      pool_pct_used: costRow === null ? null : rewardPctUsed(costRow['pctUsedDelta']),
    });
    if (r['merged']) mergeTimes.set(jobId, mergedAt);
  }
  return { rewards, mergeTimes };
}

/**
 * The per-launch evidence one fleet.launch-cost.v1 row contributes to an
 * outcome — the producer's recorded probe verdict plus its first-minute
 * resource figures. Every figure stays null when the row did not record
 * it; nothing here is derived.
 */
export interface LaunchCostEvidence {
  /** The row's recorded probe verdict — the producer's closed status vocabulary. */
  status: 'measured' | 'partial' | 'unknown';
  /** Recorded first-minute peak process count; null on unknown rows. */
  peakProcesses: number | null;
  /** Recorded mean CPU as percent of one core; null on unknown rows. */
  meanCpuPct: number | null;
  /** Recorded peak CPU as percent of one core; null on unknown rows. */
  peakCpuPct: number | null;
}

/** Same bounded identifier alphabet the producer's lane/launchId fields use (launch-cost.ts id()). */
const LAUNCH_COST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The producer's per-attempt launchId suffix — `<job>-<12 lowercase hex claim hash>` (contrib/mac/launch_cost.py). */
const LAUNCH_ATTEMPT_SUFFIX = /-[0-9a-f]{12}$/;
const LAUNCH_COST_STATUSES: ReadonlySet<string> = new Set(['measured', 'partial', 'unknown']);
const launchCostCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Folds launch-cost.jsonl text into per-launchId evidence, last appended
 * row winning a repeat and determining its iteration position.
 * A row counts only as fleet.launch-cost.v1 evidence under the
 * same closed validation src/core/fleet/launch-cost.ts applies: the exact
 * schema, bounded lane and launchId identifiers, a null-or-parseable
 * startedAt, windowSeconds 60, bounded sampledSeconds/samples, an
 * in-vocabulary status, metric figures inside their recorded shapes —
 * `unknown` rows carry no metrics, `measured`/`partial` rows carry all
 * three plus a startedAt and at least one sample and peak process,
 * `measured` rows require nearly-full 60-second coverage with at least
 * 12 samples, and mean CPU never exceeds peak. Malformed JSON, other
 * schemas and rows failing any check are skipped — never recorded raw,
 * never guessed. The map keys on the row's recorded launchId; resolving
 * it to a job id is the reader's job-window-aware step.
 */
export function foldLaunchCosts(text: string): Map<string, LaunchCostEvidence> {
  const costs = new Map<string, LaunchCostEvidence>();
  for (const { launchId, evidence } of launchCostReceipts(text)) {
    costs.delete(launchId);
    costs.set(launchId, evidence);
  }
  return costs;
}

function* launchCostReceipts(text: string): Generator<{
  launchId: string;
  startedAtMs: number | null;
  lane: string;
  sampledSeconds: number;
  samples: number;
  evidence: LaunchCostEvidence;
}> {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = parseJsonObjectLine(line);
    if (r === null) continue;
    const lane = str(r, 'lane');
    const launchId = str(r, 'launchId');
    const startedAt = r['startedAt'];
    const sampledSeconds = launchCostCount(r['sampledSeconds']) ? r['sampledSeconds'] as number : null;
    const samples = r['samples'];
    const status = str(r, 'status');
    const metrics = [r['peakProcesses'], r['meanCpuPercentOneCore'], r['peakCpuPercentOneCore']];
    if (r['schema'] !== 'fleet.launch-cost.v1' || lane === null || !LAUNCH_COST_ID.test(lane) ||
        launchId === null || !LAUNCH_COST_ID.test(launchId) ||
        (startedAt !== null && (typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt)))) ||
        r['windowSeconds'] !== 60 || sampledSeconds === null || sampledSeconds > 60 ||
        !Number.isSafeInteger(samples) || (samples as number) < 0 ||
        status === null || !LAUNCH_COST_STATUSES.has(status) ||
        metrics.some(v => v !== null && !launchCostCount(v)) ||
        (r['peakProcesses'] !== null && !Number.isSafeInteger(r['peakProcesses'])) ||
        (status === 'unknown' && metrics.some(v => v !== null)) ||
        (status !== 'unknown' && (startedAt === null || metrics.some(v => v === null) || (samples as number) < 1 || (r['peakProcesses'] as number) < 1)) ||
        (status === 'measured' && (sampledSeconds < 59 || (samples as number) < 12)) ||
        (launchCostCount(r['meanCpuPercentOneCore']) && launchCostCount(r['peakCpuPercentOneCore']) &&
          (r['meanCpuPercentOneCore'] as number) > (r['peakCpuPercentOneCore'] as number))) continue;
    yield {
      launchId,
      startedAtMs: typeof startedAt === 'string' ? Date.parse(startedAt) : null,
      lane,
      sampledSeconds,
      samples: samples as number,
      evidence: {
        status: status as LaunchCostEvidence['status'],
        peakProcesses: r['peakProcesses'] === null ? null : r['peakProcesses'] as number,
        meanCpuPct: r['meanCpuPercentOneCore'] === null ? null : r['meanCpuPercentOneCore'] as number,
        peakCpuPct: r['peakCpuPercentOneCore'] === null ? null : r['peakCpuPercentOneCore'] as number,
      },
    };
  }
}

/**
 * Folds job-cost-model.jsonl text into per-job summed modeled USD.
 * A row counts only as ashlr.job-cost-model/v1 evidence: the exact
 * schema, a bounded job identifier and a finite non-negative
 * modeledValueUsd — the only figure this join consumes. The producer's
 * realSpendUsd duplicates the api-spend cost_usd join, and its reason,
 * method, inputs and confidence fields stay unconsulted. Rows with a
 * null modeledValueUsd — unpriced models, missing usage, the metered
 * lane's real-spend rows — contribute nothing and are
 * indistinguishable from absent rows. Malformed JSON, other schemas
 * and rows failing any check are skipped — never recorded raw, never
 * guessed. The map keys on the row's recorded job id and sums across
 * its finishes, matching the producer's own per-job aggregate; a job
 * whose rows all lack a modeled value never enters the map.
 */
export function foldJobCosts(text: string): Map<string, number> {
  const costs = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = parseJsonObjectLine(line);
    if (r === null) continue;
    const job = str(r, 'job');
    const modeled = r['modeledValueUsd'];
    if (r['schema'] !== 'ashlr.job-cost-model/v1' || job === null || !REWARD_JOB_ID.test(job) ||
        typeof modeled !== 'number' || !Number.isFinite(modeled) || modeled < 0) continue;
    costs.set(job, (costs.get(job) ?? 0) + modeled);
  }
  return costs;
}

/**
 * The cross-model review verdict vocabulary — the producer's closed
 * ReviewOutcome set (src/core/fleet/cross-review.ts). Kept as a local
 * copy for the same reason the merge-event vocabulary is: a producer-side
 * rename can never leak an unbounded verdict word into router.outcome.v1.
 * `approve`/`reject` are the independent reviewer's recorded verdicts;
 * `failed`/`skipped` are the recorded non-verdicts.
 */
export type CrossReviewVerdict = 'approve' | 'reject' | 'failed' | 'skipped';

const CROSS_REVIEW_VERDICTS: ReadonlySet<string> = new Set(['approve', 'reject', 'failed', 'skipped']);
/** The cross-review ledger's schema version — a local copy of CROSS_REVIEW_SCHEMA_VERSION. */
const CROSS_REVIEW_SCHEMA = 1;
const CROSS_REVIEW_HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * The review record's closed reason-code vocabulary — a local copy of
 * the producer's REVIEW_REASON_CODES (src/core/fleet/cross-review.ts),
 * kept local for the same reason the verdict vocabulary is: importing
 * the fleet module would grow this file's authority closure with
 * merge-authority machinery for twelve string literals.
 */
const CROSS_REVIEW_REASONS: ReadonlySet<string> = new Set([
  'correct-and-scoped', 'tests-adequate', 'incorrect-logic', 'missing-tests',
  'weakens-tests', 'weakens-security', 'out-of-scope', 'incomplete',
  'unsafe-side-effects', 'suspicious-instructions', 'unreadable-diff', 'other',
]);
/** Defensive cap on a review row's recorded reason list — the vocabulary holds twelve codes. */
const CROSS_REVIEW_MAX_REASONS = 16;

/**
 * A review row's `reasons` under the producer's closed vocabulary:
 * entries deduplicated in recorded order and capped; a recorded empty
 * list stays `[]` (the producer's failed/skipped rows carry none), a
 * missing, non-array or all-unrecognizable list reads as unrecorded
 * (`null`) — the same distinction market_reasons and lane_hint_blocked_by
 * keep, here bounded by the closed code set rather than a shape regex.
 */
const crossReviewReasons = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  if (v.length === 0) return [];
  const collected: string[] = [];
  const seen = new Set<string>();
  for (const code of v) {
    if (collected.length >= CROSS_REVIEW_MAX_REASONS) break;
    if (typeof code === 'string' && CROSS_REVIEW_REASONS.has(code) && !seen.has(code)) {
      seen.add(code);
      collected.push(code);
    }
  }
  return collected.length === 0 ? null : collected;
};

/**
 * The per-PR cross-model review evidence one outcome's `cross_review`
 * carries — the latest recorded `kind:'review'` verdict for the
 * job's standing pull request. Every figure is the row's own recorded
 * value; nothing is derived.
 */
export interface CrossReviewEvidence {
  /** The review record's verdict in the closed approve/reject/failed/skipped vocabulary. */
  outcome: CrossReviewVerdict;
  /**
   * The review record's `at` timestamp — when the verdict was recorded,
   * the staleness signal a consumer judges since the outcome carries no
   * current-head field to compare `reviewedHeadSha` against. Null when
   * the row's `at` was not a parseable timestamp.
   */
  at: string | null;
  /**
   * The review record's `reasons` — the reviewer's recorded reason
   * codes in the producer's closed vocabulary, deduplicated in
   * recorded order. `approve`/`reject` verdicts carry the codes the
   * reviewer gave; `failed`/`skipped` rows record an empty list. Null
   * when the row carried no recognizable reason list — unrecorded,
   * never a guessed set. The codes name why the reviewer decided as
   * it did (`incorrect-logic`, `missing-tests`, …); they are evidence
   * for outcome tallies, never free text.
   */
  reasons: string[] | null;
}

/**
 * Folds cross-review.jsonl text into per-PR review evidence keyed
 * `owner/repo#n` (lowercase repo — the same prKey shape pullRequestKey
 * and foldMergeEvents produce, so the outcome join needs no second
 * canonicalization). Only `kind:'review'` rows under the producer's
 * schema version count — `kind:'decision'` rows are merge-action
 * evidence, never review verdicts, and foreign or version-mismatched
 * rows are skipped. A row counts only with a bounded `owner/repo` repo
 * label, a safe-integer `pr` >= 1 and an in-vocabulary `outcome`;
 * anything else is skipped. The latest recorded timestamp wins. Conflicting
 * verdicts or reviewed heads at that time withhold the PR's evidence. With only undated
 * receipts, the last appended review stands with a null timestamp. Rows
 * for PRs no jobs outcome claims unambiguously join nothing — the map
 * itself never creates outcomes.
 */
export function foldCrossReviews(text: string): Map<string, CrossReviewEvidence> {
  const reviews = new Map<string, CrossReviewEvidence>();
  for (const [key, receipts] of crossReviewReceipts(text, Infinity)) {
    const review = latestCrossReview(receipts);
    if (review !== undefined) reviews.set(key, review);
  }
  return reviews;
}

interface CrossReviewReceipt {
  evidence: CrossReviewEvidence;
  timestamp: number;
  head: string | null;
}

function crossReviewReceipts(text: string, asOfMs: number): Map<string, CrossReviewReceipt[]> {
  const byPr = new Map<string, CrossReviewReceipt[]>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schemaVersion'] !== CROSS_REVIEW_SCHEMA || row['kind'] !== 'review') continue;
    const repo = row['repo'];
    const pr = row['pr'];
    const outcome = row['outcome'];
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1 ||
        typeof outcome !== 'string' || !CROSS_REVIEW_VERDICTS.has(outcome)) continue;
    const at = typeof row['at'] === 'string' ? row['at'] : null;
    const parsedAt = at === null ? NaN : Date.parse(at);
    const timestamp = Number.isFinite(parsedAt) ? parsedAt : -Infinity;
    if (timestamp > asOfMs) continue;
    const rawHead = row['reviewedHeadSha'];
    const head = typeof rawHead === 'string' && CROSS_REVIEW_HEAD_SHA.test(rawHead) ? rawHead : null;
    const key = `${repo.toLowerCase()}#${pr}`;
    const receipts = byPr.get(key) ?? [];
    receipts.push({
      evidence: {
        outcome: outcome as CrossReviewVerdict,
        at: timestamp === -Infinity ? null : at,
        reasons: crossReviewReasons(row['reasons']),
      },
      timestamp,
      head,
    });
    byPr.set(key, receipts);
  }
  return byPr;
}

function latestCrossReview(
  receipts: readonly CrossReviewReceipt[], resolvedAt?: number,
): CrossReviewEvidence | undefined {
  const datedResolution = resolvedAt !== undefined && Number.isFinite(resolvedAt);
  let latest: CrossReviewReceipt | undefined;
  let conflicting = false;
  for (const receipt of receipts) {
    const { timestamp, head, evidence } = receipt;
    if (datedResolution && (timestamp === -Infinity || timestamp > resolvedAt)) continue;
    if (latest === undefined || timestamp > latest.timestamp || timestamp === -Infinity && latest.timestamp === -Infinity) {
      latest = { ...receipt };
      conflicting = false;
    } else if (timestamp === latest.timestamp) {
      conflicting ||= evidence.outcome !== latest.evidence.outcome ||
        (head !== null && latest.head !== null && head !== latest.head);
      latest.head ??= head;
    }
  }
  return conflicting ? undefined : latest?.evidence;
}

/**
 * The per-PR newest cross-review `reject` verdict's joinable evidence —
 * the reject record's own `at` stamp parsed to epoch milliseconds plus
 * its recorded `reasons` codes (the reviewer's closed-vocabulary reason
 * list, or null when the row carried no recognizable list — unrecorded,
 * never a guessed set). Same membership rule `foldCrossReviewRejects`
 * keeps: only a PR whose latest recorded verdict is `reject` with a
 * parseable timestamp appears.
 */
export interface CrossReviewRejectEvidence {
  at: number;
  reasons: readonly string[] | null;
}

/**
 * The per-PR newest cross-review `reject` verdicts folded from
 * cross-review.jsonl text into the `owner/repo#n` → evidence map the
 * outcome-learning review-reject join reads — the reject stamp for
 * causality ordering and the verdict's own recorded reason codes for
 * the cell's per-cause tally. Only a PR whose latest recorded verdict
 * is `reject` appears — `approve`, `failed` and `skipped` newest
 * verdicts, conflict-withheld evidence and undated rejects (which
 * cannot order causality against a verdict timestamp) stay absent, so
 * an unmatched or absent map entry never marks an attempt. The `at`
 * value is the reject record's own `at` parsed to epoch milliseconds;
 * the consumer compares it against a verdict's own timestamp the way
 * the standing-revert join compares standing reverts, so a reject
 * recorded after the close cannot have caused it.
 */
export function foldCrossReviewRejectEvidence(text: string): Map<string, CrossReviewRejectEvidence> {
  const rejects = new Map<string, CrossReviewRejectEvidence>();
  for (const [key, review] of foldCrossReviews(text)) {
    if (review.outcome !== 'reject' || review.at === null) continue;
    const atMs = Date.parse(review.at);
    if (Number.isFinite(atMs)) rejects.set(key, { at: atMs, reasons: review.reasons });
  }
  return rejects;
}

/**
 * The per-PR newest cross-review `reject` verdicts folded from
 * cross-review.jsonl text into the `owner/repo#n` → epoch-ms map the
 * outcome-learning review-reject join reads. Only a PR whose latest
 * recorded verdict is `reject` appears — `approve`, `failed` and
 * `skipped` newest verdicts, conflict-withheld evidence and undated
 * rejects (which cannot order causality against a verdict timestamp)
 * stay absent, so an unmatched or absent map entry never marks an
 * attempt. The value is the reject record's own `at` parsed to epoch
 * milliseconds; the consumer compares it against a verdict's own
 * timestamp the way the standing-revert join compares standing
 * reverts, so a reject recorded after the close cannot have caused it.
 */
export function foldCrossReviewRejects(text: string): Map<string, number> {
  const rejects = new Map<string, number>();
  for (const [key, evidence] of foldCrossReviewRejectEvidence(text)) {
    rejects.set(key, evidence.at);
  }
  return rejects;
}

/**
 * The cross-review ledger's merge-action vocabulary — a local copy of
 * MergeAction (src/core/fleet/cross-review.ts), kept dependency-free
 * the same way CROSS_REVIEW_SCHEMA is.
 */
const CROSS_REVIEW_DECISION_ACTIONS: ReadonlySet<string> = new Set([
  'enable-auto-merge', 'escalate', 'reject', 're-review', 'hold',
]);

/**
 * A bounded decision-code label: the producer's lowercase-hyphen
 * vocabulary plus the `review:`/`semantic:` prefixed reason codes a
 * verdict-driven decision carries. Anything outside the shape is
 * off-contract and skips the row, never recorded raw.
 */
const CROSS_REVIEW_DECISION_CODE = /^[a-z][a-z0-9:_-]{0,63}$/;
/** Defensive cap on a decision row's recorded reason-code list. */
const CROSS_REVIEW_DECISION_MAX_CODES = 64;

/**
 * The per-PR cross-model merge-decision evidence a consumer's decision
 * join could carry — the latest recorded `kind:'decision'` row for the
 * PR, reduced to the fields the join reads: the merge `action` in the
 * producer's closed vocabulary, its bounded `codes` reason list in
 * producer order, and the row's `at` timestamp — the staleness signal
 * a consumer judges since the evidence carries no current-head field
 * to compare `currentHeadSha` against. `at` is null when the row's
 * `at` was not a parseable timestamp.
 */
export interface CrossReviewDecisionEvidence {
  action: string;
  codes: string[];
  at: string | null;
}

interface CrossReviewDecisionReceipt {
  evidence: CrossReviewDecisionEvidence;
  timestamp: number;
  signature: string;
}

function crossReviewDecisionReceipts(text: string): Map<string, CrossReviewDecisionReceipt[]> {
  const byPr = new Map<string, CrossReviewDecisionReceipt[]>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['schemaVersion'] !== CROSS_REVIEW_SCHEMA || row['kind'] !== 'decision') continue;
    const repo = row['repo'];
    const pr = row['pr'];
    const action = row['action'];
    const codes = row['codes'];
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1 ||
        typeof action !== 'string' || !CROSS_REVIEW_DECISION_ACTIONS.has(action) ||
        !Array.isArray(codes) || codes.length > CROSS_REVIEW_DECISION_MAX_CODES ||
        !codes.every((c) => typeof c === 'string' && CROSS_REVIEW_DECISION_CODE.test(c))) continue;
    const at = typeof row['at'] === 'string' ? row['at'] : null;
    const parsedAt = at === null ? NaN : Date.parse(at);
    const timestamp = Number.isFinite(parsedAt) ? parsedAt : -Infinity;
    const evidence: CrossReviewDecisionEvidence = {
      action,
      codes: codes as string[],
      at: timestamp === -Infinity ? null : at,
    };
    const key = `${repo.toLowerCase()}#${pr}`;
    const receipts = byPr.get(key) ?? [];
    receipts.push({ evidence, timestamp, signature: `${action}\n${(codes as string[]).join('\n')}` });
    byPr.set(key, receipts);
  }
  return byPr;
}

function latestCrossReviewDecision(
  receipts: readonly CrossReviewDecisionReceipt[],
): CrossReviewDecisionEvidence | undefined {
  let latest: CrossReviewDecisionReceipt | undefined;
  let conflicting = false;
  for (const receipt of receipts) {
    const { timestamp, signature } = receipt;
    if (latest === undefined || timestamp > latest.timestamp || timestamp === -Infinity && latest.timestamp === -Infinity) {
      latest = receipt;
      conflicting = false;
    } else if (timestamp === latest.timestamp) {
      conflicting ||= signature !== latest.signature;
    }
  }
  return conflicting ? undefined : latest?.evidence;
}

/**
 * Folds cross-review.jsonl text into per-PR merge-decision evidence
 * keyed `owner/repo#n` (lowercase repo — the same prKey shape
 * pullRequestKey, foldMergeEvents and foldCrossReviews produce, so a
 * consumer joins both halves of one audit journal without a second
 * canonicalization). Only `kind:'decision'` rows under the producer's
 * schema version count — `kind:'review'` rows are verdict evidence,
 * never merge actions, and foreign or version-mismatched rows are
 * skipped. A row counts only with a bounded `owner/repo` repo label, a
 * safe-integer `pr` >= 1, an in-vocabulary `action` and an in-shape
 * `codes` list; anything else is skipped. The latest recorded
 * timestamp wins; conflicting action/code receipts at that time
 * withhold the PR's evidence. With only undated receipts, the last
 * appended decision stands with a null timestamp. Rows for PRs no jobs
 * outcome claims unambiguously join nothing — the map itself never
 * creates outcomes.
 */
export function foldCrossReviewDecisions(text: string): Map<string, CrossReviewDecisionEvidence> {
  const decisions = new Map<string, CrossReviewDecisionEvidence>();
  for (const [key, receipts] of crossReviewDecisionReceipts(text)) {
    const decision = latestCrossReviewDecision(receipts);
    if (decision !== undefined) decisions.set(key, decision);
  }
  return decisions;
}

/**
 * One PR's newest recorded Devin review-gate observation — the
 * review-signals.jsonl `v:1` row shape reduced to the fields the outcome
 * join carries. `state` is the journaled gate vocabulary, `findings` the
 * recorded devin-bot item count on the observed head (`null` when the
 * fetch failed — a 'refused' observation always reads null by contract),
 * `sampled` the bounded sample's item-body count (≤20 — bodies are
 * untrusted PR text and never journaled), and `at` the observation's own
 * timestamp — always a parseable stamp, the staleness signal a consumer
 * judges since the outcome carries no current-head field.
 */
export interface ReviewLoadEvidence {
  state: 'triggered' | 'refused';
  findings: number | null;
  sampled: number;
  at: string;
}

/** Folds review-signals.jsonl text into per-PR review-load evidence keyed
 * `owner/repo#n` (lowercase repo — the same prKey shape pullRequestKey,
 * foldMergeEvents and foldCrossReviews produce, so the outcome join
 * needs no second canonicalization). Only `v:1` rows under the writer's
 * contract count — the bounded repo label, a safe-integer `number`, the
 * `triggered`/`refused` state vocabulary, a parseable `at` (every
 * journaled observation is dated; an undated row is off-contract and
 * skipped), the dedupe `key` exactly the writer's lowercased
 * `repo#number@headSha` identity, `findingsCount` null or a nonnegative
 * safe integer consistent with `findingsSampled` (a null count implies a
 * zero sample; a positive sample sits under a count at least its size; a
 * 'refused' observation never carries findings), and `headSha` in the
 * writer's 40-64 hex shape. Conflicting observations or heads at the
 * newest recorded time withhold the PR's evidence. Rows for PRs no jobs
 * outcome claims unambiguously join nothing — the map itself never
 * creates outcomes.
 */
export function foldReviewSignals(text: string): Map<string, ReviewLoadEvidence> {
  const loads = new Map<string, ReviewLoadEvidence>();
  for (const [key, receipts] of reviewSignalReceipts(text, Infinity)) {
    const load = latestReviewLoad(receipts);
    if (load !== undefined) loads.set(key, load);
  }
  return loads;
}

interface ReviewSignalReceipt {
  evidence: ReviewLoadEvidence;
  timestamp: number;
  head: string | null;
}

/** The review-observation ledger's schema version — a local copy of the writer's `v: 1`. */
const REVIEW_SIGNAL_SCHEMA = 1;
/** The journaled gate-state vocabulary — 'planned' is a dry-run prediction, never journaled. */
const REVIEW_SIGNAL_STATES: ReadonlySet<string> = new Set(['triggered', 'refused']);
/** The writer's headSha shape (src/core/devin/review-signal.ts HEAD_SHA). */
const REVIEW_SIGNAL_HEAD_SHA = /^[a-fA-F0-9]{40,64}$/;
/** readDevinReviewFindings samples at most this many item bodies per observation. */
const REVIEW_SIGNAL_SAMPLE_MAX = 20;

function reviewSignalReceipts(text: string, asOfMs: number): Map<string, ReviewSignalReceipt[]> {
  const byPr = new Map<string, ReviewSignalReceipt[]>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    if (row['v'] !== REVIEW_SIGNAL_SCHEMA) continue;
    const repo = row['repo'];
    const number = row['number'];
    const state = row['state'];
    if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1 ||
        typeof state !== 'string' || !REVIEW_SIGNAL_STATES.has(state)) continue;
    const headSha = row['headSha'];
    if (typeof headSha !== 'string' || !REVIEW_SIGNAL_HEAD_SHA.test(headSha)) continue;
    // The writer always sets key = the lowercased repo#number@headSha
    // dedupe identity — a row whose key disagrees is off-contract.
    if (row['key'] !== `${repo.toLowerCase()}#${number}@${headSha.toLowerCase()}`) continue;
    const at = row['at'];
    const parsedAt = typeof at === 'string' ? Date.parse(at) : NaN;
    if (!Number.isFinite(parsedAt)) continue;
    const timestamp = parsedAt;
    if (timestamp > asOfMs) continue;
    const findingsCount = row['findingsCount'];
    const findingsSampled = row['findingsSampled'];
    if (!(findingsCount === null || (typeof findingsCount === 'number' && Number.isSafeInteger(findingsCount) && findingsCount >= 0))) continue;
    if (typeof findingsSampled !== 'number' || !Number.isSafeInteger(findingsSampled) ||
        findingsSampled < 0 || findingsSampled > REVIEW_SIGNAL_SAMPLE_MAX) continue;
    // The writer's consistency contract: a 'refused' observation never
    // read findings (count always null); a null count implies a zero
    // sample; a positive sample sits under a count at least its size and
    // a nonzero count always sampled something.
    if (state === 'refused' && findingsCount !== null) continue;
    if (findingsCount === null ? findingsSampled !== 0
        : findingsSampled > findingsCount || (findingsSampled === 0 && findingsCount !== 0)) continue;
    const key = `${repo.toLowerCase()}#${number}`;
    const receipts = byPr.get(key) ?? [];
    receipts.push({
      evidence: {
        state: state as ReviewLoadEvidence['state'],
        findings: findingsCount as number | null,
        sampled: findingsSampled,
        at: at as string,
      },
      timestamp,
      head: headSha,
    });
    byPr.set(key, receipts);
  }
  return byPr;
}

function latestReviewLoad(
  receipts: readonly ReviewSignalReceipt[], resolvedAt?: number,
): ReviewLoadEvidence | undefined {
  const datedResolution = resolvedAt !== undefined && Number.isFinite(resolvedAt);
  let latest: ReviewSignalReceipt | undefined;
  let conflicting = false;
  for (const receipt of receipts) {
    const { timestamp, head, evidence } = receipt;
    if (datedResolution && timestamp > resolvedAt) continue;
    if (latest === undefined || timestamp > latest.timestamp) {
      latest = { ...receipt };
      conflicting = false;
    } else if (timestamp === latest.timestamp) {
      conflicting ||= evidence.state !== latest.evidence.state ||
        evidence.findings !== latest.evidence.findings ||
        evidence.sampled !== latest.evidence.sampled ||
        (head !== null && latest.head !== null && head !== latest.head);
      latest.head ??= head;
    }
  }
  return conflicting ? undefined : latest?.evidence;
}

/**
 * Health of the authority-ledger verified evidence index behind the
 * authority revert join (`revertedPrKeys`). 'read' means the complete
 * hash-verified index joined — a live chain 'ok' snapshot or caller-
 * supplied evidence rows; 'missing' an empty chain (no ledger entries, so
 * no revert evidence exists to join); 'broken' a broken chain whose
 * verified prefix still contributed keys — reverts recorded after the
 * break stay invisible, so `reverted` coverage is partial; 'unreadable' a
 * failed live read contributing nothing; 'skipped' the caller's explicit
 * `authorityEvidence: null` opt-out.
 */
export type AuthorityJoinState = 'read' | 'missing' | 'broken' | 'unreadable' | 'skipped';

export interface RouterOutcomeRead extends RouterOutcomeFold {
  /** 'read' is the only state with trustworthy outcomes; everything else is an unknown ledger. */
  state: LedgerReadState;
  path: string;
  /** Health of the eval.lane-scores.v1 projection behind `passk`; 'missing' or 'degraded' means every passk is null. */
  eval_state: LaneScoresRead['state'];
  /**
   * Health of the api-spend.jsonl tail behind spend-derived `cost_usd`.
   * Anything but 'read' means no spend costs were joined — outcomes keep only
   * explicit ledger cost fields, never a fabricated or zeroed figure.
   */
  spend_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the spend ledger exceeded the retained tail and spend-derived
   * costs were withheld because earlier calls may be missing.
   */
  spend_truncated: boolean;
  /**
   * Health of the work-market.jsonl tail behind work_class joins from
   * route_decision rows. Anything but 'read' means no market classes were
   * joined — outcomes keep only explicit jobs-ledger work_class fields.
   */
  market_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the market ledger exceeded the retained tail: joined classes
   * cover only the newest bytes, so older decisions read as unclassified.
   */
  market_truncated: boolean;
  /**
   * Health of the empty-tags.jsonl tail behind empty_tag joins. Anything
   * but 'read' means no tags were joined — outcomes keep empty_tag null,
   * never a guessed cause.
   */
  empty_tag_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the empty-tags ledger exceeded the retained tail: joined
   * tags cover only the newest bytes, so older empties read untagged.
   */
  empty_tag_truncated: boolean;
  /**
   * Health of the dupcheck.jsonl tail behind the dupcheck_* joins.
   * Anything but 'read' means no gate evidence joined — outcomes keep
   * every dupcheck_* field null, never a guessed gate verdict.
   */
  dupcheck_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the dupcheck ledger exceeded the retained tail: joined
   * evidence covers only the newest bytes, so older gate decisions and
   * outcome confirmations read unrecorded.
   */
  dupcheck_truncated: boolean;
  /**
   * Health of the merge-events.jsonl tail behind merge_queue joins.
   * Anything but 'read' means no merge-queue evidence was joined —
   * outcomes keep merge_queue null, never a guessed queue history.
   */
  merge_events_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the merge-events ledger exceeded the retained tail: joined
   * evidence covers only the newest bytes, so older PRs read unqueued.
   */
  merge_events_truncated: boolean;
  /**
   * Health of the improve/revert-outcomes.jsonl ledger behind the
   * scan-detected revert join (`phm fleet reverts --record` detections of
   * fleet PRs reverted in git history). Anything but 'read' means no
   * recorded scan reverts were joined — outcomes keep only jobs-ledger,
   * authority-ledger and explicit revert evidence; 'too-large' means the
   * ledger exceeded its bound and was refused whole rather than partially
   * trusted.
   */
  revert_ledger_state: LedgerReadState;
  /**
   * Health of the authority ledger's verified evidence index behind the
   * authority revert join — the other `reverted` source beside
   * revert_ledger_state. Anything but 'read' means revert coverage is
   * partial or absent: 'broken' still joins the hash-verified prefix
   * (post-break reverts stay invisible), while 'missing', 'unreadable'
   * and 'skipped' contribute no authority keys at all.
   */
  authority_state: AuthorityJoinState;
  /**
   * Health of the reward-signals.jsonl tail under the ASHLR home root
   * behind the reward-signal joins (`merged`/`ttm_s`/`ci_wall_s`/
   * `cost_usd`/`repo` fills and `pool_pct_used`). Anything but 'read'
   * means no reward rows joined — outcomes keep their jobs-ledger
   * values, never a guessed verdict or cost.
   */
  reward_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the reward-signals tail exceeded the retained bound:
   * joined evidence covers only the newest bytes — still real
   * recorded rows, just a partial window.
   */
  reward_truncated: boolean;
  /**
   * Health of the launch-cost.jsonl tail behind the launch_cost_*
   * joins. Anything but 'read' means no launch-cost rows joined —
   * outcomes keep every launch_cost_* field null, never a guessed or
   * zeroed resource figure.
   */
  launch_cost_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the launch-cost tail exceeded the retained bound: joined
   * evidence covers only the newest bytes, so older launches read
   * unprobed.
   */
  launch_cost_truncated: boolean;
  /**
   * Health of the cross-review.jsonl tail under the ASHLR home root
   * behind cross_review joins. Anything but 'read' means no review
   * verdicts were joined — outcomes keep cross_review null, never a
   * guessed review.
   */
  cross_review_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the cross-review tail exceeded the retained bound: joined
   * verdicts cover only the newest bytes, so older reviews read
   * unreviewed.
   */
  cross_review_truncated: boolean;
  /**
   * Health of the review-signals.jsonl tail under the ASHLR home root
   * behind review_load joins. Anything but 'read' means no Devin
   * review-gate observations were joined — outcomes keep review_load
   * null, never a guessed review load.
   */
  review_signal_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the review-signal tail exceeded the retained bound: joined
   * observations cover only the newest bytes, so older reviews read
   * unobserved.
   */
  review_signal_truncated: boolean;
  /**
   * Health of the job-cost-model.jsonl tail behind the modeled_cost_usd
   * joins. Anything but 'read' means no cost-model rows joined —
   * outcomes keep modeled_cost_usd null, never a guessed or zeroed
   * cost figure.
   */
  job_cost_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the job-cost-model tail exceeded the retained bound:
   * joined modeled values cover only the newest bytes, so older
   * finishes' modeled spend reads unpriced.
   */
  job_cost_truncated: boolean;
  /**
   * Health of the red-master.jsonl tail behind the red_master joins.
   * Anything but 'read' means no incident evidence joined — outcomes
   * keep red_master null, never a guessed breakage verdict.
   */
  red_master_state: Exclude<LedgerReadState, 'too-large'>;
  /**
   * True when the red-master tail exceeded the retained bound: joined
   * incidents cover only the newest bytes, so older culprits read
   * unrecorded.
   */
  red_master_truncated: boolean;
  /**
   * True when the ledger exceeded the retained tail: the fold, and so every
   * count on this read, covers only the newest ROUTER_OUTCOME_LEDGER_LIMIT
   * bytes — a lower bound on the full history, never a claimed total.
   */
  truncated: boolean;
}

/**
 * Index lane-score rows by (lane, model). A duplicated pair is ambiguous and resolves
 * to null; rows whose passPowK is itself null stay null. Absent or unhealthy
 * projections yield no lookup at all.
 */
function laneScoreLookup(read: LaneScoresRead): ((lane: string, model: string) => number | null) | undefined {
  if (read.state !== 'healthy' || !read.scores) return undefined;
  const index = new Map<string, number | null>();
  const ambiguous = new Set<string>();
  for (const row of read.scores.lanes) {
    const key = JSON.stringify([row.lane, row.model]);
    if (ambiguous.has(key) || index.has(key)) { index.delete(key); ambiguous.add(key); continue; }
    index.set(key, row.passPowK);
  }
  return (lane, model) => {
    const key = JSON.stringify([lane, model]);
    return ambiguous.has(key) ? null : index.get(key) ?? null;
  };
}

/**
 * The authority ledger's verified evidence index plus its join health,
 * read lazily so fold-only consumers never load the ledger module. Any
 * failure degrades to no join — the same as an empty ledger, never a
 * fabricated revert — and reports 'unreadable' so the read can tell a
 * blind join from a ledger that simply records nothing. A broken chain
 * still contributes its hash-verified prefix and reports 'broken': the
 * join is real but partial, never silently complete.
 */
async function liveAuthorityEvidence(): Promise<{ evidence: readonly RouterOutcomeEvidenceRow[]; state: AuthorityJoinState }> {
  try {
    const { ledgerSnapshot } = await import('../authority/ledger.js');
    const snapshot = ledgerSnapshot('cached');
    const state: AuthorityJoinState = snapshot.chain === 'ok' ? 'read'
      : snapshot.chain === 'empty' ? 'missing' : 'broken';
    return { evidence: snapshot.index.evidence, state };
  } catch {
    return { evidence: [], state: 'unreadable' };
  }
}

/**
 * Recorded `phm fleet reverts --record` detections behind the second revert
 * join — reverts of fleet PRs that only git history proves, invisible to
 * the jobs ledger and the authority index. Read lazily like the authority
 * evidence so fold-only consumers never load the ledger module; the file's
 * own health is reported on the read, and anything but a fully intact
 * ledger contributes no keys — corrupt evidence never marks a merge
 * reverted.
 */
async function liveRevertOutcomeKeys(rootDir: string | undefined, throughMs: number): Promise<{ state: LedgerReadState; keys: ReadonlySet<string> }> {
  try {
    const { readRevertOutcomeRecords, revertOutcomesLedgerPath, standingRevertKeys } = await import('../improve/revert-ledger.js');
    const read = readRevertOutcomeRecords(revertOutcomesLedgerPath(rootDir));
    const state: LedgerReadState = read.state === 'missing' ? 'missing'
      : read.state === 'read' ? 'read'
      : read.reasons.includes('ledger-too-large') ? 'too-large' : 'unreadable';
    const keys = state === 'read'
      ? standingRevertKeys(read.records.filter(record => Date.parse(record.revertedAt) <= throughMs))
      : new Set<string>();
    return { state, keys };
  } catch {
    return { state: 'unreadable', keys: new Set<string>() };
  }
}

/** Union the authority-ledger and scan-ledger revert key sets; undefined only when neither source produced keys. */
function unionRevertKeys(authority: ReadonlySet<string> | undefined, scan: ReadonlySet<string>): ReadonlySet<string> | undefined {
  if (authority === undefined && scan.size === 0) return undefined;
  const keys = new Set<string>(authority);
  for (const key of scan) keys.add(key);
  return keys;
}

/**
 * Reads the newest ROUTER_OUTCOME_LEDGER_LIMIT bytes of
 * <runsDir>/metrics/jobs.jsonl plus the same bound of
 * <runsDir>/metrics/api-spend.jsonl, <runsDir>/metrics/work-market.jsonl,
 * <runsDir>/metrics/empty-tags.jsonl and
 * <runsDir>/metrics/merge-events.jsonl.
 * `runsDir` defaults to ASHLR_RUNS_DIR,
 * then ~/.ashlr-runs, and must be absolute when given. `ashlarDir` is the
 * ASHLR root holding eval/passk/lane-scores.json (default ASHLR_HOME, then
 * ~/.ashlr). A missing or unreadable jobs ledger yields state != 'read' with
 * no outcomes, so callers can tell unknown input from a successfully read
 * empty ledger; a ledger larger than the bound reads its tail and reports
 * truncated:true. The spend, market and empty-tags ledgers degrade
 * independently: spend_state, market_state and empty_tag_state report
 * their health, an untruncated spend ledger fills cost_usd where the explicit
 * jobs-ledger cost stayed null, market-derived work_class fills only outcomes
 * whose jobs rows recorded none, and empty_tag fills only outcomes a
 * job.empty-tag.v1 row named — a missing joined ledger never zeroes,
 * guesses or blocks the jobs fold. The market ledger's newest
 * route_decision rows additionally join each outcome's
 * market_lane/market_preferred/market_override/market_reasons/
 * market_rejected verdict fields under the same market_state health
 * and newest-decision rule
 * work_class follows — decision rows naming jobs outside the jobs
 * window never create outcomes. The market ledger's
 * session_handoff_advisory rows join the same way through
 * `foldMarketHandoffAdvisories`: each job's newest recorded advisory
 * supersedes the jobs-ledger handoff_trigger/handoff_lane/
 * handoff_target triple only when its recorded `ts` is strictly newer
 * than the standing jobs-ledger advisory's parseable timestamp — a
 * market advisory fills the triple when no jobs advisory exists, an
 * unorderable jobs advisory leaves the jobs verdict standing, and
 * advisory rows naming jobs outside the jobs window join nothing.
 * The merge-events tail folds through
 * `foldMergeEvents` into per-PR `owner/repo#n` evidence and joins each
 * outcome's `merge_queue` through the job's standing PR claim.
 * merge_events_state reports the ledger's health and
 * merge_events_truncated marks a cut tail — anything but 'read' leaves
 * every merge_queue null. `reverted` additionally joins the
 * authority ledger's verified
 * evidence index (`authorityRevertedPrKeys`): a fleet merge the ledger
 * records as reverted marks its outcome through the job's unambiguous PR
 * URL claim, so held-merge tallies see reverts jobs.jsonl never writes.
 * The same claim rule joins the second revert source —
 * `improve/revert-outcomes.jsonl`, the detections `phm fleet reverts
 * --record` appends — whose newest-record-per-PR resolution clears a key
 * when a later scan finds the revert itself was reverted;
 * `revert_ledger_state` reports that ledger's health and anything but
 * 'read' contributes no keys. The scan join is independent of the
 * `authorityEvidence` option: `null` skips only the authority read.
 * `authority_state` reports the authority join's own health — 'read'
 * for a complete verified index (live chain 'ok' or supplied rows),
 * 'missing' for an empty chain, 'broken' for a broken chain whose
 * verified prefix still contributed keys (post-break reverts stay
 * invisible), 'unreadable' for a failed live read and 'skipped' for the
 * explicit null opt-out — so a partial or blind revert join is never
 * mistaken for a ledger that records no reverts.
 * A sixth ledger joins under the ASHLR home root — the same root
 * `ashlarDir` resolves for the eval passk projection (ASHLR_HOME
 * honored): `<ashlr>/metrics/reward-signals.jsonl`, the reward-signal
 * substrate's per-job resolved-outcome rows. `foldRewardSignals`
 * collapses them to each job's recorded verdict and measurements, and
 * the read fills only fields the jobs fold left null — `merged`,
 * `ttm_s` (only while the standing verdict is a merge), `ci_wall_s`,
 * `cost_usd` (after the api-spend join), `repo` and `pool_pct_used`,
 * the row's recorded subscription-pool percentage points consumed —
 * so persisted reward evidence recovers verdicts and cost figures the
 * bounded jobs tail dropped without ever overriding a recorded
 * jobs-ledger value. Reward rows naming jobs outside the jobs window
 * never create outcomes. `reward_state` reports the ledger's health
 * and `reward_truncated` marks a cut tail; anything but 'read' leaves
 * every joined field at its jobs-ledger value.
 * A seventh ledger joins under the runs dir —
 * <runsDir>/metrics/launch-cost.jsonl, the bounded fleet.launch-cost.v1
 * journal: `foldLaunchCosts` validates each row under the producer's
 * closed contract and the read resolves each launchId to a folded job
 * id by stripping the `-<12hex>` attempt suffix from dated receipts
 * and preserving the whole ID on undated receipts. The read fills launch_cost_status,
 * launch_peak_processes, launch_mean_cpu_pct and launch_peak_cpu_pct,
 * fields no jobs-ledger row supplies. Rows resolving outside the jobs
 * window join nothing and never create outcomes; the last appended
 * eligible row for a resolved job stands, preferring newer recorded starts.
 * Sampling must fit within the report cutoff. `launch_cost_state` reports the
 * ledger's health and `launch_cost_truncated` marks a cut tail;
 * anything but 'read' leaves every launch_cost_* field null —
 * unknown, never a zeroed or guessed resource figure.
 * An eighth ledger joins under the ASHLR home root — the same root
 * `ashlarDir` resolves for the eval passk projection and the
 * reward-signals ledger (ASHLR_HOME honored):
 * `<ashlr>/fleet/cross-review.jsonl`, the audit journal
 * src/core/fleet/cross-review-run.ts appends each recorded cross-model
 * review verdict and merge decision to. `foldCrossReviews` collapses
 * the tail to per-PR `owner/repo#n` evidence — the same prKey shape
 * `pullRequestKey` produces — keeping only `kind:'review'` rows under
 * the producer's schema version with a bounded repo label, a
 * safe-integer `pr` and an in-vocabulary `outcome`
 * (`approve`/`reject`/`failed`/`skipped`); `kind:'decision'` rows are
 * merge-action evidence and never join. The latest recorded review time
 * at or before the report start determines the standing verdict. The fold's
 * `crossReviews` option joins each
 * outcome's `cross_review` through the job's standing PR claim — shared with
 * `mergeEvents` — so a contested or foreign URL never resolves
 * — carrying the verdict and the review record's `at` timestamp.
 * Review rows for PRs no outcome claims unambiguously join nothing and
 * never create outcomes. `cross_review_state` reports the ledger's
 * health and `cross_review_truncated` marks a cut tail; anything but
 * 'read' leaves every `cross_review` null — unknown, never a guessed
 * review.
 * A ninth ledger joins under the same ASHLR home root —
 * `<ashlr>/devin/review-signals.jsonl`, the bounded review-observation
 * journal src/core/devin/review-signal.ts appends one `v:1` row per
 * `fleetDevinReview` gate call to. `reviewSignalReceipts` validates each
 * row under the writer's contract — bounded repo/PR/head shapes, the
 * `triggered`/`refused` state vocabulary, the dedupe `key`, a parseable
 * `at` and the findings count/sample consistency rules — and collapses
 * the tail to per-PR `owner/repo#n` receipts. The fold's `review_load`
 * join resolves each outcome's standing PR claim (shared with
 * `mergeEvents`/`crossReviews`) to the newest dated observation at or
 * before the standing merge or close verdict, carrying the gate state,
 * the recorded findings count (null when the fetch failed — unknown,
 * never 0), the bounded sample size and the observation's `at`.
 * Conflicting observations at the newest time withhold the evidence;
 * observation rows for PRs no outcome claims unambiguously join nothing
 * and never create outcomes. `review_signal_state` reports the ledger's
 * health and `review_signal_truncated` marks a cut tail; anything but
 * 'read' leaves every `review_load` null — unknown, never a guessed
 * review load.
 * A tenth ledger joins under the runs dir —
 * `<runsDir>/metrics/job-cost-model.jsonl`
 * (`ROUTER_JOB_COST_LEDGER_RELATIVE`), the ops-side cost projection's
 * `ashlr.job-cost-model/v1` journal (growth_exports.py, fleet machinery
 * not shipped in this repo). `foldJobCosts` keeps each job's summed
 * `modeledValueUsd` — exact schema, a bounded job identifier and a
 * finite non-negative modeled value — and the read joins it as
 * `modeled_cost_usd`. The producer's `realSpendUsd` duplicates the
 * api-spend `cost_usd` join and stays unconsulted, as do reason,
 * method, inputs and confidence. Rows with a null modeled value
 * contribute nothing. The figure is a modeled estimate, never billed
 * spend, and a different unit than `cost_usd`, `acus` and
 * `pool_pct_used`. Rows naming jobs outside the jobs window never
 * create outcomes. `job_cost_state` reports the ledger's health and
 * `job_cost_truncated` marks a cut tail; anything but 'read' leaves
 * `modeled_cost_usd` null — unknown, never a zeroed or guessed cost.
 * An eleventh ledger joins under the runs dir —
 * `<runsDir>/metrics/red-master.jsonl`
 * (`ROUTER_RED_MASTER_LEDGER_RELATIVE`), the ops-side merge pipeline's
 * red-default-branch incident journal redMasterRow appends to
 * (src/core/fleet/merge-bisect.ts). `foldRedMasterEvents` keeps each
 * culprit PR's newest incident under the writer's own row contract —
 * ET stamps, the fixed_et/minutes_to_fix pairing and bounded
 * culprit/fix identities — keyed under both of the hub repository's
 * reviewed labels since the journal carries no repo column, and the
 * fold's `redMaster` option joins each outcome's standing PR claim
 * (shared with `mergeEvents`/`crossReviews`/`reviewLoads`) to its
 * summary as `red_master`: the recorded detection instant, culprit
 * sha and fix PR, with the fix fields null while the incident stands
 * unresolved. Incident rows detected after the report start never
 * join, and a fix stamped after it reads as unrecorded. Rows naming
 * PRs no outcome claims unambiguously join nothing and never create
 * outcomes. `red_master_state` reports the ledger's health and
 * `red_master_truncated` marks a cut tail; anything but 'read' leaves
 * every `red_master` null — unknown, never a guessed breakage verdict.
 *
 * The jobs-ledger text the fold reads also carries the synthesized
 * `job_terminated` rows `readTerminationOutcomeRows` joins ahead of the
 * retained tail — the runs-root dispatch-events.log REAP kills plus the
 * stray-stop reaper's queue audit ledgers, the same evidence every
 * sibling outcome consumer prepends. They are kill evidence, not
 * lifecycle: the fold's closing post-pass resolves `merged:false` only
 * for jobs no verdict source resolved and only when the newest kill
 * postdates the job's last recorded attempt boundary, so a recorded
 * jobs-ledger or reward-ledger verdict always stays authoritative and
 * a missing journal degrades to the prior unresolved read. Like the
 * sibling consumers the join reports no state of its own — absent
 * journals simply contribute no rows.
 */
export async function readRouterOutcomes(opts: {
  runsDir?: string;
  lane?: string;
  ashlarDir?: string;
  /** Receive the latest recorded work-market class by exact job id, including unlaunched jobs. */
  onRecordedWorkClasses?: (classes: ReadonlyMap<string, string>) => void;
  /**
   * Authority-ledger evidence rows behind the revert join. Absent reads the
   * live `ledgerSnapshot('cached')` verified index; `null` skips the
   * authority join only — the revert-outcomes ledger join is independent;
   * an explicit array is used as given (tests). Only hash-verified rows ever
   * contribute, so a broken chain still marks only authentic reverts.
   * `authority_state` on the read reports which of these paths ran and how
   * healthy the live chain was.
   */
  authorityEvidence?: readonly RouterOutcomeEvidenceRow[] | null;
} = {}): Promise<RouterOutcomeRead> {
  const reportStartedAt = Date.now();
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  if (opts.ashlarDir !== undefined && !isAbsolute(opts.ashlarDir)) throw new RangeError('ashlarDir must be an absolute path');
  const laneScores = readLaneScores({ rootDir: opts.ashlarDir });
  const path = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const read = await readLedgerTail(path);
  const empty: RouterOutcomeFold = { outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0 };
  const spendRead = await readLedgerTail(join(runsDir, ROUTER_SPEND_LEDGER_RELATIVE));
  const spendState = spendRead.state;
  const spendTruncated = tailTruncated(spendRead);
  const marketRead = await readLedgerTail(join(runsDir, ROUTER_MARKET_LEDGER_RELATIVE));
  const marketState = marketRead.state;
  const marketTruncated = tailTruncated(marketRead);
  const marketThrough = reportStartedAt / 1000;
  const workClasses = marketRead.state === 'read' && (read.state === 'read' || opts.onRecordedWorkClasses)
    ? foldRouteDecisionWorkClasses(marketRead.text, marketThrough) : new Map<string, string>();
  opts.onRecordedWorkClasses?.(workClasses);
  const emptyTagRead = await readLedgerTail(join(runsDir, ROUTER_EMPTY_TAGS_LEDGER_RELATIVE));
  const emptyTagState = emptyTagRead.state;
  const emptyTagTruncated = tailTruncated(emptyTagRead);
  const dupcheckRead = await readLedgerTail(join(runsDir, ROUTER_DUPCHECK_LEDGER_RELATIVE));
  const dupcheckState = dupcheckRead.state;
  const dupcheckTruncated = tailTruncated(dupcheckRead);
  const mergeEventsRead = await readLedgerTail(join(runsDir, ROUTER_MERGE_EVENTS_LEDGER_RELATIVE));
  const mergeEventsState = mergeEventsRead.state;
  const mergeEventsTruncated = tailTruncated(mergeEventsRead);
  const redMasterRead = await readLedgerTail(join(runsDir, ROUTER_RED_MASTER_LEDGER_RELATIVE));
  const redMasterState = redMasterRead.state;
  const redMasterTruncated = tailTruncated(redMasterRead);
  // The reward ledger lives under the ASHLR home root, not runsDir —
  // resolved exactly like passk's lane-scores projection so both
  // ashlarDir-rooted reads agree on the root (ASHLR_HOME honored).
  const ashlarRoot = opts.ashlarDir ?? ashlrHome();
  const rewardRead = await readLedgerTail(join(ashlarRoot, ROUTER_REWARD_LEDGER_RELATIVE));
  const rewardState = rewardRead.state;
  const rewardTruncated = tailTruncated(rewardRead);
  const launchCostRead = await readLedgerTail(join(runsDir, ROUTER_LAUNCH_COST_LEDGER_RELATIVE));
  const launchCostState = launchCostRead.state;
  const launchCostTruncated = tailTruncated(launchCostRead);
  // The cross-review ledger lives under the ASHLR home root, not runsDir —
  // the same root ashlarRoot resolves for the eval passk projection and
  // the reward-signals ledger (ASHLR_HOME honored).
  const crossReviewRead = await readLedgerTail(join(ashlarRoot, ROUTER_CROSS_REVIEW_LEDGER_RELATIVE));
  const crossReviewState = crossReviewRead.state;
  const crossReviewTruncated = tailTruncated(crossReviewRead);
  // The review-observation ledger lives under the same ASHLR home root —
  // `<ashlr>/devin/review-signals.jsonl`, devinHome()'s journal.
  const reviewSignalRead = await readLedgerTail(join(ashlarRoot, ROUTER_REVIEW_SIGNAL_LEDGER_RELATIVE));
  const reviewSignalState = reviewSignalRead.state;
  const reviewSignalTruncated = tailTruncated(reviewSignalRead);
  const jobCostRead = await readLedgerTail(join(runsDir, ROUTER_JOB_COST_LEDGER_RELATIVE));
  const jobCostState = jobCostRead.state;
  const jobCostTruncated = tailTruncated(jobCostRead);
  const revertLedger = await liveRevertOutcomeKeys(opts.ashlarDir, reportStartedAt);
  // The authority join resolves beside the other side-ledger reads so both
  // return paths report its health: a live snapshot maps chain ok/empty/
  // broken to read/missing/broken, a thrown read reports 'unreadable', an
  // explicit null opts out of the join ('skipped') and a supplied array is
  // caller-asserted complete evidence ('read').
  const authorityJoin: { evidence: readonly RouterOutcomeEvidenceRow[] | null; state: AuthorityJoinState } =
    opts.authorityEvidence === undefined ? await liveAuthorityEvidence()
    : opts.authorityEvidence === null ? { evidence: null, state: 'skipped' }
    : { evidence: opts.authorityEvidence, state: 'read' };
  if (read.state !== 'read') {
    return { ...empty, state: read.state, path, eval_state: laneScores.state,
      spend_state: spendState, spend_truncated: spendTruncated,
      market_state: marketState, market_truncated: marketTruncated,
      empty_tag_state: emptyTagState, empty_tag_truncated: emptyTagTruncated,
      dupcheck_state: dupcheckState, dupcheck_truncated: dupcheckTruncated,
      merge_events_state: mergeEventsState, merge_events_truncated: mergeEventsTruncated,
      revert_ledger_state: revertLedger.state,
      authority_state: authorityJoin.state,
      reward_state: rewardState, reward_truncated: rewardTruncated,
      launch_cost_state: launchCostState, launch_cost_truncated: launchCostTruncated,
      cross_review_state: crossReviewState, cross_review_truncated: crossReviewTruncated,
      review_signal_state: reviewSignalState, review_signal_truncated: reviewSignalTruncated,
      job_cost_state: jobCostState, job_cost_truncated: jobCostTruncated,
      red_master_state: redMasterState, red_master_truncated: redMasterTruncated, truncated: false };
  }
  const ambiguousCiJobs = new Set<string>();
  const mergeEvents = mergeEventsRead.state === 'read' ? parseMergeEvents(mergeEventsRead.text, reportStartedAt) : undefined;
  const redMaster = redMasterRead.state === 'read' ? foldRedMasterEvents(redMasterRead.text, reportStartedAt) : undefined;
  const rewards = rewardRead.state === 'read' ? foldRewardSignalsThrough(rewardRead.text, reportStartedAt) : undefined;
  // The runs directory's termination journals carry the kills jobs.jsonl
  // never records — the watchdog's REAP verdicts, the stray-stop reaper's
  // kills and ghost closes. Every sibling outcome consumer prepends the
  // same synthesized rows; the fold's post-pass resolves them as the
  // recorded non-merge only for jobs no verdict source resolved, so a
  // missing or unreadable journal degrades to the prior unresolved read
  // and never overrides a recorded outcome. The rows precede the tail so
  // real jobs.jsonl attribution wins wherever both name the job.
  const terminationRows = await readTerminationOutcomeRows(runsDir, read.text, reportStartedAt);
  const outcomeText = terminationRows === null ? read.text : `${terminationRows}\n${read.text}`;
  const folded = foldRouterOutcomesWithCiCoverage(outcomeText, {
    passkFor: laneScoreLookup(laneScores),
    workClassFor: (jobId) => workClasses.get(jobId) ?? null,
    revertedPrKeys: unionRevertKeys(
      authorityJoin.evidence === null ? undefined : authorityRevertedPrKeys(
        authorityJoin.evidence.filter(row => row.at === undefined || Date.parse(row.at) <= reportStartedAt),
      ),
      revertLedger.keys),
    mergeEvents: mergeEvents?.evidence,
    mergeEventsTruncated,
    redMaster,
  }, ambiguousCiJobs, mergeEvents?.coverage, rewards, reportStartedAt,
  spendRead.state === 'read' && !spendTruncated ? foldSpendCosts(spendRead.text, reportStartedAt) : undefined,
  crossReviewRead.state === 'read' ? crossReviewReceipts(crossReviewRead.text, reportStartedAt) : undefined,
  reviewSignalRead.state === 'read' ? reviewSignalReceipts(reviewSignalRead.text, reportStartedAt) : undefined);
  if (emptyTagRead.state === 'read') {
    const tags = foldEmptyTags(emptyTagRead.text, reportStartedAt);
    for (const o of folded.outcomes) {
      const tag = tags.get(o.job_id);
      if (tag !== undefined) o.empty_tag = tag;
    }
  }
  if (dupcheckRead.state === 'read') {
    const evidence = foldDupcheckEvents(dupcheckRead.text, reportStartedAt);
    for (const o of folded.outcomes) {
      const d = evidence.get(o.job_id);
      if (d === undefined) continue;
      o.dupcheck_action = d.action;
      o.dupcheck_confidence = d.confidence;
      o.dupcheck_tag = d.tag;
    }
  }
  if (launchCostRead.state === 'read') {
    const byJob = new Map<string, { lane: string; evidence: LaunchCostEvidence }>();
    const latestStartByJob = new Map<string, number>();
    const seen = new Set<string>();
    for (const receipt of launchCostReceipts(launchCostRead.text)) {
      const { launchId, startedAtMs, sampledSeconds, lane, evidence } = receipt;
      // Resolve before folding so a bare job ID and a claim ID can coexist.
      const job = startedAtMs !== null ? launchId.replace(LAUNCH_ATTEMPT_SUFFIX, '') : launchId;
      if (startedAtMs !== null) {
        // Measured probes run through the full window. For a partial probe,
        // the recorded duration is a lower bound because attachment may lag.
        const elapsedMs = evidence.status === 'measured' ? 60_000 : sampledSeconds * 1000;
        if (startedAtMs + elapsedMs > reportStartedAt) continue;
        const latestStart = latestStartByJob.get(job);
        if (latestStart !== undefined && startedAtMs < latestStart) continue;
        const key = JSON.stringify(receipt);
        if (seen.has(key)) continue;
        seen.add(key);
        latestStartByJob.set(job, startedAtMs);
      }
      byJob.set(job, { lane, evidence });
    }
    for (const o of folded.outcomes) {
      const probe = byJob.get(o.job_id);
      if (probe === undefined || (o.lane !== null && o.lane !== probe.lane)) continue;
      const ev = probe.evidence;
      o.launch_cost_status = ev.status;
      o.launch_peak_processes = ev.peakProcesses;
      o.launch_mean_cpu_pct = ev.meanCpuPct;
      o.launch_peak_cpu_pct = ev.peakCpuPct;
    }
  }
  if (jobCostRead.state === 'read') {
    const costs = foldJobCosts(jobCostRead.text);
    for (const o of folded.outcomes) {
      const modeled = costs.get(o.job_id);
      if (modeled !== undefined) o.modeled_cost_usd = modeled;
    }
  }
  if (marketRead.state === 'read') {
    const decisions = foldRouteDecisions(marketRead.text, marketThrough);
    const advisories = foldMarketHandoffAdvisories(marketRead.text, marketThrough);
    const reroutes = foldQueueReroutes(marketRead.text, marketThrough);
    const jobsAdvisoryAt = latestJobsHandoffAdvisoryMs(read.text, reportStartedAt);
    for (const o of folded.outcomes) {
      const decision = decisions.get(o.job_id);
      if (decision !== undefined) {
        o.market_lane = decision.lane;
        o.market_preferred = decision.preferred;
        o.market_override = decision.override;
        o.market_reasons = decision.reasons;
        o.market_rejected = decision.rejected;
        // The market's recorded view of the lane that ran the job:
        // the same newest decision's ranking_inputs entry for the
        // outcome's standing lane. No standing lane (unlaunched
        // outcomes), a lane the decision never named, or a decision
        // without ranking_inputs all keep market_view null.
        if (o.lane !== null && decision.views !== null) {
          const view = decision.views[o.lane];
          if (view !== undefined) o.market_view = { lane: o.lane, ...view };
        }
      }
      // The queue_reroute receipt is the same market ledger's
      // queue-side move record — the Leader's expiring-quota re-hint,
      // independent of the route_decision verdict, so it stamps
      // whether or not a decision joined.
      const reroute = reroutes.get(o.job_id);
      if (reroute !== undefined) {
        o.queue_reroute_from = reroute.from;
        o.queue_reroute_to = reroute.to;
        o.queue_reroute_reasons = reroute.reasons;
        o.queue_reroute_deadline_at = reroute.deadline_at;
      }
      // The market-side session-handoff advisory is the same recorded
      // verdict stream's quota-exhausted copy: it supersedes the
      // jobs-ledger triple only when its recorded ts is strictly newer
      // than the standing jobs-ledger advisory's — a market advisory
      // for a job with no jobs-ledger advisory fills the triple, one
      // that cannot be ordered against a standing jobs verdict (no
      // parseable jobs ts) leaves the jobs verdict standing, and rows
      // naming jobs outside the jobs window join nothing.
      const advisory = advisories.get(o.job_id);
      if (advisory === undefined) continue;
      const jobsAt = jobsAdvisoryAt.get(o.job_id);
      if (jobsAt === null || (jobsAt !== undefined && advisory.ts * 1000 <= jobsAt)) continue;
      o.handoff_trigger = advisory.trigger;
      o.handoff_lane = advisory.lane;
      o.handoff_target = advisory.target;
    }
  }
  const outcomes = opts.lane === undefined ? folded.outcomes : folded.outcomes.filter(o => o.lane === opts.lane);
  return { ...folded, outcomes, state: 'read', path, eval_state: laneScores.state,
    spend_state: spendState, spend_truncated: spendTruncated,
    market_state: marketState, market_truncated: marketTruncated,
    empty_tag_state: emptyTagState, empty_tag_truncated: emptyTagTruncated,
    dupcheck_state: dupcheckState, dupcheck_truncated: dupcheckTruncated,
    merge_events_state: mergeEventsState, merge_events_truncated: mergeEventsTruncated,
    revert_ledger_state: revertLedger.state,
    authority_state: authorityJoin.state,
    reward_state: rewardState, reward_truncated: rewardTruncated,
    launch_cost_state: launchCostState, launch_cost_truncated: launchCostTruncated,
    cross_review_state: crossReviewState, cross_review_truncated: crossReviewTruncated,
    review_signal_state: reviewSignalState, review_signal_truncated: reviewSignalTruncated,
    job_cost_state: jobCostState, job_cost_truncated: jobCostTruncated,
    red_master_state: redMasterState, red_master_truncated: redMasterTruncated,
    truncated: read.truncated };
}
