/**
 * Ops-side worktree reaper evidence → self-improvement backlog items.
 *
 * contrib/mac/reap-merged.sh is the pinned ops-side scheduled reaper:
 * it runs on the Mac host outside the self-tick, removes kept job
 * worktrees whose result PR merged or closed (merged mode) and
 * DONE-EMPTY/DONE-NOOP worktrees clean at their recorded base (empty
 * mode), and keeps two journals under <runs>/metrics/:
 *
 *   - reap-events.log — the ev() event log: `YYYY-MM-DD HH:MM:SS
 *     <MSG>` local-time lines. Today its whole vocabulary is
 *     `LOCK_RECLAIMED pid=<pid|none>` (a previous run was still holding
 *     the single-run lock when this one started — the earlier run
 *     crashed, was killed or lost its host mid-reap, leaving kept
 *     worktrees un-reaped until a later run reclaimed the lock) and
 *     `REAP_IDLE_H_REJECTED using=2` (the host's REAP_IDLE_H env
 *     carried a value the script refuses — non-numeric or outside
 *     2..8760 — so every run falls back to the 2h default and
 *     merged-mode reaps run more aggressively than the operator
 *     intended). The WARNING half of each event goes to stderr only;
 *     this log is the durable record.
 *   - reap.jsonl — one JSON row per SUCCESSFUL removal, self-trimmed
 *     to the last 24h on every run: {event: 'reap', job, repo, pr,
 *     state: 'MERGED'|'CLOSED', path, bytes_freed, ts, ts_epoch} for
 *     merged mode and {event: 'reap_empty', job, status, path,
 *     bytes_freed, ts, ts_epoch} for empty mode. The empty-mode status
 *     is the strict done verdict (done_empty or done_noop:<code>)
 *     unless the row carries the ` inferred=12.1` suffix — the
 *     weaker fallback that reaps a worktree on a finished log plus a
 *     clean-at-base scan when no strict status exists.
 *
 * Until now neither journal had any reader in this repository: the
 * sibling in-repo reap's own audit (queue/worktree-reap.jsonl, fed by
 * worktreeReapBacklogItems) covers only the self-tick's removal
 * attempts, while the ops-side reaper's durable records reached
 * nobody — a reaper that keeps dying mid-run, a host env that keeps
 * rejecting the configured idle threshold, or empty-mode reaps that
 * keep landing on the inferred fallback (jobs finishing without a
 * recorded verdict, worktrees reclaimed on weaker evidence) never
 * became work.
 *
 * reapEventsBacklogItems carries both journals into discoverBacklog,
 * so `phm improve discover` and the scheduler's autoDiscover queue
 * them exactly like the sibling fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both journals are read through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or non-file journal yields no
 *    items rather than throwing.
 *  - Recorded rows only. A reap-events.log line counts only when its
 *    local timestamp parses and its message is non-empty; the event
 *    vocabulary is the writer's own (LOCK_RECLAIMED,
 *    REAP_IDLE_H_REJECTED) and anything else folds into the
 *    'unknown-event' cell so contract drift stays visible instead of
 *    silently bypassing the fold. reap.jsonl rows count only when
 *    event, job, timestamp and bytes_freed validate; 'reap' successes
 *    and strict done-status 'reap_empty' rows are the reaper doing
 *    its job and never emit.
 *  - Recurring means recorded and distinct. The log cells emit only
 *    at REAP_EVENT_MIN_ROWS rows across REAP_EVENT_MIN_DAYS distinct
 *    UTC days inside the 7-day window — the fleet's recurring-
 *    evidence convention — so a single crash or one bad env day
 *    never queues a session. The inferred-empty cell cannot use the
 *    days bar honestly: reap.jsonl self-trims to ~24h on every run, so
 *    its retained window can never span two UTC days by construction;
 *    it emits at REAP_INFERRED_MIN_ROWS validated inferred rows inside
 *    the retained tail and the prompt states the self-trim bound.
 *  - Truncation is stated, never hidden. When either bounded tail cut
 *    older bytes, the cell's counts are a lower bound and the prompt
 *    says so (the fleet-controller feed's convention).
 *  - The reaper and both journals are pinned ops machinery
 *    (contrib/mac/reap-merged.sh, Security-reviewed, re-pinned, never
 *    edited live). Items therefore emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply — and their prompts direct
 *    sessions to fix what this repository owns or report no-change
 *    naming pinned/owner-side causes.
 *  - Dedup is downstream. The item id hashes the cell identity (never
 *    the counts or timestamps), so a refresh re-derives the same id
 *    and appendUserBacklogItems adds only what is new; a cell that
 *    recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, recorded detail text is scrubbed,
 *    flattened and capped, and the brief carries the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by the event vocabulary. */
