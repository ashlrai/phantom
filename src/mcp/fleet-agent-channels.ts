/**
 * `fleet_agent_channels` MCP adapter — a re-export shim. The parser, reader
 * and channel roster live in `src/core/agents/bus-channels-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_channels`) validate identically and can never disagree
 * on the argument rule, a ref verdict or a roster's fields. See that
 * module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusChannelsArgs, readAgentBusChannels,
} from '../core/agents/bus-channels-mcp.js';
import type {
  AgentBusChannelsArgs, AgentBusChannelsDeps, AgentBusChannelsResult,
} from '../core/agents/bus-channels-mcp.js';

export type FleetAgentChannelsArgs = AgentBusChannelsArgs;
export type FleetAgentChannelsDeps = AgentBusChannelsDeps;
export type FleetAgentChannelsResult = AgentBusChannelsResult;

/** Validate MCP arguments into the shared channel roster — the shared core parser. */
export function parseFleetAgentChannelsArgs(args: Record<string, unknown>): FleetAgentChannelsArgs | null {
  return parseAgentBusChannelsArgs(args);
}

/**
 * One channel-roster read through the shared `listBusChannels` projection —
 * the shared core read `ashlr_agent_bus_channels` runs identically.
 */
export function readFleetAgentChannels(
  args: FleetAgentChannelsArgs,
  deps: FleetAgentChannelsDeps = {},
): Promise<FleetAgentChannelsResult> {
  return readAgentBusChannels(args, deps);
}
