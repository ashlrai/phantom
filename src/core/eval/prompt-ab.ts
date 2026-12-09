/**
 * prompt-ab.ts — RQ-SELFOPT-PROMPT-OPT: the prompt-variant A/B engine.
 *
 * Replays each prompt variant as a router policy over a frozen outcome log
 * (router-eval.v1) through the RQ-SELFOPT-EVAL-HARNESS evaluator, and applies
 * a promotion gate per job class. A challenger is promoted only on a
 * significant lift: non-overlapping Wilson 95% intervals on merge rate, a
 * minimum resolved cohort on both arms, bounded unobserved coverage, and a
 * cost-per-merge guardrail. Anything short of that is a documented hold —
 * never a quiet promotion.
 *
 * Honesty stance (inherited from the harness): outcomes only ever come from
 * the recorded arm or a frozen counterfactual row; unobserved decisions are
 * counted, not estimated. "Before" numbers are the control variant replayed
 * over the same cohort as the challenger, not a different dataset.
 *
 * Two evidence shapes feed the same gate:
 *
 *   - evaluatePromptExperiment — counterfactual replay. Each variant is
 *     replayed as "always pick this arm" over the frozen set; decisions
 *     that differ from the recorded arm resolve through the line's frozen
 *     `arms` table or count 'unobserved'. This is the strongest evidence —
 *     the same jobs measured under every arm — but it needs the frozen
 *     counterfactual surface only hand-built or benchmark datasets carry.
 *   - evaluatePromptExperimentCohort — recorded-arm (between-subjects)
 *     comparison. Trajectory-folded datasets carry no `arms` table, so the
 *     replay can never measure them; but their lines DO record which arm
 *     each job actually ran (`chosen`) and how it ended. The live A/B
 *     bucketing is deterministic on the job id, so the per-arm recorded
 *     populations are randomized cohorts — the standard shape a real A/B
 *     test analyzes. The cohort evaluator partitions each class's
 *     'ab'-stamped lines by recorded arm and applies the SAME gate
 *     (minimum resolved per arm, bounded unresolved coverage, disjoint
 *     Wilson intervals, cost guardrail) to the realized per-arm outcomes.
 *     'promoted'-stamped lines are excluded: post-promotion traffic ran
 *     the winner on every job and is not arm-randomized evidence.
 */

import {
  evaluateRouterPolicy,
  formatEvalMetric,
  formatEvalMinutes,
  formatEvalPct,
  formatEvalUsd,
  outcomeMetricReports,
  policyJobView,
  type MetricReport,
  type OutcomeMetricItem,
  type PolicyJobView,
  type RouterEvalDataset,
  type RouterEvalJob,
  type RouterOutcome,
  type RouterPolicy,
  type TerminalOutcome,
} from './router-eval.js';
import type { PromptPromotionEvidence, PromptPromotionRecord, PromptPromotionsRegistry } from './prompt-promotions.js';
import {
  classifyPromptJob,
  promptGate,
  type PromotionGateSpec,
  type PromptClassSpec,
  type PromptExperimentSpec,
} from './prompt-variants.js';

// ---------------------------------------------------------------------------
// Variant policies — each arm replayed as "always pick this prompt"
// ---------------------------------------------------------------------------

function variantPolicy(arm: string): RouterPolicy {
  return {
    name: `variant:${arm}`,
    decide(job: PolicyJobView) {
      if (job.candidates.length > 0 && !job.candidates.includes(arm)) {
        return { arm: null, reason: `${arm} is not an eligible candidate` };
      }
      return { arm, reason: `experiment arm ${arm}` };
    },
  };
}

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

export interface PromptArmEval {
  arm: string;
  cohort: number;
  resolved: number;
  merged: number;
  unobserved: number;
  held: number;
  mergeRate: MetricReport;
  costPerMergedPrUsd: MetricReport;
  tokensPerMergedPr: MetricReport;
  wallTimeMsMean: MetricReport;
}

export type PromotionVerdict =
  | 'promoted'
  | 'no-lift'
  | 'not-significant'
  | 'insufficient-data'
  | 'thin-coverage'
  | 'cost-regression';

export interface PromptChallengerResult {
  eval: PromptArmEval;
  verdict: PromotionVerdict;
  /** after - before merge rate, in points; null when either side is unknown. */
  liftPoints: number | null;
}