export const REAP_EVENTS_MAX_ITEMS = 8;
const REAP_EVENTS_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const REAP_EVENTS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on log timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt or replayed evidence and never
 * reaches a cell.
 */
export const REAP_EVENTS_FUTURE_SKEW_MS = 60_000;
/** Adverse event rows one recurring log cell needs inside the window… */
export const REAP_EVENT_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const REAP_EVENT_MIN_DAYS = 2;
/**
 * Inferred-empty reap rows one cell needs inside the retained tail.
 * reap.jsonl self-trims to ~24h per run so the days bar cannot apply;
 * three inferred reclaims in the retained window is the recurring
 * signal (the fleet's RECURRING convention applied to the only window
 * the journal honestly keeps).
 */
export const REAP_INFERRED_MIN_ROWS = 3;
/**
 * Bounded tail for reap-events.log: the file is append-only and sparse
 * (two ev() call sites), so 1 MiB covers months of events; truncation
 * is stated as a lower bound when it is not. reap.jsonl self-trims to
 * 24h so 512 KiB holds far more than a day of rows.
 */
export const REAP_EVENTS_TAIL_BYTES = 1024 * 1024;
export const REAP_JOURNAL_TAIL_BYTES = 512 * 1024;
/** Journal paths inside the fleet runs dir (reap-merged.sh's own MET dir). */
const REAP_EVENTS_LOG_RELATIVE = join('metrics', 'reap-events.log');
const REAP_JOURNAL_RELATIVE = join('metrics', 'reap.jsonl');
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name both vocabularies record: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
/** reap-merged.sh's job-id shape (its own case guard on .base basenames). */
const REAP_JOB_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ReapEventKind = 'lock-reclaimed' | 'idle-hours-rejected' | 'unknown-event';

/** One validated event line inside the reap-events.log tail. */
export interface ReapEventRow {
  atMs: number;
  utcDay: string;
  kind: ReapEventKind;
  /** Recorded message detail after the event token, scrubbed/flattened/capped; null when empty. */
  detail: string | null;
}

/** One validated reap_empty row inside the reap.jsonl tail. */
export interface ReapEmptyRow {
  atMs: number;
  job: string;
  /** The recorded status field verbatim-sanitized (done_empty, done_noop:<code>, inferred …). */
  status: string;
  /** True when the status carries the writer's inferred=12.1 fallback tag. */
  inferred: boolean;
  bytesFreed: number | null;
}

export interface ReapEventsItemsOptions {
  /** Backlog target in owner/name form; the journals describe the fleet repo only. */
  repo: string;
  /** Event-log override (default: <runsDir>/metrics/reap-events.log). */
  eventsLogPath?: string;
  /** Reap-journal override (default: <runsDir>/metrics/reap.jsonl). */
  journalPath?: string;
  /** Runs dir for the defaults; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default REAP_EVENTS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: parse reap-events.log text into validated event rows. Only
 * lines whose local timestamp parses and whose message is non-empty
 * survive; the two documented ev() messages map to their kinds and
 * anything else becomes 'unknown-event' so a new writer class or a
 * foreign append stays visible instead of bypassing the fold. Extra
 * fields are ignored for forward compatibility.
 */
export function parseReapEventsLog(text: string): ReapEventRow[] {
  const rows: ReapEventRow[] = [];
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (m === null) continue;
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) continue;
    const body = m[2]!.trim();
    if (body === '') continue;
    let kind: ReapEventKind;
    let detail: string | null = null;
    if (body.startsWith('LOCK_RECLAIMED')) {
      kind = 'lock-reclaimed';
      detail = body.slice('LOCK_RECLAIMED'.length).trim();
    } else if (body.startsWith('REAP_IDLE_H_REJECTED')) {
      kind = 'idle-hours-rejected';
      detail = body.slice('REAP_IDLE_H_REJECTED'.length).trim();
    } else {
      kind = 'unknown-event';
      detail = body;
    }
    const text = detail !== null && detail.trim() !== '' ? fieldText(detail) : null;
    rows.push({ atMs: stamp.ms, utcDay: utcDayOf(stamp.ms), kind, detail: text === '' ? null : text });
  }
  return rows;
}

