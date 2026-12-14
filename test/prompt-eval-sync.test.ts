/**
 * prompt-eval-sync — the scheduled prompt-arm eval refresh.
 *
 * Covers both evidence shapes the refresh now measures: trajectory-folded
 * lines carry no counterfactual arms, so the sync evaluates their realized
 * per-arm cohorts ('ab'-stamped records only) and thin cohorts stay
 * unmeasured — the merge must preserve prior promotions and held rows
 * rather than retiring them on evidence that never measured them. Measured
 * counterfactual verdicts are exercised through mergePromptSyncRegistry on
 * real evaluatePromptExperiment reports built from counterfactual-bearing
 * datasets. Also covers the fold→eval→dedup→write pipeline, the
 * never-create-a-verdict-free-registry rule, and the never-throws state
 * contract.
 */
import { describe, expect, it } from 'vitest';

import type { TrajectoryRecord } from '../src/core/autonomy/trajectory-records.js';
import {
  measuredPromptClassIds,
  mergePromptSyncRegistry,
  syncPromptArmEval,
} from '../src/core/eval/prompt-eval-sync.js';
import { evaluatePromptExperiment, promotionsRegistry } from '../src/core/eval/prompt-ab.js';
import type { PromptPromotionRecord, PromptPromotionsRegistry } from '../src/core/eval/prompt-promotions.js';
import type { RouterEvalDataset, RouterEvalJob } from '../src/core/eval/router-eval.js';
import { PROMPT_AB_DEFAULT_SPEC } from '../src/core/eval/prompt-variants.js';

const SPEC = PROMPT_AB_DEFAULT_SPEC;
const SPEC_CLASSES = SPEC.classes.map((c) => c.id);
const NOW = () => Date.parse('2026-11-02T00:00:00.000Z');

function record(over: Partial<TrajectoryRecord> = {}): TrajectoryRecord {
  return {
    version: 1,
    id: 'traj-1',
    key: 'k1',
    startedAt: '2026-11-01T00:00:00.000Z',
    latestAt: '2026-11-01T01:00:00.000Z',
    terminalOutcome: 'merged',
    repo: 'ashlrai/phantom',
    tier: 'frontier',
    routeSnapshot: { promptVariant: { arm: 'prompt:adaptive', classId: 'docs', mode: 'ab' } },
    runEventSummary: { costUsd: 1.25, tokensIn: 1000, tokensOut: 500, durationMs: 60000 },
    coverage: { dispatch: true, proposal: true, evidence: false, decision: false, agentAction: false, skillUse: false },
    timeline: [],
    ...over,
  };
}

/** A stamped cohort across both arms — the live A/B shape the fold emits. */
function stampedCohort(n = 8): TrajectoryRecord[] {
  return Array.from({ length: n }, (_, i) => record({
    id: `traj-${i}`,
    routeSnapshot: {
      promptVariant: {
        arm: i % 2 === 0 ? 'prompt:plain' : 'prompt:adaptive',
        classId: 'docs',
        mode: 'ab',
      },
    },
    terminalOutcome: i % 3 === 0 ? 'failed' : 'merged',
  }));
}

function promotedRecord(classId: string, variant: string, over: Partial<PromptPromotionRecord> = {}): PromptPromotionRecord {
  return {
    classId,
    experimentId: 'prompt-ab-default',
    variant,
    control: 'prompt:plain',
    before: { value: 0.4, ci95: [0.2, 0.6], n: 20 },
    after: { value: 0.7, ci95: [0.5, 0.9], n: 20 },
    liftPoints: 0.3,
    costPerMergedPrBefore: 1.5,
    costPerMergedPrAfter: 1.2,
    decidedAt: '2026-10-01T00:00:00.000Z',
    datasetSha256: 'decided-on-this-evidence',
    ...over,
  };
}

