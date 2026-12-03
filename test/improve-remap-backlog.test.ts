import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldRemapEvents,
  remapBacklogItems,
  remapChurnCells,
  REMAP_JOB_MIN_DAYS,
  REMAP_JOB_MIN_EVENTS,
  REMAP_PER_LAUNCH_MIN,
  REMAP_WINDOW_HOURS,
} from '../src/core/improve/remap-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One REMAP line in the writer's shape (dispatchd.py → runs-root dispatch-events.log). */
function remapLine(job: string, msAgo: number, from = 'codex-personal', to = 'claude', refused = false, reason = 'free_capacity'): string {
  return `${stamp(msAgo)} REMAP ${job} from=${from} to=${to} reason=${reason}${refused ? ' (refused)' : ''}`;
}

/** One LAUNCH line in the writer's shape: job repo lane tier. */
function launchLine(job: string, msAgo: number, lane = 'claude'): string {
  return `${stamp(msAgo)} LAUNCH ${job} phantom ${lane} work`;
}

/**
 * n remap lines for one job spread across `days` distinct UTC days ending
 * today, so each day's block stays inside its own UTC day. `launches`
 * LAUNCH lines ride along, spread over the same span.
 */
function churnSeries(job: string, days: number, perDay: number, launches = 0, refusedEvery = 0): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      const refused = refusedEvery > 0 && i % refusedEvery === 0;
      rows.push(remapLine(job, d * DAY + i * 300_000, 'codex-personal', 'claude', refused, refused ? 'held' : 'free_capacity'));
    }
  }
  for (let i = 0; i < launches; i++) {
    rows.push(launchLine(job, i * DAY + 7_200_000));
  }
  return rows;
}

