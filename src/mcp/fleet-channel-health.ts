/**
 * `fleet_channel_health` MCP adapter — a re-export shim. The parser,
 * reader, runtimeHost sanitization, five-second bound and owner-channel
 * health projection live in `src/core/comms/channel-health-mcp.ts` so
 * the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_comms_channel_health`) validate identically and can never
 * disagree on the argument rule, a channel's verdict or the honest
 * unknown coverage. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_CHANNEL_HEALTH_TIMEOUT_MS, parseCommsChannelHealthArgs, readCommsChannelHealth,
} from '../core/comms/channel-health-mcp.js';
import type {
  CommsChannelHealthDeps, CommsChannelHealthResult,
} from '../core/comms/channel-health-mcp.js';

export const FLEET_CHANNEL_HEALTH_TIMEOUT_MS = COMMS_CHANNEL_HEALTH_TIMEOUT_MS;

export type FleetChannelHealthArgs = Record<string, never>;
export type FleetChannelHealthDeps = CommsChannelHealthDeps;
export type FleetChannelHealthResult = CommsChannelHealthResult;

/** Validate MCP arguments into the shared channel-health read — the shared core parser. */
export function parseFleetChannelHealthArgs(args: Record<string, unknown>): FleetChannelHealthArgs | null {
  return parseCommsChannelHealthArgs(args);
}

/**
 * One bridge-health read through the shared `readChannelHealth`
 * projection — the identical report `ashlr fleet channel-health`,
 * `phm fleet channel-health` and `ashlr_comms_channel_health` serve.
 * Accepts either the deps object or a bare injected reader (the shape
 * `fleet-server.ts`'s `readers.channelHealth` slot has always taken),
 * plus the optional bound override the bounded read has always taken.
 */
export function readFleetChannelHealth(
  readOrDeps?: (() => Promise<unknown>) | FleetChannelHealthDeps,
  timeoutMs?: number,
): Promise<FleetChannelHealthResult> {
  const deps: FleetChannelHealthDeps = typeof readOrDeps === 'function'
    ? { health: readOrDeps, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { ...(readOrDeps ?? {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return readCommsChannelHealth(deps);
}
