import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  scorecardSeries,
  scorecardTrendBacklogItems,
  SCORECARD_TREND_MAX_ITEMS,
} from '../src/core/improve/scorecard-trend-backlog.js';
import type { FleetScorecard } from '../src/core/fleet/scorecard.js';
import type {
  ScorecardHistoryReadResult,
  ScorecardSnapshotRecord,
} from '../src/core/fleet/scorecard-history.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-scorecard-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z').getTime();
const DAY = 24 * 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

const SQ = { sourceState: 'healthy', complete: true, reasons: [] } as const;
const DEGRADED_SQ = { sourceState: 'degraded', complete: false, reasons: ['byte-limit'] } as const;
const COST_CAPPED_SQ = { sourceState: 'degraded', complete: false, reasons: ['cost-join-capped'] } as const;

type Sq = typeof SQ | typeof DEGRADED_SQ | typeof COST_CAPPED_SQ | { sourceState: 'missing'; complete: boolean; reasons: string[] };

interface SectionInit {
  /** The recorded field value; undefined leaves the field null (unknown). */
  value?: number | null;
  sq?: Sq;
}

interface JudgeInit {
  /** judge.failureRate — the compared field. */
  rate?: number | null;
  calls?: number | null;
  /** judge.verdicts — calls minus parse/network failures; the starved signal's compared field. */
  verdicts?: number | null;
  failures?: { parse: number | null; network: number | null; total: number | null } | null;
  sq?: Sq;
}

interface LatencyInit {
  /** latency.dispatchToVerdictMsMedian — the compared field. */
  median?: number | null;
  mean?: number | null;
  sampleSize?: number | null;
  sq?: Sq;
}

interface MemoryInit {
  /** memory.rssGbHours — the compared field (window-total GB·hours). */
  rssGbHours?: number | null;
  /** memory.jobs — the per-job normalization sibling. */
  jobs?: number | null;
  impact?: number | null;
  impactPerGbHour?: number | null;
  sq?: Sq;
}

interface CostInit {
  /** cost.perMergedChangeUsd — the cost-rise signal's compared field. */
  value?: number | null;
  /** cost.mergedChanges — the realized-merge denominator the token signals divide by. */
  mergedChanges?: number | null;
  totalCostUsd?: number | null;
  totalTokensIn?: number | null;
  totalTokensOut?: number | null;
  /** cost.capped — buildCostSection's join-bound flag. */
  capped?: boolean;
  sq?: Sq;
}

/** One byEngine split row as computeFleetScorecard records it. */
interface EngineRow {
  engine: string;
  model: string;
  dispatches: number;
  realizedMerges: number;
  releasedMerges?: number | null;
  costUsd: number;
  tokensIn?: number;
  tokensOut?: number;
  /** Derived by the writer; tests may pass it explicitly or let the fixture compute it. */
  costPerRealizedMergeUsd?: number | null;
}

/**
 * A minimal FleetScorecard carrying only the sections the fold reads;
 * unspecified sections stay null-valued so they can never fire. Cast
 * because the real computeFleetScorecard emits every section — the
 * backlog fold validates each section it touches structurally.
 */
function scorecard(init: {
  merges?: SectionInit;
  cost?: CostInit;
  proposals?: SectionInit;
  learning?: SectionInit;
  /** learning.skillCardsWritten — the skill-cards-stall signal's compared count. */
  skillCardsWritten?: number | null;
  /** proposals.partial — the partial-capture signal's compared count. */
  partial?: number | null;
  judge?: JudgeInit;
  latency?: LatencyInit;
  memory?: MemoryInit;
  /** byEngine split rows; undefined leaves the section empty like a failed attribution join. */
  byEngine?: EngineRow[];
} = {}): FleetScorecard {
  const sec = (name: string, init_: SectionInit | undefined, fields: Record<string, unknown>) => ({
    sourceQuality: init_?.sq ?? SQ,
    [name]: init_?.value ?? null,
    ...fields,
  });
  return {
    window: '7d',
    generatedAt: iso(0),
    proposals: { ...sec('filed', init.proposals, {}), complete: null, partial: init.partial ?? null },
    judge: {
      sourceQuality: init.judge?.sq ?? SQ,
      calls: init.judge?.calls ?? null,
      verdicts: init.judge?.verdicts ?? null,
      failures: init.judge?.failures ?? { parse: null, network: null, total: null },
      failureRate: init.judge?.rate ?? null,
    },
    merges: { ...sec('realized', init.merges, {}), released: null, releasedState: 'uncommissioned' },
    cost: {
      sourceQuality: init.cost?.sq ?? SQ,
      perMergedChangeUsd: init.cost?.value ?? null,
      mergedChanges: init.cost?.mergedChanges ?? null,
      totalCostUsd: init.cost?.totalCostUsd ?? null,
      totalTokensIn: init.cost?.totalTokensIn ?? null,
      totalTokensOut: init.cost?.totalTokensOut ?? null,
      capped: init.cost?.capped ?? false,
    },
    latency: {
      sourceQuality: init.latency?.sq ?? SQ,
      sampleSize: init.latency?.sampleSize ?? null,
      dispatchToVerdictMsMedian: init.latency?.median ?? null,
      dispatchToVerdictMsMean: init.latency?.mean ?? null,
    },
    learning: { ...sec('rejectionLessonsWritten', init.learning, {}), skillCardsWritten: init.skillCardsWritten ?? null },
    byEngine: (init.byEngine ?? []).map((row) => ({
      engine: row.engine,
      model: row.model,
      dispatches: row.dispatches,
      realizedMerges: row.realizedMerges,
      releasedMerges: row.releasedMerges ?? null,
      costUsd: row.costUsd,
      tokensIn: row.tokensIn ?? 0,
      tokensOut: row.tokensOut ?? 0,
      costPerRealizedMergeUsd: row.costPerRealizedMergeUsd !== undefined
        ? row.costPerRealizedMergeUsd
        : row.realizedMerges > 0 ? row.costUsd / row.realizedMerges : null,
    })),
    capability: { sourceQuality: SQ, state: 'unavailable' },
    memory: {
      sourceQuality: init.memory?.sq ?? SQ,
      jobs: init.memory?.jobs ?? null,
      rssGbHours: init.memory?.rssGbHours ?? null,
      impact: init.memory?.impact ?? null,
      impactPerGbHour: init.memory?.impactPerGbHour ?? null,
    },
  } as unknown as FleetScorecard;
}

function rec(tsMsAgo: number, window: '7d' | '30d', card: FleetScorecard): ScorecardSnapshotRecord {
  return { ts: iso(tsMsAgo), window, scorecard: card };
}

function history(records: ScorecardSnapshotRecord[], over: Partial<ScorecardHistoryReadResult> = {}): ScorecardHistoryReadResult {
  return {
    records,
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: 1,
    bytesRead: 1024,
    rowsScanned: records.length,
    invalidRows: 0,
    unreadableFiles: 0,
    ...over,
  };
}

/** A 10-day daily '7d' series whose merges.realized steps down at the end. */
function mergesDeclineHistory(newestRealized: number, priorRealized = 10): ScorecardHistoryReadResult {
  const records: ScorecardSnapshotRecord[] = [];
  for (let d = 10; d >= 1; d--) {
    const realized = d === 1 ? newestRealized : priorRealized;
    records.push(rec(d * DAY, '7d', scorecard({ merges: { value: realized } })));
  }
  return history(records);
}

describe('scorecardSeries', () => {
  it('dedupes same-ts window records and drops malformed rows', () => {
    const good = rec(DAY, '7d', scorecard());
    const records = [
      good,
      { ...good }, // same ts+window → deduped
      { ts: 'not-a-date', window: '7d', scorecard: scorecard() } as unknown as ScorecardSnapshotRecord,
      { ts: iso(2 * DAY), window: '14d', scorecard: scorecard() } as unknown as ScorecardSnapshotRecord,
      { ts: iso(3 * DAY), window: '30d', scorecard: null } as unknown as ScorecardSnapshotRecord,
      rec(4 * DAY, '30d', scorecard()),
    ];
    const series = scorecardSeries(records);
    expect(series.get('7d')).toHaveLength(1);
    expect(series.get('30d')).toHaveLength(1);
  });
});

