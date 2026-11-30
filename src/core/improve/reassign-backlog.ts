/**
 * Queued-job lane-reassignment audit journal → self-improvement backlog items.
 *
 * Writer contract (<runs>/queue/reassign.log — the fleet runs directory,
 * ~/.ashlr-runs or $ASHLR_RUNS_DIR):
 *  - reassignQueuedJobs (src/core/fleet/runs-reassign.ts) appends one
 *    `<iso>\t<job>\t<fromLane>\t<toLane>\t<by>\t<reason>` line per
 *    CONFIRMED move — only rows the verified re-read confirmed journal;
 *    'unverified' and skipped rows never reach the log, and an
 *    apply:false plan writes nothing. Callers are `phm job` control
 *    moves (src/core/fleet/job-control.ts), the MCP fleet job tool
 *    (src/core/mcp-native.ts), telegram commands
 *    (src/core/comms/telegram-job-command.ts) and the verse/desktop
 *    fleet-runs surface (src/core/verse/fleet-runs-api.ts) — every row
 *    is a deliberate placement correction, never an automatic reroute
 *    (dispatchd's own reroutes leave no line here).
 *  - `by` is the caller's changedBy scrubbed to printable non-empty
 *    text ≤200 chars ('Phantom fleet reassign' by default); `reason`
 *    is the caller's free-text reason scrubbed the same way and MAY
 *    be empty — the trailing field is still present, so every line
 *    carries exactly six tab-separated fields. The writer's scrub
 *    replaces control bytes with spaces, so `by`/`reason` can never
 *    contain a tab or newline; lane fields come from ready-row and
 *    spec data and are validated here, not trusted.
 *  - The log is opened O_APPEND|O_NOFOLLOW with ownership checks
 *    before any row rewrite — a bad audit sink refuses the whole
 *    reassign, so a recorded move always has its line (or the call
 *    failed before mutating the queue).
 *
 * What a row means: a queued Phantom job sat on the market-resolved
 * fromLane — a spec preferred_lane, a router-queue envelope hint or
 * the lane column — and a person or agent moved it to toLane because
 * that placement was not launching it (held, down, quota-walled,
 * capacity-full, or simply wrong for the work). One move is a normal
 * correction; the same lane needing rescue repeatedly, or the same
 * job being moved over and over, is the fleet's placement machinery
 * failing the same way the lane-capacity journal's holds and churn
 * record for slots.json — evidence that only ever surfaced inside
 * the log itself.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The log is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched. A
 *    missing, unreadable or non-file log yields no items; a truncated
 *    tail is stated as a lower bound and malformed lines are counted,
 *    never guessed.
 *  - Rows count only under the writer's contract: canonical ISO-8601
 *    timestamp, dispatchd job-id shape, lane tokens inside the
 *    lowercase lane charset the market and slots.json use, non-empty
 *    printable `by`, and a `reason` that is empty or printable ≤200.
 *  - Recurring means recorded across days for lanes: a lane-rescue
 *    cell emits at REASSIGN_MIN_ROWS confirmed moves out of one
 *    fromLane across REASSIGN_MIN_DAYS distinct UTC days — the
 *    sibling fleet-evidence convention, so a one-off drain during a
 *    known incident never queues a session. A job-churn cell instead
 *    keys on the job itself: REASSIGN_JOB_MIN_MOVES confirmed moves
 *    of one job id inside the window, or a revisit — the job's
 *    recorded lane chain returning to a lane it already left — at
 *    two moves, because a literal ping-pong needs no day bar to be
 *    churn.
 *  - Healthy outcomes never emit: single corrections below the bars
 *    are the verb working as designed — context only.
 *  - The journal describes this install's queue and carries no
 *    repository column, so like the sibling fleet-evidence feeds,
 *    items emit only when the backlog target's repository name is
 *    'phantom'.
 *  - Tails are scrubbed, flattened and capped before quoting; the
 *    item id hashes the cell identity (kind + lane-or-job +
 *    repository — never the counts, lanes moved to or timestamps),
 *    so a refresh re-derives the same ids and appendUserBacklogItems
 *    adds only what is new.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is lane × job churn. */
