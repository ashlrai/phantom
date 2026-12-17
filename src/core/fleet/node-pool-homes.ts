/**
 * Which node-pool homes exist on this computer, and which Mac each pool node
 * runs on. Read-only; bounded, no-follow reads of `node-pool/config.json` only.
 *
 * WHY. A node-pool worker's home is whatever `ASHLR_HOME` its launcher sets.
 * On the owner's MacBook Pro the `ai.ashlr.node-worker` LaunchAgent runs two
 * worker loops with `ASHLR_HOME=$HOME/.ashlr-mbp1` and `$HOME/.ashlr-mbp2`,
 * each with `node-pool/config.json` `{role:'worker', node:'mbp-w1'|'mbp-w2'}`,
 * while the primary (`~/.ashlr`, `{role:'primary', node:'macbook-pro'}`) holds
 * the pool mirror. Compute-view read only `~/.ashlr`, so it could neither see
 * a worker home's own pool files nor tell that mbp-w1/mbp-w2 are this Mac.
 *
 * Discovery, in order (deduped by resolved path):
 *   1. the primary home itself;
 *   2. `ASHLR_NODE_POOL_HOMES`, path-delimiter separated, for layouts that
 *      are not siblings of the primary home;
 *   3. sibling directories named `<primary basename>-*` (e.g. `.ashlr-mbp1`)
 *      that carry a parseable `node-pool/config.json`. A sibling without one
 *      (`.ashlr-runs`, `.ashlr-fleet`) is not a node-pool home.
 */
import { readdir } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { readTelemetryFile } from '../resources/telemetry.js';

const MAX_HOMES = 16;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface NodePoolHome {
  home: string;
  /** True for the home compute-view was asked to read (the primary/home of this process). */
  primary: boolean;
  role: 'primary' | 'backup' | 'worker' | null;
  /** The node id this home joins the pool as. */
  node: string | null;
  poolPrimary: string | null;
  poolBackup: string | null;
  /** Declared heartbeat cadence (`heartbeat_s` / `cadence_s`), seconds; null when not declared. */
  cadenceS: number | null;
}

const nodeId = (value: unknown): string | null => typeof value === 'string' && NODE_ID.test(value) ? value : null;

async function readConfig(home: string): Promise<Record<string, unknown> | null> {
  const text = await readTelemetryFile(join(home, 'node-pool', 'config.json'));
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function toHome(home: string, primary: boolean, config: Record<string, unknown> | null): NodePoolHome {
  const role = config?.['role'];
  const cadence = [config?.['heartbeat_s'], config?.['cadence_s']].find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 3600);
  return {
    home, primary,
    role: role === 'primary' || role === 'backup' || role === 'worker' ? role : null,
    node: nodeId(config?.['node']),
    poolPrimary: nodeId(config?.['primary']),
    poolBackup: nodeId(config?.['backup']),
    cadenceS: cadence ?? null,
  };
}

/** Every node-pool home on this computer, the primary first. Never throws. */
export async function discoverNodePoolHomes(home: string, env: NodeJS.ProcessEnv = process.env): Promise<NodePoolHome[]> {
  const primaryHome = resolve(home);
  const candidates: string[] = [];
  for (const raw of (env['ASHLR_NODE_POOL_HOMES'] ?? '').split(delimiter)) {
    const path = raw.trim();
    if (path && isAbsolute(path)) candidates.push(resolve(path));
  }
  const siblings: string[] = [];
  try {
    const prefix = `${basename(primaryHome)}-`;
    const entries = await readdir(dirname(primaryHome), { withFileTypes: true });
    for (const entry of entries) {
      // isDirectory() is false for a symlink, so a linked "home" is never followed.
      if (entry.isDirectory() && entry.name.startsWith(prefix)) siblings.push(join(dirname(primaryHome), entry.name));
    }
  } catch { /* the parent is unreadable: the primary home alone */ }
  candidates.push(...siblings.sort());
  const out: NodePoolHome[] = [toHome(primaryHome, true, await readConfig(primaryHome))];
  const seen = new Set([primaryHome]);
  for (const candidate of candidates) {
    if (out.length >= MAX_HOMES || seen.has(candidate)) continue;
    seen.add(candidate);
    const config = await readConfig(candidate);
    if (config) out.push(toHome(candidate, false, config));
  }
  return out;
}

export interface ComputeMachine {
  /** The Mac's pool name: the primary home's configured node (`macbook-pro`), else a remote node's own id. */
  id: string;
  /** True for the computer that answered this read. */
  local: boolean;
  /** Pool nodes running on this Mac (the Mac's own record first when it has one, then workers). */
  nodeIds: string[];
  /** The freshest heartbeat among its nodes, epoch ms. */
  heartbeatAt: number | null;
  /** The best member state: one live worker makes the Mac live. */
  state: 'ready' | 'stale' | 'offline' | 'unknown';
}

const STATE_RANK = { ready: 3, stale: 2, unknown: 1, offline: 0 } as const;

/**
 * Map pool node ids to the Mac they run on. Evidence only, never a guess:
 *   - a node configured by a node-pool home on this computer runs here;
 *   - `<host>-w<N>` runs on `<host>` when `<host>` is itself a pool node or
 *     the pool's declared primary/backup (muse-w4 → muse);
 *   - anything else is its own Mac.
 */
export function machineOfNodes(
  nodeIds: readonly string[], homes: readonly NodePoolHome[], localMachine: string,
): Map<string, string> {
  const local = new Set(homes.map(h => h.node).filter((n): n is string => n !== null));
  const known = new Set<string>([...nodeIds, ...homes.flatMap(h => [h.poolPrimary, h.poolBackup]).filter((n): n is string => n !== null)]);
  const out = new Map<string, string>();
  for (const id of nodeIds) {
    if (id.startsWith('@local:') || local.has(id)) { out.set(id, localMachine); continue; }
    const base = /^(.+?)-w\d+$/.exec(id)?.[1];
    out.set(id, base && local.has(base) ? localMachine : base && known.has(base) ? base : id);
  }
  return out;
}

export function summarizeMachines(
  nodes: ReadonlyArray<{ id: string; heartbeatAt: number | null; state: ComputeMachine['state'] }>,
  machineOf: ReadonlyMap<string, string>, localMachine: string,
): ComputeMachine[] {
  const groups = new Map<string, ComputeMachine>();
  for (const node of nodes) {
    const id = machineOf.get(node.id) ?? node.id;
    const machine = groups.get(id) ?? { id, local: id === localMachine, nodeIds: [], heartbeatAt: null, state: 'offline' as const };
    machine.nodeIds.push(node.id);
    if (node.heartbeatAt !== null) machine.heartbeatAt = Math.max(machine.heartbeatAt ?? 0, node.heartbeatAt);
    if (STATE_RANK[node.state] > STATE_RANK[machine.state]) machine.state = node.state;
    groups.set(id, machine);
  }
  for (const machine of groups.values()) {
    // The Mac's own record (or this computer's self entry) leads, workers follow by name.
    machine.nodeIds.sort((a, b) => Number(b === machine.id || b.startsWith('@local:')) - Number(a === machine.id || a.startsWith('@local:')) || (a < b ? -1 : a > b ? 1 : 0));
  }
  return [...groups.values()].sort((a, b) => Number(b.local) - Number(a.local) || (a.id < b.id ? -1 : 1));
}
