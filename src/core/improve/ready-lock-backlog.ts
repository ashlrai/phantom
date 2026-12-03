/**
 * Dispatch ready.lock wait/timeout event journal → self-improvement backlog items.
 *
 * queue/ready.lock guards only the ready.tsv read and the ready.tsv
 * rewrite (RQ-READYLOCK-SCOPE narrowed it from the whole tick after a
 * slow tick held it 4+ minutes and blocked restock.py /
 * sync-router-queue.py appends). Every taker polls LOCK_NB up to a
 * timeout — ASHLR_READY_LOCK_TIMEOUT, default 10 s, with the
 * dispatchd-write and dispatchd-requeue callers passing 30 — and the
 * pinned producers append one line per adverse acquisition to the
 * runs-root <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS READY_LOCK_TIMEOUT <who> waited <s>s
 *   YYYY-MM-DD HH:MM:SS READY_LOCK_WAIT <who> <s>s
 *
 * `<who>` names the waiter, never the holder: 'dispatchd-read' is the
 * tick's own queue read (a timeout skips the whole tick —
 * SystemExit before any launch evaluation), 'market-claim' the
 * market's route claim, 'dispatchd-write' and 'dispatchd-requeue' the
 * end-of-tick ready.tsv rewrite (a timeout skips the rewrite and the
 * requeue lines carry over to requeue-pending.tsv for the next tick),
 * and 'restock' the queue top-up (a timeout exits before claiming
 * anything). READY_LOCK_WAIT fires for every acquisition that waited
 * over one second and still succeeded — the leading indicator a
 * timeout bar alone would miss.
 *
 * Until now the stream had no reader at all: the lines land in the
 * same journal the flash-refusal, REMAP and fleet-gap folds tail, but
 * no fold parsed the READY_LOCK_* kinds, `phm fleet vitals` and the
 * stuck-job surfaces read other line families, and the lock's own
 * state is a held flock with no journal of its own — so a queue lock
 * that kept starving ticks, rewrites or restocks looked like ordinary
 * quiet ticks between the surviving event rows. readyLockBacklogItems
 * carries the recorded waits and timeouts into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies here too:
 *    the planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file the dispatcher appends to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling folds
 *    apply), the READY_LOCK_TIMEOUT or READY_LOCK_WAIT kind, a waiter
 *    name in the fleet identifier shape, and the producer's own
 *    '<seconds>s' tail ('waited <seconds>s' on timeouts). Malformed
 *    lines are skipped, never guessed.
 *  - The holder is never recorded. A timeout names only the waiter
 *    that gave up; which taker's critical section ran long is exactly
 *    what the investigation must establish — prompts say so rather than
 *    implying the waiter caused the hold.
 *  - Recurring means recorded across days: a waiter emits on
 *    READY_LOCK_TIMEOUT_MIN_EVENTS timeouts across
 *    READY_LOCK_TIMEOUT_MIN_DAYS distinct UTC days, or on
 *    READY_LOCK_WAIT_MIN_EVENTS long waits across
 *    READY_LOCK_WAIT_MIN_DAYS distinct UTC days when no timeout bar is
 *    met — a one-off stall or a couple of slow acquisitions never
 *    queues a session.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatcher and queue, so items emit only when the backlog
 *    target's repository name is 'phantom'. Dedup is downstream: the
 *    item id hashes the waiter identity — never counts or timestamps —
 *    so a refresh re-derives the same id while the contention persists
 *    and a quiet window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; contention cells are per waiter and the fleet queue is bounded. */
export const READY_LOCK_BACKLOG_MAX_ITEMS = 8;
const READY_LOCK_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const READY_LOCK_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (flash-refused, remap, fleet-gap) read this log at. At
 * the observed dispatch cadence that covers several days of ticks;
 * prompts state any truncation as a lower bound.
 */
const READY_LOCK_TAIL_BYTES = 8 * 1024 * 1024;
/**
 * Timeouts a waiter needs inside the window before the count means
 * recurring contention rather than an ordinary busy tick — each timeout
 * is already a skipped tick, skipped rewrite or abandoned restock, so
 * the bar stays low.
 */
export const READY_LOCK_TIMEOUT_MIN_EVENTS = 3;
/** Distinct UTC days the timeout evidence must span — the recurring bar every sibling feed applies. */
export const READY_LOCK_TIMEOUT_MIN_DAYS = 2;
/**
 * Long waits (>1 s acquisitions that still succeeded) a waiter needs
 * inside the window before chronic contention reads as work — roughly
 * one a day at the observed tick cadence.
 */
export const READY_LOCK_WAIT_MIN_EVENTS = 40;
/** Distinct UTC days the wait evidence must span. */
export const READY_LOCK_WAIT_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd appends to (never queue/dispatch-events.log, a different stream). */
export const READY_LOCK_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: dispatch evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Waiter identifier shape — the producers' who strings are short labels; anything else is not the writer's contract. */
const WHO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface ReadyLockItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default READY_LOCK_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default READY_LOCK_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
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
 * flash-refused-backlog.ts and remap-backlog.ts apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-waiter ready.lock evidence accumulated inside the window. */
