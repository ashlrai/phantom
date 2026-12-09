import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldModelRacePasses,
  modelRaceCells,
  modelRacePassBacklogItems,
  MODEL_RACE_MIN_DAYS,
  MODEL_RACE_MIN_PASSES,
  MODEL_RACE_WINDOW_HOURS,
} from '../src/core/improve/model-race-pass-backlog.js';
import type { ModelRacePassRow } from '../src/core/improve/model-race-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = MODEL_RACE_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-model-race-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-model-race.jsonl');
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
} = {}): ModelRacePassRow {
  const signals = spec.signals ?? [];
  const failing = signals.includes('pass-error') || signals.includes('race-error');
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? (failing ? 'error' : 'degraded') : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `reason=${signals[0]} raced=0` : 'reason=daily-cap raced=0') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): ModelRacePassRow[] {
  const rows = opts.rows ?? MODEL_RACE_MIN_PASSES;
  const days = opts.days ?? MODEL_RACE_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ModelRacePassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: `reason=${signal} raced=0 row ${i}`,
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): ModelRacePassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: ModelRacePassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'reason=daily-cap raced=0' }));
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
  const failing = signals.includes('pass-error') || signals.includes('race-error');
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    state: spec.state ?? (signals.length > 0 ? (failing ? 'error' : 'degraded') : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `reason=${signals[0]} raced=0` : 'reason=daily-cap raced=0'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldModelRacePasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('no-judge', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['engine-unavailable'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['no-judge'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['pass-error'], state: 'error' }),
    ];
    const fold = foldModelRacePasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const cell = fold.cells.get('no-judge');
    expect(cell).toBeDefined();
    expect(cell!.rows).toBe(3);
    expect(cell!.days.size).toBe(2);
    // The no-judge series' newest row (NOW-1h) beats the engine row (NOW-2h).
    expect(fold.newest!.signals).toEqual(['no-judge']);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldModelRacePasses([
      passRow({ signals: ['no-judge', 'no-judge', 'race-error'] }),
    ], NOW_MS, WINDOW_MS);
    expect(fold.cells.get('no-judge')!.rows).toBe(1);
    expect(fold.cells.get('race-error')!.rows).toBe(1);
  });
});

describe('modelRaceCells', () => {
  it('requires the recurring bars and a last sighting inside the recency bound', () => {
    const recurring = foldModelRacePasses(
      signalSeries('no-judge', { rows: MODEL_RACE_MIN_PASSES, days: MODEL_RACE_MIN_DAYS }),
      NOW_MS, WINDOW_MS);
    expect(modelRaceCells(recurring)).toHaveLength(1);

    const oneDay = foldModelRacePasses(
      signalSeries('no-judge', { rows: 5, days: 1 }),
      NOW_MS, WINDOW_MS);
    expect(modelRaceCells(oneDay)).toEqual([]);

    const tooFew = foldModelRacePasses(
      signalSeries('no-judge', { rows: MODEL_RACE_MIN_PASSES - 1, days: 3 }),
      NOW_MS, WINDOW_MS);
    expect(modelRaceCells(tooFew)).toEqual([]);
  });

  it('ages a signal out of currency once its last sighting passes the 24-hour recency bound', () => {
    // No clean pass is needed to suppress: a signal unseen for over a day
    // is stale evidence even with no recovery row after it.
    const rows = signalSeries('no-judge', { rows: 3, days: 2, newestAgeMs: 30 * HOUR });
    const fold = foldModelRacePasses(rows, NOW_MS, WINDOW_MS);
    expect(modelRaceCells(fold)).toEqual([]);
  });

  it('suppresses a signal a clean pass has superseded', () => {
    const rows = [
      ...signalSeries('no-judge', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldModelRacePasses(rows, NOW_MS, WINDOW_MS);
    expect(modelRaceCells(fold)).toEqual([]);
  });

  it('keeps a still-current signal reportable beside a newer clean-then-dirty rotation', () => {
    // no-judge last seen 20h ago, engine-unavailable last seen 1h ago, and a
    // clean pass at 2h sits BETWEEN them — it postdates no-judge's last
    // sighting? No: 2h ago is NEWER than 20h ago, so the clean pass
    // supersedes no-judge and only engine-unavailable stays current. A
    // clean pass older than a signal's last sighting never suppresses it.
    const rows = [
      ...signalSeries('no-judge', { rows: 3, days: 2, newestAgeMs: 20 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: 10 * HOUR }),
      ...signalSeries('engine-unavailable', { rows: 3, days: 2, newestAgeMs: HOUR }),
    ];
    const fold = foldModelRacePasses(rows, NOW_MS, WINDOW_MS);
    const cells = modelRaceCells(fold);
    expect(cells.map((c) => c.signal)).toEqual(['engine-unavailable']);
  });
});

describe('modelRacePassBacklogItems', () => {
  it('emits one item per recurring signal with stable ids, prompts and metadata', async () => {
    await writeJournal([
      ...signalSeries('no-judge', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      ...signalSeries('engine-unavailable', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
    ]);
    const items = await modelRacePassBacklogItems(base());
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id);
    expect(ids.every((id) => id.startsWith('model-race-'))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(items.every((i) => i.priority === 3 && i.area === 'model-race' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const judge = items.find((i) => i.title.includes('judge client'))!;
    expect(judge.prompt).toContain('no-judge');
    expect(judge.prompt).toContain('improve-model-race.jsonl');
    expect(judge.prompt).toContain('model-race-pass-journal.ts');
    expect(judge.prompt).toContain('model-race-sync.ts');
    expect(judge.prompt).toContain('resolveFrontierJudgeClient');
    const engine = items.find((i) => i.title.includes('unavailable engine'))!;
    expect(engine.prompt).toContain('engine-unavailable');
    expect(engine.prompt).toContain('engineInstalled');
  });

  it('emits nothing below the bars, on a missing journal, or for another repository', async () => {
    // Below the bars: two adverse rows on one UTC day.
    await writeJournal(signalSeries('no-judge', { rows: 2, days: 1 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await modelRacePassBacklogItems(base())).toEqual([]);

    // Missing journal — no pass has ever been recorded.
    await rm(journalPath, { force: true });
    expect(await modelRacePassBacklogItems(base())).toEqual([]);

    // Another repository never inherits this install's evidence.
    await writeJournal(signalSeries('no-judge', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await modelRacePassBacklogItems(base({ repo: 'ashlrai/other' }))).toEqual([]);
    expect(await modelRacePassBacklogItems(base({ repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits the degraded-source item alone when the journal cannot be read', async () => {
    // A directory at the journal path reads as not-file/unreadable, never as evidence.
    await mkdir(journalPath, { recursive: true });
    const items = await modelRacePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('model-race-degraded-')).toBe(true);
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
        at: iso(r.atMs), state: 'ok', signals: [], detail: 'reason=daily-cap raced=0',
      })),
    ];
    await writeJournal(rows);
    expect(await modelRacePassBacklogItems(base())).toEqual([]);

    // A still-current cell scrubs the token out of the emitted prompt.
    await writeJournal(dirty.map((r, i) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
      detail: i === 0 ? `threw saw ${token}` : `detail ${i}`,
    })));
    const items = await modelRacePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    await writeJournal(signalSeries('no-candidates', { rows: 3, days: 2 }).map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals, detail: 'reason=no-candidates raced=0',
    })));
    const opts = base();
    const first = await modelRacePassBacklogItems(opts);
    const second = await modelRacePassBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});
