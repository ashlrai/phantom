import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldReadySkipEvents,
  READY_SKIP_MIN_DAYS,
  READY_SKIP_MIN_ROWS,
  READY_SKIP_TAIL_BYTES,
  READY_SKIP_WINDOW_HOURS,
  readySkipBacklogItems,
  readySkipCells,
} from '../src/core/improve/ready-skip-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One ready-queue skip verdict line in the writer's shape (dispatchd.py candidate loop → runs-root dispatch-events.log). */
function skipLine(body: string, msAgo: number): string {
  return `${stamp(msAgo)} ${body}`;
}

const RETIRED_CHECK = (job: string, why = 'router-queue.md unreadable', msAgo = 3_600_000) =>
  skipLine(`SKIP_RETIRED_CHECK ${job} held (${why})`, msAgo);
const RETIRED = (job: string, why: string, msAgo: number) =>
  skipLine(`SKIP_RETIRED ${job} dropped from ready.tsv (${why})`, msAgo);
const DONE_PR = (job: string, msAgo: number) => skipLine(`SKIP_DONE ${job} already has a PR`, msAgo);
const DONE_EMPTY = (job: string, msAgo: number) => skipLine(`SKIP_DONE ${job} already finished empty`, msAgo);
const BATCHED = (job: string, owner: string, msAgo: number) => skipLine(`SKIP_BATCHED ${job} owned by ${owner}`, msAgo);

/**
 * n rows for distinct jobs spread across `days` distinct UTC days
 * ending today — the recurring shape a sustained condition produces.
 */
function series(rows: (i: number, msAgo: number) => string, count: number, days: number): string[] {
  const out: string[] = [];
  const perDay = Math.max(1, Math.ceil(count / days));
  let n = 0;
  for (let d = 0; d < days && n < count; d++) {
    for (let i = 0; i < perDay && n < count; i++, n++) {
      out.push(rows(n, d * DAY + i * 600_000));
    }
  }
  return out;
}

