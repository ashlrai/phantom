import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  foldNightlyRetroRows,
  NIGHTLY_RETRO_BACKLOG_MAX_ITEMS,
  NIGHTLY_RETRO_MIN_DAYS,
  NIGHTLY_RETRO_MIN_ROWS,
  NIGHTLY_RETRO_WINDOW_MS,
  nightlyRetroBacklogItems,
} from '../src/core/improve/nightly-retro-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';
import {
  learnHome,
  nightlyRetroPath,
  readNightlyRetroRuns,
  recordNightlyRetroRun,
  NIGHTLY_RETRO_STATUSES,
  type NightlyRetroJournalRead,
  type NightlyRetroJournalRow,
} from '../src/core/learn/retro/store.js';
import { runNightlyRetro } from '../src/core/learn/retro/nightly.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';

vi.mock('../src/core/improve/nightly-retro-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/nightly-retro-backlog.js')>();
  return { ...actual, nightlyRetroBacklogItems: vi.fn(actual.nightlyRetroBacklogItems) };
});

const realFeed = (await vi.importActual<typeof import('../src/core/improve/nightly-retro-backlog.js')>(
  '../src/core/improve/nightly-retro-backlog.js',
)).nightlyRetroBacklogItems;
const feedMock = vi.mocked(nightlyRetroBacklogItems);

const REPO = 'ashlrai/phantom';
const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const NIGHTLY_NOW = Date.parse('2026-10-26T02:00:00.000Z');
const ENABLED = { foundry: { selfImprove: true } };
const fixtures = fileURLToPath(new URL('./fixtures/retro-nightly/', import.meta.url));

function row(at: string, status: NightlyRetroJournalRow['status'], over: Partial<NightlyRetroJournalRow> = {}): NightlyRetroJournalRow {
  return {
    v: 1,
    at,
    status,
    ...(status === 'completed' ? { jobs: 4, reviews: 2, proposals: 1 } : {}),
    ...over,
  };
}

function journal(rows: readonly NightlyRetroJournalRow[], over: Partial<NightlyRetroJournalRead> = {}): NightlyRetroJournalRead {
  return { state: 'read', rows: [...rows], truncated: false, invalidRows: 0, ...over };
}

/** Three in-window runs ending `status` across three distinct UTC days — the recurring shape. */
function recurringRows(status: 'unavailable' | 'busy'): NightlyRetroJournalRow[] {
  return [
    row(iso(NOW - DAY), status),
    row(iso(NOW - 2 * DAY), status),
    row(iso(NOW - 3 * DAY), status),
  ];
}

let previousAshlrHome: string | undefined;
let home: string;

beforeEach(() => {
  feedMock.mockReset();
  feedMock.mockImplementation(realFeed);
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-nightly-retro-backlog-'));
  process.env.ASHLR_HOME = home;
});

