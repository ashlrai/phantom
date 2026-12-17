import { validSshHost, callNodeSshReadOnly } from '../drive/nodes/ssh.js';
import { openUsageBrowserSession, sessionDriver, type BrowserLauncher } from '../usage/live/browser.js';
import { API_POOL_SECRETS, discoverLocalPools, type DiscoveryOptions } from './discovery.js';
import { manifestConnector, readPoolManifest, registeredPoolManifests, suggestedPool } from './manifests.js';
import { describeLocalPoolNode, hasPoolLogin, mergePoolNodes, poolNodeSchema, readPoolNodes,
  underLoadGate, updatePoolNodes, type PoolNode } from './nodes.js';
import { BUILTIN_SESSIONS } from './session-readers.js';
import { placeSessionRead, sessionResult, type ReaderResult } from './session-placement.js';
import type { ReaderContext, ReaderKind, SessionDriver, UsageReader } from './types.js';

export interface PoolServiceOptions extends DiscoveryOptions {
  node?: string;
  now?: () => number;
  load?: () => PoolNode['load'];
  launch?: BrowserLauncher;
  ssh?: typeof callNodeSshReadOnly;
}

function readerContext(options: PoolServiceOptions, node: string, session?: SessionDriver): ReaderContext {
  return { node, now: options.now ?? Date.now, fetch: options.fetch ?? globalThis.fetch, session,
    secrets: { has: async () => false, inject: async () => null } };
}

function ownNode(options: PoolServiceOptions): PoolNode {
  return describeLocalPoolNode(options.home, options.node, options.load?.());
}

async function withDriver<T>(options: PoolServiceOptions, read: (session?: SessionDriver) => Promise<T>): Promise<T> {
  const opened = await openUsageBrowserSession({ home: options.home, headed: false, launch: options.launch });
  if (!opened.ok) return read();
  try { return await read(sessionDriver(opened.session)); }
  finally { await opened.session.close().catch(() => undefined); }
}

export async function discoverPools(options: PoolServiceOptions) {
  const local = ownNode(options);
  const catalog = [...new Map([...BUILTIN_SESSIONS.map(({ id }) => suggestedPool(id)!),
    ...registeredPoolManifests(options.home)].map(manifest => [manifest.id, manifest])).values()];
  const readers = catalog.flatMap(manifest => manifestConnector(manifest).readers.filter(reader => reader.kind === 'session'));
  const [discovered, logins] = await Promise.all([
    discoverLocalPools(options),
    underLoadGate(local) && readers.length ? withDriver(options, async driver => {
      if (!driver) return [];
      const confirmed = new Map<string, string>();
      for (let i = 0; i < readers.length; i += 3) {
        await Promise.all(readers.slice(i, i + 3).map(async reader => {
          const result = await reader.read(readerContext(options, local.node, driver));
          if (Array.isArray(result) && result.length && reader.requiresLogin) {
            confirmed.set(reader.requiresLogin, result[0]!.observedAt);
          }
        }));
      }
      return [...confirmed].sort(([a], [b]) => a.localeCompare(b)).slice(0, 128)
        .map(([site, verifiedAt]) => ({ site, verifiedAt }));
    }) : local.logins,
  ]);
  const inventory = updatePoolNodes(options.home, [{ ...local, logins,
    clis: discovered.clis.map(cli => cli.name),
    secrets: [...new Set([...discovered.secrets.env, ...discovered.secrets.broker])].sort().slice(0, 256),
  }]);
  const evidence = new Map<string, Set<string>>();
  const propose = (id: string, reason: string) => {
    const reasons = evidence.get(id) ?? new Set<string>();
    reasons.add(reason);
    evidence.set(id, reasons);
  };
  for (const cli of discovered.clis) propose(cli.poolId, `${cli.name} on PATH (${cli.login})`);
  for (const runtime of discovered.runtimes) if (runtime.models !== null) propose(runtime.id, 'Localhost model endpoint responded');
  for (const server of discovered.mcp) propose(server.poolId, `${server.client} MCP config`);
  const now = (options.now ?? Date.now)();
  for (const node of inventory.nodes) {
    for (const [id, names] of Object.entries(API_POOL_SECRETS)) {
      for (const name of names) if (node.secrets.includes(name)) propose(id, `Secret name ${name} on ${node.node}`);
    }
    for (const login of node.logins) {
      if (!hasPoolLogin(node, login.site, now)) continue;
      for (const manifest of catalog) {
        if (manifest.readers.some(spec => spec.kind === 'session' && new URL(spec.url).hostname === login.site)) {
          propose(manifest.id, `Visible signed-in state on ${node.node}`);
        }
      }
    }
  }
  return { schema: 'pools.discovery.v1', ...discovered, inventory,
    proposals: [...evidence].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, reasons]) => ({ id, evidence: [...reasons],
        registered: Boolean(readPoolManifest(options.home, id)) })),
  };
}

