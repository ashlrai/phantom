import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const measured: PoolReadingView = {
  pool: 'alpha', reading: { pct: 0, ts: 100, reset_at: 200, src: 'fixture' }, ageSeconds: 5, stale: false,
};
const reader = (readings: PoolReadingView[]): FleetPoolReadingsReader => async () => ({ readings, staleAfterSeconds: 100 });
afterEach(() => vi.restoreAllMocks());

it('enforces the recorded age inclusively and reports each pool in JSON and text', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const rows = [measured, { ...measured, pool: 'beta', ageSeconds: 6 }];
  expect(await cmdFleetPoolReadings(['--max-age-seconds', '5', '--json'], reader(rows))).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0])).freshness).toEqual({
    maxAgeSeconds: 5, satisfied: false,
    rows: [{ pool: 'alpha', ageSeconds: 5, satisfied: true }, { pool: 'beta', ageSeconds: 6, satisfied: false }],
  });
  expect(await cmdFleetPoolReadings(['--max-age-seconds', '5'], reader(rows))).toBe(1);
  expect(log.mock.lastCall![0]).toContain('Age budget 5s: not satisfied');
  expect(await cmdFleetPoolReadings(['--max-age-seconds', '5', '--json'], reader([measured, { ...measured, pool: 'zero', ageSeconds: 0 }]))).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0])).freshness.satisfied).toBe(true);
  expect(await cmdFleetPoolReadings(['--max-age-seconds', '5'], reader([measured]))).toBe(0);
  expect(log.mock.lastCall![0]).toContain('Age budget 5s: satisfied');
});

it('fails unknown, stale, missing and empty evidence even with a generous budget', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const rows of [[], [{ ...measured, ageSeconds: null }], [{ ...measured, stale: true }], [{ ...measured, reading: null }]]) {
    expect(await cmdFleetPoolReadings(['--max-age-seconds', '1000', '--json'], reader(rows))).toBe(1);
    expect(JSON.parse(String(log.mock.lastCall![0])).freshness.satisfied).toBe(false);
  }
  expect(await cmdFleetPoolReadings(['absent', '--max-age-seconds', '5'], reader([]))).toBe(1);
  expect(await cmdFleetPoolReadings(['--json'], reader([]))).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0])).freshness).toBeUndefined();
  expect(await cmdFleetPoolReadings(['--json'], reader([measured]))).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0])).freshness).toBeUndefined();
});

it('rejects bad arguments before reading and forwards a private runs directory', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = vi.fn(reader([measured]));
  for (const args of [
    ['--max-age-seconds'], ['--max-age-seconds', '0'], ['--max-age-seconds', '-1'],
    ['--max-age-seconds', '1.5'], ['--max-age-seconds', '9007199254740992'],
    ['--max-age-seconds', '1', '--max-age-seconds', '2'], ['--max-age-seconds=secret'],
    ['--help', '--max-age-seconds', '1'],
  ]) {
    expect(await cmdFleetPoolReadings([...args, '--json'], read)).toBe(2);
    expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
    expect(String(log.mock.lastCall![0])).not.toContain('secret');
  }
  expect(read).not.toHaveBeenCalled();
  expect(await cmdFleetPoolReadings(['--help'], read)).toBe(0);
  expect(await cmdFleetPoolReadings(['alpha', '--runs-dir', '/tmp/fixture', '--max-age-seconds', '5', '--json'], read)).toBe(0);
  expect(read).toHaveBeenCalledWith('alpha', '/tmp/fixture');
  expect(String(log.mock.lastCall![0])).not.toContain('/tmp/fixture');
});
