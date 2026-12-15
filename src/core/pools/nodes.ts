import { availableParallelism, loadavg } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { nodeSampleHostId } from '../drive/nodes/capacity-sample.js';
import { validId } from '../drive/nodes/state.js';
import { isCanonicalIsoTimestamp } from '../usage/resource-usage-types.js';
import { scrubSecrets } from '../util/scrub.js';
import { assertPoolDirectory, poolsDirectory, readPoolFile, withPoolsLock, writePoolFile } from './files.js';

export const metadataName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/)
  .refine(name => scrubSecrets(name) === name);
const safeNameList = z.array(metadataName).max(256);
const isoTime = z.string().refine(isCanonicalIsoTimestamp);
const loginSchema = z.object({ site: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/), verifiedAt: isoTime }).strict();
export const poolNodeSchema = z.object({
  node: z.string().refine(node => validId(node) && scrubSecrets(node) === node),
  kind: z.enum(['mac', 'box', 'agent-env', 'remote']),
  reach: z.enum(['local', 'ssh', 'tailscale', 'agent-bus']),
  logins: z.array(loginSchema).max(128),
  clis: safeNameList,
  secrets: safeNameList,
  load: z.object({ load1: z.number().nonnegative().nullable(), loadMax: z.number().positive() }).strict(),
}).strict();

export type PoolNode = z.infer<typeof poolNodeSchema>;
export type PoolLogin = PoolNode['logins'][number];
const inventorySchema = z.object({ schema: z.literal('pool-nodes.v1'), nodes: z.array(poolNodeSchema).max(128) }).strict();
export type PoolNodeInventory = z.infer<typeof inventorySchema>;
export const LOGIN_MAX_AGE_MS = 15 * 60_000;

export function localPoolLoad(): PoolNode['load'] {
  return { load1: process.platform === 'win32' ? null : loadavg()[0] ?? null, loadMax: availableParallelism() * 2 };
}

export function localPoolNodeId(): string {
  return nodeSampleHostId() || 'localhost';
}

export function describeLocalPoolNode(home: string, node?: string, load = localPoolLoad()): PoolNode {
  const prior = readPoolNodes(home).nodes.find(row => row.reach === 'local');
  return {
    node: node ?? prior?.node ?? localPoolNodeId(), kind: process.platform === 'darwin' ? 'mac' : 'box', reach: 'local',
    logins: prior?.logins ?? [], clis: prior?.clis ?? [], secrets: prior?.secrets ?? [], load,
  };
}

export function mergePoolNodes(current: PoolNodeInventory, updates: readonly PoolNode[]): PoolNodeInventory {
  const rows = new Map(current.nodes.map(node => [node.node, node]));
  for (const update of updates) {
    const existing = rows.get(update.node);
    if (existing?.reach === 'local' && update.reach !== 'local') continue;
    if (update.reach === 'local') for (const [id, row] of rows) if (row.reach === 'local') rows.delete(id);
    rows.set(update.node, update);
  }
  return inventorySchema.parse({
    schema: 'pool-nodes.v1',
    nodes: [...rows.values()].sort((a, b) => a.node.localeCompare(b.node)),
  });
}

export function readPoolNodes(home: string): PoolNodeInventory {
  const directory = poolsDirectory(home);
  assertPoolDirectory(directory);
  const raw = readPoolFile(join(directory, 'nodes.json'));
  return raw === undefined ? { schema: 'pool-nodes.v1', nodes: [] } : inventorySchema.parse(JSON.parse(raw));
}

export function updatePoolNodes(home: string, updates: readonly PoolNode[]): PoolNodeInventory {
  const directory = poolsDirectory(home);
  return withPoolsLock(directory, () => {
    const inventory = mergePoolNodes(readPoolNodes(home), updates);
    writePoolFile(join(directory, 'nodes.json'), inventory);
    return inventory;
  });
}

/** Seed the inventory after router registration. Discovery supplies visible login evidence. */
export function rememberPoolNode(home: string, node: string): boolean {
  try {
    updatePoolNodes(home, [describeLocalPoolNode(home, node)]);
    return true;
  } catch { return false; }
}

export function underLoadGate(node: Pick<PoolNode, 'load'>): boolean {
  return node.load.load1 !== null && node.load.load1 <= node.load.loadMax;
}

export function hasPoolLogin(node: PoolNode, site: string, now: number): boolean {
  return node.logins.some(login => {
    const age = now - Date.parse(login.verifiedAt);
    return login.site === site && age >= 0 && age <= LOGIN_MAX_AGE_MS;
  });
}

export function sessionNodes(nodes: readonly PoolNode[], site: string, now: number): PoolNode[] {
  return nodes.filter(node => underLoadGate(node) && hasPoolLogin(node, site, now))
    .sort((a, b) => a.load.load1! - b.load.load1! || a.node.localeCompare(b.node));
}
