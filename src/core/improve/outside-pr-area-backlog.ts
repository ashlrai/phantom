/**
 * outside-pr-area-backlog.ts — outside-PR outcomes folded per
 * (repository, journaled area label) into self-improvement backlog items.
 *
 * Sibling of outside-pr-backlog.ts, outside-pr-agent-backlog.ts and
 * outside-pr-closed-backlog.ts on the same journal, one dimension over:
 * those feeds fold metrics/outside-pr-outcomes.jsonl per repository,
 * per attributed agent and per closure verdict, so a failure pattern
 * spread across repos AND agents — or concentrated on one directory
 * surface — is invisible to every one of them. Each journaled row
 * already carries `areas`, the directory-surface labels the sync's
 * bounded per-PR files read derives through pr-areas.ts (the same
 * vocabulary the fleet channel's batch `area` and telemetry's
 * `PrRef.areas` share). Until now the field's only reader was the
 * router-weight report's advisory community-seat section
 * (community-seats.ts foldCommunityAreas): an area whose outside
 * submissions keep failing to land — merges reverted, PRs closed
 * unmerged — was visible in a report someone had to run, never as
 * work.
 *
 * This feed folds the same parsed journal into per-(repo, area) cells
 * over the identical in-window submission cohort the community-seat
 * fold defines — in-window merges plus non-superseded closures — so
 * `phm improve discover` queues the repo-side question no sibling cut
 * can ask: whether review or merge gates, CONTRIBUTING guidance, CI
 * bars or auto-merge policy should treat outside heads differently on
 * THAT surface (fleet-internal machinery like src/core versus
 * contributor-facing docs), or whether the area simply attracts
 * contributions the repo cannot land.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readLedgerTail's bounded
 *    no-follow tail read (8 MiB, the same cap the sibling feeds use)
 *    and parsed by parseOutsidePrOutcomeJournal; nothing is written
 *    and no network is touched. A missing journal folds as empty — no
 *    sync has recorded outcomes yet, a clean empty source, not a
 *    guess; an unreadable or non-file journal yields no items.
 *  - Attributed surfaces only. Rows whose `areas` is null — pre-fields
 *    rows, a failed or capped evidence read, the honest missing-
 *    evidence bucket — and rows whose recorded `areas` is [] — gh's
 *    files read succeeded and named no directory surface — join no
 *    area cell: they are coverage, never evidence against a surface.
 *    A submission listing several labels counts once per label — the
 *    cells are "submissions touching the area", not a partition, so
 *    per-area counts can sum past the repo totals the sibling feeds
 *    report.
 *  - 'unknown' never counts. A merge's standing revert verdict is
 *    'yes' only when the standing revert ledger positively matched
 *    the PR; an unreadable revert ledger marks every verdict
 *    'unknown' and those merges tally as context, never toward the
 *    bar and never as kept. The ledger scans default-branch history
 *    only, so a merge journaled `baseIsDefault: false` — recorded
 *    evidence it targeted a non-default branch — leaves even a 'no'
 *    verdict unverifiable: outsidePrStandingVerdict tallies it
 *    'unknown', never 'kept', while `baseIsDefault: null` never
 *    reclassifies the journaled verdict — absent evidence is not
 *    counter-evidence. A non-superseded closure is a recorded
 *    closed-unmerged event — gh records no who-or-why, so it counts
 *    as a failure to land, never a rejection verdict.
 *  - Recurring means recorded across the cohort. A cell emits only at
 *    OUTSIDE_PR_AREA_RECURRING failed submissions (reverted merges
 *    plus non-superseded closures) inside the window — the fleet's
 *    RECURRING_FAILURES convention applied to the area unit, where the
 *    per-repo and per-agent siblings would each see the same failures
 *    diluted below their own bars. Kept merges — verifiable 'no'
 *    standings — quote as the landed denominator: the signal is the
 *    failure share of what outside work touched the surface, not the
 *    raw count.
 *  - Superseded closures never count. A PR closed-unmerged then
 *    reopened and merged carries both a closure row and an outcome
 *    row; the merge is the later truth, so the closure drops when the
 *    outcome row's mergedAt parses at or after its closedAt — the
 *    same provable-ordering rule outside-pr-closed-backlog.ts
 *    applies. Anything else keeps the closure.
 *  - Windowed on the event stamp. mergedAt is when the outside merge
 *    landed and closedAt when it closed unmerged — the same evidence
 *    clocks the sibling feeds apply; rows whose stamp does not parse
 *    or sits past the evaluation-time skew cannot prove they are
 *    inside the window and are skipped.
 *  - Coverage is stated, not implied. The newest scan row's source
 *    state, revert-ledger state and per-repo read health are quoted in
 *    the prompt when they are not fully healthy, and a truncated tail
 *    or ignored lines make every count a recorded floor ("at least"),
 *    matching the sibling feeds' lower-bound rule.
 *  - Items self-target. Each cell's `repo` is the fleet repository
 *    the outside PRs landed on (the journal only scans fleet repos),
 *    validated against CLOUD_REPO_PATTERN like the sibling feeds — the
 *    area-scoped fix lives where the submissions landed.
 *  - Dedup is downstream. The item id embeds a stable hash of the
 *    (repo, area) identity — never the counts or timestamps — so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  outsidePrStandingVerdict,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrJournalParse,
  type OutsidePrOutcomeJournalRow,
  type OutsidePrScanJournalRow,
} from '../fleet/outside-pr-outcome-ledger.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** (repo, area) cells one call may emit; bounded by fleet-repo count times the area alphabet. */
export const OUTSIDE_PR_AREA_MAX_ITEMS = 6;
const OUTSIDE_PR_AREA_ITEM_HARD_MAX = 12;
/**
 * Failed outside submissions (reverted merges plus non-superseded
 * closures) one (repo, area) cell needs inside the window before it
 * counts as recurring — the fleet's RECURRING_FAILURES convention the
 * sibling feeds apply to their own tallies, here applied to the
 * submission cohort the community-seat fold defines.
 */
