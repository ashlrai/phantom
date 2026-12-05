import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldRankingJournal,
  MARKET_RANKING_MAX_ITEMS,
  MARKET_RANKING_WINDOW_HOURS,
  marketRankingBacklogItems,
  RANKING_MIN_INSTANTS,
  rankingCells,
} from '../src/core/improve/market-ranking-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { VERDICT_LOW_EMPTY_RATE } from '../src/core/fleet/lane-yield-verdict.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture timestamps are epoch seconds like dispatchd's market_metric writes. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const NOW_S = Math.floor(NOW_MS / 1000);
/** Epoch seconds `msAgo` milliseconds before NOW_MS. */
const sec = (msAgo: number): number => Math.floor((NOW_MS - msAgo) / 1000);

/** One lane's ranking_inputs entry; spec keys override the healthy defaults. */
function laneInput(spec: Record<string, unknown> = {}): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    running: 0,
    target: 2,
    quota: null,
    empty_rate: 0.1,
    yield_rate: 0.7,
    cost_class: 'included',
    latency_s: 120,
    latency_source: 'model_phase',
    posture: 'balanced',
    fit: 'exact',
  };
  for (const [k, v] of Object.entries(spec)) entry[k] = v;
  return entry;
}

/** One work-market.v1 route_decision row carrying the given per-lane ranking_inputs. */
function decisionRow(tsSec: number, inputs: Record<string, unknown>, job = 'job-1'): string {
  return J({
    schema: 'work-market.v1',
    event: 'route_decision',
    job,
    chosen_lane: 'claude',
    preferred_lane: null,
    work_class: 'code',
    override: null,
    rejected_lanes: [],
    reason_codes: [],
    ranking_inputs: inputs,
    ts: tsSec,
  });
}

/** A healthy fleet snapshot: claude and codex read neutral on every tracked field. */
function healthyFleet(): Record<string, unknown> {
  return {
    claude: laneInput(),
    codex: laneInput({ latency_s: 150, latency_source: 'session_wall' }),
  };
}

/**
 * n route_decision rows across `days` distinct UTC days ending today —
 * one market snapshot per tick. `specs` maps lane → entry overrides
 * merged over healthyFleet(); `jobsPerTick` re-records the same
 * snapshot under distinct job ids the way a busy tick does.
 */
function decisionSeries(
  days: number,
  perDay: number,
  specs: Record<string, Record<string, unknown>> = {},
  jobsPerTick = 1,
): string[] {
  const inputs: Record<string, unknown> = { ...healthyFleet() };
  for (const [lane, spec] of Object.entries(specs)) {
    inputs[lane] = laneInput(spec);
  }
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const ts = sec(d * DAY + i * HOUR);
      for (let j = 0; j < jobsPerTick; j++) {
        rows.push(decisionRow(ts, inputs, `job-${d}-${i}-${j}`));
      }
    }
  }
  return rows;
}

