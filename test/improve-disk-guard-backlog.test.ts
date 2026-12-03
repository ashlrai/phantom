import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  diskGuardBacklogItems,
  diskGuardCells,
  DISK_GUARD_MIN_DAYS,
  DISK_GUARD_MIN_JOBS,
  DISK_GUARD_MIN_ROWS,
  DISK_GUARD_TAIL_BYTES,
  DISK_GUARD_WINDOW_HOURS,
  foldDiskGuardEvents,
} from '../src/core/improve/disk-guard-backlog.js';
import { foldReapTimeoutEvents } from '../src/core/improve/reap-timeout-backlog.js';
import { foldRouteJournalEvents } from '../src/core/improve/route-journal-backlog.js';
import { foldDevinRouteEvents } from '../src/core/improve/devin-route-backlog.js';
import { foldLaneCapacityEvents } from '../src/core/improve/lane-capacity-backlog.js';
import { foldQueueGateEvents } from '../src/core/improve/queue-gate-backlog.js';
import { foldReadySkipEvents } from '../src/core/improve/ready-skip-backlog.js';
import { foldDevinStopEvents } from '../src/core/improve/devin-stop-backlog.js';
import { foldCodexLocalHealthEvents } from '../src/core/improve/codex-local-health-backlog.js';
import { foldSelfSupplyEvents } from '../src/core/improve/self-supply-backlog.js';
import { foldAutofillEvents } from '../src/core/improve/autofill-backlog.js';
import { foldRestockRunEvents } from '../src/core/improve/restock-run-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

describe('dispatch journal calendar dates', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  const fixtures = [
    ['reap timeout', foldReapTimeoutEvents, 'REAP TIMEOUT RQ-1 lane=codex-local age=30s limit=20s'],
    ['route journal', foldRouteJournalEvents, 'ROUTE RQ-1 codex-local->claude'],
    ['Devin route', foldDevinRouteEvents, 'DEVIN_ROUTE RQ-1 held -> claude'],
    ['lane capacity', foldLaneCapacityEvents, 'SLOTS codex-local 4->2 disk gate halve'],
    ['disk guard', foldDiskGuardEvents, 'DISKGUARD hard_stop 20G < 30G, no launches'],
    ['queue gate', foldQueueGateEvents, 'QUEUE_GATE allow=3 depth=5 target=8 src=dispatchd'],
    ['ready skip', foldReadySkipEvents, 'SKIP_DONE RQ-1 already has a PR'],
    ['devin stop', foldDevinStopEvents, 'DEVIN_STOP reason=devin_overage job=RQ-1'],
    ['codex local health', foldCodexLocalHealthEvents, 'codex-local unhealthy (http://127.0.0.1:8123/v1/models); codex-local jobs requeued this tick'],
    ['self supply', foldSelfSupplyEvents, 'SELF_SUPPLY fast free=4 added=0'],
    ['autofill', foldAutofillEvents, 'AUTOFILL {"schema":"queue.autofill.event.v1","ts":"2026-11-30T12:00:00.000Z","lane":"claude","drafted":0,"applied":0,"skipped":0,"reason":"hourly cap"} src=autofill'],
    ['restock run', foldRestockRunEvents, 'RESTOCK queued 1 (codex-personal=3, devin=0) bold=0.50 sec=0 unpark=0 parked_dep=0'],
  ] as const;

  it.each(fixtures)('%s keeps valid rows around an invalid calendar date', (_label, fold, body) => {
    const before = '2026-11-30 12:00:00 ' + body;
    const after = '2026-12-01 12:30:00 ' + body;
    const expected = fold([before, after].join('\n'), now, 168);
    expect(expected.cells.length).toBeGreaterThan(0);
    const actual = fold([before, '2026-13-01 12:00:00 ' + body, after].join('\n'), now, 168);
    expect(actual.cells).toEqual(expected.cells);
    expect(actual.malformedLines).toBe(expected.malformedLines + 1);
  });
});

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One disk-gate verdict line in the writer's shape (dispatchd.py disk_reuse_only/disk_hard_stop → runs-root dispatch-events.log). */
function guardLine(body: string, msAgo: number): string {
  return `${stamp(msAgo)} DISKGUARD ${body}`;
}

const HARD_STOP = (free: number, threshold: number, msAgo: number) => guardLine(`hard_stop ${free}G < ${threshold}G, no launches`, msAgo);
const DEFER = (job: string, free: number, msAgo: number) => guardLine(`defer ${job} ${free}G`, msAgo);

