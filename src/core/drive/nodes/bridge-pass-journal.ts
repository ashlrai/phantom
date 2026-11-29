/**
 * bridge-pass-journal.ts — durable per-pass journal for the ready.tsv →
 * node-router bridge (RQ-NODE-BRIDGE-1, src/core/drive/nodes/ready-bridge.ts).
 *
 * Every bridge pass — the daemon's off-tick `node-bridge` job while
 * ~/.ashlr/node-bridge.json exists, and each manual `phm node bridge`
 * run — ends in a NodeBridgeReport carrying the pass's whole decision
 * record: the inert/held reason the pass ran under (or null), the live
 * node view, one BridgeRowDecision per ready.tsv row with its refusal
 * reason codes, one BridgeLeaseView per recorded offload lease with its
 * reconcile action, and the claimed/requeued/completed/lostRace job
 * lists. Until this module the report's only durable trace was the
 * tick phase record's stdout summary (ready-bridge-child.ts is spawned
 * by path precisely to stay out of the Tier-1 import closure) — the
 * per-pass evidence never reached a journal, so a bridge that kept
 * holding passes, refusing the same rows for the same reasons, or
 * sitting on mismatched leases never became work.
 *
 * recordNodeBridgePass appends one `phantom.node-bridge-pass.v1` row per
 * completed pass to node-bridge.jsonl under the runs dir's metrics/
 * (<runsRoot>/metrics/node-bridge.jsonl — $ASHLR_RUNS_DIR when absolute,
 * else ~/.ashlr-runs, the same runsRoot() resolution the bridge host
 * uses):
 *
 *   {v, schema, at, mode, inert, held, liveNodes, rowsTotal, offloaded,
 *    claimed, requeued, completed, lostRace,
 *    reasons: {code: {n, jobs}}, leases: {action: {n, jobs}}}
 *
 *   - reasons tallies each refusal reason code across the pass's row
 *     decisions (n = row-decisions carrying the code, jobs = up to 3
 *     example job ids, globally budgeted); leases tallies each manifest
 *     reconcile action the same way.
 *   - inert/held are the report's own reason codes, recorded verbatim —
 *     this module validates shape (a bounded lowercase code), never
 *     membership; the reader owns the known-code vocabulary.
 *   - mode records dry-run vs apply. A dry run evaluates identically but
 *     claims nothing, so its held/claimed fields stay empty by
 *     construction — the fold reads the row-reason evidence the same
 *     way in both modes.
 *
 * Honesty rules:
 *  - Best-effort and synchronous-cheap: the writer never throws into
 *     the pass, never blocks it on I/O failure, and appends one line —
 *     a pass that throws before producing a report journals nothing
 *     (the tick phase record still carries that failure).
 *  - Bounded: reason/lease code tallies cap at NODE_BRIDGE_MAX_TALLIES
 *     entries each with NODE_BRIDGE_MAX_SAMPLE_JOBS example ids under a
 *     shared sample budget, so one pathological pass cannot write an
 *     unbounded row. The file compacts once it passes
 *     NODE_BRIDGE_PASS_JOURNAL_COMPACT_BYTES, keeping the newest rows
 *     within NODE_BRIDGE_PASS_JOURNAL_RETAIN_BYTES (and at most
 *     NODE_BRIDGE_PASS_JOURNAL_KEEP_ROWS) via tmp+rename at mode 0600.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** Row schema tag; the reader validates this literal before folding. */
export const NODE_BRIDGE_PASS_JOURNAL_SCHEMA = 'phantom.node-bridge-pass.v1' as const;
/** Journal file name under <runsRoot>/metrics/, beside jobs.jsonl and work-market.jsonl. */
export const NODE_BRIDGE_PASS_JOURNAL_FILE = 'node-bridge.jsonl';

/** Journal path for a runs dir (the bridge host's own runsRoot() value). */
export function nodeBridgePassJournalPath(runsRoot: string): string {
  return join(runsRoot, 'metrics', NODE_BRIDGE_PASS_JOURNAL_FILE);
}

