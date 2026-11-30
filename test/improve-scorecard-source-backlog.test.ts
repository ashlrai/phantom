import { describe, expect, it } from 'vitest';
import {
  scorecardSourceBacklogItems,
  scorecardSourceCells,
  SCORECARD_SOURCE_MAX_ITEMS,
  SCORECARD_SOURCE_MIN_DAYS,
} from '../src/core/improve/scorecard-source-backlog.js';
import type { FleetScorecard } from '../src/core/fleet/scorecard.js';
import type {
  ScorecardHistoryReadResult,
  ScorecardSnapshotRecord,
} from '../src/core/fleet/scorecard-history.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-11-23T12:00:00Z').getTime();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

interface SectionSpec {
  sourceState?: string;
  complete?: boolean;
  reasons?: string[];
  extra?: Record<string, unknown>;
}

const HEALTHY: SectionSpec = { sourceState: 'healthy', complete: true, reasons: [] };

/**
 * A minimal FleetScorecard-shaped fixture: every scanned section gets a
 * well-formed sourceQuality (healthy by default); `degraded` overrides
 * per section. Non-sourceQuality fields are irrelevant to this fold.
 */
function card(degraded: Record<string, SectionSpec> = {}): FleetScorecard {
  const sections: Record<string, unknown> = {};
  for (const section of [
    'proposals', 'judge', 'merges', 'cost', 'latency', 'learning', 'memory', 'capability',
  ]) {
    const spec = degraded[section] ?? HEALTHY;
    sections[section] = {
      ...(spec.extra ?? {}),
      sourceQuality: {
        sourceState: spec.sourceState ?? 'healthy',
        complete: spec.complete ?? true,
        reasons: spec.reasons ?? [],
      },
    };
  }
  return sections as unknown as FleetScorecard;
}

function rec(tsMsAgo: number, window: '7d' | '30d', scorecard: FleetScorecard): ScorecardSnapshotRecord {
  return { ts: iso(tsMsAgo), window, scorecard };
}

