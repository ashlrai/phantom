import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetRuntimeIdentity } from '../src/cli/fleet-runtime-identity.js';
import type { RuntimeIdentityDeps } from '../src/core/fleet/runtime-identity.js';

const now = Date.parse('2026-12-18T00:00:00Z');
function deps(over: Partial<RuntimeIdentityDeps> = {}): RuntimeIdentityDeps {
  return {
    hostname: () => 'fake-host', platform: () => 'fake-os', now: () => new Date(now),
    homeDir: () => '/fake/home', statePath: () => '/fake/home/state',
    statMtimeMs: () => now - 60_000, readSourcePackageJson: () => '{"version":"1"}',
    installedVersion: () => '1', exec: () => '{"Self":{"HostName":"node-10.1.2.3"}}', ...over,
  };
}

afterEach(() => vi.restoreAllMocks());
describe('runtime identity age budget', () => {
  it('accepts the boundary and rejects older or stale evidence with an explanation', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetRuntimeIdentity(['--max-age-seconds', '60'], deps())).toBe(0);
    expect(await cmdFleetRuntimeIdentity(['--max-age-seconds', '59.9'], deps())).toBe(2);
    expect(out.mock.calls.at(-1)?.[0]).toContain('age certification failed');
    expect(await cmdFleetRuntimeIdentity(['--max-age-seconds', '10000'], deps({ statMtimeMs: () => now - 901_000 }))).toBe(2);
  });
  it('rejects unknown age, host, and clock', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const overrides of [
      { statMtimeMs: () => NaN }, { hostname: () => '' }, { now: () => new Date(NaN) },
    ]) expect(await cmdFleetRuntimeIdentity(['--max-age-seconds', '60'], deps(overrides))).toBe(2);
  });
  it('preserves default and require-fresh behavior and sanitizes JSON', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stale = deps({ statMtimeMs: () => now - 901_000 });
    expect(await cmdFleetRuntimeIdentity([], stale)).toBe(0);
    expect(await cmdFleetRuntimeIdentity(['--require-fresh'], stale)).toBe(2);
    expect(await cmdFleetRuntimeIdentity(['--require-fresh'], deps())).toBe(0);
    expect(await cmdFleetRuntimeIdentity(['--json', '--max-age-seconds', '60'], deps())).toBe(0);
    const text = String(out.mock.calls.at(-1)?.[0]);
    expect(JSON.parse(text).fleetState.ageSeconds).toBe(60);
    expect(text).not.toContain('/fake/home');
    expect(text).not.toContain('10.1.2.3');
  });
  it('rejects malformed options and prints help without reading dependencies', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn(() => { throw new Error('unexpected read'); });
    const fake = deps({ now: read });
    for (const args of [ ['--max-age-seconds'], ['--max-age-seconds', '0'], ['--max-age-seconds', '-1'],
      ['--max-age-seconds', 'NaN'], ['--max-age-seconds', 'Infinity'], ['--max-age-seconds', '1', '--max-age-seconds', '2'],
      ['--max-age-seconds', '--json'], ['--unknown'], ['--json', '--json'] ]) {
      expect(await cmdFleetRuntimeIdentity(args, fake)).toBe(2);
    }
    expect(await cmdFleetRuntimeIdentity(['--help'], fake)).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('assignment, enqueue, claim access');
    expect(read).not.toHaveBeenCalled();
  });
});
