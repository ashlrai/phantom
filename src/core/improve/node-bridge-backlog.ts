/**
 * Node-bridge pass journal → self-improvement backlog items.
 *
 * The ready.tsv → node-router bridge (src/core/drive/nodes/
 * ready-bridge.ts, driven by runConfiguredNodeBridge in
 * ready-bridge-run.ts) evaluates every ready row against the live node
 * fleet each pass — the daemon's off-tick `node-bridge` job while
 * ~/.ashlr/node-bridge.json exists, plus each manual `phm node bridge`
 * run. Every completed pass now appends one
 * `phantom.node-bridge-pass.v1` row to node-bridge.jsonl under the runs
 * dir's metrics/ (<runsRoot>/metrics/node-bridge.jsonl —
 * $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs):
 *
 *   {v, schema, at, mode, inert, held, liveNodes, rowsTotal, offloaded,
 *    claimed, requeued, completed, lostRace,
 *    reasons: {code: {n, jobs}}, leases: {action: {n, jobs}}}
 *
 * Until this feed the report's only durable trace was the tick phase
 * record's stdout summary — a bounded operational view, never a trend —
 * so a bridge that kept holding passes on a busy dispatcher, refusing
 * the same rows for the same capability or capacity reason across days,
 * or sitting on owner/router-mismatched leases never became work. The
 * journal's writer-side contract (schema, code vocabulary, compaction
 * bounds) lives in src/core/drive/nodes/bridge-pass-journal.ts, a
 * dependency-free leaf this reader imports so writer and reader share
 * one vocabulary.
 *
 * nodeBridgeBacklogItems carries the journal into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it
 * exactly like the sibling fleet-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; rows are validated by their own fields —
 *    the pass schema, a parseable in-window timestamp, the mode union,
 *    known-code membership for inert/held/reason/lease tallies and
 *    job-id-shaped samples — and nothing is written and no network is
 *    touched.
 *  - Missing or unreadable evidence yields no items. An absent,
 *    non-file or unreadable journal reads as no evidence — unknown
 *    stays unknown, never a guessed tally — while a truncated tail
 *    still folds the retained rows with the prompts stating the
 *    counts as lower bounds.
 *  - Silence is evidence only when the pass was due. The daemon
 *    launches the off-tick `node-bridge` job on every resident
 *    maintenance tick while ~/.ashlr/node-bridge.json exists — the
 *    file's presence is the whole gate, so an invalid config still
 *    launches and still journals an inert pass — and every completed
 *    pass, daemon or manual, appends one row. A configured bridge
 *    whose journal shows no on-contract row inside
 *    NODE_BRIDGE_SILENCE_HOURS therefore stopped being recorded, but
 *    only while daemon.json proves a live, ticking daemon: a stopped
 *    or paused daemon, a just-restarted one inside its first few
 *    ticks, or an absent config are all designed silences and never
 *    emit. An unreadable or non-file journal suppresses the check —
 *    cannot-read is unknown, not silent.
 *  - Only adverse signals are cells. Queue-hygiene refusals
 *    (parked_row, invalid_row, invalid_requirements, duplicate_row),
 *    correct-by-design gates (host_bound_job, local_claim_present,
 *    exclusive, local_execution_required, lane_not_remote,
 *    data_class_invalid, data_class_exceeded, needs_invalid,
 *    need_not_routable) and lifecycle noise (aborted holds,
 *    deliberate operator states stopped/bridge-disabled, routine lease
 *    actions) never emit: they are the bridge working as designed, and
 *    the sibling queue/dispatch feeds already own queue hygiene.
 *  - Recurring means sampled, spanning days. A cell emits only at
 *    NODE_BRIDGE_RECURRING_PASSES journal rows carrying the signal
 *    AND NODE_BRIDGE_MIN_DAYS separate UTC days inside the window —
 *    the bridge ticks every few minutes while enabled, so three
 *    passes can be one busy quarter-hour; the two-day bar is the claim,
 *    the same convention the sibling sparse journals apply.
 *  - The evidence carries no repository dimension — it describes this
 *    install's bridge machinery. Items therefore emit only when the
 *    backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dry-run and apply passes fold together: both run the identical
 *    planNodeBridge evaluation; only claiming differs, and the row's
 *    mode field keeps the distinction recorded for anyone reading the
 *    journal directly.
 *  - Dedup is downstream. The item id hashes the cell identity (the
 *    family and code — never the counts or timestamps), so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a quiet window stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, example job ids are journal-validated,
 *    and the brief carries the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN, ashlrHome } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  NODE_BRIDGE_HELD_SET,
  NODE_BRIDGE_INERT_SET,
  NODE_BRIDGE_LEASE_ACTION_SET,
  NODE_BRIDGE_PASS_JOURNAL_SCHEMA,
  NODE_BRIDGE_ROW_REASON_SET,
  isNodeBridgePassCode,
  nodeBridgePassJournalPath,
  type NodeBridgeCodeTally,
} from '../drive/nodes/bridge-pass-journal.js';
import { parseLedgerTs } from '../metrics/loop.js';
import { readLedgerTail } from '../router/outcomes.js';
import { PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS, daemonAliveGate } from './pass-journal-cadence-backlog.js';

/** Items one call may emit; the emit-able vocabulary is ~32 codes, so the cap orders rather than bounds. */
export const NODE_BRIDGE_MAX_ITEMS = 16;
const NODE_BRIDGE_ITEM_HARD_MAX = 25;
/**
 * Journal rows carrying one signal inside the window before it counts
 * as recurring — passes are frequent (every daemon tick while the
 * bridge is enabled), so the bar is about persistence, not volume.
 */
