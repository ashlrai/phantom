import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SELECTION_BLOCKERS_MAX_ITEMS,
  SELECTION_BLOCKERS_MIN_UNITS,
  foldSelectionBlockers,
  parseSelectionEntry,
  parseSelectionPartition,
  selectionBlockersBacklogItems,
  type SelectionRow,
} from '../src/core/improve/selection-blockers-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-selection-blockers-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const D1 = '2026-11-28';
const D2 = '2026-11-29';
const D3 = '2026-11-30';

/** A journaled daemon:selection row in the writer's sanitized shape. */
const sel = (day: string, hour: number, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 2,
    ts: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
    actor: 'daemon',
    kind: 'selection',
    outcome: 'skipped',
    action: 'daemon:selection',
    summary: 'daemon:selection outcome=skipped ref=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    reason: 'no-claim',
    tags: ['kind:selection', 'outcome:skipped', 'source:selection', 'normal-selection'],
    counts: {
      backlogItems: 10, eligibleItems: 0, pendingBlocked: 4, cooldownBlocked: 3,
      attemptCapBlocked: 1, routeBlocked: 3, fastRepairCooldown: 0,
      rawSelectCount: 4, selectCount: 4, selected: 0, claimed: 0,
    },
    ...over,
  });

const gated = (day: string, hour = 8): string => sel(day, hour);
const starved = (day: string, hour = 8): string =>
  sel(day, hour, {
    outcome: 'blocked', reason: 'no-claim',
    tags: ['kind:selection', 'outcome:blocked', 'source:selection', 'normal-selection'],
    counts: {
      backlogItems: 8, eligibleItems: 5, pendingBlocked: 0, cooldownBlocked: 0,
      attemptCapBlocked: 0, routeBlocked: 0, fastRepairCooldown: 0,
      rawSelectCount: 4, selectCount: 4, selected: 0, claimed: 0,
    },
  });
const healthy = (day: string, hour = 8): string =>
  sel(day, hour, {
    outcome: 'ok', reason: 'selected',
    tags: ['kind:selection', 'outcome:ok', 'source:selection', 'normal-selection'],
    counts: {
      backlogItems: 10, eligibleItems: 6, pendingBlocked: 1, cooldownBlocked: 2,
      attemptCapBlocked: 0, routeBlocked: 0, fastRepairCooldown: 0,
      rawSelectCount: 4, selectCount: 4, selected: 4, claimed: 4,
    },
  });
const dryRun = (day: string, hour = 8): string =>
  sel(day, hour, { reason: 'dry-run', tags: ['kind:selection', 'outcome:skipped', 'source:selection', 'normal-selection', 'dry-run'] });

/** Three records across three UTC days — past both recurring bars for one cell. */
const recurring = <T>(line: (day: string) => T): T[] => [line(D1), line(D2), line(D3)];

const actionsDirFor = async (name: string, files: Record<string, readonly string[]>): Promise<string> => {
  const dir = join(home, name);
  await mkdir(dir, { recursive: true });
  for (const [file, lines] of Object.entries(files)) {
    await writeFile(join(dir, file), lines.join('\n') + '\n');
  }
  return dir;
};

const row = (day: string, hour: number, over: Record<string, unknown> = {}): SelectionRow & { isDryRun: boolean } => {
  const parsed = parseSelectionEntry(JSON.parse(sel(day, hour, over)));
  if (parsed === null) throw new Error('fixture row failed to parse');
  return parsed;
};

