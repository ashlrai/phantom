/**
 * `fleet_channels_overview` MCP adapter — a re-export shim. The parser,
 * reader and owner-channel matrix projection live in
 * `src/core/comms/channels-overview-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_channels`) validate
 * identically and can never disagree on the argument rule or a row's
 * state. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsChannelsArgs, readCommsChannels,
} from '../core/comms/channels-overview-mcp.js';
import type {
  CommsChannelsDeps, CommsChannelsResult,
} from '../core/comms/channels-overview-mcp.js';

export type FleetChannelsOverviewArgs = Record<string, never>;
export type FleetChannelsOverviewDeps = CommsChannelsDeps;
export type FleetChannelsOverviewResult = CommsChannelsResult;

/** Validate MCP arguments into the shared channels overview read — the shared core parser. */
export function parseFleetChannelsOverviewArgs(args: Record<string, unknown>): FleetChannelsOverviewArgs | null {
  return parseCommsChannelsArgs(args);
}

/**
 * One owner-channel matrix through the shared `readChannelsOverview`
 * projection — the shared core read `ashlr_comms_channels` runs
 * identically.
 */
export function readFleetChannelsOverview(
  deps: FleetChannelsOverviewDeps = {},
): Promise<FleetChannelsOverviewResult> {
  return readCommsChannels(deps);
}