export const NODE_BRIDGE_RECURRING_PASSES = 3;
/**
 * Distinct UTC days those passes must span: a bridge enabled mid-day
 * can sample the same fault every few minutes, so recurrence across
 * days is the claim — the sibling feeds' two-day convention.
 */
export const NODE_BRIDGE_MIN_DAYS = 2;
/**
 * Evidence window: the journal is bounded by its own compaction
 * (~1.5 MiB retained) and only exists while the opt-in bridge runs,
 * so a week gives recurring patterns room without letting stale
 * evidence linger (the sibling feeds' 7-day convention).
 */
export const NODE_BRIDGE_WINDOW_HOURS = 168;
/**
 * Silence bound for the configured-but-dark case: the daemon journals a
 * pass on every resident maintenance tick while node-bridge.json exists
 * (the sibling cadence feed's 24-hour convention — far past any plausible
 * tick gap, close enough to catch a dead journal within a day).
 */
export const NODE_BRIDGE_SILENCE_HOURS = 24;
/**
 * Recent daemon.json ticks proving passes were due while the journal
 * stayed dark. This pass runs every resident tick — not the sibling
 * feed's every-twentieth self-improvement block — so a few ticks in the
 * alive window already prove the bridge should have recorded; the
 * just-restarted edge stays suppressed by requiring more than one.
 */
const NODE_BRIDGE_MIN_RECENT_TICKS = 3;
/** Bounded tail for the pass journal; the writer compacts near 2 MiB so this covers the whole retained file. */
const NODE_BRIDGE_TAIL_BYTES = 4 * 1024 * 1024;
/** The job-id shape the queue mints; anything else is a foreign or corrupt sample. */
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Example job ids quoted per cell inside one prompt. */
const MAX_EXAMPLES = 3;
/** The fleet's own repository label: bridge evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface NodeBridgeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/node-bridge.jsonl; $ASHLR_RUNS_DIR wins when set, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'node-bridge.jsonl'), the writer's own layout). */
  journalPath?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default NODE_BRIDGE_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default NODE_BRIDGE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Bridge config override (default: join(ashlrHome(), 'node-bridge.json') — the daemon's own launch gate). */
  bridgeConfigPath?: string;
  /** ASHLR root holding daemon.json for the liveness read (default: <home>/.ashlr — daemon.json does not honor ASHLR_HOME). */
  ashlrRoot?: string;
  /** Silence bound in hours for the configured-but-dark case (default NODE_BRIDGE_SILENCE_HOURS). */
  silenceHours?: number;
  /** Daemon-liveness override for tests (default: daemon.json ticks[] read through daemonAliveGate). */
  daemonAlive?: () => boolean | Promise<boolean>;
}

/** The four signal families a validated pass row can carry into cells. */
export type NodeBridgeCellFamily = 'inert' | 'held' | 'row' | 'lease';

/** One validated pass row: when it ran, how it ran, and its per-code tallies. */
export interface NodeBridgePassRecord {
  atMs: number;
  mode: 'dry-run' | 'apply';
  inert: string | null;
  held: string | null;
  /** Row-decision reason tallies: code → {n, jobs}. */
  reasons: Map<string, NodeBridgeCodeTally>;
  /** Lease reconcile action tallies: action → {n, jobs}. */
  leases: Map<string, NodeBridgeCodeTally>;
}

