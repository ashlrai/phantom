import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCounterfactualReplayPass,
  appendCounterfactualReplayPassError,
  counterfactualReplayPassJournalPath,
} from '../src/core/improve/counterfactual-replay-pass-journal.js';
import type { CounterfactualReport } from '../src/core/fleet/counterfactual.js';
import {
  counterfactualReplayPassBacklogItems,
  counterfactualReplayPassCells,
  foldCounterfactualReplayPasses,
  COUNTERFACTUAL_REPLAY_MIN_DAYS,
  COUNTERFACTUAL_REPLAY_MIN_PASSES,
  COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS,
  COUNTERFACTUAL_REPLAY_WINDOW_HOURS,
} from '../src/core/improve/counterfactual-replay-pass-backlog.js';
import type { CounterfactualReplayPassRow } from '../src/core/improve/counterfactual-replay-pass-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = COUNTERFACTUAL_REPLAY_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-counterfactual-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'improve-counterfactual-replay.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A minimal completed-report shape the journal's classify/detail read. */
function report(spec: { replayed?: number; notes?: number; agreements?: number; disagreements?: number } = {}): CounterfactualReport {
  const notes = Array.from({ length: spec.notes ?? 0 }, (_, i) => `note ${i}`);
  return {
    generatedAt: iso(NOW_MS),
    replayed: spec.replayed ?? 4,
    agreements: spec.agreements ?? 3,
    disagreements: spec.disagreements ?? 1,
    kappaByJudge: { 'judge-a': { judgeEngine: 'judge-a', sampleSize: 4, agreements: 3, agreementRate: 0.75, kappa: 0.5 } },
    calibrationBySource: { 'src-a': { workSource: 'src-a', sampleSize: 4, agreements: 3, accuracy: 0.75 } },
    details: [],
    notes,
  } as CounterfactualReport;
}

