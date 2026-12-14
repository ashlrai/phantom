import { isAbsolute, join } from 'node:path';
import { enumerateRouteCandidates, rankRouteCandidates, type RouteSources } from '../routing/decision-candidates.js';
import { routeIdSchema, routeRequestSchema, routeWorkClassSchema, type RouteCandidate, type RouteReport, type RouteRequest } from '../routing/decision-schema.js';
import { type ControllerQualityReceipt } from './controller-quality.js';
import {
  appendLedgerLine, isLedgerRecord, parseJsonObjectLine, readLedgerTail, readRouterOutcomes,
  resolveRouterRunsDir, type LedgerTailState, type RouterOutcome,
} from './outcomes.js';

export const SHADOW_POLICY_LEDGER_RELATIVE = join('metrics', 'route.shadow.jsonl');
export const SHADOW_POLICY_RECORD_SCHEMA = 'route.shadow.v1' as const;
export const SHADOW_POLICY_REPORT_SCHEMA = 'route.shadow-report.v1' as const;
export const SHADOW_POLICY_LEDGER_LIMIT = 8 * 1024 * 1024;
export const DEFAULT_SHADOW_POLICY = 'class-failure-avoidance' as const;
export const TUNE_WEIGHTS_SHADOW_POLICY = 'tune-weights' as const;
export const TOKENS_PER_MERGE_SHADOW_POLICY = 'tokens-per-merge' as const;
export const CI_FIRST_PASS_SHADOW_POLICY = 'ci-first-pass' as const;
export const WALL_TIME_PER_MERGE_SHADOW_POLICY = 'wall-time-per-merge' as const;
export const REVIEW_ACCEPTANCE_SHADOW_POLICY = 'review-acceptance' as const;
export const MERGE_LATENCY_SHADOW_POLICY = 'merge-latency' as const;
export const EMPTY_FINISH_RATE_SHADOW_POLICY = 'empty-finish-rate' as const;
export const MERGE_QUEUE_FRICTION_SHADOW_POLICY = 'merge-queue-friction' as const;
export const REVIEW_LOAD_SHADOW_POLICY = 'review-load' as const;
export const LAUNCH_FAILURE_RATE_SHADOW_POLICY = 'launch-failure-rate' as const;
export const PROVIDER_WALL_RATE_SHADOW_POLICY = 'provider-wall-rate' as const;
export const EMPTY_ERROR_RATE_SHADOW_POLICY = 'empty-error-rate' as const;
export const POOL_THROTTLE_RATE_SHADOW_POLICY = 'pool-throttle-rate' as const;
export const QUEUE_WAIT_SHADOW_POLICY = 'queue-wait' as const;
export const NONZERO_EXIT_RATE_SHADOW_POLICY = 'nonzero-exit-rate' as const;
export const REVERT_RATE_SHADOW_POLICY = 'revert-rate' as const;
export const PUBLISH_YIELD_SHADOW_POLICY = 'publish-yield' as const;
export const EMPTY_STARVATION_RATE_SHADOW_POLICY = 'empty-starvation-rate' as const;
export const POOL_PCT_PER_MERGE_SHADOW_POLICY = 'pool-pct-per-merge' as const;
export const PUBLISH_WAIT_SHADOW_POLICY = 'publish-wait' as const;
export const DIFF_SIZE_SHADOW_POLICY = 'diff-size' as const;
export const SESSION_HANDOFF_RATE_SHADOW_POLICY = 'session-handoff-rate' as const;
export const LAUNCH_GIVE_UP_RATE_SHADOW_POLICY = 'launch-give-up-rate' as const;
export const BREAK_MASTER_RATE_SHADOW_POLICY = 'break-master-rate' as const;
export const CI_WALL_SHADOW_POLICY = 'ci-wall' as const;
export const BATCH_RETRY_RATE_SHADOW_POLICY = 'batch-retry-rate' as const;
export const NOOP_RATE_SHADOW_POLICY = 'noop-rate' as const;
export const COST_PER_MERGE_SHADOW_POLICY = 'cost-per-merge' as const;
export const CACHE_WRITE_SHARE_SHADOW_POLICY = 'cache-write-share' as const;
export const RECOVERY_RESPAWN_RATE_SHADOW_POLICY = 'recovery-respawn-rate' as const;
export const LAUNCH_FOOTPRINT_SHADOW_POLICY = 'launch-footprint' as const;
export const CPU_FOOTPRINT_SHADOW_POLICY = 'cpu-footprint' as const;
export const MEMORY_HEADROOM_SHADOW_POLICY = 'memory-headroom' as const;
export const PASSK_SHADOW_POLICY = 'passk' as const;
export const NODE_FAILURE_RATE_SHADOW_POLICY = 'node-failure-rate' as const;
export const SESSION_POOL_LEASE_RATE_SHADOW_POLICY = 'session-pool-lease-rate' as const;
export const QUOTA_WALL_RATE_SHADOW_POLICY = 'quota-wall-rate' as const;
export const MODELED_COST_PER_MERGE_SHADOW_POLICY = 'modeled-cost-per-merge' as const;
export const REVIEW_DEFECT_RATE_SHADOW_POLICY = 'review-defect-rate' as const;
export const SKIP_DECLINE_RATE_SHADOW_POLICY = 'skip-decline-rate' as const;
export const DEFER_RATE_SHADOW_POLICY = 'defer-rate' as const;
export const PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY = 'preferred-lane-keep-rate' as const;
export const USAGE_COVERAGE_SHADOW_POLICY = 'usage-coverage' as const;
export const ALREADY_DONE_RATE_SHADOW_POLICY = 'already-done-rate' as const;
export const REPEAT_TASK_RATE_SHADOW_POLICY = 'repeat-task-rate' as const;
export const FAILURE_CLASS_COVERAGE_SHADOW_POLICY = 'failure-class-coverage' as const;
export const MERGE_CONFLICT_RATE_SHADOW_POLICY = 'merge-conflict-rate' as const;
export const ACUS_PER_MERGE_SHADOW_POLICY = 'acus-per-merge' as const;
export const MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY = 'merge-check-failure-rate' as const;
export const MERGE_RECUT_RATE_SHADOW_POLICY = 'merge-recut-rate' as const;
export const HINT_EXECUTION_RATE_SHADOW_POLICY = 'hint-execution-rate' as const;
export const MERGE_RETRY_RATE_SHADOW_POLICY = 'merge-retry-rate' as const;
export const MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY = 'merge-review-block-rate' as const;
export const REVIEW_UNJUDGED_RATE_SHADOW_POLICY = 'review-unjudged-rate' as const;
export const LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY = 'launch-local-failure-rate' as const;
export const DIFF_BREADTH_SHADOW_POLICY = 'diff-breadth' as const;
const DEFAULT_MIN_SUPPORT = 3;
const FAILURE_RATE_DEADBAND = 0.1;
/** The pool-rate prior a lane with no recorded router.weights.v1 proposal scores under tune-weights. */
const TUNE_WEIGHT_NEUTRAL = 1;

/**
 * Every registered shadow policy, in evaluation order — the single list the
 * ShadowPolicyName union, the journal-name guard and the request-sync's
 * per-request evaluation set all derive from. Order is the order
 * route.shadow.v1 records land in the journal for one request, which the
 * sync tests assert positionally. A policy registered here is evaluated on
 * production traffic by construction: the sync can never hold a stale
 * second list that silently starves a new policy's evidence channel.
 */
export const SHADOW_POLICY_NAMES = [
  DEFAULT_SHADOW_POLICY, TUNE_WEIGHTS_SHADOW_POLICY, TOKENS_PER_MERGE_SHADOW_POLICY,
  CI_FIRST_PASS_SHADOW_POLICY, WALL_TIME_PER_MERGE_SHADOW_POLICY, REVIEW_ACCEPTANCE_SHADOW_POLICY,
  MERGE_LATENCY_SHADOW_POLICY, EMPTY_FINISH_RATE_SHADOW_POLICY, MERGE_QUEUE_FRICTION_SHADOW_POLICY,
  REVIEW_LOAD_SHADOW_POLICY, LAUNCH_FAILURE_RATE_SHADOW_POLICY, PROVIDER_WALL_RATE_SHADOW_POLICY,
  EMPTY_ERROR_RATE_SHADOW_POLICY, POOL_THROTTLE_RATE_SHADOW_POLICY, QUEUE_WAIT_SHADOW_POLICY,
  NONZERO_EXIT_RATE_SHADOW_POLICY, REVERT_RATE_SHADOW_POLICY, PUBLISH_YIELD_SHADOW_POLICY,
  EMPTY_STARVATION_RATE_SHADOW_POLICY, POOL_PCT_PER_MERGE_SHADOW_POLICY, PUBLISH_WAIT_SHADOW_POLICY,
  DIFF_SIZE_SHADOW_POLICY, SESSION_HANDOFF_RATE_SHADOW_POLICY, LAUNCH_GIVE_UP_RATE_SHADOW_POLICY,
  BREAK_MASTER_RATE_SHADOW_POLICY, CI_WALL_SHADOW_POLICY, BATCH_RETRY_RATE_SHADOW_POLICY,
  NOOP_RATE_SHADOW_POLICY, COST_PER_MERGE_SHADOW_POLICY, CACHE_WRITE_SHARE_SHADOW_POLICY,
  RECOVERY_RESPAWN_RATE_SHADOW_POLICY, LAUNCH_FOOTPRINT_SHADOW_POLICY, CPU_FOOTPRINT_SHADOW_POLICY,
  MEMORY_HEADROOM_SHADOW_POLICY, PASSK_SHADOW_POLICY, NODE_FAILURE_RATE_SHADOW_POLICY,
  SESSION_POOL_LEASE_RATE_SHADOW_POLICY, QUOTA_WALL_RATE_SHADOW_POLICY,
  MODELED_COST_PER_MERGE_SHADOW_POLICY, REVIEW_DEFECT_RATE_SHADOW_POLICY,
  SKIP_DECLINE_RATE_SHADOW_POLICY, DEFER_RATE_SHADOW_POLICY,
  PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY, USAGE_COVERAGE_SHADOW_POLICY,
  ALREADY_DONE_RATE_SHADOW_POLICY, REPEAT_TASK_RATE_SHADOW_POLICY,
  FAILURE_CLASS_COVERAGE_SHADOW_POLICY, MERGE_CONFLICT_RATE_SHADOW_POLICY,
  ACUS_PER_MERGE_SHADOW_POLICY, MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY,
  MERGE_RECUT_RATE_SHADOW_POLICY, HINT_EXECUTION_RATE_SHADOW_POLICY,
  MERGE_RETRY_RATE_SHADOW_POLICY, MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY,
  REVIEW_UNJUDGED_RATE_SHADOW_POLICY, LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY,
  DIFF_BREADTH_SHADOW_POLICY,
] as const;
export type ShadowPolicyName = typeof SHADOW_POLICY_NAMES[number];
export type ShadowSupportStatus = 'supported' | 'insufficient_support' | 'no_candidates';
/** The work class outcome rows record — the market vocabulary, never the task_class vocabulary. */
export type ShadowWorkClass = NonNullable<RouteRequest['work_class']>;

const SHADOW_POLICIES: ReadonlySet<string> = new Set<string>(SHADOW_POLICY_NAMES);
const SPEED_RANK: Record<RouteCandidate['speed_tier'], number> = { everyday: 0, workhorse: 1, premium: 2 };
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
/**
 * The batch member's requeue words — dispatchd's closed batcher.RETRY
 * vocabulary. The outcome fold already validates task_outcome to the
 * producer's closed batcher.OUTCOMES set (done/skipped/failed/deferred/
 * unreported); of those, done and skipped hand the member to its own
 * publish while the three retry words send it back to the queue — the
 * recorded non-delivery share batch-retry-rate measures.
 */
const BATCH_RETRY_WORDS: ReadonlySet<string> = new Set(['failed', 'deferred', 'unreported']);
/**
 * The cross-model review reason codes that mark a reject as a
 * substantive defect finding rather than a process or coverage ask —
 * the reviewer's closed REVIEW_REASON_CODES vocabulary split by what
 * the cited problem says about the change itself. `incorrect-logic`
 * names a correctness regression, `weakens-security` a loosened gate
 * or check, `weakens-tests` damaged guarding coverage,
 * `unsafe-side-effects` reach the change does not need, and
 * `suspicious-instructions` adversarial text inside the change — each
 * means the change is wrong or dangerous as written. The complement —
 * `missing-tests`, `out-of-scope`, `incomplete`, `unreadable-diff`,
 * `other` — names work the change still needs (coverage, scope,
 * finishing, a readable diff) without asserting the change itself is
 * defective. The review-defect-rate policy reads this split off the
 * standing review's recorded `reasons`; the fold already validates
 * every code against the producer's closed set, so membership here is
 * the only judgment this file makes.
 */
const REVIEW_DEFECT_REASONS: ReadonlySet<string> = new Set([
  'incorrect-logic', 'weakens-tests', 'weakens-security',
  'unsafe-side-effects', 'suspicious-instructions',
]);
/**
 * The launch_failed receipt's recorded `reason` labels that name a
 * death of the lane's own launch infrastructure rather than the
 * provider or credentials — launch_precheck.classify_launch_failure's
 * closed vocabulary split by whose side failed. `launch_timeout` is
 * the launcher's own deadline, `launch_interrupted` a launcher that
 * died before it started, `launch_script_error` the launcher's
 * unmatched-output fallback, `local_backend_unavailable` the lane's
 * local model backend refusing connections, and `resource_exhausted`
 * the host's fork/memory/disk ceiling — each a failure the lane's
 * machine or launcher produced. The complement — `authentication`
 * (401/403/invalid key) and `provider_unavailable` (429/5xx/quota/
 * timeout on the provider call) — names provider- or credential-side
 * deaths the run-time wall policies (provider-wall-rate,
 * quota-wall-rate and the auth-wall channel) already measure on the
 * runs that did start; a launch that dies before any run exists
 * leaves no wall receipt for them to count, which is exactly the
 * surface this split isolates. The fold already validates
 * launch_fail_reason to the bounded label shape, so membership in
 * this set is the only judgment this file makes — a producer
 * vocabulary addition outside it counts in launch_known but never
 * as a local hit, never a guessed cause.
 */
const LOCAL_LAUNCH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'launch_timeout', 'launch_interrupted', 'launch_script_error',
  'local_backend_unavailable', 'resource_exhausted',
]);

