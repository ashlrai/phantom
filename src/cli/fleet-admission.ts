import { readTail } from '../core/metrics/loop-collect.js';
import { localTimestamp } from '../core/fleet/runs-parked-queue.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFleetStartStatus } from '../core/fleet/admission-status.js';
import { fleetAdmissionVerdict } from '../core/fleet/admission-verdict.js';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { parseAdmissionCtl, type LoadAdmission } from '../core/fleet/load-owners.js';
import { queueStatusFailureMessage, readQueueStatusDocument, type QueueStatusFailure } from '../core/fleet/queue-status-read.js';
import { readJobsTail } from '../core/fleet/report-ledger.js';
import { settleAdvice } from '../core/fleet/settle-advice.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

/** A lane parked by a fleet-wide block is red once it has this many jobs queued. */
export const FLEET_ADMISSION_RED_QUEUED = 5;
export const FLEET_ADMISSION_SCHEMA = 'fleet.admission.v1';

export type FleetAdmissionReason = 'held' | 'at target' | 'admission closed' | 'blocked by the global cap' | 'ok';
export type FleetAdmissionStatus = 'ok' | 'red';

export interface FleetAdmissionGlobal {
  cap: number;
  running: number;
  load1: number;
  admit_reason: string | null;
  /** True when global running is at or over the cap. */
  at_cap: boolean;
  /** True when the dispatcher admits no new claims this tick: at the cap, load gate tripped, or paused. */
  closed: boolean;
  /** True when admission is closed by the load gate or a pause rather than only the global cap. */
  non_cap_closed: boolean;
}

export interface FleetAdmissionLane {
  lane: string;
  running: number;
  /** The launch target: configured target tightened by the controller's effective_target shed. */
  target: number;
  queued: number;
  held: boolean;
  reason: FleetAdmissionReason;
  status: FleetAdmissionStatus;
}

export interface FleetAdmissionReport {
  observed?: NonNullable<ReturnType<typeof observedAdmission>>;
  schema: typeof FLEET_ADMISSION_SCHEMA;
  readOnly: true;
  status: FleetAdmissionStatus;
  global: FleetAdmissionGlobal;
  lanes: FleetAdmissionLane[];
  launchGuard: LoadAdmission;
  settleAdvice: ReturnType<typeof settleAdvice>;
}

export type FleetAdmissionReader = (path: string) => Promise<string>;

const USAGE = `Usage: ashlr fleet admission [--json] [--details]
Read why starts are waiting in one line. ASHLR_ADMISSION_CTL_PATH overrides the file.
--details shows the global cap, observed launches and why each lane is waiting. Read-only.
Default exits: 0 open, 1 blocked or settling, 2 unknown. --json includes the pacing cap and countdown.
Details show the launch guard's settle seconds, host load and owned load separately.
Load-only settle advice uses the last 24 hours of metrics/fleet-controller.jsonl; incomplete history stays unknown. No limits or settings change.
A lane is admission closed when it has queued work, is under its launch target (the configured target tightened by the controller's effective_target shed), and the dispatcher is not admitting (load gate or pause).
A lane is blocked by the global cap when it has queued work, is under its launch target, and global running is at the cap while admission is otherwise open.
--details exits 1 when any such lane has ${FLEET_ADMISSION_RED_QUEUED} or more queued.
Other waits: ashlr fleet lane-idle.`;

const COMMAND = 'phm fleet admission';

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