async function fetchRemotePoolNode(alias: string, options: PoolServiceOptions): Promise<PoolNode> {
  if (!validSshHost(alias)) throw new Error('Use an explicit SSH configuration alias.');
  const raw = await (options.ssh ?? callNodeSshReadOnly)(alias,
    { kind: 'pool-sessions', action: 'inventory' }, 128 * 1024);
  const row = poolNodeSchema.parse(raw);
  if (row.reach !== 'local') throw new Error('Remote inventory must be the node’s own row.');
  return { ...row, node: alias, reach: 'ssh' };
}

export async function syncPoolNode(alias: string, options: PoolServiceOptions) {
  return updatePoolNodes(options.home, [await fetchRemotePoolNode(alias, options)]);
}

async function readLocalSession(reader: UsageReader, options: PoolServiceOptions): Promise<ReaderResult> {
  const local = ownNode(options);
  if (!underLoadGate(local)) return { state: 'unknown', needs: 'Node is over its load gate.' };
  return withDriver(options, session => session ? reader.read(readerContext(options, local.node, session))
    : Promise.resolve({ state: 'unknown', needs: 'Session browser unavailable.' }));
}

export type PoolSessionsRpc = { kind: 'pool-sessions'; action?: unknown; id?: unknown; reader?: unknown };
export async function servePoolSessions(request: PoolSessionsRpc, options: PoolServiceOptions) {
  if (request.action === 'inventory') return ownNode(options);
  if (request.action !== 'read' || typeof request.id !== 'string' || !Number.isSafeInteger(request.reader)) {
    throw new Error('Invalid pool session request.');
  }
  // Only built-in destinations may be invoked by a remote session request.
  const manifest = suggestedPool(request.id);
  const reader = manifest && manifestConnector(manifest).readers[request.reader as number];
  if (reader?.kind !== 'session') throw new Error('Unknown built-in session reader.');
  return sessionResult.parse(await readLocalSession(reader, options));
}

const READER_COSTS: Record<ReaderKind, number> = {
  api: 1, cli: 2, 'app-local': 3, session: 4, 'own-call': 2, ingest: 5, operator: 9,
};

export async function testPool(id: string, options: PoolServiceOptions) {
  const builtin = suggestedPool(id);
  const saved = readPoolManifest(options.home, id);
  const manifest = saved ?? builtin;
  if (!manifest) return null;
  const connector = manifestConnector(manifest);
  const local = ownNode(options);
  const before = readPoolNodes(options.home);
  // Refresh placement load over the same explicit, previously enrolled aliases.
  // An unreachable node contributes no candidate, even with cached login evidence.
  const remote = connector.readers.some(reader => reader.kind === 'session') && builtin !== undefined &&
    JSON.stringify(manifest.readers) === JSON.stringify(builtin.readers);
  const imported = remote ? await Promise.all(before.nodes.filter(node => node.reach === 'ssh' || node.reach === 'tailscale')
    .map(async row => {
      try { return await fetchRemotePoolNode(row.node, options); }
      catch { return { ...row, load: { ...row.load, load1: null } }; }
    })) : [];
  const inventory = mergePoolNodes({ ...before, nodes: [] }, [local, ...imported]);
  const readers = [];
  const clock = options.now ?? Date.now;
  for (const [index, reader] of connector.readers.entries()) {
    const cost = reader.cost ?? READER_COSTS[reader.kind];
    if (reader.kind === 'session' && reader.requiresLogin) {
      const result = await placeSessionRead({
        site: reader.requiresLogin, nodes: inventory.nodes, now: clock(), clock,
        run: async node => {
          if (node.reach === 'local') return readLocalSession(reader, options);
          const result = sessionResult.parse(await (options.ssh ?? callNodeSshReadOnly)(node.node,
            { kind: 'pool-sessions', action: 'read', id, reader: index }, 64 * 1024, { timeoutMs: 35_000 }));
          if (!Array.isArray(result)) return result;
          if (result.some(reading => reading.poolId !== id)) throw new Error('Pool session reply ID mismatch.');
          return result.map(reading => ({ ...reading, node: node.node }));
        },
      });
      readers.push({ index, kind: reader.kind, cost, ...result });
    } else {
      const result = await reader.read(readerContext(options, local.node)).catch(() => ({ needs: 'Reader unavailable.' }));
      readers.push({ index, kind: reader.kind, cost, attempts: [{ node: local.node,
        reason: Array.isArray(result) ? 'Reader completed.' : result.needs }],
        readings: Array.isArray(result) ? result : [],
        reason: Array.isArray(result) ? 'Reader returned usage.' : result.needs });
    }
  }
  const winner = readers.filter(reader => reader.readings.length > 0).sort((a, b) => a.cost - b.cost || a.index - b.index)[0];
  return { schema: 'pools.test.v1', id, readers, winner: winner ? { index: winner.index, kind: winner.kind,
    node: winner.readings[0]!.node, reason: 'Lowest-cost reader with usable evidence.' } : null,
  reason: winner ? null : readers.length ? 'No reader returned usable evidence.' : 'No usage reader is configured.' };
}
