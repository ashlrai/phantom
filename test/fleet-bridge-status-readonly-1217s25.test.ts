import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetLaneIdle } from '../src/cli/fleet-lane-idle.js';
import { cmdFleetRuntimeIdentity } from '../src/cli/fleet-runtime-identity.js';
import type { RuntimeIdentityDeps } from '../src/core/fleet/runtime-identity.js';

const now = Date.parse('2026-12-17T12:00:00.000Z');
const fakeHome = '/fake/bridge-user';
const runsDir = '/fake/bridge-runs';
const statePath = `${fakeHome}/guardian/state.json`;
const statusPath = join(runsDir, 'queue', 'status.json');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function observe(lastTick: string | undefined, unreadable = false) {
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exec = vi.fn(() => JSON.stringify({ Self: { HostName: 'fake-tailnet-node' } }));
  const stat = vi.fn((path: string) => {
    expect(path).toBe(statePath);
    return now - 1000;
  });
  const deps: RuntimeIdentityDeps = {
    hostname: () => 'fake-host', platform: () => 'fake-os', now: () => new Date(now),
    homeDir: () => fakeHome, statePath: () => statePath, statMtimeMs: stat,
    readSourcePackageJson: () => JSON.stringify({ version: '1.2.3-fake' }),
    installedVersion: () => '1.2.3-fake', exec,
  };
  const reader = vi.fn(async (path: string) => {
    expect(path).toBe(statusPath);
    if (unreadable) throw Object.assign(new Error('fake unreadable detail'), { code: 'EACCES' });
    return JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: lastTick,
      admission: { cap: 8, running: 1 },
      lanes: { 'fake-lane': { running: 1, target: 3, queued: 2, held: false } },
      unrelated: 'fake-private-payload',
    });
  });
  const identityExit = await cmdFleetRuntimeIdentity(['--json'], deps);
  const idleExit = await cmdFleetLaneIdle(['--json'], reader, now);
  expect(output).toHaveBeenCalledTimes(2);
  const identityText = String(output.mock.calls[0]![0]);
  const idleText = String(output.mock.calls[1]![0]);
  const identity = JSON.parse(identityText);
  const idle = JSON.parse(idleText);
  expect(identityExit).toBe(0);
  expect(identity).toMatchObject({
    host: 'fake-host', platform: 'fake-os', installedVersion: '1.2.3-fake',
    sourceVersion: '1.2.3-fake', versionDrift: false,
    fleetState: { path: '~/guardian/state.json', stale: false },
  });
  expect(identityText).not.toContain(fakeHome);
  expect(identity).not.toHaveProperty('enqueue');
  expect(identity).not.toHaveProperty('receipt');
  expect(idleText).not.toContain('fake-private-payload');
  expect(stat).toHaveBeenCalledExactlyOnceWith(statePath);
  expect(exec).toHaveBeenCalledExactlyOnceWith('tailscale', ['status', '--json']);
  expect(reader).toHaveBeenCalledExactlyOnceWith(statusPath);
  return { idle, idleExit };
}

it('reports fake identity and fresh dispatcher status as separate observations', async () => {
  const tick = new Date(now - 10_000).toISOString();
  const { idle, idleExit } = await observe(tick);
  expect(idleExit).toBe(0);
  expect(idle).toMatchObject({
    schema: 'fleet.lane-idle.v1', readOnly: true, statusAsOf: tick, statusFresh: true,
    lanes: [{ lane: 'fake-lane', reason: 'queued work not launching' }],
  });
});

it.each([
  ['stale', new Date(now - 300_000).toISOString()],
  ['future', new Date(now + 1000).toISOString()],
  ['missing', undefined],
])('does not infer a live dispatcher from fresh identity when last_tick is %s', async (_name, tick) => {
  const { idle, idleExit } = await observe(tick);
  expect(idleExit).toBe(2);
  expect(idle).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true, statusAsOf: tick ?? null, statusFresh: false });
});

it('returns the typed failure when status is unreadable despite available identity', async () => {
  const { idle, idleExit } = await observe(undefined, true);
  expect(idleExit).toBe(2);
  expect(idle).toMatchObject({ schema: 'fleet.lane-idle.v1', readOnly: true });
  expect(idle.error).toContain('cannot be read');
  expect(idle.error).not.toContain('fake unreadable detail');
});
