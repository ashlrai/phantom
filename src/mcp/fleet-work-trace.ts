/**
 * `fleet_work_trace` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and trace projection live in
 * `src/core/comms/work-trace-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_work_trace`)
 * validate identically and can never disagree on the argument
 * rule, the evidence composition or the honest per-source
 * coverage. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`
 * and the fleet tests import.
 */
export {
  parseCommsWorkTraceArgs as parseFleetWorkTraceArgs,
  readCommsWorkTrace as readFleetWorkTrace,
} from '../core/comms/work-trace-mcp.js';
export type {
  CommsWorkTraceArgs as FleetWorkTraceArgs,
  CommsWorkTraceDeps as FleetWorkTraceDeps,
  CommsWorkTraceItem as FleetWorkTraceItem,
  CommsWorkTraceResult as FleetWorkTraceResult,
} from '../core/comms/work-trace-mcp.js';
