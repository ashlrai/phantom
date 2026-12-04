/**
 * `fleet_comms_status` MCP adapter — a re-export shim. The parser,
 * reader and owner comms status projection live in
 * `src/core/comms/comms-status-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_status`) validate
 * identically and can never disagree on the argument rule, the
 * projection or a count's honest verdict. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsStatusArgs, readCommsStatus,
} from '../core/comms/comms-status-mcp.js';
import type {
  CommsStatusDeps, CommsStatusResult,
} from '../core/comms/comms-status-mcp.js';

export type FleetCommsStatusArgs = Record<string, never>;
export type FleetCommsStatusDeps = CommsStatusDeps;
export type FleetCommsStatusResult = CommsStatusResult;

/** Validate MCP arguments into the shared comms status read — the shared core parser. */
export function parseFleetCommsStatusArgs(args: Record<string, unknown>): FleetCommsStatusArgs | null {
  return parseCommsStatusArgs(args);
}

/**
 * One owner comms status through the shared `readOwnerCommsStatus`
 * projection — the shared core read `ashlr_comms_status` runs
 * identically.
 */
export function readFleetCommsStatus(
  deps: FleetCommsStatusDeps = {},
): Promise<FleetCommsStatusResult> {
  return readCommsStatus(deps);
}
