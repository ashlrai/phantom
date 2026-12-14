/**
 * `fleet_email_diagnosis` MCP adapter — a re-export shim. The argument
 * parser, the server-owned runs-dir resolution, the shared
 * `diagnoseEmailDrop` delegation and the unavailable-on-throw honesty
 * live in `src/core/comms/email-diagnosis-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_email_diagnosis`) validate identically and can never
 * disagree on the argument rule or a leg's verdict. See that module's
 * header for the full contract — the result is the fixed-code
 * config/polling/sendReplies/outbox/replies diagnosis plus MCP metadata:
 * `sourceState` naming the collector ok/unavailable and `coverage` the
 * local-evidence-only marker that survives even an unavailable read.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsEmailDiagnosisArgs, readCommsEmailDiagnosis,
} from '../core/comms/email-diagnosis-mcp.js';
import type {
  CommsEmailDiagnosisDeps, CommsEmailDiagnosisReport, CommsEmailDiagnosisSourceState,
} from '../core/comms/email-diagnosis-mcp.js';

export type FleetEmailDiagnosisSourceState = CommsEmailDiagnosisSourceState;
export type FleetEmailDiagnosisReport = CommsEmailDiagnosisReport;
export type FleetEmailDiagnosisDeps = CommsEmailDiagnosisDeps;

/** Validate MCP arguments into the shared diagnose read — the shared core parser. */
export function parseFleetEmailDiagnosisArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsEmailDiagnosisArgs(args);
}

/**
 * One email-drop diagnosis through the shared `diagnoseEmailDrop`
 * collector — the identical read `ashlr_comms_email_diagnosis` runs on
 * the native gateway.
 */
export function readFleetEmailDiagnosis(
  deps: FleetEmailDiagnosisDeps = {},
): Promise<FleetEmailDiagnosisReport> {
  return readCommsEmailDiagnosis(deps);
}
