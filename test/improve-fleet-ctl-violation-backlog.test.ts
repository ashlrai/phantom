import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fleetCtlViolationBacklogItems,
  fleetCtlViolationCells,
  FLEET_CTL_VIOLATION_MIN_DAYS,
  FLEET_CTL_VIOLATION_MIN_ROWS,
  FLEET_CTL_VIOLATION_TAIL_BYTES,
  FLEET_CTL_VIOLATION_WINDOW_HOURS,
  foldFleetCtlViolationEvents,
} from '../src/core/improve/fleet-ctl-violation-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One tighten-only violation line in the writer's shape (dispatchd.py verify_tighten_only → runs-root dispatch-events.log). */
function violationLine(body: string, msAgo: number): string {
  return `${stamp(msAgo)} FLEET_CTL_VIOLATION ${body}`;
}

const HARD_CAP = (lane: string, now: string, before: string, msAgo: number) => violationLine(`${lane} hard_cap ${now} > ${before}`, msAgo);
const OVER_CAP = (lane: string, field: string, val: string, cap: string, msAgo: number) => violationLine(`${lane} ${field} ${val} > hard_cap ${cap}`, msAgo);
const EFFECTIVE_OVER = (lane: string, eff: string, target: string, msAgo: number) => violationLine(`${lane} effective_target ${eff} > target ${target}`, msAgo);

/**
 * n violation rows for one body spread across `days` distinct UTC
 * days ending today — the recurring shape a persistent drift produces.
 */
