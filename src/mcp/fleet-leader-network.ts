/**
 * `fleet_leader_network` MCP adapter — a re-export shim. The argument
 * parser, the server-owned runs-root resolution, the leader-network
 * route/digest ledger read and the unavailable-on-throw honesty live in
 * `src/core/comms/leader-network-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_leader_network`)
 * validate identically and can never disagree on an argument rule, a
 * filter's meaning, a row's fields or the honest verdicts. See that
 * module's header for the full contract — the result is the
 * `leader.network` ledger read plus MCP metadata: `sourceState` naming
 * the state file ok/missing/unavailable, `requests` the filtered
 * owner→leader/agent routes newest-first with their delivery legs and
 * reply outcomes, `digests` the away-digest receipts, and `matched`/
 * `omitted` the true filtered totals before and beyond the per-list
 * `limit` slice.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsLeaderNetworkArgs, readCommsLeaderNetwork,
} from '../core/comms/leader-network-mcp.js';
import type {
  CommsLeaderNetworkArgs, CommsLeaderNetworkDeps, CommsLeaderNetworkResult,
} from '../core/comms/leader-network-mcp.js';

export type FleetLeaderNetworkArgs = CommsLeaderNetworkArgs;
export type FleetLeaderNetworkDeps = CommsLeaderNetworkDeps;
export type FleetLeaderNetworkResult = CommsLeaderNetworkResult;

/** Validate MCP arguments into the shared window — the shared core parser. */
export function parseFleetLeaderNetworkArgs(args: Record<string, unknown>): FleetLeaderNetworkArgs | null {
  return parseCommsLeaderNetworkArgs(args);
}

/**
 * One leader-network ledger slice through the shared
 * `readLeaderNetworkState` projection — the identical bounded anchored
 * read the unified inbox's `leader-network` source and
 * `ashlr_comms_leader_network` run.
 */
export async function readFleetLeaderNetwork(
  args: FleetLeaderNetworkArgs,
  deps: FleetLeaderNetworkDeps = {},
): Promise<CommsLeaderNetworkResult> {
  return readCommsLeaderNetwork(args, deps);
}
