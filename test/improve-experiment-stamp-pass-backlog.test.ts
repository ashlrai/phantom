import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  experimentStampBacklogItems,
  experimentStampCells,
  foldExperimentStampPasses,
  EXPERIMENT_STAMP_MIN_DAYS,
  EXPERIMENT_STAMP_MIN_PASSES,
  EXPERIMENT_STAMP_WINDOW_HOURS,
} from '../src/core/improve/experiment-stamp-pass-backlog.js';
import type { ExperimentStampPassRow } from '../src/core/improve/experiment-stamp-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = EXPERIMENT_STAMP_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-experiment-stamp-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-experiment-stamp.jsonl');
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
} = {}): ExperimentStampPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'live=2 lines=40 cand=12 stamped=9 labeled=2 executed=1 running=0 noarm=0 applied=true attempts=1 jobsTrunc=false editsTrunc=false; src=journal:read queue:read jobs:read') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): ExperimentStampPassRow[] {
  const rows = opts.rows ?? EXPERIMENT_STAMP_MIN_PASSES;
  const days = opts.days ?? EXPERIMENT_STAMP_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ExperimentStampPassRow[] = [];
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
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): ExperimentStampPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ExperimentStampPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'live=2 stamped=9 applied=true; src=journal:read queue:read jobs:read' }));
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
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'live=2 stamped=9 applied=true; src=journal:read queue:read jobs:read'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldExperimentStampPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('src-jobs-missing', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['edits-truncated'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['src-jobs-missing'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldExperimentStampPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('src-jobs-missing');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    // The src-jobs series' newest row (NOW-1h) beats the edits-truncated
    // row (NOW-2h) — one producer, one newest.
    expect(fold.newest!.signals).toEqual(['src-jobs-missing']);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldExperimentStampPasses([
      passRow({ signals: ['edits-truncated', 'edits-truncated', 'pass-error'] }),
    ], NOW_MS, WINDOW_MS);
    expect(fold.cells.get('edits-truncated')!.rows).toBe(1);
    expect(fold.cells.get('pass-error')!.rows).toBe(1);
  });
});

describe('experimentStampCells', () => {
  it('requires the recurring bars and a newest row still carrying the signal', () => {
    const recurring = foldExperimentStampPasses(
      signalSeries('src-queue-unreadable', { rows: EXPERIMENT_STAMP_MIN_PASSES, days: EXPERIMENT_STAMP_MIN_DAYS }),
      NOW_MS, WINDOW_MS);
    expect(experimentStampCells(recurring)).toHaveLength(1);

    const oneDay = foldExperimentStampPasses(
      signalSeries('src-queue-unreadable', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS);
    expect(experimentStampCells(oneDay)).toEqual([]);

    const tooFew = foldExperimentStampPasses(
      signalSeries('src-queue-unreadable', { rows: EXPERIMENT_STAMP_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS);
    expect(experimentStampCells(tooFew)).toEqual([]);
  });

  it('suppresses a signal a clean pass has superseded', () => {
    const rows = [
      ...signalSeries('no-arm', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldExperimentStampPasses(rows, NOW_MS, WINDOW_MS);
    expect(experimentStampCells(fold)).toEqual([]);
  });

  it('ages a signal out of currency once its last sighting passes the recency bound', () => {
    const rows = [
      ...signalSeries('no-arm', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      // The pass kept running clean — no signal-free row carries the signal,
      // but the signal itself is too old to still be current.
      ...okSeries({ rows: 3, newestAgeMs: HOUR }),
    ];
    const fold = foldExperimentStampPasses(rows, NOW_MS, WINDOW_MS);
    expect(experimentStampCells(fold)).toEqual([]);
  });
});

describe('experimentStampBacklogItems', () => {
  it('emits one item per recurring signal with stable ids, prompts and metadata', async () => {
    await writeJournal([
      ...signalSeries('src-jobs-missing', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('edits-truncated', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await experimentStampBacklogItems(base());
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id);
    expect(ids.every((id) => id.startsWith('experiment-stamp-'))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(items.every((i) => i.priority === 3 && i.area === 'experiment-stamp' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const jobs = items.find((i) => i.title.includes('jobs ledger'))!;
    expect(jobs.prompt).toContain('src-jobs-missing');
    expect(jobs.prompt).toContain('improve-experiment-stamp.jsonl');
    expect(jobs.prompt).toContain('experiment-stamp-pass-journal.ts');
    expect(jobs.prompt).toContain('metrics/jobs.jsonl');
    const trunc = items.find((i) => i.title.includes('edit bound'))!;
    expect(trunc.prompt).toContain('edits-truncated');
  });

  it('emits nothing below the bars, on a missing journal, or for another repository', async () => {
    // Below the bars: two adverse rows on one UTC day.
    await writeJournal(signalSeries('no-arm', { rows: 2, days: 1 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await experimentStampBacklogItems(base())).toEqual([]);

    // Missing journal — no pass has ever been recorded.
    await rm(journalPath, { force: true });
    expect(await experimentStampBacklogItems(base())).toEqual([]);

    // Another repository never inherits this install's evidence.
    await writeJournal(signalSeries('no-arm', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await experimentStampBacklogItems(base({ repo: 'ashlrai/other' }))).toEqual([]);
    expect(await experimentStampBacklogItems(base({ repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits the degraded-source item alone when the journal cannot be read', async () => {
    // A directory at the journal path reads as not-file/unreadable, never as evidence.
    await mkdir(journalPath, { recursive: true });
    const items = await experimentStampBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('experiment-stamp-degraded-')).toBe(true);
    expect(items[0]!.prompt).toContain('cannot be read');
  });

  it('suppresses cells the newest clean pass supersedes and scrubs journal strings', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    // Adverse rows all predate the clean rows — recovery is proven, and
    // the cell would otherwise still be inside the recency bound.
    const dirty = signalSeries('pass-error', { rows: 3, days: 2, newestAgeMs: 5 * HOUR });
    const rows = [
      ...dirty.map((r, i) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals,
        detail: i === 0 ? `threw saw ${token}` : `detail ${i}`,
      })),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: 'ok', signals: [], detail: 'live=2 stamped=9 applied=true',
      })),
    ];
    await writeJournal(rows);
    expect(await experimentStampBacklogItems(base())).toEqual([]);

    // A still-current cell scrubs the token out of the emitted prompt.
    await writeJournal(dirty.map((r, i) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
      detail: i === 0 ? `threw saw ${token}` : `detail ${i}`,
    })));
    const items = await experimentStampBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    await writeJournal(signalSeries('src-journal-corrupt', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals, detail: 'threw',
    })));
    const opts = base();
    const first = await experimentStampBacklogItems(opts);
    const second = await experimentStampBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});
