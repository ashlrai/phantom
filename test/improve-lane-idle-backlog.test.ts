import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldLaneIdleSamples,
  laneIdleBacklogItems,
  laneIdleCells,
  LANE_IDLE_MIN_DAYS,
  LANE_IDLE_MIN_ELIGIBLE,
  LANE_IDLE_WINDOW_HOURS,
} from '../src/core/improve/lane-idle-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture timestamps are ISO strings like fleet_ledger.py's iso_et writes. */
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** ISO timestamp `msAgo` milliseconds before NOW_MS. */
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

interface LaneSpec { lane: string; running: number | null; target: number | null; held?: boolean }

/** One idle-samples row in the writer's shape (fleet_ledger.py → metrics/fleet-ledger-idle-samples.jsonl). */
function sampleRow(atIso: string, lanes: LaneSpec[]): string {
  return J({
    observedAt: atIso,
    source: '/Users/x/.ashlr-runs/queue/status.json',
    lanes: lanes.map((l) => ({ lane: l.lane, running: l.running, target: l.target, held: l.held ?? false })),
  });
}

/**
 * n samples for one lane spread across `days` distinct UTC days ending
 * today at a 10-minute cadence (the sampler's real pass rate), so each
 * day's block stays inside its own UTC day. `running`,
 * `target` and `held` are fixed for the series; extra lanes can ride
 * along via `extra`.
 */
function idleSeries(
  lane: string,
  days: number,
  perDay: number,
  spec: { running?: number | null; target?: number | null; held?: boolean; extra?: LaneSpec[] } = {},
): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const entry: LaneSpec = {
        lane,
        running: spec.running === undefined ? 0 : spec.running,
        target: spec.target === undefined ? 2 : spec.target,
        held: spec.held,
      };
      rows.push(sampleRow(iso(d * DAY + i * (HOUR / 6)), [entry, ...(spec.extra ?? [])]));
    }
  }
  return rows;
}

describe('foldLaneIdleSamples', () => {
  it('keeps only in-window rows whose lanes entries validate', () => {
    const rows = [
      sampleRow(iso(0), [{ lane: 'grok', running: 0, target: 2 }]),
      sampleRow(iso(LANE_IDLE_WINDOW_HOURS * HOUR + HOUR), [{ lane: 'devin', running: 0, target: 2 }]), // outside window
      sampleRow(iso(-HOUR), [{ lane: 'future', running: 0, target: 2 }]), // future timestamp
      J({ observedAt: iso(0), lanes: 'not-an-array' }),
      J({ observedAt: 'not-a-date', lanes: [] }),
      J({ lanes: [{ lane: 'x', running: 0, target: 1 }] }), // no observedAt
      'not json',
      '',
      sampleRow(iso(HOUR), [
        { lane: 'bad lane!', running: 0, target: 1 },
        { lane: 'nullrun', running: null, target: 2 },
        { lane: 'nulltgt', running: 0, target: null },
        { lane: 'neg', running: -1, target: 2 },
        { lane: 'ok', running: 1, target: 2, held: true },
      ]),
    ].join('\n');
    const fold = foldLaneIdleSamples(rows, NOW_MS, LANE_IDLE_WINDOW_HOURS);
    expect([...fold.lanes.keys()].sort()).toEqual(['grok', 'ok']);
    const ok = fold.lanes.get('ok')!;
    expect(ok).toMatchObject({ seen: 1, eligible: 1, idle: 0, held: 1 });
  });

  it('treats running:null and target:0 as unknown or unallocated, never idle', () => {
    const rows = [
      ...idleSeries('nullrun', 1, 60, { running: null, target: 2 }),
      ...idleSeries('zero', 1, 60, { running: 0, target: 0 }),
      ...idleSeries('busy', 1, 60, { running: 2, target: 2 }),
    ];
    const fold = foldLaneIdleSamples(rows.join('\n'), NOW_MS, LANE_IDLE_WINDOW_HOURS);
    expect(fold.lanes.has('nullrun')).toBe(false);
    const zero = fold.lanes.get('zero')!;
    expect(zero).toMatchObject({ seen: 60, eligible: 0, idle: 0 });
    const busy = fold.lanes.get('busy')!;
    expect(busy).toMatchObject({ seen: 60, eligible: 60, idle: 0 });
    expect(laneIdleCells(fold)).toEqual([]);
  });

  it('records first/last evidence times and held counts without gating on held', () => {
    const rows = idleSeries('heldlane', 2, 30, { running: 0, target: 3, held: true });
    const fold = foldLaneIdleSamples(rows.join('\n'), NOW_MS, LANE_IDLE_WINDOW_HOURS);
    const cell = fold.lanes.get('heldlane')!;
    expect(cell).toMatchObject({ seen: 60, eligible: 60, idle: 60, held: 60 });
    expect(cell.firstMs).not.toBeNull();
    expect(cell.lastMs).not.toBeNull();
    // Held is recorded context only — the sampler's fold does not exclude it, so cells still emit.
    const cells = laneIdleCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.lane).toBe('heldlane');
  });
});

