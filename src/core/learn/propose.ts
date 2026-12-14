/**
 * Harness self-improvement loop v1: `phm learn propose`.
 *
 * Reads the last 7 days of fleet outcomes (metrics/jobs.jsonl — state rows,
 * empty finishes, dispatchd's finish receipts, launch_failed give_up
 * verdicts, the publish station's recorded verdicts and the jobs ledger's
 * own provider-wall receipts — the session-handoff advisory's rate-limit
 * verdicts and the autobackoff scanners' confirmed holds — the runs-root
 * dispatch event log's reap-timeout kill verdicts, the stray-stop
 * reaper's termination journals, the merge pipeline's red-master
 * journal of recorded culprit merges, the cross-review ledger's
 * recorded reject verdicts and merge-decision records, the
 * merge-events ledger's recorded check failures and standing
 * queue-blocker stages, and the empty-tags
 * ledger's recorded WHY tags) plus the standing revert sets every
 * sibling outcome consumer joins — the outcome ledger, cloud tasks'
 * revertedBy, improve/revert-outcomes.jsonl, the daemon's
 * post-merge observations and the authority ledger's chain-verified
 * revert:landed evidence, resolved through improve/reverted.ts's
 * revertedPrKeys — and `phm lanes health`, clusters the failures by
 * engine / tier / reason theme, and turns the worst clusters into at most
 * MAX_HYPOTHESES bounded HarnessConfigV1 patch hypotheses (prompt overlay,
 * effort, sampling, routing weights). Every hypothesis passes the registry's
 * own validator (validateHarnessHypothesis) or is refused, never clamped.
 *
 * Authority: the dry run (default) reads only. `apply` hands each hypothesis
 * to startExperiment() (queue-only, held-out paired A/B on free local slots).
 * This module never adopts, never spends, and imports no authority surface;
 * the adoption gate in the registry is unchanged.
 *
 * Honesty: a theme, engine or tier the ledger does not name is "unknown", and
 * a cluster below MIN_CLUSTER_FAILURES is evidence too thin to act on.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import type { FleetEngine } from '../fleet/fleet-types.js';
import type { LaneHealthV1 } from '../fleet/lane-health.js';
import { DISPATCH_EVENTS_LEDGER, dispatchEventOutcomeRows, isNodePoolLedgerRow, JOB_STOPS_LEDGER, STUCK_JOBS_LEDGER, terminationOutcomeRows } from '../fleet/jobs-ledger-dialect.js';
import { redMasterBreakageKeys, RED_MASTER_JOURNAL_RELATIVE } from '../improve/merge-bisect-backlog.js';
import { revertedPrKeys as resolveRevertedPrKeys } from '../improve/reverted.js';
import { firstLedgerString, isPlainRecord, LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS, LEDGER_LANE_KEYS, LEDGER_URL_KEYS, parseLedgerTs } from '../metrics/loop.js';
import { foldCrossReviewDecisions, foldCrossReviews, foldEmptyTags, foldMergeEvents, foldMergeQueueStages, readLedgerTail, ROUTER_CROSS_REVIEW_LEDGER_RELATIVE, ROUTER_EMPTY_TAGS_LEDGER_RELATIVE, ROUTER_MERGE_EVENTS_LEDGER_RELATIVE, tailTruncated, type LedgerTailRead } from '../router/outcomes.js';
import { LOCAL_EVAL_EXERCISABLE, startExperiment, unexercisableReason } from './experiments.js';
import type { ProposeSourceName, ProposeSourceRead } from './propose-sources.js';
import {
  activeHarnessConfig,
  applyHarnessPatch,
  HARNESS_CONFIG_BOUNDS,
  validateHarnessHypothesis,
} from './harness-registry.js';
import type { HarnessConfigPatch, HarnessConfigV1, HarnessEffort, HarnessHypothesis, HarnessTarget } from './harness-types.js';

export const PROPOSE_SCHEMA = 'learn.propose.v1';
export const PROPOSE_WINDOW_DAYS = 7;
/** At most this many hypotheses per run (the Leader memo's own cap). */
export const MAX_HYPOTHESES = 3;
/** A cluster with fewer failures than this is noise, not a pattern. */
export const MIN_CLUSTER_FAILURES = 3;
/** Newest bytes of a ledger read; older rows are outside any 7-day window the fleet writes. */
const LEDGER_TAIL_BYTES = 8 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export type FailureTheme = 'timeout' | 'empty' | 'capacity' | 'checks' | 'format' | 'review' | 'other';

export interface ClusterSummary {
  key: string;
  engine: FleetEngine | null;
  tier: string;
  theme: FailureTheme;
  failures: number;
  /** Error rate of the engine's lane over the supplied health window; null = unknown or no snapshot. */
  laneErrorRate: number | null;
  /**
   * The engine's share of failed terminal outcomes inside the proposal
   * window (failed ÷ every job the fold recorded for that engine, merges
   * included); null when the cluster has no engine. The score's rate
   * evidence whenever the lane's health rate is unknown — the same
   * ledger rows the clusters come from, never an invented rate.
   */
  engineFailureShare: number | null;
  score: number;
}

export interface ProposedHypothesis {
  hypothesis: HarnessHypothesis;
  clusterKey: string;
  /** Whether the local evaluator can exercise the patch (startExperiment refuses the rest). */
  exercisable: boolean;
}

/** The source contract lives in propose-sources.ts — a leaf module so discovery feeds can name the sources without this module's graph; re-exported here for consumers. */
export { PROPOSE_SOURCE_NAMES } from './propose-sources.js';
export type { ProposeSourceName, ProposeSourceRead } from './propose-sources.js';

export interface ProposeReport {
  schema: typeof PROPOSE_SCHEMA;
  generatedAt: string;
  window: { days: number; since: string; until: string };
  applied: boolean;
  totals: { jobs: number; merged: number; failed: number };
  /**
   * Per-ledger read states — which of the eight evidence sources
   * actually reached the fold. A 'read' source with zero in-window
   * rows is a healthy empty window; a 'missing'/'unreadable'/'not-file'
   * source is evidence that never joined, and the tallies alone cannot
   * tell the two apart. Always complete: every source is accounted for.
   */
  sources: Record<ProposeSourceName, ProposeSourceRead>;
  /** False when no lane-health snapshot was supplied: lane error rates are unknown (clusters then weight by the engine's in-window failure share), not zero. */
  laneHealthKnown: boolean;
  clusters: ClusterSummary[];
  hypotheses: ProposedHypothesis[];
  refused: { id: string | null; reason: string }[];
  submitted: { hypothesisId: string; experimentId: string }[];
}

/**
 * The standing per-PR merge-decision theme the fold joins — the newest
 * dated `kind:'decision'` row's mapped failure theme plus its `at`
 * stamp in ms, which orders the verdict against the job's terminal
 * stamp exactly like the review-reject map's timestamps.
 */
export interface ReviewDecisionTheme {
  at: number;
  theme: FailureTheme;
}

/**
 * The standing per-PR merge-queue stage theme the fold joins — the queue's
 * own blocker stage mapped to a failure theme plus its `at` stamp in ms
 * (the instant the standing stage began, the same `since`
 * mergeQueueStatus reports), which orders the verdict against the job's
 * terminal stamp exactly like the review-decision map's timestamps.
 */
export interface MergeQueueStageTheme {
  at: number;
  theme: FailureTheme;
}

// ---------------------------------------------------------------------------
// Ledger fold (pure)
// ---------------------------------------------------------------------------

interface JobFact {
  engine: FleetEngine | null;
  tier: string;
  at: number;
  merged: boolean;
  failed: boolean;
  theme: FailureTheme;
  /**
   * The standing terminal verdict was an unmerged close/reject — the only
   * failure shape the recorded cross-review reject and merge-queue
   * check-failure joins may re-theme. Timeout, empty, capacity and every
   * other recorded failure keeps its own theme: standing PR evidence
   * beside them is evidence about the PR, never the cause of the
   * recorded failure.
   */
  unmergedClose: boolean;
}

const FAILED_STATES = new Set([
  'FAILED', 'FAIL', 'FAILURE', 'ERROR', 'TIMEOUT', 'TIMED_OUT', 'TIMED-OUT', 'CRASHED', 'STUCK', 'ABORTED',
  'CLOSED', 'REVERT', 'REVERTED', 'REJECTED', 'EMPTY', 'DONE-NOOP', 'EMPTY_DONE', 'SKIPPED-EMPTY', 'NOOP',
]);
const STATE_KEYS = ['state', 'outcome', 'status', 'phase', 'result', 'conclusion'] as const;
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;
const REASON_KEYS = ['reason', 'error', 'failure', 'failure_reason', 'cause', 'detail', 'pool_error', 'poolError', 'failure_class', 'failureClass'] as const;
/** Finish-receipt exit status across the snake/camel spelling the ledger carries. */
const FINISH_EXIT_KEYS = ['exit_code', 'exitCode'] as const;
/**
 * Classified-cause labels a finish receipt can carry beside `failure_reason`:
 * the pool error code and the devin pool's `failure_class` vocabulary. Both
 * are written only for classified failures — `classify_empty_failure` and
 * `devin_failure` return null on a clean run — so a recorded value is failure
 * evidence, and the label itself feeds the reason theme (pool_error before
 * failure_class: the provider label names the capacity cause the devin class
 * flattens to 'failed_with_work').
 */
const FINISH_CAUSE_KEYS = ['failure_reason', 'failureReason', 'pool_error', 'poolError', 'failure_class', 'failureClass'] as const;
/**
 * The finish row's recorded empty-diff classification — dispatchd's
 * `classify_empty` closed vocabulary (`no_diff`/`error`/`unknown`,
 * contrib/mac/launch_precheck.py). The sibling folds read the same field
 * the same way (routing/outcome-learning.ts `ledgerEmptyFailureKind`,
 * router/outcomes.ts `emptyClass`): the recorded label wins when it is in
 * the vocabulary; rows written before the field existed re-derive it from
 * the row's own `exit_code`/`pool_error` evidence — a pool error or a
 * nonzero exit is `error`, a clean zero exit the healthy `no_diff`
 * no-op, anything else `unknown`.
 */