describe('foldRankingJournal', () => {
  it('keeps only in-window work-market.v1 route_decision rows carrying ranking_inputs', () => {
    const inputs = { claude: laneInput() };
    const rows = [
      decisionRow(NOW_S, inputs, 'a'),
      decisionRow(NOW_S - HOUR / 1000, inputs, 'b'),
      // Wrong schema, wrong event name (spelled out so the prefilter sees it), bad ts, non-JSON.
      J({ schema: 'other.v9', event: 'route_decision', ranking_inputs: inputs, ts: NOW_S }),
      J({ schema: 'work-market.v1', event: 'posture', lanes: {}, ts: NOW_S }),
      J({ schema: 'work-market.v1', event: 'route_decision', ranking_inputs: inputs, ts: 'soon' }),
      J({ schema: 'work-market.v1', event: 'route_decision', ranking_inputs: inputs, ts: -5 }),
      'not json {"event":"route_decision"',
      '',
      // Out-of-window and beyond the +300 s skew: skipped as non-evidence, not invalid.
      decisionRow(NOW_S - MARKET_RANKING_WINDOW_HOURS * 3600 - 10, inputs, 'old'),
      decisionRow(NOW_S + 600, inputs, 'future'),
      // Producer-valid non-evidence: the invalid_requirements verdict carries no
      // ranking_inputs — skipped silently, never counted as a record or invalid.
      J({ schema: 'work-market.v1', event: 'route_decision', job: 'bad', chosen_lane: null, rejected_lanes: [], reason_codes: ['invalid_requirements'], ts: NOW_S }),
      J({ schema: 'work-market.v1', event: 'route_decision', job: 'bad2', ranking_inputs: 'nope', ts: NOW_S }),
      // Other events never reach the parse: no '"event":"route_decision"' substring.
      J({ schema: 'work-market.v1', event: 'posture', lanes: {}, ts: NOW_S }),
      J({ schema: 'work-market.v1', event: 'unfed_capacity', ts: NOW_S }),
    ].join('\n');
    const fold = foldRankingJournal(rows, NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(fold.records).toBe(2);
    // bad-schema, string-ts, negative-ts and the non-JSON line count
    // invalid; out-of-window/future rows, the no-inputs verdict and
    // other-event rows are skipped before or inside the contract
    // without counting (posture/unfed rows never reach the parse).
    expect(fold.invalidRows).toBe(4);
  });

  it('collapses rows of one tick into a single (ts, lane) instant and keeps disagreeing readings unknown', () => {
    const ts = sec(HOUR);
    // Two jobs of one tick: the first records a low yield, the second a healthy one —
    // the instant's distinct value set is {0.3, 0.7}, so no all-adverse verdict.
    const rows = [
      decisionRow(ts, { devin: laneInput({ yield_rate: 0.3 }) }, 'j1'),
      decisionRow(ts, { devin: laneInput({ yield_rate: 0.7 }) }, 'j2'),
      // A second tick where every row agrees on the low reading.
      decisionRow(ts - 3600, { devin: laneInput({ yield_rate: 0.3 }) }, 'j3'),
      decisionRow(ts - 3600, { devin: laneInput({ yield_rate: 0.3 }) }, 'j4'),
    ].join('\n');
    const fold = foldRankingJournal(rows, NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(fold.records).toBe(4);
    expect(fold.instants.size).toBe(2);
    const mixed = fold.instants.get(`${ts}|devin`)!;
    expect([...mixed.yields].sort()).toEqual([0.3, 0.7]);
    const clean = fold.instants.get(`${ts - 3600}|devin`)!;
    expect([...clean.yields]).toEqual([0.3]);
  });

  it('skips malformed lane entries and out-of-shape field values without inventing evidence', () => {
    const inputs: Record<string, unknown> = {
      'bad lane!': laneInput({ yield_rate: 0.1 }),
      devin: laneInput({
        yield_rate: 'high',          // wrong type — not a rate
        empty_rate: 1.7,             // out of the writer's 0..1 bound
        latency_s: -5,               // negative — the writer never emits it
        latency_source: 'vibes',
      }),
      claude: laneInput({ yield_rate: 0.65 }),
      'not-a-record': 42,
    };
    const fold = foldRankingJournal(decisionRow(NOW_S, inputs), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(fold.records).toBe(1);
    const devin = fold.instants.get(`${NOW_S}|devin`)!;
    expect(devin.yields.size).toBe(0);
    expect(devin.empties.size).toBe(0);
    expect(devin.latencies.size).toBe(0);
    expect(fold.instants.get(`${NOW_S}|bad lane!`)).toBeUndefined();
    expect(fold.instants.get(`${NOW_S}|not-a-record`)).toBeUndefined();
    expect(fold.instants.get(`${NOW_S}|claude`)!.yields.has(0.65)).toBe(true);
    // Null fields stay absent — an unmeasured input is never evidence.
    const nulled = foldRankingJournal(decisionRow(NOW_S, { devin: laneInput({ yield_rate: null, empty_rate: null, latency_s: null }) }), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    const empty = nulled.instants.get(`${NOW_S}|devin`)!;
    expect(empty.yields.size).toBe(0);
    expect(empty.empties.size).toBe(0);
    expect(empty.latencies.size).toBe(0);
  });
});

describe('rankingCells', () => {
  it('emits yield-low only at the instant, day and share bars', () => {
    // Below the instant bar.
    const few = foldRankingJournal(decisionSeries(3, 1, { devin: { yield_rate: 0.3 } }).slice(0, RANKING_MIN_INSTANTS - 1).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(few)).toEqual([]);

    // One day only — a burst, not a pattern.
    const oneDay = foldRankingJournal(decisionSeries(1, RANKING_MIN_INSTANTS + 2, { devin: { yield_rate: 0.3 } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(oneDay)).toEqual([]);

    // A disagreeing instant reads known-but-not-adverse: two rows of one tick
    // record 0.3 and 0.7 for the same lane, so that instant cannot count adverse.
    // Half-hour offsets keep these ticks clear of the series' whole-hour marks.
    const disagreeTs = [sec(30 * 60_000), sec(90 * 60_000)];
    const disagree = [
      ...disagreeTs.flatMap((t) => [
        decisionRow(t, { devin: laneInput({ yield_rate: 0.3 }) }, `a${t}`),
        decisionRow(t, { devin: laneInput({ yield_rate: 0.7 }) }, `b${t}`),
      ]),
      ...decisionSeries(3, 3, { devin: { yield_rate: 0.3 } }),
    ].join('\n');
    const disagreeCells = rankingCells(foldRankingJournal(disagree, NOW_MS, MARKET_RANKING_WINDOW_HOURS));
    const disagreeCell = disagreeCells.find((c) => c.kind === 'yield-low' && c.lane === 'devin')!;
    // 9 clean adverse + 2 mixed-known instants: still emits, known counts all 11.
    expect(disagreeCell).toMatchObject({ adverse: 9, known: 11 });

    // Recurring: adverse on every sample across 3 days.
    const recurring = foldRankingJournal(decisionSeries(3, 3, { devin: { yield_rate: 0.3 } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    const cells = rankingCells(recurring);
    const yieldCell = cells.find((c) => c.kind === 'yield-low' && c.lane === 'devin')!;
    expect(yieldCell).toMatchObject({ kind: 'yield-low', lane: 'devin', adverse: 9, known: 9 });
    expect(yieldCell.days).toHaveLength(3);
    expect(yieldCell.extreme).toBeCloseTo(0.3);
    expect(yieldCell.lowerBound).toBe(false);
    expect(rankingCells(recurring, true)[0]!.lowerBound).toBe(true);
  });

  it('enforces the share bar: adverse dips below half of known samples never emit', () => {
    // 6 adverse instants across days 0-2, plus 8 healthy instants on days 3-4 —
    // 6/14 = 43% < RANKING_MIN_SHARE, even though the adverse count and day
    // spread both clear their bars.
    const adverseTs = [sec(0), sec(HOUR), sec(DAY), sec(DAY + HOUR), sec(2 * DAY), sec(2 * DAY + HOUR)];
    const healthyTs = [sec(3 * DAY), sec(3 * DAY + HOUR), sec(3 * DAY + 2 * HOUR), sec(3 * DAY + 3 * HOUR),
      sec(4 * DAY), sec(4 * DAY + HOUR), sec(4 * DAY + 2 * HOUR), sec(4 * DAY + 3 * HOUR)];
    const crafted = [
      ...adverseTs.map((t) => decisionRow(t, { devin: laneInput({ yield_rate: 0.3 }) })),
      ...healthyTs.map((t) => decisionRow(t, { devin: laneInput({ yield_rate: 0.7 }) })),
    ].join('\n');
    const fold = foldRankingJournal(crafted, NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(fold).filter((c) => c.lane === 'devin')).toEqual([]);
  });

  it('emits empty-high at the fleet low-yield bar and ignores values below it', () => {
    const high = foldRankingJournal(decisionSeries(3, 3, { devin: { empty_rate: VERDICT_LOW_EMPTY_RATE } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    const cell = rankingCells(high).find((c) => c.kind === 'empty-high' && c.lane === 'devin')!;
    expect(cell).toMatchObject({ kind: 'empty-high', lane: 'devin', adverse: 9, known: 9 });
    expect(cell.extreme).toBeCloseTo(VERDICT_LOW_EMPTY_RATE);

    // Just under the bar is healthy evidence, not a cell.
    const under = foldRankingJournal(decisionSeries(3, 3, { devin: { empty_rate: VERDICT_LOW_EMPTY_RATE - 0.01 } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(under).filter((c) => c.kind === 'empty-high')).toEqual([]);
  });

  it('emits latency-high only against a same-instant fleet median with the absolute floor', () => {
    // devin reads 2000s against a fleet median near 150s — far over the floor.
    const slow = foldRankingJournal(decisionSeries(3, 3, { devin: { latency_s: 2000, latency_source: 'session_wall' } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    const cell = rankingCells(slow).find((c) => c.kind === 'latency-high' && c.lane === 'devin')!;
    expect(cell).toMatchObject({ kind: 'latency-high', lane: 'devin', adverse: 9, known: 9 });
    expect(cell.fleetMedianSeconds).toBeCloseTo(150);
    // The healthy fleet lanes are not flagged.
    expect(rankingCells(slow).filter((c) => c.kind === 'latency-high' && c.lane !== 'devin')).toEqual([]);

    // A uniformly slow fleet has no relative evidence: median 2000 → bar 4000.
    const uniform = decisionSeries(3, 3, {
      claude: { latency_s: 2000 }, codex: { latency_s: 2000 }, devin: { latency_s: 2000 },
    });
    const uniformFold = foldRankingJournal(uniform.join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(uniformFold).filter((c) => c.kind === 'latency-high')).toEqual([]);

    // A single lane carrying latency has no fleet median to compare against.
    const soloInputs = { devin: laneInput({ latency_s: 5000 }) };
    const soloRows: string[] = [];
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 3; i++) soloRows.push(decisionRow(sec(d * DAY + i * HOUR), soloInputs));
    }
    const soloFold = foldRankingJournal(soloRows.join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(soloFold).filter((c) => c.kind === 'latency-high')).toEqual([]);

    // Below the absolute floor even when relatively slow: 300s vs median 120 → bar 600.
    const mild = foldRankingJournal(decisionSeries(3, 3, { devin: { latency_s: 300 } }).join('\n'), NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    expect(rankingCells(mild).filter((c) => c.kind === 'latency-high')).toEqual([]);
  });

  it('sorts cells deterministically by kind then lane', () => {
    const rows = [
      ...decisionSeries(3, 3, { devin: { yield_rate: 0.3, empty_rate: 0.9, latency_s: 2000 } }),
      ...decisionSeries(3, 3, { zai: { yield_rate: 0.2 } }),
    ].join('\n');
    const fold = foldRankingJournal(rows, NOW_MS, MARKET_RANKING_WINDOW_HOURS);
    const cells = rankingCells(fold);
    expect(cells.length).toBeGreaterThanOrEqual(4);
    const keys = cells.map((c) => `${c.kind}:${c.lane}`);
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
    expect(cells.some((c) => c.kind === 'yield-low' && c.lane === 'zai')).toBe(true);
  });
});

describe('marketRankingBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'market-ranking-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose metrics/work-market.jsonl carries the given rows. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'metrics', 'work-market.jsonl'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits one item per recurring adverse ranking-input cell', async () => {
    const rows = decisionSeries(3, 3, {
      devin: { yield_rate: 0.3, empty_rate: 0.9, latency_s: 2000 },
      zai: { yield_rate: 0.2 },
    });
    const dir = await runsDir('runs-cells', rows);
    const items = await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    // devin yields-low + empty-high + latency-high, zai yields-low.
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'market-ranking' });
      expect(item.id).toMatch(/^market-ranking-[0-9a-f]{16}$/);
      expect(item.prompt).toContain('work-market.jsonl');
      expect(item.prompt).toContain('ranking_inputs');
      expect(item.prompt).toContain('route_decision');
      expect(item.prompt).toContain('no-change');
      expect(item.prompt).not.toContain('lower bound');
    }
    const yieldItem = items.find((i) => i.title.includes('below its neutral yield'))!;
    expect(yieldItem.title).toContain('devin');
    expect(yieldItem.prompt).toContain('yield_rate');
    expect(yieldItem.prompt).toContain('adaptive.json');
    const emptyItem = items.find((i) => i.title.includes('mostly empty'))!;
    expect(emptyItem.prompt).toContain('empty_rate');
    expect(emptyItem.prompt).toContain('jobs.jsonl');
    const latencyItem = items.find((i) => i.title.includes('far slower'))!;
    expect(latencyItem.prompt).toContain('latency_s');
    expect(latencyItem.prompt).toContain('latency_source');
    expect(latencyItem.prompt).toContain('2000');
  });

  it('emits nothing for missing evidence, another repository, or below-bar cells', async () => {
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW_MS) })).toEqual([]);

    // A journal directory instead of a file.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'work-market.jsonl'), { recursive: true });
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: notFile, now: new Date(NOW_MS) })).toEqual([]);

    // Rows exist but no ranking_inputs ever carried an adverse cell.
    const healthy = await runsDir('runs-healthy', decisionSeries(3, 3));
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: healthy, now: new Date(NOW_MS) })).toEqual([]);

    // Below the day bar: one burst day of adverse readings.
    const thin = await runsDir('runs-thin', decisionSeries(1, RANKING_MIN_INSTANTS + 4, { devin: { yield_rate: 0.3 } }));
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: new Date(NOW_MS) })).toEqual([]);
    expect(await marketRankingBacklogItems({ repo: 'ashlrai/lexicon', runsDir: thin, now: new Date(NOW_MS) })).toEqual([]);
    expect(await marketRankingBacklogItems({ repo: '', runsDir: thin, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = decisionSeries(3, 3, { devin: { yield_rate: 0.3 } });
    // Pad the journal past the 32 MiB tail bound so the read reports truncated.
    const pad = 'x'.repeat(33 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'metrics', 'work-market.jsonl'), pad + '\n' + rows.join('\n') + '\n');
    const items = await marketRankingBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = decisionSeries(3, 3, {
      devin: { yield_rate: 0.3, empty_rate: 0.9, latency_s: 2000 },
      zai: { yield_rate: 0.2 },
      'codex-personal': { empty_rate: 0.85 },
    });
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) };
    const first = await marketRankingBacklogItems(opts);
    const second = await marketRankingBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(first.length).toBeLessThanOrEqual(MARKET_RANKING_MAX_ITEMS);
    const limited = await marketRankingBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends market-ranking items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'metrics'), { recursive: true });
      await writeFile(join(runs, 'metrics', 'work-market.jsonl'),
        decisionSeries(3, 3, { devin: { yield_rate: 0.3 } }).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const rankingItems = first.items.filter((i) => i.id.startsWith('market-ranking-'));
      expect(rankingItems).toHaveLength(1);
      expect(rankingItems[0]!.area).toBe('market-ranking');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(rankingItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('market-ranking-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('market-ranking-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