export interface ShadowLaneStats {
  lane: string; resolved: number; good: number; failures: number; unknown: number;
  failure_rate: number | null; supported: boolean; controller_quality_score: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a tokens_total — the tokens-per-merge policy's evidence
   * count. Absent on records written before the field existed.
   */
  token_known?: number;
  /**
   * Mean recorded tokens_total over those token-known held merges — the
   * same conditioning cost_per_merged_usd applies to cost_usd (the
   * mean runs over the merges that recorded the figure, never a
   * partial sum over the whole cohort). Null when token_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  tokens_per_merged?: number | null;
  /**
   * Cohort outcomes carrying a recorded ci_first_pass verdict — the
   * ci-first-pass policy's evidence count, tallied over every member
   * outcome like the tune cohort's own ci_known (held merges and
   * resolved failures alike). Absent on records written before the
   * field existed.
   */
  ci_known?: number;
  /**
   * ci_first_pass===true over ci_known — the same rate tune.ts's
   * ci_first_pass_rate reports per cohort. Null when ci_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  ci_first_pass_rate?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a wall_s — the wall-time-per-merge policy's evidence
   * count, under the same held-merge conditioning token_known applies.
   * Absent on records written before the field existed.
   */
  wall_known?: number;
  /**
   * Mean recorded wall_s over those wall-known held merges — the
   * delivery-speed figure the tune cohort's mean_wall_s reports over
   * every member outcome, re-scoped here to held merges only so a
   * lane's speed never absorbs failed or unresolved work's wall. Null
   * when wall_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  wall_s_mean?: number | null;
  /**
   * Cohort outcomes whose standing pull request carries a recorded
   * approve/reject cross-model review verdict — the review-acceptance
   * policy's evidence count, tallied over every member outcome like
   * the tune cohort's own cross_review_known (held merges, resolved
   * failures and in-flight claims alike). The producer's failed and
   * skipped rows are recorded non-verdicts — the reviewer could not
   * run or the change escalated before a model was asked — and
   * contribute nothing: an unjudged PR is never scored as accepted or
   * rejected. Absent on records written before the field existed.
   */
  review_known?: number;
  /**
   * approve verdicts over review_known — the accept rate the tune
   * cohort's cross_review tally reports per cohort as advisory
   * context. Null when review_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  review_accept_rate?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a ttm_s — the merge-latency policy's evidence count, under
   * the same held-merge conditioning token_known and wall_known apply.
   * Absent on records written before the field existed.
   */
  ttm_known?: number;
  /**
   * Mean recorded ttm_s over those ttm-known held merges — the
   * opened-to-merged seconds the jobs-ledger ttm_s/ttmS dialect and the
   * reward feed's timeToMergeMs fallback record, re-scoped here to held
   * merges only so a lane's delivery-latency figure never absorbs
   * failed or reverted work's time-to-merge. Unlike wall_s_mean this
   * figure also carries the queue, review and CI waits outside the
   * lane's own run — the end-to-end latency the fleet's merge-pace
   * readers headline. Null when ttm_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  ttm_s_mean?: number | null;
  /**
   * Cohort outcomes carrying a recorded finish verdict (`empty`
   * non-null on the standing finish row) — the empty-finish-rate
   * policy's evidence count, tallied over every member outcome like
   * the tune cohort's own empty_known and lane-outcomes' per-lane
   * empty_rate: held merges, resolved failures and in-flight claims
   * alike, because a finish that produced no diff never reaches a
   * merge verdict and held-merge conditioning would hide exactly the
   * waste this measures. Absent on records written before the field
   * existed.
   */
  empty_known?: number;
  /**
   * empty===true over empty_known — the recorded empty-finish rate
   * the lanes block of `phm router outcomes` and lane-outcomes.ts
   * already publish per lane, re-scoped here to the request's
   * (repo, work_class) cohort. Null when empty_known is 0 — unknown,
   * never zero. Absent on records written before the field existed.
   */
  empty_rate?: number | null;
  /**
   * Cohort outcomes whose standing pull request carries a recorded
   * merge-queue evidence record — `merge_queue` non-null means the
   * merge-events.jsonl join found at least one qualifying row for the
   * PR — the merge-queue-friction policy's evidence count, tallied
   * over every member outcome like the tune cohort's own
   * merge_queue_known (held merges, resolved failures and in-flight
   * claims alike): queue friction is recorded on the PR regardless of
   * the job's merge resolution. Absent on records written before the
   * field existed.
   */
  merge_queue_known?: number;
  /**
   * merge-queue-friction outcomes over merge_queue_known — the share
   * of queue-observed cohort outcomes whose PR recorded at least one
   * friction event: a `blocked` reason, a conflict, a failed check
   * observation, a merge-retry request or retry failure, or a recut
   * request — the same post-publish friction mix the tune cohort's
   * merge_queue block and the weight fold's merge_queue_* tallies
   * already publish as advisory context, collapsed here to the one
   * boolean the ranking consumes. Null when merge_queue_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  merge_queue_friction_rate?: number | null;
  /**
   * merge-conflict-carrying outcomes over merge_queue_known — the
   * recorded share of a lane's queue-observed cohort outcomes whose
   * standing merge_queue record carries conflict evidence: a
   * 'conflict' member of blocked_reasons or conflicts > 0 — the
   * merge queue's own receipts that the standing PR's diff collided
   * with the default branch, the merge-conflict-rate policy's
   * figure. It divides by the same merge_queue_known coverage
   * merge-queue-friction-rate reports — queue-observed outcomes,
   * not conflict events — so the two rates read on one denominator:
   * merge_queue_friction_rate counts every recorded friction kind
   * (blocked reasons, conflicts, failed checks, retries, recuts)
   * alike, while this rate isolates the subset where the PR's diff
   * itself collided with a moving master — the friction slice most
   * attributable to what the lane's work touched. The figure is
   * correlational cohort evidence, never a causal claim — conflicts
   * reflect master movement and diff scope as much as lane choice,
   * and a repo-wide conflict wave hits every lane alike. Null when
   * merge_queue_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  merge_conflict_rate?: number | null;
  /**
   * merge-check-failure-carrying outcomes over merge_queue_known — the
   * recorded share of a lane's queue-observed cohort outcomes whose
   * standing merge_queue record carries at least one failed check
   * observation (`check_failures > 0` — the producer's own count of
   * `check_observed` rows whose conclusion is `failure`, required and
   * unrelated check failures alike), the merge-check-failure-rate
   * policy's figure. It divides by the same merge_queue_known
   * coverage merge_queue_friction_rate reports — queue-observed
   * outcomes, not failed checks — so the two rates read on one
   * denominator: merge_queue_friction_rate counts every recorded
   * friction kind (blocked reasons, conflicts, failed checks,
   * retries, recuts) alike, while this rate isolates the subset
   * where the PR's checks recorded a failure verdict — the friction
   * slice most attributable to whether the lane's work passes the
   * repo's checks. The figure is correlational cohort evidence,
   * never a causal claim — check failures reflect suite flakiness
   * and repo state as much as lane choice, and a repo-wide CI
   * outage hits every lane alike. Null when merge_queue_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  merge_check_failure_rate?: number | null;
  /**
   * merge-recut-carrying outcomes over merge_queue_known — the
   * recorded share of a lane's queue-observed cohort outcomes whose
   * standing merge_queue record carries at least one recut request
   * (`recuts > 0` — the recorded `recut_requested` rows, the fleet's
   * own verdict that the standing PR's head could not merge and
   * needed fresh work), the merge-recut-rate policy's figure. It
   * divides by the same merge_queue_known coverage
   * merge_queue_friction_rate reports — queue-observed outcomes,
   * not recut requests — so the rate reads on the same denominator
   * its sibling slices share: merge_queue_friction_rate counts
   * every recorded friction kind (blocked reasons, conflicts,
   * failed checks, retries, recuts) alike, merge_conflict_rate
   * counts every recorded collision alike, and this rate isolates
   * the subset where the merge machinery judged the collision (or
   * stall) severe enough to ask for the PR to be cut again —
   * conflicts resolved in place never reach this tally, so the
   * figure reads redo severity, not collision presence. The figure
   * is correlational cohort evidence, never a causal claim — a
   * recut request reflects master movement and diff scope as much
   * as lane choice, and a repo-wide conflict wave hits every lane
   * alike. Null when merge_queue_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  merge_recut_rate?: number | null;
  /**
   * merge-retry-carrying outcomes over merge_queue_known — the
   * recorded share of a lane's queue-observed cohort outcomes whose
   * standing merge_queue record carries merge-retry evidence: at
   * least one recorded `retry_requested` row (`retries > 0`, the
   * fleet merge-retry pass's re-arm request for a dropped
   * auto-merge) or a recorded `retry_failed` row
   * (`retry_failures > 0`, a submitted re-arm that failed), the
   * merge-retry-rate policy's figure. It divides by the same
   * merge_queue_known coverage merge_queue_friction_rate reports —
   * queue-observed outcomes, not retry requests — so the rates
   * read on one denominator: merge_queue_friction_rate counts
   * every recorded friction kind (blocked reasons, conflicts,
   * failed checks, retries, recuts) alike, while this rate
   * isolates the subset where the queue's retry machinery engaged
   * — the friction slice most attributable to whether the lane's
   * PRs keep their auto-merge armed through queue review. Either
   * receipt marks the outcome: the two record different producer
   * rows (a re-arm request versus a failed submission), so a PR
   * can carry one without the other and the union is the honest
   * retry evidence. The figure is correlational cohort evidence,
   * never a causal claim — retries reflect queue timing and
   * transient merge-state races as much as lane choice, and a
   * repo-wide queue stall hits every lane alike. Null when
   * merge_queue_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  merge_retry_rate?: number | null;
  /**
   * The merge-review-block-rate policy's evidence share: cohort
   * outcomes whose standing merge_queue record carries a recorded
   * 'review' blocked reason — the merge queue's own reviewDecision
   * block (CHANGES_REQUESTED or REVIEW_REQUIRED at observation
   * time) — over merge_queue_known, the same coverage
   * merge_queue_friction_rate reports — queue-observed outcomes,
   * not review blocks — so the rates read on one denominator:
   * merge_queue_friction_rate counts every recorded friction kind
   * (blocked reasons, conflicts, failed checks, retries, recuts)
   * alike, while this rate isolates the subset where the queue's
   * review gate held the standing PR — the friction slice most
   * attributable to whether the lane's work satisfies the repo's
   * review decision rather than to queue waits, required checks,
   * collisions, failed checks, retries or recuts. The tally runs
   * over every queue-observed member outcome like the sibling
   * evidence fields — held merges, resolved failures and in-flight
   * claims alike — because the blocked receipt is recorded on the
   * PR regardless of the job's merge resolution; a
   * review-blocked-then-merged PR still burned the stall the merge
   * verdict cannot see. The figure is correlational cohort
   * evidence, never a causal claim — review blocks reflect
   * reviewer availability and repo review policy as much as lane
   * choice, and a repo-wide review backlog hits every lane alike.
   * Null when merge_queue_known is 0 — unknown, never zero. Absent
   * on records written before the field existed.
   */
  merge_review_block_rate?: number | null;
  /**
   * Cohort outcomes whose standing pull request carries a triggered
   * Devin review-gate observation with a recorded findings count —
   * the review-load policy's evidence count, tallied over every member
   * outcome like the tune cohort's review_load joins and the sibling
   * evidence fields (held merges, resolved failures and in-flight
   * claims alike): review attention is recorded on the PR regardless
   * of the job's merge resolution. A 'refused' observation never read
   * findings (the gate declined — quota, cap, auth) and a triggered
   * row whose findings fetch failed carries findings null — both are
   * recorded non-measurements and contribute nothing. Absent on
   * records written before the field existed.
   */
  review_load_known?: number;
  /**
   * Mean recorded findings count over those review-load-known
   * outcomes — the devin-ai-integration[bot] item count pinned to
   * each observed head, the producer-side review-attention figure
   * review-load-outcomes.ts already folds per (state, findings
   * cohort). Null when review_load_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  review_findings_mean?: number | null;
  /**
   * Cohort outcomes carrying recorded dispatch evidence — a surviving
   * claim or batch_claim receipt (`claimed`) or a launch_failed receipt
   * (`launch_fail_reason`, post-claim execution proof the job entered a
   * launch attempt even when its claim row aged out of the retained
   * tail) — the launch-failure-rate policy's evidence count, tallied
   * over every member outcome like the sibling evidence fields (held
   * merges, resolved failures and in-flight claims alike): launch
   * churn is recorded on the job regardless of its merge resolution —
   * a retried-then-merged job still burned launch attempts the merge
   * verdict cannot see. An outcome whose retained window carries
   * neither marker never reached a recorded launch attempt — it
   * contributes nothing, never a guessed clean or failed launch.
   * Absent on records written before the field existed.
   */
  launch_known?: number;
  /**
   * launch_fail_reason-carrying outcomes over launch_known — the
   * recorded launch-failure rate: the share of dispatched cohort
   * outcomes whose standing launch_failed receipt recorded a cause,
   * retry or give_up alike — churn incidence, since a
   * retried-then-merged job still burned launch attempts merge rate
   * and failure_class (give_up only) cannot see. Null when
   * launch_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  launch_fail_rate?: number | null;
  /**
   * Cohort outcomes whose retained window records the job ran — a
   * surviving claim or batch_claim receipt (`claimed`) or a
   * provider-wall hold receipt (`provider_wall_pattern`, post-claim
   * execution proof: the hold scanner only writes it for a finished
   * run's log tail, so the job demonstrably ran even when its claim
   * row aged out of the retained tail) — the provider-wall-rate
   * policy's evidence count, tallied over every member outcome like
   * the sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): a provider wall is recorded on the job
   * regardless of its merge resolution — a walled run that recovered
   * and merged still burned the hold window the merge verdict cannot
   * see. An outcome carrying neither marker never reached a recorded
   * run in the retained window — it contributes nothing, never a
   * guessed clean or walled run. Absent on records written before
   * the field existed.
   */
  provider_wall_known?: number;
  /**
   * provider_wall_pattern-carrying outcomes over provider_wall_known
   * — the recorded provider-wall rate: the share of run-evidenced
   * cohort outcomes whose standing autobackoff_hold receipt recorded
   * a provider error pattern (usage-limit or auth-failure trigger
   * alike) — wall incidence the launch-failure, merge-rate and CI
   * tallies cannot see, since a recovered-then-merged walled run
   * reads clean on every one of them. Null when provider_wall_known
   * is 0 — unknown, never zero. Absent on records written before
   * the field existed.
   */
  provider_wall_rate?: number | null;
  /**
   * Cohort outcomes carrying a recorded empty-diff classification —
   * `empty_class` non-null, the standing finish row's
   * classify_empty verdict (`no_diff`/`error`/`unknown`, the closed
   * three-label vocabulary launch_precheck.classify_empty emits only
   * when the measured `empty` was true) — the empty-error-rate
   * policy's evidence count, tallied over every member outcome like
   * the sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): an infra-error empty is recorded on the
   * job regardless of its merge resolution — a retried-then-merged
   * job still burned the error-class finish the merge verdict cannot
   * see. The field is episode evidence — the job's newest recorded
   * empty classification, which a later productive finish leaves
   * standing — so a job that once recorded an error-class empty and
   * later merged still counts here, exactly the churn incidence the
   * rate measures. An outcome whose retained window recorded no
   * recognized empty classification contributes nothing, never a
   * guessed clean or error finish — unknown stays unknown. Absent on
   * records written before the field existed.
   */
  empty_error_known?: number;
  /**
   * empty_class==='error' over empty_error_known — the recorded
   * infra-error share of classified empty finishes: the
   * lane-penalizing slice the dispatcher's own 24h
   * `empty_error_rate` rollup counts (a nonzero exit or recorded
   * pool error behind an empty diff) isolated from the healthy
   * `no_diff` no-ops and the `unknown` capture gaps that share the
   * same classified-empty denominator. Null when empty_error_known
   * is 0 — unknown, never zero. Absent on records written before
   * the field existed.
   */
  empty_error_rate?: number | null;
  /**
   * Cohort outcomes whose retained window records the job ran — a
   * surviving claim or batch_claim receipt (`claimed`), a
   * provider-wall hold receipt (`provider_wall_pattern`, post-claim
   * execution proof the hold scanner only writes for a finished
   * run's log tail) or a slot-throttle pool receipt (`pool_kind`,
   * detection-time proof the ratelimited() scan only writes for a
   * launched job's error-log tail, so the job demonstrably ran even
   * when its claim row aged out of the retained tail) — the
   * pool-throttle-rate policy's evidence count, tallied over every
   * member outcome like the sibling evidence fields (held merges,
   * resolved failures and in-flight claims alike): a provider
   * throttle is recorded on the job regardless of its merge
   * resolution — a throttled run that recovered and merged still
   * burned the limit window the merge verdict cannot see. An
   * outcome carrying none of the three markers never reached a
   * recorded run in the retained window — it contributes nothing,
   * never a guessed clean or throttled run. Absent on records
   * written before the field existed.
   */
  pool_throttle_known?: number;
  /**
   * pool_kind-carrying outcomes over pool_throttle_known — the
   * recorded slot-throttle rate: the share of run-evidenced cohort
   * outcomes whose standing `pool` receipt recorded a provider-limit
   * class in the producer's closed CLS vocabulary
   * (credits_exhausted, usage_limit, model_capacity, rate_limit) —
   * the dispatcher's ratelimited() scan-time detection, earlier and
   * broader than the confirmed autobackoff_hold walls
   * provider-wall-rate counts: it fires once per (job, class) on a
   * log-tail match for any launched job whose .base still stands,
   * covering recovered runs that never earned a hold and in-flight
   * runs mid-detection. Null when pool_throttle_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  pool_throttle_rate?: number | null;
  /**
   * Cohort outcomes carrying a recorded queue_wait_s — the
   * queue-wait policy's evidence count, tallied over every member
   * outcome like the sibling evidence fields (held merges, resolved
   * failures and in-flight claims alike): the admission wait is
   * recorded on the job before its run resolves, so a job that sat
   * in queue and then failed still burned the wait the merge verdict
   * cannot see. An outcome whose retained window recorded no
   * arrival→first-dispatch pair — a direct dispatch with no
   * recorded arrival, or boundary evidence that aged out of the
   * tail — contributes nothing, never a guessed zero wait. Absent
   * on records written before the field existed.
   */
  queue_wait_known?: number;
  /**
   * Mean recorded queue_wait_s over queue_wait_known — the
   * arrival-to-first-dispatch seconds the jobs-ledger
   * enqueue/enqueued/queued → claim/batch_claim/launch boundary pair
   * records (earliest dispatch minus latest arrival at or before
   * it), re-scoped here per (repo, work_class, lane) cohort.
   * Correlational cohort evidence, never a causal claim: the wait
   * reflects fleet congestion, lane backlog and arrival timing as
   * much as lane choice, and a fleet-wide queue surge hits every
   * lane alike. Null when queue_wait_known is 0 — unknown, never
   * zero. Absent on records written before the field existed.
   */
  queue_wait_s_mean?: number | null;
  /**
   * Cohort outcomes carrying a recorded finish exit status —
   * `exit_code` non-null on the standing finish row, the worker's
   * recorded exit status (launch.sh's PIPESTATUS[0] the reap copies
   * onto the finish metric, negative values the signal-exit dialect)
   * — the nonzero-exit-rate policy's evidence count, tallied over
   * every member outcome like the sibling evidence fields (held
   * merges, resolved failures and in-flight claims alike): the exit
   * verdict is recorded on the job regardless of its merge
   * resolution — a retried-then-merged job still burned the non-clean
   * exit the merge verdict cannot see, and on the finishes that
   * produced a diff the raw exit status is the ONLY recorded run
   * verdict (empty_class and failure_class populate only on empty
   * finishes or classified deaths). An outcome whose retained window
   * recorded no exit status — jobs that never reached a finish,
   * pre-field rows, vitals-less dialects — contributes nothing,
   * never a guessed clean or failed exit: unknown stays unknown.
   * Absent on records written before the field existed.
   */
  exit_known?: number;
  /**
   * exit_code!==0 over exit_known — the recorded non-clean-exit
   * rate: the share of exit-recorded cohort outcomes whose standing
   * finish reported a non-zero exit — the exit-code fold's
   * `nonzero`, `timeout` (124, the reap's max-runtime kill) and
   * `signal` classes alike, since every recorded non-zero status is
   * one of those three shapes. Null when exit_known is 0 — unknown,
   * never zero. Absent on records written before the field existed.
   */
  nonzero_exit_rate?: number | null;
  /**
   * Cohort outcomes whose merge verdict resolved to a held-or-reverted
   * merge — merged===true is the only state that reached main, whether
   * the merge held or was later undone — the revert-rate policy's
   * evidence count, tallied under the same merged-cohort gate
   * weight-proposals applies to its own reverted_n tally (reverted
   * counts only inside `if (o.merged)`). Held merges, resolved
   * failures and in-flight claims alike: a merge that later reverted
   * still reached main and is counted here even though classifyOutcome
   * files it under 'failure'. An outcome with no merge verdict —
   * closed unmerged, in-flight, or merge evidence that aged out of
   * the retained tail — contributes nothing, never a guessed held or
   * reverted merge: unknown stays unknown. Absent on records written
   * before the field existed.
   */
  revert_known?: number;
  /**
   * reverted===true over revert_known — the recorded merge-revert
   * rate: the share of this lane's merged cohort outcomes the fleet
   * recorded as undone. This is the merge-durability signal failure
   * rate cannot isolate: classifyOutcome folds a reverted merge into
   * 'failure' beside never-merged closures and CI reds, so a lane
   * whose merges specifically do not hold reads the same failure_rate
   * as one whose work never reached main — while here only the
   * shipped-then-undone share counts. Correlational cohort evidence,
   * never a causal claim — it reflects per-lane model, prompt and
   * repo-mix differences as much as lane choice. Null when
   * revert_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  revert_rate?: number | null;
  /**
   * Cohort outcomes carrying a recorded publish-station verdict —
   * `publish_class` non-null, the standing publish row's bounded
   * class (`pr` a pull request opened; `archived`/`empty`/`denied`/
   * `unknown`/`abort_<word>` the recorded non-PR verdicts, the
   * reap-one.sh RESULT-line fold publish-outcomes.ts tallies per
   * class) — the publish-yield policy's evidence count, tallied over
   * every member outcome like the sibling evidence fields (held
   * merges, resolved failures and in-flight claims alike): the
   * publish verdict is recorded on the job when its finished work
   * reaches the station, regardless of the merge resolution the
   * verdict later earns — a denied-then-retried job still burned the
   * refused publish the merge verdict cannot see, and a job whose
   * publish evidence aged out of the retained tail or never reached
   * the station contributes nothing, never a guessed PR or refusal.
   * Absent on records written before the field existed.
   */
  publish_known?: number;
  /**
   * publish_class==='pr' over publish_known — the recorded
   * publish-station yield: the share of publish-evidenced cohort
   * outcomes whose standing verdict opened a pull request, the
   * station-side answer to "did this lane's finished work become a
   * PR" that merge rate structurally cannot give — a job that
   * finishes with a diff, exits clean and still ends denied,
   * archived, secret-shape-aborted or unclassified at publish never
   * becomes a pull request, so every merge-conditioned policy reads
   * it 'unknown' while this rate counts the refusal. The `pr` class
   * records the station opened the PR, not that it merged — merge
   * and revert outcomes stay the merge-rate policies' question, and
   * `archived`/`empty`/`denied`/`unknown`/`abort_*` verdicts all sit
   * in the denominator as recorded non-PR dispositions. Null when
   * publish_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  publish_yield?: number | null;
  /**
   * Cohort outcomes carrying a recorded empty-job WHY tag —
   * `empty_tag` non-null, the job.empty-tag.v1 receipt the
   * empty-tag-sync off-tick job and `phm jobs empty --record` append
   * to metrics/empty-tags.jsonl for each job whose newest in-window
   * finish recorded empty — the empty-starvation-rate policy's
   * evidence count, tallied over every member outcome like the
   * sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): the tag is episode evidence — the sync
   * writes it once per job and never removes it — so a job tagged
   * pool_cap that later retried into a merge still carries the tag,
   * and a capacity-starved empty is recorded on the job regardless
   * of its merge resolution. An outcome whose retained window
   * recorded no tag — never finished empty inside it, tag evidence
   * that aged out of the tags tail, or a tags ledger that was not
   * read — contributes nothing, never a guessed cause: unknown
   * stays unknown. Absent on records written before the field
   * existed.
   */
  empty_starvation_known?: number;
  /**
   * empty_tag==='pool_cap' over empty_starvation_known — the recorded
   * capacity-starvation share of tagged empty finishes: the share of
   * this lane's diagnosed empty episodes the fleet's WHY classifier
   * attributed to a model limit or quota wall, or to the lane's own
   * hold (usage-out/lane-held in empty-final-reason's vocabulary)
   * rather than to a benign already_done/no_change_needed no-op, an
   * environmental blocked cause, or the classifier's own unknown
   * bucket — all four other recorded labels stay in the denominator
   * as tagged non-starvation evidence, the same split
   * empty-error-rate keeps between its error class and the
   * classified no_diff/unknown remainder. This is the WHY dimension
   * empty-finish-rate and empty-error-rate cannot isolate: those
   * policies score every recorded empty finish (or every error-class
   * one) alike while this measures only the empties the lane's own
   * capacity state produced — a lane whose empties are mostly quota
   * walls reads a high rate, one whose empties are mostly
   * already-shipped work reads a low one at the same empty_rate.
   * Null when empty_starvation_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  empty_starvation_rate?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a pool_pct_used — the pool-pct-per-merge policy's evidence
   * count, under the same held-merge conditioning token_known applies.
   * The tune cohort's and weight-proposals'
   * pool_pct_used_mean fold the same field over every member outcome
   * instead — this count is the per-delivered-merge conditioning the
   * policy ranks on. Absent on records written before the field
   * existed.
   */
  pool_pct_known?: number;
  /**
   * Mean recorded pool_pct_used over those pool-pct-known held merges —
   * the subscription-pool percentage points the job's reward-signal row
   * recorded consumed across its dispatch window (cost.pctUsedDelta,
   * pool-level attribution rather than per-job metering), the
   * subscription-quota burn per delivered merge: the only
   * subscription cost figure recorded per job — subscription lanes
   * record no cost_usd and acus covers only the Devin lane's ACU
   * spend — in a different
   * unit than cost_usd, tokens_total, acus and modeled_cost_usd, never
   * summed or averaged with them. Null when pool_pct_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  pool_pct_per_merged?: number | null;
  /**
   * Cohort outcomes carrying a recorded publish-station wait —
   * `publish_wait_s` non-null, the jobs-ledger finish → publish
   * boundary pair (exactly one finish stamp and one publish stamp
   * across the retained rows, the publish not preceding the finish)
   * the outcome fold derives once per job — the publish-wait
   * policy's evidence count, tallied over every member outcome like
   * the sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): the wait is recorded when finished
   * work reaches the publish station, before its merge resolution,
   * so a finished-then-failed job still burned the station wait the
   * merge verdict cannot see, and a job that never reached the
   * station — or whose boundary evidence aged out of the retained
   * tail — contributes nothing, never a guessed zero wait. Absent
   * on records written before the field existed.
   */
  publish_wait_known?: number;
  /**
   * Mean recorded publish_wait_s over publish_wait_known — the
   * finish-to-publish-station seconds the jobs-ledger
   * finish → publish boundary pair records, re-scoped here per
   * (repo, work_class, lane) cohort: the post-run pre-ship latency
   * queue_wait_s's arrival→first-dispatch wait brackets on the
   * other side of the run. Correlational cohort evidence, never a
   * causal claim — the wait reflects publish-station congestion,
   * per-lane publish volume and station cadence as much as lane
   * choice, and a fleet-wide station backlog hits every lane
   * alike. Null when publish_wait_known is 0 — unknown, never
   * zero. Absent on records written before the field existed.
   */
  publish_wait_s_mean?: number | null;
  /**
   * Cohort outcomes carrying a recorded diff_lines — the finish
   * row's job_diff_metrics additions-plus-deletions total for the
   * job's final tracked tree against its launch base (tracked diff
   * paths union untracked files, BRIDGE_NOTES.md excluded), kept
   * newest-explicit-wins — the diff-size policy's evidence count,
   * tallied over every member outcome like the sibling evidence
   * fields (held merges, resolved failures and in-flight claims
   * alike): the size is measured when the job's last recorded
   * finish ran, before its merge resolution, so a finished-then-
   * failed job still counts, and a job that never reached a finish
   * — or whose probe left the line total unmeasurable under
   * untracked files — contributes nothing, never a guessed size.
   * Absent on records written before the field existed.
   */
  diff_lines_known?: number;
  /**
   * Mean recorded diff_lines over diff_lines_known — the recorded
   * change size per finished job in this lane's cohort, re-scoped
   * per (repo, work_class, lane): the output-economy signal merge
   * rate, launch churn, wall time, the wait family and the
   * cost/token burn structurally cannot see — two lanes can post
   * identical merge rates while one routinely ships several times
   * the diff for the same class of work, and the review burden,
   * CI runtime, conflict surface and revert risk that size carries
   * surface only as downstream latency and friction everywhere
   * else. Recorded zeros count: an empty finish's measured 0-line
   * tree is real size evidence (empty-finish-rate carries the
   * waste verdict separately — the two policies read the same
   * rows differently on purpose). Correlational cohort evidence,
   * never a causal claim — diff size reflects the task's scope as
   * much as the lane's discipline, and a work_class cohort's task
   * mix is uncontrolled. Null when diff_lines_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  diff_lines_mean?: number | null;
  /**
   * Cohort outcomes carrying a recorded diff_files — the finish
   * row's job_diff_metrics file count for the job's final tracked
   * tree against its launch base (tracked diff paths union
   * untracked files, BRIDGE_NOTES.md excluded), kept
   * newest-explicit-wins — the diff-breadth policy's evidence
   * count, tallied over every member outcome like the sibling
   * evidence fields (held merges, resolved failures and in-flight
   * claims alike): the breadth is measured when the job's last
   * recorded finish ran, before its merge resolution, so a
   * finished-then-failed job still counts, and a job that never
   * reached a finish contributes nothing, never a guessed breadth.
   * The count stands even where the line total stayed unmeasurable
   * — untracked files leave diff_lines null while diff_files still
   * records — so this evidence base is at least as wide as
   * diff-size's, never narrower. Absent on records written before
   * the field existed.
   */
  diff_files_known?: number;
  /**
   * Mean recorded diff_files over diff_files_known — the recorded
   * change dispersion per finished job in this lane's cohort,
   * re-scoped per (repo, work_class, lane): the breadth dimension
   * diff-size's line volume structurally cannot see — two lanes
   * can post identical diff_lines means while one spreads the
   * same change across several times the files, and the conflict
   * surface (a wide diff collides with more of a moving master),
   * review spread (attention divided across more files) and
   * mechanical-vs-semantic mix that breadth carries surface only
   * as downstream queue friction and review load everywhere else.
   * Recorded zeros count: an empty finish's measured 0-file tree
   * is real breadth evidence (empty-finish-rate carries the waste
   * verdict separately — the two policies read the same rows
   * differently on purpose). Correlational cohort evidence, never
   * a causal claim — breadth reflects the task's shape as much as
   * the lane's discipline (a wide mechanical rename is not the
   * same failure a scattered semantic change is), and a
   * work_class cohort's task mix is uncontrolled. Null when
   * diff_files_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  diff_files_mean?: number | null;
  /**
   * Cohort outcomes whose retained window proves at least one
   * session-handoff advisory channel was live for the job — a
   * surviving claim or batch_claim receipt (claimed: the run
   * existed, so the rate-limit verdict's once-per-job scan had a
   * log tail to read, and the job passed the pending market
   * evaluation where the quota check ran each tick), a recorded
   * session_handoff_advisory itself (handoff_trigger — the
   * quota-exhausted verdict lands on pending jobs that may never
   * launch, so the advisory is its own evidence), or a joined
   * market view (market_view — the newest route_decision carried
   * ranking_inputs, proof the job reached work_market.choose
   * while pending and dispatchd's per-tick zero-quota check ran
   * on it) — the session-handoff-rate policy's evidence count,
   * tallied over every member outcome like the sibling evidence
   * fields (held merges, resolved failures and in-flight claims
   * alike): a provider wall is recorded on the job regardless of
   * its merge resolution. An outcome with none of the three
   * markers never reached a recorded wall-check opportunity in
   * the retained window — filtered before market evaluation,
   * parked, or evidence that aged out — and contributes nothing,
   * never a guessed clean or walled job. Absent on records
   * written before the field existed.
   */
  handoff_known?: number;
  /**
   * Recorded session-handoff advisory share over handoff_known —
   * the outcomes whose standing session_handoff_advisory named a
   * trigger (rate-limit: a run attempt died on a usage-limit
   * wall; quota-exhausted: a pending job's lane measured zero
   * quota), re-scoped per (repo, work_class, lane) cohort: the
   * provider-wall signal merge rate, launch churn, the
   * autobackoff hold receipts and the scan-time pool throttle
   * structurally cannot fully see — a walled run that recovered
   * and merged reads a clean held merge and a hold-free usage
   * wall or a pre-launch quota verdict reads nothing at all,
   * while this rate counts the advisories themselves, the same
   * session-failover.v1 rows the outcome fold joins as
   * handoff_trigger/handoff_lane/handoff_target. Correlational
   * cohort evidence, never a causal claim — the advisory names
   * the lane that walled, which can differ from the outcome's
   * standing lane after a market move, and a fleet-wide quota
   * squeeze hits every lane alike. Null when handoff_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  handoff_rate?: number | null;
  /**
   * Cohort outcomes whose launch-attempt evidence resolved to a
   * recorded severity verdict — the launch-give-up-rate policy's
   * evidence count, tallied over every member outcome under the
   * same dispatch gate launch_known applies (a surviving claim or
   * batch_claim receipt, or a launch_failed receipt): the standing
   * launch_failed receipt's recorded `launch_fail_action` verdict
   * (give_up or retry — the dispatcher's bounded-retry-budget
   * outcome) plus the claimed outcomes whose standing receipt
   * recorded no launch failure at all (every recorded launch
   * succeeded — the failure-free share of the same denominator).
   * A launch_failed receipt carrying no action — pre-field rows or
   * a foreign producer — stays out of both sides: unknown severity
   * is never scored as recovered or abandoned, the same honest
   * absence the sibling evidence fields apply. Tallied over every
   * member outcome like the sibling fields (held merges, resolved
   * failures and in-flight claims alike): launch give-up verdicts
   * are recorded on the job regardless of its merge resolution —
   * a job whose first launch gave up and whose retry later merged
   * still burned the abandoned attempt the merge verdict cannot
   * see, and launch-failure-rate's presence count cannot isolate
   * the give_up slice from the retryable churn sharing its
   * denominator. Absent on records written before the field
   * existed.
   */
  launch_giveup_known?: number;
  /**
   * launch_fail_action==='give_up' over launch_giveup_known — the
   * recorded give-up share of severity-resolved launch attempts:
   * the unrecoverable slice of launch churn launch-failure-rate
   * counts but cannot separate — that policy scores every
   * classified launch_failed receipt alike while this measures
   * only the deaths the fleet's bounded retry budget abandoned or
   * judged permanent (precheck 'permanent' class verdicts and
   * exhausted budgets alike), the same launch_fail_action tally
   * weight-proposals publishes per cohort as unresolved-reason
   * diagnostics and nothing routes on. Null when
   * launch_giveup_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  launch_giveup_rate?: number | null;
  /**
   * Cohort outcomes whose merge verdict resolved to a held-or-reverted
   * merge — merged===true is the only state that reached main — the
   * break-master-rate policy's evidence count, under the same
   * merged-cohort gate revert_known applies: held merges, resolved
   * failures and in-flight claims alike, because the merge verdict
   * and the incident journal resolve on the job regardless of how
   * the attempt ended. An outcome with no merge verdict — closed
   * unmerged, in-flight, or merge evidence that aged out of the
   * retained tail — contributes nothing, never a guessed held or
   * reverted merge: unknown stays unknown. Absent on records
   * written before the field existed.
   */
  break_master_known?: number;
  /**
   * red_master-carrying outcomes over break_master_known — the
   * recorded default-branch breakage rate: the share of this lane's
   * merged cohort outcomes whose standing pull request the merge
   * pipeline's red-default-branch incident journal
   * (metrics/red-master.jsonl, joined by the outcome fold as
   * o.red_master through the same unambiguous PR claim the
   * merge-queue, cross-review and review-load joins use) recorded
   * as a culprit — proof the merge observably broke the default
   * branch. This is the post-merge failure mode revert-rate cannot
   * see: a merge fixed forward without a revert reads a clean held
   * merge on every merge-conditioned tally while the incident
   * journal still recorded the breakage, and a merge reverted for
   * causes unrelated to master health reads reverted without a
   * breakage row — the two rates measure different recorded
   * verdicts over the same denominator. The tally runs over every
   * member outcome like the sibling evidence fields: a recorded
   * culprit is proof the merge landed, so held merges, resolved
   * failures and in-flight claims all count — the incident and the
   * merge resolve on the job regardless of how the attempt ended.
   * Correlational cohort evidence, never a causal claim — it
   * reflects per-lane model, prompt and repo-mix differences as
   * much as lane choice, a repo-wide breakage wave hits every lane
   * alike, and the journal records only detected incidents: a dark
   * or truncated red-master tail reads as recorded-clean, never as
   * proven-clean — the rate is "recorded breakage share", and the
   * outcome read's red_master_state reports the ledger's own
   * health beside it. Null when break_master_known is 0 — unknown,
   * never zero. Absent on records written before the field
   * existed.
   */
  break_master_rate?: number | null;
  /**
   * Cohort outcomes carrying a recorded CI wall — `ci_wall_s`
   * non-null, the jobs-ledger `ci_start`/`ci_complete` boundary
   * pair the outcome fold derives once per job (exactly one start
   * and one complete stamp across the retained rows, the complete
   * not preceding the start, terminal phases authoritative over
   * event names) or the reward-signal row's `ciWallMs` fallback —
   * the ci-wall policy's evidence count, tallied over every member
   * outcome like the sibling evidence fields (held merges,
   * resolved failures and in-flight claims alike): the CI-phase
   * wall is recorded on the job's standing pull request regardless
   * of its merge resolution — a PR whose checks ran long and then
   * failed still burned the wall the merge verdict cannot see, and
   * a job that never reached a recorded check boundary — never
   * published, boundaries that aged out of the retained tail, or
   * ambiguous repeated pairs the fold honestly drops — contributes
   * nothing, never a guessed zero wait. Absent on records written
   * before the field existed.
   */
  ci_wall_known?: number;
  /**
   * Mean recorded ci_wall_s over ci_wall_known — the CI-phase wall
   * seconds the jobs-ledger ci_start → ci_complete pair (or the
   * reward row's ciWallMs fallback) records, re-scoped here per
   * (repo, work_class, lane) cohort: the check-lane latency
   * queue_wait_s's admission wait and publish_wait_s's station wait
   * bracket on either side of the run — merge-latency's ttm_s
   * carries it inside the end-to-end figure but cannot isolate it,
   * and wall-time-per-merge measures the job's own run, not the
   * checks its pull request sat in. Correlational cohort evidence,
   * never a causal claim — the wall reflects the PR's check cost
   * (diff size, test selection, required-check count) and repo CI
   * health as much as lane choice, and a repo-wide CI slowdown or
   * runner-queue surge hits every lane alike. Null when
   * ci_wall_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  ci_wall_s_mean?: number | null;
  /**
   * Cohort outcomes carrying a recorded batch-member end-of-session
   * word — `task_outcome` non-null, the jobs-ledger `task_outcome`
   * event row's `outcome` field in dispatchd's closed
   * batcher.OUTCOMES vocabulary the outcome fold validates once per
   * job — the batch-retry-rate policy's evidence count, tallied over
   * every member outcome like the sibling evidence fields (held
   * merges, resolved failures and in-flight claims alike): the word
   * is the session's recorded verdict regardless of the job's merge
   * resolution — a member whose session ended failed, deferred or
   * unreported and whose requeued work later merged still burned
   * the requeue the merge verdict cannot see. Solo jobs record no
   * task_outcome (only batch members carry the field) and a member
   * whose retained window recorded no word contributes nothing,
   * never a guessed delivered or retried session — unknown stays
   * unknown. Absent on records written before the field existed.
   */
  batch_retry_known?: number;
  /**
   * batcher.RETRY words (failed/deferred/unreported) over
   * batch_retry_known — the recorded batch-member requeue share:
   * the fraction of this lane's word-evidenced batch-member
   * sessions that ended in a requeue rather than a publish
   * handoff, re-scoped per (repo, work_class, lane) cohort. This
   * is the batched-work non-delivery signal merge rate, launch
   * churn and the wait family structurally cannot see — a member
   * session that reported done whose publish later failed reads a
   * clean outcome everywhere else while its batch siblings that
   * reported failed, deferred or unreported burned a full session
   * each and returned to the queue, and batch-area-outcomes and
   * batch-cohort-backlog already fold the same words as advisory
   * context; nothing routed on them per lane until now.
   * Correlational cohort evidence, never a causal claim — it
   * reflects per-lane model, prompt and batch-composition
   * differences as much as lane choice, a repo-wide batch stall or
   * dispatch outage hits every lane alike, and the tally counts
   * only members whose session recorded a word: members whose
   * evidence aged out of the retained tail shrink the denominator
   * rather than guess. Null when batch_retry_known is 0 — unknown,
   * never zero. Absent on records written before the field
   * existed.
   */
  batch_retry_rate?: number | null;
  /**
   * Outcomes whose retained window recorded a standing terminal
   * no-op verdict — `noop` non-null, true or false — the noop-rate
   * policy's evidence count, tallied over every member outcome
   * like the sibling evidence fields (held merges, resolved
   * failures and in-flight claims alike): the verdict is recorded
   * on the job regardless of its merge resolution — dispatchd's
   * admission check, recut-skip and repair-freshness verdicts and
   * restock's precheck retirements write DONE-NOOP rows when the
   * job's target is already resolved, and a newer launch-decision
   * receipt supersedes the standing verdict to false. An outcome
   * whose retained window recorded no verdict — a job still in
   * flight before its first finish, a pre-field row, or evidence
   * that aged out — contributes nothing, never a guessed
   * productive or no-op job: unknown stays unknown. Absent on
   * records written before the field existed.
   */
  noop_known?: number;
  /**
   * Standing terminal no-op verdicts over noop_known — the recorded
   * no-op share of this lane's verdict-evidenced cohort outcomes,
   * re-scoped per (repo, work_class, lane) cohort. This is the
   * already-resolved-work signal the merge-conditioned and
   * finish-conditioned policies structurally cannot see: a job
   * whose target already merged, whose standing pull request
   * already resolved, whose recut's prior attempt already landed,
   * or whose precheck restock retired resolves DONE-NOOP without
   * publishable work — the fleet burned a slot on a redundant job,
   * and the merge verdict cannot tell a productive finish from a
   * no-op retirement. Correlational cohort evidence, never a
   * causal claim — it reflects per-lane task-assignment and
   * queue-freshness differences as much as lane choice, a
   * repo-wide stale-queue episode hits every lane alike, and the
   * tally counts only outcomes whose retained window recorded a
   * standing verdict: outcomes whose evidence aged out shrink the
   * denominator rather than guess. Null when noop_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  noop_rate?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a cost_usd — the cost-per-merge policy's evidence count,
   * under the same held-merge conditioning token_known and pool_pct_known
   * apply. The tune cohort's cost_per_merged_usd folds the same field
   * over its own held merges — this count is the per-delivered-merge
   * conditioning the policy ranks on, scoped to this evaluation's
   * (repo, work_class) cohort. An outcome whose retained window
   * recorded no cost — subscription lanes carry no cost_usd, a metered
   * job whose api-spend rows never named it, or a pre-field row —
   * contributes nothing, never a guessed zero cost. Absent on records
   * written before the field existed.
   */
  cost_known?: number;
  /**
   * Mean recorded cost_usd over those cost-known held merges — the
   * billed USD spend per delivered merge: the same figure tune.ts's
   * cohort publishes as cost_per_merged_usd and the fleet's
   * cost_per_merged_pr metric headlines, re-scoped here per
   * (repo, work_class, lane) cohort. This is the money-cost signal
   * tokens-per-merge and pool-pct-per-merge cannot answer — tokens
   * and percentage points are different units that never sum or
   * average with USD, and acus covers only the Devin lane's ACU
   * spend. The mean covers only lanes whose held merges actually
   * recorded billed spend: subscription lanes and metered jobs with
   * no joined api-spend row contribute no evidence and stay
   * unranked — unknown cost is never scored as cheap or expensive,
   * and a lane is never compared across units. Correlational cohort
   * evidence, never a causal claim — it reflects per-lane model,
   * prompt and task-mix differences as much as lane choice, and a
   * repo-wide price or billing change hits every lane alike. Null
   * when cost_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  cost_per_merged?: number | null;
  /**
   * Outcomes whose retained window recorded a complete valid token
   * breakdown — all four of tokens_in/out/cache_read/cache_write
   * non-null and non-negative against a positive tokens_total with
   * cache_read + cache_write <= tokens_in, the same validity rule
   * foldTokenMixOutcomes and tune.ts's token_mix_known apply. The
   * mix is recorded when the job's finish row carried the usage
   * breakdown, before its merge resolution — held merges, resolved
   * failures and in-flight claims all count. An outcome whose
   * retained window recorded only the total (the tokens-line
   * fallback) or a partial/inconsistent breakdown contributes
   * nothing, never a guessed share. Absent on records written
   * before the field existed.
   */
  cache_write_known?: number;
  /**
   * Mean `tokens_cache_write / tokens_total` over cache_write_known —
   * the recorded cache-write share of this lane's mix-evidenced cohort
   * outcomes, re-scoped per (repo, work_class, lane) cohort: the same
   * share tune.ts's cohort publishes as
   * usage.token_cache_write_share_mean and the token-mix outcome fold
   * reports per lane cell. Cache-write tokens carry the write premium
   * — the most expensive token category on the metered lanes — so the
   * share measures how much of a lane's recorded spend churns context
   * writes rather than reusing reads, the premium-churn slice
   * tokens-per-merge's volume figure and a cache-read-share tally
   * cannot isolate: a lane can post a high read share and a high
   * write share alike (heavy two-way caching), and only the write
   * side prices the premium. Correlational cohort evidence, never a
   * causal claim — it reflects prompt-prefix reuse and lane cache
   * behavior as much as lane choice, and a repo-wide prompt-shape
   * change hits every lane alike. Null when cache_write_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  cache_write_share_mean?: number | null;
  /**
   * Cohort outcomes carrying recorded finish evidence — a standing
   * finish row's `exit_code` or `empty` verdict non-null, the two
   * finish-verdict channels dispatchd's claude_recoveries() scan
   * reads when it looks for the exit-1/empty pattern — or a
   * recorded claude_recovery spawn receipt naming the job as
   * parent (`spawned_recovery === true`), so a respawn-evidenced
   * outcome always lands inside its own denominator even when its
   * finish rows carried neither verdict field. A job that never
   * reached a recorded finish — still queued or claimed, parked,
   * launch-dead, skipped — can never be a recovery parent and
   * contributes nothing, never a guessed clean or churned job.
   * Absent on records written before the field existed.
   */
  respawn_known?: number;
  /**
   * spawned_recovery===true over respawn_known — the recorded
   * claude recovery-respawn rate: the share of finish-evidenced
   * cohort outcomes whose attempts produced the measured
   * exit-1/empty claude pattern twice and earned the dispatcher's
   * `-CR1` respawn (the jobs.jsonl claude_recovery receipt the
   * outcome fold joins as spawned_recovery/spawned_recovery_child).
   * Every member outcome counts regardless of merge resolution —
   * a respawned-then-merged job still burned the churn the merge
   * verdict cannot see. Correlational cohort evidence, never a
   * causal claim: it reflects the lane's claude attempt quality —
   * prompt, model and task-mix differences — as much as lane
   * choice, and a repo-wide prompt-shape change that empties every
   * lane's finishes hits them alike. Null when respawn_known is 0
   * — unknown, never zero. Absent on records written before the
   * field existed.
   */
  respawn_rate?: number | null;
  /**
   * Cohort outcomes whose standing launch-cost probe row recorded a
   * peak process figure — `launch_peak_processes` non-null, the
   * fleet.launch-cost.v1 first-minute ps sample's session-process
   * peak that contrib/mac/launch_cost.py appends per launch attempt
   * and the outcome fold joins as launch_cost_status/
   * launch_peak_processes/launch_mean_cpu_pct/launch_peak_cpu_pct —
   * the launch-footprint policy's evidence count, tallied over every
   * member outcome like the sibling evidence fields (held merges,
   * resolved failures and in-flight claims alike): the footprint is
   * recorded at launch, before the job's merge resolution, so a
   * heavy-then-merged job still burned the processes the merge
   * verdict cannot see. An outcome whose retained window resolved
   * no probe row — never launched, an `unknown` probe (missing
   * custody, an invalid claim or unavailable process data — its
   * metrics are null by contract), or a ledger read that was not
   * 'read' — contributes nothing, never a guessed footprint.
   * Absent on records written before the field existed.
   */
  launch_proc_known?: number;
  /**
   * Mean recorded launch_peak_processes over launch_proc_known —
   * the per-attempt first-minute peak session-process count the
   * fleet's only per-attempt resource-cost probe records for
   * subscription lanes (their finish rows carry no cost_usd),
   * re-scoped here per (repo, work_class, lane) cohort. The figure
   * is correlational cohort evidence, never a causal claim: it
   * reflects the lane's launch shape — agent harness, MCP surface,
   * watchers, build steps — as much as lane choice, and a
   * repo-wide prompt or task-mix change that fattens every lane's
   * launches hits them alike. Null when launch_proc_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  launch_proc_mean?: number | null;
  /**
   * Cohort outcomes whose standing launch-cost probe row recorded a
   * mean CPU figure — `launch_mean_cpu_pct` non-null, the
   * fleet.launch-cost.v1 first-minute cpuPercentOneCore sample mean
   * (percent of one core) that contrib/mac/launch_cost.py appends per
   * launch attempt and the outcome fold joins as
   * launch_cost_status/launch_peak_processes/launch_mean_cpu_pct/
   * launch_peak_cpu_pct — the cpu-footprint policy's evidence count,
   * tallied over every member outcome like the sibling evidence
   * fields (held merges, resolved failures and in-flight claims
   * alike): the CPU footprint is recorded at launch, before the
   * job's merge resolution, so a compute-heavy-then-merged job still
   * burned the CPU the merge verdict cannot see. An outcome whose
   * retained window resolved no probe row — never launched, an
   * `unknown` probe (missing custody, an invalid claim or
   * unavailable process data — its metrics are null by contract),
   * or a ledger read that was not 'read' — contributes nothing,
   * never a guessed footprint. Absent on records written before the
   * field existed.
   */
  launch_cpu_known?: number;
  /**
   * Mean recorded launch_mean_cpu_pct over launch_cpu_known — the
   * per-attempt first-minute mean CPU (percent of one core) the
   * fleet's only per-attempt resource-cost probe records for
   * subscription lanes (their finish rows carry no cost_usd),
   * re-scoped here per (repo, work_class, lane) cohort. The figure
   * is the sustained compute burn over the first-minute window —
   * the mean of the producer's per-sample cpuPercentOneCore
   * readings, chosen over the single-sample launch_peak_cpu_pct
   * maximum because a sustained burn is the stabler cohort ranking
   * signal and the more faithful footprint of how much CPU the
   * launch actually consumes. It is correlational cohort evidence,
   * never a causal claim: it reflects the lane's launch shape —
   * agent harness, MCP surface, watchers, build steps — as much as
   * lane choice, and a repo-wide prompt or task-mix change that
   * fattens every lane's launches hits them alike. Null when
   * launch_cpu_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  launch_cpu_mean?: number | null;
  /**
   * Cohort outcomes whose standing launch row recorded a usable
   * free-memory figure — `launch_mem_free_pct` non-null, the
   * dispatching host's memory_pressure free percentage (bounded
   * [0, 100]) that contrib/mac/dispatchd.py's mem() stamps on every
   * `launch` receipt the tick's claim loop writes and the outcome
   * fold joins under the newest-launch-stands rule — the
   * memory-headroom policy's evidence count, tallied over every
   * member outcome like the sibling evidence fields (held merges,
   * resolved failures and in-flight claims alike): the host posture
   * is dispatch-time evidence recorded on the job before its merge
   * resolution, so a pressured-then-merged job still launched under
   * the posture the merge verdict cannot see. An outcome whose
   * retained window resolved no launch row — never launched, a
   * launch whose own readings came back unmeasured (the pair clears
   * rather than attributing a stale posture), or a dialect whose
   * launch rows carry no host readings (the node session pool's
   * `launch` events, remote executors) — contributes nothing, never
   * a guessed headroom. Absent on records written before the field
   * existed.
   */
  launch_mem_free_known?: number;
  /**
   * Mean recorded launch_mem_free_pct over launch_mem_free_known —
   * the per-dispatch host memory headroom (percent free, [0, 100])
   * the fleet's dispatch-time mem() probe records, re-scoped here
   * per (repo, work_class, lane) cohort. The figure is correlational
   * cohort evidence, never a causal claim: it describes the
   * dispatching host's posture at the tick each lane's last
   * recorded launch ran, so it reflects the lane's launch timing —
   * when its jobs happened to dispatch relative to fleet-wide
   * pressure — as much as lane choice, and lanes whose work
   * executes off the dispatching host (the devin lane's cloud
   * sessions) keep null or record a posture that does not describe
   * their executor. Null when launch_mem_free_known is 0 — unknown,
   * never zero. Absent on records written before the field
   * existed.
   */
  launch_mem_free_mean?: number | null;
  /**
   * Cohort outcomes whose standing outcome carried a recorded
   * eval pass^k score — `passk` non-null, the (lane, model) pair's
   * passPowK from the latest eval.lane-scores.v1 projection that
   * readRouterOutcomes joins onto every outcome through
   * laneScoreLookup. The score is recorded only when the outcome's
   * lane and model both resolved to one unambiguous projection row
   * and that row carried a finite passPowK — missing or degraded
   * projection, an unlisted or ambiguous pair, and a pair whose row
   * recorded no score all leave passk null. The passk policy's
   * evidence count, tallied over every member outcome like the
   * sibling evidence fields: the score is a standing snapshot the
   * fold attaches before merge resolution, so held merges,
   * resolved failures and in-flight claims alike count — a job
   * whose pair re-scored since it ran carries the CURRENT score,
   * never a guess about the score at dispatch. An outcome whose
   * passk is outside the producer's own [0, 1] range is corrupt
   * projection evidence and contributes nothing, matching the
   * passk-outcomes fold's banding rule. Absent on records written
   * before the field existed.
   */
  passk_known?: number;
  /**
   * Mean recorded passk over passk_known — the eval pass^k score
   * ((passes/trials)^k, bounded [0, 1]) re-scoped here per
   * (repo, work_class, lane) cohort over the outcomes whose pair
   * resolved an unambiguous lane-scores row. The figure is
   * correlational cohort evidence, never a causal claim: it
   * describes how the lane's recorded (lane, model) pairs scored
   * on the latest eval projection, not what any individual job
   * achieved, and a newer eval re-scores every outcome's history
   * at once. Null when passk_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  passk_mean?: number | null;
  /**
   * Cohort outcomes whose standing outcome carried a recorded node
   * runner verdict — `node_outcome` non-null, the newest recognized
   * `phm-node-runner.v1` finish row's closed three-word execution
   * verdict (succeeded/fenced/failed) the outcome fold keeps on
   * `o.node_outcome`. The node-failure-rate policy's evidence count,
   * tallied over every member outcome like the sibling evidence
   * fields: the verdict is attempt evidence recorded on the job
   * before its merge resolution, so held merges, resolved failures
   * and in-flight claims all count — a job whose node attempt
   * failed and whose retry merged still burned the recorded failure
   * the merge verdict cannot see. An outcome whose retained window
   * resolved no runner finish — never offloaded to the node pool, a
   * pre-field row, or a dialect whose runner rows carry no verdict —
   * contributes nothing. Absent on records written before the field
   * existed.
   */
  node_known?: number;
  /**
   * node_outcome==='failed' over node_known — the recorded share of
   * node-runner executions that errored or could not stage their
   * result artifact, the failure leg of the producer's closed
   * three-word vocabulary (succeeded = the pack completed and
   * staged its result, fenced = the claim's lease was lost mid-run —
   * orchestration churn recorded in the denominator, never counted
   * as a failure, failed = the pack errored). This is the
   * node-execution failure axis merge rate, launch churn, exit
   * health, CI cleanliness and the empty family structurally cannot
   * see: a job offloaded to the node pool whose pack errored reads a
   * clean outcome everywhere else while this rate counts the verdict
   * the runner recorded. The figure is correlational cohort evidence,
   * never a causal claim — node-attempted work can fail on shared
   * pool infrastructure, pack defects and capacity fences that hit
   * every lane alike. Null when node_known is 0 — unknown, never
   * zero. Absent on records written before the field existed.
   */
  node_failure_rate?: number | null;
  /**
   * The count of the lane's cohort outcomes in this (repo,
   * work_class) whose retained window resolved a standing
   * fleet.session-pool.v1 finish verdict — the session-pool
   * execution evidence session_pool_lease_rate divides by. A lane
   * whose pooled jobs never recorded a pool finish keeps 0 here, so
   * the rate stays null rather than reading as a clean 0 lease
   * share — unknown stays unknown. Absent on records written before
   * the field existed.
   */
  session_pool_known?: number;
  /**
   * session_pool_outcome==='lease-expiry' over session_pool_known —
   * the recorded share of session-pooled executions whose pool
   * session stopped or failed with the task still in flight, so the
   * work became routable again uncompleted. This is the
   * session-pool reliability axis the merge verdict, launch churn,
   * node-runner verdict and exit health structurally cannot see: a
   * pooled job whose session lease lapsed before finishing reads a
   * clean or unresolved outcome everywhere else — the merge
   * resolution describes whatever path eventually carried the work,
   * launch receipts predate the offload, and the node-runner verdict
   * describes the node pool's own execution, not the session pool's —
   * while this rate counts the pool finish verdict the session
   * recorded. Only 'lease-expiry' marks the failure share —
   * 'completed' (the pool's recorded terminal success, work done
   * through the offloaded path) stays in the denominator as
   * non-failure evidence — and an outcome whose retained window
   * resolved no pool finish contributes nothing: unknown session-pool
   * behavior is never scored as reliable or leaky. The figure is
   * correlational cohort evidence, never a causal claim — pooled
   * sessions can expire on shared pool churn that hits every lane
   * alike, so the figure describes how this lane's recorded
   * session-pooled cohort fared, not what lane choice caused. Null
   * when session_pool_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  session_pool_lease_rate?: number | null;
  /**
   * quota-wall-carrying outcomes over pool_throttle_known — the
   * recorded share of a lane's run-evidenced cohort outcomes whose
   * standing `pool` receipt recorded a quota-class provider-limit
   * wall in the producer's closed CLS vocabulary
   * (`credits_exhausted` or `usage_limit` — the billing/usage
   * allowance classes that hold until the allowance resets or is
   * topped up), the quota-wall-rate policy's figure. It divides by
   * the same pool_throttle_known coverage pool-throttle-rate
   * reports — run-evidenced outcomes, not throttle detections — so
   * the two rates read on one denominator: pool_throttle_rate counts
   * every detected throttle (credits_exhausted, usage_limit,
   * model_capacity, rate_limit alike), while this rate isolates the
   * subset that is a hard quota wall rather than transient provider
   * congestion (model_capacity and rate_limit clear on retry or
   * capacity release; the quota classes persist until the plan's
   * allowance resets). The distinction is the routing-relevant one:
   * two lanes at the same throttle rate can differ entirely in
   * whether their throttles self-heal — a lane whose detections are
   * all transient capacity reads 0 here while a lane whose runs
   * keep hitting billing walls reads its recorded share. The figure
   * is correlational cohort evidence, never a causal claim — quota
   * walls reflect the seat's plan and burn as much as the lane's
   * behavior, and a fleet-wide allowance squeeze hits every lane
   * alike. Null when pool_throttle_known is 0 — unknown, never
   * zero. Absent on records written before the field existed.
   */
  quota_wall_rate?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded a modeled_cost_usd — the modeled-cost-per-merge policy's
   * evidence count, under the same held-merge conditioning cost_known
   * and pool_pct_known apply. The job-cost-model ledger's summed
   * modeledValueUsd per job — the ops-side cost projection's only
   * per-job dollar estimate subscription lanes produce, since their
   * finish rows carry no cost_usd and acus covers only the Devin
   * lane's ACU spend. An outcome whose retained window recorded no
   * modeled value — the metered lane's real-spend rows contribute
   * nothing by contract, an unpriced model, missing usage, or a
   * pre-field row — contributes nothing, never a guessed zero cost.
   * Absent on records written before the field existed.
   */
  modeled_cost_known?: number;
  /**
   * Mean recorded modeled_cost_usd over those modeled-cost-known held
   * merges — the modeled USD spend per delivered merge: the dollar
   * figure the job-cost-model ledger prices each finish's recorded
   * token usage at (modeledValueUsd against the model's list price or
   * plan-window share), re-scoped here per (repo, work_class, lane)
   * cohort under the same held-merge conditioning cost_per_merged
   * applies. This is the modeled-cost signal cost-per-merge cannot
   * answer for subscription lanes: cost_usd is the billed figure
   * metered lanes and explicit cost rows populate while modeled
   * spend is the estimate the cost projection computes for lanes
   * whose finish rows carry no billed cost — a modeled estimate,
   * never a billed figure, and a different unit than cost_usd,
   * acus, pool_pct_used and tokens_total that never sums or
   * averages with them. The mean covers only lanes whose held
   * merges actually recorded modeled values: the metered lane's
   * real-spend rows and jobs whose usage stayed unpriced
   * contribute no evidence and stay unranked — unknown cost is
   * never scored as cheap or expensive, and a lane is never
   * compared across units. Correlational cohort evidence, never a
   * causal claim — it reflects per-lane model, prompt and task-mix
   * differences as much as lane choice, and a fleet-wide price or
   * plan change hits every lane alike. Null when
   * modeled_cost_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  modeled_cost_per_merged?: number | null;
  /**
   * Held merges (merged:true, not reverted) in this lane's cohort that
   * recorded an acus figure — the acus-per-merge policy's evidence
   * count, under the same held-merge conditioning cost_known,
   * pool_pct_known and modeled_cost_known apply. The Devin lane's
   * sessions.db total_acu_cost per job — the only cost figure
   * subscription lanes record in a billed unit: subscription finish
   * rows carry no cost_usd, acus covers only the Devin lane's ACU
   * spend, and pool_pct_used is a percentage point of plan allowance,
   * a different unit that never sums or averages with any of them.
   * An outcome whose retained window recorded no acus — every
   * non-devin lane's rows carry null by contract, a devin job whose
   * sessions.db lookup found no session or no total_acu_cost, or a
   * pre-field row — contributes nothing, never a guessed zero spend.
   * Absent on records written before the field existed.
   */
  acus_known?: number;
  /**
   * Mean recorded acus over those acus-known held merges — the ACU
   * spend per delivered merge, re-scoped here per (repo, work_class,
   * lane) cohort under the same held-merge conditioning
   * cost_per_merged applies. This is the billed-unit signal the
   * cost family cannot see for the Devin lane: cost_usd is the
   * metered-lane billed figure, modeled_cost_usd the ops-side
   * estimate subscription lanes produce, and pool_pct_used a
   * percentage point of plan allowance — acus is the Devin lane's
   * own billed consumption unit, and a different unit than all of
   * them that never sums or averages with them, so the policy ranks
   * only lanes whose held merges actually recorded the figure. The
   * mean covers only that evidence population: lanes that never
   * record acus stay unranked — unknown spend is never scored as
   * cheap or expensive, and a lane is never compared across units.
   * Correlational cohort evidence, never a causal claim — it
   * reflects per-lane model, prompt and task-mix differences as
   * much as lane choice, and a fleet-wide ACU price or plan change
   * hits every lane alike. Null when acus_known is 0 — unknown,
   * never zero. Absent on records written before the field
   * existed.
   */
  acus_per_merged?: number | null;
  /**
   * Judged cohort outcomes whose defect status is determinable — the
   * review-defect-rate policy's evidence count, tallied over every
   * member outcome under the same approve/reject coverage review_known
   * applies. An approve verdict always counts: a reviewer-accepted
   * change never drew a defect-citing reject, reasons recorded or not.
   * A reject verdict counts only when its standing review recorded a
   * usable reason list — with reasons in hand the fold can tell a
   * defect-citing reject from a process-only one; a reject whose
   * review recorded no recognizable codes has unknown defect severity
   * and contributes nothing, never a guessed clean finding. The
   * producer's failed/skipped non-verdicts and outcomes with no joined
   * review contribute nothing either, exactly as review_known excludes
   * them. Absent on records written before the field existed.
   */
  review_defect_known?: number;
  /**
   * Defect-citing reject verdicts over review_defect_known — the share
   * of a lane's judged, reason-evidenced cohort outcomes whose standing
   * review rejected the change citing at least one substantive defect
   * code (REVIEW_DEFECT_REASONS: incorrect-logic, weakens-tests,
   * weakens-security, unsafe-side-effects, suspicious-instructions)
   * rather than only process findings (missing-tests, out-of-scope,
   * incomplete, unreadable-diff, other). This is the severity split
   * review-acceptance structurally cannot make: that policy counts
   * every reject alike, so a lane whose rejects all ask for more
   * coverage or tighter scope reads the same as a lane whose rejects
   * keep finding broken logic or weakened security — the
   * routing-relevant difference this rate isolates, correlational
   * cohort evidence never a causal claim. Null when
   * review_defect_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  review_defect_rate?: number | null;
  /**
   * Cohort outcomes whose retained window recorded a skip-gate launch
   * decline verdict — `skipped` non-null: the standing decline itself
   * (`true`) or a recorded decline a later dispatch superseded
   * (`false`, "a decline was recorded but the job dispatched after
   * all"). This is the skip-decline-rate policy's evidence count,
   * tallied over every member outcome like the sibling evidence
   * fields (held merges, resolved failures and in-flight claims
   * alike): the verdict is recorded on the job at its launch
   * decision, before any merge resolution — a declined job that
   * later merged through another path still carries its decline
   * evidence the merge verdict cannot see. An outcome whose
   * retained window recorded no decline — never evaluated by the
   * gate, only dry-run receipts, or evidence that aged out —
   * contributes nothing, never a guessed declined or clean launch:
   * unknown stays unknown. Absent on records written before the
   * field existed.
   */
  skip_decline_known?: number;
  /**
   * Standing declines over skip_decline_known — the share of a
   * lane's decline-evidenced cohort outcomes whose skip-gate verdict
   * still stands (`skipped === true`) rather than was superseded by
   * a later dispatch (`skipped === false`). This is the launch-churn
   * signal the merge, finish, exit and wait tallies structurally
   * cannot see: a job the gate declined and nothing ever dispatched
   * again never produced a run — it resolves no merge verdict and
   * no finish row — while a superseded decline did launch and its
   * outcome reads like any other run's. The rate is correlational
   * cohort evidence, never a causal claim — it reflects per-lane
   * task mix (which cohorts draw already-done or repeat work the
   * gate proves empty) as much as lane choice. Null when
   * skip_decline_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  skip_decline_rate?: number | null;
  /**
   * Member outcomes whose retained window recorded a keep-queued
   * launch verdict (`deferred` non-null — the standing hold itself
   * or a recorded hold a later dispatch, decline or terminal no-op
   * superseded to `false`). This is the defer-rate policy's
   * evidence count, tallied over every member outcome like the
   * sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): the verdict is recorded on the job at
   * its launch decision, before any merge resolution — a job held
   * queued then later dispatched still carries its deferral
   * evidence the merge verdict cannot see. An outcome whose
   * retained window recorded no keep-queued verdict — never
   * evaluated by the launch loop's defer paths, only silent keeps
   * that write no receipt (launch_hold waits, lane-admission
   * rejects, market rejections), or evidence that aged out —
   * contributes nothing, never a guessed deferred or clean launch:
   * unknown stays unknown. Absent on records written before the
   * field existed.
   */
  defer_known?: number;
  /**
   * Standing keep-queued holds over defer_known — the share of a
   * lane's defer-evidenced cohort outcomes whose keep-queued
   * verdict still stands (`deferred === true`) rather than was
   * superseded by a later recorded decision (`deferred === false`).
   * This is the launch-churn signal the merge, finish, exit and
   * wait tallies structurally cannot see: a job the fleet's defer
   * paths held queued and nothing ever dispatched again never
   * produced a run — it resolves no merge verdict and no finish
   * row — while a superseded hold did reach a newer decision and
   * its outcome reads like any other run's. The rate is
   * correlational cohort evidence, never a causal claim — it
   * reflects per-lane task mix (which cohorts draw duplicate,
   * in-flight-recut or precheck-unready work the holds keep
   * queued) as much as lane choice. Null when defer_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  defer_rate?: number | null;
  /**
   * Market-hint-evidenced cohort outcomes that recorded this lane
   * as the job's declared preferred_lane — the preferred-lane-keep-
   * rate policy's evidence count, tallied over every member outcome
   * in the (repo, work_class) cohort whose newest work-market
   * route_decision named the lane as preferred_lane, jobs that
   * never launched included (o.lane null): hint fidelity is
   * decision-side evidence about the hinted lane, not the job's
   * own execution lane, so it cannot ride the per-o.lane
   * realized-outcome fold the sibling tallies use. An outcome whose
   * newest decision carried an open hint (preferred_lane null —
   * work_market.py records null for an unhinted spec) contributes
   * nothing: unknown hint fidelity is never scored. Absent on
   * records written before the field existed.
   */
  preferred_known?: number;
  /**
   * Hint-kept verdicts over preferred_known — the share of a lane's
   * preferred-evidenced cohort outcomes whose newest route_decision
   * chose the hinted lane (chosen_lane === preferred_lane): the
   * market's recorded verdict that it sent the job where the job
   * asked, ahead of its posture ranking. This is the hint-fidelity
   * surface every realized-outcome policy structurally cannot see:
   * a lane whose declared hints the market keeps routing around —
   * the preferred_lane_fallback/resource_fit/unknown_preference
   * override reasons and the saturated/quota/hysteresis walls behind
   * them — reads a low keep rate while its realized record only
   * shows the work that landed, and work that never dispatched at
   * all carries no realized outcome for any sibling tally to count.
   * The figure is correlational cohort evidence, never a causal
   * claim — it reflects live market state and per-lane capacity at
   * decision time as much as lane fitness. Null when
   * preferred_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  preferred_keep_rate?: number | null;
  /**
   * Claimed-and-executed cohort outcomes whose newest work-market
   * route_decision named the lane as preferred_lane — the
   * hint-execution-rate policy's evidence count. The sibling
   * preferred_known counts every hinted outcome including jobs
   * that never dispatched; this count requires the launch-side
   * evidence the execution-keep share divides kept outcomes by —
   * a recorded claim (o.claimed) and a standing execution lane
   * (o.lane non-null) — so a hinted job that never ran contributes
   * nothing: execution fidelity is a launch-side measure and
   * unknown execution is never scored as kept or overridden.
   * Absent on records written before the field existed.
   */
  hint_exec_known?: number;
  /**
   * Executed-on-hint verdicts over hint_exec_known — the share of a
   * lane's hinted-and-executed cohort outcomes whose standing
   * execution lane IS the hinted lane (o.lane === preferred_lane):
   * the claim-side hint-fidelity figure preferred-lane-keep-rate's
   * decision-side preferred_keep_rate cannot see. That policy
   * compares the market's chosen_lane to the hint at decision time;
   * this compares the job's recorded execution lane to the hint
   * after dispatch resolved — the batch_session moves,
   * launch-time preferred_lane_fallbacks and hysteresis releases
   * between the route_decision and the claim that the decision row
   * structurally cannot observe. The highest recorded share wins —
   * a lane the fleet keeps executing hinted work on is the better
   * bet for hinted work than one whose preferences keep landing on
   * other lanes. The figure is correlational cohort evidence,
   * never a causal claim — it reflects live market state and
   * per-lane capacity at claim time as much as lane fitness. Null
   * when hint_exec_known is 0 — unknown, never zero. Absent on
   * records written before the field existed.
   */
  hint_exec_rate?: number | null;
  /**
   * Usage-evidenced cohort outcomes — member outcomes whose retained
   * window recorded any trace of the finish row's usage block: a
   * `usage_source` measurement-path label, a `usage_missing`
   * capture-gap label, or a standing measured `tokens_total`. This is
   * the usage-coverage policy's evidence count, tallied over every
   * member outcome like the sibling evidence fields (held merges,
   * resolved failures and in-flight claims alike): the usage block
   * is written on the job's finish row, before any merge resolution —
   * a job that recorded usage evidence and later failed or reverted
   * still carries it the merge verdict cannot see, and a job whose
   * newest finish produced no recognized label keeps the standing
   * evidence an earlier attempt recorded. An outcome whose retained
   * window recorded no usage trace — never finished inside the
   * window, only pre-field rows, or evidence that aged out —
   * contributes nothing, never a guessed measured or unmeasured job:
   * unknown stays unknown. Absent on records written before the
   * field existed.
   */
  usage_known?: number;
  /**
   * Token-captured outcomes over usage_known — the share of a lane's
   * usage-evidenced cohort outcomes whose standing `tokens_total`
   * recorded a measured token total (non-null, non-negative — the
   * same guard the tokens-per-merge tally applies). This is the
   * per-lane usage-capture completeness the cost and token policies
   * structurally cannot see: tokens-per-merge, cost-per-merge and
   * modeled-cost-per-merge each average over their own `*_known`
   * subsets, so a lane whose finishes systematically leave the token
   * total unknowable posts the same clean mean over a much thinner
   * evidence base while a fully measured lane posts it over every
   * outcome — the mean alone cannot tell measured-cheap from
   * mostly-unmeasured. The rate is correlational cohort evidence,
   * never a causal claim — it reflects the lane's finish-dialect
   * usage coverage (which measurement path its jobs' finish rows
   * reach) as much as lane choice, and a fleet-wide ledger or
   * dispatcher change that drops usage labels hits every lane
   * alike. Null when usage_known is 0 — unknown, never zero. Absent
   * on records written before the field existed.
   */
  usage_coverage?: number | null;
  /**
   * Dupcheck-evidenced cohort outcomes — member outcomes whose retained
   * window carries a recorded dupcheck-gate decision (`dupcheck_action`
   * non-null: skip/warn/launch) or a recorded post-hoc outcome tag
   * (`dupcheck_tag` non-null). This is the already-done-rate policy's
   * evidence count, tallied over every member outcome like the sibling
   * evidence fields (held merges, resolved failures and in-flight claims
   * alike): the gate's verdict and the already_done confirmation are
   * recorded on the job independently of its merge resolution — a job
   * the check flagged that later merged through another path still
   * carries its dupcheck evidence the merge verdict cannot see. An
   * outcome whose retained window recorded no dupcheck evidence — the
   * gate never ran on it, only rows that aged out of the retained
   * dupcheck tail, or a malformed receipt — contributes nothing, never
   * a guessed redundant or clean launch: unknown stays unknown. Absent
   * on records written before the field existed.
   */
  dupcheck_known?: number;
  /**
   * Already-done outcomes over dupcheck_known — the share of a lane's
   * dupcheck-evidenced cohort outcomes that resolved as already-on-master
   * work: a standing `skip` gate decision (the check declined the job as
   * already done before it could run) or a recorded `already_done`
   * post-hoc tag (a warned or launched job that still ended already
   * done — the warning was right but the job ran anyway, or a plain
   * launch the check missed). This is the per-lane redundant-work
   * surface every realized-outcome policy structurally cannot see: a
   * job the fleet's own already-on-master check proved or confirmed
   * redundant reads the same clean merge, finish or empty tally as
   * productive work, and the queue-churn tallies only see the declines
   * that never launched — the confirmed redundant launches hide inside
   * them. The rate is correlational cohort evidence, never a causal
   * claim — it reflects per-lane task mix (which cohorts draw
   * already-on-master or repeat work the check catches) as much as
   * lane choice. Null when dupcheck_known is 0 — unknown, never zero.
   * Absent on records written before the field existed.
   */
  already_done_rate?: number | null;
  /**
   * repeat-task-rate's evidence count: cohort outcomes attributed to
   * this lane whose retained row carries a recorded task_hash attempt
   * identity. The identity join is cohort-wide — members on any lane
   * (or none) count toward whether the hash was multiply run — but the
   * per-lane tally only ever credits outcomes the lane itself
   * executed, so a lane is never blamed for another lane's repeat.
   * Null-free counter; 0 when no identified outcome reached the lane.
   * Absent on records written before the field existed.
   */
  repeat_known?: number;
  /**
   * Share of this lane's task-identified cohort outcomes that sat
   * inside a multiply-run task identity where at least one member held
   * a merge, excluding members that themselves held the merge — the
   * redundant run is the non-delivering member of an identity whose
   * work another attempt already delivered, and a held merge can
   * never be called waste without ordering evidence for which attempt
   * was the duplicate. A failed or still-in-flight member counts: it
   * burned a run on work already delivered. An identity carried by a
   * single outcome, or one whose every member failed or stayed
   * unresolved, is a retry chain the machinery worked — evidence,
   * never a hit. The rate is correlational cohort evidence, never a
   * causal claim — it reflects per-lane task mix (which cohorts draw
   * repeated or recut work) as much as lane choice. Null when
   * repeat_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  repeat_rate?: number | null;
  /**
   * failure-class-coverage's evidence count: cohort outcomes whose
   * recorded verdicts made a failure classification owed — the
   * finish row's `empty_class` resolved to the producer's two
   * classified-empty kinds (`error` — a nonzero exit or pool error,
   * `unknown` — no exit status recorded), which
   * launch_precheck.classify_empty_failure always labels
   * (`agent_exit_nonzero`/`exit_status_missing` and the provider,
   * sandbox and tool-missing families), or a standing
   * `launch_failed` give_up whose recorded bounded `reason`
   * (`launch_fail_reason` non-null) is the same label
   * `failure_class` joins. Tallied over every member outcome like
   * the sibling evidence fields (held merges, resolved failures and
   * in-flight claims alike): the classification is recorded on the
   * job's finish or launch receipt, before any merge resolution — a
   * job that recorded classifiable failure evidence and later merged
   * through another path still carries it the merge verdict cannot
   * see. Surfaces the outcome fields cannot prove owed — a
   * non-empty finish's pool_error label, the devin pool's
   * nonzero-exit `failure_class`, and pre-field finish rows whose
   * empty_class never resolved — stay out of the denominator rather
   * than guessed at: unknown stays unknown. An outcome whose
   * retained window carried no classifiable failure evidence —
   * never finished empty-classified or launch-given-up inside it,
   * only clean no_diff finishes, pre-field rows, or evidence that
   * aged out — contributes nothing, never a guessed classified or
   * unclassified failure. Absent on records written before the
   * field existed.
   */
  failure_class_known?: number;
  /**
   * failure_class-carrying outcomes over failure_class_known — the
   * share of a lane's classifiable-failure cohort outcomes whose
   * standing `failure_class` recorded a bounded cause label (the
   * finish row's failure_class/failure_reason/pool_error precedence
   * or the launch give_up's reason — the outcome fold's own join).
   * This is the per-lane failure-attribution completeness the
   * realized-outcome policies structurally cannot see: every
   * merge-, exit-, wait- and cost-conditioned tally scores a
   * failure the same whether the fleet recorded WHY it died or
   * not, so a lane whose failures systematically arrive
   * unclassified posts the same clean tallies over evidence no
   * audit can decompose into provider walls, agent errors or
   * capture gaps — the same "unknown stays unknown" honesty
   * usage-coverage applies to token capture, applied here to the
   * failure-cause channel. The rate is correlational cohort
   * evidence, never a causal claim — it reflects the lane's
   * finish/launch dialect coverage (which producers stamp
   * failure_reason, pool_error and give_up reasons onto the rows
   * the lane's jobs produce) as much as lane choice, and a
   * fleet-wide dispatcher or ledger change that drops the labels
   * hits every lane alike. Null when failure_class_known is 0 —
   * unknown, never zero. Absent on records written before the
   * field existed.
   */
  failure_class_coverage?: number | null;
  /**
   * Cohort outcomes whose standing pull request carries any recorded
   * cross-model review verdict — approve, reject, failed or skipped
   * alike — the review-unjudged-rate policy's evidence count, tallied
   * over every member outcome like the sibling evidence fields (held
   * merges, resolved failures and in-flight claims alike): the review
   * record is written on the PR regardless of the job's merge
   * resolution. This is a wider denominator than review_known's —
   * that tally counts only the approve/reject verdicts, while this
   * one counts every verdict row the producer recorded, because the
   * producer's non-verdicts are exactly what the policy measures. An
   * outcome whose standing PR carries no recorded review row —
   * never reviewed, the cross-review join did not resolve the claim,
   * or evidence that aged out — contributes nothing, never a guessed
   * judged or unjudged review. Absent on records written before the
   * field existed.
   */
  review_unjudged_known?: number;
  /**
   * Review non-verdicts over review_unjudged_known — the share of a
   * lane's review-evidenced cohort outcomes whose newest recorded
   * cross-model review verdict was a producer non-verdict: `failed`
   * (the reviewer could not run) or `skipped` (the change escalated
   * before a model was asked). This is the review-pipeline coverage
   * signal the verdict-conditioned policies structurally cannot see:
   * review-acceptance and review-defect-rate both divide by
   * approve/reject rows only, so a lane whose PRs keep drawing
   * failed or skipped reviews reads an ordinary accept rate and
   * defect share over the judged subset while most of its work
   * never reached a verdict at all. The share mixes reviewer
   * infrastructure gaps with changes that escalated before review,
   * so it is correlational cohort evidence, never a causal claim —
   * and a fleet-wide reviewer outage or review-policy change hits
   * every lane alike. Null when review_unjudged_known is 0 —
   * unknown, never zero. Absent on records written before the field
   * existed.
   */
  review_unjudged_rate?: number | null;
  /**
   * Local-infrastructure launch failures over launch_known — the
   * share of a lane's launch-evidenced cohort outcomes whose standing
   * launch_failed receipt recorded a local-cause `reason`
   * (LOCAL_LAUNCH_FAILURE_REASONS: launch_timeout,
   * launch_interrupted, launch_script_error,
   * local_backend_unavailable, resource_exhausted). This is the
   * lane-attributable slice of launch churn launch-failure-rate
   * cannot isolate: that policy counts every classified launch_failed
   * receipt alike, so a lane whose launches keep dying on a saturated
   * host, a wedged local backend or a launcher timeout reads the same
   * rate as a lane whose launches die on provider_unavailable or
   * authentication — provider- and credential-side deaths the
   * run-time wall policies measure on the runs that did start and
   * this pre-run surface never reaches. The tally runs under the
   * same dispatch gate launch_known applies (a surviving claim or
   * batch_claim receipt, or a launch_failed receipt) over every
   * member outcome like the sibling evidence fields — held merges,
   * resolved failures and in-flight claims alike — because the
   * receipt records that a classified launch failure happened
   * regardless of the job's merge resolution. Null when
   * launch_known is 0 — unknown, never zero. Absent on records
   * written before the field existed.
   */
  launch_local_failure_rate?: number | null;
}