const EMPTY_CLASS_KEYS = ['empty_class', 'emptyClass'] as const;
const EMPTY_CLASSES: ReadonlySet<string> = new Set(['no_diff', 'error', 'unknown']);
const EMPTY_POOL_KEYS = ['pool_error', 'poolError'] as const;
const TIER_KEYS = ['tier', 'size'] as const;
// Revert evidence uses the same field vocabulary the sibling outcome folds
// honor (router/outcomes.ts, metrics/reward-feed.ts): a reverted:true flag, a
// parseable reverted_at/revertedAt stamp, or a revert/reverted name on the
// event keys or the phase keys. An explicit reverted:false is not evidence
// and never erases a recorded revert.
const REVERT_NAMES: ReadonlySet<string> = new Set(['revert', 'reverted']);
const REVERT_TS_KEYS = ['reverted_at', 'revertedAt'] as const;
/** Batch session wrappers carry aggregate telemetry; members keep their own job ids. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

/** Ledger lane / pool names → the fleet engine that runs them; null when a lane names none. */
export function laneEngine(lane: string | null): FleetEngine | null {
  const l = (lane ?? '').toLowerCase();
  if (l === '') return null;
  if (l.includes('local')) return 'local';
  if (l.startsWith('claude')) return 'claude-cli';
  if (l.startsWith('codex')) return 'codex';
  if (l.startsWith('grok')) return 'grok-cli';
  if (l.startsWith('devin')) return 'devin-cli';
  return null;
}

export function failureTheme(text: string): FailureTheme {
  const t = text.toLowerCase();
  if (/time.?out|timed.?out|stuck|deadline|hung/.test(t)) return 'timeout';
  if (/empty|no.?op|no.?diff|nothing/.test(t)) return 'empty';
  if (/rate.?limit|quota|capacity|overload|429|pool|pressure|throttl/.test(t)) return 'capacity';
  if (/\bci\b|check|test|lint|typecheck|build|conflict|revert/.test(t)) return 'checks';
  if (/format|parse|schema|malformed|invalid|json/.test(t)) return 'format';
  return 'other';
}

function stateOf(row: Record<string, unknown>): string {
  return (firstLedgerString(row, STATE_KEYS) ?? firstLedgerString(row, LEDGER_EVENT_KEYS) ?? '').toUpperCase();
}

function tsOf(row: Record<string, unknown>): number | null {
  for (const key of TS_KEYS) {
    const at = parseLedgerTs(row[key]);
    if (at !== null) return at;
  }
  return null;
}

const hasRevertName = (row: Record<string, unknown>): boolean =>
  [...LEDGER_EVENT_KEYS, ...STATE_KEYS].some((key) => {
    const value = row[key];
    return typeof value === 'string' && REVERT_NAMES.has(value.trim().toLowerCase());
  });

/** When the row records a revert: the explicit stamp when present, else the row's own stamp. */
function revertTsOf(row: Record<string, unknown>, at: number): number | null {
  for (const key of REVERT_TS_KEYS) {
    const stamp = parseLedgerTs(row[key]);
    if (stamp !== null) return stamp;
  }
  return row['reverted'] === true || hasRevertName(row) ? at : null;
}

/**
 * The `owner/repo#n` keys a row's pull-URL fields name — the join key the
 * standing breakage set (`redMasterBreakageKeys` over
 * metrics/red-master.jsonl) resolves in. The reconciler's terminal rows
 * copy the publish row wholesale, so a MERGED row carries the same URL
 * the publish receipt did; the field set and URL shape are the ones
 * dispatchd's own `_vc_pr` and the sibling outcome folds read.
 */
function rowPrKeys(row: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  for (const field of LEDGER_URL_KEYS) {
    const url = row[field];
    const match = typeof url === 'string' ? GITHUB_PULL_URL.exec(url.trim()) : null;
    if (match !== null) keys.add(`${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}`);
  }
  return keys;
}

/**
 * Finish-receipt failure evidence on a dispatchd `event:'finish'` row — the
 * solo job's only terminal record when no PR ever publishes (the
 * metrics-outcomes reconciler appends MERGED/CLOSED solely for PUBLISHED
 * rows, so a job that produced a diff and then failed reaches no state row
 * at all). The sibling classifier reads the same trio
 * (fleet/job-outcomes.ts classifyJobOutcome): a nonzero exit status —
 * signal kills record negative exits — a recorded pool error, or a
 * classified cause label (`failure_reason`/`failure_class`/`pool_error`,
 * written only for classified failures, never a clean no-op). Without this
 * check a failed_with_work finish — diff produced, run failed — folded to
 * nothing and its engine/tier/theme never clustered.
 */
function finishReceiptFailed(row: Record<string, unknown>, event: string): boolean {
  if (event !== 'finish') return false;
  if (FINISH_EXIT_KEYS.some((key) => {
    const v = row[key];
    return typeof v === 'number' && Number.isSafeInteger(v) && v !== 0;
  })) return true;
  return firstLedgerString(row, FINISH_CAUSE_KEYS) !== null;
}

/**
 * The finish row's empty-diff verdict, mirroring the sibling folds'
 * `ledgerEmptyFailureKind`/`emptyClass` readers and dispatchd's own
 * `classify_empty`: the recorded `empty_class` wins when it carries the
 * closed vocabulary; rows written before the field existed re-derive it
 * from the same `exit_code`/`pool_error` evidence — a pool error or a
 * nonzero exit is `error`, a clean zero exit the healthy `no_diff`
 * no-op, anything else `unknown`. Null when the row's `empty` flag is
 * not the explicit true — absent, false and null are unmeasured or
 * non-empty, never a class.
 */
function emptyFinishClass(row: Record<string, unknown>): 'no_diff' | 'error' | 'unknown' | null {
  if (row['empty'] !== true) return null;
  const recorded = firstLedgerString(row, EMPTY_CLASS_KEYS);
  if (recorded !== null && EMPTY_CLASSES.has(recorded)) return recorded as 'no_diff' | 'error' | 'unknown';
  let exitCode: number | null = null;
  for (const key of FINISH_EXIT_KEYS) {
    const v = row[key];
    if (typeof v === 'number' && Number.isFinite(v)) { exitCode = v; break; }
  }
  const exitIsInt = exitCode !== null && Number.isInteger(exitCode);
  if (EMPTY_POOL_KEYS.some((key) => Boolean(row[key])) || (exitIsInt && exitCode !== 0)) return 'error';
  if (exitIsInt && exitCode === 0) return 'no_diff';
  return 'unknown';
}

/**
 * Whether the row's `empty:true` flag is failure evidence. Every empty
 * finish counts — except the `no_diff` verdict: dispatchd's
 * `classify_empty` calls a clean exit-0 finish with no pool error "a
 * legitimate no-op... never a failure", and the sibling outcome folds
 * already read it that way. The exemption lifts only the bare flag — a
 * failure state, a nonzero exit or a classified cause on the same row
 * still counts through the other terms, so contradictory evidence never
 * hides behind a `no_diff` label.
 */
function emptyIsFailure(row: Record<string, unknown>): boolean {
  return row['empty'] === true && emptyFinishClass(row) !== 'no_diff';
}

/**
 * The launch_failed give_up verdict — dispatchd's bounded launch retry
 * budget spent or the failure judged permanent
 * (launch_precheck.launch_failure's `action`), so the ready line dropped
 * and the job can never reach a finish or publish: the solo job's only
 * terminal record when the launcher itself kept dying, the same evidence
 * router/outcomes.ts joins as failure_class and
 * routing/outcome-learning.ts counts as a dead launch. `retry` receipts
 * are transient backoff — the job requeues and stays in flight — and
 * `launch_terminal` rows fire on deferrals, skips and spawn failures
 * beside the classified receipt (queue machinery, not a verdict), so
 * neither joins here. The row's `reason` is the producer's fixed
 * launch_precheck label vocabulary.
 */
function launchGaveUp(row: Record<string, unknown>, event: string): boolean {
  if (event !== 'launch_failed') return false;
  const action = row['action'];
  return typeof action === 'string' && action.trim().toLowerCase() === 'give_up';
}

/**
 * The give_up reason's cluster theme. The producer's reason vocabulary is
 * closed (launch_precheck's _LAUNCH_REASONS plus classify_launch_failure's
 * fixed labels), so the capacity-exhaustion causes map explicitly onto the
 * theme whose patch can act on them — provider, host and local-backend
 * exhaustion is lane-capacity evidence the lambdaPressure routing patch
 * weighs — while credential (`authentication`), interrupt
 * (`launch_interrupted`) and script (`launch_script_error`) causes stay
 * 'other', `launch_timeout` reaches 'timeout' through the free-text read,
 * and an unrecognized label falls back to it too.
 */
const LAUNCH_GAVE_UP_THEMES: Readonly<Record<string, FailureTheme>> = {
  provider_unavailable: 'capacity',
  resource_exhausted: 'capacity',
  local_backend_unavailable: 'capacity',
};

function launchGaveUpTheme(reason: string): FailureTheme {
  return LAUNCH_GAVE_UP_THEMES[reason] ?? failureTheme(reason);
}

/**
 * The empty-tags ledger's recorded WHY tag → cluster theme, for the
 * tags that name a cause the theme vocabulary can act on
 * (metrics/empty-tags.jsonl `job.empty-tag.v1` rows — the daemon's
 * empty-tag-sync job and `phm jobs empty --record` classify each
 * job's log tail into the closed five-tag vocabulary of
 * src/core/fleet/empty-tags.ts). `pool_cap` — the classifier's
 * usage-out/lane-held verdict: a model limit, quota wall or held
 * window — is capacity evidence the `lambdaPressure` routing patch
 * exists for, so it re-themes a generic 'empty' failure to
 * 'capacity'. `blocked` (a missing file, tool, permission, repo rule,
 * sign-in or dependency), `already_done` and `no_change_needed` name
 * causes no patch target covers — the 'empty' overlay already tells
 * an already-done run to prove it with file and line — and `unknown`
 * is the classifier's own could-not-classify bucket, so none of them
 * join: the recorded theme stands, matching the launch give_up map's
 * fallback rule.
 */
const EMPTY_TAG_THEMES: Readonly<Record<string, FailureTheme>> = {
  pool_cap: 'capacity',
};