/**
 * Pure: parse a reap.jsonl tail into validated rows. Only objects
 * whose own fields validate count — event 'reap_empty' (the only
 * quasi-adverse class; 'reap' successes never emit), a
 * worktree-name-shaped job id, a non-empty status, a parseable
 * timestamp inside reach, and a numeric-or-absent bytes_freed.
 * ts_epoch (epoch seconds, the writer's own unambiguous stamp) wins
 * over the ts string; both absent or unparseable drops the row.
 * Malformed lines, foreign events and 'reap' rows are skipped, never
 * guessed.
 */
export function parseReapJournal(text: string): ReapEmptyRow[] {
  const out: ReapEmptyRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['event'] !== 'reap_empty') continue;
    const job = r['job'];
    const status = r['status'];
    if (typeof job !== 'string' || !REAP_JOB_PATTERN.test(job)) continue;
    if (typeof status !== 'string' || status.trim() === '') continue;
    const epoch = r['ts_epoch'];
    let atMs: number | null = null;
    if (typeof epoch === 'number' && Number.isFinite(epoch)) atMs = epoch * 1000;
    else atMs = parseLedgerTs(r['ts']);
    if (atMs === null) continue;
    const freed = r['bytes_freed'];
    const bytesFreed = typeof freed === 'number' && Number.isFinite(freed) ? freed : null;
    const statusText = fieldText(status);
    out.push({
      atMs,
      job,
      status: statusText === '' ? 'unrecorded' : statusText,
      inferred: /\binferred=12\.1\b/.test(statusText) || statusText.startsWith('inferred'),
      bytesFreed,
    });
  }
  return out;
}

/** One recurring log cell's adverse-row track inside the window. */
interface ReapEventTrack {
  rows: number;
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Deduped bounded detail strings, for prompt evidence. */
  details: string[];
}

/**
 * firstMs/lastMs start at the infinities so the first tracked row seeds
 * both; empty tracks never reach a prompt (meetsBar requires rows).
 */
const newTrack = (): ReapEventTrack => ({
  rows: 0,
  days: new Set(),
  firstMs: Number.POSITIVE_INFINITY,
  lastMs: Number.NEGATIVE_INFINITY,
  details: [],
});

function trackRow(track: ReapEventTrack, row: ReapEventRow): void {
  track.rows += 1;
  track.days.add(row.utcDay);
  track.firstMs = Math.min(track.firstMs, row.atMs);
  track.lastMs = Math.max(track.lastMs, row.atMs);
  if (row.detail !== null && !track.details.includes(row.detail) && track.details.length < 3) {
    track.details.push(row.detail);
  }
}

/** The fold's output: one track per event kind. */
export interface ReapEventsFold {
  lockReclaimed: ReapEventTrack;
  idleHoursRejected: ReapEventTrack;
  unknownEvent: ReapEventTrack;
  /** Inferred-status reap_empty rows inside the retained journal tail. */
  inferredEmpty: ReapEmptyRow[];
  /** Total validated reap_empty rows seen, for prompt context. */
  emptyRows: number;
}

/**
 * Pure: fold validated rows into the adverse cells. Event rows outside
 * the window — before its start or past the evaluation time plus the
 * sibling feeds' future skew — contribute nothing. Journal rows are
 * windowed the same way; the self-trimmed file's own bound is stated
 * separately by the caller.
 */
