import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  scorecardHistoryBacklogItems,
  scorecardHistoryCells,
  SCORECARD_HISTORY_MAX_ITEMS,
  SCORECARD_HISTORY_STALE_MS,
} from '../src/core/improve/scorecard-history-backlog.js';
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

/** The feed never reads scorecard contents — the record contract only needs a JSON object. */
const card = (): FleetScorecard => ({}) as FleetScorecard;

function rec(tsMsAgo: number, window: '7d' | '30d'): ScorecardSnapshotRecord {
  return { ts: iso(tsMsAgo), window, scorecard: card() };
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
function dailyHistory(newestAgoMs: number, days: number): ScorecardSnapshotRecord[] {
  const records: ScorecardSnapshotRecord[] = [];
  for (let d = 0; d < days; d++) {
    const ago = newestAgoMs + d * DAY;
    records.push(rec(ago, '7d'), rec(ago, '30d'));
  }
  return records;
}

const run = (h: ScorecardHistoryReadResult, over: Record<string, unknown> = {}) =>
  scorecardHistoryBacklogItems({ repo: 'ashlrai/phantom', history: h, now: new Date(NOW), ...over });

describe('scorecardHistoryCells', () => {
  it('emits nothing for a missing journal — never having written proves nothing', () => {
    const missing = history([], { sourceState: 'missing', sourcePresent: false, complete: true });
    expect(scorecardHistoryCells(missing, NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
  });

  it('emits nothing when the platform withholds persistence or the read failed', () => {
    const win32 = history([], {
      sourceState: 'degraded', sourcePresent: false, complete: false,
      stopReasons: ['unsupported-platform'],
    });
    expect(scorecardHistoryCells(win32, NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
    const ioError = history([], {
      sourceState: 'degraded', complete: false,
      stopReasons: ['io-error'], unreadableFiles: 1,
    });
    expect(scorecardHistoryCells(ioError, NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
  });

  it('emits journal-stale per window past the bound, including a window absent from the read', () => {
    const cells = scorecardHistoryCells(
      history(dailyHistory(SCORECARD_HISTORY_STALE_MS + DAY, 5)),
      NOW,
      SCORECARD_HISTORY_STALE_MS,
    );
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.kind).toBe('journal-stale');
    if (cell.kind !== 'journal-stale') return;
    expect(cell.staleWindows.map((w) => w.window).sort()).toEqual(['30d', '7d']);
    expect(cell.staleWindows.every((w) => w.ageMs !== null && w.ageMs > SCORECARD_HISTORY_STALE_MS)).toBe(true);
    expect(cell.recordsRead).toBe(10);
  });

  it('judges staleness per window — a fresh 7d does not mask a stale 30d', () => {
    const records = [
      rec(DAY, '7d'), rec(5 * DAY, '7d'), rec(6 * DAY, '7d'),
      rec(SCORECARD_HISTORY_STALE_MS + 2 * DAY, '30d'),
      rec(SCORECARD_HISTORY_STALE_MS + 3 * DAY, '30d'),
    ];
    const cells = scorecardHistoryCells(history(records), NOW, SCORECARD_HISTORY_STALE_MS);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    if (cell.kind !== 'journal-stale') throw new Error('expected journal-stale');
    expect(cell.staleWindows.map((w) => w.window)).toEqual(['30d']);
    expect(cell.windowNewestMs['7d']).toBe(NOW - DAY);
  });

  it('flags a window with no record inside the bounded read while its sibling lands', () => {
    const cells = scorecardHistoryCells(
      history(dailyHistory(DAY, 10).filter((r) => r.window === '7d')),
      NOW,
      SCORECARD_HISTORY_STALE_MS,
    );
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    if (cell.kind !== 'journal-stale') throw new Error('expected journal-stale');
    expect(cell.staleWindows).toHaveLength(1);
    expect(cell.staleWindows[0]!.window).toBe('30d');
    expect(cell.staleWindows[0]!.newestMs).toBeNull();
    expect(cell.staleWindows[0]!.ageMs).toBeNull();
  });

  it('stays quiet inside the bound, on future-dated records, and on unparseable timestamps', () => {
    expect(scorecardHistoryCells(history(dailyHistory(DAY, 3)), NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
    // Exactly at the bound is not past it.
    expect(scorecardHistoryCells(history(dailyHistory(SCORECARD_HISTORY_STALE_MS, 2)), NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
    // Future-dated newest reads as fresh.
    const future = [{ ts: new Date(NOW + DAY).toISOString(), window: '7d' as const, scorecard: card() },
      { ts: new Date(NOW + DAY).toISOString(), window: '30d' as const, scorecard: card() }];
    expect(scorecardHistoryCells(history(future), NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
    // Records whose timestamps cannot be placed cannot prove staleness.
    const badTs = [
      { ts: 'not-a-date', window: '7d' as const, scorecard: card() },
      { ts: 'also-bad', window: '30d' as const, scorecard: card() },
    ] as unknown as ScorecardSnapshotRecord[];
    expect(scorecardHistoryCells(history(badTs), NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
  });

  it('emits journal-empty when a present journal yields zero valid records', () => {
    const cells = scorecardHistoryCells(
      history([], { filesRead: 2, rowsScanned: 40, invalidRows: 40, unreadableFiles: 0 }),
      NOW,
      SCORECARD_HISTORY_STALE_MS,
    );
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.kind).toBe('journal-empty');
    if (cell.kind !== 'journal-empty') return;
    expect(cell.filesRead).toBe(2);
    expect(cell.invalidRows).toBe(40);
  });

  it('stays quiet on an empty-directory read — the worker saw no journal content', () => {
    const emptyDir = history([], {
      filesRead: 0, rowsScanned: 0, invalidRows: 0, unreadableFiles: 0,
    });
    expect(scorecardHistoryCells(emptyDir, NOW, SCORECARD_HISTORY_STALE_MS)).toEqual([]);
  });
});

describe('scorecardHistoryBacklogItems', () => {
  it('emits one stable stale-journal item quoting the frozen windows and the writer chain', async () => {
    const h = history(dailyHistory(SCORECARD_HISTORY_STALE_MS + DAY, 5));
    const items = await run(h);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('scorecard-history');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.title).toBe('Scorecard history journal has gone stale');
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('snapshotScorecardIfDue');
    expect(item.prompt).toContain('runScorecardHistoryMaintenance');
    expect(item.prompt).toContain('48h freshness bound');
    expect(item.prompt).toContain('7d');
    expect(item.prompt).toContain('30d');
    expect(item.prompt).toContain('phm fleet scorecard');
    expect(item.prompt).toContain('no-change');
    expect(validBacklogItem(item)).not.toBeNull();
    // The id is a constant hash: a refresh while the stall holds re-derives it.
    const again = await run(h, { now: new Date(NOW + HOUR) });
    expect(again.map((i) => i.id)).toEqual([item.id]);
    expect(SCORECARD_HISTORY_MAX_ITEMS).toBe(2);
  });

  it('emits the empty-journal item with the read counters quoted', async () => {
    const h = history([], {
      sourceState: 'degraded', complete: false,
      stopReasons: ['byte-limit'], filesRead: 3, rowsScanned: 120,
      invalidRows: 120, unreadableFiles: 1,
    });
    const items = await run(h);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toBe('Scorecard history journal holds no readable snapshots');
    expect(item.prompt).toContain('filesRead=3');
    expect(item.prompt).toContain('unreadableFiles=1');
    expect(item.prompt).toContain('invalidRows=120');
    expect(item.prompt).toContain('stopReasons=byte-limit');
    expect(item.prompt).toContain('inspectPrivateDirectory');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits nothing for a missing journal, a fresh journal, or a non-fleet repository', async () => {
    const missing = history([], { sourceState: 'missing', sourcePresent: false });
    expect(await run(missing)).toEqual([]);
    expect(await run(history(dailyHistory(DAY, 3)))).toEqual([]);
    const stale = history(dailyHistory(SCORECARD_HISTORY_STALE_MS + DAY, 3));
    expect(await scorecardHistoryBacklogItems({ repo: 'someone/else', history: stale, now: new Date(NOW) })).toEqual([]);
    // The fleet shorthand and the canonical owner/name both emit.
    expect(await scorecardHistoryBacklogItems({ repo: 'phantom', history: stale, now: new Date(NOW) })).toHaveLength(1);
  });

  it('quotes degraded reads inside the stale prompt instead of suppressing them', async () => {
    const h = history(dailyHistory(SCORECARD_HISTORY_STALE_MS + DAY, 4), {
      sourceState: 'degraded', complete: false,
      stopReasons: ['byte-limit'], invalidRows: 7, unreadableFiles: 1,
    });
    const items = await run(h);
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('sourceState=degraded');
    expect(items[0]!.prompt).toContain('stopReasons=byte-limit');
    expect(items[0]!.prompt).toContain('7 invalid row(s) skipped');
    expect(items[0]!.prompt).toContain('1 partition file(s) unreadable');
  });

  it('honours a custom staleness bound and item limit', async () => {
    const h = history(dailyHistory(30 * HOUR, 3));
    expect(await run(h)).toEqual([]);
    const tight = await run(h, { staleMs: 24 * HOUR });
    expect(tight).toHaveLength(1);
    const limited = await run(history(dailyHistory(SCORECARD_HISTORY_STALE_MS + DAY, 3)), { limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('reads the real journal path when no history is injected — a missing journal stays quiet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phm-scorecard-history-'));
    const saved = process.env['ASHLR_HOME'];
    process.env['ASHLR_HOME'] = dir;
    try {
      const items = await scorecardHistoryBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
      expect(items).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env['ASHLR_HOME'];
      else process.env['ASHLR_HOME'] = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