/** One recurring-signal cell: the passes carrying it, its occurrences and the recorded detail the prompt quotes. */
export interface NodeBridgeCell {
  family: NodeBridgeCellFamily;
  code: string;
  /** Journal rows (passes) carrying the signal inside the window. */
  passes: number;
  /** Recorded occurrences: row-decisions for 'row', manifest actions for 'lease', passes for 'inert'/'held'. */
  occurrences: number;
  /** Distinct UTC days the carrying passes fall on. */
  days: number;
  /** Up to MAX_EXAMPLES job ids the journal recorded with the signal. */
  jobs: string[];
  /** ISO bounds of the carrying passes; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the journal's bounded tail cut older rows: counts are a lower bound. */
  lowerBound: boolean;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const inWindow = (atMs: number, cutoffMs: number, nowMs: number): boolean =>
  atMs >= cutoffMs && atMs <= nowMs;

function tallyMap(value: unknown, known: ReadonlySet<string>): Map<string, NodeBridgeCodeTally> | null {
  // Absent tallies fold as empty — the writer always emits both fields,
  // so a missing one is a trimmed row, not corrupt evidence; a present
  // non-object is corrupt and skips the row.
  if (value === undefined) return new Map();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = new Map<string, NodeBridgeCodeTally>();
  for (const [code, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!known.has(code)) continue;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const t = raw as Record<string, unknown>;
    if (!Number.isSafeInteger(t['n']) || (t['n'] as number) < 1) continue;
    const jobs = Array.isArray(t['jobs'])
      ? t['jobs'].filter((j): j is string => typeof j === 'string' && JOB_ID_PATTERN.test(j)).slice(0, MAX_EXAMPLES)
      : [];
    out.set(code, { n: t['n'] as number, jobs });
  }
  return out;
}

function countField(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Pure: the emit-worthy rows of a node-bridge.jsonl tail. Only rows
 * whose own fields validate count — the pass schema and version, an
 * in-window timestamp that is not in the future, the mode union,
 * shape-validated pass-level codes and known-code membership for the
 * reason/lease tallies. Foreign schemas, corrupt tallies, malformed
 * JSON, untimestamped and future-stamped rows are all skipped, never
 * guessed.
 */
export function parseNodeBridgePassRows(text: string, cutoffMs: number, nowMs: number): NodeBridgePassRecord[] {
  const out: NodeBridgePassRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['v'] !== 1 || r['schema'] !== NODE_BRIDGE_PASS_JOURNAL_SCHEMA) continue;
    if (r['mode'] !== 'dry-run' && r['mode'] !== 'apply') continue;
    const atMs = parseLedgerTs(r['at']);
    if (atMs === null || !inWindow(atMs, cutoffMs, nowMs)) continue;
    // Pass-level counts are context, not cells: a row missing them is
    // still valid evidence for its tallies, so absence never skips —
    // but a present-and-corrupt count does, since the writer never
    // emits one.
    let corrupt = false;
    for (const key of ['liveNodes', 'rowsTotal', 'offloaded', 'claimed', 'requeued', 'completed', 'lostRace']) {
      if (r[key] !== undefined && countField(r[key]) === null) { corrupt = true; break; }
    }
    if (corrupt) continue;
    // inert/held are shape-validated only: the writer records any
    // well-formed code (a newer build's code is still evidence for the
    // tallies), and emitWorthy gates membership in the known vocabulary
    // — an unknown pass-level code never emits but never poisons the
    // row's reason/lease evidence either.
    const inert = r['inert'];
    const held = r['held'];
    if (inert !== null && !isNodeBridgePassCode(inert)) continue;
    if (held !== null && !isNodeBridgePassCode(held)) continue;
    const reasons = tallyMap(r['reasons'], NODE_BRIDGE_ROW_REASON_SET);
    const leases = tallyMap(r['leases'], NODE_BRIDGE_LEASE_ACTION_SET);
    if (reasons === null || leases === null) continue;
    out.push({ atMs, mode: r['mode'], inert: inert as string | null, held: held as string | null, reasons, leases });
  }
  return out;
}

/**
 * Pure: fold validated pass rows into per-signal cells. A pass
 * contributes once per signal it carries — inert and held are
 * pass-level (one occurrence each), reason codes count their recorded
 * row-decisions, lease actions their recorded manifests — and the day
 * span describes the passes, not the individual rows.
 */
