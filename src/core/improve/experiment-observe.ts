/**
 * experiment-observe.ts — measured per-arm outcome evidence for one
 * improve.experiment.v1 record.
 *
 * The experiment track journals guarded transitions
 * (src/core/improve/experiments.ts), assigns deterministic arms and
 * emits the ab=/arm= dispatch labels (src/core/improve/activation.ts),
 * and stamps those labels onto queued work
 * (src/core/improve/experiment-stamp.ts). What none of those modules
 * produced is the evidence the `expand` transition demands: its
 * `completedPerArm: {candidate, control}` counts and `observedDelta`
 * must come from somewhere, and until now the only producer was an
 * operator hand-filtering `phm router outcomes` output.
 *
 * This module is that producer's read side. For one journaled
 * experiment id it folds the jobs-ledger outcome window
 * (src/core/router/outcomes.ts `readRouterOutcomes`) down to the rows
 * stamped `ab=<id>`, reuses the established per-(ab, arm) tally
 * vocabulary (src/core/router/experiment-arms.ts `foldExperimentArms`)
 * for the merge/CI/cost/wall columns, and adds the completion count the
 * expand floor is denominated in: an outcome counts `completed` when a
 * terminal productivity verdict was recorded for it — a finish row's
 * `exit_code`, a batch member's `task_outcome` word, or the standing
 * merge verdict (`merged` non-null, the same `resolved` count the arm
 * tally reports). Jobs still in flight — or whose verdict rows aged out
 * of the retained tail — stay `unfinished`, never guessed complete.
 *
 * What this report deliberately does NOT compute: `observedDelta` as a
 * verdict. The record's `metric.name` is a free-text declaration, so
 * inventing a delta would fabricate evidence — but the name is not
 * always unresolvable. experimentMetricColumn maps the spellings that
 * unambiguously name one of the four measured columns onto that column
 * (merge-rate → merge_rate, ci-first-pass → ci_first_pass_rate, and so
 * on); the report then surfaces the resolution as
 * `experiment.metric_column` and the column's own delta row as
 * `arms.metric_delta` — the observedDelta candidate with its per-arm
 * denominators, never the event's value. A name outside the registry
 * resolves null and the semantic choice stays the caller's, exactly as
 * before; windowComplete and guardrailBreaches stay caller-supplied
 * for the same reason — no fold can decide them. The registry is
 * intentionally narrow: only spellings that literally name the
 * column's statistic resolve, so 'cost-per-merge' or 'time-to-merge'
 * (different statistics than the columns they resemble) stay null
 * rather than borrowing an unrelated delta.
 *
 * Queue-side coverage: `labeled_outcomes` counts only ledger rows that
 * already carry the ab= label, so a zero there is ambiguous — either the
 * stamped cohort has not dispatched yet, or dispatch committed rows that
 * never picked the label up (a dispatcher predating the attribute copy,
 * or attrs stripped between queue and metric). evidence.queue_stamps
 * reads router-queue.md for lines still carrying `ab=<id>` and joins
 * each stamped job id against the retained jobs tail: stamped jobs with
 * an execution-or-terminal row but no row carrying the label are the
 * `unlabeled_dispatched` plumbing gap, reported as a count — never a
 * verdict on which side is wrong. queueStampCoverageFor is the same
 * join folded over a set of experiment ids in one queue+jobs pass —
 * the read src/core/improve/experiment-backlog.ts's queue-stamps cell
 * applies to every live experiment.
 *
 * Policy referents: `policy_documents` resolves the record's pinned
 * base/candidate policyDigests against the sibling
 * improve.policy-document.v1 store (policy-documents.ts
 * readPolicyDocumentStore, read from the journal's own state dir). The
 * arm tallies measure outcome differences between stamped cohorts, but
 * a delta is only a POLICY effect when each arm's digest names stored
 * canonical content a consumer could apply — 'missing' or 'unknown'
 * arms ran the dispatch default, so their delta is task-mix noise.
 * This is the same resolution `phm improve experiment policy resolve`
 * prints, folded into the observe report so the expand evidence an
 * operator reads carries its own referent check. `assessment` is the
 * referent check's second half: resolution says a digest names stored
 * content, assessment says whether that content is a policy FOR this
 * experiment's kind (policyPairAssessment) — a 'stored' document of
 * another kind, or an arm whose digest never resolved, means the pair
 * cannot underwrite a policy-effect reading of arms.deltas.
 *
 * Honesty rules, same as every other outcome consumer:
 *  - Read-only. This module writes nothing, journals nothing, and
 *    touches no ledger — it folds evidence already recorded.
 *  - Fail-closed journal handling identical to activation.ts: a
 *    missing journal yields 'unknown-experiment'; corrupt/unreadable/
 *    oversized journals refuse — never a guessed arm tally.
 *  - A jobs ledger that did not read ('missing', 'unreadable',
 *    'not-file', 'too-large') yields `arms: null` with the ledger's own
 *    state reported — unknown evidence stays unknown, never zeroed.
 *    'missing' is the honest empty-install state, not a degraded read.
 *  - `meets_min_completed` compares the measured `completed` count
 *    against the record's own `allocation.minCompletedPerArm` — the
 *    same floor `expand` enforces — so an under-powered canary reads
 *    false rather than implying readiness.
 */
