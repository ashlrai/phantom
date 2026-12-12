/**
 * improve-proposal-pr-backlog — the draft-proposal loop's lifecycle
 * outcomes folded into self-improvement backlog items: recurring
 * per-(repo, kind) closed-unmerged rejections and per-repo stalled
 * drafts awaiting a GitHub verdict. Hermetic: every journal path is a
 * temp file, timestamps are injected — no gh, no real home.
 */
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PROPOSAL_PR_BACKLOG_MAX_ITEMS,
  PROPOSAL_PR_REJECT_MIN_CLOSED,
  PROPOSAL_PR_REJECT_MIN_DAYS,
  PROPOSAL_PR_STALE_MIN_PRS,
  foldProposalPrRows,
  proposalPrBacklogItems,
  proposalPrRejectionRecurring,
  proposalPrStalledRecurring,
} from '../src/core/improve/proposal-pr-backlog.js';
import { appendProposalPr, readProposalPrs } from '../src/core/improve/loop.js';
import { appendProposalPrState, readProposalPrStates } from '../src/core/improve/proposal-pr-states.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let dir: string;
let opened: string;
let states: string;
let savedAshlr: string | undefined;
const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/lexicon';
const NOW = new Date('2026-11-23T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const ID = (n: number): string => n.toString(16).padStart(10, '0');
const url = (n: number, repo = REPO): string => `https://github.com/${repo}/pull/${1000 + n}`;

const openPr = (n: number, kind: string | null, at: Date, repo = REPO, u?: string) =>
  appendProposalPr({ proposalId: ID(n), url: u ?? url(n, repo), title: `Proposal ${n}`, kind }, { journalPath: opened, now: at });
const verdict = (n: number, state: 'open' | 'merged' | 'closed', at: Date, u?: string, repo = REPO) =>
  appendProposalPrState({ proposalId: ID(n), url: u ?? url(n, repo), state }, { journalPath: states, now: at });
const daysAgo = (d: number, h = 0): Date => new Date(NOW_MS - d * DAY + h * HOUR);

const reset = () => {
  fs.rmSync(opened, { force: true });
  fs.rmSync(states, { force: true });
};

beforeEach(() => {
  savedAshlr = process.env.ASHLR_HOME;
  dir = fs.mkdtempSync(join(tmpdir(), 'phm-proposal-pr-backlog-'));
  opened = join(dir, 'proposal-prs.jsonl');
  states = join(dir, 'proposal-pr-states.jsonl');
});
afterEach(() => {
  if (savedAshlr === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = savedAshlr;
  fs.rmSync(dir, { recursive: true, force: true });
});

const items = (opts: Partial<Parameters<typeof proposalPrBacklogItems>[0]> = {}) =>
  proposalPrBacklogItems({ repo: REPO, openedPath: opened, statesPath: states, now: NOW, ...opts });

describe('proposalPrBacklogItems — journal health gates', () => {
  it('emits nothing on missing or empty journals', async () => {
    expect(await items()).toEqual([]);
    fs.writeFileSync(opened, '');
    fs.writeFileSync(states, '');
    expect(await items()).toEqual([]);
  });

  it('emits nothing when the opened journal is unreadable', async () => {
    fs.writeFileSync(opened, 'not json\n{"v":2}\n');
    expect(await items()).toEqual([]);
  });

  it('emits nothing when the states journal is not a readable file', async () => {
    openPr(1, 'ci-fix', daysAgo(10));
    openPr(2, 'ci-fix', daysAgo(9));
    fs.mkdirSync(states);
    expect(await items()).toEqual([]);
  });

  it('treats a readable-but-empty states journal as honest unresolved, not stalls', async () => {
    openPr(1, 'ci-fix', daysAgo(2));
    openPr(2, 'ci-fix', daysAgo(1));
    fs.writeFileSync(states, 'garbage-not-json\n');
    // state 'read' with zero records: both drafts are unresolved but fresh —
    // awaiting verdict inside the bound is not evidence.
    expect(await items()).toEqual([]);
  });
});

describe('proposalPrBacklogItems — recurring rejections', () => {
  /** Three closed verdicts for one kind across distinct UTC days, no merges. */
  const seedRejections = async (kind = 'ci-fix', repo = REPO, base = 1) => {
    for (const [i, d] of [10, 5, 1].entries()) {
      const n = base + i;
      openPr(n, kind, daysAgo(d + 1), repo);
      await verdict(n, 'closed', daysAgo(d), undefined, repo);
    }
  };

  it('emits one item at the recurring bars with honest tallies and examples', async () => {
    await seedRejections();
    const got = await items();
    expect(got).toHaveLength(1);
    const item = got[0]!;
    expect(item.id).toMatch(/^proposal-pr-reject-[0-9a-f]{16}$/);
    expect(item.area).toBe('proposal-prs');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('ci-fix');
    expect(item.prompt).toContain('closed unmerged');
    expect(item.prompt).toContain('proposal-prs.jsonl');
    expect(item.prompt).toContain('proposal-pr-states.jsonl');
    expect(item.prompt).toContain(`${REPO}#1001`);
    expect(item.prompt).toContain('no-change');
    // Stable id across refreshes — dedup is downstream.
    expect((await items())[0]!.id).toBe(item.id);
  });

  it('stays silent below the count bar', async () => {
    openPr(1, 'ci-fix', daysAgo(11));
    await verdict(1, 'closed', daysAgo(10));
    openPr(2, 'ci-fix', daysAgo(6));
    await verdict(2, 'closed', daysAgo(5));
    expect(await items()).toEqual([]);
    expect(PROPOSAL_PR_REJECT_MIN_CLOSED).toBe(3);
  });

  it('stays silent when the closed verdicts share one UTC day', async () => {
    // NOW is 2026-11-23T12:00Z: these three stamps are all 2026-11-21 UTC.
    const sameDay = [daysAgo(3, 22), daysAgo(3, 23), daysAgo(2, 4)];
    for (const [i, at] of sameDay.entries()) {
      const n = i + 1;
      openPr(n, 'ci-fix', daysAgo(4));
      await verdict(n, 'closed', at);
    }
    expect(new Set(sameDay.map((d) => d.toISOString().slice(0, 10))).size).toBe(1);
    expect(await items()).toEqual([]);
    expect(PROPOSAL_PR_REJECT_MIN_DAYS).toBe(2);
  });

  it('stays silent when in-window merges keep pace with the rejections', async () => {
    for (const [i, d] of [9, 6, 3].entries()) {
      const n = i + 1;
      openPr(n, 'ci-fix', daysAgo(d + 2));
      await verdict(n, 'closed', daysAgo(d));
      openPr(10 + n, 'ci-fix', daysAgo(d + 2));
      await verdict(10 + n, 'merged', daysAgo(d, 1));
    }
    expect(await items()).toEqual([]);
  });

  it('does not let reverted merges suppress the rejection cell — they are not held acceptance', async () => {
    // Three in-window rejections plus three in-window merges of which
    // two stand in the revert set: held merges (1) stay under the
    // closed bar (3), so the cell still emits. Counting the reverted
    // merges as 'merged' would tie 3-3 and silence real evidence.
    for (const [i, d] of [10, 5, 1].entries()) {
      const n = i + 1;
      openPr(n, 'ci-fix', daysAgo(d + 1));
      await verdict(n, 'closed', daysAgo(d));
    }
    for (const [i, d] of [9, 6, 3].entries()) {
      const n = 10 + i;
      openPr(n, 'ci-fix', daysAgo(d + 2));
      await verdict(n, 'merged', daysAgo(d, 1));
    }
    const reverted = () => new Set([url(10), url(11)].map((u) => `ashlrai/phantom#${Number(u.split('/').pop())}`));
    const got = await items({ revertedKeys: reverted });
    expect(got).toHaveLength(1);
    expect(got[0]!.id.startsWith('proposal-pr-reject-')).toBe(true);
    expect(got[0]!.prompt).toContain('merged then reverted');
    // Without the join every merge reads held: 3 closed vs 3 merged —
    // the cell correctly stays silent on the unjoined evidence.
    expect(await items()).toEqual([]);
  });

  it('ignores verdicts aged out of the window', async () => {
    for (const [i, d] of [60, 50, 40].entries()) {
      const n = i + 1;
      openPr(n, 'ci-fix', daysAgo(d + 1));
      await verdict(n, 'closed', daysAgo(d));
    }
    expect(await items()).toEqual([]);
  });

  it('counts unparseable verdict stamps as unplaceable, never folded days', async () => {
    for (const n of [1, 2, 3]) openPr(n, 'ci-fix', daysAgo(20));
    const rows = [1, 2, 3].map((n) => JSON.stringify({
      v: 1, at: 'not-a-date', proposalId: ID(n), repo: REPO, number: 1000 + n,
      url: url(n), state: 'closed',
    }));
    fs.writeFileSync(states, `${rows.join('\n')}\n`);
    expect(await items()).toEqual([]);
  });

  it('attributes rows by exact owner/name and never folds unattributed urls', async () => {
    // Recurring rejections in OTHER_REPO do not emit for REPO.
    for (const [i, d] of [10, 5, 1].entries()) {
      const n = i + 1;
      openPr(n, 'ci-fix', daysAgo(d + 1), OTHER_REPO);
      await verdict(n, 'closed', daysAgo(d), undefined, OTHER_REPO);
    }
    expect(await items()).toEqual([]);
    // Case-insensitive repo match still attributes — the state row must
    // carry the SAME url string the opened row recorded.
    const upper = REPO.toUpperCase();
    openPr(11, 'ci-fix', daysAgo(4), upper);
    await verdict(11, 'closed', daysAgo(3), url(11, upper));
    // URL without a parseable repo: unattributed, never folds.
    const weird = 'https://example.com/not-a-pull';
    appendProposalPr({ proposalId: ID(12), url: weird, title: 'x', kind: 'ci-fix' }, { journalPath: opened, now: daysAgo(2) });
    appendProposalPrState({ proposalId: ID(12), url: weird, state: 'closed' }, { journalPath: states, now: daysAgo(1) });
    // Only one in-window rejection for REPO — below the bar.
    expect(await items()).toEqual([]);
    // Target OTHER_REPO: its three rejections emit there.
    const other = await items({ repo: OTHER_REPO });
    expect(other).toHaveLength(1);
    expect(other[0]!.repo).toBe(OTHER_REPO);
  });

  it('respects the per-call item limit', async () => {
    await (async () => {
      for (const [k, kind] of ['ci-fix', 'steward-retention', 'team-feedback'].entries()) {
        for (const [i, d] of [10, 5, 1].entries()) {
          const n = k * 10 + i + 1;
          openPr(n, kind, daysAgo(d + 1));
          await verdict(n, 'closed', daysAgo(d));
        }
      }
    })();
    expect(await items()).toHaveLength(3);
    expect(await items({ limit: 1 })).toHaveLength(1);
    expect(await items({ limit: 99 })).toHaveLength(3);
    expect(PROPOSAL_PR_BACKLOG_MAX_ITEMS).toBe(8);
  });
});

describe('proposalPrBacklogItems — stalled drafts', () => {
  it('emits one stalled item at awaiting-verdict drafts past the bound', async () => {
    openPr(1, 'team-feedback', daysAgo(10));
    await verdict(1, 'open', daysAgo(9));
    openPr(2, 'metrics-quality', daysAgo(12)); // unresolved — no state row
    const got = await items();
    expect(got).toHaveLength(1);
    const item = got[0]!;
    expect(item.id).toMatch(/^proposal-pr-stale-[0-9a-f]{16}$/);
    expect(item.title).toContain('awaited a verdict');
    expect(item.prompt).toContain("confirmed still 'open'");
    expect(item.prompt).toContain('never resolved');
    expect(item.prompt).toContain('proposalPrState');
    expect(item.prompt).toContain('no-change');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(PROPOSAL_PR_STALE_MIN_PRS).toBe(2);
  });

  it('stays silent below the stalled bar and for fresh drafts', async () => {
    // One stale draft only.
    openPr(1, 'team-feedback', daysAgo(10));
    await verdict(1, 'open', daysAgo(9));
    expect(await items()).toEqual([]);
    reset();

    // Two fresh drafts awaiting verdict — inside the bound.
    openPr(1, 'team-feedback', daysAgo(2));
    await verdict(1, 'open', daysAgo(1));
    openPr(2, 'metrics-quality', daysAgo(1));
    expect(await items()).toEqual([]);
    reset();

    // Two old drafts but one reached a terminal verdict — only one awaits.
    openPr(1, 'team-feedback', daysAgo(10));
    await verdict(1, 'open', daysAgo(9));
    await verdict(1, 'merged', daysAgo(8));
    openPr(2, 'metrics-quality', daysAgo(9));
    expect(await items()).toEqual([]);
    reset();

    // Two stale drafts whose opened stamps cannot be placed never fold.
    for (const n of [1, 2]) {
      appendProposalPr({ proposalId: ID(n), url: url(n), title: 'x', kind: 'k' }, { journalPath: opened, now: daysAgo(20) });
    }
    fs.writeFileSync(states, `${[1, 2].map((n) => JSON.stringify({
      v: 1, at: 'not-a-date', proposalId: ID(n), repo: REPO, number: 1000 + n, url: url(n), state: 'open',
    })).join('\n')}\n`);
    // 'open' verdicts with unparseable stamps are unplaceable — but the
    // drafts are still awaiting verdict on their OPENED stamps. The
    // opened rows are placeable, so the stalled cell still sees them.
    const got = await items();
    expect(got).toHaveLength(1);
    expect(got[0]!.id.startsWith('proposal-pr-stale-')).toBe(true);
  });
});

describe('foldProposalPrRows + recurring bars', () => {
  it('folds verdicts per (repo, kind) with all-time and in-window tallies', async () => {
    for (const [i, d] of [20, 10, 5, 1].entries()) {
      const n = i + 1;
      const repo = n === 4 ? OTHER_REPO : REPO;
      openPr(n, 'ci-fix', daysAgo(d + 1), repo);
      await verdict(n, n === 4 ? 'merged' : 'closed', daysAgo(d), undefined, repo);
    }
    const openedRows = readProposalPrs({ journalPath: opened });
    const statesRead = await readProposalPrStates({ journalPath: states });
    const fold = foldProposalPrRows(openedRows, statesRead.records, { nowMs: NOW_MS });
    expect(fold.verdicts).toBe(4);
    expect(fold.unattributed).toBe(0);
    const ciFix = [...fold.kindCells.values()].find((c) => c.kind === 'ci-fix' && c.repoKey === REPO);
    expect(ciFix).toMatchObject({ opened: 3, closed: 3, merged: 0, windowClosed: 3, windowMerged: 0 });
    expect(ciFix!.closedDays.size).toBe(3);
    expect(proposalPrRejectionRecurring(ciFix!)).toBe(true);
    const emptyStalled = {
      repo: REPO, repoKey: REPO, staleOpen: 0, staleUnresolved: 0,
      awaitingOpen: 0, awaitingUnresolved: 0, staleExamples: [], oldestOpenedMs: null,
    };
    expect(proposalPrStalledRecurring(emptyStalled)).toBe(false);
  });

  it('folds standing-reverted merges as their own tally, never held or refused', async () => {
    // Two merged drafts, one named by the revert set; one closed.
    for (const [n, d, state] of [[1, 6, 'merged'], [2, 5, 'merged'], [3, 4, 'closed']] as const) {
      openPr(n, 'ci-fix', daysAgo(d + 1));
      await verdict(n, state, daysAgo(d));
    }
    const openedRows = readProposalPrs({ journalPath: opened });
    const statesRead = await readProposalPrStates({ journalPath: states });
    const fold = foldProposalPrRows(openedRows, statesRead.records, {
      nowMs: NOW_MS,
      revertedKeys: () => new Set([`ashlrai/phantom#${1000 + 1}`]),
    });
    const cell = [...fold.kindCells.values()].find((c) => c.kind === 'ci-fix' && c.repoKey === REPO);
    // PR#1001's merge did not hold: reverted all-time, absent from
    // both window bars. PR#1002's merge held: windowMerged. PR#1003's
    // close is the only rejection evidence.
    expect(cell).toMatchObject({
      opened: 3, merged: 1, reverted: 1, closed: 1,
      windowMerged: 1, windowClosed: 1,
    });
    expect(proposalPrRejectionRecurring(cell!)).toBe(false); // 1 closed < 3
    // An unjoinable merged row (URL never parsed to repo+number)
    // cannot form a revert key and stays unattributed — counted, never
    // folded into any cell.
    appendProposalPr({ proposalId: ID(9), url: 'https://example.com/x', title: 'x', kind: 'ci-fix' }, { journalPath: opened, now: daysAgo(2) });
    await verdict(9, 'merged', daysAgo(1), 'https://example.com/x');
    const fold2 = foldProposalPrRows(readProposalPrs({ journalPath: opened }), (await readProposalPrStates({ journalPath: states })).records, {
      nowMs: NOW_MS,
      revertedKeys: () => new Set([`ashlrai/phantom#${1000 + 1}`, 'example.com#9']),
    });
    expect(fold2.verdicts).toBe(4);
    expect(fold2.unattributed).toBe(1);
    const cell2 = [...fold2.kindCells.values()].find((c) => c.kind === 'ci-fix' && c.repoKey === REPO);
    expect(cell2).toMatchObject({ opened: 3, merged: 1, reverted: 1, closed: 1 });
  });
});

describe('discoverBacklog wiring', () => {
  const greenGh = async (args: string[]) => {
    const p = args[4] ?? '';
    if (p === `repos/${REPO}`) return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('surfaces rejection items through discovery and dedupes on refresh', async () => {
    process.env.ASHLR_HOME = join(dir, 'ashlr');
    const homeOpened = join(process.env.ASHLR_HOME, 'improve', 'proposal-prs.jsonl');
    const homeStates = join(process.env.ASHLR_HOME, 'improve', 'proposal-pr-states.jsonl');
    fs.mkdirSync(join(process.env.ASHLR_HOME, 'improve'), { recursive: true });
    // discoverBacklog anchors on the real clock: stamp relative to now.
    const realNow = Date.now();
    const at = (d: number): Date => new Date(realNow - d * DAY);
    for (const [i, d] of [10, 5, 1].entries()) {
      const n = i + 1;
      appendProposalPr({ proposalId: ID(n), url: url(n), title: `P${n}`, kind: 'ci-fix' }, { journalPath: homeOpened, now: at(d + 1) });
      await appendProposalPrState({ proposalId: ID(n), url: url(n), state: 'closed' }, { journalPath: homeStates, now: at(d) });
    }
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const mine = first.items.filter((i) => i.id.startsWith('proposal-pr-'));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.id.startsWith('proposal-pr-reject-')).toBe(true);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(mine)).toBe(1);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('proposal-pr-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('proposal-pr-'))).toHaveLength(1);
  });
});