/**
 * The merge queue's standing blocker stage → cluster theme, for the
 * stages that name a cause the theme vocabulary can act on
 * (`foldMergeQueueStages` over metrics/merge-events.jsonl — the queue's
 * own blocker vocabulary, src/core/fleet/merge-queue-status.ts's
 * MergeQueueBlocker). `review` — the queue's recorded review-required
 * block — is the same review-bounce evidence the cross-review joins
 * read, reached through the pipeline's own sampler when the review
 * ledger never wrote a verdict row; `required_checks` and `conflict`
 * are recorded CI/merge-gate failures the 'checks' overlay addresses —
 * the same theme `failureTheme` gives the conflict word. `queue` (the
 * PR stood admitted with no blocker recorded) and `other` (a blocker
 * outside the vocabulary) name no theme-vocabulary cause and never
 * join: the recorded theme stands, matching the empty-tag map's
 * fallback rule.
 */
const MERGE_QUEUE_STAGE_THEMES: Readonly<Record<string, FailureTheme>> = {
  review: 'review',
  required_checks: 'checks',
  conflict: 'checks',
};

/**
 * The checks-gate hold codes a cross-review `kind:'decision'` row can
 * carry (src/core/fleet/cross-review.ts DecisionCode): the checks
 * gate's own unreadable/stale/missing/not-successful verdicts and the
 * tier1 lane's full-suite wait. A `hold` decision carrying one is
 * recorded CI-gate evidence — the merge pipeline's verdict that no
 * green head stood — the same 'checks' theme the merge-events
 * check-failure join reads, extended to the gates that fire without
 * an observed `check_observed` failure conclusion (a PR whose checks
 * never ran, went stale or could not be read records no failure for
 * mergeQueueCheckKeys to find).
 */
const CROSS_REVIEW_DECISION_CHECKS_HOLD_CODES: ReadonlySet<string> = new Set([
  'checks-unreadable', 'checks-stale', 'checks-missing', 'checks-not-successful', 'tier1-full-ci-missing',
]);

/**
 * The tier1-verify deterministic failure codes a `reject` decision's
 * `tier1-failed` lead code accompanies (src/core/fleet/tier1-verify.ts
 * Tier1FailureCode, plus the lead code itself): test-tamper and the
 * regression-* quality gates are verification evidence the 'checks'
 * overlay addresses, not a reviewer verdict.
 */
const CROSS_REVIEW_DECISION_TIER1_FAILURES: ReadonlySet<string> = new Set([
  'tier1-failed', 'test-tamper', 'regression-too-large', 'regression-tests-shrink', 'regression-untested',
]);

/**
 * The cross-review decision record's merge action + reason codes →
 * cluster theme, for the recorded gate verdicts that name a cause the
 * theme vocabulary can act on. The `kind:'decision'` rows are the
 * merge pipeline's own recorded action on the PR — the deterministic
 * decideCrossReview verdict journaled beside every review — evidence
 * the review-verdict and merge-events joins cannot see: a `reject`
 * action's `verdict-reject`/`review:*` codes are the same
 * review-bounce evidence the verdict map reads, plus
 * `tier1-semantic-reject`/`semantic:*` — the second-pass semantic
 * review's reject while the primary verdict approved, a shape the
 * verdict map cannot express — while its `tier1-failed`/tier1 failure
 * codes are deterministic verification failures ('checks'); a `hold`
 * action carrying a checks-gate code is recorded CI-gate evidence
 * ('checks'). Escalate, re-review and enable-auto-merge actions,
 * kill-switch/paused/invalid-head holds, review-failed holds and
 * every unmapped code return null — pipeline and
 * reviewer-infrastructure states are evidence about the gate, never
 * the producer's failure, so they never join.
 */
export function crossReviewDecisionTheme(action: string, codes: readonly string[]): FailureTheme | null {
  if (action === 'reject') {
    if (codes.some((c) => c === 'verdict-reject' || c === 'tier1-semantic-reject' || c.startsWith('review:') || c.startsWith('semantic:'))) return 'review';
    if (codes.some((c) => CROSS_REVIEW_DECISION_TIER1_FAILURES.has(c))) return 'checks';
    return null;
  }
  if (action === 'hold' && codes.some((c) => CROSS_REVIEW_DECISION_CHECKS_HOLD_CODES.has(c))) return 'checks';
  return null;
}

/**
 * The publish receipt's recorded verdict class. reap-one.sh's RESULT-line
 * fold emits a closed set — `pr`, `archived`, `empty`, `denied`, `unknown`
 * — plus `abort_<word>` gate refusals (`abort_secret_shape` the
 * secret-shape gate among them), so the producer vocabulary sits inside
 * one bounded lowercase label shape — the same shape
 * src/core/router/outcomes.ts applies for `publish_class`. `denied`
 * and `abort_*` mean produced work never became a PR — a terminal
 * refusal, not a pending attempt — while `pr`/`archived`/`empty`/
 * `unknown` stay non-failure (a PR is a success; the rest are
 * non-refusal or unknown publish outcomes).
 */
const PUBLISH_CLASS = /^[a-z][a-z0-9_-]{0,63}$/;

/** Whether the row is a publish-station receipt under the outcome fold's predicate. */
function isPublishReceipt(state: string, event: string): boolean {
  return state === 'PUBLISHED' ||
    ((event === 'publish' || event === 'published') && state !== 'MERGED' && state !== 'CLOSED');
}

/** The publish station's recorded refusal verdicts — `denied` and `abort_*`. */
function publishRefused(cls: string): boolean {
  return cls === 'denied' || cls.startsWith('abort_');
}

/**
 * The jobs ledger's own provider-wall receipts — the fleet's recorded
 * proof a run died on a provider wall, mirrored from the producers the
 * router outcome fold reads (src/core/router/outcomes.ts): the
 * session-handoff advisory's `rate-limit` verdict (contrib/mac/
 * session_handoff.py — a run attempt's log tail matched a usage-limit
 * pattern AND the attempt failed or produced no usable work) and the
 * autobackoff scanners' `autobackoff_hold` receipts (contrib/mac/
 * dispatchd.py — a confirmed usage/quota or auth wall hold, written
 * only after the run's outcome was proven failed or workless). Both
 * are per-job post-hoc cause evidence, never terminal rows: they mint
 * no job fact themselves but re-theme a failed job whose recorded
 * theme is still generic. The advisory's `quota-exhausted` verdict is
 * a pending-job market decision about dispatch, not a run failure,
 * and the slot-throttle `pool` rows are scan-time log-tail detections
 * that fire on recovered and in-flight runs alike — neither joins.
 */
const HANDOFF_SCHEMA = 'session-failover.v1';
const HANDOFF_EVENT = 'session_handoff_advisory';
const WALL_HOLD_EVENT = 'autobackoff_hold';
/** The bounded pattern-id shape every producer hold row carries (the router fold's LEDGER_LABEL). */
const WALL_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

/** Whether the row is one of the jobs ledger's recorded provider-wall receipts. */
function providerWallReceipt(row: Record<string, unknown>, event: string): boolean {
  if (event === HANDOFF_EVENT) return row['schema'] === HANDOFF_SCHEMA && row['trigger'] === 'rate-limit';
  if (event === WALL_HOLD_EVENT) {
    const pattern = row['pattern'];
    return typeof pattern === 'string' && WALL_PATTERN.test(pattern);
  }
  return false;
}

