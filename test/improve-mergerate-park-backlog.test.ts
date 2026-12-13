import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldMergerateUnparks,
  MERGERATE_STALL_MIN_DAYS,
  MERGERATE_STALL_MIN_ROWS,
  MERGERATE_STATE_RELATIVE,
  MERGERATE_STILL_WAIT_BAR_SECONDS,
  MERGERATE_WAIT_BAR_SECONDS,
  mergerateParkBacklogItems,
  parkedWaits,
  parseMergerateObserved,
} from '../src/core/improve/mergerate-park-backlog.js';
import { parseParkedDepJournal } from '../src/core/improve/parked-dep-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW = new Date(NOW_MS);
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');
/** The state file's epoch-seconds equivalent of `msAgo` before NOW_MS. */
const epochSec = (msAgo: number): number => (NOW_MS - msAgo) / 1000;

/** One MERGERATE unpark journal line in restock.py ev()'s shape. */
function mergerateUnpark(job: string, waitSeconds: number, msAgo: number): string {
  return `${stamp(msAgo)} UNPARK ${job} reason=MERGERATE observed_wait_seconds=${waitSeconds}`;
}

/** `n` adverse unpark rows spread across `days` distinct UTC days and `jobs` distinct job ids. */
function adverseSeries(jobs: number, days: number, waitSeconds: number): string[] {
  const rows: string[] = [];
  const perDay = Math.max(1, Math.ceil(jobs / days));
  let n = 0;
  for (let d = 0; d < days && n < jobs; d++) {
    for (let i = 0; i < perDay && n < jobs; i++, n++) {
      rows.push(mergerateUnpark(`RQ-MERGE-${2000 + n}`, waitSeconds + n * 60, d * DAY + i * 1_800_000));
    }
  }
  return rows;
}

/** A mergerate-observed.json body with the given first-map entries (msAgo → epoch seconds). */
function stateBody(first: Record<string, number>, extra: Record<string, unknown> = {}): string {
  const firstSec: Record<string, number> = {};
  for (const [job, msAgo] of Object.entries(first)) firstSec[job] = epochSec(msAgo);
  return JSON.stringify({ first: firstSec, reservations: {}, reserved: 0, count: 187, ...extra });
}

