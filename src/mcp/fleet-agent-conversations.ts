/**
 * `fleet_agent_conversations` MCP adapter — a re-export shim. The parser,
 * reader and per-page conversation projection live in
 * `src/core/agents/bus-conversations-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_agent_bus_conversations`)
 * validate identically and can never disagree on an argument rule, a
 * filter's meaning or a page's honest counts. See that module's header
 * for the full contract.
 */
export {
  parseAgentBusConversationsArgs as parseFleetAgentConversationsArgs,
  readAgentBusConversations as readFleetAgentConversations,
} from '../core/agents/bus-conversations-mcp.js';
export type {
  AgentBusConversationsArgs as FleetAgentConversationsArgs,
  AgentBusConversationsDeps as FleetAgentConversationsDeps,
  AgentBusConversationsResult as FleetAgentConversationsResult,
} from '../core/agents/bus-conversations-mcp.js';
