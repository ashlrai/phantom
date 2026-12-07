/**
 * prompt-dispatch.ts — the dispatch-time consumer of the prompt-variant
 * promotion registry.
 *
 * `phm eval prompts --promote` records gate-passed prompt-variant winners
 * in ~/.ashlr/eval/prompts/promotions.json (loadPromptPromotions in
 * prompt-promotions.ts). assignPromptVariant (prompt-variants.ts) is the
 * pure decision — a promoted class routes to its winner, a class
 * mid-experiment gets a deterministic A/B bucket by job id, unmatched
 * jobs keep incumbent behavior — but until this module nothing in
 * production called it, so measured merge-rate lifts never reached a
 * dispatched job.
 *
 * dispatchPromptVariant is the seam the daemon fleet loop calls once per
 * dispatched item: it classifies the job against the shipped experiment
 * spec (PROMPT_AB_DEFAULT_SPEC), applies the recorded verdicts, and
 * returns the rendered prompt for the winning arm — or null when the
 * job keeps incumbent behavior. Every failure mode (missing or
 * malformed registry, unknown arm, render error) degrades to null:
 * dispatch never breaks on prompt machinery.
 *
 * Honesty rules:
 *  - Promoted means promoted. A class whose challenger cleared the
 *    promotion gate dispatches its winner variant on every matching
 *    job — that is the measured improvement the registry exists to
 *    apply.
 *  - Held means held. assignPromptVariant buckets any non-promoted
 *    matched class, but the registry's held[] records classes the gate
 *    already evaluated and declined (no-lift, not-significant,
 *    cost-regression, …). Re-bucketing a declined class would re-run a
 *    measured loser on live traffic, so this seam keeps those jobs on
 *    the incumbent arm. A class with no recorded verdict — the spec
 *    covers it but no experiment has decided it — is genuinely
 *    mid-experiment and takes the deterministic A/B bucket, which is
 *    how live outcomes accumulate for the next `phm eval prompts`
 *    replay. The bucket itself requires the registry to exist at all:
 *    with no promotions.json the eval loop has never run on this
 *    install, so there is no experiment to be mid-way through — an
 *    absent registry keeps every job on the incumbent prompt rather
 *    than silently starting live experimentation.
 *  - Two texts, two jobs. Class matchers run on the item's raw task
 *    text (matchTask — title/detail), never on the assembled dispatch
 *    goal, whose fixed behavioral boilerplate would false-match every
 *    task regex. The variant render wraps the assembled goal text
 *    (job.task) so the acceptance contract lands around the same
 *    prompt the job would have run under otherwise.
 *  - Read-only. The registry is read through the writer's own bounded
 *    loader and cached briefly; nothing is written here. Arm
 *    attribution for outcome evidence is the caller's concern — this
 *    module returns the assignment so the dispatch site can record it.
 */

import {
  assignPromptVariant,
  renderPrompt,
  PROMPT_AB_DEFAULT_SPEC,
  type PromptAssignment,
  type PromptExperimentSpec,
} from './prompt-variants.js';
import {
  loadPromptPromotions,
  type PromptPromotionsRegistry,
} from './prompt-promotions.js';
import type { PolicyJobView } from './router-eval.js';

/** How long a loaded promotions registry stays fresh for dispatch decisions. */
export const PROMPT_DISPATCH_REGISTRY_TTL_MS = 60_000;

export interface PromptDispatchJob extends PolicyJobView {
  /**
   * The raw task text the class matchers run against — the item's
   * title/detail, NOT the assembled goal (its fixed guidance boilerplate
   * would false-match task regexes). Defaults to job.task.
   */
  matchTask?: string;
}

export interface PromptDispatchOptions {
  /** Experiment spec; default PROMPT_AB_DEFAULT_SPEC (the shipped builtin). */
  spec?: PromptExperimentSpec;
  /**
   * Promotions registry; pass null to simulate an absent registry, a
   * registry to bypass the file read (tests), or omit to load the live
   * one through loadPromptPromotions.
   */
  promotions?: PromptPromotionsRegistry | null;
}

export interface PromptDispatchDecision {
  /** The variant arm to dispatch (e.g. 'prompt:adaptive'). */
  arm: string;
  /** The experiment class the job matched. */
  classId: string;
  /** 'promoted' = recorded winner; 'ab' = deterministic mid-experiment bucket. */
  mode: 'promoted' | 'ab';
  /** assignPromptVariant's own reason string. */
  reason: string;
  /** The rendered prompt text to dispatch in place of the incumbent goal. */
  prompt: string;
}

interface RegistryCache {
  atMs: number;
  value: PromptPromotionsRegistry | null;
}
let registryCache: RegistryCache | null = null;

/**
 * The live promotions registry, cached for PROMPT_DISPATCH_REGISTRY_TTL_MS
 * so a tick dispatching many items reads the file once. A changed or
 * absent file is picked up on the next call after expiry; tests bypass
 * the cache entirely through opts.promotions.
 */
function livePromotions(nowMs: number): PromptPromotionsRegistry | null {
  if (registryCache !== null && nowMs - registryCache.atMs < PROMPT_DISPATCH_REGISTRY_TTL_MS) {
    return registryCache.value;
  }
  const value = loadPromptPromotions();
  registryCache = { atMs: nowMs, value };
  return value;
}

/** Tests only: drop the cached registry so the next call reloads. */
export function resetPromptDispatchCacheForTests(): void {
  registryCache = null;
}

/** A held classId set membership check; malformed held rows never hold a class. */
function isHeldClass(promotions: PromptPromotionsRegistry | null, classId: string | null): boolean {
  if (promotions === null || classId === null || !Array.isArray(promotions.held)) return false;
  return promotions.held.some(
    (h) => typeof h === 'object' && h !== null && (h as { classId?: unknown }).classId === classId,
  );
}

/**
 * The dispatch-time prompt decision for one job, or null to keep the
 * incumbent prompt. Pure with respect to opts.promotions (tests inject
 * the registry); otherwise reads the bounded promotions file through a
 * short-lived cache. Never throws — any failure degrades to incumbent.
 */
export function dispatchPromptVariant(
  job: PromptDispatchJob,
  opts: PromptDispatchOptions = {},
  nowMs: number = Date.now(),
): PromptDispatchDecision | null {
  try {
    const spec = opts.spec ?? PROMPT_AB_DEFAULT_SPEC;
    const promotions = opts.promotions !== undefined ? opts.promotions : livePromotions(nowMs);
    // Classify on the raw task text; the A/B bucket hash and the
    // assignment reason are identical either way since job.id is shared.
    const classifyJob: PolicyJobView = { ...job, task: job.matchTask ?? job.task };
    const assignment: PromptAssignment = assignPromptVariant(classifyJob, spec, promotions);
    if (assignment.arm === null || assignment.classId === null) return null;
    // Live A/B needs a live experiment: no registry means the eval loop
    // has never promoted or held anything here, so bucketing would be
    // experimentation without a recorded experiment. Promoted records
    // cannot exist without a registry, so this guard only narrows 'ab'.
    if (assignment.mode === 'ab' && (promotions === null || isHeldClass(promotions, assignment.classId))) return null;
    if (assignment.mode !== 'promoted' && assignment.mode !== 'ab') return null;
    const prompt = renderPrompt(assignment.arm, job);
    return {
      arm: assignment.arm,
      classId: assignment.classId,
      mode: assignment.mode,
      reason: assignment.reason,
      prompt,
    };
  } catch {
    return null;
  }
}