/**
 * The default journal path, resolving $ASHLR_RUNS_DIR exactly like
 * runsRoot() in src/core/metrics/loop-collect.ts (absolute override,
 * else ~/.ashlr-runs) — duplicated here so this module stays a leaf the
 * backlog reader can import for its vocabulary without pulling the
 * metrics collector's dependency tree into the Tier-1 closure.
 */
export function defaultNodeBridgePassJournalPath(): string {
  return nodeBridgePassJournalPath(defaultRunsRoot());
}

/** $ASHLR_RUNS_DIR when absolute, else ~/.ashlr-runs — runsRoot()'s own resolution. */
function defaultRunsRoot(): string {
  const override = process.env['ASHLR_RUNS_DIR'];
  return override && isAbsolute(override) ? override : join(homedir(), '.ashlr-runs');
}

/**
 * Every `inert` code a pass report can carry — nodeBridgeReadiness's
 * host checks plus the config/router resolution in
 * ready-bridge-run.ts and runNodeBridge's own guards. The writer records
 * any well-formed code (a newer build's code is still evidence); the
 * reader folds only this vocabulary.
 */
export const NODE_BRIDGE_INERT_CODES = [
  'bridge-owner-unset',
  'bridge-config-invalid',
  'bridge-disabled',
  'pool-config-invalid',
  'not-pool-primary',
  'owner-not-pool-scope',
  'router-unavailable',
  'stopped',
  'queue-absent',
  'dispatcher-absent',
  'dispatcher-lease-unsupported',
] as const;

/**
 * Every `held` code a pass report can carry — the flockDispatcher busy
 * reasons (dispatcher-tick-busy, ready-lock-busy, lock-timeout,
 * lock-helper-unavailable), the abort/deadline/router guards in
 * runNodeBridge, and 'router-unavailable' when the mid-pass re-read
 * fails.
 */
export const NODE_BRIDGE_HELD_CODES = [
  'dispatcher-tick-busy',
  'ready-lock-busy',
  'lock-timeout',
  'lock-helper-unavailable',
  'aborted',
  'deadline',
  'router-unavailable',
] as const;

/**
 * Every row-decision reason code the bridge can record: parseReadyRow's
 * row.invalid values, planNodeBridge's eligibility and capability
 * refusals (including the apply-time 'deadline' stamp), and
 * readBridgeTask's codex-file embed failure codes.
 */
export const NODE_BRIDGE_ROW_REASONS = [
  'parked_row',
  'invalid_row',
  'invalid_requirements',
  'duplicate_row',
  'host_bound_job',
  'local_claim_present',
  'exclusive',
  'local_execution_required',
  'lane_not_remote',
  'data_class_invalid',
  'data_class_exceeded',
  'requirement_unverifiable',
  'needs_invalid',
  'need_not_routable',
  'no_live_node',
  'lane_mismatch',
  'pack_inert',
  'node_pack_unsupported',
  'caps_missing',
  'auth_missing',
  'slots_unknown',
  'pass_limit',
  'no_free_slot',
  'deadline',
  'task_unavailable',
  'task_oversize',
  'task_secret_shaped',
  'task_invalid',
] as const;

/** Every lease reconcile action leaseAction can return for a manifest. */
export const NODE_BRIDGE_LEASE_ACTIONS = [
  'keep-completed',
  'hold-owner-mismatch',
  'hold-router-mismatch',
  'requeue',
  'complete',
  'check-lease',
  'withdraw-requeue',
  'wait',
] as const;

/** Known-code sets for readers; membership is the contract, order is not. */
export const NODE_BRIDGE_INERT_SET: ReadonlySet<string> = new Set(NODE_BRIDGE_INERT_CODES);
export const NODE_BRIDGE_HELD_SET: ReadonlySet<string> = new Set(NODE_BRIDGE_HELD_CODES);
export const NODE_BRIDGE_ROW_REASON_SET: ReadonlySet<string> = new Set(NODE_BRIDGE_ROW_REASONS);
export const NODE_BRIDGE_LEASE_ACTION_SET: ReadonlySet<string> = new Set(NODE_BRIDGE_LEASE_ACTIONS);

