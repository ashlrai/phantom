/**
 * `fleet_imessage_path`/`fleet_imessage_acks` MCP adapters — re-export
 * shims. The parsers, readers, fixed-code path evidence, bounded ack
 * tail and unavailable-on-throw honesty live in
 * `src/core/comms/imessage-evidence-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_imessage_path`/
 * `ashlr_comms_imessage_acks`) validate identically and can never
 * disagree on the argument rule, the coverage markers or the honest
 * verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  DEFAULT_COMMS_IMESSAGE_ACKS, MAX_COMMS_IMESSAGE_ACKS,
  parseCommsImessageAcksArgs, parseCommsImessagePathArgs,
  readCommsImessageAcks, readCommsImessagePath,
} from '../core/comms/imessage-evidence-mcp.js';
import type {
  CommsImessageAcksArgs, CommsImessageAcksDeps, CommsImessageAcksReport,
  CommsImessagePathDeps, CommsImessagePathEvidence, CommsImessagePathReport,
  CommsImessageSourceState,
} from '../core/comms/imessage-evidence-mcp.js';

export const MAX_FLEET_IMESSAGE_ACKS = MAX_COMMS_IMESSAGE_ACKS;
export const DEFAULT_FLEET_IMESSAGE_ACKS = DEFAULT_COMMS_IMESSAGE_ACKS;

export type FleetImessageSourceState = CommsImessageSourceState;
export type FleetImessagePathEvidence = CommsImessagePathEvidence;
export type FleetImessageAcksArgs = CommsImessageAcksArgs;
export type FleetImessagePathReport = CommsImessagePathReport;
export type FleetImessageAcksReport = CommsImessageAcksReport;
export type FleetImessagePathDeps = CommsImessagePathDeps;
export type FleetImessageAcksDeps = CommsImessageAcksDeps;

/** Validate MCP arguments into the shared iMessage-path read — the shared core parser. */
export function parseFleetImessagePathArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsImessagePathArgs(args);
}

/** Validate MCP arguments into the shared iMessage-acks read — the shared core parser. */
export function parseFleetImessageAcksArgs(args: Record<string, unknown>): FleetImessageAcksArgs | null {
  return parseCommsImessageAcksArgs(args);
}

/**
 * One iMessage path-evidence read through the shared `checkIMessagePath`
 * projection — the identical report `ashlr fleet imessage-path`,
 * `phm fleet imessage-path` and `ashlr_comms_imessage_path` serve.
 */
export function readFleetImessagePath(
  deps: FleetImessagePathDeps = {},
): Promise<FleetImessagePathReport> {
  return readCommsImessagePath(deps);
}

/**
 * One bounded iMessage ack-tail read through the shared
 * `readImessageAckEvidence` projection — the identical report
 * `ashlr fleet imessage-acks`, `phm fleet imessage-acks` and
 * `ashlr_comms_imessage_acks` serve.
 */
export function readFleetImessageAcks(
  input: FleetImessageAcksArgs,
  deps: FleetImessageAcksDeps = {},
): Promise<FleetImessageAcksReport> {
  return readCommsImessageAcks(input, deps);
}
