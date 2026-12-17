import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REASSIGN_JOB_MIN_MOVES,
  REASSIGN_MIN_DAYS,
  REASSIGN_MIN_ROWS,
  REASSIGN_WINDOW_MS,
  foldReassignRows,
  parseReassignJournal,
  parseReassignLine,
  reassignBacklogItems,
  reassignCells,
} from '../src/core/improve/reassign-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** Fixed evaluation instant; fixture timestamps are ISO-8601 UTC like the writer's `at`. */
const NOW_MS = Date.parse('2026-11-26T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const iso = (ms: number): string => new Date(ms).toISOString();
const REPO = 'ashlrai/phantom';
const LANE = 'codex-personal';
const OTHER_LANE = 'jobs-lane';
const JOB = 'RQ-PHX-REASSIGN01';

let home: string;
let savedHome: string | undefined;
let savedRuns: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'reassign-backlog-'));
  savedHome = process.env['HOME'];
  savedRuns = process.env['ASHLR_RUNS_DIR'];
  process.env['HOME'] = home;
  delete process.env['ASHLR_RUNS_DIR'];
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  if (savedRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
  else process.env['ASHLR_RUNS_DIR'] = savedRuns;
  await rm(home, { recursive: true, force: true });
});

/** One audit line in the writer's exact shape — six tab-separated fields. */
function move(
  atMs: number,
  job: string,
  from: string,
  to: string,
  by = 'Phantom fleet reassign',
  reason = '',
): string {
  return `${iso(atMs)}\t${job}\t${from}\t${to}\t${by}\t${reason}`;
}

/** Write journal text to <home>/<runsDirName>/queue/reassign.log and return the runs dir. */
function writeJournal(lines: string[], runsDirName = '.ashlr-runs'): string {
  const dir = join(home, runsDirName, 'queue');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'reassign.log'), lines.join('\n') + '\n');
  return join(home, runsDirName);
}

/** Three confirmed moves out of one lane across two days — the lane-rescue bar. */
function recurringRescues(lane = LANE): string[] {
  return [
    move(NOW_MS - 2 * DAY, 'RQ-PHX-JOBAAA1', lane, OTHER_LANE, 'phm job', 'lane held'),
    move(NOW_MS - DAY - HOUR, 'RQ-PHX-JOBBBB2', lane, 'devin', 'Phantom desktop', 'quota wall'),
    move(NOW_MS - HOUR, 'RQ-PHX-JOBCCC3', lane, OTHER_LANE, 'phm job', ''),
  ];
}

/** Three confirmed moves of one job — the job-churn bar. */
function churnedJob(job = JOB): string[] {
  return [
    move(NOW_MS - 2 * DAY, job, LANE, OTHER_LANE, 'phm job', 'spec pin disagrees'),
    move(NOW_MS - DAY - HOUR, job, OTHER_LANE, 'devin', 'Phantom desktop', 'destination held'),
    move(NOW_MS - HOUR, job, 'devin', LANE, 'phm job', 'settled back'),
  ];
}

