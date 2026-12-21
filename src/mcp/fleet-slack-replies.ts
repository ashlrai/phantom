/**
 * `fleet_slack_replies` MCP adapter — a re-export shim. The parser,
 * replies-slice projection, five-second bound and degraded-read verdict
 * live in `src/core/comms/slack-replies-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_slack_replies`) validate identically and can never
 * disagree on the argument rule, the evidence projection or the honest
 * unknown coverage. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_SLACK_REPLIES_TIMEOUT_MS, readCommsSlackReplies,
} from '../core/comms/slack-replies-mcp.js';
import type { CommsSlackRepliesDeps } from '../core/comms/slack-replies-mcp.js';

export const FLEET_SLACK_REPLIES_TIMEOUT_MS = COMMS_SLACK_REPLIES_TIMEOUT_MS;

export type FleetSlackRepliesDeps = CommsSlackRepliesDeps;

/**
 * One bounded reply-binding read through the shared offline bridge
 * projection — the identical document `fleet_slack_replies` and
 * `ashlr_comms_slack_replies` serve. Accepts either the deps object or
 * a bare injected reader (the shape `fleet-server.ts`'s
 * `readers.slackReplies` slot has always taken), plus the optional
 * bound override the bounded read has always taken.
 */
export function readFleetSlackReplies(
  readOrDeps?: (() => Promise<unknown>) | FleetSlackRepliesDeps,
  timeoutMs?: number,
): Promise<unknown> {
  const deps: FleetSlackRepliesDeps = typeof readOrDeps === 'function'
    ? { replies: readOrDeps, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { ...(readOrDeps ?? {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return readCommsSlackReplies(deps);
}
