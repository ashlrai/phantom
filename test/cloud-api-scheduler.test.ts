/**
 * 3.11 cloud lane, unit C2 — the background scheduler in cloud-api.ts.
 *
 * Fake timers and injected jobs: nothing here refreshes from GitHub or
 * launches a cloud session. The cloud core is module-mocked so importing
 * cloud-api.ts pulls in no real store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { OutsideOutcomeSyncResult } from '../src/core/fleet/outside-outcome-sync.js';

const core = vi.hoisted(() => ({ refreshCloudTasks: vi.fn(), runSelfImprove: vi.fn() }));

vi.mock('../src/core/cloud/service.js', () => ({
  cloudOverview: vi.fn(),
  launchCloudTask: vi.fn(),
  runSelfImprove: core.runSelfImprove,
}));
vi.mock('../src/core/cloud/store.js', () => ({
  listCloudTasks: () => [],
  readCloudTask: () => null,
  writeCloudTask: vi.fn(),
  updateCloudBudget: vi.fn(),
}));
vi.mock('../src/core/cloud/tracker.js', () => ({ refreshCloudTasks: core.refreshCloudTasks }));
vi.mock('../src/core/cloud/budget.js', () => ({ cloudBudgetView: vi.fn() }));
const discover = vi.hoisted(() => ({ autoDiscover: vi.fn(async () => ({ ran: true, added: 0, errors: [] as string[] })) }));
vi.mock('../src/core/improve/discover.js', () => discover);
const outcomes = vi.hoisted(() => ({
  syncCloudBacklogOutcomes: vi.fn(() => ({ intact: true, reasons: [] as string[], registered: 0, appended: 0 })),
}));
vi.mock('../src/core/improve/backlog-sync.js', () => ({ syncCloudBacklogOutcomes: outcomes.syncCloudBacklogOutcomes }));
const observations = vi.hoisted(() => ({
  syncCloudOutcomeObservations: vi.fn(() => ({
    intact: true, reasons: [] as string[], proposals: 0, matched: 0, appended: 0,
    merged: 0, reverted: 0, brokeMaster: 0, revertLedger: 'missing' as const,
    redMasterLedger: 'missing' as const, rekeyed: 0,
  })),
}));
vi.mock('../src/core/improve/observe-sync.js', () => ({ syncCloudOutcomeObservations: observations.syncCloudOutcomeObservations }));
const measurements = vi.hoisted(() => ({
  syncImproveMeasurements: vi.fn(async () => ({
    intact: true, reasons: [] as string[], measured: 0, appended: 0, looked: 0,
    skipped: { noCheckout: 0, closed: 0, current: 0, failed: 0 },
  })),
}));
vi.mock('../src/core/improve/measure-sync.js', () => ({ syncImproveMeasurements: measurements.syncImproveMeasurements }));
const betScoring = vi.hoisted(() => ({
  syncBetScoring: vi.fn(async () => ({
    intact: true, bets: 0, launched: 0, ignored: 0, decisions: 0, appended: 0, kept: 0, killed: 0, hold: 0,
    reason: 'no-launched-bets' as string,
  })),
}));
vi.mock('../src/core/metrics/bets-score-sync.js', () => ({ syncBetScoring: betScoring.syncBetScoring }));
const loopReport = vi.hoisted(() => ({
  syncLoopReport: vi.fn(async () => ({
    intact: true, fresh: true, wrote: false, hintsAt: '2026-11-24T12:00:00.000Z',
  })),
}));
vi.mock('../src/core/metrics/loop-sync.js', () => ({ syncLoopReport: loopReport.syncLoopReport }));
const ciMetricsSync = vi.hoisted(() => ({
  syncCiMetrics: vi.fn(async () => ({
    intact: true, fresh: true, wrote: false, generatedAt: '2026-11-24T12:00:00.000Z',
  })),
}));
vi.mock('../src/core/ci-metrics.js', () => ({ syncCiMetrics: ciMetricsSync.syncCiMetrics }));
const outsideOutcomes = vi.hoisted(() => ({
  syncOutsidePrOutcomes: vi.fn(async (): Promise<OutsideOutcomeSyncResult> => ({
    state: 'missing', journalPath: '/x', sourceState: 'missing',
    appended: 0, closuresAppended: 0, scanAppended: false, seen: 0, truncated: false,
  })),
}));
vi.mock('../src/core/fleet/outside-outcome-sync.js', () => ({ syncOutsidePrOutcomes: outsideOutcomes.syncOutsidePrOutcomes }));
const revertSync = vi.hoisted(() => ({
  syncRevertOutcomes: vi.fn(async () => ({
    state: 'ok' as const, reasons: [] as string[], gh: 'available' as const,
    repos: 0, scanned: 0, skipped: 0, failed: 0, overflow: 0,
    candidates: 0, records: 0, appended: 0, duplicates: 0, repoResults: [] as unknown[],
  })),
}));
vi.mock('../src/core/improve/revert-sync.js', () => ({ syncRevertOutcomes: revertSync.syncRevertOutcomes }));
const proposalPrSync = vi.hoisted(() => ({
  syncProposalPrStates: vi.fn(async () => ({
    intact: true as const, opened: 0, openedState: 'missing' as const,
    states: 'missing' as const, statesTruncated: false,
    pending: 0, candidates: 0, resolved: 0, appended: 0, unknown: 0,
  })),
}));
vi.mock('../src/core/improve/proposal-pr-sync.js', () => ({ syncProposalPrStates: proposalPrSync.syncProposalPrStates }));
const stop = vi.hoisted(() => ({ kill: false, paused: false }));
vi.mock('../src/core/sandbox/policy.js', () => ({ killSwitchOn: () => stop.kill }));
vi.mock('../src/core/comms/pause.js', () => ({ isPaused: () => stop.paused }));

const {
  CLOUD_BETS_EVERY_MS,
  CLOUD_CI_METRICS_EVERY_MS,
  CLOUD_IMPROVE_EVERY_MS,
  CLOUD_IMPROVE_FIRST_DELAY_MS,
  CLOUD_LOOP_EVERY_MS,
  CLOUD_MEASURE_EVERY_MS,
  CLOUD_REFRESH_EVERY_MS,
  cloudSchedulerRefusal,
  cloudSchedulerRunning,
  startCloudScheduler,
  stopCloudScheduler,
} = await import('../src/core/cloud/cloud-api.js');

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env['HOME'];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'c2-cloud-sched-'));
  process.env['HOME'] = home;
  core.refreshCloudTasks.mockReset();
  core.runSelfImprove.mockReset();
  outcomes.syncCloudBacklogOutcomes.mockReset();
  outcomes.syncCloudBacklogOutcomes.mockReturnValue({ intact: true, reasons: [], registered: 0, appended: 0 });
  observations.syncCloudOutcomeObservations.mockReset();
  observations.syncCloudOutcomeObservations.mockReturnValue({
    intact: true, reasons: [], proposals: 0, matched: 0, appended: 0,
    merged: 0, reverted: 0, brokeMaster: 0, revertLedger: 'missing',
    redMasterLedger: 'missing', rekeyed: 0,
  });
  measurements.syncImproveMeasurements.mockClear();
  betScoring.syncBetScoring.mockClear();
  loopReport.syncLoopReport.mockClear();
  ciMetricsSync.syncCiMetrics.mockClear();
  outsideOutcomes.syncOutsidePrOutcomes.mockReset();
  outsideOutcomes.syncOutsidePrOutcomes.mockResolvedValue({
    state: 'missing', journalPath: '/x', sourceState: 'missing',
    appended: 0, closuresAppended: 0, scanAppended: false, seen: 0, truncated: false,
  });
  revertSync.syncRevertOutcomes.mockClear();
  proposalPrSync.syncProposalPrStates.mockClear();
  vi.useFakeTimers();
});

afterEach(() => {
  stopCloudScheduler();
  vi.useRealTimers();
  process.env['HOME'] = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('cloudSchedulerRefusal', () => {
  it('refuses under a test runner', () => {
    expect(cloudSchedulerRefusal({ VITEST: 'true' })).toBe('test process');
    expect(cloudSchedulerRefusal({ NODE_ENV: 'test' })).toBe('test process');
  });

  it('refuses when ASHLR_CLOUD_AUTO=0', () => {
    expect(cloudSchedulerRefusal({ ASHLR_CLOUD_AUTO: '0' })).toBe('disabled by ASHLR_CLOUD_AUTO=0');
  });

  it('allows a normal server process', () => {
    expect(cloudSchedulerRefusal({})).toBeNull();
    expect(cloudSchedulerRefusal({ ASHLR_CLOUD_AUTO: '1' })).toBeNull();
  });

  it('did not start on module load in this test process', () => {
    expect(cloudSchedulerRunning()).toBe(false);
  });

  it('startCloudScheduler honours the refusal', () => {
    const refresh = vi.fn(async () => undefined);
    expect(startCloudScheduler({ ASHLR_CLOUD_AUTO: '0' }, { refresh, improve: refresh })).toBe(false);
    expect(startCloudScheduler({ VITEST: 'true' }, { refresh, improve: refresh })).toBe(false);
    expect(cloudSchedulerRunning()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('cadence', () => {
  it('refreshes every 10 min; self-improves 2 min after start, then hourly', async () => {
    const refresh = vi.fn(async () => undefined);
    const improve = vi.fn(async () => undefined);
    expect(startCloudScheduler({}, { refresh, improve, log: () => undefined })).toBe(true);
    expect(cloudSchedulerRunning()).toBe(true);
    // Idempotent: a second start adds no timers.
    const timers = vi.getTimerCount();
    expect(startCloudScheduler({}, { refresh, improve })).toBe(true);
    expect(vi.getTimerCount()).toBe(timers);

    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS - 1);
    expect(improve).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(improve).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS - CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(6); // at 60 min
    expect(improve).toHaveBeenCalledTimes(2); // 2 min, 60 min
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_EVERY_MS);
    expect(improve).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(12);
  });

  it('the default jobs are the tracker refresh and the auto self-improve path', async () => {
    core.refreshCloudTasks.mockResolvedValue({ checked: 0, updated: 0 });
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(discover.autoDiscover).toHaveBeenCalledTimes(1);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    expect(measurements.syncImproveMeasurements).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS);
    expect(core.refreshCloudTasks).toHaveBeenCalledTimes(1);
  });

  it('measures registered proposals on its own hourly job', async () => {
    const measure = vi.fn(async () => ({ measured: 1 }));
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined, measure, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(measure).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_MEASURE_EVERY_MS);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it('Stop holds the measurement job before any ledger read, like the launch', async () => {
    Object.assign(stop, { kill: true, paused: false });
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(measurements.syncImproveMeasurements).not.toHaveBeenCalled();
    Object.assign(stop, { kill: false, paused: false });
  });

  it('scores launched bets on its own hourly job', async () => {
    const bets = vi.fn(async () => ({ appended: 0 }));
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined, measure: async () => undefined, bets, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(bets).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_BETS_EVERY_MS);
    expect(bets).toHaveBeenCalledTimes(2);
  });

  it('the default bets job runs the scoring sync and Stop holds it', async () => {
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(betScoring.syncBetScoring).toHaveBeenCalledTimes(1);
    stopCloudScheduler();
    betScoring.syncBetScoring.mockClear();
    Object.assign(stop, { kill: true, paused: false });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(betScoring.syncBetScoring).not.toHaveBeenCalled();
    Object.assign(stop, { kill: false, paused: false });
  });

  it('refreshes the self-awareness loop report on its own hourly job', async () => {
    const loop = vi.fn(async () => ({ wrote: true }));
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined, measure: async () => undefined, bets: async () => undefined, loop, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(loop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_LOOP_EVERY_MS);
    expect(loop).toHaveBeenCalledTimes(2);
  });

  it('the default loop job runs the report sync and Stop holds it', async () => {
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(loopReport.syncLoopReport).toHaveBeenCalledTimes(1);
    stopCloudScheduler();
    loopReport.syncLoopReport.mockClear();
    Object.assign(stop, { kill: true, paused: false });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(loopReport.syncLoopReport).not.toHaveBeenCalled();
    Object.assign(stop, { kill: false, paused: false });
  });

  it('refreshes ci-metrics on its own hourly job', async () => {
    const ciMetrics = vi.fn(async () => ({ wrote: true }));
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined, measure: async () => undefined, bets: async () => undefined, loop: async () => undefined, ciMetrics, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(ciMetrics).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_CI_METRICS_EVERY_MS);
    expect(ciMetrics).toHaveBeenCalledTimes(2);
  });

  it('the default ci-metrics job runs the sync and Stop holds it', async () => {
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(ciMetricsSync.syncCiMetrics).toHaveBeenCalledTimes(1);
    stopCloudScheduler();
    ciMetricsSync.syncCiMetrics.mockClear();
    Object.assign(stop, { kill: true, paused: false });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(ciMetricsSync.syncCiMetrics).not.toHaveBeenCalled();
    Object.assign(stop, { kill: false, paused: false });
  });

  it('journals every scheduled-sync pass to the runs-dir pass journal', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-scheduled-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const bySync = new Map(rows.map((r) => [r['sync'], r]));
    expect([...bySync.keys()].sort()).toEqual(['bets-score', 'ci-metrics', 'loop-report', 'proposal-prs']);
    for (const row of bySync.values()) {
      expect(row['v']).toBe(1);
      expect(row['state']).toBe('ok');
      expect(row['signals']).toEqual([]);
      expect(row['intact']).toBe(true);
    }
  });

  it('journals degraded and thrown scheduled syncs without blocking the pass', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    betScoring.syncBetScoring.mockResolvedValueOnce({
      intact: false, bets: 1, launched: 1, ignored: 0, decisions: 0, appended: 0, kept: 0, killed: 0, hold: 0,
      reason: 'ledger-unavailable',
    });
    loopReport.syncLoopReport.mockRejectedValueOnce(new Error('loop boom'));
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(betScoring.syncBetScoring).toHaveBeenCalledTimes(1);
    expect(loopReport.syncLoopReport).toHaveBeenCalledTimes(1);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-scheduled-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const bets = rows.find((r) => r['sync'] === 'bets-score');
    expect(bets).toMatchObject({ state: 'degraded', signals: ['gate-unreadable'], intact: false });
    expect(String(bets!['detail'])).toContain('ledger-unavailable');
    const loop = rows.find((r) => r['sync'] === 'loop-report');
    expect(loop).toMatchObject({ state: 'error', signals: ['pass-error'], intact: null });
    expect(String(loop!['detail'])).toContain('loop boom');
    // The ci-metrics job still journals its own healthy pass.
    const ci = rows.find((r) => r['sync'] === 'ci-metrics');
    expect(ci).toMatchObject({ state: 'ok', signals: [] });
  });

  it('a failing scheduled sync still journals its pass-error row', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    ciMetricsSync.syncCiMetrics.mockRejectedValueOnce(new Error('ci sweep boom'));
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-scheduled-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const ci = rows.find((r) => r['sync'] === 'ci-metrics');
    expect(ci).toMatchObject({ state: 'error', signals: ['pass-error'], intact: null });
    expect(String(ci!['detail'])).toContain('ci sweep boom');
  });

  it('syncs backlog PRs into the outcome ledger before the launch pick', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outcomes.syncCloudBacklogOutcomes.mockReturnValue({ intact: true, reasons: [], registered: 2, appended: 4 });
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(outcomes.syncCloudBacklogOutcomes).toHaveBeenCalledTimes(1);
    expect(observations.syncCloudOutcomeObservations).toHaveBeenCalledTimes(1);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    // The outside-PR outcome journal runs before discovery so this same
    // tick's autoDiscover folds fresh revert evidence into the backlog.
    expect(outsideOutcomes.syncOutsidePrOutcomes).toHaveBeenCalledTimes(1);
    // The proposal-PR state sync runs beside the outcome syncs before
    // discovery so this same tick sees fresh lifecycle evidence.
    expect(proposalPrSync.syncProposalPrStates).toHaveBeenCalledTimes(1);
    // The revert-outcomes journal runs first so this same tick's
    // outside-PR sync and autoDiscover see fresh git-history reverts.
    expect(revertSync.syncRevertOutcomes).toHaveBeenCalledTimes(1);
    expect(revertSync.syncRevertOutcomes.mock.invocationCallOrder[0])
      .toBeLessThan(outsideOutcomes.syncOutsidePrOutcomes.mock.invocationCallOrder[0]);
    expect(outsideOutcomes.syncOutsidePrOutcomes.mock.invocationCallOrder[0])
      .toBeLessThan(proposalPrSync.syncProposalPrStates.mock.invocationCallOrder[0]);
    expect(proposalPrSync.syncProposalPrStates.mock.invocationCallOrder[0])
      .toBeLessThan(discover.autoDiscover.mock.invocationCallOrder[0]);
    expect(outcomes.syncCloudBacklogOutcomes.mock.invocationCallOrder[0])
      .toBeLessThan(core.runSelfImprove.mock.invocationCallOrder[0]);
    expect(observations.syncCloudOutcomeObservations.mock.invocationCallOrder[0])
      .toBeLessThan(core.runSelfImprove.mock.invocationCallOrder[0]);
    expect(log).toHaveBeenCalledWith('cloud improve: registered 2 backlog PR(s) into the outcome ledger');
  });

  it('journals every outcome-ledger sync pass to the runs-dir pass journal', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-outcome-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const bySync = new Map(rows.map((r) => [r['sync'], r]));
    expect([...bySync.keys()].sort()).toEqual(['measurement', 'observation', 'registration']);
    for (const row of bySync.values()) {
      expect(row['v']).toBe(1);
      expect(row['state']).toBe('ok');
      expect(row['signals']).toEqual([]);
    }
  });

  it('journals degraded and thrown outcome syncs without blocking the launch', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outcomes.syncCloudBacklogOutcomes.mockReturnValue({ intact: false, reasons: ['digest mismatch'], registered: 0, appended: 0 });
    observations.syncCloudOutcomeObservations.mockImplementation(() => { throw new Error('observe boom'); });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-outcome-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const registration = rows.find((r) => r['sync'] === 'registration');
    expect(registration).toMatchObject({ state: 'degraded', signals: ['ledger-unreadable'], intact: false });
    const observation = rows.find((r) => r['sync'] === 'observation');
    expect(observation).toMatchObject({ state: 'error', signals: ['pass-error'], intact: null, appended: null });
    expect(String(observation!['detail'])).toContain('observe boom');
    // The measurement job still journals its own healthy pass.
    const measurement = rows.find((r) => r['sync'] === 'measurement');
    expect(measurement).toMatchObject({ state: 'ok', signals: [] });
  });

  it('journals every outside-PR outcome sync pass to the runs-dir pass journal', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outsideOutcomes.syncOutsidePrOutcomes.mockResolvedValue({
      state: 'read', journalPath: '/x', sourceState: 'healthy',
      appended: 2, closuresAppended: 1, scanAppended: true, seen: 5, truncated: false,
    });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-outside-pr-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ v: 1, state: 'ok', signals: [] });
    expect(String(rows[0]!['detail'])).toContain('appended=2');
    expect(String(rows[0]!['detail'])).toContain('closures=1');
  });

  it('journals degraded outside-PR sync passes as signals', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    // An absent gh means the whole community evidence read is dark,
    // which the pass journal records as a recurring-worthy signal
    // rather than a dropped verdict.
    outsideOutcomes.syncOutsidePrOutcomes.mockResolvedValue({
      state: 'read', journalPath: '/x', sourceState: 'missing',
      appended: 0, closuresAppended: 0, scanAppended: false, seen: 4, truncated: false,
    });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-outside-pr-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'degraded', signals: ['gh-missing'] });
  });

  it('a thrown outside-PR sync still journals its pass-error row and never blocks the launch', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outsideOutcomes.syncOutsidePrOutcomes.mockRejectedValueOnce(new Error('outside boom'));
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    // The failed pass never stopped the launch: discovery and the
    // outcome syncs behind it still ran this tick.
    expect(discover.autoDiscover).toHaveBeenCalledTimes(1);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-outside-pr-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = rows.find((r) => r['state'] === 'error');
    expect(failed).toMatchObject({ signals: ['pass-error'] });
    expect(String(failed!['detail'])).toContain('outside boom');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('outside-PR outcome sync failed (outside boom)'));
  });

  it('a thrown proposal-PR state sync still journals its pass-error row and never blocks discovery', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    proposalPrSync.syncProposalPrStates.mockRejectedValueOnce(new Error('proposal states boom'));
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(discover.autoDiscover).toHaveBeenCalledTimes(1);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-scheduled-syncs.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = rows.find((r) => r['sync'] === 'proposal-prs');
    expect(failed).toMatchObject({ state: 'error', signals: ['pass-error'], intact: null });
    expect(String(failed!['detail'])).toContain('proposal states boom');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('proposal PR state sync failed (proposal states boom)'));
  });

  it('journals every launch pick to the runs-dir pass journal', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-launch-passes.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ v: 1, state: 'ok', signals: [], launched: 0, skipped: 0 });
  });

  it('journals designed refusals clean and adverse verdicts as signals', async () => {
    core.runSelfImprove.mockResolvedValue({
      launched: [],
      skipped: [
        { itemId: 'a', reason: 'Self-improvement is turned off.', failure: 'budget', satisfied: false },
        { itemId: 'b', reason: 'Already satisfied on the default branch.', failure: null, satisfied: true },
      ],
    });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-launch-passes.jsonl');
    const clean = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(clean[0]).toMatchObject({ state: 'ok', signals: [], launched: 0, skipped: 2 });
    expect(String(clean[0]!['detail'])).toContain('budget=1');
    expect(String(clean[0]!['detail'])).toContain('satisfied=1');

    stopCloudScheduler();
    core.runSelfImprove.mockResolvedValue({
      launched: [],
      skipped: [{ itemId: 'c', reason: "The Claude seat isn't set up on this computer.", failure: 'seat-unavailable', satisfied: false }],
    });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const all = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const adverse = all[all.length - 1]!;
    expect(adverse).toMatchObject({ state: 'degraded', signals: ['skip:seat-unavailable'], skipped: 1 });
  });

  it('a thrown launch pick still journals its pass-error row and the tick logs the failure', async () => {
    core.runSelfImprove.mockRejectedValue(new Error('pick boom'));
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-launch-passes.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const pick = rows.find((r) => r['state'] === 'error');
    expect(pick).toMatchObject({ signals: ['pass-error'], launched: null, skipped: null });
    expect(String(pick!['detail'])).toContain('pick boom');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cloud improve failed (pick boom)'));
  });

  it('logs the discovery pass error count the pass journal records', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    discover.autoDiscover.mockResolvedValueOnce({ ran: true, added: 0, errors: ['fleetLearningBacklogItems: boom', 'issues: gh 502'] });
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(log).toHaveBeenCalledWith('cloud improve: discovery pass recorded 2 error(s)');
    // A clean pass logs nothing about discovery.
    log.mockClear();
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_EVERY_MS);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('discovery pass recorded'));
  });

  it('a thrown discovery pass journals its failure and never blocks the launch', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outcomes.syncCloudBacklogOutcomes.mockReturnValue({ intact: true, reasons: [], registered: 1, appended: 2 });
    discover.autoDiscover.mockRejectedValueOnce(new Error('discover boom'));
    // The pass-failure path's first dynamic import of the real journal
    // module loads it through vite-node — real fs I/O that fake-timer
    // advancement never awaits — so warm the module cache before the tick.
    await import('../src/core/improve/discovery-pass-journal.js');
    const log = vi.fn();
    startCloudScheduler({}, { log });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    // Discovery failing never stops the launch: the outcome syncs and the
    // launch pick behind it still ran this tick.
    expect(outcomes.syncCloudBacklogOutcomes).toHaveBeenCalledTimes(1);
    expect(observations.syncCloudOutcomeObservations).toHaveBeenCalledTimes(1);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    // The failed pass journaled under the 'autoDiscover' source the
    // pass-level catch uses — added stays null, never zeroed.
    const journalPath = path.join(home, '.ashlr-runs', 'metrics', 'improve-discovery.jsonl');
    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = rows.find((r) =>
      Array.isArray(r['errors']) && (r['errors'] as string[]).some((e) => e.startsWith('autoDiscover:')));
    expect(failed).toMatchObject({ v: 1, added: null });
    expect((failed!['errors'] as string[])[0]).toContain('discover boom');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('discovery pass failed (discover boom)'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('cloud improve failed'));
  });

  it('a failing outcome sync never blocks the launch, and Stop holds it too', async () => {
    core.runSelfImprove.mockResolvedValue({ launched: [], skipped: [] });
    outcomes.syncCloudBacklogOutcomes.mockImplementation(() => { throw new Error('boom'); });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(core.runSelfImprove).toHaveBeenCalledWith({ count: 1, auto: true });
    stopCloudScheduler();
    outcomes.syncCloudBacklogOutcomes.mockClear();
    core.runSelfImprove.mockClear();
    Object.assign(stop, { kill: true, paused: false });
    startCloudScheduler({}, { log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
    expect(outcomes.syncCloudBacklogOutcomes).not.toHaveBeenCalled();
    expect(core.runSelfImprove).not.toHaveBeenCalled();
    Object.assign(stop, { kill: false, paused: false });
  });

  it('Stop and Pause hold the unattended job before any GitHub read or launch', async () => {
    for (const held of [{ kill: true, paused: false }, { kill: false, paused: true }]) {
      Object.assign(stop, held);
      discover.autoDiscover.mockClear();
      core.runSelfImprove.mockClear();
      const log = vi.fn();
      startCloudScheduler({}, { refresh: async () => undefined, log });
      await vi.advanceTimersByTimeAsync(CLOUD_IMPROVE_FIRST_DELAY_MS);
      expect(discover.autoDiscover).not.toHaveBeenCalled();
      expect(core.runSelfImprove).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/cloud improve skipped: (the autonomy kill switch is on|Phantom is paused)/));
      stopCloudScheduler();
    }
    Object.assign(stop, { kill: false, paused: false });
  });

  it('stop clears every timer', () => {
    startCloudScheduler({}, { refresh: async () => undefined, improve: async () => undefined });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    stopCloudScheduler();
    expect(vi.getTimerCount()).toBe(0);
    expect(cloudSchedulerRunning()).toBe(false);
  });
});

describe('overlap guard', () => {
  it('skips a tick while the previous run of the same job is still going', async () => {
    let release!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    startCloudScheduler({}, { refresh, improve: async () => undefined, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a synchronous throw still releases the guard', async () => {
    const refresh = vi.fn(() => { throw new Error('boom'); });
    startCloudScheduler({}, { refresh, improve: async () => undefined, log: () => undefined });
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('failure logging', () => {
  it('logs once per distinct error, again when it changes, and again after a recovery', async () => {
    const log = vi.fn();
    const errors = ['gh: not logged in', 'gh: not logged in', 'network down', null, 'network down'];
    let i = 0;
    const refresh = vi.fn(async () => {
      const e = errors[i++];
      if (e) throw new Error(e);
    });
    startCloudScheduler({}, { refresh, improve: async () => undefined, log });
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(5);
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'cloud refresh failed (gh: not logged in); retrying on the next tick',
      'cloud refresh failed (network down); retrying on the next tick',
      'cloud refresh failed (network down); retrying on the next tick',
    ]);
  });

  it('tracks each job separately and scrubs secrets from the line', async () => {
    const log = vi.fn();
    const refresh = async (): Promise<void> => { throw new Error('boom'); };
    const improve = async (): Promise<void> => { throw new Error('push to https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com failed'); };
    startCloudScheduler({}, { refresh, improve, log });
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.startsWith('cloud refresh failed (boom)'))).toBe(true);
    const improveLine = lines.find((l) => l.startsWith('cloud improve failed'));
    expect(improveLine).toBeDefined();
    expect(improveLine).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('a logger that throws never breaks the scheduler', async () => {
    const refresh = vi.fn(async () => { throw new Error('x'); });
    startCloudScheduler({}, { refresh, improve: async () => undefined, log: () => { throw new Error('log down'); } });
    await vi.advanceTimersByTimeAsync(CLOUD_REFRESH_EVERY_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