/**
 * Fold ledger text (jobs.jsonl rows, or the synthetic rows
 * dispatchEventOutcomeRows derives from the dispatch event log and
 * terminationOutcomeRows derives from the reaper's termination journals)
 * into one
 * fact per job inside (now - windowMs, now]. Rows that are not job outcomes never
 * count — declined launches (`launched:false`), node-pool and session-pool
 * producer rows (a different ledger dialect whose `outcome:'failed'` finish
 * receipts would otherwise read as fleet failures), RQ-BATCH session
 * wrappers (members carry their own job ids) and member `task_outcome`
 * rows (batch-session bookkeeping whose `outcome` word requeues the line,
 * never a lifecycle verdict) — the same exclusions the sibling
 * jobs-ledger folds (metrics/reward-feed, router/outcomes, retro feed)
 * apply.
 * A dispatchd `event:'finish'` receipt also counts as failed on its own
 * recorded evidence — a nonzero exit status, a pool error or a classified
 * cause label (finishReceiptFailed), or an `empty:true` flag that does not
 * carry the producer's `no_diff` verdict (emptyFinishClass: the recorded
 * `empty_class` wins, rows predating the field re-derive from the same
 * `exit_code`/`pool_error` evidence `classify_empty` reads) — the solo
 * job's only terminal record when no PR publishes; a clean exit-0 finish
 * with a diff stays in flight, and so does the legitimate no-op empty the
 * classifier calls "never a failure" — it folds to nothing rather than
 * minting an `empty`-theme failure the prompt overlay cannot fix.
 * A `launch_failed` receipt whose `action` is `give_up` counts the same
 * way — the bounded launch retry budget spent or the failure permanent,
 * the ready line dropped, the job's only terminal record when the
 * launcher itself kept dying (launchGaveUp). Its `reason` label feeds
 * the theme through the closed launch_precheck vocabulary
 * (launchGaveUpTheme): provider, host and local-backend exhaustion map
 * to `capacity`, `launch_timeout` reaches `timeout`, and the rest stay
 * `other`. `retry` receipts are transient backoff and `launch_terminal`
 * rows are queue machinery beside the classified receipt — neither is a
 * verdict, so neither joins.
 * The publish station's recorded verdict joins the same way the outcome
 * fold's `publish_class` does: every in-window publish receipt contributes
 * its newest recognized `class`, and a `denied`/`abort_*` refusal — produced
 * work that never became a PR — counts the job failed when no merge or
 * earlier failure already stands. The refusal's class label feeds the
 * reason theme, so `abort_timeout` themes timeout and `abort_quota`
 * capacity like the finish-receipt causes do.
 * Newest terminal row wins, except that a
 * merge is final — unless revert evidence (reverted:true, a reverted_at /
 * revertedAt stamp, or a revert/reverted event or phase name, the vocabulary
 * the sibling outcome folds share) is stamped at or after the merge, in which
 * case the merge did not hold and the job reads as failed. A non-terminal row
 * can still carry revert evidence; rows without a job id or a stamp in the
 * window, and torn lines, are skipped.
 *
 * `breakagePrKeys` is the standing set (`owner/repo#n`) of PRs a red-master
 * incident recorded as the culprit — `redMasterBreakageKeys` over
 * metrics/red-master.jsonl, the same keys `learnFleetOutcomes` joins. The
 * merge pipeline fixes master forward, so the breakage leaves no revert
 * row and no REVERTED verdict: without the set a merged-then-broke-master
 * job reads merged forever and its failure never clusters. When the caller
 * supplies a non-empty set, every in-window row's pull-URL fields feed a
 * prKey -> job-id claim pass, and a merged job whose verdict row names
 * exactly one PR key claimed by that job alone and standing in the set
 * reads as failed — the same unambiguous-claim rule the sibling outcome
 * folds apply. The set carries no timestamp, so the merge's own stamp
 * stays the fact's `at`; the theme is 'checks' — the incident is
 * default-branch check breakage, the failure mode the checks overlay
 * addresses. Jobs an inline revert already flipped keep that evidence's
 * theme, and a contested or foreign claim never resolves. Absent, empty
 * or unmatched keys change nothing.
 *
 * `reviewRejects` is the standing per-PR map (`owner/repo#n` -> the
 * recorded reject verdict's timestamp in ms) `foldCrossReviews` resolves
 * over <ashlr>/fleet/cross-review.jsonl — the same ledger and claim rule
 * the outcome fold's `cross_review` join reads. A PR closed unmerged
 * after its newest recorded review verdict was `reject` is the fleet's
 * review-bounce failure: without the join it reads `other` beside every
 * unexplained close, and the cluster's prompt overlay cannot tell a
 * reviewer rejection from an operator close. When the caller supplies a
 * non-empty map, a failed job whose standing terminal verdict was an
 * unmerged close/reject (`unmergedClose`), whose own theme is still
 * 'other' — a recorded timeout, empty, capacity, checks or format cause
 * always wins — whose verdict row names exactly one PR key claimed by
 * that job alone, and whose claimed PR's newest verdict is a reject
 * stamped at or before the job's terminal stamp reads theme 'review'.
 * The verdict's `at` orders causality the same way the revert stamp does:
 * a reject recorded after the close cannot have caused it, an undated
 * verdict orders nothing and never joins, and `approve`, `failed` and
 * `skipped` outcomes are non-rejections. Merged jobs are untouched — a
 * PR that landed after review iteration is not a failure — and a
 * contested or foreign claim never resolves. Absent, empty or unmatched
 * keys change nothing.
 *
 * `mergeCheckKeys` is the standing per-PR set (`owner/repo#n`) of PRs
 * whose merge-events ledger rows recorded at least one `check_observed`
 * failure conclusion — `mergeQueueCheckKeys` over
 * <runs>/metrics/merge-events.jsonl, the same `foldMergeEvents` collapse
 * the outcome fold's `merge_queue` join reads. A PR the merge queue's
 * sampler watched go red and that was then closed unmerged is the
 * fleet's checks-bounce failure: without the join it reads `other`
 * beside every unexplained close, and the cluster's prompt overlay
 * cannot tell a red-CI close from an operator close. The same claim
 * rule applies: a failed job whose standing terminal verdict was an
 * unmerged close/reject (`unmergedClose`), whose own theme is still
 * 'other' — a recorded cause always wins — whose verdict row names
 * exactly one PR key claimed by that job alone, and whose claimed PR
 * stands in the set reads theme 'checks'. The evidence carries no
 * per-failure timestamp, so like the breakage set the job's own stamp
 * stays `at`; a recorded review reject keeps its 'review' theme
 * because the review join runs first, merged jobs are untouched, and a
 * contested or foreign claim never resolves. Absent, empty or
 * unmatched keys change nothing.
 *
 * `reviewDecisions` is the standing per-PR map (`owner/repo#n` ->
 * {at, theme}) `crossReviewDecisionThemes` resolves over the same
 * <ashlr>/fleet/cross-review.jsonl ledger — the `kind:'decision'`
 * rows' merge actions and reason codes mapped through
 * crossReviewDecisionTheme. A PR the merge pipeline recorded
 * rejecting on review or semantic grounds, failing tier1
 * verification, or holding on a checks-gate code is a gate-verdict
 * failure the terminal row and the review-verdict/merge-events joins
 * cannot always name: the semantic-pass reject leaves the primary
 * verdict 'approve', the tier1 failure is deterministic assessment
 * evidence, and a checks hold on missing/stale/unreadable checks
 * records no `check_observed` failure conclusion. The same claim rule
 * applies: a failed job whose standing verdict was an unmerged
 * close/reject (`unmergedClose`), whose theme is still 'other' — a
 * recorded cause always wins, and the review and merge-queue joins
 * already claimed theirs — whose verdict row names exactly one PR key
 * claimed by that job alone, and whose claimed PR's newest dated
 * decision stamped at or before the job's terminal stamp carries a
 * mapped theme reads that theme. Undated or unmapped decisions never
 * join (the map builder drops them), merged jobs are untouched, and a
 * contested or foreign claim never resolves. Absent, empty or
 * unmatched decisions change nothing.
 *
 * `revertedPrKeys` is the standing `owner/repo#n` revert set the
 * sibling outcome consumers join — `improve/reverted.ts`'s
 * `revertedPrKeys()` union of the outcome ledger's reverted outcomes,
 * cloud tasks' `outcome.revertedBy`, the `improve/revert-outcomes.jsonl`
 * scan detections (`phm fleet reverts --record`, reverts only git
 * history proves), the daemon's post-merge observation ledger's
 * git-revert detections and the authority ledger's chain-verified
 * `merge:landed`/`revert:landed` evidence index. Those sources exist
 * precisely because a
 * reverted merge leaves no jobs.jsonl row for the original job — a
 * hand-landed revert commit or a revert PR that never wrote a jobs row
 * is invisible to the in-ledger revert evidence, so without the join a
 * merged-then-reverted job reads merged forever and its failure never
 * clusters. A merged job whose verdict row names exactly one PR key
 * claimed by that job alone and standing in the set reads as failed —
 * the same unambiguous-claim rule the breakage and review joins apply.
 * The set carries no per-revert timestamp the fold can order, so the
 * merge's own stamp stays `at`, and the theme is 'checks' — the same
 * theme the fold's own 'reverted' fallback produces (`failureTheme`
 * maps the revert word to checks): recorded evidence the merge failed
 * verification downstream, the failure mode the checks overlay
 * addresses. A re-landed change is already absent from the standing
 * set upstream (`standingRevertKeys` keeps only newest records with no
 * `relandedBy`), jobs an inline revert already flipped keep that
 * evidence's theme, and a contested or foreign claim never resolves.
 * Absent, empty or unmatched keys change nothing.
 *
 * `mergeQueueStages` is the standing per-PR map (`owner/repo#n` ->
 * {at, theme}) `mergeQueueStageThemes` resolves over the same
 * <runs>/metrics/merge-events.jsonl ledger — the merge queue's own
 * blocker stage replayed through `foldMergeQueueStages` (the same
 * mergeQueueStatus transition rules the fleet's status reader applies)
 * and mapped through MERGE_QUEUE_STAGE_THEMES. The check-failure join
 * above sees only `check_observed` failure conclusions; the queue's
 * recorded `blocked` reasons and `conflict` rows are merge-pipeline
 * evidence that never reached it: a PR the sampler watched sit
 * review-blocked, checks-blocked or conflicted and that was then closed
 * unmerged is the same bounce failure, and without this join it reads
 * `other` beside every unexplained close. The same claim rule applies:
 * a failed job whose standing verdict was an unmerged close/reject
 * (`unmergedClose`), whose theme is still 'other' — a recorded cause
 * always wins, and the review, check-failure and decision joins already
 * claimed theirs — whose verdict row names exactly one PR key claimed
 * by that job alone, and whose claimed PR's standing stage carries a
 * mapped theme stamped at or before the job's terminal stamp reads that
 * theme. A stage that began after the close cannot have caused it,
 * `queue`/`other` stages and withheld contradictory evidence never
 * join, merged jobs are untouched, and a contested or foreign claim
 * never resolves. Absent, empty or unmatched stages change nothing.
 *
 * `emptyTags` is the standing per-job map (`job id` -> recorded tag)
 * `foldEmptyTags` resolves over <runs>/metrics/empty-tags.jsonl — the
 * `job.empty-tag.v1` rows the daemon's empty-tag-sync job and
 * `phm jobs empty --record` append, each the fleet's post-hoc
 * diagnosis of an empty finish classified from the job's log tail.
 * The tag is first-write-wins per job and describes the empty
 * episode, never the standing verdict — a job tagged `pool_cap` that
 * later retried into a merge still carries it — so the join touches
 * only a failed job whose recorded theme is still the generic
 * 'empty' bucket: the fold knows the run produced no publishable diff
 * but not why, and `pool_cap` — the classifier's usage-out/lane-held
 * verdict, a model limit or quota wall — names the capacity cause the
 * lambdaPressure routing patch exists for, re-theming the failure to
 * 'capacity'. Every other recorded theme — a specific cause, an
 * 'other' close the standing-verdict joins may still claim, and every
 * merged job — keeps its verdict, and the tags that name no
 * theme-vocabulary cause (`blocked`, `already_done`,
 * `no_change_needed`, `unknown`) never join. Absent, empty or
 * unmatched tags change nothing.
 *
 * The jobs ledger's own provider-wall receipts join without any caller
 * argument — they are rows of the same texts the fold already parses.
 * The session-handoff advisory's `rate-limit` verdict (schema
 * `session-failover.v1`, trigger `rate-limit` — a run attempt's log
 * tail matched a usage-limit pattern AND the attempt failed or produced
 * no usable work) and the autobackoff scanners' `autobackoff_hold`
 * receipts (a bounded pattern id — the confirmed usage/quota or auth
 * wall hold written only after the run's outcome was proven failed or
 * workless) mark their job in the fold's wall set. Like the empty-tag
 * join they are per-job post-hoc cause evidence the fold cannot order
 * against the terminal stamp — the scanners write after the run ends —
 * so they re-theme only the generic buckets: a failed job still
 * reading 'other' or 'empty' takes 'capacity', the failure mode the
 * lambdaPressure routing patch exists for, while every specific
 * recorded theme keeps its verdict, merged jobs are untouched (a
 * retried-into-merge job's wall is episode evidence), and the
 * publish-gate refusals minted last keep their own class themes. The
 * advisory's `quota-exhausted` verdict — a pending-job market decision
 * about dispatch, not a run failure — and the slot-throttle `pool`
 * rows — scan-time log-tail detections that fire on recovered and
 * in-flight runs alike — never join.
 */