export const REASSIGN_BACKLOG_MAX_ITEMS = 8;
const REASSIGN_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const REASSIGN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
const REASSIGN_FUTURE_SKEW_MS = 60_000;
/** Confirmed moves one fromLane needs inside the window before its rescue count recurs. */
export const REASSIGN_MIN_ROWS = 3;
/** Distinct UTC days those moves must span — recurring means recorded across days. */
export const REASSIGN_MIN_DAYS = 2;
/** Confirmed moves one job id needs inside the window before its placement reads as churn. */
export const REASSIGN_JOB_MIN_MOVES = 3;
/**
 * Bounded tail for the log; every writer appends a sub-500-byte line
 * and deliberate lane moves are rare, so 256 KiB retains far more
 * history than the window can use.
 */
const REASSIGN_TAIL_BYTES = 256 * 1024;
/** The fleet's own repository label: the journal describes this install's queue, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text fields are bounded by the writer at 200 chars; quote capped. */
const FIELD_MAX = 200;
/** Reason samples quoted inside one prompt before the rest is summarized. */
const REASON_SAMPLES_MAX = 3;
/** Destination lanes quoted inside one lane-rescue prompt before the rest is summarized. */
const DESTINATION_SAMPLES_MAX = 4;
/** Job ids quoted inside one lane-rescue prompt before the rest is summarized. */
const JOB_SAMPLES_MAX = 3;
/** Move-chain entries quoted inside a job-churn prompt before the rest is summarized. */
const CHAIN_SAMPLES_MAX = 8;
/** The dispatchd job-id shape the writer only ever moves (JOB_ID in runs-reassign.ts). */
const JOB_ID_RE = /^[A-Za-z0-9._-]+$/;
/** The canonical timestamp shape the writer stamps (Date#toISOString). */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/**
 * The lane token shape: lowercase lane ids the market's preferred_lane
 * schema and slots.json lanes share (`^[a-z][a-z0-9-]*$`), widened to
 * allow digits/underscores/dots inside for dispatcher lane spellings.
 * `by`/`reason` are writer-scrubbed printable text; lane fields are
 * queue/spec data, so anything outside this charset is off-contract.
 */
const LANE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ReassignCellKind = 'lane-rescue' | 'job-churn';

export interface ReassignBacklogItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet install only. */
  repo: string;
  /** Runs dir holding queue/reassign.log; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default REASSIGN_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default REASSIGN_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One validated audit line inside the evidence window. */
export interface ReassignRow {
  atMs: number;
  utcDay: string;
  job: string;
  fromLane: string;
  toLane: string;
  /** Recorded actor, scrubbed/flattened/capped — quoted as evidence, never a key. */
  actor: string;
  /** Recorded reason, scrubbed/flattened/capped — quoted as evidence, never a key. */
  reason: string;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Recorded text is free-form caller input already control-scrubbed by the writer: re-scrub secrets, flatten, cap. */
function cleanField(value: string): string {
  const cleaned = scrubSecrets(value).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, FIELD_MAX);
}

/**
 * Pure: validate one audit-log line against the writer's contract.
 * Exactly six tab-separated fields — ISO timestamp, dispatchd job id,
 * from/to lane tokens, non-empty printable actor, empty-or-printable
 * reason ≤200 — or the line is not evidence. Off-contract lines are
 * counted by the journal parse, never guessed.
 */
