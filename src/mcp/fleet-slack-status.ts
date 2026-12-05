/**
 * `fleet_slack_status` MCP adapter — a re-export shim. The parser,
 * reader, path projection, five-second bound and degraded-read verdict
 * live in `src/core/comms/slack-status-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway (`ashlr_comms_slack_status`)
 * validate identically and can never disagree on the argument rule, the
 * report projection or the honest unknown coverage. See that module's
 * header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_SLACK_STATUS_TIMEOUT_MS, projectCommsSlackBridgeStatus, readCommsSlackStatus,
} from '../core/comms/slack-status-mcp.js';
import type { CommsSlackStatusDeps } from '../core/comms/slack-status-mcp.js';
import type { SlackBridgeStatus } from '../core/agents/slack-status.js';

export const FLEET_SLACK_STATUS_TIMEOUT_MS = COMMS_SLACK_STATUS_TIMEOUT_MS;

/**
 * The CLI report with the one host-path field reduced to its basename:
 * the fleet surface reports which config file state was read, never where
 * the home directory lives. Every other field passes through verbatim.
 */
export function projectFleetSlackBridgeStatus(status: SlackBridgeStatus): SlackBridgeStatus {
  return projectCommsSlackBridgeStatus(status);
}

export type FleetSlackStatusDeps = CommsSlackStatusDeps;

/**
 * One bounded status read through the shared offline bridge projection
 * — the identical report `phm channels slack status --json`,
 * `fleet_slack_status` and `ashlr_comms_slack_status` serve. Accepts
 * either the deps object or a bare injected reader (the shape
 * `fleet-server.ts`'s `readers.slackStatus` slot has always taken),
 * plus the optional bound override the bounded read has always taken.
 */
export function readFleetSlackStatus(
  readOrDeps?: (() => Promise<unknown>) | FleetSlackStatusDeps,
  timeoutMs?: number,
): Promise<unknown> {
  const deps: FleetSlackStatusDeps = typeof readOrDeps === 'function'
    ? { status: readOrDeps, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { ...(readOrDeps ?? {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return readCommsSlackStatus(deps);
}
