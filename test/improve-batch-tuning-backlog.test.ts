import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_TUNING_FLOOR_SIZE,
  BATCH_TUNING_MAX_SIZE,
  BATCH_TUNING_SCHEMA,
  BATCH_TUNING_WINDOW_MS,
  batchTuningBacklogItems,
  batchTuningLaneCells,
  parseBatchTuningDocument,
} from '../src/core/improve/batch-tuning-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-28T12:00:00.000Z');
const NOW_MS = NOW.getTime();
/** The writer records epoch seconds (time.time()); tests speak epoch ms. */
const sec = (ms: number): number => ms / 1000;
const move = (tsMs: number, from: number, to: number, reason: string, members = 4): Record<string, unknown> =>
  ({ ts: sec(tsMs), from, to, reason, members });
const laneDoc = (size: number, history: unknown[], updatedAtMs: number = NOW_MS): Record<string, unknown> =>
  ({ size, updated_at: sec(updatedAtMs), history });
const tuningDoc = (lanes: Record<string, unknown>): string =>
  JSON.stringify({ schema: BATCH_TUNING_SCHEMA, lanes }, null, 1);

/** Three adverse floor moves across three distinct UTC days, latest adverse. */
const pinnedHistory = (anchor: number = NOW_MS - DAY): unknown[] => [
  move(anchor - 5 * DAY, 3, 2, 'completion 0.50', 4),
  move(anchor - 3 * DAY, 2, 2, 'timeout', 3),
  move(anchor, 2, 2, 'batch slower than single', 5),
];

describe('parseBatchTuningDocument', () => {
  it('validates the writer contract: schema literal, lanes map, bounded lane state', () => {
    const doc = tuningDoc({ claude: laneDoc(2, pinnedHistory()) });
    const parsed = parseBatchTuningDocument(doc);
    expect(parsed).not.toBeNull();
    expect(parsed!.lanes).toHaveLength(1);
    expect(parsed!.lanes[0]!.lane).toBe('claude');
    expect(parsed!.lanes[0]!.state.size).toBe(BATCH_TUNING_FLOOR_SIZE);
    expect(parsed!.lanes[0]!.state.moves).toHaveLength(3);
    expect(parsed!.lanes[0]!.state.moves[0]).toMatchObject({ direction: 'shrink', adverse: true, reason: 'completion 0.50' });
    expect(parsed!.malformedMoves).toBe(0);
  });

  it('rejects off-contract documents', () => {
    expect(parseBatchTuningDocument('not json')).toBeNull();
    expect(parseBatchTuningDocument('[1,2]')).toBeNull();
    expect(parseBatchTuningDocument('{"schema":"other.v1","lanes":{}}')).toBeNull();
    expect(parseBatchTuningDocument('{"schema":"dispatchd.batch-tuning.v1"}')).toBeNull(); // no lanes
    expect(parseBatchTuningDocument('{"schema":"dispatchd.batch-tuning.v1","lanes":[]}')).toBeNull();
  });

  it('drops malformed lanes whole and counts malformed rows', () => {
    const doc = tuningDoc({
      'bad key!': laneDoc(2, []),
      'no-size': { updated_at: sec(NOW_MS), history: [] },
      'size-low': laneDoc(BATCH_TUNING_FLOOR_SIZE - 1, []),
      'size-high': laneDoc(BATCH_TUNING_MAX_SIZE + 1, []),
      'size-float': laneDoc(2.5, []),
      'no-history': { size: 2, updated_at: sec(NOW_MS) },
      'bad-updated': { size: 2, updated_at: 'yesterday', history: [] },
      claude: laneDoc(2, [
        move(NOW_MS - DAY, 3, 2, 'completion 0.50'),
        { ts: 'soon', from: 2, to: 2, reason: 'timeout', members: 3 },
        { ts: sec(NOW_MS - DAY), from: 2, to: 2, reason: 'bogus reason', members: 3 },
        { ts: sec(NOW_MS - DAY), from: 2, to: 2, reason: 'timeout', members: 0 },
        { ts: sec(NOW_MS - DAY), from: 2, to: 9, reason: 'timeout', members: 3 }, // grow on an adverse-only reason
        { ts: sec(NOW_MS - DAY), from: 5, to: 4, reason: 'hold completion 0.70', members: 3 }, // hold on a move
        { ts: sec(NOW_MS - DAY), from: 5, to: 5, reason: 'timeout', members: 3 }, // level adverse off-floor
        { ts: sec(NOW_MS - DAY), from: 5, to: 5, reason: 'completion 0.90', members: 3 }, // level completion mid-range
        { ts: sec(NOW_MS - DAY), from: 10, to: 10, reason: 'completion 0.90', members: 3 }, // max-pin healthy level
      ]),
    });
    const parsed = parseBatchTuningDocument(doc);
    expect(parsed).not.toBeNull();
    expect(parsed!.lanes.map((l) => l.lane)).toEqual(['claude']);
    // Two contract-valid rows kept (the shrink and the healthy max-pin
    // level); seven off-contract rows counted.
    expect(parsed!.lanes[0]!.state.moves).toHaveLength(2);
    expect(parsed!.malformedMoves).toBe(7);
    // The kept max-pin level is healthy, not adverse.
    expect(parsed!.lanes[0]!.state.moves[1]).toMatchObject({ direction: 'level', adverse: false });
    const healthy = parseBatchTuningDocument(tuningDoc({
      codex: laneDoc(10, [move(NOW_MS - DAY, 10, 10, 'completion 0.90')]),
    }))!;
    expect(healthy.lanes[0]!.state.moves[0]).toMatchObject({ direction: 'level', adverse: false });
  });
});

