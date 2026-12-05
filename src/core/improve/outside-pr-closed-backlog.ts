/**
 * Outside-PR closures → self-improvement backlog items.
 *
 * The fleet's own ledgers only see `codex-bridge/*` work, and the
 * sibling outside-PR feeds only see outside PRs that MERGED — a
 * community contribution closed without merging leaves no outcome
 * evidence anywhere: no merge, no revert, no jobs-ledger row, no
 * work-market record. The cloud scheduler's hourly improve tick now
 * journals what listOutsidePrClosures measures — `gh pr list --state
 * closed` outside PRs per fleet repo — as
 * fleet.outside-pr-closed.v1 rows in the same
 * <runs>/metrics/outside-pr-outcomes.jsonl the outcome sync writes
 * (contract: src/core/fleet/outside-pr-outcome-ledger.ts). Until now
 * the row kind had no reader: a repo whose outside PRs keep being
 * closed unmerged was visible only inside the journal itself.
 *
 * outsidePrClosedBacklogItems carries the recurring cells into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them exactly like the sibling evidence feeds
 * beside it. Items self-target: each cell's `repo` is the outside
 * PRs' own repository (validated against CLOUD_REPO_PATTERN), because
 * the fix — CONTRIBUTING clarity, CI bars outside heads can pass,
 * review-path responsiveness, auto-merge policy for non-fleet heads —
 * lives in that repo, not in the fleet's.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readLedgerTail's bounded
 *    no-follow tail read (8 MiB, the same cap the sibling outcome
 *    ledgers use) and parsed by parseOutsidePrOutcomeJournal; nothing
 *    is written and no network is touched. A missing journal folds as
 *    empty — no sync has recorded outcomes yet, a clean empty source,
 *    not a guess; an unreadable or non-file journal yields no items.
 *  - "Closed without merging" is not "rejected". gh records no
 *    who-or-why on a close: author-withdrawn, duplicate, superseded
 *    and maintainer-closed PRs all read identically, and prompts say
 *    exactly that — the evidence is that outside contributions are
 *    not landing, never a verdict on why.
 *  - Recurring means recorded. A repo cell emits only at
 *    OUTSIDE_PR_CLOSED_RECURRING closed-unmerged outside PRs inside
 *    the window — the fleet's RECURRING_FAILURES convention the
 *    sibling feeds apply — so one abandoned PR never queues a session.
 *    Merged outcome rows for the same repo inside the window quote as
 *    the landed denominator: the signal is the close count beside the
 *    merges that did land, not the raw count alone.
 *  - Superseded closures never count. A PR closed-unmerged then
 *    reopened and merged carries both a closure row and an outcome
 *    row; the closure is stale evidence and drops when the outcome
 *    row's mergedAt is at or after the closure's closedAt. A key with
 *    an outcome row but no parseable ordering keeps its closure —
 *    absence of proof is not proof of merge.
 *  - Windowed on the close. closedAt is when the outside PR closed
 *    without merging — the same evidence clock the sibling feeds apply
 *    to mergedAt; rows whose closedAt does not parse cannot prove they
 *    are inside the window and are skipped. The journal's own `at`
 *    (when the sync recorded the row) is audit metadata, not the
 *    evidence clock.
 *  - Coverage is stated, not implied. The newest scan row's gh source
 *    state and per-repo read health are quoted when they are not fully
 *    healthy — the closures pass shares that gh source and repo set,
 *    so a degraded merged-side read implies the same partial coverage
 *    here — and a truncated tail or ignored lines make every count a
 *    recorded floor ("at least"), matching the sibling feeds'
 *    lower-bound rule. The scan receipt describes the merged read; no
 *    separate closures receipt exists, so closure coverage is never
 *    implied beyond what the shared source recorded.
 *  - Agent is recorded-attributed. Journal rows carry the agent
 *    product the sync's recorded evidence matched — branch/login
 *    convention first, else the body's declared "Agent used:" line —
 *    or null for the unattributed bucket;
 *    prompts quote that tally and claim only the declared "Agent used:"
 *    model label — author-declared evidence, never a gh-verified claim.
 *  - Review, CI and size evidence is evidence, not blame. Closures'
 *    journaled createdAt/reviews/ci/diff fields tally usable
 *    open→close latency, gh's recorded review coverage — including
 *    closures gh shows as unreviewed or still CHANGES_REQUESTED — the
 *    check-rollup verdict at close, and the recorded diff size, so a
 *    repo closing mostly-red-CI outside PRs reads differently than
 *    one closing clean ones. Pre-fields rows count in no denominator;
 *    unknown coverage is quoted as unknown, never 0.
 *  - Dedup is downstream. The item id embeds a stable hash of the repo
 *    identity (never the counts or timestamps), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a repo that stops producing closures simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, PR numbers and titles are scrubbed,
 *    flattened and capped, and the brief names the journal, the sync,
 *    the commands and the machinery with the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrJournalParse,
  type OutsidePrOutcomeJournalRow,
  type OutsidePrScanJournalRow,
} from '../fleet/outside-pr-outcome-ledger.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Repo cells one call may emit; bounded by fleet-repo count (MAX_REPOS = 10 upstream). */
export const OUTSIDE_PR_CLOSED_MAX_ITEMS = 6;
const OUTSIDE_PR_CLOSED_ITEM_HARD_MAX = 12;
/**
 * Closed-unmerged outside PRs one repo cell needs inside the window
 * before it counts as recurring — the fleet's RECURRING_FAILURES
 * convention the sibling feeds apply to their own tallies.
 */
