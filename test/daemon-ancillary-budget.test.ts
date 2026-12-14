import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AshlrConfig } from '../src/core/types.js';
import { makeFixture, makeCfg, type H1Fixture } from './helpers/h1-fixture.js';

const mocks = vi.hoisted(() => ({ replay: vi.fn(), outcomes: vi.fn(), learning: vi.fn(), credit: vi.fn(), regression: vi.fn(), scorecardSnapshot: vi.fn(() => ({ wrote: false, state: 'fresh' })), proposeSync: vi.fn(async () => ({ state: 'ok', jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0 })) }));
vi.mock('../src/core/daemon/activation-permit.js', () => ({ consumeDaemonActivationPermit: () => ({ authorized: true, required: false, reason: 'test-authorized' }), isDaemonActivationCapability: () => true }));
vi.mock('../src/core/fleet/self-heal.js', () => ({ runSelfHealCycle: async () => ({ checked: 0, checkedRepos: [], broken: [], healItems: [] }), queueSelfHealItem: () => true, pruneQueuedSelfHealItems: () => ({ scanned: 0, removed: 0, failed: false }) }));
vi.mock('../src/core/fleet/counterfactual.js', () => ({ runCounterfactualReplay: mocks.replay }));
vi.mock('../src/core/fleet/outcome-watcher.js', () => ({ scanRealWorldOutcomes: mocks.outcomes }));
vi.mock('../src/core/fleet/self-improve.js', () => ({ sweepRejectionLearning: mocks.learning }));
vi.mock('../src/core/fleet/post-merge-credit.js', () => ({ sweepPostMergeCreditReleases: mocks.credit }));
// Wholesale mock: the real scorecard module imports hasReleasedPostMergeCredit
// from the post-merge-credit mock above, which does not provide it.
vi.mock('../src/core/fleet/scorecard.js', () => ({ snapshotScorecardIfDue: mocks.scorecardSnapshot }));
// Wholesale mock: the learn-propose off-tick job's real propose ->
// experiments -> harness-registry import graph and ledger reads are out of
// scope for this budget suite.
vi.mock('../src/core/learn/propose-sync.js', () => ({ syncHarnessProposals: mocks.proposeSync }));
vi.mock('../src/core/fleet/regression-sentinel.js', () => ({ detectRegression: mocks.regression, bisectAndRevert: vi.fn() }));
vi.mock('../src/core/learn/reflect.js', () => ({ runReflectionCycle: async () => ({
  report: { swarmsAnalyzed: 4, swarmsDone: 3, swarmsFailed: 1, successRate: 0.75, totalCostUsd: 1.5 }, reportPath: '/learn/reports/1.json',
  playbooks: { playbooks: [], persisted: [], local: true, didPersist: true },
  tuning: { suggestions: 0, hypothesesAccepted: [] as string[] },
}) }));
vi.mock('../src/core/portfolio/backlog.js', () => ({ buildBacklog: async () => ({ generatedAt: new Date().toISOString(), repos: [], items: [] }) }));
vi.mock('../src/core/fleet/automerge-pass.js', () => ({ runAutoMergePass: async () => ({ merged: 0 }) }));

import { tick } from '../src/core/daemon/loop.js';
import { readAudit } from '../src/core/sandbox/audit.js';
import { ANCILLARY_OBSERVATION_BUDGET_MS, type AncillaryBudgetOptions } from '../src/core/fleet/ancillary-budget.js';
import { cancelOffTickJobs, resetOffTickJobsForTests } from '../src/core/daemon/off-tick-jobs.js';
import { loadDaemonState } from '../src/core/daemon/state.js';
import { ownsOutwardMutationFence } from '../src/core/sandbox/mutation-fence.js';

let fx: H1Fixture;
beforeEach(() => {
  vi.clearAllMocks();
  fx = makeFixture(); fx.makeRepo().enroll();
  mocks.credit.mockReturnValue({ scanned: 0, released: 0 });
  mocks.regression.mockImplementation(async (_cfg, _repo, opts) => {
    expect(ownsOutwardMutationFence(opts.authority)).toBe(true);
    return { regressed: false };
  });
  mocks.learning.mockReturnValue({ scanned: 0, written: 0, skipped: 0, sourceComplete: true });
});
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); await cancelOffTickJobs(1000); resetOffTickJobsForTests(); fx.cleanup();
});

