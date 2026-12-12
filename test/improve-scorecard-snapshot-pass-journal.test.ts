import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScorecardSnapshotIfDueResult } from '../src/core/fleet/scorecard.js';
import type { ScorecardHistorySourceQuality } from '../src/core/fleet/scorecard-history.js';
import {
  appendScorecardSnapshotPass,
  appendScorecardSnapshotPassError,
  scorecardSnapshotPassJournalPath,
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/scorecard-snapshot-pass-journal.js';

let dir = '';
let journalPath = '';

/** Fixed pass clock; fixture timestamps are ISO-8601 UTC like the writer's. */
const PASS_NOW = new Date('2026-12-01T10:00:00.000Z');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-scorecard-journal-'));
  journalPath = join(dir, 'metrics', 'improve-scorecard-snapshot.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function history(over: Partial<ScorecardHistorySourceQuality> = {}): ScorecardHistorySourceQuality {
  return {
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 1,
    bytesRead: 4096,
    rowsScanned: 4,
    invalidRows: 0,
    unreadableFiles: 0,
    ...over,
  };
}

function pass(over: Partial<ScorecardSnapshotIfDueResult> = {}): ScorecardSnapshotIfDueResult {
  return {
    wrote: true,
    state: 'wrote',
    history: history(),
    ...over,
  };
}

const at = () => ({ journalPath, now: PASS_NOW });

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendScorecardSnapshotPass', () => {
  it('journals a healthy wrote pass as an ok heartbeat row with tallies and the history read state', async () => {
    appendScorecardSnapshotPass(pass(), at());
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: PASS_NOW.toISOString(), state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=wrote');
    expect(row!['detail']).toContain('wrote=true');
    expect(row!['detail']).toContain('hist=healthy');
    expect(row!['detail']).toContain('histComplete=true');
  });

  it('journals the designed throttle absence as a clean heartbeat row', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'fresh' }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=fresh');
  });

  it('journals the win32 unsupported absence clean even though its history read reports degraded', async () => {
    // readScorecardHistory on win32 returns degraded + unsupported-platform;
    // the pass reports 'unsupported' — a designed platform boundary that
    // must emit no src-history signal.
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'unsupported',
      history: history({
        sourceState: 'degraded', sourcePresent: false, complete: false,
        stopReasons: ['unsupported-platform'],
      }),
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=unsupported');
  });

  it('signals append-failed with the refused windows in the detail', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'append-failed',
      failedWindows: ['7d', '30d'],
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['append-failed'] });
    expect(row!['detail']).toContain('failed=7d,30d');
  });

  it('signals a degraded history read on an otherwise clean pass', async () => {
    appendScorecardSnapshotPass(pass({
      history: history({
        sourceState: 'degraded', complete: false,
        stopReasons: ['io-error'], unreadableFiles: 1,
      }),
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-history-degraded'] });
    expect(row!['detail']).toContain('hist=degraded');
    expect(row!['detail']).toContain('histComplete=false');
    expect(row!['detail']).toContain('histReasons=io-error');
    expect(row!['detail']).toContain('histUnread=1');
  });

  it('signals an incomplete history read even when sourceState stayed healthy', async () => {
    appendScorecardSnapshotPass(pass({
      history: history({ complete: false, stopReasons: ['row-limit'] }),
    }), at());
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-history-degraded']);
  });

  it('does not signal a missing history journal on a first-run pass', async () => {
    appendScorecardSnapshotPass(pass({
      history: history({
        sourceState: 'missing', sourcePresent: false, filesRead: 0,
        bytesRead: 0, rowsScanned: 0,
      }),
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('hist=missing');
  });

  it('records both signals when the append was refused over a degraded read', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'append-failed',
      failedWindows: ['30d'],
      history: history({ sourceState: 'degraded', complete: false, stopReasons: ['byte-limit'] }),
    }), at());
    const [row] = await rows();
    expect(row!['signals']).toEqual(['append-failed', 'src-history-degraded']);
  });

  it('journals a reported error as an error row with the failure text and no tallies', async () => {
    appendScorecardSnapshotPass(pass({
      wrote: false,
      state: 'error',
      error: 'RangeError: Invalid time value',
      history: undefined,
      failedWindows: undefined,
    }), at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('RangeError: Invalid time value');
    expect(row!['detail']).not.toContain('wrote=');
    expect(row!['detail']).not.toContain('hist=');
  });

  it('falls back to a generic error detail when the pass carried none', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'error', history: undefined }), at());
    const [row] = await rows();
    expect(row!['detail']).toContain('scorecard snapshot failed');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendScorecardSnapshotPass(pass({
      wrote: false, state: 'error', error: `saw ${token}`, history: undefined,
    }), at());
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });

  it('journals a pass result that predates the history field without inventing one', async () => {
    // A library caller on an older result shape: no history key at all.
    const legacy: ScorecardSnapshotIfDueResult = { wrote: false, state: 'fresh' };
    appendScorecardSnapshotPass(legacy, at());
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).not.toContain('hist=');
  });
});

describe('appendScorecardSnapshotPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendScorecardSnapshotPassError('module blew up: nope', at());
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: PASS_NOW.toISOString(), state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('scorecardSnapshotPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(scorecardSnapshotPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE));
  });
});
