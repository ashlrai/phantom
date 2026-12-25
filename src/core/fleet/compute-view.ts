import { readFleetAwareness } from './awareness-read.js';
/** Read-only compute projection. Registry mirrors remain evidence, never authority. */
import { readLaunchVitals, type LaunchVitals } from './launch-vitals.js';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { parseState } from '../drive/nodes/state.js';
import { isHostStats, type HostStats } from '../drive/nodes/state.js';
import { nodeSlotBudget, sampleHostStats } from '../drive/nodes/capacity.js';
import { readTelemetryFile } from '../resources/telemetry.js';
import { summarizeHosts, type ComputeHost, type ComputePoolTotals } from './compute-hosts.js';
import { scrubSecrets } from '../util/scrub.js';
import { discoverNodePoolHomes, machineOfNodes, summarizeMachines, type ComputeMachine } from './node-pool-homes.js';
import { readPoolGate, type PoolGateReport } from '../usage/pool-gate.js';

export interface ComputeNode {
  id: string; local: boolean; owners: string[]; heartbeatAt: number | null;
  state: 'ready' | 'stale' | 'offline' | 'unknown'; slots: number | null; ramSlots: number | null;
  jobs: Array<{ job: string; owner: string | null }>;
  stats: HostStats | null;
  pressure: string | null; memguardPaused: boolean | null;
  /** Advertised capabilities from the pool record; null/absent when the node reported none. */
  caps?: string[] | null;
}
export interface FleetCompute {
  awareness?: Awaited<ReturnType<typeof readFleetAwareness>>;
  schema: 'fleet.compute.v1'; generatedAt: string; localNodeId: string; truncated: boolean;
  nodes: ComputeNode[];
  /** Additive rollup of workers per physical Mac; absent in payloads from older servers. */
  hosts?: ComputeHost[]; pool?: ComputePoolTotals; sources: Record<string, 'loaded' | 'unavailable' | 'invalid'>;
  /**
   * Additive: one row per physical Mac with its pool workers nested, mapped from
   * node-pool home configs on this computer and `<host>-w<N>` naming. Absent
   * in payloads from older servers.
   */
  machines?: ComputeMachine[];
  operations?: { publishes24h: number | null; admission: { admit: boolean | null; gateReason: string | null; warnings: string[] | null; observedAt: string | null } };
  launchVitals?: LaunchVitals;
  dispatcherAt: string | null;
  /** quotaOk: the dispatcher's own verdict, else the pools-balance gate's for promo lanes; null = no source covers the lane (the UI shows nothing). */
  lanes: Record<string, { hardCap: number | null; quotaOk: boolean | null }>;
}
export type { ComputeMachine } from './node-pool-homes.js';
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const clean = (s: string) => scrubSecrets(s).slice(0, 200);
const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const DISPATCHER_MAX_AGE_MS = 60_000; // Two 30-second dispatcher ticks.

/**
 * Node liveness is cadence-based, not the record's own `expiresAt`.
 *
 * DriveNodes stamps `expiresAt = heartbeat + 30 s` (its claim-fencing TTL),
 * but an idle pool worker beats once per one-shot `phm node worker` run plus
 * the launchd loop's 15 s sleep: about 62 s between beats, observed on
 * 2026-12-15. Judging liveness by `expiresAt` read every worker as offline
 * between perfectly healthy beats. A node is live within 3 × its cadence
 * (declared `heartbeat_s`/`cadence_s` in node-pool config, else the observed
 * 62 s), never under 90 s; stale until max(300 s, 2 × that window); offline
 * after. Claims still follow `expiresAt` (the router's actionableClaim rule).
 */
export const NODE_WORKER_CADENCE_MS = 62_000;
const NODE_LIVE_FLOOR_MS = 90_000;
const NODE_OFFLINE_FLOOR_MS = 300_000;
export function nodeLiveWindowMs(cadenceMs: number | null = null): number {
  return Math.max(NODE_LIVE_FLOOR_MS, 3 * (cadenceMs !== null && cadenceMs > 0 ? cadenceMs : NODE_WORKER_CADENCE_MS));
}
export function nodeLiveness(heartbeatAt: number, now: number, cadenceMs: number | null = null): ComputeNode['state'] {
  const age = now - heartbeatAt;
  if (age < 0 || !heartbeatAt) return 'unknown';
  const live = nodeLiveWindowMs(cadenceMs);
  return age <= live ? 'ready' : age < Math.max(NODE_OFFLINE_FLOOR_MS, 2 * live) ? 'stale' : 'offline';
}

