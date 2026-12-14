/**
 * Draft-proposal PR lifecycle outcomes → self-improvement backlog items.
 *
 * WHY THIS FEED. `phm improve propose --open-pr` is the draft-proposal
 * loop's only publication path: gatherProposals (src/core/improve/
 * loop.ts) turns this install's evidence — declined team handoffs,
 * over-quota steward roots, team feedback, telemetry blind spots,
 * low-quality agents — into ranked proposals, and each --open-pr run
 * lands one draft PR adding workplans/proposals/<id>.md to the target
 * repository. Two journals record what happens next:
 *
 *  - improve/proposal-prs.jsonl (src/core/improve/loop.ts) — one
 *    {v, at, proposalId, repo, number, url, title, kind} row per opened
 *    draft, written by appendProposalPr.
 *  - improve/proposal-pr-states.jsonl (src/core/improve/
 *    proposal-pr-states.ts) — one {v, at, proposalId, repo, number,
 *    url, state} row per OBSERVED CHANGE, appended by the scheduler's
 *    hourly syncProposalPrStates pass (bounded gh reads, stalest
 *    first, 'unknown' never journaled). state is GitHub's own verdict:
 *    'open' | 'merged' | 'closed' — 'closed' means closed UNMERGED,
 *    the rejection signal.
 *
 * Until now the states journal's only consumer was the report fold
 * behind `phm improve outcomes` — a display someone had to run and
 * read. scheduled-sync-backlog covers the sync PASS's health (did the
 * hourly resolver run and journal rows); nothing folded the verdicts
 * themselves into work, so two recorded conditions of the
 * draft-proposal loop never became backlog items:
 *
 *  - Recurring rejections per proposal kind. A kind whose recorded
 *    draft PRs keep resolving 'closed' — the maintainer-side verdict
 *    that the proposal doc was not accepted — is producing proposals
 *    the fleet's own review keeps refusing. The generating rules in
 *    gatherProposals fire on the same evidence shapes forever; without
 *    this fold the loop re-proposes the same rejected shape on every
 *    --open-pr run and nobody is told the kind's acceptance record is
 *    adverse. 'merged' verdicts are the counter-evidence: a kind whose
 *    drafts mostly land is working, and the cell requires rejections
 *    to outnumber in-window merges before it emits.
 *
 *  - Stalled drafts per repository. A recorded PR whose newest verdict
 *    is 'open' or still 'unresolved' (no state row yet) past the
 *    staleness bound is a draft nobody judged — and while it sits
 *    open, `propose --open-pr`'s live proposalPrState check SKIPS
 *    re-proposing that proposal, so each stalled draft actively
 *    suppresses the loop's output for its proposalId. Two or more
 *    recorded drafts awaiting verdict past the bound is the loop
 *    writing faster than review drains.
 *
 * One more join keeps the 'merged' verdict honest: GitHub's state
 * never changes after a revert, so a merged-then-reverted draft still
 * reads 'merged' in the states journal forever. Every 'merged' verdict
 * is therefore resolved through the shared standing revert set
 * (improve/reverted.ts's standingRevertedPrKeys — the same union
 * backlogAreaOutcomes, the fleet outcome fold, the outside-PR verdicts
 * and the eval report already join) via proposalPrStandingState: a
 * merge the set names folds as 'reverted', counted in the cell's
 * all-time tallies but feeding NEITHER the rejection cell's closed bar
 * NOR its merged counter-evidence — a merge that did not hold is
 * post-merge harm, not held acceptance and not review refusal. A row
 * whose URL never parsed to repo+number cannot form a key and keeps
 * its journaled verdict.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both journals are read through their own contract
 *    readers (readProposalPrs validates opened rows,
 *    readProposalPrStates chain-reads and counts malformed state
 *    lines); nothing is written and no network is touched. An
 *    'unreadable' opened journal yields no items — the evidence base
 *    itself cannot be attributed — and a states journal that is not
 *    'read' or 'missing' yields no items either: with the dedup map
 *    untrusted every url would read 'unresolved', and fabricated
 *    stalls are worse than none (the sync's own pass journal already
 *    surfaces states-unreadable as a scheduled-sync signal).
 *  - Per-URL verdicts, last wins. The fold judges each distinct PR
 *    url once — the latest opened row supplies repo/kind/title, the
 *    newest state row supplies the verdict — exactly the grain
 *    proposalPrOutcomeReport reports, so a proposal reopened as a new
 *    draft keeps each PR's own verdict and a 'closed' later reopened
 *    to 'open' stops counting as a rejection.
 *  - Repo attribution is exact owner/name, case-insensitive: rows
 *    fold only for the discovery target's repository. Rows whose URL
 *    never parsed to a repo are counted unattributed and never emit —
 *    the journal describes this install's proposal loop but the draft
 *    landed wherever --repo pointed, so per-repo cells are the honest
 *    attribution (the check-flap convention).
 *  - Verdict days are the state row's own stamp: a 'closed' counts on
 *    the UTC day the sync journaled the verdict, inside the bounded
 *    window. Rows with unparseable or future-skewed timestamps are
 *    counted unplaceable and never fold; aged-out verdicts count
 *    outsideWindow and stay context-free.
 *  - Recurring means recorded across days: the rejection cell emits
 *    only at PROPOSAL_PR_REJECT_MIN_CLOSED in-window closed verdicts
 *    spanning PROPOSAL_PR_REJECT_MIN_DAYS distinct UTC days AND
 *    outnumbering in-window merges — one bad week or a kind that
 *    mostly lands is not a pattern. The stalled cell emits at
 *    PROPOSAL_PR_STALE_MIN_PRS drafts awaiting verdict past
 *    PROPOSAL_PR_STALE_MS — the staleness bound is itself the
 *    recurrence evidence, so no day bar applies.
 *  - Dedup is downstream. Item ids hash the repo+kind (or repo)
 *    identity — never counts or timestamps — so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new; a
 *    kind whose verdicts improve simply stops re-asserting.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, example PR references are bounded, the
 *    prompt names what this evidence cannot see (no review text —
 *    the journals record states, not comments) and carries the usual
 *    no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { kindOf } from './outcomes.js';
import {
  proposalPrJournalPath,
  readProposalPrs,
  type ProposalPrRecord,
} from './loop.js';
import {
  latestProposalPrStates,
  proposalPrOpenedState,
  proposalPrStandingReverts,
  proposalPrStandingState,
  proposalPrStatesJournalPath,
  readProposalPrStates,
  type ProposalPrStandingState,
  type ProposalPrStateRecord,
} from './proposal-pr-states.js';

/** Items one call may emit; the cell space is repos × kinds plus one stalled cell per repo. */
export const PROPOSAL_PR_BACKLOG_MAX_ITEMS = 8;
const PROPOSAL_PR_ITEM_HARD_MAX = 25;
/** Rejection evidence window: thirty days — the merge-bisect feeds' bound for slower signals. */
export const PROPOSAL_PR_REJECT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** In-window closed-unmerged verdicts a (repo, kind) cell needs before they count as recurring. */
export const PROPOSAL_PR_REJECT_MIN_CLOSED = 3;
/** Distinct UTC days those rejections must span — recurring means recorded across days. */
export const PROPOSAL_PR_REJECT_MIN_DAYS = 2;
/** A draft awaiting verdict this long has stalled; while 'open' it also suppresses re-proposal. */
export const PROPOSAL_PR_STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** Recorded drafts awaiting verdict past the bound before the stalled cell emits. */
export const PROPOSAL_PR_STALE_MIN_PRS = 2;
/** Future-skew allowance on journal timestamps, the sibling folds' clock-drift tolerance. */
const PROPOSAL_PR_FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example PR references quoted inside one prompt. */
const MAX_EXAMPLES = 3;
/** Journal paths named inside item prompts. */
const OPENED_JOURNAL_RELATIVE = 'improve/proposal-prs.jsonl';
const STATES_JOURNAL_RELATIVE = 'improve/proposal-pr-states.jsonl';