describe('scorecardTrendBacklogItems', () => {
  it('emits a merges-decline item when realized merges at least halve week over week', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mergesDeclineHistory(2),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('realized merges: 10');
    expect(item.prompt).toContain('→ 2');
    expect(item.prompt).toContain('healthy and complete');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet below the halving bar, under the merge baseline, or on improvement', async () => {
    // 10 → 6 is a 40% drop: real, but under the ≥50% bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesDeclineHistory(6), now: new Date(NOW),
    })).toEqual([]);
    // Baseline of 4 is under the ≥5 bar even though 4 → 1 is an 75% drop.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesDeclineHistory(1, 4), now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesDeclineHistory(14), now: new Date(NOW),
    })).toEqual([]);
  });

  /** A 10-day daily '7d' series whose merges.realized steps to zero at the end while proposals keep filing. */
  function mergesStallHistory(newestRealized: number, priorRealized = 4, newestFiled = 5, priorFiled = 5): ScorecardHistoryReadResult {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const stalled = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        merges: { value: stalled ? newestRealized : priorRealized },
        proposals: { value: stalled ? newestFiled : priorFiled },
      })));
    }
    return history(records);
  }

  it('emits a merges-stall item when realized merges hit zero below the decline baseline while proposals keep filing', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mergesStallHistory(0, 4),
      now: new Date(NOW),
    });
    // prior 4 is under merges-decline's ≥5 baseline, so the halving signal
    // cannot see this collapse — merges-stall is the only emitter.
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-stall']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('realized merges: 4');
    expect(item.prompt).toContain('→ 0');
    expect(item.prompt).toContain('5 proposal(s) still filed');
    expect(item.prompt).toContain('healthy and complete');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps merges-stall honest: band edges, non-zero newest, dead intake and degraded endpoints stay quiet', async () => {
    // prior 2 is under the ≥3 stall baseline — one stray merge is not a pipeline.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesStallHistory(0, 2), now: new Date(NOW),
    })).toEqual([]);
    // prior 3 is the baseline edge and does fire.
    const atBar = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesStallHistory(0, 3), now: new Date(NOW),
    });
    expect(atBar.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-stall']);
    // newest 1 is not a stall — one merge still landed.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesStallHistory(1, 4), now: new Date(NOW),
    })).toEqual([]);
    // Dead intake is proposals-stall's claim, not this cell's: filed 5 → 0
    // leaves merges-stall quiet (proposals-stall still fires on its own bar).
    const deadIntake = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesStallHistory(0, 4, 0, 5), now: new Date(NOW),
    });
    expect(deadIntake.map((i) => i.id)).toEqual(['fleet-scorecard-7d-proposals-stall']);
    // Thin continuing intake under the ≥3 filed bar cannot prove the pipeline should have merged.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mergesStallHistory(0, 4, 2, 5), now: new Date(NOW),
    })).toEqual([]);
    // Null filed at the newest endpoint is unknown, never a quiet fleet.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? 0 : 4 },
        proposals: { value: d === 1 ? null : 5 },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    })).toEqual([]);
    // A degraded merges section at the newest endpoint withholds the cell.
    const degraded: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      degraded.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? 0 : 4, sq: d === 1 ? DEGRADED_SQ : SQ },
        proposals: { value: 5 },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(degraded), now: new Date(NOW),
    })).toEqual([]);
  });

  it('leaves ≥5-prior collapses to merges-decline rather than double-reporting', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mergesStallHistory(0, 10),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
  });

  it('evaluates merges-stall on the 30d window independently', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 20; d >= 1; d--) {
      const stalled = d === 1;
      records.push(rec(d * DAY, '30d', scorecard({
        merges: { value: stalled ? 0 : 4 },
        proposals: { value: 6 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-30d-merges-stall']);
    expect(items[0]!.prompt).toContain('30d realized merges: 4');
  });

  it('emits a cost-rise item on a ≥50% week-over-week rise from a positive baseline', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const cost = d === 1 ? 3.5 : 2.0;
      records.push(rec(d * DAY, '7d', scorecard({ cost: { value: cost } })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-cost-rise']);
    expect(items[0]!.prompt).toContain('$2');
    expect(items[0]!.prompt).toContain('$3.5');
  });

  it('stays quiet on a sub-50% cost rise, a zero baseline, or a null endpoint', async () => {
    const series = (newest: number | null, prior = 2.0): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ cost: { value: d === 1 ? newest : prior } })));
      }
      return history(records);
    };
    // 2.0 → 2.9 is +45%.
    expect(await scorecardTrendBacklogItems({ repo: 'ashlrai/phantom', history: series(2.9), now: new Date(NOW) })).toEqual([]);
    // prior 0 → newest positive is not a "rise" the bar covers (prior > 0 required).
    expect(await scorecardTrendBacklogItems({ repo: 'ashlrai/phantom', history: series(5, 0), now: new Date(NOW) })).toEqual([]);
    // null newest is unknown, never zero.
    expect(await scorecardTrendBacklogItems({ repo: 'ashlrai/phantom', history: series(null), now: new Date(NOW) })).toEqual([]);
  });

  it('emits stall items when filed proposals or rejection lessons hit zero against their baselines', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const stalled = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        proposals: { value: stalled ? 0 : 5 },
        learning: { value: stalled ? 0 : 4 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-proposals-stall',
      'fleet-scorecard-7d-lessons-stall',
    ]);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('keeps stall baselines honest: under-bar priors and non-zero newest stay quiet', async () => {
    const mk = (newest: number, prior: number): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ proposals: { value: d === 1 ? newest : prior } })));
      }
      return history(records);
    };
    // prior 2 is under the ≥3 bar.
    expect(await scorecardTrendBacklogItems({ repo: 'ashlrai/phantom', history: mk(0, 2), now: new Date(NOW) })).toEqual([]);
    // newest 1 is not a stall.
    expect(await scorecardTrendBacklogItems({ repo: 'ashlrai/phantom', history: mk(1, 6), now: new Date(NOW) })).toEqual([]);
  });

  function skillCardsHistory(newest: number | null, prior = 2): ScorecardHistoryReadResult {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', scorecard({ skillCardsWritten: d === 1 ? newest : prior })));
    }
    return history(records);
  }

  it('emits a skill-cards-stall item when verified skill-card writes hit zero against a minted baseline', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: skillCardsHistory(0, 2), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-skill-cards-stall']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("'skill-library:written'");
    expect(item.prompt).toContain('→ 0');
    expect(item.prompt).toContain('skill-library');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps skill-cards-stall honest: unminted priors, non-zero or unknown newest and degraded endpoints stay quiet', async () => {
    // prior 0 means the pipeline was already quiet — nothing stalled.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: skillCardsHistory(0, 0), now: new Date(NOW),
    })).toEqual([]);
    // newest 1 is not a stall.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: skillCardsHistory(1, 3), now: new Date(NOW),
    })).toEqual([]);
    // null newest is unknown, never zero.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: skillCardsHistory(null, 3), now: new Date(NOW),
    })).toEqual([]);
    // A degraded learning section at the newest endpoint withholds the cell.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', scorecard({
        learning: { value: 4, sq: d === 1 ? DEGRADED_SQ : SQ },
        skillCardsWritten: d === 1 ? 0 : 4,
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a judge-failure-rise item when the failure rate jumps ≥15 points to ≥25% on ≥10-call endpoints', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        judge: adverse
          ? { rate: 0.3, calls: 20, failures: { parse: 4, network: 2, total: 6 } }
          : { rate: 0.1, calls: 20, failures: { parse: 1, network: 1, total: 2 } },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-judge-failure-rise']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('judge failure rate: 10% of 20');
    expect(item.prompt).toContain('→ 30% of 20');
    expect(item.prompt).toContain('2 → 6 recorded parse/network failure(s)');
    expect(item.prompt).toContain('judge-health');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps judge-failure-rise honest: thin calls, sub-bar jumps, sub-floor rates and improvements stay quiet', async () => {
    const mk = (newest: JudgeInit, prior: JudgeInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ judge: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    const failing = (rate: number, calls = 20, total = Math.round(rate * 20)) =>
      ({ rate, calls, failures: { parse: total, network: 0, total } });
    // Newest endpoint under the ≥10-call volume bar — a 40% rate on 5 calls is noise.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(failing(0.4, 5), failing(0.1)),
      now: new Date(NOW),
    })).toEqual([]);
    // +10-point jump (0.20 → 0.30) is under the ≥15-point bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(failing(0.3), failing(0.2)),
      now: new Date(NOW),
    })).toEqual([]);
    // 0.05 → 0.20 clears the jump but stays under the ≥25% floor.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(failing(0.2), failing(0.05)),
      now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(failing(0.05), failing(0.3)),
      now: new Date(NOW),
    })).toEqual([]);
    // A degraded judge section at either endpoint can never fire.
    const degraded = mk(
      { ...failing(0.3), sq: DEGRADED_SQ },
      failing(0.1),
    );
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: degraded, now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a judge-stall item when judged rows hit zero while proposals keep filing', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const stalled = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        judge: stalled
          ? { calls: 0, rate: null, failures: { parse: 0, network: 0, total: 0 } }
          : { calls: 20, rate: 0.1, failures: { parse: 1, network: 1, total: 2 } },
        proposals: { value: stalled ? 6 : 5 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-judge-stall']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("judge calls: 20 'judged' decision row(s)");
    expect(item.prompt).toContain('→ 0');
    expect(item.prompt).toContain('6 proposal(s) filed');
    expect(item.prompt).toContain('intake bar');
    expect(item.prompt).toContain('manager-judge-unavailable');
    expect(item.prompt).toContain('gate 7 fail closed');
    expect(item.prompt).toContain('judge-health');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps judge-stall honest: thin priors, nonzero newest, dead intake, unknown filed and degraded endpoints stay quiet', async () => {
    const mk = (
      newest: JudgeInit,
      prior: JudgeInit,
      newestFiled: number | null = 6,
      newestProposalsSq: Sq = SQ,
    ): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({
          judge: d === 1 ? newest : prior,
          proposals: {
            value: d === 1 ? newestFiled : 5,
            ...(d === 1 ? { sq: newestProposalsSq } : {}),
          },
        })));
      }
      return history(records);
    };
    const judged = (calls: number | null, sq?: Sq): JudgeInit => ({
      calls,
      rate: calls === 0 || calls === null ? null : 0.1,
      failures: calls === 0 || calls === null
        ? { parse: 0, network: 0, total: 0 }
        : { parse: 1, network: 1, total: 2 },
      ...(sq !== undefined ? { sq } : {}),
    });
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    // Prior under the ≥10-call baseline — a quiet judge history cannot stall.
    expect(await run(mk(judged(0), judged(6)))).toEqual([]);
    // Newest still judging — a thin week is not a stall.
    expect(await run(mk(judged(2), judged(20)))).toEqual([]);
    // Intake also stopped — proposals-stall's evidence, not judge-stall's.
    expect((await run(mk(judged(0), judged(20), 0))).map((i) => i.id))
      .toEqual(['fleet-scorecard-7d-proposals-stall']);
    // Newest filed under the ≥3 intake bar cannot prove intake continued.
    expect(await run(mk(judged(0), judged(20), 2))).toEqual([]);
    // Unknown filed at the newest endpoint stays unknown, never a zero-proof.
    expect(await run(mk(judged(0), judged(20), null))).toEqual([]);
    // A degraded judge section at either endpoint can never fire.
    expect(await run(mk(judged(0, DEGRADED_SQ), judged(20)))).toEqual([]);
    expect(await run(mk(judged(0), judged(20, DEGRADED_SQ)))).toEqual([]);
    // A degraded proposals section leaves newest filed unknown.
    expect(await run(mk(judged(0), judged(20), 6, DEGRADED_SQ))).toEqual([]);
    // Improvement emits nothing.
    expect(await run(mk(judged(25), judged(20)))).toEqual([]);
  });

  it('emits a judge-verdicts-starved item when calls continue but every judged row fails', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const starved = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        judge: starved
          ? { calls: 14, verdicts: 0, rate: 1, failures: { parse: 9, network: 5, total: 14 } }
          : { calls: 20, verdicts: 2, rate: 0.9, failures: { parse: 17, network: 1, total: 18 } },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    // The prior's 0.9 → 1.0 climb is a 10-point jump — under
    // judge-failure-rise's ≥15-point bar — so this cell is the only
    // signal the terminal state can emit through.
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-judge-verdicts-starved']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('judge real verdicts: 2 of 20');
    expect(item.prompt).toContain('→ 0 of 14');
    expect(item.prompt).toContain('judge-parse-failure or judge-network-failure fallback');
    expect(item.prompt).toContain('14 recorded failure(s)');
    expect(item.prompt).toContain('≥10-call volume bar');
    expect(item.prompt).toContain('failureRate is exactly 100%');
    expect(item.prompt).toContain('judge-health');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps judge-verdicts-starved honest: thin calls, landed verdicts, starved priors, unknown verdicts and degraded endpoints stay quiet', async () => {
    const mk = (newest: JudgeInit, prior: JudgeInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ judge: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    const working = { calls: 20, verdicts: 18, rate: 0.1, failures: { parse: 1, network: 1, total: 2 } };
    const starved = { calls: 14, verdicts: 0, rate: 1, failures: { parse: 9, network: 5, total: 14 } };
    // The prior endpoint never landed a verdict — already starved, nothing new stalled.
    expect(await run(mk(starved, { calls: 20, verdicts: 0, rate: 1, failures: { parse: 18, network: 2, total: 20 } }))).toEqual([]);
    // One landed verdict at the newest endpoint is not a starve; the prior's
    // near-total rate keeps judge-failure-rise's jump bar out of the read.
    expect(await run(mk(
      { calls: 14, verdicts: 1, rate: 0.93, failures: { parse: 12, network: 1, total: 13 } },
      { calls: 20, verdicts: 3, rate: 0.85, failures: { parse: 15, network: 2, total: 17 } },
    ))).toEqual([]);
    // Newest under the ≥10-call volume bar — 9 straight failures is thin evidence.
    expect(await run(mk(
      { calls: 9, verdicts: 0, rate: 1, failures: { parse: 6, network: 3, total: 9 } },
      working,
    ))).toEqual([]);
    // Prior under the ≥10-call volume bar cannot prove the path worked at baseline.
    expect(await run(mk(starved, { calls: 9, verdicts: 1, rate: 0.89, failures: { parse: 7, network: 1, total: 8 } }))).toEqual([]);
    // Null verdicts — a snapshot predating the field — stays unknown, never zero.
    expect(await run(mk(
      { calls: 14, rate: 1, failures: { parse: 9, network: 5, total: 14 } },
      { calls: 20, verdicts: 2, rate: 0.9, failures: { parse: 17, network: 1, total: 18 } },
    ))).toEqual([]);
    // A degraded judge section at either endpoint can never fire.
    expect(await run(mk({ ...starved, sq: DEGRADED_SQ }, working))).toEqual([]);
    expect(await run(mk(starved, { ...working, sq: DEGRADED_SQ }))).toEqual([]);
  });

  it('emits a judge-failure-class-flip item when the dominant failure class flips at a flat rate', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const flipped = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        judge: flipped
          ? { calls: 20, verdicts: 14, rate: 0.3, failures: { parse: 5, network: 1, total: 6 } }
          : { calls: 20, verdicts: 14, rate: 0.3, failures: { parse: 1, network: 5, total: 6 } },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    // The flat 0.3 → 0.3 rate keeps judge-failure-rise quiet and the
    // landed verdicts keep judge-verdicts-starved quiet, so this cell
    // is the only signal a same-rate class flip can emit through.
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-judge-failure-class-flip']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('judge failure mix:');
    expect(item.prompt).toContain('1/5 parse/network failure(s) (6 total) on 20');
    expect(item.prompt).toContain('→ 5/1 parse/network failure(s) (6 total) on 20');
    expect(item.prompt).toContain('≥70%-dominant');
    expect(item.prompt).toContain('≥10-call and ≥5-failure bars');
    expect(item.prompt).toContain('judge-parse-failure');
    expect(item.prompt).toContain('judge-network-failure');
    expect(item.prompt).toContain('judge-health');
    expect(item.prompt).toContain('no-change');
  });

  it('emits judge-failure-class-flip for the parse→network direction and alongside judge-failure-rise when the rate also jumps', async () => {
    const mk = (newest: JudgeInit, prior: JudgeInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ judge: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    // Parse-dominant prior flipping to network-dominant newest at the same flat rate.
    const flatFlip = await run(mk(
      { calls: 20, verdicts: 15, rate: 0.25, failures: { parse: 1, network: 4, total: 5 } },
      { calls: 20, verdicts: 15, rate: 0.25, failures: { parse: 4, network: 1, total: 5 } },
    ));
    expect(flatFlip.map((i) => i.id)).toEqual(['fleet-scorecard-7d-judge-failure-class-flip']);
    // A class flip riding a ≥15-point jump to ≥25% emits both cells —
    // signal-major order keeps the aggregate-rate signal first.
    const jumped = await run(mk(
      { calls: 20, verdicts: 12, rate: 0.4, failures: { parse: 7, network: 1, total: 8 } },
      { calls: 20, verdicts: 15, rate: 0.25, failures: { parse: 1, network: 4, total: 5 } },
    ));
    expect(jumped.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-judge-failure-rise',
      'fleet-scorecard-7d-judge-failure-class-flip',
    ]);
  });

  it('keeps judge-failure-class-flip honest: same class, no dominant class, thin failures or calls, null fields and degraded endpoints stay quiet', async () => {
    const mk = (newest: JudgeInit, prior: JudgeInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ judge: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    const netDom = { calls: 20, verdicts: 14, rate: 0.3, failures: { parse: 1, network: 5, total: 6 } };
    const parseDom = { calls: 20, verdicts: 14, rate: 0.3, failures: { parse: 5, network: 1, total: 6 } };
    // Same dominant class at both endpoints — network stays dominant while the mix shifts inside it.
    expect(await run(mk(
      { calls: 20, verdicts: 12, rate: 0.4, failures: { parse: 2, network: 6, total: 8 } },
      netDom,
    ))).toEqual([]);
    // No dominant class on either endpoint — 3/2 and 2/3 splits are mixes, not flips.
    expect(await run(mk(
      { calls: 20, verdicts: 15, rate: 0.25, failures: { parse: 2, network: 3, total: 5 } },
      { calls: 20, verdicts: 15, rate: 0.25, failures: { parse: 3, network: 2, total: 5 } },
    ))).toEqual([]);
    // Prior under the ≥5-failure bar cannot prove a dominant class.
    expect(await run(mk(parseDom, { calls: 20, verdicts: 16, rate: 0.2, failures: { parse: 4, network: 0, total: 4 } }))).toEqual([]);
    // Newest under the ≥5-failure bar — 4 straight network failures is thin evidence.
    expect(await run(mk({ calls: 20, verdicts: 16, rate: 0.2, failures: { parse: 0, network: 4, total: 4 } }, parseDom))).toEqual([]);
    // Under the ≥10-call volume bar on either endpoint.
    expect(await run(mk({ ...parseDom, calls: 8, verdicts: 2, rate: 0.75, failures: { parse: 5, network: 1, total: 6 } }, netDom))).toEqual([]);
    expect(await run(mk(parseDom, { ...netDom, calls: 8, verdicts: 2, rate: 0.75, failures: { parse: 1, network: 5, total: 6 } }))).toEqual([]);
    // A null failures.network — a snapshot predating the split — stays unknown, never a zero-share.
    expect(await run(mk(
      { calls: 20, verdicts: 14, rate: 0.3, failures: { parse: 5, network: null, total: 5 } },
      netDom,
    ))).toEqual([]);
    // A degraded judge section at either endpoint can never fire.
    expect(await run(mk({ ...parseDom, sq: DEGRADED_SQ }, netDom))).toEqual([]);
    expect(await run(mk(parseDom, { ...netDom, sq: DEGRADED_SQ }))).toEqual([]);
  });

  it('emits a verdict-latency-rise item when the dispatch-to-verdict median doubles past 4h on ≥8-pair endpoints', async () => {
    const H = 60 * 60 * 1000;
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        latency: adverse
          ? { median: 5 * H, mean: 6 * H, sampleSize: 12 }
          : { median: 2 * H, mean: 2.5 * H, sampleSize: 12 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-verdict-latency-rise']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('dispatch-to-verdict median latency: 2h');
    expect(item.prompt).toContain('→ 5h');
    expect(item.prompt).toContain('12 paired decision(s)');
    expect(item.prompt).toContain('fleet scorecard');
  });

  it('keeps verdict-latency-rise honest: thin samples, sub-4h newest medians, low priors and improvements stay quiet', async () => {
    const H = 60 * 60 * 1000;
    const M = 60 * 1000;
    const mk = (newest: LatencyInit, prior: LatencyInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ latency: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    // Newest under the ≥8-pair sample bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 9 * H, sampleSize: 5 }, { median: 2 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // 1.5h → 3h doubles but stays under the 4h floor — fleet-healthy speed.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 3 * H, sampleSize: 12 }, { median: 1.5 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Prior under the 30-minute baseline — small-number noise.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 10 * H, sampleSize: 12 }, { median: 20 * M, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Sub-double move: 3h → 5h is +67%, under the ×2 bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 5 * H, sampleSize: 12 }, { median: 3 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 2 * H, sampleSize: 12 }, { median: 6 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a verdict-latency-tail item when the mean doubles past 12h at ≥3× the newest median', async () => {
    const H = 60 * 60 * 1000;
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        latency: adverse
          ? { median: 2 * H, mean: 20 * H, sampleSize: 12 }
          : { median: 2 * H, mean: 5 * H, sampleSize: 12 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-verdict-latency-tail']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('dispatch-to-verdict MEAN latency: 5h');
    expect(item.prompt).toContain('→ 20h');
    expect(item.prompt).toContain('median held at 2h');
    expect(item.prompt).toContain('12 paired decision(s)');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps verdict-latency-tail honest: median-paced means, thin samples, low priors and degraded endpoints stay quiet', async () => {
    const H = 60 * 60 * 1000;
    const M = 60 * 1000;
    const mk = (newest: LatencyInit, prior: LatencyInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ latency: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    // The mean doubled past the floor but the median kept pace — the
    // overall-latency move belongs to verdict-latency-rise, not the tail.
    const paced = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 10 * H, mean: 20 * H, sampleSize: 12 }, { median: 2 * H, mean: 5 * H, sampleSize: 12 }),
      now: new Date(NOW),
    });
    expect(paced.map((i) => i.id)).toEqual(['fleet-scorecard-7d-verdict-latency-rise']);
    // Mean doubled past the floor but stayed under 3× the newest median.
    const underRatio = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 8 * H, mean: 13 * H, sampleSize: 12 }, { median: 2 * H, mean: 5 * H, sampleSize: 12 }),
      now: new Date(NOW),
    });
    expect(underRatio.map((i) => i.id)).toEqual(['fleet-scorecard-7d-verdict-latency-rise']);
    // 8h mean is under the 12h floor even at 8× the flat 1h median.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: H, mean: 8 * H, sampleSize: 12 }, { median: H, mean: 2 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Prior mean under the 1h baseline — small-number noise.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 30 * M, mean: 20 * H, sampleSize: 12 }, { median: 30 * M, mean: 50 * M, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Newest under the ≥8-pair sample bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 2 * H, mean: 20 * H, sampleSize: 5 }, { median: 2 * H, mean: 5 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
    // A degraded latency section at the newest endpoint withholds the cell.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', scorecard({
        latency: {
          median: 2 * H, mean: d === 1 ? 20 * H : 5 * H, sampleSize: 12,
          sq: d === 1 ? DEGRADED_SQ : SQ,
        },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ median: 2 * H, mean: 3 * H, sampleSize: 12 }, { median: 2 * H, mean: 20 * H, sampleSize: 12 }),
      now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a verdict-pairing-starved item when proposed→judged pairs hit zero while judge calls and filings continue', async () => {
    const H = 60 * 60 * 1000;
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const starved = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        latency: starved
          ? { sampleSize: 0 }
          : { median: 2 * H, mean: 2.5 * H, sampleSize: 12 },
        judge: { calls: 20, rate: 0.1, failures: { parse: 1, network: 1, total: 2 } },
        proposals: { value: starved ? 6 : 5 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-verdict-pairing-starved']);
    const item = items[0]!;
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('proposed→judged latency pairs: 12 recorded pair(s)');
    expect(item.prompt).toContain('→ 0');
    expect(item.prompt).toContain("20 'judged' call(s)");
    expect(item.prompt).toContain('6 filed proposal(s)');
    expect(item.prompt).toContain('sandboxed-engine');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps verdict-pairing-starved honest: thin priors, thin liveness, nonzero newest, degraded endpoints and the 30d window behave', async () => {
    const H = 60 * 60 * 1000;
    const mk = (
      newest: LatencyInit,
      prior: LatencyInit,
      newestJudge: JudgeInit = { calls: 20, rate: 0.1 },
      newestFiled: number | null = 6,
      newestProposalsSq: Sq = SQ,
      newestJudgeSq: Sq = SQ,
      window: '7d' | '30d' = '7d',
    ): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, window, scorecard({
          latency: d === 1 ? newest : prior,
          judge: d === 1 ? { ...newestJudge, sq: newestJudgeSq } : { calls: 20, rate: 0.1 },
          proposals: { value: d === 1 ? newestFiled : 5, sq: d === 1 ? newestProposalsSq : SQ },
        })));
      }
      return history(records);
    };
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    const priorPairs = { median: 2 * H, mean: 2.5 * H, sampleSize: 12 };
    const zeroPairs = { sampleSize: 0 };
    // Prior under the ≥8-pair baseline — a fleet that never paired cannot starve.
    expect(await run(mk(zeroPairs, { median: 2 * H, mean: 2.5 * H, sampleSize: 5 }))).toEqual([]);
    // Newest 'judged' calls under the ≥10-call liveness bar — thin calls cannot prove the join broke.
    expect(await run(mk(zeroPairs, priorPairs, { calls: 5, rate: null }))).toEqual([]);
    // Newest filed proposals under the ≥3 intake bar — dead intake is proposals-stall's claim, not this one's.
    expect(await run(mk(zeroPairs, priorPairs, { calls: 20, rate: 0.1 }, 2))).toEqual([]);
    // A nonzero thin newest — pairs still record, so the join is not broken.
    expect(await run(mk({ sampleSize: 3 }, priorPairs))).toEqual([]);
    // Degraded latency, judge or proposals sections at the newest endpoint withhold the cell.
    expect(await run(mk({ ...zeroPairs, sq: DEGRADED_SQ }, priorPairs))).toEqual([]);
    expect(await run(mk(zeroPairs, priorPairs, { calls: 20, rate: 0.1 }, 6, SQ, DEGRADED_SQ))).toEqual([]);
    expect(await run(mk(zeroPairs, priorPairs, { calls: 20, rate: 0.1 }, 6, DEGRADED_SQ, SQ))).toEqual([]);
    // The same collapse on the 30d window names its own cell.
    const wide = await run(mk(zeroPairs, priorPairs, { calls: 20, rate: 0.1 }, 6, SQ, SQ, '30d'));
    expect(wide.map((i) => i.id)).toEqual(['fleet-scorecard-30d-verdict-pairing-starved']);
  });

  it('emits a partial-capture-rise item when the no-complete-diff share jumps ≥20 points to ≥40%', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        proposals: { value: 10 },
        partial: adverse ? 4 : 1,
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-partial-capture-rise']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('1/10 (10%)');
    expect(item.prompt).toContain('→ 4/10 (40%)');
    expect(item.prompt).toContain('no usable diff');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps partial-capture-rise honest: thin filed, few partials, sub-bar shares and sub-bar jumps stay quiet', async () => {
    const mk = (newestFiled: number, newestPartial: number, priorFiled = 10, priorPartial = 1): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({
          proposals: { value: d === 1 ? newestFiled : priorFiled },
          partial: d === 1 ? newestPartial : priorPartial,
        })));
      }
      return history(records);
    };
    // Newest filed under the ≥5 bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mk(4, 4), now: new Date(NOW),
    })).toEqual([]);
    // 2 partials is under the ≥3 count floor even at a 40% share (5 filed).
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mk(5, 2), now: new Date(NOW),
    })).toEqual([]);
    // 7/20 = 35% share is under the ≥40% floor despite a +25-point jump from 2/20.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mk(20, 7, 20, 2), now: new Date(NOW),
    })).toEqual([]);
    // 3/10 → 4/10: share 30% → 40%, a +10-point jump under the ≥20 bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mk(10, 4, 10, 3), now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: mk(10, 0, 10, 4), now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a memory-footprint-rise item when per-job RSS·hours climb ≥50% on ≥5-job endpoints', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        memory: adverse
          ? { rssGbHours: 35, jobs: 10, impact: 3, impactPerGbHour: 0.0857 }
          : { rssGbHours: 20, jobs: 10, impact: 3, impactPerGbHour: 0.15 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    // Same 3 merges over 75% more GB·h also drops merges-per-GB·hour
    // 0.15 → 0.0857 — the yield-axis sibling fires alongside.
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-memory-footprint-rise',
      'fleet-scorecard-7d-memory-efficiency-drop',
    ]);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('2 GB·h/job');
    expect(item.prompt).toContain('→ 3.5 GB·h/job');
    expect(item.prompt).toContain('10 job(s)');
    expect(item.prompt).toContain('20 GB·h total');
    expect(item.prompt).toContain('35 GB·h total');
    expect(item.prompt).toContain('jobs.jsonl');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps memory-footprint-rise honest: thin jobs, flat per-job volume growth, sub-bar rises and degraded endpoints stay quiet', async () => {
    const mk = (newest: MemoryInit, prior: MemoryInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ memory: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    // Prior endpoint under the ≥5-job volume bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 35, jobs: 10 }, { rssGbHours: 8, jobs: 4 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Job count doubled while per-job footprint held: 20/10 = 2 → 40/20 = 2.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 40, jobs: 20 }, { rssGbHours: 20, jobs: 10 }),
      now: new Date(NOW),
    })).toEqual([]);
    // 2.0 → 2.8 GB·h/job is +40%, under the ≥50% bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 28, jobs: 10 }, { rssGbHours: 20, jobs: 10 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Zero prior footprint is not a baseline the ratio can measure.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 30, jobs: 10 }, { rssGbHours: 0, jobs: 10 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 10, jobs: 10 }, { rssGbHours: 30, jobs: 10 }),
      now: new Date(NOW),
    })).toEqual([]);
    // A degraded memory section at the newest endpoint can never fire.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 35, jobs: 10, sq: DEGRADED_SQ },
        { rssGbHours: 20, jobs: 10 },
      ),
      now: new Date(NOW),
    })).toEqual([]);
    // Null jobs sibling is unknown — the per-job figure cannot be formed.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ rssGbHours: 35, jobs: null }, { rssGbHours: 20, jobs: 10 }),
      now: new Date(NOW),
    })).toEqual([]);
  });

  it('emits a memory-efficiency-drop item when merges per GB·hour of job memory fall to ≤2/3 on ≥5-job, ≥3-merge endpoints', async () => {
    const mk = (newest: MemoryInit, prior: MemoryInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ memory: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    // Yield collapse on flat spend: 4 merges / 20 GB·h = 0.2 → 2 / 20 = 0.1.
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 20, jobs: 10, impact: 2, impactPerGbHour: 0.1 },
        { rssGbHours: 20, jobs: 10, impact: 4, impactPerGbHour: 0.2 },
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-memory-efficiency-drop']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('0.2 → 0.1 merges/GB·h');
    expect(item.prompt).toContain('4 realized merge(s)');
    expect(item.prompt).toContain('2 merge(s)');
    expect(item.prompt).toContain('20 GB·h');
    expect(item.prompt).toContain('10 job(s)');
    expect(item.prompt).toContain('jobs.jsonl');
    expect(item.prompt).toContain('no-change');
    // Terminal collapse: the recorded cohort bought zero merges at the newest endpoint.
    const collapsed = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 20, jobs: 10, impact: 0, impactPerGbHour: 0 },
        { rssGbHours: 20, jobs: 10, impact: 4, impactPerGbHour: 0.2 },
      ),
      now: new Date(NOW),
    });
    expect(collapsed.map((i) => i.id)).toEqual(['fleet-scorecard-7d-memory-efficiency-drop']);
  });

  it('co-fires with memory-footprint-rise when RSS·hours growth drives the yield drop', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        memory: adverse
          // Same 4 merges over doubled spend: 0.2 → 0.1 merges/GB·h while
          // per-job footprint climbs 2 → 4 GB·h/job.
          ? { rssGbHours: 40, jobs: 10, impact: 4, impactPerGbHour: 0.1 }
          : { rssGbHours: 20, jobs: 10, impact: 4, impactPerGbHour: 0.2 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-memory-footprint-rise',
      'fleet-scorecard-7d-memory-efficiency-drop',
    ]);
  });

  it('keeps memory-efficiency-drop honest: thin jobs, thin prior merges, sub-bar drops, improvements, degraded sections and null siblings stay quiet', async () => {
    const mk = (newest: MemoryInit, prior: MemoryInit): ScorecardHistoryReadResult => {
      const records: ScorecardSnapshotRecord[] = [];
      for (let d = 10; d >= 1; d--) {
        records.push(rec(d * DAY, '7d', scorecard({ memory: d === 1 ? newest : prior })));
      }
      return history(records);
    };
    const adverseNewest: MemoryInit = { rssGbHours: 20, jobs: 10, impact: 0, impactPerGbHour: 0 };
    const healthyPrior: MemoryInit = { rssGbHours: 20, jobs: 10, impact: 4, impactPerGbHour: 0.2 };
    // Prior endpoint under the ≥5-job volume bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(adverseNewest, { ...healthyPrior, jobs: 4 }),
      now: new Date(NOW),
    })).toEqual([]);
    // Prior endpoint under the ≥3 recorded-merge bar — a one-merge ratio is noise.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(adverseNewest, { rssGbHours: 20, jobs: 10, impact: 2, impactPerGbHour: 0.1 }),
      now: new Date(NOW),
    })).toEqual([]);
    // 0.2 → 0.15 merges/GB·h is a 25% fall, under the ≤2/3 bar.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 20, jobs: 10, impact: 3, impactPerGbHour: 0.15 },
        healthyPrior,
      ),
      now: new Date(NOW),
    })).toEqual([]);
    // Improvement emits nothing.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 20, jobs: 10, impact: 8, impactPerGbHour: 0.4 },
        { rssGbHours: 20, jobs: 10, impact: 4, impactPerGbHour: 0.2 },
      ),
      now: new Date(NOW),
    })).toEqual([]);
    // A degraded memory section at the newest endpoint can never fire.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ ...adverseNewest, sq: DEGRADED_SQ }, healthyPrior),
      now: new Date(NOW),
    })).toEqual([]);
    // Null impact or rssGbHours siblings are unknown — the evidence line cannot be formed.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ ...adverseNewest, impact: null }, healthyPrior),
      now: new Date(NOW),
    })).toEqual([]);
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk({ ...adverseNewest, rssGbHours: null }, healthyPrior),
      now: new Date(NOW),
    })).toEqual([]);
    // Snapshots predating the impact fields simply never fire.
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: mk(
        { rssGbHours: 20, jobs: 10, impactPerGbHour: 0 },
        { rssGbHours: 20, jobs: 10, impactPerGbHour: 0.2 },
      ),
      now: new Date(NOW),
    })).toEqual([]);
  });

  const benchLatest = (resolved: number, total: number, engine: string, ts: string) => ({
    id: `bench-${engine}-${resolved}-${total}-${ts.slice(0, 10)}`,
    ts, engine, total, resolved,
    resolveRate: total === 0 ? 0 : resolved / total,
  });
  const observedCapability = (
    resolved: number, total: number, engine = 'engine-a', ts = iso(3 * DAY),
  ): FleetScorecard['capability'] => ({
    sourceQuality: { sourceState: 'healthy', complete: true, reasons: [] },
    state: 'observed',
    latest: benchLatest(resolved, total, engine, ts),
  });
  const capabilityHistory = (
    newestCap: FleetScorecard['capability'], priorCap: FleetScorecard['capability'],
  ): ScorecardHistoryReadResult => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const card = scorecard({});
      card.capability = d === 1 ? newestCap : priorCap;
      records.push(rec(d * DAY, '7d', card));
    }
    return history(records);
  };

  it('emits a capability-resolve-drop item when the newest eval report\'s resolve rate falls ≥10 points to ≤70% on ≥20-task reports', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: capabilityHistory(
        observedCapability(12, 40, 'engine-b', iso(2 * DAY)),
        observedCapability(24, 40, 'engine-a', iso(9 * DAY)),
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-capability-resolve-drop']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('eval resolve rate');
    expect(item.prompt).toContain('60%');
    expect(item.prompt).toContain('30%');
    expect(item.prompt).toContain('24/40 tasks via engine-a');
    expect(item.prompt).toContain('12/40 tasks via engine-b');
    expect(item.prompt).toContain('≥20-task reports');
    expect(item.prompt).toContain('.ashlr/eval/');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps capability-resolve-drop honest: identical reports, sub-bar drops, thin task counts, unavailable sections and improvements stay quiet', async () => {
    const mk = (newestCap: FleetScorecard['capability'], priorCap = observedCapability(24, 40)) =>
      capabilityHistory(newestCap, priorCap);
    const run = (h: ScorecardHistoryReadResult) => scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: h, now: new Date(NOW),
    });
    // The same persisted report at both endpoints reads flat — no new bench landed.
    expect(await run(mk(observedCapability(24, 40)))).toEqual([]);
    // 50% → 45% is a 5-point drop, under the ≥10-point bar.
    expect(await run(mk(observedCapability(18, 40), observedCapability(20, 40)))).toEqual([]);
    // 40% → 30% clears the point bar but stays at 75% of the prior, over the ≤70% bar.
    expect(await run(mk(observedCapability(12, 40), observedCapability(16, 40)))).toEqual([]);
    // A prior report under the ≥20-task volume bar cannot speak.
    expect(await run(mk(observedCapability(12, 40), observedCapability(8, 15)))).toEqual([]);
    // A newest report under the same bar cannot speak either.
    expect(await run(mk(observedCapability(5, 15)))).toEqual([]);
    // An unavailable section has no observed report for resolve-drop
    // to compare — the observed→unavailable transition is
    // capability-unavailable's claim, the only item this emits.
    expect((await run(mk({
      sourceQuality: { sourceState: 'missing', complete: true, reasons: [] },
      state: 'unavailable',
      reason: 'no swe-bench report has been persisted',
    }))).map((i) => i.id)).toEqual(['fleet-scorecard-7d-capability-unavailable']);
    // An observed state without a latest report records no resolve rate.
    expect(await run(mk({
      sourceQuality: { sourceState: 'healthy', complete: true, reasons: [] },
      state: 'observed',
    }))).toEqual([]);
    // Improvement emits nothing.
    expect(await run(mk(observedCapability(24, 40), observedCapability(12, 40)))).toEqual([]);
  });

  const unavailableCapability = (
    sourceState: 'missing' | 'degraded', reason: string,
  ): FleetScorecard['capability'] => ({
    sourceQuality: sourceState === 'missing'
      ? { sourceState: 'missing', complete: true, reasons: [] }
      : { sourceState: 'degraded', complete: false, reasons: ['eval-report-read-error'] },
    state: 'unavailable',
    reason,
  });

  it('emits a capability-unavailable item when an observed baseline goes dark at the newest endpoint', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: capabilityHistory(
        unavailableCapability('missing', 'no swe-bench report has been persisted to ~/.ashlr/eval/ — the harness needs a real dataset'),
        observedCapability(24, 40, 'engine-a', iso(9 * DAY)),
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-capability-unavailable']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('capability');
    expect(item.prompt).toContain("'observed'");
    expect(item.prompt).toContain("'unavailable'");
    expect(item.prompt).toContain("'missing'");
    expect(item.prompt).toContain('24/40 tasks via engine-a');
    expect(item.prompt).toContain('no swe-bench report has been persisted');
    expect(item.prompt).toContain('.ashlr/eval/');
    expect(item.prompt).toContain('ashlr eval swe-bench');
    expect(item.prompt).toContain('no-change');
  });

  it('emits capability-unavailable for the degraded read-error shape and quotes its recorded reason', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: capabilityHistory(
        unavailableCapability('degraded', 'failed to read persisted eval reports'),
        observedCapability(12, 40, 'engine-b', iso(3 * DAY)),
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-capability-unavailable']);
    expect(items[0]!.prompt).toContain("'degraded'");
    expect(items[0]!.prompt).toContain('failed to read persisted eval reports');
    expect(items[0]!.prompt).toContain('12/40 tasks via engine-b');
  });

  it('keeps capability-unavailable honest: dark baselines, recoveries, healthy endpoints and malformed sections stay quiet', async () => {
    const run = (newestCap: FleetScorecard['capability'], priorCap: FleetScorecard['capability']) =>
      scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom',
        history: capabilityHistory(newestCap, priorCap),
        now: new Date(NOW),
      });
    const observed = observedCapability(24, 40);
    const missing = unavailableCapability('missing', 'no swe-bench report has been persisted');
    const degraded = unavailableCapability('degraded', 'failed to read persisted eval reports');
    // Already dark at the baseline endpoint — not a new regression.
    expect(await run(missing, degraded)).toEqual([]);
    expect(await run(degraded, missing)).toEqual([]);
    // Recovery emits nothing — the item simply stops re-adding.
    expect(await run(observed, missing)).toEqual([]);
    // Observed at both endpoints is the healthy steady state.
    expect(await run(observed, observed)).toEqual([]);
    // A capability section carrying neither recorded state cannot speak.
    expect(await run(
      { sourceQuality: SQ, state: 'bogus' } as unknown as FleetScorecard['capability'],
      observed,
    )).toEqual([]);
    // A frozen journal cannot evidence a current transition.
    const frozen = capabilityHistory(missing, observed);
    const shifted = history(frozen.records.map((r) => ({
      ...r, ts: new Date(Date.parse(r.ts) - 3 * DAY).toISOString(),
    })));
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: shifted, now: new Date(NOW),
    })).toEqual([]);
  });

  it('evaluates the 30d window independently and ids cells by window', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 20; d >= 1; d--) {
      records.push(rec(d * DAY, '30d', scorecard({ merges: { value: d === 1 ? 3 : 12 } })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-30d-merges-decline']);
    expect(items[0]!.prompt).toContain('30d realized merges: 12');
  });

  it('requires a fresh newest snapshot — a frozen journal emits nothing', async () => {
    const stale = mergesDeclineHistory(2);
    // Re-stamp every record so the newest sits 3 days before the fold clock.
    const shifted = history(stale.records.map((r) => ({
      ...r, ts: new Date(Date.parse(r.ts) - 3 * DAY).toISOString(),
    })));
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: shifted, now: new Date(NOW),
    })).toEqual([]);
    // And a snapshot dated in the future is equally unusable.
    const future = history(stale.records.map((r) => ({
      ...r, ts: new Date(Date.parse(r.ts) + 3 * DAY).toISOString(),
    })));
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: future, now: new Date(NOW),
    })).toEqual([]);
  });

  it('requires a baseline at least 7 days older and a 3-point series', async () => {
    // Only 6 days of history: newest is fresh but nothing is ≥7d older.
    const shallow: ScorecardSnapshotRecord[] = [];
    for (let d = 6; d >= 1; d--) {
      shallow.push(rec(d * DAY, '7d', scorecard({ merges: { value: d === 1 ? 1 : 9 } })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(shallow), now: new Date(NOW),
    })).toEqual([]);
    // Two endpoints a week apart but no third point: too thin to call a trend.
    const pair: ScorecardSnapshotRecord[] = [
      rec(8 * DAY, '7d', scorecard({ merges: { value: 10 } })),
      rec(DAY, '7d', scorecard({ merges: { value: 2 } })),
    ];
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(pair), now: new Date(NOW),
    })).toEqual([]);
  });

  it('compares against the newest snapshot at least 7 days older, not the oldest', async () => {
    // realized: 20 (15d ago) → 8 (8d ago) → 4 (1d ago). Baseline is the 8d-ago
    // point (4*2=8 ≤ 8 → halved fires); quoting the 15d-ago 20 would mislead.
    const records = [
      rec(15 * DAY, '7d', scorecard({ merges: { value: 20 } })),
      rec(10 * DAY, '7d', scorecard({ merges: { value: 20 } })),
      rec(8 * DAY, '7d', scorecard({ merges: { value: 8 } })),
      rec(6 * DAY, '7d', scorecard({ merges: { value: 8 } })),
      rec(3 * DAY, '7d', scorecard({ merges: { value: 8 } })),
      rec(DAY, '7d', scorecard({ merges: { value: 4 } })),
    ];
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
    expect(items[0]!.prompt).toContain('realized merges: 8');
    expect(items[0]!.prompt).not.toContain('realized merges: 20');
  });

  it('requires healthy+complete endpoints — degraded sections and nulls stay quiet', async () => {
    // Newest merges section degraded → no merges item even though values crash.
    const degradedNewest: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      degradedNewest.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? 1 : 10, sq: d === 1 ? DEGRADED_SQ : SQ },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(degradedNewest), now: new Date(NOW),
    })).toEqual([]);

    // Every ≥7d-old baseline candidate degraded → same quiet.
    const allBaselineCandidates: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const isEndpoint = d === 1 || d >= 7;
      allBaselineCandidates.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? 1 : 10, sq: isEndpoint ? DEGRADED_SQ : SQ },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(allBaselineCandidates), now: new Date(NOW),
    })).toEqual([]);

    // Null realized at the newest endpoint is unknown, never zero.
    const nullNewest: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      nullNewest.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? null : 10 },
      })));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(nullNewest), now: new Date(NOW),
    })).toEqual([]);
  });

  it('states degraded reads inside the prompt while still folding proven endpoints', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: history(mergesDeclineHistory(2).records, {
        complete: false,
        stopReasons: ['byte-limit'],
        unreadableFiles: 1,
        invalidRows: 3,
      }),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
    expect(items[0]!.prompt).toContain('degraded');
    expect(items[0]!.prompt).toContain('byte-limit');
    expect(items[0]!.prompt).toContain('1 partition file(s) unreadable');
    expect(items[0]!.prompt).toContain('3 invalid row(s) skipped');
  });

  it('emits nothing for missing history, another repository, or a bad injection', async () => {
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: history([]),
      now: new Date(NOW),
    })).toEqual([]);
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/other',
      history: mergesDeclineHistory(2),
      now: new Date(NOW),
    })).toEqual([]);
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: { records: 'nope' } as unknown as ScorecardHistoryReadResult,
      now: new Date(NOW),
    })).toEqual([]);
    // 'phantom' passes the fleet gate but carries no owner/name for the item repo.
    const bare = await scorecardTrendBacklogItems({
      repo: 'phantom',
      history: mergesDeclineHistory(2),
      now: new Date(NOW),
    });
    expect(bare.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
    expect(bare[0]!.repo).toBeUndefined();
  });

  it('orders signal-major, honours the limit, and derives stable ids', async () => {
    // The four count signals adverse on both windows → 8 candidates,
    // capped at 6; the judge/latency/partial cells stay null and cannot fire.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 20; d >= 1; d--) {
      const stalled = d === 1;
      for (const window of ['7d', '30d'] as const) {
        records.push(rec(d * DAY, window, scorecard({
          merges: { value: stalled ? 2 : 10 },
          cost: { value: stalled ? 4 : 2 },
          proposals: { value: stalled ? 0 : 5 },
          learning: { value: stalled ? 0 : 4 },
        })));
      }
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items).toHaveLength(SCORECARD_TREND_MAX_ITEMS);
    // Signal-major order: both merge cells first, then cost, then the
    // proposals stalls; the cap drops the two lesson cells.
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-merges-decline',
      'fleet-scorecard-30d-merges-decline',
      'fleet-scorecard-7d-cost-rise',
      'fleet-scorecard-30d-cost-rise',
      'fleet-scorecard-7d-proposals-stall',
      'fleet-scorecard-30d-proposals-stall',
    ]);
    const again = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
    const limited = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW), limit: 2,
    });
    expect(limited.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-merges-decline',
      'fleet-scorecard-30d-merges-decline',
    ]);
  });
});