/** One pass row in the writer's {v:1, at, state, signals[], detail} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
} = {}): CounterfactualReplayPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'replayed=4 agreements=3 disagreements=1 details=0 notes=0 judges=1 sources=1') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number; state?: 'degraded' | 'error' } = {}): CounterfactualReplayPassRow[] {
  const rows = opts.rows ?? COUNTERFACTUAL_REPLAY_MIN_PASSES;
  const days = opts.days ?? COUNTERFACTUAL_REPLAY_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: CounterfactualReplayPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      state: opts.state ?? (signal === 'pass-error' ? 'error' : 'degraded'),
      detail: `replayed=0 notes=1 for ${signal}`,
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): CounterfactualReplayPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: CounterfactualReplayPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - i * HOUR,
      signals: [],
      detail: 'replayed=4 agreements=3 disagreements=1 details=4 notes=0 judges=1 sources=1',
    }));
  }
  return out.reverse();
}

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
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'replayed=4 agreements=3 disagreements=1 details=0 notes=0 judges=1 sources=1'),
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('appendCounterfactualReplayPass', () => {
  it('journals an ok row for a healthy replay with measured tallies', async () => {
    appendCounterfactualReplayPass(report(), { now: new Date(NOW_MS), journalPath });
    const lines = (await readFile(journalPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(row['v']).toBe(1);
    expect(row['at']).toBe(iso(NOW_MS));
    expect(row['state']).toBe('ok');
    expect(row['signals']).toEqual([]);
    expect(row['detail']).toContain('replayed=4');
    expect(row['detail']).toContain('judges=1');
  });

  it('journals a degraded no-replay row when the pass measured nothing', async () => {
    appendCounterfactualReplayPass(report({ replayed: 0, notes: 2, agreements: 0, disagreements: 0 }), { now: new Date(NOW_MS), journalPath });
    const row = JSON.parse((await readFile(journalPath, 'utf8')).trim()) as Record<string, unknown>;
    expect(row['state']).toBe('degraded');
    expect(row['signals']).toEqual(['no-replay']);
    expect(row['detail']).toContain('replayed=0');
  });

  it('does not signal no-replay when replayed=0 but the report carries no notes', async () => {
    appendCounterfactualReplayPass(report({ replayed: 0, notes: 0, agreements: 0, disagreements: 0 }), { now: new Date(NOW_MS), journalPath });
    const row = JSON.parse((await readFile(journalPath, 'utf8')).trim()) as Record<string, unknown>;
    expect(row['state']).toBe('ok');
    expect(row['signals']).toEqual([]);
  });
});

describe('appendCounterfactualReplayPassError', () => {
  it('journals a pass-error row carrying the scrubbed detail', async () => {
    appendCounterfactualReplayPassError('import failed: cannot find module', { now: new Date(NOW_MS), journalPath });
    const row = JSON.parse((await readFile(journalPath, 'utf8')).trim()) as Record<string, unknown>;
    expect(row['state']).toBe('error');
    expect(row['signals']).toEqual(['pass-error']);
    expect(row['detail']).toContain('import failed');
  });
});

describe('counterfactualReplayPassJournalPath', () => {
  it('resolves under the runs dir metrics/ by default', () => {
    expect(counterfactualReplayPassJournalPath('/x/runs')).toBe(join('/x/runs', 'metrics', 'improve-counterfactual-replay.jsonl'));
  });
});

describe('foldCounterfactualReplayPasses', () => {
  it('folds adverse rows per signal inside the window and tracks the newest rows', () => {
    const rows = [
      ...signalSeries('no-replay', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - 2 * HOUR, signals: ['pass-error'], state: 'error' }),
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['no-replay'] }),
      { atMs: Number.NaN, state: 'ok' as const, signals: [], detail: null },
    ];
    const fold = foldCounterfactualReplayPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(4);
    expect(fold.skippedRows).toBe(1);
    expect(fold.outOfWindow).toBe(1);
    const cell = fold.cells.get('no-replay')!;
    expect(cell.rows).toBe(3);
    expect(cell.days.size).toBe(2);
    expect(fold.newest?.signals).toContain('no-replay');
    expect(fold.newestClean).toBeNull();
  });

  it('treats a clean pass newer than the signal as recovery evidence', () => {
    const rows = [
      ...signalSeries('no-replay', { rows: 3, days: 2, newestAgeMs: 3 * HOUR }),
      ...okSeries({ rows: 1, newestAgeMs: HOUR }),
    ];
    const fold = foldCounterfactualReplayPasses(rows, NOW_MS, WINDOW_MS);
    expect(counterfactualReplayPassCells(fold)).toHaveLength(0);
  });
});

describe('counterfactualReplayPassCells', () => {
  it('emits only at the recurring bars with recency and no clean pass since', () => {
    const fold = foldCounterfactualReplayPasses(signalSeries('no-replay'), NOW_MS, WINDOW_MS);
    const cells = counterfactualReplayPassCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.signal).toBe('no-replay');
    expect(cells[0]!.rows).toBe(COUNTERFACTUAL_REPLAY_MIN_PASSES);
    expect(cells[0]!.days.size).toBe(COUNTERFACTUAL_REPLAY_MIN_DAYS);
  });

  it('suppresses a signal whose last sighting aged past the recency bound', () => {
    const fold = foldCounterfactualReplayPasses(
      signalSeries('no-replay', { newestAgeMs: (COUNTERFACTUAL_REPLAY_SIGNAL_RECENT_HOURS + 8) * HOUR }),
      NOW_MS, WINDOW_MS,
    );
    expect(counterfactualReplayPassCells(fold)).toHaveLength(0);
  });

  it('keeps reportable a signal still occurring while a different mode recovered', () => {
    const rows = [
      ...signalSeries('no-replay', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
      passRow({ atMs: NOW_MS - 5 * HOUR, signals: [] }),
      ...signalSeries('pass-error', { rows: 3, days: 2, newestAgeMs: HOUR, state: 'error' }),
    ];
    const fold = foldCounterfactualReplayPasses(rows, NOW_MS, WINDOW_MS);
    const cells = counterfactualReplayPassCells(fold);
    expect(cells.map((c) => c.signal).sort()).toEqual(['no-replay', 'pass-error']);
  });
});

describe('counterfactualReplayPassBacklogItems', () => {
  it('returns no items for a missing journal — a clean empty source', async () => {
    expect(await counterfactualReplayPassBacklogItems(base())).toEqual([]);
  });

  it('returns the degraded-source item alone for an unreadable journal', async () => {
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
    await mkdir(journalPath, { recursive: true }); // a directory at the file path
    const items = await counterfactualReplayPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('counterfactual-replay-degraded-');
    expect(items[0]!.title).toContain('cannot be read');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits one item per recurring signal with evidence-framed prompts', async () => {
    await writeJournal([
      ...signalSeries('no-replay', { rows: 3, days: 2 }).map((r) => journalRow({
        at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
      })),
      journalRow({ at: iso(NOW_MS - HOUR), state: 'ok', signals: [], detail: 'replayed=4 agreements=3 disagreements=1 details=4 notes=0 judges=1 sources=1' }),
    ]);
    const items = await counterfactualReplayPassBacklogItems(base());
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^counterfactual-replay-[0-9a-f]{16}$/);
    expect(item.title).toContain('measuring nothing');
    expect(item.area).toBe('counterfactual-replay');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.prompt).toContain('no-replay');
    expect(item.prompt).toContain('improve-counterfactual-replay.jsonl');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits pass-error and no-replay items from their own signals', async () => {
    await writeJournal([
      ...signalSeries('pass-error', { rows: 3, days: 2, state: 'error' }).map((r) => journalRow({
        at: iso(r.atMs), state: 'error', signals: ['pass-error'], detail: 'import failed',
      })),
      ...signalSeries('no-replay', { rows: 3, days: 2, newestAgeMs: 30 * 60_000 }).map((r) => journalRow({
        at: iso(r.atMs), state: 'degraded', signals: ['no-replay'], detail: 'replayed=0 notes=1',
      })),
    ]);
    const items = await counterfactualReplayPassBacklogItems(base());
    expect(items).toHaveLength(2);
    const titles = items.map((i) => i.title).join(' | ');
    expect(titles).toContain('failing before reporting');
    expect(titles).toContain('measuring nothing');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits nothing for a non-fleet repository', async () => {
    await writeJournal(signalSeries('no-replay').map((r) => journalRow({
      at: iso(r.atMs), state: r.state, signals: r.signals,
    })));
    expect(await counterfactualReplayPassBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
  });
});