const REPO_LABEL = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** One recorded draft PR joined to its newest journaled GitHub verdict. */
export interface ProposalPrJudgedRow {
  url: string;
  /** owner/name as the opened row recorded it; null when the PR URL never parsed. */
  repo: string | null;
  /** Lowercased repo key for cell grouping; null when repo is absent or off-label. */
  repoKey: string | null;
  /** kindOf(opened.kind ?? '') — 'unlabelled' when the opened row carried none. */
  kind: string;
  /** PR number parsed from the URL; null when absent. */
  number: number | null;
  openedMs: number;
  /** Newest journaled state resolved through the standing revert set — 'reverted' for a merge that did not hold. */
  state: ProposalPrStandingState;
  stateMs: number | null;
}

/** Per-(repo, kind) tallies over the judged rows. */
export interface ProposalPrKindCell {
  repo: string;
  repoKey: string;
  kind: string;
  /** All-time verdict tallies — quoted as context, never the emission bars. */
  opened: number;
  merged: number;
  /** Journaled 'merged' verdicts the standing revert set names — merges that did not hold. */
  reverted: number;
  closed: number;
  open: number;
  unresolved: number;
  /** In-window verdicts — the emission bars' evidence. */
  windowClosed: number;
  windowMerged: number;
  /** Distinct UTC days of the in-window closed verdicts. */
  closedDays: Set<string>;
  /** Example `repo#number` (or url) references — the most recent rejections. */
  closedExamples: string[];
}

