/**
 * dispatchd batch-tuning state → self-improvement backlog items.
 *
 * Task batching (RQ-QUEUE-BATCH-1, per-line sessions since
 * RQ-BATCH-SESSIONS-2) groups related ready lines into one RQ-BATCH-*
 * session per repo and code area. After every batch reap,
 * contrib/mac/dispatchd.py feeds the session's per-member outcomes back
 * into batcher.tune (contrib/mac/batcher.py) and persists the result to
 * queue/batch-tuning.json under the runs directory (~/.ashlr-runs or
 * $ASHLR_RUNS_DIR) — one small document written atomically (tmp+rename)
 * under the dispatchd.batch-tuning.v1 schema:
 *
 *   {"schema": "dispatchd.batch-tuning.v1", "lanes": {
 *     "claude": {"size": 2, "updated_at": 1761777600.0, "history": [
 *       {"ts": 1761777600.0, "from": 3, "to": 2, "reason": "timeout", "members": 4},
 *       ... up to the last 20 moves per lane
 *     ]}
 *   }}
 *
 *   - size         the lane's current batch size, always inside
 *                  [MIN_SIZE=2, MAX_SIZE=10] (size_for's own bounds).
 *   - updated_at   epoch seconds of the lane's last tune.
 *   - history[]    one receipt per reaped batch on that lane, oldest
 *                  first, capped at the last 20: ts epoch seconds,
 *                  from/to the size move, reason the tune() verdict,
 *                  members the outcome count the verdict folded.
 *
 * tune() shrinks on a timed-out session, a done+skipped completion
 * ratio under 0.6, or measured batch throughput below single mode
 * (×0.7, floored at MIN_SIZE); it grows on completion ≥0.85 inside the
 * four-hour wall budget (×1.25, capped at MAX_SIZE); anything between
 * holds. The size target feeds dispatchd's launch pick and the
 * status.json `batching.size_target` projection — and until now that
 * was the file's only reader anywhere in src/. The tuner's only lever
 * is size: it cannot take a lane out of BATCH_LANES, change the batch
 * prompt template, or touch member specs. A lane pinned at the floor
 * whose retained history still records adverse reaps is the exhausted-
 * lever case — batching degraded to minimum size and still times out,
 * completes under 60%, or measures slower than single sessions — and
 * nothing folded that pattern into work.
 * batchTuningBacklogItems carries the recorded verdicts into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation exactly like the sibling
 * fleet-evidence feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The file is read once through readLedgerFile's bounded
 *    no-follow read; nothing is written and no network, process or
 *    launchctl is touched. A missing, unreadable, oversized or
 *    non-regular file yields no items — a dispatcher revision that
 *    stopped writing the tuning state, batching switched off
 *    (queue/BATCH_OFF), or a fresh install whose first batch reap has
 *    not landed simply has no evidence.
 *  - The document counts only under the writer's contract: a plain
 *    JSON object (jsave's json.dump shape — never JSONL) with
 *    schema 'dispatchd.batch-tuning.v1' and a lanes map. A lane entry
 *    needs an integer size and a history array; updated_at is
 *    validated when present. Each history row needs epoch-second
 *    timestamps, integer from/to sizes, a reason inside the writer's
 *    closed vocabulary, and a positive member count — and the
 *    direction must agree with the reason family the writer can emit
 *    (timeout and slower-than-single only on non-growing moves, hold
 *    only on level moves, plain completion on any). Malformed lanes
 *    and rows are skipped and counted, never guessed.
 *  - Adverse means the writer's own verdict. A move is adverse when it
 *    shrank the size (to < from) or held at the floor on an adverse
 *    reason — under tune()'s math a level move can only occur pinned
 *    at MIN_SIZE, so level + timeout / slower-than-single /
 *    completion is the floor still failing, while level +
 *    'hold completion' is the designed middle band. Grows are
 *    recovery, never adverse.
 *  - Recurring means recorded across days. A lane emits only at
 *    BATCH_TUNING_MIN_ADVERSE adverse moves inside the retained
 *    7-day window spanning BATCH_TUNING_MIN_DAYS distinct UTC days,
 *    with the lane's latest windowed move still adverse — a grow or
 *    hold as the newest receipt means the tuner recovered or is
 *    holding, and the feed stays silent. The file itself retains only
 *    the last 20 moves per lane, so every count is stated as the
 *    retained tail's floor, never an invented total.
 *  - The writer is managed ops machinery: batcher.py and
 *    dispatchd.py install through fleet/sync.py from this
 *    repository's contrib/mac source after Security review and
 *    re-pin, and agents never edit the live copies. Prompts scope the
 *    fix to what this repository owns — the batch lane set, size
 *    bounds and tune policy in contrib/mac/batcher.py, the session
 *    prompt in contrib/mac/batch_sessions.py, the queue/batches/*.json
 *    manifests and the task_outcome/batch_claim rows in
 *    metrics/jobs.jsonl that carry the same outcomes — and keep
 *    host-level causes named as evidence.
 *  - Dedup is downstream. The item id hashes the lane identity —
 *    never counts, sizes or timestamps — so a refresh re-derives the
 *    same id while the lane stays pinned and adverse, and a recovered
 *    lane simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerFile } from '../router/outcomes.js';

/** The fleet's own repository label: batch machinery is this install's, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The writer's schema literal (batcher.TUNING_SCHEMA). */
export const BATCH_TUNING_SCHEMA = 'dispatchd.batch-tuning.v1';
/** Journal path under the runs dir: queue/batch-tuning.json, the writer's own location. */
export const BATCH_TUNING_RELATIVE = join('queue', 'batch-tuning.json');
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const BATCH_TUNING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The writer's MIN_SIZE (batcher.py): the floor a pinned lane cannot tune below. */
export const BATCH_TUNING_FLOOR_SIZE = 2;
/** The writer's MAX_SIZE (batcher.py): the cap a healthy lane cannot tune above. */
export const BATCH_TUNING_MAX_SIZE = 10;
/** Recurring bar: adverse moves inside the window before a lane earns an item. */
export const BATCH_TUNING_MIN_ADVERSE = 3;
/** Recurring bar: distinct UTC days those adverse moves must span. */
export const BATCH_TUNING_MIN_DAYS = 2;
/** Future-skew allowance on move timestamps, the sibling folds' clock-drift tolerance. */
const BATCH_TUNING_FUTURE_SKEW_MS = 60_000;
/** The document is a few KB at the writer's 20-move cap; anything past this is not its shape. */
const TUNING_MAX_BYTES = 512 * 1024;
/** Lane keys are dispatcher lane names; bound them to the safe-id dialect and a sane count. */
const LANE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_LANES = 64;
/** History rows per lane are capped at 20 by the writer; accept a bounded margin for foreign writers. */
const MAX_MOVES_PER_LANE = 200;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Items one call may emit; lane cells stay well under this. */
export const BATCH_TUNING_MAX_ITEMS = 8;
const BATCH_TUNING_ITEM_HARD_MAX = 25;

