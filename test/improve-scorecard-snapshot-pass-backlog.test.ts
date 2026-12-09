import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldScorecardSnapshotPasses,
  scorecardSnapshotBacklogItems,
  scorecardSnapshotCells,
  SCORECARD_SNAPSHOT_MIN_DAYS,
  SCORECARD_SNAPSHOT_MIN_PASSES,
  SCORECARD_SNAPSHOT_WINDOW_HOURS,
} from '../src/core/improve/scorecard-snapshot-pass-backlog.js';
import type { ScorecardSnapshotPassRow } from '../src/core/improve/scorecard-snapshot-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = SCORECARD_SNAPSHOT_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-scorecard-snapshot-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-scorecard-snapshot.jsonl');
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
} = {}): ScorecardSnapshotPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `state=x failed=30d` : 'state=fresh') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number; detail?: string } = {}): ScorecardSnapshotPassRow[] {
  const rows = opts.rows ?? SCORECARD_SNAPSHOT_MIN_PASSES;
  const days = opts.days ?? SCORECARD_SNAPSHOT_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ScorecardSnapshotPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: opts.detail ?? `state=x failed=30d row ${i}`,
      state: signal === 'pass-error' ? 'error' : 'degraded',
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): ScorecardSnapshotPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ScorecardSnapshotPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'state=fresh' }));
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
    detail: spec.detail ?? (signals.length > 0 ? `state=x failed=30d` : 'state=fresh'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldScorecardSnapshotPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('append-failed', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['pass-error'], state: 'error' }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['append-failed'] }),
    ];
    const fold = foldScorecardSnapshotPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(1);
    expect(fold.cells.get('append-failed')?.rows).toBe(3);
    expect(fold.cells.get('pass-error')?.rows).toBe(1);
    expect(fold.newest?.atMs).toBe(NOW_MS - HOUR);
    expect(fold.newestClean).toBeNull();
  });

  it('marks the newest signal-free row as recovery evidence', () => {
    const rows = [
      ...signalSeries('append-failed', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldScorecardSnapshotPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.newestClean?.atMs).toBe(NOW_MS - HOUR);
    // The clean pass landed after the signal's last sighting — recovery.
    expect(scorecardSnapshotCells(fold)).toHaveLength(0);
  });
});

describe('scorecardSnapshotBacklogItems', () => {
  it('emits nothing for a missing journal — a clean empty source', async () => {
    expect(await scorecardSnapshotBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item alone for an unreadable journal', async () => {
    await mkdir(dirname(journalPath), { recursive: true });
    await mkdir(journalPath); // a directory at the file path reads 'not-file'
    const items = await scorecardSnapshotBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'scorecard-snapshot', priority: 3 });
    expect(validBacklogItem(items[0]!) !== null).toBe(true);
    expect(items[0]!.prompt).toContain("reads as 'not-file'");
  });

  it('emits an item for a recurring append-failed signal across days', async () => {
    await writeJournal(signalSeries('append-failed', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
    })));
    const items = await scorecardSnapshotBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('append');
    expect(items[0]!.prompt).toContain("'append-failed'");
    expect(items[0]!.prompt).toContain('failed=30d');
    expect(validBacklogItem(items[0]!) !== null).toBe(true);
  });

  it('emits an item for recurring pass-error rows', async () => {
    await writeJournal(signalSeries('pass-error', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: 'error', signals: r.signals, detail: r.detail ?? undefined,
    })));
    const items = await scorecardSnapshotBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain("'pass-error'");
  });

  it('stays silent below the recurring bar and on single-day streaks', async () => {
    await writeJournal(signalSeries('append-failed', { rows: SCORECARD_SNAPSHOT_MIN_PASSES - 1, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await scorecardSnapshotBacklogItems(base())).toEqual([]);

    await writeJournal(signalSeries('append-failed', { rows: 4, days: 1 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await scorecardSnapshotBacklogItems(base())).toEqual([]);
  });

  it('suppresses a signal a clean pass has superseded', async () => {
    await writeJournal([
      ...signalSeries('append-failed', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals,
      })),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: 'ok', signals: [], detail: 'state=wrote',
      })),
    ]);
    expect(await scorecardSnapshotBacklogItems(base())).toEqual([]);
  });

  it('suppresses a signal whose last sighting aged out of the recency bound', async () => {
    await writeJournal(signalSeries('append-failed', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await scorecardSnapshotBacklogItems(base())).toEqual([]);
  });

  it('ignores malformed rows and emits only for the fleet repository', async () => {
    await writeJournal([
      { garbage: true },
      journalRow({ signals: ['append-failed'], state: 'degraded' }),
      'not json',
    ]);
    expect(await scorecardSnapshotBacklogItems(base({ repo: 'ashlrai/other-repo' }))).toEqual([]);
    expect(await scorecardSnapshotBacklogItems(base({ repo: '' }))).toEqual([]);
  });
});