function history(
  records: ScorecardSnapshotRecord[],
  over: Partial<ScorecardHistoryReadResult> = {},
): ScorecardHistoryReadResult {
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

/** Daily dual-window snapshots for `days` passes ending `newestAgo` ms before NOW. */
function dailyHistory(
  newestAgoMs: number,
  days: number,
  cardFor: (dayIndex: number) => FleetScorecard,
): ScorecardSnapshotRecord[] {
  const records: ScorecardSnapshotRecord[] = [];
  for (let d = 0; d < days; d++) {
    const ago = newestAgoMs + d * DAY;
    records.push(rec(ago, '7d', cardFor(d)), rec(ago, '30d', cardFor(d)));
  }
  return records;
}

const degradedMerges = (reason: string): Record<string, SectionSpec> => ({
  merges: { sourceState: 'degraded', complete: false, reasons: [reason] },
});

const run = (h: ScorecardHistoryReadResult, over: Record<string, unknown> = {}) =>
  scorecardSourceBacklogItems({ repo: 'ashlrai/phantom', history: h, now: new Date(NOW), ...over });

describe('scorecardSourceCells', () => {
  it('emits nothing for an empty or missing journal', () => {
    expect(scorecardSourceCells(history([]), NOW)).toEqual([]);
    const missing = history([], { sourceState: 'missing', sourcePresent: false });
    expect(scorecardSourceCells(missing, NOW)).toEqual([]);
  });

  it('emits nothing when every section is healthy', () => {
    const cells = scorecardSourceCells(history(dailyHistory(HOUR, 10, () => card())), NOW);
    expect(cells).toEqual([]);
  });

  it('requires the reason at the newest snapshot — a healed degradation emits nothing', () => {
    // Degraded on days 1-3 back, healthy at the newest endpoint.
    const records = dailyHistory(HOUR, 6, (d) => (d >= 3 ? card(degradedMerges('duplicate-canonical-realized-merge-identity')) : card()));
    expect(scorecardSourceCells(history(records), NOW)).toEqual([]);
  });

  it('requires two distinct UTC days — a single degraded snapshot is transient evidence', () => {
    const records = dailyHistory(HOUR, 6, (d) => (d === 2 ? card(degradedMerges('duplicate-canonical-realized-merge-identity')) : card()));
    expect(scorecardSourceCells(history(records), NOW)).toEqual([]);
  });

  it('emits a cell for a reason persisted across days and still recorded at newest', () => {
    const records = dailyHistory(HOUR, 6, (d) => (d <= 3 ? card(degradedMerges('duplicate-canonical-realized-merge-identity')) : card()));
    const cells = scorecardSourceCells(history(records), NOW);
    // d<=3 means days 0,1,2,3 ago — but the newest (d=0, HOUR ago... wait d=0 is newest)
    // dailyHistory pushes d=0 first with ago=newestAgoMs — records are newest-first input,
    // scorecardSeries sorts ascending, so d=0 IS the newest. d<=3 covers newest + 3 prior days.
    expect(cells.length).toBeGreaterThan(0);
    const cell = cells.find((c) => c.reason === 'duplicate-canonical-realized-merge-identity' && c.window === '7d');
    expect(cell).toBeDefined();
    expect(cell!.daysObserved).toBeGreaterThanOrEqual(SCORECARD_SOURCE_MIN_DAYS);
    expect(cell!.newestSections.map((s) => s.section)).toContain('merges');
  });

  it('ignores upstream pass-through reasons — they belong to the source journals\' own folds', () => {
    const records = dailyHistory(HOUR, 6, () => card({
      judge: { sourceState: 'degraded', complete: false, reasons: ['io-error', 'decisions:file-limit'] },
      latency: { sourceState: 'degraded', complete: false, reasons: ['proposals:row-limit'] },
    }));
    expect(scorecardSourceCells(history(records), NOW)).toEqual([]);
  });

  it('excludes cost-join-capped — the trend fold\'s dedicated item owns it', () => {
    const records = dailyHistory(HOUR, 6, () => card({
      cost: {
        sourceState: 'degraded', complete: false,
        reasons: ['cost-join-capped'], extra: { capped: true },
      },
    }));
    expect(scorecardSourceCells(history(records), NOW)).toEqual([]);
  });

  it('suppresses cost-join-degraded while the cost section\'s own capped flag is set', () => {
    const capped = dailyHistory(HOUR, 6, () => card({
      cost: {
        sourceState: 'degraded', complete: false,
        reasons: ['cost-join-degraded'], extra: { capped: true },
      },
    }));
    expect(scorecardSourceCells(history(capped), NOW)).toEqual([]);
    // Same reason without the flag is the uncovered failure arm.
    const degraded = dailyHistory(HOUR, 6, () => card({
      cost: { sourceState: 'degraded', complete: false, reasons: ['cost-join-degraded'], extra: { capped: false } },
    }));
    const cells = scorecardSourceCells(history(degraded), NOW);
    expect(cells.some((c) => c.reason === 'cost-join-degraded')).toBe(true);
  });

  it('excludes job-history-missing — an absent optional ledger is not evidence of malfunction', () => {
    const records = dailyHistory(HOUR, 6, () => card({
      memory: { sourceState: 'missing', complete: false, reasons: ['job-history-missing'] },
    }));
    expect(scorecardSourceCells(history(records), NOW)).toEqual([]);
  });

  it('folds the proposals:unexpected-error cascade into the unexpected-error cell', () => {
    const records = dailyHistory(HOUR, 6, () => card({
      proposals: { sourceState: 'degraded', complete: false, reasons: ['unexpected-error'] },
      merges: { sourceState: 'degraded', complete: false, reasons: ['proposals:unexpected-error'] },
      cost: { sourceState: 'degraded', complete: false, reasons: ['proposals:unexpected-error'] },
      memory: { sourceState: 'degraded', complete: false, reasons: ['impact-evidence-unavailable'] },
    }));
    const cells = scorecardSourceCells(history(records), NOW);
    const unexpected = cells.find((c) => c.reason === 'unexpected-error' && c.window === '7d');
    expect(unexpected).toBeDefined();
    expect(unexpected!.newestSections.map((s) => s.section)).toEqual(['proposals', 'merges', 'cost']);
    const impact = cells.find((c) => c.reason === 'impact-evidence-unavailable' && c.window === '7d');
    expect(impact).toBeDefined();
    expect(impact!.newestSections.map((s) => s.section)).toEqual(['memory']);
  });

  it('judges freshness per window — a frozen 30d series cannot evidence a current degradation', () => {
    const records = [
      ...dailyHistory(HOUR, 6, () => card(degradedMerges('duplicate-canonical-realized-merge-identity'))).filter((r) => r.window === '7d'),
      rec(10 * DAY, '30d', card(degradedMerges('duplicate-canonical-realized-merge-identity'))),
      rec(11 * DAY, '30d', card(degradedMerges('duplicate-canonical-realized-merge-identity'))),
    ];
    const cells = scorecardSourceCells(history(records), NOW);
    expect(cells.every((c) => c.window === '7d')).toBe(true);
  });

  it('tracks each window independently', () => {
    const only7d = dailyHistory(HOUR, 6, () => card(degradedMerges('duplicate-canonical-realized-merge-identity')))
      .filter((r) => r.window === '7d');
    const cells = scorecardSourceCells(history(only7d), NOW);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.window).toBe('7d');
  });
});

