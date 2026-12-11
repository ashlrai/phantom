/**
 * Agent-bus mesh MCP adapter: the flat agent mesh — `readAgentMesh`, the
 * same read-only `agent-mesh.v1` projection `phm agents mesh status
 * [--json]` serves and the isolated fleet server's `fleet_agent_mesh`
 * wraps, where every other native bus read answers a question about one
 * slice of the bus — `ashlr_agent_bus_inbox` addressed mail,
 * `ashlr_agent_bus_work` the pending-work digest,
 * `ashlr_agent_bus_wakes` wake hints, `ashlr_agent_bus_messages` the
 * classified timeline, `ashlr_agent_bus_channels` the channel roster,
 * `ashlr_agent_bus_identity`/`ashlr_agent_bus_identities` one card and
 * the directory, `ashlr_agent_bus_conversations` the grouped threads,
 * `ashlr_agent_bus_edges` the message-link topology,
 * `ashlr_agent_bus_presence` one room's live heartbeats and
 * `phm_agent_roster` the live probed session roster — but none answers
 * the bus-native observation question an agent asks before it addresses
 * or waits on anyone: "which registered identities are observable right
 * now, under which direct `agent:<handle>` address, lane, last-seen,
 * current task and status" — without shelling out to `phm` or reaching
 * for the isolated fleet server.
 *
 * Served twice off this one implementation: `fleet_agent_mesh` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-agent-mesh.ts`
 * shim) and `ashlr_agent_bus_mesh` on the native `phm mcp` gateway
 * (`handleAgentBusMeshTool`), so the two surfaces can never disagree on
 * the argument rule or a row's honest verdict.
 *
 * `provider`, `lane`, `status` and `contains` are the only arguments,
 * all optional row filters under the same rule `phm agents mesh status`
 * flags and every sibling bus read's filters share — the shared
 * `parseAgentMeshFilters` validator admits no other key, so caller
 * roots, paths, working directories, agent refs and every unknown key
 * are refused before either store is read; every store root — the
 * identity registry, the retained bus store — and the read clock stays
 * server-owned because the shared gateway has no per-caller
 * `PHM_AGENT_ID` or `--root` the read could narrow to. On `ok` the
 * result is the projection's own `agent-mesh.v1` view plus MCP
 * metadata: `asOf` the read clock, `skipped` the tolerant scan's
 * verified damaged-row count, `filters` the applied narrowing when any
 * filter was supplied, and `agents` every registered identity joined to
 * its freshest retained `fleet.mesh` observation matching the filters —
 * `address`, `lane`, `lastSeen`, `currentTask`, `status` and whether
 * the row came from a `registry` runtime or a bus
 * `desktop`/`cli`/`imessage` observation. Unknown providers and
 * unobserved timestamps stay `null`, stale observations report
 * `unknown`/`offline`, the tolerant store scan's `skipped` count reports
 * verified damaged-row coverage, and a missing registry is an honest
 * empty `agents` list — no identities are registered to observe —
 * while an unreadable registry or bus store reports its own status,
 * never an invented mesh; a throwing read reports `unavailable`, never
 * an empty roster passed off as fact.
 *
 * Read-only: the read joins the identity registry and retained bus
 * receipts only — no probes, no network calls, no writes — and the tool
 * never publishes observations, registers identities or mutates claims.
 * Routing labels and observations are data, never authenticated identity,
 * presence proof or execution authority; no caller root, path or cwd is
 * accepted.
 */
import {
  parseAgentMeshFilters, readAgentMesh,
  type AgentMeshFilters, type MeshAgent,
} from './mesh.js';

/**
 * The mesh read's optional row filters — the same `provider`/`lane`/
 * `status`/`contains` dimensions `phm agents mesh status` flags take,
 * validated by the shared `parseAgentMeshFilters` contract both MCP
 * surfaces and the CLI run.
 */
export type AgentBusMeshArgs = AgentMeshFilters;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only the
 * four filter keys are admitted — caller roots, agent refs, limits and
 * every unknown key are refused before either store is read, and each
 * filter value takes the same rule its sibling read applies.
 */
export function parseAgentBusMeshArgs(args: Record<string, unknown>): AgentBusMeshArgs | null {
  return parseAgentMeshFilters(args);
}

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

/**
 * One fleet-wide mesh read through the shared `readAgentMesh` projection —
 * the identical read `phm agents mesh status` and `fleet_agent_mesh` run,
 * so registry joining, observation freshness, expiry, the tolerant scan's
 * skipped count, the row filters and every status verdict can never
 * diverge between the CLI and either MCP surface. The parsed filters
 * forward verbatim as the projection's second argument — store roots and
 * the read clock stay server-owned. Non-ok results pass through
 * untouched with their own status and empty `agents` list: an unreadable
 * registry or bus store is never an invented mesh — while `ok` keeps the
 * projection's `agent-mesh.v1` schema tag, `asOf` clock, the applied
 * `filters` echo and every agent row's address, lane, last-seen, current
 * task, status and observation source. A throwing read reports
 * `unavailable` with an empty list and its own reason — the same honesty
 * the per-store failure statuses apply — never an invented roster.
 */
export async function readAgentBusMesh(
  args: AgentBusMeshArgs = {},
  deps: AgentBusMeshDeps = {},
): Promise<AgentBusMeshResult> {
  const mesh = deps.mesh ?? readAgentMesh;
  const meta: AgentBusMeshMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...mesh({}, args) };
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
  const parsed = parseAgentBusMeshArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusMesh(parsed);
}
