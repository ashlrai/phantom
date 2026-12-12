/** Why finished job worktrees were kept, grouped by reason with the oldest ids. Read-only. */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { queueStatusFailureMessage, readQueueStatusReport, type QueueStatusFailure } from '../core/fleet/queue-status-read.js';
import { FLEET_ABORTS_TAIL_LINES, parseAbortTs } from './fleet-aborts.js';

export const FLEET_KEPT_SCHEMA = 'fleet.kept.v1';
export const FLEET_KEPT_OLDEST = 3;
const REASONS = ['abort_push', 'abort_pr', 'empty', 'other', 'unknown'] as const;
export type FleetKeptReason = (typeof REASONS)[number];

export interface FleetKeptGroup {
  reason: FleetKeptReason;
  count: number;
  /** Up to 3 ids, oldest first. Ids with no age come last, sorted by name. */
  oldest: string[];
}

export interface FleetKeptReport {
  schema: typeof FLEET_KEPT_SCHEMA;
  readOnly: true;
  kept: number;
  reasons: FleetKeptGroup[];
}

/** Reads one file as text. */
export type FleetKeptReader = (path: string) => Promise<string>;

const USAGE = `Usage: ashlr fleet kept [--json]
Why worktrees were kept: one line per reason (abort_push, abort_pr, empty, other, unknown) with its count and the ${FLEET_KEPT_OLDEST} oldest job ids. Read-only.
Reads kept_worktrees from queue/status.json and the last ${FLEET_ABORTS_TAIL_LINES} lines of metrics/jobs.jsonl under ASHLR_RUNS_DIR (default ~/.ashlr-runs). A job with no row that has a class is unknown.
Missing, unreadable or invalid status, or a missing or unreadable jobs ledger, exits 2 naming the probed path.`;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Pure: group kept ids by the class of their newest classed ledger row. */
export function summarizeFleetKept(kept: string[], ledgerText: string): FleetKeptReport {
  const latest = new Map<string, { reason: FleetKeptReason; ts: number }>();
  const wanted = new Set(kept);
  for (const line of ledgerText.split('\n').slice(-FLEET_ABORTS_TAIL_LINES)) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const fields = row as Record<string, unknown>;
    const job = fields.job ?? fields.job_id;
    if (typeof job !== 'string' || !wanted.has(job)) continue;
    const cls = typeof fields.class === 'string' ? fields.class.trim() : '';
    if (!cls) continue;
    const ts = parseAbortTs(fields.ts) ?? Number.NaN;
    const before = latest.get(job);
    // Newest wins; rows without a usable ts keep append order.
    if (before && Number.isFinite(before.ts) && Number.isFinite(ts) && ts < before.ts) continue;
    latest.set(job, { reason: cls === 'abort_push' || cls === 'abort_pr' || cls === 'empty' ? cls : 'other', ts });
  }
  const groups = new Map<FleetKeptReason, { id: string; ts: number }[]>(REASONS.map(r => [r, []]));
  for (const id of kept) {
    const hit = latest.get(id);
    groups.get(hit?.reason ?? 'unknown')!.push({ id, ts: hit?.ts ?? Number.NaN });
  }
  const age = (ts: number) => (Number.isFinite(ts) ? ts : Number.POSITIVE_INFINITY);
  return {
    schema: FLEET_KEPT_SCHEMA,
    readOnly: true,
    kept: kept.length,
    reasons: REASONS.flatMap(reason => {
      const rows = groups.get(reason)!;
      if (rows.length === 0) return [];
      rows.sort((a, b) => age(a.ts) - age(b.ts) || a.id.localeCompare(b.id));
      return [{ reason, count: rows.length, oldest: rows.slice(0, FLEET_KEPT_OLDEST).map(r => r.id) }];
    }),
  };
}

/** kept_worktrees ids from a parsed status document; throws when the list is missing, malformed or unsafe. */
function keptIdsOf(status: unknown): string[] {
  const list = (status as { kept_worktrees?: unknown } | null)?.kept_worktrees;
  if (!Array.isArray(list) || !list.every(id => typeof id === 'string' && SAFE_ID.test(id))) throw new Error('Invalid kept list');
  return [...new Set<string>(list)];
}