describe('laneIdleCells', () => {
  it('emits only at the eligible-sample, idle-rate and distinct-day bars', () => {
    // 2 days × 30 = 60 eligible, all idle → emits.
    const emits = foldLaneIdleSamples(
      idleSeries('grok', LANE_IDLE_MIN_DAYS, Math.ceil(LANE_IDLE_MIN_ELIGIBLE / LANE_IDLE_MIN_DAYS) + 6).join('\n'),
      NOW_MS, LANE_IDLE_WINDOW_HOURS,
    );
    const cells = laneIdleCells(emits);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.lane).toBe('grok');
    expect(cells[0]!.idle).toBe(cells[0]!.eligible);
    expect(cells[0]!.days.size).toBe(LANE_IDLE_MIN_DAYS);

    // Under the eligible bar: same rate and days, fewer total samples.
    const thin = foldLaneIdleSamples(
      idleSeries('thin', LANE_IDLE_MIN_DAYS, Math.floor(LANE_IDLE_MIN_ELIGIBLE / LANE_IDLE_MIN_DAYS) - 1).join('\n'),
      NOW_MS, LANE_IDLE_WINDOW_HOURS,
    );
    expect(laneIdleCells(thin)).toEqual([]);

    // Under the day bar: enough samples, one UTC day only.
    const oneDay = foldLaneIdleSamples(
      idleSeries('burst', 1, LANE_IDLE_MIN_ELIGIBLE + 4).join('\n'),
      NOW_MS, LANE_IDLE_WINDOW_HOURS,
    );
    expect(oneDay.lanes.get('burst')!.eligible).toBeGreaterThanOrEqual(LANE_IDLE_MIN_ELIGIBLE);
    expect(laneIdleCells(oneDay)).toEqual([]);

    // Under the rate bar: idle samples are a minority of eligible ones.
    const mixed = foldLaneIdleSamples(
      [
        ...idleSeries('mixed', LANE_IDLE_MIN_DAYS, 30, { running: 0, target: 2 }),
        ...idleSeries('mixed', LANE_IDLE_MIN_DAYS, 40, { running: 2, target: 2 }),
      ].join('\n'),
      NOW_MS, LANE_IDLE_WINDOW_HOURS,
    );
    expect(laneIdleCells(mixed)).toEqual([]);
  });

  it('orders cells by idle share, then absolute idle count, then lane name', () => {
    const rows = [
      // lane-a: 60 eligible, 40 idle → 66.7%
      ...idleSeries('lane-a', 2, 20, { running: 0, target: 2 }),
      ...idleSeries('lane-a', 2, 10, { running: 1, target: 2 }),
      // lane-b: 60 eligible, 60 idle → 100%
      ...idleSeries('lane-b', 2, 30, { running: 0, target: 2 }),
      // lane-c: 60 eligible, 60 idle → 100%, more absolute idles? equal; name decides
      ...idleSeries('lane-c', 2, 30, { running: 0, target: 2 }),
    ];
    const cells = laneIdleCells(foldLaneIdleSamples(rows.join('\n'), NOW_MS, LANE_IDLE_WINDOW_HOURS));
    // lane-a's 40/60 is below the 0.5? no — 40/60 = 0.667 ≥ 0.5, it emits too.
    expect(cells.map((c) => c.lane)).toEqual(['lane-b', 'lane-c', 'lane-a']);
  });
});

describe('laneIdleBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'lane-idle-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose metrics/fleet-ledger-idle-samples.jsonl carries the given rows. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'metrics', 'fleet-ledger-idle-samples.jsonl'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for a lane idle across enough allocated samples and days', async () => {
    const rows = idleSeries('grok', 3, 20, { running: 0, target: 2 });
    const dir = await runsDir('runs-idle', rows);
    const items = await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'lane-idle' });
    expect(item!.id).toMatch(/^fleet-lane-idle-[0-9a-f]{16}$/);
    expect(item!.title).toContain('grok');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('grok');
    expect(item!.prompt).toContain('fleet-ledger-idle-samples.jsonl');
    expect(item!.prompt).toContain('phm fleet lane-slots');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits nothing for missing evidence, another repository, or below-bar lanes', async () => {
    expect(await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // Busy lane at full allocation: eligible but never idle.
    const busy = idleSeries('claude', 3, 20, { running: 4, target: 4 });
    const dirBusy = await runsDir('runs-busy', busy);
    expect(await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirBusy, now: NOW })).toEqual([]);

    // Below the eligible-sample bar across enough days.
    const thin = idleSeries('grok', LANE_IDLE_MIN_DAYS, Math.floor(LANE_IDLE_MIN_ELIGIBLE / LANE_IDLE_MIN_DAYS) - 1);
    const dirThin = await runsDir('runs-thin', thin);
    expect(await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirThin, now: NOW })).toEqual([]);
    expect(await laneIdleBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirBusy, now: NOW })).toEqual([]);
    expect(await laneIdleBacklogItems({ repo: '', runsDir: dirBusy, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = idleSeries('grok', 3, 20, { running: 0, target: 2 });
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'metrics', 'fleet-ledger-idle-samples.jsonl'), pad + '\n' + rows.join('\n') + '\n');
    const items = await laneIdleBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...idleSeries('grok', 3, 20, { running: 0, target: 2 }),
      ...idleSeries('devin-flash', 3, 20, { running: 0, target: 1 }),
      ...idleSeries('claude', 3, 20, { running: 4, target: 4 }),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await laneIdleBacklogItems(opts);
    const second = await laneIdleBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await laneIdleBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends lane-idle items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'metrics'), { recursive: true });
      await writeFile(join(runs, 'metrics', 'fleet-ledger-idle-samples.jsonl'),
        idleSeries('grok', 3, 20, { running: 0, target: 2 }).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const idleItems = first.items.filter((i) => i.id.startsWith('fleet-lane-idle-'));
      expect(idleItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(idleItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-lane-idle-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-lane-idle-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
