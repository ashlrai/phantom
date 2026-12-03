import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SELF_SUPPLY_MIN_DAYS,
  SELF_SUPPLY_MIN_DRIFT_ROWS,
  SELF_SUPPLY_MIN_GAP_ROWS,
  SELF_SUPPLY_MIN_GAP_SHARE,
  SELF_SUPPLY_TAIL_BYTES,
  SELF_SUPPLY_WINDOW_HOURS,
  foldSelfSupplyEvents,
  selfSupplyBacklogItems,
  selfSupplyCells,
} from '../src/core/improve/self-supply-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One self-supply verdict line in the writer's shape (self-supply.py log_events → runs-root dispatch-events.log). */
function supplyLine(lane: string, free: number, added: number, msAgo: number): string {
  return `${stamp(msAgo)} SELF_SUPPLY ${lane} free=${free} added=${added}`;
}
const UNFILLED = (lane: string, free: number, msAgo: number) => supplyLine(lane, free, 0, msAgo);
const UNDERFILLED = (lane: string, free: number, added: number, msAgo: number) => supplyLine(lane, free, added, msAgo);
const FILLED = (lane: string, free: number, msAgo: number) => supplyLine(lane, free, free, msAgo);
const DRIFT = (body: string, msAgo: number) => `${stamp(msAgo)} ${body}`;

/**
 * n unfilled runs (added=0) for `lane` spread across `days` distinct
 * UTC days ending today — the recurring shape a chronically dry feed
 * produces (the feeder logs one line per lane per --apply run).
 */
function unfilledSeries(lane: string, free: number, rows: number, days: number): string[] {
  const out: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < Math.ceil(rows / days); i++) {
      if (out.length >= rows) break;
      out.push(UNFILLED(lane, free, d * DAY + i * 600_000));
    }
  }
  return out;
}

describe('foldSelfSupplyEvents', () => {
  it('parses SELF_SUPPLY rows into per-lane fill classes and skips non-family lines', () => {
    const rows = [
      UNFILLED('fast', 4, 3_600_000),
      UNDERFILLED('fast', 6, 2, 7_200_000), // 0 < added < free — underfilled
      FILLED('fast', 3, DAY + 3_600_000), // added === free — filled
      UNFILLED('devin', 5, 3_800_000),
      UNFILLED('fast', 4, SELF_SUPPLY_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      UNFILLED('fast', 4, -3_600_000), // future timestamp
      `${stamp(3_600_000)} SELF_SUPPLY`, // bare family token — malformed
      `${stamp(3_600_000)} SELF_SUPPLY `, // family prefix, empty body — malformed
      `${stamp(3_600_000)} SELF_SUPPLYfast free=1 added=0`, // lookalike prefix — not the family
      `${stamp(3_600_000)} SELF_SUPPLY fast free=1 added=0 extra=1`, // trailing field — drift
      `${stamp(3_600_000)} SELF_SUPPLY Fast free=1 added=0`, // uppercase lane — drift
      `${stamp(3_600_000)} SELF_SUPPLY fast free=-1 added=0`, // negative count — drift
      `${stamp(3_600_000)} SELF_SUPPLY fast free=1 added=x`, // non-integer — drift
      `${stamp(3_600_000)} codex-local unhealthy (http://127.0.0.1:8123/v1/models); codex-local jobs requeued this tick`, // other feed's lowercase line — skipped
      `${stamp(3_600_000)} SLOTS fast 4->2 disk gate halve`, // uppercase verb — another feed
      'not an event line',
      '',
    ].join('\n');
    const fold = foldSelfSupplyEvents(rows, NOW_MS, SELF_SUPPLY_WINDOW_HOURS);

    const fast = fold.cells.find((c) => c.cellKey.startsWith('fast:'));
    expect(fast).toMatchObject({ kind: 'unfilled', runs: 3, unfilled: 1, underfilled: 1, filled: 1 });
    expect(fast!.freeTotal).toBe(4 + 6 + 3);
    expect(fast!.addedTotal).toBe(0 + 2 + 3);
    expect(fast!.maxFree).toBe(6);
    expect(fast!.days).toBe(2);
    expect(fast!.samples).toEqual([]);

    const devin = fold.cells.find((c) => c.cellKey.startsWith('devin:'));
    expect(devin).toMatchObject({ kind: 'unfilled', runs: 1, unfilled: 1 });

    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ kind: 'unrecognized', runs: 4 });
    expect(drift!.samples.length).toBeGreaterThan(0);

    // Fleet tallies count only parsed typed rows.
    expect(fold.fleetRuns).toBe(4);
    expect(fold.fleetFreeTotal).toBe(4 + 6 + 3 + 5);
    expect(fold.fleetAddedTotal).toBe(0 + 2 + 3 + 0);
    // Two bare/empty family rows are malformed; the drift and non-family rows are not malformed accounting.
    expect(fold.malformedLines).toBe(2);
  });

  it('classifies a lane whose gaps split between total and partial fills under its dominant kind', () => {
    const rows = [
      UNFILLED('fast', 4, 3_600_000),
      UNDERFILLED('fast', 6, 2, 7_200_000),
      UNFILLED('fast', 4, DAY + 3_600_000),
      UNDERFILLED('fast', 6, 3, DAY + 7_200_000),
    ].join('\n');
    const fold = foldSelfSupplyEvents(rows, NOW_MS, SELF_SUPPLY_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey.startsWith('fast:'))!;
    // Tie between unfilled and underfilled — unfilled wins (the sharper signal).
    expect(cell.kind).toBe('unfilled');
    expect(cell.unfilled).toBe(2);
    expect(cell.underfilled).toBe(2);
    expect(cell.filled).toBe(0);
  });

  it('emits no cell for a lane that always fills its observed gap', () => {
    const rows = [FILLED('fast', 4, 3_600_000), FILLED('fast', 4, DAY + 3_600_000)].join('\n');
    const fold = foldSelfSupplyEvents(rows, NOW_MS, SELF_SUPPLY_WINDOW_HOURS);
    expect(fold.cells).toEqual([]);
    // The runs still count toward the fleet tallies — a fed lane is context, not a gap.
    expect(fold.fleetRuns).toBe(2);
  });

  it('bounds drift samples and keeps first/last seen ISO bounds', () => {
    const rows = [
      `${stamp(9_000_000)} SELF_SUPPLY odd drift one`,
      `${stamp(3_600_000)} SELF_SUPPLY odd drift two`,
      `${stamp(3_700_000)} SELF_SUPPLY odd drift one`,
      ...Array.from({ length: 5 }, (_, i) => UNFILLED('fast', 3 + i, 4_000_000 + i * 1000)),
    ];
    const fold = foldSelfSupplyEvents(rows.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.runs).toBe(3);
    expect(drift.samples).toEqual(['SELF_SUPPLY odd drift one', 'SELF_SUPPLY odd drift two']);
    const fast = fold.cells.find((c) => c.cellKey.startsWith('fast:'))!;
    expect(fast.firstSeen! < fast.lastSeen!).toBe(true);
  });
});