export function foldOutcomes(
  texts: readonly (string | null)[], now: number, windowMs: number,
  breakagePrKeys?: ReadonlySet<string> | null,
  reviewRejects?: ReadonlyMap<string, number> | null,
  mergeCheckKeys?: ReadonlySet<string> | null,
  reviewDecisions?: ReadonlyMap<string, ReviewDecisionTheme> | null,
  revertedPrKeys?: ReadonlySet<string> | null,
  emptyTags?: ReadonlyMap<string, string> | null,
  mergeQueueStages?: ReadonlyMap<string, MergeQueueStageTheme> | null,
): Map<string, JobFact> {
  const jobs = new Map<string, JobFact>();
  const reverts = new Map<string, { at: number; theme: FailureTheme }>();
  const publishes = new Map<string, { at: number; cls: string; lane: string | null; tier: string | null }>();
  // Jobs whose retained rows recorded a provider-wall receipt — the
  // session-handoff advisory's rate-limit verdict or an autobackoff
  // hold — per-job post-hoc cause evidence the re-theme pass below
  // joins like the empty tags.
  const walls = new Set<string>();
  // The standing-ledger joins run only when the caller supplies non-empty
  // evidence — absent evidence changes nothing, matching the sibling folds.
  const breakKeys = breakagePrKeys != null && breakagePrKeys.size > 0 ? breakagePrKeys : null;
  const rejectKeys = reviewRejects != null && reviewRejects.size > 0 ? reviewRejects : null;
  const checkKeys = mergeCheckKeys != null && mergeCheckKeys.size > 0 ? mergeCheckKeys : null;
  const decisionKeys = reviewDecisions != null && reviewDecisions.size > 0 ? reviewDecisions : null;
  const revertKeys = revertedPrKeys != null && revertedPrKeys.size > 0 ? revertedPrKeys : null;
  const tagMap = emptyTags != null && emptyTags.size > 0 ? emptyTags : null;
  const stageMap = mergeQueueStages != null && mergeQueueStages.size > 0 ? mergeQueueStages : null;
  const needsClaims = breakKeys !== null || rejectKeys !== null || checkKeys !== null || decisionKeys !== null || revertKeys !== null || stageMap !== null;
  const claims = needsClaims ? new Map<string, Set<string>>() : null;
  const verdictPrKeys = needsClaims ? new Map<string, string | null>() : null;
  for (const text of texts) {
    for (const line of (text ?? '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { continue; }
      if (!isPlainRecord(raw)) continue;
      if (raw['launched'] === false) continue;
      const id = firstLedgerString(raw, LEDGER_JOB_KEYS);
      if (id === null || id.startsWith(BATCH_SESSION_PREFIX) || isNodePoolLedgerRow(raw)) continue;
      const event = (firstLedgerString(raw, LEDGER_EVENT_KEYS) ?? '').toLowerCase();
      // task_outcome rows are batch-session bookkeeping, not lifecycle
      // evidence: the member's `outcome` word is its BRIDGE_NOTES verdict —
      // done/skipped hand the member to its own publish while
      // failed/deferred/unreported requeue the line to ready.tsv — so
      // 'failed' names an attempt that goes back to the queue, never a
      // terminal job state. The member's real outcome arrives on its own
      // launch/finish/publish/reconciler rows; the same exclusion the retro
      // feed, the router outcome fold and outcome-learning apply.
      if (event === 'task_outcome') continue;
      const at = tsOf(raw);
      if (at === null || at > now || at <= now - windowMs) continue;
      // Every in-window row's pull-URL fields feed the standing-breakage
      // claim pass — the same breadth the sibling folds collect, so a PR
      // a job's publish receipt named still counts as claimed when its
      // verdict row repeats or drops the URL.
      const prKeys = claims === null ? null : rowPrKeys(raw);
      if (claims !== null && prKeys !== null) {
        for (const key of prKeys) {
          const set = claims.get(key) ?? new Set<string>();
          set.add(id);
          claims.set(key, set);
        }
      }
      const revertTs = revertTsOf(raw, at);
      if (revertTs !== null && revertTs <= now) {
        const prev = reverts.get(id);
        if (prev === undefined || revertTs > prev.at) {
          reverts.set(id, { at: revertTs, theme: failureTheme(firstLedgerString(raw, REASON_KEYS) ?? 'reverted') });
        }
      }
      const state = stateOf(raw);
      // Publish receipts are non-terminal rows, so they are collected before
      // the merged/failed gate below skips them — the same predicate and
      // bounded class shape the outcome fold applies for publish_class.
      // Newest stamp wins; a same-stamp later row replaces it (file order).
      if (isPublishReceipt(state, event)) {
        const cls = raw['class'];
        if (typeof cls === 'string' && PUBLISH_CLASS.test(cls)) {
          const prevPub = publishes.get(id);
          if (prevPub === undefined || at >= prevPub.at) {
            publishes.set(id, { at, cls, lane: firstLedgerString(raw, LEDGER_LANE_KEYS), tier: firstLedgerString(raw, TIER_KEYS) });
          }
        }
      }
      // Provider-wall receipts are per-job post-hoc cause evidence like
      // the publish and revert receipts — collected before the terminal
      // gate because the rows themselves never mint a job fact.
      if (providerWallReceipt(raw, event)) walls.add(id);
      const merged = state === 'MERGED' || event === 'merged';
      const gaveUp = launchGaveUp(raw, event);
      const failed = !merged && (FAILED_STATES.has(state) || FAILED_STATES.has(event.toUpperCase()) || emptyIsFailure(raw) || finishReceiptFailed(raw, event) || gaveUp);
      if (!merged && !failed) continue;
      const prev = jobs.get(id);
      if (prev?.merged || (prev && prev.at > at)) continue;
      // A finish receipt with no classified label still names its cause when
      // the exit status is the watchdog's 124 — dispatchd's own
      // classify_empty_failure labels exactly that `launch_timeout`, but only
      // on empty finishes, so a killed job that produced a diff would
      // otherwise theme 'other' beside the REAP verdict's 'timeout'.
      const finishTimeout = event === 'finish' && FINISH_EXIT_KEYS.some((key) => raw[key] === 124);
      const reason = firstLedgerString(raw, REASON_KEYS) ?? (raw['empty'] === true ? 'empty' : finishTimeout ? 'timeout' : state.toLowerCase());
      // The standing verdict's own close/reject vocabulary marks the only
      // failure shape the recorded review-reject join may re-theme — a
      // timeout, empty or publish refusal keeps its recorded theme.
      const unmergedClose = failed && (state === 'CLOSED' || state === 'REJECTED' || event.toUpperCase() === 'CLOSED' || event.toUpperCase() === 'REJECTED');
      jobs.set(id, {
        engine: laneEngine(firstLedgerString(raw, LEDGER_LANE_KEYS)) ?? prev?.engine ?? null,
        tier: (firstLedgerString(raw, TIER_KEYS) ?? prev?.tier ?? 'unknown').toLowerCase().slice(0, 24),
        at,
        merged,
        failed,
        theme: gaveUp ? launchGaveUpTheme(reason) : failureTheme(reason),
        unmergedClose,
      });
      // The standing verdict row's own single PR key is what the
      // standing-breakage join binds to — a verdict naming several or no
      // PRs stays unresolvable, the same rule the sibling folds apply.
      if (verdictPrKeys !== null) {
        verdictPrKeys.set(id, prKeys !== null && prKeys.size === 1 ? prKeys.values().next().value ?? null : null);
      }
    }
  }
  // A merge is final only while it holds: revert evidence stamped at or after
  // the merge means the merged work did not hold, so the job reads as failed —
  // the same verdict a REVERTED row carries, arriving late. A revert stamped
  // before the merge is a re-land and leaves the merge held. A second merge
  // row after a revert stays hidden by the merge-final rule above; the fold
  // cannot verify a re-land it never sees.
  for (const [id, revert] of reverts) {
    const job = jobs.get(id);
    if (job !== undefined && job.merged && revert.at >= job.at) {
      job.merged = false;
      job.failed = true;
      job.theme = revert.theme;
      job.at = revert.at;
    }
  }
  // The red-master journal is the merge pipeline's own record of merges
  // that broke the default branch — a fix-forward resolution leaves no
  // revert row and no REVERTED verdict, so without the standing culprit
  // set a merged-then-broke-master job reads merged forever. A merged job
  // whose verdict row's pull URL is claimed by exactly that job and whose
  // `owner/repo#n` key stands in the set reads as failed, the same
  // verdict outcome-learning records as breakage:1; the set has no
  // timestamp, so the merge's own stamp stays `at` and the theme is
  // 'checks' — default-branch check breakage. Jobs an inline revert
  // already flipped keep that evidence's theme, and a contested or
  // foreign claim never resolves — the rule the sibling folds apply.
  if (breakKeys !== null) {
    for (const [id, job] of jobs) {
      if (!job.merged) continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size === 1 && claimants.has(id) && breakKeys.has(prKey)) {
        job.merged = false;
        job.failed = true;
        job.theme = 'checks';
      }
    }
  }
  // The standing revert sets are the fleet's own record that a merge did
  // not hold — the outcome ledger's reverted outcomes, cloud tasks'
  // `outcome.revertedBy`, the revert-outcomes scan detections, the
  // daemon's post-merge observations and the authority ledger's
  // chain-verified revert:landed evidence (improve/reverted.ts's
  // revertedPrKeys union). Those sources exist because a reverted merge
  // often leaves no jobs.jsonl row for the original job — a hand-landed
  // revert commit or a revert PR that never wrote one — so without the
  // join a merged-then-reverted job reads merged forever and its failure
  // never clusters. A merged job whose verdict row's pull URL is claimed
  // by exactly that job and whose `owner/repo#n` key stands in the set
  // reads as failed, the same verdict outcome-learning records as a
  // reverted merge; the set carries no timestamp, so the merge's own
  // stamp stays `at` and the theme is 'checks' — the same theme the
  // fold's own 'reverted' fallback produces: recorded evidence the merge
  // failed verification downstream. Jobs an inline revert already
  // flipped keep that evidence's theme, a re-landed change is already
  // absent from the standing set upstream, and a contested or foreign
  // claim never resolves — the rule the sibling folds apply.
  if (revertKeys !== null) {
    for (const [id, job] of jobs) {
      if (!job.merged) continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size === 1 && claimants.has(id) && revertKeys.has(prKey)) {
        job.merged = false;
        job.failed = true;
        job.theme = 'checks';
      }
    }
  }
  // The cross-review ledger is the fleet's own record of independent
  // review verdicts — a PR the reviewer rejected and the pipeline then
  // closed unmerged is a review-bounce failure the terminal row alone
  // cannot name: its state reads CLOSED and its reason is usually the
  // bare word, so the fold would theme it 'other' beside every
  // unexplained close. A failed job whose standing verdict was an
  // unmerged close/reject, whose theme is still 'other' (a recorded
  // cause always wins), whose verdict row's pull URL is claimed by
  // exactly that job, and whose claimed PR's newest recorded verdict is
  // a reject stamped at or before the job's terminal stamp reads theme
  // 'review' — the failure mode the review overlay addresses. Merged
  // jobs are untouched (a PR that landed after review iteration is not
  // a failure), non-close failures keep their recorded theme, and a
  // contested or foreign claim, an approve/failed/skipped verdict or a
  // reject recorded after the close never resolves.
  if (rejectKeys !== null) {
    for (const [id, job] of jobs) {
      if (!job.failed || !job.unmergedClose || job.theme !== 'other') continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size !== 1 || !claimants.has(id)) continue;
      const rejectedAt = rejectKeys.get(prKey);
      if (rejectedAt === undefined || rejectedAt > job.at) continue;
      job.theme = 'review';
    }
  }
  // The merge-events ledger is the merge pipeline's own record of the
  // PRs it sampled: a `check_observed` failure conclusion is the head
  // rollup going red inside the queue's required-check gate. A PR that
  // went red there and was then closed unmerged is a checks-bounce
  // failure the terminal row alone cannot name — its state reads
  // CLOSED and its reason is usually the bare word, so the fold would
  // theme it 'other' beside every unexplained close. A failed job
  // whose standing verdict was an unmerged close/reject, whose theme
  // is still 'other' (a recorded cause always wins, and a review
  // reject already claimed 'review' above), whose verdict row's pull
  // URL is claimed by exactly that job, and whose claimed PR recorded
  // a check failure reads theme 'checks' — the failure mode the checks
  // overlay addresses. The fold keeps no per-failure timestamp, so the
  // job's own stamp stays `at`; merged jobs are untouched, and a
  // contested or foreign claim never resolves.
  if (checkKeys !== null) {
    for (const [id, job] of jobs) {
      if (!job.failed || !job.unmergedClose || job.theme !== 'other') continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size !== 1 || !claimants.has(id)) continue;
      if (checkKeys.has(prKey)) job.theme = 'checks';
    }
  }
  // The cross-review decision rows are the merge pipeline's own
  // recorded gate verdicts on the PR — a `reject` action's
  // review/semantic codes or tier1 failure codes, a `hold` action's
  // checks-gate codes — the merge-action evidence the review-verdict
  // and merge-events joins cannot see: a semantic-pass reject leaves
  // the primary verdict 'approve', a tier1 failure is deterministic
  // assessment evidence, and a checks hold on missing/stale/unreadable
  // checks records no `check_observed` failure. A failed job whose
  // standing verdict was an unmerged close/reject, whose theme is
  // still 'other' (a recorded cause always wins, and the review and
  // merge-queue joins already claimed theirs), whose verdict row's
  // pull URL is claimed by exactly that job, and whose claimed PR's
  // newest dated decision stamped at or before the job's terminal
  // stamp carries a mapped theme reads that theme. Undated or unmapped
  // decisions never join (the map builder drops them), merged jobs are
  // untouched, and a contested or foreign claim never resolves.
  if (decisionKeys !== null) {
    for (const [id, job] of jobs) {
      if (!job.failed || !job.unmergedClose || job.theme !== 'other') continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size !== 1 || !claimants.has(id)) continue;
      const decision = decisionKeys.get(prKey);
      if (decision === undefined || decision.at > job.at) continue;
      job.theme = decision.theme;
    }
  }
  // The merge-events ledger's standing queue-blocker stage is the merge
  // pipeline's own recorded verdict on why the PR never landed — the
  // `blocked` reasons and `conflict` rows the check-failure join cannot
  // see. A failed job whose standing verdict was an unmerged
  // close/reject, whose theme is still 'other' (a recorded cause always
  // wins, and the review, check-failure and decision joins already
  // claimed theirs), whose verdict row's pull URL is claimed by exactly
  // that job, and whose claimed PR's standing stage maps to a theme
  // stamped at or before the job's terminal stamp reads that theme —
  // the same ordering rule the review-reject and decision joins apply:
  // a stage that began after the close cannot have caused it. Merged
  // jobs are untouched, and a contested or foreign claim never
  // resolves.
  if (stageMap !== null) {
    for (const [id, job] of jobs) {
      if (!job.failed || !job.unmergedClose || job.theme !== 'other') continue;
      const prKey = verdictPrKeys?.get(id) ?? null;
      if (prKey === null) continue;
      const claimants = claims?.get(prKey);
      if (claimants?.size !== 1 || !claimants.has(id)) continue;
      const stage = stageMap.get(prKey);
      if (stage === undefined || stage.at > job.at) continue;
      job.theme = stage.theme;
    }
  }
  // The empty-tags ledger is the fleet's recorded WHY for jobs that
  // ended empty — but the tag describes the empty episode, never the
  // standing verdict, so it joins only a failed job whose theme is
  // still the generic 'empty' bucket: the fold knows the run produced
  // no publishable diff but not why. A recorded `pool_cap` tag — the
  // classifier's usage-out/lane-held verdict, a model limit or quota
  // wall — names the capacity cause the lambdaPressure routing patch
  // exists for and re-themes the failure; every other tag leaves the
  // recorded theme standing (EMPTY_TAG_THEMES' fallback rule), a
  // specific recorded cause always wins, and merged jobs are
  // untouched — a stale tag on a retried-into-merge job is episode
  // evidence, never a verdict.
  if (tagMap !== null) {
    for (const [id, job] of jobs) {
      if (!job.failed || job.theme !== 'empty') continue;
      const tag = tagMap.get(id);
      const theme = tag === undefined ? undefined : EMPTY_TAG_THEMES[tag];
      if (theme !== undefined) job.theme = theme;
    }
  }
  // The jobs ledger's own provider-wall receipts — the session-handoff
  // advisory's rate-limit verdicts and the autobackoff scanners'
  // confirmed holds collected above — are the fleet's recorded proof a
  // run died on a provider wall. Like the empty-tag join they are
  // per-job post-hoc cause evidence the fold cannot order against the
  // terminal stamp (the scanners write after the run ends), so they
  // re-theme only the generic buckets: a failed job still reading
  // 'other' or 'empty' takes 'capacity' — the wall is the recorded
  // cause the lambdaPressure routing patch exists for — while every
  // specific recorded theme (timeout, checks, format, review,
  // capacity) keeps its verdict, merged jobs are untouched (a
  // retried-into-merge job's wall is episode evidence), and the
  // publish-gate refusals minted below keep their own class themes —
  // a publish denial is a gate verdict, never the run's wall.
  if (walls.size > 0) {
    for (const [id, job] of jobs) {
      if (!job.failed || (job.theme !== 'other' && job.theme !== 'empty')) continue;
      if (walls.has(id)) job.theme = 'capacity';
    }
  }
  // A publish-gate refusal is the job's terminal record when no merge or
  // earlier failure already stands: the newest recognized publish class
  // decides, so a republish's `pr`/`archived`/`empty`/`unknown` verdict
  // supersedes an earlier abort exactly like the outcome fold's
  // publish_class. A job that already merged stays merged — the merge is
  // final — and one already failed keeps its first failure's theme. The
  // refusal's class label is the reason, so abort_timeout themes timeout
  // and abort_quota capacity; lane and tier join only when the receipt
  // recorded them.
  for (const [id, pub] of publishes) {
    if (!publishRefused(pub.cls) || jobs.has(id)) continue;
    jobs.set(id, {
      engine: laneEngine(pub.lane),
      tier: (pub.tier ?? 'unknown').toLowerCase().slice(0, 24),
      at: pub.at,
      merged: false,
      failed: true,
      theme: failureTheme(pub.cls),
      unmergedClose: false,
    });
  }
  return jobs;
}