export function foldNodeBridgeCells(
  passes: readonly NodeBridgePassRecord[],
  lowerBound = false,
): NodeBridgeCell[] {
  interface Acc {
    family: NodeBridgeCellFamily;
    code: string;
    passes: number;
    occurrences: number;
    days: Set<string>;
    jobs: string[];
    firstMs: number;
    lastMs: number;
  }
  const cells = new Map<string, Acc>();
  const cellFor = (family: NodeBridgeCellFamily, code: string, atMs: number): Acc => {
    const key = `${family}:${code}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { family, code, passes: 0, occurrences: 0, days: new Set(), jobs: [], firstMs: atMs, lastMs: atMs };
      cells.set(key, cell);
    }
    cell.passes += 1;
    cell.days.add(new Date(atMs).toISOString().slice(0, 10));
    cell.firstMs = Math.min(cell.firstMs, atMs);
    cell.lastMs = Math.max(cell.lastMs, atMs);
    return cell;
  };
  const addJobs = (cell: Acc, jobs: readonly string[]): void => {
    for (const job of jobs) {
      if (cell.jobs.length >= MAX_EXAMPLES) break;
      if (!cell.jobs.includes(job)) cell.jobs.push(job);
    }
  };
  for (const pass of passes) {
    if (pass.inert !== null) {
      const cell = cellFor('inert', pass.inert, pass.atMs);
      cell.occurrences += 1;
    }
    if (pass.held !== null) {
      const cell = cellFor('held', pass.held, pass.atMs);
      cell.occurrences += 1;
    }
    for (const [code, tally] of pass.reasons) {
      const cell = cellFor('row', code, pass.atMs);
      cell.occurrences += tally.n;
      addJobs(cell, tally.jobs);
    }
    for (const [code, tally] of pass.leases) {
      const cell = cellFor('lease', code, pass.atMs);
      cell.occurrences += tally.n;
      addJobs(cell, tally.jobs);
    }
  }
  return [...cells.values()]
    .map((cell) => ({
      family: cell.family,
      code: cell.code,
      passes: cell.passes,
      occurrences: cell.occurrences,
      days: cell.days.size,
      jobs: cell.jobs.slice(0, MAX_EXAMPLES),
      firstSeen: new Date(cell.firstMs).toISOString(),
      lastSeen: new Date(cell.lastMs).toISOString(),
      lowerBound,
    }))
    .sort((a, b) => b.passes - a.passes || b.occurrences - a.occurrences ||
      a.family.localeCompare(b.family) || a.code.localeCompare(b.code));
}

/**
 * The signals that are the bridge working as designed or owned by
 * other feeds — never emit: deliberate operator states and lifecycle
 * aborts at pass level (lease actions use the ADVERSE_LEASE_ACTIONS
 * allowlist instead — only the two permanent scope-mismatch holds are
 * adverse, every routine action is quiet by default).
 */
const QUIET_INERT: ReadonlySet<string> = new Set(['stopped', 'bridge-disabled']);
const QUIET_HELD: ReadonlySet<string> = new Set(['aborted']);
/**
 * Row refusals that name a capability, capacity or machinery gap —
 * the recurring ones are work. Queue hygiene (parked/invalid/duplicate
 * rows), correct-by-design gates (host-bound, local-claim, exclusive,
 * local-only lanes, data-class and needs validation) stay quiet: they
 * are the bridge refusing exactly what it should, and the queue feeds
 * already own malformed-row evidence.
 */
const ADVERSE_ROW_REASONS: ReadonlySet<string> = new Set([
  'pack_inert',
  'node_pack_unsupported',
  'caps_missing',
  'auth_missing',
  'no_live_node',
  'lane_mismatch',
  'slots_unknown',
  'no_free_slot',
  'pass_limit',
  'deadline',
  'requirement_unverifiable',
  'task_unavailable',
  'task_oversize',
  'task_secret_shaped',
  'task_invalid',
]);
/** Lease actions that never resolve by themselves: the recorded scope drifted from the live config. */
const ADVERSE_LEASE_ACTIONS: ReadonlySet<string> = new Set(['hold-owner-mismatch', 'hold-router-mismatch']);

function emitWorthy(cell: NodeBridgeCell): boolean {
  if (cell.passes < NODE_BRIDGE_RECURRING_PASSES || cell.days < NODE_BRIDGE_MIN_DAYS) return false;
  switch (cell.family) {
    // Pass-level codes emit only inside this build's known vocabulary —
    // a newer writer's code waits for the vocabulary to learn it.
    case 'inert': return NODE_BRIDGE_INERT_SET.has(cell.code) && !QUIET_INERT.has(cell.code);
    case 'held': return NODE_BRIDGE_HELD_SET.has(cell.code) && !QUIET_HELD.has(cell.code);
    case 'row': return ADVERSE_ROW_REASONS.has(cell.code);
    case 'lease': return ADVERSE_LEASE_ACTIONS.has(cell.code);
  }
}

const NO_CHANGE = 'If the window has rolled forward, the signal was a transient the fleet absorbed (a busy dispatcher tick, a full node fleet that drained, a config since repaired), the refusals are the bridge working as designed — deliberate operator state, queue hygiene, correct data-class or lane gates — the journal is sparse because the bridge is off or no pass ran, or the cause is owner-only or pinned ops machinery (contrib/mac and ~/.ashlr-runs/bin, Security-reviewed and re-pinned) — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal's writer-side contract is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is node-bridge.jsonl under the runs dir\'s metrics/ (<runsRoot>/metrics/node-bridge.jsonl — $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs; the same runsRoot() resolution the bridge host uses). recordNodeBridgePass in src/core/drive/nodes/ready-bridge-run.ts appends one phantom.node-bridge-pass.v1 row per completed pass — the daemon\'s off-tick `node-bridge` job while ~/.ashlr/node-bridge.json exists, and every manual `phm node bridge` run — folding the NodeBridgeReport into counts and bounded job samples; the schema, code vocabulary and compaction bounds are the writer\'s own contract in src/core/drive/nodes/bridge-pass-journal.ts. `phm node bridge --json` shows the current pass\'s full report (dry run by default; --apply runs one claim and reconcile pass), `phm node bridge` on the pool primary is where apply passes actually claim, and nodeBridgeInertFix in src/core/drive/nodes/ready-bridge.ts maps every inert code to its operator-facing remediation. Until this feed the report\'s only durable trace was the tick phase record\'s stdout summary — an operational view, never a trend.';

/** What this repository owns on the bridge path, stated once for every family. */
const OWNERSHIP = 'The whole decision path is this repository\'s own: nodeBridgeReadiness, planNodeBridge, leaseAction, runNodeBridge and flockDispatcher in src/core/drive/nodes/ready-bridge.ts turn the ready.tsv rows, the dispatcher locks and the node router view into claims, holds and refusals; remoteLaneCap and remotePackFor decide which market lanes and packs a remote node can serve at all; ready-bridge-run.ts resolves the node-bridge.json config, the pool or local router transport and this journal. What this repository does not own is ops-pinned machinery — the installed dispatchd.py under contrib/mac and ~/.ashlr-runs/bin is Security-reviewed and re-pinned, never edited live — nor the nodes themselves: their advertised caps, slots, auth and heartbeat are evidence the fleet publishes, not config this repo sets.';

const INERT_GLOSS: Record<string, string> = {
  'bridge-owner-unset': 'no owner scope is configured — the bridge refuses to claim without one',
  'bridge-config-invalid': 'node-bridge.json exists but fails validation — the bridge treats it as inert rather than guessing',
  'pool-config-invalid': 'the node pool config under the Phantom home could not be read',
  'not-pool-primary': 'this host is a pool backup or worker — only the primary claims ready rows',
  'owner-not-pool-scope': 'the configured owner does not match the pool config\'s owner scope',
  'router-unavailable': 'the node router view could not be read',
  'queue-absent': 'queue/ready.tsv does not exist on this host',
  'dispatcher-absent': 'no dispatchd.py is installed at the runs-bin path the bridge checks',
  'dispatcher-lease-unsupported': 'the installed dispatcher predates the lease protocol (SKIP_BATCHED/LEASE_ORPHANED markers) the bridge relies on',
};

const HELD_GLOSS: Record<string, string> = {
  'dispatcher-tick-busy': 'dispatchd.tick.lock was held by a running dispatcher tick on every sampled pass',
  'ready-lock-busy': 'ready.lock stayed held past the bridge\'s lock wait window',
  'lock-timeout': 'the python3 flock helper did not answer within its timeout',
  'lock-helper-unavailable': 'the flock helper could not run — python3 missing, spawn failure, or no answer',
  'deadline': 'the pass hit its wall-clock deadline before finishing its lease and claim work',
  'router-unavailable': 'the router view failed mid-pass on the re-read before requeue',
};

const ROW_GLOSS: Record<string, string> = {
  pack_inert: 'rows mapped to a worktree-writing pack were refused — that pack is designed but disabled (NODE_BRIDGE_WORKTREE_PACK_ENABLED is false), so only read-only REVIEW/RESEARCH/AUDIT rows can ever offload',
  node_pack_unsupported: 'no live node advertises the pack:<name> cap the row requires',
  caps_missing: 'live nodes exist but none carries every required cap',
  auth_missing: 'capable nodes exist but none has the gh auth the row\'s requires demand',
  no_live_node: 'no node was live for the whole sampled window',
  lane_mismatch: 'no live node serves the remote cap the row\'s lane maps to',
  slots_unknown: 'every eligible node reported unknown free-slot telemetry — unknown never admits a row',
  no_free_slot: 'every eligible node was at capacity',
  pass_limit: 'the per-pass claim limit was already reached by earlier rows',
  deadline: 'the pass ran out of wall-clock budget mid-plan; later rows were stamped deadline',
  requirement_unverifiable: 'rows carry min_tier/max_tier/max_cost_class bounds a remote node cannot verify, so they stay local by design',
  task_unavailable: 'the codex-file prompt could not be read inside queue/prompts',
  task_oversize: 'the codex-file prompt exceeds the embedded-task byte limit',
  task_secret_shaped: 'the codex-file prompt tripped the secret-shape scrub',
  task_invalid: 'the codex-file prompt failed validation',
};

const LEASE_GLOSS: Record<string, string> = {
  'hold-owner-mismatch': 'a recorded offload lease names a different owner scope than the current config — leaseAction holds it forever rather than reconciling another scope\'s work',
  'hold-router-mismatch': 'a recorded offload lease names a different router scope (store path) than the current router — same permanent hold',
};

const FAMILY_GLOSS: Record<NodeBridgeCellFamily, Record<string, string>> = {
  inert: INERT_GLOSS,
  held: HELD_GLOSS,
  row: ROW_GLOSS,
  lease: LEASE_GLOSS,
};

const FAMILY_TITLE: Record<NodeBridgeCellFamily, string> = {
  inert: 'Node bridge passes keep reporting inert',
  held: 'Node bridge apply passes keep being held',
  row: 'Node bridge keeps refusing ready rows',
  lease: 'Node bridge offload leases keep holding',
};

const FAMILY_LEAD: Record<NodeBridgeCellFamily, (cell: NodeBridgeCell) => string> = {
  inert: (cell) => `The ready→node bridge sampled ${cell.passes} pass(es) inside the window and the same inert reason recurred — '${cell.code}' — so the bridge never reached a claimable state.`,
  held: (cell) => `The bridge's apply passes sampled ${cell.passes} pass(es) inside the window and the same hold recurred — '${cell.code}' — so passes keep completing without claiming.`,
  row: (cell) => `Ready rows keep being refused for the same reason — '${cell.code}' — across ${cell.occurrences} recorded row-decision(s) on ${cell.passes} pass(es) over ${cell.days} UTC day(s).`,
  lease: (cell) => `Recorded offload leases keep landing on the same reconcile action — '${cell.code}' — across ${cell.occurrences} recorded manifest action(s) on ${cell.passes} pass(es) over ${cell.days} UTC day(s).`,
};

const FAMILY_INVESTIGATE: Record<NodeBridgeCellFamily, string> = {
  inert: 'An inert pass still evaluates rows (the report carries the plan as a dry-run-quality snapshot), so the recurring code names exactly which precondition fails — config validity, pool role or owner scope, router readability, or the host readiness checks in nodeBridgeReadiness. nodeBridgeInertFix maps each code to its remediation; the session should check which precondition is genuinely unmet (a stopped queue, a missing dispatcher, a demoted pool role) versus which is a machinery defect — e.g. dispatcher-lease-unsupported means the installed dispatchd.py predates the protocol and only an ops re-pin fixes it, which is a no-change answer, not a code change.',
  held: 'A held pass is one that could not complete its claim work this time — the dispatcher locks were busy, the helper timed out, the abort fired, or the wall-clock deadline hit mid-pass. Recurrence of dispatcher-tick-busy or ready-lock-busy means the bridge is starved by dispatcher saturation, not broken; lock-helper-unavailable or lock-timeout points at the python3 flock helper itself; deadline means the 25 s pass budget is too small for the lease/claim workload. Check the phase record and the pass budget constants before changing claim logic.',
  row: 'Each recorded occurrence is one ready row the plan refused with this code. The fold cannot tell a correct refusal (the fleet really is full, the node really lacks the cap) from a machinery gap (the pack is designed-but-disabled, slot telemetry never arrives, lane caps drifted from what nodes advertise) — the session must weigh the recorded counts and example jobs against what the node fleet actually publishes. pack_inert in particular is structural: NODE_BRIDGE_WORKTREE_PACK_ENABLED is false by design, so every code-writing row refuses forever until the worktree pack ships — recurring pack_inert is the fleet\'s biggest offload coverage gap made visible, and the honest fix is shipping the pack or recording that read-only offload is the intended scope.',
  lease: 'Each recorded occurrence is one offload manifest whose recorded owner or router scope no longer matches the live config — leaseAction holds it forever by design rather than reconciling work it cannot verify. Recurrence means manifests were written under a different owner or store path than the bridge now runs as (a re-scoped pool, a moved nodes directory, an owner rename) and the held leases accumulate: their ready rows stay claimed-away from local dispatch while their router jobs may still be pending or running. The session should determine whether the drift is a one-time migration (drain or migrate the stale manifests — an ops action, likely no-change for code) or a recurring misconfiguration the bridge should detect and report earlier.',
};

function glossText(cell: NodeBridgeCell): string {
  return FAMILY_GLOSS[cell.family][cell.code] ?? `the bridge recorded reason code '${cell.code}'`;
}

function seenText(cell: NodeBridgeCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` First seen ${cell.firstSeen}.`
    : ` First seen ${cell.firstSeen}, last ${cell.lastSeen}.`;
}

function boundText(cell: NodeBridgeCell): string {
  return cell.lowerBound ? ' The journal tail was truncated, so these counts are a lower bound.' : '';
}

function jobsText(cell: NodeBridgeCell): string {
  return cell.jobs.length === 0 ? '' : ` Example job ids: ${cell.jobs.join(', ')}.`;
}

function nodeBridgePrompt(cell: NodeBridgeCell): string {
  return [
    FAMILY_LEAD[cell.family](cell),
    '',
    `What the code means: ${glossText(cell)}.${jobsText(cell)}${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    `${OWNERSHIP} ${FAMILY_INVESTIGATE[cell.family]}`,
    '',
    `Find whether the recurring signal is accurate (the fleet really is saturated or misconfigured and the refusals/holds are correct — then the work is capacity or ops, not code) or whether the bridge's own plan, lease or lock logic is wrong. Fix what lives here; if the cause is ops-pinned machinery, node-published state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function nodeBridgeItem(cell: NodeBridgeCell, repo: string): CloudBacklogItem {
  const id = `fleet-node-bridge-${createHash('sha256').update(`bridge:${cell.family}:${cell.code}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: `${FAMILY_TITLE[cell.family]}: ${cell.code}`.slice(0, MAX_TITLE_CHARS),
    prompt: nodeBridgePrompt(cell),
    area: 'node-bridge',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The configured-but-dark verdict: the newest on-contract heartbeat the bounded tail carried. */
interface BridgeJournalSilence {
  /** Newest parseable `at` across on-contract rows; never null here — zero-heartbeat journals are 'empty', not stale. */
  newestMs: number;
  /** On-contract rows the bounded tail carried. */
  rows: number;
}

/**
 * Pure: the newest heartbeat a journal tail carries. A heartbeat is any
 * on-contract phantom.node-bridge-pass.v1 row with a parseable `at` —
 * window-free and tally-agnostic, because the silence question is "did a
 * pass record at all", not "did its evidence validate": a row whose
 * tallies are corrupt still proves the writer ran. Future stamps count
 * as heartbeats (a clock that jumped forward still proves journaling
 * works — the computed age goes negative and reads fresh, never stale).
 */
function newestPassHeartbeatMs(text: string): { newestMs: number | null; rows: number } {
  let newestMs: number | null = null;
  let rows = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    if (r['v'] !== 1 || r['schema'] !== NODE_BRIDGE_PASS_JOURNAL_SCHEMA) continue;
    const atMs = parseLedgerTs(r['at']);
    if (atMs === null) continue;
    rows += 1;
    if (newestMs === null || atMs > newestMs) newestMs = atMs;
  }
  return { newestMs, rows };
}

/**
 * The configured-but-dark check, the cadence sibling's 'stale' case
 * applied to this pass's own launch contract. The daemon's gate is bare
 * existsSync(<ashlrHome>/node-bridge.json) — file presence alone, so an
 * invalid config still launches the pass child and still journals an
 * inert row — which makes config presence plus a live daemon a complete
 * "passes were due" proof. Returns the silence verdict, or null when
 * the check cannot fire: no config (the designed absence), a missing,
 * unreadable or non-file journal, a journal that never recorded an
 * on-contract row (the sibling feeds' 'empty' — absence proves nothing,
 * and a just-written config has had no pass due yet), a heartbeat
 * inside the silence bound, or a daemon.json that cannot prove
 * liveness (stopped, paused or restarted inside its first few ticks).
 */
async function bridgeJournalSilence(opts: {
  tail: Awaited<ReturnType<typeof readLedgerTail>>;
  nowMs: number;
  silenceMs: number;
  bridgeConfigPath: string;
  ashlrRoot: string;
  daemonAlive?: () => boolean | Promise<boolean>;
}): Promise<BridgeJournalSilence | null> {
  if (!existsSync(opts.bridgeConfigPath)) return null;
  if (opts.tail.state !== 'read') return null;
  const heartbeat = newestPassHeartbeatMs(opts.tail.text);
  if (heartbeat.newestMs === null || heartbeat.rows === 0) return null;
  if (opts.nowMs - heartbeat.newestMs <= opts.silenceMs) return null;
  const alive = await daemonAliveGate({
    ashlrRoot: opts.ashlrRoot,
    nowMs: opts.nowMs,
    aliveMs: PASS_JOURNAL_CADENCE_DAEMON_ALIVE_HOURS * 3_600_000,
    minRecentTicks: NODE_BRIDGE_MIN_RECENT_TICKS,
    override: opts.daemonAlive,
  });
  if (!alive) return null;
  return { newestMs: heartbeat.newestMs, rows: heartbeat.rows };
}

const SILENT_NO_CHANGE = 'If node-bridge.json was removed or the bridge was meant to be off (a designed absence — the daemon launches nothing without the file), the daemon is stopped or paused (daemon.json\'s ticks[] goes quiet — a different, coarser failure the tick ledger owns), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal), a manual `phm node bridge` run has since refreshed the heartbeat, or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

function nodeBridgeSilentPrompt(silence: BridgeJournalSilence, silenceHours: number, nowMs: number): string {
  const newestMs = silence.newestMs;
  const iso = new Date(newestMs).toISOString();
  const ageHours = (nowMs - newestMs) / 3_600_000;
  return [
    `Phantom's node-bridge pass journal has gone silent while the bridge stays configured: ~/.ashlr/node-bridge.json exists — the daemon's own launch gate, under which src/core/daemon/loop.ts spawns the off-tick \`node-bridge\` job on every resident maintenance tick, valid config or not — and daemon.json shows the daemon alive and ticking, yet the newest on-contract phantom.node-bridge-pass.v1 row in the bounded tail is ${ageHours >= 48 ? `${(ageHours / 24).toFixed(1)} day(s)` : `${ageHours.toFixed(1)} hour(s)`} old (${iso}), past the ${silenceHours}-hour bound, across ${silence.rows} recorded row(s). Every completed pass — the daemon's apply pass and each manual \`phm node bridge\` run alike — appends one row through recordNodeBridgePass, so the passes either stopped running or stopped being recorded; an empty queue is never the cause because even an inert pass journals.`,
    '',
    'Find which side owns the silence: (a) the job stopped launching — check the daemon tick phases for `node-bridge` still appearing each tick, and whether the existsSync gate\'s ashlrHome() resolution drifted from where the config file actually lives ($ASHLR_HOME set differently for the daemon process); (b) the pass throws before recording — runConfiguredNodeBridge calls recordNodeBridgePass only after runNodeBridge returns, so a persistent throw exits the child nonzero with no row (the phase ledger shows the error while the journal stays dark); (c) recordNodeBridgePass\'s best-effort append is failing silently — it swallows every write error, so an unwritable or non-regular metrics dir, or a compaction race, records nothing while passes complete fine; (d) the runs dir resolved differently for the daemon ($ASHLR_RUNS_DIR) than for this read — a moved dir reads as a missing journal. A pass that was due and threw still leaves the phase record; a pass that never launched leaves nothing — the tick phases are the discriminator. ' + OWNERSHIP,
    '',
    EVIDENCE,
    '',
    `Find whether the silence is real (the bridge machinery is this repository's — repair the launch gate, the child entry or the journal write here) or a designed absence the evidence cannot see (config removed since, daemon deliberately held, runs dir relocated — name it). ${SILENT_NO_CHANGE}`,
  ].join('\n');
}

function nodeBridgeSilentItem(silence: BridgeJournalSilence, repo: string, silenceHours: number, nowMs: number): CloudBacklogItem {
  const id = `fleet-node-bridge-${createHash('sha256').update('bridge:silent').digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Node bridge pass journal has gone silent while configured'.slice(0, MAX_TITLE_CHARS),
    prompt: nodeBridgeSilentPrompt(silence, silenceHours, nowMs),
    area: 'node-bridge',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the node-bridge pass journal's recurring signal
 * cells, plus the configured-but-dark silence verdict. Total: any read
 * or fold failure yields no items rather than throwing into discovery.
 */
export async function nodeBridgeBacklogItems(opts: NodeBridgeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit
    // dir, then a non-empty ASHLR_RUNS_DIR, then ~/.ashlr-runs — an
    // empty env value is no dir at all, never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR']?.trim();
    const runsDir = opts.runsDir
      ?? (envRuns !== undefined && envRuns !== '' ? envRuns : defaultRunsDir(home));
    const journalPath = opts.journalPath ?? nodeBridgePassJournalPath(runsDir);
    const nowMs = (opts.now ?? new Date()).getTime();
    const cutoffMs = nowMs - (opts.windowHours ?? NODE_BRIDGE_WINDOW_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, NODE_BRIDGE_TAIL_BYTES);
    const silenceHours = opts.silenceHours !== undefined && Number.isFinite(opts.silenceHours) && opts.silenceHours > 0
      ? opts.silenceHours
      : NODE_BRIDGE_SILENCE_HOURS;
    const silence = await bridgeJournalSilence({
      tail,
      nowMs,
      silenceMs: silenceHours * 3_600_000,
      bridgeConfigPath: opts.bridgeConfigPath ?? join(ashlrHome(), 'node-bridge.json'),
      ashlrRoot: opts.ashlrRoot ?? join(home, '.ashlr'),
      daemonAlive: opts.daemonAlive,
    });
    const passes = tail.state === 'read' ? parseNodeBridgePassRows(tail.text, cutoffMs, nowMs) : [];
    const cells = foldNodeBridgeCells(passes, tail.state === 'read' && tail.truncated === true)
      .filter(emitWorthy);
    const limit = Math.max(1, Math.min(opts.limit ?? NODE_BRIDGE_MAX_ITEMS, NODE_BRIDGE_ITEM_HARD_MAX));
    const items = cells.slice(0, limit).map((cell) => nodeBridgeItem(cell, repo));
    // The silence verdict leads: it says the journal itself may be blind,
    // which reframes every content cell beside it.
    if (silence !== null) items.unshift(nodeBridgeSilentItem(silence, repo, silenceHours, nowMs));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

/** <home>/.ashlr-runs — the runsRoot() fallback, kept local so the default path needs no metrics import. */
function defaultRunsDir(home: string): string {
  return join(home, '.ashlr-runs');
}