export const OUTSIDE_PR_AREA_RECURRING = 3;
/**
 * The evidence window: thirty days, matching the outcome read's own
 * window and every sibling feed's — outside PR volume is far below the
 * fleet's own job cadence, so the sibling feeds' seven-day recurrence
 * window would almost never reach the bar.
 */
export const OUTSIDE_PR_AREA_WINDOW_HOURS = 24 * 30;
/**
 * Future-skew ceiling on mergedAt/closedAt stamps, the sibling feeds'
 * one-minute tolerance for clock drift between the recording host and
 * the event timestamp's source: a stamp further ahead than the
 * evaluation time is corrupt or replayed evidence and never reaches a
 * cell.
 */
export const OUTSIDE_PR_AREA_FUTURE_SKEW_MS = 60_000;
/** Journal tail cap — the same 8 MiB bound the sync's dedup read applies. */
const OUTSIDE_PR_AREA_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded text is unbounded; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 96;
/** PR-title snippet quoted per example inside one prompt. */
const MAX_TITLE_FIELD_CHARS = 120;
/** Failed submissions quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** Agent tallies quoted per cell inside one prompt. */
const MAX_AGENTS = 3;

/** One recorded failed submission inside a cell: a reverted merge or a non-superseded closure. */
export interface OutsidePrAreaFailure {
  /** 'reverted' — a merge whose standing revert verdict is 'yes'; 'closed' — closed without merging. */
  kind: 'reverted' | 'closed';
  number: number;
  title: string;
  /** gh author login, or null for a ghost author. */
  author: string | null;
  /** The event stamp: mergedAt for a reverted merge, closedAt for a closure (ISO). */
  at: string;
}

