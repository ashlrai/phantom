/**
 * `fleet_agent_work` MCP adapter — a re-export shim. The parser, reader
 * and per-agent pending-work digest live in
 * `src/core/agents/bus-work-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_work`) validate identically
 * and can never disagree on an argument rule or a section's read state.
 * See that module's header for the full contract.
 */
export {
  parseAgentBusWorkArgs as parseFleetAgentWorkArgs,
  readAgentBusWork as readFleetAgentWork,
} from '../core/agents/bus-work-mcp.js';
export type {
  AgentBusWorkArgs as FleetAgentWorkArgs,
  AgentBusWorkDeps as FleetAgentWorkDeps,
} from '../core/agents/bus-work-mcp.js';
