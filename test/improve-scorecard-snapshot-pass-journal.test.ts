import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendScorecardSnapshotPass,
  appendScorecardSnapshotPassError,
  scorecardSnapshotPassJournalPath,
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/scorecard-snapshot-pass-journal.js';
import type { ScorecardSnapshotIfDueResult } from '../src/core/fleet/scorecard.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-scorecard-snapshot-journal-'));
  journalPath = join(dir, 'metrics', 'improve-scorecard-snapshot.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ScorecardSnapshotIfDueResult> = {}): ScorecardSnapshotIfDueResult {
  return { wrote: true, state: 'wrote', ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendScorecardSnapshotPass', () => {
  it('journals a wrote pass as an ok heartbeat row with the state detail', async () => {
    appendScorecardSnapshotPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=wrote');
  });

  it('journals designed absences as clean rows: fresh and unsupported', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'fresh' }), { journalPath });
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'unsupported' }), { journalPath });
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[0]!['detail']).toContain('state=fresh');
    expect(all[1]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[1]!['detail']).toContain('state=unsupported');
  });

  it('signals append-failed as degraded and names the refused windows', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'append-failed', failedWindows: ['7d', '30d'] }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['append-failed'] });
    expect(row!['detail']).toContain('state=append-failed');
    expect(row!['detail']).toContain('failed=7d,30d');
  });

  it('signals a reported error as an error row', async () => {
    appendScorecardSnapshotPass(pass({ wrote: false, state: 'error' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('state=error');
  });
});

describe('appendScorecardSnapshotPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendScorecardSnapshotPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendScorecardSnapshotPassError(`saw ${token}`, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('scorecardSnapshotPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(scorecardSnapshotPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE));
  });
});
