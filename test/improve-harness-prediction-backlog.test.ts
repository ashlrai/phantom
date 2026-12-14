import { describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldHarnessPredictions,
  harnessPredictionBacklogItems,
} from '../src/core/improve/harness-prediction-backlog.js';
import type { HarnessStateV1 } from '../src/core/learn/harness-registry.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { resetLedgerCachesForTest } from '../src/core/authority/ledger.js';

const NOW = new Date('2026-11-23T12:00:00Z');
const at = (days: number): string => new Date(NOW.getTime() - days * 86400_000).toISOString();

const REPO = 'ashlrai/phantom';

/** A done experiment row with a measured lift; overrides merge shallowly. */
const expRow = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1,
  id,
  hypothesisId: `h-${id}`,
  baseVersionId: 'h-0000',
  candidateVersionId: `h-${id}`,
  taskSet: { id: 'heldout', digest: 'd' },
  status: 'done',
  pairs: 8,
  wins: 4,
  losses: 4,
  ties: 0,
  lift: { mean: 2, ciLow: -3, ciHigh: 7, level: 0.95 },
  refuseRegression: null,
  claimedChangeNoneMadeDelta: null,
  costDeltaPct: null,
  verdict: 'reject',
  reasons: [],
  startedAt: at(2),
  finishedAt: at(1),
  ...over,
});

/** The experimentMeta entry carrying the hypothesis's prediction. */
const hypMeta = (id: string, predicted: unknown, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  requestedBy: 'leader',
  hypothesis: {
    v: 1,
    id: `h-${id}`,
    source: { kind: 'insight', ref: 'learn.propose:cluster' },
    target: 'prompt',
    patch: {},
    statement: 'a claim in words',
    metric: 'local-eval.pass-rate',
    predictedDelta: predicted,
    createdAt: at(30),
    ...over,
  },
  queuedAt: at(30),
  runner: null,
  cancel: null,
  armPasses: null,
});

const stateOf = (
  experiments: Record<string, unknown>[],
  metas: Record<string, Record<string, unknown>> = {},
): HarnessStateV1 => ({
  v: 1,
  versionSeq: 0,
  experimentSeq: 0,
  activeId: null,
  versions: [],
  canary: null,
  experiments: experiments as unknown as HarnessStateV1['experiments'],
  experimentMeta: metas as unknown as HarnessStateV1['experimentMeta'],
  hypotheses: [],
  outcomes: [],
});

/** n settled experiments all predicting `predicted` and measuring `observed`. */
const settled = (n: number, predicted: number, observed: number, daysStep = 1): HarnessStateV1 => {
  const experiments: Record<string, unknown>[] = [];
  const metas: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < n; i += 1) {
    const id = `e${i}`;
    experiments.push(expRow(id, {
      lift: { mean: observed, ciLow: observed - 4, ciHigh: observed + 4, level: 0.95 },
      finishedAt: at((i % 6) * daysStep + 1),
    }));
    metas[id] = hypMeta(id, predicted);
  }
  return stateOf(experiments, metas);
};

describe('foldHarnessPredictions', () => {
  it('folds done experiments with measured lift and a comparable prediction into samples', () => {
    const state = settled(3, 5, 1);
    const { samples, tally } = foldHarnessPredictions(state);
    expect(samples).toHaveLength(3);
    expect(samples[0]).toMatchObject({
      experimentId: 'e0',
      sourceKind: 'insight',
      predictedDelta: 5,
      observedLift: 1,
      error: -4,
      absError: 4,
      ciHalfWidth: 4,
      verdict: 'reject',
    });
    expect(tally.samples).toBe(3);
    expect(tally.sumPredicted).toBe(15);
    expect(tally.sumObserved).toBe(3);
    expect(tally.sumError).toBe(-12);
    expect(tally.sumAbsError).toBe(12);
    expect(tally.ciMeasured).toBe(3);
    expect(tally.verdicts.get('reject')).toBe(3);
    expect(tally.bySource.get('insight')?.samples).toBe(3);
    expect(Number.isFinite(tally.firstMs)).toBe(true);
    expect(tally.lastMs).toBeGreaterThanOrEqual(tally.firstMs);
  });

  it('skips non-terminal rows silently and counts unmeasured and unjoinable honestly', () => {
    const state = stateOf([
      expRow('run', { status: 'running', lift: null, verdict: null, finishedAt: null }),
      expRow('que', { status: 'queued', lift: null, verdict: null, finishedAt: null }),
      expRow('can', { status: 'cancelled', lift: null, verdict: null, finishedAt: null }),
      expRow('fail', { status: 'failed', lift: null, verdict: null, finishedAt: null }),
      expRow('nolate', { lift: null }),
      expRow('nometa'),
      expRow('badmetric'),
      expRow('badpred'),
      expRow('badfinish', { finishedAt: 'not-a-date' }),
      expRow('good'),
    ], {
      nolate: hypMeta('nolate', 3),
      badmetric: hypMeta('badmetric', 3, { metric: 'fleet.cost-usd' }),
      badpred: hypMeta('badpred', Number.NaN),
      badfinish: hypMeta('badfinish', 3),
      good: hypMeta('good', 3),
    });
    const { samples, tally } = foldHarnessPredictions(state);
    expect(samples.map((s) => s.experimentId)).toEqual(['good']);
    // 'nolate' has lift null → unmeasured; the other four have lift but no comparable prediction.
    expect(tally.unmeasured).toBe(1);
    expect(tally.unjoinable).toBe(4);
    expect(tally.samples).toBe(1);
  });

  it('treats a missing meta hypothesis, non-record rows and absent stores as empty evidence', () => {
    expect(foldHarnessPredictions(null).tally.samples).toBe(0);
    const state = stateOf([
      expRow('e0'),
      'not-a-record' as unknown as Record<string, unknown>,
      null as unknown as Record<string, unknown>,
    ]);
    const { samples, tally } = foldHarnessPredictions(state);
    expect(samples).toHaveLength(0);
    expect(tally.unjoinable).toBe(1);
    expect(tally.unmeasured).toBe(0);
  });
});

