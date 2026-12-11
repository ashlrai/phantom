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
 * `metric_delta` binds the declared metric to a measured column through
 * the closed EXPERIMENT_METRIC_COLUMNS registry — 'merge-rate',
 * 'ci-first-pass-rate', 'cost-usd-mean' and 'wall-s-mean', with names
 * normalized case- and separator-insensitively. A registered name with
 * coverage on both arms yields observed_delta = candidate - control —
 * the signed figure expand's meetsBound judges in the metric's declared
 * direction. An unregistered name or an arm missing the column's
 * coverage reports its own resolution and keeps observed_delta null:
 * the expand event still needs a hand-picked column in those cases,
 * and unknown stays unknown, never a guessed delta.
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
   * The declared metric's measured delta over the same cohort —
   * candidate minus control on the column the closed registry maps
   * metric.name to, each arm's coverage beside it. Null when `arms` is
   * null (the jobs ledger did not read); 'unregistered-metric' and
   * 'unmeasured' resolutions keep observed_delta null — unknown stays
   * unknown, and the expand event still needs a hand-picked column.
   */
  metric_delta: ExperimentMetricDelta | null;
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

/**
 * The closed metric-name registry behind `metric_delta`: which measured
 * arm column a declared `metric.name` reads for the expand event's
 * observedDelta. The record's metric.name stays free text — only a name
 * that normalizes onto one of these canonical spellings resolves; every
 * other declaration reports 'unregistered-metric' and observed_delta
 * stays null, never a guessed column.
 */
export type ExperimentMetricColumn = 'merge_rate' | 'ci_first_pass_rate' | 'cost_usd_mean' | 'wall_s_mean';

const EXPERIMENT_METRIC_COLUMNS: Readonly<Record<string, ExperimentMetricColumn>> = {
  'merge-rate': 'merge_rate',
  'ci-first-pass-rate': 'ci_first_pass_rate',
  'cost-usd-mean': 'cost_usd_mean',
  'wall-s-mean': 'wall_s_mean',
};

/** Lowercase the declared name and collapse every non-alphanumeric run to one '-', so 'merge_rate', 'Merge Rate' and 'MERGE-RATE' resolve alike. */
export function normalizeExperimentMetricName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** One column's measured value and its own coverage denominator on an arm. */
const METRIC_COLUMN_READ: Record<ExperimentMetricColumn, {
  value: (arm: ExperimentArmEvidence) => number | null;
  coverage: (arm: ExperimentArmEvidence) => number;
}> = {
  merge_rate: { value: (a) => a.merge_rate, coverage: (a) => a.resolved },
  ci_first_pass_rate: { value: (a) => a.ci_first_pass_rate, coverage: (a) => a.ci_first_pass_known },
  cost_usd_mean: { value: (a) => a.cost_usd_mean, coverage: (a) => a.cost_known },
  wall_s_mean: { value: (a) => a.wall_s_mean, coverage: (a) => a.wall_known },
};

export interface ExperimentMetricDelta {
  /** The normalized declared name the registry resolved on. */
  metric: string;
  /**
   * 'resolved' — the name maps to a measured column and both arms
   * recorded its coverage, so observed_delta is computed;
   * 'unregistered-metric' — the declared name maps to no measured
   * column (the caller still picks one by hand);
   * 'unmeasured' — the name resolved but at least one arm recorded no
   * coverage for the column, so the delta stays unknown.
   */
  resolution: 'resolved' | 'unregistered-metric' | 'unmeasured';
  /** The ExperimentArmEvidence column the delta reads; null when unregistered. */
  column: ExperimentMetricColumn | null;
  candidate_value: number | null;
  control_value: number | null;
  /** The column's own coverage denominator per arm (resolved, ci_first_pass_known, cost_known or wall_known); null when unregistered. */
  candidate_coverage: number | null;
  control_coverage: number | null;
  /** candidate_value - control_value at 6dp — the signed delta expand's meetsBound judges in the metric's declared direction; null unless resolution==='resolved'. */
  observed_delta: number | null;
  /** Why observed_delta stayed null; null when computed. */
  reason: string | null;
}

/**
 * The declared metric's measured delta over one arm pair: candidate
 * minus control on the column the closed registry maps metric.name to.
 * Pure — the same (name, arms) always derives the same delta.
 */
export function experimentObservedDelta(
  metricName: string,
  candidate: ExperimentArmEvidence,
  control: ExperimentArmEvidence,
): ExperimentMetricDelta {
  const metric = normalizeExperimentMetricName(metricName);
  const column = EXPERIMENT_METRIC_COLUMNS[metric] ?? null;
  if (column === null) {
    return {
      metric, resolution: 'unregistered-metric', column: null,
      candidate_value: null, control_value: null,
      candidate_coverage: null, control_coverage: null,
      observed_delta: null, reason: 'metric-name-not-registered',
    };
  }
  const read = METRIC_COLUMN_READ[column];
  const candidateValue = read.value(candidate);
  const controlValue = read.value(control);
  const candidateCoverage = read.coverage(candidate);
  const controlCoverage = read.coverage(control);
  if (candidateValue === null || controlValue === null) {
    return {
      metric, resolution: 'unmeasured', column,
      candidate_value: candidateValue, control_value: controlValue,
      candidate_coverage: candidateCoverage, control_coverage: controlCoverage,
      observed_delta: null, reason: 'arm-coverage-missing',
    };
  }
  return {
    metric, resolution: 'resolved', column,
    candidate_value: candidateValue, control_value: controlValue,
    candidate_coverage: candidateCoverage, control_coverage: controlCoverage,
    observed_delta: Math.round((candidateValue - controlValue) * 1e6) / 1e6,
    reason: null,
  };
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
    metric_delta: arms === null
      ? null
      : experimentObservedDelta(record.metric.name, arms.candidate, arms.control),
  };
  return { state: 'read', ...base, report };
}