describe('parseMergerateObserved', () => {
  it('parses the writer\'s four keys and converts epoch seconds to ms', () => {
    const text = stateBody({ 'RQ-JOB-1': 3_600_000, 'RQ-JOB-2': DAY }, {
      reservations: { 'RQ-RES-1': epochSec(600_000) },
      reserved: 2,
      count: 191,
    });
    const parsed = parseMergerateObserved(text, NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    expect(parsed.observed.first.get('RQ-JOB-1')).toBe(NOW_MS - 3_600_000);
    expect(parsed.observed.first.get('RQ-JOB-2')).toBe(NOW_MS - DAY);
    expect(parsed.observed.reservations.get('RQ-RES-1')).toBe(NOW_MS - 600_000);
    expect(parsed.observed.openPrCount).toBe(191);
    expect(parsed.observed.reserved).toBe(2);
    expect(parsed.observed.droppedEntries).toBe(0);
  });

  it('reads absent and null fields as absent evidence, never zero', () => {
    const parsed = parseMergerateObserved('{"first":null,"reservations":{},"count":null}', NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    expect(parsed.observed.first.size).toBe(0);
    expect(parsed.observed.openPrCount).toBeNull();
    expect(parsed.observed.reserved).toBeNull();
  });

  it('drops malformed map entries while keeping the file healthy', () => {
    const parsed = parseMergerateObserved(JSON.stringify({
      first: {
        'RQ-OK': epochSec(60_000),
        'bad key!': epochSec(60_000),
        'RQ-FUTURE': epochSec(-120_000), // two minutes ahead — past the skew tolerance
        'RQ-STRING': 'yesterday',
        'RQ-BOOL': true,
      },
      reservations: { 'RQ-RES': epochSec(30_000) },
      count: 10,
    }), NOW_MS);
    expect(parsed.state).toBe('healthy');
    if (parsed.state !== 'healthy') return;
    expect([...parsed.observed.first.keys()]).toEqual(['RQ-OK']);
    expect(parsed.observed.droppedEntries).toBe(4);
    expect(parsed.observed.reservations.get('RQ-RES')).toBe(NOW_MS - 30_000);
  });

  it('flags corrupt JSON, non-object tops and wrongly-typed present fields', () => {
    expect(parseMergerateObserved('not json{', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('[1,2,3]', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('"text"', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('{"first": []}', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('{"reservations": "many"}', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('{"count": "187"}', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('{"reserved": -1}', NOW_MS).state).toBe('corrupt');
    expect(parseMergerateObserved('{"count": 1.5}', NOW_MS).state).toBe('corrupt');
  });
});

describe('foldMergerateUnparks / parkedWaits', () => {
  it('folds adverse waits, days, jobs and per-job worst while quoting healthy pacing as context', () => {
    const rows = [
      ...adverseSeries(MERGERATE_STALL_MIN_ROWS, MERGERATE_STALL_MIN_DAYS, MERGERATE_WAIT_BAR_SECONDS),
      mergerateUnpark('RQ-QUICK-1', 600, DAY),
      mergerateUnpark('RQ-QUICK-2', MERGERATE_WAIT_BAR_SECONDS - 1, 2 * DAY),
      mergerateUnpark('RQ-OLD-1', 999_999, 200 * 3_600_000), // outside the 168-hour window
    ];
    const parsed = parseParkedDepJournal(rows.join('\n'));
    const fold = foldMergerateUnparks(parsed.rows, NOW_MS);
    expect(fold.adverseRows).toBe(MERGERATE_STALL_MIN_ROWS);
    expect(fold.adverseDays.size).toBe(MERGERATE_STALL_MIN_DAYS);
    expect(fold.adverseJobs.size).toBe(MERGERATE_STALL_MIN_ROWS);
    expect(fold.totalUnparks).toBe(MERGERATE_STALL_MIN_ROWS + 2);
    expect(fold.maxWaitSeconds).not.toBeNull();
    expect(fold.maxWaitSeconds!).toBeGreaterThanOrEqual(MERGERATE_WAIT_BAR_SECONDS);
    expect(fold.worst.length).toBe(MERGERATE_STALL_MIN_ROWS);
    expect(fold.worst[0]!.waitSeconds).toBeGreaterThanOrEqual(fold.worst[fold.worst.length - 1]!.waitSeconds);
    expect(fold.unknownWaitRows).toBe(0);
  });

  it('ignores non-mergerate rows, out-of-window rows and null waits', () => {
    const rows = [
      `${stamp(DAY)} UNPARK RQ-JOB-1 deps=RQ-DEP-A`,
      `${stamp(DAY)} PARKED-DEP RQ-JOB-2 deps=RQ-DEP-A`,
      mergerateUnpark('RQ-MERGE-1', MERGERATE_WAIT_BAR_SECONDS * 2, 200 * 3_600_000), // out of window
      `${stamp(3_600_000)} UNPARK RQ-MERGE-2 reason=MERGERATE observed_wait_seconds=99999999999999999999`, // unsafe int → null wait
    ];
    const parsed = parseParkedDepJournal(rows.join('\n'));
    const fold = foldMergerateUnparks(parsed.rows, NOW_MS);
    expect(fold.totalUnparks).toBe(1);
    expect(fold.unknownWaitRows).toBe(1);
    expect(fold.adverseRows).toBe(0);
  });

  it('parkedWaits sorts longest first and clamps same-tick waits at zero', () => {
    const parsed = parseMergerateObserved(stateBody({
      'RQ-SHORT': 3_600_000,
      'RQ-LONG': 3 * DAY,
      'RQ-NOW': 0,
    }), NOW_MS);
    if (parsed.state !== 'healthy') throw new Error('expected healthy');
    const waits = parkedWaits(parsed.observed, NOW_MS);
    expect(waits.map((w) => w.job)).toEqual(['RQ-LONG', 'RQ-SHORT', 'RQ-NOW']);
    expect(waits[0]!.waitMs).toBe(3 * DAY);
    expect(waits[2]!.waitMs).toBe(0);
  });
});

describe('mergerateParkBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'mergerate-park-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose dispatch-events.log and queue/ state file carry the given contents (null = absent). */
  async function runsDir(name: string, journal: string[] | null, state: string | null | 'directory'): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (journal !== null) await writeFile(join(dir, 'dispatch-events.log'), journal.join('\n') + '\n');
    const statePath = join(dir, MERGERATE_STATE_RELATIVE);
    if (state === 'directory') {
      await mkdir(statePath, { recursive: true });
    } else if (state !== null) {
      await writeFile(statePath, state);
    }
    return dir;
  }

  it('emits a stall item for recurring multi-hour release waits across distinct days', async () => {
    const journal = adverseSeries(MERGERATE_STALL_MIN_ROWS + 1, MERGERATE_STALL_MIN_DAYS, MERGERATE_WAIT_BAR_SECONDS + 3_600);
    const state = stateBody({ 'RQ-STILL-1': MERGERATE_STILL_WAIT_BAR_SECONDS + DAY });
    const dir = await runsDir('runs-stall', journal, state);
    const items = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const stall = items.filter((i) => i.id.includes('stall'));
    expect(stall).toHaveLength(1);
    expect(stall[0]).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'mergerate-park' });
    expect(stall[0]!.id).toMatch(/^mergerate-park-stall-[0-9a-f]{16}$/);
    expect(validBacklogItem(stall[0])).not.toBeNull();
    expect(stall[0]!.prompt).toContain('reason=MERGERATE');
    expect(stall[0]!.prompt).toContain('mergerate-observed.json');
    expect(stall[0]!.prompt).toContain('dispatch-events.log');
    expect(stall[0]!.prompt).toContain('lower bound');
    // The state file's starved job also emits its own parked cell.
    expect(items.filter((i) => i.id.includes('parked'))).toHaveLength(1);
  });

  it('does not emit stall below the row, day or wait bars', async () => {
    // Fewer rows than the bar.
    let dir = await runsDir('runs-few', adverseSeries(MERGERATE_STALL_MIN_ROWS - 1, MERGERATE_STALL_MIN_DAYS, MERGERATE_WAIT_BAR_SECONDS * 2), null);
    expect((await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('stall'))).toHaveLength(0);
    // Rows spread over a single UTC day.
    dir = await runsDir('runs-oneday', adverseSeries(MERGERATE_STALL_MIN_ROWS + 1, 1, MERGERATE_WAIT_BAR_SECONDS * 2), null);
    expect((await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).filter((i) => i.id.includes('stall'))).toHaveLength(0);
    // Waits below the bar are healthy pacing, not starvation.
    dir = await runsDir('runs-quick', [
      mergerateUnpark('RQ-MERGE-1', MERGERATE_WAIT_BAR_SECONDS - 60, DAY),
      mergerateUnpark('RQ-MERGE-2', 600, 2 * DAY),
      mergerateUnpark('RQ-MERGE-3', 900, 3 * DAY),
    ], null);
    expect((await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW }))).toEqual([]);
  });

  it('emits a parked item naming day-scale waits still standing in the state file', async () => {
    const state = stateBody({
      'RQ-OLD-1': MERGERATE_STILL_WAIT_BAR_SECONDS + 2 * DAY,
      'RQ-OLD-2': MERGERATE_STILL_WAIT_BAR_SECONDS + DAY,
      'RQ-RECENT': 3_600_000,
    }, { count: 152, reserved: 1, reservations: { 'RQ-RES-1': epochSec(600_000) } });
    const dir = await runsDir('runs-parked', null, state);
    const items = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const parked = items.filter((i) => i.id.includes('parked'));
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'mergerate-park' });
    expect(validBacklogItem(parked[0])).not.toBeNull();
    expect(parked[0]!.prompt).toContain('RQ-OLD-1');
    expect(parked[0]!.prompt).toContain('RQ-OLD-2');
    expect(parked[0]!.prompt).toContain('phm fleet parked');
    expect(parked[0]!.prompt).toContain('152 open PR');
    // No journal at all — the snapshot cell stands on its own.
    expect(items.filter((i) => i.id.includes('stall'))).toHaveLength(0);
    expect(items.filter((i) => i.id.includes('corrupt'))).toHaveLength(0);
  });

  it('emits no parked item when every recorded wait is below the day bar', async () => {
    const state = stateBody({ 'RQ-JOB-1': MERGERATE_STILL_WAIT_BAR_SECONDS - 3_600_000 });
    const dir = await runsDir('runs-fresh', null, state);
    expect(await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
  });

  it('emits the corrupt cell for unparseable and wrongly-shaped state files', async () => {
    let dir = await runsDir('runs-badjson', null, '{"first": [unclosed');
    let items = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('corrupt'))).toHaveLength(1);
    expect(items[0]!.prompt).toContain('not valid JSON');
    expect(validBacklogItem(items[0])).not.toBeNull();
    // A directory at the state path degrades the bounded read.
    dir = await runsDir('runs-degraded', null, 'directory');
    items = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('corrupt'))).toHaveLength(1);
    expect(items[0]!.prompt).toContain('could not be read');
    // Wrong field types are schema drift, also corrupt.
    dir = await runsDir('runs-schema', null, '{"first": "soon", "count": "187"}');
    items = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.filter((i) => i.id.includes('corrupt'))).toHaveLength(1);
  });

  it('treats a missing state file as absence, not corruption', async () => {
    const dir = await runsDir('runs-missing', null, null);
    expect(await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW })).toEqual([]);
  });

  it('emits nothing for non-fleet repositories, missing journals, or empty evidence', async () => {
    const journal = adverseSeries(MERGERATE_STALL_MIN_ROWS, MERGERATE_STALL_MIN_DAYS, MERGERATE_WAIT_BAR_SECONDS * 2);
    const state = stateBody({ 'RQ-OLD-1': MERGERATE_STILL_WAIT_BAR_SECONDS + DAY });
    const dir = await runsDir('runs-ok', journal, state);
    expect(await mergerateParkBacklogItems({ repo: 'ashlrai/other-repo', runsDir: dir, now: NOW })).toEqual([]);
    expect(await mergerateParkBacklogItems({ repo: 'not-a-repo', runsDir: dir, now: NOW })).toEqual([]);
    // Empty runs dir entirely.
    const empty = join(home, 'runs-empty');
    await mkdir(empty, { recursive: true });
    expect(await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);
    // Healthy quick releases and fresh parks: designed pacing is context, not work.
    const quiet = await runsDir('runs-quiet', [
      mergerateUnpark('RQ-MERGE-1', 300, DAY),
      mergerateUnpark('RQ-MERGE-2', 900, 2 * DAY),
    ], stateBody({ 'RQ-JOB-1': 7_200_000 }));
    expect(await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: quiet, now: NOW })).toEqual([]);
  });

  it('derives stable dedup ids across refreshes and respects the item limit', async () => {
    const journal = adverseSeries(MERGERATE_STALL_MIN_ROWS, MERGERATE_STALL_MIN_DAYS, MERGERATE_WAIT_BAR_SECONDS * 2);
    const state = stateBody({ 'RQ-OLD-1': MERGERATE_STILL_WAIT_BAR_SECONDS + DAY });
    const dir = await runsDir('runs-stable', journal, state);
    const first = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    const second = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first.length).toBe(2);
    const limited = await mergerateParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });
});
