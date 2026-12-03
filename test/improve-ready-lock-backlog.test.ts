import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldReadyLockEvents,
  readyLockBacklogItems,
  readyLockContentionCells,
  READY_LOCK_TIMEOUT_MIN_DAYS,
  READY_LOCK_TIMEOUT_MIN_EVENTS,
  READY_LOCK_WAIT_MIN_DAYS,
  READY_LOCK_WAIT_MIN_EVENTS,
  READY_LOCK_WINDOW_HOURS,
} from '../src/core/improve/ready-lock-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One READY_LOCK_TIMEOUT line in the writer's shape (dispatchd.py qlock / restock.py ready_lock → runs-root dispatch-events.log). */
function timeoutLine(who: string, msAgo: number, seconds = 10.2): string {
  return `${stamp(msAgo)} READY_LOCK_TIMEOUT ${who} waited ${seconds}s`;
}

/** One READY_LOCK_WAIT line in the writer's shape. */
function waitLine(who: string, msAgo: number, seconds = 1.4): string {
  return `${stamp(msAgo)} READY_LOCK_WAIT ${who} ${seconds}s`;
}

/**
 * n timeout lines for one waiter spread across `days` distinct UTC days
 * ending today, so each day's block stays inside its own UTC day.
 */
function timeoutSeries(who: string, days: number, perDay: number, seconds = 10.2): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(timeoutLine(who, d * DAY + i * 300_000, seconds));
    }
  }
  return rows;
}

/**
 * n wait lines for one waiter spread across `days` distinct UTC days.
 */
function waitSeries(who: string, days: number, perDay: number, seconds = 1.4): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(waitLine(who, d * DAY + i * 60_000, seconds + (i % 3) * 0.5));
    }
  }
  return rows;
}

