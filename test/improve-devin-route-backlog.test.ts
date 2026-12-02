import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  devinRouteBacklogItems,
  devinRouteCells,
  DEVIN_ROUTE_MIN_DAYS,
  DEVIN_ROUTE_MIN_JOBS,
  DEVIN_ROUTE_TAIL_BYTES,
  DEVIN_ROUTE_WINDOW_HOURS,
  foldDevinRouteEvents,
} from '../src/core/improve/devin-route-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-02T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One DEVIN_ROUTE line in the writer's shape (dispatchd.py claim loop → runs-root dispatch-events.log). */
function routeLine(job: string, why: string, lane: string, msAgo: number): string {
  return `${stamp(msAgo)} DEVIN_ROUTE ${job} ${why} -> ${lane}`;
}

/**
 * n DEVIN_ROUTE rows for distinct jobs of one refusal reason spread
 * across `days` distinct UTC days ending today.
 */
function routeSeries(why: string, days: number, jobsPerDay: number, lane = 'claude', prefix = 'RQ-D'): string[] {
  const rows: string[] = [];
  let n = 0;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      n += 1;
      rows.push(routeLine(`${prefix}${d}-${i}`, why, lane, d * DAY + i * 600_000 + n * 1000));
    }
  }
  return rows;
}

describe('foldDevinRouteEvents', () => {
  it('keeps only in-window DEVIN_ROUTE rows whose bodies validate', () => {
    const rows = [
      routeLine('RQ-A', 'repo-not-eligible', 'claude', 3_600_000),
      routeLine('RQ-B', 'size-not-sm', 'codex-personal', 7_200_000),
      routeLine('RQ-C', 'repo-not-eligible', 'claude', DEVIN_ROUTE_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      routeLine('RQ-D', 'repo-not-eligible', 'claude', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} FLEET_REBALANCE RQ-E claude->codex (shared market: placement_moved)`, // sibling verb: ignored
      `${stamp(3_600_000)} DEVIN_ROUTE`, // verb with no body — malformed
      `${stamp(3_600_000)} DEVIN_ROUTE bad!job repo-not-eligible -> claude`, // job fails JID shape — malformed
      `${stamp(3_600_000)} DEVIN_ROUTE RQ-F repo-not-eligible -> bad!lane`, // lane fails shape — malformed
      `${stamp(3_600_000)} DEVIN_ROUTE RQ-G brand-new-reason -> claude`, // unknown why: unrecognized, not typed
      `${stamp(3_600_000)} DEVIN_ROUTE RQ-H repo-not-eligible`, // body outside the grammar — unrecognized
      `${stamp(3_600_000)} DEVIN_ROUTEX RQ-I repo-not-eligible -> claude`, // different kind prefix — ignored
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldDevinRouteEvents(rows, NOW_MS, DEVIN_ROUTE_WINDOW_HOURS);
    const repoCell = fold.cells.find((c) => c.cellKey === 'why:repo-not-eligible');
    expect(repoCell).toMatchObject({ jobs: 1, rows: 1, kind: 'repo-not-eligible' });
    const sizeCell = fold.cells.find((c) => c.cellKey === 'why:size-not-sm');
    expect(sizeCell).toMatchObject({ jobs: 1, rows: 1, kind: 'size-not-sm' });
    const drift = fold.cells.find((c) => c.cellKey === 'unrecognized');
    expect(drift).toMatchObject({ rows: 2 });
    expect(drift!.jobs).toBe(1); // only the shaped row carried a parseable job id
    expect(drift!.samples).toContain('RQ-G brand-new-reason -> claude');
    expect(drift!.samples).toContain('RQ-H repo-not-eligible');
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tallies landing lanes and keeps bounded job examples per refusal cell', () => {
    const rows = [
      routeLine('RQ-A', 'size-not-sm', 'claude', 3_600_000),
      routeLine('RQ-B', 'size-not-sm', 'claude', 7_200_000),
      routeLine('RQ-C', 'size-not-sm', 'codex-personal', 5_000_000),
      routeLine('RQ-D', 'repo-not-eligible', 'omlx', 4_000_000),
      routeLine('RQ-E', 'repo-not-eligible', 'claude', 9_000_000),
      routeLine('RQ-F', 'repo-not-eligible', 'claude', 8_000_000),
      routeLine('RQ-G', 'repo-not-eligible', 'claude', 7_000_000),
      routeLine('RQ-H', 'repo-not-eligible', 'claude', 6_000_000),
    ].join('\n');
    const fold = foldDevinRouteEvents(rows, NOW_MS, DEVIN_ROUTE_WINDOW_HOURS);
    const size = fold.cells.find((c) => c.cellKey === 'why:size-not-sm')!;
    expect(size.lanes).toEqual([{ text: 'claude', count: 2 }, { text: 'codex-personal', count: 1 }]);
    const repo = fold.cells.find((c) => c.cellKey === 'why:repo-not-eligible')!;
    expect(repo.lanes).toEqual([{ text: 'claude', count: 4 }, { text: 'omlx', count: 1 }]);
    expect(repo.examples).toHaveLength(3); // bounded at MAX_EXAMPLE_JOBS
  });

  it('does not let one job\'s repeated claims look like a fleet pattern', () => {
    // One job re-claimed after requeues emits the same refusal every
    // attempt: many rows, one distinct job — below the recurring bar.
    const rows: string[] = [];
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 10; i++) {
        rows.push(routeLine('RQ-STUCK', 'size-not-sm', 'claude', d * DAY + i * 60_000));
      }
    }
    const fold = foldDevinRouteEvents(rows.join('\n'), NOW_MS, DEVIN_ROUTE_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'why:size-not-sm')!;
    expect(cell.rows).toBe(30);
    expect(cell.jobs).toBe(1);
    expect(devinRouteCells(fold)).toEqual([]);
  });
});

describe('devinRouteCells', () => {
  it('emits typed cells on the recurring bars: enough distinct jobs across enough distinct UTC days', () => {
    const rows = [
      ...routeSeries('repo-not-eligible', DEVIN_ROUTE_MIN_DAYS, Math.ceil(DEVIN_ROUTE_MIN_JOBS / DEVIN_ROUTE_MIN_DAYS)),
      ...routeSeries('size-not-sm', DEVIN_ROUTE_MIN_DAYS, Math.ceil(DEVIN_ROUTE_MIN_JOBS / DEVIN_ROUTE_MIN_DAYS), 'codex-personal', 'RQ-S'),
    ];
    const cells = devinRouteCells(foldDevinRouteEvents(rows.join('\n'), NOW_MS, DEVIN_ROUTE_WINDOW_HOURS));
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['why:repo-not-eligible', 'why:size-not-sm']);
  });

  it('emits the drift cell on rows across the day bar and typed cells only on distinct jobs', () => {
    // Drift rows need no job attribution: shape-less bodies still count.
    const driftRows = [
      `${stamp(3_600_000)} DEVIN_ROUTE malformed body here`,
      `${stamp(DAY + 3_600_000)} DEVIN_ROUTE another drifted shape -> x`,
      `${stamp(2 * DAY + 3_600_000)} DEVIN_ROUTE ${'x'.repeat(200)}`,
    ];
    const driftCells = devinRouteCells(foldDevinRouteEvents(driftRows.join('\n'), NOW_MS, DEVIN_ROUTE_WINDOW_HOURS));
    expect(driftCells).toHaveLength(1);
    expect(driftCells[0]).toMatchObject({ cellKey: 'unrecognized', rows: 3, jobs: 0 });

    // Under the job bar: two distinct jobs is an ordinary bad day.
    const few = routeSeries('repo-not-eligible', 2, 1);
    expect(devinRouteCells(foldDevinRouteEvents(few.join('\n'), NOW_MS, DEVIN_ROUTE_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough distinct jobs, one UTC day only.
    const oneDay = routeSeries('size-not-sm', 1, DEVIN_ROUTE_MIN_JOBS + 2);
    expect(devinRouteCells(foldDevinRouteEvents(oneDay.join('\n'), NOW_MS, DEVIN_ROUTE_WINDOW_HOURS))).toEqual([]);
  });
});

describe('devinRouteBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'devin-route-backlog-'));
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

  it('emits an item for repo-not-eligible refusals recurring across days', async () => {
    const rows = routeSeries('repo-not-eligible', DEVIN_ROUTE_MIN_DAYS, 2);
    const dir = await runsDir('runs-repo', rows);
    const items = await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'devin-route' });
    expect(item!.id).toMatch(/^fleet-devin-route-[0-9a-f]{16}$/);
    expect(item!.title).toContain('repo-not-eligible');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('DEVIN_ROUTE');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('preferred_lane');
    expect(item!.prompt).toContain('eligible_repos');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for size-not-sm refusals and names the missing-hint contract', async () => {
    const rows = routeSeries('size-not-sm', DEVIN_ROUTE_MIN_DAYS, 2, 'omlx', 'RQ-Z');
    const dir = await runsDir('runs-size', rows);
    const items = await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('size-not-sm');
    expect(items[0]!.prompt).toContain('size<=N');
    expect(items[0]!.prompt).toContain('sm_max_lines');
    expect(validBacklogItem(items[0])).not.toBeNull();
  });

  it('emits an item for unrecognized drift and quotes the recorded bodies', async () => {
    const rows = [
      `${stamp(3_600_000)} DEVIN_ROUTE RQ-U1 quota-skip -> claude`,
      `${stamp(DAY + 3_600_000)} DEVIN_ROUTE RQ-U2 quota-skip -> codex-personal`,
      `${stamp(2 * DAY + 3_600_000)} DEVIN_ROUTE completely drifted body`,
    ];
    const dir = await runsDir('runs-drift', rows);
    const items = await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('quota-skip -> claude');
    expect(validBacklogItem(items[0])).not.toBeNull();
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of refusals is an ordinary bad day, not a pattern.
    const quiet = [routeLine('RQ-A', 'repo-not-eligible', 'claude', 3_600_000), routeLine('RQ-B', 'size-not-sm', 'claude', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Refusals below the distinct-day bar.
    const oneDay = routeSeries('repo-not-eligible', 1, DEVIN_ROUTE_MIN_JOBS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await devinRouteBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await devinRouteBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = routeSeries('repo-not-eligible', DEVIN_ROUTE_MIN_DAYS, 2);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(DEVIN_ROUTE_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await devinRouteBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...routeSeries('repo-not-eligible', 2, 2),
      ...routeSeries('size-not-sm', 2, 2, 'omlx', 'RQ-S'),
      ...routeSeries('brand-new-reason', 2, 2, 'claude', 'RQ-U'),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await devinRouteBacklogItems(opts);
    const second = await devinRouteBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await devinRouteBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends devin-route items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), routeSeries('repo-not-eligible', DEVIN_ROUTE_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-devin-route-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-devin-route-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-devin-route-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
