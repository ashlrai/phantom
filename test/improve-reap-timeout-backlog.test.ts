import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldReapTimeoutEvents,
  reapTimeoutBacklogItems,
  reapTimeoutCells,
  REAP_TIMEOUT_MIN_DAYS,
  REAP_TIMEOUT_MIN_JOBS,
  REAP_TIMEOUT_TAIL_BYTES,
  REAP_TIMEOUT_WINDOW_HOURS,
} from '../src/core/improve/reap-timeout-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One kill-decision line in the writer's shape (dispatchd.py job_watchdog → runs-root dispatch-events.log). */
function killLine(job: string, lane: string, msAgo: number, age = 7300, limit = 7200): string {
  return `${stamp(msAgo)} REAP TIMEOUT ${job} lane=${lane} age=${age}s limit=${limit}s`;
}

/** One escalation line in the writer's shape. */
function escLine(job: string, suffix: string, msAgo: number): string {
  return `${stamp(msAgo)} REAP TIMEOUT ${job} ${suffix}`;
}

/**
 * n kill rows for distinct jobs on one lane spread across `days`
 * distinct UTC days ending today.
 */
function killSeries(lane: string, days: number, jobsPerDay: number, prefix = 'RQ-K'): string[] {
  const rows: string[] = [];
  let n = 0;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      n += 1;
      rows.push(killLine(`${prefix}${d}-${i}`, lane, d * DAY + i * 600_000, 7300 + n, 7200));
    }
  }
  return rows;
}

/**
 * n escalation rows for distinct jobs of one suffix spread across
 * `days` distinct UTC days.
 */
