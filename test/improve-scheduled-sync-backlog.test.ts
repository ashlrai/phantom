import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SCHEDULED_SYNC_MIN_DAYS,
  SCHEDULED_SYNC_MIN_PASSES,
  SCHEDULED_SYNC_STALE_HOURS,
  SCHEDULED_SYNC_WINDOW_HOURS,
  foldScheduledSyncPasses,
  scheduledSyncBacklogItems,
  scheduledSyncCells,
} from '../src/core/improve/scheduled-sync-backlog.js';
import type { ScheduledSyncPassRow } from '../src/core/improve/scheduled-sync-backlog.js';
import type { ScheduledSyncKind } from '../src/core/improve/scheduled-sync-pass-journal.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = SCHEDULED_SYNC_WINDOW_HOURS * HOUR;
const STALE_MS = SCHEDULED_SYNC_STALE_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-scheduled-sync-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-scheduled-syncs.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One pass row in the writer's {v:1, at, sync, state, signals[], detail, intact} shape, projected. */
function passRow(spec: {
  atMs?: number;
  sync?: ScheduledSyncKind;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
  intact?: boolean | null;
} = {}): ScheduledSyncPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    sync: spec.sync ?? 'bets-score',
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'reason=no-launched-bets') : spec.detail,
    intact: spec.intact === undefined ? true : spec.intact,
  };
}

/** `count` adverse rows for `sync` carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(sync: ScheduledSyncKind, signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): ScheduledSyncPassRow[] {
  const rows = opts.rows ?? SCHEDULED_SYNC_MIN_PASSES;
  const days = opts.days ?? SCHEDULED_SYNC_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ScheduledSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      sync,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      intact: signal === 'gate-unreadable' ? false : true,
      state: signal === 'pass-error' ? 'error' : 'degraded',
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows for `sync`, newest `newestAgeMs` before now. */
function okSeries(sync: ScheduledSyncKind, opts: { rows?: number; newestAgeMs?: number } = {}): ScheduledSyncPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ScheduledSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, sync, signals: [], detail: 'reason=no-launched-bets' }));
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
  sync?: ScheduledSyncKind;
  state?: string;
  signals?: string[];
  detail?: string;
  intact?: boolean | null;
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    sync: spec.sync ?? 'bets-score',
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'reason=no-launched-bets'),
    intact: spec.intact === undefined ? true : spec.intact,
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