export async function readFleetCompute(options: {
  home?: string; runsDir?: string; now?: number; sample?: () => HostStats; env?: NodeJS.ProcessEnv;
  /** Test seam; default reads the pools-balance gate from runsDir. */
  poolGate?: () => Promise<PoolGateReport | null>;
} = {}): Promise<FleetCompute> {
  const home = options.home ?? ashlrHome(), runs = options.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const now = options.now ?? Date.now();
  const sources: FleetCompute['sources'] = {};
  const read = async (key: string, path: string): Promise<unknown> => {
    const text = await readTelemetryFile(path);
    if (text === null) { sources[key] = 'unavailable'; return null; }
    try { const v: unknown = JSON.parse(text); sources[key] = 'loaded'; return v; }
    catch { sources[key] = 'invalid'; return null; }
  };
  const env = options.env ?? process.env;
  // Worker homes (ASHLR_HOME=~/.ashlr-mbp1 …) may hold their own pool files; read each, keep the freshest per node.
  const homes = await discoverNodePoolHomes(home, env);
  const workerHomes = homes.filter(h => !h.primary);
  const quiet = async (path: string): Promise<unknown> => {
    const text = await readTelemetryFile(path);
    if (text === null) return null;
    try { return JSON.parse(text) as unknown; } catch { return null; }
  };
  const workerStates = (await Promise.all(workerHomes.flatMap(h => [
    quiet(join(h.home, 'node-pool', 'primary-mirror.json')), quiet(join(h.home, 'node-pool', 'nodes.json')),
  ]))).filter(value => value !== null);
  if (workerHomes.length) sources.workerHomes = 'loaded';
  const cadenceS = homes.find(h => h.primary)?.cadenceS ?? null;
  const cadenceMs = cadenceS === null ? null : cadenceS * 1000;
  const [registry, pool, witness, config, fleet, status] = await Promise.all([
    read('registry', join(home, 'nodes', 'nodes.json')),
    read('pool', join(home, 'node-pool', 'primary-mirror.json')),
    read('witness', join(home, 'node-pool', 'nodes.json')),
    read('poolConfig', join(home, 'node-pool', 'config.json')),
    read('machine', join(runs, 'fleet.json')), read('dispatcher', join(runs, 'queue', 'status.json')),
  ]);
  const nodes = new Map<string, ComputeNode>();
  let truncated = false;
  const versions = new Map<string, number>();
  for (const [key, value] of [['registry', registry], ['pool', pool], ['witness', witness], ...workerStates.map(v => ['workerHomes', v] as const)] as const) {
    if (value === null) continue;
    try {
      const state = parseState(value);
      if (state.nodes.length > 512) truncated = true;
      for (const n of state.nodes.slice(0, 512)) {
        if ((nodes.get(n.nodeId)?.heartbeatAt ?? -1) > n.heartbeatAt) continue;
        if (nodes.get(n.nodeId)?.heartbeatAt === n.heartbeatAt && (versions.get(n.nodeId) ?? 0) > state.observedAt) continue;
        versions.set(n.nodeId, state.observedAt);
        // Claims count only while this record is unexpired — the router's
        // actionableClaim rule — so a fenced claim frees a dead node's slots.
        const claims = n.expiresAt <= now ? [] : state.jobs.filter(j => j.state === 'running' && j.claim?.nodeId === n.nodeId &&
          j.claim.session === n.session && j.claim.expiresAt > now);
        if (claims.length > 512) truncated = true;
        nodes.set(n.nodeId, { id: clean(n.nodeId), local: false, owners: (n.owners ?? []).map(clean),
          heartbeatAt: n.heartbeatAt || null, state: nodeLiveness(n.heartbeatAt, now, cadenceMs),
          caps: n.caps ? n.caps.slice(0, 32).map(clean) : null, slots: n.slots ?? null, ramSlots: isHostStats(n.hostStats) ? nodeSlotBudget(n.hostStats.ramTotal) : null, stats: isHostStats(n.hostStats) ? n.hostStats : null, pressure: null, memguardPaused: null,
          jobs: claims.slice(0, 512).map(j => ({ job: clean(j.id), owner: j.owner ? clean(j.owner) : null })) });
      }
    } catch { sources[key] = 'invalid'; }
  }
  // Bind only through explicit node-pool identity. Never guess that a node called "primary" is this host.
  const configured = obj(config).node;
  const localNodeId = typeof configured === 'string' && nodes.has(configured) ? configured : `@local:${clean(hostname())}`;
  let sample: HostStats | null = null;
  try { const s = (options.sample ?? sampleHostStats)(); if (isHostStats(s)) sample = s; } catch { /* explicit unknown */ }
  sources.local = sample ? 'loaded' : 'unavailable';
  const machine = obj(obj(obj(fleet).resources).machine);
  const freshMachine = typeof machine.sampledAtMs === 'number' && now >= machine.sampledAtMs && now - machine.sampledAtMs <= 90_000;
  const pressure = obj(machine.memoryPressure).level;
  const existing = nodes.get(localNodeId);
  nodes.set(localNodeId, { id: localNodeId, local: true, owners: existing?.owners ?? [],
    heartbeatAt: existing?.heartbeatAt ?? null, state: existing?.state ?? 'unknown', slots: existing?.slots ?? null,
    caps: existing?.caps ?? null, jobs: existing?.jobs ?? [], stats: sample, ramSlots: sample ? nodeSlotBudget(sample.ramTotal) : null,
    pressure: freshMachine && ['normal', 'warning', 'critical'].includes(String(pressure)) ? String(pressure) : null,
    memguardPaused: freshMachine && typeof machine.memguardPaused === 'boolean' ? machine.memguardPaused : null });
  // A worker configured on this computer whose record is absent (workers leave the pool
  // at the end of each one-shot run) is still listed, as unknown rather than invented.
  for (const h of workerHomes) {
    if (h.role !== 'worker' || !h.node || nodes.has(h.node)) continue;
    nodes.set(h.node, { id: clean(h.node), local: false, owners: [], heartbeatAt: null, state: 'unknown', slots: null, ramSlots: null,
      jobs: [], stats: null, pressure: null, memguardPaused: null, caps: null });
  }
  const dispatcher = obj(status);
  const tick = dispatcher.last_tick;
  const tickMs = typeof tick === 'string' ? Date.parse(tick) : NaN;
  const freshDispatcher = tickMs <= now && now - tickMs <= DISPATCHER_MAX_AGE_MS;
  // The dispatcher's status.json carries no quota_ok today. The pools-balance gate
  // (the router's own verdict) covers the promo lanes; trust it only while its
  // document is fresh. Any other lane stays null, which the UI renders as nothing.
  let gate: PoolGateReport | null = null;
  try { gate = await (options.poolGate ?? (() => readPoolGate({ runsDir: runs, nowMs: now, env })))(); } catch { gate = null; }
  const gateLanes = gate && gate.file === 'ok' ? new Set([...gate.eligiblePromoLanes, ...gate.blocked.map(b => b.lane)]) : new Set<string>();
  const gateQuota = (lane: string): boolean | null => gate && gateLanes.has(lane) ? !gate.blocked.some(b => b.lane === lane) : null;
  const lanes: FleetCompute['lanes'] = {};
  for (const [lane, value] of Object.entries(obj(dispatcher.lanes)).slice(0, 128)) {
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(lane)) continue;
    const row = obj(value);
    lanes[lane] = { hardCap: count(row.hard_cap), quotaOk: freshDispatcher && typeof row.quota_ok === 'boolean' ? row.quota_ok : gateQuota(lane) };
  }
  const embedded = obj(dispatcher.admission);
  const admission = freshDispatcher && (embedded.ts === undefined || embedded.ts === tick) ? embedded : {};
  const operations: NonNullable<FleetCompute['operations']> = {
    publishes24h: freshDispatcher ? count(dispatcher.publishes_24h) : null,
    admission: { admit: typeof admission.admit === 'boolean' ? admission.admit : null,
      gateReason: typeof admission.gate_reason === 'string' ? clean(admission.gate_reason) : null,
      warnings: Array.isArray(admission.warnings) ? admission.warnings.filter((v): v is string => typeof v === 'string').slice(0, 32).map(clean) : null,
      observedAt: typeof admission.ts === 'string' ? admission.ts : null },
  };
  const [launchVitals, awareness] = await Promise.all([readLaunchVitals(runs, now), readFleetAwareness({ home, runsDir: runs, now })]);
  const all = [...nodes.values()], { hosts, totals } = summarizeHosts(all);
  const localMachine = homes.find(h => h.primary)?.node ?? clean(hostname());
  const machines = summarizeMachines(all, machineOfNodes(all.map(n => n.id), homes, localMachine), localMachine);
  return { launchVitals, awareness, schema: 'fleet.compute.v1', generatedAt: new Date(now).toISOString(), localNodeId, truncated,
    nodes: all, hosts, machines, pool: totals, sources, operations, dispatcherAt: typeof tick === 'string' && Number.isFinite(tickMs) ? tick : null, lanes };
}
