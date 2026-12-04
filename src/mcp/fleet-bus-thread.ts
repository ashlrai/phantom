/**
 * `fleet_bus_thread` MCP adapter — a re-export shim. The parser, reader
 * and reply-chain projection live in `src/core/agents/bus-thread-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_thread`) validate identically and can never disagree
 * on the argument rule, a filter's meaning or a chain's honest coverage.
 * See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
export {
  parseAgentBusThreadArgs as parseFleetBusThreadArgs,
  readAgentBusThreadTool as readFleetBusThread,
} from '../core/agents/bus-thread-mcp.js';
export type {
  AgentBusThreadArgs as FleetBusThreadArgs,
  AgentBusThreadDeps as FleetBusThreadDeps,
  AgentBusThreadResult as FleetBusThreadResult,
} from '../core/agents/bus-thread-mcp.js';
