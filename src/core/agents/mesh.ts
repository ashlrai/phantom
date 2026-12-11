/** Flat observations over existing v2 context bodies. Routing metadata is not authority. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appendBusInbox, scanBusInbox, type BusInboxOptions } from '../fleet/bus-inbox.js';
import { scrubSecrets } from '../util/scrub.js';
import { agentAddress, agentHandleSchema, readAgentRegistry, registerAgentIdentity, resolveAgent,
  type AgentRegistry } from './bus-identity.js';
import { contextBodySchema, providerSchema } from './bus-v2-schema.js';
import { localWriteGate } from './send-gate.js';

export const MESH_TTL_MS = 600_000;
export const MESH_FRESH_MS = 120_000;
const epoch = z.number().int().nonnegative().safe();
const observationSchema = z.object({
  source: z.enum(['desktop', 'cli', 'imessage']),
  agent: z.string().min(1).max(128), displayName: z.string().min(1).max(128),
  provider: providerSchema.nullable(), lane: z.string().min(1).max(128),
  lastSeen: epoch.nullable(), currentTask: z.string().min(1).max(1024).nullable(),
  status: z.enum(['active', 'idle', 'offline', 'unknown']), expiresAt: epoch.nullable(),
}).strict();
export type MeshObservation = z.infer<typeof observationSchema>;
export interface MeshAgent extends Omit<MeshObservation, 'expiresAt' | 'source'> {
  address: string; source: MeshObservation['source'] | 'registry'; observedAt: number | null;
}

export interface AgentMeshReadOptions extends BusInboxOptions {
  /**
   * `--agent <ref>`: narrow the roster to one identity — a bare handle,
   * `agent:<handle>`, stable id or alias `resolveAgent` accepts, resolved
   * exactly like every other bus read's agent ref (never case-folded). A ref
   * naming no registered identity keeps exact handle/`agent:` address
   * matching only, so unknown identity state never widens the read; absent,
   * the whole roster reports.
   */
  agent?: string;
}

/**
 * The `--agent` mesh filter as a row predicate over the folded roster: a ref
 * `resolveAgent` proves keeps only that identity's row — `row.agent` is the
 * handle every registry seed and bus observation already folded to, the same
 * key the agents map holds. A ref naming no registered identity keeps exact
 * handle or `agent:<handle>` address matching only — the same exact-label
 * fallback every other bus read's agent ref filter applies, so unknown
 * identity state never widens the read.
 */
function meshAgentPredicate(registry: AgentRegistry, ref: string): (row: MeshAgent) => boolean {
  const identity = resolveAgent(registry, ref);
  return identity !== undefined
    ? row => row.agent === identity.handle
    : row => row.agent === ref || row.address === ref;
}

/** No writes, probes, network calls, role checks or claim mutations. */
export function readAgentMesh(options: AgentMeshReadOptions = {}) {
  const now = (options.now ?? Date.now)(), fixed = { ...options, now: () => now };
  const registry = readAgentRegistry(fixed);
  if (registry.status !== 'ok') return { status: 'unavailable' as const, agents: [] as MeshAgent[] };
  const agents = new Map<string, MeshAgent>(registry.registry.identities.map(identity => {
    const runtime = [...identity.runtimes].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
    return [identity.handle, { agent: identity.handle, address: agentAddress(identity.handle),
      displayName: identity.displayName, provider: runtime?.provider ?? null, lane: runtime?.cli ?? 'unknown',
      lastSeen: runtime?.lastSeenAt ?? null, currentTask: null, status: 'unknown', source: 'registry', observedAt: null }];
  }));
  // The tolerant scan every sibling bus read applies: a damaged retained row
  // is skipped and counted in `skipped` rather than failing the whole mesh,
  // while a damaged file header, unsafe path or invalid clock still answers
  // `unavailable`. `skipped` is a verified count — the scan either read the
  // store or reported it unreadable, never a guessed zero.
  const scan = scanBusInbox(fixed);
  if (scan.source === 'unavailable') return { status: 'unavailable' as const, agents: [] as MeshAgent[] };
  for (const receipt of scan.rows) {
    if (receipt.envelope.to !== 'fleet.mesh') continue;
    const body = contextBodySchema.safeParse(receipt.envelope.body);
    if (!body.success || body.data.thread !== 'fleet.mesh') continue;
    let decoded: unknown;
    try { decoded = JSON.parse(body.data.text); } catch { continue; }
    const parsed = observationSchema.safeParse(decoded);
    if (!parsed.success) continue;
    const { expiresAt, ...row } = parsed.data, identity = resolveAgent(registry.registry, row.agent);
    if (!identity || receipt.envelope.from !== agentAddress(identity.handle)) continue;
    const fresh = receipt.receivedAt <= now && now - receipt.receivedAt < MESH_FRESH_MS;
    const expired = expiresAt !== null && expiresAt <= now;
    agents.set(identity.handle, { ...row, agent: identity.handle, address: agentAddress(identity.handle),
      displayName: scrubSecrets(row.displayName), lane: scrubSecrets(row.lane),
      currentTask: fresh && !expired && row.currentTask ? scrubSecrets(row.currentTask) : null,
      lastSeen: row.lastSeen !== null && row.lastSeen <= now ? row.lastSeen : null,
      status: !fresh ? 'unknown' : expired ? 'offline' : row.status, observedAt: receipt.receivedAt });
  }
  const rows = [...agents.values()].sort((a, b) => a.agent.localeCompare(b.agent));
  return { schema: 'agent-mesh.v1' as const, status: 'ok' as const, asOf: now, skipped: scan.skipped,
    agents: options.agent === undefined ? rows : rows.filter(meshAgentPredicate(registry.registry, options.agent)) };
}

/** One id per observation/minute makes repeated samples idempotent. */
export function publishMeshObservation(input: MeshObservation, options: BusInboxOptions = {}) {
  const blocked = localWriteGate();
  if (blocked) return blocked;
  const parsed = observationSchema.safeParse(input);
  if (!parsed.success) return { status: 'invalid' as const };
  const now = (options.now ?? Date.now)(), fixed = { ...options, now: () => now };
  const registry = readAgentRegistry(fixed);
  if (registry.status !== 'ok') return registry;
  const existing = resolveAgent(registry.registry, input.agent);
  const handle = existing?.handle ?? (agentHandleSchema.safeParse(input.agent).success ? input.agent
    : 'mesh-' + createHash('sha256').update(input.agent).digest('hex').slice(0, 20));
  const registered = existing ? { identity: existing } : registerAgentIdentity({ handle,
    displayName: scrubSecrets(input.displayName),
    aliases: existing || input.agent === handle ? [] : [input.agent] }, fixed);
  if (!('identity' in registered)) return registered;
  const row = { ...parsed.data, agent: handle, displayName: scrubSecrets(input.displayName),
    provider: input.provider ?? [...(existing?.runtimes ?? [])].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0]?.provider ?? null,
    lane: scrubSecrets(input.lane), currentTask: input.currentTask ? scrubSecrets(input.currentTask) : null };
  const body = contextBodySchema.parse({ kind: 'context', thread: 'fleet.mesh', text: JSON.stringify(row) });
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24);
  return appendBusInbox({ id: 'mesh-' + Math.floor(now / 60_000) + '-' + digest, from: agentAddress(handle),
    to: 'fleet.mesh', priority: 'P3', ttl: MESH_TTL_MS, body }, fixed);
}
