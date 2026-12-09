/**
 * `fleet_owner_pair` MCP adapter — a re-export shim. The parser,
 * reader and owner-pairing status projection live in
 * `src/core/comms/owner-pair-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_owner_pair`) validate
 * identically and can never disagree on the argument rule, the
 * projection or a state's honest verdict. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsOwnerPairArgs, readCommsOwnerPair,
} from '../core/comms/owner-pair-mcp.js';
import type {
  CommsOwnerPairDeps, CommsOwnerPairResult,
} from '../core/comms/owner-pair-mcp.js';

export type FleetOwnerPairArgs = Record<string, never>;
export type FleetOwnerPairDeps = CommsOwnerPairDeps;
export type FleetOwnerPairResult = CommsOwnerPairResult;

/** Validate MCP arguments into the shared owner-pair read — the shared core parser. */
export function parseFleetOwnerPairArgs(args: Record<string, unknown>): FleetOwnerPairArgs | null {
  return parseCommsOwnerPairArgs(args);
}

/**
 * One owner-pair status through the shared `readOwnerPairStatus`
 * projection — the shared core read `ashlr_comms_owner_pair` runs
 * identically.
 */
export function readFleetOwnerPair(
  deps: FleetOwnerPairDeps = {},
): Promise<FleetOwnerPairResult> {
  return readCommsOwnerPair(deps);
}
