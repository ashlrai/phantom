import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  depOutcomeIsDead,
  foldDepOutcomeRows,
  foldParkedDepRows,
  PARKED_DEP_MIN_CYCLES,
  PARKED_DEP_MIN_DAYS,
  PARKED_DEP_MIN_JOBS,
  PARKED_DEP_WINDOW_HOURS,
  parkedDepBacklogItems,
  parseParkedDepJournal,
  parseParkedDepLine,
} from '../src/core/improve/parked-dep-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** One park/unpark journal line in restock.py ev()'s shape. */
function park(job: string, deps: string, msAgo: number): string {
  return `${stamp(msAgo)} PARKED-DEP ${job} deps=${deps}`;
}
function unpark(job: string, deps: string, msAgo: number): string {
  return `${stamp(msAgo)} UNPARK ${job} deps=${deps}`;
}
function mergerateUnpark(job: string, wait: number, msAgo: number): string {
  return `${stamp(msAgo)} UNPARK ${job} reason=MERGERATE observed_wait_seconds=${wait}`;
}

/** n park rows gating `dep` spread across `days` distinct UTC days and `jobs` distinct job ids. */
function depGateSeries(dep: string, jobs: number, days: number, otherDep?: string): string[] {
  const rows: string[] = [];
  const perDay = Math.max(1, Math.ceil(jobs / days));
  let n = 0;
  for (let d = 0; d < days && n < jobs; d++) {
    for (let i = 0; i < perDay && n < jobs; i++, n++) {
      const deps = otherDep !== undefined && n % 2 === 0 ? `${dep},${otherDep}` : dep;
      rows.push(park(`RQ-JOB-${1000 + n}`, deps, d * DAY + i * 600_000));
    }
  }
  return rows;
}

/** `cycles` completed park→unpark rounds for one job spread across `days` distinct UTC days. */
function churnSeries(job: string, cycles: number, days: number): string[] {
  const rows: string[] = [];
  const perDay = Math.max(1, Math.ceil(cycles / days));
  let n = 0;
  for (let d = 0; d < days && n < cycles; d++) {
    for (let i = 0; i < perDay && n < cycles; i++, n++) {
      const dep = n % 2 === 0 ? 'RQ-DEP-A' : 'RQ-DEP-B';
      const base = d * DAY + i * 1_200_000;
      rows.push(park(job, dep, base + 300_000));
      rows.push(unpark(job, dep, base));
    }
  }
  return rows;
}

/** One jobs.jsonl outcome row in dispatchd's canonical dialect. */
function outcomeRow(job: string, state: string, launched?: boolean): string {
  const row: Record<string, unknown> = { event: 'outcome', state, job, ts: new Date(NOW_MS - DAY).toISOString() };
  if (launched !== undefined) row['launched'] = launched;
  return JSON.stringify(row);
}
function launchRow(job: string): string {
  return JSON.stringify({ event: 'launch', job, ts: new Date(NOW_MS - DAY / 2).toISOString() });
}

