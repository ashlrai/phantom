/**
 * Adaptive-cap backoff receipts → self-improvement backlog items.
 *
 * dispatchd's adaptive concurrency controller (RQ-QUEUE-BATCH-1) —
 * contrib/mac/concurrency.py, imported and ticked from
 * contrib/mac/dispatchd.py — replaces the retired fixed fleet cap with
 * one additive-increase/multiplicative-decrease decision per tick. On
 * every actual adjustment it appends one jobs-ledger row through the
 * same metric() path every other receipt takes:
 *
 *   {"event":"concurrency","from":18,"to":14,
 *    "reason":"backoff load,disk","zones":{"load":"danger",...},"ts":"..."}
 *
 * `reason` is the producer's closed vocabulary: 'bounds' when the
 * operator/env bounds moved the cap, 'raise headroom' for the
 * additive increase, and 'backoff <zones>' for a multiplicative
 * decrease naming the sorted danger signals. `zones` maps each of the
 * eight headroom signals (load, memory_pressure, mem_free, swap, disk,
 * procs, fork, rate_limit) to its ok|warn|danger zone; the raw signal
 * values stay in the pinned controller's own state file and ev() line,
 * never in the ledger row.
 *
 * Until now no reader folded these rows at all: queue/concurrency.json
 * carries only the CURRENT cap (read by metrics/loop-collect and queue
 * admission), and the decision history — when the cap moved, how far,
 * and which pressure signals forced it down — was journaled and
 * dropped. A fleet whose cap keeps getting driven into the floor by
 * recurring danger zones looks like ordinary quiet periods between
 * backoff rows: holds write no rows, raises resume only after the
 * settle gap, and once the cap reaches the floor further backoffs
 * return None and record nothing at all. Recurring backoff cells are
 * the visible half of that story — the fleet repeatedly shedding
 * sessions because host or provider pressure keeps crossing the
 * danger thresholds — and concurrencyCapBacklogItems carries the same
 * tail into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or non-file ledger yields no
 *    items; a truncated tail is stated as a lower bound.
 *  - Rows count only under the writer's contract: the 'concurrency'
 *    event name across the event|type|kind alias set, integer from/to
 *    caps that actually differ, a reason inside the producer's closed
 *    vocabulary ('bounds', 'raise headroom', or 'backoff' plus a
 *    comma-joined subset of the eight signal names), and a zones map
 *    whose keys are signal names and whose values are ok|warn|danger.
 *    A backoff row must name at least one danger zone and its reason
 *    suffix must equal the zones map's danger set exactly — the
 *    producer builds both from the same list, so a row that cannot
 *    keep them consistent is not a receipt this feed recognizes.
 *    Malformed JSON lines are skipped, never guessed.
 *  - Recurring means recorded across days: a cell emits only at
 *    CAP_BACKOFF_MIN_ADJUSTMENTS adjustments across
 *    CAP_BACKOFF_MIN_DAYS distinct UTC days inside the window, so one
 *    bad afternoon never queues a session.
 *  - Only backoff rows form cells: 'bounds' adjustments are
 *    operator/env-driven and 'raise headroom' is the recovery
 *    direction — neither is adverse evidence on its own.
 *  - Fleet machinery only: jobs.jsonl describes this install's
 *    dispatch machinery and carries no per-job repository column, so
 *    items emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream: the item id hashes the cell identity (the
 *    danger-zone signature — never counts or timestamps), so a
 *    refresh re-derives the same id and a recovered cell simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerAtMs, ledgerEventName } from '../fleet/empty-cause.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';

/** Items one call may emit; cells are bounded by danger-zone signature diversity. */
export const CAP_BACKOFF_MAX_ITEMS = 10;
const CAP_BACKOFF_ITEM_HARD_MAX = 25;
/** A cell emits only at this many backoff adjustments inside the window... */
export const CAP_BACKOFF_MIN_ADJUSTMENTS = 3;
/** ...across at least this many distinct UTC days. */
export const CAP_BACKOFF_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const CAP_BACKOFF_WINDOW_HOURS = 168;
/** Newest-bytes bound retained from the append-only jobs ledger — the same tail the sibling jobs-ledger feeds read. */
export const CAP_BACKOFF_LEDGER_LIMIT = 8 * 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: cap evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Reason strings the producer writes verbatim. */
const REASON_BOUNDS = 'bounds';
const REASON_RAISE = 'raise headroom';
const REASON_BACKOFF_PREFIX = 'backoff ';
/**
 * The eight headroom signals concurrency.py's zones() emits, mirrored
 * from the pinned producer. A signal outside this set is not a zone
 * this feed recognizes.
 */
