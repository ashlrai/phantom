import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backoffContainmentBacklogItems,
  backoffContainmentCells,
  BACKOFF_CONTAINMENT_MIN_DAYS,
  BACKOFF_CONTAINMENT_MIN_JOBS,
  BACKOFF_CONTAINMENT_TAIL_BYTES,
  BACKOFF_CONTAINMENT_WINDOW_HOURS,
  foldBackoffContainmentEvents,
} from '../src/core/improve/backoff-containment-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

const CONTAINMENT = 'worktree path refused (containment), no hold';

/** One wall-scan verdict line in the writer's shape (dispatchd.py ab_scan/ab_auth_scan → runs-root dispatch-events.log). */
function seenLine(verb: 'USAGE_LIMIT_SEEN' | 'AUTH_FAILURE_SEEN', lane: string, job: string, pattern: string, suffix: string, msAgo: number): string {
  return `${stamp(msAgo)} ${verb} ${lane} ${job} ${pattern}: ${suffix}`;
}

function usageLine(lane: string, job: string, pattern: string, msAgo: number, suffix = CONTAINMENT): string {
  return seenLine('USAGE_LIMIT_SEEN', lane, job, pattern, suffix, msAgo);
}

function authLine(lane: string, job: string, pattern: string, msAgo: number, suffix = CONTAINMENT): string {
  return seenLine('AUTH_FAILURE_SEEN', lane, job, pattern, suffix, msAgo);
}

/**
 * n containment rows for distinct jobs on one (verb, lane) pair spread
 * across `days` distinct UTC days ending today.
 */
