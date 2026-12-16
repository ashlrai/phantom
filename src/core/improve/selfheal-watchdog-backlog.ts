/**
 * dispatchd stale-selfheal watchdog journal → self-improvement backlog items.
 *
 * The ops-side launchd job ai.ashlr.dispatchd-stale-selfheal runs
 * ~/.ashlr-runs/bin/dispatchd-stale-selfheal.py every 30 seconds (StartInterval
 * 30, RunAtLoad false, Nice 10). Each pass reads queue/status.json's
 * last_tick heartbeat, finds the ai.ashlr.dispatchd process by exact argv
 * path, and decides: 'fresh' or 'stale_but_tick_in_progress' log nothing;
 * a heartbeat older than 3x the launchd interval with no process is
 * dead_stale, with a process older than the threshold is alive_wedged —
 * both kick `launchctl kickstart -k gui/<uid>/ai.ashlr.dispatchd` subject to
 * rate limits (>=300 s between kicks, <=3 kicks per rolling hour, a 6 h
 * STOPPED backoff after 3 consecutive stale-after-kick evals, and a 1 h
 * state_lost_hold when the state file is missing or corrupt). Every
 * non-ok decision appends exactly one line to
 * <runs>/watch/dispatchd-stale-selfheal.log:
 *
 *   YYYY-MM-DD HH:MM:SS KICK ai.ashlr.dispatchd reason=<r> age_s=<n|none>
 *       interval=<n> thresh=<n> pid=<n|None> etime_s=<n|None> rc=<n>
 *   YYYY-MM-DD HH:MM:SS SKIP reason=<r> age_s=<n|none> interval=<n>
 *       thresh=<n> pid=<n|None> etime_s=<n|None>
 *   YYYY-MM-DD HH:MM:SS STOPPED ai.ashlr.dispatchd reason=backoff_stopped
 *       age_s=<n|none> interval=<n> thresh=<n> pid=<n|None> etime_s=<n|None>
 *       until=<epoch-float>
 *   YYYY-MM-DD HH:MM:SS STATE_LOST status=<missing|corrupt>
 *       kicks_from_log=<n> hold_until=<epoch-float|None>
 *
 * KICK reasons are dead_stale or alive_wedged (the decide() verdicts);
 * SKIP reasons are the four SKIP_LOG_REASONS members — state_lost_hold,
 * heartbeat_unreadable, rate_limited_interval, rate_limited_hourly —
 * plus backoff_stopped which instead produces the one-shot STOPPED marker
 * on entering the 6 h hold. rc is launchctl's return code: 0 means the
 * kickstart was issued, nonzero means the restart attempt itself failed
 * and dispatchd stayed down. The script rotates the log to .1 at 1 MiB and
 * reads both generations back for its own rate-limit reconstruction.
 *
 * Uncaught failures never reach the main log — main()'s wrapper prints one
 * bounded '<ts> ERROR <ExcType>: <msg>' line (<=300 chars, newlines
 * flattened) to stderr, which the plist captures in
 * <runs>/watch/dispatchd-stale-selfheal.launchd.log, itself capped and
 * rotated to .1 at 1 MiB. A kickstart that times out (the observed
 * TimeoutExpired) raises before the KICK line is written, so the launchd
 * log is the only trace that restart attempt ever existed.
 *
 * Until now neither file had a reader: dispatchd-health-backlog folds only
 * the in-tick exception lines of dispatchd.log, process-snapshot-backlog
 * reads the queue/process-snapshot.json state file, self-aware-backlog
 * folds the detector's incidents.jsonl stream (whose b:exit cells cover
 * nonzero launchd exits — an interval job that stops firing or hangs
 * exits 0 or never exits, so dispatchd never appears there), and
 * launchd-runs-backlog reads the autofix sampler's launchd-runs.jsonl.
 * A dispatcher that kept dying or wedging often enough for the watchdog
 * to restart it every few hours — including episodes where the watchdog
 * itself gave up for 6 h or could not read the heartbeat at all — looked
 * like quiet ticks between the surviving event rows. selfhealWatchdog-
 * BacklogItems carries the recorded verdicts into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both journals are read once each through readLedgerTail's
 *    bounded no-follow tail (the writer's own 1 MiB rotation cap means a
 *    2 MiB bound covers a whole generation); nothing is written and no
 *    lock, process, launchctl or network is touched. A missing primary
 *    log yields no items — a fresh install whose watchdog never ran is
 *    clean, not degraded; an unreadable primary yields no items either
 *    (unknown stays unknown). Missing .1 or launchd generations
 *    contribute no rows; a truncated tail still folds the retained rows
 *    with prompts stating the counts as lower bounds.
 *  - Rows count only under the writer's contract: a local
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (read through
 *    localTimestamp, which rejects impossible calendar dates), one of
 *    the four pinned bodies, the ai.ashlr.dispatchd label where the
 *    writer prints it, field domains as documented above (age_s 'none'
 *    lowercase vs pid/etime_s 'None' capitalized — the writer's own
 *    spellings), and SKIP reasons inside the writer's closed set.
 *    Malformed or off-contract lines are counted and dropped, never
 *    guessed; untimestamped stderr noise cannot be windowed.
 *  - Cells: KICK rows fold per recorded reason into restart cells
 *    (rc!=0 kicks are counted inside the same cell — the restart was
 *    still attempted and recorded — with failed kicks tallied and named
 *    in the prompt); SKIP rate_limited_hourly folds into the
 *    throttle-hourly cell (the hourly cap denying restarts while
 *    dispatchd stays stale); SKIP heartbeat_unreadable folds into the
 *    heartbeat-blind cell (the watchdog cannot evaluate staleness at
 *    all); STATE_LOST rows fold per status into the state-lost cell;
 *    STOPPED rows fold into the backoff-stopped cell; launchd ERROR
 *    rows fold per exception type into the watchdog-error cell. SKIP
 *    rate_limited_interval and state_lost_hold rows are the writer's
 *    deliberate rate-limit spacing and hold shadows — context tallies,
 *    never cells.
 *  - Recurring means recorded across days: a cell emits only at
 *    SELFHEAL_MIN_ROWS evidence rows across SELFHEAL_MIN_DAYS distinct
 *    UTC days inside the 7-day window — one bad night or a single
 *    backoff never queues a session.
 *  - The journals describe this install's dispatch machinery and carry
 *    no repository column, so items emit only when the backlog target's
 *    repository name is 'phantom'. Dedup is downstream: the item id
 *    hashes the cell kind and key — never counts or timestamps — so a
 *    refresh re-derives the same id while the condition persists and a
 *    quiet window simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, recorded exception types and detail text are
 *    scrubbed, flattened and capped, the writer is named as ops-side
 *    host machinery outside this repository, and the brief keeps the
 *    usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { escapeRegExp } from '../util/escape-regexp.js';

/** Items one call may emit; the closed cell set bounds the total well under this. */
export const SELFHEAL_BACKLOG_MAX_ITEMS = 12;
const SELFHEAL_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const SELFHEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on journal timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift.
 */
