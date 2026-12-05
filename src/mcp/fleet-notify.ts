/**
 * `fleet_notify_rules` and `fleet_notify_route` MCP adapters: re-export
 * shim. The argument parsers, the rules/route reads, the
 * phantom.notify.rules.v1 / phantom.notify.plan.v1 projections, the
 * server-owned owner-config composition and the
 * unavailable-on-throw honesty live in
 * `src/core/comms/notify-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_notify_rules`/
 * `ashlr_comms_notify_route`) validate identically and can never
 * disagree on the selector rule, the file-vs-defaults source, the
 * inside-team draft rule or the honest verdicts. See that module's
 * header for the full contract — the rules view reports source,
 * problem, the six rule rows and the desktop mirror; the route plan
 * classifies the update, resolves the rule, marks outside-team
 * recipients draft-only and orders the delivery steps on the one owner
 * thread; sent is always false and nothing is written, queued or sent.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  COMMS_NOTIFY_UPDATE_MAX_BYTES, parseCommsNotifyRouteArgs, parseCommsNotifyRulesArgs,
  readCommsNotifyRoute, readCommsNotifyRules,
} from '../core/comms/notify-mcp.js';
import type {
  CommsNotifyDeps, CommsNotifyRouteArgs, CommsNotifyRouteResult, CommsNotifyRulesResult,
} from '../core/comms/notify-mcp.js';

export const FLEET_NOTIFY_UPDATE_MAX_BYTES = COMMS_NOTIFY_UPDATE_MAX_BYTES;

export type FleetNotifyRouteArgs = CommsNotifyRouteArgs;
export type FleetNotifyDeps = CommsNotifyDeps;
export type FleetNotifyRulesResult = CommsNotifyRulesResult;
export type FleetNotifyRouteResult = CommsNotifyRouteResult;

/**
 * Runtime argument validation identical to the native gateway's: the
 * rules view takes no arguments and the route plan takes only the
 * bounded update object plus the optional availability scenario; any
 * other key — including caller dir, root, cwd, path, config, send,
 * enqueue, poll or claim options — is an argument error rejected before
 * any filesystem read.
 */
export function parseFleetNotifyRulesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseCommsNotifyRulesArgs(args);
}

/** The same route-argument validation the native gateway runs. */
export function parseFleetNotifyRouteArgs(args: Record<string, unknown>): FleetNotifyRouteArgs | null {
  return parseCommsNotifyRouteArgs(args);
}

/**
 * One rules view through the shared `readCommsNotifyRules` read — the
 * identical report `ashlr_comms_notify_rules`, `phm notify rules
 * --json`, `GET /api/notify/rules` and the desktop Rules card serve.
 */
export function readFleetNotifyRules(deps: FleetNotifyDeps = {}): Promise<FleetNotifyRulesResult> {
  return readCommsNotifyRules(deps);
}

/**
 * One delivery plan through the shared `readCommsNotifyRoute` read —
 * the identical plan `ashlr_comms_notify_route`, `phm notify route
 * <update.json>` and the native gateway serve.
 */
export function readFleetNotifyRoute(
  input: FleetNotifyRouteArgs,
  deps: FleetNotifyDeps = {},
): Promise<FleetNotifyRouteResult> {
  return readCommsNotifyRoute(input, deps);
}
