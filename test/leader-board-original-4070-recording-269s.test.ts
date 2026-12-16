import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordLeaderBoard } from '../src/core/fleet/leader-board.js';
import { fleetBoardResponse, readFleetBoard } from '../src/core/fleet/leader-journal.js';

const NOW_MS = Date.parse('2026-11-13T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW_MS - m * 60_000).toISOString();
const row = (status: string, id: string, pool: string, tier: string) =>
  `${status}\t${id}\t${pool}\t${tier}\texample/phantom\tFixture`;
const merge = (job: string, lane: string, ts: string) =>
  JSON.stringify({ job, lane, event: 'outcome', state: 'MERGED', ts });

let root: string;
let queueDir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'leader-board-4070-'));
  queueDir = join(root, 'queue');
  await mkdir(queueDir, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  await writeFile(join(queueDir, 'ready.tsv'), [
    row('READY', 'RQ-TEST-1', 'devin', 'work'),
    row('READY', 'RQ-TEST-2', 'devin', 'work'),
    row('READY', 'RQ-TEST-3', 'codex', 'fast'),
    row('READY', 'RQ-REBASE-PHANTOM-1234-abc1234', 'devin', 'work'),
    row('PARKED-DEP.devin', 'RQ-REBASE-PHANTOM-1234-def5678', 'devin', 'work'),
    row('READY', 'RQ-REBASE-PHANTOM-2000-aaa0001', 'codex', 'work'),
    row('PARKED-HOLD', 'RQ-TEST-9', 'devin', 'work'),
  ].join('\n'));
  await writeFile(join(queueDir, 'jobs.jsonl'), [
    merge('m-1', 'devin', minutesAgo(10)), merge('m-2', 'devin', minutesAgo(40)),
    merge('m-3', 'devin', minutesAgo(90)), merge('m-4', 'codex', minutesAgo(5)),
  ].join('\n'));
  await writeFile(join(root, 'NEEDS-MASON.md'), '# needs\n- rotate the broken seat key\n- [x] resolved nm-aaaaaaaaaaaa already done\n- approve the payment\n');
}

it('records a board the live API reader serves with real counts and age', async () => {
  await seed();
  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const read = await readFleetBoard({ runsDir: root });
  expect(read.status).toBe('ok');
  const response = fleetBoardResponse(read, NOW_MS + 600_000);
  expect(response).toMatchObject({ schema: 'fleet.leader-board.v1', status: 'ok', ageSeconds: 600 });
  const board = response.board!;
  expect(board.generatedAt).toBe(new Date(NOW_MS).toISOString());
  expect(board.queueDepthByTier).toEqual({ work: 4, fast: 1 });
  expect(board.conflictingPrs).toMatchObject({ count: 2, trend: 'unknown' });
  expect(board.mergesLastHour).toBe(3);
  expect(board.lanes.find((l) => l.lane === 'devin')).toMatchObject({ ready: 3, parked: 2, mergesLastHour: 2 });
  expect(board.needsMason).toMatchObject({ status: 'available', count: 2 });
  expect(board.sources).toMatchObject({ readyTsv: 'healthy', queueCounts: 'ok', needsMason: 'available' });
});