afterEach(() => {
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

describe('nightlyRetroBacklogItems', () => {
  it('emits one valid item per adverse status at the recurring bars', async () => {
    const items = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([...recurringRows('unavailable'), row(iso(NOW - DAY), 'completed')]),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.id).toBe('nightly-retro-unavailable');
    expect(item.title).toContain('Nightly retro');
    expect(item.area).toBe('nightly-retro');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("'unavailable'");
    expect(item.prompt).toContain('3 of 4 in-window journaled nightly retro run(s)');
    expect(item.prompt).toContain('3 distinct UTC days');
    expect(item.prompt).toContain('1 in-window run(s) completed');
    expect(item.prompt).toContain('nightly-retro.jsonl');
    expect(item.prompt).toContain('runNightlyRetro');
    expect(item.prompt).toContain('recordNightlyRetroRun');
    expect(item.prompt).toContain('no-change');
  });

  it('emits the busy item with lock-contention pointers', async () => {
    const items = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal(recurringRows('busy')),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('nightly-retro-busy');
    expect(items[0]!.prompt).toContain('.retro-nightly.lock');
    expect(items[0]!.prompt).toContain('acquireLocalStoreLock');
  });

  it('stays quiet below the recurring bars: too few rows or a single day', async () => {
    const twoRows = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([row(iso(NOW - DAY), 'unavailable'), row(iso(NOW - 2 * DAY), 'unavailable')]),
    });
    expect(twoRows).toEqual([]);
    // Three rows but all on one UTC day is a burst of due-window retries, not recurrence.
    const oneDay = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([
        row('2026-11-19T02:00:00.000Z', 'unavailable'),
        row('2026-11-19T13:00:00.000Z', 'unavailable'),
        row('2026-11-19T23:00:00.000Z', 'unavailable'),
      ]),
    });
    expect(oneDay).toEqual([]);
    // Rows outside the window do not count toward the bars.
    const stale = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([
        row(iso(NOW - NIGHTLY_RETRO_WINDOW_MS - DAY), 'unavailable'),
        row(iso(NOW - NIGHTLY_RETRO_WINDOW_MS - 2 * DAY), 'unavailable'),
        row(iso(NOW - DAY), 'unavailable'),
      ]),
    });
    expect(stale).toEqual([]);
  });

  it('withholds on a null or non-read journal and treats completed-only journals as quiet', async () => {
    const rows = recurringRows('unavailable');
    expect(await nightlyRetroBacklogItems({ repo: REPO, journal: null })).toEqual([]);
    for (const state of ['missing', 'degraded'] as const) {
      expect(await nightlyRetroBacklogItems({ repo: REPO, journal: journal(rows, { state }) })).toEqual([]);
    }
    // A read journal with no rows, or only healthy completions, is a quiet window, not evidence.
    expect(await nightlyRetroBacklogItems({ repo: REPO, journal: journal([]) })).toEqual([]);
    expect(await nightlyRetroBacklogItems({
      repo: REPO,
      journal: journal([
        row(iso(NOW - DAY), 'completed'),
        row(iso(NOW - 2 * DAY), 'completed'),
        row(iso(NOW - 3 * DAY), 'completed'),
      ]),
    })).toEqual([]);
  });

  it('gates on the fleet repository and derives stable ids', async () => {
    const rows = recurringRows('unavailable');
    expect(await nightlyRetroBacklogItems({ repo: 'ashlrai/other-repo', now: new Date(NOW), journal: journal(rows) })).toEqual([]);
    const items = await nightlyRetroBacklogItems({ repo: REPO, now: new Date(NOW), journal: journal(rows) });
    expect(items.map((item) => item.id)).toEqual(['nightly-retro-unavailable']);
    // A bare repository name still matches the fleet gate but carries no owner/repo field.
    const bare = await nightlyRetroBacklogItems({ repo: 'phantom', now: new Date(NOW), journal: journal(rows) });
    expect(bare).toHaveLength(1);
    expect(bare.every((item) => item.repo === undefined)).toBe(true);
    const again = await nightlyRetroBacklogItems({ repo: REPO, now: new Date(NOW), journal: journal(rows) });
    expect(again.map((item) => item.id)).toEqual(items.map((item) => item.id));
    // Shifted tallies on the same status keep the same id — no twin items.
    const shifted = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([...recurringRows('unavailable'), row(iso(NOW - DAY), 'unavailable')]),
    });
    expect(shifted.map((item) => item.id)).toEqual(items.map((item) => item.id));
    const limited = await nightlyRetroBacklogItems({ repo: REPO, now: new Date(NOW), journal: journal(rows), limit: 0 });
    expect(limited).toHaveLength(1);
  });

  it('states a truncated tail read and invalid rows inside the prompt', async () => {
    const items = await nightlyRetroBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal(recurringRows('unavailable'), { truncated: true, invalidRows: 2 }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('2 journal line(s) failed the journal contract');
  });
});

describe('foldNightlyRetroRows', () => {
  it('folds per-status cells with day spans and window totals', () => {
    const fold = foldNightlyRetroRows([
      row(iso(NOW - DAY), 'unavailable'),
      row(iso(NOW - 2 * DAY), 'busy'),
      row(iso(NOW - 2 * DAY), 'completed'),
      row(iso(NOW - 30 * DAY), 'unavailable'),
      row('not-a-date', 'unavailable'),
    ], { nowMs: NOW });
    expect(fold.runs).toBe(3);
    expect(fold.completed).toBe(1);
    expect(fold.skippedRows).toBe(2);
    const unavailable = fold.cells.find((cell) => cell.status === 'unavailable')!;
    expect(unavailable.rows).toBe(1);
    expect(unavailable.days.size).toBe(1);
    expect(unavailable.firstSeen).toBe(iso(NOW - DAY));
    const busy = fold.cells.find((cell) => cell.status === 'busy')!;
    expect(busy.rows).toBe(1);
  });
});

