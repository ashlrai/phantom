import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AshlrConfig, DaemonTick } from '../src/core/types.js';
import { makeFixture, makeCfg, type H1Fixture } from './helpers/h1-fixture.js';

const mocks = vi.hoisted(() => ({
  heal: vi.fn(), ancillary: vi.fn(), reflection: vi.fn(), backlog: vi.fn(), dispatch: vi.fn(), merge: vi.fn(),
  scorecard: vi.fn(() => ({ wrote: false })),
  proposeSync: vi.fn(async () => ({ state: 'ok', jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0 })),
  prRatingSync: vi.fn(async () => ({ state: 'ok', scanned: 0, rated: 0, skipped: 0, written: 0 })),
  rewardSync: vi.fn(async () => ({ state: 'read' })),
  telemetrySync: vi.fn(async (): Promise<{ state: string; detail?: string }> => ({ state: 'ok' })),
  toolSync: vi.fn(async () => ({ state: 'read' })),
  emptyTagSync: vi.fn(async () => ({ state: 'read' })),
}));
vi.mock('../src/core/daemon/activation-permit.js', () => ({ consumeDaemonActivationPermit: () => ({ authorized: true, required: false, reason: 'test-authorized' }), isDaemonActivationCapability: () => true }));
vi.mock('../src/core/fleet/self-heal.js', () => ({ runSelfHealCycle: mocks.heal, runSelfHealCycleForRepos: mocks.heal, queueSelfHealItem: () => true, pruneQueuedSelfHealItems: () => ({ scanned: 0, removed: 0, failed: false }) }));
vi.mock('../src/core/fleet/counterfactual.js', () => ({ runCounterfactualReplay: mocks.ancillary }));
vi.mock('../src/core/fleet/self-improve.js', () => ({ sweepRejectionLearning: () => ({ scanned: 0, written: 0, skipped: 0, sourceComplete: true }) }));
vi.mock('../src/core/learn/reflect.js', () => ({ runReflectionCycle: mocks.reflection }));
vi.mock('../src/core/fleet/scorecard.js', () => ({ snapshotScorecardIfDue: mocks.scorecard }));
vi.mock('../src/core/learn/propose-sync.js', () => ({ syncHarnessProposals: mocks.proposeSync }));
vi.mock('../src/core/metrics/pr-rating-sync.js', () => ({ syncPrRating: mocks.prRatingSync }));
vi.mock('../src/core/portfolio/backlog.js', () => ({ buildBacklog: mocks.backlog }));
vi.mock('../src/core/swarm/runner.js', () => ({ runSwarm: mocks.dispatch }));
vi.mock('../src/core/fleet/automerge-pass.js', () => ({ runAutoMergePass: mocks.merge }));
// The producer syncs under test: keep every other export real, stub only the
// fold entry points the off-tick jobs call so each reported state is exact.
vi.mock('../src/core/metrics/reward-feed.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/metrics/reward-feed.js')>()), syncRewardSignalsFromJobsLedger: mocks.rewardSync }));
vi.mock('../src/core/metrics/telemetry-feed.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/metrics/telemetry-feed.js')>()), syncTelemetryEventsFromLedgers: mocks.telemetrySync }));
vi.mock('../src/core/metrics/tool-lifecycle.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/metrics/tool-lifecycle.js')>()), syncToolCallTelemetry: mocks.toolSync }));
vi.mock('../src/core/fleet/empty-tag-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/empty-tag-sync.js')>()), syncEmptyTagsFromJobsLedger: mocks.emptyTagSync }));
import { tick } from '../src/core/daemon/loop.js';
import { loadDaemonState, saveDaemonState } from '../src/core/daemon/state.js';
import { cancelOffTickJobs, offTickJobsSnapshot, resetOffTickJobsForTests } from '../src/core/daemon/off-tick-jobs.js';
import { tickPhasesSnapshot } from '../src/core/daemon/tick-phases.js';

let fx: H1Fixture;
beforeEach(() => {
  vi.clearAllMocks();
  fx = makeFixture();
  const repo = fx.makeRepo();
  repo.enroll();
  mocks.backlog.mockImplementation(async () => ({ generatedAt: new Date().toISOString(), repos: [repo.dir], items: [{ id: 'sync-results-1', repo: repo.dir, source: 'todo', title: 'test task', detail: 'test task detail', value: 3, effort: 1, score: 3, tags: [], ts: new Date().toISOString() }] }));
  mocks.dispatch.mockResolvedValue({ id: 'sync-results-run', status: 'done', usage: { totalTokens: 0, estCostUsd: 0, steps: 1 } });
  mocks.merge.mockResolvedValue({ merged: 0 });
  mocks.heal.mockResolvedValue({ checked: 0, broken: [], healItems: [] });
  mocks.ancillary.mockResolvedValue(undefined);
  mocks.reflection.mockResolvedValue(undefined);
  mocks.rewardSync.mockResolvedValue({ state: 'read' });
  mocks.telemetrySync.mockResolvedValue({ state: 'ok' });
  mocks.toolSync.mockResolvedValue({ state: 'read' });
  mocks.emptyTagSync.mockResolvedValue({ state: 'read' });
});
afterEach(async () => {
  await cancelOffTickJobs(1000);
  resetOffTickJobsForTests();
  fx.cleanup();
});

const cfg = () => makeCfg({ foundry: { counterfactual: false, outcomeWatcher: false, selfImprove: true } as AshlrConfig['foundry'] });
async function tickWithLedger(): Promise<DaemonTick> {
  const result = await tick(cfg(), { dryRun: false, offTickMaintenance: true });
  return { ...result, phases: tickPhasesSnapshot() };
}
function clearCadence(): void {
  const state = loadDaemonState();
  state.ticks = [];
  saveDaemonState(state);
}
const settled = async (name: string) => {
  await vi.waitFor(() => {
    const job = offTickJobsSnapshot().find((row) => row.name === name);
    expect(job?.running).toBe(false);
  }, { timeout: 10_000 });
  return offTickJobsSnapshot().find((row) => row.name === name);
};

it('settles producer off-tick jobs from the state their sync reports', async () => {
  clearCadence();
  mocks.rewardSync.mockResolvedValue({ state: 'error' });
  mocks.telemetrySync.mockResolvedValue({ state: 'error', detail: 'telemetry-feed marker journal exceeds read cap' });
  mocks.toolSync.mockResolvedValue({ state: 'missing' });
  mocks.emptyTagSync.mockResolvedValue({ state: 'read' });

  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');

  // 'error' throws inside the job: the run records degraded, detail as lastError.
  expect(await settled('reward-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'reward-sync: error' });
  expect(await settled('telemetry-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'telemetry-feed marker journal exceeds read cap' });
  // 'missing' is a designed absence: skipped with the reason, never a failure.
  expect(await settled('tool-telemetry-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'tool-telemetry-sync: missing' });
  // 'read'/'ok' settles clean.
  expect(await settled('empty-tag-sync')).toMatchObject({ lastStatus: 'ok' });
  // An unmocked ledger-fold sync on an empty runs dir reports 'missing' too.
  expect(await settled('session-telemetry-sync')).toMatchObject({ lastStatus: 'skipped' });
}, 20_000);

it('keeps a healthy reported state settling ok', async () => {
  clearCadence();
  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');
  expect(await settled('reward-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('telemetry-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('model-cap-sync')).toMatchObject({ lastStatus: 'skipped' });
}, 20_000);