const SIGNAL_NAMES: ReadonlySet<string> = new Set([
  'load', 'memory_pressure', 'mem_free', 'swap', 'disk', 'procs', 'fork', 'rate_limit',
]);
/** The three zone classifications zones() can return. */
const ZONE_VALUES: ReadonlySet<string> = new Set(['ok', 'warn', 'danger']);

export interface CapBackoffItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default CAP_BACKOFF_WINDOW_HOURS). */
  windowHours?: number;
  /** Newest-bytes bound on the jobs-ledger tail (default CAP_BACKOFF_LEDGER_LIMIT). */
  ledgerLimit?: number;
  /** Most items one call emits (default CAP_BACKOFF_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** One recurring backoff cell: a danger-zone signature's adjustments inside the window. */
export interface CapBackoffCell {
  /** Sorted danger-zone signal names the backoff rows recorded — the cell key. */
  zones: string[];
  /** Backoff adjustments recorded inside the window. */
  adjustments: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** Lowest cap `to` any cell row recorded — the deepest the fleet was driven. */
  minTo: number;
  /** Largest single-row cap reduction (from − to) inside the window. */
  maxDrop: number;
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface CapRow {
  kind: 'backoff' | 'other';
  /** Sorted danger-zone names; empty for non-backoff rows. */
  danger: string[];
  from: number;
  to: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate one ledger row under the producer's contract. Returns null
 * when the row is not a usable cap-adjustment receipt: the event name
 * must resolve through the shared dialect to 'concurrency', from/to
 * must be distinct non-negative safe integers, the reason must sit in
 * the producer's closed vocabulary, and the zones map must carry only
 * known signal names with ok|warn|danger values. The timestamp
 * placement is the caller's window check.
 */
function parseCapRow(row: Record<string, unknown>): CapRow | null {
  if (ledgerEventName(row) !== 'concurrency') return null;
  const from = row['from'];
  const to = row['to'];
  if (typeof from !== 'number' || typeof to !== 'number'
      || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)
      || from < 0 || to < 0 || from === to) return null;
  const reason = row['reason'];
  if (typeof reason !== 'string') return null;
  const zonesRaw = row['zones'];
  if (!isPlainObject(zonesRaw)) return null;
  const zones = new Map<string, string>();
  for (const [name, zone] of Object.entries(zonesRaw)) {
    if (!SIGNAL_NAMES.has(name) || typeof zone !== 'string' || !ZONE_VALUES.has(zone)) return null;
    zones.set(name, zone);
  }
  if (zones.size === 0) return null;
  const danger = [...zones.entries()].filter(([, zone]) => zone === 'danger').map(([name]) => name).sort();
  if (reason === REASON_BOUNDS || reason === REASON_RAISE) {
    // Owner-driven clamps and the recovery direction are valid receipts
    // but never adverse cells; keep them out of the fold entirely.
    return { kind: 'other', danger: [], from, to };
  }
  if (!reason.startsWith(REASON_BACKOFF_PREFIX)) return null;
  const named = reason.slice(REASON_BACKOFF_PREFIX.length).split(',');
  if (named.length === 0 || named.some((name) => !SIGNAL_NAMES.has(name))) return null;
  // The producer builds the reason suffix and the danger zones from the
  // same sorted list, so a receipt whose two halves disagree is corrupt.
  if (named.join(',') !== danger.join(',')) return null;
  if (danger.length === 0) return null;
  return { kind: 'backoff', danger, from, to };
}

/**
 * Pure: fold jobs.jsonl text into per-danger-zone-signature cells.
 * Rows are validated under the producer's contract; rows whose
 * timestamp cannot be placed inside [nowMs - windowMs, nowMs] never
 * reach a cell, and non-backoff reasons never form one.
 */
export function foldCapBackoffCells(text: string, nowMs: number, windowMs: number): CapBackoffCell[] {
  const cells = new Map<string, {
    zones: string[];
    adjustments: number;
    days: Set<string>;
    minTo: number;
    maxDrop: number;
    firstMs: number | null;
    lastMs: number | null;
  }>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // Cheap prefilter: cap receipts are a minority of rows.
    if (!line.includes('"concurrency"')) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch { continue; }
    const parsed = parseCapRow(row);
    if (parsed === null || parsed.kind !== 'backoff') continue;
    const ms = ledgerAtMs(row);
    if (ms === null || ms > nowMs || ms < nowMs - windowMs) continue;
    const key = parsed.danger.join('+');
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { zones: parsed.danger, adjustments: 0, days: new Set(), minTo: parsed.to, maxDrop: 0, firstMs: null, lastMs: null };
      cells.set(key, cell);
    }
    cell.adjustments += 1;
    cell.days.add(dayOf(ms));
    cell.minTo = Math.min(cell.minTo, parsed.to);
    cell.maxDrop = Math.max(cell.maxDrop, parsed.from - parsed.to);
    cell.firstMs = cell.firstMs === null ? ms : Math.min(cell.firstMs, ms);
    cell.lastMs = cell.lastMs === null ? ms : Math.max(cell.lastMs, ms);
  }
  return [...cells.values()]
    .map((cell) => ({
      zones: cell.zones,
      adjustments: cell.adjustments,
      days: cell.days.size,
      minTo: cell.minTo,
      maxDrop: cell.maxDrop,
      firstSeen: cell.firstMs === null ? null : new Date(cell.firstMs).toISOString(),
      lastSeen: cell.lastMs === null ? null : new Date(cell.lastMs).toISOString(),
    }))
    .sort((a, b) => b.adjustments - a.adjustments || a.zones.join('+').localeCompare(b.zones.join('+')));
}

