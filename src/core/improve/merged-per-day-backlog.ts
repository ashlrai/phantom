/**
 * Merge-day measurement journal → self-improvement backlog items.
 *
 * `node scripts/merge-queue-loop.mjs metrics --repo OWNER/NAME=CLONE`
 * counts merged pull requests per UTC day from each clone's first-parent
 * history (src/core/drive/merged-per-day.ts — no network, no provider
 * counts) and appends one fleet.merged-per-day.v1 row per repo to
 * <runs>/metrics/merged-per-day.jsonl, where <runs> is $ASHLR_RUNS_DIR or
 * ~/.ashlr-runs. A row is `verified` only when the ref tip closes the
 * measured day, first-parent committer dates never increase going back
 * and no PR number repeats; anything else still yields a row with
 * `verified: false` and the failed checks named, so an unverified number
 * is never mistaken for a measured one. The row also carries `direct` —
 * first-parent commits in the day whose subject names no PR, the
 * default-branch landings that bypassed the pull-request path entirely.
 *
 * Until now the journal had NO reader anywhere in src/: the only
 * references were the writer script, the measurement module and its
 * test — pr-leverage.ts imports dayBounds as a date helper but never
 * opens the file, and observe/pulls.ts computes its own mergedPerDay
 * from PR data, a different measure. So two kinds of recorded evidence
 * never became work:
 *
 *  - Direct (non-PR) landings on a default branch. On a repo whose
 *    sanctioned flow is pull-request merges — squash `(#N)` subjects or
 *    `Merge pull request #N` merge commits — every first-parent commit
 *    naming no PR is a landing that skipped review and the required
 *    checks a PR would have faced. Recurring across days it is a
 *    process-integrity signal: pushes bypassing the queue, a broken
 *    merge path falling back to direct pushes, or automation writing
 *    straight to the default branch.
 *  - Measurements that keep failing verification. A `verified: false`
 *    row names why — `day-incomplete` (the ref tip does not close the
 *    day), `dates-not-monotonic`, `duplicate-pr`, `history-short` (a
 *    shallow clone that stops inside the day). Recurring unverified
 *    rows mean the fleet's own merge telemetry has a hole nobody was
 *    watching: the daily merge count for that repo is unmeasurable, so
 *    every downstream read of it is unknown.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at MERGED_PER_DAY_JOURNAL_MAX_BYTES;
 *    nothing is written and no network is touched. A missing journal is
 *    the writer's normal never-run/unused state and yields no items; an
 *    unreadable or non-file path yields no items either — this feed
 *    never guesses a tally.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a complete fleet.merged-per-day.v1 row — schema literal,
 *    v1, a real YYYY-MM-DD day, nonnegative safe-integer merged/direct
 *    counts, the verified flag, the bounded unverifiedBecause list, the
 *    git-first-parent source tag and parseable timestamps. Malformed
 *    lines are counted as invalid rows and skipped, never folded.
 *  - Newest-per-day wins. metricsAppend never rewrites a verified
 *    (repo, day) pair but may append further unverified rows for it, so
 *    the fold keeps the LAST verified row per pair when one exists and
 *    otherwise the last row — the same supersede rule the writer
 *    documents ("readers take the last verified row per pair").
 *  - Windowed on the measured day. Only rows whose UTC day starts
 *    inside the 30-day window (plus the sibling skew tolerance on
 *    measuredAt) fold; the window keys on `day`, the evidence's own
 *    timestamp, so a row measured late still describes its day.
 *  - Recurring means across days. A repo cell emits a direct-landing
 *    item only when verified rows with direct > 0 span at least
 *    MERGED_PER_DAY_DIRECT_MIN_DAYS distinct days, and an
 *    unverified-measurement item only when unverified rows span at
 *    least MERGED_PER_DAY_UNVERIFIED_MIN_DAYS distinct days — one
 *    anomalous day never queues a session.
 *  - Unverified counts are context, never evidence of merges. An
 *    unverified row's `merged`/`direct` numbers are quoted only as
 *    recorded-with-caveat inside the unverified item; they never feed
 *    the direct-landing bar, which counts verified rows only.
 *  - Self-targeting. Each cell carries the repository its rows measured
 *    (owner/name as the writer recorded it); the item targets that
 *    repo when it matches the cloud repo pattern — the fix lives where
 *    the landings or the measurement hole are.
 *  - Dedup is downstream. The item id embeds a hash of the repo and
 *    signal kind — never the tallies or days — so a refresh re-derives
 *    the same id and appendUserBacklogItems adds only what is new; a
 *    repo whose rows recover simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, day bounds are stated, a truncated tail read is
 *    named a lower bound, invalid lines are counted, and the brief names
 *    the journal, the writer command and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { dayBounds } from '../drive/merged-per-day.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Repo cells one call may emit; bounded by the repos the metrics command covers. */