const REASON_TIMEOUT = 'timeout';
const REASON_SLOWER = 'batch slower than single';
const REASON_COMPLETION = /^completion \d+\.\d{2}$/;
const REASON_HOLD = /^hold completion \d+\.\d{2}$/;
const ANY_REASON = /^(?:timeout|batch slower than single|completion \d+\.\d{2}|hold completion \d+\.\d{2})$/;

/** One validated tuning move: when the reap landed, which way the size moved, and the writer's verdict. */
export interface BatchTuningMove {
  /** Move timestamp as epoch ms (the writer records epoch seconds). */
  tsMs: number;
  /** Size direction: grew, shrank, or held level (level moves only occur pinned at the floor). */
  direction: 'grow' | 'shrink' | 'level';
  /** The writer's own adverse verdict: a shrink, or a floor-held timeout/slower/low-completion. */
  adverse: boolean;
  /** The recorded reason, inside the writer's closed vocabulary. */
  reason: string;
}

/** A lane's validated tuning state: current size plus its retained move receipts. */
export interface BatchTuningLane {
  size: number;
  moves: BatchTuningMove[];
}

/** The validated document: lane name → tuning state, in the file's own lane order. */
export interface BatchTuningDocument {
  lanes: Array<{ lane: string; state: BatchTuningLane }>;
  /** History rows skipped as malformed (prompt evidence: the tail may undercount). */
  malformedMoves: number;
}

export interface BatchTuningItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding queue/batch-tuning.json; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Tuning document override (default: <runsDir>/queue/batch-tuning.json). */
  tuningPath?: string;
  /** Clock judging the evidence window (default: now). */
  now?: Date;
  /** Most items one call emits (default BATCH_TUNING_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** A lane that cleared the recurring bar: the recorded evidence behind one item. */
