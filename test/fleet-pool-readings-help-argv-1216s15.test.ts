import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const STALE_AFTER_SECONDS = 8 * 3600;

const measured: PoolReadingView = {
  pool: 'alpha',
  reading: { pct: 12, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture help argv' },
  ageSeconds: 5,
  stale: false,
};

function fakeReader(readings: PoolReadingView[]): FleetPoolReadingsReader {
  return async () => ({ readings, staleAfterSeconds: STALE_AFTER_SECONDS });
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('fleet pool-readings help argv', () => {
  it('answers standalone --help and -h with usage and never reads', async () => {
    const { log, error } = capture();
    const reader = vi.fn();
    for (const args of [['--help'], ['-h']]) {
      log.mockClear();
      error.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(0);
      expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: phm fleet pool-readings');
      expect(error).not.toHaveBeenCalled();
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it('refuses help mixed with --json in either order with the usage envelope', async () => {
    const { log, error } = capture();
    const reader = vi.fn();
    for (const args of [['--json', '--help'], ['--help', '--json'], ['--json', '-h'], ['-h', '--json']]) {
      log.mockClear();
      error.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(2);
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
      expect(body.error).toContain('help must be the only argument');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('error: help must be the only argument'));
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it('refuses help combined with a pool, an unknown flag or a repeated help', async () => {
    const { log, error } = capture();
    const reader = vi.fn();
    const cases: string[][] = [
      ['alpha', '--help'], ['--help', 'alpha'],
      ['--help', '--bogus'], ['--help', '--help'], ['-h', '--json', 'alpha'],
    ];
    for (const args of cases) {
      log.mockClear();
      error.mockClear();
      expect(await cmdFleetPoolReadings(args, reader)).toBe(2);
      // Only argv carrying --json earns the report envelope on stdout.
      if (args.includes('--json')) {
        expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
          schema: 'fleet.pool-readings.v1', readOnly: true, error: expect.stringContaining('help must be the only argument'),
        });
      } else {
        expect(log).not.toHaveBeenCalled();
      }
      expect(error).toHaveBeenCalledWith(expect.stringContaining('error: help must be the only argument'));
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it('still reads a valid pool --json request once', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    expect(await cmdFleetPoolReadings(['alpha', '--json'], reader)).toBe(0);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith('alpha');
    const body = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(body.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);
    expect(body.readings[0]).toMatchObject({ pool: 'alpha', reading: { pct: 12 } });
    expect(error).not.toHaveBeenCalled();
  });
});
