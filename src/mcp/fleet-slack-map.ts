/**
 * `fleet_slack_map` MCP adapter — a re-export shim. The parser,
 * snapshot validation, reader, path projection, five-second bound and
 * degraded-read verdict live in `src/core/comms/slack-map-mcp.ts` so
 * the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_comms_slack_map`) validate identically and can never
 * disagree on the argument rule, the report projection or the honest
 * unknown coverage. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_SLACK_MAP_TIMEOUT_MS, parseCommsSlackMapArgs, projectCommsSlackMapReport,
  readCommsSlackMap,
} from '../core/comms/slack-map-mcp.js';
import type {
  CommsSlackMapArgs, CommsSlackMapDeps,
} from '../core/comms/slack-map-mcp.js';
import type { SlackMapReport } from '../core/agents/slack-status.js';

export const FLEET_SLACK_MAP_TIMEOUT_MS = COMMS_SLACK_MAP_TIMEOUT_MS;

export type FleetSlackMapArgs = CommsSlackMapArgs;
export type FleetSlackMapDeps = CommsSlackMapDeps;

/** Validate MCP arguments into the shared map read — the shared core parser. */
export function parseFleetSlackMapArgs(args: Record<string, unknown>): FleetSlackMapArgs | null {
  return parseCommsSlackMapArgs(args);
}

/**
 * The CLI report with the one host-path field reduced to its basename:
 * the fleet surface reports which config file state was read, never
 * where the home directory lives. Every other field passes through
 * verbatim.
 */
export function projectFleetSlackMapReport(report: SlackMapReport): SlackMapReport {
  return projectCommsSlackMapReport(report);
}

/**
 * One bounded map read through the shared offline projection — the
 * identical report `phm channels slack map --json`, `fleet_slack_map`
 * and `ashlr_comms_slack_map` serve. Accepts either the deps object or
 * a bare injected reader (the shape `fleet-server.ts`'s `readers.slackMap`
 * slot takes is the input-only call; tests may inject either), plus the
 * optional bound override the bounded read has always taken.
 */
export function readFleetSlackMap(
  input: FleetSlackMapArgs,
  readOrDeps?: ((input: FleetSlackMapArgs) => Promise<unknown>) | FleetSlackMapDeps,
  timeoutMs?: number,
): Promise<unknown> {
  const deps: FleetSlackMapDeps = typeof readOrDeps === 'function'
    ? { map: readOrDeps, ...(timeoutMs === undefined ? {} : { timeoutMs }) }
    : { ...(readOrDeps ?? {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  return readCommsSlackMap(input, deps);
}