export const SELFHEAL_FUTURE_SKEW_MS = 60_000;
/** Evidence rows one cell needs inside the window… */
export const SELFHEAL_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const SELFHEAL_MIN_DAYS = 2;
/**
 * Bounded tail per journal generation. The writer caps each file at 1 MiB
 * before appending and rotates to a single .1 generation, so 2 MiB covers
 * a whole file plus headroom; four bounded reads stay under 8 MiB total.
 */
export const SELFHEAL_TAIL_BYTES = 2 * 1024 * 1024;
/** Journal paths under the runs dir: the watchdog's verdict log and its launchd stderr capture. */
export const SELFHEAL_LOG_RELATIVE = 'watch/dispatchd-stale-selfheal.log';
export const SELFHEAL_LAUNCHD_LOG_RELATIVE = 'watch/dispatchd-stale-selfheal.launchd.log';
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded values quoted inside one prompt before the remainder is summarized. */
const PROMPT_VALUES_MAX = 4;
/** The launchd job label the KICK/STOPPED bodies pin. */
const WATCH_LABEL = 'ai.ashlr.dispatchd';
/** WATCH_LABEL with regex metacharacters escaped, for the pinned-body patterns. */
const WATCH_LABEL_RE = escapeRegExp(WATCH_LABEL);

export interface SelfhealItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding watch/; $ASHLR_RUNS_DIR wins when set, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Verdict-journal override (default: <runsDir>/watch/dispatchd-stale-selfheal.log). */
  journalPath?: string;
  /** Launchd-stderr override (default: <runsDir>/watch/dispatchd-stale-selfheal.launchd.log). */
  launchdPath?: string;
  /** Most items one call emits (default SELFHEAL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);
const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Parse — the writer's pinned line grammar, both journals
// ---------------------------------------------------------------------------

const TS = String.raw`(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})`;
/** The shared verdict tail: reason, heartbeat age, interval, threshold, process fields. */
const VERDICT = String.raw`reason=([a-z_]{1,32}) age_s=(\d+|none) interval=(\d+) thresh=(\d+) pid=(\d+|None) etime_s=(\d+|None)`;
const KICK_RE = new RegExp(`^${TS} KICK ${WATCH_LABEL_RE} ${VERDICT} rc=(-?\\d+)$`);
const SKIP_RE = new RegExp(`^${TS} SKIP ${VERDICT}$`);
const STOPPED_RE = new RegExp(`^${TS} STOPPED ${WATCH_LABEL_RE} ${VERDICT} until=(\\d+(?:\\.\\d+)?|None)$`);
const STATE_LOST_RE = new RegExp(`^${TS} STATE_LOST status=([a-z]{1,32}) kicks_from_log=(\\d+) hold_until=(\\d+(?:\\.\\d+)?|None)$`);
const ERROR_RE = new RegExp(`^${TS} ERROR ([A-Za-z_][A-Za-z0-9_]{0,63}): (.*)$`);
/** A line that opens like a record but fails the full contract is counted malformed. */
const TIMESTAMPED = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;

