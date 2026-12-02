/**
 * Launch wrapper defer/skip verdicts → self-improvement backlog items.
 *
 * Once per dead .dispatched marker, dispatchd's per-job launch outcome
 * scan (contrib/mac/dispatchd.py, the block headed "per-job launch
 * outcome") reads the job's <job>.launch capture — the stdout of the
 * pinned launch wrapper (host-integration/launch.sh installed as
 * bin/launch.sh, or batch-launch.sh for bundles, or local_job.py's
 * wall-capped wrap of launch.sh for the local lanes) — and emits one
 * ev() line to the runs-ROOT <runs>/dispatch-events.log for the two
 * non-failure verdicts:
 *
 *   YYYY-MM-DD HH:MM:SS LAUNCH_DEFERRED <job> <token> (requeued)
 *   YYYY-MM-DD HH:MM:SS LAUNCH_SKIPPED <job> <reason> (not a failure, not requeued; see <job>.launch)
 *
 * LAUNCH_DEFERRED fires when the capture carries a ^PAUSED or ^HELD
 * line: memguard's $R/PAUSE host-pressure file, the per-pool $R/HOLD
 * security hold, DEVIN_STOP, the claude-broker/anthropic.key/localbuild
 * gates, or batch-launch's repo-lock/fetch/no-worktree holds. The line
 * is requeued and retried next tick; <token> is whatever preceded the
 * first colon in the capture — usually the gate keyword itself
 * ('PAUSED', 'HELD'), recorded verbatim.
 *
 * LAUNCH_SKIPPED fires on ^SKIPPED: BRANCH_IN_WORKTREE — launch.sh's
 * prep_branch found codex-bridge/<job> already checked out, so it
 * printed the skip verdict and exited 5 "not relaunching". The attempt
 * is NOT requeued: the ready line was consumed at claim, the
 * launch_terminal metric records only the generic 'launcher-exited'
 * reason, and the job's only detailed record is this journal line.
 *
 * Neither verdict reaches launch_failed(), so no {"event":"launch_failed"}
 * row lands in metrics/jobs.jsonl — launch-retry-backlog's ledger fold
 * never sees them, and the classified failure verdicts
 * (LAUNCH_RETRY / LAUNCH_GAVE_UP / LAUNCH_INTERRUPTED plus their
 * ledger rows) are that feed's evidence, not this one's. What readers
 * the lines DO have today are all blended or lane-attributed surfaces:
 * the friction fold counts LAUNCH_DEFERRED (and requeue-shaped lines)
 * into one 'requeues' tally inside a single blended score while
 * explicitly excluding LAUNCH_SKIPPED on its 'not requeue' guard;
 * incident-gate maps LAUNCH_DEFERRED to an 'event-launch-deferred'
 * lane-error signal only when the job's claim row attributes a lane;
 * lane-held tallies LAUNCH_DEFERRED 'HELD' tokens per lane for
 * `phm fleet held`; and the worktree/launch point-in-time readers
 * (runs-dir-state, lane-console) parse each job's .launch file on
 * demand. Until now nothing folded the verdicts into recurring cells,
 * so which gate keeps deferring launches (a stuck PAUSE/HELD file, a
 * down broker, a missing key — different owner actions) and which
 * ready supply keeps arriving for branches already occupying
 * worktrees never became work.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends
 *    to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling
 *    dispatch-events.log folds apply), the LAUNCH_DEFERRED or
 *    LAUNCH_SKIPPED prefix, a job id in the writer's JID shape, and a
 *    body inside the family's pinned grammar — '<token> (requeued)'
 *    for defers, '<reason> (not a failure, not requeued; see
 *    <job>.launch)' for skips. RQ-BATCH-* ids are bundle launches:
 *    their defer/skip verdicts already reach batch-lifecycle-backlog
 *    through the BATCH_RELEASED reason cells, so they count as
 *    context rows here, never cells. A timestamped family row whose
 *    body fails the grammar lands in the family's 'unrecognized'
 *    cell so writer drift stays visible; rows whose job id fails the
 *    JID shape count malformed, never guessed.
 *  - Recurring means recorded across distinct jobs and days: a cell
 *    emits only at LAUNCH_VERDICT_MIN_JOBS distinct job ids across
 *    LAUNCH_VERDICT_MIN_DAYS distinct UTC days inside the window.
 *    Defers requeue and retry every tick while their gate holds, so
 *    distinct jobs — never raw line counts — are the recurrence
 *    measure: one held job can emit the same token every tick.
 *  - The defer token and skip reason are recorded text, normalized
 *    (whitespace collapsed, bounded) and prompt-capped; tokens outside
 *    the safe recorded-token shape fold into 'unrecognized' with
 *    scrubbed samples rather than reaching a prompt raw.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatcher and carries no repository column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the
 *    same last-segment rule the sibling fleet-evidence sources
 *    apply. Dedup is downstream: the item id hashes the cell identity
 *    (family and detail — never counts or timestamps), so a refresh
 *    re-derives the same id while the pattern persists and a quiet
 *    window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by token/reason diversity. */
