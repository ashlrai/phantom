import { describe, expect, it, vi } from 'vitest';
import {
  GOAL_DRIFT_MAX_ITEMS,
  goalDriftBacklogItems,
  mergeVelocityEvidence,
} from '../src/core/improve/goal-drift-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import type { LedgerTailRead } from '../src/core/router/outcomes.js';

vi.mock('../src/core/improve/goal-drift-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/goal-drift-backlog.js')>();
  return { ...actual, goalDriftBacklogItems: vi.fn(actual.goalDriftBacklogItems) };
});

const feedMock = vi.mocked(goalDriftBacklogItems);

const REPO = 'ashlrai/phantom';
const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const JOURNAL = '/fleet/metrics/merge-events.jsonl';

function mergedRow(pr: number, at?: string): string {
  return JSON.stringify({ type: 'merged', repo: REPO, pr, ...(at !== undefined ? { at } : {}) });
}

/**
 * A journal that proves both windows: one stamp before the 25h horizon,
 * three merges in the baseline hour ([now-25h, now-24h)) and one in the
 * trailing hour — velocity 1/h against 3/h a day earlier, a recorded fall.
 * pr 6 is a merged row with no usable `at`: unplaced evidence.
 */
const DRIFTING_JOURNAL = [
  mergedRow(1, '2026-11-23T10:30:00.000Z'),
  mergedRow(2, '2026-11-23T11:30:00.000Z'),
  mergedRow(3, '2026-11-23T11:45:00.000Z'),
  mergedRow(4, '2026-11-23T11:50:00.000Z'),
  mergedRow(5, '2026-11-24T11:30:00.000Z'),
  mergedRow(6),
  // Non-merge rows and off-vocabulary lines never count.
  JSON.stringify({ type: 'queued', repo: REPO, pr: 7, at: '2026-11-24T11:40:00.000Z' }),
  'not json',
].join('\n');

function readTailOf(text: string): (path: string) => Promise<LedgerTailRead> {
  return async () => ({ state: 'read', text, truncated: false });
}

function goals(...rows: Array<{ id: string; objective: string; status?: string }>) {
  return () => rows.map((row) => ({ status: 'active', ...row }));
}

