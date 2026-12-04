/**
 * `fleet_bus_group` MCP adapter — a re-export shim. The parser, reader and
 * group room transcript page live in `src/core/agents/bus-group-mcp.ts` so
 * the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_group`) validate identically and can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. See that
 * module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  AGENT_BUS_GROUP_LIMIT_DEFAULT, AGENT_BUS_GROUP_LIMIT_MAX,
  parseAgentBusGroupArgs, readAgentBusGroup,
} from '../core/agents/bus-group-mcp.js';
import type {
  AgentBusGroupArgs, AgentBusGroupDeps, AgentBusGroupFilters, AgentBusGroupResult,
} from '../core/agents/bus-group-mcp.js';

/** Largest `limit` the tool accepts — the shared bus page bound the CLI read uses too. */
export const FLEET_BUS_GROUP_LIMIT_MAX = AGENT_BUS_GROUP_LIMIT_MAX;
export const FLEET_BUS_GROUP_LIMIT_DEFAULT = AGENT_BUS_GROUP_LIMIT_DEFAULT;

export type FleetBusGroupFilters = AgentBusGroupFilters;
export type FleetBusGroupArgs = AgentBusGroupArgs;
export type FleetBusGroupDeps = AgentBusGroupDeps;
export type FleetBusGroupResult = AgentBusGroupResult;

/** Validate MCP arguments into the shared group transcript page — the shared core parser. */
export function parseFleetBusGroupArgs(args: Record<string, unknown>): FleetBusGroupArgs | null {
  return parseAgentBusGroupArgs(args);
}

/**
 * One `group:<room>:<topic>` subscription page through the shared
 * `subscribeGroup`/`subscribeGroupExchange` projections — the shared core
 * read `ashlr_agent_bus_group` runs identically.
 */
export function readFleetBusGroup(
  args: FleetBusGroupArgs,
  deps: FleetBusGroupDeps = {},
): Promise<FleetBusGroupResult> {
  return readAgentBusGroup(args, deps);
}
