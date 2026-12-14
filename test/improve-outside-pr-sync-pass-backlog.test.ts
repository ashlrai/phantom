import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OUTSIDE_PR_SYNC_MIN_DAYS,
  OUTSIDE_PR_SYNC_MIN_PASSES,
  OUTSIDE_PR_SYNC_STALE_HOURS,
  OUTSIDE_PR_SYNC_WINDOW_HOURS,
  foldOutsidePrSyncPasses,
  outsidePrSyncCells,
  outsidePrSyncPassBacklogItems,
} from '../src/core/improve/outside-pr-sync-pass-backlog.js';
import type { OutsidePrSyncPassRow } from '../src/core/improve/outside-pr-sync-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = OUTSIDE_PR_SYNC_WINDOW_HOURS * HOUR;
const STALE_MS = OUTSIDE_PR_SYNC_STALE_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-outside-pr-sync-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-outside-pr-syncs.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One pass row in the writer's {v:1, at, state, signals[], detail} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
} = {}): OutsidePrSyncPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'journal=read source=healthy appended=0 closures=0 scan=yes seen=3 truncated=no') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): OutsidePrSyncPassRow[] {
  const rows = opts.rows ?? OUTSIDE_PR_SYNC_MIN_PASSES;
  const days = opts.days ?? OUTSIDE_PR_SYNC_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: OutsidePrSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      state: signal === 'pass-error' ? 'error' : 'degraded',
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): OutsidePrSyncPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: OutsidePrSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'journal=read source=healthy appended=0 closures=0 scan=yes seen=3 truncated=no' }));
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
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'journal=read source=healthy appended=0 closures=0 scan=yes seen=3 truncated=no'),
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

