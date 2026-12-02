import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldLaunchVerdictEvents,
  launchVerdictBacklogItems,
  launchVerdictCells,
  LAUNCH_VERDICT_MIN_DAYS,
  LAUNCH_VERDICT_MIN_JOBS,
  LAUNCH_VERDICT_TAIL_BYTES,
  LAUNCH_VERDICT_WINDOW_HOURS,
} from '../src/core/improve/launch-verdict-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One defer line in the writer's shape (dispatchd.py launch outcome scan → runs-root dispatch-events.log). */
function deferLine(job: string, token: string, msAgo: number): string {
  return `${stamp(msAgo)} LAUNCH_DEFERRED ${job} ${token} (requeued)`;
}

/** One skip line in the writer's shape. */
function skipLine(job: string, reason: string, msAgo: number): string {
  return `${stamp(msAgo)} LAUNCH_SKIPPED ${job} ${reason} (not a failure, not requeued; see ${job}.launch)`;
}

/**
 * Defer rows for distinct jobs on one token spread across `days`
 * distinct UTC days ending today.
 */
function deferSeries(token: string, days: number, jobsPerDay: number, prefix = 'RQ-D'): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      rows.push(deferLine(`${prefix}${d}-${i}`, token, d * DAY + i * 600_000));
    }
  }
  return rows;
}

/**
 * n skip rows for distinct jobs of one reason spread across `days`
 * distinct UTC days.
 */
