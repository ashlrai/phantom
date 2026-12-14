import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetHealth } from '../src/cli/fleet-health.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import type { FleetDoctorOptions } from '../src/cli/fleet-doctor.js';

const NOW = Date.parse('2026-11-02T12:00:00Z');
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const localStamp = (minAgo: number) => {
  const d = new Date(NOW - minAgo * 60_000), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** All-green fixtures; each test overrides one reader. Mirrors fleet-doctor.test.ts. */
function healthy(over: FleetDoctorOptions = {}): FleetDoctorOptions {
  return {
    now: () => NOW,
    readGuardian: async () => ({ name: 'guardian', level: 'ok', reason: 'Healthy.', nextStep: 'No action needed.' }),
    leader: { readEvents: async () => `${localStamp(30)} OPUS-LEADER rc=0\n` },
    heartbeat: { queueStatus: async () => JSON.stringify({ last_tick: at(5) }), supervisorStatuses: async () => [] },
    readJobs: async () => '',
    readKeptStatus: async () => '{"kept_worktrees":[]}',
    readLaneStatus: async () => JSON.stringify({ lanes: {} }),
    worktreeFs: { listDirs: async () => [], mtimeMs: async () => null },
    worktreeRoot: '/fixture/wt',
    ...over,
  };
}

let out: string[];
beforeEach(() => { out = []; vi.spyOn(console, 'log').mockImplementation((m: string) => { out.push(String(m)); }); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('phm fleet health', () => {
  it('is registered as a convention verb that resolves to cmdFleetHealth', async () => {
    // `phm fleet health` must reach the health check, not the engine-readiness
    // `phm fleet doctor`: the verb has a loader entry and a resolvable module.
    expect('health' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    expect(resolveFleetSubcommand('health')).toEqual({ module: './fleet-health.js', exportName: 'cmdFleetHealth' });
    const mod = await FLEET_SUBCOMMAND_LOADERS['health']!() as Record<string, unknown>;
    expect(typeof mod['cmdFleetHealth']).toBe('function');
  });

  it('prints one ok line per check and exits 0 when healthy', async () => {
    expect(await cmdFleetHealth([], healthy())).toBe(0);
    expect(out).toHaveLength(10);
    expect(out.every(l => l.startsWith('ok '))).toBe(true);
  });

  it('--json prints the typed fleet health report', async () => {
    expect(await cmdFleetHealth(['--json'], healthy())).toBe(0);
    const parsed = JSON.parse(out[0]!);
    expect(parsed).toMatchObject({ v: 1, level: 'ok' });
    expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual(['leader', 'heartbeat', 'stuck-prs', 'slow-prs', 'waste', 'kept', 'worktrees', 'guardian', 'lanes', 'repos']);
  });

  it('exits 1 when any check is red', async () => {
    const heartbeat = { queueStatus: async () => JSON.stringify({ last_tick: at(120) }), supervisorStatuses: async () => [] };
    expect(await cmdFleetHealth([], healthy({ heartbeat }))).toBe(1);
    expect(out).toContain('red heartbeat: queue tick 120 min old');
  });

  it('rejects bad usage with 2 and answers --json with the fleet.health.v1 envelope', async () => {
    expect(await cmdFleetHealth(['--nope'])).toBe(2);
    expect(await cmdFleetHealth(['--json', '--json'], healthy())).toBe(2);
    // --json usage failures answer with the typed report envelope the
    // unfed/lane-starve family emits, not prose alone on stderr.
    expect(JSON.parse(out[0]!)).toEqual({
      schema: 'fleet.health.v1', readOnly: true, error: 'Usage: phm fleet health [--json]',
    });
    expect(await cmdFleetHealth(['--help'])).toBe(0);
    expect(out.some(l => l.startsWith('Usage: phm fleet health'))).toBe(true);
  });
});
