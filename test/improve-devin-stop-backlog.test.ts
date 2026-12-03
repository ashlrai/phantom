import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVIN_STOP_MIN_DAYS,
  DEVIN_STOP_MIN_ROWS,
  DEVIN_STOP_TAIL_BYTES,
  DEVIN_STOP_WINDOW_HOURS,
  devinStopBacklogItems,
  devinStopCells,
  foldDevinStopEvents,
} from '../src/core/improve/devin-stop-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One Devin billing hard-stop verdict line in the writer's shape (devin-overage-stop.py _log_reason → runs-root dispatch-events.log). */
function stopLine(reason: string, job: string, msAgo: number): string {
  return `${stamp(msAgo)} DEVIN_STOP reason=${reason} job=${job}`;
}

const OVERAGE = (job: string, msAgo: number) => stopLine('devin_overage', job, msAgo);
const BILLING = (job: string, msAgo: number) => stopLine('devin_billing', job, msAgo);
const QUOTA = (job: string, msAgo: number) => stopLine('devin_weekly_quota', job, msAgo);
const INVALID_JOB = (reason: string, msAgo: number) => stopLine(reason, 'invalid', msAgo);

/**
 * n rows for distinct jobs spread across `days` distinct UTC days
 * ending today — the recurring shape a sustained billing condition
 * produces (each row is one whole fleet stop episode).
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

describe('foldDevinStopEvents', () => {
  it('keeps only in-window DEVIN_STOP rows whose bodies parse under the pinned grammar', () => {
    const rows = [
      OVERAGE('RQ-D-1', 3_600_000),
      BILLING('RQ-D-2', 7_200_000),
      QUOTA('RQ-D-3', 9_000_000),
      INVALID_JOB('devin_acu_exhausted', 4_000_000),
      OVERAGE('RQ-D-1', DEVIN_STOP_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      OVERAGE('RQ-D-1', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->0 reason=hold headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} DEVIN_STOP reason=devin_overage job=RQ-D-1 extra`, // trailing field — drift
      `${stamp(3_600_000)} DEVIN_STOP reason=Devin_Overage job=RQ-D-1`, // reason fails the writer's REASON shape — drift
      `${stamp(3_600_000)} DEVIN_STOP reason=devin_overage job=bad!job`, // job fails JID and is not 'invalid' — drift
      `${stamp(3_600_000)} DEVIN_STOP job=RQ-D-1`, // body grammar miss — drift
      `${stamp(3_600_000)} DEVIN_STOP`, // bare verb — malformed
      `${stamp(3_600_000)} DEVIN_STOP `, // verb with an empty body — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldDevinStopEvents(rows, NOW_MS, DEVIN_STOP_WINDOW_HOURS);
    const overage = fold.cells.find((c) => c.cellKey === 'devin_overage');
    expect(overage).toMatchObject({ reason: 'devin_overage', jobs: 1, rows: 1 });
    const billing = fold.cells.find((c) => c.cellKey === 'devin_billing');
    expect(billing).toMatchObject({ reason: 'devin_billing', jobs: 1, rows: 1 });
    const quota = fold.cells.find((c) => c.cellKey === 'devin_weekly_quota');
    expect(quota).toMatchObject({ reason: 'devin_weekly_quota', jobs: 1, rows: 1 });
    const exhausted = fold.cells.find((c) => c.cellKey === 'devin_acu_exhausted');
    expect(exhausted).toMatchObject({ reason: 'devin_acu_exhausted', jobs: 0, rows: 1, invalidJobs: 1 });
    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ reason: null, rows: 4 });
    // Samples are bounded at three; all four drift bodies still count as rows.
    expect(drift!.samples).toEqual([
      'reason=devin_overage job=RQ-D-1 extra',
      'reason=Devin_Overage job=RQ-D-1',
      'reason=devin_overage job=bad!job',
    ]);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(3);
  });

  it('tracks distinct jobs, repeat jobs, invalid-job episodes and first/last seen bounds per cell', () => {
    const rows = [
      OVERAGE('RQ-D-1', 9_000_000),
      OVERAGE('RQ-D-1', 8_000_000), // same job tripping the classifier twice: rows 2, jobs 1
      OVERAGE('RQ-D-2', DAY + 100_000),
      OVERAGE('RQ-D-3._x', 2 * DAY + 200_000),
      OVERAGE('RQ-D-3._x', 2 * DAY + 300_000), // second episode for RQ-D-3._x
      INVALID_JOB('devin_overage', 3 * DAY + 400_000),
    ].join('\n');
    const fold = foldDevinStopEvents(rows, NOW_MS, DEVIN_STOP_WINDOW_HOURS);
    const overage = fold.cells.find((c) => c.cellKey === 'devin_overage')!;
    expect(overage).toMatchObject({ rows: 6, jobs: 3, days: 4, repeatJobs: 2, invalidJobs: 1 });
    expect(overage.examples.length).toBeLessThanOrEqual(3);
    // Most-recorded jobs lead the examples.
    expect(overage.examples[0]).toBe('RQ-D-1');
    expect(overage.firstSeen).not.toBeNull();
    expect(overage.lastSeen).not.toBeNull();
    expect(overage.firstSeen! < overage.lastSeen!).toBe(true);
  });

  it('bounds drift samples and ignores rows outside the window', () => {
    const rows = [
      `${stamp(9_000_000)} DEVIN_STOP reason=x job=y drifted body one`,
      `${stamp(3_600_000)} DEVIN_STOP reason=x job=y drifted body two`,
      `${stamp(3_700_000)} DEVIN_STOP reason=x job=y drifted body one`,
      `${stamp(DEVIN_STOP_WINDOW_HOURS * 3_600_000 + 60_000)} DEVIN_STOP reason=devin_overage job=RQ-OLD`, // outside window
    ].join('\n');
    const fold = foldDevinStopEvents(rows, NOW_MS, DEVIN_STOP_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.rows).toBe(3);
    expect(drift.samples).toEqual(['reason=x job=y drifted body one', 'reason=x job=y drifted body two']);
    expect(fold.cells.find((c) => c.cellKey === 'devin_overage')).toBeUndefined();
  });
});

describe('devinStopCells', () => {
  it('emits every cell at the recorded-episode bar across distinct UTC days', () => {
    const rows = [
      // Two overage episodes across 2 days — each row is a whole fleet stop.
      ...series((i, ago) => OVERAGE(`RQ-D-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
      // Two billing episodes across 2 days.
      ...series((i, ago) => BILLING(`RQ-B-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
      // Two drift rows across 2 days.
      ...series((_i, ago) => `${stamp(ago)} DEVIN_STOP some drifted verdict`, DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
    ];
    const cells = devinStopCells(foldDevinStopEvents(rows.join('\n'), NOW_MS, DEVIN_STOP_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['devin_billing', 'devin_overage', 'fleet:unrecognized']);
  });

  it('does not emit below the episode or day bars', () => {
    // One episode is an incident, not a pattern.
    const single = [OVERAGE('RQ-D-1', 3_600_000)];
    expect(devinStopCells(foldDevinStopEvents(single.join('\n'), NOW_MS, DEVIN_STOP_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough episodes, one UTC day only.
    const oneDay = [
      OVERAGE('RQ-D-1', 3_600_000),
      OVERAGE('RQ-D-2', 3_700_000),
      OVERAGE('RQ-D-3', 3_800_000),
    ];
    expect(devinStopCells(foldDevinStopEvents(oneDay.join('\n'), NOW_MS, DEVIN_STOP_WINDOW_HOURS))).toEqual([]);
  });
});

describe('devinStopBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'devin-stop-backlog-'));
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

  it('emits an item for recurring overage stops and names the recorded reason', async () => {
    const rows = series((i, ago) => OVERAGE(`RQ-D-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS);
    const dir = await runsDir('runs-overage', rows);
    const items = await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'devin-stop' });
    expect(item!.id).toMatch(/^fleet-devin-stop-[0-9a-f]{16}$/);
    expect(item!.title).toContain('overage');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('DEVIN_STOP');
    expect(item!.prompt).toContain('devin_overage');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('DEVIN_STOP');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for a reason outside the documented vocabulary', async () => {
    const rows = series((i, ago) => stopLine('devin_new_reason', `RQ-N-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS);
    const dir = await runsDir('runs-newreason', rows);
    const items = await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('devin_new_reason');
    expect(items[0]!.prompt).toContain('devin_new_reason');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits an item for unrecognized stop drift', async () => {
    const rows = series((_i, ago) => `${stamp(ago)} DEVIN_STOP some drifted verdict`, DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS);
    const dir = await runsDir('runs-drift', rows);
    const items = await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('some drifted verdict');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A single stop episode is an incident, not a pattern.
    const quiet = [OVERAGE('RQ-D-1', 3_600_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Episodes below the distinct-day bar.
    const oneDay = [OVERAGE('RQ-D-1', 3_600_000), OVERAGE('RQ-D-2', 3_700_000), OVERAGE('RQ-D-3', 3_800_000)];
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await devinStopBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await devinStopBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series((i, ago) => OVERAGE(`RQ-D-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(DEVIN_STOP_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await devinStopBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series((i, ago) => OVERAGE(`RQ-D-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
      ...series((i, ago) => BILLING(`RQ-B-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
      ...series((_i, ago) => `${stamp(ago)} DEVIN_STOP some drifted verdict`, DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await devinStopBacklogItems(opts);
    const second = await devinStopBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await devinStopBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends devin-stop items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), series((i, ago) => OVERAGE(`RQ-D-${i}`, ago), DEVIN_STOP_MIN_ROWS, DEVIN_STOP_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-devin-stop-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-devin-stop-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-devin-stop-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
