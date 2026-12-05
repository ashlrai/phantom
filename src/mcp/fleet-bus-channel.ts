/**
 * `fleet_bus_channel` MCP adapter — a re-export shim. The parser, reader
 * and registered-channel transcript page live in
 * `src/core/agents/bus-channel-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_agent_bus_channel`) validate
 * identically and can never disagree on an argument rule, a filter's
 * meaning or a page's honest counts. See that module's header for the
 * full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  AGENT_BUS_CHANNEL_LIMIT_DEFAULT, AGENT_BUS_CHANNEL_LIMIT_MAX,
  parseAgentBusChannelArgs, readAgentBusChannel,
} from '../core/agents/bus-channel-mcp.js';
import type {
  AgentBusChannelArgs, AgentBusChannelDeps, AgentBusChannelFilters, AgentBusChannelResult,
} from '../core/agents/bus-channel-mcp.js';

/** Largest `limit` the tool accepts — the shared bus page bound the CLI read uses too. */
export const FLEET_BUS_CHANNEL_LIMIT_MAX = AGENT_BUS_CHANNEL_LIMIT_MAX;
export const FLEET_BUS_CHANNEL_LIMIT_DEFAULT = AGENT_BUS_CHANNEL_LIMIT_DEFAULT;

export type FleetBusChannelFilters = AgentBusChannelFilters;
export type FleetBusChannelArgs = AgentBusChannelArgs;
export type FleetBusChannelDeps = AgentBusChannelDeps;
export type FleetBusChannelResult = AgentBusChannelResult;

/** Validate MCP arguments into the shared channel transcript page — the shared core parser. */
export function parseFleetBusChannelArgs(args: Record<string, unknown>): FleetBusChannelArgs | null {
  return parseAgentBusChannelArgs(args);
}

/**
 * One registered-channel `group:<channel>:*` transcript page through the
 * shared `readAgentChannel` projection — the shared core read
 * `ashlr_agent_bus_channel` runs identically.
 */
export function readFleetBusChannel(
  args: FleetBusChannelArgs,
  deps: FleetBusChannelDeps = {},
): Promise<FleetBusChannelResult> {
  return readAgentBusChannel(args, deps);
}
