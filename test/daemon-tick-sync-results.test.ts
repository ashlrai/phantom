import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AshlrConfig, DaemonTick } from '../src/core/types.js';
import { makeFixture, makeCfg, type H1Fixture } from './helpers/h1-fixture.js';

const healthyReflection = () => ({
  report: {}, reportPath: '/learn/reports/1.json',
  playbooks: { playbooks: [], persisted: [], local: true, didPersist: true },
  tuning: { suggestions: 0, hypothesesAccepted: [] as string[] },
});
const mocks = vi.hoisted(() => ({
  heal: vi.fn(), ancillary: vi.fn(), reflection: vi.fn(), backlog: vi.fn(), dispatch: vi.fn(), merge: vi.fn(),
  scorecard: vi.fn((): { wrote: boolean; state: string; failedWindows?: string[] } => ({ wrote: false, state: 'fresh' })),
  proposeSync: vi.fn(async (): Promise<{ state: string; error?: string; jobs: number; failed: number; merged: number; clusters: number; proposed: number; recorded: number; refused: number }> => ({ state: 'ok', jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0 })),
  prRatingSync: vi.fn(async () => ({ state: 'ok', scanned: 0, rated: 0, skipped: 0, written: 0 })),
  rewardSync: vi.fn(async () => ({ state: 'read' })),
  telemetrySync: vi.fn(async (): Promise<{ state: string; detail?: string }> => ({ state: 'ok' })),
  toolSync: vi.fn(async () => ({ state: 'read' })),
  emptyTagSync: vi.fn(async () => ({ state: 'read' })),
  swapoutSync: vi.fn(async () => ({ state: 'ok', memstatState: 'healthy' })),
  visitSync: vi.fn(async () => ({ state: 'read', journalState: 'read', queueState: 'read', mergeEventsState: 'read' })),
  ciBoundarySync: vi.fn(async () => ({ state: 'ok' })),
  weightReplaySync: vi.fn(async () => ({ state: 'ok', ledgerState: 'read' })),
  promptEvalSync: vi.fn(async () => ({ state: 'ok' })),
  judgePlaybookSync: vi.fn(async () => ({ state: 'read' })),
  experimentStamp: vi.fn(async () => ({ journalState: 'read', queueState: 'read', jobsState: 'read' })),
  routeShadowSync: vi.fn(async () => ({ state: 'read' })),
  retroSweepSync: vi.fn(async () => ({ state: 'swept' })),
  evalPrsExport: vi.fn(async (): Promise<{ state: string; detail?: string }> => ({ state: 'written' })),
  ciRerun: vi.fn(async (): Promise<{ lastRunAt: string; status: string; repos: Record<string, { passError?: string }> }> => ({ lastRunAt: '2026-01-01T00:00:00.000Z', status: 'ok', repos: {} })),
  modelRaceSync: vi.fn(async (): Promise<{ raced: boolean; reason: string }> => ({ raced: false, reason: 'no-candidates' })),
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
vi.mock('../src/core/fleet/swapout-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/swapout-sync.js')>()), syncSwapoutSamples: mocks.swapoutSync }));
vi.mock('../src/core/queue/visit-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/queue/visit-sync.js')>()), syncQueueVisits: mocks.visitSync }));
vi.mock('../src/core/fleet/ci-boundary-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/ci-boundary-sync.js')>()), syncCiBoundaries: mocks.ciBoundarySync }));
vi.mock('../src/core/router/weight-replay-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/router/weight-replay-sync.js')>()), syncWeightReplay: mocks.weightReplaySync }));
vi.mock('../src/core/eval/prompt-eval-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/eval/prompt-eval-sync.js')>()), syncPromptArmEval: mocks.promptEvalSync }));
vi.mock('../src/core/fleet/judge-playbook-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/judge-playbook-sync.js')>()), syncJudgePlaybookLessons: mocks.judgePlaybookSync }));
vi.mock('../src/core/improve/experiment-stamp.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/improve/experiment-stamp.js')>()), syncExperimentStamps: mocks.experimentStamp }));
vi.mock('../src/core/router/shadow-request-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/router/shadow-request-sync.js')>()), syncRouteShadowEvaluations: mocks.routeShadowSync }));
vi.mock('../src/core/learn/retro/sweep-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/learn/retro/sweep-sync.js')>()), runRetroSweepSync: mocks.retroSweepSync }));
vi.mock('../src/core/fleet/eval-prs-export.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/eval-prs-export.js')>()), exportEvalPrs: mocks.evalPrsExport }));
vi.mock('../src/core/fleet/ci-rerun.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/ci-rerun.js')>()), runCiRerunMaintenance: mocks.ciRerun }));
vi.mock('../src/core/fleet/model-race-sync.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/core/fleet/model-race-sync.js')>()), syncModelRaceSample: mocks.modelRaceSync }));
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
  mocks.reflection.mockResolvedValue(healthyReflection());
  mocks.rewardSync.mockResolvedValue({ state: 'read' });
  mocks.telemetrySync.mockResolvedValue({ state: 'ok' });
  mocks.toolSync.mockResolvedValue({ state: 'read' });
  mocks.emptyTagSync.mockResolvedValue({ state: 'read' });
  mocks.proposeSync.mockResolvedValue({ state: 'ok', jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0 });
  mocks.swapoutSync.mockResolvedValue({ state: 'ok', memstatState: 'healthy' });
  mocks.visitSync.mockResolvedValue({ state: 'read', journalState: 'read', queueState: 'read', mergeEventsState: 'read' });
  mocks.ciBoundarySync.mockResolvedValue({ state: 'ok' });
  mocks.weightReplaySync.mockResolvedValue({ state: 'ok', ledgerState: 'read' });
  mocks.promptEvalSync.mockResolvedValue({ state: 'ok' });
  mocks.judgePlaybookSync.mockResolvedValue({ state: 'read' });
  mocks.experimentStamp.mockResolvedValue({ journalState: 'read', queueState: 'read', jobsState: 'read' });
  mocks.routeShadowSync.mockResolvedValue({ state: 'read' });
  mocks.retroSweepSync.mockResolvedValue({ state: 'swept' });
  mocks.evalPrsExport.mockResolvedValue({ state: 'written' });
  mocks.ciRerun.mockResolvedValue({ lastRunAt: '2026-01-01T00:00:00.000Z', status: 'ok', repos: {} });
  mocks.modelRaceSync.mockResolvedValue({ raced: false, reason: 'no-candidates' });
  mocks.scorecard.mockReturnValue({ wrote: false, state: 'fresh' });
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
  mocks.scorecard.mockReturnValue({ wrote: true, state: 'wrote' });
  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');
  expect(await settled('reward-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('telemetry-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('model-cap-sync')).toMatchObject({ lastStatus: 'skipped' });
  expect(await settled('swapout-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('visit-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('ci-boundary-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('weight-replay-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('prompt-eval-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('experiment-stamp')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('route-shadow-eval-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('retro-sweep-sync')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('eval-prs-export')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('learn-propose')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('reflection')).toMatchObject({ lastStatus: 'ok' });
  expect(await settled('scorecard-snapshot')).toMatchObject({ lastStatus: 'ok' });
}, 20_000);

it('records degraded when the remaining syncs report failure states', async () => {
  clearCadence();
  mocks.swapoutSync.mockResolvedValue({ state: 'no-sample', memstatState: 'degraded' });
  mocks.visitSync.mockResolvedValue({ state: 'read', journalState: 'unreadable', queueState: 'read', mergeEventsState: 'read' });
  mocks.ciBoundarySync.mockResolvedValue({ state: 'ledger-blocked' });
  mocks.proposeSync.mockResolvedValue({ state: 'error', error: 'proposal fold failed', jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0 });
  mocks.weightReplaySync.mockResolvedValue({ state: 'unavailable', ledgerState: 'unreadable' });
  mocks.promptEvalSync.mockResolvedValue({ state: 'error' });
  mocks.routeShadowSync.mockResolvedValue({ state: 'deferred' });
  mocks.retroSweepSync.mockResolvedValue({ state: 'error' });
  mocks.experimentStamp.mockResolvedValue({ journalState: 'corrupt', queueState: 'not-read', jobsState: 'not-read' });
  mocks.evalPrsExport.mockResolvedValue({ state: 'degraded', detail: 'one or more repo reads failed' });
  mocks.scorecard.mockReturnValue({ wrote: false, state: 'append-failed', failedWindows: ['30d'] });

  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');

  // A degraded memstat behind 'no-sample' is a broken evidence producer.
  expect(await settled('swapout-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'swapout-sync: memstat degraded or unparseable' });
  // A 'read' jobs ledger with an unreadable dedup journal refuses the append.
  expect(await settled('visit-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'visit-sync: journal=unreadable queue=read merge-events=read' });
  expect(await settled('ci-boundary-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'ci-boundary-sync: ledger-blocked' });
  expect(await settled('learn-propose')).toMatchObject({ lastStatus: 'degraded', lastError: 'proposal fold failed' });
  // 'unavailable' only skips on a genuinely absent ledger; unreadable degrades.
  expect(await settled('weight-replay-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'weight-replay-sync: jobs ledger unreadable' });
  expect(await settled('prompt-eval-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'prompt-eval-sync: error' });
  expect(await settled('route-shadow-eval-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'route-shadow-eval-sync: deferred' });
  expect(await settled('retro-sweep-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'retro-sweep-sync: error' });
  expect(await settled('experiment-stamp')).toMatchObject({ lastStatus: 'degraded', lastError: 'experiment-stamp: journal=corrupt queue=not-read jobs=not-read' });
  // 'degraded'/'error' export reports are failures, not designed absences.
  expect(await settled('eval-prs-export')).toMatchObject({ lastStatus: 'degraded', lastError: 'one or more repo reads failed' });
  // A due snapshot whose append was refused degrades, naming the window.
  expect(await settled('scorecard-snapshot')).toMatchObject({ lastStatus: 'degraded', lastError: 'scorecard-snapshot: append-failed (30d)' });
}, 20_000);

it('records skipped when the remaining syncs report designed absences', async () => {
  clearCadence();
  mocks.swapoutSync.mockResolvedValue({ state: 'no-sample', memstatState: 'missing' });
  mocks.visitSync.mockResolvedValue({ state: 'missing', journalState: 'not-read', queueState: 'not-read', mergeEventsState: 'not-read' });
  mocks.weightReplaySync.mockResolvedValue({ state: 'unavailable', ledgerState: 'missing' });
  mocks.promptEvalSync.mockResolvedValue({ state: 'empty' });
  mocks.routeShadowSync.mockResolvedValue({ state: 'missing' });
  mocks.retroSweepSync.mockResolvedValue({ state: 'fresh' });
  mocks.experimentStamp.mockResolvedValue({ journalState: 'missing', queueState: 'not-read', jobsState: 'not-read' });
  mocks.evalPrsExport.mockResolvedValue({ state: 'missing', detail: 'gh not available' });

  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');

  expect(await settled('swapout-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'swapout-sync: no-sample (memstat missing)' });
  expect(await settled('visit-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'visit-sync: missing' });
  expect(await settled('weight-replay-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'weight-replay-sync: jobs ledger missing' });
  expect(await settled('prompt-eval-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'prompt-eval-sync: empty' });
  expect(await settled('route-shadow-eval-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'route-shadow-eval-sync: missing' });
  expect(await settled('retro-sweep-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'retro-sweep-sync: fresh' });
  expect(await settled('experiment-stamp')).toMatchObject({ lastStatus: 'skipped', lastError: 'experiment-stamp: journal missing' });
  expect(await settled('eval-prs-export')).toMatchObject({ lastStatus: 'skipped', lastError: 'gh not available' });
  // 'fresh' (both windows inside the 24h interval) is a designed absence.
  expect(await settled('scorecard-snapshot')).toMatchObject({ lastStatus: 'skipped', lastError: 'scorecard-snapshot: fresh' });
}, 20_000);

it('settles reflection degraded on the stage failures the cycle swallows', async () => {
  clearCadence();
  // runReflectionCycle never throws: a refused snapshot write, a playbook
  // pass that never completed, a short genome append count and a thrown
  // tuning derivation all ride the result — the job must not record ok.
  mocks.reflection.mockResolvedValue({
    report: {}, reportPath: null,
    playbooks: { playbooks: [{}, {}], persisted: [{}], local: true, didPersist: true },
  });

  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');

  expect(await settled('reflection')).toMatchObject({
    lastStatus: 'degraded',
    lastError: 'reflection: report snapshot not persisted; playbook persist 1/2; tuning derivation failed',
  });
}, 20_000);

it('settles reflection degraded when the playbook pass never completes', async () => {
  clearCadence();
  // didPersist:false under persist:true means distillAndPersist threw — the
  // cycle substitutes its empty default, which the count check cannot see.
  mocks.reflection.mockResolvedValue({
    report: {}, reportPath: '/learn/reports/1.json',
    playbooks: { playbooks: [], persisted: [], local: true, didPersist: false },
    tuning: { suggestions: 0, hypothesesAccepted: [] },
  });

  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');

  expect(await settled('reflection')).toMatchObject({
    lastStatus: 'degraded',
    lastError: 'reflection: playbook distillation failed',
  });
}, 20_000);

const tickAcePlaybook = async (): Promise<DaemonTick> => {
  const aceCfg = makeCfg({ foundry: { counterfactual: false, outcomeWatcher: false, selfImprove: true, acePlaybook: true } as AshlrConfig['foundry'] });
  const result = await tick(aceCfg, { dryRun: false, offTickMaintenance: true });
  return { ...result, phases: tickPhasesSnapshot() };
};

it('settles judge-playbook-sync designed absences and failures under acePlaybook', async () => {
  clearCadence();
  mocks.judgePlaybookSync.mockResolvedValue({ state: 'disabled' });
  const first = await tickAcePlaybook();
  expect(first.reason).toBe('ok');
  expect(await settled('judge-playbook-sync')).toMatchObject({ lastStatus: 'skipped', lastError: 'judge-playbook-sync: disabled' });

  resetOffTickJobsForTests();
  clearCadence();
  mocks.judgePlaybookSync.mockResolvedValue({ state: 'degraded' });
  const second = await tickAcePlaybook();
  expect(second.reason).toBe('ok');
  expect(await settled('judge-playbook-sync')).toMatchObject({ lastStatus: 'degraded', lastError: 'judge-playbook-sync: degraded' });
}, 20_000);

const tickCiRerun = async (): Promise<DaemonTick> => {
  const ciCfg = makeCfg({
    foundry: { counterfactual: false, outcomeWatcher: false, selfImprove: true } as AshlrConfig['foundry'],
    ciRerun: { enabled: true, repos: ['org/repo', 'org/other'], intervalMinutes: 1 },
  });
  const result = await tick(ciCfg, { dryRun: false, offTickMaintenance: true });
  return { ...result, phases: tickPhasesSnapshot() };
};

it('settles ci-rerun degraded when a repo pass reports passError', async () => {
  clearCadence();
  // report.errors stays context — only passError, set when the repo's whole
  // pass threw, degrades the run. A clean sibling repo does not mask it.
  mocks.ciRerun.mockResolvedValue({
    lastRunAt: '2026-01-01T00:00:00.000Z', status: 'ok',
    repos: {
      'org/repo': { passError: 'analysis unavailable' },
      'org/other': {},
    },
  });
  const result = await tickCiRerun();
  expect(result.reason).toBe('ok');
  expect(await settled('ci-rerun')).toMatchObject({
    lastStatus: 'degraded',
    lastError: 'ci-rerun: org/repo: analysis unavailable',
  });
}, 20_000);

it('keeps a clean ci-rerun pass settling ok', async () => {
  clearCadence();
  mocks.ciRerun.mockResolvedValue({
    lastRunAt: '2026-01-01T00:00:00.000Z', status: 'ok',
    repos: { 'org/repo': {}, 'org/other': {} },
  });
  const result = await tickCiRerun();
  expect(result.reason).toBe('ok');
  expect(await settled('ci-rerun')).toMatchObject({ lastStatus: 'ok' });
}, 20_000);

const tickModelRace = async (): Promise<DaemonTick> => {
  const raceCfg = makeCfg({
    foundry: {
      counterfactual: false, outcomeWatcher: false, selfImprove: true,
      modelRacing: { enabled: true },
    } as AshlrConfig['foundry'],
  });
  const result = await tick(raceCfg, { dryRun: false, offTickMaintenance: true });
  return { ...result, phases: tickPhasesSnapshot() };
};

it('settles model-race ok on a raced pass and skipped on designed absences', async () => {
  clearCadence();
  // syncModelRaceSample never throws — every outcome rides `reason`. A raced
  // pass is real work; a gate that decided not to spend is a designed
  // absence, recorded skipped with the reason.
  mocks.modelRaceSync.mockResolvedValue({ raced: true, reason: 'raced' });
  const first = await tickModelRace();
  expect(first.reason).toBe('ok');
  expect(await settled('model-race')).toMatchObject({ lastStatus: 'ok' });

  resetOffTickJobsForTests();
  clearCadence();
  mocks.modelRaceSync.mockResolvedValue({ raced: false, reason: 'daily-cap' });
  const second = await tickModelRace();
  expect(second.reason).toBe('ok');
  expect(await settled('model-race')).toMatchObject({ lastStatus: 'skipped', lastError: 'model-race: daily-cap' });

  resetOffTickJobsForTests();
  clearCadence();
  mocks.modelRaceSync.mockResolvedValue({ raced: false, reason: 'engine-unavailable:claude' });
  const third = await tickModelRace();
  expect(third.reason).toBe('ok');
  expect(await settled('model-race')).toMatchObject({ lastStatus: 'skipped', lastError: 'model-race: engine-unavailable:claude' });
}, 30_000);

it('settles model-race degraded when the journal or the race runner fails', async () => {
  clearCadence();
  // 'journal-incomplete' means the bounded racing-journal read could not
  // prove the dedup window or daily cap — the sampler refuses to race, and
  // the phase must not record ok while the evidence store is wedged.
  mocks.modelRaceSync.mockResolvedValue({ raced: false, reason: 'journal-incomplete' });
  const first = await tickModelRace();
  expect(first.reason).toBe('ok');
  expect(await settled('model-race')).toMatchObject({ lastStatus: 'degraded', lastError: 'model-race: journal-incomplete' });

  resetOffTickJobsForTests();
  clearCadence();
  // 'race-error' is the sync's catch-all for a throwing stage — degraded,
  // never a designed absence.
  mocks.modelRaceSync.mockResolvedValue({ raced: false, reason: 'race-error' });
  const second = await tickModelRace();
  expect(second.reason).toBe('ok');
  expect(await settled('model-race')).toMatchObject({ lastStatus: 'degraded', lastError: 'model-race: race-error' });
}, 30_000);

it('settles auto-merge degraded when the merge pass throws', async () => {
  clearCadence();
  // runAutoMergePass's "never throws" contract does not cover its unguarded
  // standing-merge-pass import — a rejection must degrade the phase, not
  // record ok behind the wrapper's warn line. The tick still dispatches.
  mocks.merge.mockRejectedValue(new Error('standing-merge-pass import failed'));
  const result = await tickWithLedger();
  expect(result.reason).toBe('ok');
  expect(result.phases).toContainEqual(expect.objectContaining({
    name: 'auto-merge', status: 'degraded', error: 'standing-merge-pass import failed',
  }));
}, 20_000);

it('settles backlog-refresh degraded when the backlog scan throws', async () => {
  clearCadence();
  // buildBacklog never throws by contract, but the refresh also wraps outcome
  // reconciliation and prompt materialization — a rejection must degrade the
  // phase instead of hiding behind warn + an empty item list.
  mocks.backlog.mockRejectedValue(new Error('backlog scan exploded'));
  const result = await tickWithLedger();
  const refreshes = result.phases?.filter((phase) => phase.name === 'backlog-refresh') ?? [];
  expect(refreshes.length).toBeGreaterThan(0);
  for (const phase of refreshes) {
    expect(phase).toMatchObject({ status: 'degraded', error: 'backlog scan exploded' });
  }
}, 20_000);

it('settles self-heal degraded when the heal cycle throws', async () => {
  clearCadence();
  // An empty first scan routes the tick through producer maintenance before
  // selection; a throwing cycle must degrade 'self-heal' on the phase ledger.
  mocks.backlog.mockImplementation(async () => ({
    generatedAt: new Date().toISOString(), repos: [], items: [],
  }));
  mocks.heal.mockRejectedValue(new Error('heal cycle exploded'));
  const result = await tickWithLedger();
  expect(result.phases).toContainEqual(expect.objectContaining({
    name: 'self-heal', status: 'degraded', error: 'heal cycle exploded',
  }));
}, 20_000);
