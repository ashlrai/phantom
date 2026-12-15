/**
 * improve.experiment-report — the fleet-wide runtime-policy experiment
 * report (`phm improve experiment report`). The recursive-self-improvement
 * strategy (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md,
 * "The loop itself") names the missing publication: "Publish prediction
 * error, experiment yield and negative results." Every other experiment
 * surface is per-experiment (`observe <id>` folds one arm cohort) or
 * per-transition (the journal itself); nothing folded the whole verified
 * journal into the yield and calibration picture the proposer needs to
 * learn what not to retry.
 *
 * The report composes two already-verified sources, nothing new is
 * measured here:
 *
 *  - The improve.experiment.v1 journal (readExperimentJournal's verified
 *    digest chain) supplies each experiment's declared metric
 *    (name/direction/predictedDelta), its journaled outcome.observedDelta
 *    (non-null only after a successful expand — the expand gate's own
 *    bound-checked value), its transition history (states entered, row
 *    count, first/last timestamps) and its latest record.
 *  - observeExperiment (src/core/improve/experiment-observe.ts) supplies
 *    the CURRENT measured arm cohort for the same id — the jobs-ledger
 *    fold over retained outcomes stamped ab=<id>, the resolved
 *    metric_column, and the policy-effect basis assessment. Composed per
 *    id it re-reads the bounded jobs tail once per experiment; journals
 *    are small (the track is new) and the report is operator-invoked, so
 *    the redundant bounded reads are accepted for zero refactor risk.
 *
 * What the fold adds on top:
 *
 *  - yield.by_state / by_kind / ever_reached — the funnel counts: how
 *    many experiments sit in each state now, per kind, and how many ever
 *    reached each milestone (canary/expanded are the live-exposure ones).
 *  - prediction — per experiment, predicted_delta beside BOTH deltas that
 *    exist: `journaled` (the expand-gated observedDelta, present only for
 *    expanded experiments) and `measured` (the metric column's current
 *    candidate-minus-control arm delta with its own denominators — the
 *    same arithmetic expand would gate on, measured now over the retained
 *    window, so contained/closed experiments whose measured delta never
 *    reached the journal still publish their prediction error). Each
 *    carries delta_minus_predicted and bound_met computed by the same
 *    meetsBound rule the expand transition enforces.
 *  - measurement honesty — an experiment whose declared metric.name
 *    resolves no measured column (experimentMetricColumn null) can never
 *    self-measure from the jobs ledger; those ids list under
 *    yield.metric_column_unresolved rather than silently reading as
 *    prediction misses. measurement_note carries the per-id reason a
 *    measurement is absent (jobs ledger state or an observe refusal).
 *
 * Honesty rules, same as every other improve-plane source:
 *  - Read-only. Nothing here writes the journal, the pointer, the queue
 *    or the policy store; observeExperiment is itself read-only.
 *  - Fail-closed on the journal: only state 'read' yields experiment
 *    rows. 'missing' is the clean empty-install report (zero experiments,
 *    no measurement attempted). corrupt/unreadable/not-file/too-large/
 *    error report their state with experiments: [] — unverifiable
 *    evidence publishes nothing.
 *  - Unknown stays unknown. A jobs ledger that did not read leaves
 *    measurement null with the ledger's own state in evidence.jobs_states
 *    — never zeroed tallies. observed_delta null inside a measured block
 *    means the column was resolved but an arm recorded no evidence;
 *    bound_met is then null, not false.
 *  - bound_met reuses experiments.ts meetsBound — the same direction-
 *    aware comparison the expand gate applies — so the report's verdict
 *    can never drift from the transition rule it describes.
 */
import {
  authorizedCandidatePermille,
  experimentJournalPath,
  experimentKindIsPerJob,
  experimentRecordDigest,
  experimentStates,
  EXPERIMENT_KINDS,
  EXPERIMENT_STATES,
  meetsBound,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentKind,
  type ExperimentRecord,
  type ExperimentState,
} from './experiments.js';
import {
  observeExperiment,
  type ExperimentArmDelta,
  type ExperimentArmEvidence,
} from './experiment-observe.js';
import type { RouterOutcomeRead } from '../router/outcomes.js';