/** Per-repo stalled-draft tallies. */
export interface ProposalPrRepoCell {
  repo: string;
  repoKey: string;
  /** Awaiting-verdict drafts opened before now - PROPOSAL_PR_STALE_MS. */
  staleOpen: number;
  staleUnresolved: number;
  /** All awaiting-verdict drafts regardless of age — quoted as context. */
  awaitingOpen: number;
  awaitingUnresolved: number;
  /** Example references — the oldest stalled drafts first. */
  staleExamples: string[];
  oldestOpenedMs: number | null;
}

export interface ProposalPrBacklogFold {
  /** Distinct PR urls judged (one verdict each). */
  verdicts: number;
  /** Judged rows whose repo never parsed to owner/name — counted, never folded. */
  unattributed: number;
  /** Rows dropped because a needed timestamp was unparseable or future-skewed. */
  unplaceable: number;
  /** Verdict timestamps older than the rejection window — context-free by design. */
  outsideWindow: number;
  /** Per-(repo,kind) cells keyed `${repoKey}${kind}`. */
  kindCells: Map<string, ProposalPrKindCell>;
  /** Per-repo stalled cells keyed repoKey — only repos with >=1 stale draft. */
  repoCells: Map<string, ProposalPrRepoCell>;
}

const cellKey = (repoKey: string, kind: string): string => `${repoKey}${kind}`;

/**
 * Pure fold: judge every recorded draft PR once and bucket the verdicts.
 * `openedRecords` are readProposalPrs rows (oldest first), `stateRecords`
 * readProposalPrStates rows; `nowMs` anchors the window and staleness
 * bound. Rows missing either timestamp they need are counted unplaceable;
 * verdicts older than the window count outsideWindow; unattributed rows
 * (no parseable repo) never fold.
 */
