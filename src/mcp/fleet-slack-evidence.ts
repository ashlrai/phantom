/**
 * `fleet_slack_evidence` MCP adapter — a re-export shim. The parser,
 * reader, message-selection post-filter, freshness recompute and
 * unavailable-evidence degradation live in
 * `src/core/comms/slack-evidence-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_slack_evidence`)
 * validate identically and can never disagree on the argument rule,
 * the row projection or the honest coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsSlackEvidenceArgs, readCommsSlackEvidence,
} from '../core/comms/slack-evidence-mcp.js';
import type {
  CommsSlackEvidenceArgs, CommsSlackEvidenceBundle, CommsSlackEvidenceDeps,
} from '../core/comms/slack-evidence-mcp.js';

export type FleetSlackEvidenceArgs = CommsSlackEvidenceArgs;
export type FleetSlackEvidenceBundle = CommsSlackEvidenceBundle;
export type FleetSlackEvidenceDeps = CommsSlackEvidenceDeps;

/** Validate MCP arguments into the shared Slack evidence read — the shared core parser. */
export function parseFleetSlackEvidenceArgs(args: Record<string, unknown>): FleetSlackEvidenceArgs | null {
  return parseCommsSlackEvidenceArgs(args);
}

/**
 * One durable Slack evidence-bundle read through the shared
 * `readSlackEvidenceBundle` collector — the identical bundle `phm
 * fleet slack-evidence`, `fleet_slack_evidence` and
 * `ashlr_comms_slack_evidence` serve. Accepts the deps object the
 * fleet surface has always taken (runs/state roots and clock are test
 * seams; the shipped read keeps the server-owned roots).
 */
export function readFleetSlackEvidence(
  input: FleetSlackEvidenceArgs,
  deps: FleetSlackEvidenceDeps = {},
): Promise<FleetSlackEvidenceBundle> {
  return readCommsSlackEvidence(input, deps);
}
