/**
 * prompt-arm-dataset.ts — fold trajectory records into a router-eval.v1
 * dataset whose candidates are prompt-variant arms, so `phm eval prompts`
 * scores the live fleet-loop dispatch population instead of only frozen
 * benchmarks.
 *
 * The gap this closes (docs/router/prompt-ab.md, prompt-variant-backlog):
 * dispatchPromptVariant stamps the dispatch-time PromptDispatchDecision —
 * arm/classId/mode — onto every dispatch record's routeSnapshot
 * (RouteSnapshot.promptVariant), and summarizeTrajectoryLearning already
 * partitions learning-eligible outcomes per arm as promptArmOutcomes.
 * But `phm eval dataset` folds only the dispatchd jobs.jsonl population —
 * a different dispatch path that never carries prompt-arm stamps — so the
 * eval replay could never attribute live outcomes per prompt arm and the
 * promotions registry was only as fresh as the last hand-built dataset.
 *
 * This fold reads the same TrajectoryRecord population
 * summarizeTrajectoryLearning counts — coverage.dispatch records whose
 * learningEligibilitySourceState is 'complete' — keeps only records whose
 * route snapshot carries a promptVariant stamp, and emits one dataset job
 * line per record:
 *
 *   - id        = the trajectory record id (unique per record)
 *   - at        = record.startedAt (dispatch time)
 *   - repo/tier = the record's recorded labels, when present
 *   - candidates= the recorded class's [control, ...challengers] under the
 *                 supplied experiment spec — the arms the dispatch could
 *                 have picked. The recorded arm must be one of them: a
 *                 stamp naming an arm the current spec no longer offers
 *                 cannot be represented honestly and the record is skipped
 *                 (counted), never emitted with invented eligibility.
 *   - chosen    = the recorded arm (routeSnapshot.promptVariant.arm)
 *   - prompt_class_id = the recorded classId — the dispatch-time
 *                 classification the eval groups by, carried on the line
 *                 because trajectory records are metadata-only and never
 *                 retain the task text the spec's matchers would need.
 *   - prompt_arm_mode = the recorded assignment mode
 *                 (routeSnapshot.promptVariant.mode): 'ab' marks the
 *                 deterministic mid-experiment bucket — the randomized
 *                 evidence a cohort comparison may use — while
 *                 'promoted' marks post-promotion traffic that ran the
 *                 winner on every job and is not arm-randomized evidence.
 *   - outcome   = the record's terminalOutcome mapped onto the dataset
 *                 vocabulary (below); realizedOutcome (reverted/regressed/
 *                 followed-up) is post-merge evidence and never rewrites
 *                 the historical merge — the same rule router-dataset.ts
 *                 applies to jobs.jsonl reverts.
 *   - costUsd / tokens / wallTimeMs = the record's runEventSummary
 *                 figures when recorded; tokens is tokensIn+tokensOut only
 *                 when both are recorded — partial usage stays absent,
 *                 never a guessed total.
 *
 * Outcome mapping (TrajectoryTerminalOutcome -> dataset outcome):
 *   merged      -> 'merged'    (a realized revert does not change it)
 *   rejected    -> 'closed'    (terminal non-merge: the proposal/PR was rejected)
 *   failed      -> 'failed'
 *   no-proposal -> 'failed'    (the dispatched attempt produced no proposal)
 *   cancelled   -> 'closed'    (terminal non-merge: the run was cancelled)
 *   handoff     -> 'pending'   (work moved to another backend; this arm's
 *                               verdict is undetermined, never guessed)
 *   pending     -> 'pending'
 *   unknown     -> 'pending'   (unresolved evidence stays non-terminal)
 *
 * Honesty rules, same as every sibling fold:
 *   - Records count only under the learning-eligible population: a
 *     coverage.dispatch record whose learningEligibilitySourceState is
 *     'complete'. Degraded or incomplete joins are skipped and counted —
 *     unknown stays unknown, never a guessed outcome.
 *   - A record with no promptVariant stamp was never part of a prompt
 *     experiment; it is skipped (counted), not emitted as a control.
 *   - A stamp whose classId matches no class in the supplied spec belongs
 *     to a different experiment — skipped (counted), never re-classified
 *     onto this spec's classes.
 *   - Counterfactual arms are never fabricated: lines carry no `arms`
 *     table, so a replayed decision that differs from the recorded arm
 *     resolves 'unobserved' exactly like a benchmark line without one.
 *   - Nothing here routes, dispatches, promotes or writes — the fold is
 *     read-only evidence for `phm eval prompts`.
 */
