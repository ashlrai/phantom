/**
 * `fleet_agent_chat` MCP adapter — a re-export shim. The parser, reader
 * and per-channel chat transcript live in
 * `src/core/agents/bus-chat-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_chat`) validate identically
 * and can never disagree on an argument rule, a filter's meaning or a
 * page's honest counts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  AGENT_BUS_CHAT_LIMIT_DEFAULT, AGENT_BUS_CHAT_LIMIT_MAX,
  parseAgentBusChatArgs, readAgentBusChat,
} from '../core/agents/bus-chat-mcp.js';
import type {
  AgentBusChatArgs, AgentBusChatDeps, AgentBusChatResult,
} from '../core/agents/bus-chat-mcp.js';

/** Largest `limit` the tool accepts — the shared chat read's own page bound. */
export const FLEET_AGENT_CHAT_LIMIT_MAX = AGENT_BUS_CHAT_LIMIT_MAX;
/** The `limit` the read itself defaults to when the argument is absent. */
export const FLEET_AGENT_CHAT_LIMIT_DEFAULT = AGENT_BUS_CHAT_LIMIT_DEFAULT;

export type FleetAgentChatArgs = AgentBusChatArgs;
export type FleetAgentChatDeps = AgentBusChatDeps;
export type FleetAgentChatResult = AgentBusChatResult;

/** Validate MCP arguments into the shared chat query — the shared core parser. */
export function parseFleetAgentChatArgs(args: Record<string, unknown>): FleetAgentChatArgs | null {
  return parseAgentBusChatArgs(args);
}

/**
 * One per-channel `run:`/`outcome:` chat read through the shared
 * `readAgentChat` projection — the shared core read
 * `ashlr_agent_bus_chat` runs identically.
 */
export function readFleetAgentChat(
  args: FleetAgentChatArgs,
  deps: FleetAgentChatDeps = {},
): Promise<FleetAgentChatResult> {
  return readAgentBusChat(args, deps);
}