export function foldReapRows(
  events: readonly ReapEventRow[],
  empty: readonly ReapEmptyRow[],
  nowMs: number,
  windowMs: number = REAP_EVENTS_WINDOW_MS,
): ReapEventsFold {
  const fold: ReapEventsFold = {
    lockReclaimed: newTrack(),
    idleHoursRejected: newTrack(),
    unknownEvent: newTrack(),
    inferredEmpty: [],
    emptyRows: 0,
  };
  const windowStart = nowMs - windowMs;
  const until = nowMs + REAP_EVENTS_FUTURE_SKEW_MS;
  for (const row of events) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    const track = row.kind === 'lock-reclaimed' ? fold.lockReclaimed
      : row.kind === 'idle-hours-rejected' ? fold.idleHoursRejected
      : fold.unknownEvent;
    trackRow(track, row);
  }
  for (const row of empty) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    fold.emptyRows += 1;
    if (row.inferred) fold.inferredEmpty.push(row);
  }
  return fold;
}

const WINDOW_DAYS = Math.round(REAP_EVENTS_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const NO_CHANGE = 'If the window has rolled forward, the reaper completed since, the host env was corrected, or the cause is owner-only or pinned ops machinery (the Security-reviewed contrib/mac/reap-merged.sh, its install pin, host launchd scheduling, disk or credentials) — report no-change and name the evidence.';

const EVENTS_EVIDENCE = 'The evidence is metrics/reap-events.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the `YYYY-MM-DD HH:MM:SS <MSG>` event log contrib/mac/reap-merged.sh\'s ev() appends — the pinned ops-side scheduled worktree reaper that removes kept job worktrees whose result PR merged or closed, outside the self-tick\'s own worktrees.ts reap (whose removal attempts journal to queue/worktree-reap.jsonl instead). `LOCK_RECLAIMED` means a previous run was still holding the single-run lock when the next started — it died mid-reap. `REAP_IDLE_H_REJECTED` means the host\'s REAP_IDLE_H env was refused and the 2h default applied. Until now no reader folded this log.';

const JOURNAL_EVIDENCE = 'The evidence is metrics/reap.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the same pinned reaper\'s success journal — one JSON row per removed worktree ({event: reap|reap_empty, job, repo?, pr?, state?, status?, path, bytes_freed, ts, ts_epoch}), self-trimmed to the last 24h on every run. reap_empty status is the strict done verdict (done_empty, done_noop:<code>) unless it carries the ` inferred=12.1` fallback tag. Failures never reach this file — they surface only as SKIP stdout lines and the ephemeral category tally — so its rows are successes by construction; the inferred tag is the one recorded verdict that marks weaker-than-strict evidence. Until now no reader folded this journal.';

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The journal tail was truncated, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (track: ReapEventTrack): string =>
  `first ${new Date(track.firstMs).toISOString()}, last ${new Date(track.lastMs).toISOString()}`;

const detailsText = (track: ReapEventTrack): string =>
  track.details.length === 0
    ? ''
    : ` Recorded detail(s): ${track.details.map((d) => `'${d}'`).join(', ')}.`;

const meetsBar = (track: ReapEventTrack): boolean =>
  track.rows >= REAP_EVENT_MIN_ROWS && track.days.size >= REAP_EVENT_MIN_DAYS;

function lockReclaimedPrompt(track: ReapEventTrack, truncated: boolean): string {
  return [
    `The scheduled ops worktree reaper keeps dying mid-run — every LOCK_RECLAIMED line means a previous reap-merged.sh invocation was still holding its single-run lock when the next run started.`,
    '',
    `Inside the ${WINDOW_DAYS}-day window the log recorded ${track.rows} LOCK_RECLAIMED event(s) across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}).${detailsText(track)}${truncationNote(truncated)}`,
    '',
    EVENTS_EVIDENCE,
    '',
    `A reclaimed lock is the only durable trace of a reaper death: the earlier run crashed, was killed (host sleep, OOM, launchd restart) or lost its host before finishing, and its kept worktrees waited un-reaped until a later run took the lock. Recurrence across days means the death is not a one-off — check the reaper's own per-job logs under queue/run/<job>.reap.log and any launchd/cron wrapper output around the recorded timestamps for the kill or crash signature, whether runs are overlapping (a slow run outliving its schedule), and whether wall/du budgets are pushing runs past their slot. The reaper itself is pinned ops machinery — fix what this repository owns (the worktrees it leaves behind, detectors that read this evidence) or report no-change naming the pinned cause. ${NO_CHANGE}`,
  ].join('\n');
}

function idleHoursRejectedPrompt(track: ReapEventTrack, truncated: boolean): string {
  return [
    `The scheduled ops worktree reaper keeps rejecting the host's configured idle threshold — every run falls back to the 2-hour default.`,
    '',
    `Inside the ${WINDOW_DAYS}-day window the log recorded ${track.rows} REAP_IDLE_H_REJECTED event(s) across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}).${detailsText(track)}${truncationNote(truncated)}`,
    '',
    EVENTS_EVIDENCE,
    '',
    `Each event means the host environment carries a REAP_IDLE_H value the script refuses — non-numeric, or outside the accepted 2..8760 whole-hour range — so merged-mode reaps apply the 2h default every run. If the operator intended a longer idle window, kept worktrees are being reclaimed sooner than configured; if the env is stale leftover, the warning is noise that masks real events in the same log. The env lives on the host (launchd plist or shell profile), which is owner-side — verify which case it is from the recorded detail and report no-change naming the owner-side fix, or fold a detector that surfaces the rejection where operators look if this repository owns such a surface. ${NO_CHANGE}`,
  ].join('\n');
}

function unknownEventPrompt(track: ReapEventTrack, truncated: boolean): string {
  const details = track.details.slice(0, 3).map((d) => `'${d}'`).join(', ');
  const detailBit = details === '' ? 'with no recorded detail' : `with recorded detail(s) ${details}`;
  return [
    `The ops worktree reaper's event log carries lines outside its documented vocabulary — either reap-merged.sh gained an ev() class this feed does not know, or something else writes the file.`,
    '',
    `Inside the ${WINDOW_DAYS}-day window the log recorded ${track.rows} unrecognized event line(s) across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, ${spanText(track)}), ${detailBit}.${truncationNote(truncated)}`,
    '',
    EVENTS_EVIDENCE,
    '',
    `The writer's documented events are LOCK_RECLAIMED and REAP_IDLE_H_REJECTED; anything else means contrib/mac/reap-merged.sh changed (a new ev() class worth folding here) or metrics/reap-events.log is being appended by something else. Read the recorded lines, diff reap-merged.sh against its staged copy under contrib/mac/staged/, and update this feed's vocabulary or the writer — never let an unrecognized event silently bypass the fold. If the lines stop — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function inferredEmptyPrompt(rows: readonly ReapEmptyRow[], emptyRows: number, journalTruncated: boolean, eventsTruncated: boolean): string {
  const jobs = [...new Set(rows.map((r) => r.job))].slice(0, 3);
  const statuses = [...new Set(rows.map((r) => r.status))].slice(0, 3);
  const first = rows.reduce((a, r) => Math.min(a, r.atMs), Number.POSITIVE_INFINITY);
  const last = rows.reduce((a, r) => Math.max(a, r.atMs), Number.NEGATIVE_INFINITY);
  const span = Number.isFinite(first) && Number.isFinite(last)
    ? ` Recorded ${new Date(first).toISOString()} through ${new Date(last).toISOString()}.`
    : '';
  const bound = journalTruncated || eventsTruncated
    ? ' One or both journal tails were truncated, so these counts are a lower bound.'
    : '';
  return [
    `The ops worktree reaper's empty-mode reaps keep landing on the inferred done-status fallback — worktrees are being reclaimed on weaker evidence than a recorded verdict.`,
    '',
    `Inside the retained reap.jsonl window the journal recorded ${rows.length} reap_empty row(s) carrying the \` inferred=12.1\` tag out of ${emptyRows} validated empty-mode reap(s)${span} Status(es): ${statuses.map((s) => `'${s}'`).join(', ')}.${jobs.length > 0 ? ` Example job ids: ${jobs.join(', ')}.` : ''}${bound}`,
    '',
    JOURNAL_EVIDENCE,
    '',
    `The inferred path exists for jobs that finish without a strict done verdict — no RESULT EMPTY publish line and no DONE-NOOP precheck code — and reaps them anyway on a finished log plus a clean-at-base scan. Occasional inferred reaps are the designed fallback; recurrence means either many jobs keep finishing without recorded verdicts (an evidence-capture gap in the finish path the strict classifier reads) or the inference is papering over a classification bug. Check the named jobs' <job>.publish and <job>.log under the runs dir: a missing or truncated RESULT on a genuinely-empty run is a verdict-recording gap worth fixing in this repository's finish/publish path; a run that produced real changes means the inference's clean-at-base check is wrong. The reaper is pinned ops machinery — report no-change naming the pinned cause when the verdict gap is owner-side. ${NO_CHANGE}`,
  ].join('\n');
}

/**
 * Backlog items for the ops-side reaper's recurring adverse evidence,
 * in a fixed cell order. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function reapEventsBacklogItems(opts: ReapEventsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const eventsPath = opts.eventsLogPath ?? join(runsDir, REAP_EVENTS_LOG_RELATIVE);
    const journalPath = opts.journalPath ?? join(runsDir, REAP_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const limit = Math.max(1, Math.min(opts.limit ?? REAP_EVENTS_MAX_ITEMS, REAP_EVENTS_ITEM_HARD_MAX));

    const eventsTail = await readLedgerTail(eventsPath, REAP_EVENTS_TAIL_BYTES);
    const journalTail = await readLedgerTail(journalPath, REAP_JOURNAL_TAIL_BYTES);
    // Each journal is independent evidence: an unreadable one contributes
    // nothing while the other still folds — same totality rule the
    // sibling multi-source feeds apply.
    const events = eventsTail.state === 'read' ? parseReapEventsLog(eventsTail.text) : [];
    const empty = journalTail.state === 'read' ? parseReapJournal(journalTail.text) : [];
    const eventsTruncated = eventsTail.state === 'read' && eventsTail.truncated;
    const journalTruncated = journalTail.state === 'read' && journalTail.truncated;
    const fold = foldReapRows(events, empty, nowMs);

    const items: CloudBacklogItem[] = [];
    const push = (cell: string, key: string, title: string, prompt: string): void => {
      if (items.length >= limit) return;
      const hash = createHash('sha256').update(`reap-events:${cell}:${repo.trim().toLowerCase()}:${key}`).digest('hex').slice(0, 16);
      items.push({
        id: `reap-events-${cell}-${hash}`,
        title: title.slice(0, MAX_TITLE_CHARS),
        prompt,
        area: 'worktree-reap',
        priority: 3,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
    };

    if (meetsBar(fold.lockReclaimed)) {
      push('lock-reclaimed', 'all', 'Scheduled ops worktree reaper keeps dying mid-run (reclaimed locks)', lockReclaimedPrompt(fold.lockReclaimed, eventsTruncated));
    }
    if (meetsBar(fold.idleHoursRejected)) {
      push('idle-hours-rejected', 'all', 'Ops worktree reaper keeps rejecting the host idle-hours setting', idleHoursRejectedPrompt(fold.idleHoursRejected, eventsTruncated));
    }
    if (meetsBar(fold.unknownEvent)) {
      push('unknown-event', 'all', 'Ops worktree reaper event log carries unrecognized events', unknownEventPrompt(fold.unknownEvent, eventsTruncated));
    }
    if (fold.inferredEmpty.length >= REAP_INFERRED_MIN_ROWS) {
      push('inferred-empty', 'all', 'Ops worktree reaper keeps reclaiming empty worktrees on inferred status', inferredEmptyPrompt(fold.inferredEmpty, fold.emptyRows, journalTruncated, eventsTruncated));
    }
    return items;
  } catch {
    return [];
  }
}