it('reconciles duplicate PR outcomes before applying both edges of the last hour', async () => {
  const start = minutesAgo(60);
  const before = new Date(NOW_MS - 3_600_001).toISOString();
  const future = new Date(NOW_MS + 1).toISOString();
  const pr = (n: number) => `https://github.com/example/phantom/pull/${n}`;
  const receipt = (n: number, ts: string, extra: object = {}) => ({
    event: 'outcome', outcome: 'MERGED', lane: 'devin', prUrl: pr(n), ts, ...extra,
  });
  const jsonl = (rows: object[]) => rows.map(value => JSON.stringify(value)).join('\n');
  await mkdir(join(root, 'metrics'));
  await writeFile(join(queueDir, 'jobs.jsonl'), jsonl([
    receipt(1, minutesAgo(5), { job: 'old-replay' }),
    receipt(2, before),
    receipt(3, minutesAgo(4), { mergedAt: minutesAgo(10) }),
    receipt(4, future),
  ]));
  await writeFile(join(root, 'metrics', 'jobs.jsonl'), jsonl([
    receipt(1, before, { job: 'original', prUrl: `${pr(1).toUpperCase()}/` }),
    { event: 'publish', source: 'metrics-outcomes-reconciler', phase: 'MERGED',
      lane: 'claude', pr_url: pr(2), ts: minutesAgo(5), mergedAt: start.replace('T', ' ').replace('Z', '+0000') },
    receipt(2, start),
    receipt(3, minutesAgo(3), { mergedAt: before }),
    receipt(5, minutesAgo(0), { lane: 'codex' }),
  ]));

  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.mergesLastHour).toBe(2);
  expect(board?.lanes.filter(lane => (lane.mergesLastHour ?? 0) > 0)).toMatchObject([
    { lane: 'claude', mergesLastHour: 1 }, { lane: 'codex', mergesLastHour: 1 },
  ]);
});

it('deduplicates repeated job-only merged outcomes across the hour boundary and skips missing timestamps', async () => {
  const before = new Date(NOW_MS - 3_600_001).toISOString();
  await writeFile(join(queueDir, 'jobs.jsonl'), [
    { event: 'outcome', state: 'MERGED', lane: 'devin', job: 'RQ-DUPE', ts: before },
    { event: 'outcome', state: 'MERGED', lane: 'devin', job: 'RQ-DUPE', ts: minutesAgo(5) },
    { event: 'outcome', state: 'MERGED', lane: 'codex', job: 'RQ-NO-TIME' },
    { event: 'outcome', state: 'MERGED', lane: 'claude', job: 'RQ-IN', ts: minutesAgo(10) },
  ].map(value => JSON.stringify(value)).join('\n'));

  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.mergesLastHour).toBe(1);
  expect(board?.lanes.filter(lane => (lane.mergesLastHour ?? 0) > 0)).toMatchObject([{ lane: 'claude', mergesLastHour: 1 }]);
  expect(board?.lanes.some(lane => lane.lane === 'codex' && (lane.mergesLastHour ?? 0) > 0)).toBe(false);
});

it('distinguishes a missing merge ledger from receipts without usable merge evidence', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), row('READY', 'RQ-WAITING', 'devin', 'work'));
  const count = async () => {
    expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
    return (await readFleetBoard({ runsDir: root })).board?.mergesLastHour;
  };
  expect(await count()).toBeNull();
  const prUrl = 'https://github.com/example/phantom/pull/1';
  await writeFile(join(queueDir, 'jobs.jsonl'), [
    { outcome: 'MERGED', prUrl },
    { outcome: 'MERGED', prUrl, ts: 'invalid' },
    { outcome: 'MERGED', lane: 'devin', ts: minutesAgo(5) },
  ].map(value => JSON.stringify(value)).join('\n'));
  expect(await count()).toBe(0);
});

it('keeps a bounded conflict trend, then reports unknown when ready.tsv disappears', async () => {
  await seed();
  await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS - 3_600_000 });
  await writeFile(join(queueDir, 'ready.tsv'), row('READY', 'RQ-REBASE-PHANTOM-1234-abc1234', 'devin', 'work'));
  const second = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
  expect(second.wrote && second.board.conflictingPrs).toMatchObject({ count: 1, delta: -1, trend: 'falling' });
  await rm(join(queueDir, 'ready.tsv'));
  const third = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS + 60_000 });
  expect(third.wrote).toBe(true);
  if (!third.wrote) return;
  expect(third.board.conflictingPrs).toMatchObject({ count: null, delta: null, trend: 'unknown' });
  expect(third.board.queueDepthByTier).toBeNull();
  expect(third.board.sources.readyTsv).toBe('missing');
  expect(third.board.conflictingPrs.history).toEqual([
    { at: new Date(NOW_MS - 3_600_000).toISOString(), count: 2 },
    { at: new Date(NOW_MS).toISOString(), count: 1 }]);
  const read = await readFleetBoard({ runsDir: root });
  expect(read.status).toBe('ok');
  expect(read.board?.conflictingPrs.count).toBeNull();
});

