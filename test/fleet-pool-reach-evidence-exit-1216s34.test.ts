import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReach } from '../src/cli/fleet-pool-reach.js';
import type { PoolReachDeps } from '../src/core/fleet/pool-reach.js';
import type { PoolConfig } from '../src/core/drive/nodes/pool-host.js';

const T1 = Date.parse('2026-12-16T12:00:00.000Z');
const CONFIG: PoolConfig = { role: 'worker', primary: 'fake-primary', backup: 'fake-backup', owner: 'fake-owner', node: 'fake-node' };

const HEALTHY = {
  'nodekey:a': { HostName: 'fake-primary', OS: 'macOS', Online: true, LastSeen: '2026-12-16T11:59:00.000Z' },
  'nodekey:b': { HostName: 'fake-backup', OS: 'macOS', Online: true, LastSeen: '2026-12-16T11:59:00.000Z' },
};
const OFFLINE_BACKUP = {
  ...HEALTHY,
  'nodekey:b': { HostName: 'fake-backup', OS: 'macOS', Online: false, LastSeen: '2026-12-16T11:59:00.000Z' },
};
// No boolean Online flag: the matched peer reports connectivity "unknown" with no reason added.
const UNREPORTED_BACKUP = {
  ...HEALTHY,
  'nodekey:b': { HostName: 'fake-backup', OS: 'macOS', LastSeen: '2026-12-16T11:59:00.000Z' },
};

interface Report {
  hosts: { slot: string; online: unknown }[];
  reasons: string[];
}

afterEach(() => vi.restoreAllMocks());

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  return { out, err };
}

function deps(peer: Record<string, unknown> | 'throw' = HEALTHY, readConfig: () => PoolConfig | null = () => CONFIG): PoolReachDeps {
  return {
    readConfig,
    peers: {
      now: () => new Date(T1),
      homeDir: () => '/fake/home',
      exec: peer === 'throw'
        ? () => { throw new Error('ENOENT'); }
        : () => JSON.stringify({ BackendState: 'Running', Self: { HostName: 'fake-self' }, Peer: peer }),
    },
  };
}

async function run(poolDeps: PoolReachDeps, args: string[]) {
  const io = capture();
  const code = await cmdFleetPoolReach(args, poolDeps);
  expect(io.err).toEqual([]);
  return { code, out: io.out.join('\n') };
}

describe('pool-reach evidence exit verdict', () => {
  it('exits 0 in text and JSON only when both slots resolve to online peers with no reasons', async () => {
    const text = await run(deps(), []);
    const json = await run(deps(), ['--json']);
    expect(text.code).toBe(0);
    expect(json.code).toBe(0);
    const report = JSON.parse(json.out) as Report;
    expect(report.hosts.map(host => host.slot)).toEqual(['primary', 'backup']);
    expect(report.hosts.every(host => host.online === true)).toBe(true);
    expect(report.reasons).toEqual([]);
    expect(text.out).toContain('primary fake-primary online');
    expect(text.out).toContain('backup fake-backup online');
    expect(text.out).not.toContain('reason:');
  });

  it('exits 1 in both modes when a slot is offline, keeping the offline evidence', async () => {
    const text = await run(deps(OFFLINE_BACKUP), []);
    const json = await run(deps(OFFLINE_BACKUP), ['--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as Report;
    expect(report.hosts[1]).toMatchObject({ slot: 'backup', online: false });
    expect(report.reasons).toEqual([]);
    expect(text.out).toContain('backup fake-backup offline');
  });

  it('exits 1 in both modes when a peer reports unknown connectivity even with empty reasons', async () => {
    const text = await run(deps(UNREPORTED_BACKUP), []);
    const json = await run(deps(UNREPORTED_BACKUP), ['--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as Report;
    expect(report.hosts[1]).toMatchObject({ slot: 'backup', online: 'unknown' });
    expect(report.reasons).toEqual([]);
    expect(text.out).toContain('backup fake-backup unknown');
  });

  it('exits 1 in both modes when the node pool is not configured', async () => {
    const unconfigured = () => deps(HEALTHY, () => null);
    const text = await run(unconfigured(), []);
    const json = await run(unconfigured(), ['--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as Report;
    expect(report.hosts).toEqual([]);
    expect(report.reasons).toContain('node pool not configured');
    expect(text.out).toContain('reason: node pool not configured');
  });

  it('exits 1 in both modes when the peer source is unreadable, keeping unknown hosts', async () => {
    const text = await run(deps('throw'), []);
    const json = await run(deps('throw'), ['--json']);
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.out) as Report;
    expect(report.reasons).toContain('tailscale unavailable or status unreadable');
    expect(report.hosts.map(host => host.slot)).toEqual(['primary', 'backup']);
    expect(report.hosts.every(host => host.online === 'unknown')).toBe(true);
    expect(text.out).toContain('reason: tailscale unavailable or status unreadable');
  });

  it('keeps usage exit 2 and --help exit 0 while the usage text describes exits 0/1/2', async () => {
    const help = await run(deps(), ['--help']);
    expect(help.code).toBe(0);
    for (const fragment of ['Usage: ashlr fleet pool-reach [--json]', 'Exit 0', 'Exit 1', 'Exit 2']) {
      expect(help.out).toContain(fragment);
    }
    const io = capture();
    expect(await cmdFleetPoolReach(['--bogus'], deps())).toBe(2);
    expect(io.err.join('\n')).toContain('Usage: ashlr fleet pool-reach [--json]');
  });
});