describe('scorecardTrendBacklogItems cost signals', () => {
  /** Daily series for the given windows; d=1 is the newest endpoint, d=8 the ≥7d-old baseline. */
  function costHistory(
    newest: CostInit | undefined,
    prior: CostInit | undefined,
    windows: readonly ('7d' | '30d')[] = ['7d'],
  ): ScorecardHistoryReadResult {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      for (const window of windows) {
        records.push(rec(d * DAY, window, scorecard({
          cost: d === 1 ? newest : prior,
        })));
      }
    }
    return history(records);
  }

  it('emits a token-spend-rise item when recorded tokens per realized merge climb ≥50% on ≥3-merge endpoints', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: costHistory(
        // 1M tokens / 5 merges = 200k per merge, up from 500k / 5 = 100k.
        { mergedChanges: 5, totalTokensIn: 800_000, totalTokensOut: 200_000 },
        { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-token-spend-rise']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('100k');
    expect(item.prompt).toContain('200k');
    expect(item.prompt).toContain('500k in+out tokens over 5 realized merge(s)');
    expect(item.prompt).toContain('1M in+out tokens over 5 realized merge(s)');
    expect(item.prompt).toContain('subscription');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps token-spend-rise honest: volume bars, flat per-merge totals, zero baselines, degraded and unknown endpoints stay quiet', async () => {
    const run = (newest: CostInit | undefined, prior: CostInit | undefined) =>
      scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom', history: costHistory(newest, prior), now: new Date(NOW),
      });
    // 500k → 700k tokens over 5 merges each: 100k → 140k per merge, +40% under the bar.
    expect(await run(
      { mergedChanges: 5, totalTokensIn: 560_000, totalTokensOut: 140_000 },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
    // Totals doubled because merges doubled — per-merge flat is not a regression.
    expect(await run(
      { mergedChanges: 10, totalTokensIn: 800_000, totalTokensOut: 200_000 },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
    // Prior under the ≥3 realized-merge volume bar.
    expect(await run(
      { mergedChanges: 5, totalTokensIn: 800_000, totalTokensOut: 200_000 },
      { mergedChanges: 2, totalTokensIn: 200_000, totalTokensOut: 0 },
    )).toEqual([]);
    // Newest under the same bar.
    expect(await run(
      { mergedChanges: 2, totalTokensIn: 800_000, totalTokensOut: 200_000 },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
    // Zero recorded tokens at the prior is not a ratio baseline.
    expect(await run(
      { mergedChanges: 5, totalTokensIn: 800_000, totalTokensOut: 200_000 },
      { mergedChanges: 5, totalTokensIn: 0, totalTokensOut: 0 },
    )).toEqual([]);
    // Improvement emits nothing.
    expect(await run(
      { mergedChanges: 5, totalTokensIn: 200_000, totalTokensOut: 50_000 },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
    // A degraded cost section at the newest endpoint can never fire.
    expect(await run(
      { mergedChanges: 5, totalTokensIn: 800_000, totalTokensOut: 200_000, sq: DEGRADED_SQ },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
    // Null token totals are unknown, never zero.
    expect(await run(
      { mergedChanges: 5 },
      { mergedChanges: 5, totalTokensIn: 400_000, totalTokensOut: 100_000 },
    )).toEqual([]);
  });

  it('emits a cost-join-capped item when the newest cost section records the join bound was hit', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: costHistory(
        // The writer's capped shape: degraded sourceQuality, mergedChanges
        // pinned to the inspected subset, partial totals.
        { capped: true, sq: COST_CAPPED_SQ, mergedChanges: 500, totalCostUsd: 900, totalTokensIn: 50_000_000, totalTokensOut: 10_000_000 },
        { capped: false, mergedChanges: 480, totalCostUsd: 850, totalTokensIn: 48_000_000, totalTokensOut: 9_600_000 },
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual(['fleet-scorecard-7d-cost-join-capped']);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('cost.capped: false');
    expect(item.prompt).toContain('→ true');
    expect(item.prompt).toContain('cost-join-capped');
    expect(item.prompt).toContain('realized merges at that endpoint: unknown');
    expect(item.prompt).toContain('MAX_COST_JOIN_PROPOSALS');
    expect(item.prompt).toContain('no-change');
  });

  it('evaluates cost-join-capped per window and keeps flagging a still-capped fleet honestly', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: costHistory(
        { capped: true, sq: COST_CAPPED_SQ, mergedChanges: 500 },
        { capped: true, sq: COST_CAPPED_SQ, mergedChanges: 500 },
        ['7d', '30d'],
      ),
      now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-cost-join-capped',
      'fleet-scorecard-30d-cost-join-capped',
    ]);
    // A prior that was already capped is quoted as context, not hidden.
    expect(items[0]!.prompt).toContain('cost.capped: true');
  });

  it('keeps cost-join-capped honest: uncapped, differently-degraded and absent cost sections stay quiet', async () => {
    const run = (newest: CostInit | undefined) =>
      scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom',
        history: costHistory(newest, { capped: false, mergedChanges: 100 }),
        now: new Date(NOW),
      });
    // The normal healthy section records capped:false.
    expect(await run({ capped: false, mergedChanges: 100 })).toEqual([]);
    // Degraded for another reason without the cap flag — degradation alone is not the claim.
    expect(await run({ capped: false, sq: DEGRADED_SQ, mergedChanges: null })).toEqual([]);
    // An absent cost section carries no flag to read.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const card = scorecard({
        cost: d === 1 ? { capped: true, sq: COST_CAPPED_SQ } : { capped: false, mergedChanges: 100 },
      });
      if (d === 1) (card as { cost?: unknown }).cost = undefined;
      records.push(rec(d * DAY, '7d', card));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    })).toEqual([]);
  });

  it('keeps scalar signals ahead of the cost-join-capped cell inside the shared limit', async () => {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      const adverse = d === 1;
      records.push(rec(d * DAY, '7d', scorecard({
        merges: { value: adverse ? 2 : 10 },
        cost: adverse
          ? { capped: true, sq: COST_CAPPED_SQ, mergedChanges: 500 }
          : { capped: false, mergedChanges: 480 },
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-merges-decline',
      'fleet-scorecard-7d-cost-join-capped',
    ]);
  });
});

