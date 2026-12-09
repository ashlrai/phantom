import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendTelemetrySyncPass,
  appendTelemetrySyncPassError,
  telemetrySyncPassJournalPath,
  TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/telemetry-sync-pass-journal.js';
import type { TelemetryFeedSyncResult } from '../src/core/metrics/telemetry-feed.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-telemetry-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-telemetry-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<TelemetryFeedSyncResult> = {}): TelemetryFeedSyncResult {
  return {
    state: 'ok',
    jobsPath: '(injected)',
    markerPath: join(dir, 'home', 'metrics', 'telemetry-feed.jsonl'),
    jobsTruncated: false,
    jobsState: 'read',
    jobsFolded: 12,
    resolved: 8,
    emitted: { started: 3, usage: 3, ended: 3, merged: 2, reverted: 0 },
    deferred: 0,
    refused: 0,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendTelemetrySyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and the jobs read state', async () => {
    appendTelemetrySyncPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('jobs=12');
    expect(row!['detail']).toContain('resolved=8');
    expect(row!['detail']).toContain('usage=3');
    expect(row!['detail']).toContain('merged=2');
    expect(row!['detail']).toContain('src=jobs:read');
  });

  it('marks a truncated jobs tail in the detail without signalling it', async () => {
    appendTelemetrySyncPass(pass({ jobsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=jobs:read+T');
  });

  it('signals the jobs ledger missing state — dark evidence on an armed fleet', async () => {
    // The pass still reports 'ok' (the designed ledger-free early
    // return); the armed-fleet rule assigns the adverse signal.
    appendTelemetrySyncPass(pass({
      state: 'ok', jobsState: 'missing', jobsFolded: 0, resolved: 0,
      emitted: { started: 0, usage: 0, ended: 0, merged: 0, reverted: 0 },
      detail: 'jobs ledger absent',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-jobs-missing']);
    expect(row!['detail']).toContain('src=jobs:missing');
  });

  it('signals unreadable and not-file jobs reads but never injected or unreported', async () => {
    appendTelemetrySyncPass(pass({ state: 'error', jobsState: 'unreadable', detail: 'jobs ledger unreadable' }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['pass-error', 'src-jobs-unreadable']);

    await rm(journalPath);
    appendTelemetrySyncPass(pass({ jobsState: 'not-file' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-jobs-not-file']);

    // Test-injected text and pre-read exits carry no ledger verdict.
    await rm(journalPath);
    appendTelemetrySyncPass(pass({ jobsState: 'injected' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=jobs:injected');

    await rm(journalPath);
    appendTelemetrySyncPass(pass({ state: 'skipped', jobsState: 'unreported', detail: 'aborted' }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=jobs:unreported');
  });

  it('signals write-boundary refusals and deferred emissions independently', async () => {
    appendTelemetrySyncPass(pass({ refused: 4 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['refused-events'] });
    expect(row!['detail']).toContain('refused=4');

    await rm(journalPath);
    appendTelemetrySyncPass(pass({ deferred: 37 }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['deferred-events'] });
    expect(row!['detail']).toContain('deferred=37');

    await rm(journalPath);
    appendTelemetrySyncPass(pass({ refused: 2, deferred: 5, jobsState: 'missing' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-jobs-missing', 'refused-events', 'deferred-events']);
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendTelemetrySyncPass(pass({
      state: 'error',
      jobsState: 'read',
      detail: 'telemetry-feed marker journal exceeds read cap; refusing to risk duplicate emissions',
      jobsFolded: 0, resolved: 0,
      emitted: { started: 0, usage: 0, ended: 0, merged: 0, reverted: 0 },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('marker journal exceeds read cap');
    // The zeroed tallies are untrusted — they must not print as measured.
    expect(row!['detail']).not.toContain('jobs=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendTelemetrySyncPass(pass({
      state: 'error',
      detail: `saw ${token}`,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendTelemetrySyncPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendTelemetrySyncPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('telemetrySyncPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(telemetrySyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', TELEMETRY_SYNC_PASS_JOURNAL_RELATIVE));
  });
});
