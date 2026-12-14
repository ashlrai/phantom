/**
 * `fleet_message_graph` MCP adapter — a re-export shim. The argument
 * parser, reader and organization-traffic projection live in
 * `src/core/agents/bus-message-graph-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_message_graph`) validate identically and can never
 * disagree on an argument rule, a filter's meaning or a group's honest
 * counts. See that module's header for the full contract.
 */
export {
  parseAgentBusMessageGraphArgs as parseFleetMessageGraphArgs,
  readAgentBusMessageGraph as readFleetMessageGraph,
} from '../core/agents/bus-message-graph-mcp.js';
export type {
  AgentBusMessageGraphArgs as FleetMessageGraphArgs,
  AgentBusMessageGraphDeps as FleetMessageGraphDeps,
  AgentBusMessageGraphResult as FleetMessageGraphResult,
} from '../core/agents/bus-message-graph-mcp.js';