export const LAUNCH_VERDICT_MAX_ITEMS = 8;
const LAUNCH_VERDICT_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const LAUNCH_VERDICT_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (ready-lock, flash-refused, remap, fleet-gap,
 * worktree-retire, reap-timeout, route-journal) read this log at.
 */
export const LAUNCH_VERDICT_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a cell needs inside the window… */
export const LAUNCH_VERDICT_MIN_JOBS = 3;
/** …spread across at least this many distinct UTC days. */
export const LAUNCH_VERDICT_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const LAUNCH_VERDICT_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: launch-verdict evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's job-id shape (dispatchd.py JID), bounded for the fold. */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Bundle launches carry the BATCH_PREFIX id; their verdicts are batch-lifecycle's BATCH_RELEASED evidence. */
const BUNDLE_PREFIX = 'RQ-BATCH-';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Recorded defer tokens / skip reasons are bounded before they key a cell or reach a prompt. */
const MAX_DETAIL_CHARS = 80;
/**
 * The safe recorded-token shape: printable ASCII words with the
 * punctuation the launch gates plausibly emit, no colon (the writer
 * slices at the first one), bounded length. Anything else is writer
 * drift and folds into the family's unrecognized cell.
 */
const SAFE_DETAIL = /^[A-Za-z0-9][A-Za-z0-9 ._()/+=@-]{0,79}$/;
/** Skip reasons are the writer's uppercase token shape (BRANCH_IN_WORKTREE today). */
const SKIP_REASON = /^[A-Z][A-Z0-9_-]{0,63}$/;
/** The skip parenthetical's fixed tail, with the job id interpolated per row. */
const skipTail = (job: string): string => ` (not a failure, not requeued; see ${job}.launch)`;

