/**
 * `fleet_agent_trail` MCP adapter — a re-export shim. The parser, reader
 * and op-dispatched trail-marker projection live in
 * `src/core/agents/bus-trail-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_trail`) validate identically
 * and can never disagree on an argument rule, an op's meaning or a
 * marker set's honest state. See that module's header for the full
 * contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusTrailArgs, readAgentBusTrail,
} from '../core/agents/bus-trail-mcp.js';
import type {
  AgentBusTrailArgs, AgentBusTrailDeps, AgentBusTrailResult,
} from '../core/agents/bus-trail-mcp.js';

export type FleetAgentTrailArgs = AgentBusTrailArgs;
export type FleetAgentTrailDeps = AgentBusTrailDeps;
export type FleetAgentTrailResult = AgentBusTrailResult;

/** Validate MCP arguments into the shared trail read — the shared core parser. */
export function parseFleetAgentTrailArgs(args: Record<string, unknown>): FleetAgentTrailArgs | null {
  return parseAgentBusTrailArgs(args);
}

/**
 * One trail read through the shared `readTrailClaims`/`listTrailClaimsFiltered`
 * projections — the identical reads `phm trail list|show|resume` and
 * `ashlr_agent_bus_trail` run — the shared core read `ashlr_agent_bus_trail`
 * runs identically.
 */
export function readFleetAgentTrail(
  args: FleetAgentTrailArgs,
  deps: FleetAgentTrailDeps = {},
): Promise<FleetAgentTrailResult | { error: 'invalid' }> {
  return readAgentBusTrail(args, deps);
}
