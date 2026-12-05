/**
 * `fleet_drafts` MCP adapter — a re-export shim. The parser, reader,
 * envelope metadata and drafts projection live in
 * `src/core/comms/drafts-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_drafts`) validate identically
 * and can never disagree on the argument rule, the conjunctive
 * status/id filters, the metadata-only rows or the honest
 * `total`/`matched`/`unavailable` counts. See that module's header for
 * the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`
 * and the fleet tests import.
 */
export {
  parseCommsDraftsArgs as parseFleetDraftsArgs,
  readCommsDrafts as readFleetDrafts,
} from '../core/comms/drafts-mcp.js';
export type {
  CommsDraftsArgs as FleetDraftsArgs,
  CommsDraftsDeps as FleetDraftsDeps,
  CommsDraftsResult as FleetDraftsResult,
  CommsDraftSummary as FleetDraftSummary,
} from '../core/comms/drafts-mcp.js';