it.each([0, 1])('ignores a prior tick dated %i minute(s) at or after report time', async (offset) => {
  await seed();
  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS - 60_000 })).wrote).toBe(true);
  await writeFile(join(queueDir, 'ready.tsv'), '');
  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS + offset * 60_000 })).wrote).toBe(true);
  await writeFile(join(queueDir, 'ready.tsv'), row('READY', 'RQ-REBASE-PHANTOM-1234-abc1234', 'devin', 'work'));
  const result = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
  expect(result.wrote && result.board.conflictingPrs).toEqual({
    count: 1, delta: -1, trend: 'falling',
    history: [{ at: minutesAgo(1), count: 2 }, { at: minutesAgo(0), count: 1 }],
  });
});

it('uses distinct conflict observation times when a tick is retried or the clock moves back', async () => {
  await seed();
  await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS - 60_000 });
  await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
  await writeFile(join(queueDir, 'ready.tsv'), '');
  const retry = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
  expect(retry.wrote && retry.board.conflictingPrs).toEqual({
    count: 0, delta: -2, trend: 'falling',
    history: [{ at: minutesAgo(1), count: 2 }, { at: minutesAgo(0), count: 0 }],
  });
  const earlier = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS - 60_000 });
  expect(earlier.wrote && earlier.board.conflictingPrs).toEqual({
    count: 0, delta: null, trend: 'unknown',
    history: [{ at: minutesAgo(1), count: 0 }],
  });
});

it('counts lane-open work by tier without attributing it to a lane', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), [
    'RQ-OPEN\tphantom\t\tfrontier\tprompts/open.md',
    'RQ-RESET-HINT\tphantom\tcodex\twork\tprompts/reset.md\t{"preferred_lane":null}',
    'RQ-HINTED\tphantom\tcodex\twork\tprompts/hinted.md',
    'RQ-PARKED\tphantom\tPARKED-DEP.codex\tfast\tprompts/parked.md',
    'RQ-INVALID\tphantom\t\tmid\tprompts/invalid.md\t{"preferred_lane":false}',
  ].join('\n'));
  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.queueDepthByTier).toEqual({ frontier: 1, work: 2 });
  expect(board?.lanes.find((lane) => lane.lane === 'codex')?.ready).toBe(1);
});

it('uses router queue envelopes when counting five-column rows by tier', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), [
    'RQ-ENV-HINTED\tphantom\tbad lane\tfrontier\tprompts/hinted.md',
    'RQ-ENV-OPEN\tphantom\tbad lane\twork\tprompts/open.md',
    'RQ-ENV-INVALID\tphantom\tcodex\tfast\tprompts/invalid.md',
    'RQ-ENV-INLINE\tphantom\tcodex\tmid\tprompts/inline.md\t{"preferred_lane":"codex"}',
  ].join('\n'));
  await writeFile(join(queueDir, 'router-queue.md'), [
    '- READY RQ-ENV-HINTED (P1, pool=codex): use codex',
    '- READY RQ-ENV-OPEN (P1): open supply',
    '- READY RQ-ENV-INVALID (P1, exclusive=maybe): invalid requirements',
    '- READY RQ-ENV-INLINE (P1, exclusive=maybe): superseded by inline requirements',
  ].join('\n'));

  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.queueDepthByTier).toEqual({ frontier: 1, work: 1, mid: 1 });
  expect(board?.lanes.find(lane => lane.lane === 'codex')?.ready).toBe(2);
});

