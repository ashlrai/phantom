/**
 * `fleet_agent_identities` MCP adapter — a re-export shim. The parser,
 * reader and roster projection live in
 * `src/core/agents/bus-identities-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway (`ashlr_agent_bus_identities`)
 * validate identically and can never disagree on the roster's shape or
 * its honesty rules. See that module's header for the full contract.
 */
export {
  parseAgentBusIdentitiesArgs as parseFleetAgentIdentitiesArgs,
  readAgentBusIdentities as readFleetAgentIdentities,
} from '../core/agents/bus-identities-mcp.js';
export type {
  AgentBusIdentitiesArgs as FleetAgentIdentitiesArgs,
  AgentBusIdentitiesDeps as FleetAgentIdentitiesDeps,
  AgentBusIdentitiesResult as FleetAgentIdentitiesResult,
} from '../core/agents/bus-identities-mcp.js';