export interface BatchTuningCell {
  lane: string;
  /** The lane's recorded current size — always the floor for an emitted cell. */
  size: number;
  /** Adverse moves inside the window. */
  adverse: number;
  /** All validated moves inside the window (adverse + recovery context). */
  windowed: number;
  /** Distinct UTC days the adverse moves span. */
  days: number;
  /** Reason-family tally across the adverse moves. */
  timeouts: number;
  slower: number;
  lowCompletion: number;
  /** First and last adverse move inside the window, epoch ms. */
  firstAdverseMs: number;
  lastAdverseMs: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Epoch seconds → epoch ms, refusing non-finite, non-positive and unit-confused values. */
function epochSecondsToMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const ms = value * 1000;
  // The writer records time.time() seconds; a milliseconds value lands in
  // the far future and a zero/negative one is off-contract. Anything that
  // still parses is left for the window check to place.
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure: classify one history row under the writer's contract. Returns the
 * validated move, or null when the row is off-contract — bad timestamp,
 * non-integer sizes, a reason outside the closed vocabulary, a missing
 * member count, or a direction the writer cannot produce (a grow on an
 * adverse-only reason, a hold reason on a moved size). Off-contract rows
 * are skipped, never guessed.
 */
function parseMove(row: unknown): BatchTuningMove | null {
  if (!isRecord(row)) return null;
  const tsMs = epochSecondsToMs(row['ts']);
  if (tsMs === null) return null;
  const from = row['from'];
  const to = row['to'];
  if (typeof from !== 'number' || typeof to !== 'number'
      || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
      || from < BATCH_TUNING_FLOOR_SIZE || from > BATCH_TUNING_MAX_SIZE
      || to < BATCH_TUNING_FLOOR_SIZE || to > BATCH_TUNING_MAX_SIZE) return null;
  const reason = row['reason'];
  if (typeof reason !== 'string' || !ANY_REASON.test(reason)) return null;
  const members = row['members'];
  if (typeof members !== 'number' || !Number.isSafeInteger(members) || members < 1) return null;
  const direction = to > from ? 'grow' : to < from ? 'shrink' : 'level';
  const isTimeout = reason === REASON_TIMEOUT;
  const isSlower = reason === REASON_SLOWER;
  const isCompletion = REASON_COMPLETION.test(reason);
  const isHold = REASON_HOLD.test(reason);
  // Direction/reason consistency with tune(): timeout and slower-than-single
  // come only from the shrink branch (never a grow), hold only from the hold
  // branch (never a move), plain completion from shrink, grow or a pinned
  // level. A level move on an adverse or completion reason is only
  // emittable pinned at an extreme: the shrink branch floors at MIN_SIZE
  // (adverse), the grow branch caps at MAX_SIZE (healthy).
  if ((isTimeout || isSlower) && direction === 'grow') return null;
  if (isHold && direction !== 'level') return null;
  // A level move on an adverse or completion reason is only emittable
  // pinned at an extreme: the shrink branch floors at MIN_SIZE (adverse),
  // the grow branch caps at MAX_SIZE (healthy, completion only).
  if (direction === 'level' && !isHold && from !== BATCH_TUNING_FLOOR_SIZE
      && !(isCompletion && from === BATCH_TUNING_MAX_SIZE)) return null;
  const adverse = direction === 'shrink'
    || (direction === 'level' && (isTimeout || isSlower || (isCompletion && from === BATCH_TUNING_FLOOR_SIZE)));
  return { tsMs, direction, adverse, reason };
}

/**
 * Pure: validate the document against the writer's contract. jsave emits
 * one JSON object (indent=1, sort_keys), never JSONL; the fold needs the
 * schema literal, a lanes map, and per lane an integer size plus a
 * history array. Lanes with unusable keys, off-type sizes or malformed
 * history shapes are dropped whole; malformed rows inside a kept lane
 * are counted in malformedMoves. Anything off-contract at the top
 * level returns null.
 */
export function parseBatchTuningDocument(text: string): BatchTuningDocument | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!isRecord(doc)) return null;
  if (doc['schema'] !== BATCH_TUNING_SCHEMA) return null;
  const lanesRaw = doc['lanes'];
  if (!isRecord(lanesRaw)) return null;
  const lanes: Array<{ lane: string; state: BatchTuningLane }> = [];
  let malformedMoves = 0;
  for (const [lane, entry] of Object.entries(lanesRaw)) {
    if (lanes.length >= MAX_LANES) break;
    if (!LANE_KEY.test(lane) || !isRecord(entry)) continue;
    const size = entry['size'];
    if (typeof size !== 'number' || !Number.isSafeInteger(size)
        || size < BATCH_TUNING_FLOOR_SIZE || size > BATCH_TUNING_MAX_SIZE) continue;
    const history = entry['history'];
    if (!Array.isArray(history)) continue;
    const updatedAtMs = epochSecondsToMs(entry['updated_at']);
    if (entry['updated_at'] !== undefined && updatedAtMs === null) continue;
    const moves: BatchTuningMove[] = [];
    for (const row of history.slice(0, MAX_MOVES_PER_LANE)) {
      const move = parseMove(row);
      if (move === null) { malformedMoves += 1; continue; }
      moves.push(move);
    }
    lanes.push({ lane, state: { size, moves } });
  }
  return { lanes, malformedMoves };
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Pure: fold a validated document into the lanes that cleared the
 * recurring bar. A lane emits only when its recorded size is the
 * floor, it has at least BATCH_TUNING_MIN_ADVERSE adverse moves inside
 * the window spanning BATCH_TUNING_MIN_DAYS distinct UTC days, and its
 * latest windowed move is still adverse. Moves outside the window —
 * including future stamps past the skew allowance — never reach a
 * cell; they are the retained tail's context, not evidence.
 */
