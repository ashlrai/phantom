/**
 * `fleet_bus_status` MCP adapter — a re-export shim. The argument
 * parser, the server-owned probe read and the projection live in
 * `src/core/agents/bus-status-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_agent_bus_status`) validate
 * identically and can never disagree on the argument rule, the probe or
 * the honest verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusStatusArgs, readAgentBusStatus,
} from '../core/agents/bus-status-mcp.js';
import type {
  AgentBusStatusDeps, AgentBusStatusResult,
} from '../core/agents/bus-status-mcp.js';

export type FleetBusStatusDeps = AgentBusStatusDeps;
export type FleetBusStatusResult = AgentBusStatusResult;

/** Validate MCP arguments into the shared probe read — the shared core parser. */
export function parseFleetBusStatusArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseAgentBusStatusArgs(args);
}

/**
 * One health probe through the shared `readUnifiedBusStatus` read — the
 * shared core read `ashlr_agent_bus_status` runs identically.
 */
export function readFleetBusStatus(
  deps: FleetBusStatusDeps = {},
): Promise<FleetBusStatusResult> {
  return readAgentBusStatus(deps);
}
