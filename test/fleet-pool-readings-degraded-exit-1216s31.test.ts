import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import { showPoolReadings, type PoolReadingView } from '../src/core/usage/pool-reading.js';

const zero: PoolReadingView = { pool: 'zero', reading: { pct: 0, ts: 100, reset_at: 200, src: 'fixture' }, ageSeconds: 1, stale: false };
const missing: PoolReadingView = { pool: 'missing', reading: null, ageSeconds: null, stale: true, error: 'Reading missing or invalid' };
const aged: PoolReadingView = { ...zero, pool: 'aged', ageSeconds: 28800, stale: true };
const expired: PoolReadingView = { ...zero, pool: 'expired', stale: true };
const reader = (readings: PoolReadingView[]): FleetPoolReadingsReader => async () => ({ readings, staleAfterSeconds: 28800 });

afterEach(() => vi.restoreAllMocks());

describe('pool readings degraded exit status', () => {
  it.each([false, true])('prints reports and reports degraded rows (json=%s)', async json => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const row of [missing, aged, expired]) {
      expect(await cmdFleetPoolReadings(json ? ['--json'] : [], reader([row]))).toBe(1);
      const output = String(log.mock.lastCall?.[0]);
      if (json) expect(JSON.parse(output)).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true, readings: [row] });
      else expect(output).toContain(`${row.pool}:`);
    }
    expect(await cmdFleetPoolReadings(json ? ['--json'] : [], reader([zero, aged]))).toBe(1);
    expect(String(log.mock.lastCall?.[0])).toContain('zero');
    expect(String(log.mock.lastCall?.[0])).toContain('aged');
    expect(await cmdFleetPoolReadings(json ? ['--json'] : [], reader([zero]))).toBe(0);
    expect(String(log.mock.lastCall?.[0])).toContain(json ? '"pct":0' : '0% used');
    expect(await cmdFleetPoolReadings(json ? ['--json'] : [], reader([]))).toBe(0);
    expect(await cmdFleetPoolReadings(json ? ['zero', '--json'] : ['zero'], reader([]))).toBe(1);
    expect(String(log.mock.lastCall?.[0])).toContain(json ? '"readings":[]' : 'No readings recorded.');
  });

  it('reports a missing selected record using the real reader under a temporary root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pool-degraded-'));
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await cmdFleetPoolReadings(['absent', '--json'], pool => showPoolReadings(pool, root))).toBe(1);
      expect(JSON.parse(String(log.mock.lastCall?.[0])).readings[0]).toMatchObject({ pool: 'absent', reading: null, stale: true });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('preserves usage, help and unreadable-source behavior', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn<FleetPoolReadingsReader>();
    expect(await cmdFleetPoolReadings(['--help'], read)).toBe(0);
    expect(String(log.mock.lastCall?.[0])).toContain('stale evidence');
    expect(await cmdFleetPoolReadings(['--bad', '--json'], read)).toBe(2);
    expect(await cmdFleetPoolReadings(['--help', 'zero'], read)).toBe(2);
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValue(new Error('private reader detail'));
    expect(await cmdFleetPoolReadings(['--json'], read)).toBe(1);
    expect(String(log.mock.lastCall?.[0])).toContain('pool readings unavailable');
    expect(String(log.mock.lastCall?.[0])).not.toContain('private reader detail');
  });
});