describe('batchTuningLaneCells', () => {
  const cellsOf = (doc: string): ReturnType<typeof batchTuningLaneCells> => {
    const parsed = parseBatchTuningDocument(doc);
    expect(parsed).not.toBeNull();
    return batchTuningLaneCells(parsed!, NOW_MS);
  };

  it('emits a cell for a floor-pinned lane with recurring adverse moves', () => {
    const cells = cellsOf(tuningDoc({ claude: laneDoc(2, pinnedHistory()) }));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ lane: 'claude', size: 2, adverse: 3, days: 3, timeouts: 1, slower: 1, lowCompletion: 1 });
  });

  it('stays silent while the lane is not at the floor, under the recurring bar, or single-day', () => {
    // Same adverse streak but size 3 — the tuner still has headroom.
    expect(cellsOf(tuningDoc({ claude: laneDoc(3, pinnedHistory()) }))).toEqual([]);
    // Only two adverse moves.
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, pinnedHistory().slice(1)) }))).toEqual([]);
    // Three adverse moves but all inside one UTC day.
    const sameDay = [
      move(NOW_MS - 3 * 60 * 60 * 1000, 3, 2, 'completion 0.50'),
      move(NOW_MS - 2 * 60 * 60 * 1000, 2, 2, 'timeout'),
      move(NOW_MS - 60 * 60 * 1000, 2, 2, 'batch slower than single'),
    ];
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, sameDay) }))).toEqual([]);
  });

  it('stays silent when the newest windowed move is recovery — grow or neutral hold', () => {
    const grew = [...pinnedHistory(), move(NOW_MS - 60 * 60 * 1000, 2, 3, 'completion 0.90')];
    expect(cellsOf(tuningDoc({ claude: laneDoc(3, grew) }))).toEqual([]);
    const held = [...pinnedHistory(), move(NOW_MS - 60 * 60 * 1000, 2, 2, 'hold completion 0.70')];
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, held) }))).toEqual([]);
    // Recovery inside the window but the lane still records the floor size:
    // the stale size plus a fresh grow is contradictory evidence — the
    // grow still silences the streak.
    const mixed = [...pinnedHistory(), move(NOW_MS - 30 * 60 * 1000, 2, 3, 'completion 0.90')];
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, mixed) }))).toEqual([]);
  });

  it('counts only moves inside the 7-day window and the future-skew allowance', () => {
    // Adverse streak entirely older than the window: retained tail, no evidence.
    const stale = [
      move(NOW_MS - BATCH_TUNING_WINDOW_MS - 3 * DAY, 3, 2, 'completion 0.50'),
      move(NOW_MS - BATCH_TUNING_WINDOW_MS - 2 * DAY, 2, 2, 'timeout'),
      move(NOW_MS - BATCH_TUNING_WINDOW_MS - DAY, 2, 2, 'batch slower than single'),
    ];
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, stale) }))).toEqual([]);
    // Two in-window adverse + one just past the skew ceiling: still under the bar.
    const skewed = [
      move(NOW_MS - 3 * DAY, 3, 2, 'completion 0.50'),
      move(NOW_MS - 2 * DAY, 2, 2, 'timeout'),
      move(NOW_MS + 2 * 60 * 1000, 2, 2, 'batch slower than single'),
    ];
    expect(cellsOf(tuningDoc({ claude: laneDoc(2, skewed) }))).toEqual([]);
    // A move inside the skew allowance still counts.
    const inside = [...skewed.slice(0, 2), move(NOW_MS + 30 * 1000, 2, 2, 'batch slower than single')];
    const cells = cellsOf(tuningDoc({ claude: laneDoc(2, inside) }));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.adverse).toBe(3);
  });

  it('treats grows and holds as non-adverse context inside the window', () => {
    const history = [
      move(NOW_MS - 6 * DAY, 4, 3, 'completion 0.40'),
      move(NOW_MS - 5 * DAY, 3, 2, 'completion 0.50'),
      move(NOW_MS - 4 * DAY, 2, 3, 'completion 0.90'), // grow: recovery context
      move(NOW_MS - 3 * DAY, 3, 2, 'timeout'),
      move(NOW_MS - 2 * DAY, 2, 2, 'hold completion 0.70'), // neutral hold
      move(NOW_MS - DAY, 2, 2, 'batch slower than single'),
    ];
    // Four adverse moves (two shrinks, the timeout, the slower level);
    // the grow and the neutral hold must not inflate the count, and the
    // adverse days span four distinct UTC dates.
    const cells = cellsOf(tuningDoc({ claude: laneDoc(2, history) }));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ adverse: 4, windowed: 6, days: 4 });
  });
});

