import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export const FLEET_LANE_SHARE_SCHEMA = 'fleet.lane-share.v1';
/** A lane with none running is marked starved once it has this many jobs queued. */
export const FLEET_LANE_SHARE_STARVED_QUEUED = 10;

export type FleetLaneShareMark = 'starved' | 'full';
export type FleetLaneShareStatus = 'ok' | 'red';

export interface FleetLaneShareLane {
  lane: string;
  running: number;
  /** The launch target: configured target tightened by the controller's effective_target shed. */
  target: number;
  queued: number;
  mark: FleetLaneShareMark | null;
  /** True when this starved lane sits behind an admission reason that starts with at_cap. */
  starvedAtCap: boolean;
}

export interface FleetLaneShareView {
  schema: typeof FLEET_LANE_SHARE_SCHEMA;
  readOnly: true;
  status: FleetLaneShareStatus;
  fleet: { running: number; cap: number };
  admissionReason: string | null;
  lanes: FleetLaneShareLane[];
}

export type FleetLaneShareReader = (path: string) => Promise<string>;

const USAGE = `Usage: ashlr fleet lane-share [--json]
Read queue/status.json and print each lane's share of the fleet: one line per lane with running of target and queued, then fleet running against the admission cap. Read-only.
A lane is marked starved when it has ${FLEET_LANE_SHARE_STARVED_QUEUED} or more queued, none running, launch room above zero and no hold — a lane the controller shed to a zero launch target or an operator held is parked, not starved; full when its running equals a positive launch target (the configured target tightened by the controller's effective_target shed); starved wins when both are true.
Exits 1 when a lane is starved while the admission reason starts with at_cap (queued work parked because the whole fleet is full). Missing, unreadable or invalid status exits 2.
Related: ashlr fleet admission, ashlr fleet trim.`;

const COMMAND = 'phm fleet lane-share';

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

/** Starved outranks full: a lane parked with heavy backlog matters more than its bookkeeping target.
 * Starved needs room the lane may actually launch into and no hold — the same
 * parked-not-starved rule `fleet trim` applies: a lane the controller shed to a
 * zero launch target, or one an operator or autobackoff held, is parked by
 * decision, so its queued rows are backlog, not starvation. `full` needs a
 * positive target too: a zero-target lane has no room to be full of. */
export function laneMark(running: number, target: number, queued: number, held = false): FleetLaneShareMark | null {
  if (target <= 0) return null;
  if (!held && queued >= FLEET_LANE_SHARE_STARVED_QUEUED && running === 0) return 'starved';
  if (running === target) return 'full';
  return null;
}

/** Project only the fields the share view needs. Never copies the rest of the status file. */
export function explainFleetLaneShare(value: unknown): FleetLaneShareView {
  const status = record(value);
  const admission = record(status.admission);
  const cap = count(admission.cap);
  const reason = admitReason(admission.reason);
  const atCap = reason !== null && reason.startsWith('at_cap');
  const lanes = Object.entries(record(status.lanes)).map(([name, row]): FleetLaneShareLane => {
    const lane = plain(name);
    if (!lane) throw new Error('Invalid lane');
    const fields = record(row);
    const running = count(fields.running);
    // Full means at the launch ceiling: a lane the controller shed has no
    // phantom room between running and its configured target.
    const target = laneLaunchTarget(count(fields.target), maybeCount(fields.effective_target));
    const queued = count(fields.queued);
    if (typeof fields.held !== 'boolean') throw new Error('Invalid hold');
    const mark = laneMark(running, target, queued, fields.held);
    return { lane, running, target, queued, mark, starvedAtCap: mark === 'starved' && atCap };
  });
  return {
    schema: FLEET_LANE_SHARE_SCHEMA,
    readOnly: true,
    status: lanes.some(lane => lane.starvedAtCap) ? 'red' : 'ok',
    fleet: { running: lanes.reduce((sum, lane) => sum + lane.running, 0), cap },
    admissionReason: reason,
    lanes,
  };
}

function formatFleetLaneShare(view: FleetLaneShareView): string {
  const lines = view.lanes.map(lane =>
    `${lane.lane}: ${lane.running} of ${lane.target} running, ${lane.queued} queued${lane.mark ? ` ${lane.mark}` : ''}`);
  lines.push(`fleet: ${view.fleet.running} running of cap ${view.fleet.cap}`);
  const starved = view.lanes.filter(lane => lane.starvedAtCap).map(lane => lane.lane);
  if (starved.length > 0) lines.push(`red: ${starved.join(', ')} starved while the admission reason starts with at_cap`);
  return lines.join('\n');
}

/** Read-only. The injected reader is the only filesystem operation. */
export async function cmdFleetLaneShare(
  args: string[],
  reader: FleetLaneShareReader = path => readFile(path, 'utf8'),
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    console.error(USAGE);
    return 2;
  }
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // Same classified read fleet starved and unfed serve: the whole report is
  // this one file, so a failure names the probed path and the no-fleet fix.
  const result = await readQueueStatusReport(statusPath, reader, status =>
    sanitizePublicJson(explainFleetLaneShare(status)) as FleetLaneShareView);
  if (!result.ok) {
    const error = queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(args.includes('--json') ? JSON.stringify({ schema: FLEET_LANE_SHARE_SCHEMA, readOnly: true, error }) : error);
    return 2;
  }
  const view = result.report;
  console.log(args.includes('--json') ? JSON.stringify(view) : formatFleetLaneShare(view));
  return view.status === 'red' ? 1 : 0;
}
