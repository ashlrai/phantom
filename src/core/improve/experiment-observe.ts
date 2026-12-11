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
 * `observedDelta` stays the caller's to declare — the journaled
 * expand/contain transition re-validates whatever value is written —
 * but the arithmetic is no longer manual. The report's `observed`
 * block carries the candidate − control delta of every measured column
 * (merge_rate, ci_first_pass_rate, cost_usd_mean, wall_s_mean — each
 * null when either arm recorded no coverage for it) and, when the
 * record's free-text `metric.name` canonicalizes onto exactly one of
 * those column names, that column's delta as `observed.observedDelta`.
 * Canonicalization is spelling-only — case and separator folding
 * ('merge-rate', 'merge_rate' and 'Merge Rate' all bind merge_rate)
 * — so a descriptive name like 'durable-completions-per-assignment'
 * binds nothing and reports null, never a guessed delta. For a bound
 * name whose column either arm left unmeasured the delta is likewise
 * null: unknown stays unknown, and the caller still picks the measured
 * column semantically when the name resolves to none.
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

/**
 * The measured arm columns an observedDelta can be computed over —
 * the same field names ExperimentArmEvidence reports. A record's
 * free-text metric.name binds to one of these only through
 * spelling canonicalization (bindObservedColumn); anything else is
 * unmapped and stays unknown.
 */
export const EXPERIMENT_OBSERVED_COLUMNS = [
  'merge_rate',
  'ci_first_pass_rate',
  'cost_usd_mean',
  'wall_s_mean',
] as const;
export type ExperimentObservedColumn = (typeof EXPERIMENT_OBSERVED_COLUMNS)[number];

/** Candidate − control per measured column; each null when either arm recorded no coverage for it. */
export interface ExperimentObservedDeltas {
  merge_rate: number | null;
  ci_first_pass_rate: number | null;
  cost_usd_mean: number | null;
  wall_s_mean: number | null;
}

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Spelling-only canonicalization of a declared metric name: lowercase,
 * every run of non-alphanumerics folded to a single underscore, edge
 * underscores stripped. 'merge-rate', 'merge_rate', 'Merge Rate' and
 * 'merge.rate' all canonicalize to 'merge_rate'; a descriptive name
 * like 'durable-completions-per-assignment' canonicalizes to itself
 * and binds nothing.
 */
function canonicalMetricName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** The measured column a declared metric name binds to, or null when it names none. */
function bindObservedColumn(name: string): ExperimentObservedColumn | null {
  const canonical = canonicalMetricName(name);
  return (EXPERIMENT_OBSERVED_COLUMNS as readonly string[]).includes(canonical)
    ? (canonical as ExperimentObservedColumn)
    : null;
}

function columnDelta(candidate: number | null, control: number | null): number | null {
  return candidate === null || control === null ? null : round6(candidate - control);
}

/**
 * The observed block: every measured column's candidate − control
 * delta over the labeled cohort, the column the declared metric name
 * bound to, and that column's delta as the observedDelta an
 * expand/contain event may cite. Deltas are null — never zeroed —
 * when the jobs ledger did not read or either arm left the column
 * unmeasured.
 */
function observedBlock(
  metricName: string,
  arms: ExperimentObserveReport['arms'],
): ExperimentObserveReport['observed'] {
  const metric_column = bindObservedColumn(metricName);
  const columns: ExperimentObservedDeltas = arms === null
    ? { merge_rate: null, ci_first_pass_rate: null, cost_usd_mean: null, wall_s_mean: null }
    : {
        merge_rate: columnDelta(arms.candidate.merge_rate, arms.control.merge_rate),
        ci_first_pass_rate: columnDelta(arms.candidate.ci_first_pass_rate, arms.control.ci_first_pass_rate),
        cost_usd_mean: columnDelta(arms.candidate.cost_usd_mean, arms.control.cost_usd_mean),
        wall_s_mean: columnDelta(arms.candidate.wall_s_mean, arms.control.wall_s_mean),
      };
  return {
    metric_column,
    observedDelta: metric_column === null ? null : columns[metric_column],
    columns,
  };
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
   * The observedDelta evidence an expand/contain event cites, computed
   * candidate − control over the same labeled cohort: `columns` carries
   * every measured column's delta (each null when either arm recorded
   * no coverage for it — and all null when the jobs ledger did not
   * read), `metric_column` is the column the record's declared
   * metric.name bound to through spelling canonicalization (null when
   * the free-text name names no measured column), and `observedDelta`
   * is that bound column's delta — null unless the name resolved AND
   * both arms measured it. Sign convention is candidate minus control
   * in the column's own units; the record's direction and
   * predictedDelta interpret it, and the journaled transition
   * re-validates the declared bound. This is arithmetic over the arm
   * tallies, never a fabricated effect.
   */
  observed: {
    metric_column: ExperimentObservedColumn | null;
    observedDelta: number | null;
    columns: ExperimentObservedDeltas;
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
    observed: observedBlock(record.metric.name, arms),
  };
  return { state: 'read', ...base, report };
}