/** One (repo, area) cell's in-window submission tallies plus quoted evidence. */
export interface OutsidePrAreaBacklogCell {
  /** The fleet repository the outside PRs landed on (owner/name as gh reported it). */
  repo: string;
  /** The journaled directory-surface label, e.g. 'src/core' or 'docs/guide'. */
  area: string;
  /** In-window submissions touching the area: merges plus non-superseded closures. */
  submissions: number;
  /** Of submissions, merges carrying a standing revert verdict ('yes'). */
  reverted: number;
  /** Of submissions, PRs closed without merging (post-supersede). */
  closed: number;
  /** Failed submissions — reverted + closed; the recurring bar's numerator. */
  failures: number;
  /** Of submissions, merges standing without a revert verdict whose journaled `baseIsDefault` is not false — a non-default-base merge's 'no' is unverifiable and tallies `unknown`. */
  kept: number;
  /** Of submissions, merges whose standing revert verdict is unverifiable — journaled 'unknown', or a recorded non-default base the default-branch revert ledger cannot check. */
  unknown: number;
  /** Failed submissions by journaled agent attribution (null = unattributed), most failures first. */
  agents: Array<{ agent: string | null; failures: number }>;
  /** Up to MAX_EXAMPLES most recent failures, newest event stamp first. */
  examples: OutsidePrAreaFailure[];
  /** ISO bounds of the failures' event stamps; null when none carried a parseable one. */
  firstFailure: string | null;
  lastFailure: string | null;
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const mergedMs = (row: OutsidePrOutcomeJournalRow): number => Date.parse(row.mergedAt);
const closedMs = (row: OutsidePrClosedJournalRow): number => Date.parse(row.closedAt);

interface AreaCellAcc {
  repo: string;
  area: string;
  merges: number;
  reverted: number;
  unknown: number;
  kept: number;
  closed: number;
  agentFailures: Map<string | null, number>;
  failures: OutsidePrAreaFailure[];
}

/**
 * Pure: fold the journal's newest-per-PR outcome and closure rows into
 * per-(repo, area) cells. Only events inside the window count — before
 * its start or past the evaluation time plus the sibling feeds' future
 * skew, which is corrupt evidence that never reaches a cell; rows whose
 * stamp does not parse are skipped the same way. Closures superseded by
 * a same-key in-window merge drop before the cell sees them (the merge
 * is the later truth, the same provable-ordering rule the closed
 * sibling applies). Cells below the recurring bar are dropped here so
 * callers see only emittable evidence. `areas` null and [] join no
 * cell; a multi-label row counts once per label.
 */
export function foldOutsidePrAreaCells(
  outcomes: readonly OutsidePrOutcomeJournalRow[],
  closures: readonly OutsidePrClosedJournalRow[],
  opts: { nowMs: number; windowHours: number },
): OutsidePrAreaBacklogCell[] {
  const sinceMs = opts.nowMs - opts.windowHours * 60 * 60 * 1000;
  const untilMs = opts.nowMs + OUTSIDE_PR_AREA_FUTURE_SKEW_MS;
  const inWindow = (ms: number): boolean => Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;

  // Landed stamps per journal key for the closure-supersede join — the
  // same in-window-only map outside-pr-closed-backlog.ts builds: a
  // merge outside the window cannot postdate an in-window closure, and
  // a future-dated merge is corrupt evidence that supersedes nothing.
  const mergedAtByKey = new Map<string, number>();
  for (const row of outcomes) {
    const ms = mergedMs(row);
    if (inWindow(ms)) mergedAtByKey.set(outsidePrJournalKey(row.repo, row.number), ms);
  }

  const cells = new Map<string, AreaCellAcc>();
  const cellFor = (repo: string, area: string): AreaCellAcc => {
    const key = JSON.stringify([repo, area]);
    let acc = cells.get(key);
    if (acc === undefined) {
      acc = { repo, area, merges: 0, reverted: 0, unknown: 0, kept: 0, closed: 0, agentFailures: new Map(), failures: [] };
      cells.set(key, acc);
    }
    return acc;
  };
  const noteFailure = (acc: AreaCellAcc, failure: OutsidePrAreaFailure, agent: string | null): void => {
    acc.agentFailures.set(agent, (acc.agentFailures.get(agent) ?? 0) + 1);
    acc.failures.push(failure);
  };

  for (const row of outcomes) {
    const ms = mergedMs(row);
    if (!inWindow(ms)) continue;
    if (row.areas === null || row.areas.length === 0) continue;
    const standing = outsidePrStandingVerdict(row);
    const reverted = standing === 'reverted';
    const failure: OutsidePrAreaFailure = {
      kind: 'reverted', number: row.number,
      title: fieldText(row.title, MAX_TITLE_FIELD_CHARS),
      author: row.author === null ? null : fieldText(row.author, MAX_FIELD_CHARS),
      at: row.mergedAt,
    };
    for (const area of new Set(row.areas)) {
      const acc = cellFor(row.repo, area);
      acc.merges += 1;
      if (reverted) {
        acc.reverted += 1;
        noteFailure(acc, failure, row.agent);
      } else if (standing === 'unknown') acc.unknown += 1;
      else acc.kept += 1;
    }
  }

  for (const row of closures) {
    const ms = closedMs(row);
    if (!inWindow(ms)) continue;
    if (row.areas === null || row.areas.length === 0) continue;
    // A close→reopen→merge lifecycle leaves both rows; the merge is the
    // later truth, so the closure is stale evidence — but only when the
    // ordering is provable (both stamps parsed and merged at/after the
    // close). Anything else keeps the closure.
    const mergedAtMs = mergedAtByKey.get(outsidePrJournalKey(row.repo, row.number));
    if (mergedAtMs !== undefined && Number.isFinite(mergedAtMs) && mergedAtMs >= ms) continue;
    const failure: OutsidePrAreaFailure = {
      kind: 'closed', number: row.number,
      title: fieldText(row.title, MAX_TITLE_FIELD_CHARS),
      author: row.author === null ? null : fieldText(row.author, MAX_FIELD_CHARS),
      at: row.closedAt,
    };
    for (const area of new Set(row.areas)) {
      const acc = cellFor(row.repo, area);
      acc.closed += 1;
      noteFailure(acc, failure, row.agent);
    }
  }

  const out: OutsidePrAreaBacklogCell[] = [];
  for (const acc of cells.values()) {
    const failures = acc.reverted + acc.closed;
    if (failures < OUTSIDE_PR_AREA_RECURRING) continue;
    const times = acc.failures.map((f) => Date.parse(f.at)).filter(Number.isFinite);
    out.push({
      repo: acc.repo,
      area: acc.area,
      submissions: acc.merges + acc.closed,
      reverted: acc.reverted,
      closed: acc.closed,
      failures,
      kept: acc.kept,
      unknown: acc.unknown,
      agents: [...acc.agentFailures.entries()]
        .map(([agent, count]) => ({ agent, failures: count }))
        .sort((a, b) => b.failures - a.failures || (a.agent ?? '').localeCompare(b.agent ?? ''))
        .slice(0, MAX_AGENTS),
      examples: [...acc.failures]
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.number - a.number)
        .slice(0, MAX_EXAMPLES),
      firstFailure: times.length === 0 ? null : new Date(Math.min(...times)).toISOString(),
      lastFailure: times.length === 0 ? null : new Date(Math.max(...times)).toISOString(),
    });
  }
  return out.sort((a, b) => b.failures - a.failures || a.repo.localeCompare(b.repo) || a.area.localeCompare(b.area));
}

