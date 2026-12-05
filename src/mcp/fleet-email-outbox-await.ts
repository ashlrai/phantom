/**
 * `fleet_email_outbox_await` MCP adapter — a re-export shim. The parser,
 * reader and bounded wait live in
 * `src/core/comms/email-outbox-await-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_comms_email_outbox_await`)
 * validate identically and can never disagree on an argument rule, a
 * sourceState verdict or a row's honest coverage. See that module's
 * header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
export {
  MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS,
  MIN_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS,
  MAX_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS,
  DEFAULT_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS,
  parseFleetEmailOutboxAwaitArgs,
  readFleetEmailOutboxAwait,
} from '../core/comms/email-outbox-await-mcp.js';
export type {
  FleetEmailOutboxAwaitArgs,
  FleetEmailOutboxAwaitSourceState,
  FleetEmailOutboxAwaitReport,
  FleetEmailOutboxAwaitDeps,
} from '../core/comms/email-outbox-await-mcp.js';