describe('batchTuningBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'batch-tuning-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir holding queue/batch-tuning.json. */
  async function runsDir(name: string, tuning?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (tuning !== undefined) await writeFile(join(dir, 'queue', 'batch-tuning.json'), tuning);
    return dir;
  }

  it('emits one item per qualifying lane with the fleet evidence in the prompt', async () => {
    const dir = await runsDir('runs-pinned', tuningDoc({
      claude: laneDoc(2, pinnedHistory()),
      devin: laneDoc(8, [move(NOW_MS - DAY, 8, 8, 'hold completion 0.72')]), // healthy hold: silent
    }));
    const items = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'batch-tuning' });
    expect(item.id).toMatch(/^fleet-batch-tuning-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain("'claude'");
    expect(item.prompt).toContain('batch-tuning.json');
    expect(item.prompt).toContain('dispatchd.batch-tuning.v1');
    expect(item.prompt).toContain('batcher.tune');
    expect(item.prompt).toContain('MIN_SIZE');
    expect(item.prompt).toContain('3 adverse moves');
    expect(item.prompt).toContain('timeout');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt.length).toBeLessThanOrEqual(20_000);
  });

  it('emits nothing for a missing, unreadable or malformed tuning document', async () => {
    expect(await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: NOW })).toEqual([]);
    const malformed = await runsDir('runs-malformed', 'not json');
    expect(await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: malformed, now: NOW })).toEqual([]);
    const wrongSchema = await runsDir('runs-schema', tuningDoc({ claude: laneDoc(2, pinnedHistory()) }).replace(BATCH_TUNING_SCHEMA, 'other.v1'));
    expect(await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: wrongSchema, now: NOW })).toEqual([]);
  });

  it('emits nothing for another repository, and honours case-insensitive fleet names', async () => {
    const dir = await runsDir('runs-repo', tuningDoc({ claude: laneDoc(2, pinnedHistory()) }));
    expect(await batchTuningBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: NOW })).toEqual([]);
    const items = await batchTuningBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.repo).toBe('AshlrAI/Phantom');
  });

  it('derives a stable lane-keyed id so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', tuningDoc({ claude: laneDoc(2, pinnedHistory()) }));
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await batchTuningBacklogItems(opts);
    const second = await batchTuningBacklogItems(opts);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    // A different lane earns a different id.
    const other = await runsDir('runs-other-lane', tuningDoc({ devin: laneDoc(2, pinnedHistory()) }));
    const devinItems = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: other, now: NOW });
    expect(devinItems[0]!.id).not.toBe(first[0]!.id);
  });

  it('notes the off-contract floor when malformed rows were skipped', async () => {
    const doc = tuningDoc({
      claude: laneDoc(2, [...pinnedHistory(), { ts: 'soon', from: 2, to: 2, reason: 'timeout', members: 3 }]),
    });
    const dir = await runsDir('runs-malformed-rows', doc);
    const items = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('off-contract');
    expect(items[0]!.prompt).toContain('recorded floor');
  });

  it('honours the tuningPath override, ASHLR_RUNS_DIR precedence, and the item limit', async () => {
    const custom = join(home, 'custom-tuning.json');
    await writeFile(custom, tuningDoc({ claude: laneDoc(2, pinnedHistory()) }));
    const viaPath = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', tuningPath: custom, now: NOW });
    expect(viaPath).toHaveLength(1);

    const envDir = await runsDir('runs-env', tuningDoc({ devin: laneDoc(2, pinnedHistory()) }));
    process.env.ASHLR_RUNS_DIR = envDir;
    const viaEnv = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(viaEnv).toHaveLength(1);
    expect(viaEnv[0]!.title).toContain("'devin'");
    delete process.env.ASHLR_RUNS_DIR;

    const many = await runsDir('runs-many', tuningDoc({
      claude: laneDoc(2, pinnedHistory()),
      devin: laneDoc(2, pinnedHistory()),
      'codex-personal': laneDoc(2, pinnedHistory()),
    }));
    const limited = await batchTuningBacklogItems({ repo: 'ashlrai/phantom', runsDir: many, now: NOW, limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the real clock: the tuning moves must be fresh
    // at real now — epoch seconds inside the 7-day window.
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'queue'), { recursive: true });
    const realNow = Date.now();
    const history = [
      move(realNow - 5 * DAY, 3, 2, 'completion 0.50'),
      move(realNow - 3 * DAY, 2, 2, 'timeout'),
      move(realNow - DAY, 2, 2, 'batch slower than single'),
    ];
    await writeFile(join(runs, 'queue', 'batch-tuning.json'), tuningDoc({ claude: laneDoc(2, history, realNow) }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const tuningItems = first.items.filter((i) => i.id.startsWith('fleet-batch-tuning-'));
    expect(tuningItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(tuningItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-batch-tuning-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-batch-tuning-'))).toHaveLength(1);
  });
});
