/**
 * `fleet_leader_thread` MCP adapter — a re-export shim. The argument
 * parser, the server-owned runs roots, the merged Leader conversation
 * read and the unavailable-on-throw honesty live in
 * `src/core/comms/leader-thread-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_leader_thread`) validate
 * identically and can never disagree on an argument rule, a window
 * bound, a merged entry's fields or the honest verdicts. See that
 * module's header for the full contract — the result is the
 * `leader.thread.v1` read plus MCP metadata: `sources` naming each
 * journal healthy/missing/unknown, `windowed` naming tail-truncated
 * journals, `thread` entries each carrying `at` (null = "time unknown"),
 * `from`, `channel`, `text`, `source` and `refs`, and `matched`/`omitted`
 * when the `limit` slice dropped entries.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsLeaderThreadArgs, readCommsLeaderThread,
} from '../core/comms/leader-thread-mcp.js';
import type {
  CommsLeaderThreadArgs, CommsLeaderThreadDeps, CommsLeaderThreadResult,
} from '../core/comms/leader-thread-mcp.js';

export type FleetLeaderThreadArgs = CommsLeaderThreadArgs;
export type FleetLeaderThreadDeps = CommsLeaderThreadDeps;
export type FleetLeaderThreadResult = CommsLeaderThreadResult;

/** Validate MCP arguments into the shared window — the shared core parser. */
export function parseFleetLeaderThreadArgs(args: Record<string, unknown>): FleetLeaderThreadArgs | null {
  return parseCommsLeaderThreadArgs(args);
}

/**
 * One merged leader-thread slice through the shared `readLeaderThread`
 * projection — the identical read `phm leader thread` and
 * `ashlr_comms_leader_thread` run on the native gateway.
 */
export function readFleetLeaderThread(
  args: FleetLeaderThreadArgs,
  deps: FleetLeaderThreadDeps = {},
): Promise<FleetLeaderThreadResult> {
  return readCommsLeaderThread(args, deps);
}