import { dirname, join } from 'node:path';

import {
  foldExperimentArms,
  type ExperimentArmTally,
} from '../router/experiment-arms.js';
import {
  parseJsonObjectLine,
  readLedgerFile,
  readLedgerTail,
  readRouterOutcomes,
  resolveRouterRunsDir,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../router/outcomes.js';
import { ledgerEventName, ledgerJobId } from '../fleet/empty-cause.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import {
  authorizedCandidatePermille,
  experimentJournalPath,
  experimentKindHasPolicyConsumer,
  experimentKindIsPerJob,
  experimentRecordDigest,
  experimentStates,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentKind,
  type ExperimentRecord,
  type ExperimentState,
} from './experiments.js';
import {
  policyPairAssessment,
  readPolicyDocumentStore,
  resolvePolicyDigest,
  type PolicyArmResolution,
  type PolicyDocumentStoreRead,
  type PolicyPairAssessment,
} from './policy-documents.js';

export const EXPERIMENT_OBSERVE_SCHEMA = 'improve.experiment-observe.v1';

/**
 * One declared arm's measured evidence. The completion fields are this
 * module's addition over the arm tally; the merge/CI/cost/wall and
 * launch/revert fields are foldExperimentArms' own columns verbatim —
 * same denominators, same null-when-unrecorded rules. The launch
 * columns give the expand decision the strategy's retry evidence the
 * merge/CI/cost/wall set cannot show: recorded launch_failed receipt
 * incidence per stamped job, its give_up/retry action split, retryable/
 * permanent class split, retry-budget depth and the post-merge revert
 * share.
 */
export interface ExperimentArmEvidence {
  /** Outcomes in the retained window stamped `ab=<id> arm=<arm>`. */
  jobs: number;
  /**
   * Of those, jobs with a recorded terminal productivity verdict:
   * `exit_code !== null` (finish row), `task_outcome !== null` (batch
   * member word) or `merged !== null` (standing merge verdict — the
   * same count `resolved` reports). The three components overlap; a
   * merged job whose finish row also recorded an exit code counts once.
   */
  completed: number;
  /** jobs - completed: stamped work with no terminal verdict in the window. */
  unfinished: number;
  /** Component coverage of `completed`: outcomes whose finish row recorded exit_code. */
  finish_verdicts: number;
  /** Component coverage of `completed`: outcomes whose batch member recorded a task_outcome word. */
  task_outcomes: number;
  /** completed >= record.allocation.minCompletedPerArm — the expand sample floor. */
  meets_min_completed: boolean;
  /** Of those, outcomes whose standing merge verdict is recorded (`merged` non-null). */
  resolved: number;
  /** Of those, held merges — `merged === true` with `reverted !== true`. */
  held: number;
  /** Of those, merges recorded as reverted. */
  reverted: number;
  /** held / resolved; null when no merge verdict was recorded. */
  merge_rate: number | null;
  /** Of those, outcomes carrying a recorded CI first-pass verdict. */
  ci_first_pass_known: number;
  /** ci_first_pass === true over ci_first_pass_known; null when none recorded. */
  ci_first_pass_rate: number | null;
  /** Of those, outcomes with a recorded cost_usd. */
  cost_known: number;
  /** Mean recorded cost_usd over cost_known; null when none recorded. */
  cost_usd_mean: number | null;
  /** Of those, outcomes with a recorded wall_s. */
  wall_known: number;
  /** Mean recorded wall_s over wall_known; null when none recorded. */
  wall_s_mean: number | null;
  /** Of those, outcomes whose standing launch_failed receipt recorded a bounded reason. */
  launch_fail_known: number;
  /** Of those, standing receipts whose recorded action dropped the line (`give_up`). */
  launch_gave_up: number;
  /** Of those, standing receipts whose recorded action requeued the line under backoff (`retry`). */
  launch_retried: number;
  /** Of those, standing receipts whose recorded class judged the failure permanent. */
  launch_permanent: number;
  /** Of those, standing receipts whose recorded class judged the failure retryable. */
  launch_retryable: number;
  /** Of those, standing receipts carrying a recorded attempt count. */
  launch_attempt_known: number;
  /** Mean recorded attempt over launch_attempt_known — retry-budget depth; null when none recorded. */
  launch_attempt_mean: number | null;
  /** launch_fail_known / jobs — recorded classified launch failures per stamped job; null when the arm recorded no outcomes. */
  launch_fail_rate: number | null;
  /** launch_gave_up / jobs — recorded give_up launch failures per stamped job; null when the arm recorded no outcomes. */
  launch_give_up_rate: number | null;
  /** launch_retried / jobs — recorded retry-graded launch failures per stamped job; null when the arm recorded no outcomes. */
  launch_retry_rate: number | null;
  /** reverted / resolved — the post-merge instability share; null when no merge verdict was recorded. */
  revert_rate: number | null;
}

