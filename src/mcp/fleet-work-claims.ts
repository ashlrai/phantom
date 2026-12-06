/**
 * `fleet_work_claims` MCP adapter — a re-export shim. The parser, reader and
 * work-claim journal listing live in `src/core/agents/bus-work-claims-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_work_claims`) validate identically and can never disagree
 * on the argument rule, a filter's meaning or a page's honest counts. See that
 * module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusWorkClaimsArgs, readAgentBusWorkClaims,
} from '../core/agents/bus-work-claims-mcp.js';
import type {
  AgentBusWorkClaimsArgs, AgentBusWorkClaimsDeps, AgentBusWorkClaimsResult,
} from '../core/agents/bus-work-claims-mcp.js';

export type FleetWorkClaimsArgs = AgentBusWorkClaimsArgs;
export type FleetWorkClaimsDeps = AgentBusWorkClaimsDeps;
export type FleetWorkClaimsResult = AgentBusWorkClaimsResult;

/** Validate MCP arguments into the shared work-claim journal listing — the shared core parser. */
export function parseFleetWorkClaimsArgs(args: Record<string, unknown>): FleetWorkClaimsArgs | null {
  return parseAgentBusWorkClaimsArgs(args);
}

/**
 * One work-claim journal listing through the shared `listBusWorkClaims`
 * projection — the shared core read `ashlr_agent_bus_work_claims` runs
 * identically.
 */
export function readFleetWorkClaims(
  args: FleetWorkClaimsArgs,
  deps: FleetWorkClaimsDeps = {},
): Promise<FleetWorkClaimsResult> {
  return readAgentBusWorkClaims(args, deps);
}