it('uses distinct earlier observations for the conflict trend after retries and clock rollback', async () => {
  const oneConflict = row('READY', 'RQ-REBASE-PHANTOM-1234-abc1234', 'devin', 'work');
  const twoConflicts = [oneConflict, row('READY', 'RQ-REBASE-PHANTOM-2000-aaa0001', 'codex', 'work')].join('\n');
  const sample = async (offsetMinutes: number, ready: string) => {
    await writeFile(join(queueDir, 'ready.tsv'), ready);
    const nowMs = NOW_MS + offsetMinutes * 60_000;
    expect((await recordLeaderBoard({ runsDir: root, nowMs })).wrote).toBe(true);
    return (await readFleetBoard({ runsDir: root })).board?.conflictingPrs;
  };

  await sample(0, oneConflict);
  expect(await sample(0, '')).toEqual({
    count: 0, delta: null, trend: 'unknown', history: [{ at: minutesAgo(0), count: 0 }],
  });
  await sample(2, twoConflicts);
  expect(await sample(1, oneConflict)).toEqual({
    count: 1, delta: 1, trend: 'rising',
    history: [{ at: minutesAgo(0), count: 0 }, { at: minutesAgo(-1), count: 1 }],
  });
});

it('groups unsupported READY tier labels under unknown on the board', async () => {
  await writeFile(join(queueDir, 'ready.tsv'), [
    row('READY', 'RQ-VALID', 'codex', 'MID'),
    row('READY', 'RQ-ALIAS', 'codex', 'standard'),
    row('READY', 'RQ-UNSUPPORTED', 'codex', 'custom'),
    row('READY', 'RQ-PROPERTY-NAME', 'codex', 'constructor'),
  ].join('\n'));

  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.queueDepthByTier).toEqual({ mid: 1, unknown: 3 });
});

it('keeps recognized tier depth when unknown tier rows precede it', async () => {
  const unknownTiers = ['constructor', '', 'bet:mid', ...Array.from({ length: 17 }, (_, i) => `typo-${i}`)];
  await writeFile(join(queueDir, 'ready.tsv'), [
    ...unknownTiers.map((tier, i) => row('READY', `RQ-UNKNOWN-${i}`, 'codex', tier)),
    row('READY', 'RQ-FRONTIER', 'codex', 'frontier'),
    row('READY', 'RQ-LEGACY-LOW', 'codex', 'low'),
  ].join('\n'));

  expect((await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).wrote).toBe(true);
  const { board } = await readFleetBoard({ runsDir: root });
  expect(board?.queueDepthByTier).toEqual({ unknown: unknownTiers.length, frontier: 1, low: 1 });
});
it('reports honest failures for hostile paths and the reader stays truthful', async () => {
  expect(await recordLeaderBoard({ runsDir: 'relative/path', nowMs: NOW_MS })).toMatchObject({ wrote: false });
  expect(await recordLeaderBoard({ runsDir: '/dev/null/impossible', nowMs: NOW_MS })).toMatchObject({ wrote: false });
  await writeFile(join(root, 'coordination'), 'occupied');
  expect(await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS })).toMatchObject({ wrote: false });
  expect((await readFleetBoard({ runsDir: root })).status).toBe('unavailable');
  await rm(join(root, 'coordination'));
  await mkdir(join(root, 'coordination'));
  await writeFile(join(root, 'coordination', 'leader-board.json'), 'not json');
  expect((await readFleetBoard({ runsDir: root })).status).toBe('unavailable');
  expect(fleetBoardResponse({ status: 'unavailable', board: null }, NOW_MS).ageSeconds).toBeNull();
});

it('uses distinct, earlier ticks for conflict trends after retries and clock rollback', async () => {
  await seed();
  await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS + 60_000 });
  const retryAt = NOW_MS;
  const first = await recordLeaderBoard({ runsDir: root, nowMs: retryAt });
  expect(first.wrote && first.board.conflictingPrs).toMatchObject({ count: 2, delta: null, trend: 'unknown' });

  await writeFile(join(queueDir, 'ready.tsv'), row('READY', 'RQ-REBASE-PHANTOM-1234-abc1234', 'devin', 'work'));
  const retry = await recordLeaderBoard({ runsDir: root, nowMs: retryAt });
  expect(retry.wrote && retry.board.conflictingPrs).toEqual({
    count: 1, delta: null, trend: 'unknown', history: [{ at: minutesAgo(0), count: 1 }],
  });

  await seed();
  const next = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS + 120_000 });
  expect(next.wrote && next.board.conflictingPrs).toMatchObject({ count: 2, delta: 1, trend: 'rising' });
});