function series(verb: 'USAGE_LIMIT_SEEN' | 'AUTH_FAILURE_SEEN', lane: string, pattern: string, days: number, jobsPerDay: number, prefix = 'RQ-W'): string[] {
  const rows: string[] = [];
  const emit = verb === 'USAGE_LIMIT_SEEN' ? usageLine : authLine;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      rows.push(emit(lane, `${prefix}${d}-${i}`, pattern, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldBackoffContainmentEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = usageLine('devin', 'RQ-A', 'devin_usage_limit', 3_600_000);
    const b = usageLine('devin', 'RQ-B', 'devin_usage_limit', 7_200_000);
    const expected = foldBackoffContainmentEvents([a, b].join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    const bad = `2026-13-01 12:00:00 USAGE_LIMIT_SEEN devin RQ-X devin_usage_limit: ${CONTAINMENT}`;
    const actual = foldBackoffContainmentEvents([a, bad, b].join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window SEEN rows whose bodies validate, splitting the verdict vocabulary', () => {
    const rows = [
      usageLine('devin', 'RQ-A', 'devin_usage_limit', 3_600_000),
      authLine('claude', 'RQ-B', 'claude_auth_401', 7_200_000),
      usageLine('devin', 'RQ-C', 'devin_usage_limit', BACKOFF_CONTAINMENT_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      usageLine('devin', 'RQ-D', 'devin_usage_limit', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN devin RQ-E devin_usage_limit: helper_unavailable, no hold`, // sibling verdict: context only
      `${stamp(3_600_000)} AUTH_FAILURE_SEEN claude RQ-F claude_auth_401: run produced work, no hold`, // protection working: context only
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN devin RQ-G devin_usage_limit: some future verdict shape`, // verdict drift
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN`, // prefix with no body — malformed
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN bad!lane RQ-H devin_usage_limit: ${CONTAINMENT}`, // lane fails shape — malformed
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN devin bad!job devin_usage_limit: ${CONTAINMENT}`, // job fails shape — malformed
      `${stamp(3_600_000)} USAGE_LIMIT_SEEN devin RQ-I 'bad pattern': ${CONTAINMENT}`, // pattern token fails shape — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldBackoffContainmentEvents(rows, NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    const usage = fold.cells.find((c) => c.cellKey === 'containment:usage:devin');
    expect(usage).toMatchObject({ family: 'usage', lane: 'devin', jobs: 1, rows: 1 });
    expect(usage!.patterns).toEqual(['devin_usage_limit']);
    const auth = fold.cells.find((c) => c.cellKey === 'containment:auth:claude');
    expect(auth).toMatchObject({ family: 'auth', lane: 'claude', jobs: 1, rows: 1 });
    // Verdict drift lands in the per-family unrecognized cell, never a containment cell.
    const drift = fold.cells.find((c) => c.cellKey === 'unrecognized:usage');
    expect(drift).toMatchObject({ family: 'usage', lane: null, jobs: 1, rows: 1 });
    expect(drift!.suffixSamples).toEqual(['some future verdict shape']);
    expect(drift!.lanes).toEqual(['devin']);
    // Sibling verdicts are fold context, never cells.
    expect(fold).toMatchObject({ helperSkipRows: 1, helperSkipJobs: 1, helperSkipDays: 1, producedRows: 1, producedJobs: 1, producedDays: 1 });
    expect(fold.cells.every((c) => c.cellKey.startsWith('containment:') || c.cellKey.startsWith('unrecognized:'))).toBe(true);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tallies containment rows per (family, lane) with pattern context', () => {
    const rows = [
      usageLine('devin', 'RQ-A', 'devin_usage_limit', 3_600_000),
      usageLine('devin', 'RQ-B', 'devin_weekly_quota', 7_200_000),
      usageLine('codex-personal', 'RQ-C', 'codex_usage_limit', 5_000_000),
      authLine('claude', 'RQ-D', 'claude_auth_401', 4_000_000),
      authLine('claude', 'RQ-E', 'claude_auth_error', DAY + 100_000),
    ].join('\n');
    const fold = foldBackoffContainmentEvents(rows, NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    const devin = fold.cells.find((c) => c.cellKey === 'containment:usage:devin')!;
    expect(devin).toMatchObject({ jobs: 2, rows: 2 });
    expect(devin.patterns).toEqual(['devin_usage_limit', 'devin_weekly_quota']);
    const codex = fold.cells.find((c) => c.cellKey === 'containment:usage:codex-personal')!;
    expect(codex).toMatchObject({ jobs: 1 });
    const claude = fold.cells.find((c) => c.cellKey === 'containment:auth:claude')!;
    expect(claude).toMatchObject({ jobs: 2, rows: 2, days: 2 });
    expect(claude.patterns).toEqual(['claude_auth_401', 'claude_auth_error']);
  });

  it('counts distinct jobs, not rows — the once-per-job markers make repeats the same evidence', () => {
    // The writer caps each job at one containment row ever; even if a
    // duplicated append lands, distinct jobs stay the recurrence count.
    const rows = [
      usageLine('devin', 'RQ-SAME', 'devin_usage_limit', 3_600_000),
      usageLine('devin', 'RQ-SAME', 'devin_usage_limit', 3_500_000),
      usageLine('devin', 'RQ-SAME', 'devin_usage_limit', 3_400_000),
      usageLine('devin', 'RQ-OTHER', 'devin_usage_limit', DAY + 100_000),
    ].join('\n');
    const fold = foldBackoffContainmentEvents(rows, NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'containment:usage:devin')!;
    expect(cell.rows).toBe(4);
    expect(cell.jobs).toBe(2);
    expect(cell.examples.sort()).toEqual(['RQ-OTHER', 'RQ-SAME']);
  });
});

describe('backoffContainmentCells', () => {
  it('emits on the recurring bars: enough distinct jobs across enough distinct UTC days', () => {
    const rows = [
      ...series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', BACKOFF_CONTAINMENT_MIN_DAYS, Math.ceil(BACKOFF_CONTAINMENT_MIN_JOBS / BACKOFF_CONTAINMENT_MIN_DAYS)),
      ...series('AUTH_FAILURE_SEEN', 'claude', 'claude_auth_401', BACKOFF_CONTAINMENT_MIN_DAYS, Math.ceil(BACKOFF_CONTAINMENT_MIN_JOBS / BACKOFF_CONTAINMENT_MIN_DAYS), 'RQ-A'),
    ];
    const cells = backoffContainmentCells(foldBackoffContainmentEvents(rows.join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS));
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['containment:auth:claude', 'containment:usage:devin']);
  });

  it('does not emit below the distinct-job or day bars', () => {
    // Under the job bar: two jobs is an ordinary bad day.
    const few = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', 2, 1);
    expect(backoffContainmentCells(foldBackoffContainmentEvents(few.join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough distinct jobs, one UTC day only.
    const oneDay = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', 1, BACKOFF_CONTAINMENT_MIN_JOBS + 2);
    expect(backoffContainmentCells(foldBackoffContainmentEvents(oneDay.join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS))).toEqual([]);

    // The sibling verdicts never become cells no matter how often they recur.
    const siblings = [
      ...Array.from({ length: 6 }, (_, i) => usageLine('devin', `RQ-H${i}`, 'devin_usage_limit', i * 600_000, 'helper_unavailable, no hold')),
      ...Array.from({ length: 6 }, (_, i) => authLine('claude', `RQ-P${i}`, 'claude_auth_401', DAY + i * 600_000, 'run produced work, no hold')),
    ];
    const fold = foldBackoffContainmentEvents(siblings.join('\n'), NOW_MS, BACKOFF_CONTAINMENT_WINDOW_HOURS);
    expect(backoffContainmentCells(fold)).toEqual([]);
    expect(fold.helperSkipJobs).toBe(6);
    expect(fold.producedJobs).toBe(6);
  });
});

describe('backoffContainmentBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'backoff-containment-backlog-'));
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

  it('emits an item for a lane whose usage-wall containment refusals recur across days', async () => {
    const rows = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', BACKOFF_CONTAINMENT_MIN_DAYS, 2);
    const dir = await runsDir('runs-usage', rows);
    const items = await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'backoff-containment' });
    expect(item!.id).toMatch(/^fleet-backoff-containment-[0-9a-f]{16}$/);
    expect(item!.title).toContain('devin');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('USAGE_LIMIT_SEEN');
    expect(item!.prompt).toContain('worktree path refused (containment)');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('ab_contained');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for auth-family refusals naming the streak starvation', async () => {
    const rows = series('AUTH_FAILURE_SEEN', 'claude', 'claude_auth_401', BACKOFF_CONTAINMENT_MIN_DAYS, 2, 'RQ-A');
    const dir = await runsDir('runs-auth', rows);
    const items = await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('claude');
    expect(items[0]!.prompt).toContain('AUTH_FAILURE_SEEN');
    expect(items[0]!.prompt).toContain('streak');
    expect(items[0]!.prompt).toContain('authfail.seen');
    expect(validBacklogItem(items[0])).not.toBeNull();
  });

  it('emits an item for unrecognized verdict drift', async () => {
    const rows = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', BACKOFF_CONTAINMENT_MIN_DAYS, 2, 'RQ-U')
      .map((line) => line.replace(CONTAINMENT, 'a verdict shape nobody shipped'));
    const dir = await runsDir('runs-drift', rows);
    const items = await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('a verdict shape nobody shipped');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of refusals is an ordinary bad day, not a pattern.
    const quiet = [
      usageLine('devin', 'RQ-A', 'devin_usage_limit', 3_600_000),
      authLine('claude', 'RQ-B', 'claude_auth_401', 7_200_000),
    ];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Refusals below the distinct-day bar.
    const oneDay = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', 1, BACKOFF_CONTAINMENT_MIN_JOBS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // Sibling verdicts alone never produce items.
    const siblings = [
      ...Array.from({ length: 8 }, (_, i) => usageLine('devin', `RQ-H${i}`, 'devin_usage_limit', i * 600_000, 'helper_unavailable, no hold')),
      ...Array.from({ length: 8 }, (_, i) => authLine('claude', `RQ-P${i}`, 'claude_auth_401', DAY + i * 600_000, 'run produced work, no hold')),
    ];
    const dirSiblings = await runsDir('runs-siblings', siblings);
    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirSiblings, now: NOW })).toEqual([]);

    expect(await backoffContainmentBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await backoffContainmentBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', BACKOFF_CONTAINMENT_MIN_DAYS, 2);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(BACKOFF_CONTAINMENT_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await backoffContainmentBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', 2, 2),
      ...series('USAGE_LIMIT_SEEN', 'codex-personal', 'codex_usage_limit', 2, 2, 'RQ-C'),
      ...series('AUTH_FAILURE_SEEN', 'claude', 'claude_auth_401', 2, 2, 'RQ-A'),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await backoffContainmentBacklogItems(opts);
    const second = await backoffContainmentBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await backoffContainmentBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends containment items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), series('USAGE_LIMIT_SEEN', 'devin', 'devin_usage_limit', BACKOFF_CONTAINMENT_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-backoff-containment-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-backoff-containment-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-backoff-containment-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