/**
 * Each engine's share of failed terminal outcomes inside the fold's own
 * window — the score's fallback rate evidence when the lane-health
 * snapshot is absent or silent on the lane. Computed from the same jobs
 * the clusters come from, so it can never outrank evidence the ledger
 * did not record; an engine null lane names no engine and gets none.
 */
function engineFailureShares(jobs: ReadonlyMap<string, JobFact>): Map<FleetEngine, number> {
  const tally = new Map<FleetEngine, { failed: number; total: number }>();
  for (const job of jobs.values()) {
    if (job.engine === null) continue;
    const t = tally.get(job.engine) ?? { failed: 0, total: 0 };
    t.total += 1;
    if (job.failed) t.failed += 1;
    tally.set(job.engine, t);
  }
  const shares = new Map<FleetEngine, number>();
  for (const [engine, t] of tally) shares.set(engine, Number((t.failed / t.total).toFixed(4)));
  return shares;
}

/** Cluster failed jobs by engine / tier / theme; worst first (failures weighted by the best available error-rate evidence: the lane's health-window rate when observed, else the engine's in-window failure share). */
export function clusterFailures(jobs: ReadonlyMap<string, JobFact>, health: LaneHealthV1 | null): ClusterSummary[] {
  const shares = engineFailureShares(jobs);
  const byKey = new Map<string, ClusterSummary>();
  for (const job of jobs.values()) {
    if (!job.failed) continue;
    const key = `${job.engine ?? 'unknown'}/${job.tier}/${job.theme}`;
    const lane = job.engine === null ? undefined : health?.lanes.find((l) => l.lane === job.engine);
    const share = job.engine === null ? null : shares.get(job.engine) ?? null;
    const cluster = byKey.get(key) ?? { key, engine: job.engine, tier: job.tier, theme: job.theme, failures: 0, laneErrorRate: lane?.errorRate ?? null, engineFailureShare: share, score: 0 };
    cluster.failures += 1;
    byKey.set(key, cluster);
  }
  for (const c of byKey.values()) c.score = Number((c.failures * (1 + (c.laneErrorRate ?? c.engineFailureShare ?? 0))).toFixed(3));
  return [...byKey.values()].sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Hypothesis synthesis (pure)
// ---------------------------------------------------------------------------

const OVERLAYS: Readonly<Record<FailureTheme, string>> = {
  timeout: 'Keep the change small and finish within the time budget: commit the smallest working slice instead of exploring further, and stop reading files you do not need.',
  empty: 'Finish with a concrete diff. If the task seems already done, say which file and line prove it; never end a run with no change and no explanation.',
  capacity: 'Prefer short, direct tool calls and avoid repeated full-file reads; capacity is scarce.',
  checks: 'Before finishing, run the repository\'s own tests and lint on the files you changed, and fix what they report; never skip or weaken a check.',
  format: 'Return exactly the requested output format, and re-read it once for well-formedness before finishing.',
  review: 'When a reviewer asks for changes on your pull request, read every point and address it in the change itself before re-proposing; never resubmit the same diff unchanged.',
  other: 'Before finishing, re-read the task and confirm each stated requirement is met by the diff.',
};

function patchFor(cluster: ClusterSummary, base: HarnessConfigV1): { target: HarnessTarget; patch: HarnessConfigPatch; statement: string } {
  const where = `${cluster.engine ?? 'unknown engine'} / ${cluster.tier}`;
  const overlay = (): { target: HarnessTarget; patch: HarnessConfigPatch; statement: string } => ({
    target: 'prompt',
    patch: { prompts: { ...base.prompts, producer: OVERLAYS[cluster.theme].slice(0, HARNESS_CONFIG_BOUNDS.maxPromptBytes) } },
    statement: `A producer prompt overlay cuts ${cluster.theme} failures (${cluster.failures} in ${PROPOSE_WINDOW_DAYS} d on ${where}).`,
  });
  const engine = cluster.engine;
  if (engine === null) return overlay();
  if (cluster.theme === 'timeout' && base.effort[engine] !== 'low') {
    const effort: HarnessEffort = 'low';
    return { target: 'effort', patch: { effort: { ...base.effort, [engine]: effort } }, statement: `Lower effort on ${engine} cuts timeouts (${cluster.failures} in ${PROPOSE_WINDOW_DAYS} d on ${where}).` };
  }
  if (cluster.theme === 'format') {
    const prev = base.sampling[engine] ?? { temperature: null, topP: null, maxOutputTokens: null };
    return { target: 'sampling', patch: { sampling: { ...base.sampling, [engine]: { ...prev, temperature: 0.2 } } }, statement: `Temperature 0.2 on ${engine} cuts malformed output (${cluster.failures} in ${PROPOSE_WINDOW_DAYS} d on ${where}).` };
  }
  if (cluster.theme === 'capacity') {
    const lambdaPressure = Math.min(HARNESS_CONFIG_BOUNDS.lambdaMax, base.routing.lambdaPressure + 0.5);
    return { target: 'routing', patch: { routing: { ...base.routing, lambdaPressure } }, statement: `Weighting lane pressure higher routes work off ${engine} when it is short of capacity (${cluster.failures} in ${PROPOSE_WINDOW_DAYS} d on ${where}).` };
  }
  return overlay();
}

/** Raw (untrusted-shaped) hypothesis for a cluster; the validator decides whether it stands. */
export function hypothesisFor(cluster: ClusterSummary, base: HarnessConfigV1, now: Date): unknown {
  const { target, patch, statement } = patchFor(cluster, base);
  const digest = createHash('sha256').update(`${cluster.key}\n${JSON.stringify(patch)}`).digest('hex').slice(0, 10);
  return {
    v: 1,
    // Content-stable id (cluster key + patch, no date): the daemon's
    // proposal sync and a later `--apply` re-derive the same hypothesis,
    // and recordHypotheses dedupes on the id — a cadence cannot fill the
    // OPEN pool with daily duplicates of one cluster.
    id: `loop-${digest}`,
    source: { kind: 'insight', ref: `learn.propose:${cluster.key}`.slice(0, 128) },
    target,
    patch,
    statement,
    metric: 'local-eval.pass-rate',
    // Percentage points of paired pass-rate lift the cluster's share of failures could plausibly buy; capped small on purpose.
    predictedDelta: Math.min(5, Math.max(1, cluster.failures / 10)),
    createdAt: now.toISOString(),
  };
}

/** Run candidates through the registry validator; keep the valid ones (≤ MAX_HYPOTHESES), report the refused. */
export function validateProposals(
  candidates: readonly { raw: unknown; clusterKey: string }[],
  base: HarnessConfigV1,
): { accepted: ProposedHypothesis[]; refused: { id: string | null; reason: string }[] } {
  const accepted: ProposedHypothesis[] = [];
  const refused: { id: string | null; reason: string }[] = [];
  const seen = new Set<string>();
  for (const { raw, clusterKey } of candidates) {
    const checked = validateHarnessHypothesis(raw);
    const id = isPlainRecord(raw) && typeof raw['id'] === 'string' ? raw['id'] : null;
    if (!checked.ok) { refused.push({ id, reason: checked.reason }); continue; }
    const h = checked.value;
    const effective = JSON.stringify(applyHarnessPatch(base, h.patch));
    if (effective === JSON.stringify(base)) { refused.push({ id: h.id, reason: 'patch changes nothing in force' }); continue; }
    if (seen.has(effective)) { refused.push({ id: h.id, reason: 'duplicates another proposal' }); continue; }
    if (accepted.length >= MAX_HYPOTHESES) { refused.push({ id: h.id, reason: `only ${MAX_HYPOTHESES} hypotheses per run` }); continue; }
    seen.add(effective);
    accepted.push({ hypothesis: h, clusterKey, exercisable: unexercisableReason(base, applyHarnessPatch(base, h.patch), LOCAL_EVAL_EXERCISABLE) === null });
  }
  return { accepted, refused };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface ProposeOptions {
  apply?: boolean;
  now?: Date;
  runsDir?: string;
  /** Lane health snapshot; null / absent = unknown. */
  laneHealth?: LaneHealthV1 | null;
  /** Ledger text overrides (tests); absent = read the runs dir. */
  jobsText?: string | null;
  /** Runs-root dispatch-events.log text override (tests); absent = read <runsDir>/dispatch-events.log. */
  eventsText?: string | null;
  /** Runs-queue job-stops.jsonl text override (tests); absent = read <runsDir>/queue/job-stops.jsonl. */
  stopsText?: string | null;
  /** Runs-queue stuck-jobs.jsonl text override (tests); absent = read <runsDir>/queue/stuck-jobs.jsonl. */
  ghostsText?: string | null;
  /**
   * Runs metrics/red-master.jsonl text override (tests); absent = read
   * <runsDir>/metrics/red-master.jsonl. The merge pipeline's recorded
   * culprit merges join the fold as failed evidence.
   */
  redMasterText?: string | null;
  /**
   * <ashlr>/fleet/cross-review.jsonl text override (tests); absent = read
   * the ledger under ashlrHome(). The recorded reject verdicts join the
   * fold as review-theme evidence on unmerged-close failures, and the
   * recorded `kind:'decision'` merge actions join as review/checks-theme
   * evidence on the same failures.
   */
  crossReviewText?: string | null;
  /**
   * Runs metrics/merge-events.jsonl text override (tests); absent = read
   * the ledger under <runsDir>/metrics/. The recorded check_observed
   * failure conclusions join the fold as checks-theme evidence on
   * unmerged-close failures, and the queue's standing blocker stages
   * (`blocked` reasons, conflicts) join as review/checks-theme evidence
   * on the same failures.
   */
  mergeEventsText?: string | null;
  /**
   * Standing reverted-PR keys (`owner/repo#n`) for the fold's merged-job
   * join — the same set `improve/reverted.ts revertedPrKeys` resolves
   * (outcome ledger, cloud task `revertedBy`, `phm fleet reverts
   * --record` detections, post-merge observations, the authority
   * ledger's revert:landed evidence). Defaults to that
   * resolver; injectable for tests. A throwing or absent resolver means
   * no join — unknown stays unknown and merged rows keep their recorded
   * verdict.
   */
  revertedPrKeys?: () => ReadonlySet<string>;
  /**
   * Runs metrics/empty-tags.jsonl text override (tests); absent = read
   * the ledger under <runsDir>/metrics/. The recorded job.empty-tag.v1
   * WHY tags join the fold as capacity-theme evidence on generic
   * 'empty' failures.
   */
  emptyTagsText?: string | null;
  /** Base config override (tests); absent = the active harness. */
  base?: HarnessConfigV1;
}

interface SourceRead extends ProposeSourceRead {
  /** Fold input: the ledger text, or null when no evidence was read — the same null the fold always saw for an absent ledger. */
  text: string | null;
}

/**
 * Read one evidence ledger for the fold. A supplied *Text override
 * reports 'read' — the evidence reached the fold by injection, the
 * same answer the weight-replay journal gives injected text; an
 * explicit null override reports 'missing' — the caller asserted no
 * evidence, the same answer an absent file gives. Real reads go
 * through readLedgerTail — the shared bounded no-follow tail every
 * outcome consumer uses — so missing, unreadable, non-file and a
 * truncated 'read' stay distinct instead of collapsing into the
 * private readTail's single null.
 */
async function readSource(
  supplied: string | null | undefined,
  read: () => Promise<LedgerTailRead>,
): Promise<SourceRead> {
  if (supplied !== undefined) {
    return supplied === null
      ? { state: 'missing', truncated: false, text: null }
      : { state: 'read', truncated: false, text: supplied };
  }
  const tail = await read();
  if (tail.state !== 'read') return { state: tail.state, truncated: false, text: null };
  // A zero-byte file reads as '' where every fold caller expects the
  // same null an absent ledger gave; the source still reports 'read'
  // honestly — the file exists and was read, it carried no rows.
  return { state: 'read', truncated: tailTruncated(tail), text: tail.text === '' ? null : tail.text };
}

/**
 * The standing reject verdicts one cross-review ledger text resolves:
 * `owner/repo#n` -> the newest recorded `reject` outcome's timestamp in
 * ms, through the same `foldCrossReviews` collapse the outcome fold's
 * `cross_review` join reads — latest verdict per PR, `kind:'review'`
 * rows under the producer's schema version only, conflicting same-time
 * verdicts withheld. Only `reject` outcomes join (approve is a pass,
 * failed/skipped are non-verdicts), and only a parseable `at` orders the
 * verdict against the job's terminal stamp — an undated verdict is
 * evidence without a time and never joins.
 */
function reviewRejectMap(text: string): Map<string, number> {
  const rejects = new Map<string, number>();
  for (const [key, review] of foldCrossReviews(text)) {
    if (review.outcome !== 'reject' || review.at === null) continue;
    const at = parseLedgerTs(review.at);
    if (at !== null) rejects.set(key, at);
  }
  return rejects;
}

/**
 * The standing merge-blocking check verdicts one merge-events ledger
 * text resolves: `owner/repo#n` keys whose recorded rows include at
 * least one `check_observed` failure conclusion — the merge queue's
 * sampled head-rollup going red, the same `check_failures` count the
 * outcome fold's `merge_queue` evidence and `ci_first_pass` verdict
 * read through `foldMergeEvents`. Pending and success observations,
 * blocked reasons that fire on an in-flight wait, conflicts, retries
 * and recuts are not check failures and never join; a PR whose checks
 * only ever passed or stayed pending is absent — unknown stays
 * unknown.
 */
function mergeQueueCheckKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const [key, evidence] of foldMergeEvents(text)) {
    if (evidence.check_failures > 0) keys.add(key);
  }
  return keys;
}

