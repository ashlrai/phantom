import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fleetAdmissionVerdict } from '../core/fleet/admission-verdict.js';
import { laneLaunchTarget } from '../core/fleet/lane-launch-target.js';
import {
  plainQueueText as plain, queueStatusFailureMessage, queueStatusFreshness, readQueueStatusReport,
  statusCount as count, statusMaybeCount as maybeCount, statusRecord as record,
} from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet lane-idle [--json] [--lane NAME]
Explain why lanes are below their launch target (the configured target tightened by the controller's effective_target shed) from queue/status.json. Read-only.
A lane is blocked by the global cap when it has queued work, is under its launch target, and global running is at the cap while admission is otherwise open.
The verdict needs a fresh status.json: last_tick must parse, not be in the future, and be within two minutes of now — the same freshness rule fleet unfed applies. Missing, unreadable, invalid or stale status exits 2, and --json carries statusAsOf and statusFresh.
--lane NAME selects one exact lane key: a lane below target prints its reason alone, a lane at or above target answers an empty lanes list with the selection, and an unknown lane exits 2.`;

export type LaneIdleReader = (path: string) => Promise<string>;
export type LaneIdleReason = 'held' | 'nothing queued' | 'admission closed' | 'blocked by the global cap' | 'global admission cap or running unknown' | 'queued work not launching';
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

/** The --lane selection's verdict for one known lane key, independent of the reason rows `lanes` carries. `lane` is the sanitized label, `target` the launch target. */
export interface LaneIdleSelection {
  lane: string;
  running: number;
  target: number;
  queued: number;
  belowTarget: boolean;
}

interface IdleLaneEntry extends IdleLane {
  /** The raw status.json lane key; `lane` is its sanitized display label. */
  key: string;
}

/** Project only idle-lane metadata; never expose unrelated status-file contents. */
function explainIdleLaneEntries(value: unknown): IdleLaneEntry[] {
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
      : cap === null || fleetRunning === null ? 'global admission cap or running unknown'
      : 'queued work not launching';
    const gate_reason = reason === 'admission closed' ? gate : null;
    const label = plain(name);
    return [{ key: name, lane: label, running, target, queued, reason, gate_reason,
      line: `${label}: ${reason}${gate_reason ? ` (${gate_reason})` : ''}` }];
  });
}

const publicIdleLane = ({ key: _key, ...row }: IdleLaneEntry): IdleLane => row;

export function explainIdleLanes(value: unknown): IdleLane[] {
  return explainIdleLaneEntries(value).map(publicIdleLane);
}

/** Read-only: the injected reader is the command's only filesystem operation. */
export async function cmdFleetLaneIdle(
  args: string[],
  reader: LaneIdleReader = path => readFile(path, 'utf8'),
  now: number = Date.now(),
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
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
  // --lane NAME and --lane=NAME select one exact lane key — the two forms the
  // unfed --window and supply parsers take; a second selector, a missing or
  // flag-shaped value, or any other token is a usage refusal.
  let json = false;
  let selected: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      if (json) return usageFail();
      json = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== '--lane' || selected !== undefined) return usageFail();
    const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
    if (raw === undefined || raw === '' || raw.startsWith('-')) return usageFail();
    if (eq === -1) i++;
    selected = raw;
  }
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // The whole report is this one read, so its failure is classified like the
  // sibling lane reports (starved, lane-starve, launchable, ...): missing
  // names the probed path and the no-fleet fix, unreadable and invalid say
  // which — never one content-free sentence for all three.
  const result = await readQueueStatusReport(statusPath, reader, status => {
    // explainIdleLaneEntries validates every lane row before filtering, so a
    // corrupt lane anywhere still fails the read; selection matches the raw
    // key exactly — the sanitized `lane` label is display-only and can collide.
    const entries = explainIdleLaneEntries(status);
    const laneRows = record(record(status).lanes);
    let lanes = entries.map(publicIdleLane);
    let selection: LaneIdleSelection | 'unknown' | undefined;
    if (selected !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(laneRows, selected)) {
        selection = 'unknown';
        lanes = [];
      } else {
        const entry = entries.find(row => row.key === selected);
        const lane = record(laneRows[selected]);
        selection = { lane: plain(selected), running: count(lane.running),
          target: laneLaunchTarget(count(lane.target), maybeCount(lane.effective_target)),
          queued: count(lane.queued), belowTarget: entry !== undefined };
        lanes = entry === undefined ? [] : [publicIdleLane(entry)];
      }
    }
    return { lanes, selection, ...queueStatusFreshness(status, now) };
  });
  if (!result.ok) {
    const error = queueStatusFailureMessage('phm fleet lane-idle', statusPath, result.failure);
    console.log(json
      ? JSON.stringify({ schema: 'fleet.lane-idle.v1', readOnly: true, error })
      : error);
    return 2;
  }
  const { lanes, selection, statusAsOf, statusFresh } = result.report;
  if (selection === 'unknown') {
    // An unknown selected lane is a refusal, never a successful empty report.
    const error = `Unknown lane "${plain(selected ?? '')}": no lane with that exact name in queue/status.json.`;
    console.log(json
      ? JSON.stringify(sanitizePublicJson({ schema: 'fleet.lane-idle.v1', readOnly: true, error }))
      : sanitizePublicJson(error));
    return 2;
  }
  if (json) {
    console.log(JSON.stringify(sanitizePublicJson({ schema: 'fleet.lane-idle.v1', readOnly: true,
      ...(selection === undefined ? {} : { selection }), lanes, statusAsOf, statusFresh })));
  } else {
    const lines = lanes.length ? lanes.map(lane => lane.line)
      : [selection === undefined ? 'No lanes below target.'
        : `${selection.lane}: at or above its launch target (running ${selection.running}, target ${selection.target}, ${selection.queued} queued).`];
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
  if (statusFresh !== true || lanes.some(lane => lane.reason === 'global admission cap or running unknown')) return 2;
  return 0;
}