describe('goalDriftBacklogItems', () => {
  it('emits one item quoting the recorded merge-velocity fall', async () => {
    const items = await goalDriftBacklogItems({
      repo: REPO,
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL),
      listOpenGoals: goals({ id: 'merge-velocity', objective: 'Grow merge throughput' }),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toBe('goal-drift-merge-velocity');
    expect(item.area).toBe('goal-drift');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.title).toContain('Grow merge throughput');
    expect(item.title).toContain('merges-per-hour');
    expect(item.prompt).toContain('merge-velocity');
    expect(item.prompt).toContain('merges-per-hour');
    expect(item.prompt).toContain('merge-events.jsonl');
    expect(item.prompt).toContain('no usable timestamp');
    expect(item.prompt).toContain('lower bounds');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet for other repos, empty or closed goal sets, and unreadable journals', async () => {
    const base = {
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL),
      listOpenGoals: goals({ id: 'merge-velocity', objective: 'Grow merge throughput' }),
    };
    expect(await goalDriftBacklogItems({ ...base, repo: 'someone/else' })).toEqual([]);
    expect(await goalDriftBacklogItems({ ...base, repo: 'someone/phantom' })).toEqual([]);
    expect(await goalDriftBacklogItems({
      ...base,
      repo: REPO,
      listOpenGoals: goals(),
    })).toEqual([]);
    expect(await goalDriftBacklogItems({
      ...base,
      repo: REPO,
      listOpenGoals: goals({ id: 'done-goal', objective: 'Grow merge throughput', status: 'done' }),
    })).toEqual([]);
    expect(await goalDriftBacklogItems({
      ...base,
      repo: REPO,
      readTail: async () => ({ state: 'missing' }),
    })).toEqual([]);
    expect(await goalDriftBacklogItems({
      ...base,
      repo: REPO,
      readTail: async () => { throw new Error('io'); },
    })).toEqual([]);
  });

  it('withholds the reading when the tail cannot prove the baseline window', async () => {
    // Every stamp sits inside the horizon: the hour a day ago is unproven.
    const young = [
      mergedRow(1, '2026-11-24T10:00:00.000Z'),
      mergedRow(2, '2026-11-24T11:30:00.000Z'),
    ].join('\n');
    const items = await goalDriftBacklogItems({
      repo: REPO,
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(young),
      listOpenGoals: goals({ id: 'merge-velocity', objective: 'Grow merge throughput' }),
    });
    expect(items).toEqual([]);
  });

  it('stays quiet when recorded velocity is flat or improving', async () => {
    const improving = [
      mergedRow(1, '2026-11-23T10:30:00.000Z'),
      mergedRow(2, '2026-11-23T11:30:00.000Z'),
      mergedRow(3, '2026-11-24T11:30:00.000Z'),
      mergedRow(4, '2026-11-24T11:45:00.000Z'),
      mergedRow(5, '2026-11-24T11:50:00.000Z'),
    ].join('\n');
    const items = await goalDriftBacklogItems({
      repo: REPO,
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(improving),
      listOpenGoals: goals({ id: 'merge-velocity', objective: 'Grow merge throughput' }),
    });
    expect(items).toEqual([]);
  });

  it('leaves goals bound only to open-dirty-prs silent — no server-side 24h baseline exists', async () => {
    const items = await goalDriftBacklogItems({
      repo: REPO,
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL),
      listOpenGoals: goals({ id: 'drain-backlog', objective: 'Drain the dirty PR backlog' }),
    });
    expect(items).toEqual([]);
  });

  it('keeps ids stable across refreshes with shifted counts and honors the cap', async () => {
    const twoGoals = goals(
      { id: 'merge-velocity', objective: 'Grow merge throughput' },
      { id: 'ship-faster', objective: 'Ship releases faster' },
    );
    const first = await goalDriftBacklogItems({
      repo: REPO, now: NOW, mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL), listOpenGoals: twoGoals,
    });
    expect(first.length).toBeGreaterThan(0);
    // One more merge inside the trailing hour shifts the counts (2/h vs
    // 3/h — still a recorded fall) without touching either goal's id.
    const shiftedJournal = `${DRIFTING_JOURNAL}\n${mergedRow(8, '2026-11-24T11:55:00.000Z')}`;
    const shifted = await goalDriftBacklogItems({
      repo: REPO, now: NOW, mergeEventsPath: JOURNAL,
      readTail: readTailOf(shiftedJournal),
      listOpenGoals: twoGoals,
    });
    expect(shifted.map((item) => item.id)).toEqual(first.map((item) => item.id));
    const capped = await goalDriftBacklogItems({
      repo: REPO, now: NOW, mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL), listOpenGoals: twoGoals, limit: 1,
    });
    expect(capped).toHaveLength(1);
    expect(capped[0]!.id).toBe(first[0]!.id);

    // The default cap bounds one pass even when every open goal drifts.
    const manyGoals = goals(...Array.from({ length: GOAL_DRIFT_MAX_ITEMS + 3 }, (_, i) => ({
      id: `drift-goal-${i}`, objective: `Grow merge throughput lane ${i}`,
    })));
    const defaulted = await goalDriftBacklogItems({
      repo: REPO, now: NOW, mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL), listOpenGoals: manyGoals,
    });
    expect(defaulted).toHaveLength(GOAL_DRIFT_MAX_ITEMS);
  });

  it('sanitises a goal id that cannot form a backlog id', async () => {
    const items = await goalDriftBacklogItems({
      repo: REPO,
      now: NOW,
      mergeEventsPath: JOURNAL,
      readTail: readTailOf(DRIFTING_JOURNAL),
      listOpenGoals: goals({ id: 'goal with spaces!', objective: 'Grow merge throughput' }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^goal-drift-[0-9a-f]{24}$/);
    expect(items[0]!.id).not.toContain(' ');
  });
});

describe('mergeVelocityEvidence', () => {
  it('reports unplaced merged rows and withholds the reading on a cut tail', async () => {
    const evidence = await mergeVelocityEvidence(JOURNAL, NOW, readTailOf(DRIFTING_JOURNAL));
    expect(evidence.unplacedMerged).toBe(1);
    expect(evidence.reading).toMatchObject({ value: 1, previous24h: 3 });

    // A truncated tail whose oldest retained stamp is still inside the
    // horizon cannot prove the baseline: reading withheld, rows still named.
    const cut = await mergeVelocityEvidence(JOURNAL, NOW, readTailOf([
      mergedRow(2, '2026-11-23T11:30:00.000Z'),
      mergedRow(3, '2026-11-23T11:45:00.000Z'),
      mergedRow(4, '2026-11-23T11:50:00.000Z'),
      mergedRow(5, '2026-11-24T11:30:00.000Z'),
      mergedRow(6),
    ].join('\n')));
    expect(cut.reading).toBeNull();
    expect(cut.unplacedMerged).toBe(1);
  });
});

describe('discoverBacklog wiring [improve-goal-drift-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('runs the feed during discovery with the fleet repo', async () => {
    feedMock.mockClear();
    await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
  });
});