/**
 * n defer rows for distinct jobs spread across `days` distinct UTC
 * days ending today — the recurring shape a persistent reuse-only
 * band produces (the .diskguard marker keeps each job to one row).
 */
function deferSeries(jobs: number, days: number): string[] {
  const rows: string[] = [];
  const perDay = Math.max(1, Math.ceil(jobs / days));
  let n = 0;
  for (let d = 0; d < days && n < jobs; d++) {
    for (let i = 0; i < perDay && n < jobs; i++, n++) {
      rows.push(DEFER(`RQ-DVL-RSI-${1000 + n}`, 40 + (n % 50), d * DAY + i * 600_000));
    }
  }
  return rows;
}

/** n hard-stop rows across `days` distinct UTC days — the per-tick verdict a sustained stretch produces. */
function hardStopSeries(days: number, rowsPerDay: number, freeBase = 20): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rowsPerDay; i++) {
      rows.push(HARD_STOP(freeBase + (i % 3), 30, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldDiskGuardEvents', () => {
  it('keeps only in-window DISKGUARD rows whose bodies parse under the two pinned grammars', () => {
    const rows = [
      HARD_STOP(12, 30, 3_600_000),
      DEFER('RQ-DVL-RSI-1000', 55, 7_200_000),
      HARD_STOP(0, 30, 5_000_000), // the statvfs fail-closed sentinel folds like any reading
      HARD_STOP(12, 30, DISK_GUARD_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      HARD_STOP(12, 30, -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} DISKGUARD hard_stop soonG < 30G, no launches`, // grammar miss — drift
      `${stamp(3_600_000)} DISKGUARD defer bad!job 55G`, // job fails JID shape — malformed
      `${stamp(3_600_000)} DISKGUARD defer RQ-X`, // defer grammar miss — drift
      `${stamp(3_600_000)} DISKGUARD`, // bare verb, no trailing space — not the event, skipped
      `${stamp(3_600_000)} DISKGUARD `, // verb with an empty body — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldDiskGuardEvents(rows, NOW_MS, DISK_GUARD_WINDOW_HOURS);
    const stop = fold.cells.find((c) => c.cellKey === 'hard-stop');
    expect(stop).toMatchObject({ detail: 'hard-stop', jobs: 0, rows: 2 });
    expect(stop!.freeGbMin).toBe(0);
    expect(stop!.freeGbMax).toBe(12);
    expect(stop!.samples).toEqual([]);
    const defer = fold.cells.find((c) => c.cellKey === 'defer');
    expect(defer).toMatchObject({ detail: 'defer', jobs: 1, rows: 1 });
    expect(defer!.examples).toEqual(['RQ-DVL-RSI-1000']);
    expect(defer!.freeGbMin).toBe(55);
    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ detail: 'unrecognized', rows: 2 });
    expect(drift!.samples).toContain('hard_stop soonG < 30G, no launches');
    expect(drift!.samples).toContain('defer RQ-X');
    expect(fold.malformedLines).toBeGreaterThanOrEqual(3);
  });

  it('tracks distinct jobs and the free-GB range on the defer cell', () => {
    const rows = [
      DEFER('RQ-A-1', 88, 3_600_000),
      DEFER('RQ-A-1', 87, 7_200_000), // same job re-deferred after a launch-free stretch: rows 2, jobs 1
      DEFER('RQ-B-2', 41, DAY + 100_000),
      DEFER('RQ-C-3._x', 12, 2 * DAY + 200_000),
    ].join('\n');
    const fold = foldDiskGuardEvents(rows, NOW_MS, DISK_GUARD_WINDOW_HOURS);
    const defer = fold.cells.find((c) => c.cellKey === 'defer')!;
    expect(defer).toMatchObject({ rows: 4, jobs: 3, days: 3 });
    expect(defer.freeGbMin).toBe(12);
    expect(defer.freeGbMax).toBe(88);
    expect(defer.examples.length).toBeLessThanOrEqual(3);
    expect(defer.examples).toContain('RQ-A-1');
  });

  it('bounds drift samples and keeps first/last seen ISO bounds', () => {
    const rows = [
      `${stamp(9_000_000)} DISKGUARD some future gate verdict`,
      `${stamp(3_600_000)} DISKGUARD another drifted shape`,
      `${stamp(3_700_000)} DISKGUARD some future gate verdict`,
    ].join('\n');
    const fold = foldDiskGuardEvents(rows, NOW_MS, DISK_GUARD_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.rows).toBe(3);
    expect(drift.samples).toEqual(['some future gate verdict', 'another drifted shape']);
    expect(drift.firstSeen).not.toBeNull();
    expect(drift.lastSeen).not.toBeNull();
    expect(drift.firstSeen! < drift.lastSeen!).toBe(true);
  });
});

describe('diskGuardCells', () => {
  it('emits the defer cell on the distinct-job bar across distinct UTC days', () => {
    const rows = deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS);
    const cells = diskGuardCells(foldDiskGuardEvents(rows.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['defer']);
  });

  it('does not emit the defer cell below the job or day bars', () => {
    // Under the job bar: two distinct jobs is an ordinary bad patch.
    const few = [DEFER('RQ-A-1', 60, 3_600_000), DEFER('RQ-A-2', 61, DAY + 100_000)];
    expect(diskGuardCells(foldDiskGuardEvents(few.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough distinct jobs, one UTC day only.
    const oneDay = [
      DEFER('RQ-A-1', 60, 3_600_000),
      DEFER('RQ-A-2', 61, 3_700_000),
      DEFER('RQ-A-3', 62, 3_800_000),
      DEFER('RQ-A-4', 63, 3_900_000),
    ];
    expect(diskGuardCells(foldDiskGuardEvents(oneDay.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS))).toEqual([]);
  });

  it('emits the hard-stop cell on the recorded-row bar across distinct UTC days', () => {
    const rows = hardStopSeries(DISK_GUARD_MIN_DAYS, DISK_GUARD_MIN_ROWS);
    const cells = diskGuardCells(foldDiskGuardEvents(rows.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['hard-stop']);

    // One UTC day of per-tick rows is a single incident, not a pattern.
    const oneDay = hardStopSeries(1, DISK_GUARD_MIN_ROWS + 4);
    expect(diskGuardCells(foldDiskGuardEvents(oneDay.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS))).toEqual([]);
  });

  it('emits the drift cell on the recorded-row bar and both typed cells together when all recur', () => {
    const rows = [
      ...deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS),
      ...hardStopSeries(DISK_GUARD_MIN_DAYS, DISK_GUARD_MIN_ROWS),
      ...Array.from({ length: DISK_GUARD_MIN_ROWS * DISK_GUARD_MIN_DAYS }, (_, i) =>
        guardLine('a gate verdict nobody shipped', (i % DISK_GUARD_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const cells = diskGuardCells(foldDiskGuardEvents(rows.join('\n'), NOW_MS, DISK_GUARD_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['defer', 'fleet:unrecognized', 'hard-stop']);
  });
});

describe('diskGuardBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'disk-guard-backlog-'));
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

  it('emits an item for defer verdicts whose distinct jobs recur across days', async () => {
    const rows = deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS);
    const dir = await runsDir('runs-defer', rows);
    const items = await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'disk-guard' });
    expect(item!.id).toMatch(/^fleet-disk-guard-[0-9a-f]{16}$/);
    expect(item!.title).toContain('reuse-only');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('DISKGUARD');
    expect(item!.prompt).toContain('defer');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('diskguardReuseOnlyGb');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for hard-stop verdicts recurring across days and names the free-GB range', async () => {
    const rows = hardStopSeries(DISK_GUARD_MIN_DAYS, DISK_GUARD_MIN_ROWS, 12);
    const dir = await runsDir('runs-stop', rows);
    const items = await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('hard-stop');
    expect(items[0]!.prompt).toContain('ranged 12G to 14G');
    expect(items[0]!.prompt).toContain('no launches');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits an item for unrecognized gate drift', async () => {
    const rows = Array.from({ length: DISK_GUARD_MIN_ROWS * DISK_GUARD_MIN_DAYS }, (_, i) =>
      guardLine('a gate verdict nobody shipped', (i % DISK_GUARD_MIN_DAYS) * DAY + i * 60_000));
    const dir = await runsDir('runs-drift', rows);
    const items = await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('a gate verdict nobody shipped');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is an ordinary bad patch, not a pattern.
    const quiet = [DEFER('RQ-A-1', 60, 3_600_000), HARD_STOP(12, 30, 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Verdicts below the distinct-day bar.
    const oneDay = hardStopSeries(1, DISK_GUARD_MIN_ROWS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await diskGuardBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await diskGuardBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(DISK_GUARD_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await diskGuardBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS),
      ...hardStopSeries(DISK_GUARD_MIN_DAYS, DISK_GUARD_MIN_ROWS),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await diskGuardBacklogItems(opts);
    const second = await diskGuardBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await diskGuardBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends disk-gate items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), deferSeries(DISK_GUARD_MIN_JOBS, DISK_GUARD_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-disk-guard-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-disk-guard-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-disk-guard-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
