/**
 * `fleet_claim_notices` MCP adapter — a re-export shim. The parser,
 * reader, five-second bound and degraded-read verdict live in
 * `src/core/comms/claim-notices-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_claim_notices`)
 * validate identically and can never disagree on the argument rule,
 * the bound or the honest unknown coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_CLAIM_NOTICES_TIMEOUT_MS, parseCommsClaimNoticesArgs, readCommsClaimNotices,
} from '../core/comms/claim-notices-mcp.js';
import type { CommsClaimNoticesDeps } from '../core/comms/claim-notices-mcp.js';

export const FLEET_CLAIM_NOTICES_TIMEOUT_MS = COMMS_CLAIM_NOTICES_TIMEOUT_MS;

export function parseFleetClaimNoticesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsClaimNoticesArgs(args);
}

export type FleetClaimNoticesDeps = CommsClaimNoticesDeps;

/**
 * One bounded claim-notice view read — the identical document
 * `phm fleet claim-notices`, `fleet_claim_notices` and
 * `ashlr_comms_claim_notices` serve. Accepts either the deps object
 * or a bare injected reader (the shape `fleet-server.ts`'s
 * `readers.claimNotices` slot has always taken).
 */
export function readFleetClaimNotices(
  readOrDeps?: (() => Promise<unknown>) | FleetClaimNoticesDeps,
  timeoutMs?: number,
): Promise<unknown> {
  const deps: FleetClaimNoticesDeps = typeof readOrDeps === 'function'
    ? { view: readOrDeps, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { ...(readOrDeps ?? {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return readCommsClaimNotices(deps);
}