function load(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid load');
  return value;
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

/** The dispatcher's gate reasons, when present; anything else stays null. */
function gateReason(value: unknown): string | null {
  return typeof value === 'string' ? plain(value) || null : null;
}

/**
 * Held wins, then a full lane, then a fleet-wide admission block.
 * A non-cap block (load gate or pause) outranks the cap: freeing cap
 * cannot launch work while admission is closed. The cap applies only
 * when queued is above 0 and running is still under target.
 */
function laneReason(
  lane: { held: boolean; running: number; target: number; queued: number },
  atCap: boolean,
  nonCapClosed: boolean,
): FleetAdmissionReason {
  if (lane.held) return 'held';
  if (lane.running >= lane.target) return 'at target';
  if (lane.queued > 0 && lane.running < lane.target && nonCapClosed) return 'admission closed';
  if (lane.queued > 0 && lane.running < lane.target && atCap) return 'blocked by the global cap';
  return 'ok';
}

/** Reasons that park queued work fleet-wide; either is red past the queued threshold. */
function blockingReason(reason: FleetAdmissionReason): boolean {
  return reason === 'admission closed' || reason === 'blocked by the global cap';
}

/** Project the admission block and each lane. Never copies the rest of the status file. */
export function explainFleetAdmission(value: unknown, guard: string | null = null, history: string | null = null, now = Date.now()): FleetAdmissionReport {
  const status = record(value);
  const admission = record(status.admission);
  const cap = count(admission.cap);
  const running = count(admission.running);
  const atCap = running >= cap;
  const launchGuard = parseAdmissionCtl(guard);
  // Include the host guard's reported wait alongside the dispatcher verdict.
  const gate = gateReason(admission.gate_reason);
  const { closed, nonCapClosed } = fleetAdmissionVerdict({
    atCap, admit: admission.admit, decision: admission.decision,
    gateReason: gate ?? (launchGuard.state === 'waiting' ? launchGuard.why ?? 'settle' : null), paused: status.paused,
  });
  const lanes = Object.entries(record(status.lanes)).map(([name, row]): FleetAdmissionLane => {
    const lane = plain(name);
    if (!lane) throw new Error('Invalid lane');
    const fields = record(row);
    const laneRunning = count(fields.running);
    // A lane shed below its configured target is at its launch ceiling, not
    // under target: availability counts against effective_target.
    const target = laneLaunchTarget(count(fields.target), maybeCount(fields.effective_target));
    const queued = count(fields.queued);
    if (typeof fields.held !== 'boolean') throw new Error('Invalid hold');
    const reason = laneReason({ held: fields.held, running: laneRunning, target, queued }, atCap, nonCapClosed);
    return {
      lane, running: laneRunning, target, queued, held: fields.held, reason,
      status: blockingReason(reason) && queued >= FLEET_ADMISSION_RED_QUEUED ? 'red' : 'ok',
    };
  });
  return {
    schema: FLEET_ADMISSION_SCHEMA,
    readOnly: true,
    status: lanes.some(lane => lane.status === 'red') ? 'red' : 'ok',
    global: {
      cap, running, load1: load(admission.load1), admit_reason: admitReason(admission.reason), at_cap: atCap,
      closed, non_cap_closed: nonCapClosed,
    },
    lanes,
    launchGuard,
    settleAdvice: settleAdvice(history, now),
  };
}

/** Read only completed-tick measurements; no raw log fields leave this projection. */
function observedAdmission(log: string | null, now: number) {
  const ticks: { at: number; launches: number; wall: number }[] = [];
  for (const line of log?.split('\n') ?? []) {
    const row = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) tick run=\{.*\} q=\d+ launched=(\d+) reap=\d+ pause=(?:True|False) wall=(\d+(?:\.\d+)?)s(?: why=[\w-]+)?\s*$/.exec(line);
    if (!row) continue;
    const at = localTimestamp(row[1]!).ms, launches = Number(row[2]), wall = Number(row[3]);
    if (!Number.isFinite(at) || at > now || at < now - 3_600_000 ||
      !Number.isSafeInteger(launches) || !Number.isFinite(wall)) continue;
    ticks.push({ at, launches, wall });
  }
  if (ticks.length === 0) return null;
  ticks.sort((a, b) => a.at - b.at);
  const first = ticks[0]!.at, windowSeconds = (ticks.at(-1)!.at - first) / 1000;
  // The first observed timestamp is a boundary, not a known complete tick interval.
  const launchesInWindow = ticks.reduce((sum, tick) => sum + (tick.at > first ? tick.launches : 0), 0);
  const wall = ticks.map(tick => tick.wall).sort((a, b) => a - b);
  const mid = Math.floor(wall.length / 2);
  return {
    ticks: ticks.length, ticksWithLaunch: ticks.filter(tick => tick.launches > 0).length, windowSeconds,
    startsPerHour: windowSeconds > 0 && Number.isSafeInteger(launchesInWindow) ? launchesInWindow * (3600 / windowSeconds) : null,
    medianTickWallSeconds: wall.length % 2 ? wall[mid]! : wall[mid - 1]! / 2 + wall[mid]! / 2,
  };
}

