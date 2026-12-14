/**
 * outside-pr-area-backlog — outside-PR outcomes folded per
 * (repository, journaled area label) into self-improvement backlog items.
 *
 * Contract:
 *   - A cell emits only at OUTSIDE_PR_AREA_RECURRING (3) failed
 *     submissions — reverted merges plus non-superseded closures —
 *     inside the 30-day window; 'unknown' verdicts, unlabeled rows
 *     (areas null or []) and out-of-window stamps never count toward
 *     the bar or form a cell.
 *   - A multi-label submission counts once per area label — cells are
 *     "submissions touching the area", not a partition.
 *   - Items self-target the fleet repository the outside PRs landed
 *     on; ids are stable per (repo, area) so a refresh re-adds
 *     nothing.
 *   - Closures superseded by a same-key in-window merge drop first —
 *     the merge is the later truth; kept merges quote as the landed
 *     denominator and degraded scan coverage is named in the prompt.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import {
  foldOutsidePrAreaCells,
  OUTSIDE_PR_AREA_MAX_ITEMS,
  OUTSIDE_PR_AREA_WINDOW_HOURS,
  outsidePrAreaBacklogItems,
} from '../src/core/improve/outside-pr-area-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  OUTSIDE_PR_CLOSED_SCHEMA,
  OUTSIDE_PR_OUTCOME_JOURNAL_NAME,
  OUTSIDE_PR_OUTCOME_SCHEMA,
  OUTSIDE_PR_SCAN_SCHEMA,
  type OutsidePrClosedJournalRow,
  type OutsidePrOutcomeJournalRow,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const daysAgo = (days: number): string => new Date(NOW - days * DAY).toISOString();

const JOURNAL = join('metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME);

const outcomeLine = (
  repo: string,
  number: number,
  verdict: 'yes' | 'no' | 'unknown',
  mergedDaysAgo: number,
  over: Record<string, unknown> = {},
): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent: 'devin', model: null,
  mergedAt: daysAgo(mergedDaysAgo), createdAt: null, reviews: null, ci: null, diff: null,
  areas: ['src/core'], reverted: verdict, ...over,
});

const closedLine = (
  repo: string,
  number: number,
  closedDaysAgo: number,
  over: Record<string, unknown> = {},
): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent: 'devin', model: null,
  closedAt: daysAgo(closedDaysAgo), createdAt: null, reviews: null, ci: null, diff: null,
  areas: ['src/core'], ...over,
});

const scanLine = (over: Record<string, unknown> = {}): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_SCAN_SCHEMA, at: AT,
  sourceState: 'healthy', windowDays: 30, since: daysAgo(30), revertLedger: 'read',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 5, hitLimit: false, prs: 5 }],
  ...over,
});

const outcomeRow = (
  repo: string,
  number: number,
  verdict: 'yes' | 'no' | 'unknown',
  mergedAt: string,
  over: Partial<OutsidePrOutcomeJournalRow> = {},
): OutsidePrOutcomeJournalRow => ({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `fix ${number}`, author: 'ext-dev', agent: 'devin', model: null,
  mergedAt, createdAt: null, reviews: null, ci: null, diff: null,
  areas: ['src/core'], baseRefName: null, baseIsDefault: null, reverted: verdict, ...over,
});

const closedRow = (
  repo: string,
  number: number,
  closedAt: string,
  over: Partial<OutsidePrClosedJournalRow> = {},
): OutsidePrClosedJournalRow => ({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `fix ${number}`, author: 'ext-dev', agent: 'devin', model: null,
  closedAt, createdAt: null, reviews: null, ci: null, diff: null,
  areas: ['src/core'], ...over,
});

describe('foldOutsidePrAreaCells', () => {
  const opts = { nowMs: NOW, windowHours: OUTSIDE_PR_AREA_WINDOW_HOURS };

  it('groups in-window submissions per (repo, area) with verdict tallies', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'yes', daysAgo(2)),
      outcomeRow('acme/widgets', 2, 'no', daysAgo(3)),
      outcomeRow('acme/widgets', 3, 'unknown', daysAgo(4)),
      outcomeRow('acme/widgets', 4, 'yes', daysAgo(5), { areas: ['docs/guide', 'src/core'] }),
      outcomeRow('acme/other', 5, 'yes', daysAgo(2), { areas: ['docs/guide'] }),
      outcomeRow('acme/other', 6, 'yes', daysAgo(3), { areas: ['docs/guide'] }),
      outcomeRow('acme/other', 7, 'yes', daysAgo(4), { areas: ['docs/guide'] }),
    ], [
      closedRow('acme/widgets', 8, daysAgo(1)),
    ], opts);
    // acme/widgets/src/core: 2 reverted merges + 1 closure = 3 failures; kept 1, unknown 1.
    // acme/other/docs/guide: 3 reverted merges = 3 failures.
    // acme/widgets/docs/guide: merge #4 only = 1 submission, below bar.
    expect(cells).toHaveLength(2);
    const widgets = cells.find((c) => c.repo === 'acme/widgets' && c.area === 'src/core')!;
    expect(widgets).toMatchObject({
      submissions: 5, reverted: 2, closed: 1, failures: 3, kept: 1, unknown: 1,
    });
    const other = cells.find((c) => c.repo === 'acme/other')!;
    expect(other).toMatchObject({ area: 'docs/guide', submissions: 3, reverted: 3, failures: 3 });
    // Sorted by failures desc, then repo, then area — both tie at 3, repo order wins.
    expect(cells.map((c) => `${c.repo}:${c.area}`)).toEqual(['acme/other:docs/guide', 'acme/widgets:src/core']);
  });

  it('counts a multi-label submission once per area without partitioning', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'yes', daysAgo(2), { areas: ['src/core', 'docs/guide'] }),
      outcomeRow('acme/widgets', 2, 'yes', daysAgo(3), { areas: ['src/core', 'docs/guide'] }),
      outcomeRow('acme/widgets', 3, 'yes', daysAgo(4), { areas: ['src/core', 'docs/guide'] }),
      outcomeRow('acme/widgets', 4, 'yes', daysAgo(5), { areas: ['src/core', 'src/core'] }),
    ], [], opts);
    // #4's duplicate label dedupes — it counts once on src/core, which
    // therefore sees all four merges while docs/guide sees only the
    // three multi-label rows.
    expect(cells).toHaveLength(2);
    const core = cells.find((c) => c.area === 'src/core')!;
    expect(core).toMatchObject({ submissions: 4, reverted: 4, failures: 4 });
    const docs = cells.find((c) => c.area === 'docs/guide')!;
    expect(docs).toMatchObject({ submissions: 3, reverted: 3, failures: 3 });
  });

  it('never counts unknown verdicts, unlabeled rows, or out-of-window stamps', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'unknown', daysAgo(2)),
      outcomeRow('acme/widgets', 2, 'unknown', daysAgo(3)),
      outcomeRow('acme/widgets', 3, 'unknown', daysAgo(4)),
      outcomeRow('acme/widgets', 4, 'yes', daysAgo(40)), // outside the 30-day window
      outcomeRow('acme/widgets', 5, 'yes', daysAgo(1), { areas: null }),
      outcomeRow('acme/widgets', 6, 'yes', daysAgo(1), { areas: [] }),
    ], [
      closedRow('acme/widgets', 7, daysAgo(45)), // outside the window
      closedRow('acme/widgets', 8, daysAgo(1), { areas: null }),
      closedRow('acme/widgets', 9, daysAgo(1), { areas: [] }),
      // The unknown-verdict merges and unlabeled/out-of-window rows all
      // fail to reach a cell; nothing clears the bar.
    ], opts);
    expect(cells).toEqual([]);
  });

  it('tallies a non-default-base merge\'s journaled \'no\' as unknown, never kept', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'yes', daysAgo(2)),
      outcomeRow('acme/widgets', 2, 'yes', daysAgo(3)),
      outcomeRow('acme/widgets', 3, 'yes', daysAgo(4)),
      // #4 merged into a feature branch: recorded baseIsDefault false,
      // so the default-branch revert ledger cannot verify its 'no' —
      // the standing tallies unknown, never kept.
      outcomeRow('acme/widgets', 4, 'no', daysAgo(5), { baseRefName: 'feature/parent', baseIsDefault: false }),
      // #5's default-branch read failed (baseIsDefault null): absent
      // evidence never reclassifies the journaled verdict — 'no' stays kept.
      outcomeRow('acme/widgets', 5, 'no', daysAgo(6), { baseRefName: 'master', baseIsDefault: null }),
      // #6 is the same non-default merge carrying a standing revert —
      // the positive default-branch match still counts reverted.
      outcomeRow('acme/widgets', 6, 'yes', daysAgo(7), { baseRefName: 'feature/parent', baseIsDefault: false }),
    ], [], opts);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ submissions: 6, reverted: 4, kept: 1, unknown: 1, failures: 4 });
  });

  it('drops closures superseded by a same-key in-window merge', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'no', daysAgo(2)), // merged 2d ago
      outcomeRow('acme/widgets', 2, 'yes', daysAgo(3)),
      outcomeRow('acme/widgets', 3, 'yes', daysAgo(4)),
    ], [
      closedRow('acme/widgets', 1, daysAgo(5)), // closed 5d ago, merged 2d ago → superseded
      closedRow('acme/widgets', 4, daysAgo(1)),
      closedRow('acme/widgets', 5, daysAgo(1)),
    ], opts);
    // #1's closure drops (merge postdates close); #1's kept merge still counts.
    // Failures: 2 reverted merges + 2 closures = 4.
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell).toMatchObject({ submissions: 5, reverted: 2, closed: 2, failures: 4, kept: 1 });
  });

  it('keeps a closure when the same-key merge ordering is unprovable', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'no', daysAgo(10)), // merged before the window? no — in-window but BEFORE the close
    ], [
      closedRow('acme/widgets', 1, daysAgo(2)), // closed 2d ago; merge 10d ago predates close → not superseded
      closedRow('acme/widgets', 2, daysAgo(1)),
      closedRow('acme/widgets', 3, daysAgo(1)),
    ], opts);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ closed: 3, failures: 3, kept: 1 });
  });

  it('tallies failed submissions by agent and quotes the most recent examples', () => {
    const cells = foldOutsidePrAreaCells([
      outcomeRow('acme/widgets', 1, 'yes', daysAgo(2), { agent: 'devin' }),
      outcomeRow('acme/widgets', 2, 'yes', daysAgo(3), { agent: 'devin' }),
      outcomeRow('acme/widgets', 3, 'yes', daysAgo(4), { agent: 'cursor' }),
    ], [], opts);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.agents).toEqual([
      { agent: 'devin', failures: 2 },
      { agent: 'cursor', failures: 1 },
    ]);
    expect(cell.examples.map((e) => e.number)).toEqual([1, 2, 3]);
    expect(cell.examples[0]).toMatchObject({ kind: 'reverted', at: daysAgo(2) });
    expect(cell.firstFailure).toBe(new Date(NOW - 4 * DAY).toISOString());
    expect(cell.lastFailure).toBe(new Date(NOW - 2 * DAY).toISOString());
  });
});

describe('outsidePrAreaBacklogItems', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'outside-pr-area-'));
    runsDir = join(directory, 'runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  const writeJournal = async (lines: string[]): Promise<void> => {
    await writeFile(join(runsDir, JOURNAL), `${lines.join('\n')}\n`, { mode: 0o600 });
  };

  it('emits one self-targeted item per recurring (repo, area) cell', async () => {
    await writeJournal([
      outcomeLine('acme/widgets', 1, 'yes', 2),
      outcomeLine('acme/widgets', 2, 'yes', 3),
      closedLine('acme/widgets', 3, 4),
      outcomeLine('acme/widgets', 9, 'no', 5, { areas: ['docs/guide'] }),
      outcomeLine('acme/widgets', 10, 'no', 6, { areas: ['docs/guide'] }),
      outcomeLine('acme/widgets', 11, 'no', 7, { areas: ['docs/guide'] }),
      scanLine(),
    ]);
    const items = await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({
      area: 'outside-prs', priority: 3, repo: 'acme/widgets',
    });
    expect(item.id).toMatch(/^outside-pr-area-[a-f0-9]{16}$/);
    expect(item.title).toContain('acme/widgets');
    expect(item.title).toContain('src/core');
    expect(item.prompt).toContain('failing to land');
    expect(item.prompt).toContain('2 merges reverted after landing');
    expect(item.prompt).toContain('1 PR closed without merging');
    expect(item.prompt).toContain('3 recorded submissions');
    // Honest framing: closures are never called rejections.
    expect(item.prompt).toContain('no who-or-why');
    expect(item.prompt).toContain('areas');
  });

  it('emits nothing on a missing journal, below-bar cells, or unreadable content', async () => {
    expect(await outsidePrAreaBacklogItems({ runsDir: join(directory, 'absent'), now: new Date(NOW) })).toEqual([]);
    await writeJournal([outcomeLine('acme/widgets', 1, 'yes', 2), outcomeLine('acme/widgets', 2, 'yes', 3), scanLine()]);
    expect(await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) })).toEqual([]);
    await writeJournal(['{broken', scanLine()]);
    // A broken line is ignored, not fatal — and only 0 valid rows remain.
    expect(await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) })).toEqual([]);
  });

  it('quotes degraded scan coverage and marks counts as floors on partial reads', async () => {
    await writeJournal([
      outcomeLine('acme/widgets', 1, 'yes', 2),
      outcomeLine('acme/widgets', 2, 'yes', 3),
      closedLine('acme/widgets', 3, 4),
      '{broken', // an ignored line makes the read partial: counts become floors
      scanLine({ sourceState: 'degraded', repos: [{ repo: 'acme/widgets', state: 'degraded', listed: 9, hitLimit: true, prs: 4 }] }),
    ]);
    const items = await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain("sourceState 'degraded'");
    expect(items[0]!.prompt).toContain('repo reads were partial');
    expect(items[0]!.prompt).toContain('at least 3');
  });

  it('re-asserts the same item id on refresh so dedupe holds', async () => {
    await writeJournal([
      outcomeLine('acme/widgets', 1, 'yes', 2),
      outcomeLine('acme/widgets', 2, 'yes', 3),
      closedLine('acme/widgets', 3, 4),
      scanLine(),
    ]);
    const first = await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) });
    const second = await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW + 60_000) });
    expect(second[0]!.id).toBe(first[0]!.id);
    // And the item survives the real append path exactly once.
    const added = appendUserBacklogItems([...first, ...second], new Date(NOW));
    expect(added).toBe(1);
    expect(readUserBacklogItems().filter((i) => i.id === first[0]!.id)).toHaveLength(1);
  });

  it('caps emitted items at OUTSIDE_PR_AREA_MAX_ITEMS', async () => {
    const lines: string[] = [];
    for (let r = 0; r < OUTSIDE_PR_AREA_MAX_ITEMS + 2; r++) {
      const repo = `acme/repo-${r}`;
      for (let n = 1; n <= 3; n++) lines.push(outcomeLine(repo, n, 'yes', n, { areas: [`area-${r}`] }));
    }
    lines.push(scanLine());
    await writeJournal(lines);
    const items = await outsidePrAreaBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items.length).toBeLessThanOrEqual(OUTSIDE_PR_AREA_MAX_ITEMS);
    expect(items.length).toBe(OUTSIDE_PR_AREA_MAX_ITEMS);
  });
});

describe('discoverBacklog wiring', () => {
  it('surfaces area cells through the discovery feed list', async () => {
    // The feed is registered beside its siblings; a journal with a
    // recurring cell produces an item through discoverBacklog's feed
    // plumbing without needing the whole discovery environment — the
    // feed function itself is the contract discover calls.
    const directory = await mkdtemp(join(tmpdir(), 'outside-pr-area-disc-'));
    try {
      const runsDir = join(directory, 'runs');
      await mkdir(join(runsDir, 'metrics'), { recursive: true });
      await writeFile(join(runsDir, JOURNAL), [
        outcomeLine('acme/widgets', 1, 'yes', 2),
        outcomeLine('acme/widgets', 2, 'yes', 3),
        closedLine('acme/widgets', 3, 4),
        scanLine(),
      ].join('\n') + '\n', { mode: 0o600 });
      const prior = process.env['ASHLR_RUNS_DIR'];
      process.env['ASHLR_RUNS_DIR'] = runsDir;
      try {
        // discoverBacklog needs a repo; the cell self-targets so any
        // fleet-pattern repo accepts it — the feed emits regardless.
        // Journal rows are stamped relative to real now, inside the
        // 30-day window, so no clock seam is needed.
        const res = await discoverBacklog('ashlrai/phantom');
        expect(res.items.some((i) => i.id.startsWith('outside-pr-area-'))).toBe(true);
      } finally {
        if (prior === undefined) delete process.env['ASHLR_RUNS_DIR'];
        else process.env['ASHLR_RUNS_DIR'] = prior;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
