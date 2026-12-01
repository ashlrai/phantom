/**
 * ~/.ashlr/wb/audit.jsonl workbench action audit → self-improvement
 * backlog items.
 *
 * Every POST /api/wb/v1/action that passes the --allow-dispatch flag and
 * the mutation token gate appends audit rows through audit() in
 * src/core/web/wb-action-api.ts — the desktop workbench's mutation
 * endpoint behind the verse fleet-steer pane
 * (src/web-ui/routes/verse/fleet-steer/steer-action.ts). One request
 * writes one to three rows:
 *
 *   { v: 1, at: <ISO-8601>, action: <fixed name>, outcome: <fixed name> }
 *
 * The action vocabulary is closed: lane.pause, lane.resume, lane.target,
 * queue.hold, queue.unhold, reap.count, job.retry, steer.note,
 * queue.reprioritize, job.stop — plus 'invalid' when no body parsed.
 * The outcome vocabulary is closed: 'refused' (400 — the body failed
 * JSON.parse or the fixed request contract), 'replay' (409 — the nonce
 * claim's exclusive create found the digest already consumed),
 * 'dry-run-attempt'/'apply-attempt' (the durable intent row written
 * before execute()), 'completed' (200 — execute() returned) and
 * 'unavailable' (503 — the outer catch fired: a directory, nonce or
 * audit step failed, or execute() threw). Rows are value-free by
 * construction — no request values, job ids, paths or nonces — and the
 * file is opened O_NOFOLLOW at mode 0600. Requests refused by the
 * dispatch flag or the token gate write no rows at all. The
 * `phm wb` CLI verbs call runSteerAction directly and never touch this
 * journal; it records the HTTP path only.
 *
 * Until now the journal's only readers were the wb-action-api and
 * wb-steer test suites — no production surface folds it, so a
 * workbench action path that keeps failing, a client that keeps
 * replaying consumed nonces, or a caller that keeps emitting
 * off-contract bodies never became work. wbActionAuditBacklogItems
 * carries the journal into discoverBacklog:
 *
 *  - adverse-outcome cells per (action, outcome): 'unavailable' (the
 *    request reached its attempt row then ended 503), 'replay' (a
 *    consumed nonce was re-submitted) and 'refused' (a body failed the
 *    request contract — always action 'invalid'). 'dry-run-attempt',
 *    'apply-attempt' and 'completed' are the healthy path and count as
 *    context only.
 *  - The read is a bounded no-follow tail — the newest
 *    WB_ACTION_AUDIT_TAIL_BYTES via readLedgerTail, then the newest
 *    WB_ACTION_AUDIT_MAX_LINES non-blank lines. The file has no
 *    rotation; it only ever appends, so growth is benign and truncation
 *    is stated as a lower bound, never hidden.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once; nothing is written and no
 *    lock, process or network is touched. A missing or unreadable file
 *    yields no items; a malformed line is skipped, never guessed.
 *  - Rows count only under the writer's contract: v === 1, a parseable
 *    ISO `at` (required — every row the writer emits is stamped), an
 *    action in the closed vocabulary and an outcome in the closed
 *    vocabulary. Anything else is not a journal row; extra fields are
 *    ignored for forward compatibility.
 *  - Recurring means recorded across days: a cell emits at
 *    WB_ACTION_AUDIT_MIN_ROWS adverse rows across
 *    WB_ACTION_AUDIT_MIN_DAYS distinct UTC days inside the window. The
 *    journal records no request id — each row is already one distinct
 *    HTTP request, and the writer's per-request attempt→terminal order
 *    cannot be re-paired without the nonce it deliberately does not
 *    record — so rows and days are the honest bars; a same-day retry
 *    storm stays under the day bar.
 *  - 'unavailable' cannot say which side threw — execute() or an
 *    infrastructure step — and for an apply attempt the side effect
 *    may or may not have landed. The prompts say so rather than claim
 *    the mutation failed.
 *  - The journal describes this install's workbench machinery and
 *    carries no repository column — like the custody, self-tick,
 *    launch-cost and delivery-receipts feeds, items emit only when the
 *    backlog's repo name is the fleet's own; another repository
 *    inherits nothing.
 *  - Action and outcome names are fixed vocabulary — safe to quote.
 *    No request values exist in the journal to leak.
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (action + outcome + repository — never the counts), so a refresh
 *    re-derives the same ids and appendUserBacklogItems adds only what
 *    is new.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, and the brief names the writer, its
 *    callers and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the cell space is action × adverse outcome. */