describe('parseReassignLine', () => {
  it('accepts the writer shape, including an empty reason and a same-lane rewrite', () => {
    const r = parseReassignLine(move(NOW_MS, JOB, LANE, OTHER_LANE, 'phm job', 'lane held'));
    expect(r).not.toBeNull();
    expect(r!.atMs).toBe(NOW_MS);
    expect(r!.utcDay).toBe('2026-11-26');
    expect(r!.job).toBe(JOB);
    expect(r!.fromLane).toBe(LANE);
    expect(r!.toLane).toBe(OTHER_LANE);
    expect(r!.actor).toBe('phm job');
    expect(r!.reason).toBe('lane held');

    const empty = parseReassignLine(move(NOW_MS, JOB, LANE, OTHER_LANE));
    expect(empty).not.toBeNull();
    expect(empty!.reason).toBe('');

    // The writer can journal fromLane === toLane: the move still rewrites
    // the lane column and spec pin when the market hint already named
    // the target — real churn evidence, not an off-contract line.
    const same = parseReassignLine(move(NOW_MS, JOB, LANE, LANE, 'phm job', 'column-only fix'));
    expect(same).not.toBeNull();
    expect(same!.fromLane).toBe(same!.toLane);
  });

  it('rejects off-contract lines: field count, timestamp, ids, lanes and text bounds', () => {
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby`)).toBeNull(); // 5 fields
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby\treason\textra`)).toBeNull(); // 7 fields
    expect(parseReassignLine(`not-a-date\t${JOB}\t${LANE}\t${OTHER_LANE}\tby\t`)).toBeNull();
    expect(parseReassignLine(`2026-11-26 12:00:00\t${JOB}\t${LANE}\t${OTHER_LANE}\tby\t`)).toBeNull(); // not canonical ISO
    expect(parseReassignLine(`${iso(NOW_MS)}\tbad job!\t${LANE}\t${OTHER_LANE}\tby\t`)).toBeNull();
    expect(parseReassignLine(`${iso(NOW_MS)}\t\t${LANE}\t${OTHER_LANE}\tby\t`)).toBeNull(); // empty job
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\tbad lane\t${OTHER_LANE}\tby\t`)).toBeNull();
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${'x'.repeat(65)}\tby\t`)).toBeNull();
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\t\t`)).toBeNull(); // empty actor
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\t${'a'.repeat(201)}\t`)).toBeNull();
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby\t${'r'.repeat(201)}`)).toBeNull();
    expect(parseReassignLine(`${iso(NOW_MS)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby\t\x01\x02`)).toBeNull(); // scrubs to nothing
    expect(parseReassignLine('')).toBeNull();
  });
});

describe('parseReassignJournal + foldReassignRows + reassignCells', () => {
  it('counts malformed lines and never guesses them', () => {
    const parsed = parseReassignJournal([
      move(NOW_MS - HOUR, JOB, LANE, OTHER_LANE),
      'garbage line',
      `${iso(NOW_MS - 2 * HOUR)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby`, // 5 fields
      '',
    ].join('\n'));
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.invalidRows).toBe(2);
  });

  it('emits a lane-rescue cell at the row/day bars with destinations, actors and reasons', () => {
    const parsed = parseReassignJournal(recurringRescues().join('\n'));
    const fold = foldReassignRows(parsed.rows, { nowMs: NOW_MS });
    const cells = reassignCells(fold);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.kind).toBe('lane-rescue');
    expect(cell.key).toBe(LANE);
    expect(cell.rows).toBe(REASSIGN_MIN_ROWS);
    expect(cell.days.length).toBeGreaterThanOrEqual(REASSIGN_MIN_DAYS);
    expect(cell.distinctJobs).toBe(3);
    expect(cell.jobs).toEqual(['RQ-PHX-JOBAAA1', 'RQ-PHX-JOBBBB2', 'RQ-PHX-JOBCCC3']);
    expect(cell.destinations).toEqual([[OTHER_LANE, 2], ['devin', 1]]);
    expect(cell.actors.map(([a]) => a)).toEqual(['phm job', 'Phantom desktop']);
    expect(cell.reasons.map(([r]) => r)).toContain('lane held');
    expect(cell.chain).toBeNull();
    expect(cell.records).toBe(3);
    expect(cell.context).toBe(0);
  });

  it('suppresses lane-rescue cells below the bars: one day or too few rows', () => {
    // Three rows, all on one UTC day.
    const sameDay = [
      move(NOW_MS - 3 * HOUR, 'RQ-PHX-J1', LANE, OTHER_LANE),
      move(NOW_MS - 2 * HOUR, 'RQ-PHX-J2', LANE, OTHER_LANE),
      move(NOW_MS - HOUR, 'RQ-PHX-J3', LANE, OTHER_LANE),
    ].join('\n');
    const fold = foldReassignRows(parseReassignJournal(sameDay).rows, { nowMs: NOW_MS });
    expect(reassignCells(fold)).toHaveLength(0);
    // Two rows across two days.
    const two = [
      move(NOW_MS - 2 * DAY, 'RQ-PHX-J1', LANE, OTHER_LANE),
      move(NOW_MS - HOUR, 'RQ-PHX-J2', LANE, OTHER_LANE),
    ].join('\n');
    expect(reassignCells(foldReassignRows(parseReassignJournal(two).rows, { nowMs: NOW_MS }))).toHaveLength(0);
  });

  it('emits a job-churn cell at the move bar and quotes the recorded chain', () => {
    const parsed = parseReassignJournal(churnedJob().join('\n'));
    const fold = foldReassignRows(parsed.rows, { nowMs: NOW_MS });
    const cells = reassignCells(fold);
    const churn = cells.find((c) => c.kind === 'job-churn');
    expect(churn).toBeDefined();
    expect(churn!.key).toBe(JOB);
    expect(churn!.rows).toBe(REASSIGN_JOB_MIN_MOVES);
    expect(churn!.chain).toEqual([
      `${LANE}->${OTHER_LANE}`,
      `${OTHER_LANE}->devin`,
      `devin->${LANE}`,
    ]);
    expect(churn!.reasons.map(([r]) => r)).toContain('spec pin disagrees');
  });

  it('emits a job-churn cell on a lane revisit at two moves', () => {
    // Literal ping-pong needs no day bar: A->B then B->A revisits A.
    const pingPong = [
      move(NOW_MS - DAY, JOB, LANE, OTHER_LANE),
      move(NOW_MS - HOUR, JOB, OTHER_LANE, LANE),
    ].join('\n');
    const cells = reassignCells(foldReassignRows(parseReassignJournal(pingPong).rows, { nowMs: NOW_MS }));
    expect(cells).toHaveLength(1);
    expect(cells[0]!.kind).toBe('job-churn');
    expect(cells[0]!.rows).toBe(2);

    // Two moves that never revisit a lane stay context — a job moved
    // twice through fresh lanes is correction, not churn.
    const fresh = [
      move(NOW_MS - DAY, JOB, LANE, OTHER_LANE),
      move(NOW_MS - HOUR, JOB, OTHER_LANE, 'devin'),
    ].join('\n');
    expect(reassignCells(foldReassignRows(parseReassignJournal(fresh).rows, { nowMs: NOW_MS }))).toHaveLength(0);
  });

  it('counts single corrections as context and keeps both cell kinds independent', () => {
    const lines = [
      ...recurringRescues(LANE),
      ...churnedJob(),
      move(NOW_MS - 3 * HOUR, 'RQ-PHX-SOLO1', OTHER_LANE, 'devin', 'one-off'),
    ];
    const fold = foldReassignRows(parseReassignJournal(lines.join('\n')).rows, { nowMs: NOW_MS });
    const cells = reassignCells(fold);
    // lane-rescue on LANE (3 rows / 2 days), lane-rescue may also hit on
    // OTHER_LANE/devin from the churned job's moves — but job-churn on JOB
    // must be present; the solo move is context everywhere.
    expect(cells.some((c) => c.kind === 'job-churn' && c.key === JOB)).toBe(true);
    expect(cells.find((c) => c.kind === 'job-churn' && c.key === JOB)!.context).toBe(fold.lines - REASSIGN_JOB_MIN_MOVES);
    const laneCell = cells.find((c) => c.kind === 'lane-rescue' && c.key === LANE);
    expect(laneCell).toBeDefined();
    expect(laneCell!.records).toBe(fold.lines);
  });

  it('drops rows outside the window and marks truncated tails', () => {
    const old = move(NOW_MS - REASSIGN_WINDOW_MS - DAY, 'RQ-PHX-OLDJOB', LANE, OTHER_LANE);
    const lines = [...recurringRescues(), old].join('\n');
    const fold = foldReassignRows(parseReassignJournal(lines).rows, { nowMs: NOW_MS, truncated: true });
    expect(fold.outsideWindow).toBe(1);
    const cells = reassignCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.truncated).toBe(true);
    const full = reassignCells(foldReassignRows(parseReassignJournal(recurringRescues().join('\n')).rows, { nowMs: NOW_MS }));
    expect(full[0]!.truncated).toBe(false);
  });
});

describe('reassignBacklogItems', () => {
  it('emits items for recurring rescue and churn cells with stable ids', async () => {
    const runsDir = writeJournal([...recurringRescues(), ...churnedJob()]);
    const items = await reassignBacklogItems({ repo: REPO, runsDir, now: NOW });
    // recurringRescues: 3 moves out of LANE across 3 days; churnedJob adds
    // one more LANE-sourced move (4 rows) plus single rows out of
    // OTHER_LANE/devin — below the bars — and 3 moves of JOB. Exactly two
    // cells emit: lane-rescue on LANE and job-churn on JOB.
    expect(items).toHaveLength(2);
    const kinds = items.map((i) => i.area);
    expect(kinds).toContain('reassign-lane-rescue');
    expect(kinds).toContain('reassign-job-churn');
    for (const item of items) {
      expect(item.priority).toBe(3);
      expect(item.repo).toBe(REPO);
      expect(validBacklogItem(item)).not.toBeNull();
    }
    const rescue = items.find((i) => i.area === 'reassign-lane-rescue')!;
    const churn = items.find((i) => i.area === 'reassign-job-churn')!;
    expect(rescue.title).toContain(LANE);
    expect(rescue.prompt).toContain('confirmed move(s)');
    expect(rescue.prompt).toContain('lane held');
    expect(churn.title).toContain(JOB.slice(0, 30));
    expect(churn.prompt).toContain(`${LANE}->${OTHER_LANE}`);
    expect(churn.prompt).toContain('spec pin disagrees');

    // A refresh re-derives the same ids — appendUserBacklogItems adds nothing new.
    const again = await reassignBacklogItems({ repo: REPO, runsDir, now: NOW });
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('stays quiet on missing, empty and below-bar journals', async () => {
    expect(await reassignBacklogItems({ repo: REPO, runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = writeJournal([], 'empty-runs');
    expect(await reassignBacklogItems({ repo: REPO, runsDir: empty, now: NOW })).toEqual([]);
    // Healthy traffic only: two one-off corrections, no recurrence.
    const healthy = writeJournal([
      move(NOW_MS - 2 * DAY, 'RQ-PHX-J1', LANE, OTHER_LANE),
      move(NOW_MS - DAY, 'RQ-PHX-J2', OTHER_LANE, 'devin'),
      move(NOW_MS - HOUR, 'RQ-PHX-J3', 'devin', LANE),
    ], 'healthy-runs');
    expect(await reassignBacklogItems({ repo: REPO, runsDir: healthy, now: NOW })).toEqual([]);
  });

  it('emits only for the fleet repository and respects the repo gate', async () => {
    const runsDir = writeJournal(recurringRescues());
    expect(await reassignBacklogItems({ repo: 'ashlrai/other', runsDir, now: NOW })).toEqual([]);
    expect(await reassignBacklogItems({ repo: 'other', runsDir, now: NOW })).toEqual([]);
    expect(await reassignBacklogItems({ repo: '', runsDir, now: NOW })).toEqual([]);
    expect(await reassignBacklogItems({ repo: 'not a repo!!', runsDir, now: NOW })).toEqual([]);
    const items = await reassignBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('honors ASHLR_RUNS_DIR and homeDir resolution', async () => {
    const custom = join(home, 'custom-runs');
    mkdirSync(join(custom, 'queue'), { recursive: true });
    writeFileSync(join(custom, 'queue', 'reassign.log'), recurringRescues().join('\n') + '\n');
    process.env['ASHLR_RUNS_DIR'] = custom;
    expect(await reassignBacklogItems({ repo: REPO, now: NOW })).toHaveLength(1);
    delete process.env['ASHLR_RUNS_DIR'];
    const altHome = join(home, 'alt-home');
    mkdirSync(join(altHome, '.ashlr-runs', 'queue'), { recursive: true });
    writeFileSync(
      join(altHome, '.ashlr-runs', 'queue', 'reassign.log'),
      recurringRescues().join('\n') + '\n');
    expect(await reassignBacklogItems({ repo: REPO, homeDir: altHome, now: NOW })).toHaveLength(1);
    expect(await reassignBacklogItems({ repo: REPO, homeDir: join(home, 'empty-home'), now: NOW })).toEqual([]);
  });

  it('notes malformed retained lines in prompts', async () => {
    const runsDir = writeJournal([
      ...recurringRescues(),
      'a line that is not an audit record',
      `${iso(NOW_MS - HOUR)}\t${JOB}\t${LANE}\t${OTHER_LANE}\tby`, // 5 fields
    ]);
    const items = await reassignBacklogItems({ repo: REPO, runsDir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('failed the writer');
    expect(items[0]!.prompt).toContain('not counted');
  });

  it('caps emitted items at the limit', async () => {
    const runsDir = writeJournal([
      ...recurringRescues(LANE),
      ...recurringRescues(OTHER_LANE),
      ...churnedJob(),
    ]);
    const items = await reassignBacklogItems({ repo: REPO, runsDir, now: NOW, limit: 2 });
    expect(items).toHaveLength(2);
  });
});

describe('discoverBacklog integration [improve-reassign-backlog]', () => {
  it('surfaces journal cells through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      // discoverBacklog calls the feed with no path overrides, so the feed
      // resolves <home>/.ashlr-runs — HOME is this test's temp dir.
      writeJournal(recurringRescues());
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') {
          return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        }
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('reassign-'));
      expect(landed).toHaveLength(1);
      expect(landed[0]!.area).toBe('reassign-lane-rescue');
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('reassign-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('reassign-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