export interface LaunchVerdictItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default LAUNCH_VERDICT_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default LAUNCH_VERDICT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One recurring launch-verdict cell: a defer token's or skip reason's distinct jobs. */
export interface LaunchVerdictCell {
  /** 'defer:<detail>' or 'skip:<detail>'; 'unrecognized' marks the drift bucket. */
  cellKey: string;
  /** Which verdict family the cell belongs to. */
  family: 'defer' | 'skip';
  /** The normalized recorded token (defer) or reason (skip); 'unrecognized' for drift rows. */
  detail: string;
  /** False only for the family's unrecognized drift bucket. */
  recognized: boolean;
  /** Distinct job ids inside the window — the recurring count. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** Up to a few recorded bodies on unrecognized cells, scrubbed and capped. */
  suffixSamples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface LaunchVerdictFold {
  cells: LaunchVerdictCell[];
  /** Timestamped family rows whose body failed the event/job contract. */
  malformedLines: number;
  /** RQ-BATCH-* verdict rows excluded — bundle launches whose member evidence batch-lifecycle folds. */
  bundleRows: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * reap-timeout-backlog.ts and the other dispatch-events.log folds
 * apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)
    || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(`${date}T${clock}Z`);
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
const DEFERRED_PREFIX = 'LAUNCH_DEFERRED ';
const SKIPPED_PREFIX = 'LAUNCH_SKIPPED ';
const REQUEUED_SUFFIX = ' (requeued)';

interface ParsedRow {
  ms: number;
  job: string;
  family: 'defer' | 'skip';
  /** Normalized recorded detail, or null when the body drifted. */
  detail: string | null;
  /** The raw post-job body, for unrecognized-cell samples. */
  body: string;
}

/**
 * Normalize a recorded defer token: the writer sliced .launch at the
 * first colon and stripped the ends, so the token is single-line
 * recorded text. Whitespace collapses to single spaces; the safe
 * recorded-token shape decides whether it may key a cell and reach a
 * prompt — anything else is writer drift kept in the unrecognized
 * bucket with scrubbed samples.
 */
function deferDetail(body: string): string | null {
  const token = scrubSecrets(body.replace(/\s+/g, ' ').trim());
  if (token === '' || token.length > MAX_DETAIL_CHARS || token.includes(':')) return null;
  return SAFE_DETAIL.test(token) ? token : null;
}

/**
 * Parse one journal line's post-timestamp remainder into a launch
 * verdict row. Returns null when the line is not a LAUNCH_DEFERRED or
 * LAUNCH_SKIPPED event at all, 'malformed' when it carries a family
 * prefix but fails the job contract, and a ParsedRow otherwise —
 * including detail=null for bodies outside the family's grammar.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const deferred = rest.startsWith(DEFERRED_PREFIX);
  const skipped = !deferred && rest.startsWith(SKIPPED_PREFIX);
  if (!deferred && !skipped) {
    // A bare family prefix (no job, no body) is writer drift, not a
    // different event kind — the sibling folds count the same shape.
    if (rest === 'LAUNCH_DEFERRED' || rest === 'LAUNCH_SKIPPED') return 'malformed';
    return null;
  }
  const body = rest.slice((deferred ? DEFERRED_PREFIX : SKIPPED_PREFIX).length);
  const sp = body.indexOf(' ');
  const job = sp === -1 ? body : body.slice(0, sp);
  const tail = sp === -1 ? '' : body.slice(sp + 1);
  if (!JOB_ID.test(job)) return 'malformed';
  if (deferred) {
    // '<token> (requeued)' — the token is everything before the fixed
    // requeue suffix; a missing suffix or empty token is drift, kept
    // visible through the unrecognized cell rather than guessed.
    const detail = tail.endsWith(REQUEUED_SUFFIX)
      ? deferDetail(tail.slice(0, -REQUEUED_SUFFIX.length))
      : null;
    return { ms, job, family: 'defer', detail, body: tail };
  }
  // '<reason> (not a failure, not requeued; see <job>.launch)' — the
  // reason is the writer's uppercase token and the parenthetical is
  // fixed with the same job id interpolated.
  const suffix = skipTail(job);
  if (tail.endsWith(suffix)) {
    const reason = tail.slice(0, -suffix.length);
    if (SKIP_REASON.test(reason)) {
      return { ms, job, family: 'skip', detail: reason, body: tail };
    }
  }
  return { ms, job, family: 'skip', detail: null, body: tail };
}

/**
 * Pure: fold one journal tail into per-detail defer and skip cells.
 * Only family rows inside [nowMs - windowHours, nowMs] count; other
 * event kinds, out-of-window rows, bundle verdicts (RQ-BATCH-* ids —
 * batch-lifecycle's BATCH_RELEASED evidence owns those) and malformed
 * bodies are handled per the honesty rules.
 */
export function foldLaunchVerdictEvents(text: string, nowMs: number, windowHours: number): LaunchVerdictFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  const fold: LaunchVerdictFold = { cells: [], malformedLines: 0, bundleRows: 0 };
  interface Acc {
    jobs: Set<string>;
    days: Set<string>;
    rows: number;
    examples: string[];
    suffixSamples: string[];
    firstMs: number | null;
    lastMs: number | null;
  }
  const newAcc = (): Acc => ({ jobs: new Set(), days: new Set(), rows: 0, examples: [], suffixSamples: [], firstMs: null, lastMs: null });
  const cells = new Map<string, { family: 'defer' | 'skip'; detail: string; recognized: boolean; acc: Acc }>();

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const rest = m[3]!;
    // The writer's event kinds all open with an uppercase token; a
    // timestamped row that does not is corrupt journal content, the same
    // malformed accounting the sibling dispatch-events.log folds apply.
    if (!/^[A-Z]/.test(rest)) { fold.malformedLines += 1; continue; }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) continue;
    if (parsed.job.startsWith(BUNDLE_PREFIX)) { fold.bundleRows += 1; continue; }

    const detail = parsed.detail ?? 'unrecognized';
    const recognized = parsed.detail !== null;
    const cellKey = `${parsed.family}:${detail}`;
    let entry = cells.get(cellKey);
    if (entry === undefined) {
      entry = { family: parsed.family, detail, recognized, acc: newAcc() };
      cells.set(cellKey, entry);
    }
    const acc = entry.acc;
    acc.rows += 1;
    acc.jobs.add(parsed.job);
    acc.days.add(dayOfMs(ms));
    if (!recognized
        && acc.suffixSamples.length < 3 && !acc.suffixSamples.includes(parsed.body)) {
      const sample = parsed.body === '' ? '(none)' : parsed.body.slice(0, 120);
      acc.suffixSamples.push(scrubSecrets(sample).replace(/\s+/g, ' ').trim());
    }
    if (SAFE_JOB_ID.test(parsed.job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(parsed.job)) {
      acc.examples.push(parsed.job);
    }
    acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
    acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
  }

  const toCell = (cellKey: string, entry: { family: 'defer' | 'skip'; detail: string; recognized: boolean; acc: Acc }): LaunchVerdictCell => ({
    cellKey,
    family: entry.family,
    detail: entry.detail,
    recognized: entry.recognized,
    jobs: entry.acc.jobs.size,
    days: entry.acc.days.size,
    rows: entry.acc.rows,
    examples: entry.acc.examples,
    suffixSamples: entry.acc.suffixSamples,
    firstSeen: entry.acc.firstMs === null ? null : new Date(entry.acc.firstMs).toISOString(),
    lastSeen: entry.acc.lastMs === null ? null : new Date(entry.acc.lastMs).toISOString(),
  });

  fold.cells = [...cells.entries()]
    .map(([cellKey, entry]) => toCell(cellKey, entry))
    .sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded verdict evidence reaches the recurring
 * bars — enough distinct jobs across enough distinct UTC days. Sorted
 * by distinct-job count descending — the hardest patterns first — then
 * row count, then cell key.
 */