export const EXPERIMENT_REPORT_SCHEMA = 'improve.experiment-report.v1';

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

/** Per-arm measured cohort for one experiment, folded from observeExperiment. */
export interface ExperimentArmMeasurement {
  /** Outcomes in the retained jobs window stamped ab=<id> (both arms and other cells). */
  labeled_outcomes: number;
  /** Health of the jobs.jsonl tail the tallies folded; only 'read' is trustworthy. */
  jobs_state: RouterOutcomeRead['state'];
  jobs_truncated: boolean;
  candidate: ExperimentArmEvidence;
  control: ExperimentArmEvidence;
  /** Cells under this ab= whose arm label is neither candidate nor control. */
  other_arms: number;
  /** The declared metric column's candidate-minus-control delta; null when the name resolved no column or the fold had no arms. */
  metric_delta: ExperimentArmDelta | null;
  /**
   * Whether the resolved arm policy pair can underwrite a policy-effect
   * reading of the deltas (policyPairAssessment) — null when the question
   * is unanswerable (unreadable store), false when the arms ran identical
   * or absent policy, so a delta is task-mix noise rather than evidence.
   */
  policy_effect_basis: boolean | null;
}

/** The two deltas a declared prediction can be scored against, kept separate. */
export interface ExperimentPredictionBlock {
  /** The record's declared predictedDelta, verbatim. */
  predicted_delta: number;
  /**
   * The expand-gated observedDelta the journal recorded — non-null only
   * for experiments that reached 'expanded' (the only transition that
   * writes outcome.observedDelta). bound_met applies the same meetsBound
   * rule expand enforced; an expanded experiment always reads true here
   * because the gate refused anything else — the interesting errors are
   * in `measured`, below.
   */
  journaled: {
    observed_delta: number;
    delta_minus_predicted: number;
    bound_met: boolean;
  } | null;
  /**
   * The declared metric column's current candidate-minus-control arm
   * delta over the retained jobs window — present whenever the metric
   * name resolved a column, even when the delta itself is unmeasured
   * (observed_delta null: an arm recorded no evidence for the column).
   * This is the prediction-error evidence for experiments whose
   * measurement never reached the journal: contained, closed or failed
   * experiments still publish what their arms actually did.
   */
  measured: {
    column: ExperimentArmDelta['column'];
    observed_delta: number | null;
    delta_minus_predicted: number | null;
    bound_met: boolean | null;
    candidate_n: number;
    control_n: number;
  } | null;
}

export interface ExperimentReportEntry {
  id: string;
  kind: ExperimentKind;
  /** Latest journaled state. */
  state: ExperimentState;
  owner_scope: string;
  data_class: string;
  /** experimentRecordDigest — the value the active-policy pointer pins. */
  digest: string;
  /** Whether the kind has a per-job dispatch surface (EXPERIMENT_PER_JOB_KINDS). */
  job_surface: boolean;
  /** authorizedCandidatePermille(record) — live exposure right now, 0 outside canary/expanded. */
  candidate_permille: number;
  metric: ExperimentRecord['metric'];
  /** The measured arm-tally column metric.name resolves to; null when unrecognized. */
  metric_column: ExperimentArmDelta['column'] | null;
  allocation: {
    min_completed_per_arm: number;
    canary_permille: number;
    expanded_permille: number;
    holdout_permille: number;
  };
  journal: {
    rows: number;
    first_at: string | null;
    last_at: string | null;
    /** Distinct states the id entered, in first-seen journal order ('proposed' always first). */
    reached: ExperimentState[];
  };
  /** The latest record's outcome block — the journaled observedDelta and terminal reason. */
  outcome: { observed_delta: number | null; reason: string | null };
  /** Per-arm measured cohort; null when the jobs ledger did not read or observe refused. */
  measurement: ExperimentArmMeasurement | null;
  /** Why measurement is null: the jobs ledger state or the observe refusal reason. */
  measurement_note: string | null;
  prediction: ExperimentPredictionBlock;
}

