import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldMergedPerDayRows,
  MERGED_PER_DAY_BACKLOG_MAX_ITEMS,
  MERGED_PER_DAY_JOURNAL_MAX_BYTES,
  parseMergedPerDayText,
  mergedPerDayBacklogItems,
  type MergedPerDayJournalRow,
} from '../src/core/improve/merged-per-day-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-mpday-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const DAY_MS = 24 * 60 * 60 * 1000;
/** UTC day string `days` before NOW's day. */
const dayAgo = (days: number): string => new Date(NOW_MS - days * DAY_MS).toISOString().slice(0, 10);

const REPO = 'ashlrai/phantom';
const OTHER = 'ashlrai/lexicon';

/** One complete fleet.merged-per-day.v1 row as the metrics command writes it. */
const row = (repo: string, day: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, schema: 'fleet.merged-per-day.v1', repo, day,
  merged: 12, direct: 0, verified: true, unverifiedBecause: [],
  source: 'git-first-parent', ref: 'refs/remotes/origin/HEAD',
  tipSha: 'a'.repeat(40), tipCommittedAt: `${day}T23:59:00Z`,
  prRange: [100, 200], measuredAt: `${day}T23:59:30Z`,
  ...over,
});

const journal = (rows: Array<Record<string, unknown> | string>): string =>
  rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

/** Write the metrics journal inside the temp runs dir. */
const writeJournal = (rows: Array<Record<string, unknown> | string> | string): string => {
  const dir = path.join(home, '.ashlr-runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'merged-per-day.jsonl');
  fs.writeFileSync(file, typeof rows === 'string' ? rows : journal(rows));
  return file;
};

const toRows = (rows: Array<Record<string, unknown>>): MergedPerDayJournalRow[] =>
  parseMergedPerDayText(journal(rows)).rows;

describe('parseMergedPerDayText', () => {
  it('keeps contract rows and counts malformed or off-contract lines', () => {
    const { rows, invalidRows } = parseMergedPerDayText(journal([
      'not json',
      row(REPO, dayAgo(1)),
      // off-contract rows:
      '{"schema":"fleet.merged-per-day.v1"}',
      row(REPO, '2026-13-40'),
      row(REPO, dayAgo(2), { verified: 'yes' }),
      row(REPO, dayAgo(3), { merged: -1 }),
      row(REPO, dayAgo(4), { merged: 1.5 }),
      row(REPO, dayAgo(5), { direct: 'x' }),
      row(REPO, dayAgo(6), { schema: 'other.v9' }),
      row(REPO, dayAgo(7), { source: 'gh-api' }),
      row(REPO, dayAgo(8), { unverifiedBecause: 'history-short' }),
      row(REPO, dayAgo(9), { prRange: [5] }),
      row(REPO, dayAgo(10), { measuredAt: 'not a date' }),
      row('not a repo', dayAgo(11)),
      row(REPO, dayAgo(12), { tipCommittedAt: 'garbage' }),
    ]));
    expect(rows).toHaveLength(1);
    expect(invalidRows).toBe(14);
    expect(rows[0]).toMatchObject({ repo: REPO, day: dayAgo(1), merged: 12, direct: 0, verified: true });
  });

  it('accepts unverified rows and null prRange', () => {
    const { rows, invalidRows } = parseMergedPerDayText(journal([
      row(REPO, dayAgo(1), { verified: false, unverifiedBecause: ['history-short'], prRange: null, merged: 0, direct: 3 }),
    ]));
    expect(invalidRows).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ verified: false, unverifiedBecause: ['history-short'], direct: 3 });
  });
});

