/**
 * `fleet_comms_health` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and degraded-read verdict live in
 * `src/core/comms/health-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_health`) validate identically
 * and can never disagree on the argument rule, the report projection
 * or the honest unknown coverage. See that module's header for the
 * full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseCommsHealthArgs, readCommsHealth,
} from '../core/comms/health-mcp.js';
import type { CommsHealthDeps, CommsHealthResult } from '../core/comms/health-mcp.js';

/** The health takes no caller input — every store root stays server-owned. */
export const parseFleetCommsHealthArgs = parseCommsHealthArgs;

export type FleetCommsHealthDeps = CommsHealthDeps;

/** The shared health union with the MCP envelope metadata on every member. */
export type FleetCommsHealthResult = CommsHealthResult;

/**
 * One comms health read through the shared `readTelegramHealth`
 * projection — the identical read `phm comms health --json`,
 * `fleet_comms_health` and `ashlr_comms_health` serve. Accepts the
 * deps object the `fleet-server.ts` `readers.commsHealth` slot and the
 * fleet tests take.
 */
export const readFleetCommsHealth = readCommsHealth;
