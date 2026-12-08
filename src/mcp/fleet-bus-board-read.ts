/**
 * `fleet_bus_board_read` MCP adapter — a re-export shim. The parser, board
 * open, op dispatch and scoped-read union live in
 * `src/core/agents/bus-board-read-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_agent_bus_board_read`) validate
 * identically and can never disagree on the argument rule, a filter's
 * meaning or a page's honest counts. See that module's header for the full
 * contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusBoardReadArgs, readAgentBusBoardRead,
} from '../core/agents/bus-board-read-mcp.js';
import type {
  AgentBusBoardReadArgs, AgentBusBoardReadDeps, AgentBusBoardReadResult,
} from '../core/agents/bus-board-read-mcp.js';

export type FleetBusBoardReadArgs = AgentBusBoardReadArgs;
export type FleetBusBoardReadDeps = AgentBusBoardReadDeps;
export type FleetBusBoardReadResult = AgentBusBoardReadResult;

/** Validate MCP arguments into the shared scoped-read request — the shared core parser. */
export function parseFleetBusBoardReadArgs(args: Record<string, unknown>): FleetBusBoardReadArgs | null {
  return parseAgentBusBoardReadArgs(args);
}

/**
 * One scoped board read through the shared `BusBoard` methods — the shared
 * core read `ashlr_agent_bus_board_read` runs identically.
 */
export function readFleetBusBoardRead(
  args: FleetBusBoardReadArgs,
  deps: FleetBusBoardReadDeps = {},
): Promise<FleetBusBoardReadResult> {
  return readAgentBusBoardRead(args, deps);
}