function series(bodyFor: (i: number) => string, days: number, rowsPerDay: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rowsPerDay; i++) {
      rows.push(violationLine(bodyFor(d * 100 + i), d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('foldFleetCtlViolationEvents', () => {
  it('keeps valid rows around an invalid calendar date', () => {
    const a = HARD_CAP('devin', '12', '10', 3_600_000);
    const b = HARD_CAP('claude', '9', '8', 7_200_000);
    const expected = foldFleetCtlViolationEvents([a, b].join('\n'), NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS);
    const bad = '2026-13-01 12:00:00 FLEET_CTL_VIOLATION devin hard_cap 12 > 10';
    const actual = foldFleetCtlViolationEvents([a, bad, b].join('\n'), NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS);
    expect(actual).toEqual({ ...expected, malformedLines: expected.malformedLines + 1 });
  });

  it('keeps only in-window FLEET_CTL_VIOLATION rows whose bodies parse under the three pinned shapes', () => {
    const rows = [
      HARD_CAP('devin', '12', '10', 3_600_000),
      OVER_CAP('claude', 'target', '14', '8', 7_200_000),
      OVER_CAP('claude', 'ceiling', '9', '8', 7_300_000),
      EFFECTIVE_OVER('omlx', '6', '4', 5_000_000),
      HARD_CAP('devin', 'None', '10', FLEET_CTL_VIOLATION_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      HARD_CAP('devin', '12', '10', -3_600_000), // future timestamp
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} FLEET_CTL_VIOLATION devin some future violation shape`, // drift
      `${stamp(3_600_000)} FLEET_CTL_VIOLATION `, // verb with an empty body — drift '(none)'
      `${stamp(3_600_000)} FLEET_CTL_VIOLATION`, // bare verb, no trailing space — not the event, skipped
      `${stamp(3_600_000)} FLEET_CTL_VIOLATION bad!lane hard_cap 12 > 10`, // lane fails shape — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldFleetCtlViolationEvents(rows, NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS);
    const cap = fold.cells.find((c) => c.cellKey === 'hard-cap:devin');
    expect(cap).toMatchObject({ kind: 'hard-cap', lane: 'devin', field: null, rows: 1 });
    expect(cap!.samples).toEqual(['devin hard_cap 12 > 10']);
    const overTarget = fold.cells.find((c) => c.cellKey === 'over-cap:target:claude');
    expect(overTarget).toMatchObject({ kind: 'over-cap', lane: 'claude', field: 'target', rows: 1 });
    const overCeiling = fold.cells.find((c) => c.cellKey === 'over-cap:ceiling:claude');
    expect(overCeiling).toMatchObject({ field: 'ceiling', rows: 1 });
    const eff = fold.cells.find((c) => c.cellKey === 'effective-over-target:omlx');
    expect(eff).toMatchObject({ kind: 'effective-over-target', lane: 'omlx', rows: 1 });
    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'unrecognized');
    expect(drift).toMatchObject({ kind: 'unrecognized', lane: null, rows: 2 });
    expect(drift!.samples).toContain('devin some future violation shape');
    expect(drift!.samples).toContain('(none)');
    expect(drift!.lanes).toEqual(['devin']);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(2);
  });

  it('splits over-cap cells by field — target, effective_target and ceiling are different drift', () => {
    const rows = [
      OVER_CAP('devin', 'target', '14', '10', 3_600_000),
      OVER_CAP('devin', 'effective_target', '12', '10', 7_200_000),
      OVER_CAP('devin', 'ceiling', '11', '10', 5_000_000),
    ].join('\n');
    const fold = foldFleetCtlViolationEvents(rows, NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS);
    const keys = fold.cells.map((c) => c.cellKey).sort();
    expect(keys).toEqual(['over-cap:ceiling:devin', 'over-cap:effective_target:devin', 'over-cap:target:devin']);
  });

  it('tallies rows and distinct UTC days per cell with bounded samples', () => {
    const rows = [
      HARD_CAP('devin', '12', '10', 3_600_000),
      HARD_CAP('devin', '14', '10', 7_200_000),
      HARD_CAP('devin', '12', '10', DAY + 100_000),
      HARD_CAP('codex-personal', 'None', '32', 4_000_000),
    ].join('\n');
    const fold = foldFleetCtlViolationEvents(rows, NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS);
    const devin = fold.cells.find((c) => c.cellKey === 'hard-cap:devin')!;
    expect(devin).toMatchObject({ rows: 3, days: 2 });
    expect(devin.samples).toEqual(['devin hard_cap 12 > 10', 'devin hard_cap 14 > 10']);
    const codex = fold.cells.find((c) => c.cellKey === 'hard-cap:codex-personal')!;
    expect(codex.rows).toBe(1);
    expect(codex.firstSeen).not.toBeNull();
  });
});

describe('fleetCtlViolationCells', () => {
  it('emits on the recurring bars: enough rows across enough distinct UTC days', () => {
    const rows = [
      ...series((i) => `devin hard_cap ${10 + (i % 3)} > 10`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS),
      ...series((i) => `claude target ${8 + (i % 2)} > hard_cap 8`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS),
    ];
    const cells = fleetCtlViolationCells(foldFleetCtlViolationEvents(rows.join('\n'), NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS));
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['hard-cap:devin', 'over-cap:target:claude']);
  });

  it('does not emit below the row or day bars', () => {
    // Under the row bar: two violations is an ordinary bad day.
    const few = [HARD_CAP('devin', '12', '10', 3_600_000), HARD_CAP('devin', '13', '10', DAY + 100_000)];
    expect(fleetCtlViolationCells(foldFleetCtlViolationEvents(few.join('\n'), NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough rows, one UTC day only.
    const oneDay = series(() => 'devin hard_cap 12 > 10', 1, FLEET_CTL_VIOLATION_MIN_ROWS + 2);
    expect(fleetCtlViolationCells(foldFleetCtlViolationEvents(oneDay.join('\n'), NOW_MS, FLEET_CTL_VIOLATION_WINDOW_HOURS))).toEqual([]);
  });
});

describe('fleetCtlViolationBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'fleet-ctl-violation-backlog-'));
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

  it('emits an item for a lane whose hard-cap violations recur across days', async () => {
    const rows = series((i) => `devin hard_cap ${10 + (i % 3)} > 10`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS);
    const dir = await runsDir('runs-cap', rows);
    const items = await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'ctl-violation' });
    expect(item!.id).toMatch(/^fleet-ctl-violation-[0-9a-f]{16}$/);
    expect(item!.title).toContain('devin');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('FLEET_CTL_VIOLATION');
    expect(item!.prompt).toContain('verify_tighten_only');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('fleet-controller.jsonl');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits items per violation kind and names the over-cap field', async () => {
    const rows = [
      ...series((i) => `claude target ${8 + (i % 2)} > hard_cap 8`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS),
      ...series((i) => `omlx effective_target ${4 + (i % 2)} > target 3`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS),
    ];
    const dir = await runsDir('runs-kinds', rows);
    const items = await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    const over = items.find((i) => i.title.includes('sits above its hard cap'))!;
    expect(over.prompt).toContain('sits above hard_cap');
    const eff = items.find((i) => i.title.includes('effective target exceeds'))!;
    expect(eff.prompt).toContain('effective_target');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits an item for unrecognized violation drift', async () => {
    const rows = series(() => 'devin a fourth check nobody shipped', FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS);
    const dir = await runsDir('runs-drift', rows);
    const items = await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('a fourth check nobody shipped');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of violations is an ordinary bad day, not a pattern.
    const quiet = [HARD_CAP('devin', '12', '10', 3_600_000), OVER_CAP('claude', 'target', '14', '8', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Violations below the distinct-day bar.
    const oneDay = series(() => 'devin hard_cap 12 > 10', 1, FLEET_CTL_VIOLATION_MIN_ROWS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    expect(await fleetCtlViolationBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await fleetCtlViolationBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series((i) => `devin hard_cap ${10 + (i % 3)} > 10`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(FLEET_CTL_VIOLATION_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await fleetCtlViolationBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series((i) => `devin hard_cap ${10 + (i % 3)} > 10`, 2, 2),
      ...series((i) => `claude target ${8 + (i % 2)} > hard_cap 8`, 2, 2),
      ...series((i) => `omlx effective_target ${4 + (i % 2)} > target 3`, 2, 2),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await fleetCtlViolationBacklogItems(opts);
    const second = await fleetCtlViolationBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await fleetCtlViolationBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends violation items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), series((i) => `devin hard_cap ${10 + (i % 3)} > 10`, FLEET_CTL_VIOLATION_MIN_DAYS, FLEET_CTL_VIOLATION_MIN_ROWS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-ctl-violation-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-ctl-violation-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-ctl-violation-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
