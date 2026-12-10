/**
 * prompt-eval-sync.ts — the daemon-side scheduled refresh for the
 * prompt-variant promotion registry.
 *
 * `phm eval dataset --prompt-arms` folds stamped trajectory records into a
 * router-eval.v1 dataset and `phm eval prompts --promote` replays the
 * experiment and merges the gate verdicts into
 * ~/.ashlr/eval/prompts/promotions.json — but only when a human runs both
 * by hand. dispatchPromptVariant routes live jobs on that registry, so a
 * promoted variant's accumulating per-arm evidence never reached the gate
 * that would re-validate or retire it (the gap
 * src/core/improve/prompt-variant-backlog.ts names). This module closes it
 * on the self-improvement cadence: the same off-tick slot weight-replay-sync
 * occupies, folding the same bounded trajectory read, replaying
 * PROMPT_AB_DEFAULT_SPEC through evaluatePromptExperiment, and merging the
 * verdicts through the writer's own mergePromotions.
 *
 * THE RULES, matching the sibling syncs:
 *   - REAL EVIDENCE ONLY. The dataset is trajectoryPromptArmDatasetJobs over
 *     listTrajectoryRecords — recorded dispatch arms and terminal outcomes
 *     only, never invented counterfactuals — serialized through
 *     promptArmDatasetText and re-parsed through parseRouterEvalDataset, so
 *     a fold that ever emits an off-contract line reports 'error' instead of
 *     writing a misleading registry. Every skip tally (ineligible, noStamp,
 *     invalidStamp, unknownClass, armNotInSpec, duplicate) is returned in the
 *     result — unknown stays named, never averaged away.
 *   - MEASURED VERDICTS ONLY, ON THE EVIDENCE THE FOLD CARRIES.
 *     Trajectory-folded lines carry no counterfactual `arms` table, so
 *     counterfactual replay resolves every cross-arm decision
 *     'unobserved' — with the shipped two-arm classes the unobserved
 *     share is structurally ~50%, always over the gate's
 *     maxUnobservedShare. The fold DOES stamp each line's recorded arm
 *     (`chosen`), class (`prompt_class_id`) and assignment mode
 *     (`prompt_arm_mode`), and the live A/B bucket is deterministic on
 *     the job id — so the per-arm recorded populations are randomized
 *     cohorts. When the parsed dataset carries no `arms` table at all,
 *     the sync therefore evaluates through
 *     evaluatePromptExperimentCohort (src/core/eval/prompt-ab.ts): the
 *     same gate applied to the realized per-arm outcomes of 'ab'-stamped
 *     lines. 'promoted'-mode lines are post-promotion traffic, not
 *     randomized evidence, and never enter the comparison. A dataset
 *     with ANY frozen `arms` table still replays counterfactually —
 *     mixed evidence keeps the stronger measurement.
 *     mergePromotions replaces every covered class wholesale, so applying
 *     it to the raw eval would (a) retire incumbent promotions on evidence
 *     that never measured them and (b) write 'thin-coverage' held rows that
 *     suppress assignPromptVariant's mid-experiment A/B bucketing through
 *     isHeldClass — freezing the very live cohorts the eval needs. The
 *     merge therefore narrows the overwrite set to classes the fresh eval
 *     actually measured: a class with at least one challenger verdict
 *     outside {insufficient-data, thin-coverage} takes the new registry
 *     rows wholesale (promotion or measured hold — real evidence decides);
 *     a class whose every challenger verdict is unmeasured keeps its prior
 *     promoted/held rows untouched and contributes nothing new — absence of
 *     evidence is not evidence against, and an unmeasured class stays
 *     mid-experiment so stamping continues. `classes` still reports every
 *     class the experiment covered.
 *   - NEVER CREATE A VERDICT-FREE REGISTRY. dispatchPromptVariant treats an
 *     absent promotions.json as "the eval loop has never run" and keeps
 *     every job on the incumbent prompt; an existing file — even with empty
 *     promoted[]/held[] — activates deterministic A/B bucketing on every
 *     spec class. A first sync whose eval measured nothing must not flip
 *     that switch: the registry is only written when it already exists or
 *     the merge produced at least one verdict row.
 *   - DEDUP BY DECISION CONTENT, NOT TIME. The write is skipped when the
 *     merged registry's decision content — promoted records minus their
 *     decidedAt/datasetSha256 stamps, held rows, covered classes and
 *     experimentId — already equals the stored registry's. Timestamps and
 *     dataset provenance advance only when a decision actually changes, so
 *     decidedAt keeps meaning "when this verdict was decided" and a
 *     restarted daemon never rewrites an unchanged file.
 *   - BOUNDED AND BEST-EFFORT. The trajectory read applies the same
 *     window/limit bounds `phm eval dataset --prompt-arms` defaults to;
 *     the sync never throws — source problems come back as state.
 */