const NO_CHANGE = 'If the window has rolled forward, the backoffs were a transient host or provider state that has since settled (the current cap and its recent history are in queue/concurrency.json under the runs dir), the pressure traces to deliberate operator state — a maintenance window, a pinned job mix, an owner-side workload — or owner-only causes like the pinned thresholds themselves, report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the pinned boundary and the folding commands are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): dispatchd appends one {"event":"concurrency","from","to","reason","zones","ts"} row per actual cap adjustment through the same metric() path every other receipt takes — reason \'backoff <zones>\' for multiplicative decreases, \'raise headroom\' for additive increases, \'bounds\' for operator/env clamps. The controller is contrib/mac/concurrency.py (zones(), decide(), backoff()) ticked from contrib/mac/dispatchd.py; queue/concurrency.json under the same runs dir holds the live state — cap, last_change, trouble_cap, zones and the bounded history — which `concurrency.py <path>` or `phm`-side readers can inspect. Those files are pinned, Security-reviewed ops machinery agents never edit live: a threshold that fires too eagerly or a state file that drifted is a finding to report for Security review, never something to weaken, bypass or re-pin from a session.';

/** Per-signal hunt hints: which side of the fleet the pressure evidence points at. */
const SIGNAL_TEXT: Record<string, string> = {
  load: 'host CPU/load pressure',
  memory_pressure: 'macOS memory-pressure level',
  mem_free: 'low free-memory percentage',
  swap: 'swap growth toward its hard stop',
  disk: 'disk free space approaching dispatchd\'s hard stop',
  procs: 'process count near the dispatchd ceiling',
  fork: 'fork()/spawn failures (per-user process limit)',
  rate_limit: 'provider 429/rate-limit hits inside the look-back window',
};

