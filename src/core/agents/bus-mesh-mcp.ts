import { parseAgentMeshFilters, readAgentMesh, type MeshAgent, type MeshFilters } from './mesh.js';

export { parseAgentMeshFilters as parseAgentBusMeshArgs };

export interface AgentBusMeshDeps {
  /** Mesh read; defaults to the shared `readAgentMesh` projection `phm agents mesh status` runs. Tests inject a bound read or a spy. */
  mesh?: typeof readAgentMesh;
}

interface AgentBusMeshMeta {
  schemaVersion: 1;
  /** Joined from the persisted identity registry and retained bus receipts — not a live probe. */
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared mesh union with the MCP envelope metadata on every member. */
export type AgentBusMeshResult = AgentBusMeshMeta & (
  | ReturnType<typeof readAgentMesh>
  | { status: 'unavailable'; reason: 'agent-mesh-unreadable'; agents: MeshAgent[] }
);

/** Share the persisted mesh projection across both read-only MCP tools. */
export async function readAgentBusMesh(
  deps: AgentBusMeshDeps = {},
  filters?: MeshFilters,
): Promise<AgentBusMeshResult> {
  const mesh = deps.mesh ?? readAgentMesh;
  const meta: AgentBusMeshMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(filters ? mesh({}, filters) : mesh()) };
  } catch {
    return {
      ...meta, status: 'unavailable' as const,
      reason: 'agent-mesh-unreadable' as const, agents: [] as MeshAgent[],
    };
  }
}

/**
 * Execute one `ashlr_agent_bus_mesh` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * mesh — a throwing read keeps its own `unavailable` status and reason
 * rather than an invented roster.
 */
export async function handleAgentBusMeshTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentMeshFilters(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusMesh({}, parsed);
}
