/**
 * Node-capacity sampler ledger → self-improvement backlog items.
 *
 * The launchd job `ai.ashlr.node-capacity-sampler` runs
 * ~/.ashlr-runs/bin/node_capacity_sampler.py every 60 seconds — pinned
 * host-side ops machinery outside this repository — and appends one
 * `ashlr.node-capacity/v1` row per sample to
 * <runs>/ledger/node-capacity.jsonl (rotated by the writer at 50 MB,
 * two rotations kept). Each row records the host block, load and memory
 * readings, the dispatchd lane/session counts read from
 * queue/status.json, the memguard pause verdicts parsed from
 * memguard.log deltas, the PAUSE/PAUSE_LOCAL file presence check, and
 * the macOS kern memory-pressure level. Until now the ledger had no
 * reader at all: `phm node capacity` measures a single instant,
 * `phm fleet vitals` and the console read other ledgers, and the
 * sibling memory-, load-, disk- and controller-pressure folds own
 * different journals — so a dispatchd that kept missing its per-tick
 * status write, a pause switch or memguard verdict that kept holding
 * launches for days, a fleet pinned at its slot caps, or a host under
 * sustained OS-critical memory pressure never became work.
 *
 * nodeCapacityBacklogItems folds the bounded ledger tail into
 * discoverBacklog. Cells key on the recorded verdict — plus the pause
 * file name, the pause cause token, and the recorded host alias — and
 * emit at the sibling recurring bars (NODE_CAPACITY_MIN_SAMPLES
 * adverse samples across NODE_CAPACITY_MIN_DAYS distinct UTC days
 * inside the 7-day window). Covered elsewhere, never re-counted: the
 * swapout-rate ledger owns severe memory-pressure samples and withheld
 * raises, the host-load history owns blocked-launch load attribution,
 * the disk folds own free-space trends, and the controller ledger owns
 * shed decisions — this feed folds only the sampler's own recorded
 * verdicts.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process is
 *    inspected. Missing, non-file or unreadable evidence yields no
 *    items — unknown stays unknown, never a guessed tally.
 *  - Rows count only under the writer's contract: the exact
 *    `ashlr.node-capacity/v1` schema tag, a parseable `ts` inside the
 *    window (rows stamped past the evaluation time plus the sibling
 *    feeds' one-minute future skew never count), and structurally
 *    valid verdict fields. Malformed rows are skipped, never guessed;
 *    fields the writer leaves null contribute no verdict.
 *  - The ledger describes this install's host and carries no
 *    repository column, so items emit only when the backlog's repo
 *    name is the fleet's own.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Dedup is downstream: the item id hashes the cell key and host —
 *    never the counts or timestamps — so a refresh re-derives the same
 *    id while the condition persists and a quiet window simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, recorded pause reasons are scrubbed,
 *    flattened and capped, the writer is named as pinned host-side
 *    ops machinery, and the brief keeps the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells sort deterministically before the cap applies. */
export const NODE_CAPACITY_MAX_ITEMS = 8;
const NODE_CAPACITY_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const NODE_CAPACITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on sample timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt or replayed evidence and never
 * reaches a cell.
 */
export const NODE_CAPACITY_FUTURE_SKEW_MS = 60_000;
/** Adverse samples one cell needs inside the window… */
export const NODE_CAPACITY_MIN_SAMPLES = 3;
/** …spread across at least this many distinct UTC days. */
export const NODE_CAPACITY_MIN_DAYS = 2;
/**
 * Bounded tail for the sampler ledger. At the writer's ~1.2 KB row and
 * 60-second cadence the 7-day window is ~10k rows (~12 MB); 24 MiB
 * covers it with headroom for fatter rows, and truncation is stated as
 * a lower bound when the tail still cuts.
 */