function formatFleetAdmission(report: FleetAdmissionReport): string {
  const global = report.global;
  const guard = report.launchGuard, advice = report.settleAdvice;
  const lines = [
    `Admission: ${report.status}`,
    `Global cap ${global.cap}, running ${global.running} (${global.at_cap ? 'at the cap' : 'under the cap'})${global.non_cap_closed ? ', admission closed' : ''}, load ${global.load1}, admit reason: ${global.admit_reason ?? 'none'}`,
    `Launch guard: ${guard.state}; reason: ${guard.why ?? 'unknown'}; settle: ${guard.settleSeconds ?? 'unknown'} seconds; host load: ${guard.load1 ?? 'unknown'}; owned load: ${guard.ownedLoad1 ?? 'unknown'}.`,
    `Suggested settle: ${advice.recommendedSeconds ?? 'unknown'} seconds (${advice.hoursCovered}/24 hours observed). ${advice.reason} No settings changed.`,
  ];
  if (report.observed) {
    const obs = report.observed;
    const rate = obs.startsPerHour === null ? 'unknown' : obs.startsPerHour.toFixed(1);
    lines.push('Observed retained ticks: ' + rate + ' starts/hour across ' + obs.windowSeconds + 's; launches on ' +
      obs.ticksWithLaunch + '/' + obs.ticks + ' ticks; median tick ' + obs.medianTickWallSeconds + 's.');
  }
  if (report.lanes.length === 0) lines.push('No lanes.');
  for (const lane of report.lanes) {
    lines.push(`${lane.status} ${lane.lane}: ${lane.reason}. Running ${lane.running} of ${lane.target}. Queued ${lane.queued}. Held ${lane.held ? 'yes' : 'no'}.`);
  }
  return lines.join('\n');
}

/** Read-only. The injected reader is the only filesystem operation. */
export async function cmdFleetAdmission(
  args: string[],
  reader?: FleetAdmissionReader,
  now = Date.now(),
): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (new Set(args).size !== args.length || args.some(arg => !['--json', '--details'].includes(arg))) {
    console.error(USAGE);
    return 2;
  }
  if (!args.includes('--details')) {
    const report = await readFleetStartStatus({ read: reader, now });
    console.log(args.includes('--json') ? JSON.stringify(report) : report.summary);
    return report.state === 'unknown' ? 2 : report.state === 'open' ? 0 : 1;
  }
  const read = reader ?? (async (path: string) => {
    if (path.endsWith('dispatchd.log')) return (await readTail(path, 256 * 1024))?.text ?? '';
    return path.endsWith('fleet-controller.jsonl') ? (await readJobsTail(path)).text ?? '' : readFile(path, 'utf8');
  });
  const root = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const statusPath = join(root, 'queue/status.json');
  const optional = (path: string) => read(join(root, path)).catch(() => null);
  // The details report derives its status only from the status
  // document, so a status failure is classified like the other fleet reads:
  // the probed path plus the no-fleet fix, never the thrown error's text.
  const [statusDoc, guard, history, log] = await Promise.all([
    readQueueStatusDocument(statusPath, read), optional('queue/admission-ctl.json'), optional('metrics/fleet-controller.jsonl'), optional('dispatchd.log'),
  ]);
  const fail = (failure: QueueStatusFailure): number => {
    const error = queueStatusFailureMessage(COMMAND, statusPath, failure);
    console.log(args.includes('--json') ? JSON.stringify({ schema: FLEET_ADMISSION_SCHEMA, readOnly: true, error }) : error);
    return 2;
  };
  if (!statusDoc.ok) return fail(statusDoc.failure);
  try {
    const details = explainFleetAdmission(statusDoc.status, guard, history, now);
    const observed = observedAdmission(log, now);
    if (observed !== null) details.observed = observed;
    const report = sanitizePublicJson(details) as FleetAdmissionReport;
    console.log(args.includes('--json') ? JSON.stringify(report) : formatFleetAdmission(report));
    return report.status === 'red' ? 1 : 0;
  } catch {
    return fail('invalid');
  }
}