import {
  listTrajectoryRecords,
  type TrajectoryRecord,
  type TrajectoryRecordListOptions,
} from '../autonomy/trajectory-records.js';
import {
  promptArmDatasetText,
  trajectoryPromptArmDatasetJobs,
  type PromptArmDatasetSkips,
} from './prompt-arm-dataset.js';
import {
  evaluatePromptExperiment,
  evaluatePromptExperimentCohort,
  promotionsRegistry,
  type PromptAbReport,
} from './prompt-ab.js';
import {
  loadPromptPromotions,
  mergePromotions,
  savePromptPromotions,
  type PromptPromotionRecord,
  type PromptPromotionsRegistry,
  type PromptPromotionsStoreOptions,
} from './prompt-promotions.js';
import { parseRouterEvalDataset } from './router-eval.js';
import {
  PROMPT_AB_DEFAULT_SPEC,
  type PromptExperimentSpec,
} from './prompt-variants.js';

/** Same bounded read `phm eval dataset --prompt-arms` defaults to (src/cli/eval-dataset.ts). */
export const PROMPT_EVAL_SYNC_WINDOW_HOURS = 720;
export const PROMPT_EVAL_SYNC_LIMIT = 2000;

/**
 * Gate verdicts that mean "the eval could not measure this pairing" —
 * resolved cohort too small, or counterfactual coverage too thin. Neither
 * is evidence for or against the challenger, so neither may rewrite prior
 * registry state.
 */
const UNMEASURED_VERDICTS: ReadonlySet<string> = new Set(['insufficient-data', 'thin-coverage']);

/** The spec classes the fresh eval produced at least one measured challenger verdict for. */
export function measuredPromptClassIds(report: PromptAbReport): Set<string> {
  return new Set(
    report.classes
      .filter((cls) => cls.challengers.some((c) => !UNMEASURED_VERDICTS.has(c.verdict)))
      .map((cls) => cls.classId),
  );
}

/**
 * Merge a fresh live-cohort eval into the stored registry through the
 * writer's own mergePromotions, with the overwrite set narrowed to the
 * classes the eval measured: mergePromotions(existing, narrowed) keeps
 * prior rows for every class outside `narrowed.classes` — spec-absent and
 * covered-but-unmeasured alike — and takes the fresh rows for measured
 * classes. `classes` on the result still reports every class the experiment
 * covered (the eval did evaluate them all; it just could not measure some).
 * Exported for tests: measured paths are unreachable through the trajectory
 * fold today (see module header), so the partition is exercised directly.
 */
export function mergePromptSyncRegistry(
  existing: PromptPromotionsRegistry | null,
  next: PromptPromotionsRegistry,
  report: PromptAbReport,
): PromptPromotionsRegistry {
  const measured = measuredPromptClassIds(report);
  const narrowed: PromptPromotionsRegistry = {
    ...next,
    classes: next.classes.filter((id) => measured.has(id)),
    promoted: next.promoted.filter((p) => measured.has(p.classId)),
    held: next.held.filter((h) => measured.has(h.classId)),
  };
  const merged = mergePromotions(existing, narrowed);
  return { ...merged, classes: next.classes };
}

function promotionFingerprintRecord(p: PromptPromotionRecord): Record<string, unknown> {
  return {
    classId: p.classId,
    experimentId: p.experimentId,
    variant: p.variant,
    control: p.control,
    before: p.before,
    after: p.after,
    liftPoints: p.liftPoints,
    costPerMergedPrBefore: p.costPerMergedPrBefore,
    costPerMergedPrAfter: p.costPerMergedPrAfter,
    evidence: p.evidence,
  };
}