describe('selfSupplyCells', () => {
  it('emits a lane cell when its gap runs reach the row bar as a large enough share across distinct days', () => {
    const rows = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS);
    const cells = selfSupplyCells(foldSelfSupplyEvents(rows.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['fast:unfilled']);
    expect(cells[0]!.kind).toBe('unfilled');
  });

  it('does not emit below the gap-row, share or day bars', () => {
    // Under the gap-row bar: a few idle misses is ordinary slack.
    const few = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS - 1, SELF_SUPPLY_MIN_DAYS);
    expect(selfSupplyCells(foldSelfSupplyEvents(few.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough gap runs, one UTC day only — a single incident.
    const oneDay = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS + 4, 1);
    expect(selfSupplyCells(foldSelfSupplyEvents(oneDay.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS))).toEqual([]);

    // Under the share bar: the lane fills most runs — occasional gaps are not a pattern.
    // Enough filled runs that the gap share drops below SELF_SUPPLY_MIN_GAP_SHARE.
    const filledRuns = Math.ceil(SELF_SUPPLY_MIN_GAP_ROWS / SELF_SUPPLY_MIN_GAP_SHARE);
    const mostlyFed = [
      ...unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS),
      ...Array.from({ length: filledRuns }, (_, i) => FILLED('fast', 4, DAY * 2 + i * 60_000)),
    ];
    const foldFed = foldSelfSupplyEvents(mostlyFed.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS);
    const fedCell = foldFed.cells.find((c) => c.cellKey.startsWith('fast:'))!;
    expect(fedCell.unfilled).toBe(SELF_SUPPLY_MIN_GAP_ROWS);
    expect(selfSupplyCells(foldFed)).toEqual([]);
  });

  it('emits the underfilled kind when partial fills dominate the lane', () => {
    const rows = Array.from({ length: SELF_SUPPLY_MIN_GAP_ROWS }, (_, i) =>
      UNDERFILLED('omlx', 8, 2, (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 30_000));
    const cells = selfSupplyCells(foldSelfSupplyEvents(rows.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['omlx:underfilled']);
    expect(cells[0]!.kind).toBe('underfilled');
  });

  it('emits the drift cell on the generic row/day bars and never emits filled lanes alone', () => {
    const launchesOnly = [FILLED('fast', 4, 3_600_000), FILLED('fast', 4, DAY + 3_600_000)];
    expect(selfSupplyCells(foldSelfSupplyEvents(launchesOnly.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS))).toEqual([]);

    const rows = [
      ...unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS),
      ...Array.from({ length: SELF_SUPPLY_MIN_DRIFT_ROWS * SELF_SUPPLY_MIN_DAYS }, (_, i) =>
        DRIFT('SELF_SUPPLY odd drift', (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const cells = selfSupplyCells(foldSelfSupplyEvents(rows.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['fast:unfilled', 'fleet:unrecognized']);
  });

  it('keeps the share honest when a lane splits its misses between total and partial fills', () => {
    // 6 unfilled + 6 underfilled, no fills — every run is a gap, so the
    // total-gap gate fires even though each class alone sits under the row bar.
    const rows = [
      ...unfilledSeries('fast', 4, 6, SELF_SUPPLY_MIN_DAYS),
      ...Array.from({ length: 6 }, (_, i) => UNDERFILLED('fast', 6, 2, (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 90_000 + 30_000)),
    ];
    const cells = selfSupplyCells(foldSelfSupplyEvents(rows.join('\n'), NOW_MS, SELF_SUPPLY_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['fast:unfilled']);
  });
});

describe('selfSupplyBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'self-supply-backlog-'));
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

  it('emits an item for a lane whose supply gaps recur across days and quotes the gap and fleet context', async () => {
    const rows = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS);
    const dir = await runsDir('runs-unfilled', rows);
    const items = await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'self-supply' });
    expect(item!.id).toMatch(/^fleet-self-supply-[0-9a-f]{16}$/);
    expect(item!.title).toContain('idle lane capacity');
    expect(item!.title).toContain('fast');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('SELF_SUPPLY');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('self-supply.py');
    expect(item!.prompt).toContain("'fast'");
    expect(item!.prompt).toContain('added nothing');
    expect(item!.prompt).toContain('lower bound');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('truncated at the bounded read');
  });

  it('emits an item for an underfilled lane and names the partial-fill hunt', async () => {
    const rows = Array.from({ length: SELF_SUPPLY_MIN_GAP_ROWS }, (_, i) =>
      UNDERFILLED('omlx', 8, 2, (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 30_000));
    const dir = await runsDir('runs-underfilled', rows);
    const items = await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('partially filling');
    expect(items[0]!.prompt).toContain('fewer lines than the observed gap');
  });

  it('emits an item for SELF_SUPPLY drift recurring across days', async () => {
    const rows = Array.from({ length: SELF_SUPPLY_MIN_DRIFT_ROWS * SELF_SUPPLY_MIN_DAYS }, (_, i) =>
      DRIFT('SELF_SUPPLY odd drift', (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 60_000));
    const dir = await runsDir('runs-drift', rows);
    const items = await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('SELF_SUPPLY odd drift');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of gap runs is ordinary slack, not a pattern.
    const quiet = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS - 1, SELF_SUPPLY_MIN_DAYS);
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // A lane that always fills its gap never emits.
    const fed = [FILLED('fast', 4, 3_600_000), FILLED('fast', 4, DAY + 3_600_000)];
    const dirFed = await runsDir('runs-fed', fed);
    expect(await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirFed, now: NOW })).toEqual([]);

    expect(await selfSupplyBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await selfSupplyBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(SELF_SUPPLY_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await selfSupplyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('truncated at the bounded read'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS),
      ...Array.from({ length: SELF_SUPPLY_MIN_GAP_ROWS }, (_, i) =>
        UNDERFILLED('omlx', 8, 2, (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 30_000)),
      ...Array.from({ length: SELF_SUPPLY_MIN_DRIFT_ROWS * SELF_SUPPLY_MIN_DAYS }, (_, i) =>
        DRIFT('SELF_SUPPLY odd drift', (i % SELF_SUPPLY_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await selfSupplyBacklogItems(opts);
    const second = await selfSupplyBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await selfSupplyBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends self-supply items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), unfilledSeries('fast', 4, SELF_SUPPLY_MIN_GAP_ROWS, SELF_SUPPLY_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-self-supply-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-self-supply-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-self-supply-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