describe('scorecardTrendBacklogItems byEngine cells', () => {
  /** Daily series for the given windows; d=1 is the newest endpoint, d=8 the ≥7d-old baseline. */
  function engineHistory(
    newestRows: EngineRow[] | undefined,
    priorRows: EngineRow[] | undefined,
    windows: readonly ('7d' | '30d')[] = ['7d'],
  ): ScorecardHistoryReadResult {
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      for (const window of windows) {
        records.push(rec(d * DAY, window, scorecard({
          byEngine: d === 1 ? newestRows : priorRows,
        })));
      }
    }
    return history(records);
  }

  const STALLED_PRIOR: EngineRow = {
    engine: 'codex-cli', model: 'gpt-5.1-codex', dispatches: 20, realizedMerges: 4, costUsd: 40,
  };
  const STALLED_NEWEST: EngineRow = {
    engine: 'codex-cli', model: 'gpt-5.1-codex', dispatches: 12, realizedMerges: 0, costUsd: 30,
  };

  it('emits a per-engine merge-stall item naming the lane that stopped landing', async () => {
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory([STALLED_NEWEST], [STALLED_PRIOR]),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^fleet-scorecard-7d-engine-merge-stall-[0-9a-f]{16}$/);
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("'codex-cli:gpt-5.1-codex'");
    expect(item.prompt).toContain('realized merges 4 → 0');
    expect(item.prompt).toContain('dispatches continued 20 → 12');
    expect(item.prompt).toContain('attribution join succeeded');
    expect(item.prompt).toContain('no-change');
    // Deterministic id: a refresh re-derives the same cell identity.
    const again = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory([STALLED_NEWEST], [STALLED_PRIOR]),
      now: new Date(NOW),
    });
    expect(again.map((i) => i.id)).toEqual([item.id]);
  });

  it('emits merge-stall items for both windows and keeps each regressing lane its own item', async () => {
    const secondPrior: EngineRow = {
      engine: 'claude-cli', model: 'claude-opus-4.5', dispatches: 15, realizedMerges: 5, costUsd: 60,
    };
    const secondNewest: EngineRow = {
      engine: 'claude-cli', model: 'claude-opus-4.5', dispatches: 9, realizedMerges: 0, costUsd: 45,
    };
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory(
        [STALLED_NEWEST, secondNewest],
        [STALLED_PRIOR, secondPrior],
        ['7d', '30d'],
      ),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(4);
    const ids = items.map((i) => i.id);
    // Signal-major, window-minor: both 7d cells before the 30d pair, and
    // the two lanes hash to distinct item ids inside each window.
    expect(ids[0]).toMatch(/^fleet-scorecard-7d-engine-merge-stall-[0-9a-f]{16}$/);
    expect(ids[1]).toMatch(/^fleet-scorecard-7d-engine-merge-stall-[0-9a-f]{16}$/);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[2]).toMatch(/^fleet-scorecard-30d-engine-merge-stall-[0-9a-f]{16}$/);
    expect(ids[3]).toMatch(/^fleet-scorecard-30d-engine-merge-stall-[0-9a-f]{16}$/);
    const prompts = items.map((i) => i.prompt).join('\n');
    expect(prompts).toContain("'codex-cli:gpt-5.1-codex'");
    expect(prompts).toContain("'claude-cli:claude-opus-4.5'");
  });

  it('caps merge-stall offenders at ENGINE_CELL_MAX ordered by continued dispatches', async () => {
    const priors: EngineRow[] = [];
    const newestRows: EngineRow[] = [];
    // Four stalling lanes; the smallest spender must drop under the cap.
    for (const [engine, dispatches] of [['lane-a', 20], ['lane-b', 15], ['lane-c', 10], ['lane-d', 5]] as const) {
      priors.push({ engine, model: 'm1', dispatches: dispatches + 8, realizedMerges: 4, costUsd: 40 });
      newestRows.push({ engine, model: 'm1', dispatches, realizedMerges: 0, costUsd: 30 });
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory(newestRows, priors),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(3);
    const order = items.map((i) => /'(lane-[a-d]):/.exec(i.prompt)?.[1]);
    expect(order).toEqual(['lane-a', 'lane-b', 'lane-c']);
  });

  it('stays quiet below the merge-stall bars or when the lane recovered', async () => {
    const variants: Array<[EngineRow[] | undefined, EngineRow[] | undefined]> = [
      // Prior below the ≥3 realized-merge baseline.
      [[{ ...STALLED_PRIOR, realizedMerges: 2 }], [STALLED_NEWEST]],
      // Newest still landing — no stall.
      [[STALLED_PRIOR], [{ ...STALLED_NEWEST, realizedMerges: 1 }]],
      // Newest dispatches below the continued-spend floor.
      [[STALLED_PRIOR], [{ ...STALLED_NEWEST, dispatches: 2 }]],
      // The lane vanished from the newest split — a dispatch stop is a
      // different signal's evidence, not a paying-for-nothing stall.
      [[STALLED_PRIOR], [{ engine: 'other', model: 'm', dispatches: 9, realizedMerges: 2, costUsd: 20 }]],
      // Empty or absent newest split (failed attribution join) stays quiet.
      [[STALLED_PRIOR], []],
      [[STALLED_PRIOR], undefined],
      // Absent prior split likewise.
      [undefined, [STALLED_NEWEST]],
    ];
    for (const [priorRows, newestRows] of variants) {
      expect(await scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom',
        history: engineHistory(newestRows, priorRows),
        now: new Date(NOW),
      })).toEqual([]);
    }
  });

  it('emits a per-engine cost-rise item on a ≥50% ratio rise at merge-volume bars', async () => {
    const prior: EngineRow = {
      engine: 'claude-cli', model: 'claude-opus-4.5', dispatches: 10, realizedMerges: 4, costUsd: 40,
    };
    const newest: EngineRow = {
      engine: 'claude-cli', model: 'claude-opus-4.5', dispatches: 9, realizedMerges: 4, costUsd: 80,
    };
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory([newest], [prior]),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^fleet-scorecard-7d-engine-cost-rise-[0-9a-f]{16}$/);
    expect(item.prompt).toContain("'claude-cli:claude-opus-4.5'");
    expect(item.prompt).toContain('cost per realized merge $10 → $20');
    expect(item.prompt).toContain('attribution join succeeded');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays quiet on sub-threshold cost rises, thin merge counts and missing cost figures', async () => {
    const basePrior: EngineRow = {
      engine: 'claude-cli', model: 'm', dispatches: 10, realizedMerges: 4, costUsd: 40,
    };
    const variants: Array<[EngineRow, EngineRow]> = [
      // $10 → $14 is a 40% rise, under the ≥50% bar.
      [{ ...basePrior }, { ...basePrior, dispatches: 9, costUsd: 56 }],
      // Newest merge count under the ≥3 volume bar.
      [{ ...basePrior }, { ...basePrior, dispatches: 9, realizedMerges: 2, costUsd: 80 }],
      // Prior merge count under the bar.
      [{ ...basePrior, realizedMerges: 2, costUsd: 20 }, { ...basePrior, dispatches: 9, costUsd: 80 }],
      // Prior cost-per-merge undefined (zero prior merges) cannot ratio.
      [{ ...basePrior, realizedMerges: 0, costUsd: 0 }, { ...basePrior, dispatches: 9, costUsd: 80 }],
      // Newest realizedMerges 0 → cost-per is null; a sub-floor dispatch
      // count keeps merge-stall quiet too so this cell emits nothing.
      [{ ...basePrior }, { ...basePrior, dispatches: 2, realizedMerges: 0, costUsd: 80 }],
    ];
    for (const [priorRow, newestRow] of variants) {
      expect(await scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom',
        history: engineHistory([newestRow], [priorRow]),
        now: new Date(NOW),
      })).toEqual([]);
    }
  });

  it('emits a per-engine token-spend-rise item on a ≥50% tokens-per-merge rise — including a zero-costUsd lane engine-cost-rise cannot see', async () => {
    // A subscription seat records no costUsd (cost-per reads flat at
    // zero, so engine-cost-rise skips it) but its 'proposed' rows still
    // carry token usage: 100k → 250k tokens per realized merge.
    const prior: EngineRow = {
      engine: 'seat-sub', model: 'model-x', dispatches: 10, realizedMerges: 4,
      costUsd: 0, tokensIn: 200_000, tokensOut: 200_000,
    };
    const newest: EngineRow = {
      engine: 'seat-sub', model: 'model-x', dispatches: 9, realizedMerges: 4,
      costUsd: 0, tokensIn: 600_000, tokensOut: 400_000,
    };
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory([newest], [prior]),
      now: new Date(NOW),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^fleet-scorecard-7d-engine-token-spend-rise-[0-9a-f]{16}$/);
    expect(item.priority).toBe(3);
    expect(item.area).toBe('fleet-scorecard');
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("'seat-sub:model-x'");
    expect(item.prompt).toContain('100k → 250k');
    expect(item.prompt).toContain('400k in+out tokens over 4 realized merges');
    expect(item.prompt).toContain('1M in+out tokens over 4 realized merges');
    expect(item.prompt).toContain('attribution join succeeded');
    expect(item.prompt).toContain('no-change');
    const again = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom',
      history: engineHistory([newest], [prior]),
      now: new Date(NOW),
    });
    expect(again.map((i) => i.id)).toEqual([item.id]);
  });

  it('stays quiet on sub-threshold token rises, thin merge counts, zero baselines and pre-field snapshots', async () => {
    const basePrior: EngineRow = {
      engine: 'seat-sub', model: 'm', dispatches: 10, realizedMerges: 4,
      costUsd: 0, tokensIn: 200_000, tokensOut: 200_000,
    };
    const variants: Array<[EngineRow, EngineRow]> = [
      // 100k → 140k per merge is a 40% rise, under the ≥50% bar.
      [{ ...basePrior }, { ...basePrior, dispatches: 9, tokensIn: 280_000, tokensOut: 280_000 }],
      // Newest merge count under the ≥3 volume bar.
      [{ ...basePrior }, { ...basePrior, dispatches: 9, realizedMerges: 2, tokensIn: 600_000, tokensOut: 400_000 }],
      // Prior merge count under the bar.
      [{ ...basePrior, realizedMerges: 2 }, { ...basePrior, dispatches: 9, tokensIn: 600_000, tokensOut: 400_000 }],
      // Zero recorded tokens at the prior is not a ratio baseline.
      [{ ...basePrior, tokensIn: 0, tokensOut: 0 }, { ...basePrior, dispatches: 9, tokensIn: 600_000, tokensOut: 400_000 }],
      // A flat token total cannot ratio up.
      [{ ...basePrior }, { ...basePrior, dispatches: 9 }],
      // Newest realizedMerges 0 → per-merge undefined; a sub-floor
      // dispatch count keeps merge-stall quiet too so this cell emits nothing.
      [{ ...basePrior }, { ...basePrior, dispatches: 2, realizedMerges: 0, tokensIn: 600_000, tokensOut: 400_000 }],
    ];
    for (const [priorRow, newestRow] of variants) {
      expect(await scorecardTrendBacklogItems({
        repo: 'ashlrai/phantom',
        history: engineHistory([newestRow], [priorRow]),
        now: new Date(NOW),
      })).toEqual([]);
    }
    // Snapshots predating the token fields keep merge-stall/cost-rise
    // readable but can never fire the token signal — strip the fields
    // the way an old partition line would lack them.
    const priorCard = scorecard({ byEngine: [basePrior] });
    const newestCard = scorecard({
      byEngine: [{ ...basePrior, dispatches: 9, tokensIn: 600_000, tokensOut: 400_000 }],
    });
    for (const card of [priorCard, newestCard]) {
      for (const row of card.byEngine as unknown as Record<string, unknown>[]) {
        delete row['tokensIn'];
        delete row['tokensOut'];
      }
    }
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', d === 1 ? newestCard : priorCard));
    }
    expect(await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    })).toEqual([]);
  });

  it('keeps scalar signals ahead of engine cells inside the shared limit', async () => {
    // merges-decline fires on the scalar path and one engine stalls; the
    // scalar item leads and the engine cell still fits under the cap.
    const records: ScorecardSnapshotRecord[] = [];
    for (let d = 10; d >= 1; d--) {
      records.push(rec(d * DAY, '7d', scorecard({
        merges: { value: d === 1 ? 1 : 10 },
        byEngine: d === 1 ? [STALLED_NEWEST] : [STALLED_PRIOR],
      })));
    }
    const items = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW),
    });
    expect(items.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-merges-decline',
      expect.stringMatching(/^fleet-scorecard-7d-engine-merge-stall-[0-9a-f]{16}$/),
    ]);
    const tight = await scorecardTrendBacklogItems({
      repo: 'ashlrai/phantom', history: history(records), now: new Date(NOW), limit: 1,
    });
    expect(tight.map((i) => i.id)).toEqual(['fleet-scorecard-7d-merges-decline']);
  });
});