export interface ExperimentFleetYield {
  experiments: number;
  journal_rows: number;
  /** Latest-state counts across all experiments; every state key present, zero-filled. */
  by_state: Record<ExperimentState, number>;
  /** Per-kind totals plus that kind's own by_state fold. */
  by_kind: Record<ExperimentKind, { total: number; by_state: Record<ExperimentState, number> }>;
  /** How many experiments ever entered each state (first-seen `to` across their rows). */
  ever_reached: Record<ExperimentState, number>;
  /** Experiments whose latest record carries a journaled observedDelta (expanded only). */
  with_journaled_outcome: number;
  /** Experiments whose retained-window cohort recorded at least one labeled outcome. */
  with_measured_cohort: number;
  /** Ids whose declared metric.name resolved no measured column — they cannot self-measure from the jobs ledger. */
  metric_column_unresolved: string[];
  prediction: {
    journaled: { measured: number; bound_met: number; bound_missed: number };
    measured: { measured: number; bound_met: number; bound_missed: number };
  };
}

export interface ExperimentFleetReport {
  schema: typeof EXPERIMENT_REPORT_SCHEMA;
  journal: {
    state: ExperimentJournalRead['state'];
    path: string;
    rows: number;
    head: string | null;
  };
  yield: ExperimentFleetYield;
  experiments: ExperimentReportEntry[];
  evidence: {
    /** Distinct jobs-ledger states the per-experiment observe reads returned; empty when no experiment needed measuring. */
    jobs_states: string[];
  };
}

const zeroStates = <T extends string>(keys: readonly T[]): Record<T, number> =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<T, number>;

/**
 * Read-only fleet-wide experiment report. Composes the verified journal
 * with one observeExperiment call per experiment id; a journal that did
 * not read ('missing' included handled as the clean empty state) yields
 * zero experiment rows and no measurement attempts.
 */
