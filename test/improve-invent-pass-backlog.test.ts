import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldInventPasses,
  inventPassBacklogItems,
  inventPassCells,
  INVENT_MIN_DAYS,
  INVENT_MIN_PASSES,
  INVENT_SIGNAL_RECENT_HOURS,
  INVENT_WINDOW_HOURS,
  type InventPassRow,
} from '../src/core/improve/invent-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = INVENT_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-invent-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-invent.jsonl');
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
} = {}): InventPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'obs=ran invented=0 enqueued=0 repoErrors=0 authoritySkips=0 persistRefusals=0') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): InventPassRow[] {
  const rows = opts.rows ?? INVENT_MIN_PASSES;
  const days = opts.days ?? INVENT_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: InventPassRow[] = [];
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
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): InventPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: InventPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'obs=ran invented=0 enqueued=0 repoErrors=0 authoritySkips=0 persistRefusals=0' }));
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
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'obs=ran invented=0 enqueued=0 repoErrors=0 authoritySkips=0 persistRefusals=0'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldInventPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('repo-errors', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - HOUR / 2, signals: ['persist-refusals'] }),
      // A clean heartbeat older than the adverse rows — recovery evidence exists but is stale.
      ...okSeries({ rows: 1, newestAgeMs: 6 * HOUR }),
    ];
    const fold = foldInventPasses(rows, NOW_MS, WINDOW_MS);
    const cells = inventPassCells(fold);
    const signals = cells.map((c) => c.signal);
    expect(signals).toContain('repo-errors');
    // persist-refusals has only one row — below the recurring bar.
    expect(signals).not.toContain('persist-refusals');
    const repoCell = cells.find((c) => c.signal === 'repo-errors')!;
    expect(repoCell.rows).toBe(INVENT_MIN_PASSES);
    expect(repoCell.days.size).toBeGreaterThanOrEqual(INVENT_MIN_DAYS);
    expect(fold.rows).toBe(rows.length);
    expect(fold.newest?.signals).toEqual(['persist-refusals']);
  });

  it('suppresses a signal whose last sighting is older than the recency bound', () => {
    const rows = signalSeries('repo-errors', { rows: 3, days: 2, newestAgeMs: (INVENT_SIGNAL_RECENT_HOURS + 1) * HOUR });
    const fold = foldInventPasses(rows, NOW_MS, WINDOW_MS);
    expect(inventPassCells(fold).map((c) => c.signal)).not.toContain('repo-errors');
  });

  it('suppresses a signal a clean pass has superseded', () => {
    const rows = [
      ...signalSeries('repo-errors', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldInventPasses(rows, NOW_MS, WINDOW_MS);
    expect(inventPassCells(fold).map((c) => c.signal)).not.toContain('repo-errors');
  });

  it('still reports a signal that keeps occurring while a newer clean pass exists before its last sighting', () => {
    // Rotating modes: an ok row lands, then the same signal recurs after it.
    const rows = [
      ...signalSeries('repo-errors', { rows: 2, days: 2, newestAgeMs: 20 * HOUR }),
      passRow({ atMs: NOW_MS - 10 * HOUR, signals: [], detail: 'clean' }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['repo-errors'], detail: 'still failing', state: 'degraded' }),
    ];
    const fold = foldInventPasses(rows, NOW_MS, WINDOW_MS);
    expect(inventPassCells(fold).map((c) => c.signal)).toContain('repo-errors');
  });

  it('counts malformed rows and ages out rows outside the window', () => {
    const rows = [
      passRow({ atMs: NOW_MS - (INVENT_WINDOW_HOURS + 1) * HOUR, signals: ['repo-errors'] }),
      passRow({ atMs: Number.NaN, signals: ['repo-errors'] }),
      passRow({ atMs: NOW_MS - HOUR, signals: ['repo-errors'] }),
    ];
    const fold = foldInventPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.outOfWindow).toBe(1);
    expect(fold.skippedRows).toBe(1);
    expect(fold.rows).toBe(1);
  });
});

describe('inventPassBacklogItems', () => {
  it('returns no items when the journal is missing — a clean empty source', async () => {
    const items = await inventPassBacklogItems(base());
    expect(items).toEqual([]);
  });

  it('emits the degraded-source item alone when the journal cannot be read', async () => {
    // A directory at the journal path makes readLedgerTail report unreadable.
    await mkdir(journalPath, { recursive: true });
    const items = await inventPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(items[0]!.area).toBe('invent');
  });

  it('emits nothing for a non-fleet repository', async () => {
    await writeJournal([
      ...signalSeries('repo-errors').map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await inventPassBacklogItems(base({ repo: 'acme/widgets' }));
    expect(items).toEqual([]);
  });

  it('emits one item per recurring signal with a titled prompt and stable id', async () => {
    await writeJournal([
      ...signalSeries('repo-errors').map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('pass-error').map((r) => journalRow({
        at: iso(r.atMs - 2 * HOUR), state: r.state, signals: r.signals,
        detail: 'error=goalFocusSnapshot blew up',
      })),
    ]);
    const items = await inventPassBacklogItems(base());
    expect(items.length).toBeGreaterThanOrEqual(2);
    const repoErrors = items.find((i) => i.title.includes('repos keep erroring'));
    expect(repoErrors).toBeDefined();
    expect(repoErrors!.prompt).toContain('repo-errors');
    expect(repoErrors!.prompt).toContain('repoErrors');
    const passError = items.find((i) => i.title.includes('keeps failing'));
    expect(passError).toBeDefined();
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.area).toBe('invent');
      expect(item.priority).toBe(3);
      expect(item.repo).toBe('ashlrai/phantom');
    }
    // Stable ids: a refresh re-derives the same id for the same signal.
    const again = await inventPassBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits no items while a clean pass is the newest evidence', async () => {
    await writeJournal([
      ...signalSeries('authority-skips').map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals,
      })),
      ...okSeries({ rows: 2, newestAgeMs: HOUR / 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: 'ok', signals: [],
      })),
    ]);
    const items = await inventPassBacklogItems(base());
    expect(items).toEqual([]);
  });

  it('tolerates malformed lines without folding them as evidence', async () => {
    await writeJournal([
      'not json at all',
      { v: 2, at: iso(NOW_MS), state: 'ok', signals: [], detail: '' },
      journalRow({ at: iso(NOW_MS - 2 * DAY), state: 'degraded', signals: ['repo-errors'], detail: 'old' }),
      journalRow({ at: iso(NOW_MS - DAY), state: 'degraded', signals: ['repo-errors'], detail: 'recent' }),
      journalRow({ at: iso(NOW_MS - HOUR), state: 'degraded', signals: ['repo-errors'], detail: 'newest' }),
    ]);
    const items = await inventPassBacklogItems(base());
    // Three valid repo-errors rows across three UTC days, newest inside
    // the recency bound — the malformed and v:2 lines count as skipped,
    // never as evidence, so exactly one cell clears the recurring bar.
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('repos keep erroring');
  });
});