export const WB_ACTION_AUDIT_BACKLOG_MAX_ITEMS = 8;
const WB_ACTION_AUDIT_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const WB_ACTION_AUDIT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
const WB_ACTION_AUDIT_FUTURE_SKEW_MS = 60_000;
/** Adverse rows a cell needs inside the window before its recurrence counts. */
export const WB_ACTION_AUDIT_MIN_ROWS = 3;
/** Distinct UTC days those rows must span — recurring means recorded across days. */
export const WB_ACTION_AUDIT_MIN_DAYS = 2;
/** The fleet's own repository label: the journal describes this install's workbench, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The journal filename inside the wb directory — the writer's audit() path. */
const AUDIT_FILE = 'audit.jsonl';
/** The wb directory's fixed path under the home dir — handleWbAction's default options.directory. */
const WB_DIR = join('.ashlr', 'wb');
/**
 * The read bounds, chosen to mirror the sibling fleet-evidence feeds'
 * 256 KiB tail and 500-line cap. The writer has no read bound of its
 * own — nothing rotated or truncated this file before this feed — so
 * these are this feed's bounds: the file only ever appends and rows are
 * ~110 bytes, so 500 lines is a few hundred actions and the byte tail
 * is the real bound on a long-lived install.
 */
export const WB_ACTION_AUDIT_TAIL_BYTES = 256 * 1024;
export const WB_ACTION_AUDIT_MAX_LINES = 500;

/**
 * The writer's closed vocabularies, duplicated from
 * src/core/web/wb-action-api.ts for the same Tier-1 closure reason the
 * sibling feeds duplicate theirs — if the writer's vocabulary moves,
 * move these with it. 'invalid' is the writer's marker for requests
 * that never produced a parseable action.
 */
const ACTIONS = new Set([
  'lane.pause', 'lane.resume', 'lane.target',
  'queue.hold', 'queue.unhold', 'reap.count', 'job.retry',
  'steer.note', 'queue.reprioritize', 'job.stop',
  'invalid',
]);
const OUTCOMES = new Set([
  'refused', 'replay', 'dry-run-attempt', 'apply-attempt', 'completed', 'unavailable',
]);
/** The outcomes that mean the request did not complete — the cell vocabulary. */
const ADVERSE_OUTCOMES = new Set(['refused', 'replay', 'unavailable']);
const ATTEMPT_OUTCOMES = new Set(['dry-run-attempt', 'apply-attempt']);

export type WbAuditOutcome = 'refused' | 'replay' | 'unavailable';

export interface WbActionAuditItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet install only. */
  repo: string;
  /** Wb directory override (default: join(homeDir ?? os.homedir(), '.ashlr', 'wb')). */
  directory?: string;
  /** Journal override (default: join(directory, 'audit.jsonl')). */
  journalPath?: string;
  /** Home for the default wb directory (default: os.homedir(), which follows $HOME). */
  homeDir?: string;
  /** Most items one call emits (default WB_ACTION_AUDIT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated journal row. */
export interface WbAuditRow {
  /** The writer's fixed action name — 'invalid' when no body parsed. */
  action: string;
  /** The writer's fixed outcome name. */
  outcome: string;
  /** Window position — every writer row carries `at`. */
  atMs: number;
  utcDay: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: validate one parsed journal line against the writer's record
 * contract — audit() emits {v:1, at, action, outcome} with the closed
 * vocabularies and an ISO `at` on every row (there are no undated
 * legacy rows; the journal is newer than the `at` stamp debate). Extra
 * fields are ignored for forward compatibility. Anything else is not a
 * journal row.
 */
export function parseWbAuditJournalEntry(value: unknown): WbAuditRow | null {
  if (!isRecord(value)) return null;
  if (value['v'] !== 1) return null;
  const action = value['action'];
  if (typeof action !== 'string' || !ACTIONS.has(action)) return null;
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) return null;
  const at = value['at'];
  // The writer stamps new Date().toISOString(); require the ISO shape so
  // a hand-edited or foreign date string cannot claim a window position.
  const parsed = typeof at === 'string' && at.includes('T') ? Date.parse(at) : NaN;
  if (!Number.isFinite(parsed)) return null;
  return { action, outcome, atMs: parsed, utcDay: utcDayOf(parsed) };
}