describe('scorecardSourceBacklogItems', () => {
  it('emits nothing for a non-fleet repository', async () => {
    const records = dailyHistory(HOUR, 6, () => card(degradedMerges('duplicate-canonical-realized-merge-identity')));
    const items = await scorecardSourceBacklogItems({
      repo: 'someone/else', history: history(records), now: new Date(NOW),
    });
    expect(items).toEqual([]);
  });

  it('emits a valid backlog item quoting the recorded evidence', async () => {
    const records = dailyHistory(HOUR, 6, () => card(degradedMerges('duplicate-canonical-realized-merge-identity')));
    const items = await run(history(records));
    expect(items.length).toBeGreaterThan(0);
    const item = items.find((i) => i.id.includes('duplicate-canonical-realized-merge-identity'));
    expect(item).toBeDefined();
    expect(item!.id).toBe('fleet-scorecard-7d-source-duplicate-canonical-realized-merge-identity');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('duplicate-canonical-realized-merge-identity');
    expect(item!.prompt).toContain('merges');
    expect(item!.area).toBe('fleet-scorecard');
    expect(item!.priority).toBe(3);
    // Both windows recorded the same degradation — one item per window.
    expect(items.some((i) => i.id === 'fleet-scorecard-30d-source-duplicate-canonical-realized-merge-identity')).toBe(true);
  });

  it('emits per (window, reason) — distinct reasons keep distinct items', async () => {
    const records = dailyHistory(HOUR, 6, () => card({
      merges: { sourceState: 'degraded', complete: false, reasons: ['duplicate-canonical-realized-merge-identity'] },
      memory: { sourceState: 'degraded', complete: false, reasons: ['job-history-too-large'] },
    }));
    const items = await run(history(records));
    const ids = items.map((i) => i.id);
    expect(ids).toContain('fleet-scorecard-7d-source-duplicate-canonical-realized-merge-identity');
    expect(ids).toContain('fleet-scorecard-7d-source-job-history-too-large');
    expect(ids).toContain('fleet-scorecard-30d-source-job-history-too-large');
  });

  it('states a degraded bounded read inside the prompt rather than suppressing the item', async () => {
    const records = dailyHistory(HOUR, 6, () => card(degradedMerges('duplicate-canonical-realized-merge-identity')));
    const items = await run(history(records, {
      sourceState: 'degraded', complete: false,
      stopReasons: ['row-limit'], invalidRows: 3,
    }));
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]!.prompt).toContain('retained history read was degraded');
    expect(items[0]!.prompt).toContain('row-limit');
  });

  it('honors the item limit', async () => {
    const records = dailyHistory(HOUR, 6, () => card({
      proposals: { sourceState: 'degraded', complete: false, reasons: ['unexpected-error'] },
      merges: { sourceState: 'degraded', complete: false, reasons: ['duplicate-canonical-realized-merge-identity'] },
      cost: { sourceState: 'degraded', complete: false, reasons: ['cost-join-degraded'], extra: { capped: false } },
      memory: { sourceState: 'degraded', complete: false, reasons: ['job-history-too-large'] },
      capability: { sourceState: 'degraded', complete: false, reasons: ['eval-report-read-error'] },
    }));
    const items = await run(history(records), { limit: 2 });
    expect(items).toHaveLength(2);
    expect(items.length).toBeLessThanOrEqual(SCORECARD_SOURCE_MAX_ITEMS);
  });

  it('returns no items when the fold itself cannot read the history shape', async () => {
    const items = await scorecardSourceBacklogItems({
      repo: 'ashlrai/phantom',
      history: { records: 'not-an-array' } as unknown as ScorecardHistoryReadResult,
      now: new Date(NOW),
    });
    expect(items).toEqual([]);
  });
});