export function foldProposalPrRows(
  openedRecords: readonly ProposalPrRecord[],
  stateRecords: readonly ProposalPrStateRecord[],
  opts: { nowMs?: number; windowMs?: number; staleMs?: number; revertedKeys?: () => ReadonlySet<string> } = {},
): ProposalPrBacklogFold {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? PROPOSAL_PR_REJECT_WINDOW_MS;
  const staleMs = opts.staleMs ?? PROPOSAL_PR_STALE_MS;
  const standingReverts = proposalPrStandingReverts(opts.revertedKeys);
  const fold: ProposalPrBacklogFold = {
    verdicts: 0, unattributed: 0, unplaceable: 0, outsideWindow: 0,
    kindCells: new Map(), repoCells: new Map(),
  };

  // Per-URL grain, mirroring proposalPrOutcomeReport: the latest opened
  // row supplies identity, the newest state row supplies the verdict.
  const byUrl = new Map<string, ProposalPrRecord>();
  for (const row of openedRecords) byUrl.set(row.url, row);
  const latestStates = latestProposalPrStates(stateRecords);

  const judged: ProposalPrJudgedRow[] = [];
  for (const opened of byUrl.values()) {
    const st = latestStates.get(opened.url);
    const openedMs = Date.parse(opened.at);
    const stateMs = st === undefined ? null : Date.parse(st.at);
    const repo = typeof opened.repo === 'string' && REPO_LABEL.test(opened.repo) ? opened.repo : null;
    const repoKey = repo === null ? null : repo.toLowerCase();
    const state = proposalPrStandingState(st?.state ?? 'unresolved', repo, opened.number, standingReverts);
    judged.push({
      url: opened.url,
      repo,
      repoKey,
      kind: kindOf(opened.kind ?? ''),
      number: opened.number,
      openedMs,
      state,
      stateMs,
    });
    fold.verdicts += 1;
    if (repoKey === null) fold.unattributed += 1;
    // A verdict timestamp that cannot be placed — or one stamped past
    // the skew bound — is evidence this fold cannot use; count it and
    // move on rather than guessing a day. 'reverted' derives from a
    // 'merged' state row, so its stamp answers the same question.
    if ((state === 'merged' || state === 'closed' || state === 'reverted') && (stateMs === null || !Number.isFinite(stateMs) || stateMs > nowMs + PROPOSAL_PR_FUTURE_SKEW_MS)) {
      fold.unplaceable += 1;
    }
    if ((state === 'open' || state === 'unresolved') && (!Number.isFinite(openedMs) || openedMs > nowMs + PROPOSAL_PR_FUTURE_SKEW_MS)) {
      fold.unplaceable += 1;
    }
  }

  const kindCells = new Map<string, ProposalPrKindCell>();
  const repoCells = new Map<string, ProposalPrRepoCell>();
  const refOf = (row: ProposalPrJudgedRow): string =>
    row.repo !== null && row.number !== null ? `${row.repo}#${row.number}` : row.url;
  const kindCellFor = (row: ProposalPrJudgedRow): ProposalPrKindCell => {
    const key = cellKey(row.repoKey as string, row.kind);
    let cell = kindCells.get(key);
    if (cell === undefined) {
      cell = {
        repo: row.repo as string, repoKey: row.repoKey as string, kind: row.kind,
        opened: 0, merged: 0, reverted: 0, closed: 0, open: 0, unresolved: 0,
        windowClosed: 0, windowMerged: 0,
        closedDays: new Set(), closedExamples: [],
      };
      kindCells.set(key, cell);
    }
    return cell;
  };

  for (const row of judged) {
    if (row.repoKey === null || row.repo === null) continue;
    // Every attributed judged row counts once in its (repo, kind)
    // all-time tallies — the prompt quotes the full recorded record.
    const cell = kindCellFor(row);
    cell.opened += 1;
    cell[row.state] += 1;
    // Awaiting-verdict rows additionally feed the stalled cell.
    if (row.state === 'open' || row.state === 'unresolved') {
      if (!Number.isFinite(row.openedMs)) continue; // unplaceable already counted
      let stalled = repoCells.get(row.repoKey);
      if (stalled === undefined) {
        stalled = {
          repo: row.repo, repoKey: row.repoKey,
          staleOpen: 0, staleUnresolved: 0,
          awaitingOpen: 0, awaitingUnresolved: 0,
          staleExamples: [], oldestOpenedMs: null,
        };
        repoCells.set(row.repoKey, stalled);
      }
      const awaiting = row.state === 'open' ? 'awaitingOpen' : 'awaitingUnresolved';
      const stale = row.state === 'open' ? 'staleOpen' : 'staleUnresolved';
      stalled[awaiting] += 1;
      if (row.openedMs <= nowMs - staleMs) {
        stalled[stale] += 1;
        if (stalled.staleExamples.length < MAX_EXAMPLES) stalled.staleExamples.push(refOf(row));
        stalled.oldestOpenedMs = stalled.oldestOpenedMs === null ? row.openedMs : Math.min(stalled.oldestOpenedMs, row.openedMs);
      }
      continue;
    }
    // Terminal verdicts additionally feed the in-window emission bars.
    if (row.stateMs === null || !Number.isFinite(row.stateMs)) continue; // unplaceable already counted
    if (row.stateMs < nowMs - windowMs) {
      fold.outsideWindow += 1;
      continue;
    }
    if (row.stateMs > nowMs + PROPOSAL_PR_FUTURE_SKEW_MS) continue; // unplaceable already counted
    if (row.state === 'merged') {
      cell.windowMerged += 1;
      continue;
    }
    // A merged-then-reverted draft is post-merge harm, not review
    // refusal: the all-time tally above already counted it, and it
    // feeds neither the rejection bar nor the held-merge
    // counter-evidence — a merge that did not hold is not acceptance.
    if (row.state === 'reverted') continue;
    cell.windowClosed += 1;
    cell.closedDays.add(utcDayOf(row.stateMs));
    const ref = refOf(row);
    if (!cell.closedExamples.includes(ref) && cell.closedExamples.length < MAX_EXAMPLES) {
      cell.closedExamples.push(ref);
    }
  }

  // Cells with no in-window verdict cannot emit — only clutter the
  // fold's cell space. Stalled cells keep only repos with a stale draft.
  for (const [key, cell] of kindCells) {
    if (cell.windowClosed === 0 && cell.windowMerged === 0) kindCells.delete(key);
  }
  for (const [key, cell] of repoCells) {
    if (cell.staleOpen + cell.staleUnresolved === 0) repoCells.delete(key);
  }
  fold.kindCells = kindCells;
  fold.repoCells = repoCells;
  return fold;
}