function registry(over: Partial<PromptPromotionsRegistry> = {}): PromptPromotionsRegistry {
  return {
    schemaVersion: 1,
    generatedAt: '2026-10-01T00:00:00.000Z',
    experimentId: 'prompt-ab-default',
    dataset: { sha256: 'stored', jobs: 0 },
    classes: [...SPEC_CLASSES],
    promoted: [],
    held: [],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// mergePromptSyncRegistry — the measured/unmeasured partition
// ---------------------------------------------------------------------------

/** Counterfactual-bearing dataset line: both arms resolve, so the gate can measure. */
function cfJob(id: string, chosen: 'prompt:plain' | 'prompt:adaptive', outcome: 'merged' | 'closed' | 'failed', challengerOutcome: 'merged' | 'closed' | 'failed'): RouterEvalJob {
  return {
    id,
    candidates: ['prompt:plain', 'prompt:adaptive'],
    chosen,
    outcome,
    prompt_class_id: 'docs',
    arms: {
      'prompt:plain': { outcome },
      'prompt:adaptive': { outcome: challengerOutcome },
    },
  };
}

function reportFor(jobs: RouterEvalJob[]) {
  const dataset: RouterEvalDataset = { meta: { id: 't' }, jobs, sha256: 'fixture' };
  const report = evaluatePromptExperiment(dataset, SPEC, { now: '2026-11-02T00:00:00.000Z' });
  return { report, next: promotionsRegistry(report) };
}

describe('mergePromptSyncRegistry', () => {
  it('a measured promotion replaces the prior record for that class', () => {
    // adaptive counterfactually merges everywhere the plain control closed:
    // a clear measured win for the docs class.
    const jobs = Array.from({ length: 20 }, (_, i) => cfJob(`j${i}`, 'prompt:plain', 'closed', 'merged'));
    const { report, next } = reportFor(jobs);
    const docs = report.classes.find((c) => c.classId === 'docs')!;
    expect(docs.challengers[0]!.verdict).toBe('promoted');
    expect(measuredPromptClassIds(report).has('docs')).toBe(true);

    const existing = registry({
      promoted: [promotedRecord('docs', 'prompt:adaptive', { variant: 'prompt:adaptive' }), promotedRecord('billing', 'prompt:adaptive')],
      held: [{ classId: 'tests', variant: 'prompt:adaptive', verdict: 'no-lift' }],
    });
    const merged = mergePromptSyncRegistry(existing, next, report);
    // docs takes the fresh measured winner; billing is spec-absent so its
    // prior row survives untouched; tests was unmeasured so its held row stays.
    expect(merged.promoted.map((p) => p.classId).sort()).toEqual(['billing', 'docs']);
    expect(merged.promoted.find((p) => p.classId === 'docs')!.decidedAt).toBe('2026-11-02T00:00:00.000Z');
    expect(merged.held).toEqual([{ classId: 'tests', variant: 'prompt:adaptive', verdict: 'no-lift' }]);
    expect(merged.classes).toEqual(SPEC_CLASSES);
  });

  it('a measured hold retires the prior promotion for that class', () => {
    // adaptive counterfactually closes everywhere the control merged: a
    // measured loss — the docs promotion must retire.
    const jobs = Array.from({ length: 20 }, (_, i) => cfJob(`j${i}`, 'prompt:plain', 'merged', 'closed'));
    const { report, next } = reportFor(jobs);
    const docs = report.classes.find((c) => c.classId === 'docs')!;
    expect(docs.challengers[0]!.verdict).toBe('no-lift');

    const existing = registry({
      promoted: [promotedRecord('docs', 'prompt:adaptive')],
      held: [{ classId: 'secrets', variant: 'prompt:adaptive', verdict: 'not-significant' }],
    });
    const merged = mergePromptSyncRegistry(existing, next, report);
    expect(merged.promoted).toEqual([]);
    expect(merged.held).toContainEqual({ classId: 'docs', variant: 'prompt:adaptive', verdict: 'no-lift' });
    // secrets was unmeasured (empty cohort) — its prior held row is preserved
    // alongside the fresh docs hold.
    expect(merged.held).toContainEqual({ classId: 'secrets', variant: 'prompt:adaptive', verdict: 'not-significant' });
  });

  it('unmeasured classes keep every prior row and contribute nothing new', () => {
    // Arm-only lines (no counterfactuals): every verdict is thin-coverage.
    const jobs = Array.from({ length: 20 }, (_, i) => ({
      id: `j${i}`,
      candidates: ['prompt:plain', 'prompt:adaptive'],
      chosen: i % 2 === 0 ? 'prompt:plain' : 'prompt:adaptive',
      outcome: 'merged' as const,
      prompt_class_id: 'docs',
    }));
    const { report, next } = reportFor(jobs);
    expect(measuredPromptClassIds(report).size).toBe(0);
    expect(next.held.length).toBeGreaterThan(0); // the raw eval DID produce holds

    const priorHeld = { classId: 'docs', variant: 'prompt:adaptive', verdict: 'no-lift' };
    const existing = registry({
      promoted: [promotedRecord('docs', 'prompt:adaptive')],
      held: [priorHeld],
    });
    const merged = mergePromptSyncRegistry(existing, next, report);
    // The incumbent promotion and its measured hold survive verbatim; the
    // fresh thin-coverage rows never reach the registry.
    expect(merged.promoted).toEqual(existing.promoted);
    expect(merged.held).toEqual([priorHeld]);
    expect(merged.classes).toEqual(SPEC_CLASSES);
  });
});

// ---------------------------------------------------------------------------
// syncPromptArmEval — fold → eval → dedup → write
// ---------------------------------------------------------------------------

function harness(records: TrajectoryRecord[], existing: PromptPromotionsRegistry | null) {
  const saved: PromptPromotionsRegistry[] = [];
  const reads: Array<{ windowHours?: number; limit?: number; asOfMs?: number }> = [];
  const run = (over: Parameters<typeof syncPromptArmEval>[0] = {}) => syncPromptArmEval({
    listRecords: (opts) => { reads.push(opts); return records; },
    loadRegistry: () => existing,
    saveRegistry: (r) => { saved.push(r); return '/registry/promotions.json'; },
    now: NOW,
    ...over,
  });
  return { run, saved, reads };
}

describe('syncPromptArmEval', () => {
  it('reports empty and writes nothing when no stamped cohort exists', async () => {
    const { run, saved } = harness([], null);
    const result = await run();
    expect(result.state).toBe('empty');
    expect(result.emitted).toBe(0);
    expect(result.write).toBe('none');
    expect(saved).toHaveLength(0);
  });

  it('keeps fold skip tallies visible on an empty emit', async () => {
    const unstamped = record({ routeSnapshot: {} });
    const { run } = harness([unstamped], null);
    const result = await run();
    expect(result.state).toBe('empty');
    expect(result.considered).toBe(1);
    expect(result.skipped).toMatchObject({ noStamp: 1 });
  });

  it('never creates a verdict-free registry on a thin first cohort', async () => {
    // Live folds can only produce unmeasured verdicts — an absent registry
    // must stay absent rather than flip dispatch into unmeasured A/B.
    const { run, saved } = harness(stampedCohort(8), null);
    const result = await run();
    expect(result.state).toBe('ok');
    expect(result.emitted).toBe(8);
    expect(result.datasetJobs).toBe(8);
    expect(result.measuredClasses).toBe(0);
    expect(result.unmeasuredClasses).toBe(SPEC_CLASSES.length);
    expect(result.write).toBe('empty-registry');
    expect(result.promoted).toBe(0);
    expect(result.held).toBe(0);
    expect(saved).toHaveLength(0);
  });

  it('measures a decisive live cohort and writes the promotion as cohort evidence', async () => {
    // plain is always rejected (dataset 'closed'), adaptive always merges —
    // a decisive realized lift on the 'ab'-stamped live cohort
    // (12 resolved per arm ≥ 8).
    const records = Array.from({ length: 24 }, (_, i) => record({
      id: `lift-${i}`,
      routeSnapshot: {
        promptVariant: {
          arm: i % 2 === 0 ? 'prompt:plain' : 'prompt:adaptive',
          classId: 'docs',
          mode: 'ab',
        },
      },
      terminalOutcome: i % 2 === 0 ? 'rejected' : 'merged',
    }));
    const { run, saved } = harness(records, null);
    const result = await run();
    expect(result.state).toBe('ok');
    expect(result.measuredClasses).toBe(1);
    expect(result.write).toBe('written');
    expect(saved).toHaveLength(1);
    const promo = saved[0]!.promoted.find((p) => p.classId === 'docs')!;
    expect(promo.variant).toBe('prompt:adaptive');
    expect(promo.evidence).toBe('cohort');
  });

  it('preserves an incumbent promotion through a thin live cohort', async () => {
    const existing = registry({
      promoted: [promotedRecord('docs', 'prompt:adaptive')],
      held: [{ classId: 'tests', variant: 'prompt:adaptive', verdict: 'no-lift' }],
    });
    const { run, saved } = harness(stampedCohort(8), existing);
    const result = await run();
    expect(result.state).toBe('ok');
    expect(result.measuredClasses).toBe(0);
    expect(result.preservedPromoted).toBe(1);
    expect(result.preservedHeld).toBe(1);
    // Decision content is unchanged, so the write dedups away entirely.
    expect(result.write).toBe('duplicate');
    expect(saved).toHaveLength(0);
  });

  it('writes when spec coverage or experiment identity drifted', async () => {
    const existing = registry({
      experimentId: 'prompt-ab-older',
      classes: ['docs'],
      promoted: [promotedRecord('docs', 'prompt:adaptive')],
    });
    const { run, saved } = harness(stampedCohort(4), existing);
    const result = await run();
    expect(result.state).toBe('ok');
    expect(result.write).toBe('written');
    expect(saved).toHaveLength(1);
    const written = saved[0]!;
    // The incumbent survives the refresh while coverage/experiment fields
    // catch up to the shipped spec.
    expect(written.promoted.map((p) => p.classId)).toEqual(['docs']);
    expect(written.classes).toEqual(SPEC_CLASSES);
    expect(written.experimentId).toBe('prompt-ab-default');
  });

  it('a second identical pass dedups against the just-written registry', async () => {
    const existing = registry({ experimentId: 'prompt-ab-older', classes: ['docs'] });
    const first = harness(stampedCohort(4), existing);
    const r1 = await first.run();
    expect(r1.write).toBe('written');
    expect(first.saved).toHaveLength(1);
    // Feed the written registry back as the stored state — the next pass
    // must recognize identical decision content and skip the write.
    const second = harness(stampedCohort(4), first.saved[0]!);
    const r2 = await second.run();
    expect(r2.write).toBe('duplicate');
    expect(second.saved).toHaveLength(0);
  });

  it('passes the bounded window/limit through to the trajectory read', async () => {
    const { run, reads } = harness([], null);
    await run({ windowHours: 48, limit: 50 });
    expect(reads[0]).toMatchObject({ windowHours: 48, limit: 50 });
    expect(typeof reads[0]!.asOfMs).toBe('number');
  });

  it('defaults to the CLI prompt-arm window and limit', async () => {
    const { run, reads } = harness([], null);
    await run();
    expect(reads[0]).toMatchObject({ windowHours: 720, limit: 2000 });
  });

  it('reports error when the trajectory read throws', async () => {
    const result = await syncPromptArmEval({
      listRecords: () => { throw new Error('store gone'); },
      loadRegistry: () => null,
      saveRegistry: () => '/x',
      now: NOW,
    });
    expect(result.state).toBe('error');
    expect(result.write).toBe('none');
    expect(result.error).toContain('store gone');
  });

  it('reports error when the registry write fails', async () => {
    const existing = registry({ experimentId: 'prompt-ab-older', classes: ['docs'] });
    const result = await syncPromptArmEval({
      listRecords: () => stampedCohort(4),
      loadRegistry: () => existing,
      saveRegistry: () => { throw new Error('disk full'); },
      now: NOW,
    });
    expect(result.state).toBe('error');
    expect(result.write).toBe('none');
    expect(result.error).toContain('disk full');
  });

  it('reports skipped when the abort signal is already fired', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await syncPromptArmEval({
      signal: controller.signal,
      listRecords: () => stampedCohort(4),
      loadRegistry: () => null,
      saveRegistry: () => '/x',
      now: NOW,
    });
    expect(result.state).toBe('skipped');
    expect(result.write).toBe('none');
  });
});