/** Parse queue/status.json text into kept ids; throws when the list is missing, malformed or unsafe. */
export function parseKeptWorktrees(statusText: string): string[] {
  return keptIdsOf(JSON.parse(statusText));
}

/** Why a fleet-kept read failed: the status document or the jobs ledger, each classified. */
export type FleetKeptFailure =
  | { source: 'status'; failure: QueueStatusFailure }
  | { source: 'jobs'; failure: 'missing' | 'unreadable' };

export type FleetKeptRead =
  | { ok: true; report: FleetKeptReport }
  | { ok: false; failure: FleetKeptFailure };

/**
 * The one read path `phm fleet kept` and the fleet_kept MCP tool share:
 * queue/status.json through the same classified boundary every fleet report
 * uses, then metrics/jobs.jsonl — a ledger that cannot be read fails the
 * report rather than degrading every reason to unknown, because the reason
 * classification is the command's whole answer. The status read short-
 * circuits first, so a missing or invalid status never touches the ledger.
 */
export async function readFleetKeptReport(
  statusPath: string,
  jobsPath: string,
  readStatus: FleetKeptReader = path => readFile(path, 'utf8'),
  readJobs: FleetKeptReader = path => readFile(path, 'utf8'),
): Promise<FleetKeptRead> {
  const doc = await readQueueStatusReport(statusPath, readStatus, keptIdsOf);
  if (!doc.ok) return { ok: false, failure: { source: 'status', failure: doc.failure } };
  let ledger: string;
  try {
    ledger = await readJobs(jobsPath);
  } catch (error) {
    const failure = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unreadable';
    return { ok: false, failure: { source: 'jobs', failure } };
  }
  return { ok: true, report: summarizeFleetKept(doc.report, ledger) };
}

/**
 * The operator-facing sentence for a classified failure, naming the exact
 * path probed. Status failures reuse the shared queue-status wording; the
 * jobs ledger gets its own pair because a published status with an absent
 * ledger is a partial fleet state, not "no fleet".
 */
export function fleetKeptFailureMessage(command: string, statusPath: string, jobsPath: string, failure: FleetKeptFailure): string {
  if (failure.source === 'status') return queueStatusFailureMessage(command, statusPath, failure.failure);
  if (failure.failure === 'missing') {
    return `No jobs ledger at ${jobsPath}: queue/status.json reads but metrics/jobs.jsonl does not exist under this runs root, `
      + `so kept worktrees cannot be classified by reason. ${command} reads the local dispatcher's job history — run it on a node running the fleet, or set ASHLR_RUNS_DIR to a runs root that has one.`;
  }
  return `Cannot read jobs ledger: ${jobsPath} exists but cannot be read.`;
}

/** Read-only. The two injected readers are the only filesystem operations. */
export async function cmdFleetKept(
  args: string[],
  readStatus: FleetKeptReader = path => readFile(path, 'utf8'),
  readJobs: FleetKeptReader = path => readFile(path, 'utf8'),
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the sibling fleet report family follows.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_KEPT_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  const json = args[0] === '--json';
  const runsDir = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const statusPath = join(runsDir, 'queue', 'status.json');
  const jobsPath = join(runsDir, 'metrics', 'jobs.jsonl');
  const read = await readFleetKeptReport(statusPath, jobsPath, readStatus, readJobs);
  if (!read.ok) {
    const message = fleetKeptFailureMessage('phm fleet kept', statusPath, jobsPath, read.failure);
    console.log(json ? JSON.stringify({ schema: FLEET_KEPT_SCHEMA, readOnly: true, error: message }) : message);
    return 2;
  }
  const report = read.report;
  if (json) console.log(JSON.stringify(report));
  else if (report.reasons.length === 0) console.log('No kept worktrees.');
  else for (const g of report.reasons) console.log(`${g.reason} ${g.count} ${g.oldest.join(' ')}`);
  return 0;
}