/** The recurring bars one (repo, kind) cell must clear before it emits. */
export function proposalPrRejectionRecurring(cell: ProposalPrKindCell): boolean {
  return cell.windowClosed >= PROPOSAL_PR_REJECT_MIN_CLOSED &&
    cell.closedDays.size >= PROPOSAL_PR_REJECT_MIN_DAYS &&
    cell.windowClosed > cell.windowMerged;
}

/** The stalled bar one repo cell must clear before it emits. */
export function proposalPrStalledRecurring(cell: ProposalPrRepoCell): boolean {
  return cell.staleOpen + cell.staleUnresolved >= PROPOSAL_PR_STALE_MIN_PRS;
}

const EVIDENCE = `The evidence is ${OPENED_JOURNAL_RELATIVE} and ${STATES_JOURNAL_RELATIVE} under the Phantom home improve directory (~/.ashlr/improve or $ASHLR_HOME/improve): the first records every draft PR 'phm improve propose --open-pr' opened ({v, at, proposalId, repo, number, url, title, kind}), the second records each observed GitHub lifecycle change the scheduler's hourly syncProposalPrStates pass resolves ({v, at, proposalId, repo, number, url, state} with state 'open' | 'merged' | 'closed' — 'closed' is closed UNMERGED, the rejection verdict; 'unknown' is never journaled). foldProposalPrRows (src/core/improve/proposal-pr-backlog.ts) judges each distinct PR url once — latest opened row for identity, newest state row for the verdict, exactly the grain 'phm improve outcomes' reports — and buckets per (repo, kind) and per repo. A journaled 'merged' whose PR key stands in the shared revert set (src/core/improve/reverted.ts — the outcome ledger, cloud tasks, the revert-outcomes scan, post-merge observations and the authority index) folds as 'reverted', not held acceptance: GitHub's state never changes after a revert, so the standing set is the only evidence the merge did not hold.`;

const NO_CHANGE = 'If the verdicts have since improved — the kind\'s drafts now merge, the stalled drafts were reviewed and landed or closed, or the journals show the pattern stopped — or investigating needs an owner decision this session cannot make, report no-change and name the evidence.';

function daysText(days: Set<string>): string {
  return [...days].sort().join(', ');
}