/**
 * One measured arm-tally column's candidate-minus-control difference —
 * the arithmetic half of an expand event's observedDelta. `candidate_n`
 * /`control_n` are the column's own evidence denominator on each arm
 * (resolved for merge_rate, the column's *_known count for the rest), so
 * a reader can weigh the delta by its coverage without re-deriving it.
 * `delta` is candidate - control in the column's own units, rounded to
 * the arm tally's six decimals, and stays null unless BOTH arms
 * recorded the column — an unmeasured side is unknown, never zeroed.
 */
export interface ExperimentArmDelta {
  column:
    | 'merge_rate' | 'ci_first_pass_rate' | 'cost_usd_mean' | 'wall_s_mean'
    | 'launch_fail_rate' | 'launch_give_up_rate' | 'launch_retry_rate'
    | 'launch_attempt_mean' | 'revert_rate';
  candidate: number | null;
  control: number | null;
  delta: number | null;
  candidate_n: number;
  control_n: number;
}

/**
 * Per-arm policy-document resolution for the record's pinned digests —
 * the referent check the arm tallies cannot supply. arms.deltas measures
 * outcome differences between the stamped cohorts, but a delta only
 * means a POLICY effect when each arm's policyDigest resolves to a
 * stored improve.policy-document.v1 document (src/core/improve/
 * policy-documents.ts): a 'missing' or 'unknown' arm has no canonical
 * content for any consumer to apply, so its cohort ran whatever the
 * dispatch default was and the delta is task-mix noise, not evidence.
 * `store_state`/`corrupt` report the store read itself — only 'read'
 * resolves digests; every other state leaves both arms 'unknown',
 * never guessed.
 */
export interface ExperimentPolicyDocuments {
  /** Health of the improve.policy-document.v1 store read; only 'read' resolves digests. */
  store_state: PolicyDocumentStoreRead['state'];
  /** Corrupt store lines the read skipped; 0 on non-'read' states. */
  corrupt: number;
  /** record.base.policyDigest resolved against the store. */
  base: PolicyArmResolution;
  /** record.candidate.policyDigest resolved against the store. */
  candidate: PolicyArmResolution;
  /**
   * The resolved pair's consistency against the record's kind — the
   * referent check's second half. Resolution says a digest names stored
   * content; assessment says whether that content is a policy FOR this
   * experiment's surface family, so a 'stored' document of another kind
   * or a missing arm reads as no policy-effect basis rather than a
   * silent pass. See PolicyPairAssessment.
   */
  assessment: PolicyPairAssessment;
}

