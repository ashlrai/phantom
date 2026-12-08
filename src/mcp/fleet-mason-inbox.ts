/**
 * `fleet_mason_inbox` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and inbox-entry projection live in
 * `src/core/comms/mason-inbox-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_mason_inbox`) validate
 * identically and can never disagree on the argument rule, the
 * conjunctive source/contains/priority/after/before filters, the
 * `limit` page cap or the honest healthy/missing/degraded plus
 * tailTruncated/matched/omitted/omittedUndated coverage flags. See
 * that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
export {
  COMMS_MASON_INBOX_LIMIT_DEFAULT as FLEET_MASON_INBOX_LIMIT_DEFAULT,
  COMMS_MASON_INBOX_LIMIT_MAX as FLEET_MASON_INBOX_LIMIT_MAX,
  parseCommsMasonInboxArgs as parseFleetMasonInboxArgs,
  readCommsMasonInbox as readFleetMasonInbox,
} from '../core/comms/mason-inbox-mcp.js';
export type {
  CommsMasonInboxArgs as FleetMasonInboxArgs,
  CommsMasonInboxDeps as FleetMasonInboxDeps,
  CommsMasonInboxResult as FleetMasonInboxResult,
} from '../core/comms/mason-inbox-mcp.js';