export function launchVerdictCells(fold: LaunchVerdictFold): LaunchVerdictCell[] {
  return fold.cells
    .filter((cell) => cell.jobs >= LAUNCH_VERDICT_MIN_JOBS && cell.days >= LAUNCH_VERDICT_MIN_DAYS)
    .sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick, a different stream from queue/dispatch-events.log (planner events). The per-job launch outcome scan reads each dead .dispatched marker\'s <job>.launch capture — the pinned launch wrapper\'s stdout (host-integration/launch.sh installed as bin/launch.sh; batch-launch.sh for bundles; local_job.py\'s wall-capped wrap for the local lanes) — and emits the two non-failure verdicts this feed folds: LAUNCH_DEFERRED <job> <token> (requeued) when the capture carries a ^PAUSED or ^HELD gate line (memguard\'s $R/PAUSE host-pressure file, the per-pool $R/HOLD security hold, DEVIN_STOP, the claude-broker/anthropic.key/localbuild gates, or batch-launch\'s repo-lock/fetch/no-worktree holds — the token is whatever preceded the first colon in the capture, usually the gate keyword itself), and LAUNCH_SKIPPED <job> <reason> (not a failure, not requeued; see <job>.launch) when prep_branch finds codex-bridge/<job> already checked out (BRANCH_IN_WORKTREE today — the attempt drops, the ready line was consumed at claim, and no launch_failed ledger row is written for either verdict). The dispatcher, the launch wrapper and its gates are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live; source changes there still need Security review and re-pin before install.';

const NO_CHANGE = 'If the window has rolled forward, the verdicts traced to a deliberate operator state (a maintenance PAUSE, a security HOLD an operator set, a worktree an operator is actively using), a one-off host stall, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery an agent cannot change — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: LaunchVerdictCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: LaunchVerdictCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function bundleNote(fold: LaunchVerdictFold): string {
  if (fold.bundleRows === 0) return '';
  return ` ${fold.bundleRows} bundle-level verdict row(s) on RQ-BATCH-* ids were excluded — their member requeue evidence is already folded by the batch-lifecycle feed's BATCH_RELEASED reason cells.`;
}

