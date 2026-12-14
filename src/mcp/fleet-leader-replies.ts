/**
 * `fleet_leader_replies` MCP adapter — a re-export shim. The argument
 * parser, the server-owned plan-log resolution, the ranked
 * leader-replies read and the unavailable-on-throw honesty live in
 * `src/core/comms/leader-replies-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_leader_replies`)
 * validate identically and can never disagree on an argument rule, a
 * window bound, a reply's fields or the honest verdicts. See that
 * module's header for the full contract — the result is the
 * `leader.replies.v1` read plus MCP metadata: `sourceState` naming the
 * plan log healthy/missing/unknown, `windowed` naming a tail-truncated
 * journal, `replies` the merged newest-first digest, `entries` the
 * dated plan-log replies with their stable `plan-` ids, and
 * `filtered` matched/omitted when a filter narrowed the read.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsLeaderRepliesArgs, readCommsLeaderReplies,
} from '../core/comms/leader-replies-mcp.js';
import type {
  CommsLeaderRepliesArgs, CommsLeaderRepliesDeps, CommsLeaderRepliesResult,
} from '../core/comms/leader-replies-mcp.js';

export type FleetLeaderRepliesArgs = CommsLeaderRepliesArgs;
export type FleetLeaderRepliesDeps = CommsLeaderRepliesDeps;
export type FleetLeaderRepliesResult = CommsLeaderRepliesResult;

/** Validate MCP arguments into the shared window — the shared core parser. */
export function parseFleetLeaderRepliesArgs(args: Record<string, unknown>): FleetLeaderRepliesArgs | null {
  return parseCommsLeaderRepliesArgs(args);
}

/**
 * One leader-replies slice through the shared `readLeaderReplies`
 * projection — the identical read `phm leader replies` and
 * `ashlr_comms_leader_replies` run on the native gateway.
 */
export function readFleetLeaderReplies(
  args: FleetLeaderRepliesArgs,
  deps: FleetLeaderRepliesDeps = {},
): Promise<FleetLeaderRepliesResult> {
  return readCommsLeaderReplies(args, deps);
}
