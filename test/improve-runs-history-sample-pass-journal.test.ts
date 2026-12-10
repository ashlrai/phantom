import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendRunsHistorySamplePass,
  appendRunsHistorySamplePassError,
  runsHistorySamplePassJournalPath,
  RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE,
  type RunsHistorySamplePassEvidence,
} from '../src/core/improve/runs-history-sample-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-runs-history-journal-'));
  journalPath = join(dir, 'metrics', 'improve-runs-history-sample.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A sampled pass over healthy sources — the common case. */
function sampled(over: Partial<RunsHistorySamplePassEvidence> = {}): RunsHistorySamplePassEvidence {
  return {
    wrote: true,
    dirState: 'healthy',
    statusSource: 'healthy',
    workersState: 'healthy',
    lanes: 6,
    paused: false,
    workers: 14,
    leaders: 2,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRunsHistorySamplePass', () => {
  it('journals a healthy sampled pass as an ok heartbeat row with tallies and source states', async () => {
    appendRunsHistorySamplePass(sampled(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('verdict=sampled');
    expect(row!['detail']).toContain('lanes=6');
    expect(row!['detail']).toContain('paused=false');
    expect(row!['detail']).toContain('workers=14');
    expect(row!['detail']).toContain('leaders=2');
    expect(row!['detail']).toContain('dir=healthy');
    expect(row!['detail']).toContain('status=healthy');
    expect(row!['detail']).toContain('wstate=healthy');
  });

  it('journals a not-due pass as a clean designed-absence row with no tallies', async () => {
    appendRunsHistorySamplePass({ wrote: false }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('verdict=not-due');
    // A throttled pass measured nothing — no source states, no zeroed tallies.
    expect(row!['detail']).not.toContain('lanes=');
    expect(row!['detail']).not.toContain('workers=');
  });

  it('keeps a missing runs dir a designed absence — no status signal by construction', async () => {
    appendRunsHistorySamplePass(sampled({
      dirState: 'missing', statusSource: 'missing',
      lanes: 0, paused: null, workers: 3, leaders: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('dir=missing');
    expect(row!['detail']).toContain('paused=null');
  });

  it('signals a missing status.json behind an existing runs dir — the lane evidence went dark', async () => {
    appendRunsHistorySamplePass(sampled({
      dirState: 'degraded', statusSource: 'missing',
      lanes: 0, paused: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-status-missing'] });
    expect(row!['detail']).toContain('status=missing');
    expect(row!['detail']).toContain('lanes=0');
  });

  it('signals a degraded status.json read', async () => {
    appendRunsHistorySamplePass(sampled({ dirState: 'degraded', statusSource: 'degraded' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-status-degraded'] });
  });

  it('signals an unreported runs-dir read — the sample recorded empty lanes while claiming success', async () => {
    appendRunsHistorySamplePass(sampled({
      dirState: undefined, statusSource: undefined,
      lanes: 0, paused: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-dir-unreported'] });
    expect(row!['detail']).toContain('dir=unreported');
  });

  it('signals an unreported status source when the dir read reported but sources.status did not', async () => {
    appendRunsHistorySamplePass(sampled({ statusSource: undefined }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-status-unreported'] });
  });

  it('signals an unavailable process-table read — workers and leaders stay null', async () => {
    appendRunsHistorySamplePass(sampled({
      workersState: 'unavailable', workers: null, leaders: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-workers-unavailable'] });
    expect(row!['detail']).toContain('wstate=unavailable');
    expect(row!['detail']).toContain('workers=null');
  });

  it('signals an unreported workers source — contract drift, never guessed', async () => {
    appendRunsHistorySamplePass(sampled({ workersState: undefined, workers: null, leaders: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-workers-unreported'] });
  });

  it('combines independent source signals on one pass in stable order', async () => {
    appendRunsHistorySamplePass(sampled({
      dirState: 'degraded', statusSource: 'degraded',
      workersState: 'unavailable', workers: null, leaders: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({
      state: 'degraded',
      signals: ['src-status-degraded', 'src-workers-unavailable'],
    });
  });

  it('suppresses status signals entirely when the dir read never reported', async () => {
    // dirState unreported means the whole dir read failed — statusSource
    // cannot be known, so only the dir signal fires (plus workers').
    appendRunsHistorySamplePass(sampled({
      dirState: undefined, statusSource: 'degraded',
      workersState: 'unavailable', workers: null, leaders: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-dir-unreported', 'src-workers-unavailable']);
  });

  it('scrubs secret-shaped text that reaches the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendRunsHistorySamplePass(sampled({ dirState: `healthy ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendRunsHistorySamplePassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendRunsHistorySamplePassError('sampleIfDue blew up: EACCES', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('sampleIfDue blew up');
    // The pass never measured anything — no tallies, unknown never zeroed.
    expect(row!['detail']).not.toContain('lanes=');
    expect(row!['detail']).not.toContain('verdict=');
  });
});

describe('runsHistorySamplePassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(runsHistorySamplePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE));
  });
});
