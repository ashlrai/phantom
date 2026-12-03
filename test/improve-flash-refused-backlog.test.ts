import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldFlashRefusedEvents,
  flashRefusedBacklogItems,
  flashRefusedChurnCells,
  FLASH_REFUSED_JOB_MIN_DAYS,
  FLASH_REFUSED_JOB_MIN_EVENTS,
  FLASH_REFUSED_PER_LAUNCH_MIN,
  FLASH_REFUSED_WINDOW_HOURS,
} from '../src/core/improve/flash-refused-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One DEVIN_FLASH_REFUSED line in the writer's shape (dispatchd.py → runs-root dispatch-events.log). */
function refusedLine(job: string, msAgo: number, reason = 'size-not-sm'): string {
  return `${stamp(msAgo)} DEVIN_FLASH_REFUSED ${job} ${reason}`;
}

/** One LAUNCH line in the writer's shape: job repo lane tier. */
function launchLine(job: string, msAgo: number, lane = 'devin-flash'): string {
  return `${stamp(msAgo)} LAUNCH ${job} phantom ${lane} work`;
}

/**
 * n refusal lines for one job spread across `days` distinct UTC days ending
 * today, so each day's block stays inside its own UTC day. `launches`
 * LAUNCH lines ride along, spread over the same span. `reasons` cycles the
 * refusal reason per line when more than one is given.
 */
function churnSeries(job: string, days: number, perDay: number, launches = 0, reasons: string[] = ['size-not-sm']): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(refusedLine(job, d * DAY + i * 300_000, reasons[i % reasons.length]!));
    }
  }
  for (let i = 0; i < launches; i++) {
    rows.push(launchLine(job, i * DAY + 7_200_000));
  }
  return rows;
}