it('records shared-budget skips and still runs credit release and regression with authority', async () => {
  let clock = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(clock);
  mocks.replay.mockImplementation(async (_cfg, controls: AncillaryBudgetOptions) => {
    expect(controls.signal).toBeInstanceOf(AbortSignal);
    clock += ANCILLARY_OBSERVATION_BUDGET_MS;
    vi.setSystemTime(clock);
  });
  const cfg = makeCfg({ foundry: { counterfactual: true, outcomeWatcher: true, selfImprove: true, regressionSentinel: true } as AshlrConfig['foundry'] });
  await tick(cfg, { dryRun: false, offTickMaintenance: true });
  expect(mocks.replay).toHaveBeenCalledTimes(1);
  expect(mocks.outcomes).not.toHaveBeenCalled(); expect(mocks.learning).not.toHaveBeenCalled();
  expect(mocks.credit).toHaveBeenCalledTimes(1); expect(mocks.regression).toHaveBeenCalledTimes(1);
  const authority = mocks.regression.mock.calls[0]![2].authority;
  expect(authority).toBeDefined();
  expect(ownsOutwardMutationFence(authority)).toBe(false);
  expect(readAudit(200).filter(row => row.action === 'daemon:ancillary-skip').reverse().map(row => row.summary)).toEqual([
    'counterfactual-replay skipped: ancillary-budget', 'outcome-watcher skipped: ancillary-budget', 'rejection-learning skipped: ancillary-budget',
  ]);
  expect(loadDaemonState().counterfactualReplayPending).toBe(true);
  expect(loadDaemonState().ticks).toHaveLength(1);
  mocks.replay.mockResolvedValue(undefined);
  vi.setSystemTime(clock + 1000);
  await tick(cfg, { dryRun: false, offTickMaintenance: true });
  expect(mocks.replay).toHaveBeenCalledTimes(2);
  expect(mocks.outcomes).toHaveBeenCalledTimes(1); expect(mocks.learning).toHaveBeenCalledTimes(1);
  expect(loadDaemonState().counterfactualReplayPending).toBe(false);
  // The scorecard-snapshot off-tick job launches on the first selfImprove
  // tick (ticks.length % 20 === 0) and is skipped on the second.
  await vi.waitFor(() => expect(mocks.scorecardSnapshot).toHaveBeenCalledTimes(1));
});

it('settles failing ancillary stages onto the tick ledger as a degraded phase', async () => {
  const cfg = makeCfg({ foundry: { counterfactual: true, outcomeWatcher: true, selfImprove: true, regressionSentinel: true } as AshlrConfig['foundry'] });
  mocks.outcomes.mockRejectedValue(new Error('outcome journal read exploded'));
  mocks.credit.mockImplementation(() => { throw new Error('credit ledger offline'); });
  mocks.regression.mockRejectedValue(new Error('sentinel store unreachable'));
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  try {
    const result = await tick(cfg, { dryRun: false, offTickMaintenance: true });
    const ancillary = result.phases?.find((row) => row.name === 'ancillary');
    expect(ancillary?.status).toBe('degraded');
    expect(ancillary?.error).toContain('outcome-watcher: outcome journal read exploded');
    expect(ancillary?.error).toContain('post-merge-credit: credit ledger offline');
    expect(ancillary?.error).toContain('regression-sentinel: sentinel store unreachable');
    expect(ancillary?.error).not.toContain('counterfactual-replay');
    expect(ancillary?.error).not.toContain('rejection-learning');
    // Stage isolation is preserved: the healthy stages still ran, the per-stage
    // warn lines still fire, and the tick itself settled normally.
    expect(mocks.replay).toHaveBeenCalledTimes(1);
    expect(mocks.learning).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('outcomeWatcher failed'))).toBe(true);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('sweepPostMergeCreditReleases failed'))).toBe(true);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('regressionSentinel failed'))).toBe(true);
    // The degraded phase lands on the persisted tick record — the surface
    // tick-health-backlog folds into recurring-failure items.
    const persisted = loadDaemonState().ticks.at(-1);
    expect(persisted?.phases?.find((row) => row.name === 'ancillary')?.status).toBe('degraded');
  } finally {
    warnSpy.mockRestore();
  }
});