describe('foldReadySkipEvents', () => {
  it('keeps only in-window SKIP_* rows whose bodies parse under the pinned grammars', () => {
    const rows = [
      RETIRED_CHECK('RQ-A-1'),
      RETIRED('RQ-A-2', 'listed in queue/RETIRED', 7_200_000),
      RETIRED('RQ-A-3', 'RETIRED in router-queue.md', 9_000_000),
      DONE_PR('RQ-A-4', 3_600_000),
      DONE_EMPTY('RQ-DRAIN-ashlrai-phantom-7-deadbeef', 4_000_000),
      BATCHED('RQ-A-5', 'RQ-BATCH-2026-12-01-x', 5_000_000),
      RETIRED_CHECK('RQ-A-1', 'router-queue.md unreadable', READY_SKIP_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      RETIRED_CHECK('RQ-A-1', 'router-queue.md unreadable', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} SKIPPED_EMPTY RQ-A-9 upkeep_empty_same_base`, // the ledger twin's journal line is another feed's kind prefix — not SKIP_*
      `${stamp(3_600_000)} SKIP_DONE RQ-A-1 merged already`, // done grammar miss — drift
      `${stamp(3_600_000)} SKIP_RETIRED RQ-A-1 dropped`, // retired grammar miss — drift
      `${stamp(3_600_000)} SKIP_BATCHED RQ-A-1 owned by `, // empty owner — drift
      `${stamp(3_600_000)} SKIP_DONE bad!job already has a PR`, // job fails JID shape — malformed
      `${stamp(3_600_000)} SKIP_DONE`, // bare verb — malformed
      `${stamp(3_600_000)} SKIP_DONE `, // verb with an empty body — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldReadySkipEvents(rows, NOW_MS, READY_SKIP_WINDOW_HOURS);
    const check = fold.cells.find((c) => c.cellKey === 'retired-check');
    expect(check).toMatchObject({ detail: 'retired-check', jobs: 1, rows: 1 });
    expect(check!.details).toEqual([{ value: 'router-queue.md unreadable', count: 1 }]);
    const retired = fold.cells.find((c) => c.cellKey === 'retired');
    expect(retired).toMatchObject({ detail: 'retired', jobs: 2, rows: 2 });
    expect(retired!.details.map((d) => d.value).sort()).toEqual(['RETIRED in router-queue.md', 'listed in queue/RETIRED']);
    const done = fold.cells.find((c) => c.cellKey === 'done');
    expect(done).toMatchObject({ detail: 'done', jobs: 2, rows: 2 });
    expect(done!.details.map((d) => d.value).sort()).toEqual(['already finished empty', 'already has a PR']);
    const batched = fold.cells.find((c) => c.cellKey === 'batched');
    expect(batched).toMatchObject({ detail: 'batched', jobs: 1, rows: 1 });
    expect(batched!.details).toEqual([{ value: 'RQ-BATCH-2026-12-01-x', count: 1 }]);
    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ detail: 'unrecognized', rows: 3 });
    expect(drift!.samples).toContain('RQ-A-1 merged already');
    expect(drift!.samples).toContain('RQ-A-1 dropped');
    expect(drift!.samples).toContain('RQ-A-1 owned by');
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tracks distinct jobs, repeat jobs and first/last seen bounds per cell', () => {
    const rows = [
      DONE_PR('RQ-A-1', 9_000_000),
      DONE_PR('RQ-A-1', 8_000_000), // same job re-minted and re-dropped: rows 2, jobs 1
      DONE_PR('RQ-B-2', DAY + 100_000),
      DONE_PR('RQ-C-3._x', 2 * DAY + 200_000),
      DONE_PR('RQ-C-3._x', 2 * DAY + 300_000), // second row for RQ-C-3._x
    ].join('\n');
    const fold = foldReadySkipEvents(rows, NOW_MS, READY_SKIP_WINDOW_HOURS);
    const done = fold.cells.find((c) => c.cellKey === 'done')!;
    expect(done).toMatchObject({ rows: 5, jobs: 3, days: 3, repeatJobs: 2 });
    expect(done.examples.length).toBeLessThanOrEqual(3);
    // Most-recorded jobs lead the examples.
    expect(done.examples[0]).toBe('RQ-A-1');
    expect(done.firstSeen).not.toBeNull();
    expect(done.lastSeen).not.toBeNull();
    expect(done.firstSeen! < done.lastSeen!).toBe(true);
  });

  it('bounds drift samples and ignores rows outside the window', () => {
    const rows = [
      `${stamp(9_000_000)} SKIP_DONE a drifted shape nobody shipped`,
      `${stamp(3_600_000)} SKIP_RETIRED another drifted shape`,
      `${stamp(3_700_000)} SKIP_DONE a drifted shape nobody shipped`,
      `${stamp(READY_SKIP_WINDOW_HOURS * 3_600_000 + 60_000)} SKIP_DONE RQ-OLD already has a PR`, // outside window
    ].join('\n');
    const fold = foldReadySkipEvents(rows, NOW_MS, READY_SKIP_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.rows).toBe(3);
    expect(drift.samples).toEqual(['a drifted shape nobody shipped', 'another drifted shape']);
    expect(fold.cells.find((c) => c.cellKey === 'done')).toBeUndefined();
  });
});

describe('readySkipCells', () => {
  it('emits every cell at the recorded-row bar across distinct UTC days', () => {
    const rows = [
      // 3 retired-check rows across 2 days — the per-tick hold re-fires per candidate.
      ...series((i, ago) => RETIRED_CHECK(`RQ-H-${i}`, 'router-queue.md unreadable', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
      // 3 done rows across 2 days, one job churning.
      ...series((i, ago) => DONE_PR(i % 2 === 0 ? 'RQ-D-1' : `RQ-D-${i}`, ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
      // 3 drift rows across 2 days.
      ...series((_i, ago) => skipLine('SKIP_DONE some drifted verdict', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
    ];
    const cells = readySkipCells(foldReadySkipEvents(rows.join('\n'), NOW_MS, READY_SKIP_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['done', 'fleet:unrecognized', 'retired-check']);
  });

  it('does not emit below the row or day bars', () => {
    // Under the row bar.
    const few = [DONE_PR('RQ-A-1', 3_600_000), DONE_PR('RQ-A-2', DAY + 100_000)];
    expect(readySkipCells(foldReadySkipEvents(few.join('\n'), NOW_MS, READY_SKIP_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough rows, one UTC day only.
    const oneDay = [
      DONE_PR('RQ-A-1', 3_600_000),
      DONE_PR('RQ-A-2', 3_700_000),
      DONE_PR('RQ-A-3', 3_800_000),
      DONE_PR('RQ-A-4', 3_900_000),
    ];
    expect(readySkipCells(foldReadySkipEvents(oneDay.join('\n'), NOW_MS, READY_SKIP_WINDOW_HOURS))).toEqual([]);
  });
});

describe('readySkipBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'ready-skip-backlog-'));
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

  it('emits an item for retired-check holds recurring across days', async () => {
    const rows = series((i, ago) => RETIRED_CHECK(`RQ-H-${i}`, 'router-queue.md unreadable', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS);
    const dir = await runsDir('runs-check', rows);
    const items = await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'ready-skip' });
    expect(item!.id).toMatch(/^fleet-ready-skip-[0-9a-f]{16}$/);
    expect(item!.title).toContain('unreadable');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('SKIP_RETIRED_CHECK');
    expect(item!.prompt).toContain('router-queue.md');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for done drops recurring across days and names the recorded suffixes', async () => {
    const rows = [
      ...series((i, ago) => DONE_PR(`RQ-D-${i}`, ago), 2, READY_SKIP_MIN_DAYS),
      DONE_EMPTY('RQ-DRAIN-ashlrai-phantom-7-deadbeef', DAY + 300_000),
    ];
    const dir = await runsDir('runs-done', rows);
    const items = await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('Finished jobs');
    expect(items[0]!.prompt).toContain('already has a PR');
    expect(items[0]!.prompt).toContain('already finished empty');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits an item for unrecognized skip drift', async () => {
    const rows = series((_i, ago) => skipLine('SKIP_DONE some drifted verdict', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS);
    const dir = await runsDir('runs-drift', rows);
    const items = await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('some drifted verdict');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is an ordinary bad patch, not a pattern.
    const quiet = [DONE_PR('RQ-A-1', 3_600_000), RETIRED_CHECK('RQ-A-2', 'router-queue.md unreadable', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Verdicts below the distinct-day bar.
    const oneDay = [DONE_PR('RQ-A-1', 3_600_000), DONE_PR('RQ-A-2', 3_700_000), DONE_PR('RQ-A-3', 3_800_000)];
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await readySkipBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await readySkipBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series((i, ago) => DONE_PR(`RQ-D-${i}`, ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(READY_SKIP_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await readySkipBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series((i, ago) => DONE_PR(`RQ-D-${i}`, ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
      ...series((i, ago) => RETIRED_CHECK(`RQ-H-${i}`, 'router-queue.md unreadable', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
      ...series((_i, ago) => skipLine('SKIP_DONE some drifted verdict', ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await readySkipBacklogItems(opts);
    const second = await readySkipBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await readySkipBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends ready-skip items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), series((i, ago) => DONE_PR(`RQ-D-${i}`, ago), READY_SKIP_MIN_ROWS, READY_SKIP_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-ready-skip-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-ready-skip-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-ready-skip-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