import {
  learningEligibilitySourceState,
  type TrajectoryRecord,
  type TrajectoryTerminalOutcome,
} from '../autonomy/trajectory-records.js';
import type { RoutePromptVariant } from '../types/learning.js';
import type { RouterEvalJob, RouterOutcome } from './router-eval.js';
import type { PromptExperimentSpec } from './prompt-variants.js';

/** The dataset job-line shape `phm eval dataset` emits (router-eval.v1 + tag). */
export interface PromptArmDatasetJobLine extends Omit<RouterEvalJob, 'arms'> {
  v: 1;
}

/** Per-reason skip tallies — every record the fold declined, named honestly. */
export interface PromptArmDatasetSkips {
  /** Records outside the learning-eligible population (no dispatch coverage or source state != 'complete'). */
  ineligible: number;
  /** Eligible records whose route snapshot carries no promptVariant stamp — never part of a prompt experiment. */
  noStamp: number;
  /** Stamps with a missing/empty arm, classId or out-of-vocabulary mode — corrupt evidence, never guessed. */
  invalidStamp: number;
  /** Stamps whose classId matches no class in the supplied spec — a different experiment's cohort. */
  unknownClass: number;
  /** Stamps whose recorded arm is not one of the matched class's current spec arms — spec drift, unrepresentable. */
  armNotInSpec: number;
  /** Records claiming an id an earlier record already claimed — first wins. */
  duplicate: number;
}

export interface PromptArmDatasetComputation {
  /** Dataset job lines in input-record order, deduplicated by record id (first wins). */
  jobs: PromptArmDatasetJobLine[];
  /** Outcome-class counts over emitted lines. */
  counts: Record<RouterOutcome, number>;
  /** Unique records considered (input length minus `skipped.duplicate`). */
  considered: number;
  /** Lines emitted. */
  emitted: number;
  skipped: PromptArmDatasetSkips;
}

const OUTCOME_MAP: Record<TrajectoryTerminalOutcome, RouterOutcome> = {
  merged: 'merged',
  rejected: 'closed',
  failed: 'failed',
  'no-proposal': 'failed',
  cancelled: 'closed',
  handoff: 'pending',
  pending: 'pending',
  unknown: 'pending',
};

const STAMP_MODES: ReadonlySet<string> = new Set(['promoted', 'ab']);
/** Bounded identifier shape for stamped arm/class ids — the same conservative bound journal fields keep. */
const STAMP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validStamp(raw: unknown): RoutePromptVariant | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stamp = raw as Record<string, unknown>;
  const arm = stamp['arm'];
  const classId = stamp['classId'];
  const mode = stamp['mode'];
  if (typeof arm !== 'string' || !STAMP_ID.test(arm)) return null;
  if (typeof classId !== 'string' || !STAMP_ID.test(classId)) return null;
  if (typeof mode !== 'string' || !STAMP_MODES.has(mode)) return null;
  return { arm, classId, mode: mode as RoutePromptVariant['mode'] };
}