export interface ReadyLockCell {
  /** The producer's who string: which acquisition path waited or timed out. */
  who: string;
  /** READY_LOCK_TIMEOUT lines recorded for the waiter inside the window. */
  timeouts: number;
  /** Distinct UTC days the timeouts landed on. */
  timeoutDays: Set<string>;
  /** READY_LOCK_WAIT lines recorded for the waiter inside the window. */
  waits: number;
  /** Distinct UTC days the waits landed on. */
  waitDays: Set<string>;
  /** Longest READY_LOCK_WAIT acquisition seconds recorded inside the window; 0 when none parsed. */
  maxWaitSeconds: number;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ReadyLockFold {
  cells: Map<string, ReadyLockCell>;
  /** Timestamped lines that failed the event or body shape. */
  malformedLines: number;
}

const newCell = (who: string): ReadyLockCell =>
  ({ who, timeouts: 0, timeoutDays: new Set(), waits: 0, waitDays: new Set(), maxWaitSeconds: 0, firstMs: null, lastMs: null });

const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
const TIMEOUT_BODY = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79}) waited ([0-9]+(?:\.[0-9]+)?)s$/;
const WAIT_BODY = /^([A-Za-z0-9][A-Za-z0-9._-]{0,79}) ([0-9]+(?:\.[0-9]+)?)s$/;

/**
 * Pure: fold one journal tail into per-waiter ready.lock cells. Only
 * READY_LOCK_TIMEOUT and READY_LOCK_WAIT lines inside
 * [nowMs - windowHours, nowMs] count; other event kinds, out-of-window
 * rows, malformed bodies and identifier-shape failures are skipped. A
 * timeout body is '<who> waited <seconds>s'; a wait body is '<who>
 * <seconds>s' — both producer formats pinned in dispatchd.py's qlock()
 * and restock.py's ready_lock().
 */
