/**
 * `fleet_comms_diagnose` MCP adapter — a re-export shim. The parser,
 * reader and diagnose projection live in
 * `src/core/comms/diagnose-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_diagnose`) validate identically
 * and can never disagree on the argument rule or a leg's verdict. See
 * that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsDiagnoseArgs, readCommsDiagnose,
} from '../core/comms/diagnose-mcp.js';
import type {
  CommsDiagnoseDeps, CommsDiagnoseToolResult,
} from '../core/comms/diagnose-mcp.js';

export type FleetCommsDiagnoseArgs = Record<string, never>;
export type FleetCommsDiagnoseDeps = CommsDiagnoseDeps;
export type FleetCommsDiagnoseResult = CommsDiagnoseToolResult;

/** Validate MCP arguments into the shared diagnose read — the shared core parser. */
export function parseFleetCommsDiagnoseArgs(args: Record<string, unknown>): FleetCommsDiagnoseArgs | null {
  return parseCommsDiagnoseArgs(args);
}

/**
 * One comms diagnose read through the shared `diagnoseComms` projection
 * — the shared core read `ashlr_comms_diagnose` runs identically.
 */
export function readFleetCommsDiagnose(
  deps: FleetCommsDiagnoseDeps = {},
): Promise<FleetCommsDiagnoseResult> {
  return readCommsDiagnose(deps);
}