export async function experimentFleetReport(opts: {
  journalPath?: string;
  runsDir?: string;
} = {}): Promise<ExperimentFleetReport> {
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const journal = readExperimentJournal(journalPath);

  const experiments: ExperimentReportEntry[] = [];
  const jobsStates = new Set<string>();

  if (journal.state === 'read') {
    const latest = experimentStates(journal);
    // Per-id journal activity: row count, first/last timestamps, entered states.
    const activity = new Map<string, { rows: number; firstAt: string | null; lastAt: string | null; reached: ExperimentState[]; reachedSet: Set<ExperimentState> }>();
    for (const row of journal.rows) {
      let a = activity.get(row.id);
      if (!a) {
        a = { rows: 0, firstAt: row.at, lastAt: row.at, reached: [], reachedSet: new Set() };
        activity.set(row.id, a);
      }
      a.rows += 1;
      a.lastAt = row.at;
      if (!a.reachedSet.has(row.to)) {
        a.reachedSet.add(row.to);
        a.reached.push(row.to);
      }
    }

    for (const [id, record] of latest) {
      const obs = await observeExperiment({
        id,
        journalPath,
        ...(opts.runsDir !== undefined ? { runsDir: opts.runsDir } : {}),
      });
      const a = activity.get(id) ?? { rows: 0, firstAt: null, lastAt: null, reached: [], reachedSet: new Set<ExperimentState>() };

      let measurement: ExperimentArmMeasurement | null = null;
      let measurementNote: string | null = null;
      let metricColumn: ExperimentArmDelta['column'] | null = null;
      let metricDelta: ExperimentArmDelta | null = null;
      if (obs.state === 'read') {
        const r = obs.report;
        metricColumn = r.experiment.metric_column;
        metricDelta = r.arms?.metric_delta ?? null;
        jobsStates.add(r.evidence.jobs_state);
        if (r.arms === null) {
          measurementNote = `jobs-ledger-${r.evidence.jobs_state}`;
        } else {
          measurement = {
            labeled_outcomes: r.evidence.labeled_outcomes,
            jobs_state: r.evidence.jobs_state,
            jobs_truncated: r.evidence.jobs_truncated,
            candidate: r.arms.candidate,
            control: r.arms.control,
            other_arms: r.arms.other.length,
            metric_delta: r.arms.metric_delta,
            policy_effect_basis: r.policy_documents.assessment.policy_effect_basis,
          };
        }
      } else {
        measurementNote = `observe-${obs.reason}`;
      }

      const journaledObserved = record.outcome.observedDelta;
      const predicted = record.metric.predictedDelta;
      experiments.push({
        id,
        kind: record.kind,
        state: record.state,
        owner_scope: record.ownerScope,
        data_class: record.dataClass,
        digest: experimentRecordDigest(record),
        job_surface: experimentKindIsPerJob(record.kind),
        candidate_permille: authorizedCandidatePermille(record),
        metric: { ...record.metric },
        metric_column: metricColumn,
        allocation: {
          min_completed_per_arm: record.allocation.minCompletedPerArm,
          canary_permille: record.allocation.canaryPermille,
          expanded_permille: record.allocation.expandedPermille,
          holdout_permille: record.allocation.holdoutPermille,
        },
        journal: { rows: a.rows, first_at: a.firstAt, last_at: a.lastAt, reached: a.reached },
        outcome: { observed_delta: journaledObserved, reason: record.outcome.reason },
        measurement,
        measurement_note: measurementNote,
        prediction: {
          predicted_delta: predicted,
          journaled: journaledObserved === null ? null : {
            observed_delta: journaledObserved,
            delta_minus_predicted: round6(journaledObserved - predicted),
            bound_met: meetsBound(record, journaledObserved),
          },
          measured: metricDelta === null ? null : {
            column: metricDelta.column,
            observed_delta: metricDelta.delta,
            delta_minus_predicted: metricDelta.delta === null ? null : round6(metricDelta.delta - predicted),
            bound_met: metricDelta.delta === null ? null : meetsBound(record, metricDelta.delta),
            candidate_n: metricDelta.candidate_n,
            control_n: metricDelta.control_n,
          },
        },
      });
    }
  }

  // Yield fold — pure counting over the entries just built (and the
  // journal's own row count, which stands even when no experiment rows
  // could be trusted... except a non-'read' journal yields rows:[] by
  // readExperimentJournal's own contract, so journal.rows is honest).
  const byState = zeroStates(EXPERIMENT_STATES);
  const byKind = Object.fromEntries(
    EXPERIMENT_KINDS.map((k) => [k, { total: 0, by_state: zeroStates(EXPERIMENT_STATES) }]),
  ) as ExperimentFleetYield['by_kind'];
  const everReached = zeroStates(EXPERIMENT_STATES);
  const yieldBlock: ExperimentFleetYield = {
    experiments: experiments.length,
    journal_rows: journal.rows.length,
    by_state: byState,
    by_kind: byKind,
    ever_reached: everReached,
    with_journaled_outcome: 0,
    with_measured_cohort: 0,
    metric_column_unresolved: [],
    prediction: {
      journaled: { measured: 0, bound_met: 0, bound_missed: 0 },
      measured: { measured: 0, bound_met: 0, bound_missed: 0 },
    },
  };
  for (const e of experiments) {
    byState[e.state] += 1;
    byKind[e.kind].total += 1;
    byKind[e.kind].by_state[e.state] += 1;
    for (const s of e.journal.reached) everReached[s] += 1;
    if (e.outcome.observed_delta !== null) yieldBlock.with_journaled_outcome += 1;
    if (e.measurement !== null && e.measurement.labeled_outcomes > 0) yieldBlock.with_measured_cohort += 1;
    if (e.metric_column === null) yieldBlock.metric_column_unresolved.push(e.id);
    const j = e.prediction.journaled;
    if (j !== null) {
      yieldBlock.prediction.journaled.measured += 1;
      if (j.bound_met) yieldBlock.prediction.journaled.bound_met += 1;
      else yieldBlock.prediction.journaled.bound_missed += 1;
    }
    const m = e.prediction.measured;
    if (m !== null && m.observed_delta !== null) {
      yieldBlock.prediction.measured.measured += 1;
      if (m.bound_met === true) yieldBlock.prediction.measured.bound_met += 1;
      else if (m.bound_met === false) yieldBlock.prediction.measured.bound_missed += 1;
    }
  }

  return {
    schema: EXPERIMENT_REPORT_SCHEMA,
    journal: {
      state: journal.state,
      path: journal.path,
      rows: journal.rows.length,
      head: journal.rows.length > 0 ? journal.rows[journal.rows.length - 1]!.digest : null,
    },
    yield: yieldBlock,
    experiments,
    evidence: { jobs_states: [...jobsStates].sort() },
  };
}
