/** Flat observations over existing v2 context bodies. Routing metadata is not authority. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appendBusInbox, scanBusInbox, type BusInboxOptions } from '../fleet/bus-inbox.js';
import { scrubSecrets } from '../util/scrub.js';
import { agentAddress, agentHandleSchema, readAgentRegistry, registerAgentIdentity, resolveAgent } from './bus-identity.js';
import { BUS_READ_CONTAINS_MAX, busReadContains, busReadTextMatch, contextBodySchema, PROVIDERS, providerSchema } from './bus-v2-schema.js';
import { localWriteGate } from './send-gate.js';

export const MESH_TTL_MS = 600_000;
export const MESH_FRESH_MS = 120_000;
const MESH_STATUSES = ['active', 'idle', 'offline', 'unknown'] as const;
const meshStatusSchema = z.enum(MESH_STATUSES);
const lanePattern = /^[\x21-\x7e]{1,128}(?![\s\S])/;
const epoch = z.number().int().nonnegative().safe();
const observationSchema = z.object({
  source: z.enum(['desktop', 'cli', 'imessage']),
  agent: z.string().min(1).max(128), displayName: z.string().min(1).max(128),
  provider: providerSchema.nullable(), lane: z.string().min(1).max(128),
  lastSeen: epoch.nullable(), currentTask: z.string().min(1).max(1024).nullable(),
  status: meshStatusSchema, expiresAt: epoch.nullable(),
}).strict();
export type MeshObservation = z.infer<typeof observationSchema>;
export interface MeshAgent extends Omit<MeshObservation, 'expiresAt' | 'source'> {
  address: string; source: MeshObservation['source'] | 'registry'; observedAt: number | null;
}

const meshFiltersSchema = z.object({
  provider: providerSchema.optional(),
  lane: z.string().regex(lanePattern).optional(),
  status: meshStatusSchema.optional(),
  contains: z.string().optional(),
}).strict();

/** Validated row selectors. `contains` is normalized by parseAgentMeshFilters. */
export type MeshFilters = z.infer<typeof meshFiltersSchema>;

export const AGENT_MESH_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    provider: { type: 'string', enum: [...PROVIDERS] },
    lane: { type: 'string', pattern: lanePattern.source },
    status: { type: 'string', enum: [...MESH_STATUSES] },
    contains: { type: 'string', minLength: 1, maxLength: BUS_READ_CONTAINS_MAX,
      description: 'Case-insensitive substring of the display name, lane or current task.' },
  },
  additionalProperties: false,
};

export function parseAgentMeshFilters(args: Record<string, unknown>): MeshFilters | null {
  if (Object.keys(args).some(key => !Object.hasOwn(AGENT_MESH_INPUT_SCHEMA.properties, key))) return null;
  const parsed = meshFiltersSchema.safeParse(args);
  if (!parsed.success) return null;
  const { contains, ...filters } = parsed.data;
  const needle = busReadContains(contains);
  // The response echoes selectors. Refuse credential-shaped values before normalization.
  if (needle === null || [filters.lane, contains, needle].some(value =>
    value !== undefined && scrubSecrets(value) !== value)) return null;
  return needle === undefined ? filters : { ...filters, contains: needle };
}

/** CLI-only row selector, kept off the MCP selector schema: one identity by handle, agent:<handle>, stable id or alias. */
export interface AgentMeshReadOptions extends BusInboxOptions { agent?: string }

function matchesMeshFilters(row: MeshAgent, { provider, lane, status, contains }: MeshFilters): boolean {
  return (provider === undefined || row.provider === provider) &&
    (lane === undefined || row.lane === lane) &&
    (status === undefined || row.status === status) &&
    (contains === undefined || [row.displayName, row.lane, row.currentTask].some(value =>
      value !== null && busReadTextMatch(value, contains)));
}

/** No writes, probes, network calls, role checks or claim mutations. */
export function readAgentMesh(options: AgentMeshReadOptions = {}, filters?: MeshFilters) {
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
  const rows = [...agents.values()];
  const ref = options.agent;
  const echoed = ref === undefined ? filters : { ...filters, agent: ref };
  const filtered = echoed !== undefined && Object.values(echoed).some(value => value !== undefined);
  // A ref resolveAgent proves keeps only that identity's row (row.agent is the folded handle). An unknown ref
  // keeps exact handle or address matching only, so unknown identity state never widens the read.
  const identity = ref === undefined ? undefined : resolveAgent(registry.registry, ref);
  const byAgent = (row: MeshAgent) => ref === undefined || (identity !== undefined ? row.agent === identity.handle
    : row.agent === ref || row.address === ref);
  const selected = filtered ? rows.filter(row => byAgent(row) && (filters === undefined || matchesMeshFilters(row, filters))) : rows;
  return { schema: 'agent-mesh.v1' as const, status: 'ok' as const, asOf: now, skipped: scan.skipped,
    ...(filtered ? { filters: echoed } : {}), agents: selected.sort((a, b) => a.agent.localeCompare(b.agent)) };
}

/**
 * The line format `agents mesh status` prints and every `--frame` marks:
 * one row per known identity — direct address, lane, status, last-seen and
 * the current-task observation or `-` — or an empty message that reflects
 * any applied filters, plus the tolerant scan's verified `Skipped … damaged bus
 * records` tail. Shared so the local read and the authenticated
 * `peers mesh` frame can never disagree about what a row looks like.
 */
export function formatAgentMeshLines(result: { agents: readonly MeshAgent[]; skipped: number; filters?: MeshFilters & { agent?: string } }): string[] {
  const shown = result.agents.map(row =>
    [row.address, row.lane, row.status, row.lastSeen === null ? 'unknown' : new Date(row.lastSeen).toISOString(),
      row.currentTask ?? '-'].join('  '));
  return [...(shown.length ? shown : [result.filters ? 'No agents match the filters.' : 'No known agents.']),
    ...(result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [])];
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
