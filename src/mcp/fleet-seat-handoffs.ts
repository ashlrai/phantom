/**
 * `fleet_seat_handoffs` MCP adapter — a re-export shim. The parser,
 * reader and plan envelope live in
 * `src/core/agents/bus-seat-handoffs-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_seat_handoffs`) validate identically and can never
 * disagree on an argument rule, a filter's meaning or the plan's honest
 * counts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseAgentBusSeatHandoffsArgs, readAgentBusSeatHandoffs,
} from '../core/agents/bus-seat-handoffs-mcp.js';
import type {
  AgentBusSeatHandoffsArgs, AgentBusSeatHandoffsDeps, AgentBusSeatHandoffsResult,
} from '../core/agents/bus-seat-handoffs-mcp.js';

export type FleetSeatHandoffsArgs = AgentBusSeatHandoffsArgs;
export type FleetSeatHandoffsDeps = AgentBusSeatHandoffsDeps;
export type FleetSeatHandoffsResult = AgentBusSeatHandoffsResult;

/** Validate MCP arguments into the shared handoff-plan filters — the shared core parser. */
export function parseFleetSeatHandoffsArgs(args: Record<string, unknown>): FleetSeatHandoffsArgs | null {
  return parseAgentBusSeatHandoffsArgs(args);
}

/**
 * One fleet-wide seat-handoff plan through the shared
 * `readSeatHandoffsPlan` projection — the shared core read
 * `ashlr_agent_bus_seat_handoffs` runs identically.
 */
export function readFleetSeatHandoffs(
  args: FleetSeatHandoffsArgs = {},
  deps: FleetSeatHandoffsDeps = {},
): Promise<FleetSeatHandoffsResult> {
  return readAgentBusSeatHandoffs(args, deps);
}