describe('foldReadyLockEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = timeoutLine('dispatchd-read', 3_600_000);
    const b = waitLine('market-claim', 7_200_000, 2.5);
    const expected = foldReadyLockEvents([a, b].join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS);
    const bad = '2026-13-01 12:00:00 READY_LOCK_TIMEOUT dispatchd-read waited 10s';
    const actual = foldReadyLockEvents([a, bad, b].join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window READY_LOCK_TIMEOUT and READY_LOCK_WAIT rows whose bodies validate', () => {
    const rows = [
      timeoutLine('dispatchd-read', 3_600_000),
      waitLine('market-claim', 7_200_000, 2.5),
      timeoutLine('dispatchd-read', READY_LOCK_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      timeoutLine('dispatchd-read', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} READY_LOCK_TIMEOUT bad waiter!x waited 10s`, // body fails the '<who> waited <s>s' shape — malformed
      `${stamp(3_600_000)} READY_LOCK_WAIT dispatchd-read notanumber`, // missing seconds tail
      `${stamp(3_600_000)} READY_LOCK_TIMEOUT dispatchd-read waited abc`, // non-numeric seconds
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldReadyLockEvents(rows, NOW_MS, READY_LOCK_WINDOW_HOURS);
    expect(fold.cells.size).toBe(2);
    const read = fold.cells.get('dispatchd-read')!;
    expect(read).toMatchObject({ timeouts: 1, waits: 0 });
    expect(read.timeoutDays.size).toBe(1);
    const claim = fold.cells.get('market-claim')!;
    expect(claim).toMatchObject({ timeouts: 0, waits: 1, maxWaitSeconds: 2.5 });
    expect(fold.malformedLines).toBeGreaterThanOrEqual(4);
  });

  it('tallies waits per waiter and tracks the longest recorded wait', () => {
    const rows = [
      waitLine('restock', 3_600_000, 1.4),
      waitLine('restock', 7_200_000, 8.9),
      waitLine('dispatchd-write', 5_000_000, 3.2),
      timeoutLine('dispatchd-requeue', 4_000_000, 30.1),
    ].join('\n');
    const fold = foldReadyLockEvents(rows, NOW_MS, READY_LOCK_WINDOW_HOURS);
    expect(fold.cells.get('restock')).toMatchObject({ waits: 2, maxWaitSeconds: 8.9 });
    expect(fold.cells.get('dispatchd-write')).toMatchObject({ waits: 1, maxWaitSeconds: 3.2 });
    expect(fold.cells.get('dispatchd-requeue')).toMatchObject({ timeouts: 1, waits: 0 });
  });
});

describe('readyLockContentionCells', () => {
  it('emits on the timeout bars: enough timeouts across enough distinct UTC days', () => {
    const rows = timeoutSeries('dispatchd-read', READY_LOCK_TIMEOUT_MIN_DAYS, Math.ceil(READY_LOCK_TIMEOUT_MIN_EVENTS / READY_LOCK_TIMEOUT_MIN_DAYS) + 1);
    const cells = readyLockContentionCells(foldReadyLockEvents(rows.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.who).toBe('dispatchd-read');
    expect(cells[0]!.timeouts).toBeGreaterThanOrEqual(READY_LOCK_TIMEOUT_MIN_EVENTS);
    expect(cells[0]!.timeoutDays.size).toBeGreaterThanOrEqual(READY_LOCK_TIMEOUT_MIN_DAYS);
  });

  it('does not emit below the timeout count or day bars', () => {
    // Under the count bar: two timeouts is an ordinary busy tick.
    const few = timeoutSeries('dispatchd-read', 2, 1);
    expect(readyLockContentionCells(foldReadyLockEvents(few.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough timeouts, one UTC day only.
    const oneDay = timeoutSeries('dispatchd-read', 1, READY_LOCK_TIMEOUT_MIN_EVENTS + 2);
    expect(readyLockContentionCells(foldReadyLockEvents(oneDay.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS))).toEqual([]);
  });

  it('emits on the chronic-wait bars when no timeout bar is met', () => {
    const rows = waitSeries('restock', READY_LOCK_WAIT_MIN_DAYS, Math.ceil(READY_LOCK_WAIT_MIN_EVENTS / READY_LOCK_WAIT_MIN_DAYS) + 1);
    const cells = readyLockContentionCells(foldReadyLockEvents(rows.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.who).toBe('restock');
    expect(cells[0]!.waits).toBeGreaterThanOrEqual(READY_LOCK_WAIT_MIN_EVENTS);
    expect(cells[0]!.timeouts).toBe(0);
  });

  it('does not emit for a handful of long waits on one day', () => {
    const rows = waitSeries('restock', 1, 5, 9.9);
    expect(readyLockContentionCells(foldReadyLockEvents(rows.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS))).toEqual([]);
  });

  it('orders cells by timeout count descending, then wait count, then waiter name', () => {
    const rows = [
      ...timeoutSeries('dispatchd-write', 2, 2),
      ...timeoutSeries('dispatchd-read', 2, 4),
      ...waitSeries('restock', 2, Math.ceil(READY_LOCK_WAIT_MIN_EVENTS / 2) + 1),
    ];
    const cells = readyLockContentionCells(foldReadyLockEvents(rows.join('\n'), NOW_MS, READY_LOCK_WINDOW_HOURS));
    expect(cells.map((c) => c.who)).toEqual(['dispatchd-read', 'dispatchd-write', 'restock']);
  });
});

describe('readyLockBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'ready-lock-backlog-'));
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

  it('emits an item for a waiter whose timeouts recur across days', async () => {
    const rows = timeoutSeries('dispatchd-read', READY_LOCK_TIMEOUT_MIN_DAYS, 2);
    const dir = await runsDir('runs-starved', rows);
    const items = await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'dispatch-ready-lock' });
    expect(item!.id).toMatch(/^fleet-ready-lock-[0-9a-f]{16}$/);
    expect(item!.title).toContain('dispatchd-read');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('dispatchd-read');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('READY_LOCK_TIMEOUT');
    expect(item!.prompt).toContain('ready.lock');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for chronic waits with no recorded timeout', async () => {
    const rows = waitSeries('market-claim', READY_LOCK_WAIT_MIN_DAYS, Math.ceil(READY_LOCK_WAIT_MIN_EVENTS / READY_LOCK_WAIT_MIN_DAYS) + 1, 4.4);
    const dir = await runsDir('runs-waits', rows);
    const items = await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('market-claim');
    expect(items[0]!.title).toContain('no timeouts');
    expect(items[0]!.prompt).toContain('no timeout is recorded');
    // waitSeries adds (i % 3) * 0.5 to the base seconds, so the longest recorded wait is 5.4s.
    expect(items[0]!.prompt).toContain('5.4s');
  });

  it('emits nothing for missing evidence, another repository, or below-bar contention', async () => {
    expect(await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of timeouts is an ordinary busy tick, not contention.
    const quiet = [timeoutLine('dispatchd-read', 3_600_000), waitLine('restock', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Timeouts below the distinct-day bar.
    const oneDay = timeoutSeries('dispatchd-read', 1, READY_LOCK_TIMEOUT_MIN_EVENTS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await readyLockBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await readyLockBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = timeoutSeries('dispatchd-read', READY_LOCK_TIMEOUT_MIN_DAYS, 2);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await readyLockBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...timeoutSeries('dispatchd-read', 2, 2),
      ...timeoutSeries('dispatchd-write', 2, 3),
      ...waitSeries('restock', 1, 3),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await readyLockBacklogItems(opts);
    const second = await readyLockBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await readyLockBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends ready-lock items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), timeoutSeries('dispatchd-read', READY_LOCK_TIMEOUT_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const lockItems = first.items.filter((i) => i.id.startsWith('fleet-ready-lock-'));
      expect(lockItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(lockItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-ready-lock-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-ready-lock-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