export const NODE_CAPACITY_TAIL_BYTES = 24 * 1024 * 1024;
/** The journal's path inside the fleet runs dir. */
const NODE_CAPACITY_LEDGER_RELATIVE = 'ledger/node-capacity.jsonl';
/** The only schema tag the fold accepts — anything else is not this writer's row. */
const NODE_CAPACITY_SCHEMA = 'ashlr.node-capacity/v1';
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded reason strings quoted inside one prompt before the remainder is summarized. */
const PROMPT_DETAILS_MAX = 3;
/** Pause-file names and cause tokens are writer-shaped identifiers; anything else never keys a cell. */
const PAUSE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PAUSE_CAUSE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Defensive caps on per-row list/object fan-out so one fat row cannot dominate the fold. */
const MAX_PAUSE_FILES = 16;
const MAX_PAUSE_CAUSES = 32;
const MAX_OS_FAMILIES = 8;

export type NodeCapacityKind =
  /** status.json parsed but its mtime was already past the writer's stale bar. */
  | 'status-stale'
  /** status.json missing or unparseable — no status_age_s/status_stale recorded. */
  | 'status-unreadable'
  /** status.json's paused field truthy — dispatchd's launch gate engaged. */
  | 'dispatchd-paused'
  /** A PAUSE/PAUSE_LOCAL switch file present at sample time (sub = file name). */
  | 'pause-file'
  /** memguard.log pause=[...] lines with a non-empty cause list in the interval. */
  | 'memguard-pause'
  /** memguard.log pause_local=[...] lines in the interval. */
  | 'memguard-pause-local'
  /** One recurring cause token inside pause=[...] (sub = cause key). */
  | 'pause-cause'
  /** running_sessions at or above the summed lane targets. */
  | 'slots-over-target'
  /** running_sessions at or above the summed lane hard caps. */
  | 'slots-hard-cap'
  /** macOS kern memory-pressure level recorded critical (4 / 'critical'). */
  | 'os-mem-critical';

/** One validated sampler row inside the ledger tail. */
export interface NodeCapacityRow {
  atMs: number;
  utcDay: string;
  /** Recorded host alias; 'unknown' when absent or outside the identifier shape. */
  host: string;
  /** status.json's recorded age in seconds; null when the writer could not read it. */
  statusAgeS: number | null;
  /** The writer's own stale verdict; null when status.json was unreadable. */
  statusStale: boolean | null;
  /** status.json's paused field: the recorded reason text, 'true', or null. */
  dispatchdPaused: string | null;
  /** Sanitized PAUSE/PAUSE_LOCAL file names present at sample time. */
  pauseFiles: string[];
  /** pause=[...] lines counted in the sample interval (0 when none recorded). */
  pauseEvents: number;
  /** pause_local=[...] lines counted in the sample interval. */
  pauseLocalEvents: number;
  /** Cause tokens inside pause=[...], sanitized key + recorded token count. */
  pauseCauses: Array<{ cause: string; tokens: number }>;
  runningSessions: number | null;
  slotTargetTotal: number | null;
  slotHardCapTotal: number | null;
  /** The OS family's own critical memory-pressure verdict was recorded. */
  osMemCritical: boolean;
}

// ---------------------------------------------------------------------------
// Parse — schema-tagged JSONL rows only, structurally valid fields only
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const nonNegativeOrNull = (value: unknown): number | null => {
  const n = finiteOrNull(value);
  return n !== null && n >= 0 ? n : null;
};

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function hostName(value: unknown): string {
  return typeof value === 'string' && HOST_RE.test(value) ? value : 'unknown';
}

function pausedText(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = fieldText(value);
    return text === '' ? null : text;
  }
  if (value === true) return 'true';
  return null;
}

function pauseFileNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value.slice(0, MAX_PAUSE_FILES)) {
    if (typeof entry !== 'string' || !PAUSE_NAME_RE.test(entry)) continue;
    if (!names.includes(entry)) names.push(entry);
  }
  return names;
}

function pauseCauseList(value: unknown): Array<{ cause: string; tokens: number }> {
  if (!isRecord(value)) return [];
  const out: Array<{ cause: string; tokens: number }> = [];
  for (const [key, count] of Object.entries(value).slice(0, MAX_PAUSE_CAUSES)) {
    if (!PAUSE_CAUSE_RE.test(key)) continue;
    const tokens = finiteOrNull(count);
    if (tokens === null || tokens <= 0) continue;
    out.push({ cause: key, tokens });
  }
  return out;
}