export const MERGED_PER_DAY_BACKLOG_MAX_ITEMS = 8;
const MERGED_PER_DAY_ITEM_HARD_MAX = 25;
/** Bounded tail read of the metrics journal; ~8 MiB matches the sibling fleet-evidence bound. */
export const MERGED_PER_DAY_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/** Evidence window: thirty days — the journal's rows are sparse (one per repo per metrics run), so the sibling feeds' 7-day window would almost never reach the bars. */
export const MERGED_PER_DAY_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Future-skew allowance on measuredAt stamps, the sibling feeds' one-minute tolerance for clock drift. */
export const MERGED_PER_DAY_FUTURE_SKEW_MS = 60_000;
/** Distinct verified days with direct > 0 a repo cell needs before non-PR landings count as recurring. */
export const MERGED_PER_DAY_DIRECT_MIN_DAYS = 2;
/** Distinct days carrying an unverified row a repo cell needs before the measurement hole counts as recurring. */
export const MERGED_PER_DAY_UNVERIFIED_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Ledger-recorded reason strings are bounded by the writer but re-capped before quoting. */
const MAX_REASON_CHARS = 80;
const MAX_REASONS_QUOTED = 4;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const nonnegativeInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isoTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/**
 * The journal row contract — one complete fleet.merged-per-day.v1 line as
 * measureMergedPerDay + metricsAppend write it. Fields the fold never
 * reads (ref, tipSha, tipCommittedAt, prRange) are still required: a row
 * missing them is off-contract and counts invalid rather than folding as
 * partial evidence.
 */
export interface MergedPerDayJournalRow {
  repo: string;
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  merged: number;
  direct: number;
  verified: boolean;
  unverifiedBecause: string[];
  measuredAt: string;
}

function validJournalRow(raw: Record<string, unknown>): MergedPerDayJournalRow | null {
  if (raw['v'] !== 1 || raw['schema'] !== 'fleet.merged-per-day.v1') return null;
  if (!object(raw) || typeof raw['repo'] !== 'string' || !REPO_RE.test(raw['repo'])) return null;
  if (typeof raw['day'] !== 'string' || !DAY_RE.test(raw['day'])) return null;
  try { dayBounds(raw['day']); } catch { return null; }
  if (!nonnegativeInt(raw['merged']) || !nonnegativeInt(raw['direct'])) return null;
  if (typeof raw['verified'] !== 'boolean') return null;
  if (!Array.isArray(raw['unverifiedBecause']) || raw['unverifiedBecause'].length > 8
    || !raw['unverifiedBecause'].every((r) => typeof r === 'string' && r.length <= 100)) return null;
  if (raw['source'] !== 'git-first-parent') return null;
  if (typeof raw['ref'] !== 'string' || raw['ref'].length > 200) return null;
  if (typeof raw['tipSha'] !== 'string' || raw['tipSha'].length > 64) return null;
  if (!isoTime(raw['tipCommittedAt']) || !isoTime(raw['measuredAt'])) return null;
  const pr = raw['prRange'];
  if (pr !== null && (!Array.isArray(pr) || pr.length !== 2 || !pr.every((n) => Number.isSafeInteger(n) && (n as number) > 0))) return null;
  return {
    repo: raw['repo'],
    day: raw['day'],
    merged: raw['merged'],
    direct: raw['direct'],
    verified: raw['verified'],
    unverifiedBecause: [...raw['unverifiedBecause']] as string[],
    measuredAt: raw['measuredAt'],
  };
}

export interface MergedPerDayParse {
  /** Contract-valid rows in journal order (newest-per-day resolution happens in the fold). */
  rows: MergedPerDayJournalRow[];
  /** Journal lines skipped: unparseable JSON or off-contract rows. */
  invalidRows: number;
}

