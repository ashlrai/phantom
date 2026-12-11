import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { StarvedLane, StarvedRead } from '../core/fleet/lane-starved.js';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export const FLEET_STARVED_SCHEMA = 'fleet.starved.v1';
/** A lane with none running turns the view red once it has this many jobs queued. */
export const FLEET_STARVED_RED_QUEUED = 10;
/** Same freshness window `phm fleet unfed` and `phm fleet launchable` apply to status.json's last_tick. */
const STATUS_FRESH_MS = 120_000;

export type FleetStarvedStatus = 'ok' | 'red';

/** A lane with free slots and nothing ready to run on them (RQ-STARVEN20MQ8). */
export interface FleetStarvedIdleLane extends StarvedLane { lane: string; line: string }

export interface FleetStarvedLane {
  lane: string;
  running: number;
  /** The launch target: configured target tightened by the controller's effective_target shed. */
  target: number;
  queued: number;
  /** True when running is below target while the admission reason starts with at_cap. */
  starved: boolean;
  /** True when the lane has FLEET_STARVED_RED_QUEUED or more queued and none running. */
  backlogged: boolean;
}

export interface FleetStarvedView {
  schema: typeof FLEET_STARVED_SCHEMA;
  readOnly: true;
  status: FleetStarvedStatus;
  admission: {
    running: number;
    cap: number;
    reason: string | null;
    /** True when the admission reason starts with at_cap. */
    atCap: boolean;
  };
  /** Only lanes that still have queued work. */
  lanes: FleetStarvedLane[];
  /** Lanes with free slots and no ready rows, most free slots first; null when the lanes read failed. */
  starved_lanes: FleetStarvedIdleLane[] | null;
  /** READY rows hinted to held or drained lanes while a lane is starved — zero for a known total with none starved, null when the total is unknown. */
  waiting_elsewhere: number | null;
  /** Lane-open READY rows — open supply any lane may claim; null when the lanes read failed. */
  open_rows: number | null;
  /** status.json's `last_tick` as ISO-8601, or null when absent or unparseable. */
  statusAsOf: string | null;
  /**
   * Whether the snapshot is fresh enough to describe now: `last_tick` parses,
   * is not in the future, and is within STATUS_FRESH_MS of the evaluation
   * clock; null when the caller supplies no clock (freshness unknown).
   */
  statusFresh: boolean | null;
}

export type FleetStarvedReader = (path: string) => Promise<string>;
/** The lanes read's `starved` object; null when it cannot be read. */
export type FleetStarvedLanesReader = () => Promise<StarvedRead | null>;

const USAGE = `Usage: ashlr fleet starved [--json]
Name lanes with free slots and no ready rows ("claude: 8 free slots, 0 ready rows for 42 min; next step: add work for claude"), count the READY rows waiting on a held or drained pool, then read queue/status.json and print one plain line per lane that still has queued work: running of target, queued, marked starved when running is below target while the admission reason starts with at_cap, then the admission running, cap and reason. Target is the launch target: the configured target tightened by the controller's effective_target shed. Read-only; the queue is never written.
Exits 1 when any lane has ${FLEET_STARVED_RED_QUEUED} or more queued and none running, or when a lane has free slots and no ready rows. The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. Missing, unreadable, invalid or stale status exits 2, and --json carries statusAsOf and statusFresh.
Related: ashlr fleet lane-share, ashlr fleet admission.`;

const COMMAND = 'phm fleet starved';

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

/** Drop control characters so a lane name or reason stays one plain line. */
function plain(value: string): string {
  return Array.from(value, char => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').trim();
}

function admitReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error('Invalid admit reason');
  return plain(value) || null;
}

/** Starved lanes (free slots, no ready rows) from the lanes read, biggest gap first. */
export function idleStarved(read: StarvedRead | null): Pick<FleetStarvedView, 'starved_lanes' | 'waiting_elsewhere' | 'open_rows'> {
  if (read === null) return { starved_lanes: null, waiting_elsewhere: null, open_rows: null };
  const starved_lanes = Object.entries(read.lanes)
    .flatMap(([lane, row]) => row.starved && row.line !== null ? [{ ...row, lane: plain(lane), line: plain(row.line) }] : [])
    .sort((a, b) => (b.free_slots ?? 0) - (a.free_slots ?? 0) || a.lane.localeCompare(b.lane));
  return { starved_lanes, waiting_elsewhere: read.waiting_elsewhere, open_rows: read.open_rows ?? null };
}

