/**
 * `fleet_bus_claims` MCP adapter — a re-export shim. The parser, reader and
 * claims listing live in `src/core/agents/bus-claims-mcp.ts` so the isolated
 * fleet server and the native `phm mcp` gateway (`ashlr_agent_bus_claims`)
 * validate identically and can never disagree on the argument rule, a
 * filter's meaning or a page's honest counts. See that module's header for
 * the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusClaimsArgs, readAgentBusClaims,
} from '../core/agents/bus-claims-mcp.js';
import type {
  AgentBusClaimsArgs, AgentBusClaimsDeps, AgentBusClaimsResult,
} from '../core/agents/bus-claims-mcp.js';

export type FleetBusClaimsArgs = AgentBusClaimsArgs;
export type FleetBusClaimsDeps = AgentBusClaimsDeps;
export type FleetBusClaimsResult = AgentBusClaimsResult;

/** Validate MCP arguments into the shared claims listing — the shared core parser. */
export function parseFleetBusClaimsArgs(args: Record<string, unknown>): FleetBusClaimsArgs | null {
  return parseAgentBusClaimsArgs(args);
}

/**
 * One claims listing through the shared `listBusClaims` projection — the
 * shared core read `ashlr_agent_bus_claims` runs identically.
 */
export function readFleetBusClaims(
  args: FleetBusClaimsArgs,
  deps: FleetBusClaimsDeps = {},
): Promise<FleetBusClaimsResult> {
  return readAgentBusClaims(args, deps);
}