const NO_CHANGE = 'If the window has rolled forward, the repo\'s outside-PR path has already changed (review gates, CI bars or merge policy), the failures were correct verdicts on genuinely bad contributions, the area is fleet-internal machinery outside contributors were never expected to change, or the cause is owner-only — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal path and commands are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only journal metrics/outside-pr-outcomes.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR, schemas fleet.outside-pr-outcome.v1 and fleet.outside-pr-closed.v1 in src/core/fleet/outside-pr-outcome-ledger.ts), written by syncOutsidePrOutcomes (src/core/fleet/outside-outcome-sync.ts) on the cloud scheduler\'s hourly improve tick from listOutsidePrOutcomes (src/core/fleet/outside-pr-outcomes.ts) — merged non-fleet PRs per fleet repo joined to the standing revert set (src/core/improve/revert-ledger.ts), plus the sibling closures read. Each row\'s `areas` field is the directory-surface label set the sync\'s bounded per-PR files read derives through pr-areas.ts. `phm fleet outside-outcomes --json` prints the same live read.';

function seenText(cell: OutsidePrAreaBacklogCell): string {
  if (cell.firstFailure === null || cell.lastFailure === null) return '';
  return cell.firstFailure === cell.lastFailure
    ? ` Failed ${cell.firstFailure}.`
    : ` Failed ${cell.firstFailure} through ${cell.lastFailure}.`;
}

