/**
 * `fleet_peer_inbox` MCP adapter — a re-export shim. The parser, reader
 * and admitted peer-mail page live in `src/core/agents/bus-peer-inbox-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_peer_inbox`) validate identically and can never
 * disagree on an argument rule, a filter's meaning or a page's honest
 * counts. See that module's header for the full contract — `agent` is
 * required, the result's `callsigns`/`admittedFor` name which enrolled
 * peer session has each row pending, and every store's own
 * missing/available/unavailable coverage stays honest.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  AGENT_BUS_PEER_INBOX_LIMIT_DEFAULT, AGENT_BUS_PEER_INBOX_LIMIT_MAX,
  parseAgentBusPeerInboxArgs, readAgentBusPeerInbox,
} from '../core/agents/bus-peer-inbox-mcp.js';
import type {
  AgentBusPeerInboxArgs, AgentBusPeerInboxOptions, AgentBusPeerInboxResult,
} from '../core/agents/bus-peer-inbox-mcp.js';

/** Largest `limit` the tool accepts — the shared bus page bound the inbox/channel reads use too. */
export const FLEET_PEER_INBOX_LIMIT_MAX = AGENT_BUS_PEER_INBOX_LIMIT_MAX;
export const FLEET_PEER_INBOX_LIMIT_DEFAULT = AGENT_BUS_PEER_INBOX_LIMIT_DEFAULT;

export type FleetPeerInboxArgs = AgentBusPeerInboxArgs;
export type FleetPeerInboxDeps = AgentBusPeerInboxOptions;
export type FleetPeerInboxResult = AgentBusPeerInboxResult;

/** Validate MCP arguments into the shared admitted peer-mail page — the shared core parser. */
export function parseFleetPeerInboxArgs(args: Record<string, unknown>): FleetPeerInboxArgs | null {
  return parseAgentBusPeerInboxArgs(args);
}

/**
 * One admitted peer-mail page through the shared `readAgentBusPeerInbox`
 * projection — the shared core read `ashlr_agent_bus_peer_inbox` runs
 * identically, with every store root server-owned under the ashlr home.
 */
export function readFleetPeerInbox(
  args: FleetPeerInboxArgs,
  deps: FleetPeerInboxDeps = {},
): Promise<FleetPeerInboxResult> {
  return readAgentBusPeerInbox(args, deps);
}
