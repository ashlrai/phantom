import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export const FLEET_TRIM_SCHEMA = 'fleet.trim.v1';
/** A lane needs this many jobs in the 24h rollup before it can be called wasteful. */
export const FLEET_TRIM_MIN_JOBS = 10;
export const FLEET_TRIM_MERGE_RATE_MIN = 0.3;
export const FLEET_TRIM_EMPTY_RATE_MAX = 0.5;

export type FleetTrimFlag = 'starved' | 'wastes';

export interface FleetTrimFlagged {
  lane: string;
  flag: FleetTrimFlag;
  line: string;
}

export interface FleetTrimSuggestion {
  lane: string;
  from: number;
  to: number;
  line: string;
}

export interface FleetTrimReport {
  schema: typeof FLEET_TRIM_SCHEMA;
  readOnly: true;
  flagged: FleetTrimFlagged[];
  suggestions: FleetTrimSuggestion[];
  /** status.json's `last_tick` as ISO-8601, or null when absent or unparseable. */
  statusAsOf: string | null;
  /** Fresh only when the document is a dispatchd.status.v1 status whose
   *  `last_tick` parses, is not in the future, and is within STATUS_FRESH_MS
   *  of the evaluation clock — null when no clock was supplied. A stale or
   *  untimestamped snapshot still reports its flags, never as live. */
  statusFresh: boolean | null;
}

export type FleetTrimReader = (path: string) => Promise<string>;

const USAGE = `Usage: ashlr fleet trim [--json]
Read queue/status.json and flag lanes that are starved or waste slots. Read-only.
STARVED: queued work, nothing running, launch target above 0 (the configured target tightened by the controller's effective_target shed), not held, and global running at the cap.
WASTES: ${FLEET_TRIM_MIN_JOBS} or more jobs in 24 hours with a merge rate under ${FLEET_TRIM_MERGE_RATE_MIN} or an empty rate over ${FLEET_TRIM_EMPTY_RATE_MAX}.
Each suggestion is a line "SLOTS <lane> <from> -> <to>" that takes one slot from a wasting lane. Nothing is applied.
The verdict needs a fresh status.json: last_tick must parse, not be in the
future, and be within two minutes of now — the same freshness rule fleet
starved applies. Missing, unreadable, invalid or stale status exits 2, and
--json carries statusAsOf and statusFresh.
Related: ashlr fleet admission, ashlr fleet lane-idle.`;

const COMMAND = 'phm fleet trim';

/** Same freshness window `phm fleet unfed`, `starved`, `lane-share`, `idle-lanes` and `lane-idle` apply to status.json's last_tick. */
const STATUS_FRESH_MS = 120_000;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid status');
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid count');
  return value;
}

/** A count that stays unknown (null) instead of failing the whole report. */
function maybeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function rate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Invalid rate');
  return value;
}