export interface ShadowPolicyRecord {
  schema: typeof SHADOW_POLICY_RECORD_SCHEMA; advisory: true; dispatched: false; at: string;
  policy: ShadowPolicyName; job: string | null; repo: string; task_class: string;
  /** The market work class the evaluation grouped outcomes on; null only on records written before the field existed. */
  work_class: ShadowWorkClass | null;
  tier_hint: RouteRequest['tier_hint']; eligible_lanes: string[];
  live_lane: string | null; shadow_lane: string | null; disagreed: boolean;
  support_status: ShadowSupportStatus; reason_codes: string[]; lane_stats: ShadowLaneStats[];
  behavior_propensities?: Record<string, number> | null;
}

export interface ShadowOffPolicySummary {
  observations: number; supported_rows: number; unsupported_rows: number;
  ips: number | null; snips: number | null; effective_sample_size: number | null; max_weight: number | null;
}

export interface ShadowTaskClassGroup {
  repo: string; task_class: string; work_class: ShadowWorkClass | null; decisions: number; agreed: number; disagreed: number;
  insufficient_support: number; resolved_outcomes: number; unknown_outcomes: number; live_good_rate: number | null;
}

/**
 * One (repo, work_class) cohort's freshest decision-time lane evidence —
 * the per-lane figures evaluateShadowPolicy ranked its pick on, carried
 * verbatim from the record that snapshot came from.
 */
export interface ShadowLaneEvidenceCohort {
  repo: string;
  /**
   * The market work class the cohort's lane_stats were folded on —
   * resolved through the same shadowRequestWorkClass derivation the
   * disagreement counterfactual applies, so records written before the
   * work_class field existed still name the class their evaluation
   * actually grouped on.
   */
  work_class: ShadowWorkClass;
  /** The `at` of the record whose lane_stats snapshot this cell carries. */
  at: string;
  /** The decision-time per-lane evidence snapshot — resolved/good/failure tallies plus every policy's `<signal>_known`/rate pair. */
  lanes: ShadowLaneStats[];
}

/**
 * The cohort count `lane_evidence` keeps — the freshest decision-time
 * snapshots by record `at`. Bounded like every other report fold: the
 * journal tail is 8 MiB and a wide cohort spread must not grow the
 * report without limit.
 */
export const SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT = 16;

export interface ShadowPolicyReport {
  schema: typeof SHADOW_POLICY_REPORT_SCHEMA; advisory: true; dispatched: false;
  policy: ShadowPolicyName | null; state: LedgerTailState;
  truncated: boolean; path: string; invalid_rows: number;
  total_decisions: number; agreed: number; disagreed: number; insufficient_support: number; no_candidates: number;
  outcomes: {
    resolved: number; unknown: number; live_good_rate: number | null;
    agreed_good_rate: number | null; disagreed_live_good_rate: number | null;
    /**
     * Supported disagreed records whose shadow pick's lane carried at
     * least one resolved outcome in the same (repo, work_class)
     * cohort — the counterfactual coverage count: how many
     * disagreements have a realized same-cohort rate to compare
     * disagreed_live_good_rate against. A record whose shadow lane
     * never ran resolved work in that cohort contributes nothing —
     * unknown stays uncounted, never zero.
     */
    disagreed_shadow_cohort_known: number;
    /**
     * Resolved cohort outcomes the shadow-pick rates were computed
     * over, summed across the known records' cohort cells — the
     * evidence depth behind disagreed_shadow_cohort_good_rate.
     */
    disagreed_shadow_cohort_resolved: number;
    /**
     * Mean per-record realized good-rate of the shadow pick's lane
     * over the retained outcome window — the same (repo, work_class,
     * lane) grouping evaluateShadowPolicy ranks on, folded at report
     * time so the rate reflects the freshest resolved evidence rather
     * than the decision-time lane_stats snapshot. Read against
     * disagreed_live_good_rate (what the live lane actually resolved
     * on the disagreed jobs themselves), it is the report's realized
     * counterfactual: how the shadow pick's lane demonstrably performs
     * on the work the policy would have routed to it. Null when no
     * disagreed record had measurable cohort coverage.
     */
    disagreed_shadow_cohort_good_rate: number | null;
  };
  off_policy: ShadowOffPolicySummary;
  by_task_class: ShadowTaskClassGroup[];
  /**
   * The freshest decision-time lane_stats snapshot per (repo,
   * work_class) cohort — the per-lane evidence figures the policies
   * ranked their picks on, folded from the same records the tallies
   * count so the promotion-gate read sees WHAT was ranked, not only
   * the verdict. lane_stats is policy-independent (one cohort fold per
   * evaluation), so an unfiltered report's newest-wins fold stays
   * coherent across policies; a record whose lane_stats is empty —
   * no_candidates, nothing was ranked — never displaces a cohort's
   * last real snapshot. Ordered by record `at` descending (ties by
   * journal order), capped at SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT
   * cohorts; empty when the ledger read is not 'read'.
   */
  lane_evidence: ShadowLaneEvidenceCohort[];
  promotion_gate: {
    ready: false; causal_claim: false; requires_prospective_matched_evidence: true;
    automatic_escalation: false; reason: string;
  };
}

export function isShadowPolicyName(value: string): value is ShadowPolicyName {
  return SHADOW_POLICIES.has(value);
}

/**
 * The evidence key the tune-weights policy joins router.weights.v1 rows
 * on — the market work class and lane the proposal names, serialized so
 * the reader (tune-weight-ledger.ts) and this evaluator can never drift
 * on the pair's shape.
 */
export function tuneWeightEvidenceKey(workClass: string, lane: string): string {
  return JSON.stringify([workClass, lane]);
}

function classifyOutcome(o: Pick<RouterOutcome, 'merged' | 'reverted'>): { outcome: 'good' | 'failure' | null; reward: number | null } {
  if (o.reverted === true || o.merged === false) return { outcome: 'failure', reward: 0 };
  if (o.merged === true) return { outcome: 'good', reward: 1 };
  return { outcome: null, reward: null };
}

/**
 * The work class a shadow evaluation groups outcomes on, with the same
 * precedence work_market.py's work_class(spec, tier) records on
 * route_decision rows: a declared request.work_class wins, else the tier
 * default — frontier is judgment work, fast/mid is bulk, work is
 * standard. Outcome work_class values come only from jobs-ledger fields
 * and work-market receipts, whose vocabulary is bulk/standard/judgment;
 * the request's task_class is the decide registry's vocabulary and never
 * matches one. The request models no priority field, so a P0 job whose
 * spec the caller left undeclared derives the tier default — naming
 * work_class explicitly selects the cohort the market actually recorded.
 */
export function shadowRequestWorkClass(request: Pick<RouteRequest, 'tier_hint' | 'work_class'>): ShadowWorkClass {
  if (request.work_class) return request.work_class;
  if (request.tier_hint === 'frontier') return 'judgment';
  return request.tier_hint === 'fast' || request.tier_hint === 'mid' ? 'bulk' : 'standard';
}

function validDistribution(value: unknown, eligible: readonly string[]): Record<string, number> | null {
  if (!isLedgerRecord(value)) return null;
  const map = value;
  if (eligible.length === 0 || Object.keys(map).length !== eligible.length) return null;
  let sum = 0;
  const out: Record<string, number> = {};
  for (const lane of eligible) {
    const p = map[lane];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return null;
    sum += p; out[lane] = p;
  }
  return Math.abs(sum - 1) <= 1e-10 ? out : null;
}

/**
 * Evaluate a candidate adaptation policy next to the live decision on the same
 * eligible candidates. Never mutates live routing, crosses repo boundaries, or
 * escalates provider/cost/tier.
 */
