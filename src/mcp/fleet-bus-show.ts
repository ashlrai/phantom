/**
 * `fleet_bus_show` MCP adapter — a re-export shim. The parser, reader and
 * single-envelope lookup live in `src/core/agents/bus-show-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_show`) validate identically and can never disagree on
 * the argument rule or a lookup's honest statuses. See that module's
 * header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusShowArgs, readAgentBusShow,
} from '../core/agents/bus-show-mcp.js';
import type {
  AgentBusShowArgs, AgentBusShowDeps, AgentBusShowResult,
} from '../core/agents/bus-show-mcp.js';

export type FleetBusShowArgs = AgentBusShowArgs;
export type FleetBusShowDeps = AgentBusShowDeps;
export type FleetBusShowResult = AgentBusShowResult;

/** Validate MCP arguments into the shared envelope lookup — the shared core parser. */
export function parseFleetBusShowArgs(args: Record<string, unknown>): FleetBusShowArgs | null {
  return parseAgentBusShowArgs(args);
}

/**
 * One envelope lookup through the shared `readBusEnvelopeById` projection —
 * the shared core read `ashlr_agent_bus_show` runs identically.
 */
export function readFleetBusShow(
  args: FleetBusShowArgs,
  deps: FleetBusShowDeps = {},
): Promise<FleetBusShowResult> {
  return readAgentBusShow(args, deps);
}
