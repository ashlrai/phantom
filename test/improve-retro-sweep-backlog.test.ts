import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  foldRetroSweepRows,
  RETRO_SWEEP_BACKLOG_MAX_ITEMS,
  RETRO_SWEEP_MIN_DAYS,
  RETRO_SWEEP_MIN_ROWS,
  RETRO_SWEEP_WINDOW_MS,
  retroSweepBacklogItems,
} from '../src/core/improve/retro-sweep-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';
import {
  readRetroSweeps,
  recordRetroSweep,
  retroSweepsPath,
  RETRO_SWEEP_SOURCES,
  type RetroSweepJournalRead,
  type RetroSweepJournalRow,
} from '../src/core/learn/retro/store.js';
import { sweepRetros, type RetroSweepDeps } from '../src/core/learn/retro/sweep.js';

vi.mock('../src/core/improve/retro-sweep-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/retro-sweep-backlog.js')>();
  return { ...actual, retroSweepBacklogItems: vi.fn(actual.retroSweepBacklogItems) };
});

const realFeed = (await vi.importActual<typeof import('../src/core/improve/retro-sweep-backlog.js')>(
  '../src/core/improve/retro-sweep-backlog.js',
)).retroSweepBacklogItems;
const feedMock = vi.mocked(retroSweepBacklogItems);

const REPO = 'ashlrai/phantom';
const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

function row(sweptAt: string, unavailable: readonly string[], over: Partial<RetroSweepJournalRow> = {}): RetroSweepJournalRow {
  return { v: 1, sweptAt, created: 0, candidates: 0, modelRefined: 0, unavailable: [...unavailable], ...over };
}

function journal(rows: readonly RetroSweepJournalRow[], over: Partial<RetroSweepJournalRead> = {}): RetroSweepJournalRead {
  return { state: 'read', rows: [...rows], truncated: false, invalidRows: 0, ...over };
}

/** Three in-window sweeps carrying `source` across three distinct UTC days — the recurring shape. */
function recurringRows(source: string, created = 0): RetroSweepJournalRow[] {
  return [
    row(iso(NOW - DAY), [source], { created }),
    row(iso(NOW - 2 * DAY), [source, 'inbox']),
    row(iso(NOW - 3 * DAY), [source]),
  ];
}

let previousAshlrHome: string | undefined;
let home: string;

beforeEach(() => {
  feedMock.mockReset();
  feedMock.mockImplementation(realFeed);
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-retro-sweep-backlog-'));
  process.env.ASHLR_HOME = home;
  // The learn store resolves homedir()/.ashlr/learn — clear it so state
  // other suites left in this worker's home cannot leak in.
  rmSync(join(homedir(), '.ashlr', 'learn'), { recursive: true, force: true });
});