export interface ExperimentObserveReport {
  schema: typeof EXPERIMENT_OBSERVE_SCHEMA;
  experiment: {
    id: string;
    kind: ExperimentKind;
    state: ExperimentState;
    ownerScope: string;
    dataClass: string;
    /**
     * Whether the kind's policy can vary per dispatched job
     * (experiments.ts EXPERIMENT_PER_JOB_KINDS). When false the stamp
     * writer never allocates this experiment's ab=/arm= labels, so a live
     * candidatePermille produces no labeled cohort — labeled_outcomes
     * stays 0 by construction, not by starvation.
     */
    jobSurface: boolean;
    /**
     * Whether the kind's stamped arm labels reach a landed policy
     * consumer (experiments.ts EXPERIMENT_POLICY_CONSUMER_KINDS) — a
     * path that resolves the arm's pinned policyDigest and applies the
     * document to the job's behavior before dispatch. jobSurface says
     * the cohort is stamped and measured; this says the two arms
     * actually run different policy. When false on a per-job kind the
     * arms' deltas are task-mix noise, not a policy effect — the same
     * distinction experiment-backlog.ts's live-exposure cell draws.
     */
    hasPolicyConsumer: boolean;
    /** authorizedCandidatePermille(record) — live exposure right now, 0 outside canary/expanded. */
    candidatePermille: number;
    /** experimentRecordDigest — the value the active-policy pointer pins. */
    digest: string;
    /** The record's declared metric, echoed verbatim — no measured delta is invented. */
    metric: ExperimentRecord['metric'];
    /**
     * The measured arm-tally column the declared metric.name resolves to
     * through experimentMetricColumn — the column whose arms.deltas row
     * (and arms.metric_delta) is the expand event's observedDelta
     * candidate. Null when the name is not one the registry recognizes:
     * the metric may measure evidence the jobs ledger does not carry,
     * and the column choice then stays the caller's.
     */
    metric_column: ExperimentArmDelta['column'] | null;
    allocation: {
      minCompletedPerArm: number;
      canaryPermille: number;
      expandedPermille: number;
      holdoutPermille: number;
    };
    journalRows: number;
    lastTransitionAt: string | null;
  };
  evidence: {
    /** Health of the jobs.jsonl tail behind every arm tally; 'read' is the only trustworthy state. */
    jobs_state: RouterOutcomeRead['state'];
    jobs_path: string;
    /** True when the retained tail was cut — tallies cover only the newest bytes. */
    jobs_truncated: boolean;
    /** Folded outcomes in the retained window (all experiments and unlabeled work). */
    outcomes: number;
    malformed_rows: number;
    unattached_rows: number;
    ambiguous_urls: number;
    session_rows: number;
    /**
     * Health of the side ledgers the arm tallies' merge/revert/cost
     * columns join through — the same *_state fields
     * `phm router outcomes` reports, limited to the joins that feed
     * resolved/held/reverted/ci_first_pass/cost/wall.
     */
    sources: {
      merge_events_state: RouterOutcomeRead['merge_events_state'];
      merge_events_truncated: boolean;
      revert_ledger_state: RouterOutcomeRead['revert_ledger_state'];
      authority_state: RouterOutcomeRead['authority_state'];
      spend_state: RouterOutcomeRead['spend_state'];
      spend_truncated: boolean;
      reward_state: RouterOutcomeRead['reward_state'];
      reward_truncated: boolean;
    };
    /** Outcomes in the window stamped `ab=<id>` — this experiment's measured cohort. */
    labeled_outcomes: number;
    /**
     * Queue-side stamp coverage for this experiment: router-queue.md
     * lines still carrying `ab=<id>` joined against the retained jobs
     * tail. Null fields mean the corresponding read did not land —
     * unknown stays unknown, never zeroed.
     */
    queue_stamps: ExperimentQueueStampCoverage;
  };
  /**
   * Per-arm tallies over the labeled cohort; null when the jobs ledger
   * did not read — unknown evidence stays unknown, never zeroed.
   * `other` lists cells under this ab whose arm label is neither
   * 'candidate' nor 'control' (including a missing arm label) —
   * unexpected exposure surfaced honestly, never folded into an arm.
   * `deltas` is the candidate-minus-control difference per measured
   * column over those same two arms — see ExperimentArmDelta;
   * `metric_delta` is the deltas row for experiment.metric_column (the
   * observedDelta candidate with its denominators), null when the
   * declared metric name resolved to no column. Neither is the expand
   * event's observedDelta value itself — windowComplete and
   * guardrailBreaches stay caller-supplied.
   */
  arms: {
    candidate: ExperimentArmEvidence;
    control: ExperimentArmEvidence;
    other: ExperimentArmTally[];
    deltas: ExperimentArmDelta[];
    metric_delta: ExperimentArmDelta | null;
  } | null;
  /**
   * Per-arm policy-document resolution for the record's pinned
   * base/candidate policyDigests against the sibling
   * improve.policy-document.v1 store — see ExperimentPolicyDocuments.
   * Read from the same state dir the journal resolved under (the
   * journalPath's parent), so a custom --journal path still finds its
   * own store. Always present on a 'read' result: the store read is
   * bounded and total, and a degraded store reports its own state with
   * both arms 'unknown' rather than dropping the field.
   */
  policy_documents: ExperimentPolicyDocuments;
}

export type ExperimentObserveResult =
  | {
      state: 'read';
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
      report: ExperimentObserveReport;
    }
  | {
      state: 'refused';
      reason: string;
      journalPath: string;
      journalState: ExperimentJournalRead['state'];
    };

/** Queue-side stamp coverage — see the module header's queue-coverage note. */
export interface ExperimentQueueStampCoverage {
  /** Health of the router-queue.md read; only 'read' carries stamped counts. */
  queue_state: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error';
  /** Queue lines currently carrying `ab=<id>` in any status — a snapshot, not history. */
  stamped_lines: number | null;
  /** Distinct job ids those lines name. */
  stamped_jobs: number | null;
  /** Stamped jobs the retained jobs tail shows dispatched or resolved. */
  dispatched_jobs: number | null;
  /** Of dispatched_jobs, jobs with at least one ledger row carrying `ab=<id>`. */
  labeled_jobs: number | null;
  /** dispatched_jobs - labeled_jobs: stamped work whose labels never reached the ledger. */
  unlabeled_dispatched: number | null;
}

