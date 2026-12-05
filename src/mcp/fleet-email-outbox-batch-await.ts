/**
 * `fleet_email_outbox_batch_await` MCP adapter — a re-export shim. The
 * parser, reader and bounded batch wait live in
 * `src/core/comms/email-outbox-batch-await-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_email_outbox_batch_await`) validate identically and can
 * never disagree on an argument rule, a sourceState verdict or a row's
 * honest coverage. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
export {
  MAX_FLEET_EMAIL_OUTBOX_BATCH_AWAIT_NAMES,
  parseFleetEmailOutboxBatchAwaitArgs,
  readFleetEmailOutboxBatchAwait,
} from '../core/comms/email-outbox-batch-await-mcp.js';
export type {
  FleetEmailOutboxBatchAwaitArgs,
  FleetEmailOutboxBatchAwaitReport,
  FleetEmailOutboxBatchAwaitDeps,
} from '../core/comms/email-outbox-batch-await-mcp.js';
