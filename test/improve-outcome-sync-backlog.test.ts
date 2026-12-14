import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OUTCOME_SYNC_MIN_DAYS,
  OUTCOME_SYNC_MIN_PASSES,
  OUTCOME_SYNC_STALE_HOURS,
  OUTCOME_SYNC_WINDOW_HOURS,
  foldOutcomeSyncPasses,
  outcomeSyncBacklogItems,
  outcomeSyncCells,
} from '../src/core/improve/outcome-sync-backlog.js';
import type { OutcomeSyncPassRow } from '../src/core/improve/outcome-sync-backlog.js';
import type { OutcomeSyncKind } from '../src/core/improve/outcome-sync-pass-journal.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = OUTCOME_SYNC_WINDOW_HOURS * HOUR;
const STALE_MS = OUTCOME_SYNC_STALE_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-outcome-sync-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-outcome-syncs.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One pass row in the writer's {v:1, at, sync, state, signals[], detail, intact, appended} shape, projected. */
function passRow(spec: {
  atMs?: number;
  sync?: OutcomeSyncKind;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
  intact?: boolean | null;
  appended?: number | null;
} = {}): OutcomeSyncPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    sync: spec.sync ?? 'registration',
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'registered=0 appended=0') : spec.detail,
    intact: spec.intact === undefined ? true : spec.intact,
    appended: spec.appended === undefined ? 0 : spec.appended,
  };
}

/** `count` adverse rows for `sync` carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(sync: OutcomeSyncKind, signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): OutcomeSyncPassRow[] {
  const rows = opts.rows ?? OUTCOME_SYNC_MIN_PASSES;
  const days = opts.days ?? OUTCOME_SYNC_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: OutcomeSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      sync,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      intact: signal === 'ledger-unreadable' ? false : true,
      appended: signal === 'append-failed' ? 3 : 0,
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows for `sync`, newest `newestAgeMs` before now. */
function okSeries(sync: OutcomeSyncKind, opts: { rows?: number; newestAgeMs?: number } = {}): OutcomeSyncPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: OutcomeSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, sync, signals: [], detail: 'registered=0 appended=0' }));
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
  sync?: OutcomeSyncKind;
  state?: string;
  signals?: string[];
  detail?: string;
  intact?: boolean | null;
  appended?: number | null;
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    sync: spec.sync ?? 'registration',
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'registered=0 appended=0'),
    intact: spec.intact === undefined ? true : spec.intact,
    appended: spec.appended === undefined ? 0 : spec.appended,
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  enabled: () => true,
  held: () => false,
  ...over,
});