/** Distinct reason/lease codes one pass row may carry; the real vocabulary is far smaller. */
const NODE_BRIDGE_MAX_TALLIES = 32;
/** Example job ids quoted per code inside one pass row. */
const NODE_BRIDGE_MAX_SAMPLE_JOBS = 3;
/** Total example job ids across all codes in one pass row, reasons and leases together. */
const NODE_BRIDGE_SAMPLE_BUDGET = 12;
/** The job-id shape the queue mints; anything else is never quoted as an example. */
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Reason/action codes are lowercase ledger vocabulary; anything else is dropped, never guessed. */
const CODE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

/** File compaction bounds: trigger, retained bytes and retained rows (whichever binds first). */
const NODE_BRIDGE_PASS_JOURNAL_COMPACT_BYTES = 2 * 1024 * 1024;
const NODE_BRIDGE_PASS_JOURNAL_RETAIN_BYTES = 1536 * 1024;
const NODE_BRIDGE_PASS_JOURNAL_KEEP_ROWS = 8192;

/** Per-code tally inside a pass row: row-decisions (or manifests) carrying the code plus bounded example job ids. */
export interface NodeBridgeCodeTally {
  n: number;
  jobs: string[];
}

/** One journaled pass: the report's decision record folded to counts and bounded samples. */
export interface NodeBridgePassJournalRow {
  v: 1;
  schema: typeof NODE_BRIDGE_PASS_JOURNAL_SCHEMA;
  at: string;
  mode: 'dry-run' | 'apply';
  inert: string | null;
  held: string | null;
  liveNodes: number;
  rowsTotal: number;
  offloaded: number;
  claimed: number;
  requeued: number;
  completed: number;
  lostRace: number;
  reasons: Record<string, NodeBridgeCodeTally>;
  leases: Record<string, NodeBridgeCodeTally>;
}

/**
 * The slice of NodeBridgeReport the journal needs, declared structurally so
 * this module never imports ready-bridge.ts — the pass report is assignable
 * as-is and tests can feed minimal fixtures.
 */
export interface NodeBridgePassEvidence {
  mode: 'dry-run' | 'apply';
  inert: string | null;
  held: string | null;
  /** Live node views; only the count is journaled. */
  nodes: readonly unknown[];
  rows: readonly { job: string; offload: boolean; reasons: readonly string[] }[];
  leases: readonly { job: string; action: string }[];
  claimed: readonly string[];
  requeued: readonly string[];
  completed: readonly string[];
  lostRace: readonly string[];
}

const countOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

const codeOf = (value: unknown): string | null =>
  typeof value === 'string' && CODE_PATTERN.test(value) ? value : null;

/**
 * Shape check shared with readers: a well-formed bridge reason/action
 * code (lowercase ledger vocabulary, bounded length). Membership in the
 * known-code sets is the reader's policy, never the writer's — a newer
 * build's code is still recorded evidence.
 */
export function isNodeBridgePassCode(value: unknown): value is string {
  return codeOf(value) !== null;
}

/**
 * Pure: fold one pass report into its journal row, or null when the
 * evidence cannot be a pass (bad mode or timestamp). Counts are the
 * report's own array lengths; reason and lease tallies count each code
 * once per row/manifest that carries it.
 */
