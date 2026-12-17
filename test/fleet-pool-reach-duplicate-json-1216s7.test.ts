import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetPoolReach } from '../src/cli/fleet-pool-reach.js';
import type { PoolReachDeps } from '../src/core/fleet/pool-reach.js';
import type { PoolConfig } from '../src/core/drive/nodes/pool-host.js';

const T1 = Date.parse('2026-12-16T12:00:00.000Z');
const CONFIG: PoolConfig = { role: 'worker', primary: 'fake-primary', backup: 'fake-backup', owner: 'fake-owner', node: 'fake-node' };
const PEERS = {
  'nodekey:a': { HostName: 'fake-primary', OS: 'macOS', Online: true, LastSeen: '2026-12-16T11:59:00.000Z' },
  'nodekey:b': { HostName: 'fake-backup', OS: 'macOS', Online: true, LastSeen: '2026-12-16T11:59:00.000Z' },
};
const USAGE = `Usage: ashlr fleet pool-reach [--json]
Shows read-only evidence of whether the pool primary and backup slots resolve to online tailnet peers.
Exit 0: both slots present and online. Exit 1: a slot missing, offline or unknown, or reasons reported. Exit 2: usage.`;
const ENVELOPE = {
  schemaVersion: 1,
  command: 'pool-reach',
  readOnly: true,
  error: { code: 'usage', message: USAGE, fix: 'Run: phm fleet pool-reach --help' },
};

afterEach(() => vi.restoreAllMocks());

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  return { out, err };
}

function fakeDeps() {
  const readConfig = vi.fn((): PoolConfig | null => CONFIG);
  const exec = vi.fn((_cmd: string, _args: readonly string[]) => JSON.stringify({ BackendState: 'Running', Self: { HostName: 'fake-self' }, Peer: PEERS }));
  const now = vi.fn(() => new Date(T1));
  const homeDir = vi.fn(() => '/fake/home');
  const deps: PoolReachDeps = { readConfig, peers: { now, homeDir, exec } };
  const calls = () => readConfig.mock.calls.length + exec.mock.calls.length + now.mock.calls.length + homeDir.mock.calls.length;
  return { deps, calls };
}

it.each([
  [['--json', '--json']],
  [['--json', '--json', '--json']],
  [['--json', 'bogus', '--json']],
])('duplicate --json %j refuses with one structured usage envelope and reads no dependency', async (args) => {
  const { deps, calls } = fakeDeps();
  const io = capture();
  expect(await cmdFleetPoolReach(args, deps)).toBe(2);
  expect(io.out).toHaveLength(1);
  expect(JSON.parse(io.out[0] ?? '')).toEqual(ENVELOPE);
  expect(io.err).toEqual([USAGE]);
  expect(calls()).toBe(0);
});

it.each([
  [['bogus', '--json']],
  [['--json', 'bogus']],
])('unknown flag with --json %j stays a structured usage refusal without reads', async (args) => {
  const { deps, calls } = fakeDeps();
  const io = capture();
  expect(await cmdFleetPoolReach(args, deps)).toBe(2);
  expect(io.out).toHaveLength(1);
  expect(JSON.parse(io.out[0] ?? '')).toEqual(ENVELOPE);
  expect(io.err).toEqual([USAGE]);
  expect(calls()).toBe(0);
});

it('unknown flag in text mode prints only usage to stderr and reads nothing', async () => {
  const { deps, calls } = fakeDeps();
  const io = capture();
  expect(await cmdFleetPoolReach(['bogus'], deps)).toBe(2);
  expect(io.out).toEqual([]);
  expect(io.err).toEqual([USAGE]);
  expect(calls()).toBe(0);
});

it('--help stays read-only and prints usage without reads', async () => {
  const { deps, calls } = fakeDeps();
  const io = capture();
  expect(await cmdFleetPoolReach(['--help'], deps)).toBe(0);
  expect(io.out).toEqual([USAGE]);
  expect(calls()).toBe(0);
});

it('a single --json still returns the normal successful report', async () => {
  const { deps } = fakeDeps();
  const io = capture();
  expect(await cmdFleetPoolReach(['--json'], deps)).toBe(0);
  expect(io.err).toEqual([]);
  expect(io.out).toHaveLength(1);
  const parsed = JSON.parse(io.out[0] ?? '') as { role: string; hosts: { slot: string }[]; reasons: string[] };
  expect(parsed.role).toBe('worker');
  expect(parsed.hosts.map(host => host.slot)).toEqual(['primary', 'backup']);
  expect(parsed.reasons).toEqual([]);
});