function finiteMeasure(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Pure fold: TrajectoryRecord[] -> prompt-arm dataset job lines. Records
 * are taken in input order; the first record claiming an id wins and later
 * duplicates are skipped (counted under `duplicate`).
 */
export function trajectoryPromptArmDatasetJobs(
  records: readonly TrajectoryRecord[],
  spec: PromptExperimentSpec,
): PromptArmDatasetComputation {
  const jobs: PromptArmDatasetJobLine[] = [];
  const counts: Record<RouterOutcome, number> = { merged: 0, closed: 0, failed: 0, held: 0, pending: 0 };
  const skipped: PromptArmDatasetSkips = {
    ineligible: 0, noStamp: 0, invalidStamp: 0, unknownClass: 0, armNotInSpec: 0, duplicate: 0,
  };
  const seen = new Set<string>();
  const classById = new Map(spec.classes.map((cls) => [cls.id, cls]));

  for (const record of records) {
    if (seen.has(record.id)) { skipped.duplicate++; continue; }
    seen.add(record.id);
    if (record.coverage.dispatch !== true || learningEligibilitySourceState(record) !== 'complete') {
      skipped.ineligible++;
      continue;
    }
    const stamp = validStamp(record.routeSnapshot?.promptVariant);
    if (stamp === null) {
      // Distinguish "no stamp" from "stamp present but malformed": the
      // routeSnapshot field itself decides which skip bucket is honest.
      if (record.routeSnapshot?.promptVariant === undefined || record.routeSnapshot?.promptVariant === null) {
        skipped.noStamp++;
      } else {
        skipped.invalidStamp++;
      }
      continue;
    }
    const cls = classById.get(stamp.classId);
    if (cls === undefined) { skipped.unknownClass++; continue; }
    const arms = [cls.control, ...cls.challengers];
    if (!arms.includes(stamp.arm)) { skipped.armNotInSpec++; continue; }

    const outcome = OUTCOME_MAP[record.terminalOutcome];
    const summary = record.runEventSummary;
    const tokensIn = finiteMeasure(summary?.tokensIn);
    const tokensOut = finiteMeasure(summary?.tokensOut);
    const line: PromptArmDatasetJobLine = {
      v: 1,
      id: record.id,
      candidates: [...arms],
      chosen: stamp.arm,
      outcome,
      prompt_class_id: stamp.classId,
      prompt_arm_mode: stamp.mode,
    };
    if (record.startedAt !== '') line.at = record.startedAt;
    if (typeof record.repo === 'string' && record.repo !== '') line.repo = record.repo;
    if (typeof record.tier === 'string' && record.tier !== '') line.tier = record.tier;
    const costUsd = finiteMeasure(summary?.costUsd);
    if (costUsd !== undefined) line.costUsd = costUsd;
    if (tokensIn !== undefined && tokensOut !== undefined) line.tokens = tokensIn + tokensOut;
    const wallTimeMs = finiteMeasure(summary?.durationMs);
    if (wallTimeMs !== undefined) line.wallTimeMs = wallTimeMs;
    jobs.push(line);
    counts[outcome]++;
  }

  const considered = jobs.length
    + skipped.ineligible + skipped.noStamp + skipped.invalidStamp
    + skipped.unknownClass + skipped.armNotInSpec;
  return { jobs, counts, considered, emitted: jobs.length, skipped };
}

const PROMPT_ARM_DATASET_NOTE =
  'router-eval.v1 fold of trajectory prompt-arm records (phm eval dataset --prompt-arms); recorded dispatch arms and outcomes only — no counterfactual arms';

/** Serialize the computation to dataset JSONL: one meta line, then job lines. */
export function promptArmDatasetText(
  computation: PromptArmDatasetComputation,
  now: Date = new Date(),
): string {
  const meta = {
    v: 1,
    kind: 'meta',
    id: `fleet-prompt-arm-eval-${now.toISOString().slice(0, 10)}`,
    day: now.toISOString().slice(0, 10),
    note: PROMPT_ARM_DATASET_NOTE,
  };
  return [JSON.stringify(meta), ...computation.jobs.map((j) => JSON.stringify(j))].join('\n') + '\n';
}
