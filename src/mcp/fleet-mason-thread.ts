/**
 * `fleet_mason_thread` MCP adapter — a re-export shim. The argument
 * parser, the server-owned runs/bus/config roots, the merged
 * cross-channel read and the unavailable-on-throw honesty live in
 * `src/core/comms/mason-thread-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_mason_thread`) validate
 * identically and can never disagree on an argument rule, a window
 * bound, a merged item's fields or the honest verdicts. See that
 * module's header for the full contract — the result is the
 * `phantom.mason.thread.v1` view plus MCP metadata: items each carrying
 * `at`, `dir`, `channel`, the scrubbed clipped `text`, the reply `state`
 * (RECEIVED/ASSIGNED/RUNNING/BLOCKED/VERIFIED, UNKNOWN when no source
 * proves one, null for the leader's own replies), `job_ids` and
 * `also_on`, with `gaps` naming every source that could not be read.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsMasonThreadArgs, readCommsMasonThread,
} from '../core/comms/mason-thread-mcp.js';
import type {
  CommsMasonThreadArgs, CommsMasonThreadDeps, CommsMasonThreadResult,
} from '../core/comms/mason-thread-mcp.js';

export type FleetMasonThreadArgs = CommsMasonThreadArgs;
export type FleetMasonThreadDeps = CommsMasonThreadDeps;
export type FleetMasonThreadResult = CommsMasonThreadResult;

/** Validate MCP arguments into the shared window — the shared core parser. */
export function parseFleetMasonThreadArgs(args: Record<string, unknown>): FleetMasonThreadArgs | null {
  return parseCommsMasonThreadArgs(args);
}

/**
 * One merged mason-thread slice through the shared `readMasonThread`
 * projection — the identical read `phm mason thread` and
 * `ashlr_comms_mason_thread` run on the native gateway.
 */
export function readFleetMasonThread(
  args: FleetMasonThreadArgs,
  deps: FleetMasonThreadDeps = {},
): Promise<FleetMasonThreadResult> {
  return readCommsMasonThread(args, deps);
}
