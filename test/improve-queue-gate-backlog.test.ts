import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldQueueGateEvents,
  QUEUE_GATE_MIN_DAYS,
  QUEUE_GATE_MIN_ROWS,
  QUEUE_GATE_STARVED_DEPTH,
  QUEUE_GATE_TAIL_BYTES,
  QUEUE_GATE_WINDOW_HOURS,
  queueGateBacklogItems,
  queueGateCells,
} from '../src/core/improve/queue-gate-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One gate verdict line in the writer's shape (dispatchd.py queue_gate read → runs-root dispatch-events.log). */
function gateLine(body: string, msAgo: number): string {
  return `${stamp(msAgo)} QUEUE_GATE ${body}`;
}

const STARVED = (depth: number, msAgo: number, target = 8) =>
  gateLine(`allow=${Math.max(0, target - depth)} depth=${depth} target=${target} src=dispatchd`, msAgo);
const THIN = (depth: number, target: number, msAgo: number) =>
  gateLine(`allow=${target - depth} depth=${depth} target=${target} src=dispatchd`, msAgo);
const OPEN = (depth: number, target: number, msAgo: number) =>
  gateLine(`allow=${Math.max(0, target - depth)} depth=${depth} target=${target} src=dispatchd`, msAgo);
const BLIND = (msAgo: number) => gateLine('allow=0 depth=None target=None src=dispatchd', msAgo);
const DRIFT = (body: string, msAgo: number) => gateLine(body, msAgo);

/**
 * n rows of one gate state spread across `days` distinct UTC days
 * ending today — the recurring shape a sustained condition produces
 * (the gate emits one row per adapt tick).
 */
function gateSeries(kind: 'starved' | 'thin' | 'blind' | 'open', rowsPerDay: number, days: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rowsPerDay; i++) {
      const ago = d * DAY + i * 600_000;
      if (kind === 'starved') rows.push(STARVED(3 + (i % 4), ago));
      else if (kind === 'thin') rows.push(THIN(8 + (i % 2), 20, ago));
      else if (kind === 'blind') rows.push(BLIND(ago));
      else rows.push(OPEN(12, 16, ago));
    }
  }
  return rows;
}