describe('foldMergedPerDayRows', () => {
  it('keeps the last verified row per (repo, day) and the last row when none verified', () => {
    const cells = foldMergedPerDayRows(toRows([
      // Same pair measured unverified then verified: verified wins.
      row(REPO, dayAgo(1), { verified: false, unverifiedBecause: ['history-short'], direct: 9, merged: 0 }),
      row(REPO, dayAgo(1), { verified: true, direct: 2, merged: 8 }),
      row(REPO, dayAgo(2), { verified: true, direct: 1, merged: 4 }),
      // Same pair unverified twice: the later line supersedes.
      row(OTHER, dayAgo(1), { verified: false, unverifiedBecause: ['history-short'] }),
      row(OTHER, dayAgo(1), { verified: false, unverifiedBecause: ['day-incomplete', 'duplicate-pr'] }),
      row(OTHER, dayAgo(2), { verified: false, unverifiedBecause: ['history-short'] }),
      // A verified row followed by a stray unverified keeps verified.
      row('ashlrai/stack', dayAgo(2), { verified: true, direct: 1 }),
      row('ashlrai/stack', dayAgo(2), { verified: false, unverifiedBecause: ['dates-not-monotonic'] }),
      row('ashlrai/stack', dayAgo(3), { verified: true, direct: 1 }),
      // Two verified rows same pair: last wins.
      row('ashlrai/locus', dayAgo(3), { verified: true, direct: 1, merged: 5 }),
      row('ashlrai/locus', dayAgo(3), { verified: true, direct: 4, merged: 9 }),
      row('ashlrai/locus', dayAgo(4), { verified: true, direct: 1, merged: 2 }),
    ]), { nowMs: NOW_MS });
    const phantom = cells.find((c) => c.repo === REPO)!;
    expect(phantom.verifiedDays).toBe(2);
    expect(phantom.directDays).toBe(2);
    expect(phantom.directCommits).toBe(3); // verified rows' 2 + 1, not the unverified 9
    expect(phantom.unverifiedDays).toBe(0);
    const lexicon = cells.find((c) => c.repo === OTHER)!;
    expect(lexicon.unverifiedDays).toBe(2);
    expect(lexicon.unverifiedReasons).toEqual({ 'day-incomplete': 1, 'duplicate-pr': 1, 'history-short': 1 });
    const stack = cells.find((c) => c.repo === 'ashlrai/stack')!;
    expect(stack.verifiedDays).toBe(2);
    expect(stack.directCommits).toBe(2);
    const locus = cells.find((c) => c.repo === 'ashlrai/locus')!;
    expect(locus.directCommits).toBe(5); // last verified wins on day 3, plus day 4's 1
    expect(locus.mergedTotal).toBe(11); // day 3's superseded merged:5 never counts; 9 + 2
  });

  it('windows on the measured day and drops future-dated evidence', () => {
    const cells = foldMergedPerDayRows(toRows([
      row(REPO, dayAgo(31), { verified: true, direct: 5 }),  // outside 30-day window
      row(REPO, dayAgo(29), { verified: true, direct: 1 }),
      row(REPO, dayAgo(1), { verified: true, direct: 1 }),
      // measuredAt beyond skew: corrupt, excluded.
      row(OTHER, dayAgo(2), { verified: true, direct: 3, measuredAt: new Date(NOW_MS + 3_600_000).toISOString() }),
      // measuredAt inside skew tolerance still folds.
      row('ashlrai/stack', dayAgo(2), { verified: true, direct: 2, measuredAt: new Date(NOW_MS + 30_000).toISOString() }),
      row('ashlrai/stack', dayAgo(3), { verified: true, direct: 1, measuredAt: new Date(NOW_MS + 30_000).toISOString() }),
    ]), { nowMs: NOW_MS });
    const phantom = cells.find((c) => c.repo === REPO)!;
    expect(phantom.directDays).toBe(2); // the 31-day-old row never reached the cell
    expect(phantom.firstDirectDay).toBe(dayAgo(29));
    expect(phantom.lastDay).toBe(dayAgo(1));
    expect(cells.find((c) => c.repo === OTHER)).toBeUndefined();
    expect(cells.find((c) => c.repo === 'ashlrai/stack')!.directDays).toBe(2);
  });

  it('drops cells below the recurring bars', () => {
    const cells = foldMergedPerDayRows(toRows([
      row(REPO, dayAgo(1), { verified: true, direct: 7 }),           // one direct day — below bar
      row(OTHER, dayAgo(1), { verified: false, unverifiedBecause: ['history-short'] }), // one unverified day — below bar
      row('ashlrai/stack', dayAgo(5), { verified: true, direct: 0, merged: 4 }),         // clean verified day
    ]), { nowMs: NOW_MS });
    expect(cells).toEqual([]);
  });
});