function zonesText(cell: CapBackoffCell): string {
  return cell.zones.map((zone) => `${zone} (${SIGNAL_TEXT[zone] ?? 'unrecognized signal'})`).join(', ');
}

function seenText(cell: CapBackoffCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function capPrompt(cell: CapBackoffCell, truncated: boolean): string {
  return [
    `Phantom's dispatcher keeps shrinking its adaptive fleet cap on ${zonesText(cell)} — ${cell.adjustments} backoff adjustment(s) across the window, driving the cap as low as ${cell.minTo} (largest single drop ${cell.maxDrop}), the self-improvement work this backlog exists for.`,
    '',
    `Each row is the concurrency controller's own verdict that host or provider headroom crossed a danger threshold: decide() classified the tick's signals into zones and backoff() applied the multiplicative decrease, one decision per dispatch tick. Backoff rows only exist while the cap can still fall — once it reaches the configured floor further danger records nothing, so recurring rows mean the fleet is repeatedly shedding sessions under pressure that is not transient.${seenText(cell)}`,
    '',
    EVIDENCE,
    '',
    ...(truncated ? ['The jobs-ledger read is a bounded newest-bytes tail, so these counts are a lower bound — older adjustments may exist beyond the retained window.', ''] : []),
    `Find which side owns the pressure before changing anything: read queue/concurrency.json for the live cap, trouble_cap, last_change and recent history; check whether the named signals reflect real saturation (host load, memory, swap, disk, process or fork pressure — owner-side workload this fleet shares the machine with) or provider rate limiting this repository's lane mix, job shapes or quota posture worsens; and check queue/ready.tsv depth and metrics/work-market.jsonl route_decisions for whether queued work is starving behind the reduced cap. If the thresholds in contrib/mac/concurrency.py fire on signals that are not real danger for this fleet's workload, that calibration lives in pinned ops code — prepare the evidence for Security review, never edit or re-pin it from a session. If the pressure is real and this repository's machinery should respond earlier — lane targets, job admission, the market's lane choice — fix what lives here. ${NO_CHANGE}`,
  ].join('\n');
}

function capItem(cell: CapBackoffCell, repo: string, truncated: boolean): CloudBacklogItem {
  const id = `fleet-cap-backoff-${createHash('sha256').update(`cap-backoff:${cell.zones.join('+')}`).digest('hex').slice(0, 16)}`;
  const title = `Fleet concurrency cap keeps backing off on ${cell.zones.join(' + ')}`
    .slice(0, MAX_TITLE_CHARS);
  return {
    id,
    title,
    prompt: capPrompt(cell, truncated),
    area: 'concurrency-cap',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the jobs ledger's recurring cap-backoff cells.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function concurrencyCapBacklogItems(opts: CapBackoffItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an empty env
    // value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns !== '' ? envRuns : join(home, '.ashlr-runs'));
    const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = await readLedgerTail(jobsPath, opts.ledgerLimit ?? CAP_BACKOFF_LEDGER_LIMIT);
    if (read.state !== 'read') return [];
    const windowMs = (opts.windowHours ?? CAP_BACKOFF_WINDOW_HOURS) * 3_600_000;
    const cells = foldCapBackoffCells(read.text, nowMs, windowMs)
      .filter((cell) => cell.adjustments >= CAP_BACKOFF_MIN_ADJUSTMENTS && cell.days >= CAP_BACKOFF_MIN_DAYS);
    const limit = Math.max(1, Math.min(opts.limit ?? CAP_BACKOFF_MAX_ITEMS, CAP_BACKOFF_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => capItem(cell, repo, read.truncated));
  } catch {
    return [];
  }
}