/**
 * Decision-content fingerprint: everything that changes dispatch or the
 * dashboard's verdicts, minus wall-clock/provenance stamps. Two registries
 * with equal fingerprints are the same decisions — the write is a no-op.
 */
function registryFingerprint(registry: PromptPromotionsRegistry): string {
  const byClassId = (a: { classId: string }, b: { classId: string }) =>
    a.classId < b.classId ? -1 : a.classId > b.classId ? 1 : 0;
  return JSON.stringify({
    schemaVersion: registry.schemaVersion,
    experimentId: registry.experimentId,
    classes: registry.classes,
    promoted: [...registry.promoted].sort(byClassId).map(promotionFingerprintRecord),
    held: registry.held
      .map((h) => ({ classId: h.classId, variant: h.variant, verdict: h.verdict }))
      .sort((a, b) => byClassId(a, b) || (a.variant < b.variant ? -1 : a.variant > b.variant ? 1 : 0)),
  });
}

function hasVerdicts(registry: PromptPromotionsRegistry): boolean {
  return registry.promoted.length > 0 || registry.held.length > 0;
}

export type PromptEvalSyncWrite = 'written' | 'duplicate' | 'empty-registry' | 'none';

export interface PromptEvalSyncResult {
  /**
   * 'ok' — the eval ran and the registry write decision was reached (written,
   * already current, or correctly suppressed); 'empty' — the fold emitted no
   * dataset lines, so there was nothing to evaluate; 'skipped' — the abort
   * signal fired before the pass completed; 'error' — an unexpected failure
   * (reported, never thrown).
   */
  state: 'ok' | 'empty' | 'skipped' | 'error';
  /** Records the fold considered (input minus duplicates); null when unread. */
  considered: number | null;
  /** Dataset job lines emitted; null when unread. */
  emitted: number | null;
  /** Per-reason fold skip tallies; null when unread. */
  skipped: PromptArmDatasetSkips | null;
  /** Dataset job count replayed; null when no dataset was built. */
  datasetJobs: number | null;
  /** Spec classes with at least one measured challenger verdict; null when no eval ran. */
  measuredClasses: number | null;
  /** Spec classes whose every challenger verdict was unmeasured; null when no eval ran. */
  unmeasuredClasses: number | null;
  /** promoted[] rows in the merged registry; null when no eval ran. */
  promoted: number | null;
  /** held[] rows in the merged registry; null when no eval ran. */
  held: number | null;
  /** Prior promoted rows carried forward because their class had no measured verdict. */
  preservedPromoted: number;
  /** Prior held rows carried forward because their class had no measured verdict. */
  preservedHeld: number;
  write: PromptEvalSyncWrite;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

function syncResult(
  state: PromptEvalSyncResult['state'],
  over: Partial<PromptEvalSyncResult> = {},
): PromptEvalSyncResult {
  return {
    state,
    considered: null,
    emitted: null,
    skipped: null,
    datasetJobs: null,
    measuredClasses: null,
    unmeasuredClasses: null,
    promoted: null,
    held: null,
    preservedPromoted: 0,
    preservedHeld: 0,
    write: 'none',
    ...over,
  };
}

export interface PromptEvalSyncOptions {
  /** Trajectory read window; defaults to the CLI's 720 h. */
  windowHours?: number;
  /** Trajectory read cap; defaults to the CLI's 2000. */
  limit?: number;
  /** Experiment spec; defaults to the shipped PROMPT_AB_DEFAULT_SPEC. */
  spec?: PromptExperimentSpec;
  /** ASHLR root override for the default registry load/save (PromptPromotionsStoreOptions.rootDir). */
  rootDir?: string;
  now?: () => number;
  signal?: AbortSignal;
  /** Injected trajectory read; defaults to listTrajectoryRecords. */
  listRecords?: (opts: TrajectoryRecordListOptions) => TrajectoryRecord[] | Promise<TrajectoryRecord[]>;
  /** Injected registry read; defaults to loadPromptPromotions. */
  loadRegistry?: () => PromptPromotionsRegistry | null;
  /** Injected registry write; defaults to savePromptPromotions. */
  saveRegistry?: (registry: PromptPromotionsRegistry) => string | Promise<string>;
}

/**
 * Fold stamped trajectory records into a prompt-arm dataset, replay the
 * experiment, and refresh the promotions registry with measured verdicts
 * only. Runs inside the daemon's prompt-eval-sync off-tick job on the
 * self-improvement cadence; safe to call any time. Never throws: source
 * problems come back as state.
 */
export async function syncPromptArmEval(opts: PromptEvalSyncOptions = {}): Promise<PromptEvalSyncResult> {
  const nowMs = (opts.now ?? Date.now)();
  const spec = opts.spec ?? PROMPT_AB_DEFAULT_SPEC;
  const store: PromptPromotionsStoreOptions = opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {};
  try {
    if (opts.signal?.aborted) return syncResult('skipped');
    const listRecords = opts.listRecords ?? ((o: TrajectoryRecordListOptions) => listTrajectoryRecords(o));
    const records = await listRecords({
      windowHours: opts.windowHours ?? PROMPT_EVAL_SYNC_WINDOW_HOURS,
      limit: opts.limit ?? PROMPT_EVAL_SYNC_LIMIT,
      asOfMs: nowMs,
    });
    const computation = trajectoryPromptArmDatasetJobs(records, spec);
    const fold = {
      considered: computation.considered,
      emitted: computation.emitted,
      skipped: computation.skipped,
    };
    if (computation.emitted === 0) {
      return syncResult('empty', { ...fold, datasetJobs: 0 });
    }
    if (opts.signal?.aborted) return syncResult('skipped', { ...fold, datasetJobs: computation.emitted });

    // Serialize then re-parse: the emitted lines must satisfy the same
    // contract `phm eval dataset --prompt-arms | phm eval prompts` relies
    // on; a fold bug reports 'error', never a misleading registry write.
    const text = promptArmDatasetText(computation, new Date(nowMs));
    const dataset = parseRouterEvalDataset(text);
    // Evidence-shape selection: a dataset carrying any frozen `arms`
    // table measures counterfactually; a trajectory fold never emits one,
    // so its stamped recorded arms are measured as cohorts instead.
    const hasCounterfactuals = dataset.jobs.some((j) => j.arms !== undefined);
    const report = hasCounterfactuals
      ? evaluatePromptExperiment(dataset, spec, { now: new Date(nowMs).toISOString() })
      : evaluatePromptExperimentCohort(dataset, spec, { now: new Date(nowMs).toISOString() });
    const next = promotionsRegistry(report);

    const loadRegistry = opts.loadRegistry ?? (() => loadPromptPromotions(store));
    const existing = loadRegistry();
    const merged = mergePromptSyncRegistry(existing, next, report);
    const measured = measuredPromptClassIds(report);

    const tallies = {
      ...fold,
      datasetJobs: dataset.jobs.length,
      measuredClasses: measured.size,
      unmeasuredClasses: report.classes.length - measured.size,
      promoted: merged.promoted.length,
      held: merged.held.length,
      preservedPromoted: (existing?.promoted ?? []).filter((p) => !measured.has(p.classId)).length,
      preservedHeld: (existing?.held ?? []).filter((h) => !measured.has(h.classId)).length,
    };

    if (existing !== null && registryFingerprint(merged) === registryFingerprint(existing)) {
      return syncResult('ok', { ...tallies, write: 'duplicate' });
    }
    if (existing === null && !hasVerdicts(merged)) {
      // A verdict-free registry would activate live A/B bucketing with no
      // recorded experiment behind it — see module header.
      return syncResult('ok', { ...tallies, write: 'empty-registry' });
    }
    if (opts.signal?.aborted) return syncResult('skipped', { ...tallies });

    const saveRegistry = opts.saveRegistry ?? ((r: PromptPromotionsRegistry) => savePromptPromotions(r, store));
    await saveRegistry(merged);
    return syncResult('ok', { ...tallies, write: 'written' });
  } catch (err) {
    return syncResult('error', { error: err instanceof Error ? err.message : String(err) });
  }
}