/** router-queue.md bound — the same healthy-queue bound experiment-stamp applies. */
const OBSERVE_QUEUE_BYTES = 32 * 1024 * 1024;
/** dispatchd's own loose ab= read on attrs+')' — the shape experiment-stamp applies. */
const QUEUE_AB_ATTR = /\bab=(\S+?)[),\s]/;
/**
 * jobs.jsonl events meaning dispatch committed or resolved — mirrors
 * experiment-stamp.ts's EXECUTED_EVENTS so this fold sees the same
 * pre-dispatch boundary the stamp writer does.
 */
const DISPATCHED_EVENTS: ReadonlySet<string> = new Set([
  'claim',
  'launch',
  'batch_claim',
  'launch_failed',
  'launch_terminal',
  'finish',
  'task_outcome',
  'outcome',
  'publish',
  'claude_recovery',
]);

const EMPTY_QUEUE_STAMPS: ExperimentQueueStampCoverage = {
  queue_state: 'error',
  stamped_lines: null,
  stamped_jobs: null,
  dispatched_jobs: null,
  labeled_jobs: null,
  unlabeled_dispatched: null,
};

/**
 * Read-only queue-side coverage for a SET of experiment ids — the
 * multi-id form of the per-experiment read, sharing its two bounded
 * reads (router-queue.md once, the retained jobs tail once) so a
 * caller folding every live experiment pays one scan, not N. Every
 * requested id gets an entry in the same ExperimentQueueStampCoverage
 * shape: an id with no stamped lines reports the same zeros the
 * single-id read returns, and a degraded queue or jobs read reports
 * the same nulls — unknown stays unknown, never zeroed.
 */
export async function queueStampCoverageFor(opts: {
  experimentIds: ReadonlySet<string>;
  runsDir?: string;
}): Promise<ReadonlyMap<string, ExperimentQueueStampCoverage>> {
  const coverage = new Map<string, ExperimentQueueStampCoverage>();
  const degraded = (
    state: ExperimentQueueStampCoverage['queue_state'],
  ): ReadonlyMap<string, ExperimentQueueStampCoverage> => {
    for (const id of opts.experimentIds) {
      coverage.set(id, { ...EMPTY_QUEUE_STAMPS, queue_state: state });
    }
    return coverage;
  };
  if (opts.experimentIds.size === 0) return coverage;
  let runsDir: string;
  try {
    runsDir = resolveRouterRunsDir(opts.runsDir);
  } catch {
    return degraded('error');
  }
  const queue = await readLedgerFile(join(runsDir, 'queue', 'router-queue.md'), OBSERVE_QUEUE_BYTES);
  if (queue.state !== 'read') return degraded(queue.state);

  const stampedLines = new Map<string, number>();
  const stampedJobs = new Map<string, Set<string>>();
  for (const line of queue.text.split('\n')) {
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const ab = QUEUE_AB_ATTR.exec(`${match[5]})`);
    if (ab === null || !opts.experimentIds.has(ab[1]!)) continue;
    const id = ab[1]!;
    stampedLines.set(id, (stampedLines.get(id) ?? 0) + 1);
    const jobs = stampedJobs.get(id) ?? new Set<string>();
    jobs.add(match[4]!);
    stampedJobs.set(id, jobs);
  }
  const stampedUniverse = new Set<string>();
  for (const jobs of stampedJobs.values()) {
    for (const job of jobs) stampedUniverse.add(job);
  }
  if (stampedUniverse.size === 0) {
    for (const id of opts.experimentIds) {
      coverage.set(id, {
        queue_state: 'read',
        stamped_lines: stampedLines.get(id) ?? 0,
        stamped_jobs: 0,
        dispatched_jobs: 0,
        labeled_jobs: 0,
        unlabeled_dispatched: 0,
      });
    }
    return coverage;
  }
  const jobs = await readLedgerTail(join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE));
  if (jobs.state !== 'read') {
    for (const id of opts.experimentIds) {
      coverage.set(id, {
        queue_state: 'read',
        stamped_lines: stampedLines.get(id) ?? 0,
        stamped_jobs: stampedJobs.get(id)?.size ?? 0,
        dispatched_jobs: null,
        labeled_jobs: null,
        unlabeled_dispatched: null,
      });
    }
    return coverage;
  }
  // One jobs-tail pass serves every id: executed job ids plus the set of
  // ab= values each stamped job's rows recorded (a row's ab is trimmed
  // exactly as the single-id read compared it).
  const executed = new Set<string>();
  const labeledValues = new Map<string, Set<string>>();
  for (const line of jobs.text.split('\n')) {
    if (line.trim() === '') continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const jobId = ledgerJobId(row);
    if (jobId === null || !stampedUniverse.has(jobId)) continue;
    const ab = row['ab'];
    if (typeof ab === 'string' && ab.trim() !== '') {
      const values = labeledValues.get(jobId) ?? new Set<string>();
      values.add(ab.trim());
      labeledValues.set(jobId, values);
    }
    const event = ledgerEventName(row);
    if (event !== null && DISPATCHED_EVENTS.has(event)) executed.add(jobId);
  }
  for (const id of opts.experimentIds) {
    const stamped = stampedJobs.get(id) ?? new Set<string>();
    const dispatched = [...executed].filter((jobId) => stamped.has(jobId));
    const labeled = dispatched.filter((jobId) => labeledValues.get(jobId)?.has(id)).length;
    coverage.set(id, {
      queue_state: 'read',
      stamped_lines: stampedLines.get(id) ?? 0,
      stamped_jobs: stamped.size,
      dispatched_jobs: dispatched.length,
      labeled_jobs: labeled,
      unlabeled_dispatched: dispatched.length - labeled,
    });
  }
  return coverage;
}