describe('parseSelectionEntry / parseSelectionPartition', () => {
  it('accepts the writer contract and reads the lane, dry-run and count fields', () => {
    const parsed = parseSelectionEntry(JSON.parse(sel(D1, 8, {
      repo: 'ashlrai/phantom', itemId: 'item-1', source: 'goal',
      tags: ['kind:selection', 'outcome:skipped', 'source:selection', 'drain:diagnostic-reslices', 'auto-drain'],
    })));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      outcome: 'skipped', lane: 'drain:diagnostic-reslices', autoDrain: true,
      isDryRun: false, repo: 'ashlrai/phantom', itemId: 'item-1', utcDay: D1,
    });
    expect(parsed!.counts['backlogItems']).toBe(10);
    expect(parsed!.counts['attemptCapBlocked']).toBe(1);

    // Dry-run markers: reason 'dry-run' or the 'dry-run' tag.
    expect(parseSelectionEntry(JSON.parse(dryRun(D1)))!.isDryRun).toBe(true);
    expect(parseSelectionEntry(JSON.parse(sel(D1, 8, { tags: ['dry-run'] })))!.isDryRun).toBe(true);
    expect(parseSelectionEntry(JSON.parse(sel(D1, 8)))!.isDryRun).toBe(false);

    // Optional count keys absent read as unrecorded (null), never zero.
    const bare = JSON.parse(sel(D1, 8));
    delete bare['counts']['attemptCapBlocked'];
    delete bare['counts']['fastRepairCooldown'];
    const parsedBare = parseSelectionEntry(bare)!;
    expect(parsedBare.counts['attemptCapBlocked']).toBeNull();
    expect(parsedBare.counts['pendingBlocked']).toBe(4);
  });

  it('rejects off-contract rows', () => {
    const counts = { backlogItems: 1, eligibleItems: 0 };
    for (const bad of [
      null, 'x', [],
      { ts: 'not-a-date', schemaVersion: 2, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's' },
      { schemaVersion: 3, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'agent', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'dispatch', outcome: 'skipped', action: 'daemon:selection', summary: 's' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:tick', summary: 's' },
      // Outcomes outside the selection verdict vocabulary are not gate evidence.
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'failed', action: 'daemon:selection', summary: 's', counts },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection' },
      // counts must be a record carrying both gate totals.
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's', counts: 'many' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's', counts: { backlogItems: 1 } },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's', counts: { backlogItems: -1, eligibleItems: 0 } },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's', counts: { backlogItems: 1, eligibleItems: 0 }, tags: 'normal-selection' },
      { schemaVersion: 2, ts: `${D1}T08:00:00.000Z`, actor: 'daemon', kind: 'selection', outcome: 'skipped', action: 'daemon:selection', summary: 's', counts: { backlogItems: 1, eligibleItems: 0 }, repo: 7 },
    ]) {
      expect(parseSelectionEntry(bad)).toBeNull();
    }
  });

  it('counts malformed and off-contract lines without guessing', () => {
    const { rows, invalidRows } = parseSelectionPartition([
      'not json',
      '{"schemaVersion":2}',
      sel(D1, 8),
      '',
      sel(D2, 8, { outcome: 'failed' }),
      sel(D3, 8, { counts: { backlogItems: 1 } }),
    ].join('\n'));
    expect(rows).toHaveLength(1);
    expect(invalidRows).toBe(4);
  });
});