function tallyText(cell: OutsidePrAreaBacklogCell): string {
  const parts = [`${cell.submissions} recorded submissions touching the area`];
  if (cell.kept > 0) parts.push(`${cell.kept} merges standing without a revert`);
  if (cell.unknown > 0) parts.push(`${cell.unknown} merges without a verifiable standing verdict (journaled 'unknown', or merged into a non-default branch the default-branch revert ledger cannot check — they never count toward the bar)`);
  return parts.join(', ') + '.';
}

function agentsText(cell: OutsidePrAreaBacklogCell): string {
  if (cell.agents.length === 0) return '';
  const parts = cell.agents.map((a) => `${a.agent ?? 'unattributed'} (${a.failures})`);
  return ` Failed submissions by attributed agent (the journal's recorded attribution — branch/login convention or the body's declared "Agent used:" line; 'unattributed' means nothing recorded matched): ${parts.join(', ')}.`;
}

function examplesText(cell: OutsidePrAreaBacklogCell): string {
  if (cell.examples.length === 0) return '';
  const parts = cell.examples.map((example) => {
    const title = example.title === '' ? '' : ` '${example.title}'`;
    const author = example.author === null ? '' : ` by ${example.author}`;
    const what = example.kind === 'reverted' ? 'merged-then-reverted' : 'closed-unmerged';
    return `#${example.number}${title}${author} (${what} ${example.at})`;
  });
  return ` Example failed submissions (most recent first): ${parts.join('; ')}.`;
}

/** Coverage caveats from the newest scan row; empty when the read saw nothing to qualify. */
function coverageText(scan: OutsidePrScanJournalRow | null): string[] {
  if (scan === null) return ['No scan receipt is journaled inside the read window, so repo coverage cannot be confirmed.'];
  const notes: string[] = [];
  if (scan.sourceState !== 'healthy') notes.push(`the newest scan row reports sourceState '${scan.sourceState}'`);
  if (scan.revertLedger !== 'read') notes.push(`the standing revert ledger read as '${scan.revertLedger}', which marks every verdict 'unknown' — 'unknown' never counts toward the bar, so the true reverted count may be higher`);
  const partial = scan.repos.filter((repo) => repo.state === 'degraded' || repo.hitLimit);
  if (partial.length > 0) {
    const why = partial.map((repo) => {
      const flags = [repo.state === 'degraded' ? 'degraded' : null, repo.hitLimit ? 'gh result limit hit' : null]
        .filter((flag): flag is string => flag !== null).join(', ');
      return `${repo.repo} (${flags})`;
    }).join(', ');
    notes.push(`repo reads were partial: ${why}`);
  }
  return notes.length === 0 ? [] : [`Coverage: ${notes.join('; ')}.`];
}