/**
 * Read-only queue-side coverage for one experiment id — the
 * single-id view of queueStampCoverageFor, kept so the observe report's
 * per-experiment contract is unchanged.
 */
async function queueStampCoverage(opts: {
  experimentId: string;
  runsDir?: string;
}): Promise<ExperimentQueueStampCoverage> {
  const coverage = await queueStampCoverageFor({
    experimentIds: new Set([opts.experimentId]),
    runsDir: opts.runsDir,
  }).catch(() => null);
  return coverage?.get(opts.experimentId) ?? EMPTY_QUEUE_STAMPS;
}

/** A recorded terminal productivity verdict — the expand floor's unit. */
function hasTerminalVerdict(o: RouterOutcome): boolean {
  return o.exit_code !== null || o.task_outcome !== null || o.merged !== null;
}

function armEvidence(
  arm: 'candidate' | 'control',
  labeled: readonly RouterOutcome[],
  cell: ExperimentArmTally | undefined,
  minCompletedPerArm: number,
): ExperimentArmEvidence {
  const mine = labeled.filter((o) => o.arm === arm);
  let completed = 0;
  let finishVerdicts = 0;
  let taskOutcomes = 0;
  for (const o of mine) {
    if (o.exit_code !== null) finishVerdicts += 1;
    if (o.task_outcome !== null) taskOutcomes += 1;
    if (hasTerminalVerdict(o)) completed += 1;
  }
  return {
    jobs: mine.length,
    completed,
    unfinished: mine.length - completed,
    finish_verdicts: finishVerdicts,
    task_outcomes: taskOutcomes,
    meets_min_completed: completed >= minCompletedPerArm,
    resolved: cell?.resolved ?? 0,
    held: cell?.held ?? 0,
    reverted: cell?.reverted ?? 0,
    merge_rate: cell?.merge_rate ?? null,
    ci_first_pass_known: cell?.ci_first_pass_known ?? 0,
    ci_first_pass_rate: cell?.ci_first_pass_rate ?? null,
    cost_known: cell?.cost_known ?? 0,
    cost_usd_mean: cell?.cost_usd_mean ?? null,
    wall_known: cell?.wall_known ?? 0,
    wall_s_mean: cell?.wall_s_mean ?? null,
    launch_fail_known: cell?.launch_fail_known ?? 0,
    launch_gave_up: cell?.launch_gave_up ?? 0,
    launch_retried: cell?.launch_retried ?? 0,
    launch_permanent: cell?.launch_permanent ?? 0,
    launch_retryable: cell?.launch_retryable ?? 0,
    launch_attempt_known: cell?.launch_attempt_known ?? 0,
    launch_attempt_mean: cell?.launch_attempt_mean ?? null,
    launch_fail_rate: cell?.launch_fail_rate ?? null,
    launch_give_up_rate: cell?.launch_give_up_rate ?? null,
    launch_retry_rate: cell?.launch_retry_rate ?? null,
    revert_rate: cell?.revert_rate ?? null,
  };
}

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * The measured arm-tally columns an expand event's observedDelta can be
 * computed over — the same rows arms.deltas reports. The alias
 * table maps normalized metric-name spellings onto them; normalization
 * lowercases and strips every non-alphanumeric character, so 'merge-rate',
 * 'merge_rate' and 'Merge Rate' all land on 'mergerate'.
 *
 * The table is deliberately narrow — a name resolves only when it
 * literally spells the column's statistic. 'cost-per-merge',
 * 'tokens-per-merge' and 'time-to-merge' name different statistics than
 * the cost/wall/merge columns they resemble (per-merge conditioning the
 * columns do not apply) and stay unresolved; 'durable-completions-
 * per-assignment' names evidence the jobs ledger does not carry at all.
 * An unrecognized name resolves null — the metric may measure something
 * external, and borrowing a column's delta for it would fabricate the
 * expand event's evidence.
 */