/** Project only the lanes with queued work plus the admission verdict. Never copies the rest of the status file. */
export function explainFleetStarved(value: unknown, idle: StarvedRead | null = null, now?: number): FleetStarvedView {
  const status = record(value);
  const tickMs = typeof status.last_tick === 'string' ? Date.parse(status.last_tick) : NaN;
  const statusAsOf = Number.isFinite(tickMs) ? new Date(tickMs).toISOString() : null;
  const statusFresh = now === undefined || !Number.isFinite(now) ? null
    : status.schema === 'dispatchd.status.v1' && Number.isFinite(tickMs) && now >= tickMs && now - tickMs <= STATUS_FRESH_MS;
  const admission = record(status.admission);
  const cap = count(admission.cap);
  const running = count(admission.running);
  const reason = admitReason(admission.reason);
  const atCap = reason !== null && reason.startsWith('at_cap');
  const lanes = Object.entries(record(status.lanes)).flatMap(([name, row]): FleetStarvedLane[] => {
    const lane = plain(name);
    if (!lane) throw new Error('Invalid lane');
    const fields = record(row);
    const laneRunning = count(fields.running);
    // The launch target is the configured target tightened by the controller's
    // effective_target shed; a shed lane has no phantom room below it.
    const target = laneLaunchTarget(count(fields.target), maybeCount(fields.effective_target));
    const queued = count(fields.queued);
    if (queued === 0) return [];
    return [{
      lane, running: laneRunning, target, queued,
      starved: laneRunning < target && atCap,
      backlogged: queued >= FLEET_STARVED_RED_QUEUED && laneRunning === 0,
    }];
  });
  return {
    schema: FLEET_STARVED_SCHEMA,
    readOnly: true,
    status: lanes.some(lane => lane.backlogged) ? 'red' : 'ok',
    admission: { running, cap, reason, atCap },
    lanes,
    ...idleStarved(idle),
    statusAsOf,
    statusFresh,
  };
}

function formatFleetStarved(view: FleetStarvedView): string {
  const idle = view.starved_lanes ?? [];
  const lines = idle.map(row => row.line);
  if (idle.length > 0 && view.waiting_elsewhere !== null && view.waiting_elsewhere > 0) {
    lines.push(`${view.waiting_elsewhere} READY ${view.waiting_elsewhere === 1 ? 'row is' : 'rows are'} waiting on a held or drained pool.`);
  }
  lines.push(...view.lanes.map(lane =>
    `${lane.lane}: ${lane.running} of ${lane.target} running, ${lane.queued} queued${lane.starved ? ' starved' : ''}`));
  const admission = view.admission;
  lines.push(`admission: ${admission.running} running of cap ${admission.cap}, reason: ${admission.reason ?? 'none'}`);
  if (view.statusFresh === false) {
    lines.push(view.statusAsOf === null
      ? 'Status snapshot age unknown: status.json has no readable last_tick; counts above are the last published state.'
      : `Status snapshot is stale: last dispatcher tick ${view.statusAsOf}; counts above are the last published state, not live.`);
  }
  return lines.join('\n');
}

const defaultLanesReader: FleetStarvedLanesReader = async () => (await (await import('../core/fleet/lane-console.js')).getFleetLaneSnapshot()).starved;

/** Read-only. The injected readers are the only filesystem operations. */
export async function cmdFleetStarved(
  args: string[],
  reader: FleetStarvedReader = path => readFile(path, 'utf8'),
  lanes: FleetStarvedLanesReader = defaultLanesReader,
  now: number = Date.now(),
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    // --json still answers with the report envelope — read off raw argv since
    // the refusal can fire before a later --json token is consumed — so a
    // --json consumer never parses the stderr usage text for the verdict.
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_STARVED_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // The whole report is this one read, so its failure is classified — missing
  // status names the probed path and the no-fleet fix, unreadable and invalid
  // name the path — instead of the content-free error a first run dead-ends on.
  const result = await readQueueStatusReport(statusPath, reader, async status =>
    sanitizePublicJson(explainFleetStarved(status, await lanes().catch(() => null), now)) as FleetStarvedView);
  if (!result.ok) {
    const error = queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(args.includes('--json') ? JSON.stringify({ schema: FLEET_STARVED_SCHEMA, readOnly: true, error }) : error);
    return 2;
  }
  const view = result.report;
  console.log(args.includes('--json') ? JSON.stringify(view) : formatFleetStarved(view));
  // A stale or untimestamped snapshot cannot support a live verdict: the
  // counts above are the dispatcher's last published state, so exit 2 the
  // same way `fleet unfed` and `fleet launchable` do.
  if (view.statusFresh !== true) return 2;
  return view.status === 'red' || (view.starved_lanes?.length ?? 0) > 0 ? 1 : 0;
}