describe('foldSelectionBlockers', () => {
  it('folds claim-starved and backlog-gated outcomes at the recurring bars', () => {
    const rows = [
      ...recurring((d) => row(d, 8, { outcome: 'blocked', reason: 'no-claim',
        counts: { backlogItems: 8, eligibleItems: 5, pendingBlocked: 0, cooldownBlocked: 0, attemptCapBlocked: 0, routeBlocked: 0, fastRepairCooldown: 0, rawSelectCount: 4, selectCount: 4, selected: 0, claimed: 0 } })),
      ...recurring((d) => row(d, 9)),
      // 'ok' rows never emit outcome cells but still feed blocker cells.
      ...recurring((d) => row(d, 10, { outcome: 'ok', reason: 'selected' })),
    ];
    const folded = foldSelectionBlockers(rows, { nowMs: NOW_MS });
    expect(folded.records).toBe(9);
    const kinds = folded.cells.map((c) => `${c.kind}:${c.lane}`).sort();
    expect(kinds).toContain('claim-starved:normal');
    expect(kinds).toContain('backlog-gated:normal');
    const starved = folded.cells.find((c) => c.kind === 'claim-starved')!;
    expect(starved.units).toBe(SELECTION_BLOCKERS_MIN_UNITS);
    expect(starved.eligibleTotal).toBe(15);
    expect(starved.backlogTotal).toBe(24);
    const gated = folded.cells.find((c) => c.kind === 'backlog-gated')!;
    expect(gated.pendingTotal).toBe(12);
    expect(gated.cooldownTotal).toBe(9);
    expect(gated.attemptCapTotal).toBe(3);
  });

  it('emits a blocker cell only when the gate holds at least the released work', () => {
    // pendingBlocked dominates: 4 blocked per tick vs 0 eligible on gated rows.
    const dominated = foldSelectionBlockers(recurring((d) => row(d, 8)), { nowMs: NOW_MS });
    expect(dominated.cells.map((c) => c.kind)).toContain('pendingBlocked');
    expect(dominated.cells.map((c) => c.kind)).toContain('attemptCapBlocked');

    // Healthy ticks: one pending item against ten eligible — never emits.
    const healthyRows = recurring((d) => row(d, 8, {
      outcome: 'ok', reason: 'selected',
      counts: { backlogItems: 12, eligibleItems: 10, pendingBlocked: 1, cooldownBlocked: 0, attemptCapBlocked: 0, routeBlocked: 0, fastRepairCooldown: 0, rawSelectCount: 4, selectCount: 4, selected: 4, claimed: 4 },
    }));
    const healthy = foldSelectionBlockers(healthyRows, { nowMs: NOW_MS });
    expect(healthy.cells).toEqual([]);
  });

  it('keeps drain lanes as separate cells and marks automatic drain', () => {
    const rows = recurring((d) => row(d, 8, {
      outcome: 'blocked', reason: 'no-claim',
      tags: ['kind:selection', 'outcome:blocked', 'source:selection', 'drain:diagnostic-reslices', 'auto-drain'],
      counts: { backlogItems: 6, eligibleItems: 3, pendingBlocked: 0, cooldownBlocked: 0, attemptCapBlocked: 0, routeBlocked: 0, fastRepairCooldown: 0, rawSelectCount: 2, selectCount: 2, selected: 0, claimed: 0 },
    }));
    const folded = foldSelectionBlockers(rows, { nowMs: NOW_MS });
    const cell = folded.cells.find((c) => c.kind === 'claim-starved')!;
    expect(cell.lane).toBe('drain:diagnostic-reslices');
    expect(cell.autoDrainTicks).toBe(3);
  });

  it('excludes dry-run rows before any tally and counts them', () => {
    const dryTags = ['kind:selection', 'outcome:skipped', 'source:selection', 'normal-selection', 'dry-run'];
    const rows = [
      ...recurring((d) => row(d, 8, { reason: 'dry-run', tags: dryTags })),
      row(D1, 9), row(D2, 9),
    ];
    const folded = foldSelectionBlockers(rows, { nowMs: NOW_MS });
    expect(folded.dryRun).toBe(3);
    expect(folded.records).toBe(2);
    // Two live gated rows across two days: under the units bar.
    expect(folded.cells).toEqual([]);
  });

  it('stays quiet below the recurring bars and outside the window', () => {
    const oneDay = foldSelectionBlockers(
      [row('2026-11-30', 8), row('2026-11-30', 9), row('2026-11-30', 10)],
      { nowMs: NOW_MS },
    );
    expect(oneDay.cells).toEqual([]);

    const two = foldSelectionBlockers([row(D1, 8), row(D2, 8)], { nowMs: NOW_MS });
    expect(two.cells).toEqual([]);

    const ancient = foldSelectionBlockers(
      [row('2026-11-10', 8), row('2026-11-11', 8), row('2026-11-12', 8), row('2026-11-13', 8)],
      { nowMs: NOW_MS },
    );
    expect(ancient.records).toBe(0);
    expect(ancient.outsideWindow).toBe(4);
    expect(ancient.cells).toEqual([]);
  });

  it('never emits an attempt-cap cell for rows that predate the count key', () => {
    const legacy = recurring((d) => {
      const parsed = row(d, 8);
      parsed.counts['attemptCapBlocked'] = null;
      parsed.counts['cooldownBlocked'] = 3;
      return parsed;
    });
    const folded = foldSelectionBlockers(legacy, { nowMs: NOW_MS });
    expect(folded.cells.map((c) => c.kind)).not.toContain('attemptCapBlocked');
    expect(folded.cells.map((c) => c.kind)).toContain('cooldownBlocked');
    const gated = folded.cells.find((c) => c.kind === 'backlog-gated')!;
    expect(gated.attemptCapKnown).toBe(0);
  });
});