const METRIC_COLUMN_ALIASES: ReadonlyMap<string, ExperimentArmDelta['column']> = new Map([
  // merge_rate — held merges over resolved merge verdicts.
  ['mergerate', 'merge_rate'],
  ['heldmergerate', 'merge_rate'],
  // ci_first_pass_rate — recorded CI first-pass verdicts over known.
  ['cifirstpassrate', 'ci_first_pass_rate'],
  ['cifirstpass', 'ci_first_pass_rate'],
  ['cipassrate', 'ci_first_pass_rate'],
  // cost_usd_mean — mean recorded cost_usd over outcomes that recorded one.
  ['costusdmean', 'cost_usd_mean'],
  ['meancostusd', 'cost_usd_mean'],
  // wall_s_mean — mean recorded wall_s over outcomes that recorded one.
  ['wallsmean', 'wall_s_mean'],
  ['walltimemean', 'wall_s_mean'],
  ['meanwalltime', 'wall_s_mean'],
  // launch_fail_rate — recorded launch_failed receipts per stamped job.
  ['launchfailrate', 'launch_fail_rate'],
  ['launchfailurerate', 'launch_fail_rate'],
  // launch_give_up_rate — recorded give_up launch failures per stamped job.
  ['launchgiveuprate', 'launch_give_up_rate'],
  // launch_retry_rate — recorded retry-graded launch failures per stamped job.
  ['launchretryrate', 'launch_retry_rate'],
  // launch_attempt_mean — mean recorded attempt over receipts that carried one.
  ['launchattemptmean', 'launch_attempt_mean'],
  ['meanlaunchattempt', 'launch_attempt_mean'],
  ['meanlaunchattempts', 'launch_attempt_mean'],
  // revert_rate — reverted merges over resolved merge verdicts.
  ['revertrate', 'revert_rate'],
  ['mergerevertrate', 'revert_rate'],
]);

/**
 * Resolve a declared metric.name to the measured arm-tally column whose
 * candidate-minus-control delta is the expand event's observedDelta
 * candidate. Null when the name is not one the registry recognizes —
 * unknown stays unknown, and the semantic choice stays the caller's.
 */
export function experimentMetricColumn(name: string): ExperimentArmDelta['column'] | null {
  const normalized = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  return METRIC_COLUMN_ALIASES.get(normalized) ?? null;
}

/**
 * Candidate-minus-control over each measured arm-tally column. The
 * column's own denominator rides along per arm (resolved for
 * merge_rate — its rate divides held by resolved — and the column's
 * *_known count for the rate/mean columns) so the delta's coverage is
 * visible without re-reading the tallies. A column either arm never
 * recorded yields delta null — the expand event's inconclusive guard
 * then applies exactly as it would to a hand-computed null.
 */
function armDeltas(candidate: ExperimentArmEvidence, control: ExperimentArmEvidence): ExperimentArmDelta[] {
  const spec: { column: ExperimentArmDelta['column']; value: (a: ExperimentArmEvidence) => number | null; n: (a: ExperimentArmEvidence) => number }[] = [
    { column: 'merge_rate', value: (a) => a.merge_rate, n: (a) => a.resolved },
    { column: 'ci_first_pass_rate', value: (a) => a.ci_first_pass_rate, n: (a) => a.ci_first_pass_known },
    { column: 'cost_usd_mean', value: (a) => a.cost_usd_mean, n: (a) => a.cost_known },
    { column: 'wall_s_mean', value: (a) => a.wall_s_mean, n: (a) => a.wall_known },
    // The launch incidence rates divide by jobs — every stamped outcome
    // is one assignment, so the arm's whole cohort is the denominator.
    { column: 'launch_fail_rate', value: (a) => a.launch_fail_rate, n: (a) => a.jobs },
    { column: 'launch_give_up_rate', value: (a) => a.launch_give_up_rate, n: (a) => a.jobs },
    { column: 'launch_retry_rate', value: (a) => a.launch_retry_rate, n: (a) => a.jobs },
    { column: 'launch_attempt_mean', value: (a) => a.launch_attempt_mean, n: (a) => a.launch_attempt_known },
    { column: 'revert_rate', value: (a) => a.revert_rate, n: (a) => a.resolved },
  ];
  return spec.map(({ column, value, n }) => {
    const c = value(candidate);
    const t = value(control);
    return {
      column,
      candidate: c,
      control: t,
      delta: c === null || t === null ? null : round6(c - t),
      candidate_n: n(candidate),
      control_n: n(control),
    };
  });
}

/**
 * Read-only arm-outcome observation for one journaled experiment.
 * Resolves the record on an intact chain exactly like
 * readExperimentAssignment, folds the jobs-ledger outcome window, and
 * reports per-arm completion and standing tallies. Refuses unknown
 * experiments and non-readable journals; a jobs ledger that did not
 * read still produces the report with `arms: null`.
 */