/**
 * Pure: parse one journal file's text into validated rows plus the
 * count of lines that were not on-contract records — malformed JSON and
 * off-contract rows are counted, never guessed. Mirrors the sibling
 * feeds' reader: only the newest WB_ACTION_AUDIT_MAX_LINES non-blank
 * lines are kept; `droppedLines` counts the older lines the line cap
 * cut so the fold can state the extra truncation.
 */
export function parseWbAuditJournal(text: string): { rows: WbAuditRow[]; invalidRows: number; droppedLines: number } {
  // Same non-blank filter the sibling readers apply (filter(Boolean)).
  const lines = text.split('\n').filter((line) => line !== '');
  const kept = lines.slice(-WB_ACTION_AUDIT_MAX_LINES);
  const droppedLines = lines.length - kept.length;
  const rows: WbAuditRow[] = [];
  let invalidRows = 0;
  for (const line of kept) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseWbAuditJournalEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows, droppedLines };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

export interface WbActionAuditFold {
  /** In-window on-contract dated rows — the share/context denominator. */
  rows: number;
  /** In-window 'dry-run-attempt' + 'apply-attempt' rows — requests that reached execute(). */
  attemptRows: number;
  /** In-window 'dry-run-attempt' rows. */
  dryRunAttemptRows: number;
  /** In-window 'apply-attempt' rows. */
  applyAttemptRows: number;
  /** In-window 'completed' rows — execute() returned and the request answered 200. */
  completedRows: number;
  /** In-window adverse rows by (action, outcome). */
  cells: Map<string, { action: string; outcome: WbAuditOutcome; rows: number; days: Set<string>; firstMs: number; lastMs: number }>;
  /** Dated rows outside the window. */
  outsideWindow: number;
  /** Non-blank lines the writer's contract rejected. */
  invalidRows: number;
  /** On-contract lines the line cap cut before parsing. */
  droppedLines: number;
}

/**
 * Pure: fold journal text into the adverse-outcome evidence. Only
 * dated rows inside the window join cells; attempts and completions
 * count as context. Cell keys are `${action}${outcome}`.
 */
