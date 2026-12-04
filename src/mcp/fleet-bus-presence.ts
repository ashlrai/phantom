/**
 * `fleet_bus_presence` MCP adapter — a re-export shim. The parser, reader
 * and room presence snapshot live in `src/core/agents/bus-presence-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_presence`) validate identically and can never disagree
 * on an argument rule, a filter's meaning or a snapshot's honest coverage.
 * See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusPresenceArgs, readAgentBusPresence,
} from '../core/agents/bus-presence-mcp.js';
import type {
  AgentBusPresenceArgs, AgentBusPresenceDeps, AgentBusPresenceMember, AgentBusPresenceResult,
} from '../core/agents/bus-presence-mcp.js';

export type FleetBusPresenceArgs = AgentBusPresenceArgs;
export type FleetBusPresenceDeps = AgentBusPresenceDeps;
export type FleetBusPresenceMember = AgentBusPresenceMember;
export type FleetBusPresenceResult = AgentBusPresenceResult;

/** Validate MCP arguments into the shared room presence snapshot — the shared core parser. */
export function parseFleetBusPresenceArgs(args: Record<string, unknown>): FleetBusPresenceArgs | null {
  return parseAgentBusPresenceArgs(args);
}

/**
 * One room presence snapshot through the shared `groupChannelPresence`
 * fold — the shared core read `ashlr_agent_bus_presence` runs identically.
 */
export function readFleetBusPresence(
  args: FleetBusPresenceArgs,
  deps: FleetBusPresenceDeps = {},
): Promise<FleetBusPresenceResult> {
  return readAgentBusPresence(args, deps);
}