export const OUTSIDE_PR_CLOSED_RECURRING = 3;
/**
 * The evidence window: thirty days, matching the outcome read's own
 * window (ListOutsidePrOutcomesOptions.days default) — outside PR
 * volume is far below the fleet's own job cadence, so the sibling
 * feeds' seven-day recurrence window would almost never reach the bar.
 */
export const OUTSIDE_PR_CLOSED_WINDOW_HOURS = 24 * 30;
/**
 * Future-skew ceiling on closedAt/mergedAt stamps, the sibling feeds'
 * one-minute tolerance for clock drift between the recording host and
 * the event timestamp's source: a stamp further ahead than the
 * evaluation time is corrupt or replayed evidence and never reaches a
 * cell.
 */
export const OUTSIDE_PR_CLOSED_FUTURE_SKEW_MS = 60_000;
/** Journal tail cap — the same 8 MiB bound the sync's dedup read applies. */
const OUTSIDE_PR_CLOSED_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 96;
/** PR-title snippet quoted per example inside one prompt. */
const MAX_TITLE_FIELD_CHARS = 120;
/** Closed PRs quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Author/agent tallies quoted per cell inside one prompt. */
const MAX_TALLIES = 3;

/** One repo's in-window closure cell: recorded tallies plus quoted evidence. */
export interface OutsidePrClosedBacklogCell {
  /** The outside PRs' own repository (owner/name as gh reported it). */
  repo: string;
  /** Outside PRs closed without merging inside the window (post-supersede). */
  closed: number;
  /** Merged outside PRs inside the window — the landed denominator; 0 when none journaled. */
  merged: number;
  /** Closure rows dropped as superseded by a same-key merge inside the window. */
  superseded: number;
  /** Closures by gh author login (null = ghost author), most closed first. */
  authors: Array<{ author: string | null; closed: number }>;
  /** Closures by journaled agent attribution (null = unattributed), most closed first. */
  agents: Array<{ agent: string | null; closed: number }>;
  /**
   * Closures whose journaled createdAt parses at or before closedAt —
   * the open→close latency denominator. Rows lacking a usable
   * createdAt never count, so the mean below is never a guessed zero.
   */
  ttc_known: number;
  /** Mean open→close minutes over ttc_known closures; null when ttc_known is 0. */
  ttc_minutes_mean: number | null;
  /** Closures carrying a journaled reviews object — the review-evidence denominator. */
  reviews_known: number;
  /** reviews_known closures gh returned with zero reviewers — a real "closed unreviewed" signal. */
  unreviewed: number;
  /** reviews_known closures whose reviewDecision stands CHANGES_REQUESTED. */
  changes_requested: number;
  /**
   * Closures carrying a journaled `ci` verdict — the check-rollup
   * outcome at close. Rows with a null `ci` (pre-fields rows, a failed
   * or capped read) never count, matching the reviews rule.
   */
  ci_known: number;
  /** ci_known closures whose head checks all passed ('success'). */
  ci_passed: number;
  /** ci_known closures with at least one failed head check ('failure'). */
  ci_failed: number;
  /** ci_known closures whose head checks were still incomplete ('pending'). */
  ci_pending: number;
  /** ci_known closures gh returned an empty rollup for ('none'). */
  ci_none: number;
  /**
   * Closures carrying a journaled `diff` triple — gh's recorded
   * additions/deletions/changedFiles size. Rows journaled before the
   * field existed or carrying a malformed record never count.
   */
  diff_known: number;
  /** Mean additions+deletions lines over diff_known closures; null when diff_known is 0. */
  diff_lines_mean: number | null;
  /** Mean changedFiles over diff_known closures; null when diff_known is 0. */
  diff_files_mean: number | null;
  /** Up to MAX_EXAMPLES most recently closed PRs, newest close first. */
  examples: Array<{ number: number; title: string; author: string | null; closedAt: string }>;
  /** ISO bounds of the closures' closedAt; null when none carried a parseable one. */
  firstClosed: string | null;
  lastClosed: string | null;
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const closedMs = (row: OutsidePrClosedJournalRow): number => Date.parse(row.closedAt);
const mergedMs = (row: OutsidePrOutcomeJournalRow): number => Date.parse(row.mergedAt);

/**
 * Pure: fold the journal's newest-per-PR closure rows into per-repo
 * cells. Only closes inside the window count — before its start or
 * past the evaluation time plus the sibling feeds' future skew, which
 * is corrupt evidence that never reaches a cell; rows whose closedAt
 * does not parse are skipped the same way. Closures superseded by a
 * same-key merge drop before the cell sees them; cells below the
 * recurring bar are dropped here so callers see only emittable
 * evidence. `merged` counts the repo's in-window outcome rows as the
 * landed denominator.
 */
export function foldOutsidePrClosedCells(
  closures: readonly OutsidePrClosedJournalRow[],
  outcomes: readonly OutsidePrOutcomeJournalRow[],
  opts: { nowMs: number; windowHours: number },
): OutsidePrClosedBacklogCell[] {
  const sinceMs = opts.nowMs - opts.windowHours * 60 * 60 * 1000;
  const untilMs = opts.nowMs + OUTSIDE_PR_CLOSED_FUTURE_SKEW_MS;
  const inWindow = (ms: number): boolean => Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;

  // Landed denominator: the repo's merged outcome rows inside the same
  // window, counted once per PR (the parser already newest-per-keyed).
  const mergedByRepo = new Map<string, number>();
  const mergedAtByKey = new Map<string, number>();
  for (const row of outcomes) {
    const ms = mergedMs(row);
    if (!inWindow(ms)) continue;
    mergedByRepo.set(row.repo, (mergedByRepo.get(row.repo) ?? 0) + 1);
    mergedAtByKey.set(outsidePrJournalKey(row.repo, row.number), ms);
  }

  const byRepo = new Map<string, { rows: OutsidePrClosedJournalRow[]; superseded: number }>();
  for (const row of closures) {
    const ms = closedMs(row);
    if (!inWindow(ms)) continue;
    // A close→reopen→merge lifecycle leaves both rows; the merge is the
    // later truth, so the closure is stale evidence — but only when the
    // ordering is provable (both stamps parsed and merged at/after the
    // close). Anything else keeps the closure.
    const mergedAtMs = mergedAtByKey.get(outsidePrJournalKey(row.repo, row.number));
    if (mergedAtMs !== undefined && Number.isFinite(mergedAtMs) && mergedAtMs >= ms) {
      const cell = byRepo.get(row.repo) ?? { rows: [], superseded: 0 };
      cell.superseded += 1;
      byRepo.set(row.repo, cell);
      continue;
    }
    const cell = byRepo.get(row.repo) ?? { rows: [], superseded: 0 };
    cell.rows.push(row);
    byRepo.set(row.repo, cell);
  }

  const cells: OutsidePrClosedBacklogCell[] = [];
  for (const [repo, { rows: repoRows, superseded }] of byRepo) {
    if (repoRows.length < OUTSIDE_PR_CLOSED_RECURRING) continue;
    const authorCounts = new Map<string | null, number>();
    const agentCounts = new Map<string | null, number>();
    let ttcKnown = 0;
    let ttcMinutes = 0;
    let reviewsKnown = 0;
    let unreviewed = 0;
    let changesRequested = 0;
    let ciKnown = 0;
    let ciPassed = 0;
    let ciFailed = 0;
    let ciPending = 0;
    let ciNone = 0;
    let diffKnown = 0;
    let diffLines = 0;
    let diffFiles = 0;
    for (const row of repoRows) {
      authorCounts.set(row.author, (authorCounts.get(row.author) ?? 0) + 1);
      agentCounts.set(row.agent, (agentCounts.get(row.agent) ?? 0) + 1);
      const openedMs = row.createdAt === null ? NaN : Date.parse(row.createdAt);
      const closedAtMs = closedMs(row);
      if (Number.isFinite(openedMs) && Number.isFinite(closedAtMs) && openedMs <= closedAtMs) {
        ttcKnown += 1;
        ttcMinutes += (closedAtMs - openedMs) / 60_000;
      }
      if (row.reviews !== null) {
        reviewsKnown += 1;
        if (row.reviews.latest === 0) unreviewed += 1;
        if (row.reviews.decision === 'CHANGES_REQUESTED') changesRequested += 1;
      }
      if (row.ci !== null) {
        ciKnown += 1;
        if (row.ci === 'success') ciPassed += 1;
        else if (row.ci === 'failure') ciFailed += 1;
        else if (row.ci === 'pending') ciPending += 1;
        else ciNone += 1;
      }
      if (row.diff !== null) {
        diffKnown += 1;
        diffLines += row.diff.additions + row.diff.deletions;
        diffFiles += row.diff.changedFiles;
      }
    }
    const times = repoRows.map(closedMs).filter(Number.isFinite);
    cells.push({
      repo,
      closed: repoRows.length,
      merged: mergedByRepo.get(repo) ?? 0,
      superseded,
      ttc_known: ttcKnown,
      ttc_minutes_mean: ttcKnown === 0 ? null : Math.round((ttcMinutes / ttcKnown) * 10) / 10,
      reviews_known: reviewsKnown,
      unreviewed,
      changes_requested: changesRequested,
      ci_known: ciKnown,
      ci_passed: ciPassed,
      ci_failed: ciFailed,
      ci_pending: ciPending,
      ci_none: ciNone,
      diff_known: diffKnown,
      diff_lines_mean: diffKnown === 0 ? null : Math.round((diffLines / diffKnown) * 10) / 10,
      diff_files_mean: diffKnown === 0 ? null : Math.round((diffFiles / diffKnown) * 10) / 10,
      authors: [...authorCounts.entries()]
        .map(([author, count]) => ({ author, closed: count }))
        .sort((a, b) => b.closed - a.closed || (a.author ?? '').localeCompare(b.author ?? ''))
        .slice(0, MAX_TALLIES),
      agents: [...agentCounts.entries()]
        .map(([agent, count]) => ({ agent, closed: count }))
        .sort((a, b) => b.closed - a.closed || (a.agent ?? '').localeCompare(b.agent ?? ''))
        .slice(0, MAX_TALLIES),
      examples: [...repoRows]
        .sort((a, b) => closedMs(b) - closedMs(a) || b.number - a.number)
        .slice(0, MAX_EXAMPLES)
        .map((row) => ({
          number: row.number,
          title: fieldText(row.title, MAX_TITLE_FIELD_CHARS),
          author: row.author === null ? null : fieldText(row.author, MAX_FIELD_CHARS),
          closedAt: row.closedAt,
        })),
      firstClosed: times.length === 0 ? null : new Date(Math.min(...times)).toISOString(),
      lastClosed: times.length === 0 ? null : new Date(Math.max(...times)).toISOString(),
    });
  }
  return cells.sort((a, b) => b.closed - a.closed || a.repo.localeCompare(b.repo));
}

const NO_CHANGE = 'If the window has rolled forward, the repo\'s outside-PR path has already changed (CONTRIBUTING clarity, CI bars, review or merge policy for non-fleet heads), the closures were author-withdrawn duplicates or superseded work rather than friction, or the cause is owner-only — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal path and commands are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only journal metrics/outside-pr-outcomes.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR, schemas fleet.outside-pr-outcome.v1, fleet.outside-pr-closed.v1 and fleet.outside-pr-scan.v1 in src/core/fleet/outside-pr-outcome-ledger.ts), written by syncOutsidePrOutcomes (src/core/fleet/outside-outcome-sync.ts) on the cloud scheduler\'s hourly improve tick: merged outside PRs joined to the standing revert set (listOutsidePrOutcomes) plus outside PRs closed without merging (listOutsidePrClosures, `gh pr list --state closed`). `phm fleet outside-outcomes --json` prints the merged side of the same live read.';

function seenText(cell: OutsidePrClosedBacklogCell): string {
  if (cell.firstClosed === null || cell.lastClosed === null) return '';
  return cell.firstClosed === cell.lastClosed
    ? ` Closed ${cell.firstClosed}.`
    : ` Closed ${cell.firstClosed} through ${cell.lastClosed}.`;
}

function tallyText(cell: OutsidePrClosedBacklogCell): string {
  const parts = [`${cell.closed} outside PRs closed without merging`];
  if (cell.merged > 0) parts.push(`${cell.merged} outside merges landed in the same window`);
  if (cell.superseded > 0) parts.push(`${cell.superseded} closure rows dropped as superseded by a same-key merge`);
  return parts.join(', ') + '.';
}

function authorsText(cell: OutsidePrClosedBacklogCell): string {
  if (cell.authors.length === 0) return '';
  const parts = cell.authors.map((a) => `${a.author ?? 'an unrecorded author'} (${a.closed})`);
  return ` Closures by gh author login: ${parts.join(', ')} — one login pushes work for many agents, so the login alone cannot say which produced a change.`;
}

function agentsText(cell: OutsidePrClosedBacklogCell): string {
  if (cell.agents.length === 0) return '';
  const parts = cell.agents.map((a) => `${a.agent ?? 'unattributed'} (${a.closed})`);
  return ` Closures by attributed agent (the journal's recorded attribution — branch/login convention or the body's declared "Agent used:" line; 'unattributed' means nothing recorded matched, and the model is the declared "Agent used:" parenthesized label when it resolves consistently, else unknown): ${parts.join(', ')}.`;
}

/**
 * The review/CI/latency/size evidence the journaled rows carry for the
 * closures — how long they sat, whether gh recorded any review, the
 * check-rollup verdict at close and how large the diffs were. Each
 * denominator is stated so "no evidence" never reads as "no review" or
 * "empty diff"; an empty string when no closure row carried the fields.
 */
function evidenceText(cell: OutsidePrClosedBacklogCell): string {
  const parts: string[] = [];
  if (cell.ttc_known > 0 && cell.ttc_minutes_mean !== null) {
    parts.push(`${cell.ttc_known} of the closures carry a usable open→close time (mean ${cell.ttc_minutes_mean} minutes)`);
  }
  if (cell.reviews_known > 0) {
    const reviewBits = [`${cell.reviews_known} of the closures carry journaled review evidence`];
    if (cell.unreviewed > 0) reviewBits.push(`${cell.unreviewed} of those gh returned with zero reviewers — closed without a recorded review`);
    if (cell.changes_requested > 0) reviewBits.push(`${cell.changes_requested} still stood CHANGES_REQUESTED at close`);
    parts.push(reviewBits.join('; '));
  }
  if (cell.ci_known > 0) {
    const ciBits = [`${cell.ci_known} of the closures carry a journaled check-rollup verdict`];
    if (cell.ci_failed > 0) ciBits.push(`${cell.ci_failed} closed on a 'failure' verdict`);
    if (cell.ci_pending > 0) ciBits.push(`${cell.ci_pending} still stood 'pending'`);
    if (cell.ci_none > 0) ciBits.push(`${cell.ci_none} gh returned an empty rollup ('none')`);
    parts.push(ciBits.join('; '));
  }
  if (cell.diff_known > 0 && cell.diff_lines_mean !== null && cell.diff_files_mean !== null) {
    parts.push(`${cell.diff_known} of the closures carry journaled diff size (mean ${cell.diff_lines_mean} lines changed across ${cell.diff_files_mean} files)`);
  }
  if (parts.length === 0) return '';
  return ` Review, CI, latency and size evidence (journaled gh fields — rows written before these fields existed count in no denominator): ${parts.join('; ')}.`;
}

function examplesText(cell: OutsidePrClosedBacklogCell): string {
  if (cell.examples.length === 0) return '';
  const parts = cell.examples.map((example) => {
    const title = example.title === '' ? '' : ` '${example.title}'`;
    const author = example.author === null ? '' : ` by ${example.author}`;
    return `#${example.number}${title}${author} (closed ${example.closedAt})`;
  });
  return ` Example closures (most recent first): ${parts.join('; ')}.`;
}

/** Coverage caveats from the newest scan row; empty when the read saw nothing to qualify. */
function coverageText(scan: OutsidePrScanJournalRow | null): string[] {
  if (scan === null) return ['No scan receipt is journaled inside the read window, so repo coverage cannot be confirmed.'];
  const notes: string[] = [];
  if (scan.sourceState !== 'healthy') notes.push(`the newest scan row reports sourceState '${scan.sourceState}'`);
  const partial = scan.repos.filter((repo) => repo.state === 'degraded' || repo.hitLimit);
  if (partial.length > 0) {
    const why = partial.map((repo) => {
      const flags = [repo.state === 'degraded' ? 'degraded' : null, repo.hitLimit ? 'gh result limit hit' : null]
        .filter((flag): flag is string => flag !== null).join(', ');
      return `${repo.repo} (${flags})`;
    }).join(', ');
    notes.push(`repo reads were partial: ${why} — the closures pass shares that gh source and repo set, so closure coverage is partial the same way`);
  }
  return notes.length === 0 ? [] : [`Coverage: ${notes.join('; ')}.`];
}

function outsidePrClosedPrompt(
  cell: OutsidePrClosedBacklogCell,
  windowHours: number,
  partial: boolean,
  scan: OutsidePrScanJournalRow | null,
): string {
  const lead = partial
    ? `Outside contributors' pull requests on ${cell.repo} keep being closed without merging — at least ${cell.closed} recorded inside the ${windowHours}-hour window (a truncated journal read or ignored rows can only hide closures, so the true count may be higher), the self-improvement work this backlog exists for.`
    : `Outside contributors' pull requests on ${cell.repo} keep being closed without merging — ${cell.closed} recorded inside the ${windowHours}-hour window, the self-improvement work this backlog exists for.`;
  const scope = `The closures themselves are evidence, not the defect — gh records no who-or-why on a close, so author-withdrawn duplicates, superseded work and maintainer-closed PRs all read the same. What is in scope is this repository's outside-PR path: whether CONTRIBUTING or agent-facing docs tell outside contributors what actually lands, whether CI bars outside heads can realistically pass, whether review or auto-merge policy gives non-fleet heads a viable route to merge, and whether the fleet's own intake guidance should set expectations earlier. Fix the cause in ${cell.repo}. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `An "outside" PR is a pull request whose head is not a fleet 'codex-bridge/*' branch and whose author is not the fleet App — community work the fleet's own ledgers never record. Each journaled row is one such PR gh lists under --state closed: closed without merging. Closures superseded by a same-key merge (closed, reopened, then merged) are dropped before counting — the merge is the later truth. ${tallyText(cell)}${seenText(cell)}${authorsText(cell)}${agentsText(cell)}${evidenceText(cell)}${examplesText(cell)}`,
    '', EVIDENCE, '', scope];
  const coverage = coverageText(scan);
  if (coverage.length > 0) lines.push('', ...coverage);
  if (partial) lines.push('', 'The journal tail was truncated or carried ignored lines, so every count above is a recorded floor, not a total.');
  return lines.join('\n');
}

