/**
 * Per-job max-runtime watchdog events → self-improvement backlog items.
 *
 * contrib/mac/dispatchd.py's job_watchdog() (RQ-JOB-MAX-RUNTIME-1) runs
 * every tick over the live launch wrappers: a job whose age — measured
 * from its .dispatched receipt, else its .line — reaches the lane's
 * max_runtime_s (slots.json <lane>.max_runtime_s, else top-level
 * max_runtime_s, else ASHLR_JOB_MAX_RUNTIME_S, else the 7200 s default;
 * 0 disables, nonzero clamps to >= 300 s) gets .rc=124 written once and
 * its launch wrapper's process group SIGTERMed; a group still alive
 * after JOB_KILL_GRACE_S=30 s escalates to SIGKILL, with per-tick retries
 * for identities the first passes could not verify. Every adverse step
 * appends one line through ev() to the runs-ROOT
 * <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> lane=<lane> age=<age>s limit=<limit>s
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> SIGTERM retry
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> SIGKILL
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> escalation-complete group-gone
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> identity-unknown retry
 *   YYYY-MM-DD HH:MM:SS REAP TIMEOUT <job> skip identity-mismatch
 *
 * The kill-decision line is the only shape carrying the lane (and the
 * recorded age/limit it fired at); 'lane=?' is the writer's own marker
 * for a .line record with no lane field. The escalation shapes carry
 * only the job id, so lane attribution is a best-effort join back to
 * the same job's in-window kill rows — a job whose kill row fell outside
 * the retained window simply has no recorded lane, never a guessed one.
 *
 * Until now the whole vocabulary had no reader at all: the sibling
 * worktree-retire fold tails the same journal for the retirement
 * families (WT_KEPT_*, PUBLISH_*, ARCHIVE_*, REAP_SKIP) and explicitly
 * ignores REAP TIMEOUT rows, the dispatchd-health feed reads
 * dispatchd.log's `job_watchdog err` sweep failures on a different
 * stream, and the finish path's exit_code=124 reaches only the
 * per-job empty-finish classifier — so a lane whose jobs kept wedging
 * past the runtime ceiling, escalations that kept needing SIGKILL,
 * process groups that never confirmed dead (the job stays 'live' for
 * slot accounting while _maxruntime_unresolved fails closed), and kill
 * refusals on identity mismatch all looked like ordinary finished jobs
 * between the event rows. reapTimeoutBacklogItems carries the recorded
 * events into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and no
 *    network is touched. A missing, unreadable or oversized-tail-miss
 *    yields no items. The candidate-order trap applies here too: the
 *    planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file dispatchd.py's ev() appends to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling folds
 *    apply), the two-word 'REAP TIMEOUT' event prefix, a job id in the
 *    writer's JID shape, and a suffix inside the closed vocabulary —
 *    the lane kill shape with a bounded lane token ('?' or the lane-id
 *    shape) and non-negative integer age/limit, or one of the four
 *    fixed escalation bodies. Anything else on a REAP TIMEOUT row folds
 *    into the 'unrecognized' cell so pinned-writer drift stays visible
 *    instead of bypassing the fold; timestamped rows that fail the
 *    event shape count as malformed, never guessed.
 *  - Recurring means recorded across distinct jobs and days: a cell
 *    emits only at REAP_TIMEOUT_MIN_JOBS distinct job ids across
 *    REAP_TIMEOUT_MIN_DAYS distinct UTC days inside the window. The
 *    per-tick nature of the escalation shapes makes distinct jobs —
 *    never raw line counts — the recurrence measure: one wedged job
 *    retries 'identity-unknown retry' every tick until its group
 *    verifies gone, and an unverifiable kill re-emits its lane row
 *    each pass, so line counts would let a single stuck job look like a
 *    fleet pattern. 'escalation-complete group-gone' is the designed
 *    resolution path — counted as fold context, never a cell.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatcher and carries no repository column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *    Dedup is downstream: the item id hashes the cell identity (lane
 *    or escalation kind — never counts or timestamps), so a refresh
 *    re-derives the same id while the pattern persists and a quiet
 *    window simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by lane x closed-vocabulary diversity. */
export const REAP_TIMEOUT_MAX_ITEMS = 8;
const REAP_TIMEOUT_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const REAP_TIMEOUT_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (ready-lock, flash-refused, remap, fleet-gap,
 * worktree-retire) read this log at. At the observed dispatch cadence
 * that covers several days of ticks; prompts state any truncation as a
 * lower bound.
 */