describe('scorecardTrendBacklogItems through discoverBacklog', () => {
  it('folds a real partition file into a deduped backlog item', async () => {
    // The reader resolves ~/.ashlr/scorecard-history under the temp HOME;
    // the directory must exist at 0700 for the custody worker's private check.
    const dir = path.join(home, '.ashlr', 'scorecard-history');
    fs.mkdirSync(path.join(home, '.ashlr'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const month = new Date().toISOString().slice(0, 7);
    const lines: string[] = [];
    for (let d = 10; d >= 1; d--) {
      const ts = new Date(Date.now() - d * DAY).toISOString();
      for (const window of ['7d', '30d'] as const) {
        lines.push(JSON.stringify({
          ts,
          window,
          scorecard: {
            ...scorecard({ merges: { value: d === 1 ? 2 : 10 } }),
            window,
            generatedAt: ts,
          },
        }));
      }
    }
    // The custody worker only reads exact-private files — 0600 like
    // appendScorecardSnapshot's own writes.
    fs.writeFileSync(path.join(dir, `${month}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });

    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const scored = first.items.filter((i) => i.id.startsWith('fleet-scorecard-'));
    expect(scored.map((i) => i.id)).toEqual([
      'fleet-scorecard-7d-merges-decline',
      'fleet-scorecard-30d-merges-decline',
    ]);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(second.items.filter((i) => i.id.startsWith('fleet-scorecard-')).map((i) => i.id))
      .toEqual(scored.map((i) => i.id));
  }, 60_000);
});
