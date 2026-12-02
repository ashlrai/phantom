import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldRouteJournalEvents,
  routeJournalBacklogItems,
  routeJournalCells,
  ROUTE_JOURNAL_MIN_DAYS,
  ROUTE_JOURNAL_MIN_JOBS,
  ROUTE_JOURNAL_WINDOW_HOURS,
} from '../src/core/improve/route-journal-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One ROUTE_HOLD line in the writer's shape (route_decision refusal). */
function holdLine(job: string, pool: string, proposed: string, reason: string, msAgo: number): string {
  return `${stamp(msAgo)} ROUTE_HOLD ${job} ${pool}->${proposed} reason=${reason}`;
}

/** One ROUTE line in the writer's shape (accepted hysteresis move). */
function routeLine(job: string, from: string, to: string, msAgo: number): string {
  return `${stamp(msAgo)} ROUTE ${job} ${from}->${to}`;
}

/** One FLEET_REBALANCE line in the writer's shape (claim-time market override). */
function rebalanceLine(job: string, from: string, to: string, reason: string, msAgo: number): string {
  return `${stamp(msAgo)} FLEET_REBALANCE ${job} ${from}->${to} (shared market: ${reason})`;
}

/** One ROUTE_BOOST line in the writer's shape (waste/pace tier upgrade record). */
function boostLine(job: string, lane: string, reason: string, msAgo: number): string {
  return `${stamp(msAgo)} ROUTE_BOOST ${job} ${lane} ${reason}`;
}

/** One ROUTE_STATE_INVALID line in the writer's shape (route-state.json failed validation). */
function invalidLine(body: string, msAgo: number): string {
  return `${stamp(msAgo)} ROUTE_STATE_INVALID ${body}`;
}

let jobSeq = 0;
const job = (prefix = 'RQ-J'): string => `${prefix}-${(jobSeq++).toString(16).padStart(6, '0')}`;