/** Drop control characters so a lane name stays one plain token. */
function plain(value: string): string {
  return Array.from(value, char => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').trim().replace(/\s+/g, '_');
}

/** Project only the fields the trim rules need. Never copies the rest of the status file. */
export function trimFleet(value: unknown, now?: number): FleetTrimReport {
  const status = record(value);
  const tickMs = typeof status.last_tick === 'string' ? Date.parse(status.last_tick) : NaN;
  const statusAsOf = Number.isFinite(tickMs) ? new Date(tickMs).toISOString() : null;
  const statusFresh = now === undefined || !Number.isFinite(now) ? null
    : status.schema === 'dispatchd.status.v1' && Number.isFinite(tickMs) && now >= tickMs && now - tickMs <= STATUS_FRESH_MS;
  const admission = record(status.admission);
  const atCap = count(admission.running) >= count(admission.cap);
  // A status file without a rollup has no waste evidence, so no lane can be called wasteful.
  const byLane = status.rollup_24h === undefined ? {} : record(record(status.rollup_24h).by_lane ?? {});
  const flagged: FleetTrimFlagged[] = [];
  const suggestions: FleetTrimSuggestion[] = [];
  for (const [name, row] of Object.entries(record(status.lanes))) {
    const lane = plain(name);
    if (!lane) throw new Error('Invalid lane');
    const fields = record(row);
    const running = count(fields.running);
    const target = count(fields.target);
    const queued = count(fields.queued);
    if (typeof fields.held !== 'boolean') throw new Error('Invalid hold');
    // Starved means room the lane may actually launch into: a lane the
    // controller shed to a zero launch target is parked, not starved. The
    // SLOTS suggestion below keeps the configured target it would retune.
    const launchTarget = laneLaunchTarget(target, maybeCount(fields.effective_target));
    if (queued > 0 && running === 0 && launchTarget > 0 && !fields.held && atCap) {
      flagged.push({ lane, flag: 'starved', line: `${lane} is starved: ${queued} queued, none running, the global cap is full.` });
    }
    const rollup = byLane[name];
    if (rollup === undefined) continue;
    const stats = record(rollup);
    const jobs = count(stats.jobs);
    const merged = count(stats.merged);
    const merge = rate(stats.merge_rate);
    const empty = rate(stats.empty_rate);
    if (jobs >= FLEET_TRIM_MIN_JOBS && (merge < FLEET_TRIM_MERGE_RATE_MIN || empty > FLEET_TRIM_EMPTY_RATE_MAX)) {
      flagged.push({
        lane, flag: 'wastes',
        line: `${lane} wastes slots: ${merged} merged of ${jobs} jobs, merge rate ${merge}, empty rate ${empty}.`,
      });
      if (target > 0 && !fields.held) {
        suggestions.push({ lane, from: target, to: target - 1, line: `SLOTS ${lane} ${target} -> ${target - 1}` });
      }
    }
  }
  return { schema: FLEET_TRIM_SCHEMA, readOnly: true, flagged, suggestions, statusAsOf, statusFresh };
}

function formatFleetTrim(report: FleetTrimReport): string {
  const lines = [...report.flagged.map(row => row.line), ...report.suggestions.map(row => row.line)];
  if (lines.length === 0) lines.push('No lane is starved or wasting slots.');
  if (report.statusFresh === false) {
    lines.push(report.statusAsOf === null
      ? 'Status snapshot age unknown: status.json has no readable last_tick; flags above are the last published state.'
      : `Status snapshot is stale: last dispatcher tick ${report.statusAsOf}; flags above are the last published state, not live.`);
  }
  return lines.join('\n');
}

/** Read-only. The injected reader is the only filesystem operation. */
export async function cmdFleetTrim(
  args: string[],
  reader: FleetTrimReader = path => readFile(path, 'utf8'),
  now: number = Date.now(),
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  // --json still answers with the report envelope — read off raw argv since
  // the refusal can fire before a later --json token is consumed — so a
  // --json consumer never parses the stderr usage text for the verdict.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_TRIM_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // The whole report is this one read, so its failure is classified like
  // fleet starved's and unfed's: the probed path plus the no-fleet fix.
  const result = await readQueueStatusReport(statusPath, reader, status =>
    sanitizePublicJson(trimFleet(status, now)) as FleetTrimReport);
  if (!result.ok) {
    const error = queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(args.includes('--json') ? JSON.stringify({ schema: FLEET_TRIM_SCHEMA, readOnly: true, error }) : error);
    return 2;
  }
  const report = result.report;
  console.log(args.includes('--json') ? JSON.stringify(report) : formatFleetTrim(report));
  // A stale or untimestamped snapshot cannot support a live verdict: the
  // flags above are the dispatcher's last published state, so exit 2 the
  // same way fleet starved, unfed, launchable, lane-share, idle-lanes and
  // lane-idle do.
  if (report.statusFresh !== true) return 2;
  return 0;
}
