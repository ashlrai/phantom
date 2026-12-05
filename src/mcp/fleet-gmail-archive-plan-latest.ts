/**
 * `fleet_gmail_archive_plan_latest` MCP adapter — a re-export shim. The
 * parser, reader and saved-plan projection live in
 * `src/core/comms/gmail-archive-plan-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_gmail_archive_plan_latest`)
 * validate identically and can never disagree on an argument rule, a
 * missing verdict or a plan's sample-only honesty. See that module's header
 * for the full contract.
 */
export {
  parseFleetGmailArchivePlanLatestArgs,
  readFleetGmailArchivePlanLatest,
} from '../core/comms/gmail-archive-plan-mcp.js';
export type {
  FleetGmailArchivePlanLatestArgs,
  FleetGmailArchivePlanLatestReport,
} from '../core/comms/gmail-archive-plan-mcp.js';
