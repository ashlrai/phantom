/**
 * `fleet_agent_inbox` MCP adapter — a re-export shim. The parser, reader and
 * per-agent addressed inbox page live in `src/core/agents/bus-inbox-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_inbox`) validate identically and can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. See that
 * module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`,
 * `fleet-agent-follow.ts` and the fleet tests import.
 */
import {
  AGENT_BUS_INBOX_LIMIT_DEFAULT, AGENT_BUS_INBOX_LIMIT_MAX,
  parseAgentBusInboxArgs, readAgentBusInbox,
} from '../core/agents/bus-inbox-mcp.js';
import type {
  AgentBusInboxArgs, AgentBusInboxDeps, AgentBusInboxFilters, AgentBusInboxResult,
} from '../core/agents/bus-inbox-mcp.js';

/** Largest `limit` the tool accepts — the shared inbox page bound the CLI read uses too. */
export const FLEET_AGENT_INBOX_LIMIT_MAX = AGENT_BUS_INBOX_LIMIT_MAX;
export const FLEET_AGENT_INBOX_LIMIT_DEFAULT = AGENT_BUS_INBOX_LIMIT_DEFAULT;

export type FleetAgentInboxFilters = AgentBusInboxFilters;
export type FleetAgentInboxArgs = AgentBusInboxArgs;
export type FleetAgentInboxDeps = AgentBusInboxDeps;
export type FleetAgentInboxResult = AgentBusInboxResult;

/** Validate MCP arguments into the shared inbox page — the shared core parser. */
export function parseFleetAgentInboxArgs(args: Record<string, unknown>): FleetAgentInboxArgs | null {
  return parseAgentBusInboxArgs(args);
}

/**
 * One addressed inbox page through the shared `readAgentInbox` projection —
 * the shared core read `ashlr_agent_bus_inbox` runs identically.
 */
export function readFleetAgentInbox(
  args: FleetAgentInboxArgs,
  deps: FleetAgentInboxDeps = {},
): Promise<FleetAgentInboxResult> {
  return readAgentBusInbox(args, deps);
}