export function parseReassignLine(line: string): ReassignRow | null {
  const fields = line.split('\t');
  if (fields.length !== 6) return null;
  const iso = fields[0] ?? '';
  const job = fields[1] ?? '';
  const fromLane = fields[2] ?? '';
  const toLane = fields[3] ?? '';
  const by = fields[4] ?? '';
  const reason = fields[5] ?? '';
  if (!ISO_RE.test(iso)) return null;
  const atMs = Date.parse(iso);
  if (!Number.isFinite(atMs)) return null;
  if (!JOB_ID_RE.test(job) || job.length > 200) return null;
  if (!LANE_TOKEN_RE.test(fromLane) || !LANE_TOKEN_RE.test(toLane)) return null;
  // The writer's scrub bounds both text fields at 200 chars and its
  // changedBy fallback keeps `by` non-empty; fromLane === toLane is a
  // legitimate row — the move still rewrites the lane column and spec
  // pin when the market hint already named the target.
  if (by === '' || by.length > FIELD_MAX || reason.length > FIELD_MAX) return null;
  const actor = cleanField(by);
  if (actor === '') return null;
  const cleanedReason = cleanField(reason);
  if (reason.trim() !== '' && cleanedReason === '') return null;
  return {
    atMs, utcDay: utcDayOf(atMs), job, fromLane, toLane,
    actor, reason: cleanedReason,
  };
}

/**
 * Pure: parse journal text into validated rows plus the count of
 * lines that were not on-contract audit lines — malformed shape,
 * foreign tokens and off-contract fields are counted, never guessed.
 */
