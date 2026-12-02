import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldLaneCapacityEvents,
  laneCapacityBacklogItems,
  laneCapacityCells,
  LANE_CAPACITY_MIN_DAYS,
  LANE_CAPACITY_MIN_ROWS,
  LANE_CAPACITY_WINDOW_HOURS,
} from '../src/core/improve/lane-capacity-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One paced SLOTS line in the writer's shape (claude-api credit-burn plan move). */
function pacedLine(lane: string, from: number, to: number, pool: string, need: string, msAgo: number): string {
  return `${stamp(msAgo)} SLOTS ${lane} ${from}->${to} paced (pool=${pool} need=$${need}/h)`;
}

/** One seen SLOTS line in the writer's shape (rate_limit/usage_limit halving). */
function seenLine(lane: string, from: number, to: number, kind: string, job: string, msAgo: number): string {
  return `${stamp(msAgo)} SLOTS ${lane} ${from}->${to} ${kind} seen (${job})`;
}

/** One ramp SLOTS line in the writer's shape (free-memory/swap recovery step). */
function rampLine(lane: string, from: number, to: number, free: string, swap: string, msAgo: number): string {
  return `${stamp(msAgo)} SLOTS ${lane} ${from}->${to} (free=${free}% swap=${swap}G)`;
}

/** One devin step-down SLOTS line in the writer's shape. */
function devinStepLine(from: number, to: number, nonPr: number, lastN: number, msAgo: number): string {
  return `${stamp(msAgo)} SLOTS devin ${from}->${to} step-down (${nonPr} of last ${lastN} without PR)`;
}

/** One disk-gate halve SLOTS line in the writer's shape. */
function diskHalveLine(lane: string, from: number, to: number, msAgo: number): string {
  return `${stamp(msAgo)} SLOTS ${lane} ${from}->${to} disk gate halve`;
}

let jobSeq = 0;
const job = (prefix = 'RQ-J'): string => `${prefix}-${(jobSeq++).toString(16).padStart(6, '0')}`;