function escSeries(suffix: string, days: number, jobsPerDay: number, prefix = 'RQ-E'): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < jobsPerDay; i++) {
      rows.push(escLine(`${prefix}${d}-${i}`, suffix, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldReapTimeoutEvents', () => {
  it('keeps only in-window REAP TIMEOUT rows whose bodies validate', () => {
    const rows = [
      killLine('RQ-A', 'devin', 3_600_000),
      escLine('RQ-B', 'SIGKILL', 7_200_000),
      killLine('RQ-C', 'devin', REAP_TIMEOUT_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      killLine('RQ-D', 'devin', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} REAP_SKIP claimed RQ-E`, // sibling family's event: ignored
      `${stamp(3_600_000)} REAP TIMEOUT`, // prefix with no body — malformed
      `${stamp(3_600_000)} REAP TIMEOUT bad!job SIGKILL`, // job fails JID shape — malformed
      `${stamp(3_600_000)} REAP TIMEOUT RQ-F lane=bad!lane age=1s limit=2s`, // lane fails shape — malformed
      `${stamp(3_600_000)} REAP TIMEOUT RQ-G lane=devin age=abc limit=7200s`, // non-numeric age — unrecognized, not kill
      `${stamp(3_600_000)} REAP TIMEOUTX RQ-H SIGKILL`, // different kind prefix — ignored
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldReapTimeoutEvents(rows, NOW_MS, REAP_TIMEOUT_WINDOW_HOURS);
    const kill = fold.cells.find((c) => c.cellKey === 'lane:devin');
    expect(kill).toMatchObject({ jobs: 1, rows: 1, lane: 'devin' });
    const sigkill = fold.cells.find((c) => c.cellKey === 'escalation:sigkill');
    expect(sigkill).toMatchObject({ jobs: 1, rows: 1, kind: 'sigkill' });
    // 'bad!lane' and the bare prefix are malformed; the age=abc row is
    // valid job + unknown suffix so it lands in 'unrecognized'.
    const unrec = fold.cells.find((c) => c.cellKey === 'escalation:unrecognized');
    expect(unrec).toMatchObject({ jobs: 1, rows: 1 });
    expect(unrec!.suffixSamples).toEqual(['lane=devin age=abc limit=7200s']);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tallies kill rows per lane with age and limit context', () => {
    const rows = [
      killLine('RQ-A', 'devin', 3_600_000, 7300, 7200),
      killLine('RQ-B', 'devin', 7_200_000, 8100, 7200),
      killLine('RQ-C', 'codex', 5_000_000, 400, 300),
      killLine('RQ-D', '?', 4_000_000, 9000, 7200),
    ].join('\n');
    const fold = foldReapTimeoutEvents(rows, NOW_MS, REAP_TIMEOUT_WINDOW_HOURS);
    const devin = fold.cells.find((c) => c.cellKey === 'lane:devin')!;
    expect(devin).toMatchObject({ jobs: 2, rows: 2, maxAgeS: 8100, limits: ['7200'] });
    const codex = fold.cells.find((c) => c.cellKey === 'lane:codex')!;
    expect(codex).toMatchObject({ jobs: 1, maxAgeS: 400, limits: ['300'] });
    const unknown = fold.cells.find((c) => c.cellKey === 'lane:?')!;
    expect(unknown).toMatchObject({ jobs: 1, lane: '?' });
  });

  it('counts escalation rows per kind and joins lane context from in-window kill rows', () => {
    const rows = [
      killLine('RQ-A', 'devin', 10_000_000),
      killLine('RQ-B', 'devin', 9_000_000),
      escLine('RQ-A', 'SIGKILL', 8_000_000),
      escLine('RQ-A', 'identity-unknown retry', 7_900_000), // same job, second kind
      escLine('RQ-B', 'SIGKILL', 7_800_000),
      escLine('RQ-C', 'SIGKILL', 7_700_000), // no kill row in window — no lane attribution
      escLine('RQ-D', 'skip identity-mismatch', 7_600_000),
      escLine('RQ-E', 'SIGTERM retry', 7_500_000),
      escLine('RQ-F', 'escalation-complete group-gone', 7_400_000), // resolution: context only
    ].join('\n');
    const fold = foldReapTimeoutEvents(rows, NOW_MS, REAP_TIMEOUT_WINDOW_HOURS);
    const sigkill = fold.cells.find((c) => c.cellKey === 'escalation:sigkill')!;
    expect(sigkill).toMatchObject({ jobs: 3, rows: 3 });
    expect(sigkill.lanes).toEqual(['devin']); // RQ-C has no kill row — contributes no lane
    const identityUnknown = fold.cells.find((c) => c.cellKey === 'escalation:identity-unknown')!;
    expect(identityUnknown).toMatchObject({ jobs: 1, rows: 1, lanes: ['devin'] });
    const mismatch = fold.cells.find((c) => c.cellKey === 'escalation:identity-mismatch')!;
    expect(mismatch).toMatchObject({ jobs: 1, lanes: [] });
    const sigterm = fold.cells.find((c) => c.cellKey === 'escalation:sigterm-retry')!;
    expect(sigterm).toMatchObject({ jobs: 1 });
    // group-gone never becomes a cell; it is fold-level context.
    expect(fold.cells.some((c) => c.cellKey.includes('group-gone'))).toBe(false);
    expect(fold).toMatchObject({ groupGoneRows: 1, groupGoneJobs: 1, groupGoneDays: 1 });
  });

  it('does not let one wedged job\'s per-tick retries look like a fleet pattern', () => {
    // One job retrying identity-unknown every tick for three days:
    // many rows, one distinct job — below the recurring bar.
    const rows: string[] = [];
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 40; i++) {
        rows.push(escLine('RQ-STUCK', 'identity-unknown retry', d * DAY + i * 60_000));
      }
    }
    const fold = foldReapTimeoutEvents(rows.join('\n'), NOW_MS, REAP_TIMEOUT_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'escalation:identity-unknown')!;
    expect(cell.rows).toBe(120);
    expect(cell.jobs).toBe(1);
    expect(reapTimeoutCells(fold)).toEqual([]);
  });
});

describe('reapTimeoutCells', () => {
  it('emits on the recurring bars: enough distinct jobs across enough distinct UTC days', () => {
    const rows = [
      ...killSeries('devin', REAP_TIMEOUT_MIN_DAYS, Math.ceil(REAP_TIMEOUT_MIN_JOBS / REAP_TIMEOUT_MIN_DAYS)),
      ...escSeries('SIGKILL', REAP_TIMEOUT_MIN_DAYS, Math.ceil(REAP_TIMEOUT_MIN_JOBS / REAP_TIMEOUT_MIN_DAYS)),
    ];
    const cells = reapTimeoutCells(foldReapTimeoutEvents(rows.join('\n'), NOW_MS, REAP_TIMEOUT_WINDOW_HOURS));
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['escalation:sigkill', 'lane:devin']);
  });

  it('does not emit below the distinct-job or day bars', () => {
    // Under the job bar: two jobs is an ordinary bad day.
    const few = killSeries('devin', 2, 1);
    expect(reapTimeoutCells(foldReapTimeoutEvents(few.join('\n'), NOW_MS, REAP_TIMEOUT_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough distinct jobs, one UTC day only.
    const oneDay = killSeries('devin', 1, REAP_TIMEOUT_MIN_JOBS + 2);
    expect(reapTimeoutCells(foldReapTimeoutEvents(oneDay.join('\n'), NOW_MS, REAP_TIMEOUT_WINDOW_HOURS))).toEqual([]);

    // Repeated rows for the same jobs never substitute for distinct jobs:
    // two jobs retrying the same kind several times is still two jobs.
    const repeats = [
      escLine('RQ-X1', 'identity-unknown retry', 3_600_000),
      escLine('RQ-X1', 'identity-unknown retry', 3_500_000),
      escLine('RQ-X1', 'identity-unknown retry', 3_400_000),
      escLine('RQ-X2', 'identity-unknown retry', 7_200_000),
      escLine('RQ-X2', 'identity-unknown retry', 7_100_000),
    ];
    const fold = foldReapTimeoutEvents(repeats.join('\n'), NOW_MS, REAP_TIMEOUT_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'escalation:identity-unknown')!;
    expect(cell.rows).toBe(5);
    expect(cell.jobs).toBe(2);
    expect(reapTimeoutCells(fold)).toEqual([]);
  });
});

describe('reapTimeoutBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'reap-timeout-backlog-'));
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

  it('emits an item for a lane whose max-runtime kills recur across days', async () => {
    const rows = killSeries('devin', REAP_TIMEOUT_MIN_DAYS, 2);
    const dir = await runsDir('runs-kills', rows);
    const items = await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-reap-timeout' });
    expect(item!.id).toMatch(/^fleet-reap-timeout-[0-9a-f]{16}$/);
    expect(item!.title).toContain('devin');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('REAP TIMEOUT');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('max_runtime_s');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for recurring SIGKILL escalations with lane context', async () => {
    const rows = [
      killLine('RQ-A', 'devin', 20_000_000),
      killLine('RQ-B', 'devin', 19_000_000),
      killLine('RQ-C', 'devin', DAY + 500_000),
      escLine('RQ-A', 'SIGKILL', 18_000_000),
      escLine('RQ-B', 'SIGKILL', DAY + 400_000),
      escLine('RQ-C', 'SIGKILL', DAY + 300_000),
    ];
    const dir = await runsDir('runs-sigkill', rows);
    const items = await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const sigkill = items.find((i) => i.title.includes('SIGKILL'));
    expect(sigkill).toBeDefined();
    expect(sigkill!.prompt).toContain('devin');
    expect(sigkill!.prompt).toContain('distinct job(s)');
    expect(validBacklogItem(sigkill)).not.toBeNull();
  });

  it('emits an item for unrecognized suffix drift', async () => {
    const rows = escSeries('brand-new watchdog shape', REAP_TIMEOUT_MIN_DAYS, 2, 'RQ-U');
    const dir = await runsDir('runs-drift', rows);
    const items = await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('brand-new watchdog shape');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of kills is an ordinary bad day, not a pattern.
    const quiet = [killLine('RQ-A', 'devin', 3_600_000), escLine('RQ-B', 'SIGKILL', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Kills below the distinct-day bar.
    const oneDay = killSeries('devin', 1, REAP_TIMEOUT_MIN_JOBS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await reapTimeoutBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await reapTimeoutBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = killSeries('devin', REAP_TIMEOUT_MIN_DAYS, 2);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(REAP_TIMEOUT_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await reapTimeoutBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...killSeries('devin', 2, 2),
      ...killSeries('codex', 2, 2, 'RQ-C'),
      ...escSeries('SIGKILL', 2, 2, 'RQ-S'),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await reapTimeoutBacklogItems(opts);
    const second = await reapTimeoutBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await reapTimeoutBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends reap-timeout items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), killSeries('devin', REAP_TIMEOUT_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-reap-timeout-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-reap-timeout-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-reap-timeout-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