describe('selectionBlockersBacklogItems', () => {
  it('emits one item per recurring cell with stable ids, prompts and metadata', async () => {
    const dir = await actionsDirFor('sel-all', {
      [`${D1}.jsonl`]: [gated(D1), starved(D1), healthy(D1)],
      [`${D2}.jsonl`]: [gated(D2), starved(D2)],
      [`${D3}.jsonl`]: [gated(D3), starved(D3)],
      'notes.txt': ['ignored'],
      '2026-10-01.jsonl': [gated('2026-10-01'), gated('2026-10-01'), gated('2026-10-01')],
    });
    const items = await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.every((i) => i.priority === 3 && i.area === 'selection-blockers' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
    expect(items.every((i) => i.id.startsWith('selection-blockers-') && i.id.length <= 120)).toBe(true);

    const starvedItem = items.find((i) => i.title.includes('refusing eligible work'))!;
    expect(starvedItem.prompt).toContain('claimItemsByLane');
    expect(starvedItem.prompt).toContain('no-change');
    expect(starvedItem.prompt).toContain('agent-actions');

    const gatedItem = items.find((i) => i.title.includes('fully gated backlog'))!;
    expect(gatedItem.prompt).toContain('pending-proposal');
    expect(gatedItem.prompt).toContain('attempt-cap-parked');
    expect(gatedItem.prompt).toContain('overlap');
  });

  it('emits nothing below the bars, on missing dirs, or for another repository', async () => {
    const few = await actionsDirFor('sel-few', {
      [`${D1}.jsonl`]: [gated(D1)],
      [`${D2}.jsonl`]: [gated(D2)],
    });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: few, now: new Date(NOW_MS) })).toEqual([]);

    const oneDay = await actionsDirFor('sel-oneday', {
      [`${D3}.jsonl`]: [gated(D3), gated(D3), gated(D3)],
    });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: oneDay, now: new Date(NOW_MS) })).toEqual([]);

    // Only healthy 'ok' rows with sub-dominant blockers: never evidence.
    const healthyOnly = await actionsDirFor('sel-healthy', {
      [`${D1}.jsonl`]: [healthy(D1)], [`${D2}.jsonl`]: [healthy(D2)], [`${D3}.jsonl`]: [healthy(D3)],
    });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: healthyOnly, now: new Date(NOW_MS) })).toEqual([]);

    // Dry-run simulations never count as fleet cadence.
    const sims = await actionsDirFor('sel-dry', {
      [`${D1}.jsonl`]: [dryRun(D1), dryRun(D1)],
      [`${D2}.jsonl`]: [dryRun(D2)],
      [`${D3}.jsonl`]: [dryRun(D3)],
    });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: sims, now: new Date(NOW_MS) })).toEqual([]);

    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await actionsDirFor('sel-empty', {});
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: empty, now: new Date(NOW_MS) })).toEqual([]);
    const junk = await actionsDirFor('sel-junk', { [`${D1}.jsonl`]: ['not json', '{"schemaVersion":2}'], [`${D2}.jsonl`]: ['also not json'] });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: junk, now: new Date(NOW_MS) })).toEqual([]);

    const dir = await actionsDirFor('sel-repo', {
      [`${D1}.jsonl`]: [gated(D1)], [`${D2}.jsonl`]: [gated(D2)], [`${D3}.jsonl`]: [gated(D3)],
    });
    expect(await selectionBlockersBacklogItems({ repo: 'ashlrai/other', agentActionsDirPath: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await selectionBlockersBacklogItems({ repo: 'AshlrAI/Phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) })).not.toEqual([]);
  });

  it('reads the writer-resolved agent-actions dir under the relocated home when no override is given', async () => {
    const dir = join(home, '.ashlr', 'agent-actions');
    await mkdir(dir, { recursive: true });
    for (const d of [D1, D2, D3]) {
      await writeFile(join(dir, `${d}.jsonl`), [gated(d)].join('\n') + '\n');
    }
    const items = await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items.some((i) => i.title.includes('fully gated backlog'))).toBe(true);
  });

  it('states the attempt-cap coverage gap on rows that predate the count key', async () => {
    const legacyCounts = {
      backlogItems: 10, eligibleItems: 0, pendingBlocked: 0, cooldownBlocked: 3,
      routeBlocked: 1, fastRepairCooldown: 0, rawSelectCount: 4, selectCount: 4, selected: 0, claimed: 0,
    };
    const dir = await actionsDirFor('sel-legacy', {
      [`${D1}.jsonl`]: [sel(D1, 8, { counts: legacyCounts })],
      [`${D2}.jsonl`]: [sel(D2, 8, { counts: legacyCounts })],
      [`${D3}.jsonl`]: [sel(D3, 8, { counts: legacyCounts })],
    });
    const items = await selectionBlockersBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) });
    const gatedItem = items.find((i) => i.title.includes('fully gated backlog'))!;
    expect(gatedItem.prompt).toContain('lower bound');
    expect(gatedItem.prompt).toContain('attemptCapBlocked was recorded on 0 of 3 rows');
    // No attempt-cap cell can emit — no row recorded the key.
    expect(items.some((i) => i.title.includes("'attempt-cap'"))).toBe(false);
  });

  it('derives stable ids across calls and honours the limit', async () => {
    const dir = await actionsDirFor('sel-stable', {
      [`${D1}.jsonl`]: [gated(D1), starved(D1)],
      [`${D2}.jsonl`]: [gated(D2), starved(D2)],
      [`${D3}.jsonl`]: [gated(D3), starved(D3)],
    });
    const opts = { repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) };
    const first = await selectionBlockersBacklogItems(opts);
    const second = await selectionBlockersBacklogItems(opts);
    expect(first.length).toBeGreaterThan(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const limited = await selectionBlockersBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited.length).toBeLessThanOrEqual(Math.min(SELECTION_BLOCKERS_MAX_ITEMS, 25));
  });
});
