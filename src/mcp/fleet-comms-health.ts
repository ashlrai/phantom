/**
 * `fleet_comms_health` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and degraded-read verdict live in
 * `src/core/comms/comms-health-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_health`) validate
 * identically and can never disagree on the argument rule, the
 * projection or the honest unknown coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsHealthArgs, readCommsHealth,
} from '../core/comms/comms-health-mcp.js';
import type { CommsHealthDeps, CommsHealthResult } from '../core/comms/comms-health-mcp.js';

export function parseFleetCommsHealthArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsHealthArgs(args);
}

export type FleetCommsHealthDeps = CommsHealthDeps;
export type FleetCommsHealthResult = CommsHealthResult;

/**
 * One comms health read through the shared `readTelegramHealth`
 * projection — the identical report `phm comms health --json`,
 * `fleet_comms_health` and `ashlr_comms_health` serve.
 */
export function readFleetCommsHealth(deps: FleetCommsHealthDeps = {}): Promise<FleetCommsHealthResult> {
  return readCommsHealth(deps);
}
