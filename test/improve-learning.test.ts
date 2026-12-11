/**
 * `phm improve learning` — the harness learning-state report. Covers the
 * pure harnessLearningLines renderer (absent evidence stays absent, never
 * zero-filled), the readHarnessLearning composition over the isolated HOME
 * stores (harness registry + fleet runtime journal), the unreadable-store
 * honesty path, and the cmdImprove wiring (--json contract, --limit, usage
 * errors). HOME is isolated by test/setup/home.ts.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyHarnessPatch,
  BASELINE_HARNESS_CONFIG,
  harnessConfigDigest,
  harnessDir,
  harnessStatePath,
  mutateHarnessState,
  recordHypotheses,
} from '../src/core/learn/harness-registry.js';
import {
  harnessLearningLines,
  readHarnessLearning,
  type HarnessLearningReport,
} from '../src/core/learn/learning-report.js';
import { fleetRuntimeDir, runsJournalPath } from '../src/core/fleet/fleet-runtime-journal.js';
import type { FleetJournalRecord } from '../src/core/fleet/fleet-runtime-journal.js';
import type {
  ExperimentResultV1,
  HarnessHypothesis,
  HarnessOutcomeRowV1,
  HarnessVersion,
  HarnessVersionStatus,
  LearningStateV1,
} from '../src/core/learn/harness-types.js';
import { cmdImprove } from '../src/cli/improve.js';

beforeEach(() => {
  rmSync(harnessDir(), { recursive: true, force: true });
  rmSync(fleetRuntimeDir(), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function version(id: string, seq: number, status: HarnessVersionStatus, over: Partial<HarnessVersion> = {}): HarnessVersion {
  const config = over.config ?? applyHarnessPatch(
    BASELINE_HARNESS_CONFIG,
    seq === 0 ? {} : { prompts: { producer: `Re-check before reporting (${id}).` } },
  );
  return {
    v: 1,
    id,
    seq,
    parentId: seq === 0 ? null : 'h-0000',
    createdAt: new Date(Date.UTC(2026, 10, seq + 1)).toISOString(),
    status,
    config,
    source: { kind: seq === 0 ? 'baseline' : 'hypothesis', hypothesisId: seq === 0 ? null : 'hyp-1' },
    experimentId: null,
    adoptedAt: null,
    canaryUntil: null,
    rolledBackAt: null,
    rollbackReason: null,
    ...over,
    configDigest: harnessConfigDigest(config),
  };
}

function experiment(id: string, over: Partial<ExperimentResultV1> = {}): ExperimentResultV1 {
  return {
    v: 1,
    id,
    hypothesisId: 'hyp-1',
    baseVersionId: 'h-0000',
    candidateVersionId: 'h-0001',
    taskSet: { id: 'heldout-22', digest: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
    status: 'done',
    pairs: 9,
    wins: 7,
    losses: 1,
    ties: 1,
    lift: { mean: 12.3, ciLow: 2.1, ciHigh: 22.5, level: 0.95 },
    refuseRegression: false,
    claimedChangeNoneMadeDelta: 0,
    costDeltaPct: 3.2,
    verdict: 'adopt',
    reasons: ['lift CI clears the adoption gate', 'no refuse-class regression'],
    startedAt: '2026-11-20T00:00:00.000Z',
    finishedAt: '2026-11-21T00:00:00.000Z',
    ...over,
  };
}

function hypothesis(id: string, over: Partial<HarnessHypothesis> = {}): HarnessHypothesis {
  return {
    v: 1,
    id,
    source: { kind: 'leader', ref: 'memo-1' },
    target: 'prompt',
    patch: { prompts: { producer: 'Re-check before reporting.' } },
    statement: 'Asking for a re-check before reporting success raises the held-out pass rate.',
    metric: 'local-eval.heldout.pass-rate',
    predictedDelta: 10,
    createdAt: '2026-11-19T00:00:00.000Z',
    ...over,
  };
}

function outcomeRow(versionId: string | null, over: Partial<HarnessOutcomeRowV1> = {}): HarnessOutcomeRowV1 {
  return {
    versionId,
    dispatches: 10,
    merges: 6,
    mergeRate: 0.6,
    medianCostUsd: 1.25,
    medianWallMs: 8_300_000,
    ...over,
  };
}

function learningState(over: Partial<LearningStateV1> = {}): LearningStateV1 {
  return {
    v: 1,
    generatedAt: '2026-11-28T12:00:00.000Z',
    active: null,
    canary: null,
    versions: [version('h-0000', 0, 'baseline')],
    experiments: [],
    hypotheses: [],
    outcomes: { windowDays: 30, rows: [] },
    ...over,
  };
}

function report(state: LearningStateV1, store: HarnessLearningReport['store'] = { ok: true }): HarnessLearningReport {
  return { state, store };
}

// ---------------------------------------------------------------------------
// harnessLearningLines — the pure renderer
// ---------------------------------------------------------------------------

describe('harnessLearningLines', () => {
  it('renders the header, baseline-active line and honest empty sections', () => {
    const text = harnessLearningLines(report(learningState())).join('\n');
    expect(text).toContain('harness learning — generated 2026-11-28T12:00:00.000Z');
    expect(text).toContain('store ');
    expect(text).toContain(' ok');
    expect(text).toContain('active: none — the baseline defaults are in force');
    expect(text).toContain('versions (1):');
    expect(text).toContain('h-0000 seq=0 baseline');
    expect(text).toContain('src=baseline');
    expect(text).toContain('experiments (0):');
    expect(text).toContain('hypotheses (0):');
    expect(text).toContain('outcomes (30d window):');
  });

  it('renders active, canary, versions, experiments, hypotheses and outcomes with real figures', () => {
    const canaryVersion = version('h-0001', 1, 'canary', {
      parentId: 'h-0000',
      adoptedAt: '2026-11-25T00:00:00.000Z',
      canaryUntil: '2026-11-27T00:00:00.000Z',
      experimentId: 'exp-0001',
    });
    const state = learningState({
      active: canaryVersion,
      canary: {
        versionId: 'h-0001',
        startedAt: '2026-11-25T00:00:00.000Z',
        until: '2026-11-27T00:00:00.000Z',
        baselinePassRate: 0.8,
        baselineStandardError: 0.042,
        currentPassRate: 0.833,
        runs: 12,
      },
      versions: [version('h-0000', 0, 'baseline'), canaryVersion],
      experiments: [experiment('exp-0001')],
      hypotheses: [hypothesis('hyp-1')],
      outcomes: {
        windowDays: 30,
        rows: [
          outcomeRow(null, { dispatches: 40, merges: 30, mergeRate: 0.75, medianCostUsd: 1.2, medianWallMs: 8_300_000 }),
          outcomeRow('h-0001', { dispatches: 12, merges: 8, mergeRate: 2 / 3, medianCostUsd: null, medianWallMs: null }),
        ],
      },
    });
    const text = harnessLearningLines(report(state)).join('\n');
    expect(text).toContain('active: h-0001 seq=1 canary');
    expect(text).toContain('canaryUntil=2026-11-27T00:00:00.000Z');
    expect(text).toContain('canary: h-0001 until=2026-11-27T00:00:00.000Z baseline=80.0% se=4.2pp current=83.3% runs=12');
    expect(text).toContain('versions (2):');
    expect(text).toContain('h-0001 seq=1 canary parent=h-0000 src=hypothesis:hyp-1 exp=exp-0001');
    expect(text).toContain('digest=');
    expect(text).toContain('exp-0001 done verdict=adopt h-0000→h-0001 hyp=hyp-1 taskSet=heldout-22:01234567');
    expect(text).toContain('pairs=9 w=7 l=1 t=1');
    expect(text).toContain('lift=+12.3pp ci[+2.1pp,+22.5pp]');
    expect(text).toContain('refuseRegression=no');
    expect(text).toContain('claimedChangeNoneMadeDelta=0');
    expect(text).toContain('costDeltaPct=+3.2%');
    expect(text).toContain('reasons: lift CI clears the adoption gate · no refuse-class regression');
    expect(text).toContain('hyp-1 src=leader:memo-1 target=prompt patch=prompts metric=local-eval.heldout.pass-rate Δ=+10 created=2026-11-19T00:00:00.000Z');
    expect(text).toContain('Asking for a re-check before reporting success raises the held-out pass rate.');
    expect(text).toContain('baseline dispatches=40 merges=30 mergeRate=75.0% medianCost=$1.20 medianWall=2.3h');
    // Unknown stays unknown — never a zeroed median.
    expect(text).toContain('h-0001 dispatches=12 merges=8 mergeRate=66.7% medianCost=? medianWall=?');
  });

  it('keeps unmeasured experiment fields honest while an experiment runs', () => {
    const running = experiment('exp-0002', {
      status: 'running',
      pairs: 3, wins: 2, losses: 1, ties: 0,
      lift: null, refuseRegression: null, claimedChangeNoneMadeDelta: null, costDeltaPct: null,
      verdict: null, reasons: [], finishedAt: null,
    });
    const text = harnessLearningLines(report(learningState({ experiments: [running] }))).join('\n');
    expect(text).toContain('exp-0002 running h-0000→h-0001');
    expect(text).toContain('pairs=3 w=2 l=1 t=0');
    expect(text).toContain('lift=?');
    expect(text).toContain('refuseRegression=?');
    expect(text).toContain('claimedChangeNoneMadeDelta=?');
    expect(text).toContain('costDeltaPct=?');
    expect(text).not.toContain('reasons:');
  });

  it('says so when the outcomes fold is absent rather than printing an empty window', () => {
    const state = learningState();
    delete state.outcomes;
    const text = harnessLearningLines(report(state)).join('\n');
    expect(text).toContain('outcomes: not joined (older server shape)');
    expect(text).not.toContain('outcomes (30d window):');
  });

  it('caps each section at the limit and reports the remainder', () => {
    const versions = Array.from({ length: 5 }, (_, i) => version(`h-000${i}`, i, i === 0 ? 'baseline' : 'rejected'));
    const experiments = Array.from({ length: 5 }, (_, i) => experiment(`exp-000${i}`));
    const hypotheses = Array.from({ length: 5 }, (_, i) => hypothesis(`hyp-${i}`));
    const rows = Array.from({ length: 5 }, (_, i) => outcomeRow(`h-000${i}`));
    const state = learningState({
      versions,
      experiments,
      hypotheses,
      outcomes: { windowDays: 30, rows },
    });
    const text = harnessLearningLines(report(state), { limit: 2 }).join('\n');
    expect(text).toContain('versions (5, showing 2):');
    expect(text).toContain('h-0000 seq=0 baseline');
    expect(text).toContain('h-0001 seq=1 rejected');
    expect(text).not.toContain('h-0002 seq=2');
    expect(text).toContain('experiments (5, showing 2):');
    expect(text).toContain('exp-0000');
    expect(text).toContain('exp-0001');
    expect(text).not.toContain('exp-0002');
    expect(text).toContain('hypotheses (5, showing 2):');
    expect(text).toContain('hyp-0 src=leader');
    expect(text).toContain('hyp-1 src=leader');
    expect(text).not.toContain('hyp-2 src=leader');
    expect(text).toContain('outcomes (30d window, showing 2):');
    expect(text).toContain('h-0000 dispatches=10');
    expect(text).toContain('h-0001 dispatches=10');
    expect(text).not.toContain('h-0002 dispatches=10');
    expect(text.match(/more \(raise --limit or --json\)/g)?.length).toBe(4);
    // The default limit shows every row when the section fits under it.
    const full = harnessLearningLines(report(state)).join('\n');
    expect(full).toContain('versions (5):');
    expect(full).toContain('h-0004 seq=4 rejected');
  });

  it('warns that an unreadable store shows the baseline collapse, not the real registry', () => {
    const text = harnessLearningLines(
      report(learningState(), { ok: false, reason: 'the harness store is not a state this build wrote (garbled or hand-edited)' }),
    ).join('\n');
    expect(text).toContain('unreadable: the harness store is not a state this build wrote');
    expect(text).toContain('baseline collapse is shown, not the real registry');
  });
});

// ---------------------------------------------------------------------------
// readHarnessLearning — the composition over the isolated stores
// ---------------------------------------------------------------------------

describe('readHarnessLearning', () => {
  it('joins buildLearningState with the injected outcomes fold and reports store health', async () => {
    const outcomes = { windowDays: 30, rows: [outcomeRow('h-0001')] };
    const report = await readHarnessLearning(new Date('2026-11-28T12:00:00Z'), {
      readOutcomes: async () => outcomes,
    });
    expect(report.store).toEqual({ ok: true });
    expect(report.state.v).toBe(1);
    expect(report.state.active).toBeNull();
    expect(report.state.versions.map((v) => v.id)).toEqual(['h-0000']);
    expect(report.state.outcomes).toEqual(outcomes);
  });

  it('surfaces registry, canary, experiment, hypothesis and journal outcomes over the real stores', async () => {
    recordHypotheses([hypothesis('hyp-1')]);
    const exp = experiment('exp-0001');
    const mutated = mutateHarnessState((draft) => {
      draft.versionSeq = 1;
      draft.experimentSeq = 1;
      draft.versions.push(version('h-0001', 1, 'canary', {
        adoptedAt: '2026-11-25T00:00:00.000Z',
        canaryUntil: '2026-11-27T00:00:00.000Z',
        experimentId: 'exp-0001',
      }));
      draft.activeId = 'h-0001';
      draft.experiments.push(exp);
      draft.canary = {
        versionId: 'h-0001',
        fromVersionId: null,
        startedAt: '2026-11-25T00:00:00.000Z',
        until: '2026-11-27T00:00:00.000Z',
        baselinePassRate: 0.8,
        baselineStandardError: 0.05,
        baselineRuns: 20,
        baselineSource: 'live',
      };
      draft.outcomes.push(
        { versionId: 'h-0001', passed: true, at: '2026-11-26T00:00:00.000Z' },
        { versionId: 'h-0001', passed: false, at: '2026-11-26T01:00:00.000Z' },
      );
    });
    expect(mutated.ok).toBe(true);

    // Fleet journal rows: two h-0001 dispatches, one merge an hour later.
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    const dispatch = (proposalId: string, versionId: string | null, spentUsd: number, msAgo: number): FleetJournalRecord => ({
      v: 1, type: 'dispatch', at: at(msAgo), itemId: `item-${proposalId}`, taskId: null, runId: null,
      repo: 'ashlrai/phantom', title: 't', source: 's', backend: 'claude', model: null, lane: null,
      seatId: null, dispatched: true, skipReason: null, proposalId, spentUsd, seatDecision: null,
      hold: null, harnessVersionId: versionId,
    }) as FleetJournalRecord;
    const landing = (proposalId: string, msAgo: number): FleetJournalRecord => ({
      v: 1, type: 'landing', at: at(msAgo), landingId: `l-${proposalId}`, kind: 'merge',
      repo: 'ashlrai/phantom', prNumber: 1, proposalId,
    }) as FleetJournalRecord;
    mkdirSync(fleetRuntimeDir(), { recursive: true });
    writeFileSync(runsJournalPath(), [
      JSON.stringify(dispatch('p-1', 'h-0001', 2, 10 * 3_600_000)),
      JSON.stringify(dispatch('p-2', 'h-0001', 4, 8 * 3_600_000)),
      JSON.stringify(dispatch('p-3', null, 1, 7 * 3_600_000)),
      JSON.stringify(landing('p-1', 9 * 3_600_000)),
      JSON.stringify(landing('p-3', 6 * 3_600_000)),
    ].join('\n') + '\n');

    const report = await readHarnessLearning();
    expect(report.store).toEqual({ ok: true });
    expect(report.state.active?.id).toBe('h-0001');
    expect(report.state.canary?.versionId).toBe('h-0001');
    expect(report.state.canary?.runs).toBe(2);
    expect(report.state.canary?.currentPassRate).toBe(0.5);
    expect(report.state.experiments.map((e) => e.id)).toEqual(['exp-0001']);
    expect(report.state.hypotheses.map((h) => h.id)).toEqual(['hyp-1']);
    const byVersion = new Map((report.state.outcomes?.rows ?? []).map((r) => [r.versionId, r]));
    expect(byVersion.get('h-0001')).toMatchObject({ dispatches: 2, merges: 1, mergeRate: 0.5, medianCostUsd: 3 });
    expect(byVersion.get(null)).toMatchObject({ dispatches: 1, merges: 1, mergeRate: 1 });
  });

  it('reports an unreadable store as unreadable while state shows the baseline collapse', async () => {
    mkdirSync(harnessDir(), { recursive: true });
    writeFileSync(harnessStatePath(), '{"v":1,"versions":"garbled"}');
    const report = await readHarnessLearning(new Date('2026-11-28T12:00:00Z'), {
      readOutcomes: async () => ({ windowDays: 30, rows: [] }),
    });
    expect(report.store.ok).toBe(false);
    if (!report.store.ok) expect(report.store.reason).toContain('not a state this build wrote');
    // The collapse is honest: baseline only, no invented history.
    expect(report.state.active).toBeNull();
    expect(report.state.versions.map((v) => v.id)).toEqual(['h-0000']);
    const text = harnessLearningLines(report).join('\n');
    expect(text).toContain('unreadable');
    expect(text).toContain('baseline collapse is shown');
  });
});

// ---------------------------------------------------------------------------
// cmdImprove wiring
// ---------------------------------------------------------------------------

describe('cmdImprove learning', () => {
  it('prints the LearningStateV1 contract on --json over a fresh store', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdImprove(['learning', '--json'])).toBe(0);
      const printed = log.mock.calls.map((c) => String(c[0])).join('\n');
      const parsed = JSON.parse(printed) as LearningStateV1;
      expect(parsed.v).toBe(1);
      expect(parsed.active).toBeNull();
      expect(parsed.versions.map((v) => v.id)).toEqual(['h-0000']);
      expect(parsed.outcomes?.windowDays).toBe(30);
      expect(parsed.outcomes?.rows).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('prints the text report by default', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdImprove(['learning'])).toBe(0);
      const text = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('harness learning — generated');
      expect(text).toContain('active: none — the baseline defaults are in force');
    } finally {
      log.mockRestore();
    }
  });

  it('exits 1 with a stderr warning when the store is unreadable', async () => {
    mkdirSync(harnessDir(), { recursive: true });
    writeFileSync(harnessStatePath(), 'not json at all');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdImprove(['learning'])).toBe(1);
      expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain('warn harness store unreadable');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('rejects unknown options and bad --limit values with usage', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdImprove(['learning', '--bogus'])).toBe(2);
      expect(await cmdImprove(['learning', '--limit', '0'])).toBe(2);
      expect(await cmdImprove(['learning', '--limit', 'abc'])).toBe(2);
      expect(await cmdImprove(['learning', '--limit', '201'])).toBe(2);
      expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Usage: phm improve learning');
    } finally {
      error.mockRestore();
    }
  });
});