export async function observeExperiment(opts: {
  id: string;
  journalPath?: string;
  runsDir?: string;
}): Promise<ExperimentObserveResult> {
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const journal = readExperimentJournal(journalPath);
  const base = { journalPath, journalState: journal.state };
  if (journal.state !== 'read' && journal.state !== 'missing') {
    return { state: 'refused', reason: `journal-${journal.state}`, ...base };
  }
  const record = experimentStates(journal).get(opts.id);
  if (!record) return { state: 'refused', reason: 'unknown-experiment', ...base };

  const seen = new Map<string, { rows: number; lastAt: string | null }>();
  if (journal.state === 'read') {
    for (const row of journal.rows) {
      if (row.id !== record.id) continue;
      const s = seen.get(row.id) ?? { rows: 0, lastAt: null };
      s.rows += 1;
      s.lastAt = row.at;
      seen.set(row.id, s);
    }
  }
  const activity = seen.get(record.id) ?? { rows: 0, lastAt: null };

  const read = await readRouterOutcomes({ runsDir: opts.runsDir });
  const labeled = read.state === 'read' ? read.outcomes.filter((o) => o.ab === opts.id) : [];
  const queueStamps = await queueStampCoverage({ experimentId: opts.id, runsDir: opts.runsDir }).catch(() => EMPTY_QUEUE_STAMPS);
  // The policy-document store sits beside the journal (policy-documents.ts
  // policyDocumentStorePath under the same state dir); resolving the
  // record's pinned digests against it is what tells an operator whether
  // the measured arms even have distinct stored policy content — a
  // precondition for any arms.deltas row to be a policy effect rather
  // than task-mix noise. The read is bounded and total.
  const docStore = readPolicyDocumentStore({ dir: dirname(journalPath) });

  const metricColumn = experimentMetricColumn(record.metric.name);
  const basePolicy = resolvePolicyDigest(docStore, record.base.policyDigest);
  const candidatePolicy = resolvePolicyDigest(docStore, record.candidate.policyDigest);
  let arms: ExperimentObserveReport['arms'] = null;
  if (read.state === 'read') {
    const cells = foldExperimentArms(labeled);
    const cellFor = (arm: string) => cells.find((c) => c.arm === arm);
    const candidate = armEvidence('candidate', labeled, cellFor('candidate'), record.allocation.minCompletedPerArm);
    const control = armEvidence('control', labeled, cellFor('control'), record.allocation.minCompletedPerArm);
    const deltas = armDeltas(candidate, control);
    arms = {
      candidate,
      control,
      other: cells.filter((c) => c.arm !== 'candidate' && c.arm !== 'control'),
      deltas,
      metric_delta: metricColumn === null ? null : deltas.find((d) => d.column === metricColumn) ?? null,
    };
  }

  const report: ExperimentObserveReport = {
    schema: EXPERIMENT_OBSERVE_SCHEMA,
    experiment: {
      id: record.id,
      kind: record.kind,
      state: record.state,
      ownerScope: record.ownerScope,
      dataClass: record.dataClass,
      jobSurface: experimentKindIsPerJob(record.kind),
      hasPolicyConsumer: experimentKindHasPolicyConsumer(record.kind),
      candidatePermille: authorizedCandidatePermille(record),
      digest: experimentRecordDigest(record),
      metric: { ...record.metric },
      metric_column: metricColumn,
      allocation: {
        minCompletedPerArm: record.allocation.minCompletedPerArm,
        canaryPermille: record.allocation.canaryPermille,
        expandedPermille: record.allocation.expandedPermille,
        holdoutPermille: record.allocation.holdoutPermille,
      },
      journalRows: activity.rows,
      lastTransitionAt: activity.lastAt,
    },
    evidence: {
      jobs_state: read.state,
      jobs_path: read.path,
      jobs_truncated: read.truncated,
      outcomes: read.outcomes.length,
      malformed_rows: read.malformed_rows,
      unattached_rows: read.unattached_rows,
      ambiguous_urls: read.ambiguous_urls,
      session_rows: read.session_rows,
      sources: {
        merge_events_state: read.merge_events_state,
        merge_events_truncated: read.merge_events_truncated,
        revert_ledger_state: read.revert_ledger_state,
        authority_state: read.authority_state,
        spend_state: read.spend_state,
        spend_truncated: read.spend_truncated,
        reward_state: read.reward_state,
        reward_truncated: read.reward_truncated,
      },
      labeled_outcomes: labeled.length,
      queue_stamps: queueStamps,
    },
    arms,
    policy_documents: {
      store_state: docStore.state,
      corrupt: docStore.corrupt,
      base: basePolicy,
      candidate: candidatePolicy,
      assessment: policyPairAssessment(record.kind, basePolicy, candidatePolicy),
    },
  };
  return { state: 'read', ...base, report };
}