describe('foldFlashRefusedEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = refusedLine('RQ-A', 3_600_000);
    const b = refusedLine('RQ-B', 7_200_000);
    const expected = foldFlashRefusedEvents([a, b].join('\n'), NOW_MS, FLASH_REFUSED_WINDOW_HOURS);
    const bad = '2026-13-01 12:00:00 DEVIN_FLASH_REFUSED RQ-X size-not-sm';
    const actual = foldFlashRefusedEvents([a, bad, b].join('\n'), NOW_MS, FLASH_REFUSED_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window DEVIN_FLASH_REFUSED and LAUNCH rows whose bodies validate', () => {
    const rows = [
      refusedLine('RQ-CHURN-1', 3_600_000),
      launchLine('RQ-CHURN-1', 7_200_000),
      refusedLine('RQ-CHURN-1', FLASH_REFUSED_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      refusedLine('RQ-CHURN-1', -3_600_000), // future timestamp
      `${stamp(3_600_000)} REMAP RQ-X from=codex-personal to=claude reason=free_capacity`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} DEVIN_FLASH_REFUSED !bad-job size-not-sm`, // bad job shape
      `${stamp(3_600_000)} LAUNCH short phantom devin-flash`, // fewer than 4 fields
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldFlashRefusedEvents(rows, NOW_MS, FLASH_REFUSED_WINDOW_HOURS);
    expect(fold.jobs.size).toBe(1);
    const cell = fold.jobs.get('RQ-CHURN-1')!;
    expect(cell).toMatchObject({ refusals: 1, launches: 1 });
    expect(cell.days.size).toBe(1);
    expect(cell.reasons.get('size-not-sm')).toBe(1);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(3);
  });

  it('tallies multi-token reasons verbatim and launch-only cells never reach the bars', () => {
    const rows = [
      refusedLine('RQ-A', 3_600_000, 'helper-error RuntimeError'),
      refusedLine('RQ-A', 7_200_000, 'model=swe-2-flash-medium cost_tier-not-free'),
      refusedLine('RQ-A', 8_200_000, 'size-not-sm'),
      launchLine('RQ-LAUNCHED', 3_600_000),
      launchLine('RQ-LAUNCHED', 4_600_000),
    ].join('\n');
    const fold = foldFlashRefusedEvents(rows, NOW_MS, FLASH_REFUSED_WINDOW_HOURS);
    const cell = fold.jobs.get('RQ-A')!;
    expect(cell.refusals).toBe(3);
    expect(cell.reasons.get('helper-error RuntimeError')).toBe(1);
    expect(cell.reasons.get('model=swe-2-flash-medium cost_tier-not-free')).toBe(1);
    expect(cell.reasons.get('size-not-sm')).toBe(1);
    expect(fold.jobs.get('RQ-LAUNCHED')).toMatchObject({ refusals: 0, launches: 2 });
    expect(flashRefusedChurnCells(fold)).toEqual([]);
  });

  it('counts a bare refusal line with no reason tail', () => {
    const rows = [
      `${stamp(3_600_000)} DEVIN_FLASH_REFUSED RQ-BARE`,
      refusedLine('RQ-BARE', 7_200_000, 'no-capacity'),
    ].join('\n');
    const fold = foldFlashRefusedEvents(rows, NOW_MS, FLASH_REFUSED_WINDOW_HOURS);
    const cell = fold.jobs.get('RQ-BARE')!;
    expect(cell.refusals).toBe(2);
    expect(cell.reasons.get('')).toBe(1);
    expect(cell.reasons.get('no-capacity')).toBe(1);
  });
});

describe('flashRefusedChurnCells', () => {
  it('emits only at the refusal-count, distinct-day and refusals-per-launch bars', () => {
    // Emits: enough refusals across enough days, no launches.
    const emits = foldFlashRefusedEvents(
      churnSeries('RQ-EMIT', FLASH_REFUSED_JOB_MIN_DAYS, Math.ceil(FLASH_REFUSED_JOB_MIN_EVENTS / FLASH_REFUSED_JOB_MIN_DAYS) + 1).join('\n'),
      NOW_MS, FLASH_REFUSED_WINDOW_HOURS,
    );
    const cells = flashRefusedChurnCells(emits);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.job).toBe('RQ-EMIT');
    expect(cells[0]!.refusals).toBeGreaterThanOrEqual(FLASH_REFUSED_JOB_MIN_EVENTS);
    expect(cells[0]!.days.size).toBeGreaterThanOrEqual(FLASH_REFUSED_JOB_MIN_DAYS);

    // Under the day bar: enough refusals, one UTC day only.
    const oneDay = foldFlashRefusedEvents(
      churnSeries('RQ-ONE-DAY', 1, FLASH_REFUSED_JOB_MIN_EVENTS + 4).join('\n'),
      NOW_MS, FLASH_REFUSED_WINDOW_HOURS,
    );
    expect(flashRefusedChurnCells(oneDay)).toEqual([]);

    // Under the launch-ratio bar: launches keep pace with refusals.
    const launched = foldFlashRefusedEvents(
      churnSeries('RQ-LAUNCHED-CHURN', FLASH_REFUSED_JOB_MIN_DAYS, 12, Math.ceil((FLASH_REFUSED_JOB_MIN_EVENTS + 1) / FLASH_REFUSED_PER_LAUNCH_MIN) + 1).join('\n'),
      NOW_MS, FLASH_REFUSED_WINDOW_HOURS,
    );
    // 24 refusals vs 4 launches → 24 < 8*4 = 32, no emit.
    expect(flashRefusedChurnCells(launched)).toEqual([]);

    // Same refusals with few launches still emits: churn dominates.
    const sparse = foldFlashRefusedEvents(
      churnSeries('RQ-SPARSE', FLASH_REFUSED_JOB_MIN_DAYS, 12, 2).join('\n'),
      NOW_MS, FLASH_REFUSED_WINDOW_HOURS,
    );
    const sparseCells = flashRefusedChurnCells(sparse);
    expect(sparseCells).toHaveLength(1);
    expect(sparseCells[0]!.launches).toBe(2);
  });

  it('orders cells by refusal count descending, then job id', () => {
    const rows = [
      ...churnSeries('RQ-SMALL', 2, 12),
      ...churnSeries('RQ-BIG', 2, 20),
      ...churnSeries('RQ-MID', 2, 15),
    ];
    const cells = flashRefusedChurnCells(foldFlashRefusedEvents(rows.join('\n'), NOW_MS, FLASH_REFUSED_WINDOW_HOURS));
    expect(cells.map((c) => c.job)).toEqual(['RQ-BIG', 'RQ-MID', 'RQ-SMALL']);
  });
});

describe('flashRefusedBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'flash-refused-backlog-'));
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

  it('emits an item for a job churning flash refusals with no recorded launch', async () => {
    const rows = churnSeries('RQ-STARVED', 3, 9);
    const dir = await runsDir('runs-starved', rows);
    const items = await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-flash-refused' });
    expect(item!.id).toMatch(/^fleet-flash-refused-[0-9a-f]{16}$/);
    expect(item!.title).toContain('RQ-STARVED');
    expect(item!.title).toContain('no recorded launch');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('RQ-STARVED');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('never converted to a recorded launch');
    expect(item!.prompt).toContain('size-not-sm');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('names the recorded launches when the job still converts occasionally', async () => {
    const rows = churnSeries('RQ-SPARSE-LAUNCH', 3, 9, 2);
    const dir = await runsDir('runs-sparse', rows);
    const items = await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('against 2 recorded launch(es)');
    expect(items[0]!.prompt).toContain('2 LAUNCH line(s)');
  });

  it('surfaces the dominant refusal reasons in the prompt', async () => {
    const rows = churnSeries('RQ-MIXED', 3, 9, 0, ['size-not-sm', 'no-capacity']);
    const dir = await runsDir('runs-mixed', rows);
    const items = await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('size-not-sm');
    expect(items[0]!.prompt).toContain('no-capacity');
  });

  it('emits nothing for missing evidence, another repository, or below-bar churn', async () => {
    expect(await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of refusals is ordinary gate spillover, not churn.
    const quiet = [refusedLine('RQ-QUIET', 3_600_000), refusedLine('RQ-QUIET', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Churn below the distinct-day bar.
    const oneDay = churnSeries('RQ-ONE-DAY', 1, FLASH_REFUSED_JOB_MIN_EVENTS + 4);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await flashRefusedBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await flashRefusedBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = churnSeries('RQ-STARVED', 3, 9);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await flashRefusedBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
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
    const first = await flashRefusedBacklogItems(opts);
    const second = await flashRefusedBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await flashRefusedBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends flash-refused items through discovery and dedupes on refresh', async () => {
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
      const refusedItems = first.items.filter((i) => i.id.startsWith('fleet-flash-refused-'));
      expect(refusedItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(refusedItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-flash-refused-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-flash-refused-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
