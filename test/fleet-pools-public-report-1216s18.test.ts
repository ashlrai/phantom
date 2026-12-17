import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPools } from '../src/cli/fleet-pools.js';
import { poolShareSnapshot, type PoolShareInput, type PoolShareSnapshot } from '../src/core/usage/runway.js';

const input = (pool: string, usedPercent: number | null, burnPerHour: number | null, hoursToReset: number | null, reason?: string): PoolShareInput =>
  ({ pool, usedPercent, burnPerHour, hoursToReset, reason });

const captureStdout = (): string[] => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
};

const nestedStrings = (value: unknown): string[] => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(nestedStrings);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(nestedStrings);
  return [];
};

const hasControl = (text: string): boolean => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text);
const AS_OF = '2026-12-16T00:00:00.000Z';

function adversarialShares(home: string): PoolShareSnapshot {
  const shares = poolShareSnapshot([
    input('claude', 1, 0.1, 50),
    input('gemini', null, null, null, `no reading ${home}/private\nforged row\u001b[31m`),
  ], AS_OF);
  return { ...shares, next_pool: `claude\n${home}/secret\u001b[31m\rNEXT` };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('phm fleet pools public output', () => {
  it('scrubs home paths and control characters through parseable JSON without mutating the snapshot', async () => {
    const home = await mkdtemp(join(tmpdir(), 'fleet-pools-public-'));
    vi.stubEnv('HOME', home);
    try {
      const shares = adversarialShares(home);
      const before = structuredClone(shares);
      const stdout = captureStdout();
      const read = vi.fn(async () => ({ shares }));

      expect(await cmdFleetPools(['--json'], { read })).toBe(0);
      expect(read).toHaveBeenCalledOnce();
      expect(stdout).toHaveLength(1);
      const parsed = JSON.parse(stdout[0]!) as PoolShareSnapshot;
      expect(parsed.schema).toBe('fleet.pools.v1');
      expect(parsed.next_pool).toBe('claude ~/secret NEXT');
      const gemini = parsed.pools.find(row => row.pool === 'gemini');
      expect(gemini).toMatchObject({
        reason: 'no reading ~/private forged row',
        verdict: 'unknown: no reading ~/private forged row',
        line: 'Gemini: unknown (no reading ~/private forged row)',
      });
      for (const text of nestedStrings(parsed)) {
        expect(text).not.toContain(home);
        expect(hasControl(text)).toBe(false);
        expect(text).not.toContain('[31m');
      }
      expect(shares).toEqual(before);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('renders adversarial strings as inert text without adding rows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'fleet-pools-public-'));
    vi.stubEnv('HOME', home);
    try {
      const shares = adversarialShares(home);
      const stdout = captureStdout();

      expect(await cmdFleetPools([], { read: async () => ({ shares }) })).toBe(0);
      expect(stdout).toHaveLength(1 + shares.pools.length);
      expect(stdout[0]).toBe('Next job: claude ~/secret NEXT');
      expect(stdout.join('\n').split('\n')).toHaveLength(stdout.length);
      for (const line of stdout) {
        expect(line).not.toContain(home);
        expect(hasControl(line)).toBe(false);
        expect(line).not.toContain('[31m');
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('preserves the recommendation, measured zero burn, unknown nulls and numeric evidence', async () => {
    const shares = poolShareSnapshot([
      input('claude', 1, 0.1, 50),
      input('zai', 20, 0, 100),
      input('gemini', null, null, null),
    ], AS_OF);
    const before = structuredClone(shares);
    const stdout = captureStdout();

    expect(await cmdFleetPools(['--json'], { read: async () => ({ shares }) })).toBe(0);
    const parsed = JSON.parse(stdout[0]!) as PoolShareSnapshot;
    expect(parsed).toEqual(shares);
    expect(parsed.next_pool).toBe('claude');
    expect(parsed.pools.find(row => row.pool === 'zai')).toMatchObject({
      burn_pct_per_hour: 0,
      runway_hours: null,
      used_percent: 20,
      state: 'wasting',
    });
    expect(parsed.pools.find(row => row.pool === 'gemini')).toMatchObject({
      state: 'unknown',
      used_percent: null,
      burn_pct_per_hour: null,
      runway_hours: null,
      projected_percent_at_reset: null,
      suggested_share: null,
    });
    expect(shares).toEqual(before);
  });
});