function outsidePrAreaPrompt(
  cell: OutsidePrAreaBacklogCell,
  windowHours: number,
  partial: boolean,
  scan: OutsidePrScanJournalRow | null,
): string {
  const breakdown = [
    cell.reverted > 0 ? `${cell.reverted} merge${cell.reverted === 1 ? '' : 's'} reverted after landing` : null,
    cell.closed > 0 ? `${cell.closed} PR${cell.closed === 1 ? '' : 's'} closed without merging` : null,
  ].filter((part): part is string => part !== null).join(' and ');
  const lead = partial
    ? `Outside contributors' submissions touching ${cell.area} on ${cell.repo} keep failing to land — at least ${cell.failures} of the recorded ${cell.submissions} submissions inside the ${windowHours}-hour window ended that way (${breakdown}; a truncated journal read or ignored rows can only hide submissions, so the true count may be higher), the self-improvement work this backlog exists for.`
    : `Outside contributors' submissions touching ${cell.area} on ${cell.repo} keep failing to land — ${cell.failures} of the recorded ${cell.submissions} submissions inside the ${windowHours}-hour window ended that way (${breakdown}), the self-improvement work this backlog exists for.`;
  const scope = `The failures themselves are evidence, not the defect — what is in scope is ${cell.repo}'s outside-PR path ON THIS SURFACE: whether review or merge gates treat non-fleet heads differently for changes under ${cell.area}, whether CONTRIBUTING or CI bars outside contributions can realistically pass for this kind of path (fleet-internal machinery contributors were never expected to change reads differently from contributor-facing docs or tests), whether auto-merge or merge-queue policy lets weak outside PRs land and then get reverted by hand, and whether the area's own checks or review requirements should differ for outside heads. Fix the cause in ${cell.repo}. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `An "outside" submission is a pull request whose head is not a fleet 'codex-bridge/*' branch and whose author is not the fleet App — community work the fleet's own ledgers never record. Each journaled row is one such merge joined to the standing revert set or one such closure: 'reverted' means a merge's revert verdict is 'yes', 'closed' means the PR closed without merging (gh records no who-or-why — author-withdrawn, duplicate, superseded and maintainer-closed all read the same, and a closure superseded by a same-key merge never counts). ${tallyText(cell)}${seenText(cell)}${agentsText(cell)}${examplesText(cell)}`,
    '', EVIDENCE, '', scope];
  const coverage = coverageText(scan);
  if (coverage.length > 0) lines.push('', ...coverage);
  if (partial) lines.push('', 'The journal tail was truncated or carried ignored lines, so every count above is a recorded floor, not a total.');
  return lines.join('\n');
}

function outsidePrAreaItem(
  cell: OutsidePrAreaBacklogCell,
  windowHours: number,
  partial: boolean,
  scan: OutsidePrScanJournalRow | null,
): CloudBacklogItem {
  const title = `Outside PRs touching ${cell.area} on ${cell.repo} keep failing to land`;
  const id = `outside-pr-area-${createHash('sha256').update(`outside-pr-area:${cell.repo}:${cell.area}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: outsidePrAreaPrompt(cell, windowHours, partial, scan),
    area: 'outside-prs',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(cell.repo) ? { repo: cell.repo } : {}),
  };
}

export interface OutsidePrAreaBacklogOptions {
  /** Runs dir holding metrics/outside-pr-outcomes.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Journal path override; default <runsDir>/metrics/outside-pr-outcomes.jsonl. */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default OUTSIDE_PR_AREA_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default OUTSIDE_PR_AREA_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for (repo, area) cells whose outside submissions keep
 * failing to land. Total: a missing journal, an unreadable journal, or
 * any read or fold failure yields no items rather than throwing into
 * discovery. Unlike the sibling machinery feeds there is no fleet-repo
 * gate — each cell self-targets the repository its outside PRs landed
 * on.
 */
export async function outsidePrAreaBacklogItems(opts: OutsidePrAreaBacklogOptions = {}): Promise<CloudBacklogItem[]> {
  try {
    const home = opts.homeDir ?? homedir();
    // Same precedence the sync applies: explicit dir, then a non-empty
    // ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? outsidePrOutcomeJournalPath(runsDir);
    const windowHours = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours
      : OUTSIDE_PR_AREA_WINDOW_HOURS;
    const nowMs = (opts.now ?? new Date()).getTime();
    const tail = await readLedgerTail(journalPath, OUTSIDE_PR_AREA_JOURNAL_MAX_BYTES);
    if (tail.state !== 'read' && tail.state !== 'missing') return [];
    const parsed: OutsidePrJournalParse = tail.state === 'read'
      ? parseOutsidePrOutcomeJournal(tail.text, nowMs)
      : { verdicts: new Map(), outcomes: [], closures: [], scan: null, scans: [], ignored: 0 };
    const cells = foldOutsidePrAreaCells(parsed.outcomes, parsed.closures, { nowMs, windowHours });
    // A truncated tail or ignored journal lines can only hide submissions —
    // the counts are recorded floors, so prompts say "at least".
    const partial = tail.state === 'read' && (tail.truncated || parsed.ignored > 0);
    const limit = Math.max(1, Math.min(opts.limit ?? OUTSIDE_PR_AREA_MAX_ITEMS, OUTSIDE_PR_AREA_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => outsidePrAreaItem(cell, windowHours, partial, parsed.scan));
  } catch {
    return [];
  }
}
