/**
 * `fleet_agent_identity` MCP adapter — a re-export shim. The parser,
 * reader and identity-card projection live in
 * `src/core/agents/bus-identity-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_agent_bus_identity`)
 * validate identically and can never disagree on an argument rule, a
 * ref verdict or a card's fields. See that module's header for the
 * full contract.
 */
export {
  parseAgentBusIdentityArgs as parseFleetAgentIdentityArgs,
  readAgentBusIdentity as readFleetAgentIdentity,
} from '../core/agents/bus-identity-mcp.js';
export type {
  AgentBusIdentityArgs as FleetAgentIdentityArgs,
  AgentBusIdentityDeps as FleetAgentIdentityDeps,
  AgentBusIdentityResult as FleetAgentIdentityResult,
} from '../core/agents/bus-identity-mcp.js';