export interface PromptClassReport {
  classId: string;
  jobs: number;
  control: PromptArmEval;
  challengers: PromptChallengerResult[];
  /** Arm of the promoted challenger, if any passed the gate. */
  winner: string | null;
}

export interface PromptAbReport {
  schemaVersion: 1;
  /** Which evidence shape produced these verdicts — stamped onto promotion records. */
  evidence: PromptPromotionEvidence;
  experimentId: string;
  generatedAt: string;
  dataset: { id?: string; sha256: string; jobs: number };
  gate: PromotionGateSpec;
  classes: PromptClassReport[];
  /** One record per promoted class — the registry's `promoted` payload. */
  promotions: PromptPromotionRecord[];
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function armEval(dataset: RouterEvalDataset, jobs: RouterEvalDataset['jobs'], arm: string): PromptArmEval {
  const report = evaluateRouterPolicy(
    { meta: dataset.meta, jobs, sha256: dataset.sha256 },
    variantPolicy(arm),
  );
  return {
    arm,
    cohort: report.coverage.jobs,
    resolved: report.coverage.resolved,
    merged: report.perArm.find((a) => a.arm === arm)?.merged ?? 0,
    unobserved: report.coverage.unobserved,
    held: report.coverage.held,
    mergeRate: report.mergeRate,
    costPerMergedPrUsd: report.costPerMergedPrUsd,
    tokensPerMergedPr: report.tokensPerMergedPr,
    wallTimeMsMean: report.wallTimeMsMean,
  };
}

/** The gate, checked in explainable order — first failure is the verdict. */
function gateVerdict(control: PromptArmEval, challenger: PromptArmEval, gate: PromotionGateSpec): PromotionVerdict {
  const cohort = Math.max(control.cohort, challenger.cohort);
  const unobserved = Math.max(control.unobserved, challenger.unobserved);
  if (cohort > 0 && unobserved / cohort > gate.maxUnobservedShare) return 'thin-coverage';
  if (control.resolved < gate.minResolvedPerArm || challenger.resolved < gate.minResolvedPerArm) {
    return 'insufficient-data';
  }
  const before = control.mergeRate.value;
  const after = challenger.mergeRate.value;
  if (before === null || after === null) return 'insufficient-data';
  if (after <= before) return 'no-lift';
  const ciLow = challenger.mergeRate.ci95?.[0];
  const ciHigh = control.mergeRate.ci95?.[1];
  if (ciLow === undefined || ciHigh === undefined || ciLow <= ciHigh) return 'not-significant';
  const costBefore = control.costPerMergedPrUsd.value;
  const costAfter = challenger.costPerMergedPrUsd.value;
  if (costBefore !== null && costAfter !== null && costAfter > costBefore * (1 + gate.costRegressionTolerance)) {
    return 'cost-regression';
  }
  return 'promoted';
}

/**
 * The class a dataset line belongs to. Lines carrying `prompt_class_id` —
 * trajectory-sourced folds stamp the dispatch-time classification because
 * they never retain the task text the spec's matchers would need — group
 * by that recorded id, never by re-derivation. A recorded id matching no
 * spec class excludes the line from every cohort: it belongs to a
 * different experiment, and guessing would fabricate membership. Lines
 * without it classify through the spec's decision-time matchers exactly
 * as before.
 */
function datasetJobClassId(job: RouterEvalDataset['jobs'][number], spec: PromptExperimentSpec): string | null {
  if (typeof job.prompt_class_id === 'string' && job.prompt_class_id !== '') return job.prompt_class_id;
  return classifyPromptJob(policyJobView(job), spec);
}

/** Evaluate one challenger arm against the control under the gate. */
function challengerResult(control: PromptArmEval, evaluation: PromptArmEval, gate: PromotionGateSpec): PromptChallengerResult {
  const verdict = gateVerdict(control, evaluation, gate);
  const liftPoints = control.mergeRate.value !== null && evaluation.mergeRate.value !== null
    ? evaluation.mergeRate.value - control.mergeRate.value
    : null;
  return { eval: evaluation, verdict, liftPoints };
}

/**
 * The shared tail of both evaluators: pick the winning challenger, build
 * its promotion record (stamped with the evidence shape that measured
 * it), and assemble the class report.
 */
function finishClass(
  cls: PromptClassSpec,
  spec: PromptExperimentSpec,
  jobs: number,
  control: PromptArmEval,
  challengers: PromptChallengerResult[],
  dataset: RouterEvalDataset,
  decidedAt: string,
  evidence: PromptPromotionEvidence,
): { report: PromptClassReport; promotion: PromptPromotionRecord | null } {
  const winners = challengers.filter((c) => c.verdict === 'promoted');
  winners.sort((a, b) => (b.eval.mergeRate.value ?? 0) - (a.eval.mergeRate.value ?? 0));
  const winner = winners[0]?.eval.arm ?? null;
  let promotion: PromptPromotionRecord | null = null;
  if (winner !== null) {
    const w = winners[0]!;
    promotion = {
      classId: cls.id,
      experimentId: spec.id,
      variant: winner,
      control: cls.control,
      before: { value: control.mergeRate.value, ci95: control.mergeRate.ci95, n: control.resolved },
      after: { value: w.eval.mergeRate.value, ci95: w.eval.mergeRate.ci95, n: w.eval.resolved },
      liftPoints: w.liftPoints ?? 0,
      costPerMergedPrBefore: control.costPerMergedPrUsd.value,
      costPerMergedPrAfter: w.eval.costPerMergedPrUsd.value,
      decidedAt,
      datasetSha256: dataset.sha256,
      evidence,
    };
  }
  return { report: { classId: cls.id, jobs, control, challengers, winner }, promotion };
}

function experimentReport(
  spec: PromptExperimentSpec,
  dataset: RouterEvalDataset,
  decidedAt: string,
  evidence: PromptPromotionEvidence,
  classes: PromptClassReport[],
  promotions: PromptPromotionRecord[],
): PromptAbReport {
  return {
    schemaVersion: 1,
    evidence,
    experimentId: spec.id,
    generatedAt: decidedAt,
    dataset: {
      ...(dataset.meta.id !== undefined ? { id: dataset.meta.id } : {}),
      sha256: dataset.sha256,
      jobs: dataset.jobs.length,
    },
    gate: promptGate(spec),
    classes,
    promotions,
  };
}

/**
 * Replay the experiment: group the dataset into classes, evaluate the control
 * and every challenger over each cohort, and gate each pairing. Deterministic
 * given the dataset — `generatedAt` is the only wall-clock field.
 */
export function evaluatePromptExperiment(
  dataset: RouterEvalDataset,
  spec: PromptExperimentSpec,
  opts: { now?: string } = {},
): PromptAbReport {
  const gate = promptGate(spec);
  const decidedAt = opts.now ?? new Date().toISOString();
  const classes: PromptClassReport[] = [];
  const promotions: PromptPromotionRecord[] = [];

  for (const cls of spec.classes) {
    const cohort = dataset.jobs.filter((j) => datasetJobClassId(j, spec) === cls.id);
    const control = armEval(dataset, cohort, cls.control);
    const challengers = cls.challengers.map((arm) => challengerResult(control, armEval(dataset, cohort, arm), gate));
    const { report, promotion } = finishClass(cls, spec, cohort.length, control, challengers, dataset, decidedAt, 'counterfactual');
    if (promotion !== null) promotions.push(promotion);
    classes.push(report);
  }

  return experimentReport(spec, dataset, decidedAt, 'counterfactual', classes, promotions);
}

/**
 * The recorded-arm (between-subjects) evaluator — the only measurement a
 * trajectory-folded dataset supports. Lines carry `chosen` (the arm that
 * actually ran) and a terminal `outcome`, but no counterfactual `arms`
 * table, so replaying "always pick arm X" resolves every cross-arm
 * decision 'unobserved' and the gate can never fire. The live A/B
 * bucketing is deterministic on the job id, though, so the jobs recorded
 * under each arm ARE randomized cohorts: partition each class's
 * 'ab'-stamped lines by recorded arm and compare the realized per-arm
 * outcomes under the same gate.
 *
 * Evidence rules, stricter than replay on purpose:
 *  - Only `prompt_arm_mode === 'ab'` lines count. 'ab' is the
 *    deterministic mid-experiment bucket — the experiment's assignment
 *    mechanism. 'promoted' lines ran the recorded winner on every job
 *    (post-promotion traffic, not randomized evidence) and unstamped
 *    lines carry no assignment provenance; neither enters a
 *    between-subjects comparison.
 *  - Only spec arms count: a recorded arm outside [control,
 *    ...challengers] cannot be represented honestly and is skipped.
 *  - Per-arm PromptArmEval fields keep their replay meanings where they
 *    map: cohort = jobs decided under the arm, resolved = terminal
 *    outcomes among them, merged = merged among them. `unobserved`
 *    counts the arm's still-pending jobs — the cohort analogue of
 *    replay's unresolved decisions — and `held` is always 0 (a stamped
 *    line always names a chosen arm).
 *  - The gate is identical: minimum resolved per arm, bounded
 *    unresolved coverage, non-overlapping Wilson 95% intervals on the
 *    independent per-arm merge rates (conservative for two-proportion
 *    comparisons), and the cost-per-merge guardrail.
 */
export function evaluatePromptExperimentCohort(
  dataset: RouterEvalDataset,
  spec: PromptExperimentSpec,
  opts: { now?: string; resamples?: number; seed?: number } = {},
): PromptAbReport {
  const gate = promptGate(spec);
  const decidedAt = opts.now ?? new Date().toISOString();
  const classes: PromptClassReport[] = [];
  const promotions: PromptPromotionRecord[] = [];

  for (const cls of spec.classes) {
    const arms = [cls.control, ...cls.challengers];
    const byArm = new Map<string, RouterEvalJob[]>();
    for (const job of dataset.jobs) {
      if (datasetJobClassId(job, spec) !== cls.id) continue;
      if (job.prompt_arm_mode !== 'ab' || typeof job.chosen !== 'string' || !arms.includes(job.chosen)) continue;
      const list = byArm.get(job.chosen) ?? [];
      list.push(job);
      byArm.set(job.chosen, list);
    }
    const evalArm = (arm: string): PromptArmEval => {
      const items = byArm.get(arm) ?? [];
      const measures: OutcomeMetricItem[] = items.map((j) => ({
        outcome: terminalOutcome(j.outcome),
        costUsd: j.costUsd,
        tokens: j.tokens,
        wallTimeMs: j.wallTimeMs,
      }));
      const metrics = outcomeMetricReports(measures, { resamples: opts.resamples, seed: opts.seed });
      const resolved = measures.filter((m) => m.outcome !== undefined);
      return {
        arm,
        cohort: items.length,
        resolved: resolved.length,
        merged: resolved.filter((m) => m.outcome === 'merged').length,
        unobserved: items.filter((j) => j.outcome === 'pending').length,
        held: items.filter((j) => j.outcome === 'held').length,
        mergeRate: metrics.mergeRate,
        costPerMergedPrUsd: metrics.costPerMergedPrUsd,
        tokensPerMergedPr: metrics.tokensPerMergedPr,
        wallTimeMsMean: metrics.wallTimeMsMean,
      };
    };
    const control = evalArm(cls.control);
    const challengers = cls.challengers.map((arm) => challengerResult(control, evalArm(arm), gate));
    const jobs = [...byArm.values()].reduce((n, list) => n + list.length, 0);
    const { report, promotion } = finishClass(cls, spec, jobs, control, challengers, dataset, decidedAt, 'cohort');
    if (promotion !== null) promotions.push(promotion);
    classes.push(report);
  }

  return experimentReport(spec, dataset, decidedAt, 'cohort', classes, promotions);
}

/** Terminal dataset outcomes only; 'pending'/'held' stay unresolved. */
function terminalOutcome(outcome: RouterOutcome): TerminalOutcome | undefined {
  return outcome === 'merged' || outcome === 'closed' || outcome === 'failed' ? outcome : undefined;
}

/** Fold a report into the registry shape the store and dashboard consume. */
export function promotionsRegistry(report: PromptAbReport): PromptPromotionsRegistry {
  const held: PromptPromotionsRegistry['held'] = [];
  for (const cls of report.classes) {
    for (const c of cls.challengers) {
      if (c.eval.arm === cls.winner) continue;
      held.push({ classId: cls.classId, variant: c.eval.arm, verdict: c.verdict });
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    experimentId: report.experimentId,
    dataset: report.dataset,
    classes: report.classes.map((c) => c.classId),
    promoted: report.promotions,
    held,
  };
}

// ---------------------------------------------------------------------------
// Dashboard rendering
// ---------------------------------------------------------------------------

const pts = (n: number) => `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pts`;

const VERDICT_LABEL: Record<PromotionVerdict, string> = {
  promoted: 'PROMOTED',
  'no-lift': 'held — no lift',
  'not-significant': 'held — not significant',
  'insufficient-data': 'held — insufficient data',
  'thin-coverage': 'held — thin counterfactual coverage',
  'cost-regression': 'held — cost regression',
};

const EVIDENCE_LABEL: Record<PromptPromotionEvidence, string> = {
  counterfactual: 'counterfactual replay — frozen per-arm outcomes',
  cohort: "recorded-arm cohorts — realized outcomes on 'ab'-stamped live traffic (between-subjects)",
};

/** Human-readable before/after dashboard for the experiment. */
export function formatPromptAbMarkdown(report: PromptAbReport): string {
  const g = report.gate;
  const lines: string[] = [
    '# Prompt A/B report',
    '',
    `- Experiment: ${report.experimentId} — dataset ${report.dataset.id ?? 'unnamed'} (${report.dataset.jobs} frozen lines, sha256 \`${report.dataset.sha256.slice(0, 12)}\`)`,
    `- Evidence: ${EVIDENCE_LABEL[report.evidence]}`,
    `- Gate: ≥${g.minResolvedPerArm} resolved per arm, ≤${formatEvalPct(g.maxUnobservedShare)} unobserved, disjoint Wilson 95% intervals, cost-per-merge regression ≤${formatEvalPct(g.costRegressionTolerance)}`,
    '',
  ];
  for (const cls of report.classes) {
    lines.push(`## ${cls.classId} — ${cls.winner === null ? 'no promotion' : `promoted \`${cls.winner}\``}`, '');
    lines.push(
      '| Arm | Resolved | Merged | Merge rate | Cost/merge | Wall mean |',
      '| --- | ---: | ---: | --- | --- | --- |',
    );
    for (const arm of [cls.control, ...cls.challengers.map((c) => c.eval)]) {
      const tag = arm.arm === cls.control.arm ? ' (control)' : '';
      lines.push(`| ${arm.arm}${tag} | ${arm.resolved} | ${arm.merged} | ${formatEvalMetric(arm.mergeRate, formatEvalPct)} | ${formatEvalMetric(arm.costPerMergedPrUsd, formatEvalUsd)} | ${formatEvalMetric(arm.wallTimeMsMean, formatEvalMinutes)} |`);
    }
    lines.push('');
    for (const c of cls.challengers) {
      const lift = c.liftPoints === null ? 'unknown lift' : `${pts(c.liftPoints)} vs control`;
      const label = c.verdict === 'thin-coverage' && report.evidence === 'cohort'
        ? 'held — thin resolved coverage'
        : VERDICT_LABEL[c.verdict];
      lines.push(`- ${c.eval.arm}: **${label}** (${lift})`);
    }
    lines.push('');
  }
  if (report.promotions.length > 0) {
    lines.push('## Promotions', '', '| Job class | Variant | Before | After | Lift |', '| --- | --- | --- | --- | --- |');
    for (const p of report.promotions) {
      const before = p.before.value === null ? 'unknown' : `${formatEvalPct(p.before.value)} (n=${p.before.n})`;
      const after = p.after.value === null ? 'unknown' : `${formatEvalPct(p.after.value)} (n=${p.after.n})`;
      lines.push(`| ${p.classId} | ${p.variant} | ${before} | ${after} | ${pts(p.liftPoints)} |`);
    }
    lines.push('');
  }
  lines.push(
    report.evidence === 'cohort'
      ? "Merge-rate intervals are Wilson score over each arm's recorded cohort; cost/wall intervals are seeded bootstrap. Cohort verdicts compare the realized outcomes of jobs each arm actually ran — deterministic A/B buckets, between-subjects rather than counterfactual — and the gate refuses promotion on thin, unresolved or insignificant cohorts."
      : 'Merge-rate intervals are Wilson score; cost/wall intervals are seeded bootstrap. Only counterfactually-covered decisions are observed — the gate refuses promotion on thin coverage.',
    '',
  );
  return lines.join('\n');
}
