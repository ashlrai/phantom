import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendModelRacePass,
  appendModelRacePassError,
  modelRacePassJournalPath,
  MODEL_RACE_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/model-race-pass-journal.js';
import type { ModelRaceSyncResult } from '../src/core/fleet/model-race-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-model-race-journal-'));
  journalPath = join(dir, 'metrics', 'improve-model-race.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ModelRaceSyncResult> = {}): ModelRaceSyncResult {
  return { raced: false, reason: 'no-candidates', ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendModelRacePass', () => {
  it('journals a raced pass as an ok heartbeat row with the outcome tallies', async () => {
    appendModelRacePass(pass({
      raced: true, reason: 'raced', taskId: 'task-42', winner: 'frontier',
      localScore: 0.4, frontierScore: 0.8, scoreDelta: 0.4,
    }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('reason=raced');
    expect(row!['detail']).toContain('winner=frontier');
    expect(row!['detail']).toContain('local=0.4');
    expect(row!['detail']).toContain('frontier=0.8');
    expect(row!['detail']).toContain('delta=0.4');
    expect(row!['detail']).toContain('task=task-42');
  });

  it('journals designed-absence skips as clean rows carrying only the reason', async () => {
    for (const reason of ['disabled', 'daily-cap', 'min-interval'] as const) {
      await rm(journalPath, { force: true });
      appendModelRacePass(pass({ reason }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'ok', signals: [] });
      expect(row!['detail']).toBe(`reason=${reason} raced=0`);
    }
  });

  it('signals the starving gate reasons while keeping them degraded, not error', async () => {
    const cases: Array<[Partial<ModelRaceSyncResult>, string, 'degraded' | 'error']> = [
      [{ reason: 'journal-incomplete' }, 'journal-incomplete', 'degraded'],
      [{ reason: 'no-judge' }, 'no-judge', 'degraded'],
      [{ reason: 'engine-unavailable:claude' }, 'engine-unavailable', 'degraded'],
      [{ reason: 'engine-unavailable:local-coder' }, 'engine-unavailable', 'degraded'],
      [{ reason: 'no-candidates' }, 'no-candidates', 'degraded'],
      [{ reason: 'race-error' }, 'race-error', 'error'],
    ];
    for (const [over, signal, state] of cases) {
      await rm(journalPath, { force: true });
      appendModelRacePass(pass(over), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state, signals: [signal] });
      expect(row!['detail']).toContain(`reason=${over.reason}`);
    }
  });

  it('never signals the designed-absence or raced reasons', async () => {
    for (const over of [
      { reason: 'aborted' as const },
      { raced: true, reason: 'raced' as const, winner: 'tie' as const, localScore: 0, frontierScore: 0, scoreDelta: 0 },
    ]) {
      await rm(journalPath, { force: true });
      appendModelRacePass(pass(over), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'ok', signals: [] });
    }
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendModelRacePass(pass({ reason: 'no-candidates', taskId: `task-${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendModelRacePassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendModelRacePassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('modelRacePassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(modelRacePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', MODEL_RACE_PASS_JOURNAL_RELATIVE));
  });
});
