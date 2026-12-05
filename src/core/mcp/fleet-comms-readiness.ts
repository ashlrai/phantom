/**
 * `fleet_comms_readiness` MCP adapter — a re-export shim. The parser,
 * reader and cutover projection live in
 * `src/core/comms/cutover-readiness-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_readiness`) validate
 * identically and can never disagree on the argument rule, a
 * capability's state or the observed-count bound. See that module's
 * header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsReadinessArgs, readCommsReadiness,
} from '../comms/cutover-readiness-mcp.js';
import type { CommsReadinessDeps } from '../comms/cutover-readiness-mcp.js';
import type { CommsCutoverReport } from '../comms/cutover-readiness.js';

export type FleetCommsReadinessArgs = Record<string, never>;
export type FleetCommsReadinessDeps = CommsReadinessDeps;
export type FleetCommsReadinessResult = CommsCutoverReport;

/** Validate MCP arguments into the shared readiness read — the shared core parser. */
export function parseFleetCommsReadinessArgs(args: Record<string, unknown>): FleetCommsReadinessArgs | null {
  return parseCommsReadinessArgs(args);
}

/**
 * One comms cutover-readiness read through the shared
 * `buildCommsCutoverReadiness` projection — the shared core read
 * `ashlr_comms_readiness` runs identically.
 */
export function readFleetCommsReadiness(
  deps: FleetCommsReadinessDeps = {},
): Promise<FleetCommsReadinessResult> {
  return readCommsReadiness(deps);
}
