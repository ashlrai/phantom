/**
 * `fleet_agent_wakes` MCP adapter — a re-export shim. The parser, reader
 * and per-agent/fleet wake-hint page live in
 * `src/core/agents/bus-wakes-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_wakes`) validate identically
 * and can never disagree on an argument rule, a filter's meaning or a
 * page's honest counts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusWakesArgs, readAgentBusWakes,
} from '../core/agents/bus-wakes-mcp.js';
import type {
  AgentBusWakesArgs, AgentBusWakesDeps, AgentBusWakesResult,
} from '../core/agents/bus-wakes-mcp.js';

export type FleetAgentWakesArgs = AgentBusWakesArgs;
export type FleetAgentWakesDeps = AgentBusWakesDeps;
export type FleetAgentWakesResult = AgentBusWakesResult;

/** Validate MCP arguments into the shared wake page — the shared core parser. */
export function parseFleetAgentWakesArgs(args: Record<string, unknown>): FleetAgentWakesArgs | null {
  return parseAgentBusWakesArgs(args);
}

/**
 * One wake-hint page through the shared `readAgentWakes`/`readAllWakes`
 * projections — the identical reads `phm agents bus wakes` and
 * `phm agents bus wakes --all` run — the shared core read
 * `ashlr_agent_bus_wakes` runs identically.
 */
export function readFleetAgentWakes(
  args: FleetAgentWakesArgs,
  deps: FleetAgentWakesDeps = {},
): Promise<FleetAgentWakesResult> {
  return readAgentBusWakes(args, deps);
}
