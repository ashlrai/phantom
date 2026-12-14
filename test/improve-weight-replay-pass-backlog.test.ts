import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldWeightReplaySyncPasses,
  weightReplaySyncPassBacklogItems,
  weightReplaySyncPassCells,
  WEIGHT_REPLAY_SYNC_MIN_DAYS,
  WEIGHT_REPLAY_SYNC_MIN_PASSES,
  WEIGHT_REPLAY_SYNC_WINDOW_HOURS,
} from '../src/core/improve/weight-replay-pass-backlog.js';
import type { WeightReplaySyncPassRow } from '../src/core/improve/weight-replay-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = WEIGHT_REPLAY_SYNC_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-weight-replay-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-weight-replay-sync.jsonl');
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
} = {}): WeightReplaySyncPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'state=ok ledger=read journal=read datasetJobs=27') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): WeightReplaySyncPassRow[] {
  const rows = opts.rows ?? WEIGHT_REPLAY_SYNC_MIN_PASSES;
  const days = opts.days ?? WEIGHT_REPLAY_SYNC_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: WeightReplaySyncPassRow[] = [];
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
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): WeightReplaySyncPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: WeightReplaySyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'state=ok ledger=read journal=read datasetJobs=27' }));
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
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'state=ok ledger=read journal=read datasetJobs=27'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldWeightReplaySyncPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('src-ledger-unreadable', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['empty-dataset'] }),
      // A clean heartbeat older than the adverse rows — recovery evidence exists but is stale.
      ...okSeries({ rows: 1, newestAgeMs: 6 * HOUR }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['src-ledger-unreadable'] }),
      // Malformed — counted, never guessed.
      { atMs: Number.NaN, state: 'ok' as const, signals: [], detail: null },
    ];
    const fold = foldWeightReplaySyncPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(5);
    expect(fold.skippedRows).toBe(1);
    expect(fold.outOfWindow).toBe(1);
    const cell = fold.cells.get('src-ledger-unreadable')!;
    expect(cell.rows).toBe(3);
    expect(cell.days.size).toBe(2);
    expect(cell.lastMs).not.toBeNull();
    expect(fold.newest?.signals).toContain('src-ledger-unreadable');
    expect(fold.newestClean).not.toBeNull();
  });

  it('treats future-dated rows as corrupt evidence that can neither prove a pass nor mark recovery', () => {
    const rows = [
      ...signalSeries('src-journal-unreadable', { rows: 3, days: 2, newestAgeMs: 30 * 60_000 }),
      // A clean row stamped past the skew ceiling must not count as recovery.
      passRow({ atMs: NOW_MS + 10 * 60_000, signals: [] }),
    ];
    const fold = foldWeightReplaySyncPasses(rows, NOW_MS, WINDOW_MS);
    const cells = weightReplaySyncPassCells(fold);
    expect(cells.map((c) => c.signal)).toContain('src-journal-unreadable');
  });
});