describe('foldRemapEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = remapLine('RQ-A', 3_600_000);
    const b = remapLine('RQ-B', 7_200_000);
    const expected = foldRemapEvents([a, b].join('\n'), NOW_MS, REMAP_WINDOW_HOURS);
    const bad = '2026-13-01 12:00:00 REMAP RQ-X from=codex-personal to=claude reason=free_capacity';
    const actual = foldRemapEvents([a, bad, b].join('\n'), NOW_MS, REMAP_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window REMAP and LAUNCH rows whose bodies validate', () => {
    const rows = [
      remapLine('RQ-CHURN-1', 3_600_000),
      launchLine('RQ-CHURN-1', 7_200_000),
      remapLine('RQ-CHURN-1', REMAP_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      remapLine('RQ-CHURN-1', -3_600_000), // future timestamp
      `${stamp(3_600_000)} ROUTE RQ-X codex-cmp -> claude (tier mid)`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} REMAP bad-job from=codex-personal reason=free_capacity`, // missing to=
      `${stamp(3_600_000)} REMAP RQ-BAD from=bad lane! to=claude reason=free_capacity`, // bad lane shape
      `${stamp(3_600_000)} LAUNCH short phantom claude`, // fewer than 4 fields
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldRemapEvents(rows, NOW_MS, REMAP_WINDOW_HOURS);
    expect(fold.jobs.size).toBe(1);
    const cell = fold.jobs.get('RQ-CHURN-1')!;
    expect(cell).toMatchObject({ remaps: 1, refused: 0, launches: 1 });
    expect(cell.days.size).toBe(1);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('counts refused remaps and every from→to pair separately', () => {
    const rows = [
      remapLine('RQ-A', 3_600_000, 'codex-personal', 'claude', true, 'held'),
      remapLine('RQ-A', 7_200_000, 'codex-personal', 'zai'),
      remapLine('RQ-A', 8_200_000, 'codex-personal', 'claude'),
    ].join('\n');
    const fold = foldRemapEvents(rows, NOW_MS, REMAP_WINDOW_HOURS);
    const cell = fold.jobs.get('RQ-A')!;
    expect(cell.remaps).toBe(3);
    expect(cell.refused).toBe(1);
    expect(cell.pairs.get('codex-personal>claude')).toBe(2);
    expect(cell.pairs.get('codex-personal>zai')).toBe(1);
  });

  it('creates launch-only cells that can never reach the churn bars', () => {
    const fold = foldRemapEvents(
      [launchLine('RQ-LAUNCHED', 3_600_000), launchLine('RQ-LAUNCHED', 4_600_000)].join('\n'),
      NOW_MS, REMAP_WINDOW_HOURS,
    );
    expect(fold.jobs.get('RQ-LAUNCHED')).toMatchObject({ remaps: 0, launches: 2 });
    expect(remapChurnCells(fold)).toEqual([]);
  });
});

describe('remapChurnCells', () => {
  it('emits only at the remap-count, distinct-day and remaps-per-launch bars', () => {
    // Emits: enough remaps across enough days, no launches.
    const emits = foldRemapEvents(
      churnSeries('RQ-EMIT', REMAP_JOB_MIN_DAYS, Math.ceil(REMAP_JOB_MIN_EVENTS / REMAP_JOB_MIN_DAYS) + 1).join('\n'),
      NOW_MS, REMAP_WINDOW_HOURS,
    );
    const cells = remapChurnCells(emits);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.job).toBe('RQ-EMIT');
    expect(cells[0]!.remaps).toBeGreaterThanOrEqual(REMAP_JOB_MIN_EVENTS);
    expect(cells[0]!.days.size).toBeGreaterThanOrEqual(REMAP_JOB_MIN_DAYS);

    // Under the day bar: enough remaps, one UTC day only.
    const oneDay = foldRemapEvents(
      churnSeries('RQ-ONE-DAY', 1, REMAP_JOB_MIN_EVENTS + 4).join('\n'),
      NOW_MS, REMAP_WINDOW_HOURS,
    );
    expect(remapChurnCells(oneDay)).toEqual([]);

    // Under the launch-ratio bar: launches keep pace with remaps.
    const launched = foldRemapEvents(
      churnSeries('RQ-LAUNCHED-CHURN', REMAP_JOB_MIN_DAYS, 12, Math.ceil((REMAP_JOB_MIN_EVENTS + 1) / REMAP_PER_LAUNCH_MIN) + 1).join('\n'),
      NOW_MS, REMAP_WINDOW_HOURS,
    );
    // 24 remaps vs 4 launches → 24 < 8*4 = 32, no emit.
    expect(remapChurnCells(launched)).toEqual([]);

    // Same remaps with few launches still emits: churn dominates.
    const sparse = foldRemapEvents(
      churnSeries('RQ-SPARSE', REMAP_JOB_MIN_DAYS, 12, 2).join('\n'),
      NOW_MS, REMAP_WINDOW_HOURS,
    );
    const sparseCells = remapChurnCells(sparse);
    expect(sparseCells).toHaveLength(1);
    expect(sparseCells[0]!.launches).toBe(2);
  });

  it('orders cells by remap count descending, then job id', () => {
    const rows = [
      ...churnSeries('RQ-SMALL', 2, 12),
      ...churnSeries('RQ-BIG', 2, 20),
      ...churnSeries('RQ-MID', 2, 15),
    ];
    const cells = remapChurnCells(foldRemapEvents(rows.join('\n'), NOW_MS, REMAP_WINDOW_HOURS));
    expect(cells.map((c) => c.job)).toEqual(['RQ-BIG', 'RQ-MID', 'RQ-SMALL']);
  });
});

describe('remapBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'remap-backlog-'));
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

  it('emits an item for a job churning remaps with no recorded launch', async () => {
    const rows = churnSeries('RQ-STARVED', 3, 9);
    const dir = await runsDir('runs-starved', rows);
    const items = await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-remap' });
    expect(item!.id).toMatch(/^fleet-remap-churn-[0-9a-f]{16}$/);
    expect(item!.title).toContain('RQ-STARVED');
    expect(item!.title).toContain('no recorded launch');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('RQ-STARVED');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('never converted to a recorded launch');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('names the recorded launches when the job still converts occasionally', async () => {
    const rows = churnSeries('RQ-SPARSE-LAUNCH', 3, 9, 2);
    const dir = await runsDir('runs-sparse', rows);
    const items = await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('against 2 recorded launch(es)');
    expect(items[0]!.prompt).toContain('2 LAUNCH line(s)');
  });

  it('surfaces refused remaps and dominant spillover pairs in the prompt', async () => {
    const rows = churnSeries('RQ-REFUSED', 3, 9, 0, 3);
    const dir = await runsDir('runs-refused', rows);
    const items = await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('refused remap');
    expect(items[0]!.prompt).toContain('codex-personal>claude');
  });

  it('emits nothing for missing evidence, another repository, or below-bar churn', async () => {
    expect(await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of spillover remaps is ordinary routing, not churn.
    const quiet = [remapLine('RQ-QUIET', 3_600_000), remapLine('RQ-QUIET', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Churn below the distinct-day bar.
    const oneDay = churnSeries('RQ-ONE-DAY', 1, REMAP_JOB_MIN_EVENTS + 4);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await remapBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await remapBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = churnSeries('RQ-STARVED', 3, 9);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await remapBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...churnSeries('RQ-STARVED', 3, 9),
      ...churnSeries('RQ-CHURN-Y', 3, 12, 1),
      ...churnSeries('RQ-QUIET', 1, 3),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await remapBacklogItems(opts);
    const second = await remapBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await remapBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends remap items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), churnSeries('RQ-STARVED', 3, 9).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const remapItems = first.items.filter((i) => i.id.startsWith('fleet-remap-churn-'));
      expect(remapItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(remapItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-remap-churn-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-remap-churn-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
