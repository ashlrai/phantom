/** Flat observations over existing v2 context bodies. Routing metadata is not authority. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appendBusInbox, scanBusInbox, type BusInboxOptions } from '../fleet/bus-inbox.js';
import { scrubSecrets } from '../util/scrub.js';
import { agentAddress, agentHandleSchema, readAgentRegistry, registerAgentIdentity, resolveAgent,
  type BusProvider } from './bus-identity.js';
import { contextBodySchema, PROVIDERS, providerSchema } from './bus-v2-schema.js';
import { busReadContains } from './bus-unified.js';
import { localWriteGate } from './send-gate.js';

export const MESH_TTL_MS = 600_000;
export const MESH_FRESH_MS = 120_000;
/** The closed mesh-row status set — the same four verdicts the observation schema and every status filter share. */
export const MESH_AGENT_STATUSES = ['active', 'idle', 'offline', 'unknown'] as const;
export type MeshAgentStatus = typeof MESH_AGENT_STATUSES[number];
const epoch = z.number().int().nonnegative().safe();
const observationSchema = z.object({
  source: z.enum(['desktop', 'cli', 'imessage']),
  agent: z.string().min(1).max(128), displayName: z.string().min(1).max(128),
  provider: providerSchema.nullable(), lane: z.string().min(1).max(128),
  lastSeen: epoch.nullable(), currentTask: z.string().min(1).max(1024).nullable(),
  status: z.enum(MESH_AGENT_STATUSES), expiresAt: epoch.nullable(),
}).strict();
export type MeshObservation = z.infer<typeof observationSchema>;
export interface MeshAgent extends Omit<MeshObservation, 'expiresAt' | 'source'> {
  address: string; source: MeshObservation['source'] | 'registry'; observedAt: number | null;
}

/** The printable routing-label bound every bus label filter shares. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;
const MESH_FILTER_KEYS = new Set(['provider', 'lane', 'status', 'contains']);

/**
 * The optional row filters `readAgentMesh` accepts — the same narrowing
 * dimensions every sibling bus read filters on, restricted to the fields
 * a mesh row honestly carries: `provider` one PROVIDERS member (a null
 * provider never matches), `lane` one printable lane label matched
 * exactly, `status` one mesh status verbatim and `contains` the shared
 * normalized `--contains` needle over the row's displayName, lane and
 * currentTask. Every filter must hold for a row to list; the filters
 * compose conjunctively and never widen the read.
 */
export interface AgentMeshFilters {
  provider?: BusProvider;
  lane?: string;
  status?: MeshAgentStatus;
  contains?: string;
}

/**
 * Runtime filter validation shared by the `agents mesh status` flags and
 * both MCP adapters: only the four filter keys are admitted — caller
 * roots, agent refs and every other key are refused — and each value
 * takes the same rule its sibling read applies (`provider` a PROVIDERS
 * member under the `providerSchema` enum, `lane` the printable-label
 * grammar, `status` a MESH_AGENT_STATUSES member, `contains` the bounded
 * `busReadContains` needle every bus read's `--contains` validates
 * through). Answers the typed filters — `contains` already normalized —
 * or null on any violation, so callers report their own invalid verdict
 * before a store is touched.
 */
export function parseAgentMeshFilters(args: Record<string, unknown>): AgentMeshFilters | null {
  if (Object.keys(args).some(key => !MESH_FILTER_KEYS.has(key))) return null;
  const filters: AgentMeshFilters = {};
  const provider = args.provider;
  if (provider !== undefined) {
    if (typeof provider !== 'string' || !(PROVIDERS as readonly string[]).includes(provider)) return null;
    filters.provider = provider as BusProvider;
  }
  const lane = args.lane;
  if (lane !== undefined) {
    if (typeof lane !== 'string' || !BUS_LABEL.test(lane)) return null;
    filters.lane = lane;
  }
  const status = args.status;
  if (status !== undefined) {
    if (typeof status !== 'string' || !(MESH_AGENT_STATUSES as readonly string[]).includes(status)) return null;
    filters.status = status as MeshAgentStatus;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) filters.contains = contains;
  return filters;
}

/** One row's verdict under the applied filters — every supplied dimension must hold. */
function meshAgentMatches(row: MeshAgent, filters: AgentMeshFilters, needle: string | undefined): boolean {
  if (filters.provider !== undefined && row.provider !== filters.provider) return false;
  if (filters.lane !== undefined && row.lane !== filters.lane) return false;
  if (filters.status !== undefined && row.status !== filters.status) return false;
  if (needle !== undefined && ![row.displayName, row.lane, row.currentTask]
    .some(text => text !== null && text.toLowerCase().includes(needle))) return false;
  return true;
}

/** No writes, probes, network calls, role checks or claim mutations. */
export function readAgentMesh(options: BusInboxOptions = {}, filters: AgentMeshFilters = {}) {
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
  // The filters narrow the projected rows only — the registry join,
  // observation freshness, expiry verdicts and the tolerant scan's
  // `skipped` count still describe the whole store, so a filtered read
  // never passes off a partial scan as complete coverage. `contains`
  // re-normalizes here so a caller that skipped `parseAgentMeshFilters`
  // still gets the documented case-insensitive whitespace-collapsed
  // match; a blank needle constrains nothing and echoes nothing.
  const applied: AgentMeshFilters = {};
  if (filters.provider !== undefined) applied.provider = filters.provider;
  if (filters.lane !== undefined) applied.lane = filters.lane;
  if (filters.status !== undefined) applied.status = filters.status;
  const needle = filters.contains === undefined ? undefined
    : filters.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  if (needle) applied.contains = needle;
  const rows = [...agents.values()].sort((a, b) => a.agent.localeCompare(b.agent))
    .filter(row => meshAgentMatches(row, applied, needle || undefined));
  return { schema: 'agent-mesh.v1' as const, status: 'ok' as const, asOf: now, skipped: scan.skipped,
    ...(Object.keys(applied).length > 0 ? { filters: applied } : {}), agents: rows };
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