describe('foldLaneCapacityEvents', () => {
  it('keeps only in-window SLOTS rows whose bodies validate, folding each detail', () => {
    const j1 = job();
    const rows = [
      pacedLine('claude-api', 4, 2, 'pro', '12.5', 3_600_000),
      seenLine('codex-personal', 6, 3, 'rate_limit', j1, 7_200_000),
      rampLine('claude', 3, 5, '62', '1.5', 5_000_000),
      devinStepLine(8, 6, 4, 10, 4_000_000),
      diskHalveLine('omlx', 4, 2, 4_500_000),
      seenLine('claude', 5, 2, 'usage_limit', job(), LANE_CAPACITY_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      seenLine('claude', 5, 2, 'rate_limit', job(), -3_600_000), // future timestamp
      `${stamp(3_600_000)} ROUTE claude->codex`, // other event kind: ignored, not malformed
      `${stamp(3_600_000)} LANE_HOLD codex credits exhausted`, // sibling feed's evidence
      `${stamp(3_600_000)} SLOTS codex 4->2 model_capacity seen (${job()})`, // off-vocabulary seen kind: drift cell
      `${stamp(3_600_000)} SLOTS lane! 4->2 rate_limit seen (${job()})`, // off-shape lane: malformed
      `${stamp(3_600_000)} SLOTS codex 4->2 rate_limit seen (job!)`, // off-shape job: malformed
      `${stamp(3_600_000)} SLOTS codex 4->2 rate_limit seen ()`, // empty job: drift cell
      `${stamp(3_600_000)} SLOTS codex 4->x rate_limit seen (${job()})`, // non-integer transition: drift cell
      `${stamp(3_600_000)} SLOTS codex 4->2 some_new_tail`, // unknown SLOTS tail: drift cell
      `${stamp(3_600_000)} SLOTS devin 8->6 step-down (4 of last 10 without PR) extra`, // trailing junk: drift cell
      `${stamp(3_600_000)} SLOTS`, // bare verb: malformed
      `${stamp(3_600_000)} SLOTS   `, // whitespace body: malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`,
      '',
    ].join('\n');
    const fold = foldLaneCapacityEvents(rows, NOW_MS, LANE_CAPACITY_WINDOW_HOURS);
    const keys = fold.cells.map((c) => c.cellKey).sort();
    expect(keys).toEqual([
      'claude-api:paced',
      'codex-personal:rate-limit',
      'devin:devin-step',
      'fleet:unrecognized',
      'omlx:disk-halve',
    ]);
    const paced = fold.cells.find((c) => c.cellKey === 'claude-api:paced')!;
    expect(paced.detail).toBe('paced');
    expect(paced.lane).toBe('claude-api');
    expect(paced.pairs).toEqual([{ text: '4->2', count: 1 }]);
    const seen = fold.cells.find((c) => c.cellKey === 'codex-personal:rate-limit')!;
    expect(seen.jobs).toBe(1);
    expect(seen.examples).toEqual([j1]);
    const step = fold.cells.find((c) => c.cellKey === 'devin:devin-step')!;
    expect(step.lane).toBe('devin');
    expect(step.jobs).toBe(0);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.samples.length).toBeGreaterThanOrEqual(3);
    expect(drift.lane).toBeNull();
    // The ramp row folded as per-lane context, never a cell.
    expect(fold.cells.some((c) => c.cellKey.endsWith(':ramp'))).toBe(false);
    expect(fold.laneRamps.get('claude')).toBe(1);
    expect(fold.cells.some((c) => c.lane === 'claude')).toBe(false);
    expect(fold.malformedLines).toBeGreaterThanOrEqual(5);
  });

  it('attaches each lane\'s in-window ramp tally to its throttling cells as context', () => {
    const rows = [
      rampLine('codex', 3, 5, '62', '1.5', DAY),
      rampLine('codex', 5, 7, '64', '1.2', 2 * DAY),
      seenLine('codex', 7, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 3, 1, 'rate_limit', job(), 2 * DAY),
      seenLine('codex', 1, 0, 'rate_limit', job(), 3 * DAY),
      // A ramp for a lane with no throttling cell stays context, never evidence.
      rampLine('devin', 6, 8, '70', '0.4', DAY),
    ].join('\n');
    const fold = foldLaneCapacityEvents(rows, NOW_MS, LANE_CAPACITY_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'codex:rate-limit')!;
    expect(cell.ramps).toBe(2);
    expect(fold.laneRamps.get('devin')).toBe(1);
  });

  it('tallies the second dimension: recorded target transitions per cell', () => {
    const rows = [
      diskHalveLine('omlx', 8, 4, DAY),
      diskHalveLine('omlx', 4, 2, 2 * DAY),
      diskHalveLine('omlx', 8, 4, 3 * DAY),
      pacedLine('claude-api', 6, 3, 'pro', '9.0', DAY),
      pacedLine('claude-api', 3, 6, 'pro', '14.0', 2 * DAY),
    ].join('\n');
    const fold = foldLaneCapacityEvents(rows, NOW_MS, LANE_CAPACITY_WINDOW_HOURS);
    const halve = fold.cells.find((c) => c.cellKey === 'omlx:disk-halve')!;
    expect(halve.pairs).toEqual([
      { text: '8->4', count: 2 },
      { text: '4->2', count: 1 },
    ]);
    const pace = fold.cells.find((c) => c.cellKey === 'claude-api:paced')!;
    expect(pace.pairs.map((p) => p.text).sort()).toEqual(['3->6', '6->3']);
  });
});

