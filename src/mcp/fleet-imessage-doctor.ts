/**
 * `fleet_imessage_doctor` MCP adapter — a re-export shim. The argument
 * parser, the server-owned config load, the basename-only execPath
 * diagnostic, the fixed-code readiness report and the
 * unavailable-on-throw honesty live in
 * `src/core/comms/imessage-doctor-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_imessage_doctor`)
 * validate identically and can never disagree on the argument rule, the
 * coverage marker or the honest verdict. See that module's header for
 * the full contract — each of the five checks keeps its state, detail
 * and fixHint verbatim and the overall ok verdict stays the builder's
 * own; handles are counted never printed and the executable reports its
 * basename only, never an absolute install path.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsImessageDoctorArgs, readCommsImessageDoctor,
} from '../core/comms/imessage-doctor-mcp.js';
import type {
  CommsImessageDoctorDeps, CommsImessageDoctorEvidence, CommsImessageDoctorReport,
} from '../core/comms/imessage-doctor-mcp.js';

export type FleetImessageDoctorEvidence = CommsImessageDoctorEvidence;
export type FleetImessageDoctorReport = CommsImessageDoctorReport;
export type FleetImessageDoctorDeps = CommsImessageDoctorDeps;

/** Validate MCP arguments into the shared iMessage-doctor read — the shared core parser. */
export function parseFleetImessageDoctorArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsImessageDoctorArgs(args);
}

/**
 * One iMessage readiness read through the shared `buildDoctorReport`
 * projection — the identical report `phm imessage doctor --json` and
 * `ashlr_comms_imessage_doctor` serve, with the executable's basename
 * standing in for the absolute install path the CLI prints locally.
 */
export function readFleetImessageDoctor(
  deps: FleetImessageDoctorDeps = {},
): Promise<FleetImessageDoctorReport> {
  return readCommsImessageDoctor(deps);
}
