import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InventCycleResult } from '../src/core/generative/invent-cycle.js';
import {
  appendInventPass,
  appendInventPassError,
  inventPassJournalPath,
  INVENT_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/invent-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-invent-journal-'));
  journalPath = join(dir, 'metrics', 'improve-invent.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<InventCycleResult> = {}): InventCycleResult {
  return {
    invented: 4,
    enqueued: 3,
    observation: 'ran',
    repoErrors: 0,
    authoritySkips: 0,
    persistRefusals: 0,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendInventPass', () => {
  it('journals a healthy ran pass as an ok heartbeat row with tallies', async () => {
    appendInventPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('obs=ran');
    expect(row!['detail']).toContain('invented=4');
    expect(row!['detail']).toContain('enqueued=3');
    expect(row!['detail']).toContain('repoErrors=0');
  });

  it('journals designed absences as clean rows — disabled, goal-deferred', async () => {
    appendInventPass({ invented: 0, enqueued: 0, observation: 'disabled' }, { journalPath });
    appendInventPass({
      invented: 0, enqueued: 0, deferredByGoalFocus: true,
      goalFocus: { activeThreshold: 4, actionableActiveGoalCount: 4 },
      observation: 'goal-deferred',
    }, { journalPath });
    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[0]!['detail']).toContain('obs=disabled');
    expect(all[1]).toMatchObject({ state: 'ok', signals: [] });
    expect(all[1]!['detail']).toContain('obs=goal-deferred');
    expect(all[1]!['detail']).toContain('deferred=true');
    expect(all[1]!['detail']).toContain('activeGoals=4');
  });

  it('signals an entry-level authority refusal', async () => {
    appendInventPass({ invented: 0, enqueued: 0, observation: 'unauthorized' }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['authority-refused'] });
    expect(row!['detail']).toContain('obs=unauthorized');
  });

  it('signals an armed cycle with no enrolled repos', async () => {
    appendInventPass({ invented: 0, enqueued: 0, observation: 'no-repos' }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['no-repos'] });
  });

  it('signals each ran-pass degraded counter independently', async () => {
    const cases: Array<[Partial<InventCycleResult>, string]> = [
      [{ repoErrors: 2 }, 'repo-errors'],
      [{ authoritySkips: 3 }, 'authority-skips'],
      [{ persistRefusals: 1 }, 'persist-refusals'],
      [{ repoErrors: 1, authoritySkips: 1, persistRefusals: 1 }, 'repo-errors'],
    ];
    for (const [over, first] of cases) {
      await rm(journalPath, { force: true });
      appendInventPass(pass(over), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect((row!['signals'] as string[])[0]).toBe(first);
    }
    // All three counters on one pass emit all three signals, bounded.
    await rm(journalPath, { force: true });
    appendInventPass(pass({ repoErrors: 1, authoritySkips: 1, persistRefusals: 1 }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['repo-errors', 'authority-skips', 'persist-refusals']);
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendInventPass({
      invented: 0, enqueued: 0, observation: 'error',
      error: 'goalFocusSnapshot blew up: EACCES',
    }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('goalFocusSnapshot blew up');
    expect(row!['detail']).not.toContain('invented=0');
    expect(row!['detail']).not.toContain('obs=error');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendInventPass({
      invented: 0, enqueued: 0, observation: 'error',
      error: `saw ${token}`,
    }, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendInventPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendInventPassError('frontier client probe exceeded its 30 s deadline', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('frontier client probe');
  });
});

describe('inventPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(inventPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', INVENT_PASS_JOURNAL_RELATIVE));
  });
});