export const REAP_TIMEOUT_TAIL_BYTES = 8 * 1024 * 1024;
/** Distinct job ids a cell needs inside the window… */
export const REAP_TIMEOUT_MIN_JOBS = 3;
/** …spread across at least this many distinct UTC days. */
export const REAP_TIMEOUT_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const REAP_TIMEOUT_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: watchdog evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's job-id shape (dispatchd.py JID), bounded for the fold. */
const JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** The stricter prompt-safe job-id shape used for quoted examples. */
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Lane-id shape the sibling folds apply; the writer's own unknown marker '?' is also recorded verbatim. */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLE_JOBS = 3;
/** Distinct limit values quoted per kill cell before the remainder is summarized. */
const MAX_LIMITS = 4;
/** Distinct lane names quoted per escalation cell before the remainder is summarized. */
const MAX_CELL_LANES = 6;

/** The escalation suffixes the writer emits, mirrored from job_watchdog()'s ev() calls. */
export type ReapTimeoutKind =
  | 'sigterm-retry'
  | 'sigkill'
  | 'identity-unknown'
  | 'identity-mismatch'
  | 'unrecognized';

export interface ReapTimeoutItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default REAP_TIMEOUT_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default REAP_TIMEOUT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One recurring max-runtime cell: a lane's kill decisions or one escalation kind's distinct jobs. */
export interface ReapTimeoutCell {
  /** 'lane:<lane>' for kill decisions, 'escalation:<kind>' for the escalation shapes. */
  cellKey: string;
  /** The recorded lane token for kill cells ('?' is the writer's unknown marker); null for escalation cells. */
  lane: string | null;
  /** The escalation kind for escalation cells; null for kill cells. */
  kind: ReapTimeoutKind | null;
  /** Distinct job ids inside the window — the recurring count. */
  jobs: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Total valid rows folded into the cell. */
  rows: number;
  /** Highest recorded job age in seconds on kill rows; null on escalation cells or when none parsed. */
  maxAgeS: number | null;
  /** Sorted distinct recorded limit values on kill cells (raw writer tokens, capped); empty otherwise. */
  limits: string[];
  /** Distinct lane tokens observed through the job→lane join on escalation cells; empty otherwise. */
  lanes: string[];
  /** Up to MAX_EXAMPLE_JOBS prompt-safe job ids. */
  examples: string[];
  /** Up to a few recorded suffix tails on unrecognized cells, scrubbed and capped. */
  suffixSamples: string[];
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface ReapTimeoutFold {
  cells: ReapTimeoutCell[];
  /** Timestamped REAP TIMEOUT rows whose body failed the event/job/suffix contract. */
  malformedLines: number;
  /** Clean-resolution context: rows/jobs/days for 'escalation-complete group-gone' (never a cell). */
  groupGoneRows: number;
  groupGoneJobs: number;
  groupGoneDays: number;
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
 * ready-lock-backlog.ts and the other dispatch-events.log folds apply
 * to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — two passes over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
const KILL_SUFFIX = /^lane=(\S+) age=(\d+)s limit=(\d+)s$/;
const FIXED_SUFFIXES: Readonly<Record<string, ReapTimeoutKind>> = {
  'SIGTERM retry': 'sigterm-retry',
  'SIGKILL': 'sigkill',
  'identity-unknown retry': 'identity-unknown',
  'skip identity-mismatch': 'identity-mismatch',
};

interface ParsedRow {
  ms: number;
  job: string;
  kind: 'kill' | 'group-gone' | ReapTimeoutKind;
  lane: string | null;
  ageS: number | null;
  limitS: string | null;
  suffix: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a watchdog
 * row. Returns null when the line is not a REAP TIMEOUT event at all,
 * 'malformed' when it carries the prefix but fails the writer's body
 * contract, and a ParsedRow otherwise — including 'unrecognized' for a
 * valid job id whose suffix sits outside the closed vocabulary.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  // The event prefix is the two words 'REAP TIMEOUT'; match on the raw
  // remainder so 'REAP TIMEOUTX' or 'REAP_SKIP' stay other families.
  if (!rest.startsWith('REAP TIMEOUT')) return null;
  const after = rest.slice('REAP TIMEOUT'.length);
  if (after !== '' && !after.startsWith(' ')) return null;
  const body = after.startsWith(' ') ? after.slice(1) : '';
  if (body === '') return 'malformed';
  const sp = body.indexOf(' ');
  const job = sp === -1 ? body : body.slice(0, sp);
  const suffix = sp === -1 ? '' : body.slice(sp + 1);
  if (!JOB_ID.test(job)) return 'malformed';
  const kill = KILL_SUFFIX.exec(suffix);
  if (kill !== null) {
    const lane = kill[1]!;
    if (lane !== '?' && !LANE.test(lane)) return 'malformed';
    return { ms, job, kind: 'kill', lane, ageS: Number(kill[2]), limitS: kill[3]!, suffix };
  }
  if (suffix === 'escalation-complete group-gone') {
    return { ms, job, kind: 'group-gone', lane: null, ageS: null, limitS: null, suffix };
  }
  const fixed = FIXED_SUFFIXES[suffix];
  if (fixed !== undefined) {
    return { ms, job, kind: fixed, lane: null, ageS: null, limitS: null, suffix };
  }
  // A REAP TIMEOUT row whose suffix sits outside the writer's closed
  // vocabulary is contract drift — visible as its own cell, never
  // silently dropped and never guessed into a known kind.
  return { ms, job, kind: 'unrecognized', lane: null, ageS: null, limitS: null, suffix };
}

/**
 * Pure: fold one journal tail into per-lane kill cells and per-kind
 * escalation cells. Only REAP TIMEOUT rows inside
 * [nowMs - windowHours, nowMs] count; other event kinds, out-of-window
 * rows and malformed bodies are skipped. Pass one collects the
 * job→lane join from in-window kill rows so escalation cells can quote
 * recorded lane context; pass two folds the cells.
 */
export function foldReapTimeoutEvents(text: string, nowMs: number, windowHours: number): ReapTimeoutFold {
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  const rows: ParsedRow[] = [];
  const fold: ReapTimeoutFold = { cells: [], malformedLines: 0, groupGoneRows: 0, groupGoneJobs: 0, groupGoneDays: 0 };
  const jobLanes = new Map<string, Set<string>>();
  const groupGoneJobs = new Set<string>();
  const groupGoneDays = new Set<string>();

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
    rows.push(parsed);
    if (parsed.kind === 'kill' && parsed.lane !== null) {
      let lanes = jobLanes.get(parsed.job);
      if (lanes === undefined) { lanes = new Set(); jobLanes.set(parsed.job, lanes); }
      lanes.add(parsed.lane);
    }
    if (parsed.kind === 'group-gone') {
      fold.groupGoneRows += 1;
      groupGoneJobs.add(parsed.job);
      groupGoneDays.add(dayOfMs(ms));
    }
  }
  fold.groupGoneJobs = groupGoneJobs.size;
  fold.groupGoneDays = groupGoneDays.size;
  if (rows.length === 0) return fold;

  interface Acc {
    jobs: Set<string>;
    days: Set<string>;
    rows: number;
    maxAgeS: number | null;
    limits: Set<string>;
    lanes: Set<string>;
    examples: string[];
    suffixSamples: string[];
    firstMs: number | null;
    lastMs: number | null;
  }
  const newAcc = (): Acc => ({ jobs: new Set(), days: new Set(), rows: 0, maxAgeS: null, limits: new Set(), lanes: new Set(), examples: [], suffixSamples: [], firstMs: null, lastMs: null });
  const laneCells = new Map<string, Acc>();
  const escCells = new Map<ReapTimeoutKind, Acc>();

  for (const parsed of rows) {
    const ms = parsed.ms;
    const day = dayOfMs(ms);
    if (parsed.kind === 'kill') {
      const lane = parsed.lane!;
      let acc = laneCells.get(lane);
      if (acc === undefined) { acc = newAcc(); laneCells.set(lane, acc); }
      acc.rows += 1;
      acc.jobs.add(parsed.job);
      acc.days.add(day);
      if (parsed.ageS !== null && (acc.maxAgeS === null || parsed.ageS > acc.maxAgeS)) acc.maxAgeS = parsed.ageS;
      if (parsed.limitS !== null && acc.limits.size < MAX_LIMITS) acc.limits.add(parsed.limitS);
      if (SAFE_JOB_ID.test(parsed.job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(parsed.job)) {
        acc.examples.push(parsed.job);
      }
      acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
      acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
      continue;
    }
    if (parsed.kind === 'group-gone') continue; // designed resolution — fold context only, never a cell
    let acc = escCells.get(parsed.kind);
    if (acc === undefined) { acc = newAcc(); escCells.set(parsed.kind, acc); }
    acc.rows += 1;
    acc.jobs.add(parsed.job);
    acc.days.add(day);
    for (const lane of jobLanes.get(parsed.job) ?? []) {
      if (acc.lanes.size < MAX_CELL_LANES) acc.lanes.add(lane);
    }
    if (parsed.kind === 'unrecognized'
        && acc.suffixSamples.length < 3 && !acc.suffixSamples.includes(parsed.suffix)) {
      acc.suffixSamples.push(parsed.suffix === '' ? '(none)' : parsed.suffix.slice(0, 120));
    }
    if (SAFE_JOB_ID.test(parsed.job) && acc.examples.length < MAX_EXAMPLE_JOBS && !acc.examples.includes(parsed.job)) {
      acc.examples.push(parsed.job);
    }
    acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
    acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
  }

  const toCell = (cellKey: string, lane: string | null, kind: ReapTimeoutKind | null, acc: Acc): ReapTimeoutCell => ({
    cellKey,
    lane,
    kind,
    jobs: acc.jobs.size,
    days: acc.days.size,
    rows: acc.rows,
    maxAgeS: acc.maxAgeS,
    limits: [...acc.limits].sort(),
    lanes: [...acc.lanes].sort(),
    examples: acc.examples,
    suffixSamples: acc.suffixSamples,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
  });

  const cells: ReapTimeoutCell[] = [
    ...[...laneCells.entries()].map(([lane, acc]) => toCell(`lane:${lane}`, lane, null, acc)),
    ...[...escCells.entries()].map(([kind, acc]) => toCell(`escalation:${kind}`, null, kind, acc)),
  ];
  fold.cells = cells.sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded watchdog evidence reaches the recurring
 * bars — enough distinct jobs across enough distinct UTC days. Sorted
 * by distinct-job count descending — the hardest patterns first — then
 * row count, then cell key.
 */
export function reapTimeoutCells(fold: ReapTimeoutFold): ReapTimeoutCell[] {
  return fold.cells
    .filter((cell) => cell.jobs >= REAP_TIMEOUT_MIN_JOBS && cell.days >= REAP_TIMEOUT_MIN_DAYS)
    .sort((a, b) => b.jobs - a.jobs || b.rows - a.rows || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each tick, a different stream from queue/dispatch-events.log (planner events). job_watchdog() (RQ-JOB-MAX-RUNTIME-1) emits the REAP TIMEOUT family: a per-job max-runtime kill decision `REAP TIMEOUT <job> lane=<lane> age=<age>s limit=<limit>s` once a launched job\'s age reaches its lane\'s max_runtime_s (slots.json <lane>.max_runtime_s, else top-level max_runtime_s, else ASHLR_JOB_MAX_RUNTIME_S, else 7200 s; 0 disables, nonzero clamps to >= 300 s), then SIGTERM/escalation lines — `SIGTERM retry`, `SIGKILL`, `escalation-complete group-gone`, `identity-unknown retry`, `skip identity-mismatch` — as the launch wrapper\'s process group is verified gone. The .rc=124 write makes the normal finish path reap the job as a timeout so the queue can recut it; _maxruntime_unresolved keeps an unverified job live for slot accounting. The watchdog, the limit resolution, the grace period and the identity checks are pinned, Security-reviewed ops machinery in contrib/mac/dispatchd.py that agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the kills and escalations traced to a deliberate operator state (a lane parked on a long-running seat, a maintenance window, a max_runtime_s retune already landed), they were a one-off host stall, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: ReapTimeoutCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function examplesText(cell: ReapTimeoutCell): string {
  return cell.examples.length === 0 ? '' : ` Example job ids: ${cell.examples.join(', ')}.`;
}

function laneUnknownNote(lane: string): string {
  return lane === '?' ? " The writer recorded lane='?' — the job's .line carried no lane field, so the kill's lane is genuinely unknown, never guessed." : '';
}

function groupGoneNote(fold: ReapTimeoutFold): string {
  if (fold.groupGoneJobs === 0) return '';
  return ` ${fold.groupGoneJobs} distinct job(s) recorded 'escalation-complete group-gone' inside the window (${fold.groupGoneRows} row(s) across ${fold.groupGoneDays} UTC day(s)) — the designed resolution path, counted as context only.`;
}

const KIND_TEXT: Record<ReapTimeoutKind, { what: string; meaning: string; hunt: string }> = {
  'sigterm-retry': {
    what: 'SIGTERM retry escalation rows',
    meaning: 'the watchdog\'s grace-period pass keeps finding pending process identities it could not verify on the first TERM — candidates stay pending in the .maxruntime marker and are re-signalled each tick until a non-pending row supersedes them',
    hunt: 'whether the launch wrappers keep spawning process trees the first identity snapshot cannot see (grandchildren reparented between the snapshot and the TERM), whether read_process_start_time probes keep failing on this host (a procfs/ps regression would make every identity unverifiable), and whether the pending-retry path in the pinned watchdog is spinning on identities that will never resolve — join metrics/jobs.jsonl for the named jobs\' finish rows and lanes',
  },
  sigkill: {
    what: 'SIGKILL escalation rows',
    meaning: 'jobs keep surviving the polite SIGTERM and need the hard kill — the launch wrapper\'s process group ignored the signal or never received it, the worst wedge class the watchdog handles',
    hunt: 'what the killed jobs were doing (hung model calls, dead sockets, uninterruptible sleep — the .log tails and finish exit codes 137/143 in metrics/jobs.jsonl are the evidence), whether one lane or job class dominates the SIGKILL cells, and whether max_runtime_s or the job prompts should change so work finishes before the ceiling — the escalation itself is pinned ops machinery, report never edit',
  },
  'identity-unknown': {
    what: 'identity-unknown retry rows',
    meaning: 'the watchdog keeps recording unresolved process identities after the grace period — group absence is never confirmed, so _maxruntime_unresolved fails closed and the job stays live for slot accounting while the retry line repeats every tick',
    hunt: 'whether process groups genuinely survive SIGKILL (uninterruptible sleep, zombie holders, a leaked grandchild outside the recorded group) or the absence probes keep failing (killpg(pid,0) semantics, PID reuse making a dead group look alive), and whether lane slots are leaking because timed-out jobs never reach a terminal finish — check slots.json lane occupancy against metrics/jobs.jsonl finishes for the named jobs',
  },
  'identity-mismatch': {
    what: 'skip identity-mismatch rows',
    meaning: 'the watchdog keeps refusing to signal process identities whose recorded start time no longer matches — the PID-reuse safety check working as designed, or a stale leader snapshot making jobs un-killable',
    hunt: 'whether the mismatches are genuine PID reuse (the safety gate correctly refusing a stranger\'s process — then the job\'s real group is already gone and the marker should resolve) or stale job_leaders snapshots (dispatchd recorded identities that were never the job\'s — then kills are being refused on live wedged work); the named jobs\' .maxruntime markers under the runs dir and their finish rows distinguish the two',
  },
  unrecognized: {
    what: 'REAP TIMEOUT rows outside the writer\'s vocabulary',
    meaning: 'the pinned dispatcher emitted a suffix no fold recognizes — either contrib/mac/dispatchd.py drifted from the reviewed source or a new event shape landed without a reader',
    hunt: 'diff the live ~/.ashlr-runs/bin/dispatchd.py against contrib/mac/dispatchd.py (the pinned file is installed only through the reviewed path — a live diff means the pin broke), and check whether the recorded suffixes name a new watchdog behavior this repository should fold or an ops-side change that needs Security re-review',
  },
};

function killPrompt(cell: ReapTimeoutCell, fold: ReapTimeoutFold, lowerBound: boolean): string {
  const limitsText = cell.limits.length === 0 ? '' : ` Recorded limit(s): ${cell.limits.slice(0, MAX_LIMITS).map((v) => `${v}s`).join(', ')}${cell.limits.length > MAX_LIMITS ? ' (and more)' : ''}.`;
  const ageText = cell.maxAgeS === null ? '' : ` The oldest recorded kill fired at age=${cell.maxAgeS}s.`;
  return [
    `Phantom's dispatcher keeps killing jobs at the per-job max-runtime limit on lane '${cell.lane}' — ${cell.jobs} distinct job(s) across ${cell.rows} recorded kill row(s) spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each 'REAP TIMEOUT <job> lane=… age=…s limit=…s' row is job_watchdog()'s verdict that a live launch wrapper aged past its lane's max_runtime_s — a live-but-wedged child (dead socket, hung model call) that never writes .rc/.fin and would otherwise leak its lane slot forever. The watchdog writes .rc=124 once and SIGTERMs the process group; the normal finish path then reaps the job as a timeout so the queue can recut it. The lane token is the job's .line lane field — '${cell.lane}'${laneUnknownNote(cell.lane ?? '')}.${ageText}${limitsText}${seenText(cell)}${examplesText(cell)}${groupGoneNote(fold)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring kills before changing anything: whether the lane's jobs legitimately need longer than the recorded limit (a per-lane max_runtime_s in slots.json is operator state this repository only reads — the queue/slot evidence and lane health reports say whether the ceiling is mis-tuned), whether one backend, model or job class keeps wedging (join metrics/jobs.jsonl for the named jobs' finish rows — exit_code 124/137/143 timeouts, their lanes, wall times and outcomes — and the lane's launch logs under the runs dir), whether the same job ids or RQ- prefixes recur (one job retried forever versus many jobs sharing a hang pattern), and whether this repository's routing or job-sizing evidence should keep that work off the ceiling. The watchdog and its limit resolution are pinned ops machinery; what this repository owns is the queue, routing and telemetry code that produces the jobs being killed.`,
    '',
    `If the window has rolled forward, the kills traced to deliberate operator state or a one-off host stall, the limit was already retuned, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function escalationPrompt(cell: ReapTimeoutCell, fold: ReapTimeoutFold, lowerBound: boolean): string {
  const kind = KIND_TEXT[cell.kind ?? 'unrecognized']!;
  const lanesText = cell.lanes.length === 0
    ? ' No lane attribution is recorded — the jobs\' kill rows fell outside the retained window or carried lane=?; the cell is fleet-wide machinery evidence either way.'
    : ` Recorded lanes through the job→lane join: ${cell.lanes.slice(0, MAX_CELL_LANES).join(', ')}${cell.lanes.length > MAX_CELL_LANES ? ' (and more)' : ''}.`;
  const suffixText = cell.kind === 'unrecognized' && cell.suffixSamples.length > 0
    ? ` Recorded suffix sample(s): ${cell.suffixSamples.map((s) => `'${s}'`).join(', ')}.`
    : '';
  return [
    `Phantom's max-runtime watchdog keeps recording ${kind.what} — ${cell.jobs} distinct job(s) across ${cell.rows} row(s) spanning ${cell.days} UTC day(s) inside the window.${lanesText}`,
    '',
    `Each row is dispatchd's job_watchdog() acting on a job already past its runtime ceiling: ${kind.meaning}. The shapes carry only the job id — per-tick retries mean one unresolved job can emit the same kind every tick, so the count above is distinct jobs, never line volume.${seenText(cell)}${examplesText(cell)}${suffixText}${groupGoneNote(fold)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${kind.what.split(' ')[0].toLowerCase()} before changing anything: ${kind.hunt}. The watchdog, its markers and its kill path are pinned ops machinery — report, never edit live; what this repository owns is the jobs ledger, lane/slot accounting, worktree and queue state the watchdog reads, plus every detector that consumes this evidence.`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state or a one-off host stall, the machinery was already fixed or re-pinned, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function reapTimeoutItem(cell: ReapTimeoutCell, fold: ReapTimeoutFold, repo: string, truncated: boolean): CloudBacklogItem {
  const isLane = cell.kind === null;
  const title = (isLane
    ? `Max-runtime kills keep firing on lane '${cell.lane}'`
    : `Max-runtime watchdog keeps recording ${KIND_TEXT[cell.kind!]!.what}`
  ).slice(0, MAX_TITLE_CHARS);
  return {
    id: `fleet-reap-timeout-${sha(`reap-timeout:${cell.cellKey}`)}`,
    title,
    prompt: isLane ? killPrompt(cell, fold, truncated) : escalationPrompt(cell, fold, truncated),
    area: 'dispatch-reap-timeout',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring
 * max-runtime watchdog cells. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function reapTimeoutBacklogItems(opts: ReapTimeoutItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? REAP_TIMEOUT_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, REAP_TIMEOUT_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, REAP_TIMEOUT_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldReapTimeoutEvents(tail.text, nowMs, windowHours);
    const cells = reapTimeoutCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? REAP_TIMEOUT_MAX_ITEMS, REAP_TIMEOUT_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => reapTimeoutItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