/**
 * The standing per-PR merge-queue stage themes one merge-events ledger
 * text resolves: `owner/repo#n` -> the queue's standing blocker stage
 * mapped to a failure theme (`MERGE_QUEUE_STAGE_THEMES` over
 * `foldMergeQueueStages` — the mergeQueueStatus replay: `blocked`
 * reasons, `conflict` rows, `eligible`/`checks_passed` boundaries and
 * required non-success `check_observed` rows grouped by instant and
 * replayed oldest-first, contradictory same-instant verdicts withheld).
 * The check-failure join above reads only `check_observed` failure
 * conclusions; this map carries the queue's recorded blocker verdicts —
 * review blocks, required-checks blocks and conflicts — that never
 * produce a check-failure row. Only a mapped stage joins (`queue` and
 * `other` name no theme cause), only a parseable stage `at` orders the
 * verdict against the job's terminal stamp, and withheld or absent
 * stages stay absent — unknown stays unknown.
 */
function mergeQueueStageThemes(text: string): Map<string, MergeQueueStageTheme> {
  const stages = new Map<string, MergeQueueStageTheme>();
  for (const [key, evidence] of foldMergeQueueStages(text)) {
    const theme = MERGE_QUEUE_STAGE_THEMES[evidence.stage];
    if (theme === undefined) continue;
    const at = parseLedgerTs(evidence.at);
    if (at === null) continue;
    stages.set(key, { at, theme });
  }
  return stages;
}

