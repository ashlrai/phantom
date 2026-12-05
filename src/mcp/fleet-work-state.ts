/**
 * `fleet_work_state` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and reply-state projection live in
 * `src/core/comms/work-state-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_work_state`)
 * validate identically and can never disagree on the argument
 * rule, the thread dedup or the honest per-store coverage. See
 * that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`
 * and the fleet tests import.
 */
export {
  parseCommsWorkStateArgs as parseFleetWorkStateArgs,
  readCommsWorkState as readFleetWorkState,
} from '../core/comms/work-state-mcp.js';
export type {
  CommsWorkStateArgs as FleetWorkStateArgs,
  CommsWorkStateDeps as FleetWorkStateDeps,
  CommsWorkStateResult as FleetWorkStateResult,
} from '../core/comms/work-state-mcp.js';