describe('weightReplaySyncPassCells', () => {
  it('emits only at the recurring bars with recency and no clean pass since', () => {
    const fold = foldWeightReplaySyncPasses(signalSeries('src-ledger-missing'), NOW_MS, WINDOW_MS);
    const cells = weightReplaySyncPassCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.signal).toBe('src-ledger-missing');
    expect(cells[0]!.rows).toBe(WEIGHT_REPLAY_SYNC_MIN_PASSES);
    expect(cells[0]!.days.size).toBe(WEIGHT_REPLAY_SYNC_MIN_DAYS);
  });

  it('suppes a signal whose last sighting aged past the recency bound', () => {
    const fold = foldWeightReplaySyncPasses(
      signalSeries('src-ledger-missing', { newestAgeMs: 30 * HOUR }),
      NOW_MS, WINDOW_MS,
    );
    expect(weightReplaySyncPassCells(fold)).toHaveLength(0);
  });

  it('suppresses a signal a clean pass has superseded', () => {
    const rows = [
      ...signalSeries('src-journal-not-file', { rows: 4, days: 2, newestAgeMs: 3 * HOUR }),
      // Clean heartbeat newer than the signal's last sighting — recovered.
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldWeightReplaySyncPasses(rows, NOW_MS, WINDOW_MS);
    expect(weightReplaySyncPassCells(fold)).toHaveLength(0);
  });

  it('keeps reportable a signal still occurring while a different mode recovered', () => {
    const rows = [
      ...signalSeries('src-ledger-unreadable', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
      // A clean pass BETWEEN adverse rows does not silence a still-recurring signal
      // only when it lands after the signal's last sighting — here it lands before.
      passRow({ atMs: NOW_MS - 5 * HOUR, signals: [] }),
      ...signalSeries('empty-dataset', { rows: 3, days: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldWeightReplaySyncPasses(rows, NOW_MS, WINDOW_MS);
    const cells = weightReplaySyncPassCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['empty-dataset', 'src-ledger-unreadable']);
  });
});

describe('weightReplaySyncPassBacklogItems', () => {
  it('returns no items for a missing journal — a clean empty source', async () => {
    expect(await weightReplaySyncPassBacklogItems(base())).toEqual([]);
  });

  it('returns the degraded-source item alone for an unreadable journal', async () => {
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await mkdir(journalPath, { recursive: true }); // a directory at the file path
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('weight-replay-sync-degraded-');
    expect(items[0]!.title).toContain('cannot be read');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits one item per recurring signal with evidence-framed prompts', async () => {
    await writeJournal([
      ...signalSeries('src-ledger-too-large', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      journalRow({ at: iso(NOW_MS - HOUR), state: 'ok', signals: [], detail: 'state=ok ledger=read journal=read datasetJobs=27' }),
    ]);
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^weight-replay-sync-[0-9a-f]{16}$/);
    expect(item.title).toContain('too large');
    expect(item.area).toBe('weight-replay');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.prompt).toContain('src-ledger-too-large');
    expect(item.prompt).toContain('improve-weight-replay-sync.jsonl');
    expect(item.prompt).toContain('weight-replay-sync');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits a labeled item for a recurring side-source signal', async () => {
    await writeJournal([
      ...signalSeries('src-revert_ledger-unreadable', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      journalRow({ at: iso(NOW_MS - HOUR), state: 'ok', signals: [], detail: 'state=ok ledger=read journal=read datasetJobs=27' }),
    ]);
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^weight-replay-sync-[0-9a-f]{16}$/);
    expect(item.title).toContain('revert-outcomes ledger');
    expect(item.title).toContain('unreadable');
    expect(item.area).toBe('weight-replay');
    expect(item.priority).toBe(3);
    expect(item.prompt).toContain('src-revert_ledger-unreadable');
    expect(item.prompt).toContain('improve/revert-outcomes.jsonl');
    expect(item.prompt).toContain('src-<source>-*');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('labels broken and degraded side-source states in titles', async () => {
    await writeJournal([
      ...signalSeries('src-authority-broken', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('src-eval-degraded', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title).join(' | ');
    expect(titles).toContain('authority ledger');
    expect(titles).toContain('broken');
    expect(titles).toContain('lane-scores projection');
    expect(titles).toContain('degraded');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits pass-error and empty-dataset items from their own signals', async () => {
    await writeJournal([
      ...signalSeries('pass-error', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: 'error', signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('empty-dataset', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title).join(' | ');
    expect(titles).toContain('failing before reporting');
    expect(titles).toContain('zero dataset jobs');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits nothing while signals sit below the recurring bars', async () => {
    await writeJournal([
      // Two adverse rows on one day — under both bars.
      journalRow({ at: iso(NOW_MS - HOUR), signals: ['src-ledger-unreadable'] }),
      journalRow({ at: iso(NOW_MS - 2 * HOUR), signals: ['src-ledger-unreadable'] }),
      // Malformed lines are counted, never guessed into cells.
      '{"v":1,"at":"not-a-date","state":"ok","signals":[]}',
      '{"schema":"foreign"}',
    ]);
    expect(await weightReplaySyncPassBacklogItems(base())).toEqual([]);
  });

  it('skips malformed rows but still folds the valid ones', async () => {
    await writeJournal([
      '{"v":2,"at":"2026-12-05T10:00:00.000Z","state":"ok","signals":[]}',
      '{"v":1,"at":"2026-12-05T10:00:00.000Z","state":"bogus","signals":[]}',
      ...signalSeries('src-journal-unreadable', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await weightReplaySyncPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('malformed row(s) skipped');
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(signalSeries('src-ledger-missing').map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
    })));
    expect(await weightReplaySyncPassBacklogItems(base({ repo: 'ashlrai/locus' }))).toEqual([]);
    expect(await weightReplaySyncPassBacklogItems(base({ repo: 'someone/phantom-fork' }))).toEqual([]);
  });
});
