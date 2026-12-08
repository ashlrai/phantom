/**
 * `fleet_slack_trace` MCP adapter — a re-export shim. The parser,
 * shared trace-view read, five-second bound and degraded-evidence
 * verdict live in `src/core/comms/slack-trace-mcp.ts` (over
 * `src/core/comms/slack-trace-view.ts`, the same composition
 * `phm fleet slack-trace --json` prints) so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_slack_trace`) validate identically and can never
 * disagree on the argument rule, the row filters, the work-state
 * classification or the honest degraded coverage. See that module's
 * header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
export {
  COMMS_SLACK_TRACE_TIMEOUT_MS,
  parseCommsSlackTraceArgs as parseFleetSlackTraceArgs,
  readCommsSlackTrace as readFleetSlackTrace,
} from '../core/comms/slack-trace-mcp.js';
export type {
  CommsSlackTraceArgs as FleetSlackTraceArgs,
  CommsSlackTraceDeps as FleetSlackTraceDeps,
} from '../core/comms/slack-trace-mcp.js';