describe('harnessPredictionBacklogItems', () => {
  it('emits one valid priority-3 item when settled predictions miss measured lift', async () => {
    const items = await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => settled(6, 8, 0),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^harness-prediction-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'harness' });
    expect(item.title).toContain('over-predicting');
    expect(item.prompt).toContain('6 settled experiments');
    expect(item.prompt).toContain('predicted a mean +8.0 pp change');
    expect(item.prompt).toContain('measured a mean +0.0 pp lift');
    expect(item.prompt).toContain('Mean signed error -8.0 pp');
    expect(item.prompt).toContain('mean absolute miss 8.0 pp');
    expect(item.prompt).toContain('insight (n=6');
    expect(item.prompt).toContain('learn/harness/state.json');
    expect(item.prompt).toContain('predictedDelta');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('learn/propose.ts');
    expect(item.prompt).toContain('learn/tuning.ts');
  });

  it('fires on a systematic bias even when the mean absolute miss stays under the bar', async () => {
    // error +3 each: abs 3 < 5 but |bias| 3 ≥ 3 — consistent under-prediction.
    const items = await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => settled(5, 2, 5),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('under-predicting');
    expect(items[0]!.prompt).toContain('Mean signed error +3.0 pp');
  });

  it('stays quiet for calibrated predictions, a small sample and an empty store', async () => {
    expect(await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => settled(6, 2, 2.4),
    })).toEqual([]);
    expect(await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => settled(4, 8, 0),
    })).toEqual([]);
    expect(await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => stateOf([]),
    })).toEqual([]);
    expect(await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => null as unknown as HarnessStateV1,
    })).toEqual([]);
  });

  it('emits only for the fleet repository and tolerates a throwing state reader', async () => {
    const load = () => settled(6, 8, 0);
    expect(await harnessPredictionBacklogItems({ repo: 'ashlrai/lexicon', loadHarnessState: load })).toEqual([]);
    expect(await harnessPredictionBacklogItems({ repo: '', loadHarnessState: load })).toEqual([]);
    expect(await harnessPredictionBacklogItems({ repo: 'not-a-repo', loadHarnessState: load })).toEqual([]);
    const throwing = (): HarnessStateV1 => { throw new Error('state gone'); };
    expect(await harnessPredictionBacklogItems({ repo: REPO, loadHarnessState: throwing })).toEqual([]);
    const items = await harnessPredictionBacklogItems({ repo: 'AshlrAI/Phantom', loadHarnessState: load });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('derives a stable id so a refresh re-adds nothing', async () => {
    const load = () => settled(6, 8, 0);
    const first = await harnessPredictionBacklogItems({ repo: REPO, loadHarnessState: load });
    const second = await harnessPredictionBacklogItems({ repo: REPO, loadHarnessState: load });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
  });

  it('reports unmeasured and unjoinable counts and never leaks hypothesis text', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const experiments: Record<string, unknown>[] = [];
    const metas: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 5; i += 1) {
      const id = `e${i}`;
      experiments.push(expRow(id, {
        lift: { mean: 0, ciLow: -4, ciHigh: 4, level: 0.95 },
        finishedAt: at(i + 1),
      }));
      metas[id] = hypMeta(id, 8, { statement: `claim containing ${token}` });
    }
    experiments.push(expRow('nolift', { lift: null }));
    metas['nolift'] = hypMeta('nolift', 8);
    experiments.push(expRow('nometa'));
    const items = await harnessPredictionBacklogItems({
      repo: REPO,
      loadHarnessState: () => stateOf(experiments, metas),
    });
    expect(items).toHaveLength(1);
    const prompt = items[0]!.prompt;
    expect(prompt).not.toContain(token);
    expect(prompt).not.toContain('claim containing');
    expect(prompt).toContain('1 done experiment(s) whose lift never materialized');
    expect(prompt).toContain('1 done experiment(s) with a lift but no comparable prediction');
  });

  it('appends prediction items through discovery without throwing', async () => {
    resetLedgerCachesForTest();
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      if (p.includes('/check-runs')) return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"check_runs":[]}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const result = await discoverBacklog(REPO, { gh: greenGh });
    expect(result.errors).toEqual([]);
    expect(result.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const predictionItems = result.items.filter((i) => i.id.startsWith('harness-prediction-'));
    for (const item of predictionItems) expect(validBacklogItem(item)).not.toBeNull();
    if (predictionItems.length > 0) {
      expect(appendUserBacklogItems(predictionItems)).toBe(predictionItems.length);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('harness-prediction-')).length).toBe(predictionItems.length);
    }
  });
});
