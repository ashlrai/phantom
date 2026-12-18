import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetRuntimeIdentity } from '../src/cli/fleet-runtime-identity.js';
import { STALE_AFTER_SECONDS, type RuntimeIdentityDeps } from '../src/core/fleet/runtime-identity.js';

const now = Date.parse('2026-01-01T00:00:00Z');
function deps(overrides: Partial<RuntimeIdentityDeps> = {}): RuntimeIdentityDeps {
  return {
    hostname: () => 'fake-host', platform: () => 'fake-platform', now: () => new Date(now),
    homeDir: () => '/fake/home', statePath: () => '/fake/home/state', statMtimeMs: () => now,
    readSourcePackageJson: () => '{"version":"1.0.0"}', installedVersion: () => '1.0.0',
    exec: () => '{"Self":{"HostName":"fake-host"}}', ...overrides,
  };
}
afterEach(() => vi.restoreAllMocks());

describe('runtime identity require-fresh', () => {
  it.each([
    ['fresh', {}, 0, false],
    ['stale', { statMtimeMs: () => now - (STALE_AFTER_SECONDS + 1) * 1000 }, 2, true],
    ['missing', { statMtimeMs: () => { throw new Error('private error'); } }, 2, 'unknown'],
    ['future', { statMtimeMs: () => now + 1 }, 2, 'unknown'],
    ['invalid clock', { now: () => new Date(NaN) }, 2, 'unknown'],
    ['unknown host', { hostname: () => '' }, 2, false],
  ] as const)('%s: preserves identity shape and returns the strict verdict', async (_name, overrides, code, stale) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fake = deps(overrides);
    expect(await cmdFleetRuntimeIdentity(['--json', '--require-fresh'], fake)).toBe(code);
    const identity = JSON.parse(String(log.mock.calls[0][0]));
    expect(Object.keys(identity)).toEqual(['host', 'platform', 'asOf', 'installedVersion', 'sourceVersion', 'versionDrift', 'fleetState', 'tailnetName', 'reasons']);
    expect(identity.fleetState.stale).toBe(stale);
    expect(JSON.stringify(identity)).not.toMatch(/private error|assignment|dispatch/);
    log.mockClear();
    expect(await cmdFleetRuntimeIdentity(['--require-fresh'], fake)).toBe(code);
    if (code === 2) expect(log.mock.calls[0][0]).toContain('freshness cannot be certified');
    log.mockClear();
    expect(await cmdFleetRuntimeIdentity(['--json'], fake)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual(identity);
  });

  it('accepts either flag order and reads once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const hostname = vi.fn(() => 'fake-host');
    expect(await cmdFleetRuntimeIdentity(['--require-fresh', '--json'], deps({ hostname }))).toBe(0);
    expect(hostname).toHaveBeenCalledTimes(1);
  });

  it.each([['--bad', '--json'], ['--json', '--bad'], ['--json', '--json'], ['--require-fresh', '--require-fresh'], ['--help', '--bad', '--json']])('refuses invalid arguments without reads (%#): %s', async (...args) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hostname = vi.fn(() => 'fake-host');
    expect(await cmdFleetRuntimeIdentity(args, deps({ hostname }))).toBe(2);
    expect(hostname).not.toHaveBeenCalled();
    if (args.includes('--json')) expect(JSON.parse(String(log.mock.calls[0][0])).error).toBe('invalid arguments');
  });

  it('shows help without reads and describes the evidence boundary', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const hostname = vi.fn(() => 'fake-host');
    expect(await cmdFleetRuntimeIdentity(['--help'], deps({ hostname }))).toBe(0);
    expect(hostname).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toContain('--require-fresh');
    expect(log.mock.calls[0][0]).toContain('does not verify');
  });
});