describe('foldQueueGateEvents', () => {
  it('keeps only in-window QUEUE_GATE rows whose bodies parse under the pinned grammar', () => {
    const rows = [
      STARVED(3, 3_600_000),
      THIN(9, 20, 7_200_000),
      BLIND(5_000_000),
      OPEN(12, 16, 5_500_000), // well-formed, non-adverse: totals only
      OPEN(8, 8, 5_600_000), // allow=0 at target — the designed full state: totals only
      STARVED(3, QUEUE_GATE_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      STARVED(3, -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} QUEUE_GATE allow=soon depth=3 target=8 src=dispatchd`, // grammar miss — drift
      `${stamp(3_600_000)} QUEUE_GATE allow=1 depth=3`, // missing fields — drift
      `${stamp(3_600_000)} QUEUE_GATE`, // bare verb, no trailing space — not the event, skipped
      `${stamp(3_600_000)} QUEUE_GATE `, // verb with an empty body — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldQueueGateEvents(rows, NOW_MS, QUEUE_GATE_WINDOW_HOURS);

    const starved = fold.cells.find((c) => c.cellKey === 'starved');
    expect(starved).toMatchObject({ kind: 'starved', rows: 1, days: 1 });
    expect(starved!.depthMin).toBe(3);
    expect(starved!.depthMax).toBe(3);
    expect(starved!.targetMin).toBe(8);
    expect(starved!.allowMax).toBe(5);
    expect(starved!.samples).toEqual([]);

    const thin = fold.cells.find((c) => c.cellKey === 'thin');
    expect(thin).toMatchObject({ kind: 'thin', rows: 1 });
    expect(thin!.depthMin).toBe(9);
    expect(thin!.targetMax).toBe(20);

    const blind = fold.cells.find((c) => c.cellKey === 'blind');
    expect(blind).toMatchObject({ kind: 'blind', rows: 1 });
    expect(blind!.depthMin).toBeNull();
    expect(blind!.targetMin).toBeNull();
    expect(blind!.allowMax).toBe(0);

    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ kind: 'unrecognized', rows: 2 });
    expect(drift!.samples).toContain('allow=soon depth=3 target=8 src=dispatchd');
    expect(drift!.samples).toContain('allow=1 depth=3');

    // Every grammar-valid row counts as a tick; the two allow=0 rows
    // (one blind, one at-target) mark the designed-full share.
    expect(fold.totals).toEqual({ ticks: 5, allowZero: 2 });
    expect(fold.malformedLines).toBeGreaterThanOrEqual(2);
  });

  it('classifies the starved/thin boundary at the gate floor and half-target', () => {
    const rows = [
      STARVED(QUEUE_GATE_STARVED_DEPTH - 1, 3_600_000), // depth 7 < 8: starved
      STARVED(QUEUE_GATE_STARVED_DEPTH, 3_700_000), // depth 8 at floor target: open
      THIN(8, 17, 3_800_000), // 8*2 < 17: thin
      THIN(8, 16, 3_900_000), // 8*2 = 16 not < 16: open
      OPEN(20, 20, 4_000_000), // at target: open
    ].join('\n');
    const fold = foldQueueGateEvents(rows, NOW_MS, QUEUE_GATE_WINDOW_HOURS);
    expect(fold.cells.map((c) => c.cellKey).sort()).toEqual(['starved', 'thin']);
    expect(fold.cells.find((c) => c.cellKey === 'starved')!.rows).toBe(1);
    expect(fold.cells.find((c) => c.cellKey === 'thin')!.rows).toBe(1);
    expect(fold.totals.ticks).toBe(5);
  });

  it('treats blind rows as their own cell whatever the allow says', () => {
    const rows = [
      gateLine('allow=0 depth=None target=None src=dispatchd', 3_600_000),
      gateLine('allow=7 depth=None target=30 src=restock', 3_700_000), // a non-dispatchd src still parses
      gateLine('allow=0 depth=5 target=None src=dispatchd', 3_800_000), // half-blind is still blind
    ].join('\n');
    const fold = foldQueueGateEvents(rows, NOW_MS, QUEUE_GATE_WINDOW_HOURS);
    const blind = fold.cells.find((c) => c.cellKey === 'blind')!;
    expect(blind.rows).toBe(3);
    expect(blind.depthMin).toBe(5); // the one integer depth still tallies
    expect(blind.targetMin).toBe(30);
    expect(fold.totals.ticks).toBe(3);
    expect(fold.totals.allowZero).toBe(2);
  });

  it('bounds drift samples and keeps first/last seen ISO bounds', () => {
    const rows = [
      `${stamp(9_000_000)} QUEUE_GATE a gate verdict nobody shipped`,
      `${stamp(3_600_000)} QUEUE_GATE another drifted shape`,
      `${stamp(3_700_000)} QUEUE_GATE a gate verdict nobody shipped`,
    ].join('\n');
    const fold = foldQueueGateEvents(rows, NOW_MS, QUEUE_GATE_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.rows).toBe(3);
    expect(drift.samples).toEqual(['a gate verdict nobody shipped', 'another drifted shape']);
    expect(drift.firstSeen).not.toBeNull();
    expect(drift.lastSeen).not.toBeNull();
    expect(drift.firstSeen! < drift.lastSeen!).toBe(true);
  });
});

describe('queueGateCells', () => {
  it('emits each adverse kind on the recorded-tick bar across distinct UTC days', () => {
    for (const kind of ['starved', 'thin', 'blind'] as const) {
      const rows = gateSeries(kind, QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS);
      const cells = queueGateCells(foldQueueGateEvents(rows.join('\n'), NOW_MS, QUEUE_GATE_WINDOW_HOURS));
      expect(cells.map((c) => c.cellKey)).toEqual([kind]);
    }
  });

  it('does not emit a kind below the tick or day bars', () => {
    // Under the tick bar: two ticks is an ordinary blip.
    const few = [STARVED(3, 3_600_000), STARVED(4, DAY + 100_000)];
    expect(queueGateCells(foldQueueGateEvents(few.join('\n'), NOW_MS, QUEUE_GATE_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough ticks, one UTC day only — a single incident.
    const oneDay = gateSeries('starved', QUEUE_GATE_MIN_ROWS + 3, 1);
    expect(queueGateCells(foldQueueGateEvents(oneDay.join('\n'), NOW_MS, QUEUE_GATE_WINDOW_HOURS))).toEqual([]);
  });

  it('never emits open ticks and emits the drift cell on the same bars', () => {
    const open = gateSeries('open', QUEUE_GATE_MIN_ROWS * 2, QUEUE_GATE_MIN_DAYS + 1);
    expect(queueGateCells(foldQueueGateEvents(open.join('\n'), NOW_MS, QUEUE_GATE_WINDOW_HOURS))).toEqual([]);

    const rows = [
      ...gateSeries('starved', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...gateSeries('thin', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...Array.from({ length: QUEUE_GATE_MIN_ROWS * QUEUE_GATE_MIN_DAYS }, (_, i) =>
        DRIFT('a gate verdict nobody shipped', (i % QUEUE_GATE_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const cells = queueGateCells(foldQueueGateEvents(rows.join('\n'), NOW_MS, QUEUE_GATE_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['fleet:unrecognized', 'starved', 'thin']);
  });
});

describe('queueGateBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'queue-gate-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose root dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for starved verdicts recurring across days and names the depth range', async () => {
    const rows = [
      ...gateSeries('starved', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...gateSeries('open', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
    ];
    const dir = await runsDir('runs-starved', rows);
    const items = await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'queue-gate' });
    expect(item!.id).toMatch(/^fleet-queue-gate-[0-9a-f]{16}$/);
    expect(item!.title).toContain('minimum buffer');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('QUEUE_GATE');
    expect(item!.prompt).toContain('starved');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue_gate.read_gate');
    expect(item!.prompt).toContain('allow=0');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits items for thin and blind verdicts recurring across days', async () => {
    const rows = [
      ...gateSeries('thin', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...gateSeries('blind', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
    ];
    const dir = await runsDir('runs-thin-blind', rows);
    const items = await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title).sort();
    expect(titles[0]).toContain('blind');
    expect(titles[1]).toContain('half its gate target');
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits an item for unrecognized gate drift', async () => {
    const rows = Array.from({ length: QUEUE_GATE_MIN_ROWS * QUEUE_GATE_MIN_DAYS }, (_, i) =>
      DRIFT('a gate verdict nobody shipped', (i % QUEUE_GATE_MIN_DAYS) * DAY + i * 60_000));
    const dir = await runsDir('runs-drift', rows);
    const items = await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('a gate verdict nobody shipped');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is an ordinary blip, not a pattern.
    const quiet = [STARVED(3, 3_600_000), BLIND(7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Verdicts below the distinct-day bar.
    const oneDay = gateSeries('starved', QUEUE_GATE_MIN_ROWS + 2, 1);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // Open ticks alone never emit — the designed full state is context.
    const full = gateSeries('open', QUEUE_GATE_MIN_ROWS * 2, QUEUE_GATE_MIN_DAYS + 1);
    const dirFull = await runsDir('runs-full', full);
    expect(await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirFull, now: NOW })).toEqual([]);

    expect(await queueGateBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await queueGateBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = gateSeries('starved', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(QUEUE_GATE_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await queueGateBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...gateSeries('starved', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...gateSeries('thin', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
      ...gateSeries('blind', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await queueGateBacklogItems(opts);
    const second = await queueGateBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await queueGateBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends queue-gate items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), gateSeries('starved', QUEUE_GATE_MIN_ROWS, QUEUE_GATE_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-queue-gate-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-queue-gate-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-queue-gate-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
