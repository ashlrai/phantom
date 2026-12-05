/**
 * `fleet_agent_edges` MCP adapter — a re-export shim. The parser, reader
 * and per-read link projection live in
 * `src/core/agents/bus-edges-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_edges`) validate identically
 * and can never disagree on an argument rule, a filter's meaning or an
 * edge row's honest coverage. See that module's header for the full
 * contract.
 */
export {
  parseAgentBusEdgesArgs as parseFleetAgentEdgesArgs,
  readAgentBusEdges as readFleetAgentEdges,
} from '../core/agents/bus-edges-mcp.js';
export type {
  AgentBusEdgesArgs as FleetAgentEdgesArgs,
  AgentBusEdgesDeps as FleetAgentEdgesDeps,
  AgentBusEdgesResult as FleetAgentEdgesResult,
} from '../core/agents/bus-edges-mcp.js';
