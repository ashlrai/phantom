/**
 * `fleet_coordination_inbox` MCP adapter — a re-export shim. The parser,
 * reader and addressed-inbox projection live in
 * `src/core/fleet/coordination-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_fleet_coordination_inbox`) validate
 * identically and can never disagree on an argument rule, a filter's
 * meaning or a row's honest coverage. See that module's header for the
 * full contract.
 */
export {
  parseFleetCoordinationInboxArgs,
  readFleetCoordinationInbox,
} from '../core/fleet/coordination-mcp.js';
export type { FleetCoordinationInboxArgs } from '../core/fleet/coordination-mcp.js';
