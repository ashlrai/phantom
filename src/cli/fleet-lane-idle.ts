import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fleetAdmissionVerdict } from '../core/fleet/admission-verdict.js';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet lane-idle [--json]
Explain why lanes are below their launch target (the configured target tightened by the controller's effective_target shed) from queue/status.json. Read-only.
A lane is blocked by the global cap when it has queued work, is under its launch target, and global running is at the cap while admission is otherwise open.
The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. Missing, unreadable, invalid or stale status exits 2, and --json carries statusAsOf and statusFresh.`;

export type LaneIdleReader = (path: string) => Promise<string>;
export type LaneIdleReason = 'held' | 'nothing queued' | 'admission closed' | 'blocked by the global cap' | 'queued work not launching';
export interface IdleLane {
  lane: string;
  running: number;
  /** The launch target: configured target tightened by the controller's effective_target shed. */
  target: number;
  queued: number;
  reason: LaneIdleReason;
  gate_reason: string | null;
  line: string;
}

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
function plain(value: string): string {
  return Array.from(value, char => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').trim();
}

/** Project only idle-lane metadata; never expose unrelated status-file contents. */
export function explainIdleLanes(value: unknown): IdleLane[] {
  const status = record(value);
  const lanes = record(status.lanes);
  const admission = status.admission === undefined ? {} : record(status.admission);
  const gate = typeof admission.gate_reason === 'string' ? plain(admission.gate_reason) || null : null;
  // The same fleet verdict fleet admission derives; a missing or malformed cap
  // block leaves the cap unknown rather than inventing a block.
  const cap = maybeCount(admission.cap);
  const fleetRunning = maybeCount(admission.running);
  const atCap = cap !== null && fleetRunning !== null && fleetRunning >= cap;
  const { nonCapClosed } = fleetAdmissionVerdict({
    atCap, admit: admission.admit, decision: admission.decision, gateReason: gate, paused: status.paused,
  });
  return Object.entries(lanes).flatMap(([name, value]) => {
    const lane = record(value);
    const running = count(lane.running), queued = count(lane.queued);
    // Availability counts against the launch target, not the configured one:
    // a lane the controller shed has no phantom room below it.
    const target = laneLaunchTarget(count(lane.target), maybeCount(lane.effective_target));
    if (typeof lane.held !== 'boolean') throw new Error('Invalid hold');
    if (running >= target) return [];
    const reason = lane.held ? 'held' : queued === 0 ? 'nothing queued'
      : nonCapClosed ? 'admission closed'
      : atCap ? 'blocked by the global cap'
      : 'queued work not launching';
    const gate_reason = reason === 'admission closed' ? gate : null;
    const label = plain(name);
    return [{ lane: label, running, target, queued, reason, gate_reason,
      line: `${label}: ${reason}${gate_reason ? ` (${gate_reason})` : ''}` }];
  });
}

/** Same freshness window `phm fleet unfed`, `starved`, `lane-share` and `idle-lanes` apply to status.json's last_tick. */
const STATUS_FRESH_MS = 120_000;

/**
 * status.json's `last_tick` freshness for the lane verdict: fresh only when the
 * document is a dispatchd.status.v1 status whose tick parses, is not in the
 * future, and is within STATUS_FRESH_MS of the evaluation clock — the identical
 * rule the sibling lane reports apply, so a dead dispatcher's last snapshot
 * never reads as a live verdict.
 */
function statusSnapshotFreshness(status: unknown, nowMs: number): { statusAsOf: string | null; statusFresh: boolean } {
  const data = (typeof status === 'object' && status !== null && !Array.isArray(status) ? status : {}) as Record<string, unknown>;
  const tickMs = typeof data.last_tick === 'string' ? Date.parse(data.last_tick) : NaN;
  return {
    statusAsOf: Number.isFinite(tickMs) ? new Date(tickMs).toISOString() : null,
    statusFresh: data.schema === 'dispatchd.status.v1' && Number.isFinite(tickMs)
      && nowMs >= tickMs && nowMs - tickMs <= STATUS_FRESH_MS,
  };
}

/** Read-only: the injected reader is the command's only filesystem operation. */
export async function cmdFleetLaneIdle(
  args: string[],
  reader: LaneIdleReader = path => readFile(path, 'utf8'),
  now: number = Date.now(),
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  // Every sibling lane report names the refused shape on stderr; a silent
  // exit 2 leaves a first-run operator or agent guessing which flag broke.
  // Under --json the refusal also answers with the same typed envelope the
  // status-read failure below emits, never bare usage text on stdout.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.lane-idle.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) return usageFail();
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // The whole report is this one read, so its failure is classified like the
  // sibling lane reports (starved, lane-starve, launchable, ...): missing
  // names the probed path and the no-fleet fix, unreadable and invalid say
  // which — never one content-free sentence for all three.
  const result = await readQueueStatusReport(statusPath, reader, status => ({
    lanes: explainIdleLanes(status),
    ...statusSnapshotFreshness(status, now),
  }));
  if (!result.ok) {
    const error = queueStatusFailureMessage('phm fleet lane-idle', statusPath, result.failure);
    console.log(args.includes('--json')
      ? JSON.stringify({ schema: 'fleet.lane-idle.v1', readOnly: true, error })
      : error);
    return 2;
  }
  const { lanes, statusAsOf, statusFresh } = result.report;
  if (args.includes('--json')) {
    console.log(JSON.stringify(sanitizePublicJson({ schema: 'fleet.lane-idle.v1', readOnly: true, lanes, statusAsOf, statusFresh })));
  } else {
    const lines = lanes.length ? lanes.map(lane => lane.line) : ['No lanes below target.'];
    if (statusFresh === false) {
      lines.push(statusAsOf === null
        ? 'Status snapshot age unknown: status.json has no readable last_tick; counts above are the last published state.'
        : `Status snapshot is stale: last dispatcher tick ${statusAsOf}; counts above are the last published state, not live.`);
    }
    console.log(sanitizePublicJson(lines.join('\n')));
  }
  // A stale or untimestamped snapshot cannot support a live verdict: the
  // reasons above are the dispatcher's last published state, so exit 2 the
  // same way fleet starved, unfed, launchable, lane-share and idle-lanes do.
  if (statusFresh !== true) return 2;
  return 0;
}
