import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLOUD_REFRESH_MIN_DAYS,
  CLOUD_REFRESH_MIN_PASSES,
  CLOUD_REFRESH_STALE_HOURS,
  CLOUD_REFRESH_WINDOW_HOURS,
  cloudRefreshBacklogItems,
  cloudRefreshCells,
  foldCloudRefreshPasses,
} from '../src/core/improve/cloud-refresh-backlog.js';
import type { CloudRefreshPassRow } from '../src/core/improve/cloud-refresh-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = CLOUD_REFRESH_WINDOW_HOURS * HOUR;
const STALE_MS = CLOUD_REFRESH_STALE_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-cloud-refresh-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-cloud-refresh.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One pass row in the writer's {v:1, at, state, signals[], detail, tallies} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
  checked?: number | null;
  updated?: number | null;
  tasks?: number | null;
  lookupsUnavailable?: number | null;
  unverified?: number | null;
  replaced?: number | null;
  writeFailed?: number | null;
} = {}): CloudRefreshPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'checked=4 updated=1 tasks=9') : spec.detail,
    checked: spec.checked === undefined ? 4 : spec.checked,
    updated: spec.updated === undefined ? 1 : spec.updated,
    tasks: spec.tasks === undefined ? 9 : spec.tasks,
    lookupsUnavailable: spec.lookupsUnavailable === undefined ? 0 : spec.lookupsUnavailable,
    unverified: spec.unverified === undefined ? 0 : spec.unverified,
    replaced: spec.replaced === undefined ? 0 : spec.replaced,
    writeFailed: spec.writeFailed === undefined ? 0 : spec.writeFailed,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): CloudRefreshPassRow[] {
  const rows = opts.rows ?? CLOUD_REFRESH_MIN_PASSES;
  const days = opts.days ?? CLOUD_REFRESH_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? 10 * 60_000; // the ten-minute cadence
  const out: CloudRefreshPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * 10 * 60_000,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      state: signal === 'pass-error' ? 'error' : 'degraded',
      checked: signal === 'pass-error' ? null : 4,
      updated: signal === 'pass-error' ? null : 1,
      tasks: signal === 'pass-error' ? null : 9,
      lookupsUnavailable: signal === 'pass-error' ? null : (signal === 'lookup-unavailable' ? 2 : 0),
      unverified: signal === 'pass-error' ? null : (signal === 'unverified' ? 1 : 0),
      replaced: signal === 'pass-error' ? null : (signal === 'replaced' ? 1 : 0),
      writeFailed: signal === 'pass-error' ? null : (signal === 'write-failed' ? 1 : 0),
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): CloudRefreshPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? 10 * 60_000;
  const out: CloudRefreshPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * 10 * 60_000, signals: [], detail: 'checked=4 updated=1 tasks=9' }));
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
  checked?: number | null;
  updated?: number | null;
  tasks?: number | null;
  lookupsUnavailable?: number | null;
  unverified?: number | null;
  replaced?: number | null;
  writeFailed?: number | null;
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'checked=4 updated=1 tasks=9'),
    checked: spec.checked === undefined ? 4 : spec.checked,
    updated: spec.updated === undefined ? 1 : spec.updated,
    tasks: spec.tasks === undefined ? 9 : spec.tasks,
    lookupsUnavailable: spec.lookupsUnavailable === undefined ? 0 : spec.lookupsUnavailable,
    unverified: spec.unverified === undefined ? 0 : spec.unverified,
    replaced: spec.replaced === undefined ? 0 : spec.replaced,
    writeFailed: spec.writeFailed === undefined ? 0 : spec.writeFailed,
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldCloudRefreshPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest row', () => {
    const rows = [
      ...signalSeries('lookup-unavailable', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 20 * 60_000, signals: ['write-failed'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['lookup-unavailable'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('lookup-unavailable');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    // The lookup-unavailable series' newest row beats the write-failed row.
    expect(fold.newest!.signals).toEqual(['lookup-unavailable']);
    expect(fold.stalled).toBe(false);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldCloudRefreshPasses([
      passRow({ signals: ['unverified', 'unverified', 'pass-error'] }),
    ], NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.cells.get('unverified')!.rows).toBe(1);
    expect(fold.cells.get('pass-error')!.rows).toBe(1);
  });

  it('flags a stall when the newest row outlives the staleness bound', () => {
    const rows = [
      // Every retained row is old — the refresh stopped journaling.
      ...signalSeries('lookup-unavailable', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: STALE_MS + 3 * HOUR }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(true);
    // The stalled refresh's cells are suppressed.
    expect(cloudRefreshCells(fold)).toEqual([]);
  });

  it('a fresh clean row proves the refresh alive — no stall', () => {
    const rows = [
      ...signalSeries('lookup-unavailable', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: 10 * 60_000 }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });

  it('never proves a stall from a far-future stamp', () => {
    const rows = [passRow({ atMs: NOW_MS + 10 * STALE_MS, signals: [] })];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });
});

describe('cloudRefreshCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldCloudRefreshPasses(
      signalSeries('unverified', { rows: CLOUD_REFRESH_MIN_PASSES, days: CLOUD_REFRESH_MIN_DAYS }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(cloudRefreshCells(recurring)).toHaveLength(1);

    const oneDay = foldCloudRefreshPasses(
      signalSeries('unverified', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(cloudRefreshCells(oneDay)).toEqual([]);

    const tooFew = foldCloudRefreshPasses(
      signalSeries('unverified', { rows: CLOUD_REFRESH_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(cloudRefreshCells(tooFew)).toEqual([]);
  });

  it('suppresses a cell whose signal a later clean pass superseded — the condition recovered', () => {
    const rows = [
      ...signalSeries('replaced', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
      // A fresh healthy pass lands after the adverse streak.
      passRow({ atMs: NOW_MS - 10 * 60_000, signals: [], detail: 'checked=4 updated=1 tasks=9' }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(cloudRefreshCells(fold)).toEqual([]);
    expect(fold.stalled).toBe(false);
  });

  it('keeps rotating failure modes reportable — a different signal on the newest row does not silence the others', () => {
    const rows = [
      // Interleaved adverse modes: each recurring, none cleanly recovered.
      ...signalSeries('lookup-unavailable', { rows: 3, days: 2, newestAgeMs: 30 * 60_000 }),
      ...signalSeries('write-failed', { rows: 3, days: 2, newestAgeMs: 10 * 60_000 }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    const cells = cloudRefreshCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['lookup-unavailable', 'write-failed']);
  });

  it('suppresses a recurring signal whose last sighting aged out of the recency bound', () => {
    const rows = [
      // The lookup-unavailable streak ended a day and a half ago; the
      // refresh stays alive failing a different way, so no clean row
      // marks recovery — only the recency bound can retire the old
      // signal.
      ...signalSeries('lookup-unavailable', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      passRow({ atMs: NOW_MS - 20 * 60_000, signals: ['write-failed'] }),
    ];
    const fold = foldCloudRefreshPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(cloudRefreshCells(fold)).toEqual([]);
  });
});

describe('cloudRefreshBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await cloudRefreshBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    await mkdir(journalPath, { recursive: true }); // a directory where the file should be
    const items = await cloudRefreshBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits one item per recurring signal with stable ids', async () => {
    const rows = [
      ...signalSeries('lookup-unavailable', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined, lookupsUnavailable: 2 })),
      ...signalSeries('pass-error', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: 'error', signals: r.signals, detail: r.detail ?? undefined, checked: null, updated: null, tasks: null, lookupsUnavailable: null, unverified: null, replaced: null, writeFailed: null })),
    ];
    await writeJournal(rows);
    const items = await cloudRefreshBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('lookups keep failing'))).toBe(true);
    expect(titles.some((t) => t.includes('throwing'))).toBe(true);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'improve-cloud-refresh' });
      expect(item.id).toMatch(/^improve-cloud-refresh-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('improve-cloud-refresh.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    // Stable ids across refreshes.
    const again = await cloudRefreshBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits a stall item when the newest row outlives the staleness bound — no hold gate exists', async () => {
    await writeJournal([
      ...signalSeries('lookup-unavailable', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })),
      ...okSeries({ rows: 2, newestAgeMs: STALE_MS + 2 * HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), state: 'ok', signals: [], detail: 'checked=4 updated=1 tasks=9' })),
    ]);
    const items = await cloudRefreshBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^improve-cloud-refresh-stall-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('stopped journaling');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    // The stall prompt names the designed silences — scheduler refusal
    // and a down server — since no unattended hold gates this tick.
    expect(items[0]!.prompt).toContain('ASHLR_CLOUD_AUTO');
  });

  it('stays quiet below the recurring bars and when the newest row recovered', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - 10 * 60_000), signals: ['unverified'] }),
      journalRow({ at: iso(NOW_MS - DAY), signals: ['unverified'] }),
      // Two rows is below CLOUD_REFRESH_MIN_PASSES even across two days.
    ]);
    expect(await cloudRefreshBacklogItems(base())).toEqual([]);

    // A recurring streak whose newest row is healthy emits nothing.
    await writeJournal([
      ...signalSeries('unverified', { rows: 3, days: 2, newestAgeMs: 40 * 60_000 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })),
      journalRow({ at: iso(NOW_MS - 10 * 60_000), state: 'ok', signals: [], detail: 'checked=4 updated=1 tasks=9' }),
    ]);
    expect(await cloudRefreshBacklogItems(base())).toEqual([]);
  });

  it('ignores rows outside the window, malformed lines and foreign shapes', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - WINDOW_MS - 2 * DAY), signals: ['unverified'] }),
      // Two fresh in-window rows — below the recurring bar — with the
      // newest well inside the staleness bound so no stall fires.
      journalRow({ at: iso(NOW_MS - 20 * 60_000), signals: ['unverified'] }),
      journalRow({ at: iso(NOW_MS - 10 * 60_000), signals: ['unverified'] }),
      '{not json',
      JSON.stringify({ v: 2, at: iso(NOW_MS), state: 'degraded', signals: ['unverified'] }),
      JSON.stringify({ v: 1, at: 'not-a-date', state: 'degraded', signals: ['unverified'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'bogus', signals: ['unverified'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'degraded', signals: 'not-an-array' }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'degraded', signals: ['x'.repeat(200)] }),
      // A tally field that is neither number nor null rejects the row.
      JSON.stringify({ v: 1, at: iso(NOW_MS), state: 'degraded', signals: ['unverified'], checked: 'four' }),
    ]);
    const items = await cloudRefreshBacklogItems(base());
    // Only the two in-window rows remain — below the bar, so quiet.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(
      signalSeries('replaced', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: r.state, signals: r.signals })));
    expect(await cloudRefreshBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
    expect(await cloudRefreshBacklogItems(base({ repo: '' }))).toEqual([]);
    expect(await cloudRefreshBacklogItems(base({ repo: 'phantom' }))).toHaveLength(1);
  });

  it('honors the item limit', async () => {
    const signals = ['lookup-unavailable', 'unverified', 'replaced', 'write-failed', 'pass-error'];
    const rows = signals.flatMap((signal) =>
      signalSeries(signal, { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), state: signal === 'pass-error' ? 'error' : 'degraded', signals: [signal] })));
    await writeJournal(rows);
    const items = await cloudRefreshBacklogItems(base({ limit: 2 }));
    expect(items).toHaveLength(2);
    const capped = await cloudRefreshBacklogItems(base({ limit: 100 }));
    expect(capped.length).toBeLessThanOrEqual(24);
    expect(capped.length).toBe(5);
  });
});