const DEFER_KNOWN: Record<string, string> = {
  PAUSED: 'memguard\'s $R/PAUSE host-pressure file (low memory, swap or disk) — launch.sh exits 4 and dispatchd requeues the line until the file clears',
  HELD: 'an operator/security gate — the per-pool $R/HOLD file, DEVIN_STOP, the claude-broker/anthropic.key/localbuild readiness checks, or batch-launch\'s repo-lock/fetch/no-worktree holds — launch.sh exits 3 and dispatchd requeues the line',
};

function deferPrompt(cell: LaunchVerdictCell, fold: LaunchVerdictFold, lowerBound: boolean): string {
  const known = DEFER_KNOWN[cell.detail];
  const tokenText = cell.recognized
    ? `The recorded token is '${cell.detail}'${known !== undefined ? ` — ${known}` : ' — the writer records whatever preceded the first colon in the launch capture, so a token outside PAUSED/HELD means the capture led with different gate output.'}`
    : 'The recorded bodies sit outside the defer grammar — writer drift or a new gate shape.';
  const sampleText = cell.suffixSamples.length === 0 ? '' : ` Recorded body sample(s): ${cell.suffixSamples.map((s) => `'${s}'`).join(', ')}.`;
  return [
    `Phantom's launch path keeps deferring jobs on the recorded '${cell.detail === 'unrecognized' ? 'unrecognized' : cell.detail}' verdict — ${cell.jobs} distinct job(s) across ${cell.rows} row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'LAUNCH_DEFERRED <job> <token> (requeued)' row is dispatchd's launch outcome scan finding a ^PAUSED or ^HELD line in the job's .launch capture: the launch wrapper declined before launching, the ready line went back, and the job retries next tick — so one held job can emit the same token every tick and the count above is distinct jobs, never line volume.${seenText(cell)}${examplesText(cell)}${sampleText}${bundleNote(fold)}${boundNote(lowerBound)}`,
    '',
    tokenText,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring defers before changing anything: whether the token maps to a gate that should have cleared (a stale $R/PAUSE or $R/HOLD file, a DEVIN_STOP nobody lifted, a claude-broker that stays down, an anthropic.key missing or wrong mode — credential and operator state is owner-domain: name it, never fix it), whether memguard host pressure is genuinely recurring (the sibling memory-, node-capacity- and disk-pressure backlogs own the underlying trend — this cell is the launch consequence), whether one lane's jobs dominate the defers (join metrics/jobs.jsonl claim rows for the named jobs' lanes and check the .launch tails under the runs dir for what the gate printed), and whether this repository's queue or routing evidence should stop minting work the gate will keep refusing. The dispatcher and launch gates are pinned ops machinery — report, never edit live.`,
    '',
    `If the window has rolled forward, the defers traced to deliberate operator state or a one-off host stall, the gate was already fixed or re-pinned, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function skipPrompt(cell: LaunchVerdictCell, fold: LaunchVerdictFold, lowerBound: boolean): string {
  const reasonText = cell.recognized
    ? `The recorded reason is '${cell.detail}'${cell.detail === 'BRANCH_IN_WORKTREE' ? ' — launch.sh\'s prep_branch found codex-bridge/<job> already checked out in a worktree and exited "not relaunching"' : ' — a skip reason outside the pinned BRANCH_IN_WORKTREE vocabulary means launch.sh grew a new decline shape.'}`
    : 'The recorded bodies sit outside the skip grammar — writer drift or a new decline shape.';
  const sampleText = cell.suffixSamples.length === 0 ? '' : ` Recorded body sample(s): ${cell.suffixSamples.map((s) => `'${s}'`).join(', ')}.`;
  return [
    `Phantom's launch path keeps skipping jobs on the recorded '${cell.detail === 'unrecognized' ? 'unrecognized' : cell.detail}' verdict — ${cell.jobs} distinct job(s) across ${cell.rows} row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'LAUNCH_SKIPPED <job> <reason> (not a failure, not requeued; see <job>.launch)' row is dispatchd's launch outcome scan finding the wrapper's decline verdict: unlike a defer the attempt is NOT requeued — the ready line was consumed at claim, the job dropped, and the only detailed record is this journal line (the launch_terminal metric says only 'launcher-exited').${seenText(cell)}${examplesText(cell)}${sampleText}${bundleNote(fold)}${boundNote(lowerBound)}`,
    '',
    reasonText,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring skips before changing anything: whether the named jobs' codex-bridge branches are held by stale worktrees (a finished or abandoned job whose worktree the retire/reap passes never removed — join the worktree-retire and reap evidence plus the jobs' RESULT rows in metrics/jobs.jsonl), whether producers keep re-minting ready rows for work whose branch is already occupied (queuegen, restock, router-queue sync and batch re-queues are the minting paths — the ready-skip and queue-visit evidence names which), or whether an active session legitimately holds the branch and the ready row is duplicate supply the dedupe path should have caught. The dispatcher and launch wrapper are pinned ops machinery — report, never edit live; what this repository owns is the queue, worktree and telemetry code that produces the rows being skipped.`,
    '',
    `If the window has rolled forward, the skips traced to deliberate operator state or a one-off collision, the worktrees were already reaped, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function launchVerdictItem(cell: LaunchVerdictCell, fold: LaunchVerdictFold, repo: string, truncated: boolean): CloudBacklogItem {
  const title = (cell.family === 'defer'
    ? cell.recognized
      ? `Launches keep deferring on '${cell.detail}'`
      : `Launch defer verdicts keep landing outside the recorded grammar`
    : cell.recognized
      ? `Launches keep skipping on ${cell.detail}`
      : `Launch skip verdicts keep landing outside the recorded grammar`
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-launch-verdict-${sha(`launch-verdict:${cell.cellKey}`)}`,
    title,
    prompt: cell.family === 'defer' ? deferPrompt(cell, fold, truncated) : skipPrompt(cell, fold, truncated),
    area: 'dispatch-launch-verdict',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring
 * launch-verdict cells. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function launchVerdictBacklogItems(opts: LaunchVerdictItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? LAUNCH_VERDICT_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, LAUNCH_VERDICT_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, LAUNCH_VERDICT_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldLaunchVerdictEvents(tail.text, nowMs, windowHours);
    const cells = launchVerdictCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? LAUNCH_VERDICT_MAX_ITEMS, LAUNCH_VERDICT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => launchVerdictItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
