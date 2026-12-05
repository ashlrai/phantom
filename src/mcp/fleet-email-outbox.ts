/**
 * `fleet_email_outbox` MCP adapter — a re-export shim. The parser, reader and
 * bounded outbox census live in `src/core/comms/email-outbox-mcp.ts` so the
 * isolated fleet server, the `ashlr fleet email-outbox --metadata-only` CLI
 * twin and the native `phm mcp` gateway (`ashlr_comms_email_outbox`)
 * validate identically and can never disagree on an argument rule, a
 * sourceState verdict or a row's honest coverage. See that module's header
 * for the full contract.
 */
export {
  MAX_FLEET_EMAIL_OUTBOX_ENTRIES,
  DEFAULT_FLEET_EMAIL_OUTBOX_ENTRIES,
  parseFleetEmailOutboxArgs,
  readFleetEmailOutbox,
} from '../core/comms/email-outbox-mcp.js';
export type {
  FleetEmailOutboxArgs,
  FleetEmailOutboxSourceState,
  FleetEmailOutboxReport,
  FleetEmailOutboxDeps,
} from '../core/comms/email-outbox-mcp.js';