describe('parseParkedDepLine / parseParkedDepJournal', () => {
  const ms = NOW_MS - 3_600_000;

  it('parses the three pinned writer shapes', () => {
    const parkRow = parseParkedDepLine(`PARKED-DEP RQ-JOB-1 deps=RQ-DEP-A,RQ-DEP-B`, ms);
    expect(parkRow).toMatchObject({ kind: 'park', job: 'RQ-JOB-1', deps: ['RQ-DEP-A', 'RQ-DEP-B'], waitSeconds: null });
    const unparkRow = parseParkedDepLine(`UNPARK RQ-JOB-1 deps=RQ-DEP-A,RQ-DEP-B`, ms);
    expect(unparkRow).toMatchObject({ kind: 'unpark-deps', job: 'RQ-JOB-1' });
    const mergeRow = parseParkedDepLine(`UNPARK RQ-JOB-2 reason=MERGERATE observed_wait_seconds=3600`, ms);
    expect(mergeRow).toMatchObject({ kind: 'unpark-mergerate', job: 'RQ-JOB-2', waitSeconds: 3600 });
  });

  it('treats verb-prefixed bodies outside the grammar as unrecognized drift', () => {
    expect(parseParkedDepLine('PARKED-DEP RQ-JOB-1', ms)).toMatchObject({ body: expect.stringContaining('PARKED-DEP') });
    expect(parseParkedDepLine('PARKED-DEP RQ-JOB-1 deps=', ms)).toMatchObject({ body: expect.stringContaining('deps=') });
    expect(parseParkedDepLine('UNPARK RQ-JOB-1 reason=OTHER wait=5', ms)).toMatchObject({ body: expect.stringContaining('reason=OTHER') });
    expect(parseParkedDepLine('PARKED-DEP bad job! deps=RQ-A', ms)).toMatchObject({ body: expect.any(String) });
  });

  it('ignores unrelated event kinds and counts corrupt timestamped lines malformed', () => {
    const text = [
      `${stamp(3_600_000)} DONE-NOOP RQ-X [precheck code=11 x]`,
      `${stamp(3_600_000)} SLOTS devin 2->3 reason=raise headroom`,
      `${stamp(3_600_000)} UNPARKED-EVENT RQ-X deps=RQ-A`, // not the UNPARK verb
      `${stamp(3_600_000)} PARKED-DEP RQ-JOB-1 deps=RQ-DEP-A`,
      '2026-13-01 12:00:00 PARKED-DEP RQ-JOB-1 deps=RQ-DEP-A', // invalid calendar date
      '2026-12-01 12:00:00', // timestamp with no body — fails LINE, counted malformed
      'garbage line without a stamp',
    ].join('\n');
    const parsed = parseParkedDepJournal(text);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ kind: 'park', job: 'RQ-JOB-1', deps: ['RQ-DEP-A'] });
    expect(parsed.unrecognized).toHaveLength(0);
    expect(parsed.malformedLines).toBe(2);
  });

  it('keeps valid rows around an invalid calendar date', () => {
    const before = `${stamp(2 * DAY)} PARKED-DEP RQ-JOB-1 deps=RQ-DEP-A`;
    const middle = '2026-13-01 12:00:00 PARKED-DEP RQ-JOB-1 deps=RQ-DEP-A';
    const after = `${stamp(DAY)} PARKED-DEP RQ-JOB-2 deps=RQ-DEP-A`;
    const parsed = parseParkedDepJournal([before, middle, after].join('\n'));
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.malformedLines).toBe(1);
  });
});

