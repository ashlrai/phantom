import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendScorecardSnapshotPass,
  appendScorecardSnapshotPassError,
  SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE,
  scorecardSnapshotPassJournalPath,
} from '../src/core/improve/scorecard-snapshot-pass-journal.js';
import type { ScorecardSnapshotIfDueResult } from '../src/core/fleet/scorecard.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-scorecard-snapshot-pass-journal-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function snapshotPass(over: Partial<ScorecardSnapshotIfDueResult> = {}): ScorecardSnapshotIfDueResult {
  return { wrote: true, state: 'wrote', ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  const path = scorecardSnapshotPassJournalPath(dir);
  return (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendScorecardSnapshotPass', () => {
  it('journals a healthy wrote pass as an ok heartbeat row', async () => {
    appendScorecardSnapshotPass(snapshotPass(), { runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [] });
    expect(row!['detail']).toBe('result=wrote');
  });

  it('journals the designed absences fresh and unsupported as ok heartbeat rows', async () => {
    appendScorecardSnapshotPass(snapshotPass({ wrote: false, state: 'fresh' }), { runsDir: dir });
    appendScorecardSnapshotPass(snapshotPass({ wrote: false, state: 'unsupported' }), { runsDir: dir });
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[0]!['detail']).toBe('result=fresh');
    expect(all[1]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[1]!['detail']).toBe('result=unsupported');
  });

  it('signals a refused append as degraded and names the failed windows', async () => {
    appendScorecardSnapshotPass(snapshotPass({ wrote: false, state: 'append-failed', failedWindows: ['30d'] }), { runsDir: dir });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['append-failed'] });
    expect(row!['detail']).toBe('result=append-failed failed=30d');
  });

  it('keeps an append-failed pass without window names honest — degraded, no failed list', async () => {
    appendScorecardSnapshotPass(snapshotPass({ wrote: false, state: 'append-failed' }), { runsDir: dir });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['append-failed'] });
    expect(row!['detail']).toBe('result=append-failed');
  });

  it('journals a reported error as an error row with pass-error', async () => {
    appendScorecardSnapshotPass(snapshotPass({ wrote: false, state: 'error' }), { runsDir: dir });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toBe('result=error');
  });
});

describe('appendScorecardSnapshotPassError', () => {
  it('journals a thrown pass as an error row with the carried detail', async () => {
    appendScorecardSnapshotPassError('module blew up: nope', {
      runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('journal path', () => {
  it('derives metrics/improve-scorecard-snapshot.jsonl under the runs dir', () => {
    expect(SCORECARD_SNAPSHOT_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-scorecard-snapshot.jsonl'));
    expect(scorecardSnapshotPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', 'metrics', 'improve-scorecard-snapshot.jsonl'));
  });
});