export function parseReassignJournal(text: string): { rows: ReassignRow[]; invalidRows: number } {
  const rows: ReassignRow[] = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    // No trim(): the trailing tab before an empty `reason` is a real
    // field separator — trimming it would collapse the line to five
    // fields and reject every reason-less move the writer journals.
    const record = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (record === '') continue;
    const row = parseReassignLine(record);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained lines
// ---------------------------------------------------------------------------

interface LaneRescueTally {
  rows: number;
  days: Set<string>;
  /** Distinct job ids moved out of this lane inside the window → move count. */
  jobs: Map<string, number>;
  /** Destination lane → move count. */
  destinations: Map<string, number>;
  actors: Map<string, number>;
  reasons: Map<string, number>;
  firstMs: number;
  lastMs: number;
}

interface JobChurnTally {
  moves: number;
  days: Set<string>;
  /** Ordered in-window moves: [atMs, fromLane, toLane]. */
  chain: [number, string, string][];
  actors: Map<string, number>;
  reasons: Map<string, number>;
  firstMs: number;
  lastMs: number;
}

export interface ReassignFold {
  /** In-window on-contract moves. */
  lines: number;
  /** On-contract lines outside the window — the tail read can reach past it. */
  outsideWindow: number;
  /** Lines that failed the writer's contract. */
  invalidRows: number;
  /** True when the bounded tail dropped older lines — counts are a recorded floor. */
  truncated: boolean;
  /** Per-fromLane tallies — every confirmed move out of a lane. */
  rescues: Map<string, LaneRescueTally>;
  /** Per-job tallies — every confirmed move of one job id. */
  churns: Map<string, JobChurnTally>;
}

/**
 * Pure: fold validated audit rows into per-lane and per-job tallies.
 * Rows outside the window never reach a cell; cell candidacy (the
 * row/day bars for lanes, the move/revisit rule for jobs) is decided
 * at cell time so the tallies stay faithful records.
 */
export function foldReassignRows(
  rows: readonly ReassignRow[],
  opts: { nowMs: number; windowMs?: number; truncated?: boolean; invalidRows?: number },
): ReassignFold {
  const fold: ReassignFold = {
    lines: 0, outsideWindow: 0, invalidRows: opts.invalidRows ?? 0,
    truncated: opts.truncated === true, rescues: new Map(), churns: new Map(),
  };
  const windowMs = opts.windowMs ?? REASSIGN_WINDOW_MS;
  for (const row of rows) {
    if (row.atMs < opts.nowMs - windowMs || row.atMs > opts.nowMs + REASSIGN_FUTURE_SKEW_MS) {
      fold.outsideWindow += 1;
      continue;
    }
    fold.lines += 1;
    let lane = fold.rescues.get(row.fromLane);
    if (lane === undefined) {
      lane = { rows: 0, days: new Set(), jobs: new Map(), destinations: new Map(), actors: new Map(), reasons: new Map(), firstMs: row.atMs, lastMs: row.atMs };
      fold.rescues.set(row.fromLane, lane);
    }
    lane.rows += 1;
    lane.days.add(row.utcDay);
    lane.jobs.set(row.job, (lane.jobs.get(row.job) ?? 0) + 1);
    lane.destinations.set(row.toLane, (lane.destinations.get(row.toLane) ?? 0) + 1);
    lane.actors.set(row.actor, (lane.actors.get(row.actor) ?? 0) + 1);
    if (row.reason !== '') lane.reasons.set(row.reason, (lane.reasons.get(row.reason) ?? 0) + 1);
    lane.firstMs = Math.min(lane.firstMs, row.atMs);
    lane.lastMs = Math.max(lane.lastMs, row.atMs);

    let job = fold.churns.get(row.job);
    if (job === undefined) {
      job = { moves: 0, days: new Set(), chain: [], actors: new Map(), reasons: new Map(), firstMs: row.atMs, lastMs: row.atMs };
      fold.churns.set(row.job, job);
    }
    job.moves += 1;
    job.days.add(row.utcDay);
    job.chain.push([row.atMs, row.fromLane, row.toLane]);
    job.actors.set(row.actor, (job.actors.get(row.actor) ?? 0) + 1);
    if (row.reason !== '') job.reasons.set(row.reason, (job.reasons.get(row.reason) ?? 0) + 1);
    job.firstMs = Math.min(job.firstMs, row.atMs);
    job.lastMs = Math.max(job.lastMs, row.atMs);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

export interface ReassignCell {
  kind: ReassignCellKind;
  /** The cell's lane (lane-rescue) or job id (job-churn). */
  key: string;
  /** In-window adverse moves — out of the lane, or of the job. */
  rows: number;
  /** Sorted distinct UTC days the moves landed on. */
  days: string[];
  /** lane-rescue only: distinct jobs moved out of the lane; job-churn: null. */
  distinctJobs: number | null;
  /** lane-rescue only: sampled job ids moved out, most frequent first. */
  jobs: string[] | null;
  /** lane-rescue only: destination lane tallies, most frequent first. */
  destinations: [string, number][] | null;
  /** job-churn only: the recorded move chain `from->to`, bounded, oldest first. */
  chain: string[] | null;
  /** Actor tally, most frequent first, bounded. */
  actors: [string, number][];
  /** Reason tally (non-empty reasons only), most frequent first, bounded. */
  reasons: [string, number][];
  firstSeen: string | null;
  lastSeen: string | null;
  /** In-window on-contract moves overall — the context denominator. */
  records: number;
  /** In-window moves outside this cell — single corrections and other lanes/jobs. */
  context: number;
  /** Lines that failed the writer's contract inside the retained tail — never counted as evidence. */
  invalidRows: number;
  /** True when the tail read was truncated: counts are a recorded floor. */
  truncated: boolean;
}

const isoOrNull = (ms: number): string | null => new Date(ms).toISOString();

const topEntries = (map: Map<string, number>, max: number): [string, number][] =>
  [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max);

/**
 * True when the job's recorded lane chain revisits a lane it already
 * occupied: a move's toLane that already appeared as an earlier move's
 * fromLane or toLane — the literal ping-pong that needs no day bar.
 */
function hasLaneRevisit(chain: readonly [number, string, string][]): boolean {
  const visited = new Set<string>();
  for (const [, from, to] of chain) {
    if (visited.has(to)) return true;
    visited.add(from);
    visited.add(to);
  }
  return false;
}

/**
 * Pure: recurring cells — a lane-rescue cell emits at the row and day
 * bars per fromLane; a job-churn cell emits per job at the move bar or
 * on a lane revisit at two moves. Sorted by rows desc, then kind, then
 * key for a stable order.
 */
export function reassignCells(fold: ReassignFold): ReassignCell[] {
  const cells: ReassignCell[] = [];
  const base = { records: fold.lines, invalidRows: fold.invalidRows, truncated: fold.truncated };
  for (const [lane, cell] of fold.rescues) {
    if (cell.rows < REASSIGN_MIN_ROWS || cell.days.size < REASSIGN_MIN_DAYS) continue;
    const jobsSample = topEntries(cell.jobs, JOB_SAMPLES_MAX).map(([id]) => id);
    cells.push({
      kind: 'lane-rescue', key: lane, rows: cell.rows, days: [...cell.days].sort(),
      distinctJobs: cell.jobs.size, jobs: jobsSample,
      destinations: topEntries(cell.destinations, DESTINATION_SAMPLES_MAX),
      chain: null,
      actors: topEntries(cell.actors, REASON_SAMPLES_MAX), reasons: topEntries(cell.reasons, REASON_SAMPLES_MAX),
      firstSeen: isoOrNull(cell.firstMs), lastSeen: isoOrNull(cell.lastMs),
      context: fold.lines - cell.rows, ...base,
    });
  }
  for (const [job, cell] of fold.churns) {
    const churn = cell.moves >= REASSIGN_JOB_MIN_MOVES ||
      (cell.moves >= 2 && hasLaneRevisit(cell.chain));
    if (!churn) continue;
    const ordered = [...cell.chain].sort((a, b) => a[0] - b[0]);
    cells.push({
      kind: 'job-churn', key: job, rows: cell.moves, days: [...cell.days].sort(),
      distinctJobs: null, jobs: null, destinations: null,
      chain: ordered.slice(-CHAIN_SAMPLES_MAX).map(([, from, to]) => `${from}->${to}`),
      actors: topEntries(cell.actors, REASON_SAMPLES_MAX), reasons: topEntries(cell.reasons, REASON_SAMPLES_MAX),
      firstSeen: isoOrNull(cell.firstMs), lastSeen: isoOrNull(cell.lastMs),
      context: fold.lines - cell.moves, ...base,
    });
  }
  return cells.sort((a, b) =>
    b.rows - a.rows || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/queue/reassign.log — the fleet queued-job reassignment audit journal reassignQueuedJobs (src/core/fleet/runs-reassign.ts) appends: one `<iso>\\t<job>\\t<fromLane>\\t<toLane>\\t<by>\\t<reason>` line per CONFIRMED move, written only after the verified re-read confirms the ready.tsv rewrite (skipped and \'unverified\' rows never journal, and an apply:false plan writes nothing). Callers are `phm job` control moves (src/core/fleet/job-control.ts), the MCP fleet job tool (src/core/mcp-native.ts), telegram job commands (src/core/comms/telegram-job-command.ts) and the verse/desktop fleet-runs surface (src/core/verse/fleet-runs-api.ts); `by` records the caller\'s changedBy (\'Phantom fleet reassign\' by default) and `reason` its free-text reason, both control-scrubbed and capped at 200 chars with reason allowed empty. fromLane is the market-resolved lane — a spec preferred_lane, a router-queue.md envelope hint or the lane column — so a row means a queued Phantom job sat on a placement that was not launching it and a person or agent moved it. dispatchd\'s own reroutes write no line here: every row is a deliberate correction, and the log\'s guarded O_APPEND|O_NOFOLLOW open refuses the whole reassign when the audit sink is bad, so a recorded move always kept its line.';

const REPRO = 'Reproduce the fold by reading <runs dir>/queue/reassign.log directly, keeping lines of exactly six tab-separated fields — canonical ISO-8601 timestamp, dispatchd job id matching /^[A-Za-z0-9._-]+$/, from/to lane tokens inside /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, non-empty printable actor ≤200 chars, empty-or-printable reason ≤200 — whose timestamp lands inside the window. Lane-rescue cells emit per fromLane at the row/day bars; job-churn cells emit per job at the move bar or on a lane revisit at two moves. Single corrections below the bars are context. The writer and its gates are src/core/fleet/runs-reassign.ts; the queue state it audits lives in <runs>/queue/ready.tsv and <runs>/queue/slots.json.';

const NO_CHANGE = 'If the window has rolled forward, the rescues were deliberate rebalancing during a known incident or quota wall that has since cleared, the churn was planned lane migration, or this checkout is not the fleet install the journal describes — report no-change and name the evidence.';

const KIND_TITLE: Record<ReassignCellKind, string> = {
  'lane-rescue': 'queued jobs keep needing manual rescue off this lane',
  'job-churn': 'one queued job keeps getting moved between lanes',
};

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, 4).join(', ');
  return days.length > 4 ? `${shown} (+${days.length - 4} more)` : shown;
};

const seenText = (cell: ReassignCell): string => {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
};

const truncatedText = (cell: ReassignCell): string =>
  cell.truncated ? ' The bounded tail read dropped older lines, so these counts cover only the retained suffix — a recorded floor, not the full stream.' : '';

const invalidText = (cell: ReassignCell): string =>
  cell.invalidRows > 0 ? ` ${cell.invalidRows} retained line(s) failed the writer's contract and were not counted.` : '';

const actorsText = (cell: ReassignCell): string => {
  if (cell.actors.length === 0) return '';
  const parts = cell.actors.map(([actor, n]) => `${actor} (${n})`);
  return ` Recorded actors: ${parts.join(', ')}.`;
};

const reasonsText = (cell: ReassignCell): string => {
  if (cell.reasons.length === 0) return '';
  const parts = cell.reasons.map(([reason, n]) => `'${reason.slice(0, 80)}'${n > 1 ? ` ×${n}` : ''}`);
  return ` Recorded reasons: ${parts.join('; ')} — quoted as recorded.`;
};

const KIND_FIND: Record<ReassignCellKind, string> = {
  'lane-rescue':
    `Find why lane '{lane}' keeps needing queued-job rescues: each row is one confirmed reassignQueuedJobs move — a person or agent looked at work the market placed on '{lane}' and moved it elsewhere because that placement was not launching it. Start with <runs>/queue/slots.json for the lane's current target and hold state, <runs>/queue/ready.tsv and the parked queue for what kept queueing there, the lane-capacity audit journal's hold/retarget lines for '{lane}' (queue/lane-target-changes.log), and the lane's launch and outcome rows in metrics/jobs.jsonl — empty finishes, launch deaths, quota walls and capacity stalls all strand queued work identically. Check whether the rescues cluster on one job class, repo or spec whose preferred_lane resolves to '{lane}' (work-market.jsonl route_decision rows name the hint), on one actor repeatedly draining the same lane (that actor is compensating for a placement bug), or on hours when '{lane}' was held or down. If the moves were deliberate rebalancing during a known window and the lane has since recovered — report no-change and name the evidence. The reassign writer, the market hint resolution and the lane state are this repository's own; provider quota and host health behind the strandings are owner-side.`,
  'job-churn':
    `Find why job '{job}' keeps getting reassigned: each row is one confirmed lane move for the same queued job — its market-resolved placement kept not launching it, or the spec/envelope's preferred_lane kept resolving somewhere wrong, so operators or agents kept correcting it. Resolve the job id to its ready.tsv row (or its launch/job record in metrics/jobs.jsonl if it has since launched), read the recorded move chain quoted in the evidence, and check the classic loop this verb documents: a spec or router-queue envelope preferred_lane that disagrees with the lane column gets rewritten on each move, so the next market pass can re-pin the old lane and produce exactly this churn — the fix is correcting the spec source, not another reassign. Also check whether the destination lanes were held or down at move time (lane-target-changes.log and slots.json), whether the job's requirements genuinely fit only one lane the market keeps missing, and whether different actors kept moving it (competing controllers). If the moves were a one-off correction that has settled — report no-change and name the evidence. The reassign writer and market hint resolution are this repository's own; provider quota posture is owner-side.`,
};

/** Id-safe fragment: backlog ids admit [A-Za-z0-9._-] only and cap at 120 chars total. */
const idSafe = (value: string, cap: number): string =>
  value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, cap) || 'unknown';

const WINDOW_DAYS = Math.round(REASSIGN_WINDOW_MS / 86_400_000);

function reassignItem(cell: ReassignCell, repo: string): CloudBacklogItem {
  const laneText = cell.kind === 'lane-rescue'
    ? ` — ${cell.rows} confirmed move(s) out of '${cell.key}' across ${cell.days.length} UTC day(s) (${daysText(cell.days)}), touching ${cell.distinctJobs} distinct job(s)${cell.jobs !== null && cell.jobs.length > 0 ? ` (${cell.jobs.join(', ')}${(cell.distinctJobs ?? 0) > cell.jobs.length ? ', …' : ''})` : ''}${cell.destinations !== null && cell.destinations.length > 0 ? `, destinations ${cell.destinations.map(([lane, n]) => `${lane} ×${n}`).join(', ')}` : ''}`
    : ` — ${cell.rows} confirmed move(s) of job '${cell.key}' across ${cell.days.length} UTC day(s) (${daysText(cell.days)}), chain ${cell.chain !== null ? cell.chain.join(' then ') : 'unrecorded'}`;
  const hash = createHash('sha256')
    .update(`reassign:${repo.trim().toLowerCase()}:${cell.kind}:${cell.key}`)
    .digest('hex').slice(0, 16);
  const id = `reassign-${cell.kind}-${idSafe(cell.key, 30)}-${hash}`;
  const prompt = [
    `Phantom's queued-job reassignment journal keeps recording ${KIND_TITLE[cell.kind]}${laneText} inside the ${WINDOW_DAYS}-day window — the self-improvement work this backlog exists for.`,
    '',
    `Each row is one confirmed reassignQueuedJobs audit line.${actorsText(cell)}${reasonsText(cell)}${seenText(cell)} ${cell.records} in-window on-contract move(s) were read; ${cell.context} recorded move(s) stayed below the recurrence bars as context.${truncatedText(cell)}${invalidText(cell)}`,
    '',
    EVIDENCE,
    '',
    KIND_FIND[cell.kind].replaceAll('{lane}', cell.key).replaceAll('{job}', cell.key),
    '',
    NO_CHANGE,
    '',
    REPRO,
  ].join('\n');
  return {
    id,
    title: `Reassign ${cell.key}: ${KIND_TITLE[cell.kind]}`.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: `reassign-${cell.kind}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the queued-job reassignment journal's recurring
 * adverse evidence. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function reassignBacklogItems(opts: ReassignBacklogItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || !CLOUD_REPO_PATTERN.test(repo)) return [];
    // The journal describes this install's queue and carries no
    // repository column — like the sibling fleet-evidence feeds, only
    // the fleet's own repository inherits the items.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    // Same precedence the sibling fleet reads apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(opts.homeDir ?? homedir(), '.ashlr-runs'));
    const ledger = await readLedgerTail(join(runsDir, 'queue', 'reassign.log'), REASSIGN_TAIL_BYTES);
    if (ledger.state !== 'read') return [];
    const parsed = parseReassignJournal(ledger.text);
    const fold = foldReassignRows(parsed.rows, {
      nowMs,
      windowMs: opts.windowMs,
      truncated: ledger.truncated,
      invalidRows: parsed.invalidRows,
    });
    const cells = reassignCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? REASSIGN_BACKLOG_MAX_ITEMS, REASSIGN_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => reassignItem(cell, repo));
  } catch {
    return [];
  }
}