describe('mergedPerDayBacklogItems', () => {
  it('emits a direct-landing item for recurring verified non-PR commits', async () => {
    writeJournal([
      row(REPO, dayAgo(6), { verified: true, direct: 2, merged: 9 }),
      row(REPO, dayAgo(3), { verified: true, direct: 1, merged: 11 }),
      row(REPO, dayAgo(1), { verified: true, direct: 0, merged: 14 }),
      row(REPO, dayAgo(40), { verified: true, direct: 9 }), // outside window
    ]);
    const items = await mergedPerDayBacklogItems({ now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'default-branch-landings' });
    expect(item.id).toMatch(/^merged-per-day-direct-[0-9a-f]{16}$/);
    expect(item.title).toContain(REPO);
    expect(item.prompt).toContain('non-PR commits');
    expect(item.prompt).toContain('3 first-parent commit(s)');
    expect(item.prompt).toContain('2 distinct verified days');
    expect(item.prompt).toContain('merged-per-day.jsonl');
    expect(item.prompt).toContain('merge-queue-loop.mjs metrics');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).not.toContain(dayAgo(40));
  });

  it('emits an unverified-measurement item quoting the recorded reasons', async () => {
    writeJournal([
      row(REPO, dayAgo(5), { verified: false, unverifiedBecause: ['history-short'], merged: 0, direct: 4 }),
      row(REPO, dayAgo(2), { verified: false, unverifiedBecause: ['history-short', 'dates-not-monotonic'], merged: 3, direct: 0 }),
      row(REPO, dayAgo(1), { verified: true, direct: 0, merged: 6 }),
    ]);
    const items = await mergedPerDayBacklogItems({ now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'merge-metrics' });
    expect(item.id).toMatch(/^merged-per-day-unverified-[0-9a-f]{16}$/);
    expect(item.prompt).toContain('unmeasurable');
    expect(item.prompt).toContain('history-short');
    expect(item.prompt).toContain('dates-not-monotonic');
    // The unverified rows' direct:4 and merged:3 are context, never the landing bar:
    // no direct item may emit from unverified evidence.
    expect(items.some((i) => i.id.startsWith('merged-per-day-direct-'))).toBe(false);
  });

  it('emits both items for a repo whose landings and measurements both broke', async () => {
    writeJournal([
      row(REPO, dayAgo(6), { verified: true, direct: 2, merged: 5 }),
      row(REPO, dayAgo(4), { verified: true, direct: 1, merged: 7 }),
      row(REPO, dayAgo(3), { verified: false, unverifiedBecause: ['duplicate-pr'], merged: 0 }),
      row(REPO, dayAgo(2), { verified: false, unverifiedBecause: ['duplicate-pr'], merged: 0 }),
    ]);
    const items = await mergedPerDayBacklogItems({ now: NOW });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.area).sort()).toEqual(['default-branch-landings', 'merge-metrics']);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('emits nothing below the bars, on a missing journal, or on a non-file path', async () => {
    // One direct day and one unverified day — both below their bars.
    writeJournal([
      row(REPO, dayAgo(2), { verified: true, direct: 5 }),
      row(OTHER, dayAgo(2), { verified: false, unverifiedBecause: ['history-short'] }),
    ]);
    expect(await mergedPerDayBacklogItems({ now: NOW })).toEqual([]);
    // Missing journal.
    fs.rmSync(path.join(home, '.ashlr-runs', 'metrics', 'merged-per-day.jsonl'));
    expect(await mergedPerDayBacklogItems({ now: NOW })).toEqual([]);
    // A directory squats on the journal path → not-file → no items, never a throw.
    fs.mkdirSync(path.join(home, '.ashlr-runs', 'metrics', 'merged-per-day.jsonl'), { recursive: true });
    expect(await mergedPerDayBacklogItems({ now: NOW })).toEqual([]);
  });

  it('self-targets each measured repo', async () => {
    writeJournal([
      row(REPO, dayAgo(4), { verified: true, direct: 1 }),
      row(REPO, dayAgo(2), { verified: true, direct: 2 }),
      row(OTHER, dayAgo(4), { verified: true, direct: 1 }),
      row(OTHER, dayAgo(2), { verified: true, direct: 3 }),
    ]);
    const items = await mergedPerDayBacklogItems({ now: NOW });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.repo).sort()).toEqual([OTHER, REPO].sort());
  });

  it('derives stable ids so a refresh re-adds nothing and honors the limit', async () => {
    const rows = [
      row(REPO, dayAgo(5), { verified: true, direct: 1 }),
      row(REPO, dayAgo(3), { verified: true, direct: 2 }),
      row(OTHER, dayAgo(5), { verified: false, unverifiedBecause: ['history-short'] }),
      row(OTHER, dayAgo(3), { verified: false, unverifiedBecause: ['history-short'] }),
    ];
    writeJournal(rows);
    const first = await mergedPerDayBacklogItems({ now: NOW });
    const second = await mergedPerDayBacklogItems({ now: NOW });
    expect(first).toHaveLength(2);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...rows, row(REPO, dayAgo(1), { verified: true, direct: 4 })]);
    const third = await mergedPerDayBacklogItems({ now: NOW });
    expect(third.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const limited = await mergedPerDayBacklogItems({ now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.length).toBeLessThanOrEqual(MERGED_PER_DAY_BACKLOG_MAX_ITEMS);
  });

  it('states a truncated tail as a recorded floor in the prompt', async () => {
    const file = writeJournal([
      row(REPO, dayAgo(5), { verified: true, direct: 1 }),
      row(REPO, dayAgo(3), { verified: true, direct: 2 }),
    ]);
    // Pad past the 8 MiB tail so the read reports truncated.
    fs.writeFileSync(file, 'x'.repeat(MERGED_PER_DAY_JOURNAL_MAX_BYTES + 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await mergedPerDayBacklogItems({ now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('recorded floor');
  });

  it('appends merged-per-day items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp days
    // relative to now — two distinct days inside the window.
    const now = Date.now();
    const realDay = (days: number): string => new Date(now - days * DAY_MS).toISOString().slice(0, 10);
    // measuredAt stays safely in the past so the skew bound never clips it.
    const measuredAt = new Date(now - 3_600_000).toISOString();
    writeJournal([
      row(REPO, realDay(4), { verified: true, direct: 1, merged: 8, measuredAt }),
      row(REPO, realDay(2), { verified: true, direct: 3, merged: 10, measuredAt }),
      row(REPO, realDay(1), { verified: false, unverifiedBecause: ['history-short'], merged: 0, direct: 0, measuredAt }),
      row(REPO, realDay(0), { verified: false, unverifiedBecause: ['history-short'], merged: 0, direct: 0, measuredAt }),
    ]);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('merged-per-day-'));
    expect(mine.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(mine.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('merged-per-day-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('merged-per-day-'))).toHaveLength(mine.length);
  });
});
