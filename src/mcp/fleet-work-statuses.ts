/**
 * `fleet_work_statuses` MCP adapter — a re-export shim. The parser, reader
 * and work-status registry listing live in
 * `src/core/agents/bus-work-statuses-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_agent_bus_work_statuses`)
 * validate identically and can never disagree on the argument rule, a
 * filter's meaning or a page's honest counts. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusWorkStatusesArgs, readAgentBusWorkStatuses,
} from '../core/agents/bus-work-statuses-mcp.js';
import type {
  AgentBusWorkStatusesArgs, AgentBusWorkStatusesDeps, AgentBusWorkStatusesResult,
} from '../core/agents/bus-work-statuses-mcp.js';

export type FleetWorkStatusesArgs = AgentBusWorkStatusesArgs;
export type FleetWorkStatusesDeps = AgentBusWorkStatusesDeps;
export type FleetWorkStatusesResult = AgentBusWorkStatusesResult;

/** Validate MCP arguments into the shared work-status registry listing — the shared core parser. */
export function parseFleetWorkStatusesArgs(args: Record<string, unknown>): FleetWorkStatusesArgs | null {
  return parseAgentBusWorkStatusesArgs(args);
}

/**
 * One work-status registry listing through the shared `listBusWorkStatuses`
 * projection — the shared core read `ashlr_agent_bus_work_statuses` runs
 * identically.
 */
export function readFleetWorkStatuses(
  args: FleetWorkStatusesArgs,
  deps: FleetWorkStatusesDeps = {},
): Promise<FleetWorkStatusesResult> {
  return readAgentBusWorkStatuses(args, deps);
}
