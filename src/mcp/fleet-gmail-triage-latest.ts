/**
 * `fleet_gmail_triage_latest` MCP adapter — a re-export shim. The parser,
 * reader and saved-result projection live in
 * `src/core/comms/gmail-triage-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_comms_gmail_triage_latest`) validate
 * identically and can never disagree on an argument rule, a missing verdict
 * or a record's sample-only honesty. See that module's header for the full
 * contract.
 */
export {
  parseFleetGmailTriageLatestArgs,
  readFleetGmailTriageLatest,
} from '../core/comms/gmail-triage-mcp.js';
export type {
  FleetGmailTriageInboxEntry,
  FleetGmailTriageLatestReport,
} from '../core/comms/gmail-triage-mcp.js';
