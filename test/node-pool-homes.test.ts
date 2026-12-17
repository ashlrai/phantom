import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { readFleetCompute, nodeLiveness, nodeLiveWindowMs } from '../src/core/fleet/compute-view.js';
import { discoverNodePoolHomes, machineOfNodes, summarizeMachines } from '../src/core/fleet/node-pool-homes.js';
import { emptyState, type HostStats } from '../src/core/drive/nodes/state.js';
import type { PoolGateReport } from '../src/core/usage/pool-gate.js';

const now = 1_800_000_000_000;
const stats: HostStats = { sampledAtMs: now, uptimeSeconds: 123, load: [1, 2, 3], ramTotal: 16000, ramUsed: 10000, diskFree: 6000, cores: [{ total: 100, idle: 50 }] };
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

/** A scratch parent holding `.ashlr` (primary), `.ashlr-mbp1`/`.ashlr-mbp2` (workers) and `.ashlr-runs` (no pool config). */
async function layout() {
  const parent = await mkdtemp(join(tmpdir(), 'node-pool-homes-')); roots.push(parent);
  const home = join(parent, '.ashlr'), runs = join(parent, '.ashlr-runs');
  const config = async (dir: string, value: unknown) => {
    await mkdir(join(dir, 'node-pool'), { recursive: true });
    await writeFile(join(dir, 'node-pool', 'config.json'), JSON.stringify(value));
  };
  await config(home, { role: 'primary', node: 'macbook-pro', primary: 'macbook-pro', backup: 'air' });
  await config(join(parent, '.ashlr-mbp1'), { role: 'worker', node: 'mbp-w1', primary: 'macbook-pro', backup: 'air' });
  await config(join(parent, '.ashlr-mbp2'), { role: 'worker', node: 'mbp-w2', primary: 'macbook-pro', backup: 'air' });
  await mkdir(join(runs, 'queue'), { recursive: true });
  return { parent, home, runs };
}

const beat = (nodeId: string, heartbeatAt: number) => ({ nodeId, session: 1, heartbeatAt, expiresAt: heartbeatAt + 30_000 });

it('liveness follows the heartbeat cadence, not the 30 s claim TTL', () => {
  // Default cadence: the ~62 s idle-worker beat observed on 2026-12-15 → 186 s live window.
  expect(nodeLiveWindowMs()).toBe(186_000);
  expect(nodeLiveWindowMs(10_000)).toBe(90_000); // floor
  expect(nodeLiveness(now - 62_000, now)).toBe('ready'); // a record 32 s past its expiresAt is still a healthy worker
  expect(nodeLiveness(now - 186_000, now)).toBe('ready');
  expect(nodeLiveness(now - 186_001, now)).toBe('stale');
  expect(nodeLiveness(now - 372_000, now)).toBe('offline');
  expect(nodeLiveness(now - 91_000, now, 10_000)).toBe('stale');
  expect(nodeLiveness(now - 300_000, now, 10_000)).toBe('offline');
  expect(nodeLiveness(now + 1, now)).toBe('unknown');
});

it('discovers sibling worker homes with a pool config, honours ASHLR_NODE_POOL_HOMES, and never follows a symlinked home', async () => {
  const { parent, home } = await layout();
  const extra = await mkdtemp(join(tmpdir(), 'node-pool-extra-')); roots.push(extra);
  await mkdir(join(extra, 'node-pool'));
  await writeFile(join(extra, 'node-pool', 'config.json'), JSON.stringify({ role: 'worker', node: 'far-w1', heartbeat_s: 20 }));
  await symlink(join(parent, '.ashlr-mbp1'), join(parent, '.ashlr-linked'));
  const homes = await discoverNodePoolHomes(home, { ASHLR_NODE_POOL_HOMES: `${extra}:relative/ignored` });
  expect(homes.map(h => [h.node, h.role, h.primary])).toEqual([
    ['macbook-pro', 'primary', true], ['far-w1', 'worker', false], ['mbp-w1', 'worker', false], ['mbp-w2', 'worker', false],
  ]);
  expect(homes.find(h => h.node === 'far-w1')?.cadenceS).toBe(20);
  expect(homes.some(h => h.home.endsWith('.ashlr-runs') || h.home.endsWith('.ashlr-linked'))).toBe(false);
});