describe('foldOutsidePrSyncPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest row', () => {
    const rows = [
      ...signalSeries('gh-missing', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['journal-truncated'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['gh-missing'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('gh-missing');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    // The gh-missing series' newest row (NOW-1h) beats the
    // journal-truncated row (NOW-2h) — one producer, one newest.
    expect(fold.newest!.signals).toEqual(['gh-missing']);
    expect(fold.stalled).toBe(false);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldOutsidePrSyncPasses([
      passRow({ signals: ['gh-missing', 'gh-missing', 'pass-error'] }),
    ], NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.cells.get('gh-missing')!.rows).toBe(1);
    expect(fold.cells.get('pass-error')!.rows).toBe(1);
  });

  it('flags a stall when the newest row outlives the staleness bound', () => {
    const rows = [
      // Every retained row is old — the sync stopped journaling.
      ...signalSeries('append-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: STALE_MS + 3 * HOUR }),
    ];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(true);
    // The stalled sync's cells are suppressed.
    expect(outsidePrSyncCells(fold)).toEqual([]);
  });

  it('a fresh clean row proves the sync alive — no stall', () => {
    const rows = [
      ...signalSeries('append-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });

  it('never proves a stall from a far-future stamp', () => {
    const rows = [passRow({ atMs: NOW_MS + 10 * STALE_MS, signals: [] })];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalled).toBe(false);
  });
});

describe('outsidePrSyncCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldOutsidePrSyncPasses(
      signalSeries('journal-unreadable', { rows: OUTSIDE_PR_SYNC_MIN_PASSES, days: OUTSIDE_PR_SYNC_MIN_DAYS }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outsidePrSyncCells(recurring)).toHaveLength(1);

    const oneDay = foldOutsidePrSyncPasses(
      signalSeries('journal-unreadable', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outsidePrSyncCells(oneDay)).toEqual([]);

    const tooFew = foldOutsidePrSyncPasses(
      signalSeries('journal-unreadable', { rows: OUTSIDE_PR_SYNC_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outsidePrSyncCells(tooFew)).toEqual([]);
  });

  it('suppresses a signal a clean pass has superseded', () => {
    const rows = [
      ...signalSeries('gh-missing', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(outsidePrSyncCells(fold)).toEqual([]);
  });

  it('ages a signal out of currency once its last sighting passes the recency bound', () => {
    const rows = [
      ...signalSeries('gh-missing', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      // The sync kept running clean — no signal-free row carries the signal,
      // but the signal itself is too old to still be current.
      ...okSeries({ rows: 3, newestAgeMs: HOUR }),
    ];
    const fold = foldOutsidePrSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(outsidePrSyncCells(fold)).toEqual([]);
  });
});

describe('outsidePrSyncPassBacklogItems', () => {
  it('emits one item per recurring signal with stable ids, prompts and metadata', async () => {
    await writeJournal([
      ...signalSeries('gh-missing', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('journal-truncated', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await outsidePrSyncPassBacklogItems(base());
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.startsWith('outside-pr-sync-'))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(items.every((i) => i.priority === 3 && i.area === 'outside-pr-sync' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const gh = items.find((i) => i.title.includes('without gh'))!;
    expect(gh.prompt).toContain('gh-missing');
    expect(gh.prompt).toContain('improve-outside-pr-syncs.jsonl');
    expect(gh.prompt).toContain('outside-pr-sync-pass-journal.ts');
    const truncated = items.find((i) => i.title.includes('truncated'))!;
    expect(truncated.prompt).toContain('journal-truncated');
  });

  it('emits a stall item when the newest row outlives the bound, gated on the hold', async () => {
    // Every retained row is old — the sync stopped journaling days ago.
    const old = NOW_MS - (STALE_MS + 26 * HOUR);
    await writeJournal([
      journalRow({ at: iso(old - DAY), state: 'ok', signals: [], detail: 'journal=read source=healthy' }),
      journalRow({ at: iso(old), state: 'degraded', signals: ['append-failed'], detail: 'journal=error' }),
    ]);
    const items = await outsidePrSyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('outside-pr-sync-stall-')).toBe(true);
    expect(items[0]!.title).toContain('stopped journaling');
    expect(items[0]!.prompt).toContain('gone quiet');

    // Under an unattended hold the same silence is expected, not a stall.
    const held = await outsidePrSyncPassBacklogItems(base({ held: () => true }));
    expect(held).toEqual([]);
  });

  it('emits nothing below the bars, on a missing journal, or for another repository', async () => {
    // Below the bars: two adverse rows on one UTC day.
    await writeJournal(signalSeries('gh-missing', { rows: 2, days: 1 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await outsidePrSyncPassBacklogItems(base())).toEqual([]);

    // Missing journal — no pass has ever been recorded.
    await rm(journalPath, { force: true });
    expect(await outsidePrSyncPassBacklogItems(base())).toEqual([]);

    // Another repository never inherits this install's evidence.
    await writeJournal(signalSeries('gh-missing', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await outsidePrSyncPassBacklogItems(base({ repo: 'ashlrai/other' }))).toEqual([]);
    expect(await outsidePrSyncPassBacklogItems(base({ repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits the degraded-source item alone when the journal cannot be read', async () => {
    // A directory at the journal path reads as not-file/unreadable, never as evidence.
    await mkdir(journalPath, { recursive: true });
    const items = await outsidePrSyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('outside-pr-sync-degraded-')).toBe(true);
    expect(items[0]!.prompt).toContain('cannot be read');
  });

  it('suppresses cells the newest clean pass supersedes and scrubs journal strings', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    // Adverse rows all predate the clean rows — recovery is proven, and
    // the cell would otherwise still be inside the recency bound.
    const dirty = signalSeries('gh-missing', { rows: 3, days: 2, newestAgeMs: 5 * HOUR });
    const rows = [
      ...dirty.map((r, i) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals,
        detail: i === 0 ? `gh probe saw ${token}` : `detail ${i}`,
      })),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: 'ok', signals: [], detail: 'journal=read source=healthy',
      })),
    ];
    await writeJournal(rows);
    expect(await outsidePrSyncPassBacklogItems(base())).toEqual([]);

    // A still-current cell scrubs the token out of the emitted prompt.
    await writeJournal(dirty.map((r, i) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
      detail: i === 0 ? `gh probe saw ${token}` : `detail ${i}`,
    })));
    const items = await outsidePrSyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    await writeJournal(signalSeries('pass-error', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: 'error', signals: r.signals, detail: 'threw',
    })));
    const opts = base();
    const first = await outsidePrSyncPassBacklogItems(opts);
    const second = await outsidePrSyncPassBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});