describe('laneCapacityCells', () => {
  it('emits a seen-kind cell only at the distinct-jobs-plus-days bars', () => {
    // Two distinct jobs on two days: below the jobs bar.
    const under = [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
    ].join('\n');
    expect(laneCapacityCells(foldLaneCapacityEvents(under, NOW_MS, LANE_CAPACITY_WINDOW_HOURS))).toEqual([]);

    // Three rows but only one distinct job across three days: one job's
    // repeated fresh-limit markers are not recurrence (the .seen marker is
    // per job+class, so this shape is journal-level noise, not writer output).
    const oneJob = job();
    const stuck = [
      seenLine('codex', 6, 3, 'rate_limit', oneJob, DAY),
      seenLine('codex', 6, 3, 'rate_limit', oneJob, 2 * DAY),
      seenLine('codex', 6, 3, 'rate_limit', oneJob, 3 * DAY),
    ].join('\n');
    expect(laneCapacityCells(foldLaneCapacityEvents(stuck, NOW_MS, LANE_CAPACITY_WINDOW_HOURS))).toEqual([]);

    // Enough distinct jobs across enough days clears both bars.
    const rows = [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
      seenLine('codex', 3, 1, 'rate_limit', job(), 2 * DAY + 3_600_000),
      seenLine('codex', 1, 0, 'usage_limit', job(), 3 * DAY),
    ];
    const cells = laneCapacityCells(foldLaneCapacityEvents(rows.join('\n'), NOW_MS, LANE_CAPACITY_WINDOW_HOURS));
    // rate_limit and usage_limit are separate cells; rate-limit has 3 jobs/3 rows.
    const rate = cells.find((c) => c.cellKey === 'codex:rate-limit')!;
    expect(rate.jobs).toBe(3);
    expect(rate.rows).toBe(3);
    expect(rate.days).toBeGreaterThanOrEqual(LANE_CAPACITY_MIN_DAYS);
    // usage-limit has a single job: below its bar, no cell.
    expect(cells.some((c) => c.cellKey === 'codex:usage-limit')).toBe(false);
  });

  it('emits lane-level details and the drift cell on rows across the day bar', () => {
    // devin-step carries no job attribution: three rows across two days.
    const step = [
      devinStepLine(8, 6, 4, 10, DAY),
      devinStepLine(6, 4, 4, 10, 2 * DAY),
      devinStepLine(4, 2, 5, 10, 2 * DAY + 3_600_000),
    ].join('\n');
    const stepCells = laneCapacityCells(foldLaneCapacityEvents(step, NOW_MS, LANE_CAPACITY_WINDOW_HOURS));
    expect(stepCells.map((c) => c.cellKey)).toEqual(['devin:devin-step']);
    expect(stepCells[0]!.rows).toBeGreaterThanOrEqual(LANE_CAPACITY_MIN_ROWS);

    // Two step-downs on one day: below the day bar.
    const quiet = [devinStepLine(8, 6, 4, 10, DAY), devinStepLine(6, 4, 4, 10, DAY + 3_600_000)].join('\n');
    expect(laneCapacityCells(foldLaneCapacityEvents(quiet, NOW_MS, LANE_CAPACITY_WINDOW_HOURS))).toEqual([]);

    // Drift bodies: rows bar even when the bodies name no parseable job.
    const drift = [
      `${stamp(DAY)} SLOTS`, // bare verb: malformed, never a cell
      `${stamp(DAY)} SLOTS codex 4->2 brand_new_tail`,
      `${stamp(DAY)} SLOTS omlx 4->2 disk gate grow`,
      `${stamp(2 * DAY)} SLOTS codex 4->2 yet another shape`,
      `${stamp(2 * DAY)} SLOTS codex 4->2 model_capacity seen (${job()})`,
    ].join('\n');
    const driftCells = laneCapacityCells(foldLaneCapacityEvents(drift, NOW_MS, LANE_CAPACITY_WINDOW_HOURS));
    expect(driftCells.map((c) => c.cellKey)).toEqual(['fleet:unrecognized']);
    expect(driftCells[0]!.rows).toBe(4);
  });

  it('orders cells by recorded volume descending with a stable key tiebreak', () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => diskHalveLine('omlx', 8, 4, (i + 1) * DAY)),
      diskHalveLine('omlx', 4, 2, 4 * DAY),
      ...Array.from({ length: 3 }, (_, i) => devinStepLine(8, 6, 4, 10, (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => pacedLine('claude-api', 6, 3, 'pro', '9.0', (i + 1) * DAY)),
    ].join('\n');
    const cells = laneCapacityCells(foldLaneCapacityEvents(rows, NOW_MS, LANE_CAPACITY_WINDOW_HOURS));
    // disk-halve leads on row count; devin-step and paced tie and the cell
    // key breaks the tie alphabetically.
    expect(cells.map((c) => c.cellKey)).toEqual(['omlx:disk-halve', 'claude-api:paced', 'devin:devin-step']);
    const again = laneCapacityCells(foldLaneCapacityEvents(rows, NOW_MS, LANE_CAPACITY_WINDOW_HOURS));
    expect(again.map((c) => c.cellKey)).toEqual(cells.map((c) => c.cellKey));
  });
});