export function foldReadyLockEvents(text: string, nowMs: number, windowHours: number): ReadyLockFold {
  const fold: ReadyLockFold = { cells: new Map(), malformedLines: 0 };
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  for (const line of text.split('\n')) {
    const m = EVENT.exec(line);
    if (!m) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const kind = m[3]!;
    const rest = m[4];
    if (kind !== 'READY_LOCK_TIMEOUT' && kind !== 'READY_LOCK_WAIT') continue;
    const body = kind === 'READY_LOCK_TIMEOUT'
      ? (rest === undefined ? null : TIMEOUT_BODY.exec(rest))
      : (rest === undefined ? null : WAIT_BODY.exec(rest));
    if (body === null || !WHO_ID.test(body[1]!)) {
      fold.malformedLines += 1;
      continue;
    }
    const who = body[1]!;
    const seconds = Number(body[2]);
    if (!Number.isFinite(seconds) || seconds < 0) {
      fold.malformedLines += 1;
      continue;
    }
    let cell = fold.cells.get(who);
    if (cell === undefined) {
      cell = newCell(who);
      fold.cells.set(who, cell);
    }
    const day = dayOfMs(ms);
    if (kind === 'READY_LOCK_TIMEOUT') {
      cell.timeouts += 1;
      cell.timeoutDays.add(day);
    } else {
      cell.waits += 1;
      cell.waitDays.add(day);
      if (seconds > cell.maxWaitSeconds) cell.maxWaitSeconds = seconds;
    }
    cell.firstMs = cell.firstMs === null ? ms : Math.min(cell.firstMs, ms);
    cell.lastMs = cell.lastMs === null ? ms : Math.max(cell.lastMs, ms);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: waiters whose ready.lock contention reaches the recurring bars —
 * enough timeouts across enough distinct UTC days, or enough long waits
 * across enough distinct UTC days when the timeout bar is unmet. Sorted
 * by timeout count descending — the hardest failures first — then wait
 * count, then waiter name.
 */
export function readyLockContentionCells(fold: ReadyLockFold): ReadyLockCell[] {
  return [...fold.cells.values()]
    .filter((cell) =>
      (cell.timeouts >= READY_LOCK_TIMEOUT_MIN_EVENTS && cell.timeoutDays.size >= READY_LOCK_TIMEOUT_MIN_DAYS)
      || (cell.waits >= READY_LOCK_WAIT_MIN_EVENTS && cell.waitDays.size >= READY_LOCK_WAIT_MIN_DAYS))
    .sort((a, b) => b.timeouts - a.timeouts || b.waits - a.waits || a.who.localeCompare(b.who));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT file the dispatcher appends to each tick, a different stream from queue/dispatch-events.log (planner events). Each READY_LOCK_TIMEOUT line records one acquisition that exhausted its flock poll on queue/ready.lock — dispatchd.py\'s qlock() for dispatchd-read (the tick\'s queue read; a timeout skips the whole tick before any launch evaluation), market-claim and the 30-second dispatchd-write/dispatchd-requeue rewrite calls (a timeout skips the ready.tsv rewrite and the requeue lines carry to requeue-pending.tsv), and restock.py\'s ready_lock() for the queue top-up (a timeout exits before claiming anything) — each followed by \'waited <seconds>s\'. Each READY_LOCK_WAIT line records one acquisition that waited over one second and still succeeded — \'<who> <seconds>s\'. RQ-READYLOCK-SCOPE narrowed the lock to the ready.tsv read and rewrite after a slow tick held it 4+ minutes; the producers (contrib/mac/dispatchd.py, contrib/mac/restock.py) are pinned, Security-reviewed ops code agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the contention was a one-off host stall, the lock scope or timeout was already retuned, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

function readyLockPrompt(cell: ReadyLockCell, lowerBound: boolean): string {
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const seenText = firstSeen === null || lastSeen === null ? ''
    : firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
  const timeoutDays = [...cell.timeoutDays].sort();
  const waitDays = [...cell.waitDays].sort();
  const dayList = (list: readonly string[]): string => list.slice(0, 4).join(', ') + (list.length > 4 ? ` (+${list.length - 4} more)` : '');
  const timeoutText = cell.timeouts === 0 ? ''
    : `${cell.timeouts} READY_LOCK_TIMEOUT line(s) across ${cell.timeoutDays.size} UTC day(s) (${dayList(timeoutDays)}) — each one an acquisition that gave up: `;
  const waitText = cell.waits === 0 ? ''
    : `${cell.waits} READY_LOCK_WAIT line(s) across ${cell.waitDays.size} UTC day(s) (${dayList(waitDays)}), longest recorded wait ${cell.maxWaitSeconds.toFixed(1)}s — acquisitions that waited over one second and still succeeded`;
  const lead = cell.timeouts > 0
    ? `Phantom's dispatcher recorded recurring queue/ready.lock contention against waiter '${cell.who}': ${timeoutText}${waitText === '' ? '' : `plus ${waitText}`}.`
    : `Phantom's dispatcher recorded chronic queue/ready.lock contention against waiter '${cell.who}': ${waitText} — no timeout is recorded for it inside the window, but the waits keep recurring.`;
  return [
    lead,
    '',
    `queue/ready.lock guards only the ready.tsv read and the ready.tsv rewrite (RQ-READYLOCK-SCOPE narrowed it from the whole tick after a slow tick held it 4+ minutes). The '<who>' on each line names the acquisition path that waited, never the holder — the critical section that ran long is not recorded and is what the investigation must establish. What each waiter loses on a timeout: dispatchd-read skips the whole tick before any launch evaluation; dispatchd-write and dispatchd-requeue skip the ready.tsv rewrite and carry the requeue lines to the next tick; market-claim skips the route claim; restock exits before claiming anything. ${seenText}${boundNote(lowerBound)}`,
    '',
    `Other ready.lock takers exist outside these producers — recut-feed.py, salvage-feed.py, self-supply.py and sync-router-queue.py take the same lock through their own helpers and log their own waits — so a quiet READY_LOCK_* stream does not prove the lock is uncontended; it proves these five waiters stopped recording adverse acquisitions inside the window.`,
    '',
    EVIDENCE,
    '',
    `Find which critical section is running long before changing anything: the producers are pinned ops code (contrib/mac/dispatchd.py qlock() call sites at the tick read, market claim and end-of-tick rewrite; contrib/mac/restock.py ready_lock()), so what this repository owns is the queue/job lifecycle and fleet code those sections wrap — the ready.tsv rewrite's size, the requeue carry path, the market claim's work — plus every detector that reads this evidence. Measure hold time per taker (the sections are short flock windows; a multi-second hold means the work inside grew), check whether the same waiter keeps timing out because one holder's section is longest, and whether the contention traces to a burst (restock + rewrite + claim landing in the same tick) the lock ordering could avoid. Join metrics/jobs.jsonl for the jobs the skipped ticks and rewrites would have launched or requeued.`,
    '',
    `If the window has rolled forward, the contention was a one-off host stall, the lock scope or timeout was already retuned, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function readyLockItem(cell: ReadyLockCell, repo: string, truncated: boolean): CloudBacklogItem {
  const timeoutNote = cell.timeouts > 0 ? `${cell.timeouts} timeout(s)` : 'no timeouts';
  const dayCount = new Set([...cell.timeoutDays, ...cell.waitDays]).size;
  return {
    id: `fleet-ready-lock-${sha(`ready-lock:${cell.who}`)}`,
    title: `ready.lock contention: ${cell.who} recorded ${timeoutNote} and ${cell.waits} long wait(s) across ${dayCount} day(s)`.slice(0, MAX_TITLE_CHARS),
    prompt: readyLockPrompt(cell, truncated),
    area: 'dispatch-ready-lock',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for waiters whose recorded ready.lock contention reaches
 * the recurring bars. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function readyLockBacklogItems(opts: ReadyLockItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? READY_LOCK_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, READY_LOCK_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, READY_LOCK_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldReadyLockEvents(tail.text, nowMs, windowHours);
    if (fold.cells.size === 0) return [];
    const truncated = tail.truncated;
    const cells = readyLockContentionCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? READY_LOCK_BACKLOG_MAX_ITEMS, READY_LOCK_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => readyLockItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
