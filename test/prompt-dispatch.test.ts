/**
 * dispatchPromptVariant — the dispatch-time consumer of the prompt-variant
 * promotion registry (src/core/eval/prompt-dispatch.ts).
 *
 * Pins the seam's honesty rules: promoted classes dispatch their winner
 * render, held classes and absent registries keep the incumbent prompt,
 * genuinely undecided classes take the deterministic A/B bucket, class
 * matchers run on the raw task text while the render wraps the assembled
 * goal, and every failure degrades to null rather than breaking dispatch.
 * Registries are injected — nothing touches the real home directory.
 */
import { describe, expect, it } from 'vitest';

import {
  dispatchPromptVariant,
  resetPromptDispatchCacheForTests,
} from '../src/core/eval/prompt-dispatch.js';
import { PROMPT_AB_DEFAULT_SPEC, renderPrompt } from '../src/core/eval/prompt-variants.js';
import type { PromptPromotionsRegistry } from '../src/core/eval/prompt-promotions.js';
import type { PolicyJobView } from '../src/core/eval/router-eval.js';

const GOAL = 'Update the README install steps.\n\nMake the smallest focused change.';

const registry = (over: Partial<PromptPromotionsRegistry> = {}): PromptPromotionsRegistry => ({
  schemaVersion: 1,
  generatedAt: '2026-10-28T15:27:15.459Z',
  experimentId: 'prompt-ab-2026-10-28',
  dataset: { sha256: 's', jobs: 65 },
  classes: ['docs', 'tests', 'secrets'],
  promoted: [{
    classId: 'docs', experimentId: 'prompt-ab-2026-10-28', variant: 'prompt:adaptive', control: 'prompt:plain',
    before: { value: 0.33, ci95: [0.19, 0.51], n: 30 }, after: { value: 0.78, ci95: [0.59, 0.89], n: 27 },
    liftPoints: 0.44, costPerMergedPrBefore: 1.7, costPerMergedPrAfter: 1.1,
    decidedAt: '2026-10-28T15:27:15.459Z', datasetSha256: 's',
  }],
  held: [
    { classId: 'tests', variant: 'prompt:adaptive', verdict: 'not-significant' },
    { classId: 'secrets', variant: 'prompt:adaptive', verdict: 'insufficient-data' },
  ],
  ...over,
});

const view = (over: Partial<PolicyJobView> & { matchTask?: string } = {}) => ({
  id: 'job-1',
  task: GOAL,
  matchTask: 'refresh the readme docs',
  repo: 'phantom',
  candidates: [] as string[],
  ...over,
});

describe('dispatchPromptVariant', () => {
  it('dispatches the promoted winner render for a promoted class', () => {
    const d = dispatchPromptVariant(view(), { promotions: registry() });
    expect(d).not.toBeNull();
    expect(d).toMatchObject({ arm: 'prompt:adaptive', classId: 'docs', mode: 'promoted' });
    // The render wraps the assembled goal text, then adds the adaptive contract.
    expect(d!.prompt.startsWith(GOAL)).toBe(true);
    expect(d!.prompt).toContain('Acceptance:');
    expect(d!.prompt).toBe(renderPrompt('prompt:adaptive', view()));
  });

  it('keeps the incumbent prompt for a held class', () => {
    const d = dispatchPromptVariant(view({ matchTask: 'fix the flaky vitest regression in CI' }), { promotions: registry() });
    expect(d).toBeNull();
  });

  it('keeps the incumbent prompt when no registry exists', () => {
    const d = dispatchPromptVariant(view(), { promotions: null });
    expect(d).toBeNull();
  });

  it('keeps the incumbent prompt outside every class', () => {
    const d = dispatchPromptVariant(view({ matchTask: 'rename the frobnicator widget' }), { promotions: registry() });
    expect(d).toBeNull();
  });

  it('buckets a class with no recorded verdict when the registry exists', () => {
    // Registry present but the class was never evaluated: genuinely
    // mid-experiment, so the deterministic A/B bucket applies.
    const empty = registry({ promoted: [], held: [], classes: [] });
    const d = dispatchPromptVariant(view({ id: 'job-ab-1' }), { promotions: empty });
    expect(d).not.toBeNull();
    expect(d!.mode).toBe('ab');
    expect(['prompt:plain', 'prompt:adaptive']).toContain(d!.arm);
    expect(d!.classId).toBe('docs');
    // Deterministic per job id.
    expect(dispatchPromptVariant(view({ id: 'job-ab-1' }), { promotions: empty })!.arm).toBe(d!.arm);
  });

  it('classifies on matchTask, not the assembled goal boilerplate', () => {
    // The goal text contains "tests green" boilerplate that would
    // false-match the tests class; the raw task text says docs.
    const goalWithBoilerplate = 'Update docs.\n\nKeep tests green. Run lint.';
    const d = dispatchPromptVariant(
      view({ task: goalWithBoilerplate, matchTask: 'update the docs page' }),
      { promotions: registry() },
    );
    expect(d).toMatchObject({ classId: 'docs', mode: 'promoted' });
    // And the render still wraps the full goal text.
    expect(d!.prompt.startsWith(goalWithBoilerplate)).toBe(true);
  });

  it('returns null when the promoted arm cannot render', () => {
    const bad = registry({
      promoted: [{
        classId: 'docs', experimentId: 'e', variant: 'prompt:bogus', control: 'prompt:plain',
        before: { value: null, ci95: null, n: 0 }, after: { value: null, ci95: null, n: 0 },
        liftPoints: 0, costPerMergedPrBefore: null, costPerMergedPrAfter: null,
        decidedAt: 'x', datasetSha256: 's',
      }],
      held: [],
    });
    expect(dispatchPromptVariant(view(), { promotions: bad })).toBeNull();
  });

  it('honors an injected spec', () => {
    const spec = PROMPT_AB_DEFAULT_SPEC;
    const d = dispatchPromptVariant(view({ matchTask: 'secrets rotation runbook' }), { spec, promotions: registry() });
    // secrets is held in the fixture registry → incumbent.
    expect(d).toBeNull();
    expect(spec.id).toBe('prompt-ab-default');
  });

  it('never throws on malformed job shapes', () => {
    expect(dispatchPromptVariant({ id: 'x', task: '', candidates: [] }, { promotions: registry() })).toBeNull();
    resetPromptDispatchCacheForTests();
  });
});
