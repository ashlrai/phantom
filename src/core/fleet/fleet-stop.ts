/**
 * fleet-stop.ts — the fleet-wide stop verdict a dispatchd status.json
 * snapshot records, in the dispatcher's own codes, plus the recorded reason
 * assembled only from the snapshot's own fields. Shared by `phm fleet unfed`
 * (fleet.unfed.v1's fleetStop/fleetStopWhy) and `phm fleet lane-starve`
 * (fleet.lane-starve.v1's fleet_stop/fleet_stop_why), which suppresses every
 * lane verdict while admission is closed — without the verdict an empty lane
 * list reads identically to "evaluated, nothing starved".
 *
 * `admission_stopped`: dispatchd's launch gate (PAUSE file, disk hard stop or
 * a tripped load gate — disk feeds the gate's reasons) failed before the
 * market ran, so every waiting row recorded admission_stopped on every unfed
 * lane. `global_admission`: the market ran but the per-tick launch budget or
 * the fleet-wide cap was spent; rows evaluated after the limit record
 * global_admission on every lane. Null when the tick admitted work or
 * published no admission verdict (older dispatcher).
 */
import { validDispatcherAdmissionDecision } from './lane-launch-target.js';
import { parsePauseFile } from './pause-state.js';

export type FleetStopCode = 'admission_stopped' | 'global_admission';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The fleet-stop verdict status.json carries, in the dispatcher's own codes.
 * See the module header for the code meanings. The admission block only
 * counts when it belongs to this tick (`ts` matching `last_tick`, or absent
 * on legacy snapshots) and its admit/decision pair is coherent.
 */
export function fleetStopVerdict(data: Record<string, unknown>): FleetStopCode | null {
  if (data.paused) return 'admission_stopped';
  const admission = isRecord(data.admission) ? data.admission : null;
  if (admission === null || (admission.ts !== undefined && admission.ts !== data.last_tick)) return null;
  const { admit, decision } = admission;
  if (!validDispatcherAdmissionDecision(admit, decision)) return null;
  const gateReason = admission.gate_reason;
  if (typeof gateReason === 'string' && gateReason.trim().length > 0) return 'admission_stopped';
  const cap = count(admission.cap) ? admission.cap : null;
  const running = count(admission.running) ? admission.running : null;
  const launched = Array.isArray(data.launched_this_tick) ? data.launched_this_tick.length : null;
  const claimLimit = count(admission.claim_limit) ? admission.claim_limit : null;
  if ((cap !== null && running !== null && running >= cap)
      || (launched !== null && claimLimit !== null && launched >= claimLimit)
      || admission.admit === false || admission.decision === 'stop') {
    return 'global_admission';
  }
  return null;
}

/** One line of dispatcher- or operator-authored reason text, bounded for the report. */
function clipReason(value: string, max = 240): string {
  const plain = Array.from(value, char => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').replace(/\s+/g, ' ').trim();
  const points = Array.from(plain);
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : plain;
}

/**
 * The recorded reason a tick's fleet stop fired, assembled only from
 * status.json's own fields: the `paused` marker parsed exactly like the
 * PAUSE file pause-state.ts reads, the same-tick admission block's
 * `gate_reason`/`reason`, and — when the dispatcher kept no reason string —
 * the cap and launch-budget comparisons fleetStopVerdict already reads.
 * Null when the stop carried no readable detail; the caller keeps its
 * generic wording rather than inventing a cause.
 */
export function stopWhy(data: Record<string, unknown>): string | null {
  const clauses: string[] = [];
  const paused = data.paused;
  if (typeof paused === 'string' && paused.trim().length > 0) {
    const p = parsePauseFile(paused);
    const since = p.since === null ? '' : `, since ${p.since}`;
    clauses.push(p.reasons.length > 0
      ? `pause file: ${clipReason(p.reasons.join('; '))}${since}`
      : `pause file on${since}`);
  } else if (paused === true) {
    clauses.push('pause file on');
  } else if (paused) {
    clauses.push('pause recorded');
  }
  const admission = isRecord(data.admission) ? data.admission : null;
  // The same tick guard fleetStopVerdict applies: a stale or foreign
  // admission block is not this tick's stop evidence.
  const tickAdmission = admission !== null &&
    (admission.ts === undefined || admission.ts === data.last_tick) ? admission : null;
  const gate = tickAdmission?.gate_reason;
  if (typeof gate === 'string' && gate.trim().length > 0) {
    clauses.push(`admission gate: ${clipReason(gate)}`);
  }
  const reason = tickAdmission?.reason;
  if (clauses.length === 0 && typeof reason === 'string' && reason.trim().length > 0) {
    clauses.push(clipReason(reason));
  }
  if (clauses.length === 0 && tickAdmission !== null) {
    const launched = Array.isArray(data.launched_this_tick) ? data.launched_this_tick.length : null;
    const claimLimit = count(tickAdmission.claim_limit) ? tickAdmission.claim_limit : null;
    if (launched !== null && claimLimit !== null && launched >= claimLimit) {
      clauses.push(`launch budget spent: ${launched} launches reached claim_limit ${claimLimit}`);
    }
    const cap = count(tickAdmission.cap) ? tickAdmission.cap : null;
    const running = count(tickAdmission.running) ? tickAdmission.running : null;
    if (cap !== null && running !== null && running >= cap) {
      clauses.push(`fleet cap reached: running ${running} >= cap ${cap}`);
    }
  }
  return clauses.length === 0 ? null : clipReason(clauses.join('; '), 400);
}