export function evaluateShadowPolicy(
  request: RouteRequest, sources: RouteSources, liveDecision: Pick<RouteReport, 'lane'>,
  outcomes: readonly RouterOutcome[],
  opts: {
    policy?: ShadowPolicyName; nowMs?: number; minSupport?: number;
    qualityReceipts?: readonly ControllerQualityReceipt[]; behaviorPropensities?: Record<string, number> | null;
    /** tune-weights evidence: tuneWeightEvidenceKey(work_class, lane) -> recorded multiplier. Read only under that policy. */
    weights?: ReadonlyMap<string, number>;
  } = {},
): ShadowPolicyRecord {
  const policy = opts.policy ?? DEFAULT_SHADOW_POLICY;
  const nowMs = opts.nowMs ?? Date.now();
  const minSupport = Math.max(1, opts.minSupport ?? DEFAULT_MIN_SUPPORT);
  const eligible = rankRouteCandidates(request, enumerateRouteCandidates(request, sources), nowMs, sources.familyYield);
  const eligibleLanes = eligible.map(c => c.lane);
  const qualityByLane = new Map((opts.qualityReceipts ?? []).map(r => [r.lane, r.score]));
  const workClass = shadowRequestWorkClass(request);
  const base = {
    schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true as const, dispatched: false as const,
    at: new Date(nowMs).toISOString(), policy, job: request.job ?? null, repo: request.repo,
    task_class: request.task_class, work_class: workClass, tier_hint: request.tier_hint, eligible_lanes: eligibleLanes, live_lane: liveDecision.lane,
    ...(opts.behaviorPropensities !== undefined ? { behavior_propensities: validDistribution(opts.behaviorPropensities, eligibleLanes) } : {}),
  };
  if (eligible.length === 0 || liveDecision.lane === null) {
    return { ...base, shadow_lane: null, disagreed: false, support_status: 'no_candidates', reason_codes: ['no_candidates'], lane_stats: [] };
  }
  const counts = new Map(eligibleLanes.map(lane => [lane, { good: 0, failures: 0, unknown: 0, tokenSum: 0, tokenKnown: 0, ciKnown: 0, ciPass: 0, wallSum: 0, wallKnown: 0, reviewKnown: 0, reviewApprove: 0, ttmSum: 0, ttmKnown: 0, emptyKnown: 0, emptyTrue: 0, mergeQueueKnown: 0, mergeQueueFriction: 0, mergeConflictHits: 0, mergeCheckFailureHits: 0, mergeRecutHits: 0, mergeRetryHits: 0, mergeReviewBlockHits: 0, reviewLoadKnown: 0, reviewLoadSum: 0, launchKnown: 0, launchFailures: 0, providerWallKnown: 0, providerWallHolds: 0, emptyErrorKnown: 0, emptyErrorCount: 0, poolThrottleKnown: 0, poolThrottleHits: 0, quotaWallHits: 0, queueWaitKnown: 0, queueWaitSum: 0, exitKnown: 0, exitNonzero: 0, revertKnown: 0, revertHits: 0, publishKnown: 0, publishPr: 0, emptyStarvationKnown: 0, emptyStarvationHits: 0, poolPctKnown: 0, poolPctSum: 0, publishWaitKnown: 0, publishWaitSum: 0, diffLinesKnown: 0, diffLinesSum: 0, diffFilesKnown: 0, diffFilesSum: 0, handoffKnown: 0, handoffHits: 0, launchGiveupKnown: 0, launchGiveupCount: 0, breakMasterKnown: 0, breakMasterHits: 0, ciWallKnown: 0, ciWallSum: 0, batchRetryKnown: 0, batchRetryHits: 0, noopKnown: 0, noopHits: 0, costKnown: 0, costSum: 0, modeledCostKnown: 0, modeledCostSum: 0, acusKnown: 0, acusSum: 0, cacheWriteKnown: 0, cacheWriteSum: 0, respawnKnown: 0, respawnHits: 0, launchProcKnown: 0, launchProcSum: 0, launchCpuKnown: 0, launchCpuSum: 0, launchMemFreeKnown: 0, launchMemFreeSum: 0, passkKnown: 0, passkSum: 0, nodeKnown: 0, nodeFailed: 0, sessionPoolKnown: 0, sessionPoolLease: 0, reviewDefectKnown: 0, reviewDefectHits: 0, skipDeclineKnown: 0, skipDeclineHits: 0, deferKnown: 0, deferHits: 0, usageKnown: 0, usageCaptured: 0, dupcheckKnown: 0, dupcheckAlreadyDone: 0, repeatKnown: 0, repeatDelivered: 0, failureClassKnown: 0, failureClassCovered: 0, reviewUnjudgedKnown: 0, reviewUnjudgedHits: 0, launchLocalHits: 0 }]));
  for (const o of outcomes) {
    if (o.repo !== request.repo || o.work_class !== workClass || o.lane === null) continue;
    const cell = counts.get(o.lane);
    if (!cell) continue;
    const { outcome } = classifyOutcome(o);
    if (outcome === 'good') {
      cell.good += 1;
      // The tokens-per-merge evidence accumulates under the same
      // conditioning tune.ts applies to cost_per_merged_usd: only a
      // held merge's own recorded tokens_total counts, so a lane's
      // figure never absorbs failed or unresolved work's spend. The
      // >= 0 guard keeps a missing or non-finite figure out of the
      // mean — unknown stays unknown, never a NaN pick.
      if (o.tokens_total !== null && o.tokens_total >= 0) { cell.tokenKnown += 1; cell.tokenSum += o.tokens_total; }
      // The wall-time-per-merge evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // wall_s counts, so a lane's delivery-speed figure never absorbs
      // failed or unresolved work's wall — a lane that fails fast is
      // not thereby "fast". The >= 0 guard keeps a missing or
      // non-finite figure out of the mean — unknown stays unknown,
      // never a NaN pick.
      if (o.wall_s !== null && o.wall_s >= 0) { cell.wallKnown += 1; cell.wallSum += o.wall_s; }
      // The merge-latency evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // ttm_s counts, so a lane's end-to-end delivery-latency figure
      // never absorbs failed or reverted work's time-to-merge — a
      // merge that did not hold is not a delivered merge. The >= 0
      // guard keeps a missing or non-finite figure out of the mean —
      // unknown stays unknown, never a NaN pick.
      if (o.ttm_s !== null && o.ttm_s >= 0) { cell.ttmKnown += 1; cell.ttmSum += o.ttm_s; }
      // The pool-pct-per-merge evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // pool_pct_used counts, so a lane's subscription-quota figure
      // never absorbs failed or unresolved work's pool burn — a merge
      // that did not hold is not a delivered merge, and the figure is
      // pool-level attribution rather than per-job metering, so the
      // conditioning keeps the denominator to delivered merges alone.
      // The >= 0 guard keeps a missing or non-finite figure out of
      // the mean — unknown stays unknown, never a NaN pick.
      if (o.pool_pct_used !== null && o.pool_pct_used >= 0) { cell.poolPctKnown += 1; cell.poolPctSum += o.pool_pct_used; }
      // The cost-per-merge evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // cost_usd counts, so a lane's billed-spend figure never
      // absorbs failed or unresolved work's cost — a merge that did
      // not hold is not a delivered merge. The >= 0 guard keeps a
      // missing or non-finite figure out of the mean — unknown stays
      // unknown, never a NaN pick.
      if (o.cost_usd !== null && o.cost_usd >= 0) { cell.costKnown += 1; cell.costSum += o.cost_usd; }
      // The modeled-cost-per-merge evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // modeled_cost_usd counts, so a lane's modeled-spend figure never
      // absorbs failed or unresolved work's estimated cost — a merge
      // that did not hold is not a delivered merge. The >= 0 guard
      // keeps a missing or non-finite figure out of the mean — unknown
      // stays unknown, never a NaN pick.
      if (o.modeled_cost_usd !== null && o.modeled_cost_usd >= 0) { cell.modeledCostKnown += 1; cell.modeledCostSum += o.modeled_cost_usd; }
      // The acus-per-merge evidence accumulates under the same
      // held-merge conditioning: only a held merge's own recorded
      // acus counts, so a lane's billed-ACU figure never absorbs
      // failed or unresolved work's spend — a merge that did not
      // hold is not a delivered merge. The >= 0 guard keeps a
      // missing or non-finite figure out of the mean — unknown
      // stays unknown, never a NaN pick.
      if (o.acus !== null && o.acus >= 0) { cell.acusKnown += 1; cell.acusSum += o.acus; }
    } else if (outcome === 'failure') cell.failures += 1; else cell.unknown += 1;
    // The ci-first-pass evidence accumulates under the same coverage
    // rule the tune cohort's ci_known applies: every member outcome
    // carrying a recorded verdict counts, held merges and resolved
    // failures alike — a lane whose work burns CI retries before
    // merging reads its recorded rate, while an outcome with no
    // verdict contributes nothing, never a guessed pass or fail.
    if (o.ci_first_pass != null) { cell.ciKnown += 1; if (o.ci_first_pass) cell.ciPass += 1; }
    // The review-acceptance evidence accumulates under the same
    // coverage rule the tune cohort's cross_review tally applies:
    // every member outcome whose standing pull request carries a
    // recorded approve/reject verdict counts, held merges, resolved
    // failures and in-flight claims alike — the review verdict judges
    // the PR's quality independent of its merge resolution. The
    // producer's failed/skipped rows are recorded non-verdicts (the
    // reviewer could not run, or the change escalated before a model
    // was asked) and contribute nothing: review infrastructure gaps
    // are never scored as rejected work, and an outcome with no
    // joined review keeps contributing nothing either — unknown
    // review behavior is never scored as accepted or rejected.
    if (o.cross_review != null && (o.cross_review.outcome === 'approve' || o.cross_review.outcome === 'reject')) {
      cell.reviewKnown += 1;
      if (o.cross_review.outcome === 'approve') cell.reviewApprove += 1;
      // The review-defect-rate evidence accumulates under the same
      // approve/reject coverage but splits on what the verdict's
      // recorded reason codes say about the change. An approve always
      // counts in the denominator — a reviewer-accepted change never
      // drew a defect-citing reject, reasons recorded or not. A reject
      // counts only when its standing review recorded a usable reason
      // list: with the codes in hand the fold can tell a defect-citing
      // reject (REVIEW_DEFECT_REASONS) from a process-only one, while a
      // reject whose review recorded no recognizable codes has unknown
      // defect severity and contributes nothing — never a guessed clean
      // finding. A counted reject joins the numerator when any of its
      // recorded codes marks a substantive defect; an approve never
      // does, whatever its reasons list happens to carry.
      if (o.cross_review.outcome === 'approve') {
        cell.reviewDefectKnown += 1;
      } else if (o.cross_review.reasons !== null) {
        cell.reviewDefectKnown += 1;
        if (o.cross_review.reasons.some(code => REVIEW_DEFECT_REASONS.has(code))) cell.reviewDefectHits += 1;
      }
    }
    // The review-unjudged-rate evidence accumulates under the same
    // standing-PR join but counts every recorded verdict — approve,
    // reject, failed and skipped alike — because the producer's
    // non-verdicts are exactly what this rate measures: a newest
    // cross_review verdict of failed (the reviewer could not run)
    // or skipped (the change escalated before a model was asked)
    // joins the numerator, while an approve or reject — however its
    // reasons read — is a reached verdict and never does. An
    // outcome whose standing PR carries no recorded review row
    // contributes nothing: unknown review coverage is never scored
    // as judged or unjudged, and the tally runs over held merges,
    // resolved failures and in-flight claims alike because the
    // review record is written on the PR regardless of the job's
    // merge resolution.
    if (o.cross_review != null) {
      cell.reviewUnjudgedKnown += 1;
      if (o.cross_review.outcome === 'failed' || o.cross_review.outcome === 'skipped') cell.reviewUnjudgedHits += 1;
    }
    // The empty-finish evidence accumulates under the same coverage
    // rule the tune cohort's empty tallies and lane-outcomes' per-lane
    // empty_rate apply: every member outcome carrying a recorded
    // finish verdict counts, held merges, resolved failures and
    // in-flight claims alike — a finish that produced no diff never
    // reaches a merge verdict, so held-merge conditioning would hide
    // exactly the waste this measures. An outcome whose finish
    // recorded no verdict contributes nothing, never a guessed
    // productive or empty finish — unknown stays unknown.
    if (o.empty != null) { cell.emptyKnown += 1; if (o.empty) cell.emptyTrue += 1; }
    // The merge-queue-friction evidence accumulates under the same
    // coverage rule the tune cohort's merge_queue_known applies: every
    // member outcome whose standing pull request carries recorded
    // merge-events evidence counts — merge_queue non-null means the
    // ledger observed at least one qualifying row for the PR — held
    // merges, resolved failures and in-flight claims alike, because
    // queue friction is recorded on the PR regardless of the job's
    // merge resolution. An outcome with no joined queue record
    // contributes nothing, never a guessed clean or frictioned queue
    // journey — unknown queue behavior is never scored.
    if (o.merge_queue != null) {
      cell.mergeQueueKnown += 1;
      const q = o.merge_queue;
      if (q.blocked_reasons.length > 0 || q.conflicts > 0 || q.check_failures > 0
        || q.retries > 0 || q.retry_failures > 0 || q.recuts > 0) cell.mergeQueueFriction += 1;
      // The merge-conflict tally counts the same queue-observed
      // denominator merge-queue-friction divides by, isolating the
      // collision slice of its any-friction union: a 'conflict'
      // blocked reason or a recorded conflict event row — the
      // merge queue's own evidence the standing PR's diff collided
      // with the default branch — from the review, required-check,
      // retry and recut friction that reflects process rather than
      // diff collision. Either receipt marks the outcome: the two
      // record different producer rows (a blocked verdict citing
      // conflict versus a dedicated conflict observation), so a PR
      // can carry one without the other and the union is the honest
      // collision evidence.
      if (q.blocked_reasons.includes('conflict') || q.conflicts > 0) cell.mergeConflictHits += 1;
      // The merge-check-failure tally counts the same queue-observed
      // denominator merge-queue-friction divides by, isolating the
      // failed-check slice of its any-friction union: a recorded
      // check_observed failure row — required and unrelated check
      // failures alike, the producer's own check_failures count —
      // from the review, conflict, retry and recut friction that
      // reflects process rather than CI verdicts on the PR's heads.
      // The 'required_checks' blocked reason stays out: it can
      // record pending checks still running, never a failed verdict,
      // so only the observed failure conclusion marks this tally.
      if (q.check_failures > 0) cell.mergeCheckFailureHits += 1;
      // The merge-recut tally counts the same queue-observed
      // denominator merge-queue-friction divides by, isolating the
      // redo slice of its any-friction union: a recorded
      // recut_requested row — the fleet's own verdict that the
      // standing PR's head could not merge and needed fresh work —
      // from the check-failure, review, conflict, retry and
      // required-checks friction that reflects process or verdicts
      // rather than a redo request. merge-conflict-rate counts
      // every recorded collision alike, including conflicts the
      // queue resolved without a recut; this tally marks only the
      // collisions (or stalls) severe enough that the merge
      // machinery asked for the PR to be cut again, the strongest
      // recorded "this work could not land as written" verdict the
      // merge-events ledger carries.
      if (q.recuts > 0) cell.mergeRecutHits += 1;
      // The merge-retry tally counts the same queue-observed
      // denominator merge-queue-friction divides by, isolating the
      // retry slice of its any-friction union: a recorded
      // retry_requested row — the fleet merge-retry pass's re-arm
      // request for a dropped auto-merge — or a recorded
      // retry_failed row, a submitted re-arm that failed, from the
      // review, conflict, check-failure and recut friction that
      // reflects verdicts or redo requests rather than the queue's
      // retry machinery engaging. Either receipt marks the outcome:
      // the two record different producer rows (a re-arm request
      // versus a failed submission), so a PR can carry one without
      // the other and the union is the honest retry evidence.
      if (q.retries > 0 || q.retry_failures > 0) cell.mergeRetryHits += 1;
      // The merge-review-block tally counts the same queue-observed
      // denominator merge-queue-friction divides by, isolating the
      // review-gate slice of its any-friction union: a recorded
      // 'review' blocked reason — the merge queue's own
      // reviewDecision block (CHANGES_REQUESTED or REVIEW_REQUIRED
      // at observation time) — from the queue-wait,
      // required-checks, conflict, check-failure, retry and recut
      // friction that reflects process or verdicts rather than the
      // review gate holding the standing PR. The reason rides the
      // producer's closed blocked vocabulary, so either receipt
      // shape (a fresh block or a block still standing at the next
      // observation) marks the outcome the same way.
      if (q.blocked_reasons.includes('review')) cell.mergeReviewBlockHits += 1;
    }
    // The review-load evidence accumulates under the same coverage
    // rule foldReviewLoadOutcomes applies: every member outcome whose
    // standing pull request carries a recorded Devin review-gate
    // observation with a recorded findings count — held merges,
    // resolved failures and in-flight claims alike, because review
    // attention is recorded on the PR regardless of the job's merge
    // resolution. A 'refused' observation never read findings (the
    // gate declined — quota, cap, auth) and a triggered row whose
    // findings fetch failed carries findings null — both are
    // recorded non-measurements: review infrastructure gaps and
    // failed fetches are never scored as clean or findings-bearing
    // PRs, and an outcome with no joined observation contributes
    // nothing either — unknown review load is never scored.
    const rl = o.review_load;
    if (rl != null && rl.state !== 'refused' && rl.findings !== null) {
      cell.reviewLoadKnown += 1;
      cell.reviewLoadSum += rl.findings;
    }
    // The launch-failure evidence accumulates over every member
    // outcome whose retained window records the job entered a launch
    // attempt — a surviving claim or batch_claim receipt (claimed)
    // or a launch_failed receipt (launch_fail_reason, post-claim
    // execution proof the job reached dispatch even when its claim
    // row aged out of the retained tail). Held merges, resolved
    // failures and in-flight claims all count: launch churn is
    // recorded on the job regardless of its merge resolution — a
    // retried-then-merged job still burned launch attempts the merge
    // verdict cannot see, and the give_up-only failure_class join
    // sees only the deaths that never retried. Of those, the
    // standing launch_failed receipt's recorded reason marks a
    // classified launch failure — retry or give_up alike. An
    // outcome carrying neither marker never reached a recorded
    // launch attempt in the retained window — unknown, never a
    // guessed clean or failed launch.
    if (o.claimed === true || o.launch_fail_reason != null) {
      cell.launchKnown += 1;
      if (o.launch_fail_reason != null) cell.launchFailures += 1;
      // The launch-local-failure-rate evidence resolves the same
      // dispatch gate's standing receipt to its recorded cause
      // family: a launch_fail_reason inside LOCAL_LAUNCH_FAILURE_REASONS
      // marks a death of the lane's own launch infrastructure —
      // launcher timeout, interruption, script error, local backend
      // or host resource ceiling — while provider_unavailable and
      // authentication stay out as provider- and credential-side
      // deaths the run-time wall policies measure on the runs that
      // did start. A claimed outcome whose standing receipt recorded
      // no launch failure, or one whose reason sits outside the
      // local set, is the recorded non-local share; a reason the
      // producer vocabulary has not classified yet counts in
      // launch_known but never as a guessed local hit.
      if (o.launch_fail_reason != null && LOCAL_LAUNCH_FAILURE_REASONS.has(o.launch_fail_reason)) cell.launchLocalHits += 1;
      // The launch give-up evidence resolves the same dispatch
      // gate's standing receipt to its recorded severity verdict:
      // give_up marks the launch deaths the fleet's bounded retry
      // budget abandoned or judged permanent — the unrecoverable
      // churn launch-failure-rate's presence count cannot isolate —
      // while retry and the claimed outcomes whose standing receipt
      // recorded no launch failure at all are the recorded
      // non-give-up share. A launch_failed receipt carrying no
      // action (pre-field rows or a foreign producer) contributes
      // to launch_known but stays out of both sides here: unknown
      // severity is never scored as recovered or abandoned.
      if (o.launch_fail_action === 'give_up') {
        cell.launchGiveupKnown += 1;
        cell.launchGiveupCount += 1;
      } else if (o.launch_fail_action === 'retry' || o.launch_fail_reason == null) {
        cell.launchGiveupKnown += 1;
      }
    }
    // The provider-wall evidence accumulates over every member
    // outcome whose retained window records the job ran — a surviving
    // claim or batch_claim receipt (claimed) or a provider-wall hold
    // receipt itself (provider_wall_pattern, post-claim execution
    // proof: the hold scanner only writes it for a finished run's
    // log tail, so the job demonstrably ran even when its claim row
    // aged out of the retained tail). Held merges, resolved failures
    // and in-flight claims all count: a provider wall is recorded on
    // the job regardless of its merge resolution — a walled run that
    // recovered and merged still burned the hold window the merge
    // verdict cannot see, and a launch_failed job never produced the
    // finished run the wall scanner reads, so it contributes nothing
    // here. Of those, the standing autobackoff_hold receipt's
    // recorded pattern marks a provider wall — usage-limit or
    // auth-failure trigger alike. An outcome carrying neither marker
    // never reached a recorded run in the retained window — unknown,
    // never a guessed clean or walled run.
    if (o.claimed === true || o.provider_wall_pattern != null) {
      cell.providerWallKnown += 1;
      if (o.provider_wall_pattern != null) cell.providerWallHolds += 1;
    }
    // The empty-error evidence accumulates under the same coverage
    // rule the tune cohort's empty_classes tally and
    // empty-class-outcomes.ts apply: every member outcome carrying a
    // recorded empty-diff classification counts — held merges,
    // resolved failures and in-flight claims alike, because an
    // infra-error empty is recorded on the job regardless of its
    // merge resolution — a retried-then-merged job still burned the
    // error-class finish the merge verdict cannot see, and the
    // classification is episode evidence the fold keeps standing
    // even after a later productive finish. The producer's closed
    // three-label vocabulary splits the classified empties into
    // `no_diff` (a healthy no-op — clean exit, nothing publishable),
    // `error` (a nonzero exit or recorded pool error — the
    // lane-penalizing infrastructure share the dispatcher's own 24h
    // empty_error_rate rollup counts) and `unknown` (no exit status
    // recorded — a possible capture gap, never blamed on the
    // prompt); only `error` marks the penalized share, while the
    // other two recorded labels stay in the denominator as
    // classified non-error evidence, the same split the producer's
    // own rollup keeps. An outcome whose retained window recorded
    // no recognized classification — finishes that produced a diff,
    // pre-field rows, or evidence that aged out of the tail —
    // contributes nothing, never a guessed clean or error finish:
    // unknown stays unknown.
    if (o.empty_class != null) {
      cell.emptyErrorKnown += 1;
      if (o.empty_class === 'error') cell.emptyErrorCount += 1;
    }
    // The pool-throttle evidence accumulates over every member
    // outcome whose retained window records the job ran — a
    // surviving claim or batch_claim receipt (claimed), a
    // provider-wall hold receipt (provider_wall_pattern — post-claim
    // execution proof the hold scanner only writes for a finished
    // run's log tail) or a slot-throttle pool receipt itself
    // (pool_kind — the ratelimited() scan's detection-time proof it
    // only writes for a launched job's error-log tail, so the job
    // demonstrably ran even when its claim row aged out of the
    // retained tail). Held merges, resolved failures and in-flight
    // claims all count: a provider throttle is recorded on the job
    // regardless of its merge resolution — a throttled run that
    // recovered and merged still burned the limit window the merge
    // verdict cannot see. Of those, the standing `pool` receipt's
    // recorded kind marks a slot-throttle detection —
    // credits_exhausted, usage_limit, model_capacity or rate_limit
    // in the producer's closed CLS vocabulary. An outcome carrying
    // none of the three markers never reached a recorded run in the
    // retained window — unknown, never a guessed clean or throttled
    // run.
    if (o.claimed === true || o.provider_wall_pattern != null || o.pool_kind != null) {
      cell.poolThrottleKnown += 1;
      if (o.pool_kind != null) cell.poolThrottleHits += 1;
      // The quota-wall tally counts the same run-evidenced denominator
      // pool-throttle-rate divides by, isolating the CLS classes that
      // are billing/usage allowance walls (credits_exhausted,
      // usage_limit) from the transient capacity classes
      // (model_capacity, rate_limit) — the producer's closed
      // vocabulary means no other kind can reach this check.
      if (o.pool_kind === 'credits_exhausted' || o.pool_kind === 'usage_limit') cell.quotaWallHits += 1;
    }
    // The queue-wait evidence accumulates over every member outcome
    // carrying a recorded queue_wait_s — the jobs-ledger
    // arrival→first-dispatch pair (enqueue/enqueued/queued →
    // claim/batch_claim/launch, earliest dispatch minus latest
    // arrival at or before it) the outcome fold derives once per
    // job. Held merges, resolved failures and in-flight claims all
    // count: the wait is recorded before the run resolves, so a job
    // that sat in queue and then failed still burned the admission
    // latency the merge verdict cannot see. An outcome whose
    // retained window recorded no arrival/dispatch pair — a direct
    // dispatch, or boundary evidence that aged out — contributes
    // nothing, never a guessed zero wait.
    if (o.queue_wait_s !== null && o.queue_wait_s >= 0) {
      cell.queueWaitKnown += 1;
      cell.queueWaitSum += o.queue_wait_s;
    }
    // The publish-wait evidence accumulates under the same coverage
    // rule queue-wait applies: every member outcome carrying a
    // recorded publish_wait_s counts — held merges, resolved
    // failures and in-flight claims alike, because the station wait
    // is recorded on the job when its finished work reaches the
    // publisher, before its merge resolution — a retried-then-merged
    // job still burned the station wait the merge verdict cannot
    // see, and a job that never reached the station contributes
    // nothing. An outcome whose retained window recorded no
    // finish→publish pair — ambiguous boundary stamps, or evidence
    // that aged out of the tail — contributes nothing, never a
    // guessed zero wait.
    if (o.publish_wait_s !== null && o.publish_wait_s >= 0) {
      cell.publishWaitKnown += 1;
      cell.publishWaitSum += o.publish_wait_s;
    }
    // The ci-wall evidence accumulates under the same coverage rule
    // queue-wait and publish-wait apply: every member outcome carrying
    // a recorded ci_wall_s counts — held merges, resolved failures and
    // in-flight claims alike, because the CI-phase wall is recorded on
    // the job's standing pull request when its check boundaries resolve,
    // before its merge resolution — a retried-then-merged job still
    // burned the recorded CI wall the merge verdict cannot see, and a
    // job that never reached a recorded check boundary contributes
    // nothing. An outcome whose retained window recorded no usable
    // boundary pair — never published, ambiguous repeated pairs the
    // fold honestly drops, or evidence that aged out of the tail —
    // contributes nothing, never a guessed zero wait.
    if (o.ci_wall_s !== null && o.ci_wall_s >= 0) {
      cell.ciWallKnown += 1;
      cell.ciWallSum += o.ci_wall_s;
    }
    // The batch-retry evidence accumulates under the same coverage
    // rule the sibling session-verdict tallies apply: every member
    // outcome carrying a recorded task_outcome word counts — held
    // merges, resolved failures and in-flight claims alike, because
    // the word is the member session's recorded end-of-session
    // verdict regardless of the job's merge resolution — a member
    // whose session ended failed, deferred or unreported and whose
    // requeued work later merged still burned the requeue the merge
    // verdict cannot see. The fold already validates the word to
    // dispatchd's closed batcher.OUTCOMES vocabulary, so a non-null
    // task_outcome is always a recognized word; of those, the three
    // batcher.RETRY words (failed/deferred/unreported) mark the
    // requeued share while done and skipped — the publish-handoff
    // words — stay in the denominator as delivered-session evidence.
    // An outcome whose retained window recorded no word — a solo
    // job, a member whose session evidence aged out, or a
    // pre-field row — contributes nothing, never a guessed
    // delivered or retried session: unknown stays unknown.
    if (o.task_outcome != null) {
      cell.batchRetryKnown += 1;
      if (BATCH_RETRY_WORDS.has(o.task_outcome)) cell.batchRetryHits += 1;
    }
    // The no-op evidence accumulates under the same coverage rule
    // noop-outcomes.ts applies: every member outcome carrying a
    // recorded standing terminal verdict counts — held merges,
    // resolved failures and in-flight claims alike, because the
    // verdict is recorded on the job regardless of its merge
    // resolution — a job retired DONE-NOOP for an already-merged
    // target still burned the slot the merge verdict cannot see,
    // and a newer launch-decision receipt that superseded the
    // verdict to false is the recorded non-no-op share. The
    // producer's empty-family phase splits the standing verdicts
    // into `true` (already-merged, target_pr resolved,
    // recut-already-merged, precheck retirement — the
    // already-resolved-work share this rate counts) and `false`
    // (the verdict a newer launch receipt cleared — recorded
    // non-no-op evidence). An outcome whose retained window
    // recorded no verdict — a job still in flight before its
    // first finish, a pre-field row, or evidence that aged out —
    // contributes nothing, never a guessed productive or no-op
    // job: unknown stays unknown.
    if (o.noop != null) { cell.noopKnown += 1; if (o.noop) cell.noopHits += 1; }
    // The nonzero-exit evidence accumulates under the same coverage
    // rule exit-code-outcomes.ts applies: every member outcome
    // carrying a recorded standing exit status counts — held merges,
    // resolved failures and in-flight claims alike, because the exit
    // verdict is recorded on the job regardless of its merge
    // resolution — a retried-then-merged job still burned the
    // non-clean exit the merge verdict cannot see, and on the
    // finishes that produced a diff the raw exit status is the ONLY
    // recorded run verdict (empty_class and failure_class populate
    // only on empty finishes or classified deaths). `!= null` covers
    // the absent key too, the same convention the sibling optional
    // fields apply. An outcome whose retained window recorded no
    // exit status contributes nothing, never a guessed clean or
    // failed exit — unknown stays unknown.
    if (o.exit_code != null) {
      cell.exitKnown += 1;
      if (o.exit_code !== 0) cell.exitNonzero += 1;
    }
    // The merge-revert evidence accumulates under the same merged-cohort
    // gate weight-proposals applies to its own reverted_n tally: only an
    // outcome whose merge verdict resolved to a held-or-reverted merge
    // (merged===true — the only state that reached main) enters the
    // denominator, and of those reverted===true marks the merge the fleet
    // recorded as undone. classifyOutcome files a reverted merge under
    // 'failure' beside never-merged closures, so this is the one signal
    // that separates shipped-then-undone work from work that never
    // reached main — the merge-durability share failure_rate cannot
    // isolate. Held merges, resolved failures and in-flight claims all
    // count: the merge and its revert are recorded on the job regardless
    // of how the attempt resolved. An outcome with no merge verdict —
    // closed unmerged, in-flight, or merge evidence that aged out of the
    // retained tail — contributes nothing, never a guessed held or
    // reverted merge: unknown stays unknown.
    if (o.merged === true) {
      cell.revertKnown += 1;
      if (o.reverted === true) cell.revertHits += 1;
    }
    // The break-master evidence accumulates under the same
    // merged-cohort gate revert-rate applies: only an outcome whose
    // merge verdict resolved to a held-or-reverted merge
    // (merged===true — the only state that reached main) enters the
    // denominator, and of those a non-null red_master marks the
    // standing pull request the merge pipeline's red-default-branch
    // incident journal recorded as a culprit — proof the merge
    // observably broke the default branch. This is the
    // post-merge failure mode revert-rate cannot see: a merge fixed
    // forward without a revert reads a clean held merge everywhere
    // else while the incident journal still recorded the breakage,
    // and merge-bisect's own backlog plus the skill-nudge fold
    // already treat the same recorded culprit as the fleet's
    // breakage verdict — nothing routed on it until now. Held
    // merges, resolved failures and in-flight claims all count:
    // the merge and its incident resolve on the job regardless of
    // how the attempt ended, and a recorded culprit is itself
    // proof the merge landed. An outcome with no merge verdict —
    // closed unmerged, in-flight, or merge evidence that aged out
    // of the retained tail — contributes nothing, never a guessed
    // held or reverted merge: unknown stays unknown.
    if (o.merged === true) {
      cell.breakMasterKnown += 1;
      if (o.red_master != null) cell.breakMasterHits += 1;
    }
    // The publish-yield evidence accumulates under the same coverage
    // rule publish-outcomes.ts applies: every member outcome carrying
    // a recorded publish_class counts — held merges, resolved
    // failures and in-flight claims alike, because the station's
    // verdict is recorded on the job regardless of its merge
    // resolution — a retried-then-merged job still burned the refused
    // publish the merge verdict cannot see, and a job that finished
    // with a diff, exited clean and still ended denied, archived,
    // secret-shape-aborted or unclassified at publish never became a
    // pull request, so every merge-conditioned policy reads it
    // 'unknown' while this rate counts the disposition. Of those,
    // only the `pr` class — the station's recorded pull-request
    // opened verdict — marks the yield numerator; every other
    // recorded class (`archived`/`empty`/`denied`/`unknown`/
    // `abort_<word>`) is a recorded non-PR disposition in the
    // denominator. An outcome whose retained window recorded no
    // publish verdict — a job that never reached the station, a
    // pre-field row, or publish evidence that aged out of the tail —
    // contributes nothing, never a guessed PR or refusal: unknown
    // stays unknown.
    if (o.publish_class != null) {
      cell.publishKnown += 1;
      if (o.publish_class === 'pr') cell.publishPr += 1;
    }
    // The empty-starvation evidence accumulates under the same
    // coverage rule foldEmptyTagOutcomes and the weight fold's
    // unknown_empty_tags diagnostic apply: every member outcome
    // carrying a recorded empty-job WHY tag counts — held merges,
    // resolved failures and in-flight claims alike, because the tag
    // is episode evidence the fold keeps standing even after a later
    // productive finish — a job that once ended pool_cap-empty and
    // then merged still burned the starvation episode the merge
    // verdict cannot see. The producer's closed five-tag vocabulary
    // splits the tagged empties into `pool_cap` (a model limit or
    // quota wall, or the lane's own hold — the capacity-starvation
    // share this rate counts) beside `already_done` and
    // `no_change_needed` (benign no-ops — the work was already
    // shipped or genuinely nothing to change), `blocked` (a missing
    // file, tool or permission — a cause the work and environment
    // share across lanes) and `unknown` (the classifier's own
    // could-not-classify bucket); only `pool_cap` marks the
    // penalized share, while the other four recorded labels stay in
    // the denominator as tagged non-starvation evidence, the same
    // split empty-error-rate keeps between its error class and the
    // classified remainder. An outcome whose retained window
    // recorded no tag contributes nothing, never a guessed cause:
    // unknown stays unknown.
    if (o.empty_tag != null) {
      cell.emptyStarvationKnown += 1;
      if (o.empty_tag === 'pool_cap') cell.emptyStarvationHits += 1;
    }
    // The diff-size evidence accumulates under the same coverage
    // rule queue-wait and publish-wait apply: every member outcome
    // carrying a recorded diff_lines counts — held merges, resolved
    // failures and in-flight claims alike, because the size is
    // measured when the job's last recorded finish ran
    // (job_diff_metrics on the finish row, newest-explicit-wins),
    // before its merge resolution — a retried-then-merged job still
    // burned the recorded size the merge verdict cannot see, and a
    // job that never reached a finish contributes nothing. The
    // recorded 0 an empty finish's measured tree carries counts as
    // real size evidence — empty-finish-rate holds the waste
    // verdict, this tally holds the size. An outcome whose retained
    // window recorded no usable line total — pre-field rows, a
    // probe that never ran, or untracked files that left the total
    // unmeasurable (diff_lines null while diff_files still
    // recorded) — contributes nothing, never a guessed size.
    if (o.diff_lines !== null && o.diff_lines >= 0) {
      cell.diffLinesKnown += 1;
      cell.diffLinesSum += o.diff_lines;
    }
    // The diff-breadth evidence accumulates under the same
    // coverage rule diff-size applies: every member outcome
    // carrying a recorded diff_files counts — held merges,
    // resolved failures and in-flight claims alike, because the
    // breadth is measured when the job's last recorded finish
    // ran (job_diff_metrics on the finish row, newest-explicit-
    // wins), before its merge resolution — a retried-then-merged
    // job still burned the recorded breadth the merge verdict
    // cannot see, and a job that never reached a finish
    // contributes nothing. The recorded 0 an empty finish's
    // measured tree carries counts as real breadth evidence —
    // empty-finish-rate holds the waste verdict, this tally
    // holds the breadth. The file count stands even where the
    // line total stayed unmeasurable — untracked files leave
    // diff_lines null while diff_files still records — so this
    // evidence base is at least as wide as diff-size's; an
    // outcome whose retained window recorded no usable file
    // count contributes nothing, never a guessed breadth.
    if (o.diff_files !== null && o.diff_files >= 0) {
      cell.diffFilesKnown += 1;
      cell.diffFilesSum += o.diff_files;
    }
    // The session-handoff evidence accumulates over every member
    // outcome whose retained window proves at least one advisory
    // channel was live for the job: a surviving claim or
    // batch_claim receipt (claimed — the run existed, so the
    // rate-limit verdict's once-per-job scan had a log tail to
    // read, and the job passed the pending market evaluation
    // where dispatchd's per-tick zero-quota check ran), a
    // recorded session_handoff_advisory itself
    // (handoff_trigger — the quota-exhausted verdict lands on
    // pending jobs that may never launch, so the advisory is its
    // own evidence), or a joined market view (market_view — the
    // newest route_decision carried ranking_inputs, proof the
    // job reached work_market.choose while pending and the
    // quota check ran on it each tick it stayed in cand). Held
    // merges, resolved failures and in-flight claims all count:
    // a provider wall is recorded on the job regardless of its
    // merge resolution — a walled run that recovered and merged
    // still burned the wall the merge verdict cannot see, and a
    // pending job the market routed around still burned the
    // queue time. Of those, the standing advisory's recorded
    // trigger — rate-limit or quota-exhausted alike — marks the
    // penalized share: both are the fleet's recorded provider-wall
    // verdicts that named a lane and pushed work elsewhere. An
    // outcome with none of the three markers never reached a
    // recorded wall-check opportunity in the retained window —
    // filtered before market evaluation, parked, or evidence
    // that aged out — and contributes nothing, never a guessed
    // clean or walled job.
    if (o.claimed === true || o.handoff_trigger != null || o.market_view != null) {
      cell.handoffKnown += 1;
      if (o.handoff_trigger != null) cell.handoffHits += 1;
    }
    // The cache-write-share evidence accumulates under the same
    // coverage rule foldTokenMixOutcomes and tune.ts's
    // token_mix_known apply: every member outcome carrying a
    // complete recorded token breakdown counts — held merges,
    // resolved failures and in-flight claims alike, because the
    // mix is recorded when the job's finish row carried the usage
    // breakdown, before its merge resolution — a finished-then-
    // failed job still burned the recorded mix the merge verdict
    // cannot see. The producer's own validity rule gates the
    // tally: all four component figures recorded, non-negative,
    // against a positive tokens_total with cache_read +
    // cache_write <= tokens_in holding — a partial, non-positive
    // or inconsistent breakdown contributes nothing, never a
    // guessed share, and an outcome whose retained window
    // recorded only the total (the tokens-line fallback) joins
    // the cohort's job count but no mix evidence — coverage,
    // never failure.
    if (o.tokens_in !== null && o.tokens_out !== null
      && o.tokens_cache_read !== null && o.tokens_cache_write !== null
      && o.tokens_in >= 0 && o.tokens_out >= 0
      && o.tokens_cache_read >= 0 && o.tokens_cache_write >= 0
      && o.tokens_total !== null && o.tokens_total > 0
      && o.tokens_cache_read + o.tokens_cache_write <= o.tokens_in) {
      cell.cacheWriteKnown += 1;
      cell.cacheWriteSum += o.tokens_cache_write / o.tokens_total;
    }
    // The recovery-respawn evidence accumulates under the same
    // coverage rule the sibling verdict folds apply: the outcome
    // counts when its retained window recorded finish evidence —
    // a standing finish row's exit_code or empty verdict, the two
    // channels claude_recoveries() itself scans for the exit-1/
    // empty pattern — or the claude_recovery receipt naming the
    // job as parent outright. A job that never reached a recorded
    // finish cannot be a recovery parent: queued, claimed-not-
    // launched, parked, launch-dead and skipped outcomes
    // contribute nothing, never a guessed clean or churned job.
    // Held merges, resolved failures and in-flight claims all
    // count: a respawned-then-merged job still burned the churn
    // the merge verdict cannot see. Of those, the standing
    // claude_recovery receipt's spawned_recovery marker — true
    // only, null meaning the retained window recorded no respawn
    // receipt naming the job — marks the penalized share: the
    // dispatcher's recorded verdict that the job's claude
    // attempts produced the measured exit-1/empty pattern twice
    // and earned a -CR1 respawn.
    if (o.exit_code != null || o.empty != null || o.spawned_recovery === true) {
      cell.respawnKnown += 1;
      if (o.spawned_recovery === true) cell.respawnHits += 1;
    }
    // The launch-footprint evidence accumulates under the same
    // coverage rule the sibling launch-time folds apply: the
    // outcome counts when its standing launch-cost row recorded a
    // peak process figure — launch_peak_processes non-null, which
    // the producer's contract guarantees only on measured/partial
    // rows (an `unknown` probe carries null metrics by contract,
    // and a job with no resolved probe row — never launched or a
    // ledger read that was not 'read' — leaves every launch_cost_*
    // field null). The footprint is launch-time evidence recorded
    // on the job before its merge resolution, so held merges,
    // resolved failures and in-flight claims all count: a
    // heavy-then-merged job still burned the processes the merge
    // verdict cannot see. The >= 0 guard keeps a missing or
    // non-finite figure out of the mean — unknown stays unknown,
    // never a NaN pick.
    if (o.launch_peak_processes !== null && o.launch_peak_processes >= 0) {
      cell.launchProcKnown += 1;
      cell.launchProcSum += o.launch_peak_processes;
    }
    // The cpu-footprint evidence accumulates under the same
    // coverage rule the sibling launch-cost folds apply: the
    // outcome counts when its standing launch-cost row recorded a
    // mean CPU figure — launch_mean_cpu_pct non-null, which the
    // producer's contract guarantees only on measured/partial rows
    // (an `unknown` probe carries null metrics by contract, and a
    // job with no resolved probe row — never launched or a ledger
    // read that was not 'read' — leaves every launch_cost_* field
    // null). The CPU footprint is launch-time evidence recorded on
    // the job before its merge resolution, so held merges,
    // resolved failures and in-flight claims all count: a
    // compute-heavy-then-merged job still burned the CPU the merge
    // verdict cannot see. The >= 0 guard keeps a missing or
    // non-finite figure out of the mean — unknown stays unknown,
    // never a NaN pick. The ranking reads the sustained first-
    // minute mean, not the single-sample launch_peak_cpu_pct
    // maximum: a sustained burn is the stabler cohort signal and
    // the more faithful footprint of how much CPU the launch
    // actually consumes.
    if (o.launch_mean_cpu_pct !== null && o.launch_mean_cpu_pct >= 0) {
      cell.launchCpuKnown += 1;
      cell.launchCpuSum += o.launch_mean_cpu_pct;
    }
    // The memory-headroom evidence accumulates under the same
    // coverage rule the sibling launch-posture folds apply: the
    // outcome counts when its standing launch row recorded a usable
    // free-memory figure — launch_mem_free_pct non-null, which the
    // producer's contract guarantees only when the tick's mem()
    // reading measured (a launch whose own readings came back
    // unmeasured clears the pair rather than attributing a stale
    // posture, and a dialect whose launch rows carry no host
    // readings leaves both null). The host posture is dispatch-time
    // evidence recorded on the job before its merge resolution, so
    // held merges, resolved failures and in-flight claims all
    // count: a pressured-then-merged job still launched under the
    // posture the merge verdict cannot see. The >= 0 guard keeps a
    // missing or non-finite figure out of the mean — unknown stays
    // unknown, never a NaN pick.
    if (o.launch_mem_free_pct !== null && o.launch_mem_free_pct >= 0) {
      cell.launchMemFreeKnown += 1;
      cell.launchMemFreeSum += o.launch_mem_free_pct;
    }
    // The passk evidence accumulates under the coverage rule the
    // eval-score folds apply: the outcome counts when its standing
    // passk is a finite number inside the producer's own [0, 1]
    // range — passPowK is (passes/trials)^k, so a value outside the
    // interval is corrupt projection evidence, never a guessed
    // score. The join records the pair's CURRENT standing score
    // regardless of merge resolution, so held merges, resolved
    // failures and in-flight claims all count: the eval score is
    // pair evidence recorded on the job before its verdict. The
    // guard keeps a missing, non-finite or out-of-range figure out
    // of the mean — unknown stays unknown, never a NaN pick.
    if (o.passk !== null && Number.isFinite(o.passk) && o.passk >= 0 && o.passk <= 1) {
      cell.passkKnown += 1;
      cell.passkSum += o.passk;
    }
    // The node-failure evidence accumulates under the same coverage
    // rule the sibling session-verdict tallies apply: every member
    // outcome carrying a recorded node runner verdict counts — held
    // merges, resolved failures and in-flight claims alike, because
    // the verdict is the runner's recorded execution receipt
    // regardless of the job's merge resolution — a job whose node
    // attempt failed and whose retry merged still burned the
    // recorded failure the merge verdict cannot see. The fold
    // already validates the verdict to the producer's closed
    // three-word vocabulary, so a non-null node_outcome is always a
    // recognized verdict; of those, only 'failed' — the pack errored
    // or its result could not be staged — marks the failure share,
    // while 'fenced' (the claim's lease was lost mid-run —
    // orchestration churn) and 'succeeded' stay in the denominator
    // as non-failure evidence. An outcome whose retained window
    // resolved no runner finish — never offloaded to the node pool,
    // a pre-field row, or a dialect whose runner rows carry no
    // verdict — contributes nothing, never a guessed clean or
    // failed execution: unknown stays unknown.
    if (o.node_outcome != null) {
      cell.nodeKnown += 1;
      if (o.node_outcome === 'failed') cell.nodeFailed += 1;
    }
    // The session-pool finish evidence accumulates under the same
    // coverage rule the sibling verdict tallies apply: every member
    // outcome whose retained window resolved a standing
    // fleet.session-pool.v1 finish verdict counts, held merges,
    // resolved failures and in-flight claims alike — the pool's
    // recorded finish is attempt evidence written before the job's
    // merge resolution, so a pooled job whose session expired and
    // whose retry merged still burned the recorded lease the merge
    // verdict cannot see. The fold already validates the verdict to
    // the producer's closed two-word vocabulary, so a non-null
    // session_pool_outcome is always a recognized verdict; of those,
    // only 'lease-expiry' — the pool session stopped or failed with
    // the task still in flight — marks the failure share, while
    // 'completed' (the pool's recorded terminal success) stays in
    // the denominator as non-failure evidence. An outcome whose
    // retained window resolved no pool finish — never session-pooled,
    // a pre-field row, or a dialect whose pool rows carry no verdict
    // — contributes nothing, never a guessed clean or leaky session:
    // unknown stays unknown.
    if (o.session_pool_outcome != null) {
      cell.sessionPoolKnown += 1;
      if (o.session_pool_outcome === 'lease-expiry') cell.sessionPoolLease += 1;
    }
    // The skip-decline evidence accumulates under the same coverage
    // rule the sibling launch-verdict tallies apply: every member
    // outcome whose retained window recorded a skip-gate decline
    // verdict counts — held merges, resolved failures and in-flight
    // claims alike, because the decline is recorded on the job at
    // its launch decision, before any merge resolution; a job the
    // gate declined that later merged through another path still
    // carries its decline evidence the merge verdict cannot see. Of
    // those, only the standing verdict (`skipped === true`) marks
    // the share this rate measures: a recorded decline a later
    // dispatch superseded (`skipped === false`) is decline evidence
    // that resolved into a launch, while `null` — no decline
    // recorded in the retained window — contributes nothing, never
    // a guessed declined or clean launch: unknown stays unknown.
    if (o.skipped != null) {
      cell.skipDeclineKnown += 1;
      if (o.skipped === true) cell.skipDeclineHits += 1;
    }
    // The keep-queued defer evidence accumulates under the same
    // coverage rule the sibling launch-verdict tallies apply: every
    // member outcome whose retained window recorded a keep-queued
    // launch verdict counts — held merges, resolved failures and
    // in-flight claims alike, because the verdict is recorded on
    // the job at its launch decision, before any merge resolution;
    // a job deferred then later dispatched or declined
    // (deferred===false) did reach a newer recorded decision and
    // reads like any other run's while the recorded deferral still
    // stands as evidence, and a job whose newest keep-queued
    // receipt still stands (deferred===true) never ran — it
    // resolves no merge verdict and no finish row, so every
    // delivery-conditioned policy reads it as absence rather than
    // waste. The defer family is dispatchd's launch-loop verdicts —
    // dispatch_deferred (duplicate-request, active-attempt),
    // recut_admission defer (recut-in-flight) and precheck_parked
    // (the bounded-retry parks) — the holds the fleet records
    // instead of launching silently. `null` — never deferred in the
    // retained window, only silent keeps (launch_hold waits,
    // lane-admission rejects and market rejections write no
    // receipt), or evidence that aged out — contributes nothing,
    // never a guessed deferred or clean launch: unknown stays
    // unknown.
    if (o.deferred != null) {
      cell.deferKnown += 1;
      if (o.deferred === true) cell.deferHits += 1;
    }
    // The usage-coverage evidence accumulates under the same
    // coverage rule the sibling launch-verdict tallies apply: every
    // member outcome whose retained window recorded any trace of the
    // finish row's usage block counts — held merges, resolved
    // failures and in-flight claims alike, because the usage labels
    // and the standing tokens_total are recorded on the job's finish
    // row, before any merge resolution; a job that recorded usage
    // evidence and later failed or reverted still carries it the
    // merge verdict cannot see. Of those, only a standing measured
    // tokens_total (non-null, non-negative — the tokens-per-merge
    // tally's own guard) marks the capture this rate measures: a
    // usage_source label names where the fleet looked, a
    // usage_missing label names why the total stayed unknowable, and
    // a job carrying only path or gap labels without a measured
    // total reads a capture hole the merge, exit and wait tallies
    // cannot see — every cost and token policy averages over its own
    // *_known subset, so a lane whose finishes systematically leave
    // the total unknowable posts the same clean mean over a much
    // thinner evidence base. `null` everywhere — never finished
    // inside the retained window, only pre-field rows, or evidence
    // that aged out — contributes nothing, never a guessed measured
    // or unmeasured job: unknown stays unknown.
    const tokenMeasured = o.tokens_total !== null && o.tokens_total >= 0;
    if (o.usage_source != null || o.usage_missing != null || tokenMeasured) {
      cell.usageKnown += 1;
      if (tokenMeasured) cell.usageCaptured += 1;
    }
    // The already-done evidence accumulates under the same coverage
    // rule the sibling launch-verdict tallies apply: every member
    // outcome whose retained window carries a recorded dupcheck-gate
    // decision or post-hoc tag counts — held merges, resolved failures
    // and in-flight claims alike, because the gate's verdict and the
    // already_done confirmation are recorded on the job independently
    // of its merge resolution; a job the check flagged that later
    // merged through another path still carries its dupcheck evidence
    // the merge verdict cannot see. Of those, a standing 'skip'
    // decision (the check declined the job as already on master before
    // it could run) or a recorded 'already_done' outcome tag (a warned
    // or launched job that still ended already done — the warning was
    // right but the job ran anyway, or a plain launch the check
    // missed) marks the share this rate measures. A 'warn' or 'launch'
    // decision with no already_done tag is suspected-or-clean work
    // that produced a real outcome — evidence, never a hit. `null`
    // everywhere — the gate never ran on the job, only rows that aged
    // out of the retained dupcheck tail, or a malformed receipt —
    // contributes nothing, never a guessed redundant or clean launch:
    // unknown stays unknown.
    if (o.dupcheck_action != null || o.dupcheck_tag != null) {
      cell.dupcheckKnown += 1;
      if (o.dupcheck_tag === 'already_done' || o.dupcheck_action === 'skip') cell.dupcheckAlreadyDone += 1;
    }
    // The failure-class coverage evidence accumulates under the same
    // coverage rule the sibling launch-verdict tallies apply: every
    // member outcome whose recorded verdicts made a failure
    // classification owed counts — held merges, resolved failures
    // and in-flight claims alike, because the classification is
    // written on the job's finish or launch receipt, before any
    // merge resolution; a job that recorded classifiable failure
    // evidence and later merged through another path still carries
    // it the merge verdict cannot see. The owed set is exactly the
    // surfaces the producer contract always labels: a finish row's
    // empty_class resolved to `error` or `unknown` — the two
    // classified-empty kinds classify_empty_failure labels
    // unconditionally — or a standing launch_failed give_up whose
    // recorded bounded reason (launch_fail_reason non-null) is the
    // same label failure_class joins. Of those, a non-null
    // failure_class marks the attribution this rate measures; a
    // null one is the recorded capture hole — the classifier's
    // position was filled but its label never joined. `no_diff`
    // finishes (the producer's clean no-op, never labeled),
    // non-empty finishes, retry-standing launch failures, pre-field
    // rows and evidence that aged out contribute nothing, never a
    // guessed classified or unclassified failure: unknown stays
    // unknown.
    if (o.empty_class === 'error' || o.empty_class === 'unknown'
      || (o.launch_fail_action === 'give_up' && o.launch_fail_reason !== null)) {
      cell.failureClassKnown += 1;
      if (o.failure_class !== null) cell.failureClassCovered += 1;
    }
  }
  // The preferred-lane keep evidence accumulates per lane id the
  // market's standing route_decision named as preferred_lane — the
  // job's declared lane hint — over every cohort outcome carrying a
  // recorded decision, jobs that never launched included (o.lane
  // null): hint fidelity is decision-side evidence about the hinted
  // lane, not the job's own execution lane, so it cannot ride the
  // per-o.lane realized-outcome fold the sibling tallies use. An
  // outcome whose newest decision carried an open hint
  // (market_preferred null — work_market.py records null for an
  // unhinted spec) contributes nothing: unknown hint fidelity is
  // never scored. Of those, chosen_lane === preferred_lane marks
  // the keep — the market's recorded verdict that it sent the job
  // where the job asked. A null chosen_lane (the decision routed
  // nowhere) or a different chosen lane is the recorded non-keep —
  // the hint was not honored.
  const preferredTallies = new Map<string, { hinted: number; kept: number }>();
  for (const o of outcomes) {
    if (o.repo !== request.repo || o.work_class !== workClass || o.market_preferred === null) continue;
    const t = preferredTallies.get(o.market_preferred) ?? { hinted: 0, kept: 0 };
    t.hinted += 1;
    if (o.market_lane === o.market_preferred) t.kept += 1;
    preferredTallies.set(o.market_preferred, t);
  }
  // The hint-execution evidence is the claim-side sibling of the
  // preferred-lane keep tally above: it keys on the same hinted
  // lane id (market_preferred — the job's declared preferred_lane
  // on its newest route_decision) but gates on the launch-side
  // evidence the execution-keep share needs — a recorded claim
  // (o.claimed) and a standing execution lane (o.lane non-null).
  // preferred-lane-keep-rate measures whether the market's
  // chosen_lane honored the hint when it decided; this measures
  // whether the fleet's recorded execution lane honored it after
  // dispatch resolved — the batch_session moves,
  // launch-time preferred_lane_fallbacks and hysteresis releases
  // between the route_decision and the claim that the decision row
  // structurally cannot see. A hinted job that never dispatched
  // (o.claimed false or o.lane null — still queued, declined or
  // evidence that aged out) contributes nothing: execution
  // fidelity is a launch-side measure and unknown execution is
  // never scored as kept or overridden. An outcome whose newest
  // decision carried an open hint (market_preferred null)
  // contributes nothing for the same reason the sibling tally
  // skips it. Of the hinted-and-executed outcomes, o.lane ===
  // market_preferred marks the keep — the job's standing
  // execution lane IS the lane its spec hinted at.
  const hintExecTallies = new Map<string, { executed: number; kept: number }>();
  for (const o of outcomes) {
    if (o.repo !== request.repo || o.work_class !== workClass || o.market_preferred === null || !o.claimed || o.lane === null) continue;
    const t = hintExecTallies.get(o.market_preferred) ?? { executed: 0, kept: 0 };
    t.executed += 1;
    if (o.lane === o.market_preferred) t.kept += 1;
    hintExecTallies.set(o.market_preferred, t);
  }
  // The repeat-task evidence reads the attempt identity the outcome
  // fold already records: task_hash joins a job to the normalized
  // task text launch_precheck hashed at claim time, so two outcomes
  // carrying the same hash are the same task run twice — a recut,
  // re-route, retry or racing duplicate the merge verdict alone
  // cannot see (a re-run that also failed reads as ordinary
  // failure; one still in flight reads as pending). The identity
  // tally is cohort-wide — members on any lane, or none, count
  // toward whether the hash was multiply run — because a repeat is
  // a property of the task in this cohort, not of the lane that
  // happened to execute one member. Of a multiply-run identity, the
  // numerator credits only members that did not themselves hold a
  // merge when at least one sibling did: the redundant run is the
  // non-delivering member of work another attempt already
  // delivered, and a held merge can never be called waste without
  // ordering evidence for which attempt was the duplicate. An
  // identity whose every member failed or stayed unresolved is a
  // retry chain the machinery worked — evidence, never a hit. A
  // member outcome whose retained row carries no task_hash
  // contributes nothing: unknown identity is never scored. The
  // per-lane credit still requires the lane to have executed the
  // outcome — a lane is never blamed for another lane's repeat.
  const taskIdentities = new Map<string, { members: number; hasGood: boolean }>();
  for (const o of outcomes) {
    if (o.repo !== request.repo || o.work_class !== workClass || o.task_hash === null) continue;
    const t = taskIdentities.get(o.task_hash) ?? { members: 0, hasGood: false };
    t.members += 1;
    if (classifyOutcome(o).outcome === 'good') t.hasGood = true;
    taskIdentities.set(o.task_hash, t);
  }
  for (const o of outcomes) {
    if (o.repo !== request.repo || o.work_class !== workClass || o.lane === null || o.task_hash === null) continue;
    const cell = counts.get(o.lane);
    if (!cell) continue;
    cell.repeatKnown += 1;
    const t = taskIdentities.get(o.task_hash);
    if (t !== undefined && t.members >= 2 && t.hasGood && classifyOutcome(o).outcome !== 'good') cell.repeatDelivered += 1;
  }
  const laneStats: ShadowLaneStats[] = eligibleLanes.map(lane => {
    const c = counts.get(lane)!;
    const pt = preferredTallies.get(lane);
    const ht = hintExecTallies.get(lane);
    const resolved = c.good + c.failures;
    return {
      lane, resolved, good: c.good, failures: c.failures, unknown: c.unknown,
      failure_rate: resolved > 0 ? round4(c.failures / resolved) : null,
      supported: resolved >= minSupport, controller_quality_score: qualityByLane.get(lane) ?? null,
      token_known: c.tokenKnown, tokens_per_merged: c.tokenKnown > 0 ? round4(c.tokenSum / c.tokenKnown) : null,
      ci_known: c.ciKnown, ci_first_pass_rate: c.ciKnown > 0 ? round4(c.ciPass / c.ciKnown) : null,
      wall_known: c.wallKnown, wall_s_mean: c.wallKnown > 0 ? round4(c.wallSum / c.wallKnown) : null,
      review_known: c.reviewKnown, review_accept_rate: c.reviewKnown > 0 ? round4(c.reviewApprove / c.reviewKnown) : null,
      ttm_known: c.ttmKnown, ttm_s_mean: c.ttmKnown > 0 ? round4(c.ttmSum / c.ttmKnown) : null,
      empty_known: c.emptyKnown, empty_rate: c.emptyKnown > 0 ? round4(c.emptyTrue / c.emptyKnown) : null,
      merge_queue_known: c.mergeQueueKnown, merge_queue_friction_rate: c.mergeQueueKnown > 0 ? round4(c.mergeQueueFriction / c.mergeQueueKnown) : null,
      merge_conflict_rate: c.mergeQueueKnown > 0 ? round4(c.mergeConflictHits / c.mergeQueueKnown) : null,
      merge_check_failure_rate: c.mergeQueueKnown > 0 ? round4(c.mergeCheckFailureHits / c.mergeQueueKnown) : null,
      merge_recut_rate: c.mergeQueueKnown > 0 ? round4(c.mergeRecutHits / c.mergeQueueKnown) : null,
      merge_retry_rate: c.mergeQueueKnown > 0 ? round4(c.mergeRetryHits / c.mergeQueueKnown) : null,
      merge_review_block_rate: c.mergeQueueKnown > 0 ? round4(c.mergeReviewBlockHits / c.mergeQueueKnown) : null,
      review_load_known: c.reviewLoadKnown, review_findings_mean: c.reviewLoadKnown > 0 ? round4(c.reviewLoadSum / c.reviewLoadKnown) : null,
      launch_known: c.launchKnown, launch_fail_rate: c.launchKnown > 0 ? round4(c.launchFailures / c.launchKnown) : null,
      provider_wall_known: c.providerWallKnown, provider_wall_rate: c.providerWallKnown > 0 ? round4(c.providerWallHolds / c.providerWallKnown) : null,
      empty_error_known: c.emptyErrorKnown, empty_error_rate: c.emptyErrorKnown > 0 ? round4(c.emptyErrorCount / c.emptyErrorKnown) : null,
      pool_throttle_known: c.poolThrottleKnown, pool_throttle_rate: c.poolThrottleKnown > 0 ? round4(c.poolThrottleHits / c.poolThrottleKnown) : null,
      queue_wait_known: c.queueWaitKnown, queue_wait_s_mean: c.queueWaitKnown > 0 ? round4(c.queueWaitSum / c.queueWaitKnown) : null,
      exit_known: c.exitKnown, nonzero_exit_rate: c.exitKnown > 0 ? round4(c.exitNonzero / c.exitKnown) : null,
      revert_known: c.revertKnown, revert_rate: c.revertKnown > 0 ? round4(c.revertHits / c.revertKnown) : null,
      publish_known: c.publishKnown, publish_yield: c.publishKnown > 0 ? round4(c.publishPr / c.publishKnown) : null,
      empty_starvation_known: c.emptyStarvationKnown, empty_starvation_rate: c.emptyStarvationKnown > 0 ? round4(c.emptyStarvationHits / c.emptyStarvationKnown) : null,
      pool_pct_known: c.poolPctKnown, pool_pct_per_merged: c.poolPctKnown > 0 ? round4(c.poolPctSum / c.poolPctKnown) : null,
      publish_wait_known: c.publishWaitKnown, publish_wait_s_mean: c.publishWaitKnown > 0 ? round4(c.publishWaitSum / c.publishWaitKnown) : null,
      diff_lines_known: c.diffLinesKnown, diff_lines_mean: c.diffLinesKnown > 0 ? round4(c.diffLinesSum / c.diffLinesKnown) : null,
      diff_files_known: c.diffFilesKnown, diff_files_mean: c.diffFilesKnown > 0 ? round4(c.diffFilesSum / c.diffFilesKnown) : null,
      handoff_known: c.handoffKnown, handoff_rate: c.handoffKnown > 0 ? round4(c.handoffHits / c.handoffKnown) : null,
      launch_giveup_known: c.launchGiveupKnown, launch_giveup_rate: c.launchGiveupKnown > 0 ? round4(c.launchGiveupCount / c.launchGiveupKnown) : null,
      break_master_known: c.breakMasterKnown, break_master_rate: c.breakMasterKnown > 0 ? round4(c.breakMasterHits / c.breakMasterKnown) : null,
      ci_wall_known: c.ciWallKnown, ci_wall_s_mean: c.ciWallKnown > 0 ? round4(c.ciWallSum / c.ciWallKnown) : null,
      batch_retry_known: c.batchRetryKnown, batch_retry_rate: c.batchRetryKnown > 0 ? round4(c.batchRetryHits / c.batchRetryKnown) : null,
      noop_known: c.noopKnown, noop_rate: c.noopKnown > 0 ? round4(c.noopHits / c.noopKnown) : null,
      cost_known: c.costKnown, cost_per_merged: c.costKnown > 0 ? round4(c.costSum / c.costKnown) : null,
      modeled_cost_known: c.modeledCostKnown, modeled_cost_per_merged: c.modeledCostKnown > 0 ? round4(c.modeledCostSum / c.modeledCostKnown) : null,
      acus_known: c.acusKnown, acus_per_merged: c.acusKnown > 0 ? round4(c.acusSum / c.acusKnown) : null,
      cache_write_known: c.cacheWriteKnown, cache_write_share_mean: c.cacheWriteKnown > 0 ? round4(c.cacheWriteSum / c.cacheWriteKnown) : null,
      respawn_known: c.respawnKnown, respawn_rate: c.respawnKnown > 0 ? round4(c.respawnHits / c.respawnKnown) : null,
      launch_proc_known: c.launchProcKnown, launch_proc_mean: c.launchProcKnown > 0 ? round4(c.launchProcSum / c.launchProcKnown) : null,
      launch_cpu_known: c.launchCpuKnown, launch_cpu_mean: c.launchCpuKnown > 0 ? round4(c.launchCpuSum / c.launchCpuKnown) : null,
      launch_mem_free_known: c.launchMemFreeKnown, launch_mem_free_mean: c.launchMemFreeKnown > 0 ? round4(c.launchMemFreeSum / c.launchMemFreeKnown) : null,
      passk_known: c.passkKnown, passk_mean: c.passkKnown > 0 ? round4(c.passkSum / c.passkKnown) : null,
      node_known: c.nodeKnown, node_failure_rate: c.nodeKnown > 0 ? round4(c.nodeFailed / c.nodeKnown) : null,
      session_pool_known: c.sessionPoolKnown, session_pool_lease_rate: c.sessionPoolKnown > 0 ? round4(c.sessionPoolLease / c.sessionPoolKnown) : null,
      quota_wall_rate: c.poolThrottleKnown > 0 ? round4(c.quotaWallHits / c.poolThrottleKnown) : null,
      review_defect_known: c.reviewDefectKnown, review_defect_rate: c.reviewDefectKnown > 0 ? round4(c.reviewDefectHits / c.reviewDefectKnown) : null,
      skip_decline_known: c.skipDeclineKnown, skip_decline_rate: c.skipDeclineKnown > 0 ? round4(c.skipDeclineHits / c.skipDeclineKnown) : null,
      defer_known: c.deferKnown, defer_rate: c.deferKnown > 0 ? round4(c.deferHits / c.deferKnown) : null,
      usage_known: c.usageKnown, usage_coverage: c.usageKnown > 0 ? round4(c.usageCaptured / c.usageKnown) : null,
      dupcheck_known: c.dupcheckKnown, already_done_rate: c.dupcheckKnown > 0 ? round4(c.dupcheckAlreadyDone / c.dupcheckKnown) : null,
      repeat_known: c.repeatKnown, repeat_rate: c.repeatKnown > 0 ? round4(c.repeatDelivered / c.repeatKnown) : null,
      failure_class_known: c.failureClassKnown, failure_class_coverage: c.failureClassKnown > 0 ? round4(c.failureClassCovered / c.failureClassKnown) : null,
      review_unjudged_known: c.reviewUnjudgedKnown, review_unjudged_rate: c.reviewUnjudgedKnown > 0 ? round4(c.reviewUnjudgedHits / c.reviewUnjudgedKnown) : null,
      launch_local_failure_rate: c.launchKnown > 0 ? round4(c.launchLocalHits / c.launchKnown) : null,
      preferred_known: pt?.hinted ?? 0,
      preferred_keep_rate: pt !== undefined && pt.hinted > 0 ? round4(pt.kept / pt.hinted) : null,
      hint_exec_known: ht?.executed ?? 0,
      hint_exec_rate: ht !== undefined && ht.executed > 0 ? round4(ht.kept / ht.executed) : null,
    };
  });
  if (policy === TUNE_WEIGHTS_SHADOW_POLICY) {
    // tune-weights ranks the same eligible candidates by the
    // router.weights.v1 multiplier router tune --apply last recorded for
    // (work_class, lane); a lane with no recorded proposal scores the
    // 1.0 pool-rate prior, so unproposed lanes are never auto-preferred
    // or auto-penalized. Live keeps the pick on ties, so a disagreement
    // means a recorded proposal strictly outranked the live lane's own
    // weight evidence. 'supported' requires at least one eligible lane
    // carrying a recorded proposal for this work class — anything less
    // is the same honest-absence verdict the failure-avoidance policy
    // returns, never a guessed pick.
    const weights = opts.weights;
    const evidenced = weights !== undefined && eligible.some(c => weights.has(tuneWeightEvidenceKey(workClass, c.lane)));
    if (!evidenced) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_weight_evidence'], lane_stats: laneStats };
    }
    const score = (lane: string): number => weights!.get(tuneWeightEvidenceKey(workClass, lane)) ?? TUNE_WEIGHT_NEUTRAL;
    let bestScore = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of eligible) {
      const s = score(c.lane);
      if (s > bestScore) { bestScore = s; winners.length = 0; winners.push(c.lane); }
      else if (s === bestScore) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['tune_weight_preference', 'no_escalation']
        : winners.length > 1 ? ['top_weight_tie'] : ['live_weight_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === TOKENS_PER_MERGE_SHADOW_POLICY) {
    // tokens-per-merge ranks the same eligible candidates by the mean
    // recorded tokens_total over each lane's held merges in this
    // (repo, work_class) cohort — the internal analogue of the
    // metrics-ingest objective's cost side: which lane delivers a
    // merge for the fewest recorded tokens. Evidence is the outcome
    // fold's own finish-row usage — the consumption unit recorded
    // across lanes — so lanes stay comparable without mixing units
    // (cost_usd, pool_pct_used and acus never sum or average together).
    // A lane is evidenced only when at least minSupport of its held
    // merges recorded tokens_total; lanes below that bar stay
    // unranked — unknown efficiency is never scored as cheap or
    // expensive. The lowest figure wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut live's
    // recorded merge cost. 'supported' requires at least one eligible
    // lane carrying the evidence — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.token_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_token_evidence'], lane_stats: laneStats };
    }
    let bestTokens = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.tokens_per_merged!;
      if (v < bestTokens) { bestTokens = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestTokens) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['tokens_per_merged_preference', 'no_escalation']
        : winners.length > 1 ? ['top_token_tie'] : ['live_token_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === CI_FIRST_PASS_SHADOW_POLICY) {
    // ci-first-pass ranks the same eligible candidates by the recorded
    // CI first-pass rate over each lane's (repo, work_class) cohort —
    // the same ci_first_pass_rate figure `phm router tune` and
    // `phm fleet router-weights` already publish per cohort, finally
    // giving the outcome fold's CI verdicts a prospective
    // matched-evidence channel beside merge rate, token cost and the
    // recorded weight proposals. Evidence is every cohort outcome
    // carrying a recorded verdict — held merges and resolved failures
    // alike, the coverage rule the cohort fold itself applies — so a
    // lane whose work repeatedly burns CI retries before its verdict
    // reads its recorded rate, while an outcome with no verdict
    // contributes nothing: unknown CI behavior is never scored as
    // clean or dirty. The highest rate wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly out-passed the
    // live lane's recorded first-pass rate. 'supported' requires at
    // least one eligible lane reaching the minSupport verdict bar —
    // anything less is the same honest absence the sibling policies
    // return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.ci_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ci_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.ci_first_pass_rate!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['ci_first_pass_preference', 'no_escalation']
        : winners.length > 1 ? ['top_ci_tie'] : ['live_ci_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === WALL_TIME_PER_MERGE_SHADOW_POLICY) {
    // wall-time-per-merge ranks the same eligible candidates by the
    // mean recorded wall_s over each lane's held merges in this
    // (repo, work_class) cohort — the delivery-speed objective the
    // outcome fold's finish-row wall evidence already carries and the
    // tune cohort's mean_wall_s publishes over every member outcome,
    // re-scoped here to held merges so the figure measures how fast a
    // lane delivers a merge, not how fast it fails. wall_s is the
    // job's own run wall measured off the launch and log mtimes — the
    // lane-attributable duration, unlike ttm_s which also absorbs
    // queue, review and CI waits outside the lane's control — so
    // lanes stay comparable in one recorded unit and a lane whose
    // finishes never recorded a wall contributes no evidence, never a
    // guessed zero. A lane is evidenced only when at least minSupport
    // of its held merges recorded wall_s; lanes below that bar stay
    // unranked — unknown speed is never scored as fast or slow. The
    // lowest mean wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded merge
    // wall. 'supported' requires at least one eligible lane carrying
    // the evidence — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.wall_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_wall_evidence'], lane_stats: laneStats };
    }
    let bestWall = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.wall_s_mean!;
      if (v < bestWall) { bestWall = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestWall) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['wall_time_preference', 'no_escalation']
        : winners.length > 1 ? ['top_wall_tie'] : ['live_wall_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REVIEW_ACCEPTANCE_SHADOW_POLICY) {
    // review-acceptance ranks the same eligible candidates by the
    // recorded cross-model review accept rate — approve over the
    // approve/reject verdicts the cohort's standing pull requests
    // carry — the same verdict mix the tune cohort's cross_review
    // tally and weight-proposals' group evidence already publish as
    // advisory context. The producer's failed/skipped rows are
    // recorded non-verdicts — the reviewer could not run, or the
    // change escalated before a model was asked — and never enter
    // the rate: review infrastructure gaps are not rejections, and a
    // lane is never penalized for a reviewer that could not run. A
    // lane is evidenced only when at least minSupport cohort outcomes
    // carry a recorded approve/reject verdict; lanes below that bar
    // stay unranked — unknown review behavior is never scored as
    // accepted or rejected. The highest recorded rate wins, live
    // keeps ties, and a disagreement means an evidenced lane strictly
    // out-accepted the live lane's recorded review verdicts.
    // 'supported' requires at least one eligible lane reaching the
    // verdict bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.review_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.review_accept_rate!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['review_acceptance_preference', 'no_escalation']
        : winners.length > 1 ? ['top_review_tie'] : ['live_review_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_LATENCY_SHADOW_POLICY) {
    // merge-latency ranks the same eligible candidates by the mean
    // recorded ttm_s over each lane's held merges in this (repo,
    // work_class) cohort — the opened-to-merged seconds the jobs
    // ledger's ttm_s/ttmS dialect and the reward feed's
    // timeToMergeMs fallback already record, the end-to-end delivery
    // latency the fleet's merge-pace, merge-graph, throughput and
    // eval-report readers headline. Unlike wall-time-per-merge's
    // lane-attributable run wall, this figure also carries the queue,
    // review and CI waits outside the lane's own run — which is the
    // point: it measures how fast a lane's work actually lands, not
    // just how fast the run itself was. Held-merge conditioning keeps
    // failed and reverted work's time-to-merge out of the mean, and a
    // merge whose standing verdict recorded no ttm contributes no
    // evidence, never a guessed zero. A lane is evidenced only when at
    // least minSupport of its held merges recorded ttm_s; lanes below
    // that bar stay unranked — unknown latency is never scored as fast
    // or slow. The lowest mean wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut the live
    // lane's recorded merge latency. 'supported' requires at least one
    // eligible lane carrying the evidence — anything less is the same
    // honest absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.ttm_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ttm_evidence'], lane_stats: laneStats };
    }
    let bestTtm = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.ttm_s_mean!;
      if (v < bestTtm) { bestTtm = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestTtm) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_latency_preference', 'no_escalation']
        : winners.length > 1 ? ['top_ttm_tie'] : ['live_ttm_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === EMPTY_FINISH_RATE_SHADOW_POLICY) {
    // empty-finish-rate ranks the same eligible candidates by the
    // recorded empty-finish rate over each lane's cohort outcomes in
    // this (repo, work_class) — empty===true over the outcomes whose
    // standing finish row recorded the verdict, the same figure the
    // lanes block of `phm router outcomes` and lane-outcomes.ts
    // publish per lane. This is the per-launch productivity signal
    // merge rate structurally cannot see: a finish that produced no
    // diff never opens a pull request, so its outcome resolves
    // 'unknown' and never counts as a failure — a lane could merge
    // every resolved job it ever finished and still burn a third of
    // its launches on empty diffs, and every other policy's held-merge
    // or resolved conditioning would report it clean. The dispatcher's
    // own 24h empty_error_rate rollup and the lane-yield verdict's
    // low-yield bar already treat recurring empty finishes as a lane
    // health negative; this policy gives that recorded verdict the
    // prospective matched-evidence channel beside merge rate, token
    // cost, CI cleanliness, delivery speed, review acceptance and
    // merge latency. A lane is evidenced only when at least
    // minSupport of its cohort outcomes recorded a finish verdict;
    // lanes below that bar stay unranked — unknown productivity is
    // never scored as high or low. The lowest recorded rate wins,
    // live keeps ties, and a disagreement means an evidenced lane
    // strictly undercut the live lane's recorded empty finishes.
    // 'supported' requires at least one eligible lane reaching the
    // verdict bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.empty_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.empty_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['empty_finish_preference', 'no_escalation']
        : winners.length > 1 ? ['top_empty_tie'] : ['live_empty_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_QUEUE_FRICTION_SHADOW_POLICY) {
    // merge-queue-friction ranks the same eligible candidates by the
    // recorded merge-queue friction rate over each lane's cohort
    // outcomes in this (repo, work_class) — the share of
    // queue-observed outcomes (merge_queue non-null: the
    // merge-events.jsonl join found at least one qualifying row for
    // the standing PR) whose PR recorded at least one friction event:
    // a blocked reason, a conflict, a failed check observation, a
    // merge-retry request or retry failure, or a recut request. This
    // is the post-publish queue-cost signal the outcome fold already
    // carries and the tune cohort's merge_queue block plus the
    // weight fold's merge_queue_* tallies already publish per cohort
    // as advisory context — but nothing routes on: ci-first-pass
    // scores the PR's own recorded CI verdict while this measures
    // what the queue itself made the PR's journey cost (late
    // required-check failures, conflicts with a moving master,
    // retry cycles, recut requests), and merge-latency scores how
    // long the journey took while this scores how much the PR had to
    // fight. Friction is correlational cohort evidence, never a
    // causal claim — a lane whose diffs genuinely collide with a
    // fast-moving master reads its recorded rate, and the
    // matched-evidence window is what weighs whether the friction is
    // lane-attributable enough to route on. An outcome with no joined
    // queue record contributes nothing: unknown queue behavior is
    // never scored as clean or frictioned. A lane is evidenced only
    // when at least minSupport of its cohort outcomes carry recorded
    // merge-queue evidence; lanes below that bar stay unranked. The
    // lowest recorded rate wins, live keeps ties, and a disagreement
    // means an evidenced lane strictly undercut the live lane's
    // recorded queue friction. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is the
    // same honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_queue_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_queue_friction_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_queue_friction_preference', 'no_escalation']
        : winners.length > 1 ? ['top_friction_tie'] : ['live_friction_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REVIEW_LOAD_SHADOW_POLICY) {
    // review-load ranks the same eligible candidates by the mean
    // recorded Devin review-gate findings count over each lane's
    // cohort outcomes in this (repo, work_class) — the
    // devin-ai-integration[bot] item count pinned to each observed
    // head, the producer-side review-attention figure
    // review-load-outcomes.ts already folds per (state,
    // findings-cohort) and the outcome fold joins as o.review_load.
    // This is the review-BURDEN signal review-acceptance cannot see:
    // that policy scores the cross-model verdict (approve/reject)
    // while this measures how much automated review attention the
    // lane's pull requests attracted — findings-heavy heads drew more
    // bot comment and review items, the recorded proxy for
    // first-pass cleanliness the merge queue then has to work
    // through. The tally runs over every member outcome like the
    // sibling evidence fields: review attention is recorded on the
    // PR regardless of the job's merge resolution. A 'refused'
    // observation never read findings (the gate declined — quota,
    // cap, auth) and a triggered row whose findings fetch failed
    // carries findings null — both are recorded non-measurements
    // and contribute nothing: infrastructure gaps are never scored
    // as clean or findings-bearing PRs. A lane is evidenced only
    // when at least minSupport of its cohort outcomes carry a
    // findings-known triggered observation; lanes below that bar
    // stay unranked — unknown review load is never scored as light
    // or heavy. The lowest recorded mean wins, live keeps ties, and
    // a disagreement means an evidenced lane strictly undercut the
    // live lane's recorded review findings. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.review_load_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_load_evidence'], lane_stats: laneStats };
    }
    let bestFindings = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.review_findings_mean!;
      if (v < bestFindings) { bestFindings = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestFindings) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['review_load_preference', 'no_escalation']
        : winners.length > 1 ? ['top_review_load_tie'] : ['live_review_load_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === LAUNCH_FAILURE_RATE_SHADOW_POLICY) {
    // launch-failure-rate ranks the same eligible candidates by the
    // recorded launch-failure rate over each lane's dispatched cohort
    // outcomes in this (repo, work_class) — launch_fail_reason-carrying
    // outcomes over the outcomes whose retained window records a launch
    // attempt (claimed or a surviving launch_failed receipt). This is
    // the launch-side churn signal merge rate and failure_class
    // structurally cannot see: a job whose first launch died
    // retryable and whose retry merged reads a clean held merge —
    // merge rate scores the outcome, failure_class joins only the
    // give_up deaths that never retried, and empty-finish-rate scores
    // the finish the retry eventually produced — while this measures
    // the attempts themselves. The tune cohort's launch_failures block
    // and weight-proposals' launch_fail_* tallies already publish the
    // same receipts per cohort as advisory context; nothing routes on
    // them. Churn is correlational cohort evidence, never a causal
    // claim — a lane whose launches die on a saturated host or a
    // provider outage reads its recorded rate, and shared launch
    // infrastructure hits every lane alike. A lane is evidenced only
    // when at least minSupport of its cohort outcomes carry recorded
    // dispatch evidence; lanes below that bar stay unranked — unknown
    // launch behavior is never scored as clean or churned. The lowest
    // recorded rate wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded launch
    // failures. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_fail_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['launch_failure_preference', 'no_escalation']
        : winners.length > 1 ? ['top_launch_tie'] : ['live_launch_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === PROVIDER_WALL_RATE_SHADOW_POLICY) {
    // provider-wall-rate ranks the same eligible candidates by the
    // recorded provider-wall rate over each lane's run-evidenced
    // cohort outcomes in this (repo, work_class) —
    // provider_wall_pattern-carrying outcomes over the outcomes whose
    // retained window records the job ran (claimed or a surviving
    // provider-wall hold receipt). This is the provider-throttle
    // signal merge rate, launch churn and CI cleanliness
    // structurally cannot see: a job whose run hit a usage-limit or
    // auth-failure wall, recovered and merged reads a clean held
    // merge everywhere else — the lane burned the autobackoff hold
    // window and possibly retried attempts the merge verdict cannot
    // see. The outcome fold already joins each job's standing
    // autobackoff_hold receipt onto RouterOutcome
    // (provider_wall_trigger/provider_wall_pattern/provider_wall_lane)
    // and provider-wall-outcomes.ts already folds the same receipts
    // per (state, cohort) as advisory context; nothing routes on
    // them. Walls are correlational cohort evidence, never a causal
    // claim — a lane whose runs die on a provider-side outage or a
    // shared quota pool reads its recorded rate, and a fleet-wide
    // throttle hits every lane alike. A lane is evidenced only when
    // at least minSupport of its cohort outcomes carry recorded
    // run evidence; lanes below that bar stay unranked — unknown
    // wall behavior is never scored as clean or walled. The lowest
    // recorded rate wins, live keeps ties, and a disagreement means
    // an evidenced lane strictly undercut the live lane's recorded
    // provider walls. 'supported' requires at least one eligible
    // lane reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a guessed
    // pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.provider_wall_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_provider_wall_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.provider_wall_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['provider_wall_preference', 'no_escalation']
        : winners.length > 1 ? ['top_provider_wall_tie'] : ['live_provider_wall_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === EMPTY_ERROR_RATE_SHADOW_POLICY) {
    // empty-error-rate ranks the same eligible candidates by the
    // recorded infra-error share of classified empty finishes over
    // each lane's cohort outcomes in this (repo, work_class) —
    // empty_class==='error' over the outcomes whose standing finish
    // row recorded an empty-diff classification. This is the
    // lane-penalizing slice empty-finish-rate cannot isolate: that
    // policy scores every recorded empty finish alike — the healthy
    // `no_diff` no-ops (clean exit, research that legitimately
    // produced nothing) and the `unknown` capture gaps (no exit
    // status recorded) dilute the same numerator — while this
    // measures only the finishes that carried a nonzero exit or a
    // recorded pool error, the share the dispatcher's own 24h
    // `empty_error_rate` rollup already treats as the lane-health
    // negative and the lane-yield verdict's low-yield bar reacts
    // to. The tally runs over every member outcome like the sibling
    // evidence fields: an infra-error empty is recorded on the job
    // regardless of its merge resolution — a retried-then-merged
    // job still burned the error-class finish the merge verdict
    // cannot see, and the classification is episode evidence the
    // fold keeps standing even after a later productive finish.
    // empty-class-outcomes.ts already folds the same per-class
    // tallies over the retained window and the tune cohort's
    // non-held empty_classes block publishes them as advisory
    // context; nothing routes on them. An outcome whose retained
    // window recorded no recognized empty classification
    // contributes nothing: unknown empty behavior is never scored
    // as clean or erroring. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry a recorded
    // classification; lanes below that bar stay unranked. The
    // lowest recorded rate wins, live keeps ties, and a disagreement
    // means an evidenced lane strictly undercut the live lane's
    // recorded infra-error share. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is the
    // same honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.empty_error_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_error_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.empty_error_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['empty_error_preference', 'no_escalation']
        : winners.length > 1 ? ['top_empty_error_tie'] : ['live_empty_error_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === POOL_THROTTLE_RATE_SHADOW_POLICY) {
    // pool-throttle-rate ranks the same eligible candidates by the
    // recorded slot-throttle rate over each lane's run-evidenced
    // cohort outcomes in this (repo, work_class) — pool_kind-
    // carrying outcomes over the outcomes whose retained window
    // records the job ran (claimed, a surviving provider-wall hold
    // receipt or a pool receipt itself — the ratelimited() scan's
    // detection-time proof it only writes for a launched job's
    // error-log tail). This is the scan-time provider-pressure
    // signal provider-wall-rate cannot isolate: that policy counts
    // only the confirmed autobackoff_hold walls the dispatcher
    // already reacted to, while this counts every throttle
    // detection the per-tick ratelimited() scan recorded — the
    // recovered runs that never earned a hold, the in-flight runs
    // mid-detection, and the finished runs whose finish row never
    // recorded pool_error all carry the same `pool` receipt. The
    // outcome fold already joins each job's standing pool receipt
    // onto RouterOutcome (pool_kind/pool_mem_free_pct/
    // pool_swap_gb) and pool-throttle-outcomes.ts already folds
    // the same receipts per (state, cohort) as advisory context;
    // nothing routes on them. Throttles are correlational cohort
    // evidence, never a causal claim — a lane whose runs hit a
    // provider-side quota pool or a fleet-wide capacity squeeze
    // reads its recorded rate, and a shared throttle hits every
    // lane alike. A lane is evidenced only when at least minSupport
    // of its cohort outcomes carry recorded run evidence; lanes
    // below that bar stay unranked — unknown throttle behavior is
    // never scored as clean or throttled. The lowest recorded rate
    // wins, live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded slot
    // throttles. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.pool_throttle_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_pool_throttle_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.pool_throttle_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['pool_throttle_preference', 'no_escalation']
        : winners.length > 1 ? ['top_pool_throttle_tie'] : ['live_pool_throttle_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === QUEUE_WAIT_SHADOW_POLICY) {
    // queue-wait ranks the same eligible candidates by the mean
    // recorded queue_wait_s over each lane's cohort outcomes in this
    // (repo, work_class) — the arrival-to-first-dispatch seconds the
    // jobs-ledger enqueue/enqueued/queued → claim/batch_claim/launch
    // boundary pair records, the admission latency merge-latency's
    // ttm_s absorbs into its end-to-end figure without isolating.
    // This is the pre-dispatch wait signal merge rate, launch churn,
    // wall time and CI cleanliness structurally cannot see: a job
    // that sat hours in queue behind a congested lane and then
    // merged clean reads a healthy held merge everywhere else — the
    // admission latency the merge verdict cannot see, and for an
    // outside contributor's PR the largest single latency component
    // before any lane even starts work. The tally runs over every
    // member outcome like the sibling evidence fields: the wait is
    // recorded on the job before its run resolves, so a
    // queued-then-failed job still counts. Queue wait is
    // correlational cohort evidence, never a causal claim — it
    // reflects fleet congestion, lane backlog/cadence and arrival
    // timing as much as lane choice, and a fleet-wide queue surge
    // hits every lane alike. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry a recorded queue
    // wait; lanes below that bar stay unranked — unknown admission
    // latency is never scored as fast or slow. The lowest mean
    // wins, live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded queue wait.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.queue_wait_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_queue_wait_evidence'], lane_stats: laneStats };
    }
    let bestWait = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.queue_wait_s_mean!;
      if (v < bestWait) { bestWait = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestWait) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['queue_wait_preference', 'no_escalation']
        : winners.length > 1 ? ['top_queue_wait_tie'] : ['live_queue_wait_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === NONZERO_EXIT_RATE_SHADOW_POLICY) {
    // nonzero-exit-rate ranks the same eligible candidates by the
    // recorded non-clean-exit rate over each lane's cohort outcomes
    // in this (repo, work_class) — exit_code!==0 over the outcomes
    // whose standing finish row recorded an exit status, the same
    // coverage rule exit-code-outcomes.ts folds per exit class.
    // This is the run-health signal merge rate, launch churn,
    // provider walls and CI cleanliness structurally cannot see: a
    // job whose finish reported a non-zero exit — agent or script
    // error, the 124 max-runtime kill, a signal death — and then
    // retried, recovered or merged anyway reads a clean held merge
    // everywhere else, while on the finishes that produced a diff
    // the raw exit status is the ONLY recorded run verdict
    // (empty_class and failure_class populate only on empty
    // finishes or classified deaths). The tally runs over every
    // member outcome like the sibling evidence fields: the exit
    // verdict is recorded on the job before its merge resolves, so
    // a finished-then-failed job still counts. The rate is
    // correlational cohort evidence, never a causal claim — it
    // reflects per-lane launcher, model and job-mix differences as
    // much as lane choice, and a fleet-wide outage hits every lane
    // alike. A lane is evidenced only when at least minSupport of
    // its cohort outcomes carry a recorded exit status; lanes below
    // that bar stay unranked — unknown run health is never scored as
    // clean or failed. The lowest rate wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut the
    // live lane's recorded non-clean exits. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.exit_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_exit_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.nonzero_exit_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['nonzero_exit_preference', 'no_escalation']
        : winners.length > 1 ? ['top_nonzero_exit_tie'] : ['live_nonzero_exit_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REVERT_RATE_SHADOW_POLICY) {
    // revert-rate ranks the same eligible candidates by the recorded
    // merge-revert rate over each lane's merged cohort outcomes in this
    // (repo, work_class) — reverted===true over the outcomes whose merge
    // verdict resolved to a held-or-reverted merge (merged===true, the
    // only state that reached main), the same merged-cohort gate
    // weight-proposals applies to its own reverted_n tally. This is the
    // merge-durability signal failure rate cannot isolate:
    // classifyOutcome folds a reverted merge into 'failure' beside
    // never-merged closures, CI reds and classified deaths, so a lane
    // whose merges specifically do not hold reads the same
    // failure_rate as one whose work never reached main — while here
    // only the shipped-then-undone share of the merged cohort counts.
    // outcome-learning already names the same recurrence a 'revert'
    // improvement pattern and weight-proposals tallies reverted_n as
    // advisory context; nothing routes on either. Reverts are
    // correlational cohort evidence, never a causal claim — they
    // reflect per-lane model, prompt and repo-mix differences as much
    // as lane choice, and a repo-wide revert wave hits every lane
    // alike. A lane is evidenced only when at least minSupport of its
    // cohort outcomes reached a merge verdict; lanes below that bar
    // stay unranked — unknown merge durability is never scored as
    // held or reverted. The lowest recorded rate wins, live keeps
    // ties, and a disagreement means an evidenced lane strictly
    // undercut the live lane's recorded merge reverts. 'supported'
    // requires at least one eligible lane reaching the evidence bar —
    // anything less is the same honest absence the sibling policies
    // return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.revert_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_revert_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.revert_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['revert_preference', 'no_escalation']
        : winners.length > 1 ? ['top_revert_tie'] : ['live_revert_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === PUBLISH_YIELD_SHADOW_POLICY) {
    // publish-yield ranks the same eligible candidates by the
    // recorded publish-station yield over each lane's cohort outcomes
    // in this (repo, work_class) — publish_class==='pr' over the
    // outcomes whose standing publish row recorded a bounded class,
    // the same per-class tally publish-outcomes.ts folds over the
    // retained window. This is the station-side productivity signal
    // merge rate, empty finishes, exit health and CI cleanliness
    // structurally cannot see: a job that finishes with a diff,
    // exits clean, produces no empty verdict and still ends denied,
    // archived, secret-shape-aborted or unclassified at publish never
    // becomes a pull request — every merge-conditioned policy reads
    // it 'unknown' and every run-health policy reads it clean — while
    // this rate counts the disposition the station actually
    // recorded. The tally runs over every member outcome like the
    // sibling evidence fields: the publish verdict is recorded on
    // the job when its finished work reaches the station, regardless
    // of the merge resolution it later earns. The rate is
    // correlational cohort evidence, never a causal claim — it
    // reflects per-lane prompt, model and job-mix differences as
    // much as lane choice, publish-gate strictness and fleet-side
    // retirement events hit every lane alike, and the `pr` class
    // records the station opened the PR, not that it merged — merge
    // and revert outcomes stay the merge-rate policies' question. A
    // lane is evidenced only when at least minSupport of its cohort
    // outcomes carry a recorded publish verdict; lanes below that
    // bar stay unranked — unknown station yield is never scored as
    // high or low. The highest rate wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly out-yielded the
    // live lane's recorded publish verdicts. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.publish_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_publish_evidence'], lane_stats: laneStats };
    }
    let bestYield = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.publish_yield!;
      if (v > bestYield) { bestYield = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestYield) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['publish_yield_preference', 'no_escalation']
        : winners.length > 1 ? ['top_publish_tie'] : ['live_publish_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === EMPTY_STARVATION_RATE_SHADOW_POLICY) {
    // empty-starvation-rate ranks the same eligible candidates by the
    // recorded capacity-starvation share of tagged empty finishes
    // over each lane's cohort outcomes in this (repo, work_class) —
    // empty_tag==='pool_cap' over the outcomes whose job carried a
    // recorded empty-job WHY tag, the same per-tag evidence
    // empty-tag-outcomes.ts folds over the retained window and the
    // weight fold's unknown_empty_tags diagnostic names. This is the
    // WHY dimension empty-finish-rate and empty-error-rate cannot
    // isolate: those policies score every recorded empty finish (or
    // every error-class one) alike while this measures only the
    // empties the lane's own capacity state produced — a model
    // limit or quota wall, or the lane's own hold, versus the benign
    // already_done/no_change_needed no-ops, the work-and-environment
    // blocked causes and the classifier's unknown bucket that share
    // the same tagged-empty denominator. The tally runs over every
    // member outcome like the sibling evidence fields: the tag is
    // episode evidence — the sync writes it once per job and never
    // removes it — so a job that once ended pool_cap-empty and then
    // merged still counts the starvation episode the merge verdict
    // cannot see. Starvation is correlational cohort evidence, never
    // a causal claim — a lane whose runs die on a fleet-wide quota
    // squeeze or a shared provider outage reads its recorded rate,
    // and provider-wall-rate and pool-throttle-rate measure the same
    // capacity pressure at hold-detection and scan-detection time
    // while this counts the finished-run verdict they precede. A
    // lane is evidenced only when at least minSupport of its cohort
    // outcomes carry a recorded empty tag; lanes below that bar stay
    // unranked — unknown empty cause is never scored as starved or
    // benign. The lowest recorded rate wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut the
    // live lane's recorded starvation share. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.empty_starvation_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_empty_starvation_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.empty_starvation_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['empty_starvation_preference', 'no_escalation']
        : winners.length > 1 ? ['top_empty_starvation_tie'] : ['live_empty_starvation_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === POOL_PCT_PER_MERGE_SHADOW_POLICY) {
    // pool-pct-per-merge ranks the same eligible candidates by the
    // mean recorded pool_pct_used over each lane's held merges in
    // this (repo, work_class) cohort — the subscription-pool
    // percentage points the job's reward-signal row recorded
    // consumed across its dispatch window (cost.pctUsedDelta): the
    // quota burn per delivered merge, the only per-job subscription
    // cost figure — subscription lanes record no cost_usd and acus
    // covers only the Devin lane's ACU spend — and a different unit
    // than cost_usd, tokens_total, acus and modeled_cost_usd, never
    // summed or averaged with them. The figure is pool-level
    // attribution, not per-job metering: a shared pool's window
    // delta can absorb concurrent jobs' burn, so the tally is
    // correlational cohort evidence, never a causal claim. Evidence
    // accumulates under the same held-merge conditioning
    // tokens-per-merge applies — only a held merge's own recorded
    // figure counts, so a lane's mean never absorbs failed or
    // unresolved work's pool burn. A lane is evidenced only when at
    // least minSupport of its held merges recorded pool_pct_used;
    // lanes below that bar stay unranked — unknown burn is never
    // scored as cheap or expensive. The lowest figure wins, live
    // keeps ties, and a disagreement means an evidenced lane
    // strictly undercut live's recorded pool burn per merge.
    // 'supported' requires at least one eligible lane carrying the
    // evidence — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.pool_pct_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_pool_pct_evidence'], lane_stats: laneStats };
    }
    let bestPct = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.pool_pct_per_merged!;
      if (v < bestPct) { bestPct = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestPct) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['pool_pct_preference', 'no_escalation']
        : winners.length > 1 ? ['top_pool_pct_tie'] : ['live_pool_pct_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === PUBLISH_WAIT_SHADOW_POLICY) {
    // publish-wait ranks the same eligible candidates by the mean
    // recorded publish_wait_s over each lane's cohort outcomes in
    // this (repo, work_class) — the jobs-ledger finish → publish
    // boundary pair (exactly one finish stamp and one publish
    // stamp across the retained rows, the publish not preceding
    // the finish) the outcome fold derives once per job: the
    // post-run pre-ship wait queue_wait_s's arrival→first-dispatch
    // latency brackets on the other side of the run. This is the
    // publish-station wait signal merge rate, launch churn, wall
    // time, queue admission and publish yield structurally cannot
    // see: a job that finished clean, merged first-pass and still
    // sat hours at the station before its PR opened reads a
    // healthy held merge everywhere else — and for an outside
    // contributor's PR this wait sits between a finished run and
    // the reviewable pull request, the latency a contributor
    // actually feels before CI even starts. The tally runs over
    // every member outcome like the sibling evidence fields: the
    // wait is recorded when finished work reaches the station,
    // before its merge resolution, so a finished-then-failed job
    // still counts. Publish wait is correlational cohort evidence,
    // never a causal claim — it reflects publish-station
    // congestion, per-lane publish volume and station cadence as
    // much as lane choice, and a fleet-wide station backlog hits
    // every lane alike. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry a recorded publish
    // wait; lanes below that bar stay unranked — unknown station
    // latency is never scored as fast or slow. The lowest mean
    // wins, live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded publish
    // wait. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.publish_wait_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_publish_wait_evidence'], lane_stats: laneStats };
    }
    let bestWait = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.publish_wait_s_mean!;
      if (v < bestWait) { bestWait = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestWait) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['publish_wait_preference', 'no_escalation']
        : winners.length > 1 ? ['top_publish_wait_tie'] : ['live_publish_wait_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === DIFF_SIZE_SHADOW_POLICY) {
    // diff-size ranks the same eligible candidates by the mean
    // recorded diff_lines over each lane's cohort outcomes in
    // this (repo, work_class) — the finish row's job_diff_metrics
    // additions-plus-deletions total for the job's final tracked
    // tree against its launch base (tracked diff paths union
    // untracked files, BRIDGE_NOTES.md excluded), kept
    // newest-explicit-wins. This is the output-economy signal
    // merge rate, launch churn, wall time, the queue/publish wait
    // family, CI cleanliness and the token/cost burn structurally
    // cannot see: two lanes can post identical merge rates while
    // one routinely ships several times the diff for the same
    // class of work — the review burden, CI runtime, conflict
    // surface and revert risk that size carries surface only as
    // downstream latency and friction everywhere else, and the
    // fleet's own tier-scaled scope budgets (docs/QUEUE.md) exist
    // precisely because unbounded diffs are the expensive failure
    // mode. The tally runs over every member outcome like the
    // sibling evidence fields: the size is recorded when the
    // job's last finish ran, before its merge resolution, so a
    // finished-then-failed job still counts and a recorded 0 —
    // an empty finish's measured tree — counts as real size
    // evidence (empty-finish-rate carries the waste verdict; the
    // two policies read the same rows differently on purpose).
    // Diff size is correlational cohort evidence, never a causal
    // claim — it reflects the task's scope as much as the lane's
    // discipline, and a work_class cohort's task mix is
    // uncontrolled, so the mean reads "what this lane's recorded
    // work averaged", not "what this lane would do to this job".
    // A lane is evidenced only when at least minSupport of its
    // cohort outcomes carry a recorded diff_lines; lanes below
    // that bar stay unranked — unknown size is never scored as
    // small or large. The lowest mean wins, live keeps ties, and
    // a disagreement means an evidenced lane strictly undercut
    // the live lane's recorded mean diff size. 'supported'
    // requires at least one eligible lane reaching the evidence
    // bar — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.diff_lines_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_diff_evidence'], lane_stats: laneStats };
    }
    let bestSize = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.diff_lines_mean!;
      if (v < bestSize) { bestSize = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestSize) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['diff_size_preference', 'no_escalation']
        : winners.length > 1 ? ['top_diff_size_tie'] : ['live_diff_size_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === SESSION_HANDOFF_RATE_SHADOW_POLICY) {
    // session-handoff-rate ranks the same eligible candidates by
    // the recorded session-handoff advisory rate over each lane's
    // cohort outcomes in this (repo, work_class) — outcomes
    // carrying a standing session_handoff_advisory (handoff_
    // trigger in the producer's closed rate-limit/quota-exhausted
    // vocabulary) over the outcomes whose retained window proves
    // at least one advisory channel was live (claimed, the
    // advisory itself, or a joined market view — the
    // work_market.choose evaluation whose per-tick zero-quota
    // check the advisory reports). This is the provider-wall
    // signal merge rate, launch churn, the autobackoff hold
    // receipts and the scan-time pool throttle structurally
    // cannot fully see: a walled run that recovered and merged
    // reads a clean held merge everywhere else, a usage-limit
    // wall whose attempt still produced work earns no hold
    // receipt at all, and the quota-exhausted verdict lands on
    // pending jobs that never launched — invisible to every
    // run-conditioned policy — while this rate counts the
    // advisories themselves, the same session-failover.v1 rows
    // dispatchd writes through metric() and market_metric() and
    // the outcome fold joins as handoff_trigger/handoff_lane/
    // handoff_target. Handoff rate is correlational cohort
    // evidence, never a causal claim — the advisory names the
    // lane that walled, which can differ from the outcome's
    // standing lane after a market move, per-lane model, quota
    // pool and account differences are the attributable residue,
    // and a fleet-wide quota squeeze hits every lane alike. A
    // lane is evidenced only when at least minSupport of its
    // cohort outcomes carry a live wall-check channel; lanes
    // below that bar stay unranked — unknown wall behavior is
    // never scored as clean or walled. The lowest recorded rate
    // wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded
    // session handoffs. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is
    // the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.handoff_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_handoff_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.handoff_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['session_handoff_preference', 'no_escalation']
        : winners.length > 1 ? ['top_session_handoff_tie'] : ['live_session_handoff_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === LAUNCH_GIVE_UP_RATE_SHADOW_POLICY) {
    // launch-give-up-rate ranks the same eligible candidates by
    // the recorded give-up share of each lane's severity-resolved
    // launch-attempt cohort outcomes in this (repo, work_class) —
    // launch_fail_action==='give_up' outcomes over the outcomes
    // whose standing launch_failed receipt recorded a give_up or
    // retry verdict, plus the claimed outcomes whose receipt
    // recorded no launch failure at all. This is the
    // unrecoverable-churn slice launch-failure-rate cannot
    // isolate: that policy scores every classified launch_failed
    // receipt alike — a first-launch retryable death that
    // recovered and merged reads the same failure there as a
    // launch the bounded retry budget abandoned — while failure_
    // class joins only the give_up deaths that never resolved,
    // and here the give_up share of the attempts themselves is
    // measured, the same launch_fail_action tally
    // weight-proposals publishes per cohort as unresolved-reason
    // diagnostics. Give-up rate is correlational cohort evidence,
    // never a causal claim — a lane whose launches die on a
    // saturated host, a provider outage or shared launch
    // infrastructure reads give-ups no routing choice removes;
    // per-lane launcher, model and precheck-path differences are
    // the attributable residue, and a fleet-wide launch outage
    // hits every lane alike. A lane is evidenced only when at
    // least minSupport of its cohort outcomes reached the
    // severity-resolved launch-attempt bar; lanes below that bar
    // stay unranked — unknown launch severity is never scored as
    // recovered or abandoned. The lowest recorded rate wins,
    // live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded launch
    // give-ups. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_giveup_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_giveup_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_giveup_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['launch_giveup_preference', 'no_escalation']
        : winners.length > 1 ? ['top_launch_giveup_tie'] : ['live_launch_giveup_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === BREAK_MASTER_RATE_SHADOW_POLICY) {
    // break-master-rate ranks the same eligible candidates by the
    // recorded default-branch breakage rate over each lane's merged
    // cohort outcomes in this (repo, work_class) —
    // red_master-carrying outcomes over the outcomes whose merge
    // verdict resolved to a held-or-reverted merge (merged===true,
    // the only state that reached main), the same merged-cohort gate
    // revert-rate applies so the two durability rates share a
    // denominator. This is the post-merge failure mode
    // revert-rate cannot see: a merge that observably broke the
    // default branch and was then fixed forward — no revert
    // recorded — reads a clean held merge on every merge-conditioned
    // tally, while the red-master incident journal
    // (metrics/red-master.jsonl) still recorded the culprit PR and
    // the outcome fold joins it as o.red_master. tune.ts's
    // red_master block, weight-proposals' red_master_known tally
    // and the skill-nudge brokeMaster mark already fold the same
    // evidence as advisory context; nothing routed on it. Breakage
    // rate is correlational cohort evidence, never a causal claim —
    // it reflects per-lane model, prompt and repo-mix differences
    // as much as lane choice, a repo-wide breakage wave hits every
    // lane alike, and the journal records only detected incidents:
    // a dark or truncated red-master tail reads as recorded-clean,
    // never as proven-clean — the rate is the recorded breakage
    // share, and the outcome read's red_master_state reports the
    // ledger's own health beside it. A lane is evidenced only when
    // at least minSupport of its cohort outcomes reached a merge
    // verdict; lanes below that bar stay unranked — unknown merge
    // durability is never scored as held or broken. The lowest
    // recorded rate wins, live keeps ties, and a disagreement means
    // an evidenced lane strictly undercut the live lane's recorded
    // breakage. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.break_master_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_break_master_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.break_master_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['break_master_preference', 'no_escalation']
        : winners.length > 1 ? ['top_break_master_tie'] : ['live_break_master_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === CI_WALL_SHADOW_POLICY) {
    // ci-wall ranks the same eligible candidates by the mean
    // recorded CI wall over each lane's cohort outcomes in this
    // (repo, work_class) — the jobs-ledger ci_start → ci_complete
    // boundary pair (or the reward-signal row's ciWallMs fallback)
    // the outcome fold derives once per job as ci_wall_s. This is
    // the check-phase latency the end-to-end figures cannot
    // isolate: queue-wait measures the admission wait before the
    // run, wall-time-per-merge the job's own run, publish-wait the
    // finish→publish station wait, and merge-latency's ttm_s
    // carries the CI wall inside the whole submit-to-merge figure
    // — while here the PR's own check runtime is measured directly,
    // the same ci_wall_s tune.ts's cohort reports and
    // weight-proposals' ci_wall_s tally already publish as advisory
    // context; nothing routed on it. The wall is recorded on the
    // job's standing pull request when its check boundaries
    // resolve, regardless of merge outcome — a PR whose checks ran
    // long and then failed still burned the wall the merge verdict
    // cannot see — so every member outcome carrying a recorded
    // ci_wall_s counts, held merges, resolved failures and
    // in-flight claims alike; a job that never reached a recorded
    // boundary pair contributes nothing, never a guessed zero.
    // Mean CI wall is correlational cohort evidence, never a
    // causal claim — it reflects the PR's check cost (diff size,
    // test selection, required-check count) and repo CI health as
    // much as lane choice, a repo-wide CI slowdown or runner-queue
    // surge hits every lane alike, and ambiguous repeated boundary
    // pairs the fold honestly drops shrink the denominator rather
    // than guess. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carried a recorded
    // ci_wall_s; lanes below that bar stay unranked — unknown CI
    // latency is never scored as a fast lane. The lowest recorded
    // mean wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded
    // mean CI wall. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.ci_wall_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_ci_wall_evidence'], lane_stats: laneStats };
    }
    let bestMean = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.ci_wall_s_mean!;
      if (v < bestMean) { bestMean = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestMean) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['ci_wall_preference', 'no_escalation']
        : winners.length > 1 ? ['top_ci_wall_tie'] : ['live_ci_wall_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === BATCH_RETRY_RATE_SHADOW_POLICY) {
    // batch-retry-rate ranks the same eligible candidates by the
    // recorded batch-member requeue share over each lane's cohort
    // outcomes in this (repo, work_class) — the batcher.RETRY words
    // (failed/deferred/unreported) over every outcome carrying a
    // recorded task_outcome word, the jobs-ledger task_outcome
    // event row's outcome field in dispatchd's closed
    // batcher.OUTCOMES vocabulary the outcome fold validates once
    // per job. This is the batched-work non-delivery signal every
    // merge-conditioned and run-conditioned policy structurally
    // cannot see: a member session that reported done whose publish
    // later failed reads a clean outcome everywhere else, while its
    // batch siblings that reported failed, deferred or unreported
    // burned a full session each and returned to the queue — the
    // same words batch-area-outcomes and batch-cohort-backlog
    // already fold as advisory context; nothing routed on them per
    // lane until now. Only batch members carry task_outcome — solo
    // jobs record no word and contribute nothing, so the rate is
    // honestly absent on lanes whose retained cohort ran no
    // evidenced batch members. Retry rate is correlational cohort
    // evidence, never a causal claim — it reflects per-lane model,
    // prompt and batch-composition differences as much as lane
    // choice, a repo-wide batch stall or dispatch outage hits
    // every lane alike, and members whose evidence aged out of the
    // retained tail shrink the denominator rather than guess. A
    // lane is evidenced only when at least minSupport of its cohort
    // outcomes carried a recorded task_outcome word; lanes below
    // that bar stay unranked — unknown session outcomes are never
    // scored as delivered or retried. The lowest recorded rate
    // wins, live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded requeues.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.batch_retry_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_batch_retry_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.batch_retry_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['batch_retry_preference', 'no_escalation']
        : winners.length > 1 ? ['top_batch_retry_tie'] : ['live_batch_retry_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === NOOP_RATE_SHADOW_POLICY) {
    // noop-rate ranks the same eligible candidates by the recorded
    // terminal no-op share over each lane's cohort outcomes in this
    // (repo, work_class) — the standing DONE-NOOP verdicts
    // (already-merged, target_pr resolved, recut-already-merged,
    // precheck retirement) the outcome fold keeps as `noop` over
    // every outcome carrying a recorded verdict, true or false. This
    // is the already-resolved-work signal every merge-conditioned
    // and finish-conditioned policy structurally cannot see: a job
    // whose target was already done resolves DONE-NOOP without
    // publishable work — the fleet burned a slot on a redundant job
    // — while its merge verdict reads the same held-or-failed share
    // a productive finish does, and empty-finish-rate only sees the
    // finishes that produced no diff at all. Only verdict-carrying
    // outcomes count — a job still in flight before its first
    // finish, a pre-field row, or evidence that aged out of the
    // retained tail contributes nothing, so the rate is honestly
    // absent on lanes whose retained cohort recorded no standing
    // verdict. The no-op share is correlational cohort evidence,
    // never a causal claim — it reflects per-lane task-assignment
    // and queue-freshness differences as much as lane choice, a
    // repo-wide stale-queue episode or restock retirement wave hits
    // every lane alike, and verdicts whose evidence aged out shrink
    // the denominator rather than guess. A lane is evidenced only
    // when at least minSupport of its cohort outcomes carried a
    // recorded verdict; lanes below that bar stay unranked — unknown
    // no-op behavior is never scored as productive or redundant.
    // The lowest recorded rate wins, live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut the
    // live lane's recorded no-op share. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.noop_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_noop_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.noop_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['noop_preference', 'no_escalation']
        : winners.length > 1 ? ['top_noop_tie'] : ['live_noop_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === COST_PER_MERGE_SHADOW_POLICY) {
    // cost-per-merge ranks the same eligible candidates by the mean
    // recorded cost_usd over each lane's held merges in this (repo,
    // work_class) cohort — the billed USD spend per delivered merge,
    // the same figure tune.ts's cohort publishes as
    // cost_per_merged_usd and the fleet's cost_per_merged_pr metric
    // headlines. This is the money-cost objective tokens-per-merge
    // and pool-pct-per-merge cannot answer: tokens and percentage
    // points are different units that never sum or average with USD,
    // and acus covers only the Devin lane's ACU spend — cost_usd is
    // the one recorded billed figure metered lanes and explicit
    // cost rows both populate, joined from api-spend.jsonl where the
    // finish rows carry none. Held-merge conditioning keeps failed
    // and unresolved work's spend out of the mean, and the figure
    // honestly stays absent where no source reported a cost —
    // subscription lanes record no cost_usd and a metered job whose
    // api-spend rows never named it contributes nothing, never a
    // guessed zero: unknown cost is never scored as cheap or
    // expensive, and a lane is never compared across units. A lane
    // is evidenced only when at least minSupport of its held merges
    // recorded cost_usd; lanes below that bar stay unranked. The
    // lowest recorded mean wins, live keeps ties, and a disagreement
    // means an evidenced lane strictly undercut the live lane's
    // recorded merge cost. 'supported' requires at least one
    // eligible lane carrying the evidence — anything less is the
    // same honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.cost_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_cost_evidence'], lane_stats: laneStats };
    }
    let bestCost = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.cost_per_merged!;
      if (v < bestCost) { bestCost = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestCost) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['cost_per_merged_preference', 'no_escalation']
        : winners.length > 1 ? ['top_cost_tie'] : ['live_cost_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MODELED_COST_PER_MERGE_SHADOW_POLICY) {
    // modeled-cost-per-merge ranks the same eligible candidates by
    // the mean recorded modeled_cost_usd over each lane's held
    // merges in this (repo, work_class) cohort — the modeled USD
    // spend per delivered merge, the figure the job-cost-model
    // ledger sums per job from the finish rows' recorded token
    // usage at the model's list price or plan-window share. This
    // is the modeled-cost objective cost-per-merge cannot answer
    // for subscription lanes: cost_usd is the billed figure metered
    // lanes and explicit cost rows populate while subscription
    // finish rows carry no billed cost — acus covers only the
    // Devin lane's ACU spend, and pool_pct_used is a percentage
    // point of plan allowance, a different unit that never sums
    // or averages with USD. modeled_cost_usd is the ops-side cost
    // projection's own estimate for exactly those lanes — a
    // modeled estimate, never a billed figure, and a different
    // unit than cost_usd that never compares across it: the two
    // policies rank disjoint evidence populations, and this one
    // never reads the metered lane's real-spend rows (the ledger
    // contributes nothing for them by contract). Held-merge
    // conditioning keeps failed and unresolved work's modeled
    // spend out of the mean, and the figure honestly stays absent
    // where no modeled value was recorded — an unpriced model,
    // missing usage, or a pre-field row contributes nothing,
    // never a guessed zero: unknown cost is never scored as cheap
    // or expensive, and a lane is never compared across units. A
    // lane is evidenced only when at least minSupport of its held
    // merges recorded modeled_cost_usd; lanes below that bar stay
    // unranked. The lowest recorded mean wins, live keeps ties,
    // and a disagreement means an evidenced lane strictly undercut
    // the live lane's recorded modeled merge cost. 'supported'
    // requires at least one eligible lane carrying the evidence —
    // anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.modeled_cost_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_modeled_cost_evidence'], lane_stats: laneStats };
    }
    let bestModeledCost = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.modeled_cost_per_merged!;
      if (v < bestModeledCost) { bestModeledCost = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestModeledCost) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['modeled_cost_per_merged_preference', 'no_escalation']
        : winners.length > 1 ? ['top_modeled_cost_tie'] : ['live_modeled_cost_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === CACHE_WRITE_SHARE_SHADOW_POLICY) {
    // cache-write-share ranks the same eligible candidates by the
    // mean recorded tokens_cache_write / tokens_total over each
    // lane's mix-known cohort outcomes in this (repo, work_class)
    // — the per-outcome cache-write share the token-mix outcome
    // fold's cache_write_share_mean already reports per lane cell
    // and tune.ts's cohort publishes as
    // usage.token_cache_write_share_mean, re-scoped here to the
    // request's cohort. This is the premium-churn composition
    // signal the volume and read-side figures cannot isolate:
    // tokens-per-merge counts total tokens, cost-per-merge reads
    // only the lanes whose held merges recorded cost_usd, and a
    // cache-read-share tally would score the cheap side — while
    // cache-write tokens carry the write premium, the most
    // expensive token category on the metered lanes, so the share
    // measures how much of a lane's recorded spend churns context
    // writes rather than reusing reads. The tally runs over every
    // member outcome like the sibling evidence fields, gated by
    // the producer's own mix-validity rule (complete
    // non-negative breakdown against a positive tokens_total with
    // cache_read + cache_write <= tokens_in): the mix is recorded
    // when the job's finish row carried the usage breakdown,
    // before its merge resolution, so a finished-then-failed job
    // still counts. Cache-write share is correlational cohort
    // evidence, never a causal claim — it reflects prompt-prefix
    // reuse and lane cache behavior as much as lane choice, and a
    // lane can post a high read share and a high write share
    // alike. A lane is evidenced only when at least minSupport of
    // its cohort outcomes carry a complete recorded breakdown;
    // lanes below that bar stay unranked — unknown mix is never
    // scored as cache-heavy or cache-light. The lowest recorded
    // mean wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded
    // cache-write share. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is
    // the same honest absence the sibling policies return, never
    // a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.cache_write_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_cache_write_evidence'], lane_stats: laneStats };
    }
    let bestShare = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.cache_write_share_mean!;
      if (v < bestShare) { bestShare = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestShare) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['cache_write_share_preference', 'no_escalation']
        : winners.length > 1 ? ['top_cache_write_tie'] : ['live_cache_write_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === RECOVERY_RESPAWN_RATE_SHADOW_POLICY) {
    // recovery-respawn-rate ranks the same eligible candidates by
    // the recorded claude recovery-respawn rate over each lane's
    // finish-evidenced cohort outcomes in this (repo, work_class)
    // — spawned_recovery===true over the outcomes whose retained
    // window recorded a finish verdict (exit_code or empty) or the
    // claude_recovery spawn receipt itself, the same outcome fold
    // every sibling policy reads, re-scoped here to the request's
    // cohort. This is the attempt-churn signal the merge-conditioned
    // and exit-conditioned policies cannot isolate: a job whose
    // claude attempts produced the measured exit-1/empty pattern
    // twice earns the dispatcher's -CR1 respawn — recorded on the
    // outcome as spawned_recovery — and a lane whose cohort keeps
    // triggering that machinery is burning attempts on finishes
    // that produced nothing, churn the merge verdict, the single
    // standing exit_code and the empty rate each read only their
    // own slice of. The tally runs over every finish-evidenced
    // member outcome like the sibling evidence fields — held
    // merges, resolved failures and in-flight claims alike —
    // because the respawn receipt is spawn-time evidence recorded
    // on the job regardless of its merge resolution. A lane is
    // evidenced only when at least minSupport of its cohort
    // outcomes carry finish evidence; lanes below that bar stay
    // unranked — unknown churn is never scored as clean or
    // churned. The respawn rate is correlational cohort evidence,
    // never a causal claim — it reflects the lane's claude
    // attempt quality, prompt and task-mix differences as much as
    // lane choice, and a repo-wide prompt-shape change that empties
    // every lane's finishes hits them alike. The lowest recorded
    // rate wins, live keeps ties, and a disagreement means an
    // evidenced lane strictly undercut the live lane's recorded
    // respawn share. 'supported' requires at least one eligible
    // lane reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a guessed
    // pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.respawn_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_respawn_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.respawn_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['respawn_rate_preference', 'no_escalation']
        : winners.length > 1 ? ['top_respawn_tie'] : ['live_respawn_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === LAUNCH_FOOTPRINT_SHADOW_POLICY) {
    // launch-footprint ranks the same eligible candidates by the
    // recorded first-minute launch footprint over each lane's
    // probe-evidenced cohort outcomes in this (repo, work_class)
    // — the mean launch_peak_processes over the outcomes whose
    // standing launch-cost row recorded the figure, the same
    // outcome fold every sibling policy reads, re-scoped here to
    // the request's cohort. This is the launch-weight signal the
    // merge-, cost- and churn-conditioned policies cannot
    // isolate: the fleet.launch-cost.v1 probe is the only
    // per-attempt resource-cost evidence subscription lanes
    // record (their finish rows carry no cost_usd), and a lane
    // whose launches spawn heavy first-minute process trees —
    // agent harness, MCP servers, watchers, build steps — burns
    // shared-host resources the merge verdict, the billed
    // cost_usd and the launch-attempt tallies each read only
    // their own slice of. The tally runs over every
    // probe-evidenced member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight
    // claims alike — because the probe is launch-time evidence
    // recorded on the job before its merge resolution; an
    // outcome whose retained window resolved no probe row —
    // never launched, an `unknown` probe whose metrics are null
    // by contract, or a ledger read that was not 'read' —
    // contributes nothing, never a guessed footprint. A lane is
    // evidenced only when at least minSupport of its cohort
    // outcomes carry probe evidence; lanes below that bar stay
    // unranked — unknown footprint is never scored as light or
    // heavy. The mean is correlational cohort evidence, never a
    // causal claim — it reflects the lane's launch shape, prompt
    // and task-mix differences as much as lane choice, and a
    // repo-wide prompt-shape change that fattens every lane's
    // launches hits them alike. The lowest recorded mean wins,
    // live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded launch
    // footprint. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_proc_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_proc_evidence'], lane_stats: laneStats };
    }
    let bestMean = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_proc_mean!;
      if (v < bestMean) { bestMean = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestMean) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['launch_proc_preference', 'no_escalation']
        : winners.length > 1 ? ['top_launch_proc_tie'] : ['live_launch_proc_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === CPU_FOOTPRINT_SHADOW_POLICY) {
    // cpu-footprint ranks the same eligible candidates by the
    // recorded first-minute launch CPU footprint over each lane's
    // probe-evidenced cohort outcomes in this (repo, work_class)
    // — the mean launch_mean_cpu_pct over the outcomes whose
    // standing launch-cost row recorded the figure, the same
    // outcome fold every sibling policy reads, re-scoped here to
    // the request's cohort. This is the compute-burn signal the
    // merge-, cost-, churn- and process-footprint-conditioned
    // policies cannot isolate: the fleet.launch-cost.v1 probe is
    // the only per-attempt resource-cost evidence subscription
    // lanes record (their finish rows carry no cost_usd), and a
    // lane whose launches sustain heavy first-minute CPU — agent
    // harness compute, MCP servers, watchers, build steps — burns
    // shared-host cycles the process count, the merge verdict, the
    // billed cost_usd and the launch-attempt tallies each read
    // only their own slice of. The tally runs over every
    // probe-evidenced member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight
    // claims alike — because the probe is launch-time evidence
    // recorded on the job before its merge resolution; an
    // outcome whose retained window resolved no probe row —
    // never launched, an `unknown` probe whose metrics are null
    // by contract, or a ledger read that was not 'read' —
    // contributes nothing, never a guessed footprint. A lane is
    // evidenced only when at least minSupport of its cohort
    // outcomes carry probe evidence; lanes below that bar stay
    // unranked — unknown footprint is never scored as light or
    // heavy. The ranking reads the sustained first-minute mean,
    // not the single-sample launch_peak_cpu_pct maximum: a
    // sustained burn is the stabler cohort signal and the more
    // faithful footprint of how much CPU the launch actually
    // consumes. The mean is correlational cohort evidence, never
    // a causal claim — it reflects the lane's launch shape,
    // prompt and task-mix differences as much as lane choice, and
    // a repo-wide prompt-shape change that fattens every lane's
    // launches hits them alike. The lowest recorded mean wins,
    // live keeps ties, and a disagreement means an evidenced
    // lane strictly undercut the live lane's recorded launch CPU
    // footprint. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_cpu_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_cpu_footprint_evidence'], lane_stats: laneStats };
    }
    let bestMean = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_cpu_mean!;
      if (v < bestMean) { bestMean = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestMean) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['cpu_footprint_preference', 'no_escalation']
        : winners.length > 1 ? ['top_cpu_footprint_tie'] : ['live_cpu_footprint_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MEMORY_HEADROOM_SHADOW_POLICY) {
    // memory-headroom ranks the same eligible candidates by the
    // recorded launch-time host memory headroom over each lane's
    // launch-evidenced cohort outcomes in this (repo, work_class)
    // — the mean launch_mem_free_pct over the outcomes whose
    // standing launch row recorded the figure, the same outcome
    // fold every sibling policy reads, re-scoped here to the
    // request's cohort. This is the dispatch-environment signal
    // the merge-, cost-, churn- and footprint-conditioned policies
    // cannot isolate: dispatchd's mem() stamps the host's
    // memory_pressure free percentage on every `launch` receipt
    // the tick's claim loop writes, and a job launched while the
    // host was memory-pressured is a different bet than the same
    // job launched into headroom — until now that difference
    // stopped at the ledger row (the launch-pressure backlog reads
    // it as a global pressured-vs-unpressured cohort contrast,
    // never a per-lane route pick). The tally runs over every
    // launch-evidenced member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight
    // claims alike — because the posture is dispatch-time
    // evidence recorded on the job before its merge resolution;
    // an outcome whose retained window resolved no launch row —
    // never launched, a launch whose own readings came back
    // unmeasured, or a dialect whose launch rows carry no host
    // readings (the node session pool's `launch` events, remote
    // executors) — contributes nothing, never a guessed
    // headroom. A lane is evidenced only when at least minSupport
    // of its cohort outcomes carry a recorded figure; lanes below
    // that bar stay unranked — unknown headroom is never scored as
    // roomy or pressured. The mean is correlational cohort
    // evidence, never a causal claim — it describes the
    // dispatching host's posture at the tick each lane's last
    // recorded launch ran, so it reflects the lane's launch
    // timing as much as lane choice, and lanes whose work
    // executes off the dispatching host keep null or record a
    // posture that does not describe their executor; lanes that
    // shared a tick's reading tie honestly. The highest recorded
    // mean wins — more headroom is the healthier recorded
    // launch environment, the same direction the fleet's
    // MEMORY_GUARD/memoryAllowsRaise lines treat as the adverse
    // leg's opposite — live keeps ties, and a disagreement means
    // an evidenced lane strictly recorded more launch-time memory
    // headroom than the live lane's. 'supported' requires at
    // least one eligible lane reaching the evidence bar —
    // anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_mem_free_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_memory_headroom_evidence'], lane_stats: laneStats };
    }
    let bestMean = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_mem_free_mean!;
      if (v > bestMean) { bestMean = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestMean) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['memory_headroom_preference', 'no_escalation']
        : winners.length > 1 ? ['top_memory_headroom_tie'] : ['live_memory_headroom_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === PASSK_SHADOW_POLICY) {
    // passk ranks the same eligible candidates by the mean recorded
    // eval pass^k score over each lane's score-evidenced cohort
    // outcomes in this (repo, work_class) — the mean standing
    // `passk` over the outcomes whose (lane, model) pair resolved
    // an unambiguous eval.lane-scores.v1 row, the same outcome fold
    // every sibling policy reads, re-scoped here to the request's
    // cohort. This is the one policy whose evidence is not realized
    // by this fleet's own jobs: passPowK is the score `phm eval
    // passk` publishes — (passes/trials)^k over the eval's task
    // trials — joined onto every outcome by readRouterOutcomes'
    // laneScoreLookup, so the tally reads the latest eval
    // projection's standing score per cohort outcome. Every other
    // policy's figure is produced by the jobs themselves (merges,
    // CI verdicts, wall time, host posture); this one asks whether
    // the pair's eval-measured capability predicts which lane the
    // cohort should prefer — the calibration the
    // passk-outcomes banding fold and the tune/weight-proposals
    // passk_known/passk_mean tallies already report, here surfaced
    // as an advisory route pick. The tally runs over every
    // score-evidenced member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight claims
    // alike — because the join is a snapshot attached before merge
    // resolution; an outcome whose pair is unlisted or ambiguous in
    // the projection, whose row recorded no score, or whose score
    // falls outside the producer's own [0, 1] range contributes
    // nothing, never a guessed score. A lane is evidenced only when
    // at least minSupport of its cohort outcomes carry a recorded
    // score; lanes below that bar stay unranked — unknown eval
    // evidence is never scored as strong or weak. The mean is
    // correlational cohort evidence, never a causal claim: it
    // describes how the lane's recorded pairs scored on the LATEST
    // eval projection, so a newer eval re-scores the whole job
    // history at once, and lanes sharing a pair's score tie
    // honestly. The highest recorded mean wins — a higher pass^k
    // is the stronger eval-measured capability, the same direction
    // the eval report's own lane ordering treats as better — live
    // keeps ties, and a disagreement means an evidenced lane
    // strictly recorded a higher mean eval score than the live
    // lane's. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.passk_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_passk_evidence'], lane_stats: laneStats };
    }
    let bestMean = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.passk_mean!;
      if (v > bestMean) { bestMean = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestMean) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['passk_preference', 'no_escalation']
        : winners.length > 1 ? ['top_passk_tie'] : ['live_passk_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === NODE_FAILURE_RATE_SHADOW_POLICY) {
    // node-failure-rate ranks the same eligible candidates by the
    // recorded node-runner failure share over each lane's
    // node-evidenced cohort outcomes in this (repo, work_class) —
    // node_outcome==='failed' over the outcomes whose standing
    // phm-node-runner.v1 finish row recorded a verdict, the same
    // outcome fold every sibling policy reads, re-scoped here to
    // the request's cohort. This is the node-execution failure axis
    // merge rate, launch churn, exit health, CI cleanliness and the
    // empty family structurally cannot see: a job offloaded to the
    // node pool whose pack errored or could not stage its result
    // reads a clean outcome everywhere else — the merge verdict
    // resolves on the job's own path, launch receipts predate the
    // offload, and the exit/CI/empty verdicts describe the owning
    // session's run — while this rate counts the execution verdict
    // the runner recorded. The tally runs over every node-evidenced
    // member outcome like the sibling evidence fields — held merges,
    // resolved failures and in-flight claims alike — because the
    // verdict is attempt evidence recorded on the job before its
    // merge resolution; a job whose node attempt failed and whose
    // retry merged still burned the recorded failure the merge
    // verdict cannot see. Only 'failed' marks the failure share —
    // 'fenced' (the claim's lease was lost mid-run, orchestration
    // churn that produced no verdict on the work's quality) and
    // 'succeeded' stay in the denominator as non-failure evidence —
    // and an outcome whose retained window resolved no runner finish
    // contributes nothing: unknown node execution is never scored as
    // clean or failed. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry a recorded verdict;
    // lanes below that bar stay unranked — unknown node behavior is
    // never scored as reliable or flaky. The share is correlational
    // cohort evidence, never a causal claim — node-attempted work
    // can fail on shared pool infrastructure, pack defects and
    // capacity fences that hit every lane alike, so the figure
    // describes how this lane's recorded node-offloaded cohort
    // fared, not what lane choice caused. The lowest recorded share
    // wins — a lane whose node executions keep erroring burns
    // offloaded work the merge path never sees — live keeps ties,
    // and a disagreement means an evidenced lane strictly recorded a
    // lower node-failure share than the live lane's. 'supported'
    // requires at least one eligible lane reaching the evidence bar
    // — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.node_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_node_failure_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.node_failure_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['node_failure_preference', 'no_escalation']
        : winners.length > 1 ? ['top_node_failure_tie'] : ['live_node_failure_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === SESSION_POOL_LEASE_RATE_SHADOW_POLICY) {
    // session-pool-lease-rate ranks the same eligible candidates by
    // the recorded session-pool lease-expiry share over each lane's
    // pool-evidenced cohort outcomes in this (repo, work_class) —
    // session_pool_outcome==='lease-expiry' over the outcomes whose
    // standing fleet.session-pool.v1 finish row recorded a verdict,
    // the same outcome fold every sibling policy reads, re-scoped
    // here to the request's cohort. This is the session-pool
    // reliability axis merge rate, launch churn, node-runner verdict,
    // exit health, CI cleanliness and the empty family structurally
    // cannot see: a job offloaded to the session pool whose lease
    // lapsed before finishing reads a clean or unresolved outcome
    // everywhere else — the merge resolution describes whatever path
    // eventually carried the work, launch receipts predate the
    // offload, and the node-runner verdict describes the node pool's
    // own execution, not the session pool's — while this rate counts
    // the finish verdict the pool session recorded. The tally runs
    // over every pool-evidenced member outcome like the sibling
    // evidence fields — held merges, resolved failures and in-flight
    // claims alike — because the verdict is attempt evidence recorded
    // on the job before its merge resolution; a job whose session
    // expired and whose retry merged still burned the recorded lease
    // the merge verdict cannot see. Only 'lease-expiry' marks the
    // failure share — 'completed' stays in the denominator as
    // non-failure evidence — and an outcome whose retained window
    // resolved no pool finish contributes nothing: unknown session-pool
    // behavior is never scored as reliable or leaky. A lane is
    // evidenced only when at least minSupport of its cohort outcomes
    // carry a recorded verdict; lanes below that bar stay unranked —
    // unknown session-pool behavior is never scored as reliable or
    // leaky. The share is correlational cohort evidence, never a
    // causal claim — pooled sessions can expire on shared pool churn
    // that hits every lane alike, so the figure describes how this
    // lane's recorded session-pooled cohort fared, not what lane
    // choice caused. The lowest recorded share wins — a lane whose
    // pooled sessions keep expiring burns offloaded work the merge
    // path never sees — live keeps ties, and a disagreement means an
    // evidenced lane strictly recorded a lower lease-expiry share than
    // the live lane's. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.session_pool_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_session_pool_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.session_pool_lease_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['session_pool_lease_preference', 'no_escalation']
        : winners.length > 1 ? ['top_session_pool_lease_tie'] : ['live_session_pool_lease_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === QUOTA_WALL_RATE_SHADOW_POLICY) {
    // quota-wall-rate ranks the same eligible candidates by the
    // recorded quota-wall share over each lane's run-evidenced
    // cohort outcomes in this (repo, work_class) —
    // pool_kind ∈ {credits_exhausted, usage_limit} over the outcomes
    // whose retained window records the job ran (claimed, a
    // surviving provider-wall hold receipt or a pool receipt
    // itself), the same coverage pool-throttle-rate divides by.
    // This is the quota-vs-transient split pool-throttle-rate
    // structurally cannot make: that policy counts every detected
    // throttle alike, so a lane whose runs keep hitting billing or
    // usage-allowance walls reads the same rate as a lane whose
    // throttles are all transient capacity (model_capacity,
    // rate_limit) that clears on retry or capacity release. The
    // quota classes are the ones that persist until the plan's
    // allowance resets or is topped up — the heaviest provider
    // pressure the scan records (credits_exhausted lands the
    // dispatcher's LANE_HOLD, usage_limit halves its target).
    // The
    // tally runs over every run-evidenced member outcome like the
    // sibling evidence fields — held merges, resolved failures and
    // in-flight claims alike — because the receipt is attempt
    // evidence recorded on the job before its merge resolution; a
    // quota-walled run that recovered and merged still burned the
    // allowance window the merge verdict cannot see. An outcome
    // whose retained window records no run evidence contributes
    // nothing: unknown throttle behavior is never scored as clean
    // or walled. A lane is evidenced only when at least minSupport
    // of its cohort outcomes carry recorded run evidence — the same
    // bar pool-throttle-rate applies, since the two rates share the
    // denominator; lanes below that bar stay unranked. The share is
    // correlational cohort evidence, never a causal claim — quota
    // walls reflect the seat's plan and a fleet-wide allowance
    // squeeze hits every lane alike. The lowest recorded share
    // wins — a lane whose runs keep hitting allowance walls is the
    // worse bet even when its total throttle rate looks ordinary —
    // live keeps ties, and a disagreement means an evidenced lane
    // strictly recorded a lower quota-wall share than the live
    // lane's. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same honest
    // absence the sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.pool_throttle_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_quota_wall_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.quota_wall_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['quota_wall_preference', 'no_escalation']
        : winners.length > 1 ? ['top_quota_wall_tie'] : ['live_quota_wall_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REVIEW_DEFECT_RATE_SHADOW_POLICY) {
    // review-defect-rate ranks the same eligible candidates by the
    // recorded defect-citing reject share over each lane's judged,
    // reason-evidenced cohort outcomes in this (repo, work_class) —
    // rejects whose standing review cited at least one substantive
    // defect code (REVIEW_DEFECT_REASONS) over the approves plus the
    // rejects whose reason list was recorded. This is the severity
    // split review-acceptance structurally cannot make: that policy
    // counts every reject alike, so a lane whose rejects all ask for
    // more coverage or tighter scope reads the same as a lane whose
    // rejects keep finding broken logic or weakened security. The
    // tally runs over every member outcome under the same
    // approve/reject coverage review_known applies — held merges,
    // resolved failures and in-flight claims alike — because the
    // verdict judges the PR's quality independent of its merge
    // resolution; a reject whose review recorded no usable reason
    // list has unknown defect severity and contributes nothing, never
    // a guessed clean finding, exactly as an unjudged outcome
    // contributes nothing. The share is correlational cohort
    // evidence, never a causal claim — it reflects per-lane model,
    // prompt and task-mix differences as much as lane choice. The
    // lowest recorded share wins — a lane whose judged work keeps
    // drawing defect-citing rejects is the worse bet even when its
    // overall accept rate looks ordinary — live keeps ties, and a
    // disagreement means an evidenced lane strictly recorded a lower
    // defect share than the live lane's. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.review_defect_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_defect_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.review_defect_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['review_defect_preference', 'no_escalation']
        : winners.length > 1 ? ['top_review_defect_tie'] : ['live_review_defect_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === SKIP_DECLINE_RATE_SHADOW_POLICY) {
    // skip-decline-rate ranks the same eligible candidates by the
    // recorded standing-decline share over each lane's
    // decline-evidenced cohort outcomes in this (repo, work_class) —
    // skipped===true over the outcomes whose retained window recorded
    // a skip-gate decline verdict (skipped non-null: the standing
    // decline itself or a recorded decline a later dispatch
    // superseded). This is the launch-churn signal the merge,
    // finish, exit and wait tallies structurally cannot see: a job
    // the empty gate or precheck declined and nothing ever
    // dispatched again never ran — it resolves no merge verdict and
    // no finish row, so every delivery-conditioned policy reads it
    // as absence rather than waste — while a superseded decline
    // (skipped===false) did launch and reads like any other run.
    // skip-decline-outcomes.ts already folds the same standing
    // verdicts per reason over the retained window for `phm router
    // outcomes`, and the empty-gate backlog turns recurring declines
    // into queue items over the raw receipts; nothing routes on
    // them per lane. The share is correlational cohort evidence,
    // never a causal claim — it reflects per-lane task mix (which
    // cohorts draw already-done or repeat work the gate proves
    // empty) as much as lane choice, and a fleet-wide stale-queue
    // episode hits every lane alike. A lane is evidenced only when
    // at least minSupport of its cohort outcomes carry a recorded
    // decline verdict; lanes below that bar stay unranked — unknown
    // decline behavior is never scored as clean or declining. The
    // lowest recorded share wins — a lane whose declines keep
    // standing starves more of its routed work than one whose
    // declines resolve into launches — live keeps ties, and a
    // disagreement means an evidenced lane strictly undercut the
    // live lane's recorded standing-decline share. 'supported'
    // requires at least one eligible lane reaching the evidence
    // bar — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.skip_decline_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_skip_decline_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.skip_decline_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['skip_decline_preference', 'no_escalation']
        : winners.length > 1 ? ['top_skip_decline_tie'] : ['live_skip_decline_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === DEFER_RATE_SHADOW_POLICY) {
    // defer-rate ranks the same eligible candidates by the recorded
    // standing keep-queued share over each lane's defer-evidenced
    // cohort outcomes in this (repo, work_class) — deferred===true
    // over the outcomes whose retained window recorded a keep-queued
    // launch verdict (deferred non-null: the standing hold itself —
    // dispatchd's dispatch_deferred duplicate-request/active-attempt,
    // recut_admission defer or precheck_parked bounded-retry park —
    // or a recorded hold a later dispatch, decline or terminal no-op
    // superseded to false). This is the launch-churn signal the
    // merge, finish, exit and wait tallies structurally cannot see:
    // a job the fleet's defer paths held queued and nothing ever
    // dispatched again never ran — it resolves no merge verdict and
    // no finish row, so every delivery-conditioned policy reads it
    // as absence rather than waste — while a superseded hold
    // (deferred===false) did reach a newer recorded decision and
    // reads like any other run. defer-outcomes.ts already folds the
    // same standing verdicts per recorded reason over the retained
    // window for `phm router outcomes`, and the precheck-park and
    // ready-skip backlogs turn recurring holds into queue items
    // over the raw receipts; nothing routes on them per lane. The
    // share is correlational cohort evidence, never a causal claim
    // — it reflects per-lane task mix (which cohorts draw duplicate,
    // in-flight-recut or precheck-unready work the holds keep
    // queued) as much as lane choice, and a fleet-wide
    // stale-queue or dedupe episode hits every lane alike. A lane
    // is evidenced only when at least minSupport of its cohort
    // outcomes carry a recorded keep-queued verdict; lanes below
    // that bar stay unranked — unknown defer behavior is never
    // scored as clean or held. The lowest recorded share wins — a
    // lane whose holds keep standing starves more of its routed
    // work than one whose holds resolve into launches — live keeps
    // ties, and a disagreement means an evidenced lane strictly
    // undercut the live lane's recorded standing-hold share.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.defer_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_defer_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.defer_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['defer_preference', 'no_escalation']
        : winners.length > 1 ? ['top_defer_tie'] : ['live_defer_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === PREFERRED_LANE_KEEP_RATE_SHADOW_POLICY) {
    // preferred-lane-keep-rate ranks the same eligible candidates by
    // the recorded hint-keep share over each lane's
    // preferred-evidenced cohort outcomes in this (repo,
    // work_class) — chosen_lane === preferred_lane over the
    // outcomes whose newest work-market route_decision recorded the
    // lane as the job's declared preferred_lane, jobs that never
    // launched included. This is the market hint-fidelity surface
    // every realized-outcome policy structurally cannot see: a lane
    // whose declared hints the market keeps routing around — the
    // preferred_lane_fallback/resource_fit/unknown_preference
    // override reasons and the saturated/quota/hysteresis walls
    // behind them — reads a low keep rate while its realized record
    // only shows the work that landed, and work that never
    // dispatched at all carries no realized outcome for any sibling
    // tally to count. The tally is decision-side evidence keyed on
    // the lane id the market named as preferred — the sibling
    // market-refusal-rate policy measures the refused lane's
    // could-not-take codes over market-evaluated outcomes; this
    // measures whether the market honored the declared hint at all,
    // a different recorded surface of the same route_decision rows.
    // The share is correlational cohort evidence, never a causal
    // claim — it reflects live market state and per-lane capacity
    // at decision time as much as lane fitness. A lane is evidenced
    // only when at least minSupport of its cohort outcomes carry a
    // recorded preferred_lane naming it; lanes below that bar stay
    // unranked — unknown hint fidelity is never scored as kept or
    // overridden. The highest recorded share wins — a lane the
    // market keeps honoring hints for is the better bet for hinted
    // work than one whose preferences it keeps routing around —
    // live keeps ties, and a disagreement means an evidenced lane
    // strictly recorded a higher keep share than the live lane's.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.preferred_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_preferred_keep_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.preferred_keep_rate!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['preferred_lane_keep_preference', 'no_escalation']
        : winners.length > 1 ? ['top_preferred_keep_tie'] : ['live_preferred_keep_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === USAGE_COVERAGE_SHADOW_POLICY) {
    // usage-coverage ranks the same eligible candidates by the
    // recorded token-capture share over each lane's usage-evidenced
    // cohort outcomes in this (repo, work_class) — a standing
    // measured tokens_total over the outcomes whose retained window
    // recorded any trace of the finish row's usage block
    // (usage_source, usage_missing or the total itself). This is the
    // per-lane usage-evidence completeness the cost and token
    // policies structurally cannot see: tokens-per-merge,
    // cost-per-merge and modeled-cost-per-merge each average over
    // their own *_known subsets, so a lane whose finishes
    // systematically leave the token total unknowable posts the
    // same clean mean over a much thinner evidence base while a
    // fully measured lane posts it over every outcome — the mean
    // alone cannot tell measured-cheap from mostly-unmeasured, and
    // nothing else in the shadow eval distinguishes a lane whose
    // economics are measurable from one whose usage capture is
    // broken. usage-provenance-outcomes.ts already folds the same
    // standing labels per (kind, label) over the retained window
    // for `phm router outcomes`, and the usage-gaps report block
    // plus usage-gap-backlog turn recurring capture holes into
    // queue items fleet-wide; nothing ranks lanes on capture
    // completeness. The share is correlational cohort evidence,
    // never a causal claim — it reflects the lane's finish-dialect
    // usage coverage (which measurement path its jobs' finish rows
    // reach: devin-sessions-db, claude-result-json, tokens-line)
    // as much as lane choice, and a fleet-wide ledger or
    // dispatcher change that drops usage labels hits every lane
    // alike. A lane is evidenced only when at least minSupport of
    // its cohort outcomes carry a recorded usage trace; lanes below
    // that bar stay unranked — unknown capture completeness is
    // never scored as measured or gapped. The highest recorded
    // share wins — a lane whose usage the fleet actually measures
    // gives the cost policies real evidence to rank on — live
    // keeps ties, and a disagreement means an evidenced lane
    // strictly recorded a higher capture share than the live
    // lane's. 'supported' requires at least one eligible lane
    // reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a guessed
    // pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.usage_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_usage_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.usage_coverage!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['usage_coverage_preference', 'no_escalation']
        : winners.length > 1 ? ['top_usage_coverage_tie'] : ['live_usage_coverage_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === ALREADY_DONE_RATE_SHADOW_POLICY) {
    // already-done-rate ranks the same eligible candidates by the
    // recorded already-on-master share over each lane's
    // dupcheck-evidenced cohort outcomes in this (repo, work_class) —
    // a standing 'skip' gate decision or a recorded 'already_done'
    // post-hoc tag over the outcomes whose retained window carries
    // any dupcheck evidence (a decision or a tag). This is the
    // per-lane redundant-work surface every realized-outcome policy
    // structurally cannot see: a job the fleet's own already-on-master
    // check proved or confirmed redundant reads the same clean merge,
    // finish or empty tally as productive work — the merge verdict,
    // the finish row and the empty classification never record that
    // the change was already on master — while the queue-churn
    // tallies (skip-decline, defer) only see the declines that never
    // launched and cannot distinguish a declined already-done job
    // from any other empty-gate decline. dupcheck-gate.ts's own
    // precision report already splits warned_ended_already_done from
    // launched_ended_already_done fleet-wide, and the
    // router-dupcheck-outcomes fold carries the same standing
    // evidence onto every outcome record; nothing ranks lanes on it.
    // The share is correlational cohort evidence, never a causal
    // claim — it reflects per-lane task mix (which cohorts draw
    // already-on-master or repeat work the check catches) as much as
    // lane choice, and a fleet-wide stale-queue or dedupe episode
    // hits every lane alike. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry recorded dupcheck
    // evidence; lanes below that bar stay unranked — unknown
    // redundant-work behavior is never scored as clean or
    // already-done. The lowest recorded share wins — a lane whose
    // routed work keeps proving already-on-master starves more of
    // its dispatch budget on redundant changes than one whose check
    // evidence stays clean — live keeps ties, and a disagreement
    // means an evidenced lane strictly undercut the live lane's
    // recorded already-done share. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is the
    // same honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.dupcheck_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_dupcheck_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.already_done_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['already_done_preference', 'no_escalation']
        : winners.length > 1 ? ['top_already_done_tie'] : ['live_already_done_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REPEAT_TASK_RATE_SHADOW_POLICY) {
    // repeat-task-rate ranks the same eligible candidates by the
    // recorded redundant-repeat share over each lane's
    // task-identified cohort outcomes in this (repo, work_class): the
    // share of outcomes carrying a task_hash attempt identity that
    // sat inside an identity carried by two or more cohort outcomes
    // where at least one member held a merge, excluding members that
    // themselves held it. This is the per-lane duplicate-work surface
    // every realized-outcome policy structurally cannot see: a job
    // that re-ran or raced work another attempt already delivered
    // reads the same clean merge, failure or pending tally as
    // first-run work — the merge verdict records what this job
    // produced, never that the same normalized task already ran —
    // while the already-done tally only sees the runs the
    // dupcheck gate caught and the queue-churn tallies only see the
    // declines that never launched; a confirmed re-run that failed,
    // stayed in flight, or slipped the check hides inside all of
    // them. The identity join is cohort-wide so a repeat split
    // across lanes still counts, but the per-lane credit only ever
    // lands on the lane that executed the outcome — a lane is never
    // blamed for another lane's repeat. The share is correlational
    // cohort evidence, never a causal claim — it reflects per-lane
    // task mix (which cohorts draw recut, retried or racing work) as
    // much as lane choice, and a fleet-wide duplication episode hits
    // every lane alike. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry a recorded task_hash;
    // lanes below that bar stay unranked — unknown repeat behavior
    // is never scored as clean or repeat. The lowest recorded share
    // wins — a lane whose routed work keeps re-running delivered
    // tasks starves more of its dispatch budget on duplicate spend
    // than one whose identified outcomes stay first-run — live
    // keeps ties, and a disagreement means an evidenced lane
    // strictly undercut the live lane's recorded repeat share.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.repeat_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_task_identity_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.repeat_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['repeat_task_preference', 'no_escalation']
        : winners.length > 1 ? ['top_repeat_task_tie'] : ['live_repeat_task_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === FAILURE_CLASS_COVERAGE_SHADOW_POLICY) {
    // failure-class-coverage ranks the same eligible candidates by
    // the recorded failure-attribution share over each lane's
    // classifiable-failure cohort outcomes in this (repo,
    // work_class) — failure_class-carrying outcomes over the
    // outcomes whose recorded verdicts made a classification owed
    // (a finish row's empty_class resolved to the producer's
    // classified-empty `error`/`unknown` kinds, or a standing
    // launch_failed give_up whose bounded reason is the same label
    // failure_class joins). This is the per-lane failure-diagnosis
    // completeness every realized-outcome policy structurally
    // cannot see: merge rate, failure rate, exit health, launch
    // churn and the wait/cost family all score a dead job the same
    // whether the fleet recorded WHY it died or not — a lane whose
    // classifiable failures systematically arrive with no joined
    // failure_class posts the same tallies over evidence no audit
    // can decompose into provider walls, agent errors, timeouts or
    // capture gaps, while a fully attributed lane's identical
    // failure_rate is diagnosable down to the recorded cause. The
    // outcome fold already joins the label — the finish row's
    // failure_class/failure_reason/pool_error precedence and the
    // give_up reason — and tune.ts's non-held failure_classes
    // tally plus weight-proposals' unknown_failure_classes
    // diagnostic already publish the same per-cohort tallies as
    // advisory context; nothing ranks lanes on attribution
    // coverage. The share is correlational cohort evidence, never
    // a causal claim — it reflects the lane's finish/launch dialect
    // coverage (which producers stamp failure_reason, pool_error
    // and give_up reasons onto the rows the lane's jobs produce)
    // as much as lane choice, and a fleet-wide dispatcher or
    // ledger change that drops the labels hits every lane alike.
    // A lane is evidenced only when at least minSupport of its
    // cohort outcomes carry classifiable-failure evidence; lanes
    // below that bar stay unranked — unknown attribution coverage
    // is never scored as attributed or gapped. The highest recorded
    // share wins — a lane whose failures the fleet can actually
    // explain gives every sibling policy's verdicts on it an
    // actionable cause to route around — live keeps ties, and a
    // disagreement means an evidenced lane strictly recorded a
    // higher attribution share than the live lane's. 'supported'
    // requires at least one eligible lane reaching the evidence
    // bar — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.failure_class_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_failure_class_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.failure_class_coverage!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['failure_class_coverage_preference', 'no_escalation']
        : winners.length > 1 ? ['top_failure_class_coverage_tie'] : ['live_failure_class_coverage_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_CONFLICT_RATE_SHADOW_POLICY) {
    // merge-conflict-rate ranks the same eligible candidates by the
    // recorded merge-conflict share over each lane's queue-observed
    // cohort outcomes in this (repo, work_class) — outcomes whose
    // standing merge_queue record carries conflict evidence (a
    // 'conflict' member of blocked_reasons or conflicts > 0) over
    // merge_queue_known, the same coverage merge-queue-friction
    // divides by. This is the collision slice merge-queue-friction
    // structurally cannot isolate: that policy counts every recorded
    // friction kind alike — a 'conflict' blocked reason or conflict
    // event row reads the same there as a review block, a required-
    // check failure, a merge retry or a recut request — while this
    // measures only the friction where the standing PR's diff
    // collided with the default branch, the slice most attributable
    // to what the lane's work touched (diff scope, base freshness,
    // rebase behavior) rather than to queue process. The tally runs
    // over every queue-observed member outcome like the sibling
    // evidence fields — held merges, resolved failures and in-flight
    // claims alike — because the receipts are recorded on the PR
    // regardless of the job's merge resolution; a conflicted-then-
    // merged PR still burned the collision the merge verdict cannot
    // see. An outcome with no joined queue record contributes
    // nothing: unknown queue behavior is never scored as clean or
    // conflicted. A lane is evidenced only when at least minSupport
    // of its cohort outcomes carry recorded merge-queue evidence —
    // the same bar merge-queue-friction applies, since the two rates
    // share the denominator; lanes below that bar stay unranked. The
    // share is correlational cohort evidence, never a causal claim —
    // conflicts reflect master movement and diff scope as much as
    // lane choice, and a repo-wide conflict wave hits every lane
    // alike. The lowest recorded share wins — a lane whose PRs keep
    // colliding with master is the worse bet even when its total
    // friction rate looks ordinary — live keeps ties, and a
    // disagreement means an evidenced lane strictly recorded a lower
    // conflict share than the live lane's. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_conflict_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_conflict_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_conflict_preference', 'no_escalation']
        : winners.length > 1 ? ['top_merge_conflict_tie'] : ['live_merge_conflict_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === ACUS_PER_MERGE_SHADOW_POLICY) {
    // acus-per-merge ranks the same eligible candidates by the mean
    // recorded acus over each lane's held merges in this (repo,
    // work_class) cohort — the billed ACU spend per delivered merge,
    // the only cost figure subscription lanes record in a billed
    // unit: the Devin lane's sessions.db total_acu_cost per job.
    // This is the billed-unit objective the cost family cannot
    // answer for that lane: cost_usd is the metered-lane billed
    // figure subscription finish rows never carry, modeled_cost_usd
    // the ops-side estimate, and pool_pct_used a percentage point
    // of plan allowance — acus is the Devin lane's own billed
    // consumption unit, a different unit than all of them that
    // never sums or averages with them, so the policy ranks only
    // lanes whose held merges actually recorded the figure. Held-
    // merge conditioning keeps failed and unresolved work's spend
    // out of the mean, and the figure honestly stays absent where
    // no acus was recorded — every non-devin lane's rows carry null
    // by contract, a devin job whose sessions.db lookup found no
    // session or no total_acu_cost contributes nothing, and a
    // pre-field row contributes nothing: unknown spend is never
    // scored as cheap or expensive, and a lane is never compared
    // across units. A lane is evidenced only when at least
    // minSupport of its held merges recorded acus; lanes below that
    // bar stay unranked. The lowest recorded mean wins, live keeps
    // ties, and a disagreement means an evidenced lane strictly
    // undercut the live lane's recorded ACU merge cost. 'supported'
    // requires at least one eligible lane carrying the evidence —
    // anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.acus_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_acus_evidence'], lane_stats: laneStats };
    }
    let bestAcus = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.acus_per_merged!;
      if (v < bestAcus) { bestAcus = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestAcus) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['acus_per_merged_preference', 'no_escalation']
        : winners.length > 1 ? ['top_acus_tie'] : ['live_acus_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_CHECK_FAILURE_RATE_SHADOW_POLICY) {
    // merge-check-failure-rate ranks the same eligible candidates by
    // the recorded merge-check-failure share over each lane's
    // queue-observed cohort outcomes in this (repo, work_class) —
    // outcomes whose standing merge_queue record carries at least
    // one failed check observation (check_failures > 0, required
    // and unrelated check failures alike) over merge_queue_known,
    // the same coverage merge-queue-friction divides by. This is
    // the check-failure slice merge-queue-friction structurally
    // cannot isolate: that policy counts every recorded friction
    // kind alike — a failed check observation reads the same there
    // as a review block, a conflict, a merge retry or a recut
    // request — while this measures only the friction where the
    // merge queue's own observer recorded a check verdict of
    // failure on the standing PR's heads, the slice most
    // attributable to whether the lane's work passes the repo's
    // checks. ci-first-pass scores the job's own recorded CI
    // verdict while this reads the queue-side observation record —
    // re-run heads, unrelated checks and post-review pushes the
    // job-level verdict never sees. The tally runs over every
    // queue-observed member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight claims
    // alike — because the receipts are recorded on the PR
    // regardless of the job's merge resolution; a
    // failed-check-then-merged PR still burned the CI cycle the
    // merge verdict cannot see. An outcome with no joined queue
    // record contributes nothing: unknown queue behavior is never
    // scored as clean or check-failed. A lane is evidenced only
    // when at least minSupport of its cohort outcomes carry
    // recorded merge-queue evidence — the same bar
    // merge-queue-friction applies, since the two rates share the
    // denominator; lanes below that bar stay unranked. The share
    // is correlational cohort evidence, never a causal claim —
    // check failures reflect suite flakiness and repo state as
    // much as lane choice, and a repo-wide CI outage hits every
    // lane alike. The lowest recorded share wins — a lane whose
    // PRs keep failing recorded checks is the worse bet even when
    // its total friction rate looks ordinary — live keeps ties,
    // and a disagreement means an evidenced lane strictly
    // recorded a lower check-failure share than the live lane's.
    // 'supported' requires at least one eligible lane reaching the
    // evidence bar — anything less is the same honest absence the
    // sibling policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_check_failure_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_check_failure_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_check_failure_preference', 'no_escalation']
        : winners.length > 1 ? ['top_merge_check_failure_tie'] : ['live_merge_check_failure_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_RECUT_RATE_SHADOW_POLICY) {
    // merge-recut-rate ranks the same eligible candidates by the
    // recorded merge-recut share over each lane's queue-observed
    // cohort outcomes in this (repo, work_class) — outcomes whose
    // standing merge_queue record carries at least one recut
    // request (recuts > 0, the recorded recut_requested rows) over
    // merge_queue_known, the same coverage merge-queue-friction
    // divides by. This is the redo slice merge-queue-friction
    // structurally cannot isolate: that policy counts every
    // recorded friction kind alike — a recut request reads the
    // same there as a review block, a conflict, a failed check or
    // a merge retry — while merge-conflict-rate counts every
    // recorded collision alike, including conflicts the queue
    // resolved without asking for fresh work. This measures only
    // the friction where the merge machinery judged the standing
    // PR's head unable to merge and recorded a recut request —
    // the strongest recorded "this work could not land as written"
    // verdict the merge-events ledger carries, and the slice most
    // attributable to whether the lane's diff scope and base
    // freshness survive queue review. The tally runs over every
    // queue-observed member outcome like the sibling evidence
    // fields — held merges, resolved failures and in-flight claims
    // alike — because the receipts are recorded on the PR
    // regardless of the job's merge resolution; a
    // recut-then-merged PR still burned the redo cycle the merge
    // verdict cannot see. An outcome with no joined queue record
    // contributes nothing: unknown queue behavior is never scored
    // as clean or recut. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry recorded merge-queue
    // evidence — the same bar merge-queue-friction applies, since
    // the rate shares its denominator; lanes below that bar stay
    // unranked. The share is correlational cohort evidence, never
    // a causal claim — a recut request reflects master movement
    // and diff scope as much as lane choice, and a repo-wide
    // conflict wave hits every lane alike. The lowest recorded
    // share wins — a lane whose PRs keep drawing recut requests is
    // the worse bet even when its total friction or collision rate
    // looks ordinary — live keeps ties, and a disagreement means
    // an evidenced lane strictly recorded a lower recut share than
    // the live lane's. 'supported' requires at least one eligible
    // lane reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a guessed
    // pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_recut_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_recut_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_recut_preference', 'no_escalation']
        : winners.length > 1 ? ['top_merge_recut_tie'] : ['live_merge_recut_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === HINT_EXECUTION_RATE_SHADOW_POLICY) {
    // hint-execution-rate ranks the same eligible candidates by the
    // recorded hint-execution share over each lane's
    // hinted-and-executed cohort outcomes in this (repo,
    // work_class) — o.lane === market_preferred over the outcomes
    // whose newest work-market route_decision named the lane as the
    // job's declared preferred_lane AND which carry a recorded
    // claim and a standing execution lane. This is the
    // launch-side sibling of preferred-lane-keep-rate: that policy
    // measures whether the market's chosen_lane honored the hint
    // when it decided (decision-side evidence, unlaunched jobs
    // included); this measures whether the fleet's recorded
    // execution lane honored it after dispatch resolved — the
    // batch_session moves, launch-time preferred_lane_fallbacks and
    // hysteresis releases between the route_decision and the claim
    // that the decision row structurally cannot see. The tally is
    // execution-side evidence keyed on the lane id the market named
    // as preferred: an outcome whose newest decision carried an open
    // hint (market_preferred null — work_market.py records null for
    // an unhinted spec) contributes nothing, and a hinted job that
    // never dispatched (o.claimed false or o.lane null — still
    // queued, declined or evidence that aged out) contributes
    // nothing either, since execution fidelity is a launch-side
    // measure and unknown execution is never scored as kept or
    // overridden. The share is correlational cohort evidence, never
    // a causal claim — it reflects live market state and per-lane
    // capacity at claim time as much as lane fitness. A lane is
    // evidenced only when at least minSupport of its cohort outcomes
    // carry a recorded hinted-and-executed verdict; lanes below that
    // bar stay unranked — unknown execution fidelity is never scored
    // as kept or overridden. The highest recorded share wins — a
    // lane the fleet keeps executing hinted work on is the better
    // bet for hinted work than one whose preferences keep landing on
    // other lanes — live keeps ties, and a disagreement means an
    // evidenced lane strictly recorded a higher execution-keep share
    // than the live lane's. 'supported' requires at least one
    // eligible lane reaching the evidence bar — anything less is the
    // same honest absence the sibling policies return, never a
    // guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.hint_exec_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_hint_execution_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.NEGATIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.hint_exec_rate!;
      if (v > bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['hint_execution_preference', 'no_escalation']
        : winners.length > 1 ? ['top_hint_execution_tie'] : ['live_hint_execution_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_RETRY_RATE_SHADOW_POLICY) {
    // merge-retry-rate ranks the same eligible candidates by the
    // recorded merge-retry share over each lane's queue-observed
    // cohort outcomes in this (repo, work_class) — outcomes whose
    // standing merge_queue record carries merge-retry evidence
    // (retries > 0, the recorded retry_requested rows, or
    // retry_failures > 0, a recorded retry_failed row) over
    // merge_queue_known, the same coverage merge-queue-friction
    // divides by. This is the retry slice merge-queue-friction
    // structurally cannot isolate: that policy counts every
    // recorded friction kind alike — a retry request reads the
    // same there as a review block, a conflict, a failed check or
    // a recut request — while merge-conflict-rate counts every
    // recorded collision alike, merge-check-failure-rate every
    // failed check and merge-recut-rate every recut request.
    // This measures only the friction where the queue's retry
    // machinery engaged — the fleet merge-retry pass re-arming a
    // dropped auto-merge, or a submitted re-arm failing — the
    // slice most attributable to whether the lane's PRs keep
    // their auto-merge armed through queue review. The tally runs
    // over every queue-observed member outcome like the sibling
    // evidence fields — held merges, resolved failures and
    // in-flight claims alike — because the receipts are recorded
    // on the PR regardless of the job's merge resolution; a
    // retried-then-merged PR still burned the stall the merge
    // verdict cannot see. An outcome with no joined queue record
    // contributes nothing: unknown queue behavior is never scored
    // as clean or retried. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry recorded merge-queue
    // evidence — the same bar merge-queue-friction applies, since
    // the rate shares its denominator; lanes below that bar stay
    // unranked. The share is correlational cohort evidence, never
    // a causal claim — retries reflect queue timing and transient
    // merge-state races as much as lane choice, and a repo-wide
    // queue stall hits every lane alike. The lowest recorded share
    // wins — a lane whose PRs keep drawing retry requests is the
    // worse bet even when its total friction or collision rate
    // looks ordinary — live keeps ties, and a disagreement means
    // an evidenced lane strictly recorded a lower retry share than
    // the live lane's. 'supported' requires at least one eligible
    // lane reaching the evidence bar — anything less is the same
    // honest absence the sibling policies return, never a guessed
    // pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_retry_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_retry_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_retry_preference', 'no_escalation']
        : winners.length > 1 ? ['top_merge_retry_tie'] : ['live_merge_retry_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === MERGE_REVIEW_BLOCK_RATE_SHADOW_POLICY) {
    // merge-review-block-rate ranks the same eligible candidates by
    // the recorded merge-review-block share over each lane's
    // queue-observed cohort outcomes in this (repo, work_class) —
    // outcomes whose standing merge_queue record carries a recorded
    // 'review' blocked reason (the merge queue's reviewDecision
    // block: CHANGES_REQUESTED or REVIEW_REQUIRED at observation
    // time) over merge_queue_known, the same coverage
    // merge-queue-friction divides by. This is the review-gate
    // slice merge-queue-friction structurally cannot isolate: that
    // policy counts every recorded friction kind alike — a review
    // block reads the same there as a queue wait, a
    // required-checks or conflict block, a failed check, a retry or
    // a recut request — while merge-check-failure-rate counts only
    // observed check failures and merge-conflict-rate every
    // recorded collision. This measures only the friction where the
    // queue's review gate held the standing PR — the slice most
    // attributable to whether the lane's work satisfies the repo's
    // review decision. The tally runs over every queue-observed
    // member outcome like the sibling evidence fields — held
    // merges, resolved failures and in-flight claims alike —
    // because the blocked receipt is recorded on the PR regardless
    // of the job's merge resolution; a review-blocked-then-merged
    // PR still burned the stall the merge verdict cannot see. An
    // outcome with no joined queue record contributes nothing:
    // unknown queue behavior is never scored as clean or
    // review-blocked. A lane is evidenced only when at least
    // minSupport of its cohort outcomes carry recorded merge-queue
    // evidence — the same bar merge-queue-friction applies, since
    // the rate shares its denominator; lanes below that bar stay
    // unranked. The share is correlational cohort evidence, never
    // a causal claim — review blocks reflect reviewer availability
    // and repo review policy as much as lane choice, and a
    // repo-wide review backlog hits every lane alike. The lowest
    // recorded share wins — a lane whose PRs keep drawing review
    // blocks is the worse bet even when its total friction or
    // collision rate looks ordinary — live keeps ties, and a
    // disagreement means an evidenced lane strictly recorded a
    // lower review-block share than the live lane's. 'supported'
    // requires at least one eligible lane reaching the evidence
    // bar — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.merge_queue_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_merge_review_block_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.merge_review_block_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['merge_review_block_preference', 'no_escalation']
        : winners.length > 1 ? ['top_merge_review_block_tie'] : ['live_merge_review_block_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === REVIEW_UNJUDGED_RATE_SHADOW_POLICY) {
    // review-unjudged-rate ranks the same eligible candidates by the
    // recorded review non-verdict share over each lane's
    // review-evidenced cohort outcomes in this (repo, work_class) —
    // outcomes whose standing pull request's newest recorded
    // cross-model review verdict was a producer non-verdict
    // (`failed`: the reviewer could not run; `skipped`: the change
    // escalated before a model was asked) over every outcome whose
    // standing PR carries any recorded verdict — approve, reject,
    // failed or skipped alike. This is the review-pipeline coverage
    // signal the verdict-conditioned policies structurally cannot
    // see: review-acceptance and review-defect-rate both divide by
    // approve/reject rows only, so a lane whose PRs keep drawing
    // failed or skipped reviews reads an ordinary accept rate and
    // defect share over the judged subset while most of its work
    // never reached a verdict at all. The tally runs over every
    // member outcome under the same standing-PR join — held merges,
    // resolved failures and in-flight claims alike — because the
    // review record is written on the PR regardless of the job's
    // merge resolution; an outcome with no joined review row
    // contributes nothing, never a guessed judged or unjudged
    // review. A lane is evidenced only when at least minSupport of
    // its cohort outcomes carry a recorded review verdict — the
    // same bar the sibling review policies apply to their own
    // denominators; lanes below that bar stay unranked. The share
    // is correlational cohort evidence, never a causal claim —
    // failed/skipped rows mix reviewer-infrastructure gaps with
    // changes that escalated before review, and a fleet-wide
    // reviewer outage or review-policy change hits every lane
    // alike. The lowest recorded share wins — a lane whose PRs
    // keep failing to reach a verdict is the worse bet even when
    // its judged accept rate looks clean — live keeps ties, and a
    // disagreement means an evidenced lane strictly recorded a
    // lower non-verdict share than the live lane's. 'supported'
    // requires at least one eligible lane reaching the evidence
    // bar — anything less is the same honest absence the sibling
    // policies return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.review_unjudged_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_review_unjudged_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.review_unjudged_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['review_unjudged_preference', 'no_escalation']
        : winners.length > 1 ? ['top_review_unjudged_tie'] : ['live_review_unjudged_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === LAUNCH_LOCAL_FAILURE_RATE_SHADOW_POLICY) {
    // launch-local-failure-rate ranks the same eligible candidates by
    // the recorded local-infrastructure launch-failure share over
    // each lane's launch-evidenced cohort outcomes in this (repo,
    // work_class) — launch_failed receipts whose recorded `reason`
    // names a death of the lane's own launch infrastructure
    // (LOCAL_LAUNCH_FAILURE_REASONS: launch_timeout,
    // launch_interrupted, launch_script_error,
    // local_backend_unavailable, resource_exhausted) over
    // launch_known, the same dispatch-evidence coverage
    // launch-failure-rate divides by. This is the lane-attributable
    // slice of launch churn the sibling policies structurally
    // cannot isolate: launch-failure-rate counts every classified
    // launch_failed receipt alike, so a lane whose launches keep
    // dying on a saturated host, a wedged local backend or a
    // launcher timeout reads the same rate as a lane whose launches
    // die on provider_unavailable or authentication — and the
    // run-time wall policies (provider-wall-rate, quota-wall-rate)
    // never see either, because a launch that dies before any run
    // exists leaves no autobackoff hold receipt for them to count.
    // The tally runs over every member outcome under the same
    // dispatch gate — held merges, resolved failures and in-flight
    // claims alike — because the receipt records that a classified
    // launch failure happened regardless of the job's merge
    // resolution; an outcome whose retained window carries neither
    // a claim nor a launch_failed receipt contributes nothing,
    // never a guessed clean or locally-churned launch. The share
    // is correlational cohort evidence, never a causal claim — a
    // fleet-wide launcher regression, a host-image fault or a
    // shared local-backend outage hits every lane alike, and a
    // lane's recorded rate reflects its model, prompt and
    // task-mix differences as much as its launch infrastructure.
    // A lane is evidenced only when at least minSupport of its
    // cohort outcomes carry recorded dispatch evidence — the same
    // bar launch-failure-rate applies to its own denominator;
    // lanes below that bar stay unranked. The lowest recorded
    // share wins — a lane whose launches keep dying on its own
    // infrastructure is the worse bet even when its total launch
    // churn looks ordinary — live keeps ties, and a disagreement
    // means an evidenced lane strictly recorded a lower local
    // failure share than the live lane's. 'supported' requires at
    // least one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies return,
    // never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.launch_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_launch_local_failure_evidence'], lane_stats: laneStats };
    }
    let bestRate = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.launch_local_failure_rate!;
      if (v < bestRate) { bestRate = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestRate) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['launch_local_failure_preference', 'no_escalation']
        : winners.length > 1 ? ['top_launch_local_failure_tie'] : ['live_launch_local_failure_best'],
      lane_stats: laneStats,
    };
  }
  if (policy === DIFF_BREADTH_SHADOW_POLICY) {
    // diff-breadth ranks the same eligible candidates by the mean
    // recorded diff_files over each lane's cohort outcomes in
    // this (repo, work_class) — the finish row's job_diff_metrics
    // file count for the job's final tracked tree against its
    // launch base (tracked diff paths union untracked files,
    // BRIDGE_NOTES.md excluded), kept newest-explicit-wins. This
    // is the change-dispersion signal diff-size's line volume
    // structurally cannot see: two lanes can post identical
    // diff_lines means while one spreads the same change across
    // several times the files — the conflict surface (a wide
    // diff collides with more of a moving master), the review
    // spread (attention divided across more files) and the
    // mechanical-vs-semantic mix breadth carries surface only as
    // downstream merge-queue friction and review load everywhere
    // else, and the fleet's own tier-scaled scope budgets
    // (docs/QUEUE.md) bound what a job may touch without ever
    // ranking lanes on how widely they touched it. The tally
    // runs over every member outcome like the sibling evidence
    // fields: the breadth is recorded when the job's last finish
    // ran, before its merge resolution, so a finished-then-failed
    // job still counts and a recorded 0 — an empty finish's
    // measured tree — counts as real breadth evidence
    // (empty-finish-rate carries the waste verdict; the two
    // policies read the same rows differently on purpose). The
    // file count stands even where the line total stayed
    // unmeasurable — untracked files leave diff_lines null
    // while diff_files still records — so this evidence base is
    // at least as wide as diff-size's, never narrower. Breadth
    // is correlational cohort evidence, never a causal claim —
    // it reflects the task's shape as much as the lane's
    // discipline (a wide mechanical rename is not the same
    // failure a scattered semantic change is), and a work_class
    // cohort's task mix is uncontrolled, so the mean reads
    // "what this lane's recorded work averaged", not "what this
    // lane would do to this job". A lane is evidenced only when
    // at least minSupport of its cohort outcomes carry a
    // recorded diff_files; lanes below that bar stay unranked —
    // unknown breadth is never scored as narrow or wide. The
    // lowest mean wins, live keeps ties, and a disagreement
    // means an evidenced lane strictly undercut the live lane's
    // recorded mean diff breadth. 'supported' requires at least
    // one eligible lane reaching the evidence bar — anything
    // less is the same honest absence the sibling policies
    // return, never a guessed pick.
    const evidenced = eligible.filter(c => (laneStats.find(s => s.lane === c.lane)?.diff_files_known ?? 0) >= minSupport);
    if (evidenced.length === 0) {
      return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_diff_breadth_evidence'], lane_stats: laneStats };
    }
    let bestBreadth = Number.POSITIVE_INFINITY;
    const winners: string[] = [];
    for (const c of evidenced) {
      const v = laneStats.find(s => s.lane === c.lane)!.diff_files_mean!;
      if (v < bestBreadth) { bestBreadth = v; winners.length = 0; winners.push(c.lane); }
      else if (v === bestBreadth) winners.push(c.lane);
    }
    const liveWins = eligible.some(c => c.lane === liveDecision.lane) && winners.includes(liveDecision.lane);
    const disagreed = !liveWins;
    return {
      ...base, shadow_lane: disagreed ? winners[0]! : liveDecision.lane, disagreed, support_status: 'supported',
      reason_codes: disagreed ? ['diff_breadth_preference', 'no_escalation']
        : winners.length > 1 ? ['top_diff_breadth_tie'] : ['live_diff_breadth_best'],
      lane_stats: laneStats,
    };
  }
  const liveCandidate = eligible.find(c => c.lane === liveDecision.lane);
  const liveStats = laneStats.find(s => s.lane === liveDecision.lane);
  if (!liveCandidate || !liveStats || !liveStats.supported || liveStats.failure_rate === null) {
    return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['insufficient_support'], lane_stats: laneStats };
  }
  if (eligible.length === 1) {
    return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'supported', reason_codes: ['single_candidate'], lane_stats: laneStats };
  }
  const alts = eligible.filter(c => c.lane !== liveCandidate.lane
    && c.cost_rank <= liveCandidate.cost_rank && SPEED_RANK[c.speed_tier] <= SPEED_RANK[liveCandidate.speed_tier]
    && laneStats.find(s => s.lane === c.lane)?.supported === true);
  if (alts.length === 0) {
    return { ...base, shadow_lane: liveDecision.lane, disagreed: false, support_status: 'insufficient_support', reason_codes: ['no_supported_alternative'], lane_stats: laneStats };
  }
  let best = liveCandidate, bestRate = liveStats.failure_rate;
  for (const alt of alts) {
    const rate = laneStats.find(s => s.lane === alt.lane)!.failure_rate!;
    if (rate <= liveStats.failure_rate - FAILURE_RATE_DEADBAND && rate < bestRate) { best = alt; bestRate = rate; }
  }
  const disagreed = best.lane !== liveDecision.lane;
  return {
    ...base, shadow_lane: best.lane, disagreed, support_status: 'supported',
    reason_codes: disagreed ? ['work_class_failure_avoidance', 'no_escalation'] : ['within_deadband'], lane_stats: laneStats,
  };
}

/** Append one advisory shadow record to `<root>/metrics/route.shadow.jsonl`. Never dispatches. */
export async function recordShadowPolicyDecision(root: string, record: ShadowPolicyRecord): Promise<string> {
  if (!isAbsolute(root)) throw new RangeError('root must be an absolute path');
  if (record.job !== null) routeIdSchema.parse(record.job);
  routeIdSchema.parse(record.repo);
  const path = join(root, SHADOW_POLICY_LEDGER_RELATIVE);
  await appendLedgerLine(path, JSON.stringify(record), 'Invalid shadow ledger');
  return path;
}

function parseShadowRecord(raw: unknown): ShadowPolicyRecord | null {
  if (!isLedgerRecord(raw)) return null;
  const r = raw;
  if (r['schema'] !== SHADOW_POLICY_RECORD_SCHEMA || r['advisory'] !== true || r['dispatched'] !== false) return null;
  if (typeof r['policy'] !== 'string' || !isShadowPolicyName(r['policy'])) return null;
  if (typeof r['repo'] !== 'string' || !routeIdSchema.safeParse(r['repo']).success) return null;
  if (typeof r['task_class'] !== 'string' || !r['task_class']) return null;
  if (!Array.isArray(r['eligible_lanes']) || !r['eligible_lanes'].every(l => typeof l === 'string' && routeIdSchema.safeParse(l).success)) return null;
  const support = r['support_status'];
  if (support !== 'supported' && support !== 'insufficient_support' && support !== 'no_candidates') return null;
  const live = r['live_lane'], shadow = r['shadow_lane'], job = r['job'];
  if ((live !== null && typeof live !== 'string') || (shadow !== null && typeof shadow !== 'string')) return null;
  if (job !== null && (typeof job !== 'string' || !routeIdSchema.safeParse(job).success)) return null;
  const workClass = routeWorkClassSchema.safeParse(r['work_class']);
  const prop = r['behavior_propensities'] === undefined ? undefined : validDistribution(r['behavior_propensities'], r['eligible_lanes'] as string[]);
  return {
    schema: SHADOW_POLICY_RECORD_SCHEMA, advisory: true, dispatched: false, at: typeof r['at'] === 'string' ? r['at'] : '',
    policy: r['policy'], job, repo: r['repo'], task_class: r['task_class'],
    work_class: workClass.success ? workClass.data : null,
    tier_hint: (typeof r['tier_hint'] === 'string' ? r['tier_hint'] : 'work') as RouteRequest['tier_hint'],
    eligible_lanes: r['eligible_lanes'] as string[], live_lane: live, shadow_lane: shadow,
    // Disagreement needs two recorded picks that differ: a no_candidates
    // row carries shadow_lane null (absent evidence, not a divergence —
    // the writer stores disagreed:false) and an insufficient_support row
    // echoes the live lane, so only both-lanes-non-null rows can disagree.
    // Same rule shadow-policy-evidence-backlog applies to this journal.
    disagreed: live !== null && shadow !== null && live !== shadow,
    support_status: support,
    reason_codes: Array.isArray(r['reason_codes']) ? r['reason_codes'].filter((c): c is string => typeof c === 'string') : [],
    lane_stats: Array.isArray(r['lane_stats']) ? r['lane_stats'] as ShadowLaneStats[] : [],
    ...(prop !== undefined ? { behavior_propensities: prop } : {}),
  };
}

/** IPS/SNIPS/ESS matching scripts/evaluators/routing-off-policy.mjs; unsupported rows stay separate. */
function summarizeOffPolicy(rows: readonly { eligible: string[]; action: string; targetLane: string; reward: number; behavior: Record<string, number> | null }[]): ShadowOffPolicySummary {
  let supported = 0, unsupported = 0, sumW = 0, sumSq = 0, sumR = 0, maxW = 0;
  for (const row of rows) {
    if (!row.eligible.includes(row.action) || !row.eligible.includes(row.targetLane)) { unsupported += 1; continue; }
    const behavior = row.behavior ?? Object.fromEntries(row.eligible.map(l => [l, l === row.action ? 1 : 0]));
    const target = Object.fromEntries(row.eligible.map(l => [l, l === row.targetLane ? 1 : 0]));
    if (behavior[row.action]! <= 0 || row.eligible.some(l => target[l]! > 0 && behavior[l]! === 0)) { unsupported += 1; continue; }
    const w = target[row.action]! / behavior[row.action]!;
    if (!Number.isFinite(w) || !Number.isFinite(sumW + w) || !Number.isFinite(sumSq + w * w)) { unsupported += 1; continue; }
    supported += 1; sumW += w; sumSq += w * w; sumR += w * row.reward; maxW = Math.max(maxW, w);
  }
  const ok = supported > 0 && [sumW, sumSq, sumR, sumW * sumW].every(Number.isFinite);
  return {
    observations: rows.length, supported_rows: supported, unsupported_rows: unsupported,
    ips: ok ? round4(sumR / supported) : null, snips: ok && sumW > 0 ? round4(sumR / sumW) : null,
    effective_sample_size: ok && sumSq > 0 ? round4((sumW * sumW) / sumSq) : null, max_weight: ok ? round4(maxW) : null,
  };
}

/** Compare recorded shadow decisions against recorded outcomes; unknown outcomes stay null. */
export async function buildShadowPolicyReport(opts: { runsDir?: string; policy?: ShadowPolicyName } = {}): Promise<ShadowPolicyReport> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const path = join(runsDir, SHADOW_POLICY_LEDGER_RELATIVE);
  const tail = await readLedgerTail(path, SHADOW_POLICY_LEDGER_LIMIT);
  const gate = {
    ready: false as const, causal_claim: false as const, requires_prospective_matched_evidence: true as const,
    automatic_escalation: false as const,
    reason: 'Shadow replay is observational only; prospective matched evidence is required before changing live routing.',
  };
  if (tail.state !== 'read') {
    return {
      schema: SHADOW_POLICY_REPORT_SCHEMA, advisory: true, dispatched: false, policy: opts.policy ?? null,
      state: tail.state, truncated: false, path, invalid_rows: 0, total_decisions: 0, agreed: 0, disagreed: 0,
      insufficient_support: 0, no_candidates: 0,
      outcomes: { resolved: 0, unknown: 0, live_good_rate: null, agreed_good_rate: null, disagreed_live_good_rate: null, disagreed_shadow_cohort_known: 0, disagreed_shadow_cohort_resolved: 0, disagreed_shadow_cohort_good_rate: null },
      off_policy: { observations: 0, supported_rows: 0, unsupported_rows: 0, ips: null, snips: null, effective_sample_size: null, max_weight: null },
      by_task_class: [], lane_evidence: [], promotion_gate: gate,
    };
  }
  const records: ShadowPolicyRecord[] = [];
  let invalidRows = 0;
  for (const line of tail.text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseShadowRecord(parseJsonObjectLine(line));
    if (!parsed) { invalidRows += 1; continue; }
    if (!opts.policy || parsed.policy === opts.policy) records.push(parsed);
  }
  const outcomesRead = await readRouterOutcomes({ runsDir });
  const outcomeByJob = new Map(outcomesRead.outcomes.map(o => [o.job_id, o]));
  // Realized cohort tallies for the shadow-pick counterfactual: the same
  // (repo, work_class, lane) grouping evaluateShadowPolicy ranks on,
  // folded once over the retained outcomes so each disagreed record's
  // shadow-lane rate is an O(1) lookup. An outcome with no recorded
  // repo or lane never joins a policy cohort and indexes nothing; an
  // unresolved outcome contributes to neither count.
  const cohortIndex = new Map<string, { good: number; resolved: number }>();
  for (const o of outcomesRead.outcomes) {
    if (o.repo === null || o.lane === null) continue;
    const { outcome } = classifyOutcome(o);
    if (outcome === null) continue;
    const key = JSON.stringify([o.repo, o.work_class, o.lane]);
    const cell = cohortIndex.get(key) ?? { good: 0, resolved: 0 };
    cell.resolved += 1;
    if (outcome === 'good') cell.good += 1;
    cohortIndex.set(key, cell);
  }
  let agreed = 0, disagreed = 0, insufficientSupport = 0, noCandidates = 0;
  let resolved = 0, unknown = 0, goodTotal = 0, agreedRes = 0, agreedGood = 0, disagreedRes = 0, disagreedGood = 0;
  let shadowCohortKnown = 0, shadowCohortResolved = 0, shadowCohortRateSum = 0;
  const offRows: { eligible: string[]; action: string; targetLane: string; reward: number; behavior: Record<string, number> | null }[] = [];
  const groups = new Map<string, { repo: string; task_class: string; work_class: ShadowWorkClass | null; decisions: number; agreed: number; disagreed: number; insufficient_support: number; resolved: number; unknown: number; good: number }>();

  for (const rec of records) {
    if (rec.support_status === 'no_candidates') noCandidates += 1;
    else if (rec.support_status === 'insufficient_support') insufficientSupport += 1;
    if (rec.disagreed) disagreed += 1; else agreed += 1;
    const key = `${rec.repo}\0${rec.task_class}\0${rec.work_class ?? ''}`;
    const g = groups.get(key) ?? { repo: rec.repo, task_class: rec.task_class, work_class: rec.work_class, decisions: 0, agreed: 0, disagreed: 0, insufficient_support: 0, resolved: 0, unknown: 0, good: 0 };
    g.decisions += 1;
    if (rec.disagreed) g.disagreed += 1; else g.agreed += 1;
    if (rec.support_status === 'insufficient_support') g.insufficient_support += 1;
    const joined = rec.job !== null ? outcomeByJob.get(rec.job) : undefined;
    const matched = joined && (joined.repo === null || joined.repo === rec.repo) ? joined : undefined;
    const { reward } = matched ? classifyOutcome(matched) : { reward: null };
    // The shadow pick's realized same-cohort rate — the counterfactual
    // half of the disagreement tally. The cohort class re-derives
    // through shadowRequestWorkClass so records written before the
    // work_class field existed resolve the class their evaluation
    // actually grouped on. Only a supported disagreement with a real
    // shadow pick asks the question; insufficient_support records
    // shadowed the live lane itself and no_candidates carried none.
    if (rec.support_status === 'supported' && rec.disagreed && rec.shadow_lane !== null) {
      const cohortClass = shadowRequestWorkClass({ tier_hint: rec.tier_hint, work_class: rec.work_class ?? undefined });
      const cell = cohortIndex.get(JSON.stringify([rec.repo, cohortClass, rec.shadow_lane]));
      if (cell !== undefined && cell.resolved > 0) {
        shadowCohortKnown += 1;
        shadowCohortResolved += cell.resolved;
        shadowCohortRateSum += cell.good / cell.resolved;
      }
    }
    if (reward === null) { unknown += 1; g.unknown += 1; } else {
      resolved += 1; goodTotal += reward; g.resolved += 1; g.good += reward;
      if (rec.disagreed) { disagreedRes += 1; disagreedGood += reward; } else { agreedRes += 1; agreedGood += reward; }
      if (rec.live_lane !== null && rec.shadow_lane !== null) {
        offRows.push({ eligible: rec.eligible_lanes, action: rec.live_lane, targetLane: rec.shadow_lane, reward, behavior: rec.behavior_propensities ?? null });
      }
    }
    groups.set(key, g);
  }
  const byTaskClass: ShadowTaskClassGroup[] = [...groups.values()]
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.task_class.localeCompare(b.task_class) || (a.work_class ?? '').localeCompare(b.work_class ?? ''))
    .map(g => ({
      repo: g.repo, task_class: g.task_class, work_class: g.work_class, decisions: g.decisions, agreed: g.agreed, disagreed: g.disagreed,
      insufficient_support: g.insufficient_support, resolved_outcomes: g.resolved, unknown_outcomes: g.unknown,
      live_good_rate: g.resolved > 0 ? round4(g.good / g.resolved) : null,
    }));
  // The decision-time lane evidence behind the tallies: each record's
  // lane_stats is the (repo, work_class) cohort fold its evaluation
  // ranked on, so the freshest non-empty snapshot per cohort is the
  // evidence the promotion-gate read otherwise has to recover from raw
  // journal rows. Records arrive in journal order, so a later write for
  // the same cohort overwrites; `seq` keeps journal order as the sort
  // tiebreak when two records share an `at`. A no_candidates record's
  // empty lane_stats ranked nothing and never displaces the cohort's
  // last real snapshot.
  const laneEvidenceCells = new Map<string, ShadowLaneEvidenceCohort & { seq: number }>();
  for (const [seq, rec] of records.entries()) {
    if (rec.lane_stats.length === 0) continue;
    const cohortClass = shadowRequestWorkClass({ tier_hint: rec.tier_hint, work_class: rec.work_class ?? undefined });
    laneEvidenceCells.set(JSON.stringify([rec.repo, cohortClass]), {
      repo: rec.repo, work_class: cohortClass, at: rec.at, seq, lanes: rec.lane_stats,
    });
  }
  const laneEvidence: ShadowLaneEvidenceCohort[] = [...laneEvidenceCells.values()]
    .sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq)
    .slice(0, SHADOW_REPORT_LANE_EVIDENCE_COHORT_LIMIT)
    .map(({ repo, work_class, at, lanes }) => ({ repo, work_class, at, lanes }));
  return {
    schema: SHADOW_POLICY_REPORT_SCHEMA, advisory: true, dispatched: false, policy: opts.policy ?? null,
    state: 'read', truncated: tail.truncated, path, invalid_rows: invalidRows,
    total_decisions: records.length, agreed, disagreed, insufficient_support: insufficientSupport, no_candidates: noCandidates,
    outcomes: {
      resolved, unknown,
      live_good_rate: resolved > 0 ? round4(goodTotal / resolved) : null,
      agreed_good_rate: agreedRes > 0 ? round4(agreedGood / agreedRes) : null,
      disagreed_live_good_rate: disagreedRes > 0 ? round4(disagreedGood / disagreedRes) : null,
      disagreed_shadow_cohort_known: shadowCohortKnown,
      disagreed_shadow_cohort_resolved: shadowCohortResolved,
      disagreed_shadow_cohort_good_rate: shadowCohortKnown > 0 ? round4(shadowCohortRateSum / shadowCohortKnown) : null,
    },
    off_policy: summarizeOffPolicy(offRows),
    by_task_class: byTaskClass,
    lane_evidence: laneEvidence,
    promotion_gate: gate,
  };
}

// ---------------------------------------------------------------------------
// Recorded dispatch requests → deferred shadow evaluation
// ---------------------------------------------------------------------------

/**
 * `phm route decide` is the verb dispatchd's per-tick observe_typed_route
 * samples on the first ready queue row, so it is the one place a REAL
 * production RouteRequest and its live pick are both visible to TypeScript.
 * The request journal below captures that pair cheaply (one append); the
 * expensive half — outcome and quality reads plus the policy evaluation —
 * runs later on the self-improvement cadence in shadow-request-sync.ts,
 * because readRouterOutcomes folds nine ledger tails and cannot ride inside
 * dispatchd's ~0.9 s subprocess budget.
 *
 * Rows are as-captured: machine_state/quota_state are the dispatcher's own
 * point-in-time admission reads, replayed verbatim so the eligible-lane set
 * the shadow policy ranks is the one the request actually carried. Outcome
 * and quality evidence is evaluation-time, which is the point — the shadow
 * comparison asks what the policy would pick on accumulated evidence.
 * dispatchd's probe also forwards the sampled ready row's job id as
 * request.job (route-id-shaped, non-parked rows only) and its declared
 * spec work_class as request.work_class — the fields every outcome join
 * downstream resolves records by; a job-less request produces records
 * that can never match an outcome.
 */
export const SHADOW_REQUEST_SCHEMA = 'route.shadow-request.v1' as const;
export const SHADOW_REQUESTS_LEDGER_RELATIVE = join('metrics', 'route.shadow-requests.jsonl');

export interface ShadowRouteRequestLive {
  lane: string | null;
  model: string | null;
  reason_codes: string[];
}

export interface ShadowRouteRequestRow {
  schema: typeof SHADOW_REQUEST_SCHEMA;
  at: string;
  request: RouteRequest;
  /** The live pick as production returned it; null when the decision carried no lane field. */
  live: ShadowRouteRequestLive | null;
}

/** Build one request row from an already schema-valid RouteRequest and the decideRoute report. */
export function buildShadowRouteRequestRow(
  request: RouteRequest, decision: unknown, nowMs = Date.now(),
): ShadowRouteRequestRow {
  const d = isLedgerRecord(decision) ? decision : {};
  const lane = typeof d['lane'] === 'string' ? d['lane'] : null;
  const model = typeof d['model'] === 'string' ? d['model'] : null;
  const reasonCodes = Array.isArray(d['reason_codes'])
    ? d['reason_codes'].filter((c): c is string => typeof c === 'string').slice(0, 16)
    : [];
  return {
    schema: SHADOW_REQUEST_SCHEMA, at: new Date(nowMs).toISOString(),
    request,
    live: 'lane' in d ? { lane, model, reason_codes: reasonCodes } : null,
  };
}

/** Validate one journal line back into a row; anything less is malformed, never partially trusted. */
export function parseShadowRouteRequestRow(raw: unknown): ShadowRouteRequestRow | null {
  if (!isLedgerRecord(raw)) return null;
  if (raw['schema'] !== SHADOW_REQUEST_SCHEMA || typeof raw['at'] !== 'string' || raw['at'] === '') return null;
  const request = routeRequestSchema.safeParse(raw['request']);
  if (!request.success) return null;
  const liveRaw = raw['live'];
  let live: ShadowRouteRequestLive | null = null;
  if (liveRaw !== null && liveRaw !== undefined) {
    if (!isLedgerRecord(liveRaw)) return null;
    const lane = liveRaw['lane'], model = liveRaw['model'], codes = liveRaw['reason_codes'];
    if ((lane !== null && typeof lane !== 'string') || (model !== null && typeof model !== 'string')) return null;
    if (codes !== undefined && (!Array.isArray(codes) || !codes.every(c => typeof c === 'string'))) return null;
    live = { lane: lane ?? null, model: model ?? null, reason_codes: Array.isArray(codes) ? codes : [] };
  }
  return { schema: SHADOW_REQUEST_SCHEMA, at: raw['at'], request: request.data, live };
}

/** Append one captured request row to `<root>/metrics/route.shadow-requests.jsonl`. Advisory only. */
export async function recordShadowRouteRequest(root: string, row: ShadowRouteRequestRow): Promise<string> {
  if (!isAbsolute(root)) throw new RangeError('root must be an absolute path');
  routeRequestSchema.parse(row.request);
  const path = join(root, SHADOW_REQUESTS_LEDGER_RELATIVE);
  await appendLedgerLine(path, JSON.stringify(row), 'Invalid shadow request ledger');
  return path;
}