/** The writer's SKIP_LOG_REASONS frozenset — the only skip reasons the contract admits. */
const SKIP_REASONS = new Set(['state_lost_hold', 'heartbeat_unreadable', 'rate_limited_interval', 'rate_limited_hourly']);
/** SKIP reasons that are rate-limit spacing or hold shadows — context, never cells. */
const CONTEXT_SKIP_REASONS = new Set(['rate_limited_interval', 'state_lost_hold']);

type VerdictFields = {
  reason: string;
  ageS: number | null;
  pid: number | null;
  etimeS: number | null;
};

function verdictFields(reason: string, ageRaw: string, pidRaw: string, etimeRaw: string): VerdictFields {
  return {
    reason,
    ageS: ageRaw === 'none' ? null : Number(ageRaw),
    pid: pidRaw === 'None' ? null : Number(pidRaw),
    etimeS: etimeRaw === 'None' ? null : Number(etimeRaw),
  };
}

/** One validated verdict-journal row. */
export interface SelfhealRow {
  atMs: number;
  utcDay: string;
  kind: 'kick' | 'skip' | 'stopped' | 'state-lost';
  verdict: VerdictFields;
  /** KICK only: launchctl's return code (null on non-kick rows). */
  rc: number | null;
  /** STOPPED only: the backoff deadline epoch seconds (null when the writer printed None). */
  until: number | null;
  /** STATE_LOST only: the state-file status word and hold deadline. */
  status: string | null;
  holdUntil: number | null;
}

/** One validated launchd-stderr ERROR row. */
export interface SelfhealErrorRow {
  atMs: number;
  utcDay: string;
  excType: string;
  message: string;
}

export interface SelfhealParse {
  rows: SelfhealRow[];
  errors: SelfhealErrorRow[];
  /** Timestamped lines that failed the writer's contract, across both journals. */
  invalidRows: number;
}

/**
 * Pure: parse both journals' text into validated rows. Non-timestamped
 * text (partial appends, stray output) is ignored, never evidence.
 * Timestamped lines matching none of the pinned bodies count as invalid.
 */
