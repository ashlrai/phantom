/**
 * outside-pr-closed-backlog — outside PRs closed without merging folded
 * into self-improvement backlog items.
 *
 * Contract:
 *   - A repo cell emits only at OUTSIDE_PR_CLOSED_RECURRING (3)
 *     closed-unmerged outside PRs inside the 30-day window; closures
 *     outside the window and rows superseded by a same-key merge never
 *     count toward the bar.
 *   - Items self-target the outside PRs' own repository (owner/name),
 *     unlike the sibling machinery feeds that gate on the fleet repo.
 *   - "Closed without merging" is never called a rejection — gh records
 *     no who-or-why; merged outcome rows quote as the landed denominator.
 *   - The newest journaled row per PR wins; counts quote recorded
 *     floors when the tail truncated or lines were ignored; degraded
 *     scan coverage is named in the prompt.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import {
  foldOutsidePrClosedCells,
  OUTSIDE_PR_CLOSED_MAX_ITEMS,
  OUTSIDE_PR_CLOSED_RECURRING,
  OUTSIDE_PR_CLOSED_WINDOW_HOURS,
  outsidePrClosedBacklogItems,
} from '../src/core/improve/outside-pr-closed-backlog.js';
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

const closedLine = (
  repo: string,
  number: number,
  closedDaysAgo: number,
  over: Record<string, unknown> = {},
): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent: null, model: null,
  closedAt: daysAgo(closedDaysAgo), createdAt: daysAgo(closedDaysAgo + 2), reviews: null, ci: null, diff: null,
  ...over,
});

const outcomeLine = (
  repo: string,
  number: number,
  mergedDaysAgo: number,
  over: Record<string, unknown> = {},
): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent: null, model: null,
  mergedAt: daysAgo(mergedDaysAgo), createdAt: null, reviews: null, ci: null, diff: null, reverted: 'no',
  ...over,
});

const scanLine = (over: Record<string, unknown> = {}): string => JSON.stringify({
  v: 1, kind: OUTSIDE_PR_SCAN_SCHEMA, at: AT,
  sourceState: 'healthy', windowDays: 30, since: daysAgo(30), revertLedger: 'read',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 5, hitLimit: false, prs: 5 }],
  ...over,
});

const closedRow = (
  repo: string,
  number: number,
  closedAt: string,
  over: Partial<OutsidePrClosedJournalRow> = {},
): OutsidePrClosedJournalRow => ({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `fix ${number}`, author: 'ext-dev', agent: null, model: null,
  closedAt, createdAt: null, reviews: null, ci: null, diff: null, areas: null, ...over,
});

const outcomeRow = (
  repo: string,
  number: number,
  mergedAt: string,
): OutsidePrOutcomeJournalRow => ({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `fix ${number}`, author: 'ext-dev', agent: null, model: null,
  mergedAt, createdAt: null, reviews: null, ci: null, diff: null, areas: null,
  baseRefName: null, baseIsDefault: null, reverted: 'no',
});

describe('foldOutsidePrClosedCells', () => {
  const opts = { nowMs: NOW, windowHours: OUTSIDE_PR_CLOSED_WINDOW_HOURS };

  it('groups in-window closures per repo with tallies and quoted evidence', () => {
    const cells = foldOutsidePrClosedCells([
      closedRow('acme/widgets', 1, daysAgo(2), { agent: 'devin' }),
      closedRow('acme/widgets', 2, daysAgo(3), { agent: 'devin' }),
      closedRow('acme/widgets', 3, daysAgo(4)),
      closedRow('acme/widgets', 4, daysAgo(5), {
        reviews: { decision: null, latest: 0 }, ci: 'failure',
        diff: { additions: 100, deletions: 20, changedFiles: 4 },
        createdAt: daysAgo(6),
      }),
      closedRow('acme/other', 5, daysAgo(2)),
      closedRow('acme/other', 6, daysAgo(3)),
    ], [
      outcomeRow('acme/widgets', 20, daysAgo(10)),
      outcomeRow('acme/widgets', 21, daysAgo(11)),
    ], opts);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.repo).toBe('acme/widgets');
    expect(cell).toMatchObject({
      closed: 4, merged: 2, superseded: 0,
      ttc_known: 1, reviews_known: 1, unreviewed: 1,
      ci_known: 1, ci_failed: 1, diff_known: 1,
    });
    expect(cell.authors).toEqual([{ author: 'ext-dev', closed: 4 }]);
    // Tied tallies sort the unattributed (null) bucket first, the same
    // convention the sibling feeds' author/agent rollups apply.
    expect(cell.agents).toEqual([
      { agent: null, closed: 2 },
      { agent: 'devin', closed: 2 },
    ]);
    expect(cell.examples.map((e) => e.number)).toEqual([1, 2, 3]);
    expect(cell.firstClosed).toBe(daysAgo(5));
    expect(cell.lastClosed).toBe(daysAgo(2));
  });

  it('drops cells below the recurring bar and closures outside the window', () => {
    expect(OUTSIDE_PR_CLOSED_RECURRING).toBe(3);
    const cells = foldOutsidePrClosedCells([
      closedRow('acme/widgets', 1, daysAgo(2)),
      closedRow('acme/widgets', 2, daysAgo(3)),
      closedRow('acme/widgets', 3, daysAgo(OUTSIDE_PR_CLOSED_WINDOW_HOURS / 24 + 1)), // outside 30d
      closedRow('acme/quiet', 4, daysAgo(2)),
      closedRow('acme/quiet', 5, daysAgo(3)),
      closedRow('acme/quiet', 6, daysAgo(30.5)), // just inside — wait, 30.5d > 30d window? windowHours=720 → 30d exactly
    ], [], opts);
    // #3 and #6 are outside the 720-hour window; acme/quiet has only #4,#5 inside → below bar.
    expect(cells).toEqual([]);
  });

  it('drops closures superseded by a same-key merge, keeps unprovable orderings', () => {
    const cells = foldOutsidePrClosedCells([
      // #1 closed then merged later — stale closure.
      closedRow('acme/widgets', 1, daysAgo(10)),
      // #2 closed, no merge — counts.
      closedRow('acme/widgets', 2, daysAgo(9)),
      // #3 closed then merged EARLIER (mergedAt < closedAt) — unprovable/impossible ordering, kept.
      closedRow('acme/widgets', 3, daysAgo(5)),
      closedRow('acme/widgets', 4, daysAgo(4)),
      closedRow('acme/widgets', 5, daysAgo(3)),
    ], [
      outcomeRow('acme/widgets', 1, daysAgo(8)),  // merged after the close → supersedes
      outcomeRow('acme/widgets', 3, daysAgo(7)),  // merged before the close → does not supersede
    ], opts);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.closed).toBe(4); // #2,#3,#4,#5 — #1 dropped
    expect(cell.superseded).toBe(1);
    expect(cell.examples.map((e) => e.number)).not.toContain(1);
  });

  it('skips rows whose closedAt does not parse and counts only parseable denominators', () => {
    const cells = foldOutsidePrClosedCells([
      closedRow('acme/widgets', 1, 'not-a-date'),
      closedRow('acme/widgets', 2, daysAgo(2)),
      closedRow('acme/widgets', 3, daysAgo(3)),
      closedRow('acme/widgets', 4, daysAgo(4)),
      // #5 opened after it "closed" — negative latency never counts.
      closedRow('acme/widgets', 5, daysAgo(5), { createdAt: daysAgo(4) }),
    ], [], opts);
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.closed).toBe(4);
    expect(cell.ttc_known).toBe(0); // #5's createdAt is after closedAt; others have null createdAt
    expect(cell.ttc_minutes_mean).toBeNull();
  });
});

describe('outsidePrClosedBacklogItems', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'outside-pr-closed-'));
    runsDir = join(directory, 'runs');
    await mkdir(join(runsDir, 'metrics'), { recursive: true });
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  const writeJournal = async (lines: string[]): Promise<void> => {
    await writeFile(join(runsDir, JOURNAL), `${lines.join('\n')}\n`, { mode: 0o600 });
  };

  it('emits one self-targeted item per recurring repo cell', async () => {
    await writeJournal([
      closedLine('acme/widgets', 1, 2), closedLine('acme/widgets', 2, 3), closedLine('acme/widgets', 3, 4),
      outcomeLine('acme/widgets', 20, 10),
      scanLine(),
    ]);
    const items = await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({
      area: 'outside-prs', priority: 3, repo: 'acme/widgets',
    });
    expect(item.id).toMatch(/^outside-pr-closed-[a-f0-9]{16}$/);
    expect(item.title).toContain('acme/widgets');
    expect(item.prompt).toContain('closed without merging');
    expect(item.prompt).toContain('3');
    expect(item.prompt).toContain('1 outside merges landed');
    // Honest framing: never a rejection verdict.
    expect(item.prompt).not.toMatch(/reject/i);
    expect(item.prompt).toContain('no who-or-why');
  });

  it('emits nothing on a missing journal, below-bar cells, or unreadable content', async () => {
    expect(await outsidePrClosedBacklogItems({ runsDir: join(directory, 'absent'), now: new Date(NOW) })).toEqual([]);
    await writeJournal([closedLine('acme/widgets', 1, 2), closedLine('acme/widgets', 2, 3), scanLine()]);
    expect(await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) })).toEqual([]);
    await writeJournal(['{broken', scanLine()]);
    // A broken line is ignored, not fatal — and only 0 valid closures remain.
    expect(await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) })).toEqual([]);
  });

  it('quotes degraded scan coverage and marks counts as floors on partial reads', async () => {
    await writeJournal([
      closedLine('acme/widgets', 1, 2), closedLine('acme/widgets', 2, 3), closedLine('acme/widgets', 3, 4),
      scanLine({ sourceState: 'degraded', repos: [{ repo: 'acme/widgets', state: 'degraded', listed: 9, hitLimit: true, prs: 4 }] }),
    ]);
    const items = await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain("sourceState 'degraded'");
    expect(items[0]!.prompt).toContain('closures pass shares that gh source');
  });

  it('re-asserts the same item id on refresh so dedupe holds', async () => {
    await writeJournal([
      closedLine('acme/widgets', 1, 2), closedLine('acme/widgets', 2, 3), closedLine('acme/widgets', 3, 4), scanLine(),
    ]);
    const first = await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) });
    const second = await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW + 60_000) });
    expect(second[0]!.id).toBe(first[0]!.id);
    // And the item survives the real append path exactly once.
    const added = appendUserBacklogItems([...first, ...second], new Date(NOW));
    expect(added).toBe(1);
    expect(readUserBacklogItems().filter((i) => i.id === first[0]!.id)).toHaveLength(1);
  });

  it('caps emitted items at OUTSIDE_PR_CLOSED_MAX_ITEMS', async () => {
    const lines: string[] = [];
    for (let r = 0; r < OUTSIDE_PR_CLOSED_MAX_ITEMS + 2; r++) {
      const repo = `acme/repo-${r}`;
      for (let n = 1; n <= 3; n++) lines.push(closedLine(repo, n, n));
    }
    lines.push(scanLine());
    await writeJournal(lines);
    const items = await outsidePrClosedBacklogItems({ runsDir, now: new Date(NOW) });
    expect(items.length).toBeLessThanOrEqual(OUTSIDE_PR_CLOSED_MAX_ITEMS);
    expect(items.length).toBe(OUTSIDE_PR_CLOSED_MAX_ITEMS);
  });
});

describe('discoverBacklog wiring', () => {
  it('surfaces closure cells through the discovery feed list', async () => {
    // The feed is registered beside its siblings; a journal with a
    // recurring cell produces an item through discoverBacklog's feed
    // plumbing without needing the whole discovery environment — the
    // feed function itself is the contract discover calls.
    const directory = await mkdtemp(join(tmpdir(), 'outside-pr-closed-disc-'));
    try {
      const runsDir = join(directory, 'runs');
      await mkdir(join(runsDir, 'metrics'), { recursive: true });
      await writeFile(join(runsDir, JOURNAL), [
        closedLine('acme/widgets', 1, 2), closedLine('acme/widgets', 2, 3), closedLine('acme/widgets', 3, 4), scanLine(),
      ].join('\n') + '\n', { mode: 0o600 });
      const prior = process.env['ASHLR_RUNS_DIR'];
      process.env['ASHLR_RUNS_DIR'] = runsDir;
      try {
        // discoverBacklog needs a repo; the cell self-targets so any
        // fleet-pattern repo accepts it — the feed emits regardless.
        // Journal rows are stamped relative to real now, inside the
        // 30-day window, so no clock seam is needed.
        const res = await discoverBacklog('ashlrai/phantom');
        expect(res.items.some((i) => i.id.startsWith('outside-pr-closed-'))).toBe(true);
      } finally {
        if (prior === undefined) delete process.env['ASHLR_RUNS_DIR'];
        else process.env['ASHLR_RUNS_DIR'] = prior;
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
