/**
 * `fleet_channels_status` MCP adapter — a re-export shim. The parser,
 * reader, free-text sanitization and inbound channel rollup projection
 * live in `src/core/comms/channels-status-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway (`ashlr_comms_channels_status`)
 * validate identically and can never disagree on the argument rule, a
 * row's state or the honest unknown coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsChannelsStatusArgs, readCommsChannelsStatus,
} from '../core/comms/channels-status-mcp.js';
import type {
  CommsChannelsStatusDeps, CommsChannelsStatusResult,
} from '../core/comms/channels-status-mcp.js';

export type FleetChannelsStatusArgs = Record<string, never>;
export type FleetChannelsStatusDeps = CommsChannelsStatusDeps;
export type FleetChannelsStatusResult = CommsChannelsStatusResult;

/** Validate MCP arguments into the shared channels-status read — the shared core parser. */
export function parseFleetChannelsStatusArgs(args: Record<string, unknown>): FleetChannelsStatusArgs | null {
  return parseCommsChannelsStatusArgs(args);
}

/**
 * One inbound channel rollup through the shared `buildChannelsStatus`
 * projection — the identical read `ashlr_comms_channels_status` runs.
 */
export function readFleetChannelsStatus(
  deps: FleetChannelsStatusDeps = {},
): Promise<FleetChannelsStatusResult> {
  return readCommsChannelsStatus(deps);
}