/**
 * The standing per-PR merge-decision themes one cross-review ledger
 * text resolves: `owner/repo#n` -> the newest dated `kind:'decision'`
 * row's mapped failure theme (`crossReviewDecisionTheme` over
 * `foldCrossReviewDecisions` — the same collapse the outcome fold's
 * decision joins read). Only a decision whose action and reason codes
 * evidence a theme joins, and only a parseable `at` orders the verdict
 * against the job's terminal stamp — an undated or unmapped decision
 * is evidence without a usable verdict and never joins. The newest
 * dated decision stands per PR.
 */
function crossReviewDecisionThemes(text: string): Map<string, ReviewDecisionTheme> {
  const decisions = new Map<string, ReviewDecisionTheme>();
  for (const [key, decision] of foldCrossReviewDecisions(text)) {
    if (decision.at === null) continue;
    const theme = crossReviewDecisionTheme(decision.action, decision.codes);
    if (theme === null) continue;
    const at = parseLedgerTs(decision.at);
    if (at === null) continue;
    const prev = decisions.get(key);
    if (prev === undefined || at >= prev.at) decisions.set(key, { at, theme });
  }
  return decisions;
}

/**
 * Build the proposal report. Dry run (default) reads the ledgers and the
 * active harness and writes nothing; `apply` additionally queues each
 * accepted hypothesis through startExperiment().
 */
export async function proposeHarnessChanges(opts: ProposeOptions = {}): Promise<ProposeReport> {
  const now = opts.now ?? new Date();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const [jobsRead, eventsRead, stopsRead, ghostsRead, redMasterRead, crossReviewRead, mergeEventsRead, emptyTagsRead] = await Promise.all([
    readSource(opts.jobsText, () => readLedgerTail(join(runsDir, 'metrics', 'jobs.jsonl'), LEDGER_TAIL_BYTES)),
    // The job-verdict stream is the runs-ROOT log dispatchd/restock ev() appends to —
    // never queue/dispatch-events.log, the planner's separate stream.
    readSource(opts.eventsText, () => readLedgerTail(join(runsDir, DISPATCH_EVENTS_LEDGER), LEDGER_TAIL_BYTES)),
    // The stray-stop reaper's audit ledgers — the termination records
    // jobs.jsonl never gets for killed and ghost-closed jobs.
    readSource(opts.stopsText, () => readLedgerTail(join(runsDir, JOB_STOPS_LEDGER), LEDGER_TAIL_BYTES)),
    readSource(opts.ghostsText, () => readLedgerTail(join(runsDir, STUCK_JOBS_LEDGER), LEDGER_TAIL_BYTES)),
    // The merge pipeline's red-master journal — the standing culprit set
    // a fix-forward breakage leaves no ledger row for.
    readSource(opts.redMasterText, () => readLedgerTail(join(runsDir, RED_MASTER_JOURNAL_RELATIVE), LEDGER_TAIL_BYTES)),
    // The cross-review ledger under the ASHLR home — the recorded reject
    // verdicts and merge-decision records a closed-unmerged PR's 'other'
    // theme cannot name itself.
    readSource(opts.crossReviewText, () => readLedgerTail(join(ashlrHome(), ROUTER_CROSS_REVIEW_LEDGER_RELATIVE), LEDGER_TAIL_BYTES)),
    // The merge queue's sampled check ledger — the recorded check
    // failures a closed-unmerged PR's 'other' theme cannot name itself.
    readSource(opts.mergeEventsText, () => readLedgerTail(join(runsDir, ROUTER_MERGE_EVENTS_LEDGER_RELATIVE), LEDGER_TAIL_BYTES)),
    // The empty-job WHY ledger — the recorded tags a generic 'empty'
    // failure's own rows cannot name (a quota wall reads 'empty').
    readSource(opts.emptyTagsText, () => readLedgerTail(join(runsDir, ROUTER_EMPTY_TAGS_LEDGER_RELATIVE), LEDGER_TAIL_BYTES)),
  ]);
  const jobsText = jobsRead.text;
  const eventsText = eventsRead.text;
  const stopsText = stopsRead.text;
  const ghostsText = ghostsRead.text;
  const redMasterText = redMasterRead.text;
  const crossReviewText = crossReviewRead.text;
  const mergeEventsText = mergeEventsRead.text;
  const emptyTagsText = emptyTagsRead.text;
  const sources: ProposeReport['sources'] = {
    jobs: { state: jobsRead.state, truncated: jobsRead.truncated },
    dispatchEvents: { state: eventsRead.state, truncated: eventsRead.truncated },
    jobStops: { state: stopsRead.state, truncated: stopsRead.truncated },
    stuckJobs: { state: ghostsRead.state, truncated: ghostsRead.truncated },
    redMaster: { state: redMasterRead.state, truncated: redMasterRead.truncated },
    crossReview: { state: crossReviewRead.state, truncated: crossReviewRead.truncated },
    mergeEvents: { state: mergeEventsRead.state, truncated: mergeEventsRead.truncated },
    emptyTags: { state: emptyTagsRead.state, truncated: emptyTagsRead.truncated },
  };
  const windowMs = PROPOSE_WINDOW_DAYS * DAY_MS;
  // The standing revert set every sibling outcome consumer joins —
  // resolved through the same fail-closed rule retro/feed.ts applies:
  // a throwing or absent resolver means no join, unknown stays unknown
  // and merged rows keep their recorded verdict.
  let revertedKeys: ReadonlySet<string> | null = null;
  try {
    revertedKeys = (opts.revertedPrKeys ?? resolveRevertedPrKeys)();
  } catch { /* no join */ }
  const jobs = foldOutcomes(
    [jobsText, dispatchEventOutcomeRows(eventsText, jobsText, now.getTime()), terminationOutcomeRows(stopsText, ghostsText, jobsText, now.getTime())],
    now.getTime(),
    windowMs,
    redMasterText === null ? null : redMasterBreakageKeys(redMasterText),
    crossReviewText === null ? null : reviewRejectMap(crossReviewText),
    mergeEventsText === null ? null : mergeQueueCheckKeys(mergeEventsText),
    crossReviewText === null ? null : crossReviewDecisionThemes(crossReviewText),
    revertedKeys,
    emptyTagsText === null ? null : foldEmptyTags(emptyTagsText, now.getTime()),
    mergeEventsText === null ? null : mergeQueueStageThemes(mergeEventsText),
  );
  const health = opts.laneHealth ?? null;
  const clusters = clusterFailures(jobs, health);
  const base = opts.base ?? activeHarnessConfig();

  const actionable = clusters.filter((c) => c.failures >= MIN_CLUSTER_FAILURES);
  const candidates = actionable.map((c) => ({ raw: hypothesisFor(c, base, now), clusterKey: c.key }));
  const checked = validateProposals(candidates, base);
  // Hypotheses the local evaluator can run first, so --apply queues something real; score order within each group.
  const hypotheses = [...checked.accepted].sort((a, b) => Number(b.exercisable) - Number(a.exercisable));

  const submitted: ProposeReport['submitted'] = [];
  const refused = [...checked.refused];
  if (opts.apply === true) {
    for (const p of hypotheses) {
      const res = startExperiment({ hypothesis: p.hypothesis, requestedBy: 'daemon' }, { now });
      if (res.ok) submitted.push({ hypothesisId: p.hypothesis.id, experimentId: res.experimentId });
      else refused.push({ id: p.hypothesis.id, reason: res.reason });
    }
  }
  let merged = 0, failed = 0;
  for (const j of jobs.values()) { if (j.merged) merged += 1; else failed += 1; }
  return {
    schema: PROPOSE_SCHEMA,
    generatedAt: now.toISOString(),
    window: { days: PROPOSE_WINDOW_DAYS, since: new Date(now.getTime() - windowMs).toISOString(), until: now.toISOString() },
    applied: opts.apply === true,
    totals: { jobs: jobs.size, merged, failed },
    sources,
    laneHealthKnown: health !== null,
    clusters,
    hypotheses,
    refused,
    submitted,
  };
}
