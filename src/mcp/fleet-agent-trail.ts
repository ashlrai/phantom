/**
 * `fleet_agent_trail` MCP adapter — a re-export shim. The parser, reader and
 * trail-marker projection live in `src/core/agents/bus-trail-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_trail`) validate identically and can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. See that
 * module's header for the full contract.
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
export type FleetAgentTrailResult = AgentBusTrailResult | { error: 'invalid' };

/** Validate MCP arguments into the shared trail read — the shared core parser. */
export function parseFleetAgentTrailArgs(args: Record<string, unknown>): FleetAgentTrailArgs | null {
  return parseAgentBusTrailArgs(args);
}

/** One trail read (`list`/`show`/`resume`) through the shared `readTrailClaims` projection. */
export function readFleetAgentTrail(
  args: FleetAgentTrailArgs,
  deps: FleetAgentTrailDeps = {},
): Promise<FleetAgentTrailResult> {
  return readAgentBusTrail(args, deps);
}
