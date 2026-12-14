import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendOutsidePrSyncPass,
  appendOutsidePrSyncPassError,
  outsidePrSyncPassJournalPath,
  OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/outside-pr-sync-pass-journal.js';
import type { OutsideOutcomeSyncResult } from '../src/core/fleet/outside-outcome-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-outside-pr-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-outside-pr-syncs.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<OutsideOutcomeSyncResult> = {}): OutsideOutcomeSyncResult {
  return {
    state: 'read',
    journalPath: '/runs/metrics/outside-pr-outcomes.jsonl',
    sourceState: 'healthy',
    appended: 0,
    closuresAppended: 0,
    scanAppended: true,
    seen: 3,
    truncated: false,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendOutsidePrSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies', async () => {
    appendOutsidePrSyncPass(pass({ appended: 2, closuresAppended: 1, seen: 5 }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('source=healthy');
    expect(row!['detail']).toContain('appended=2');
    expect(row!['detail']).toContain('closures=1');
    expect(row!['detail']).toContain('scan=yes');
    expect(row!['detail']).toContain('seen=5');
    expect(row!['detail']).toContain('truncated=no');
  });

  it('journals a first pass over an absent ledger as a clean heartbeat — a designed absence', async () => {
    // state 'missing' is a clean empty outcome journal; the pass still
    // ran gh and appended, so the row is a healthy heartbeat.
    appendOutsidePrSyncPass(pass({ state: 'missing', appended: 2, seen: 2 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');
    expect(row!['detail']).toContain('source=healthy');
  });

  it('signals gh-missing when the outcomes read itself is absent', async () => {
    appendOutsidePrSyncPass(pass({ sourceState: 'missing', scanAppended: false, seen: 0 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['gh-missing'] });
    expect(row!['detail']).toContain('source=missing');
  });

  it('classifies the journal-gate skips as their own signals', async () => {
    appendOutsidePrSyncPass(pass({ state: 'unreadable', sourceState: null, scanAppended: false, seen: 0 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['journal-unreadable'] });
    expect(row!['detail']).toContain('source=none');

    await rm(journalPath);
    appendOutsidePrSyncPass(pass({ state: 'not-file', sourceState: null, scanAppended: false, seen: 0 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['journal-not-file']);

    await rm(journalPath);
    appendOutsidePrSyncPass(pass({ state: 'too-large', sourceState: null, scanAppended: false, seen: 0 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['journal-too-large']);
  });

  it('classifies append-failed, gh-missing and journal-truncated', async () => {
    appendOutsidePrSyncPass(pass({ state: 'error', sourceState: null, scanAppended: false, seen: 0 }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['append-failed']);

    await rm(journalPath);
    appendOutsidePrSyncPass(pass({ sourceState: 'missing', scanAppended: false, seen: 4 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['gh-missing']);

    await rm(journalPath);
    appendOutsidePrSyncPass(pass({ truncated: true, appended: 1 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['journal-truncated']);
    expect(row!['detail']).toContain('truncated=yes');
  });

  it('keeps degraded sourceState out of the signals — the scan receipts own it', async () => {
    appendOutsidePrSyncPass(pass({ sourceState: 'degraded', appended: 1 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('source=degraded');
  });

  it('combines gh-missing with journal-truncated on one pass', async () => {
    // sourceState 'missing' returns before the append, so truncated
    // can only co-occur when the tail read itself was truncated —
    // the writer records whatever the result carried.
    appendOutsidePrSyncPass(pass({ state: 'read', sourceState: 'missing', truncated: true, scanAppended: false }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['gh-missing', 'journal-truncated']);
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendOutsidePrSyncPass(pass({ journalPath: `/x/${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
  });
});

describe('appendOutsidePrSyncPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendOutsidePrSyncPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('outsidePrSyncPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(outsidePrSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE));
  });
});