function skipSeries(reason: string, days: number, jobsPerDay: number, prefix = 'RQ-S'): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      rows.push(skipLine(`${prefix}${d}-${i}`, reason, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldLaunchVerdictEvents', () => {
  it('keeps only in-window family rows whose bodies validate', () => {
    const rows = [
      deferLine('RQ-A', 'HELD', 3_600_000),
      skipLine('RQ-B', 'BRANCH_IN_WORKTREE', 7_200_000),
      deferLine('RQ-C', 'PAUSED', LAUNCH_VERDICT_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      deferLine('RQ-D', 'PAUSED', -3_600_000), // future timestamp
      `${stamp(3_600_000)} LAUNCH_FAILED RQ-E (see RQ-E.launch)`, // sibling verdict family: ignored
      `${stamp(3_600_000)} LAUNCH_RETRY RQ-F reason=flake attempt=1/3 (requeued, retry in 120s)`, // classified retry: ignored
      `${stamp(3_600_000)} LAUNCH_DEFERRED`, // prefix with no body — malformed
      `${stamp(3_600_000)} LAUNCH_DEFERRED bad!job HELD (requeued)`, // job fails JID shape — malformed
      `${stamp(3_600_000)} LAUNCH_SKIPPED RQ-G WRONG_REASON (requeued)`, // wrong parenthetical — unrecognized
      `${stamp(3_600_000)} LAUNCH_DEFERREDX RQ-H HELD (requeued)`, // different prefix — ignored
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldLaunchVerdictEvents(rows, NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    const held = fold.cells.find((c) => c.cellKey === 'defer:HELD');
    expect(held).toMatchObject({ family: 'defer', detail: 'HELD', recognized: true, jobs: 1, rows: 1 });
    const skip = fold.cells.find((c) => c.cellKey === 'skip:BRANCH_IN_WORKTREE');
    expect(skip).toMatchObject({ family: 'skip', detail: 'BRANCH_IN_WORKTREE', recognized: true, jobs: 1, rows: 1 });
    const unrec = fold.cells.find((c) => c.cellKey === 'skip:unrecognized');
    expect(unrec).toMatchObject({ family: 'skip', recognized: false, jobs: 1 });
    expect(unrec!.suffixSamples).toEqual(['WRONG_REASON (requeued)']);
    // The bare prefix, the bad job id and the lowercase timestamped
    // row are all malformed.
    expect(fold.malformedLines).toBe(3);
  });

  it('tallies defer rows per recorded token and skip rows per reason', () => {
    const rows = [
      deferLine('RQ-A', 'PAUSED', 3_600_000),
      deferLine('RQ-B', 'PAUSED', 7_200_000),
      deferLine('RQ-C', 'HELD', 5_000_000),
      deferLine('RQ-D', 'HELD launches paused', 4_000_000), // multi-word token stays recorded
      skipLine('RQ-E', 'BRANCH_IN_WORKTREE', 6_000_000),
      skipLine('RQ-F', 'BRANCH_IN_WORKTREE', 2_000_000),
    ].join('\n');
    const fold = foldLaunchVerdictEvents(rows, NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    const paused = fold.cells.find((c) => c.cellKey === 'defer:PAUSED')!;
    expect(paused).toMatchObject({ jobs: 2, rows: 2 });
    const held = fold.cells.find((c) => c.cellKey === 'defer:HELD')!;
    expect(held).toMatchObject({ jobs: 1 });
    const heldPhrase = fold.cells.find((c) => c.cellKey === 'defer:HELD launches paused')!;
    expect(heldPhrase).toMatchObject({ jobs: 1, detail: 'HELD launches paused' });
    const skip = fold.cells.find((c) => c.cellKey === 'skip:BRANCH_IN_WORKTREE')!;
    expect(skip).toMatchObject({ jobs: 2, rows: 2 });
  });

  it('folds unsafe defer tokens and off-grammar skip bodies into unrecognized cells', () => {
    const rows = [
      `${stamp(3_600_000)} LAUNCH_DEFERRED RQ-A has:colon HELD`, // job ok; token region carries a colon-free odd body
      `${stamp(3_600_000)} LAUNCH_DEFERRED RQ-B HELD`, // no (requeued) suffix — drift
      `${stamp(3_600_000)} LAUNCH_DEFERRED RQ-C ${'x'.repeat(200)} (requeued)`, // over-long token — drift
      `${stamp(3_600_000)} LAUNCH_SKIPPED RQ-D branch_in_worktree (not a failure, not requeued; see RQ-D.launch)`, // lowercase reason — drift
      `${stamp(3_600_000)} LAUNCH_SKIPPED RQ-E BRANCH_IN_WORKTREE (not a failure, not requeued; see OTHER.launch)`, // mismatched see-target — drift
    ].join('\n');
    const fold = foldLaunchVerdictEvents(rows, NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    const deferUnrec = fold.cells.find((c) => c.cellKey === 'defer:unrecognized')!;
    expect(deferUnrec).toMatchObject({ recognized: false, jobs: 3, rows: 3 });
    expect(deferUnrec.suffixSamples.length).toBeGreaterThan(0);
    const skipUnrec = fold.cells.find((c) => c.cellKey === 'skip:unrecognized')!;
    expect(skipUnrec).toMatchObject({ recognized: false, jobs: 2, rows: 2 });
    expect(fold.cells.some((c) => c.detail === 'has:colon HELD')).toBe(false);
  });

  it('excludes RQ-BATCH-* bundle verdicts as context, never cells', () => {
    const rows = [
      ...deferSeries('HELD', LAUNCH_VERDICT_MIN_DAYS, LAUNCH_VERDICT_MIN_JOBS),
      deferLine('RQ-BATCH-phantom-area-abc123', 'HELD', 3_600_000),
      deferLine('RQ-BATCH-phantom-area-abc123', 'HELD', 7_200_000),
      skipLine('RQ-BATCH-phantom-area-def456', 'BRANCH_IN_WORKTREE', 5_000_000),
    ].join('\n');
    const fold = foldLaunchVerdictEvents(rows, NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    expect(fold.bundleRows).toBe(3);
    // The solo HELD series still forms its cell; the bundle rows never join it.
    const held = fold.cells.find((c) => c.cellKey === 'defer:HELD')!;
    expect(held.jobs).toBe(LAUNCH_VERDICT_MIN_DAYS * LAUNCH_VERDICT_MIN_JOBS);
    expect(held.examples.every((j) => !j.startsWith('RQ-BATCH-'))).toBe(true);
  });

  it('does not let one held job\'s per-tick retries look like a fleet pattern', () => {
    // One job deferring on HELD every tick for three days: many rows,
    // one distinct job — below the recurring bar.
    const rows: string[] = [];
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 40; i++) {
        rows.push(deferLine('RQ-STUCK', 'HELD', d * DAY + i * 60_000));
      }
    }
    const fold = foldLaunchVerdictEvents(rows.join('\n'), NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'defer:HELD')!;
    expect(cell.rows).toBe(120);
    expect(cell.jobs).toBe(1);
    expect(launchVerdictCells(fold)).toEqual([]);
  });
});

describe('launchVerdictCells', () => {
  it('emits on the recurring bars: enough distinct jobs across enough distinct UTC days', () => {
    const rows = [
      ...deferSeries('HELD', LAUNCH_VERDICT_MIN_DAYS, Math.ceil(LAUNCH_VERDICT_MIN_JOBS / LAUNCH_VERDICT_MIN_DAYS)),
      ...skipSeries('BRANCH_IN_WORKTREE', LAUNCH_VERDICT_MIN_DAYS, Math.ceil(LAUNCH_VERDICT_MIN_JOBS / LAUNCH_VERDICT_MIN_DAYS)),
    ];
    const cells = launchVerdictCells(foldLaunchVerdictEvents(rows.join('\n'), NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS));
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['defer:HELD', 'skip:BRANCH_IN_WORKTREE']);
  });

  it('does not emit below the distinct-job or day bars', () => {
    // Under the job bar: two jobs is an ordinary bad day.
    const few = deferSeries('HELD', 2, 1);
    expect(launchVerdictCells(foldLaunchVerdictEvents(few.join('\n'), NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough distinct jobs, one UTC day only.
    const oneDay = deferSeries('HELD', 1, LAUNCH_VERDICT_MIN_JOBS + 2);
    expect(launchVerdictCells(foldLaunchVerdictEvents(oneDay.join('\n'), NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS))).toEqual([]);

    // Repeated rows for the same jobs never substitute for distinct jobs:
    // two jobs deferring several times is still two jobs.
    const repeats = [
      deferLine('RQ-X1', 'HELD', 3_600_000),
      deferLine('RQ-X1', 'HELD', 3_500_000),
      deferLine('RQ-X1', 'HELD', 3_400_000),
      deferLine('RQ-X2', 'HELD', 7_200_000),
      deferLine('RQ-X2', 'HELD', 7_100_000),
    ];
    const fold = foldLaunchVerdictEvents(repeats.join('\n'), NOW_MS, LAUNCH_VERDICT_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'defer:HELD')!;
    expect(cell.rows).toBe(5);
    expect(cell.jobs).toBe(2);
    expect(launchVerdictCells(fold)).toEqual([]);
  });
});

describe('launchVerdictBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'launch-verdict-backlog-'));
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

  it('emits an item for a defer token whose verdicts recur across days', async () => {
    const rows = deferSeries('HELD', LAUNCH_VERDICT_MIN_DAYS, 2);
    const dir = await runsDir('runs-defer', rows);
    const items = await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-launch-verdict' });
    expect(item!.id).toMatch(/^fleet-launch-verdict-[0-9a-f]{16}$/);
    expect(item!.title).toContain('HELD');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('LAUNCH_DEFERRED');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('launch_failed');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for recurring BRANCH_IN_WORKTREE skips', async () => {
    const rows = skipSeries('BRANCH_IN_WORKTREE', LAUNCH_VERDICT_MIN_DAYS, 2);
    const dir = await runsDir('runs-skip', rows);
    const items = await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.title).toContain('BRANCH_IN_WORKTREE');
    expect(item!.prompt).toContain('LAUNCH_SKIPPED');
    expect(item!.prompt).toContain('not requeued');
    expect(item!.prompt).toContain('worktree');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits an item for off-grammar drift in either family', async () => {
    const rows = [
      ...Array.from({ length: LAUNCH_VERDICT_MIN_JOBS * LAUNCH_VERDICT_MIN_DAYS }, (_, i) =>
        `${stamp(i * DAY + 3_600_000)} LAUNCH_DEFERRED RQ-U${i} some new gate shape (requeued)`),
      ...Array.from({ length: LAUNCH_VERDICT_MIN_JOBS * LAUNCH_VERDICT_MIN_DAYS }, (_, i) =>
        `${stamp(i * DAY + 7_200_000)} LAUNCH_SKIPPED RQ-V${i} NEW_SKIP (not a failure, not requeued; see RQ-V${i}.launch)`),
    ];
    const dir = await runsDir('runs-drift', rows);
    const items = await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    // 'some new gate shape' is a safe multi-word token — its own defer
    // cell; NEW_SKIP is a valid reason token — its own skip cell.
    const defer = items.find((i) => i.title.includes('some new gate shape'));
    const skip = items.find((i) => i.title.includes('NEW_SKIP'));
    expect(defer).toBeDefined();
    expect(skip).toBeDefined();
    expect(validBacklogItem(defer)).not.toBeNull();
    expect(validBacklogItem(skip)).not.toBeNull();
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is an ordinary bad day, not a pattern.
    const quiet = [deferLine('RQ-A', 'HELD', 3_600_000), skipLine('RQ-B', 'BRANCH_IN_WORKTREE', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Verdicts below the distinct-day bar.
    const oneDay = deferSeries('HELD', 1, LAUNCH_VERDICT_MIN_JOBS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await launchVerdictBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await launchVerdictBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = deferSeries('HELD', LAUNCH_VERDICT_MIN_DAYS, 2);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(LAUNCH_VERDICT_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await launchVerdictBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...deferSeries('HELD', 2, 2),
      ...deferSeries('PAUSED', 2, 2, 'RQ-P'),
      ...skipSeries('BRANCH_IN_WORKTREE', 2, 2, 'RQ-B'),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await launchVerdictBacklogItems(opts);
    const second = await launchVerdictBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await launchVerdictBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends launch-verdict items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), deferSeries('HELD', LAUNCH_VERDICT_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-launch-verdict-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-launch-verdict-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-launch-verdict-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