describe('foldOutcomeSyncPasses', () => {
  it('folds adverse rows per (sync, signal) inside the window and tracks newest per sync', () => {
    const rows = [
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, sync: 'observation', signals: ['revert-ledger-unreadable'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, sync: 'registration', signals: ['append-failed'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, sync: 'measurement', signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('registration:append-failed');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    expect(fold.newestBySync.get('registration')!.signals).toEqual(['append-failed']);
    expect(fold.newestBySync.get('observation')!.signals).toEqual(['revert-ledger-unreadable']);
    expect(fold.stalls).toEqual([]);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldOutcomeSyncPasses([
      passRow({ signals: ['append-failed', 'append-failed', 'source-unavailable'] }),
    ], NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.cells.get('registration:append-failed')!.rows).toBe(1);
    expect(fold.cells.get('registration:source-unavailable')!.rows).toBe(1);
  });

  it('flags a stall when a sync\'s newest row outlives the staleness bound', () => {
    const rows = [
      ...signalSeries('measurement', 'append-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + 2 * HOUR }),
      ...okSeries('registration', { newestAgeMs: HOUR }),
    ];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalls).toHaveLength(1);
    expect(fold.stalls[0]!.sync).toBe('measurement');
    expect(fold.stalls[0]!.ageMs).toBeGreaterThan(STALE_MS);
    // The stalled sync's cells are suppressed; the live sync has none anyway.
    expect(outcomeSyncCells(fold)).toEqual([]);
  });

  it('never proves a stall from a far-future stamp', () => {
    const rows = [passRow({ atMs: NOW_MS + 10 * STALE_MS, sync: 'registration', signals: [] })];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(fold.stalls).toEqual([]);
  });
});

describe('outcomeSyncCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldOutcomeSyncPasses(
      signalSeries('observation', 'revert-ledger-unreadable', { rows: OUTCOME_SYNC_MIN_PASSES, days: OUTCOME_SYNC_MIN_DAYS }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outcomeSyncCells(recurring)).toHaveLength(1);

    const oneDay = foldOutcomeSyncPasses(
      signalSeries('observation', 'revert-ledger-unreadable', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outcomeSyncCells(oneDay)).toEqual([]);

    const tooFew = foldOutcomeSyncPasses(
      signalSeries('observation', 'revert-ledger-unreadable', { rows: OUTCOME_SYNC_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS, STALE_MS);
    expect(outcomeSyncCells(tooFew)).toEqual([]);
  });

  it('suppresses a cell whose signal a later clean pass superseded — the condition recovered', () => {
    const rows = [
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2, newestAgeMs: 5 * HOUR }),
      // A fresh healthy pass lands after the adverse streak.
      passRow({ atMs: NOW_MS - HOUR, sync: 'registration', signals: [], detail: 'registered=0 appended=0' }),
    ];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(outcomeSyncCells(fold)).toEqual([]);
    expect(fold.stalls).toEqual([]);
  });

  it('keeps rotating failure modes reportable — a different signal on the newest row does not silence the others', () => {
    const rows = [
      // Interleaved adverse modes: each recurring, none cleanly recovered.
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...signalSeries('registration', 'source-unavailable', { rows: 3, days: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    const cells = outcomeSyncCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['append-failed', 'source-unavailable']);
  });

  it('suppresses a recurring signal whose last sighting aged out of the recency bound', () => {
    const rows = [
      // The append-failed streak ended a day and a half ago; the sync
      // stays alive failing a different way, so no clean pass marks
      // recovery — only the recency bound can retire the old signal.
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      passRow({ atMs: NOW_MS - 2 * HOUR, sync: 'registration', signals: ['source-unavailable'] }),
    ];
    const fold = foldOutcomeSyncPasses(rows, NOW_MS, WINDOW_MS, STALE_MS);
    expect(outcomeSyncCells(fold)).toEqual([]);
  });
});

describe('outcomeSyncBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await outcomeSyncBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    await mkdir(journalPath, { recursive: true }); // a directory where the file should be
    const items = await outcomeSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits one item per recurring (sync, signal) with stable ids', async () => {
    const rows = [
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals, detail: r.detail ?? undefined, intact: r.intact, appended: r.appended })),
      ...signalSeries('measurement', 'pass-error', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, state: 'error', signals: r.signals, detail: r.detail ?? undefined, intact: null, appended: null })),
    ];
    await writeJournal(rows);
    const items = await outcomeSyncBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('registration') && t.includes('appends'))).toBe(true);
    expect(titles.some((t) => t.includes('measurement') && t.includes('throwing'))).toBe(true);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'outcome-sync' });
      expect(item.id).toMatch(/^outcome-sync-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('improve-outcome-syncs.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    // Stable ids across refreshes.
    const again = await outcomeSyncBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('describes the red-master ledger signal with its own journal path', async () => {
    await writeJournal(
      signalSeries('observation', 'red-master-ledger-unreadable', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals, state: 'degraded' })));
    const items = await outcomeSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('red-master journal');
    expect(items[0]!.prompt).toContain('redMasterLedger');
    expect(items[0]!.prompt).toContain('red-master.jsonl');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits a per-sync stall item when the newest row outlives the staleness bound', async () => {
    await writeJournal([
      ...signalSeries('measurement', 'append-failed', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals, detail: r.detail ?? undefined })),
      ...okSeries('registration', { newestAgeMs: HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: [], detail: 'registered=0 appended=0' })),
    ]);
    const items = await outcomeSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^outcome-sync-stall-[0-9a-f]{16}$/);
    expect(items[0]!.title).toContain('measurement');
    expect(items[0]!.title).toContain('stopped journaling');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('suppresses stall items when self-improvement is disabled or a hold is active', async () => {
    await writeJournal(
      signalSeries('observation', 'source-unavailable', { rows: 2, days: 2, newestAgeMs: STALE_MS + HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    expect(await outcomeSyncBacklogItems(base({ enabled: () => false }))).toEqual([]);
    expect(await outcomeSyncBacklogItems(base({ held: () => true }))).toEqual([]);
    expect(await outcomeSyncBacklogItems(base({ enabled: () => true, held: () => false }))).toHaveLength(1);
  });

  it('does not gate recurring signal cells — recorded degradation emits under a hold', async () => {
    await writeJournal(
      signalSeries('registration', 'append-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    const items = await outcomeSyncBacklogItems(base({ enabled: () => false, held: () => true }));
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^outcome-sync-[0-9a-f]{16}$/);
  });

  it('stays quiet below the recurring bars and when the newest row recovered', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'registration', signals: ['append-failed'] }),
      journalRow({ at: iso(NOW_MS - DAY), sync: 'registration', signals: ['append-failed'] }),
      // Two rows is below OUTCOME_SYNC_MIN_PASSES even across two days.
    ]);
    expect(await outcomeSyncBacklogItems(base())).toEqual([]);

    // A recurring streak whose newest row is healthy emits nothing.
    await writeJournal([
      ...signalSeries('registration', 'append-failed', { rows: 3, days: 2, newestAgeMs: 4 * HOUR }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })),
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'registration', signals: [], detail: 'registered=0 appended=0' }),
    ]);
    expect(await outcomeSyncBacklogItems(base())).toEqual([]);
  });

  it('ignores rows outside the window, malformed lines and foreign shapes', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - WINDOW_MS - 2 * DAY), sync: 'registration', signals: ['append-failed'] }),
      // Two fresh in-window rows — below the recurring bar — with the
      // newest well inside the staleness bound so no stall fires.
      journalRow({ at: iso(NOW_MS - 2 * HOUR), sync: 'registration', signals: ['append-failed'] }),
      journalRow({ at: iso(NOW_MS - HOUR), sync: 'registration', signals: ['append-failed'] }),
      '{not json',
      JSON.stringify({ v: 2, at: iso(NOW_MS), sync: 'registration', state: 'degraded', signals: ['append-failed'] }),
      JSON.stringify({ v: 1, at: 'not-a-date', sync: 'registration', state: 'degraded', signals: ['append-failed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), sync: 'bogus', state: 'degraded', signals: ['append-failed'] }),
      JSON.stringify({ v: 1, at: iso(NOW_MS), sync: 'registration', state: 'bogus', signals: ['append-failed'] }),
    ]);
    const items = await outcomeSyncBacklogItems(base());
    // Only the two in-window rows remain — below the bar, so quiet.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(
      signalSeries('registration', 'append-failed', { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync: r.sync, signals: r.signals })));
    expect(await outcomeSyncBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
    expect(await outcomeSyncBacklogItems(base({ repo: '' }))).toEqual([]);
    expect(await outcomeSyncBacklogItems(base({ repo: 'phantom' }))).toHaveLength(1);
  });

  it('honors the item limit', async () => {
    const cells: Array<[OutcomeSyncKind, string]> = [
      ['registration', 'append-failed'], ['registration', 'source-unavailable'],
      ['observation', 'revert-ledger-unreadable'], ['observation', 'ledger-unreadable'],
      ['measurement', 'pass-error'], ['measurement', 'append-failed'],
    ];
    const rows = cells.flatMap(([sync, signal]) =>
      signalSeries(sync, signal, { rows: 3, days: 2 }).map((r) =>
        journalRow({ at: iso(r.atMs), sync, signals: [signal], state: signal === 'pass-error' ? 'error' : 'degraded', intact: signal === 'ledger-unreadable' ? false : true, appended: null })));
    await writeJournal(rows);
    const items = await outcomeSyncBacklogItems(base({ limit: 2 }));
    expect(items).toHaveLength(2);
    const capped = await outcomeSyncBacklogItems(base({ limit: 100 }));
    expect(capped.length).toBeLessThanOrEqual(24);
    expect(capped.length).toBe(6);
  });
});
