/**
 * `fleet_comms_requests` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and request-ledger projection live in
 * `src/core/comms/requests-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_requests`) validate identically
 * and can never disagree on the argument rule, the conjunctive
 * status/type/kind/id/since/before/contains filters, the `limit` page
 * cap or the honest missing/available/unavailable plus
 * `windowed`/`skipped` coverage flags. See that module's header for the
 * full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
export {
  COMMS_REQUEST_STATUSES as FLEET_COMMS_REQUEST_STATUSES,
  COMMS_REQUEST_TYPES as FLEET_COMMS_REQUEST_TYPES,
  COMMS_REQUESTS_LIMIT_DEFAULT as FLEET_COMMS_REQUESTS_LIMIT_DEFAULT,
  COMMS_REQUESTS_LIMIT_MAX as FLEET_COMMS_REQUESTS_LIMIT_MAX,
  parseCommsRequestsArgs as parseFleetCommsRequestsArgs,
  readCommsRequestsLedger as readFleetCommsRequests,
} from '../core/comms/requests-mcp.js';
export type {
  CommsRequestsArgs as FleetCommsRequestsArgs,
  CommsRequestsDeps as FleetCommsRequestsDeps,
  CommsRequestsResult as FleetCommsRequestsResult,
} from '../core/comms/requests-mcp.js';