describe('foldParkedDepRows', () => {
  it('folds dep gate tallies, completed cycles, unreleased parks and mergerate context', () => {
    const rows = [
      ...depGateSeries('RQ-DEP-DEAD', PARKED_DEP_MIN_JOBS, PARKED_DEP_MIN_DAYS, 'RQ-DEP-OTHER'),
      ...churnSeries('RQ-CHURN-1', PARKED_DEP_MIN_CYCLES, PARKED_DEP_MIN_DAYS),
      park('RQ-STUCK-1', 'RQ-DEP-LIVE', 3_600_000), // parked, never unparked
      mergerateUnpark('RQ-MERGE-1', 7200, 7_200_000),
      park('RQ-OLD-1', 'RQ-DEP-OLD', PARKED_DEP_WINDOW_HOURS * 3_600_000 + DAY), // outside window
    ];
    const parsed = parseParkedDepJournal(rows.join('\n'));
    const fold = foldParkedDepRows(parsed.rows, parsed.unrecognized, NOW_MS, PARKED_DEP_WINDOW_HOURS);

    const dead = fold.depGates.get('RQ-DEP-DEAD')!;
    expect(dead.rows).toBe(PARKED_DEP_MIN_JOBS);
    expect(dead.days.size).toBe(PARKED_DEP_MIN_DAYS);
    expect(dead.jobs.size).toBe(PARKED_DEP_MIN_JOBS);
    // The paired second dep appears on half the park rows.
    expect(fold.depGates.get('RQ-DEP-OTHER')!.rows).toBe(Math.floor(PARKED_DEP_MIN_JOBS / 2));

    const churn = fold.cycles.get('RQ-CHURN-1')!;
    expect(churn.cycles).toBe(PARKED_DEP_MIN_CYCLES);
    expect(churn.days.size).toBe(PARKED_DEP_MIN_DAYS);
    expect(churn.deps.has('RQ-DEP-A')).toBe(true);
    expect(churn.deps.has('RQ-DEP-B')).toBe(true);

    // RQ-STUCK-1's park is its latest event — unreleased. The two
    // depGateSeries jobs also end parked (the series writes no unparks),
    // while RQ-CHURN-1 ends unparked and RQ-OLD-1 is out of window.
    expect(fold.unreleasedJobs).toBe(PARKED_DEP_MIN_JOBS + 1);
    expect(fold.mergerateUnparks).toBe(1);
    expect(fold.parks).toBe(PARKED_DEP_MIN_JOBS + PARKED_DEP_MIN_CYCLES + 1);
    expect(fold.depUnparks).toBe(PARKED_DEP_MIN_CYCLES);
    // Out-of-window park contributes nothing.
    expect(fold.depGates.has('RQ-DEP-OLD')).toBe(false);
  });

  it('does not count a cycle when the unpark precedes any in-window park', () => {
    const rows = [
      unpark('RQ-LATE-1', 'RQ-DEP-A', 3_600_000), // unpark with no pending park
      park('RQ-LATE-1', 'RQ-DEP-A', 7_200_000),
      unpark('RQ-LATE-1', 'RQ-DEP-A', 10_800_000), // one real cycle
    ];
    const parsed = parseParkedDepJournal(rows.join('\n'));
    const fold = foldParkedDepRows(parsed.rows, parsed.unrecognized, NOW_MS, PARKED_DEP_WINDOW_HOURS);
    expect(fold.cycles.get('RQ-LATE-1')!.cycles).toBe(1);
  });
});

describe('foldDepOutcomeRows / depOutcomeIsDead', () => {
  it('marks a dep dead on a terminal non-landed latest outcome with no merge receipt or later launch', () => {
    const fold = foldDepOutcomeRows([
      outcomeRow('RQ-DEP-DEAD', 'DONE-NOOP', false),
      outcomeRow('RQ-DEP-CLOSED', 'CLOSED'),
      outcomeRow('RQ-DEP-MERGED', 'MERGED'),
      outcomeRow('RQ-DEP-OPEN', 'OPEN'),
      launchRow('RQ-DEP-RELAUNCH'),
      outcomeRow('RQ-DEP-RELAUNCH', 'DONE-NOOP'), // dead verdict BEFORE the launch? no — launch row is earlier in file
    ].join('\n'));
    // File order decides: RQ-DEP-RELAUNCH's launch precedes its dead outcome.
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-DEAD'))).toBe(true);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-CLOSED'))).toBe(true);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-MERGED'))).toBe(false);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-OPEN'))).toBe(false);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-RELAUNCH'))).toBe(true); // launch at idx 4 < outcome idx 5
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-NEVER'))).toBe(false);
  });

  it('keeps a dep alive when a launch follows its dead verdict, and honors the exact merged_jobs contract', () => {
    const fold = foldDepOutcomeRows([
      outcomeRow('RQ-DEP-A', 'DONE-NOOP'),
      launchRow('RQ-DEP-A'), // retry in flight after the dead verdict
      // A real MERGED receipt anywhere in the tail means the gate can
      // fire — restock's merged set is cumulative, so a later dead
      // verdict does not un-land the dep.
      outcomeRow('RQ-DEP-B', 'MERGED'),
      outcomeRow('RQ-DEP-B', 'DONE-NOOP'),
      // launched:false MERGED is NOT a merged_jobs() receipt — the gate
      // still cannot fire, so the later dead verdict leaves it dead.
      outcomeRow('RQ-DEP-E', 'MERGED', false),
      outcomeRow('RQ-DEP-E', 'DONE-NOOP'),
      // A dialect MERGED row (jobId alias, merged flag) still resolves latestState MERGED → not dead.
      JSON.stringify({ jobId: 'RQ-DEP-C', merged: true, ts: new Date(NOW_MS - DAY).toISOString() }),
      // Dead verdict then real merge: the merge supersedes.
      outcomeRow('RQ-DEP-D', 'DONE-NOOP'),
      outcomeRow('RQ-DEP-D', 'MERGED'),
    ].join('\n'));
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-A'))).toBe(false);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-B'))).toBe(false);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-E'))).toBe(true);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-C'))).toBe(false);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-D'))).toBe(false);
  });

  it('skips node-pool rows and counts malformed lines', () => {
    const fold = foldDepOutcomeRows([
      JSON.stringify({ schema: 'fleet.session-pool.v1', job: 'sess:1', event: 'launch' }),
      'not json',
      outcomeRow('RQ-DEP-E', 'EMPTY_DONE'),
    ].join('\n'));
    expect(fold.states.has('sess:1')).toBe(false);
    expect(fold.malformedLines).toBe(1);
    expect(depOutcomeIsDead(fold.states.get('RQ-DEP-E'))).toBe(true);
  });
});

