/**
 * `fleet_bus_board` MCP adapter — a re-export shim. The parser, reader and
 * board digest live in `src/core/agents/bus-board-mcp.ts` so the isolated
 * fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_board`) validate identically and can never disagree on
 * the argument rule, a filter's meaning or a page's honest counts. See that
 * module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusBoardArgs, readAgentBusBoard,
} from '../core/agents/bus-board-mcp.js';
import type {
  AgentBusBoardArgs, AgentBusBoardDeps, AgentBusBoardResult,
} from '../core/agents/bus-board-mcp.js';

export type FleetBusBoardArgs = AgentBusBoardArgs;
export type FleetBusBoardDeps = AgentBusBoardDeps;
export type FleetBusBoardResult = AgentBusBoardResult;

/** Validate MCP arguments into the shared board digest — the shared core parser. */
export function parseFleetBusBoardArgs(args: Record<string, unknown>): FleetBusBoardArgs | null {
  return parseAgentBusBoardArgs(args);
}

/**
 * One fleet-wide board digest through the shared `readBusBoardPending`
 * projection — the shared core read `ashlr_agent_bus_board` runs
 * identically.
 */
export function readFleetBusBoard(
  args: FleetBusBoardArgs,
  deps: FleetBusBoardDeps = {},
): Promise<FleetBusBoardResult> {
  return readAgentBusBoard(args, deps);
}
