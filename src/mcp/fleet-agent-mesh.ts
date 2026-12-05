/**
 * `fleet_agent_mesh` MCP adapter — a re-export shim. The argument
 * parser, the server-owned mesh read and the projection live in
 * `src/core/agents/bus-mesh-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_agent_bus_mesh`) validate identically
 * and can never disagree on the argument rule, the read or the honest
 * verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusMeshArgs, readAgentBusMesh,
} from '../core/agents/bus-mesh-mcp.js';
import type {
  AgentBusMeshDeps, AgentBusMeshResult,
} from '../core/agents/bus-mesh-mcp.js';

export type FleetAgentMeshDeps = AgentBusMeshDeps;
export type FleetAgentMeshResult = AgentBusMeshResult;

/** Validate MCP arguments into the shared mesh read — the shared core parser. */
export function parseFleetAgentMeshArgs(args: Record<string, unknown>): Record<string, never> | null {
  return parseAgentBusMeshArgs(args);
}

/**
 * One fleet-wide mesh read through the shared `readAgentMesh` projection —
 * the shared core read `ashlr_agent_bus_mesh` runs identically.
 */
export function readFleetAgentMesh(
  deps: FleetAgentMeshDeps = {},
): Promise<FleetAgentMeshResult> {
  return readAgentBusMesh(deps);
}