describe('laneCapacityBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'lane-capacity-backlog-'));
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

  it('emits an item for a seen-kind halving pattern that recurs across distinct jobs and days', async () => {
    const rows = [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
      seenLine('codex', 3, 1, 'rate_limit', job(), 2 * DAY + 3_600_000),
      seenLine('codex', 1, 0, 'rate_limit', job(), 3 * DAY),
      // A same-lane ramp is quoted as context, never its own evidence.
      rampLine('codex', 0, 2, '55', '2.0', DAY),
    ];
    const dir = await runsDir('runs-seen', rows);
    const items = await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'lane-capacity' });
    expect(item!.id).toMatch(/^fleet-lane-capacity-[0-9a-f]{16}$/);
    expect(item!.title).toContain('codex');
    expect(item!.title).toContain('rate limits');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('SLOTS');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('rate_limit');
    expect(item!.prompt).toContain('recovery ramp');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits items for lane-level details and the drift cell', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => devinStepLine(8, 6, 4, 10, (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => diskHalveLine('omlx', 8, 4, (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => pacedLine('claude-api', 6, 3, 'pro', '9.0', (i + 1) * DAY)),
      `${stamp(DAY)} SLOTS codex 4->2 brand_new_tail`,
      `${stamp(2 * DAY)} SLOTS codex 4->2 yet another shape`,
      `${stamp(3 * DAY)} SLOTS codex 4->2 model_capacity seen (${job()})`,
    ];
    const dir = await runsDir('runs-families', rows);
    const items = await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(4);
    for (const item of items) {
      expect(item.id.startsWith('fleet-lane-capacity-')).toBe(true);
      expect(validBacklogItem(item)).not.toBeNull();
    }
    const prompts = items.map((i) => i.prompt).join('\n');
    expect(prompts).toContain('devin');
    expect(prompts).toContain('step-down');
    expect(prompts).toContain('disk gate halve');
    expect(prompts).toContain('paced');
    expect(prompts).toContain('brand_new_tail');
    expect(prompts).toContain('slots.json');
  });

  it('emits nothing for missing evidence, another repository, or below-bar activity', async () => {
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of halvings on one day is ordinary churn, not a pattern.
    const quiet = [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY + 3_600_000),
    ];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Lane-level churn on one day stays below the day bar too.
    const churn = [devinStepLine(8, 6, 4, 10, DAY), devinStepLine(6, 4, 4, 10, DAY + 3_600_000), devinStepLine(4, 2, 5, 10, DAY + 7_200_000)];
    const dirChurn = await runsDir('runs-churn', churn);
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirChurn, now: NOW })).toEqual([]);

    // Ramps alone never emit — designed recovery is context, not evidence.
    const rampsOnly = [rampLine('codex', 3, 5, '62', '1.5', DAY), rampLine('codex', 5, 7, '64', '1.2', 2 * DAY), rampLine('codex', 7, 9, '66', '1.0', 3 * DAY)];
    const dirRamps = await runsDir('runs-ramps', rampsOnly);
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirRamps, now: NOW })).toEqual([]);

    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirChurn, now: NOW })).toEqual([]);
    expect(await laneCapacityBacklogItems({ repo: '', runsDir: dirChurn, now: NOW })).toEqual([]);
  });

  it('reads the queue candidate path never — only the runs-root journal', async () => {
    // A queue/dispatch-events.log with the same verbs is a different stream.
    const queueDir = join(home, 'runs-queue');
    await mkdir(join(queueDir, 'queue'), { recursive: true });
    await writeFile(join(queueDir, 'queue', 'dispatch-events.log'), [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
      seenLine('codex', 3, 1, 'rate_limit', job(), 3 * DAY),
    ].join('\n') + '\n');
    expect(await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: queueDir, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = [
      seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
      seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
      seenLine('codex', 3, 1, 'rate_limit', job(), 3 * DAY),
    ];
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(9 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await laneCapacityBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => seenLine('codex', 6, 3, 'rate_limit', job(), (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => seenLine('codex', 3, 1, 'usage_limit', job(), (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => devinStepLine(8, 6, 4, 10, (i + 1) * DAY)),
      ...Array.from({ length: 3 }, (_, i) => diskHalveLine('omlx', 8, 4, (i + 1) * DAY)),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await laneCapacityBacklogItems(opts);
    const second = await laneCapacityBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await laneCapacityBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends lane-capacity items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), [
        seenLine('codex', 6, 3, 'rate_limit', job(), DAY),
        seenLine('codex', 6, 3, 'rate_limit', job(), 2 * DAY),
        seenLine('codex', 3, 1, 'rate_limit', job(), 3 * DAY),
      ].join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const capacityItems = first.items.filter((i) => i.id.startsWith('fleet-lane-capacity-'));
      expect(capacityItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(capacityItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-lane-capacity-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-lane-capacity-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
