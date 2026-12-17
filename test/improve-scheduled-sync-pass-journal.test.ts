import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendBetScoreSyncPass,
  appendCiMetricsSyncPass,
  appendLoopReportSyncPass,
  appendScheduledSyncPassError,
  scheduledSyncPassJournalPath,
  SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/scheduled-sync-pass-journal.js';
import type { SyncBetScoring } from '../src/core/metrics/bets-score-sync.js';
import type { SyncLoopReport } from '../src/core/metrics/loop-sync.js';
import type { SyncCiMetricsResult } from '../src/core/ci-metrics.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-scheduled-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-scheduled-syncs.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function bets(over: Partial<SyncBetScoring> = {}): SyncBetScoring {
  return {
    intact: true, bets: 0, launched: 0, ignored: 0, decisions: 0,
    appended: 0, kept: 0, killed: 0, hold: 0, reason: 'no-launched-bets', ...over,
  };
}

function loopReport(over: Partial<SyncLoopReport> = {}): SyncLoopReport {
  return { intact: true, fresh: true, wrote: false, hintsAt: '2026-12-01T10:00:00.000Z', ...over };
}

function ciMetrics(over: Partial<SyncCiMetricsResult> = {}): SyncCiMetricsResult {
  return { intact: true, fresh: true, wrote: false, generatedAt: '2026-12-01T10:00:00.000Z', ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendBetScoreSyncPass', () => {
  it('journals a designed absence as an ok heartbeat row with tallies', async () => {
    appendBetScoreSyncPass(bets({ bets: 3, launched: 0 }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', sync: 'bets-score', state: 'ok',
      signals: [], intact: true,
    });
    expect(row!['detail']).toContain('bets=3');
    expect(row!['detail']).toContain('reason=no-launched-bets');
  });

  it('journals a completed scoring cycle as ok', async () => {
    appendBetScoreSyncPass(bets({
      reason: undefined, bets: 2, launched: 1, decisions: 1, appended: 1, hold: 1,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ sync: 'bets-score', state: 'ok', signals: [], intact: true });
    expect(row!['detail']).toContain('decisions=1');
    expect(row!['detail']).toContain('hold=1');
  });

  it('classifies a broken ledger fold as gate-unreadable without double-counting the gate reason', async () => {
    appendBetScoreSyncPass(bets({ intact: false, reason: 'ledger-unavailable' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['gate-unreadable'], intact: false });
    expect(row!['detail']).toContain('intact=false');
    expect(row!['detail']).toContain('reason=ledger-unavailable');
  });

  it('classifies score-failed as its own adverse signal', async () => {
    appendBetScoreSyncPass(bets({ reason: 'score-failed', launched: 2, decisions: 0 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['score-failed'], intact: true });
    expect(row!['detail']).toContain('reason=score-failed');
  });
});

describe('appendLoopReportSyncPass', () => {
  it('journals a fresh gate skip as an ok heartbeat row', async () => {
    appendLoopReportSyncPass(loopReport(), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ sync: 'loop-report', state: 'ok', signals: [], intact: true });
    expect(row!['detail']).toContain('fresh=true');
    expect(row!['detail']).toContain('hintsAt=2026-12-01T10:00:00.000Z');
  });

  it('journals a written report as ok', async () => {
    appendLoopReportSyncPass(loopReport({ fresh: false, wrote: true, at: '2026-12-01T11:00:00.000Z' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('wrote=true');
  });

  it('classifies the gate read failure and each refresh failure', async () => {
    appendLoopReportSyncPass(loopReport({ intact: false, fresh: false, wrote: false, hintsAt: null, reason: 'hints-unreadable' }), { journalPath });
    appendLoopReportSyncPass(loopReport({ fresh: false, wrote: false, reason: 'collect-failed' }), { journalPath });
    appendLoopReportSyncPass(loopReport({ fresh: false, wrote: false, reason: 'write-failed' }), { journalPath });
    const all = await rows();
    expect(all[0]).toMatchObject({ state: 'degraded', signals: ['gate-unreadable'], intact: false });
    expect(all[0]!['detail']).toContain('reason=hints-unreadable');
    expect(all[1]).toMatchObject({ state: 'degraded', signals: ['collect-failed'] });
    expect(all[2]).toMatchObject({ state: 'degraded', signals: ['write-failed'] });
  });
});

describe('appendCiMetricsSyncPass', () => {
  it('journals a fresh gate skip as an ok heartbeat row', async () => {
    appendCiMetricsSyncPass(ciMetrics(), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ sync: 'ci-metrics', state: 'ok', signals: [], intact: true });
    expect(row!['detail']).toContain('generatedAt=2026-12-01T10:00:00.000Z');
  });

  it('classifies the gate read failure and each refresh failure', async () => {
    appendCiMetricsSyncPass(ciMetrics({ intact: false, fresh: false, wrote: false, generatedAt: null, reason: 'metrics-unreadable' }), { journalPath });
    appendCiMetricsSyncPass(ciMetrics({ fresh: false, wrote: false, reason: 'compute-failed' }), { journalPath });
    appendCiMetricsSyncPass(ciMetrics({ fresh: false, wrote: false, reason: 'write-failed', repos: 4 }), { journalPath });
    const all = await rows();
    expect(all[0]).toMatchObject({ state: 'degraded', signals: ['gate-unreadable'], intact: false });
    expect(all[0]!['detail']).toContain('reason=metrics-unreadable');
    expect(all[1]).toMatchObject({ state: 'degraded', signals: ['compute-failed'] });
    expect(all[2]).toMatchObject({ state: 'degraded', signals: ['write-failed'] });
    expect(all[2]!['detail']).toContain('repos=4');
  });
});

describe('appendScheduledSyncPassError', () => {
  it('journals an error row with null intact and pass-error signal', async () => {
    appendScheduledSyncPassError('ci-metrics', 'ci sweep exploded: gh timeout', { journalPath, now: new Date('2026-12-03T00:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-03T00:00:00.000Z', sync: 'ci-metrics',
      state: 'error', signals: ['pass-error'], intact: null,
    });
    expect(row!['detail']).toContain('ci sweep exploded');
  });

  it('scrubs and caps the error detail', async () => {
    appendScheduledSyncPassError('bets-score', `boom ${'y'.repeat(600)}`, { journalPath });
    const [row] = await rows();
    expect((row!['detail'] as string).length).toBeLessThanOrEqual(400);
  });
});

describe('journal path and file handling [improve-scheduled-sync-pass-journal]', () => {
  it('resolves the default journal path under the runs dir metrics/', () => {
    expect(scheduledSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE));
    expect(SCHEDULED_SYNC_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-scheduled-syncs.jsonl'));
  });

  it('creates the metrics directory on first pass', async () => {
    appendBetScoreSyncPass(bets(), { journalPath });
    expect((await readFile(journalPath, 'utf8')).trim().length).toBeGreaterThan(0);
  });

  it('appends rows across syncs in order', async () => {
    appendBetScoreSyncPass(bets(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendLoopReportSyncPass(loopReport(), { journalPath, now: new Date('2026-12-01T11:00:00.000Z') });
    appendCiMetricsSyncPass(ciMetrics(), { journalPath, now: new Date('2026-12-01T12:00:00.000Z') });
    const all = await rows();
    expect(all.map((r) => r['sync'])).toEqual(['bets-score', 'loop-report', 'ci-metrics']);
  });
});
