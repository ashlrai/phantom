import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QueueVisitSyncResult } from '../src/core/queue/visit-sync.js';
import {
  appendVisitSyncPass,
  appendVisitSyncPassError,
  visitSyncPassJournalPath,
  VISIT_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/visit-sync-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-visit-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-visit-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<QueueVisitSyncResult> = {}): QueueVisitSyncResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    queuePath: '/runs/queue/router-queue.md',
    journalPath: '/ashlr/queue/visits.jsonl',
    truncated: false,
    queueState: 'read',
    journalState: 'read',
    rows: 1200,
    ignored: 1180,
    invalid: 0,
    derived: 14,
    appended: 3,
    unchanged: 11,
    regression: 0,
    mergeEventsState: 'read',
    mergeEventsTruncated: false,
    journalCompacted: false,
    journalDropped: 0,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendVisitSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendVisitSyncPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=read');
    expect(row!['detail']).toContain('rows=1200');
    expect(row!['detail']).toContain('appended=3');
    expect(row!['detail']).toContain('src=jobs:read');
    expect(row!['detail']).toContain('queue:read');
    expect(row!['detail']).toContain('journal:read');
    expect(row!['detail']).toContain('mergeEvents:read');
  });

  it('marks truncated tails in the detail without signalling them', async () => {
    appendVisitSyncPass(pass({ truncated: true, mergeEventsTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:read+T');
    expect(row!['detail']).toContain('mergeEvents:read+T');
  });

  it('signals every non-readable jobs-ledger state — the pass state field carries it', async () => {
    for (const state of ['missing', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendVisitSyncPass(pass({
        state,
        queueState: 'not-read', journalState: 'not-read',
        mergeEventsState: 'not-read',
        rows: 0, ignored: 0, invalid: 0, derived: 0,
        appended: 0, unchanged: 0, regression: 0,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-jobs-${state}`]);
      expect(row!['detail']).toContain(`jobs:${state}`);
    }
  });

  it('signals degraded live-queue reads but not a missing or unreached one', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendVisitSyncPass(pass({ queueState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-queue-${state}`]);
    }
    // 'missing' is a designed absence — no READY rows to fold.
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({ queueState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('queue:missing');
    // 'not-read' means the pass never reached the read — no signal.
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({ queueState: 'not-read' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual([]);
  });

  it('signals an unreadable visit-journal dedup read — the pass drops its whole append while reporting read', async () => {
    appendVisitSyncPass(pass({
      journalState: 'unreadable',
      derived: 14, appended: 0, unchanged: 0, regression: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-journal-unreadable'] });
    expect(row!['detail']).toContain('journal:unreadable');
    expect(row!['detail']).toContain('state=read');

    // 'not-read' means the pass never reached the dedup read — no signal.
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({ journalState: 'not-read' }), { journalPath });
    const [row2] = await rows();
    expect(row2!['signals']).toEqual([]);
  });

  it('signals degraded merge-events reads but not a missing or unreached one', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendVisitSyncPass(pass({ mergeEventsState: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-mergeevents-${state}`]);
    }
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({ mergeEventsState: 'missing' }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('mergeEvents:missing');
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({ mergeEventsState: 'not-read' }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual([]);
  });

  it('signals invalid derived visits only on a completed read pass', async () => {
    appendVisitSyncPass(pass({ invalid: 2 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['invalid-rows'] });
    expect(row!['detail']).toContain('invalid=2');

    // On a failed ledger read the zeroed tallies are untrusted — the
    // source signal alone classifies the pass.
    await rm(journalPath, { force: true });
    appendVisitSyncPass(pass({
      state: 'unreadable', queueState: 'not-read', journalState: 'not-read',
      mergeEventsState: 'not-read', rows: 0, ignored: 0, invalid: 0, derived: 0,
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-jobs-unreadable']);
  });

  it('keeps the ignored tally detail-only — nonzero on every healthy pass', async () => {
    appendVisitSyncPass(pass({ ignored: 1180 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('ignored=1180');
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendVisitSyncPass(pass({
      state: 'error',
      error: 'appendQueueVisits blew up: EACCES',
      queueState: 'not-read', journalState: 'not-read',
      mergeEventsState: 'not-read',
      rows: 0, ignored: 0, invalid: 0, derived: 0,
      appended: 0, unchanged: 0, regression: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('appendQueueVisits blew up');
    expect(row!['detail']).not.toContain('rows=0');
    expect(row!['detail']).not.toContain('src=jobs:');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendVisitSyncPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendVisitSyncPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendVisitSyncPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('visitSyncPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(visitSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', VISIT_SYNC_PASS_JOURNAL_RELATIVE));
  });
});