function talliesText(cell: ProposalPrKindCell): string {
  const reverted = cell.reverted > 0 ? `, ${cell.reverted} merged then reverted` : '';
  return `${cell.opened} recorded draft(s): ${cell.merged} merged, ${cell.closed} closed unmerged, ${cell.open} still open, ${cell.unresolved} unresolved${reverted}`;
}

function rejectionPrompt(cell: ProposalPrKindCell, windowDays: number): string {
  const windowNote = `inside the last ${windowDays} days`;
  return [
    `Phantom's draft-proposal loop keeps producing '${cell.kind}' proposals whose draft PRs in ${cell.repoKey} are closed unmerged — ${cell.windowClosed} rejection(s) ${windowNote} across ${cell.closedDays.size} UTC day(s) (${daysText(cell.closedDays)}) versus ${cell.windowMerged} merge(s) in the same window, while rejections outnumber merges.`,
    '',
    `Each rejection is one recorded draft PR whose newest journaled GitHub state is 'closed' — closed without merging, the maintainer-side verdict that the proposal doc was not accepted. ${talliesText(cell)} all-time for this kind in this repository.${cell.closedExamples.length ? ` Example pull requests: ${cell.closedExamples.join(', ')}.` : ''}`,
    '',
    EVIDENCE,
    '',
    `The journals record states, never review text — the why lives on the PRs themselves. For each example run 'gh pr view <n> --repo ${cell.repoKey} --comments' (or the reviews API) and read why the drafts were refused: a stale trigger in gatherProposals (src/core/improve/loop.ts — the '${cell.kind}' rule fires on evidence that no longer predicts an acceptable proposal), proposal docs that need better framing or a concrete eval plan, or rejections that are 'not now' churn rather than a bad rule are different fixes. If the kind's rule no longer matches reality, fix the rule or its proposal content; if the rejections reflect this repository's review norms rather than a phantom defect, say so and report no-change. Never weaken evidence gates or fabricate proposal metrics to force acceptance.`,
    '',
    `Fix what lives here — the proposal rule, its content, or the evidence shape that keeps producing refused drafts.${NO_CHANGE}`,
  ].join('\n');
}

function stalledPrompt(cell: ProposalPrRepoCell, repo: string): string {
  const staleTotal = cell.staleOpen + cell.staleUnresolved;
  const awaitingTotal = cell.awaitingOpen + cell.awaitingUnresolved;
  const oldest = cell.oldestOpenedMs === null ? 'unknown' : new Date(cell.oldestOpenedMs).toISOString().slice(0, 10);
  const examples = cell.staleExamples.length === 0 ? '' : ` Example pull requests: ${cell.staleExamples.join(', ')}.`;
  return [
    `${staleTotal} recorded draft proposal PR(s) in ${repo} have awaited a GitHub verdict for over ${Math.round(PROPOSAL_PR_STALE_MS / 86400000)} days — ${cell.staleOpen} confirmed still 'open', ${cell.staleUnresolved} never resolved by the scheduled state sync (oldest opened ${oldest}; ${awaitingTotal} awaiting verdict in total).${examples}`,
    '',
    `Each stalled draft is one proposal-prs.jsonl row whose newest proposal-pr-states.jsonl verdict is 'open' or absent past the staleness bound — the draft sits unjudged, and while it stays 'open' the propose pass's live proposalPrState check skips re-proposing that proposal, so every stalled draft suppresses the loop's output for its proposalId.`,
    '',
    EVIDENCE,
    '',
    `Triage the drafts: 'phm improve outcomes' lists every recorded PR with its newest state; for each stale one read the draft ('gh pr view <n> --repo ${repo}') and either land it through the repository's protected merge path or close it so the proposal can be re-proposed fresh. If the scheduled state sync itself is broken the pass journal (metrics/improve-scheduled-syncs.jsonl, folded by the scheduled-sync backlog feed) is where that evidence lives — do not fabricate verdicts.`,
    '',
    `Fix what lives here — review and resolve the stalled drafts, or repair the resolution path that leaves them unread.${NO_CHANGE}`,
  ].join('\n');
}