describe('foldRouteJournalEvents', () => {
  it('keeps only in-window route-journal rows whose bodies validate', () => {
    const j1 = job();
    const rows = [
      holdLine(j1, 'claude', 'codex', 'move_cap', 3_600_000),
      routeLine(j1, 'claude', 'codex', 7_200_000),
      rebalanceLine(j1, 'claude', 'devin', 'resource_fit', 5_000_000),
      boostLine(j1, 'claude', 'use-it-all medium waste risk: work -> frontier', 4_000_000),
      invalidLine('tick held', 4_500_000),
      holdLine(j1, 'claude', 'codex', 'move_cap', ROUTE_JOURNAL_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      holdLine(j1, 'claude', 'codex', 'move_cap', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} DEVIN_ROUTE RQ-X scope refused -> devin`, // devin-route feed's evidence
      `${stamp(3_600_000)} ROUTE_HOLD ${job()} claude->codex reason=not_a_reason`, // off-vocabulary reason: drift cell, not malformed
      `${stamp(3_600_000)} ROUTE_HOLD bad@job claude->codex reason=move_cap`, // off-shape job id: malformed
      `${stamp(3_600_000)} ROUTE_HOLD ${job()} claude!->codex reason=move_cap`, // off-shape lane: malformed
      `${stamp(3_600_000)} ROUTE ${job()} claude -> codex`, // spaced arrow: candidate-grammar drift cell
      `${stamp(3_600_000)} FLEET_REBALANCE ${job()} claude->devin (shared market: quota_exhausted)`, // off-vocabulary reason: drift cell
      `${stamp(3_600_000)} ROUTE_BOOST ${job()} claude retry later`, // unknown boost phrasing: drift cell
      `${stamp(3_600_000)} ROUTE_STATE_INVALID different verdict`, // non-contract body: drift cell
      `${stamp(3_600_000)} ROUTE_HOLD`, // bare verb: malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`,
      '',
    ].join('\n');
    const fold = foldRouteJournalEvents(rows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS);
    const keys = fold.cells.map((c) => c.cellKey).sort();
    expect(keys).toEqual([
      'boost:unrecognized',
      'boost:waste-medium',
      'hold:move_cap',
      'hold:unrecognized',
      'invalid:tick-held',
      'invalid:unrecognized',
      'move:claude->codex',
      'move:unrecognized',
      'rebalance:resource_fit',
      'rebalance:unrecognized',
    ]);
    const hold = fold.cells.find((c) => c.cellKey === 'hold:move_cap')!;
    expect(hold.jobs).toBe(1);
    expect(hold.rows).toBe(1);
    expect(hold.pairs).toEqual([{ text: 'claude->codex', count: 1 }]);
    const boost = fold.cells.find((c) => c.cellKey === 'boost:waste-medium')!;
    expect(boost.pairs).toEqual([{ text: 'work -> frontier', count: 1 }]);
    const invalid = fold.cells.find((c) => c.cellKey === 'invalid:tick-held')!;
    expect(invalid.jobs).toBe(0);
    expect(invalid.rows).toBe(1);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tallies the second dimension: hold pairs, rebalance reasons, boost transitions', () => {
    const rows = [
      holdLine(job(), 'claude', 'codex', 'minimum_residency', DAY),
      holdLine(job(), 'claude', 'codex', 'minimum_residency', 2 * DAY),
      holdLine(job(), 'devin', 'claude', 'minimum_residency', 3 * DAY),
      rebalanceLine(job(), 'claude', 'devin', 'preferred_lane_fallback', DAY),
      rebalanceLine(job(), 'devin', 'codex', 'preferred_lane_fallback', 2 * DAY),
      boostLine(job(), 'claude', 'use-it-all behind pace: work -> frontier (yield policy)', DAY),
      boostLine(job(), 'claude', 'use-it-all high waste risk: pool preferred', 2 * DAY),
    ].join('\n');
    const fold = foldRouteJournalEvents(rows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS);
    const hold = fold.cells.find((c) => c.cellKey === 'hold:minimum_residency')!;
    expect(hold.pairs.map((p) => p.text).sort()).toEqual(['claude->codex', 'devin->claude']);
    const reb = fold.cells.find((c) => c.cellKey === 'rebalance:preferred_lane_fallback')!;
    expect(reb.pairs.map((p) => p.text).sort()).toEqual(['claude->devin', 'devin->codex']);
    const pace = fold.cells.find((c) => c.cellKey === 'boost:pace')!;
    expect(pace.detail).toBe('pace');
    expect(pace.pairs).toEqual([{ text: 'work -> frontier (yield policy)', count: 1 }]);
    const waste = fold.cells.find((c) => c.cellKey === 'boost:waste-high')!;
    expect(waste.pairs).toEqual([{ text: 'pool preferred', count: 1 }]);
  });
});

describe('routeJournalCells', () => {
  it('emits a typed cell only at the distinct-jobs-plus-days bars', () => {
    // Two distinct jobs on two days: below the jobs bar.
    const under = [
      holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
      holdLine(job(), 'claude', 'codex', 'move_cap', 2 * DAY),
    ].join('\n');
    expect(routeJournalCells(foldRouteJournalEvents(under, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS))).toEqual([]);

    // Three rows but only one distinct job across three days: re-decisions of
    // one stuck job are not recurrence.
    const stuck = job();
    const oneJob = [
      holdLine(stuck, 'claude', 'codex', 'move_cap', DAY),
      holdLine(stuck, 'claude', 'codex', 'move_cap', 2 * DAY),
      holdLine(stuck, 'claude', 'codex', 'move_cap', 3 * DAY),
    ].join('\n');
    expect(routeJournalCells(foldRouteJournalEvents(oneJob, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS))).toEqual([]);

    // Three distinct jobs across two days clears both bars.
    const rows = [
      holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
      holdLine(job(), 'claude', 'codex', 'move_cap', 2 * DAY),
      holdLine(job(), 'devin', 'claude', 'move_cap', 2 * DAY + 3_600_000),
      holdLine(job(), 'omlx', 'devin', 'move_cap', 3 * DAY),
    ].join('\n');
    const cells = routeJournalCells(foldRouteJournalEvents(rows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ cellKey: 'hold:move_cap', jobs: 4, rows: 4 });
    expect(cells[0]!.days).toBeGreaterThanOrEqual(ROUTE_JOURNAL_MIN_DAYS);
  });

  it('emits invalid and drift cells on rows across the day bar — they carry no reliable job count', () => {
    // ROUTE_STATE_INVALID has no job field: three ticks across two days.
    const invalidRows = [
      invalidLine('tick held', DAY),
      invalidLine('tick held', 2 * DAY),
      invalidLine('tick held', 2 * DAY + 7_200_000),
    ].join('\n');
    const invalidCells = routeJournalCells(foldRouteJournalEvents(invalidRows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS));
    expect(invalidCells.map((c) => c.cellKey)).toEqual(['invalid:tick-held']);
    expect(invalidCells[0]!.rows).toBeGreaterThanOrEqual(ROUTE_JOURNAL_MIN_JOBS);

    // Two invalid rows on one day: below the day bar.
    const quiet = [invalidLine('tick held', DAY), invalidLine('tick held', DAY + 3_600_000)].join('\n');
    expect(routeJournalCells(foldRouteJournalEvents(quiet, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS))).toEqual([]);

    // Drift bodies: rows bar even when the bodies name no parseable job.
    const drift = [
      `${stamp(DAY)} ROUTE_HOLD`, // bare verb: malformed, never a cell
      `${stamp(DAY)} ROUTE some new shape`,
      `${stamp(DAY)} ROUTE another shape`,
      `${stamp(2 * DAY)} ROUTE yet another shape`,
      `${stamp(2 * DAY)} FLEET_REBALANCE ${job()} claude->devin (shared market: brand_new_reason)`,
      `${stamp(3 * DAY)} FLEET_REBALANCE ${job()} claude->devin (shared market: quota_exhausted)`,
      `${stamp(3 * DAY)} FLEET_REBALANCE ${job()} devin->codex (shared market: lane_retired)`,
    ].join('\n');
    const driftCells = routeJournalCells(foldRouteJournalEvents(drift, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS));
    // bare ROUTE_HOLD is malformed (not a cell); the rest land in drift cells.
    expect(driftCells.map((c) => c.cellKey).sort()).toEqual(['move:unrecognized', 'rebalance:unrecognized']);
  });

  it('orders cells by recorded volume descending with a stable key tiebreak', () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => holdLine(job(), 'claude', 'codex', 'move_cap', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => routeLine(job(), 'claude', 'codex', (i + 1) * DAY)),
      ...Array.from({ length: 2 }, (_, i) => invalidLine('tick held', (i + 1) * DAY)),
      invalidLine('tick held', 4 * DAY),
    ].join('\n');
    const cells = routeJournalCells(foldRouteJournalEvents(rows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS));
    // All three tie on rows and days; the cell key breaks the tie alphabetically.
    expect(cells.map((c) => c.cellKey)).toEqual(['hold:move_cap', 'invalid:tick-held', 'move:claude->codex']);
    const again = routeJournalCells(foldRouteJournalEvents(rows, NOW_MS, ROUTE_JOURNAL_WINDOW_HOURS));
    expect(again.map((c) => c.cellKey)).toEqual(cells.map((c) => c.cellKey));
  });
});