afterEach(() => {
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

describe('retroSweepBacklogItems', () => {
  it('emits one valid item per source at the recurring bars', async () => {
    const items = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal(recurringRows('cloud', 4)),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.id).toBe('retro-sweep-cloud');
    expect(item.title).toContain('cloud task store');
    expect(item.area).toBe('retro-sweep');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain("'cloud'");
    expect(item.prompt).toContain('3 of 3 in-window completed sweep(s)');
    expect(item.prompt).toContain('3 distinct UTC days');
    expect(item.prompt).toContain('retro-sweeps.jsonl');
    expect(item.prompt).toContain('learn.retro-sweep.v1');
    expect(item.prompt).toContain('listCloudTasks');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet below the recurring bars: too few rows or a single day', async () => {
    const twoRows = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([row(iso(NOW - DAY), ['cloud']), row(iso(NOW - 2 * DAY), ['cloud'])]),
    });
    expect(twoRows).toEqual([]);
    // Three rows but all on one UTC day is a burst, not recurrence.
    const oneDay = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([
        row('2026-11-19T01:00:00.000Z', ['cloud']),
        row('2026-11-19T13:00:00.000Z', ['cloud']),
        row('2026-11-19T23:00:00.000Z', ['cloud']),
      ]),
    });
    expect(oneDay).toEqual([]);
    // Rows outside the window do not count toward the bars.
    const stale = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal([
        row(iso(NOW - RETRO_SWEEP_WINDOW_MS - DAY), ['cloud']),
        row(iso(NOW - RETRO_SWEEP_WINDOW_MS - 2 * DAY), ['cloud']),
        row(iso(NOW - DAY), ['cloud']),
      ]),
    });
    expect(stale).toEqual([]);
  });

  it('withholds on a null or non-read journal', async () => {
    const rows = recurringRows('cloud');
    expect(await retroSweepBacklogItems({ repo: REPO, journal: null })).toEqual([]);
    for (const state of ['missing', 'degraded'] as const) {
      expect(await retroSweepBacklogItems({ repo: REPO, journal: journal(rows, { state }) })).toEqual([]);
    }
    // A read journal with no rows is a quiet window, not evidence.
    expect(await retroSweepBacklogItems({ repo: REPO, journal: journal([]) })).toEqual([]);
  });

  it('gates on the fleet repository and orders cells by recorded rows', async () => {
    const rows = [
      ...recurringRows('cloud'),
      row(iso(NOW - DAY), ['ledger']),
      row(iso(NOW - 2 * DAY), ['ledger']),
      row(iso(NOW - 4 * DAY), ['ledger']),
    ];
    expect(await retroSweepBacklogItems({ repo: 'ashlrai/other-repo', now: new Date(NOW), journal: journal(rows) })).toEqual([]);
    const items = await retroSweepBacklogItems({ repo: REPO, now: new Date(NOW), journal: journal(rows) });
    // 'cloud' and 'ledger' each sit on 3 rows across 3 days; 'inbox' rides
    // only one row inside recurringRows and stays below the bars.
    expect(items.map((item) => item.id)).toEqual(['retro-sweep-cloud', 'retro-sweep-ledger']);
    // A bare repository name still matches the fleet gate but carries no owner/repo field.
    const bare = await retroSweepBacklogItems({ repo: 'phantom', now: new Date(NOW), journal: journal(rows) });
    expect(bare).toHaveLength(2);
    expect(bare.every((item) => item.repo === undefined)).toBe(true);
    const limited = await retroSweepBacklogItems({ repo: REPO, now: new Date(NOW), journal: journal(rows), limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('counts partial-evidence labels as degradation the sweep flags', async () => {
    const items = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal(recurringRows('execution-proposal-join')),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('retro-sweep-execution-proposal-join');
    expect(items[0]!.prompt).toContain('trajectory→proposal join');
    expect(items[0]!.prompt).toContain('proposalJoinComplete');
  });

  it('skips off-vocabulary labels and derives stable ids', async () => {
    const opts = {
      repo: REPO,
      now: new Date(NOW),
      journal: journal([
        row(iso(NOW - DAY), ['not-a-source', 'cloud']),
        row(iso(NOW - 2 * DAY), ['cloud']),
        row(iso(NOW - 3 * DAY), ['cloud']),
      ]),
    };
    const items = await retroSweepBacklogItems(opts);
    expect(items.map((item) => item.id)).toEqual(['retro-sweep-cloud']);
    const again = await retroSweepBacklogItems(opts);
    expect(again.map((item) => item.id)).toEqual(items.map((item) => item.id));
    // Shifted tallies on the same source keep the same id — no twin items.
    const shifted = await retroSweepBacklogItems({
      ...opts,
      journal: journal(recurringRows('cloud', 9)),
    });
    expect(shifted.map((item) => item.id)).toEqual(items.map((item) => item.id));
  });

  it('states a truncated tail read as a lower bound inside the prompt', async () => {
    const items = await retroSweepBacklogItems({
      repo: REPO,
      now: new Date(NOW),
      journal: journal(recurringRows('retro-store'), { truncated: true }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('saveRetro');
  });
});

describe('foldRetroSweepRows', () => {
  it('folds per-source cells with day spans and window totals', () => {
    const fold = foldRetroSweepRows([
      row(iso(NOW - DAY), ['cloud', 'inbox'], { created: 2, candidates: 1 }),
      row(iso(NOW - 2 * DAY), ['cloud']),
      row(iso(NOW - 30 * DAY), ['cloud']),
      row('not-a-date', ['cloud']),
    ], { nowMs: NOW });
    expect(fold.sweeps).toBe(2);
    expect(fold.skippedRows).toBe(2);
    expect(fold.created).toBe(2);
    expect(fold.candidates).toBe(1);
    const cloud = fold.cells.find((cell) => cell.source === 'cloud')!;
    expect(cloud.rows).toBe(2);
    expect(cloud.days.size).toBe(2);
    expect(cloud.firstSeen).toBe(iso(NOW - 2 * DAY));
    expect(cloud.lastSeen).toBe(iso(NOW - DAY));
    const inbox = fold.cells.find((cell) => cell.source === 'inbox')!;
    expect(inbox.rows).toBe(1);
  });
});

describe('sweep journal store', () => {
  it('round-trips completed sweep outcomes through the real journal', async () => {
    expect((await readRetroSweeps()).state).toBe('missing');
    await recordRetroSweep({ sweptAt: iso(NOW), created: 3, candidates: 2, modelRefined: 1, unavailable: ['cloud', 'ledger', 'cloud'] });
    await recordRetroSweep({ sweptAt: iso(NOW + DAY), created: 0, candidates: 0, modelRefined: 0, unavailable: [] });
    const read = await readRetroSweeps();
    expect(read.state).toBe('read');
    expect(read.truncated).toBe(false);
    expect(read.invalidRows).toBe(0);
    expect(read.rows).toHaveLength(2);
    // Dedupe + sort applied defensively on write.
    expect(read.rows[0]).toMatchObject({ v: 1, sweptAt: iso(NOW), created: 3, candidates: 2, modelRefined: 1, unavailable: ['cloud', 'ledger'] });
    expect(read.rows[1]!.unavailable).toEqual([]);
  });

  it('never rejects on malformed outcomes and skips untimestamped rows', async () => {
    await recordRetroSweep({ sweptAt: 'not-a-date', created: 1, candidates: 0, modelRefined: 0, unavailable: ['cloud'] });
    await recordRetroSweep({ sweptAt: iso(NOW), created: -4, candidates: 1.5, modelRefined: Number.NaN, unavailable: ['cloud', 42 as never, ''] });
    const read = await readRetroSweeps();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ created: 0, candidates: 0, modelRefined: 0, unavailable: ['cloud'] });
  });

  it('counts malformed journal lines as invalid rows, never folds them', async () => {
    const file = retroSweepsPath();
    mkdirSync(join(homedir(), '.ashlr', 'learn'), { recursive: true });
    writeFileSync(file, [
      JSON.stringify(row(iso(NOW - DAY), ['cloud'])),
      '{"v":1,"sweptAt":"bad"}',
      'not json at all',
      JSON.stringify({ v: 1, sweptAt: iso(NOW - DAY), created: 0, candidates: 0, modelRefined: 0, unavailable: ['bogus-source'] }),
      JSON.stringify({ v: 1, sweptAt: iso(NOW - DAY), created: -1, candidates: 0, modelRefined: 0, unavailable: [] }),
      '',
    ].join('\n') + '\n', { mode: 0o600 });
    const read = await readRetroSweeps();
    expect(read.state).toBe('read');
    expect(read.rows).toHaveLength(1);
    expect(read.invalidRows).toBe(4);
    // The feed sees only the validated row: one sweep, one day — below the bars.
    const items = await retroSweepBacklogItems({ repo: REPO, now: new Date(NOW) });
    expect(items).toEqual([]);
  });

  it('names invalid journal lines inside the emitted prompt', async () => {
    const file = retroSweepsPath();
    mkdirSync(join(homedir(), '.ashlr', 'learn'), { recursive: true });
    writeFileSync(file, [
      ...recurringRows('cloud').map((r) => JSON.stringify(r)),
      'torn line',
      '',
    ].join('\n') + '\n', { mode: 0o600 });
    const items = await retroSweepBacklogItems({ repo: REPO, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('1 journal line(s) failed the learn.retro-sweep.v1 contract');
  });
});

describe('sweepRetros journaling', () => {
  const quietDeps = (over: Partial<RetroSweepDeps> = {}): RetroSweepDeps => ({
    now: () => NOW,
    readLedger: async () => ({ entries: [], head: null, chain: 'empty', brokenAtSeq: null, reason: null }) as never,
    decidedProposals: () => [],
    loadProposal: () => null,
    cloudTasks: () => [],
    leaderActions: () => [],
    model: null,
    ...over,
  });

  beforeEach(() => {
    rmSync(join(homedir(), '.ashlr'), { recursive: true, force: true });
  });

  it('journals the completed outcome including unavailable sources', async () => {
    const result = await sweepRetros(quietDeps({ cloudTasks: () => { throw new Error('boom'); } }));
    expect(result.unavailable).toEqual(['cloud']);
    const read = await readRetroSweeps();
    expect(read.state).toBe('read');
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({
      sweptAt: iso(NOW),
      created: result.created,
      candidates: result.candidates,
      modelRefined: result.modelRefined,
      unavailable: ['cloud'],
    });
  });

  it('journals a clean sweep with an empty unavailable list', async () => {
    await sweepRetros(quietDeps());
    const read = await readRetroSweeps();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]!.unavailable).toEqual([]);
    expect(read.rows[0]!.sweptAt).toBe(iso(NOW));
  });
});

describe('retroSweepBacklogItems constants', () => {
  it('exposes the documented window, bars and item bounds', () => {
    expect(RETRO_SWEEP_WINDOW_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(RETRO_SWEEP_MIN_ROWS).toBe(3);
    expect(RETRO_SWEEP_MIN_DAYS).toBe(2);
    expect(RETRO_SWEEP_BACKLOG_MAX_ITEMS).toBeGreaterThan(0);
    // The closed vocabulary the journal validates against covers every
    // label runSweep's guards and store-failure pushes emit.
    expect(RETRO_SWEEP_SOURCES).toEqual(expect.arrayContaining([
      'ledger', 'inbox', 'cloud', 'devin', 'leader', 'outside-pr',
      'execution-feedback', 'execution-feedback-partial', 'execution-proposal-join',
      'retro-store', 'knowledge-store',
    ]));
  });
});

describe('discoverBacklog wiring [improve-retro-sweep-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('appends feed items through discovery and dedupes on refresh', async () => {
    const sentinel = {
      id: 'retro-sweep-cloud',
      title: 'Retro sweep keeps failing on the cloud task store',
      prompt: 'Sentinel prompt naming the retro-sweep evidence.',
      area: 'retro-sweep',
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
