import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCloudRefreshPass,
  appendCloudRefreshPassError,
  cloudRefreshPassJournalPath,
  cloudRefreshPassSignals,
  CLOUD_REFRESH_PASS_JOURNAL_RELATIVE,
  type CloudRefreshPassInput,
} from '../src/core/improve/cloud-refresh-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-cloud-refresh-journal-'));
  journalPath = join(dir, 'metrics', 'improve-cloud-refresh.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<CloudRefreshPassInput> = {}): CloudRefreshPassInput {
  return {
    checked: 4, updated: 1, tasks: 9,
    lookupsUnavailable: 0, unverified: 0, replaced: 0, writeFailed: 0,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendCloudRefreshPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies', async () => {
    appendCloudRefreshPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [], checked: 4, updated: 1, tasks: 9,
      lookupsUnavailable: 0, unverified: 0, replaced: 0, writeFailed: 0,
    });
    expect(row!['detail']).toContain('checked=4');
    expect(row!['detail']).toContain('tasks=9');
    expect(row!['detail']).toContain('write-failed=0');
  });

  it('journals an idle pass — empty store, nothing watched — as ok', async () => {
    appendCloudRefreshPass(pass({ checked: 0, updated: 0, tasks: 0 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [], checked: 0, updated: 0, tasks: 0 });
  });

  it('classifies each adverse tally as its own signal', async () => {
    appendCloudRefreshPass(pass({
      lookupsUnavailable: 3, unverified: 1, replaced: 1, writeFailed: 2,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['lookup-unavailable', 'unverified', 'replaced', 'write-failed']);
    expect(row!['detail']).toContain('lookups-unavailable=3');
    expect(row!['detail']).toContain('unverified=1');
    expect(row!['detail']).toContain('replaced=1');
    expect(row!['detail']).toContain('write-failed=2');
  });

  it('leaves unmeasured tallies null — unknown, never zeroed', async () => {
    appendCloudRefreshPass({ checked: 2, updated: 0 }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({
      state: 'ok', signals: [], checked: 2, updated: 0,
      tasks: null, lookupsUnavailable: null, unverified: null, replaced: null, writeFailed: null,
    });
    expect(row!['detail']).toContain('tasks=?');
  });

  it('treats explicit null tallies the same as absent ones', async () => {
    appendCloudRefreshPass(pass({ lookupsUnavailable: null, unverified: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [], lookupsUnavailable: null, unverified: null });
    // The measured tallies still record.
    expect(row!['tasks']).toBe(9);
  });

  it('never signals on a null or zero tally', () => {
    expect(cloudRefreshPassSignals(pass({ lookupsUnavailable: 0 }))).toEqual([]);
    expect(cloudRefreshPassSignals(pass({ lookupsUnavailable: null }))).toEqual([]);
    expect(cloudRefreshPassSignals(pass({ lookupsUnavailable: -1 }))).toEqual([]);
    expect(cloudRefreshPassSignals(pass({ lookupsUnavailable: Number.NaN }))).toEqual([]);
  });

  it('appends one row per pass, in order', async () => {
    appendCloudRefreshPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendCloudRefreshPass(pass({ lookupsUnavailable: 5 }), { journalPath, now: new Date('2026-12-01T10:10:00.000Z') });
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ state: 'ok' });
    expect(all[1]).toMatchObject({ state: 'degraded', signals: ['lookup-unavailable'] });
  });

  it('bounds the detail line to the module cap', async () => {
    appendCloudRefreshPass(pass(), { journalPath });
    const [row] = await rows();
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });
});

describe('appendCloudRefreshPassError', () => {
  it('journals a thrown pass with pass-error and null tallies', async () => {
    appendCloudRefreshPassError('tracker exploded: gh missing', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'], checked: null, updated: null, tasks: null,
      lookupsUnavailable: null, unverified: null, replaced: null, writeFailed: null,
    });
    expect(row!['detail']).toContain('tracker exploded');
  });
});

describe('paths', () => {
  it('resolves the journal under the runs dir metrics path', () => {
    expect(CLOUD_REFRESH_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-cloud-refresh.jsonl'));
    expect(cloudRefreshPassJournalPath('/runs')).toBe(join('/runs', 'metrics', 'improve-cloud-refresh.jsonl'));
  });
});