export function foldWbAuditRows(
  text: string,
  opts: { nowMs: number; windowMs?: number },
): WbActionAuditFold {
  const parsed = parseWbAuditJournal(text);
  const fold: WbActionAuditFold = {
    rows: 0, attemptRows: 0, dryRunAttemptRows: 0, applyAttemptRows: 0, completedRows: 0,
    cells: new Map(), outsideWindow: 0,
    invalidRows: parsed.invalidRows, droppedLines: parsed.droppedLines,
  };
  const windowMs = opts.windowMs ?? WB_ACTION_AUDIT_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + WB_ACTION_AUDIT_FUTURE_SKEW_MS;

  for (const row of parsed.rows) {
    if (row.atMs < windowStart || row.atMs > until) { fold.outsideWindow += 1; continue; }
    fold.rows += 1;
    if (ATTEMPT_OUTCOMES.has(row.outcome)) {
      fold.attemptRows += 1;
      if (row.outcome === 'dry-run-attempt') fold.dryRunAttemptRows += 1;
      else fold.applyAttemptRows += 1;
      continue;
    }
    if (row.outcome === 'completed') { fold.completedRows += 1; continue; }
    if (!ADVERSE_OUTCOMES.has(row.outcome)) continue;
    const outcome = row.outcome as WbAuditOutcome;
    const key = `${row.action}${outcome}`;
    let cell = fold.cells.get(key);
    if (cell === undefined) {
      cell = { action: row.action, outcome, rows: 0, days: new Set(), firstMs: row.atMs, lastMs: row.atMs };
      fold.cells.set(key, cell);
    }
    cell.rows += 1;
    cell.days.add(row.utcDay);
    cell.firstMs = Math.min(cell.firstMs, row.atMs);
    cell.lastMs = Math.max(cell.lastMs, row.atMs);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

export interface WbActionAuditCell {
  action: string;
  outcome: WbAuditOutcome;
  /** In-window adverse rows. */
  rows: number;
  /** Sorted distinct UTC days. */
  days: string[];
  /** In-window on-contract dated rows overall — the context denominator. */
  records: number;
  /** In-window attempt rows — requests that reached execute(). */
  attemptContext: number;
  /** In-window 'completed' rows — requests that answered 200. */
  completedContext: number;
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the bounded tail cut older bytes or lines: counts are a lower bound. */
  lowerBound: boolean;
}

const isoOrNull = (ms: number): string | null => new Date(ms).toISOString();

/**
 * Pure: recurring cells — an (action, outcome) cell emits at the row
 * and day bars. Sorted by rows desc, then action and outcome for a
 * stable order.
 */
export function wbActionAuditCells(fold: WbActionAuditFold, lowerBound = false): WbActionAuditCell[] {
  const cells: WbActionAuditCell[] = [];
  for (const cell of fold.cells.values()) {
    if (cell.rows < WB_ACTION_AUDIT_MIN_ROWS) continue;
    if (cell.days.size < WB_ACTION_AUDIT_MIN_DAYS) continue;
    cells.push({
      action: cell.action,
      outcome: cell.outcome,
      rows: cell.rows,
      days: [...cell.days].sort(),
      records: fold.rows,
      attemptContext: fold.attemptRows,
      completedContext: fold.completedRows,
      firstSeen: isoOrNull(cell.firstMs),
      lastSeen: isoOrNull(cell.lastMs),
      lowerBound,
    });
  }
  return cells.sort((a, b) =>
    b.rows - a.rows || a.action.localeCompare(b.action) || a.outcome.localeCompare(b.outcome));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/wb/audit.jsonl — handleWbAction in src/core/web/wb-action-api.ts appends one {v:1, at, action, outcome} row per audit step on every POST /api/wb/v1/action that passes --allow-dispatch and the mutation token gate; requests refused by either gate write no rows at all. The action vocabulary is fixed — lane.pause, lane.resume, lane.target, queue.hold, queue.unhold, reap.count, job.retry, steer.note, queue.reprioritize, job.stop, or \'invalid\' when no body parsed — and the outcome vocabulary is \'refused\' (400), \'replay\' (409), \'dry-run-attempt\'/\'apply-attempt\' (the durable intent row written before execute()), \'completed\' (200) and \'unavailable\' (503). Rows are value-free by construction — no request values, job ids, paths or nonces — the file is mode 0600 with O_NOFOLLOW, and it only ever appends with no rotation. Its only readers until this feed were the wb-action-api and wb-steer test suites; the production caller is the verse fleet-steer pane (src/web-ui/routes/verse/fleet-steer/steer-action.ts), while `phm wb` verbs call runSteerAction directly and never touch the journal — so a workbench action path that keeps failing never became work.';

const REPRO = 'Reproduce the fold by reading ~/.ashlr/wb/audit.jsonl directly, keeping on-contract rows ({v:1, at, action, outcome} with the fixed vocabularies and a parseable ISO `at`) whose `at` lands inside the window, and grouping the adverse outcomes — \'unavailable\', \'replay\', \'refused\' — by (action, outcome) across distinct UTC days; \'dry-run-attempt\', \'apply-attempt\' and \'completed\' are the healthy path and count as context only. The writer is audit() in src/core/web/wb-action-api.ts; the request contract is parse() in the same file; the per-action execute paths are src/core/fleet/runs-lane-targets.ts, src/core/queue/store.ts, src/core/inbox/temp-worktree-reaper.ts and src/core/workbench/steer.ts.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a transient host or store incident the later rows recovered from, dispatch was disabled or the token gate refused (those requests write no audit rows at all), the action now completes on the default branch, or this checkout is not the install whose ~/.ashlr/wb the journal describes — report no-change and name the evidence.';

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, 4).join(', ');
  return days.length > 4 ? `${shown} (+${days.length - 4} more)` : shown;
};

const seenText = (cell: WbActionAuditCell): string => {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
};

const boundText = (cell: WbActionAuditCell): string =>
  cell.lowerBound ? ' A bounded tail cut older bytes or lines, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const WINDOW_DAYS = Math.round(WB_ACTION_AUDIT_WINDOW_MS / 86_400_000);

function contextText(cell: WbActionAuditCell): string {
  const parts: string[] = [];
  if (cell.attemptContext > 0) parts.push(`${cell.attemptContext} in-window attempt row(s) (dry-run/apply) show other requests reaching execute()`);
  if (cell.completedContext > 0) parts.push(`${cell.completedContext} in-window 'completed' row(s) show the action path answering 200`);
  return parts.length === 0 ? '' : ` ${parts.join('; ')}.`;
}

/**
 * The execute() path each action family takes in handleWbAction —
 * quoted in the 'unavailable' brief so the hunt starts at the right
 * store. Action names are closed vocabulary, so the lookup is exact.
 */
function executePathFor(action: string): string {
  if (action.startsWith('lane.')) {
    return 'the lane-target path — readLaneTargets/setLaneTarget in src/core/fleet/runs-lane-targets.ts against the runs-dir lane state';
  }
  if (action === 'queue.hold' || action === 'queue.unhold' || action === 'job.retry') {
    return 'the QueueStore mutation in src/core/queue/store.ts against <runs>/queue';
  }
  if (action === 'reap.count') {
    return 'reclaimableTempWorktrees in src/core/inbox/temp-worktree-reaper.ts';
  }
  if (action === 'steer.note' || action === 'queue.reprioritize' || action === 'job.stop') {
    return 'runSteerAction in src/core/workbench/steer.ts';
  }
  return 'no execute() ran — the request died before or around body handling';
}

const OUTCOME_MEANING: Record<WbAuditOutcome, string> = {
  unavailable: 'ended 503 \'action unavailable\' — the request passed the mutation gate and nonce claim, wrote its attempt row, then hit the outer catch: execute() threw or a directory, nonce or audit step failed; for an apply attempt the side effect may or may not have landed',
  replay: 'was refused 409 \'nonce already used\' — the nonce claim\'s exclusive create found the digest already consumed under ~/.ashlr/wb/nonces/, so the request never reached an attempt row or execute()',
  refused: 'was refused 400 \'invalid action\' — the body failed JSON.parse or the fixed request contract before any nonce was consumed; the row\'s action is \'invalid\' because no parseable action was named',
};

const OUTCOME_TITLE: Record<WbAuditOutcome, string> = {
  unavailable: 'keeps ending unavailable',
  replay: 'keeps replaying consumed nonces',
  refused: 'keeps failing request validation',
};

const OUTCOME_FIND: Record<WbAuditOutcome, string> = {
  unavailable:
    `Find why POST /api/wb/v1/action keeps answering 503 'action unavailable' for '{action}': each 'unavailable' row is one request that passed the mutation gate, claimed its nonce and wrote its attempt row, then hit the outer catch in handleWbAction — execute() in src/core/web/wb-action-api.ts threw, or a privateDirectory, nonce-claim or audit step failed. For '{action}' the execute path is {path}. The audit row cannot say which side threw; for an 'apply-attempt' the side effect may or may not have landed. Check the store or state file that path reads and writes — the action implementations are this repository's own; OS permissions and anything outside the runs dir are owner-only — name them rather than working around them.`,
  replay:
    `Find why '{action}' requests keep arriving with already-consumed nonces: each 'replay' row is the EEXIST branch of the nonce claim in handleWbAction — the sha256(nonce) file already existed under ~/.ashlr/wb/nonces/, so the request was refused 409 'nonce already used' before any attempt row or execute(). Nonces are single-use and durable across restarts by design, and the web caller mints a fresh nonce per request (freshNonce in src/web-ui/routes/verse/fleet-steer/steer-action.ts). Recurring replay on one action points at a client defect — a double-submit, a retry path that reuses the nonce, or a caller replaying requests deliberately — so check who is POSTing and how the nonce is minted; the fence itself is working as designed and must not be weakened.`,
  refused:
    `Find why POST /api/wb/v1/action keeps answering 400 'invalid action': each 'refused' row is one body that failed JSON.parse or the fixed request contract in parse() — the action vocabulary, a 32-64 lowercase-hex nonce, an optional boolean dryRun, the per-action fields (lane/target for lane.*, text for steer.note, job/priority for queue.reprioritize, job for job.stop, queue.hold, queue.unhold and job.retry, none for reap.count), the secret-scrub on lane/job/text values, and the no-unknown-fields rule. Recurring refused rows mean a client is emitting off-contract bodies — compare the caller's request shape against parse() in src/core/web/wb-action-api.ts; the contract is this repository's own.`,
};

function wbAuditItem(cell: WbActionAuditCell, repo: string): CloudBacklogItem {
  const outcome = cell.outcome;
  const id = `wb-action-audit-${cell.action}-${outcome}-${createHash('sha256').update(`wb-action-audit:${repo.trim().toLowerCase()}:${cell.action}:${outcome}`).digest('hex').slice(0, 16)}`;
  const prompt = [
    `Phantom's workbench action audit keeps recording adverse outcomes — ${cell.rows} '${outcome}' row(s) for action '${cell.action}' across ${cell.days.length} UTC day(s) (${daysText(cell.days)}) inside the ${WINDOW_DAYS}-day window, the self-improvement work this backlog exists for.`,
    '',
    `Each '${outcome}' row is one POST /api/wb/v1/action request that ${OUTCOME_MEANING[outcome]}.${seenText(cell)}${contextText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    outcome === 'unavailable' && cell.action === 'invalid'
      ? `Find why POST /api/wb/v1/action keeps answering 503 with action 'invalid': these rows come from the outer catch before a body parsed (body?.action ?? 'invalid') — privateDirectory on ~/.ashlr/wb itself threw 'Unsafe directory', the refused-audit write failed, or the filesystem refused the append. That is an install-level fault: the wb directory's ownership or mode bits (0700, owner-only, no symlink) no longer satisfy the safety checks in src/core/web/wb-action-api.ts, the audit file itself fails its own safety stat, or the disk is refusing writes. Check the directory and file stats and the host; the safety checks are this repository's own and stay.`
      : OUTCOME_FIND[outcome].replaceAll('{action}', `'${cell.action}'`).replace('{path}', executePathFor(cell.action)),
    '',
    `If the window has rolled forward, the failures were a transient host or store incident the later rows recovered from, dispatch was disabled or the token gate refused (those requests write no audit rows at all), the action now completes on the default branch, or this checkout is not the install whose ~/.ashlr/wb the journal describes — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
  const title = outcome === 'refused'
    ? `Workbench action requests ${OUTCOME_TITLE.refused}`
    : cell.action === 'invalid' && outcome === 'unavailable'
      ? 'Workbench action directory fails its safety checks'
      : `Workbench action '${cell.action}' ${OUTCOME_TITLE[outcome]}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: `wb-action-${outcome}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the workbench action audit's recurring adverse
 * evidence. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function wbActionAuditBacklogItems(opts: WbActionAuditItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    // The journal describes this install's workbench machinery and
    // carries no repository column — like the custody, self-tick,
    // launch-cost and delivery-receipts feeds, only the fleet's own
    // repository inherits the items.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    // Mirror handleWbAction's default: options.directory ??
    // join(homedir(), '.ashlr', 'wb'). os.homedir() follows $HOME, so a
    // relocated test home retargets the read the same way it retargets
    // the writer.
    const directory = opts.directory ?? join(opts.homeDir ?? homedir(), WB_DIR);
    const journalPath = opts.journalPath ?? join(directory, AUDIT_FILE);
    // The tail bound is this feed's own: the newest
    // WB_ACTION_AUDIT_TAIL_BYTES, then the newest
    // WB_ACTION_AUDIT_MAX_LINES non-blank lines inside parse. The file
    // has no rotation but the writer only ever appends, so growth is
    // benign and truncation is stated as a lower bound.
    const read = await readLedgerTail(journalPath, WB_ACTION_AUDIT_TAIL_BYTES);
    if (read.state !== 'read') return [];
    const fold = foldWbAuditRows(read.text, { nowMs });
    const lowerBound = read.truncated || fold.droppedLines > 0;
    const cells = wbActionAuditCells(fold, lowerBound);
    const limit = Math.max(1, Math.min(opts.limit ?? WB_ACTION_AUDIT_BACKLOG_MAX_ITEMS, WB_ACTION_AUDIT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => wbAuditItem(cell, repo));
  } catch {
    return [];
  }
}