/**
 * Pure: parse one journal text into contract-valid rows. A line counts
 * once — as a row or as invalid — never both.
 */
export function parseMergedPerDayText(contents: string): MergedPerDayParse {
  const rows: MergedPerDayJournalRow[] = [];
  let invalidRows = 0;
  for (const line of contents.split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { invalidRows += 1; continue; }
    if (!object(raw)) { invalidRows += 1; continue; }
    const row = validJournalRow(raw);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — newest row per (repo, day), then per-repo signal cells in-window
// ---------------------------------------------------------------------------

export interface MergedPerDayCell {
  /** The repository the rows measured (owner/name as the writer recorded it). */
  repo: string;
  /** Distinct verified days inside the window. */
  verifiedDays: number;
  /** Sum of `merged` over the verified days — context only, never a bar. */
  mergedTotal: number;
  /** Verified days whose row recorded direct > 0. */
  directDays: number;
  /** Sum of `direct` over the verified days. */
  directCommits: number;
  /** Newest verified day with direct > 0, ISO day; null when none. */
  lastDirectDay: string | null;
  /** First verified day with direct > 0, ISO day; null when none. */
  firstDirectDay: string | null;
  /** Distinct days inside the window whose newest row is unverified. */
  unverifiedDays: number;
  /** Tally of unverifiedBecause reasons across those days' newest rows. */
  unverifiedReasons: Record<string, number>;
  /** ISO bounds of every in-window day's newest row; null when the repo has none. */
  firstDay: string | null;
  lastDay: string | null;
}

/**
 * Pure: fold contract-valid rows into per-repo cells. Newest-per-day
 * resolution follows the writer's documented rule — the last verified
 * row per (repo, day) wins when one exists, else the last row — then
 * only days starting inside the window (measuredAt not future-dated
 * beyond skew) count. Verified rows feed the direct-landing tallies;
 * unverified rows feed only the measurement-hole tallies and their own
 * recorded merged/direct numbers are never folded.
 */
export function foldMergedPerDayRows(
  rows: readonly MergedPerDayJournalRow[],
  opts: { nowMs: number; windowDays?: number },
): MergedPerDayCell[] {
  const windowDays = opts.windowDays ?? MERGED_PER_DAY_WINDOW_DAYS;
  const windowStart = opts.nowMs - windowDays * DAY_MS;
  const untilMs = opts.nowMs + MERGED_PER_DAY_FUTURE_SKEW_MS;

  // Newest row per (repo, day): verified terminal rows win over later
  // unverified ones for the same pair; otherwise last-in-journal wins.
  const byRepoDay = new Map<string, MergedPerDayJournalRow>();
  for (const row of rows) {
    const key = `${row.repo}${row.day}`;
    const prev = byRepoDay.get(key);
    if (prev === undefined) {
      byRepoDay.set(key, row);
      continue;
    }
    // A verified row is terminal for its pair (metricsAppend never
    // rewrites it); among unverified rows — or before any verified one —
    // the later journal line supersedes.
    if (prev.verified && row.verified) byRepoDay.set(key, row);
    else if (!prev.verified) byRepoDay.set(key, row);
  }

  const byRepo = new Map<string, MergedPerDayCell>();
  for (const row of byRepoDay.values()) {
    const { start } = dayBounds(row.day);
    const measuredMs = Date.parse(row.measuredAt);
    if (start < windowStart || start > untilMs || !Number.isFinite(measuredMs) || measuredMs > untilMs) continue;
    const cell = byRepo.get(row.repo) ?? {
      repo: row.repo, verifiedDays: 0, mergedTotal: 0,
      directDays: 0, directCommits: 0, lastDirectDay: null, firstDirectDay: null,
      unverifiedDays: 0, unverifiedReasons: {}, firstDay: null, lastDay: null,
    };
    if (cell.firstDay === null || row.day < cell.firstDay) cell.firstDay = row.day;
    if (cell.lastDay === null || row.day > cell.lastDay) cell.lastDay = row.day;
    if (row.verified) {
      cell.verifiedDays += 1;
      cell.mergedTotal += row.merged;
      if (row.direct > 0) {
        cell.directDays += 1;
        cell.directCommits += row.direct;
        if (cell.firstDirectDay === null || row.day < cell.firstDirectDay) cell.firstDirectDay = row.day;
        if (cell.lastDirectDay === null || row.day > cell.lastDirectDay) cell.lastDirectDay = row.day;
      }
    } else {
      cell.unverifiedDays += 1;
      for (const reason of row.unverifiedBecause) {
        cell.unverifiedReasons[reason] = (cell.unverifiedReasons[reason] ?? 0) + 1;
      }
    }
    byRepo.set(row.repo, cell);
  }

  const cells = [...byRepo.values()].filter(
    (cell) => cell.directDays >= MERGED_PER_DAY_DIRECT_MIN_DAYS || cell.unverifiedDays >= MERGED_PER_DAY_UNVERIFIED_MIN_DAYS,
  );
  return cells.sort((a, b) =>
    (b.directCommits + b.unverifiedDays) - (a.directCommits + a.unverifiedDays) || a.repo.localeCompare(b.repo));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the repo\'s sanctioned workflow already routes these landings through pull requests (the recorded direct commits were one-off owner hotfixes the repo allows), the unverified days trace to a since-fixed shallow clone or a since-repaired history anomaly, or the cause is owner-side state this repo does not own — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal path and commands are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the append-only journal metrics/merged-per-day.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), one fleet.merged-per-day.v1 row per repo per `node scripts/merge-queue-loop.mjs metrics --repo OWNER/NAME=CLONE` run, written by measureMergedPerDay + metricsAppend (src/core/drive/merged-per-day.ts) from each clone\'s first-parent history — no network, no provider counts. A row is verified only when the ref tip closes the day, first-parent committer dates never increase going back and no PR number repeats; anything else is journaled with verified:false and the failed checks named, so an unverified number is never mistaken for a measured one. `direct` counts first-parent commits in the day whose subject names no PR — landings that bypassed the pull-request path.';

const REPRO = 'Reproduce the fold by reading the journal directly, keeping the last verified row per (repo, day) — or the last row when none verified — inside the window, and tallying verified rows with direct > 0 per repo and days whose newest row is unverified with their unverifiedBecause reasons.';

/** Ledger-recorded reason strings are unbounded in principle; scrub, flatten and cap before quoting. */
function reasonText(reason: string): string {
  return scrubSecrets(reason).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_REASON_CHARS);
}

function directPrompt(cell: MergedPerDayCell, windowDays: number, partial: boolean): string {
  const lead = `Verified merge-day measurements keep recording non-PR commits landing directly on ${cell.repo}'s default branch — ${cell.directCommits} first-parent commit(s) naming no pull request across ${cell.directDays} distinct verified days inside the ${windowDays}-day window, the self-improvement work this backlog exists for.`;
  const scope = `The direct commits themselves are evidence, not the defect — what is in scope is why work is landing on ${cell.repo}'s default branch outside the pull-request path: pushes bypassing the merge queue or required checks, automation writing straight to the default branch, or a merge path that silently fell back to direct pushes. Check whether the repo's sanctioned workflow allows any direct landing; if it does not, find what produced these commits (git log --first-parent --format='%h %an %s' on the recorded days) and fix the cause in ${cell.repo}. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Only verified rows count — a row is verified only when the ref tip closes the measured day, first-parent committer dates never increase going back and no PR number repeats, so these are measured landings, not guessed ones.${cell.mergedTotal > 0 ? ` The same verified days recorded ${cell.mergedTotal} PR merge(s) through the normal path.` : ''} Direct landings recorded on days: ${cell.firstDirectDay === cell.lastDirectDay ? cell.firstDirectDay : `${cell.firstDirectDay} through ${cell.lastDirectDay}`}.${partial ? ' (The journal tail was truncated or carried invalid lines, so every count above is a recorded floor, not a total.)' : ''}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function unverifiedPrompt(cell: MergedPerDayCell, windowDays: number, partial: boolean): string {
  const reasons = Object.entries(cell.unverifiedReasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_REASONS_QUOTED)
    .map(([reason, count]) => `${reasonText(reason)} (${count})`)
    .join(', ');
  const lead = `Merge-day measurement keeps failing verification on ${cell.repo} — ${cell.unverifiedDays} distinct day(s) inside the ${windowDays}-day window journaled verified:false rows, so that repo's daily merge count is unmeasurable and every read of it is unknown, the self-improvement work this backlog exists for.`;
  const scope = `The failed checks are evidence, not the defect — what is in scope is restoring a verifiable measurement: a shallow clone that stops inside the day needs deepening, non-monotonic first-parent dates or a repeated PR number need the history anomaly explained (a force-push or rewritten default branch would be a far bigger problem — check the repo's ruleset and recent history before assuming benign). Fix the measurement or the underlying anomaly in ${cell.repo}. Run the affected suite. ` + NO_CHANGE;
  const lines = [lead, '',
    `Each unverified row names its failed checks; the most common inside the window: ${reasons || 'unrecorded'}.${cell.verifiedDays > 0 ? ` ${cell.verifiedDays} verified day(s) did measure cleanly inside the same window.` : ' No verified day measured cleanly inside the window.'}${partial ? ' (The journal tail was truncated or carried invalid lines, so every count above is a recorded floor, not a total.)' : ''}`,
    '', EVIDENCE, '', REPRO, '', scope];
  return lines.join('\n');
}

function directItem(cell: MergedPerDayCell, windowDays: number, partial: boolean): CloudBacklogItem {
  const title = `Non-PR commits keep landing on ${cell.repo}'s default branch`;
  const id = `merged-per-day-direct-${sha(`merged-per-day:${cell.repo}:direct`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: directPrompt(cell, windowDays, partial),
    area: 'default-branch-landings',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(cell.repo) ? { repo: cell.repo } : {}),
  };
}

function unverifiedItem(cell: MergedPerDayCell, windowDays: number, partial: boolean): CloudBacklogItem {
  const title = `Merge-day measurement keeps failing verification on ${cell.repo}`;
  const id = `merged-per-day-unverified-${sha(`merged-per-day:${cell.repo}:unverified`)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: unverifiedPrompt(cell, windowDays, partial),
    area: 'merge-metrics',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(cell.repo) ? { repo: cell.repo } : {}),
  };
}

export interface MergedPerDayBacklogOptions {
  /** Runs dir holding metrics/merged-per-day.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Journal path override (default: <runsDir>/metrics/merged-per-day.jsonl). */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in days (default MERGED_PER_DAY_WINDOW_DAYS). */
  windowDays?: number;
  /** Most items one call emits (default MERGED_PER_DAY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for repos whose verified merge-day rows record recurring
 * non-PR default-branch landings or whose measurements keep failing
 * verification. Total: a missing journal, an unreadable journal, or any
 * read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function mergedPerDayBacklogItems(opts: MergedPerDayBacklogOptions = {}): Promise<CloudBacklogItem[]> {
  try {
    const home = opts.homeDir ?? homedir();
    // Same precedence the writer applies: explicit dir, then a non-empty
    // ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, 'metrics', 'merged-per-day.jsonl');
    const windowDays = opts.windowDays !== undefined && Number.isFinite(opts.windowDays) && opts.windowDays > 0
      ? opts.windowDays
      : MERGED_PER_DAY_WINDOW_DAYS;
    const nowMs = (opts.now ?? new Date()).getTime();
    const tail = await readLedgerTail(journalPath, MERGED_PER_DAY_JOURNAL_MAX_BYTES);
    if (tail.state !== 'read' && tail.state !== 'missing') return [];
    const parsed: MergedPerDayParse = tail.state === 'read'
      ? parseMergedPerDayText(tail.text)
      : { rows: [], invalidRows: 0 };
    const cells = foldMergedPerDayRows(parsed.rows, { nowMs, windowDays });
    // A truncated tail or invalid journal lines can only hide days — the
    // counts are recorded floors, so prompts say so.
    const partial = tail.state === 'read' && (tail.truncated || parsed.invalidRows > 0);
    const limit = Math.max(1, Math.min(opts.limit ?? MERGED_PER_DAY_BACKLOG_MAX_ITEMS, MERGED_PER_DAY_ITEM_HARD_MAX));
    const items: CloudBacklogItem[] = [];
    for (const cell of cells) {
      if (cell.directDays >= MERGED_PER_DAY_DIRECT_MIN_DAYS) items.push(directItem(cell, windowDays, partial));
      if (cell.unverifiedDays >= MERGED_PER_DAY_UNVERIFIED_MIN_DAYS) items.push(unverifiedItem(cell, windowDays, partial));
      if (items.length >= limit) break;
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