/**
 * The writer's OS-critical verdict: darwin_metrics records
 * kern_memorystatus_vm_pressure_level (its own map marks 4 'critical')
 * and memory_pressure_level_text alongside it. Any os_specific family
 * block carrying either recorded critical verdict counts — other
 * families record an empty spec and simply never fire.
 */
function osMemCritical(value: unknown): boolean {
  if (!isRecord(value)) return false;
  let families = 0;
  for (const spec of Object.values(value)) {
    if (++families > MAX_OS_FAMILIES) break;
    if (!isRecord(spec)) continue;
    if (spec['kern_memorystatus_vm_pressure_level'] === 4) return true;
    if (spec['memory_pressure_level_text'] === 'critical') return true;
  }
  return false;
}

/**
 * Pure: parse ledger text into validated sampler rows. Only lines that
 * parse as JSON objects carrying the exact `ashlr.node-capacity/v1`
 * schema tag and a parseable `ts` survive; rows outside the caller's
 * window are the fold's concern, so every parseable row is returned.
 */
export function parseNodeCapacityLedger(text: string): NodeCapacityRow[] {
  const rows: NodeCapacityRow[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(value) || value['schema'] !== NODE_CAPACITY_SCHEMA) continue;
    const ts = value['ts'];
    if (typeof ts !== 'string') continue;
    const atMs = Date.parse(ts);
    if (!Number.isFinite(atMs)) continue;
    const statusStaleRaw = value['status_stale'];
    const statusStale = statusStaleRaw === true ? true : statusStaleRaw === false ? false : null;
    const statusAgeS = nonNegativeOrNull(value['status_age_s']);
    const pauseEvents = finiteOrNull(value['pause_events']);
    const pauseLocalEvents = finiteOrNull(value['pause_local_events']);
    rows.push({
      atMs,
      utcDay: utcDayOf(atMs),
      host: hostName(value['host']),
      statusAgeS,
      statusStale,
      dispatchdPaused: pausedText(value['dispatchd_paused']),
      pauseFiles: pauseFileNames(value['pause_active']),
      pauseEvents: pauseEvents !== null && pauseEvents > 0 ? pauseEvents : 0,
      pauseLocalEvents: pauseLocalEvents !== null && pauseLocalEvents > 0 ? pauseLocalEvents : 0,
      pauseCauses: pauseCauseList(value['pause_causes']),
      runningSessions: finiteOrNull(value['running_sessions']),
      slotTargetTotal: finiteOrNull(value['slot_target_total']),
      slotHardCapTotal: finiteOrNull(value['slot_hard_cap_total']),
      osMemCritical: osMemCritical(value['os_specific']),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** One recurring verdict cell inside the window. */
export interface NodeCapacityCell {
  kind: NodeCapacityKind;
  /** Pause file name or pause cause key; null for subject-less kinds. */
  sub: string | null;
  /** Recorded host alias the cell belongs to. */
  host: string;
  /** Adverse samples recorded inside the window. */
  samples: number;
  /** Distinct UTC days the samples landed on. */
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Summed recorded counts behind the verdict (pause tokens, pause lines). */
  tokens: number;
  /** Peak status.json age seen on a stale sample, seconds; null otherwise. */
  peakStatusAgeS: number | null;
  /** Peak running_sessions against its recorded bound, for the slot cells. */
  peakRunning: number | null;
  peakBound: number | null;
  /** Deduped bounded reason strings (dispatchd paused text), for prompt evidence. */
  details: string[];
}

/** The fold's output: cells keyed 'kind[:sub]@host'. */
export interface NodeCapacityFold {
  cells: Map<string, NodeCapacityCell>;
}

const cellKey = (kind: NodeCapacityKind, sub: string | null, host: string): string =>
  `${kind}${sub === null ? '' : `:${sub}`}@${host}`;

const newCell = (kind: NodeCapacityKind, sub: string | null, host: string): NodeCapacityCell => ({
  kind, sub, host, samples: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  tokens: 0, peakStatusAgeS: null, peakRunning: null, peakBound: null, details: [],
});

function touchCell(
  fold: NodeCapacityFold,
  kind: NodeCapacityKind,
  sub: string | null,
  host: string,
  row: NodeCapacityRow,
): NodeCapacityCell {
  const key = cellKey(kind, sub, host);
  let cell = fold.cells.get(key);
  if (cell === undefined) {
    cell = newCell(kind, sub, host);
    fold.cells.set(key, cell);
  }
  cell.samples += 1;
  cell.days.add(row.utcDay);
  cell.firstMs = Math.min(cell.firstMs, row.atMs);
  cell.lastMs = Math.max(cell.lastMs, row.atMs);
  return cell;
}

function addDetail(cell: NodeCapacityCell, detail: string | null): void {
  if (detail === null) return;
  const text = fieldText(detail);
  if (text !== '' && !cell.details.includes(text) && cell.details.length < PROMPT_DETAILS_MAX) {
    cell.details.push(text);
  }
}

/**
 * Pure: fold validated rows into per-verdict cells. Rows outside the
 * window — before its start or past the evaluation time plus the
 * sibling feeds' future skew — contribute nothing. A row can feed
 * several cells: one sample may be stale, paused and saturated at
 * once, and each recorded verdict is its own evidence.
 */
export function foldNodeCapacityRows(
  rows: readonly NodeCapacityRow[],
  nowMs: number,
  windowMs: number = NODE_CAPACITY_WINDOW_MS,
): NodeCapacityFold {
  const fold: NodeCapacityFold = { cells: new Map() };
  const windowStart = nowMs - windowMs;
  const until = nowMs + NODE_CAPACITY_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    const host = row.host;

    // status.json liveness: the writer records status_age_s and
    // status_stale together on a successful read; both null means the
    // read itself failed (missing or unparseable file).
    if (row.statusStale === true) {
      const cell = touchCell(fold, 'status-stale', null, host, row);
      if (row.statusAgeS !== null && (cell.peakStatusAgeS === null || row.statusAgeS > cell.peakStatusAgeS)) {
        cell.peakStatusAgeS = row.statusAgeS;
      }
    } else if (row.statusStale === null && row.statusAgeS === null) {
      touchCell(fold, 'status-unreadable', null, host, row);
    }

    if (row.dispatchdPaused !== null) {
      const cell = touchCell(fold, 'dispatchd-paused', null, host, row);
      cell.tokens += 1;
      addDetail(cell, row.dispatchdPaused);
    }

    for (const name of row.pauseFiles) {
      touchCell(fold, 'pause-file', name, host, row);
    }

    if (row.pauseEvents > 0) {
      const cell = touchCell(fold, 'memguard-pause', null, host, row);
      cell.tokens += row.pauseEvents;
    }
    if (row.pauseLocalEvents > 0) {
      const cell = touchCell(fold, 'memguard-pause-local', null, host, row);
      cell.tokens += row.pauseLocalEvents;
    }
    for (const { cause, tokens } of row.pauseCauses) {
      const cell = touchCell(fold, 'pause-cause', cause, host, row);
      cell.tokens += tokens;
    }

    // Slot saturation: pure comparisons of recorded fields — no
    // invented thresholds. running_sessions is the writer's sum over
    // lane running counts; the bounds are its recorded totals.
    if (row.runningSessions !== null && row.slotTargetTotal !== null
      && row.slotTargetTotal > 0 && row.runningSessions >= row.slotTargetTotal) {
      const cell = touchCell(fold, 'slots-over-target', null, host, row);
      if (cell.peakRunning === null || row.runningSessions > cell.peakRunning) {
        cell.peakRunning = row.runningSessions;
        cell.peakBound = row.slotTargetTotal;
      }
    }
    if (row.runningSessions !== null && row.slotHardCapTotal !== null
      && row.slotHardCapTotal > 0 && row.runningSessions >= row.slotHardCapTotal) {
      const cell = touchCell(fold, 'slots-hard-cap', null, host, row);
      if (cell.peakRunning === null || row.runningSessions > cell.peakRunning) {
        cell.peakRunning = row.runningSessions;
        cell.peakBound = row.slotHardCapTotal;
      }
    }

    if (row.osMemCritical) {
      touchCell(fold, 'os-mem-critical', null, host, row);
    }
  }
  return fold;
}

/** Cells meeting the recurring bars, sorted by recorded samples then key — deterministic across refreshes. */
export function nodeCapacityCells(fold: NodeCapacityFold): NodeCapacityCell[] {
  return [...fold.cells.values()]
    .filter((cell) => cell.samples >= NODE_CAPACITY_MIN_SAMPLES && cell.days.size >= NODE_CAPACITY_MIN_DAYS)
    .sort((a, b) => b.samples - a.samples || cellKey(a.kind, a.sub, a.host).localeCompare(cellKey(b.kind, b.sub, b.host)));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

interface KindSpec {
  /** Item title; '{sub}'/'{host}' expand to the cell's key and host. */
  title: string;
  /** Prompt lead sentence. */
  lead: string;
  /** What one adverse sample means, plus where the agent should look. */
  investigate: string;
}

const KINDS: Record<NodeCapacityKind, KindSpec> = {
  'status-stale': {
    title: 'dispatchd status.json keeps arriving stale on {host}',
    lead: 'the node-capacity sampler keeps recording a stale dispatchd status.json',
    investigate: 'Each adverse sample is one 60-second reading where queue/status.json parsed but its mtime was already older than the sampler\'s status_stale_s bar (the writer\'s tunable, 600 s by default) — dispatchd\'s per-tick status write stopped landing while the sampler kept running. dispatchd writes status.json at the end of every tick, so recurring staleness means the daemon is hanging mid-tick, crash-looping between writes, or stopped while its launchd job has not restarted it. Check dispatchd.log\'s last TICK lines against queue/status.json\'s mtime, the tick phases ledger for a stage stuck past its deadline, and the launchd job\'s state; the recorded status_age_s peak shows how far behind the writes fell.',
  },
  'status-unreadable': {
    title: 'dispatchd status.json keeps missing or unreadable on {host}',
    lead: 'the node-capacity sampler keeps failing to read dispatchd\'s status.json',
    investigate: 'Each adverse sample is one 60-second reading where the sampler\'s status.json read raised — the file is absent, unreadable or unparseable, so status_age_s, status_stale, the lane counts and the paused field all recorded null together. dispatchd writes the file atomically at the end of every tick, so recurring unreadable samples mean the daemon has not completed a tick write: never started after a wipe, wedged before its first write, or the queue dir itself is failing. Check whether queue/status.json exists at all, dispatchd.log\'s tail for a tick that never reached the write, and the runs/queue directory\'s writability.',
  },
  'dispatchd-paused': {
    title: 'dispatchd keeps reporting launches paused on {host}',
    lead: 'dispatchd\'s status.json keeps reporting the launch pause engaged',
    investigate: 'Each adverse sample is one 60-second reading whose status.json carried a truthy paused field — the PAUSE file\'s own content line, meaning dispatchd\'s hard launch gate is engaged and no lane launches. Recurring paused readings mean launches have been gated for long stretches; the recorded reason text names what the file says. Confirm the hold is still intended — a stale PAUSE left behind after its cause was fixed silently starves the whole fleet — and if it is, that the recorded reason still matches reality.',
  },
  'pause-file': {
    title: '{sub} keeps holding launches paused on {host}',
    lead: 'a pause switch file keeps being present at sample time',
    investigate: 'Each adverse sample is one 60-second reading where the named pause switch file existed under the runs dir — PAUSE gates every launch, PAUSE_LOCAL gates local-model launches only. The file holds one line: a timestamp then the reasons, written by whoever or whatever placed the hold (memguard for memory pressure, an operator for a manual stop). Recurrence means the hold has persisted across days; read the file for its recorded reason and since-timestamp, confirm the hold is still intended, and check whether the cause it names is fixed — a forgotten hold is fleet capacity lost silently.',
  },
  'memguard-pause': {
    title: 'memguard keeps recording launch-pause events on {host}',
    lead: 'memguard keeps logging non-empty pause verdicts',
    investigate: 'Each adverse sample is one 60-second reading whose interval held at least one memguard.log line with a non-empty pause=[...] cause list — memguard\'s computed global pause verdict firing (the pause_events count sums the lines, and the pause-cause cells name which reasons dominate). Recurrence means launches keep being held by host pressure verdicts; check memguard.log\'s recent lines for the recorded causes — disk free, memory free, swap growth, mem_level, stopped workers — and whether the sibling disk and memory backlogs show the underlying trend still firing.',
  },
  'memguard-pause-local': {
    title: 'memguard keeps recording local-model pause events on {host}',
    lead: 'memguard keeps logging non-empty pause_local verdicts',
    investigate: 'Each adverse sample is one 60-second reading whose interval held at least one memguard.log line with a non-empty pause_local=[...] list — the local-model-only pause firing while cloud lanes stay eligible. Recurrence means local-model launches (omlx and friends) keep being held by host pressure; check memguard.log\'s pause_local causes, which local lanes are starved, and whether the pressure reading is recurring or a stale verdict.',
  },
  'pause-cause': {
    title: 'memguard keeps pausing launches for {sub} on {host}',
    lead: 'memguard keeps recording one pause cause',
    investigate: 'Each adverse sample is one 60-second reading whose pause_causes map carried this cause token — the key half of memguard.log\'s pause=[k=v,...] entries (disk free, mem_free pct, swap_growth rate, mem_level, stopped workers, swap_backstop and friends). The recorded token count sums how often the cause fired inside pause lists across the window. Recurrence for one cause means launches keep being paused for that reason; the sibling disk-, memory- and load-pressure backlogs own the underlying trend evidence — this cell is the pause decision itself, so check whether the named condition is fixed and the pause verdict is stale.',
  },
  'slots-over-target': {
    title: 'fleet running sessions keep exceeding slot targets on {host}',
    lead: 'running sessions keep running at or above the summed lane targets',
    investigate: 'Each adverse sample is one 60-second reading where running_sessions — the writer\'s sum over status.json\'s per-lane running counts — met or exceeded slot_target_total, the summed targets of non-held lanes. Sustained over-target running means demand exceeds the autopilot\'s intended allocation: the fleet is borrowing headroom above plan, which is fine in bursts but recurring means targets are set below real sustainable capacity or demand is genuinely outrunning them. Compare the recorded peak running_sessions against per-lane running_by_lane and hard caps, and check the lane-autopilot and fleet-controller ledgers for why targets sit where they do.',
  },
  'slots-hard-cap': {
    title: 'fleet running sessions keep hitting the hard cap on {host}',
    lead: 'running sessions keep meeting or exceeding the summed lane hard caps',
    investigate: 'Each adverse sample is one 60-second reading where running_sessions met or exceeded slot_hard_cap_total — the summed per-lane hard caps dispatchd enforces. At the cap new launches queue instead of running, so recurring saturation means the fleet is capacity-pinned: work waits while slots stay full. Check per-lane running_by_lane against each lane\'s hard_cap in status.json, whether the pin is sustained or bursty, and which lanes hold the slots — a single lane at cap points at that lane\'s provider or host limits, all lanes at cap points at host capacity.',
  },
  'os-mem-critical': {
    title: 'the OS keeps reporting critical memory pressure on {host}',
    lead: 'the kernel keeps recording critical memory-pressure level',
    investigate: 'Each adverse sample is one 60-second reading whose os_specific block recorded kern_memorystatus_vm_pressure_level 4 — the macOS memorystatus verdict the writer maps to \'critical\' — or the equivalent critical level text. This is the OS\'s own pressure verdict below memguard\'s pause thresholds: sustained critical pressure starves every lane of page cache and invites swap storms even before memguard fires. Check the same rows\' swap_used_mb/swap_total_mb and vm_stat compressor pages, the sibling swapout-rate ledger for the severe-sample fold, and whether the pressure correlates with running_sessions peaks — a host that keeps hitting critical needs its lane targets or workload mix revisited, not another pause.',
  },
};

const EVIDENCE = 'The evidence is ledger/node-capacity.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): one `ashlr.node-capacity/v1` JSON row per 60-second sample from the pinned host-side sampler (the ai.ashlr.node-capacity-sampler launchd job running node_capacity_sampler.py — ops machinery outside this repository, whose contract is the recorded schema). Each row carries the dispatchd status.json read (status_age_s, status_stale, dispatchd_paused, lane running counts, slot targets and hard caps), the memguard.log pause deltas (pause_events, pause_causes, pause_local_events), the PAUSE/PAUSE_LOCAL file presence check, and the OS memory-pressure level. Sibling feeds own the rest of the host picture — the swapout-rate ledger owns severe memory samples and withheld raises, the host-load history owns blocked-launch attribution, the disk folds own free-space trends, and the fleet-controller ledger owns shed decisions — so this feed never re-counts them.';

const NO_CHANGE = 'If the window has rolled forward, the condition was transient and already fixed, the cause is pinned/host-side machinery an agent cannot change (a deliberate operator hold, a host hardware or OS limit), or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(NODE_CAPACITY_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The ledger tail was truncated at the bounded read, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (cell: NodeCapacityCell): string =>
  `first ${new Date(cell.firstMs).toISOString()}, last ${new Date(cell.lastMs).toISOString()}`;

const detailsText = (cell: NodeCapacityCell): string =>
  cell.details.length === 0
    ? ''
    : ` Recorded reason(s): ${cell.details.map((d) => `'${d}'`).join(', ')}.`;

/** Kind-specific recorded-evidence clause; empty when the cell carries none. */
function evidenceText(cell: NodeCapacityCell): string {
  switch (cell.kind) {
    case 'status-stale':
      return cell.peakStatusAgeS === null ? '' : ` Peak recorded status_age_s=${cell.peakStatusAgeS}s.`;
    case 'memguard-pause':
    case 'memguard-pause-local':
      return cell.tokens > 0 ? ` Recorded pause-line total=${cell.tokens}.` : '';
    case 'pause-cause':
      return cell.tokens > 0 ? ` Recorded cause-token total=${cell.tokens}.` : '';
    case 'slots-over-target':
    case 'slots-hard-cap':
      return cell.peakRunning !== null && cell.peakBound !== null
        ? ` Peak recorded running_sessions=${cell.peakRunning} against bound=${cell.peakBound}.`
        : '';
    default:
      return '';
  }
}

function cellPrompt(cell: NodeCapacityCell, truncated: boolean): string {
  const spec = KINDS[cell.kind];
  const subText = cell.sub === null ? '' : ` '${cell.sub}'`;
  const hostText = cell.host === 'unknown' ? '' : ` on host '${cell.host}'`;
  return [
    `${spec.lead}${subText}${hostText}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day sampler window the ledger recorded ${cell.samples} adverse sample(s) across ${cell.days.size} distinct UTC day(s) (${daySpan(cell.firstMs, cell.lastMs)}-day span, ${spanText(cell)}).${evidenceText(cell)}${detailsText(cell)}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the window has rolled forward, the condition was transient and already fixed, the cause is pinned/host-side machinery an agent cannot change, or the evidence does not reproduce — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: NodeCapacityCell, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = KINDS[cell.kind];
  const slug = `${cell.kind}${cell.sub === null ? '' : `-${cell.sub}`}-${cell.host === 'unknown' ? 'unknown-host' : cell.host}`
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = createHash('sha256')
    .update(`node-capacity:${cell.kind}:${cell.sub ?? ''}:${cell.host}:${repo.trim().toLowerCase()}`)
    .digest('hex').slice(0, 16);
  return {
    id: `node-capacity-${slug}-${hash}`,
    title: spec.title.replaceAll('{sub}', cell.sub ?? '').replaceAll('{host}', cell.host).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncated),
    area: 'node-capacity',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface NodeCapacityItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Ledger override (default: <runsDir>/ledger/node-capacity.jsonl). */
  ledgerPath?: string;
  /** Runs dir for the ledger default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default NODE_CAPACITY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the node-capacity sampler ledger's recurring
 * verdict cells, in deterministic order. Total: any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function nodeCapacityBacklogItems(opts: NodeCapacityItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const ledgerPath = opts.ledgerPath ?? join(runsDir, NODE_CAPACITY_LEDGER_RELATIVE);
    const tail = await readLedgerTail(ledgerPath, NODE_CAPACITY_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const fold = foldNodeCapacityRows(parseNodeCapacityLedger(tail.text), nowMs);
    const cells = nodeCapacityCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? NODE_CAPACITY_MAX_ITEMS, NODE_CAPACITY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