export function parseSelfhealJournals(texts: { verdict: string; launchd: string }): SelfhealParse {
  const rows: SelfhealRow[] = [];
  const errors: SelfhealErrorRow[] = [];
  let invalidRows = 0;
  for (const raw of texts.verdict.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const kick = KICK_RE.exec(line);
    if (kick !== null) {
      const at = localTimestamp(kick[1]!);
      if (!Number.isFinite(at.ms)) { invalidRows += 1; continue; }
      rows.push({
        atMs: at.ms, utcDay: utcDayOf(at.ms), kind: 'kick',
        verdict: verdictFields(kick[2]!, kick[3]!, kick[6]!, kick[7]!),
        rc: Number(kick[8]), until: null, status: null, holdUntil: null,
      });
      continue;
    }
    const skip = SKIP_RE.exec(line);
    if (skip !== null) {
      if (!SKIP_REASONS.has(skip[2]!)) { invalidRows += 1; continue; }
      const at = localTimestamp(skip[1]!);
      if (!Number.isFinite(at.ms)) { invalidRows += 1; continue; }
      rows.push({
        atMs: at.ms, utcDay: utcDayOf(at.ms), kind: 'skip',
        verdict: verdictFields(skip[2]!, skip[3]!, skip[6]!, skip[7]!),
        rc: null, until: null, status: null, holdUntil: null,
      });
      continue;
    }
    const stopped = STOPPED_RE.exec(line);
    if (stopped !== null) {
      const at = localTimestamp(stopped[1]!);
      if (!Number.isFinite(at.ms)) { invalidRows += 1; continue; }
      rows.push({
        atMs: at.ms, utcDay: utcDayOf(at.ms), kind: 'stopped',
        verdict: verdictFields(stopped[2]!, stopped[3]!, stopped[6]!, stopped[7]!),
        rc: null,
        until: stopped[8] === 'None' ? null : Number(stopped[8]),
        status: null, holdUntil: null,
      });
      continue;
    }
    const lost = STATE_LOST_RE.exec(line);
    if (lost !== null) {
      const at = localTimestamp(lost[1]!);
      if (!Number.isFinite(at.ms)) { invalidRows += 1; continue; }
      rows.push({
        atMs: at.ms, utcDay: utcDayOf(at.ms), kind: 'state-lost',
        verdict: { reason: '', ageS: null, pid: null, etimeS: null },
        rc: null, until: null,
        status: lost[2]!,
        holdUntil: lost[4] === 'None' ? null : Number(lost[4]),
      });
      continue;
    }
    if (TIMESTAMPED.test(line)) invalidRows += 1;
  }
  for (const raw of texts.launchd.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    const err = ERROR_RE.exec(line);
    if (err === null) {
      if (TIMESTAMPED.test(line)) invalidRows += 1;
      continue;
    }
    const at = localTimestamp(err[1]!);
    if (!Number.isFinite(at.ms)) { invalidRows += 1; continue; }
    errors.push({ atMs: at.ms, utcDay: utcDayOf(at.ms), excType: err[2]!, message: err[3] ?? '' });
  }
  return { rows, errors, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** Per-cell evidence accumulated inside the window. */
export interface SelfhealCell {
  kind: 'restart' | 'throttle-hourly' | 'heartbeat-blind' | 'state-lost' | 'backoff-stopped' | 'watchdog-error';
  /** Cell discriminator: the kick reason for restart cells, the status word folded into state-lost is kept in statusCounts instead. */
  key: string;
  /** Evidence rows recorded for the cell inside the window. */
  rows: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  /** restart cells: KICK rows whose launchctl return code was nonzero. */
  failedKicks: number;
  /** restart cells: distinct nonzero rc values recorded (capped). */
  rcValues: Set<string>;
  rcOverflow: boolean;
  /** restart/throttle/heartbeat cells: largest recorded heartbeat age in seconds. */
  maxAgeS: number | null;
  /** heartbeat-blind cells: evals where a dispatchd process was still present. */
  procSeen: number;
  /** state-lost cells: STATE_LOST rows per recorded status word. */
  statusCounts: Map<string, number>;
  /** backoff-stopped cells: STOPPED rows where no dispatchd process was found vs one was. */
  deadStops: number;
  wedgedStops: number;
  /** backoff-stopped cells: latest recorded backoff deadline (epoch ms). */
  lastUntilMs: number | null;
  /** watchdog-error cells: distinct exception types (capped) and scrubbed message samples. */
  excTypes: Set<string>;
  excOverflow: boolean;
  samples: string[];
  sampleOverflow: boolean;
}

export interface SelfhealFold {
  /** Recurring cells only, sorted rows-desc then kind rank then key. */
  cells: SelfhealCell[];
  /** Every in-window cell, recurring or not — exposed for tests and diagnostics. */
  allCells: Map<string, SelfhealCell>;
  /** Context tallies: the writer's deliberate rate-limit spacing and hold shadows. */
  skipInterval: number;
  skipStateHold: number;
  /** Parsed verdict rows inside the window (kick + skip + stopped + state-lost). */
  records: number;
  /** Parsed rows outside the window. */
  outsideWindow: number;
  /** Launchd ERROR rows inside the window. */
  errorRecords: number;
}

const cellKey = (kind: string, key: string): string => `${kind}:${key}`;

const newCell = (kind: SelfhealCell['kind'], key: string): SelfhealCell => ({
  kind, key, rows: 0, days: new Set(), firstMs: null, lastMs: null,
  failedKicks: 0, rcValues: new Set(), rcOverflow: false,
  maxAgeS: null, procSeen: 0, statusCounts: new Map(),
  deadStops: 0, wedgedStops: 0, lastUntilMs: null,
  excTypes: new Set(), excOverflow: false, samples: [], sampleOverflow: false,
});

function touch(cell: SelfhealCell, atMs: number, utcDay: string): void {
  cell.rows += 1;
  cell.days.add(utcDay);
  cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
  cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
}

function noteAge(cell: SelfhealCell, ageS: number | null): void {
  if (ageS !== null && Number.isFinite(ageS)) {
    cell.maxAgeS = cell.maxAgeS === null ? ageS : Math.max(cell.maxAgeS, ageS);
  }
}

function addSample(cell: SelfhealCell, text: string): void {
  const cleaned = fieldText(text);
  if (cleaned === '') return;
  if (cell.samples.includes(cleaned)) return;
  if (cell.samples.length >= PROMPT_VALUES_MAX) { cell.sampleOverflow = true; return; }
  cell.samples.push(cleaned);
}

const KIND_RANK: Record<SelfhealCell['kind'], number> = {
  'restart': 0, 'throttle-hourly': 1, 'heartbeat-blind': 2,
  'state-lost': 3, 'backoff-stopped': 4, 'watchdog-error': 5,
};

/**
 * Pure: fold validated rows into cells. KICK rows key restart cells on the
 * recorded reason; SKIP rows with adverse reasons key their own cells and
 * context reasons only tally; STOPPED and STATE_LOST rows key theirs;
 * launchd ERROR rows key watchdog-error on nothing (one cell, exception
 * types inside). Cells below the recurring bars stay in allCells.
 */
export function foldSelfhealEvidence(
  rows: readonly SelfhealRow[],
  errors: readonly SelfhealErrorRow[],
  opts: { nowMs: number; windowMs?: number },
): SelfhealFold {
  const windowMs = opts.windowMs ?? SELFHEAL_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + SELFHEAL_FUTURE_SKEW_MS;
  const allCells = new Map<string, SelfhealCell>();
  const cellFor = (kind: SelfhealCell['kind'], key: string): SelfhealCell => {
    const k = cellKey(kind, key);
    let cell = allCells.get(k);
    if (cell === undefined) {
      cell = newCell(kind, key);
      allCells.set(k, cell);
    }
    return cell;
  };
  let records = 0;
  let outsideWindow = 0;
  let skipInterval = 0;
  let skipStateHold = 0;
  let errorRecords = 0;

  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) { outsideWindow += 1; continue; }
    records += 1;
    if (row.kind === 'kick') {
      const cell = cellFor('restart', row.verdict.reason);
      touch(cell, row.atMs, row.utcDay);
      noteAge(cell, row.verdict.ageS);
      if (row.rc !== null && row.rc !== 0) {
        cell.failedKicks += 1;
        const rc = String(row.rc);
        if (cell.rcValues.size < PROMPT_VALUES_MAX || cell.rcValues.has(rc)) cell.rcValues.add(rc);
        else cell.rcOverflow = true;
      }
      continue;
    }
    if (row.kind === 'skip') {
      const reason = row.verdict.reason;
      // Parse admits only the writer's four skip reasons; past the context
      // pair only the two adverse reasons remain.
      if (CONTEXT_SKIP_REASONS.has(reason)) {
        if (reason === 'rate_limited_interval') skipInterval += 1; else skipStateHold += 1;
        continue;
      }
      const kind: SelfhealCell['kind'] = reason === 'rate_limited_hourly' ? 'throttle-hourly' : 'heartbeat-blind';
      const cell = cellFor(kind, reason);
      touch(cell, row.atMs, row.utcDay);
      noteAge(cell, row.verdict.ageS);
      if (kind === 'heartbeat-blind' && row.verdict.pid !== null) cell.procSeen += 1;
      continue;
    }
    if (row.kind === 'stopped') {
      const cell = cellFor('backoff-stopped', 'backoff_stopped');
      touch(cell, row.atMs, row.utcDay);
      noteAge(cell, row.verdict.ageS);
      if (row.verdict.pid === null) cell.deadStops += 1; else cell.wedgedStops += 1;
      if (row.until !== null) {
        const untilMs = row.until * 1000;
        cell.lastUntilMs = cell.lastUntilMs === null ? untilMs : Math.max(cell.lastUntilMs, untilMs);
      }
      continue;
    }
    // state-lost
    const cell = cellFor('state-lost', row.status ?? 'unknown');
    touch(cell, row.atMs, row.utcDay);
    const status = row.status ?? 'unknown';
    cell.statusCounts.set(status, (cell.statusCounts.get(status) ?? 0) + 1);
  }

  for (const err of errors) {
    if (err.atMs < windowStart || err.atMs > until) { outsideWindow += 1; continue; }
    errorRecords += 1;
    const cell = cellFor('watchdog-error', 'error');
    touch(cell, err.atMs, err.utcDay);
    if (cell.excTypes.size < PROMPT_VALUES_MAX || cell.excTypes.has(err.excType)) cell.excTypes.add(err.excType);
    else cell.excOverflow = true;
    addSample(cell, `${err.excType}: ${err.message}`);
  }

  const cells = [...allCells.values()]
    .filter((cell) => cell.rows >= SELFHEAL_MIN_ROWS && cell.days.size >= SELFHEAL_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.key.localeCompare(b.key));
  return { cells, allCells, skipInterval, skipStateHold, records, outsideWindow, errorRecords };
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

/** What each cell means and where the agent should look — pinned to the writer's contract. */
interface CellInfo {
  title: (cell: SelfhealCell) => string;
  lead: (cell: SelfhealCell) => string;
  investigate: string;
}

const REASON_LABEL: Record<string, string> = {
  dead_stale: 'the dispatchd process is absent and its last_tick heartbeat is stale',
  alive_wedged: 'a dispatchd process is alive but has run past the stale threshold without a fresh tick',
};

function restartReasonText(cell: SelfhealCell): string {
  return REASON_LABEL[cell.key] ?? `the watchdog recorded kick reason '${cell.key}'`;
}

const CELL_INFO: Record<SelfhealCell['kind'], CellInfo> = {
  restart: {
    title: (cell) => (cell.key === 'dead_stale'
      ? 'dispatchd keeps dying — selfheal watchdog restarting it'
      : cell.key === 'alive_wedged'
        ? 'dispatchd keeps wedging alive — selfheal watchdog restarting it'
        : 'dispatchd selfheal watchdog keeps restarting it'),
    lead: (cell) => `the dispatchd stale-selfheal watchdog keeps restarting ai.ashlr.dispatchd — ${cell.rows} recorded kick(s) inside the window where ${restartReasonText(cell)}`,
    investigate: 'Each KICK row is one launchctl kickstart the watchdog issued after finding dispatchd dead-stale (no process, heartbeat older than 3x the 30 s interval) or alive-wedged (a process older than the threshold still not ticking). dispatchd is an interval job: between ticks no process is normal, so dead_stale means launchd stopped firing it or it kept exiting, and alive_wedged means a tick hung. Correlate the kick times with <runs>/dispatchd.log and dispatchd.err/.out tails, queue/status.json last_tick gaps, memguard PAUSE events and host load around those windows; contrib/mac/dispatchd.py is the reviewable mirror of the pinned live dispatcher (source changes need Security review and re-pin), while the watchdog script itself is ops-side host machinery this repository does not own.',
  },
  'throttle-hourly': {
    title: () => 'dispatchd flaps faster than the watchdog hourly cap',
    lead: (cell) => `the dispatchd stale-selfheal watchdog keeps hitting its 3-kicks-per-hour cap — ${cell.rows} rate_limited_hourly skip(s) inside the window mean restarts were being denied while dispatchd stayed stale`,
    investigate: 'Each SKIP reason=rate_limited_hourly row is a 30 s eval that found dispatchd still stale but refused to kick because the rolling hour already held 3 kicks. Recurrence means dispatchd is flapping faster than the watchdog is allowed to restart it — each denied eval is time the fleet dispatcher stays down. Check the KICK rows around the skips: if kicks cluster and dispatchd dies again minutes later, the restart is not sticking (find what kills it — dispatchd.log/err tails, memguard, launchd throttling); if kicks are spread but evals stay stale, the heartbeat itself may be wrong. The watchdog and live dispatchd install are ops-side; contrib/mac/dispatchd.py is the reviewable mirror.',
  },
  'heartbeat-blind': {
    title: () => 'dispatchd heartbeat unreadable — selfheal watchdog blind',
    lead: (cell) => `the dispatchd stale-selfheal watchdog keeps finding queue/status.json unreadable — ${cell.rows} heartbeat_unreadable skip(s) inside the window mean it cannot tell stale from fresh`,
    investigate: 'Each SKIP reason=heartbeat_unreadable row is a 30 s eval where status.json was missing, unparseable or lacked last_tick — decide() fails safe to ok and never kicks, so a dead dispatchd would stay dead indefinitely while this persists. pid=None on the row means no dispatchd process was found either; pid=<n> means one was running while its heartbeat file was unreadable — a status-write failure inside a live dispatcher. Check queue/status.json exists, parses and carries last_tick under the runs dir, its mtime against dispatchd.log activity, and whether the writer contract drifted (contrib/mac/dispatchd.py is the reviewable mirror of the pinned live script).',
  },
  'state-lost': {
    title: () => 'dispatchd selfheal watchdog state keeps being lost',
    lead: (cell) => `the dispatchd stale-selfheal watchdog keeps losing its rate-limit state — ${cell.rows} STATE_LOST marker(s) inside the window, each followed by a 1 h no-kick hold`,
    investigate: 'Each STATE_LOST row records the watchdog\'s state file (watch/dispatchd-selfheal-state.json) missing or corrupt at load; the writer then holds all kicks for one rolling hour as a fail-safe and rebuilds kick history from the log. Recurrence means the state file keeps vanishing or corrupting — check watch/ writability, disk pressure, and whether save_state\'s atomic tmp+replace is failing (a persistent save failure surfaces as watchdog-error rows instead, since STATE_LOST logs only after a successful save). The watchdog is ops-side host machinery; the hold itself is deliberate fail-safe behavior, so the work is finding what keeps destroying the state.',
  },
  'backoff-stopped': {
    title: () => 'dispatchd selfheal watchdog keeps hitting the 6h backoff',
    lead: (cell) => `the dispatchd stale-selfheal watchdog keeps giving up — ${cell.rows} STOPPED marker(s) inside the window mean dispatchd stayed stale through 3 kickstarts and the watchdog stopped restarting it for 6 h each time`,
    investigate: 'A STOPPED row is written once when the watchdog\'s consecutive-stale-after-kick counter reaches 3: kick, still stale, kick, still stale, kick, still stale — then a 6 h hold with no further restarts. Each marker is a window where the fleet dispatcher was down or wedged and the safety net deliberately disengaged. pid=None at the stop means dispatchd was dead through all three kicks; a pid means a process was alive but never ticked fresh. Check whether kickstart actually restarted dispatchd (dispatchd.log/err around the until deadline), whether the plist or wrapper is refusing relaunch, and host memory/launchd pressure. This is the strongest cell in the journal — recurring STOPPED markers mean restart does not fix the underlying stall.',
  },
  'watchdog-error': {
    title: () => 'dispatchd selfheal watchdog keeps erroring',
    lead: (cell) => `the dispatchd stale-selfheal watchdog script keeps throwing — ${cell.rows} ERROR line(s) inside the window on its launchd stderr capture`,
    investigate: 'Each row is the watchdog\'s own uncaught failure — main() flattens it to one bounded "<ts> ERROR <ExcType>: <msg>" line because the exception escaped before a verdict could be logged (a kickstart TimeoutExpired is the observed case: the kick may or may not have landed, and no KICK row exists for it). Recurrence means the watchdog itself is unhealthy — launchctl hanging, ps timing out, or the state/log writes failing — and while it throws, dispatchd staleness goes undetected. Read watch/dispatchd-stale-selfheal.launchd.log(.1) for the recorded messages and check launchctl/launchd health on the host. The script is ops-side machinery outside this repository.',
  },
};

/** The evidence pointers every prompt shares; the journals, their writer and its rate-limit contract are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the ops-side stale-selfheal watchdog journals under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): watch/dispatchd-stale-selfheal.log carries one line per non-ok 30 s eval of ai.ashlr.dispatchd-stale-selfheal (~/.ashlr-runs/bin/dispatchd-stale-selfheal.py, DISPATCHD-STALE-SELFHEAL-1-rev3) — KICK when it kickstarted a dead-stale or alive-wedged ai.ashlr.dispatchd, SKIP for its rate-limit holds, STOPPED when 3 consecutive stale-after-kick evals tripped the 6 h backoff, STATE_LOST when its rate-limit state file was missing or corrupt; watch/dispatchd-stale-selfheal.launchd.log carries its uncaught ERROR lines. The writer rotates each at 1 MiB to a single .1 generation, evals that find dispatchd fresh log nothing, and ticks it cannot evaluate (heartbeat unreadable) fail safe to ok — silence is never evidence; only recorded verdicts count. The watchdog and the live dispatchd install are host machinery outside this repository; contrib/mac/dispatchd.py is the reviewable mirror of the pinned dispatcher.';

const NO_CHANGE = 'If the window has rolled forward, the stalls were a one-off host incident the later quiet evals recovered from, the watchdog\'s rate limits already absorbed the burst, this checkout is not the fleet repository the journal describes, or the cause is ops-side host machinery (the watchdog script, the pinned dispatchd install, launchd, memory pressure) rather than this repository — report no-change and name the evidence.';

function spanText(firstMs: number | null, lastMs: number | null): string {
  if (firstMs === null || lastMs === null) return '';
  const first = new Date(firstMs).toISOString();
  const last = new Date(lastMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

function coverageNote(truncated: boolean, invalidRows: number, degradedSources: number, fold: SelfhealFold): string {
  const notes: string[] = [];
  if (truncated) notes.push('a bounded journal tail was truncated, so every count is a lower bound');
  if (degradedSources > 0) notes.push(`${degradedSources} supplementary journal file(s) unreadable — older generations may be missing`);
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  if (fold.outsideWindow > 0) notes.push(`${fold.outsideWindow} lines outside the window not counted`);
  if (fold.skipInterval > 0) notes.push(`${fold.skipInterval} rate_limited_interval skip(s) — the 300 s kick spacing — recorded as context`);
  if (fold.skipStateHold > 0) notes.push(`${fold.skipStateHold} state_lost_hold skip(s) — the 1 h post-loss hold — recorded as context`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function ageText(cell: SelfhealCell): string {
  return cell.maxAgeS === null ? '' : ` Largest recorded heartbeat age: ${cell.maxAgeS}s (stale threshold is 3x the 30 s interval = 90 s).`;
}

function countsText(cell: SelfhealCell): string {
  return `${cell.rows} recorded row(s) across ${cell.days.size} distinct UTC day(s)`;
}

function cellPrompt(cell: SelfhealCell, fold: SelfhealFold, truncated: boolean, invalidRows: number, degradedSources: number): string {
  const info = CELL_INFO[cell.kind];
  const detail: string[] = [spanText(cell.firstMs, cell.lastMs)];
  if (cell.kind === 'restart') {
    detail.push(` Recorded kick reason: ${cell.key}.`);
    detail.push(` Kicks recorded: ${cell.rows - cell.failedKicks} issued (rc=0), ${cell.failedKicks} failed (rc!=0)${cell.rcValues.size > 0 ? ` — nonzero rc values: ${[...cell.rcValues].sort().join(', ')}` : ''}.`);
    detail.push(ageText(cell));
  } else if (cell.kind === 'throttle-hourly' || cell.kind === 'heartbeat-blind') {
    detail.push(ageText(cell));
    if (cell.kind === 'heartbeat-blind') {
      detail.push(` Of those, ${cell.procSeen} eval(s) still found a dispatchd process alive while the heartbeat was unreadable.`);
    }
  } else if (cell.kind === 'state-lost') {
    const statuses = [...cell.statusCounts.entries()].sort().map(([s, n]) => `${s}=${n}`).join(', ');
    detail.push(` Statuses recorded: ${statuses}.`);
  } else if (cell.kind === 'backoff-stopped') {
    detail.push(` Of those, ${cell.deadStops} stopped with no dispatchd process found and ${cell.wedgedStops} with a live process still not ticking fresh.`);
    if (cell.lastUntilMs !== null) detail.push(` Latest recorded backoff deadline: ${new Date(cell.lastUntilMs).toISOString()}.`);
  } else {
    const types = [...cell.excTypes].sort();
    detail.push(` Exception types recorded: ${types.join(', ')}${cell.excOverflow ? ' and more' : ''}.`);
    if (cell.samples.length > 0) {
      detail.push(` Recorded messages: ${cell.samples.map((s) => `'${s}'`).join(', ')}${cell.sampleOverflow ? ', and more' : ''}.`);
    }
  }
  detail.push(coverageNote(truncated, invalidRows, degradedSources, fold));
  return [
    `Phantom's dispatchd stale-selfheal watchdog recurring evidence — ${info.lead(cell)}: ${countsText(cell)} inside the 7-day window.`,
    '',
    `What the journal records: ${detail.join('')}`,
    '',
    EVIDENCE,
    '',
    `Investigate: ${info.investigate} ${NO_CHANGE}`,
  ].join('\n');
}

function cellTitle(cell: SelfhealCell): string {
  return CELL_INFO[cell.kind].title(cell);
}

function selfhealItem(cell: SelfhealCell, repo: string, fold: SelfhealFold, truncated: boolean, invalidRows: number, degradedSources: number): CloudBacklogItem {
  return {
    id: `fleet-selfheal-${sha(`selfheal:${cell.kind}:${cell.key}`)}`,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, fold, truncated, invalidRows, degradedSources),
    area: 'dispatchd-selfheal',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatchd stale-selfheal watchdog journals'
 * recurring adverse verdicts. Total: an unreadable or absent primary
 * verdict log, or any read or fold failure, yields no items rather than
 * throwing into discovery.
 */
export async function selfhealWatchdogBacklogItems(opts: SelfhealItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const journalPath = opts.journalPath ?? join(runsDir, SELFHEAL_LOG_RELATIVE);
    const launchdPath = opts.launchdPath ?? join(runsDir, SELFHEAL_LAUNCHD_LOG_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();

    // The verdict log is the primary journal: missing means the watchdog
    // never ran here (clean), unreadable means unknown — both yield no
    // items. Supplementary generations contribute rows when readable.
    const live = await readLedgerTail(journalPath, SELFHEAL_TAIL_BYTES);
    if (live.state !== 'read' && live.state !== 'missing') return [];
    const prev = await readLedgerTail(`${journalPath}.1`, SELFHEAL_TAIL_BYTES);
    const launchd = await readLedgerTail(launchdPath, SELFHEAL_TAIL_BYTES);
    const launchdPrev = await readLedgerTail(`${launchdPath}.1`, SELFHEAL_TAIL_BYTES);

    const degradedSources = [prev, launchd, launchdPrev]
      .filter((r) => r.state !== 'read' && r.state !== 'missing').length;
    const truncated = (live.state === 'read' && live.truncated === true)
      || (prev.state === 'read' && prev.truncated === true)
      || (launchd.state === 'read' && launchd.truncated === true)
      || (launchdPrev.state === 'read' && launchdPrev.truncated === true);

    const verdictText = `${prev.state === 'read' ? prev.text : ''}\n${live.state === 'read' ? live.text : ''}`;
    const launchdText = `${launchdPrev.state === 'read' ? launchdPrev.text : ''}\n${launchd.state === 'read' ? launchd.text : ''}`;
    const { rows, errors, invalidRows } = parseSelfhealJournals({ verdict: verdictText, launchd: launchdText });
    const folded = foldSelfhealEvidence(rows, errors, { nowMs });

    const items: CloudBacklogItem[] = [];
    for (const cell of folded.cells) {
      items.push(selfhealItem(cell, repo, folded, truncated, invalidRows, degradedSources));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? SELFHEAL_BACKLOG_MAX_ITEMS, SELFHEAL_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
