import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cmdNodes } from '../src/cli/nodes.js';
import { nodeHealthPlist } from '../src/cli/node-health.js';
import type { NodeRecord } from '../src/core/drive/nodes/state.js';
import { parseNodeHealthSample, readNodeHealthInventory, saveNodeHealthSample, type PoolNodeHealthSample } from '../src/core/fleet/node-health-inventory.js';
import { daemonHealth } from '../src/core/fleet/node-health-refresh.js';
import { readNodesPool } from '../src/core/fleet/nodes-pool.js';
import { nodesThatCanTake, readNodesView, type NodesViewDeps } from '../src/core/fleet/nodes-view.js';

const NOW = Date.parse('2026-12-15T17:30:00Z');
const AT = new Date(NOW - 10_000).toISOString();

function sample(node: string, digit: string, overrides: Partial<PoolNodeHealthSample> = {}): PoolNodeHealthSample {
  return {
    node, kind: 'mac', reach: 'ssh', hardwareId: digit.repeat(32), aliases: [], clis: ['phm', 'codex'],
    logins: [{ site: 'codex', verifiedAt: AT }], checkedLogins: ['codex', 'claude'], version: '4.0.3',
    load: { load1: 4, loadMax: 16 },
    stats: { sampledAtMs: Date.parse(AT), uptimeSeconds: 60, load: [4, 3, 2], ramTotal: 16e9,
      ramUsed: 12e9, diskFree: 24e9, cores: Array.from({ length: 8 }, () => ({ total: 100, idle: 50 })) },
    health: { daemon: 'running', daemonReason: null, diskFloorBytes: 20e9, swapUsedGiB: 1.5, cpuCount: 8,
      admission: { verdict: 'open', reason: null }, apps: ['phantom', 'codex'], runningApps: ['phantom'] },
    ...overrides,
  };
}

const main = sample('main', '1', { reach: 'local', aliases: ['macbook-pro', 'Masons-MacBook-Pro-2.local'],
  clis: ['phm', 'codex', 'claude'], logins: [{ site: 'codex', verifiedAt: AT }, { site: 'claude', verifiedAt: AT }] });
const air = sample('air', '2', { aliases: ['Georges-MacBook-Air.local'], version: '4.0.2' });
air.health = { ...air.health, apps: ['phantom'], daemon: 'busy', daemonReason: 'daemon status timed out after 5000 ms' };
const muse = sample('muse', '3');
muse.health = { ...muse.health, admission: { verdict: 'held', reason: 'memory-pressure' }, swapUsedGiB: 8.45 };

function deps(): NodesViewDeps {
  const record = (nodeId: string, heartbeatAt: number, hostId?: string): NodeRecord => ({
    nodeId, session: 1, heartbeatAt, expiresAt: heartbeatAt + 30_000, slots: 3, caps: ['codex'],
    ...(hostId ? { capacity: { hostId, ramBytes: 16e9, slots: 3, held: null, sampledAtMs: heartbeatAt } } : {}),
  });
  return {
    hostName: () => 'macbook-pro.local', localStats: () => main.stats, phmVersion: () => '4.0.3',
    peers: { now: () => new Date(NOW), homeDir: () => '/fixture', exec: () => JSON.stringify({
      BackendState: 'Running', Self: { HostName: 'macbook-pro' },
      Peer: {
        a: { HostName: "George's MacBook Air", OS: 'macOS', Online: true },
        b: { HostName: 'air', OS: 'macOS', Online: true },
        c: { HostName: 'Masons-MacBook-Pro-2.local', OS: 'macOS', Online: true },
      },
    }) },
    readRegistry: () => ({ source: 'pool-mirror', selfNode: 'main',
      pool: { owner: 'team', primary: 'macbook-pro', backup: 'air' },
      state: { version: 'drive.nodes.v1', sequence: 4, observedAt: NOW - 1000, leader: null, jobs: [], nodes: [
        record('air', NOW - 40_000), record('Masons-MacBook-Pro-2.local', NOW - 5000),
        record('worker-main', NOW - 3000, 'Masons-MacBook-Pro-2.local'),
        record('muse-w2', NOW - 86400_000), record('muse-w7', NOW - 86400_000),
        record('air-w1', NOW - 86400_000), record('mbp-w2', NOW - 86400_000),
      ] },
    }),
    healthInventory: () => [main, air, muse],
  };
}

