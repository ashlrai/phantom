/**
 * `fleet_owner_history` MCP adapter — a re-export shim. The argument
 * parser, the server-owned runs-dir read and the per-page envelope live
 * in `src/core/comms/owner-thread-history-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway (`ashlr_comms_owner_history`)
 * validate identically and can never disagree on an argument rule, a
 * page bound or a slice's meaning. See that module's header for the
 * full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_OWNER_HISTORY_LIMIT_DEFAULT, COMMS_OWNER_HISTORY_LIMIT_MAX,
  parseCommsOwnerHistoryArgs, readCommsOwnerHistory,
} from '../core/comms/owner-thread-history-mcp.js';
import type {
  CommsOwnerHistoryArgs, CommsOwnerHistoryDeps, CommsOwnerHistoryResult,
} from '../core/comms/owner-thread-history-mcp.js';

/** Bounds shared with the CLI read: the history read itself clamps limit at 500. */
export const FLEET_OWNER_HISTORY_LIMIT_DEFAULT = COMMS_OWNER_HISTORY_LIMIT_DEFAULT;
export const FLEET_OWNER_HISTORY_LIMIT_MAX = COMMS_OWNER_HISTORY_LIMIT_MAX;

export type FleetOwnerHistoryArgs = CommsOwnerHistoryArgs;
export type FleetOwnerHistoryDeps = CommsOwnerHistoryDeps;
export type FleetOwnerHistoryResult = CommsOwnerHistoryResult;

/** Validate MCP arguments into the shared history page — the shared core parser. */
export function parseFleetOwnerHistoryArgs(args: Record<string, unknown>): FleetOwnerHistoryArgs | null {
  return parseCommsOwnerHistoryArgs(args);
}

/**
 * One archived owner-thread page through the shared
 * `readOwnerThreadHistory` projection — the identical read
 * `phm fleet owner-history` runs and `ashlr_comms_owner_history` runs
 * identically on the native gateway.
 */
export function readFleetOwnerHistory(
  args: FleetOwnerHistoryArgs,
  deps: FleetOwnerHistoryDeps = {},
): Promise<FleetOwnerHistoryResult> {
  return readCommsOwnerHistory(args, deps);
}
