/**
 * `fleet_teammate_latency` MCP adapter — a re-export shim. The
 * argument parser, the latency read, the envelope metadata and the
 * honest coverage marks live in
 * `src/core/comms/teammate-latency-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_teammate_latency`) validate identically and can never
 * disagree on the window/target bounds, the sourceState passthrough
 * or the unavailable-on-throw honesty. See that module's header for
 * the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`
 * and the fleet tests import.
 */
export {
  parseCommsTeammateLatencyArgs as parseFleetTeammateLatencyArgs,
  readCommsTeammateLatency as readFleetTeammateLatency,
} from '../core/comms/teammate-latency-mcp.js';
export type {
  CommsTeammateLatencyArgs as FleetTeammateLatencyArgs,
  CommsTeammateLatencyDeps as FleetTeammateLatencyDeps,
  CommsTeammateLatencyResult as FleetTeammateLatencyResult,
  CommsTeammateLatencyUnavailable as FleetTeammateLatencyUnavailable,
} from '../core/comms/teammate-latency-mcp.js';
