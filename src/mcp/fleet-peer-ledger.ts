/**
 * `fleet_peer_ledger` MCP adapter — a re-export shim. The argument
 * parser, the peer-ledger read, the unavailable-on-throw honesty and
 * the authority note live in `src/core/agentnet/peer-ledger-mcp.ts` so
 * the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_peer_ledger`) validate identically and can never
 * disagree on the argument rule, the pair grammar or the honest
 * verdict. See that module's header for the full contract — an empty
 * call returns the truncated aggregate report, `fromAgent` and
 * `target` together select one exact pair before the display slice,
 * and a missing match is never proof of enrollment or quota.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`,
 * `fleet-bridge-check.ts` and the fleet tests import.
 */
export {
  NOTE, parseFleetPeerLedgerArgs, readFleetPeerLedger,
  type FleetPeerLedgerArgs, type FleetPeerLedgerDeps, type FleetPeerLedgerReport,
} from '../core/agentnet/peer-ledger-mcp.js';