it('maps workers to their Mac: local homes to this Mac, <host>-wN to a known host, the rest to themselves', () => {
  const homes = [
    { home: '/h', primary: true, role: 'primary' as const, node: 'macbook-pro', poolPrimary: 'macbook-pro', poolBackup: 'air', cadenceS: null },
    { home: '/h1', primary: false, role: 'worker' as const, node: 'mbp-w1', poolPrimary: 'macbook-pro', poolBackup: 'air', cadenceS: null },
  ];
  const ids = ['@local:MacBook-Pro.local', 'mbp-w1', 'air', 'muse', 'muse-w4', 'stray-w2', 'macbook-pro-w9'];
  const map = machineOfNodes(ids, homes, 'macbook-pro');
  expect(Object.fromEntries(map)).toEqual({
    '@local:MacBook-Pro.local': 'macbook-pro', 'mbp-w1': 'macbook-pro', air: 'air', muse: 'muse', 'muse-w4': 'muse',
    'stray-w2': 'stray-w2', 'macbook-pro-w9': 'macbook-pro',
  });
  const machines = summarizeMachines([
    { id: '@local:MacBook-Pro.local', heartbeatAt: null, state: 'unknown' }, { id: 'mbp-w1', heartbeatAt: now, state: 'ready' },
    { id: 'muse-w4', heartbeatAt: now - 9e6, state: 'offline' }, { id: 'muse', heartbeatAt: now - 5e6, state: 'offline' },
  ], map, 'macbook-pro');
  expect(machines).toEqual([
    { id: 'macbook-pro', local: true, nodeIds: ['@local:MacBook-Pro.local', 'mbp-w1'], heartbeatAt: now, state: 'ready' },
    { id: 'muse', local: false, nodeIds: ['muse', 'muse-w4'], heartbeatAt: now - 5e6, state: 'offline' },
  ]);
});

it('reads every node-pool home, keeps the freshest beat per node, and lists the Macs with workers nested', async () => {
  const { parent, home, runs } = await layout();
  const mirror = emptyState(); mirror.sequence = 1; mirror.observedAt = now;
  // The primary's mirror: mbp-w1 beat 62 s ago (already past its 30 s expiresAt), air and muse 12.7 h ago.
  mirror.nodes = [beat('mbp-w1', now - 62_000), beat('air', now - 45_720_000), beat('muse', now - 45_700_000),
    { ...beat('muse-w4', now - 2e9) }];
  await writeFile(join(home, 'node-pool', 'primary-mirror.json'), JSON.stringify(mirror));
  // A worker home holds a fresher beat for air than the primary's mirror.
  const witness = emptyState(); witness.sequence = 1; witness.observedAt = now;
  witness.nodes = [beat('air', now - 20_000)];
  await writeFile(join(parent, '.ashlr-mbp2', 'node-pool', 'nodes.json'), JSON.stringify(witness));
  const view = await readFleetCompute({ home, runsDir: runs, now, sample: () => stats, env: {}, poolGate: async () => null });
  const state = (id: string) => view.nodes.find(n => n.id === id)?.state;
  expect(state('mbp-w1')).toBe('ready');
  expect(state('air')).toBe('ready');
  expect(view.nodes.find(n => n.id === 'air')?.heartbeatAt).toBe(now - 20_000);
  expect(state('muse')).toBe('offline');
  // mbp-w2 left the pool after its run: configured here, so listed as unknown, never invented as live.
  expect(view.nodes.find(n => n.id === 'mbp-w2')).toMatchObject({ state: 'unknown', heartbeatAt: null });
  expect(view.sources.workerHomes).toBe('loaded');
  expect(view.machines?.map(m => [m.id, m.local, m.state, m.nodeIds])).toEqual([
    ['macbook-pro', true, 'ready', [view.localNodeId, 'mbp-w1', 'mbp-w2']],
    ['air', false, 'ready', ['air']],
    ['muse', false, 'offline', ['muse', 'muse-w4']],
  ]);
  expect(JSON.stringify(view)).not.toContain(parent);
});

it('derives quotaOk for promo lanes from a fresh pool gate and leaves other lanes null', async () => {
  const { home, runs } = await layout();
  const tick = new Date(now).toISOString();
  await writeFile(join(runs, 'queue', 'status.json'), JSON.stringify({ last_tick: tick,
    lanes: { 'claude-api': { hard_cap: 2 }, 'codex-api': {}, claude: { hard_cap: 8 }, devin: { quota_ok: false } } }));
  const report = (file: PoolGateReport['file'], blocked: PoolGateReport['blocked']): PoolGateReport => ({
    schema: 'pool.gate.v1', asOf: tick, path: 'x', file, generatedAt: tick, documentFresh: file === 'ok', maxAgeSeconds: 1800,
    clockSkewSeconds: 60, rows: 2, blocked, eligiblePromoLanes: ['claude-api', 'codex-api'].filter(l => !blocked.some(b => b.lane === l)),
  });
  const base = { home, runsDir: runs, now, sample: () => stats, env: {} };
  let view = await readFleetCompute({ ...base, poolGate: async () => report('ok', [{ lane: 'codex-api', reason: 'below floor', hard: true }]) });
  expect(view.lanes['claude-api']).toEqual({ hardCap: 2, quotaOk: true });
  expect(view.lanes['codex-api']?.quotaOk).toBe(false);
  expect(view.lanes.claude?.quotaOk).toBeNull();
  expect(view.lanes.devin?.quotaOk).toBe(false); // the dispatcher's own verdict still wins
  view = await readFleetCompute({ ...base, poolGate: async () => report('stale', []) });
  expect(view.lanes['claude-api']?.quotaOk).toBeNull();
  view = await readFleetCompute({ ...base, poolGate: async () => { throw new Error('unreadable'); } });
  expect(view.lanes['claude-api']?.quotaOk).toBeNull();
});