describe('nightly retro run journal store', () => {
  let runHome: string;

  beforeEach(async () => {
    runHome = await realpath(await mkdtemp(join(tmpdir(), 'phantom-nightly-retro-journal-')));
    vi.stubEnv('HOME', runHome);
    vi.stubEnv('ASHLR_HOME', join(runHome, '.ashlr'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(runHome, { recursive: true, force: true });
  });

  it('round-trips terminal run outcomes through the real journal', async () => {
    expect((await readNightlyRetroRuns()).state).toBe('missing');
    await recordNightlyRetroRun({ at: iso(NOW), status: 'completed', jobs: 4, reviews: 2, proposals: 1 });
    await recordNightlyRetroRun({ at: iso(NOW + DAY), status: 'unavailable' });
    await recordNightlyRetroRun({ at: iso(NOW + 2 * DAY), status: 'busy' });
    const read = await readNightlyRetroRuns();
    expect(read.state).toBe('read');
    expect(read.truncated).toBe(false);
    expect(read.invalidRows).toBe(0);
    expect(read.rows).toHaveLength(3);
    expect(read.rows[0]).toEqual({ v: 1, at: iso(NOW), status: 'completed', jobs: 4, reviews: 2, proposals: 1 });
    expect(read.rows[1]).toEqual({ v: 1, at: iso(NOW + DAY), status: 'unavailable' });
    expect(read.rows[2]).toEqual({ v: 1, at: iso(NOW + 2 * DAY), status: 'busy' });
  });

  it('never rejects on malformed outcomes and skips untimestamped rows', async () => {
    await recordNightlyRetroRun({ at: 'not-a-date', status: 'completed', jobs: 1, reviews: 0, proposals: 0 });
    await recordNightlyRetroRun({ at: iso(NOW), status: 'disabled' as never });
    await recordNightlyRetroRun({ at: iso(NOW), status: 'completed', jobs: -4, reviews: 1.5, proposals: Number.NaN });
    const read = await readNightlyRetroRuns();
    expect(read.rows).toHaveLength(1);
    // Malformed counts clamp to 0 on write, matching the sweep journal's contract.
    expect(read.rows[0]).toEqual({ v: 1, at: iso(NOW), status: 'completed', jobs: 0, reviews: 0, proposals: 0 });
  });

  it('counts malformed journal lines as invalid rows, never folds them', async () => {
    const file = nightlyRetroPath();
    await mkdir(learnHome(), { recursive: true, mode: 0o700 });
    writeFileSync(file, [
      JSON.stringify(row(iso(NOW - DAY), 'unavailable')),
      '{"v":1,"at":"bad","status":"unavailable"}',
      'not json at all',
      // 'completed' without its counts is off-contract.
      JSON.stringify({ v: 1, at: iso(NOW - DAY), status: 'completed' }),
      // 'unavailable' carrying counts is off-contract.
      JSON.stringify({ v: 1, at: iso(NOW - DAY), status: 'unavailable', jobs: 3, reviews: 0, proposals: 0 }),
      JSON.stringify({ v: 1, at: iso(NOW - DAY), status: 'exploded' }),
      '',
    ].join('\n') + '\n', { mode: 0o600 });
    const read = await readNightlyRetroRuns();
    expect(read.state).toBe('read');
    expect(read.rows).toHaveLength(1);
    expect(read.invalidRows).toBe(5);
    // The feed sees only the validated row: one run, one day — below the bars.
    const items = await nightlyRetroBacklogItems({ repo: REPO, now: new Date(NOW) });
    expect(items).toEqual([]);
  });

  it('feeds the real journal into items at the recurring bars', async () => {
    await recordNightlyRetroRun({ at: iso(NOW - DAY), status: 'unavailable' });
    await recordNightlyRetroRun({ at: iso(NOW - 2 * DAY), status: 'unavailable' });
    await recordNightlyRetroRun({ at: iso(NOW - 3 * DAY), status: 'unavailable' });
    const items = await nightlyRetroBacklogItems({ repo: REPO, now: new Date(NOW) });
    expect(items.map((item) => item.id)).toEqual(['nightly-retro-unavailable']);
  });
});

describe('runNightlyRetro journaling', () => {
  let runHome: string;

  async function seed(): Promise<void> {
    const input = join(learnHome(), 'retro-input');
    await mkdir(input, { recursive: true, mode: 0o700 });
    for (const name of ['jobs.jsonl', 'review-blocks.jsonl']) {
      await writeFile(join(input, name), await readFile(join(fixtures, name)), { mode: 0o600 });
    }
  }

  beforeEach(async () => {
    runHome = await realpath(await mkdtemp(join(tmpdir(), 'phantom-nightly-retro-run-')));
    vi.stubEnv('HOME', runHome);
    vi.stubEnv('ASHLR_HOME', join(runHome, '.ashlr'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(runHome, { recursive: true, force: true });
  });

  it('journals a completed night with its mined counts', async () => {
    await seed();
    expect((await runNightlyRetro(ENABLED, NIGHTLY_NOW)).status).toBe('completed');
    const read = await readNightlyRetroRuns();
    expect(read.state).toBe('read');
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({
      v: 1,
      at: new Date(NIGHTLY_NOW).toISOString(),
      status: 'completed',
    });
    expect(read.rows[0]!.jobs).toBeGreaterThan(0);
    expect(read.rows[0]!.reviews).toBeGreaterThan(0);
    expect(read.rows[0]!.proposals).toBeGreaterThanOrEqual(0);
  });

  it('journals an unavailable night without counts', async () => {
    // No retro-input files: readNightlyInputs refuses, the run is unavailable.
    expect((await runNightlyRetro(ENABLED, NIGHTLY_NOW)).status).toBe('unavailable');
    const read = await readNightlyRetroRuns();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toEqual({ v: 1, at: new Date(NIGHTLY_NOW).toISOString(), status: 'unavailable' });
  });

  it('journals a busy night when the state lock is held', async () => {
    await mkdir(learnHome(), { recursive: true, mode: 0o700 });
    const lock = acquireLocalStoreLock(join(learnHome(), '.retro-nightly.lock'), 0, { anchorPath: homedir(), exactPrivateStorage: true });
    expect(lock).not.toBeNull();
    try {
      expect((await runNightlyRetro(ENABLED, NIGHTLY_NOW)).status).toBe('busy');
    } finally {
      releaseLocalStoreLock(lock);
    }
    const read = await readNightlyRetroRuns();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toEqual({ v: 1, at: new Date(NIGHTLY_NOW).toISOString(), status: 'busy' });
  });

  it('writes no journal row for routine gate outcomes', async () => {
    expect((await runNightlyRetro({}, NIGHTLY_NOW)).status).toBe('disabled');
    expect((await runNightlyRetro(ENABLED, NIGHTLY_NOW - 1)).status).toBe('not-due');
    expect((await runNightlyRetro(ENABLED, NIGHTLY_NOW)).status).toBe('unavailable');
    const read = await readNightlyRetroRuns();
    expect(read.state).toBe('read');
    // Exactly one row: the 'unavailable' run. 'disabled' and 'not-due' wrote nothing.
    expect(read.rows).toEqual([{ v: 1, at: new Date(NIGHTLY_NOW).toISOString(), status: 'unavailable' }]);
  });
});

describe('nightlyRetroBacklogItems constants', () => {
  it('exposes the documented window, bars and item bounds', () => {
    expect(NIGHTLY_RETRO_WINDOW_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(NIGHTLY_RETRO_MIN_ROWS).toBe(3);
    expect(NIGHTLY_RETRO_MIN_DAYS).toBe(2);
    expect(NIGHTLY_RETRO_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
    expect(NIGHTLY_RETRO_STATUSES).toEqual(['completed', 'unavailable', 'busy']);
  });
});

describe('discoverBacklog wiring [improve-nightly-retro-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('appends feed items through discovery and dedupes on refresh', async () => {
    const sentinel = {
      id: 'nightly-retro-unavailable',
      title: 'Nightly retro mining keeps failing',
      prompt: 'Sentinel prompt naming the nightly-retro evidence.',
      area: 'nightly-retro',
      priority: 3 as const,
      repo: REPO,
    };
    feedMock.mockResolvedValueOnce([sentinel]);
    const first = await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
    const feedItems = first.items.filter((item) => item.id === sentinel.id);
    expect(feedItems).toHaveLength(1);
    expect(first.items.every((item) => validBacklogItem(item) !== null)).toBe(true);
    expect(appendUserBacklogItems(feedItems)).toBe(1);
    feedMock.mockResolvedValueOnce([sentinel]);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((item) => item.id === sentinel.id))).toBe(0);
    expect(readUserBacklogItems().filter((item) => item.id === sentinel.id)).toHaveLength(1);
  });
});