function outsidePrClosedItem(
  cell: OutsidePrClosedBacklogCell,
  windowHours: number,
  partial: boolean,
  scan: OutsidePrScanJournalRow | null,
): CloudBacklogItem {
  const title = `Outside PRs on ${cell.repo} keep being closed without merging`;
  const id = `outside-pr-closed-${createHash('sha256').update(`outside-pr-closed:${cell.repo}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: outsidePrClosedPrompt(cell, windowHours, partial, scan),
    area: 'outside-prs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(cell.repo) ? { repo: cell.repo } : {}),
  };
}

export interface OutsidePrClosedBacklogOptions {
  /** Runs dir holding metrics/outside-pr-outcomes.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Journal path override; default <runsDir>/metrics/outside-pr-outcomes.jsonl. */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default OUTSIDE_PR_CLOSED_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default OUTSIDE_PR_CLOSED_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for repos whose outside PRs keep being closed without
 * merging. Total: a missing journal, an unreadable journal, or any read
 * or fold failure yields no items rather than throwing into discovery.
 * Unlike the sibling machinery feeds there is no fleet-repo gate —
 * each cell self-targets the repository its outside PRs were closed on.
 */
export async function outsidePrClosedBacklogItems(opts: OutsidePrClosedBacklogOptions = {}): Promise<CloudBacklogItem[]> {
  try {
    const home = opts.homeDir ?? homedir();
    // Same precedence the sync applies: explicit dir, then a non-empty
    // ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? outsidePrOutcomeJournalPath(runsDir);
    const windowHours = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours
      : OUTSIDE_PR_CLOSED_WINDOW_HOURS;
    const nowMs = (opts.now ?? new Date()).getTime();
    const tail = await readLedgerTail(journalPath, OUTSIDE_PR_CLOSED_JOURNAL_MAX_BYTES);
    if (tail.state !== 'read' && tail.state !== 'missing') return [];
    const parsed: OutsidePrJournalParse = tail.state === 'read'
      ? parseOutsidePrOutcomeJournal(tail.text, nowMs)
      : { verdicts: new Map(), outcomes: [], closures: [], scan: null, scans: [], ignored: 0 };
    const cells = foldOutsidePrClosedCells(parsed.closures, parsed.outcomes, { nowMs, windowHours });
    // A truncated tail or ignored journal lines can only hide closures —
    // the counts are recorded floors, so prompts say "at least".
    const partial = tail.state === 'read' && (tail.truncated || parsed.ignored > 0);
    const limit = Math.max(1, Math.min(opts.limit ?? OUTSIDE_PR_CLOSED_MAX_ITEMS, OUTSIDE_PR_CLOSED_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => outsidePrClosedItem(cell, windowHours, partial, parsed.scan));
  } catch {
    return [];
  }
}