export function nodeBridgePassJournalRow(
  evidence: NodeBridgePassEvidence,
  atMs: number,
): NodeBridgePassJournalRow | null {
  if (!evidence || (evidence.mode !== 'dry-run' && evidence.mode !== 'apply')) return null;
  if (!Number.isFinite(atMs)) return null;
  const reasons: Record<string, NodeBridgeCodeTally> = {};
  const leases: Record<string, NodeBridgeCodeTally> = {};
  let sampleBudget = NODE_BRIDGE_SAMPLE_BUDGET;
  const tally = (map: Record<string, NodeBridgeCodeTally>, code: string, job: string): void => {
    // hasOwnProperty, never `in`/bare indexing: a lowercase code like
    // 'constructor' must not read Object.prototype's inherited member.
    const has = Object.prototype.hasOwnProperty.call(map, code);
    if (!has && Object.keys(map).length >= NODE_BRIDGE_MAX_TALLIES) return;
    let entry = has ? map[code] : undefined;
    if (entry === undefined) {
      entry = { n: 0, jobs: [] };
      map[code] = entry;
    }
    entry.n += 1;
    if (entry.jobs.length < NODE_BRIDGE_MAX_SAMPLE_JOBS && sampleBudget > 0 &&
        JOB_ID_PATTERN.test(job) && !entry.jobs.includes(job)) {
      entry.jobs.push(job);
      sampleBudget -= 1;
    }
  };
  const rows = Array.isArray(evidence.rows) ? evidence.rows : [];
  for (const row of rows) {
    const job = typeof row?.job === 'string' ? row.job : '';
    const codes = new Set<string>();
    for (const reason of Array.isArray(row?.reasons) ? row.reasons : []) {
      const code = codeOf(reason);
      if (code !== null) codes.add(code);
    }
    for (const code of codes) tally(reasons, code, job);
  }
  const leaseRows = Array.isArray(evidence.leases) ? evidence.leases : [];
  for (const lease of leaseRows) {
    const code = codeOf(lease?.action);
    if (code !== null) tally(leases, code, typeof lease?.job === 'string' ? lease.job : '');
  }
  return {
    v: 1,
    schema: NODE_BRIDGE_PASS_JOURNAL_SCHEMA,
    at: new Date(atMs).toISOString(),
    mode: evidence.mode,
    inert: codeOf(evidence.inert),
    held: codeOf(evidence.held),
    liveNodes: countOf(Array.isArray(evidence.nodes) ? evidence.nodes.length : 0),
    rowsTotal: countOf(rows.length),
    offloaded: rows.filter(r => r?.offload === true).length,
    claimed: countOf(Array.isArray(evidence.claimed) ? evidence.claimed.length : 0),
    requeued: countOf(Array.isArray(evidence.requeued) ? evidence.requeued.length : 0),
    completed: countOf(Array.isArray(evidence.completed) ? evidence.completed.length : 0),
    lostRace: countOf(Array.isArray(evidence.lostRace) ? evidence.lostRace.length : 0),
    reasons,
    leases,
  };
}

/**
 * Keep the newest complete-looking rows within the byte and row bounds.
 * A torn trailing line (a crash mid-append) fails the row prefix check
 * and drops; older rows beyond the bound are the compaction's whole
 * point. tmp+rename keeps a concurrent reader on a whole file.
 */
function compactNodeBridgePassJournal(path: string): void {
  const lines = readFileSync(path, 'utf8').split('\n');
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < NODE_BRIDGE_PASS_JOURNAL_KEEP_ROWS; i--) {
    const line = lines[i]!;
    if (!line.startsWith('{"v":1,')) continue;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > NODE_BRIDGE_PASS_JOURNAL_RETAIN_BYTES && kept.length > 0) break;
    kept.unshift(line);
  }
  const tmp = `${path}.compact.${process.pid}.tmp`;
  writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Append one pass row to the journal. Best-effort by contract: every
 * failure — unwritable dir, full disk, a compaction race — is swallowed
 * so the bridge pass itself is never blocked or failed by its own
 * telemetry. Synchronous because the pass is already off the tick's
 * critical path and the append is one small line.
 */
export function recordNodeBridgePass(
  evidence: NodeBridgePassEvidence,
  opts: { runsRoot?: string; path?: string; now?: number } = {},
): void {
  try {
    const path = opts.path ?? nodeBridgePassJournalPath(opts.runsRoot ?? defaultRunsRoot());
    const row = nodeBridgePassJournalRow(evidence, opts.now ?? Date.now());
    if (row === null) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, JSON.stringify(row) + '\n', { mode: 0o600 });
    if (statSync(path).size > NODE_BRIDGE_PASS_JOURNAL_COMPACT_BYTES) compactNodeBridgePassJournal(path);
  } catch { /* telemetry never blocks the pass it describes */ }
}