describe('Mac health inventory', () => {
  it('deduplicates enrolled names, hardware and worker aliases, retaining live resource evidence for held Macs', () => {
    const fixture = deps();
    const view = readNodesView(fixture);
    const airRow = view.nodes.find(node => node.health?.daemon === 'busy');
    expect(view.baseline).toEqual({ name: 'main', phmVersion: '4.0.3' });
    expect(view.nodes).toHaveLength(3);
    expect(view.nodes[0]).toMatchObject({ isSelf: true, freeSlots: 3 });
    expect(airRow).toMatchObject({ phantom: 'busy', stateCode: 'busy', drift: 'behind', reachable: true,
      freeMemoryBytes: 4e9, diskFreeBytes: 24e9,
      health: { daemonReason: 'daemon status timed out after 5000 ms',
        parity: { apps: ['codex'], clis: ['claude'], signIns: ['claude'] } } });
    expect(airRow?.state).toContain('timed out');
    expect(view.nodes.find(row => row.name === 'muse')).toMatchObject({
      reachable: true, load: 4, stateCode: 'held', health: { swapUsedGiB: 8.45 },
    });
    expect(nodesThatCanTake(view, 'codex')).toEqual([view.nodes[0]]);
    expect(readNodesPool({ view: fixture, readOffload: () => false }).nodes).toEqual(
      view.nodes.map(row => expect.objectContaining({ name: row.name, health: row.health, phantom: row.phantom })),
    );
  });

  it('keeps stale health visible without treating it as current reachability, pressure or parity', () => {
    const fixture = deps();
    const old = { ...muse, stats: { ...muse.stats, sampledAtMs: NOW - 10 * 60_000 } };
    const view = readNodesView({ ...fixture, healthInventory: () => [main, old] });
    expect(view.nodes.find(row => row.name === 'muse')).toMatchObject({ reachable: 'unknown', phantom: 'unknown',
      freeMemoryBytes: 'unknown', health: { stale: true, parity: null } });
  });

  it('prints the same parity in JSON and text and rejects an invalid option', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodes(['parity', '--json'], deps())).toBe(0);
      const report = JSON.parse(output.mock.lastCall![0]);
      expect(report.nodes).toContainEqual(expect.objectContaining({ missing: { apps: ['codex'], clis: ['claude'], signIns: ['claude'] } }));
      expect(await cmdNodes(['parity'], deps())).toBe(0);
      expect(output.mock.lastCall![0]).toContain('Missing sign-ins claude');
      expect(await cmdNodes(['parity', '--bogus', '--json'], deps())).toBe(2);
    } finally { output.mockRestore(); }
  });

  it('rejects stale and conflicting updates and replaces aliases by hardware id under the shared inventory lock', () => {
    const home = mkdtempSync(join(tmpdir(), 'phm-health-fixture-'));
    try {
      expect(saveNodeHealthSample(main, 'local', home, NOW)).toBe(true);
      expect(saveNodeHealthSample({ ...air, node: 'main' }, 'ssh', home, NOW)).toBe(false);
      expect(saveNodeHealthSample(air, 'ssh', home, NOW)).toBe(true);
      const rename = { ...air, node: 'new-air', stats: { ...air.stats, sampledAtMs: NOW } };
      expect(saveNodeHealthSample(rename, 'ssh', home, NOW)).toBe(true);
      expect(saveNodeHealthSample(air, 'ssh', home, NOW)).toBe(true);
      expect(readNodeHealthInventory(home)).toEqual([main, expect.objectContaining({ node: 'new-air', aliases: expect.arrayContaining(['air']) })]);
      expect(saveNodeHealthSample(muse, 'ssh', home, NOW + 300_000)).toBe(false);
      expect(parseNodeHealthSample({ ...muse, health: { ...muse.health, daemon: ['busy'] } })).toBeNull();
      expect(parseNodeHealthSample({ ...air, stats: { ...air.stats, extra: 'unexpected' } })).toBeNull();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('reports a daemon timeout as busy and schedules refresh only in the GUI', () => {
    expect(daemonHealth({ running: false, installed: false, registrationState: 'unknown', platformSpec: 'launchd',
      probeTimeoutMs: 5000 })).toEqual({ daemon: 'busy', daemonReason: 'daemon status timed out after 5000 ms' });
    const plist = nodeHealthPlist('/test/with&symbol/phm', '/test/bin:/usr/bin');
    expect(plist).toContain('<key>LimitLoadToSessionType</key><string>Aqua</string>');
    expect(plist).toContain('<key>StartInterval</key><integer>60</integer>');
    expect(plist).toContain('/test/with&amp;symbol/phm');
  });
});
