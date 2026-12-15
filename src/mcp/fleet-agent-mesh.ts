/** Fleet server adapter for the shared MCP mesh reader. */
import { readAgentBusMesh } from '../core/agents/bus-mesh-mcp.js';
import type { AgentBusMeshDeps, AgentBusMeshResult } from '../core/agents/bus-mesh-mcp.js';
import type { MeshFilters } from '../core/agents/mesh.js';

export { parseAgentBusMeshArgs as parseFleetAgentMeshArgs } from '../core/agents/bus-mesh-mcp.js';
type FleetAgentMeshDeps = AgentBusMeshDeps;
type FleetAgentMeshResult = AgentBusMeshResult;

export function readFleetAgentMesh(
  filters?: MeshFilters,
  deps: FleetAgentMeshDeps = {},
): Promise<FleetAgentMeshResult> {
  return readAgentBusMesh(deps, filters);
}