function rejectionItem(cell: ProposalPrKindCell, repo: string, windowDays: number): CloudBacklogItem {
  const id = `proposal-pr-reject-${createHash('sha256').update(`proposal-pr-reject:${cell.repoKey}:${cell.kind}`).digest('hex').slice(0, 16)}`;
  const title = `Proposal kind '${cell.kind}' keeps having draft PRs closed unmerged in ${cell.repoKey}`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: rejectionPrompt(cell, windowDays),
    area: 'proposal-prs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function stalledItem(cell: ProposalPrRepoCell, repo: string): CloudBacklogItem {
  const id = `proposal-pr-stale-${createHash('sha256').update(`proposal-pr-stale:${cell.repoKey}`).digest('hex').slice(0, 16)}`;
  const title = `Draft proposal PRs in ${cell.repoKey} have awaited a verdict for over 7 days`.slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: stalledPrompt(cell, repo),
    area: 'proposal-prs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface ProposalPrBacklogItemsOptions {
  /** Backlog target in owner/name form; the fold keeps only rows naming it. */
  repo: string;
  /** Opened journal override (default: proposalPrJournalPath()). */
  openedPath?: string;
  /** States journal override (default: proposalPrStatesJournalPath()). */
  statesPath?: string;
  /** Clock anchoring the window and staleness bound (default: now). */
  now?: Date;
  /** Most items one call emits (default PROPOSAL_PR_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Standing revert keys (`owner/repo#n`, lowercase repo) overriding
   * the live standingRevertedPrKeys read — forwarded to
   * foldProposalPrRows, which evaluates it lazily and fail-closed.
   */
  revertedKeys?: () => ReadonlySet<string>;
}

/**
 * Backlog items for the draft-proposal loop's recorded lifecycle
 * outcomes in the target repository: per-(repo, kind) recurring
 * closed-unmerged rejections and per-repo stalled drafts. Total: any
 * read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function proposalPrBacklogItems(opts: ProposalPrBacklogItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    const openedPath = opts.openedPath ?? proposalPrJournalPath();
    const statesPath = opts.statesPath ?? proposalPrStatesJournalPath();
    // An unreadable opened journal blinds the whole fold — the
    // evidence base cannot be attributed. 'missing' is a clean empty
    // source: no draft was ever recorded on this install.
    if (proposalPrOpenedState(openedPath) === 'unreadable') return [];
    const statesRead = await readProposalPrStates({ journalPath: statesPath });
    // 'missing' is a clean empty states ledger (every verdict
    // unresolved); 'read' is trusted. Anything else leaves 'unresolved'
    // unknowable — every url would fabricate a stall — so the feed
    // stays silent and the scheduled-sync backlog owns the health
    // signal.
    if (statesRead.state !== 'read' && statesRead.state !== 'missing') return [];
    const openedRecords = readProposalPrs({ journalPath: openedPath });
    const fold = foldProposalPrRows(openedRecords, statesRead.records, {
      nowMs: (opts.now ?? new Date()).getTime(),
      revertedKeys: opts.revertedKeys,
    });
    const repoKey = repo.toLowerCase();
    const windowDays = Math.round(PROPOSAL_PR_REJECT_WINDOW_MS / 86400000);

    const rejectCells = [...fold.kindCells.values()]
      .filter((cell) => cell.repoKey === repoKey && proposalPrRejectionRecurring(cell))
      .sort((a, b) => b.windowClosed - a.windowClosed || a.kind.localeCompare(b.kind));
    const stalledCell = fold.repoCells.get(repoKey);
    const items: CloudBacklogItem[] = [];
    for (const cell of rejectCells) {
      if (items.length >= PROPOSAL_PR_ITEM_HARD_MAX) break;
      items.push(rejectionItem(cell, repo, windowDays));
    }
    if (stalledCell !== undefined && proposalPrStalledRecurring(stalledCell) && items.length < PROPOSAL_PR_ITEM_HARD_MAX) {
      items.push(stalledItem(stalledCell, repo));
    }
    const limit = Math.min(Math.max(1, opts.limit ?? PROPOSAL_PR_BACKLOG_MAX_ITEMS), PROPOSAL_PR_ITEM_HARD_MAX);
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
