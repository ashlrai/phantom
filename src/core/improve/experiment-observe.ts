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
 * observedDelta used to be the one field this report could not produce:
 * the record's `metric.name` is free text with no registry mapping it to
 * a measured column, so inventing a delta would fabricate evidence. The
 * report now resolves the declared name through EXPERIMENT_METRIC_COLUMNS
 * — a closed registry, not a convention — and emits `metric_delta`: the
 * candidate-minus-control value on the mapped arm column, the per-arm
 * inputs and the expand gate's bound check (`bound_met`, the same
 * direction rule experiments.ts meetsBound applies). An unregistered
 * name, an unreadable jobs ledger or an unmeasured column still yields
 * null with a recorded reason — unknown stays unknown, never a guessed
 * 0. The report still writes nothing and journals nothing: it is
 * evidence for the caller, which picks the expand/contain event and
 * writes it itself after checking windowComplete, guardrailBreaches and
 * the completedPerArm floors.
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
import {
  foldExperimentArms,
  type ExperimentArmTally,
} from '../router/experiment-arms.js';
import {
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../router/outcomes.js';
import {
  authorizedCandidatePermille,
  experimentJournalPath,
  experimentRecordDigest,
  experimentStates,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentKind,
  type ExperimentRecord,
  type ExperimentState,
} from './experiments.js';

export const EXPERIMENT_OBSERVE_SCHEMA = 'improve.experiment-observe.v1';

/**
 * The measured arm-tally columns a declared metric name may resolve to —
 * the same keys ExperimentArmEvidence carries. `metric.name` is free
 * text bounded only by EXPERIMENT_ID_RE, so the mapping is an explicit
 * closed registry rather than a naming convention: each measured column
 * answers to its kebab-case declaration and its snake_case column
 * spelling. Any other name stays unregistered and observed_delta stays
 * null — the report never guesses which column the author meant.
 */
export type ExperimentMetricColumn = 'merge_rate' | 'ci_first_pass_rate' | 'cost_usd_mean' | 'wall_s_mean';
export const EXPERIMENT_METRIC_COLUMNS: Readonly<Record<string, ExperimentMetricColumn>> = Object.freeze({
  'merge-rate': 'merge_rate',
  'merge_rate': 'merge_rate',
  'ci-first-pass-rate': 'ci_first_pass_rate',
  'ci_first_pass_rate': 'ci_first_pass_rate',
  'cost-usd-mean': 'cost_usd_mean',
  'cost_usd_mean': 'cost_usd_mean',
  'wall-s-mean': 'wall_s_mean',
  'wall_s_mean': 'wall_s_mean',
});

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * One declared arm's measured evidence. The completion fields are this
 * module's addition over the arm tally; the merge/CI/cost/wall fields
 * are foldExperimentArms' own columns verbatim — same denominators,
 * same null-when-unrecorded rules.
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
}

export interface ExperimentObserveReport {
  schema: typeof EXPERIMENT_OBSERVE_SCHEMA;
  experiment: {
    id: string;
    kind: ExperimentKind;
    state: ExperimentState;
    ownerScope: string;
    dataClass: string;
    /** authorizedCandidatePermille(record) — live exposure right now, 0 outside canary/expanded. */
    candidatePermille: number;
    /** experimentRecordDigest — the value the active-policy pointer pins. */
    digest: string;
    /** The record's declared metric, echoed verbatim — no measured delta is invented. */
    metric: ExperimentRecord['metric'];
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
  };
  /**
   * Per-arm tallies over the labeled cohort; null when the jobs ledger
   * did not read — unknown evidence stays unknown, never zeroed.
   * `other` lists cells under this ab whose arm label is neither
   * 'candidate' nor 'control' (including a missing arm label) —
   * unexpected exposure surfaced honestly, never folded into an arm.
   */
  arms: {
    candidate: ExperimentArmEvidence;
    control: ExperimentArmEvidence;
    other: ExperimentArmTally[];
  } | null;
  /**
   * The observedDelta evidence an outcome/expand event would carry:
   * candidate minus control on the measured column the declared metric
   * name resolves to through EXPERIMENT_METRIC_COLUMNS. Suggestion
   * only — the report writes nothing; the caller still checks
   * windowComplete, guardrailBreaches and the completedPerArm floors
   * and journals the event itself. `observed_delta` is null unless the
   * name is registered, the jobs ledger read and BOTH arms measured the
   * column — unknown stays unknown, never a guessed 0. `bound_met`
   * applies the expand gate's direction rule (the same check
   * experiments.ts meetsBound runs on the journaled delta) to the
   * computed value; it is null whenever observed_delta is.
   */
  metric_delta: {
    /** The resolved measured column; null when the declared name is not registered. */
    column: ExperimentMetricColumn | null;
    /** The candidate arm's value on the column; null when unmeasured, unregistered or arms unreadable. */
    candidate: number | null;
    /** The control arm's value on the column; same null rules as candidate. */
    control: number | null;
    /** candidate - control on the resolved column; null unless both arms measured it. */
    observed_delta: number | null;
    /** Whether observed_delta meets the declared bound in the metric's direction; null with observed_delta. */
    bound_met: boolean | null;
    /** Why observed_delta is null; null when a delta was computed. */
    reason: 'unregistered-metric' | 'arms-unreadable' | 'column-unmeasured' | null;
  };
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
  };
}

/**
 * Resolve the declared metric name to a measured column and compute the
 * candidate-minus-control delta the expand/contain event's observedDelta
 * would carry. bound_met mirrors experiments.ts meetsBound — increase
 * requires observed >= predictedDelta, decrease observed <= predictedDelta
 * — applied to the computed value only; it is evidence for the caller's
 * event decision, never a journaled transition.
 */
function metricDelta(
  metric: ExperimentRecord['metric'],
  arms: ExperimentObserveReport['arms'],
): ExperimentObserveReport['metric_delta'] {
  const column = EXPERIMENT_METRIC_COLUMNS[metric.name] ?? null;
  if (column === null) {
    return { column: null, candidate: null, control: null, observed_delta: null, bound_met: null, reason: 'unregistered-metric' };
  }
  if (arms === null) {
    return { column, candidate: null, control: null, observed_delta: null, bound_met: null, reason: 'arms-unreadable' };
  }
  const candidate = arms.candidate[column];
  const control = arms.control[column];
  if (candidate === null || control === null) {
    return { column, candidate, control, observed_delta: null, bound_met: null, reason: 'column-unmeasured' };
  }
  const observed = round6(candidate - control);
  return {
    column,
    candidate,
    control,
    observed_delta: observed,
    bound_met: metric.direction === 'increase'
      ? observed >= metric.predictedDelta
      : observed <= metric.predictedDelta,
    reason: null,
  };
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

  let arms: ExperimentObserveReport['arms'] = null;
  if (read.state === 'read') {
    const cells = foldExperimentArms(labeled);
    const cellFor = (arm: string) => cells.find((c) => c.arm === arm);
    arms = {
      candidate: armEvidence('candidate', labeled, cellFor('candidate'), record.allocation.minCompletedPerArm),
      control: armEvidence('control', labeled, cellFor('control'), record.allocation.minCompletedPerArm),
      other: cells.filter((c) => c.arm !== 'candidate' && c.arm !== 'control'),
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
      candidatePermille: authorizedCandidatePermille(record),
      digest: experimentRecordDigest(record),
      metric: { ...record.metric },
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
    },
    arms,
    metric_delta: metricDelta(record.metric, arms),
  };
  return { state: 'read', ...base, report };
}