describe('foldScheduledSyncPasses', () => {
  it('folds adverse rows per (sync, signal) inside the window and tracks newest per sync', () => {
    const rows = [
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, sync: 'loop-report', signals: ['write-failed'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, sync: 'bets-score', signals: ['score-failed'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, sync: 'ci-metrics', signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('bets-score:score-failed');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    expect(fold.newestBySync.get('bets-score')!.signals).toEqual(['score-failed']);
    expect(fold.newestBySync.get('loop-report')!.signals).toEqual(['write-failed']);
    expect(fold.stalls).toEqual([]);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldScheduledSyncPasses([
      passRow({ signals: ['score-failed', 'score-failed', 'gate-unreadable'] }),
    ], NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.cells.get('bets-score:score-failed')!.rows).toBe(1);
    expect(fold.cells.get('bets-score:gate-unreadable')!.rows).toBe(1);
  });

  it('flags a stall when a sync\'s newest row outlives the staleness bound', () => {
    const rows = [
      ...signalSeries('ci-metrics', 'compute-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries('bets-score', { newestAgeMs: HOUR }),
    ];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalls).toHaveLength(1);
    expect(fold.stalls[0]!.sync).toBe('ci-metrics');
    expect(fold.stalls[0]!.ageMs).toBeGreaterThan(STALE_MS);
    // The stalled sync's cells are suppressed; the live sync has none anyway.
    expect(scheduledSyncCells(fold)).toEqual([]);
  });

  it('never proves a stall from a far-future stamp', () => {
    const rows = [passRow({ atMs: NOW_MS + 10 * STALE_MS, sync: 'bets-score', signals: [] })];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalls).toEqual([]);
  });
});

describe('scheduledSyncCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldScheduledSyncPasses(
      signalSeries('loop-report', 'write-failed', { rows: SCHEDULED_SYNC_MIN_PASSES, days: SCHEDULED_SYNC_MIN_DAYS }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(scheduledSyncCells(recurring)).toHaveLength(1);

    const oneDay = foldScheduledSyncPasses(
      signalSeries('loop-report', 'write-failed', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(scheduledSyncCells(oneDay)).toEqual([]);

    const tooFew = foldScheduledSyncPasses(
      signalSeries('loop-report', 'write-failed', { rows: SCHEDULED_SYNC_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(scheduledSyncCells(tooFew)).toEqual([]);
  });

  it('suppresses a cell whose signal a later clean pass superseded — the condition recovered', () => {
    const rows = [
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2, newestAgeMs: 5 * HOUR }),
      // A fresh healthy pass lands after the adverse streak.
      passRow({ atMs: NOW_MS - HOUR, sync: 'bets-score', signals: [], detail: 'reason=no-launched-bets' }),
    ];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(scheduledSyncCells(fold)).toEqual([]);
    expect(fold.stalls).toEqual([]);
  });

  it('keeps rotating failure modes reportable — a different signal on the newest row does not silence the others', () => {
    const rows = [
      // Interleaved adverse modes: each recurring, none cleanly recovered.
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...signalSeries('bets-score', 'gate-unreadable', { rows: 3, days: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    const cells = scheduledSyncCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['gate-unreadable', 'score-failed']);
  });

  it('suppresses a recurring signal whose last sighting aged out of the recency bound', () => {
    const rows = [
      // The score-failed streak ended a day and a half ago; the sync
      // stays alive failing a different way, so no clean pass marks
      // recovery — only the recency bound can retire the old signal.
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      passRow({ atMs: NOW_MS - 2 * HOUR, sync: 'bets-score', signals: ['gate-unreadable'] }),
    ];
    const fold = foldScheduledSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(scheduledSyncCells(fold)).toEqual([]);
  });
});

describe('scheduledSyncBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await scheduledSyncBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    await mkdir(journalPath, { recursive: true }); // a directory where the file should be
    const items = await scheduledSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits one item per recurring (sync, signal) with stable ids', async () => {
    const rows = [
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals, detail: r.detail ?? undefined, intact: r.intact })),
      ...signalSeries('ci-metrics', 'pass-error', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, state: 'error', signals: r.signals, detail: r.detail ?? undefined, intact: null })),
    ];
    await writeJournal(rows);
    const items = await scheduledSyncBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('bet-scoring') && t.includes('score-failed'))).toBe(true);
    expect(titles.some((t) => t.includes('CI-metrics') && t.includes('throwing'))).toBe(true);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'scheduled-sync' });
      expect(item.id).toMatch(/^scheduled-sync-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('improve-scheduled-syncs.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    // Stable ids across refreshes.
    const again = await scheduledSyncBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits a per-sync stall item when the newest row outlives the staleness bound', async () => {
    await writeJournal([
      ...signalSeries('loop-report', 'write-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals, detail: r.detail ?? undefined })),
      ...okSeries('bets-score', { newestAgeMs: HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: [], detail: 'reason=no-launched-bets' })),
    ]);
    const items = await scheduledSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^scheduled-sync-stall-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('loop-report');
    expect(items[0]!.title).toContain('stopped journaling');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('suppresses stall items under an unattended hold — deliberate silence is expected', async () => {
    await writeJournal(
      signalSeries('loop-report', 'write-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    expect(await scheduledSyncBacklogItems(base({ held: () => true }))).toEqual([]);
    expect(await scheduledSyncBacklogItems(base({ held: () => false }))).toHaveLength(1);
  });

  it('does not gate recurring signal cells — recorded degradation emits under a hold', async () => {
    await writeJournal(
      signalSeries('bets-score', 'score-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    const items = await scheduledSyncBacklogItems(base({ held: () => true }));
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^scheduled-sync-[0-9a-f]{16}$/);
  });

  it('stays quiet below the recurring bars and when the newest row recovered', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'bets-score', signals: ['score-failed'] }),
      journalRow({ at: iso(NOW_MS - DAY), sync: 'bets-score', signals: ['score-failed'] }),
      // Two rows is below SCHEDULED_SYNC_MIN_PASSES even across two days.
    ]);
    expect(await scheduledSyncBacklogItems(base())).toEqual([]);

    // A recurring streak whose newest row is healthy emits nothing.
    await writeJournal([
      ...signalSeries('bets-score', 'score-failed', { rows: 3, days: 2, newestAgeMs: 4 * HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })),
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'bets-score', signals: [], detail: 'reason=no-launched-bets' }),
    ]);
    expect(await scheduledSyncBacklogItems(base())).toEqual([]);
  });

  it('ignores rows outside the window, malformed lines and foreign shapes', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - WINDOW_MS - 2 * DAY), sync: 'bets-score', signals: ['score-failed'] }),
      // Two fresh in-window rows — below the recurring bar — with the
      // newest well inside the staleness bound so no stall fires.
      journalRow({ at: iso(NOW_MS - 2 * HOUR), sync: 'bets-score', signals: ['score-failed'] }),
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'bets-score', signals: ['score-failed'] }),
      '{not json',
      JSON.stringify({ v: 2, at: iso(NOW_MS), sync: 'bets-score', state: 'degraded', signals: ['score-failed'] }),
      JSON.stringify({ v: 1, at: 'not-a-date', sync: 'bets-score', state: 'degraded', signals: ['score-failed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), sync: 'bogus', state: 'degraded', signals: ['score-failed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), sync: 'bets-score', state: 'bogus', signals: ['score-failed'] }),
    ]);
    const items = await scheduledSyncBacklogItems(base());
    // Only the two in-window rows remain — below the bar, so quiet.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(
      signalSeries('bets-score', 'score-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    expect(await scheduledSyncBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
    expect(await scheduledSyncBacklogItems(base({ repo: '' }))).toEqual([]);
    expect(await scheduledSyncBacklogItems(base({ repo: 'phantom' }))).toHaveLength(1);
  });

  it('honors the item limit', async () => {
    const cells: Array<[ScheduledSyncKind, string]> = [
      ['bets-score', 'score-failed'], ['bets-score', 'gate-unreadable'],
      ['loop-report', 'collect-failed'], ['loop-report', 'gate-unreadable'],
      ['ci-metrics', 'pass-error'], ['ci-metrics', 'write-failed'],
    ];
    const rows = cells.flatMap(([sync, signal]) =>
      signalSeries(sync, signal, { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync, signals: [signal], state: signal === 'pass-error' ? 'error' : 'degraded', intact: signal === 'gate-unreadable' ? false : true })));
    await writeJournal(rows);
    const items = await scheduledSyncBacklogItems(base({ limit: 2 }));
    expect(items).toHaveLength(2);
    const capped = await scheduledSyncBacklogItems(base({ limit: 100 }));
    expect(capped.length).toBeLessThanOrEqual(24);
    expect(capped.length).toBe(6);
  });
});