describe('routeJournalBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'route-journal-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose root dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for a hysteresis reason that recurs across distinct jobs and days', async () => {
    const rows = [
      holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
      holdLine(job(), 'devin', 'claude', 'move_cap', 2 * DAY),
      holdLine(job(), 'omlx', 'devin', 'move_cap', 2 * DAY + 3_600_000),
      holdLine(job(), 'claude', 'codex', 'move_cap', 3 * DAY),
    ];
    const dir = await runsDir('runs-hold', rows);
    const items = await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'route-journal' });
    expect(item!.id).toMatch(/^fleet-route-journal-[0-9a-f]{16}$/);
    expect(item!.title).toContain('move_cap');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('ROUTE_HOLD');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('move_cap');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits items for market overrides, accepted moves, boosts and invalid ticks', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => rebalanceLine(job(), 'claude', 'devin', 'preferred_lane_fallback', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => routeLine(job(), 'claude', 'codex', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => boostLine(job(), 'claude', 'use-it-all behind pace: work -> frontier (yield policy)', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => invalidLine('tick held', (i + 1) * DAY)),
    ];
    const dir = await runsDir('runs-families', rows);
    const items = await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const ids = items.map((i) => i.id);
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item.id.startsWith('fleet-route-journal-')).toBe(true);
      expect(validBacklogItem(item)).not.toBeNull();
    }
    const prompts = items.map((i) => i.prompt).join('\n');
    expect(prompts).toContain('FLEET_REBALANCE');
    expect(prompts).toContain('preferred_lane_fallback');
    expect(prompts).toContain('ROUTE ');
    expect(prompts).toContain('claude->codex');
    expect(prompts).toContain('ROUTE_BOOST');
    expect(prompts).toContain('behind pace');
    expect(prompts).toContain('ROUTE_STATE_INVALID');
    expect(prompts).toContain('tick held');
    expect(prompts).toContain('route-state.json');
    void ids;
  });

  it('emits the drift cell for bodies outside the pinned grammar and vocabulary', async () => {
    const rows = [
      `${stamp(DAY)} ROUTE_HOLD`, // bare verb: malformed, never a cell
      `${stamp(DAY)} ROUTE some new emit shape here`,
      `${stamp(DAY)} ROUTE another new shape`,
      `${stamp(2 * DAY)} ROUTE yet another shape`,
      `${stamp(2 * DAY)} FLEET_REBALANCE ${job()} claude->devin (shared market: brand_new_reason)`,
      `${stamp(3 * DAY)} FLEET_REBALANCE ${job()} claude->devin (shared market: quota_exhausted)`,
      `${stamp(3 * DAY)} FLEET_REBALANCE ${job()} devin->codex (shared market: lane_retired)`,
      // A typed residency hold at the bars emits alongside the drift cells.
      holdLine(job(), 'claude', 'codex', 'minimum_residency', DAY),
      holdLine(job(), 'devin', 'claude', 'minimum_residency', 2 * DAY),
      holdLine(job(), 'omlx', 'devin', 'minimum_residency', 3 * DAY),
    ];
    const dir = await runsDir('runs-drift', rows);
    const items = await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const drift = items.filter((i) => i.title.includes('unrecognized'));
    expect(drift).toHaveLength(2);
    for (const item of drift) {
      expect(item.prompt).toContain('pinned vocabulary');
      expect(validBacklogItem(item)).not.toBeNull();
    }
    // The typed residency hold emits under its own detail, not the drift cell.
    expect(items.some((i) => i.title.includes('minimum_residency'))).toBe(true);
  });

  it('emits nothing for missing evidence, another repository, or below-bar activity', async () => {
    expect(await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of holds on one day is ordinary churn, not a pattern.
    const quiet = [holdLine(job(), 'claude', 'codex', 'move_cap', DAY), holdLine(job(), 'devin', 'claude', 'move_cap', DAY + 3_600_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // One stuck job re-deciding every tick is not recurrence.
    const stuck = job();
    const churn = [
      holdLine(stuck, 'claude', 'codex', 'move_cap', DAY),
      holdLine(stuck, 'claude', 'codex', 'move_cap', 2 * DAY),
      holdLine(stuck, 'claude', 'codex', 'move_cap', 3 * DAY),
    ];
    const dirChurn = await runsDir('runs-churn', churn);
    expect(await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirChurn, now: NOW })).toEqual([]);

    expect(await routeJournalBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirChurn, now: NOW })).toEqual([]);
    expect(await routeJournalBacklogItems({ repo: '', runsDir: dirChurn, now: NOW })).toEqual([]);
  });

  it('reads the queue candidate path never — only the runs-root journal', async () => {
    // A queue/dispatch-events.log with the same verbs is a different stream.
    const queueDir = join(home, 'runs-queue');
    await mkdir(join(queueDir, 'queue'), { recursive: true });
    await writeFile(join(queueDir, 'queue', 'dispatch-events.log'), [
      holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
      holdLine(job(), 'devin', 'claude', 'move_cap', 2 * DAY),
      holdLine(job(), 'omlx', 'devin', 'move_cap', 3 * DAY),
    ].join('\n') + '\n');
    expect(await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: queueDir, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = [
      holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
      holdLine(job(), 'devin', 'claude', 'move_cap', 2 * DAY),
      holdLine(job(), 'omlx', 'devin', 'move_cap', 2 * DAY + 3_600_000),
    ];
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await routeJournalBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => holdLine(job(), 'claude', 'codex', 'move_cap', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => holdLine(job(), 'devin', 'claude', 'minimum_residency', (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => rebalanceLine(job(), 'claude', 'devin', 'resource_fit', (i + 1) * DAY)),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await routeJournalBacklogItems(opts);
    const second = await routeJournalBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await routeJournalBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends route-journal items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), [
        holdLine(job(), 'claude', 'codex', 'move_cap', DAY),
        holdLine(job(), 'devin', 'claude', 'move_cap', 2 * DAY),
        holdLine(job(), 'omlx', 'devin', 'move_cap', 3 * DAY),
      ].join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const routeItems = first.items.filter((i) => i.id.startsWith('fleet-route-journal-'));
      expect(routeItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(routeItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-route-journal-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-route-journal-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
