/**
 * `fleet_agent_messages` MCP adapter — a re-export shim. The parser,
 * reader and per-page timeline projection live in
 * `src/core/agents/bus-messages-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_agent_bus_messages`)
 * validate identically and can never disagree on an argument rule, a
 * filter's meaning or a page's honest counts. See that module's
 * header for the full contract.
 */
export {
  parseAgentBusMessagesArgs as parseFleetAgentMessagesArgs,
  readAgentBusMessages as readFleetAgentMessages,
} from '../core/agents/bus-messages-mcp.js';
export type {
  AgentBusMessagesArgs as FleetAgentMessagesArgs,
  AgentBusMessagesDeps as FleetAgentMessagesDeps,
  AgentBusMessagesResult as FleetAgentMessagesResult,
} from '../core/agents/bus-messages-mcp.js';
