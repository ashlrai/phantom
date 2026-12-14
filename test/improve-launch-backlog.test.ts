import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IMPROVE_LAUNCH_MIN_DAYS,
  IMPROVE_LAUNCH_MIN_PASSES,
  IMPROVE_LAUNCH_STALE_HOURS,
  IMPROVE_LAUNCH_WINDOW_HOURS,
  foldImproveLaunchPasses,
  improveLaunchBacklogItems,
  improveLaunchCells,
} from '../src/core/improve/improve-launch-backlog.js';
import type { ImproveLaunchPassRow } from '../src/core/improve/improve-launch-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = IMPROVE_LAUNCH_WINDOW_HOURS * HOUR;
const STALE_MS = IMPROVE_LAUNCH_STALE_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-improve-launch-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-launch-passes.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One pick row in the writer's {v:1, at, state, signals[], detail, launched, skipped} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
  launched?: number | null;
  skipped?: number | null;
} = {}): ImproveLaunchPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pick detail for ${signals[0]}` : 'launched=0 skipped=1 budget=1') : spec.detail,
    launched: spec.launched === undefined ? 0 : spec.launched,
    skipped: spec.skipped === undefined ? 1 : spec.skipped,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): ImproveLaunchPassRow[] {
  const rows = opts.rows ?? IMPROVE_LAUNCH_MIN_PASSES;
  const days = opts.days ?? IMPROVE_LAUNCH_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ImproveLaunchPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      state: signal === 'pass-error' ? 'error' : 'degraded',
      launched: null,
      skipped: null,
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): ImproveLaunchPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ImproveLaunchPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'launched=1 skipped=0' }));
  }
  return out.reverse();
}

/** Write raw journal lines (objects serialized) to the metrics path. */
async function writeJournal(lines: readonly unknown[]): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true });
  await writeFile(journalPath, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8');
}

/** A writer-shaped row object for journal files. */
function journalRow(spec: {
  at?: string;
  state?: string;
  signals?: string[];
  detail?: string;
  launched?: number | null;
  skipped?: number | null;
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'launched=0 skipped=1 budget=1'),
    launched: spec.launched === undefined ? 0 : spec.launched,
    skipped: spec.skipped === undefined ? 1 : spec.skipped,
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  held: () => false,
  ...over,
});

describe('foldImproveLaunchPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest row', () => {
    const rows = [
      ...signalSeries('skip:seat-unavailable', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['skip:checkout-failed'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['skip:seat-unavailable'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('skip:seat-unavailable');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    // The seat-unavailable series' newest row (NOW-1h) beats the
    // checkout-failed row (NOW-2h) — one producer, one newest.
    expect(fold.newest!.signals).toEqual(['skip:seat-unavailable']);
    expect(fold.stalled).toBe(false);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldImproveLaunchPasses([
      passRow({ signals: ['skip:auth', 'skip:auth', 'pass-error'] }),
    ], NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.cells.get('skip:auth')!.rows).toBe(1);
    expect(fold.cells.get('pass-error')!.rows).toBe(1);
  });

  it('flags a stall when the newest row outlives the staleness bound', () => {
    const rows = [
      // Every retained row is old — the pick stopped journaling.
      ...signalSeries('skip:timeout', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: STALE_MS + 3 * HOUR }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(true);
    // The stalled pick's cells are suppressed.
    expect(improveLaunchCells(fold)).toEqual([]);
  });

  it('a fresh clean row proves the pick alive — no stall', () => {
    const rows = [
      ...signalSeries('skip:timeout', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });

  it('never proves a stall from a far-future stamp', () => {
    const rows = [passRow({ atMs: NOW_MS + 10 * STALE_MS, signals: [] })];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });
});

describe('improveLaunchCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldImproveLaunchPasses(
      signalSeries('skip:rate-limited', { rows: IMPROVE_LAUNCH_MIN_PASSES, days: IMPROVE_LAUNCH_MIN_DAYS }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(improveLaunchCells(recurring)).toHaveLength(1);

    const oneDay = foldImproveLaunchPasses(
      signalSeries('skip:rate-limited', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(improveLaunchCells(oneDay)).toEqual([]);

    const tooFew = foldImproveLaunchPasses(
      signalSeries('skip:rate-limited', { rows: IMPROVE_LAUNCH_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(improveLaunchCells(tooFew)).toEqual([]);
  });

  it('suppresses a cell whose signal a later clean pick superseded — the condition recovered', () => {
    const rows = [
      ...signalSeries('skip:no-remote', { rows: 3, days: 2, newestAgeMs: 5 * HOUR }),
      // A fresh healthy pick lands after the adverse streak.
      passRow({ atMs: NOW_MS - HOUR, signals: [], detail: 'launched=1 skipped=0' }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(improveLaunchCells(fold)).toEqual([]);
    expect(fold.stalled).toBe(false);
  });

  it('keeps rotating failure modes reportable — a different signal on the newest row does not silence the others', () => {
    const rows = [
      // Interleaved adverse modes: each recurring, none cleanly recovered.
      ...signalSeries('skip:seat-unavailable', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...signalSeries('skip:checkout-failed', { rows: 3, days: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    const cells = improveLaunchCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['skip:checkout-failed', 'skip:seat-unavailable']);
  });

  it('suppresses a recurring signal whose last sighting aged out of the recency bound', () => {
    const rows = [
      // The seat-unavailable streak ended a day and a half ago; the
      // pick stays alive failing a different way, so no clean row
      // marks recovery — only the recency bound can retire the old
      // signal.
      ...signalSeries('skip:seat-unavailable', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['skip:checkout-failed'] }),
    ];
    const fold = foldImproveLaunchPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(improveLaunchCells(fold)).toEqual([]);
  });
});

describe('improveLaunchBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await improveLaunchBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    await mkdir(journalPath, { recursive: true }); // a directory where the file should be
    const items = await improveLaunchBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits one item per recurring signal with stable ids', async () => {
    const rows = [
      ...signalSeries('skip:seat-unavailable', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined, launched: r.launched, skipped: r.skipped })),
      ...signalSeries('pass-error', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: 'error', signals: r.signals, detail: r.detail ?? undefined, launched: null, skipped: null })),
    ];
    await writeJournal(rows);
    const items = await improveLaunchBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('seat unavailable'))).toBe(true);
    expect(titles.some((t) => t.includes('throwing'))).toBe(true);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'improve-launch' });
      expect(item.id).toMatch(/^improve-launch-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('improve-launch-passes.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    // Stable ids across refreshes.
    const again = await improveLaunchBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits a stall item when the newest row outlives the staleness bound', async () => {
    await writeJournal([
      ...signalSeries('skip:timeout', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined })),
      ...okSeries({ rows: 2, newestAgeMs: STALE_MS + 2 * HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: 'ok', signals: [], detail: 'launched=1 skipped=0' })),
    ]);
    const items = await improveLaunchBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^improve-launch-stall-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('stopped journaling');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('suppresses the stall item under an unattended hold — deliberate silence is expected', async () => {
    await writeJournal(
      signalSeries('skip:timeout', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })));
    expect(await improveLaunchBacklogItems(base({ held: () => true }))).toEqual([]);
    expect(await improveLaunchBacklogItems(base({ held: () => false }))).toHaveLength(1);
  });

  it('does not gate recurring signal cells — recorded degradation emits under a hold', async () => {
    await writeJournal(
      signalSeries('skip:auth', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })));
    const items = await improveLaunchBacklogItems(base({ held: () => true }));
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^improve-launch-[0-9a-f]{16}$/);
  });

  it('stays quiet below the recurring bars and when the newest row recovered', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - HOUR), signals: ['skip:unparsed'] }),
      journalRow({ at: iso(NOW_MS - DAY), signals: ['skip:unparsed'] }),
      // Two rows is below IMPROVE_LAUNCH_MIN_PASSES even across two days.
    ]);
    expect(await improveLaunchBacklogItems(base())).toEqual([]);

    // A recurring streak whose newest row is healthy emits nothing.
    await writeJournal([
      ...signalSeries('skip:unparsed', { rows: 3, days: 2, newestAgeMs: 4 * HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })),
      journalRow({ at: iso(NOW_MS - HOUR), state: 'ok', signals: [], detail: 'launched=1 skipped=0' }),
    ]);
    expect(await improveLaunchBacklogItems(base())).toEqual([]);
  });

  it('ignores rows outside the window, malformed lines and foreign shapes', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - WINDOW_MS - 2 * DAY), signals: ['skip:unparsed'] }),
      // Two fresh in-window rows — below the recurring bar — with the
      // newest well inside the staleness bound so no stall fires.
      journalRow({ at: iso(NOW_MS - 2 * HOUR), signals: ['skip:unparsed'] }),
      journalRow({ at: iso(NOW_MS - HOUR), signals: ['skip:unparsed'] }),
      '{not json',
      JSON.stringify({ v: 2, at: iso(NOW_MS), state: 'degraded', signals: ['skip:unparsed'] }),
      JSON.stringify({ v: 1, at: 'not-a-date', state: 'degraded', signals: ['skip:unparsed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'bogus', signals: ['skip:unparsed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'degraded', signals: 'not-an-array' }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'degraded', signals: ['x'.repeat(200)] }),
    ]);
    const items = await improveLaunchBacklogItems(base());
    // Only the two in-window rows remain — below the bar, so quiet.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(
      signalSeries('skip:not-enabled', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })));
    expect(await improveLaunchBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
    expect(await improveLaunchBacklogItems(base({ repo: '' }))).toEqual([]);
    expect(await improveLaunchBacklogItems(base({ repo: 'phantom' }))).toHaveLength(1);
  });

  it('honors the item limit', async () => {
    const signals = ['skip:seat-unavailable', 'skip:auth', 'skip:not-enabled', 'skip:rate-limited', 'skip:no-remote', 'pass-error'];
    const rows = signals.flatMap((signal) =>
      signalSeries(signal, { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: signal === 'pass-error' ? 'error' : 'degraded', signals: [signal] })));
    await writeJournal(rows);
    const items = await improveLaunchBacklogItems(base({ limit: 2 }));
    expect(items).toHaveLength(2);
    const capped = await improveLaunchBacklogItems(base({ limit: 100 }));
    expect(capped.length).toBeLessThanOrEqual(24);
    expect(capped.length).toBe(6);
  });
});