export function batchTuningLaneCells(doc: BatchTuningDocument, nowMs: number): BatchTuningCell[] {
  const windowStart = nowMs - BATCH_TUNING_WINDOW_MS;
  const futureCeil = nowMs + BATCH_TUNING_FUTURE_SKEW_MS;
  const cells: BatchTuningCell[] = [];
  for (const { lane, state } of doc.lanes) {
    if (state.size !== BATCH_TUNING_FLOOR_SIZE) continue;
    const windowed = state.moves
      .map((move, index) => ({ move, index }))
      .filter(({ move }) => move.tsMs >= windowStart && move.tsMs <= futureCeil)
      .sort((a, b) => a.move.tsMs - b.move.tsMs || a.index - b.index);
    if (windowed.length === 0) continue;
    const adverse = windowed.filter(({ move }) => move.adverse);
    if (adverse.length < BATCH_TUNING_MIN_ADVERSE) continue;
    const days = new Set(adverse.map(({ move }) => utcDay(move.tsMs)));
    if (days.size < BATCH_TUNING_MIN_DAYS) continue;
    // Recovery check: the newest windowed receipt decides whether the
    // lane is still failing — a grow or a neutral hold as the latest
    // move means the streak broke.
    if (!windowed[windowed.length - 1]!.move.adverse) continue;
    let timeouts = 0; let slower = 0; let lowCompletion = 0;
    let firstAdverseMs = Number.POSITIVE_INFINITY;
    let lastAdverseMs = 0;
    for (const { move } of adverse) {
      if (move.reason === REASON_TIMEOUT) timeouts += 1;
      else if (move.reason === REASON_SLOWER) slower += 1;
      else lowCompletion += 1;
      firstAdverseMs = Math.min(firstAdverseMs, move.tsMs);
      lastAdverseMs = Math.max(lastAdverseMs, move.tsMs);
    }
    cells.push({
      lane, size: state.size, adverse: adverse.length, windowed: windowed.length,
      days: days.size, timeouts, slower, lowCompletion,
      firstAdverseMs, lastAdverseMs,
    });
  }
  cells.sort((a, b) => b.adverse - a.adverse || a.lane.localeCompare(b.lane));
  return cells;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const iso = (ms: number): string => new Date(ms).toISOString();

function reasonTally(cell: BatchTuningCell): string {
  const parts: string[] = [];
  if (cell.timeouts > 0) parts.push(`${cell.timeouts} timeout${cell.timeouts === 1 ? '' : 's'}`);
  if (cell.slower > 0) parts.push(`${cell.slower} batch-slower-than-single`);
  if (cell.lowCompletion > 0) parts.push(`${cell.lowCompletion} low-completion`);
  return parts.join(', ');
}

function tuningPrompt(cell: BatchTuningCell, malformedMoves: number): string {
  const bound = malformedMoves > 0
    ? ` ${malformedMoves} retained history row${malformedMoves === 1 ? ' was' : 's were'} off-contract and skipped, so every count is a recorded floor.`
    : '';
  return [
    `Phantom's batch tuner has lane '${cell.lane}' pinned at the minimum batch size on repeated adverse outcomes — the fleet's own batching keeps failing even at its floor.`,
    '',
    `The evidence is queue/batch-tuning.json under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR), schema dispatchd.batch-tuning.v1: contrib/mac/dispatchd.py feeds each reaped RQ-BATCH-* session's per-member outcomes into batcher.tune (contrib/mac/batcher.py), which shrinks the lane's size ×0.7 on a timeout, a done+skipped completion ratio under 0.6, or measured batch throughput below single mode — floored at MIN_SIZE 2 — and grows ×1.25 on completion ≥0.85 inside the four-hour wall budget, capped at MAX_SIZE 10. The lane's recorded size is ${cell.size} (the floor) and its retained history shows ${cell.adverse} adverse moves across ${cell.days} distinct UTC days inside the 7-day window (${cell.windowed} validated moves total; ${reasonTally(cell)}), the latest still adverse — first ${iso(cell.firstAdverseMs)}, last ${iso(cell.lastAdverseMs)}.${bound}`,
    '',
    `The tuner's only lever is size: it cannot remove the lane from BATCH_LANES, change the per-line session prompt (contrib/mac/batch_sessions.py), or reshape member specs. A lane at the floor still timing out, completing under 60%, or measuring slower than single sessions is paying batch-session overhead for worse throughput. What this repository owns: the batch lane set, size bounds and tune policy in contrib/mac/batcher.py; the session prompt template in contrib/mac/batch_sessions.py; the per-session manifests in queue/batches/*.json (per-member outcome and reason receipts the reap writes); and the task_outcome/batch_claim rows in metrics/jobs.jsonl carrying the same outcomes — fold those before concluding the tuning file alone is wrong. The writer is managed ops machinery installed from this repository's contrib/mac source through fleet/sync.py after Security review and re-pin; agents never edit the live copies under ~/.ashlr-runs.`,
    '',
    `Find which side owns the degradation before changing anything: check whether the lane's batch sessions keep timing out or under-completing because member specs are wrong for bundling (too-large or too-coupled lines the area grouping should never have batched — batcher.batchable_id and the area_of grouping decide that), because the batch prompt loses per-line context the solo path keeps, or because the lane itself is saturated (compare the lane's single-mode throughput the slower-check measured against its batch rows in metrics/jobs.jsonl). If batches on this lane now complete and the size grew back, the streak was transient — report no-change and name the evidence. If the durable fix is a smaller BATCH_LANES set, different size bounds, or a batch-prompt change, implement it in contrib/mac source and leave Security review and re-pin to the sanctioned path; if the cause is host state or pinned ops behavior this repository does not own, name it for review rather than editing re-pinned files from a session.`,
  ].join('\n');
}

/**
 * Backlog items for lanes whose batch-size tuner is pinned at the floor
 * on recurring adverse outcomes. Total: any read or parse failure
 * yields no items rather than throwing into discovery.
 */
export async function batchTuningBacklogItems(opts: BatchTuningItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const tuningPath = opts.tuningPath ?? join(runsDir, BATCH_TUNING_RELATIVE);

    const read = await readLedgerFile(tuningPath, TUNING_MAX_BYTES);
    if (read.state !== 'read') return [];
    const doc = parseBatchTuningDocument(read.text);
    if (doc === null) return [];
    const cells = batchTuningLaneCells(doc, nowMs);
    if (cells.length === 0) return [];

    const limit = Math.min(Math.max(1, opts.limit ?? BATCH_TUNING_MAX_ITEMS), BATCH_TUNING_ITEM_HARD_MAX);
    const items: CloudBacklogItem[] = [];
    for (const cell of cells.slice(0, limit)) {
      const id = `fleet-batch-tuning-${createHash('sha256').update(`batch-tuning:${cell.lane}`).digest('hex').slice(0, 16)}`;
      items.push({
        id,
        title: `Batch tuner pinned lane '${cell.lane}' at minimum size on repeated adverse outcomes`.slice(0, MAX_TITLE_CHARS),
        prompt: tuningPrompt(cell, doc.malformedMoves),
        area: 'batch-tuning',
        priority: 3,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}