describe('parkedDepBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'parked-dep-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose dispatch-events.log and metrics/jobs.jsonl carry the given contents. */
  async function runsDir(name: string, journal: string[], ledger: string[] | null): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), journal.join('\n') + '\n');
    if (ledger !== null) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }

  it('emits a dead-dep item for a dep whose terminal non-landed outcome gates recurring parked jobs', async () => {
    const journal = depGateSeries('RQ-DEP-DEAD', PARKED_DEP_MIN_JOBS + 1, PARKED_DEP_MIN_DAYS, 'RQ-DEP-ALIVE');
    const ledger = [
      outcomeRow('RQ-DEP-DEAD', 'DONE-NOOP', false),
      outcomeRow('RQ-DEP-ALIVE', 'MERGED'),
      ...journal.map(() => ''), // keep array shape obvious; blanks are skipped by the parser
    ].filter((s) => s !== '');
    const dir = await runsDir('runs-dead', journal, ledger);
    const items = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const dead = items.filter((i) => i.id.includes('dead-dep'));
    expect(dead).toHaveLength(1);
    const [item] = dead;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'parked-dep' });
    expect(item!.id).toMatch(/^parked-dep-dead-dep-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.title).toContain('RQ-DEP-DEAD');
    expect(item!.prompt).toContain('DEPENDENCY GATE');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('jobs.jsonl');
    expect(item!.prompt).toContain('DONE-NOOP');
    // The alive dep's gate track is below the row bar and merged anyway — no item.
    expect(items.filter((i) => i.title.includes('RQ-DEP-ALIVE'))).toHaveLength(0);
  });

  it('emits no dead-dep item when the dep merged, was relaunched, or the ledger is unreadable', async () => {
    const journal = depGateSeries('RQ-DEP-DEAD', PARKED_DEP_MIN_JOBS, PARKED_DEP_MIN_DAYS);
    // Merged dep: gate satisfied, nothing stuck.
    let dir = await runsDir('runs-merged', journal, [outcomeRow('RQ-DEP-DEAD', 'MERGED')]);
    expect((await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('dead-dep'))).toHaveLength(0);
    // Relaunched dep: dead verdict superseded by a later launch.
    dir = await runsDir('runs-relaunch', journal, [
      outcomeRow('RQ-DEP-DEAD', 'DONE-NOOP', false),
      launchRow('RQ-DEP-DEAD'),
    ]);
    expect((await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('dead-dep'))).toHaveLength(0);
    // Unreadable ledger: no outcome claims at all.
    dir = await runsDir('runs-noledger', journal, null);
    const items = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('dead-dep'))).toHaveLength(0);
  });

  it('emits a churn item for a job cycling through completed park→unpark rounds', async () => {
    const journal = churnSeries('RQ-CHURN-1', PARKED_DEP_MIN_CYCLES, PARKED_DEP_MIN_DAYS);
    const dir = await runsDir('runs-churn', journal, []);
    const items = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const churn = items.filter((i) => i.id.includes('churn'));
    expect(churn).toHaveLength(1);
    expect(churn[0]).toMatchObject({ area: 'parked-dep', priority: 3 });
    expect(churn[0]!.title).toContain('RQ-CHURN-1');
    expect(churn[0]!.prompt).toContain('park→unpark');
    expect(validBacklogItem(churn[0])).not.toBeNull();
  });

  it('does not emit churn below the cycle or day bars', async () => {
    const few = churnSeries('RQ-CHURN-2', PARKED_DEP_MIN_CYCLES - 1, PARKED_DEP_MIN_DAYS);
    let dir = await runsDir('runs-churn-few', few, []);
    expect((await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('churn'))).toHaveLength(0);
    const oneDay = churnSeries('RQ-CHURN-3', PARKED_DEP_MIN_CYCLES + 1, 1);
    dir = await runsDir('runs-churn-day', oneDay, []);
    expect((await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('churn'))).toHaveLength(0);
  });

  it('emits the unrecognized drift cell for recurring bodies outside the pinned grammar', async () => {
    const journal = [
      `${stamp(3 * DAY)} PARKED-DEP RQ-JOB-1`, // no deps= — drift
      `${stamp(2 * DAY)} UNPARK RQ-JOB-1 reason=HOLD`,
      `${stamp(DAY)} PARKED-DEP RQ-JOB-2 deps=`, // empty gate — drift
      `${stamp(12 * 3_600_000)} PARKED-DEP RQ-JOB-3`,
    ];
    const dir = await runsDir('runs-drift', journal, []);
    const items = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const drift = items.filter((i) => i.id.includes('unrecognized'));
    expect(drift).toHaveLength(1);
    expect(drift[0]!.prompt).toContain('pinned grammar');
    expect(validBacklogItem(drift[0])).not.toBeNull();
  });

  it('emits nothing for non-fleet repositories, missing journals, or empty evidence', async () => {
    const journal = depGateSeries('RQ-DEP-DEAD', PARKED_DEP_MIN_JOBS, PARKED_DEP_MIN_DAYS);
    const ledger = [outcomeRow('RQ-DEP-DEAD', 'DONE-NOOP', false)];
    const dir = await runsDir('runs-ok', journal, ledger);
    expect(await parkedDepBacklogItems({ repo: 'ashlrai/other-repo', runsDir: dir, now: NOW })).toEqual([]);
    expect(await parkedDepBacklogItems({ repo: 'not-a-repo', runsDir: dir, now: NOW })).toEqual([]);
    // Missing journal entirely.
    const empty = join(home, 'runs-empty');
    await mkdir(empty, { recursive: true });
    expect(await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);
    // Healthy park/unpark traffic below every bar: designed waiting is context, not work.
    const quiet = [
      park('RQ-JOB-1', 'RQ-DEP-A', 3_600_000),
      unpark('RQ-JOB-1', 'RQ-DEP-A', 7_200_000),
      mergerateUnpark('RQ-JOB-2', 600, DAY),
    ];
    const quietDir = await runsDir('runs-quiet', quiet, []);
    expect(await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: quietDir, now: NOW })).toEqual([]);
  });

  it('derives stable dedup ids across refreshes and respects the item limit', async () => {
    const journal = [
      ...depGateSeries('RQ-DEP-DEAD', PARKED_DEP_MIN_JOBS + 1, PARKED_DEP_MIN_DAYS),
      ...churnSeries('RQ-CHURN-1', PARKED_DEP_MIN_CYCLES, PARKED_DEP_MIN_DAYS),
      ...churnSeries('RQ-CHURN-2', PARKED_DEP_MIN_CYCLES, PARKED_DEP_MIN_DAYS),
    ];
    const ledger = [outcomeRow('RQ-DEP-DEAD', 'DONE-NOOP', false)];
    const dir = await runsDir('runs-stable', journal, ledger);
    const first = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const second = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(3);
    const limited = await parkedDepBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });
});
