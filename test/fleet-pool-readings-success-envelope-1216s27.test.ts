import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const STALE_AFTER_SECONDS = 8 * 3600;

const measured: PoolReadingView = {
  pool: 'alpha',
  reading: { pct: 12, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture fresh' },
  ageSeconds: 5,
  stale: false,
};

const staleReading: PoolReadingView = {
  pool: 'old',
  reading: { pct: 42, ts: 1_799_971_200, reset_at: 1_800_000_100, src: 'fixture stale' },
  ageSeconds: 28_800,
  stale: true,
};

const unknownReading: PoolReadingView = {
  pool: 'beta',
  reading: null,
  ageSeconds: null,
  stale: true,
  error: 'Reading missing or invalid',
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

describe('fleet pool-readings success envelope', () => {
  it('marks nonempty, empty, stale and unknown successes as the same receipt family as refusals', async () => {
    const { log, error } = capture();
    const payloads: Array<[PoolReadingView[], number]> = [
      [[measured], 0],
      [[], 0],
      [[staleReading], 1],
      [[unknownReading], 1],
      [[measured, staleReading, unknownReading], 1],
    ];
    for (const [readings, expectedExit] of payloads) {
      log.mockClear();
      expect(await cmdFleetPoolReadings(['--json'], fakeReader(readings))).toBe(expectedExit);
      // Exactly one parseable JSON document per probe.
      expect(log).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body.schema).toBe('fleet.pool-readings.v1');
      expect(body.readOnly).toBe(true);
      expect(body.error).toBeUndefined();
      expect(body.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);
      expect(body.readings).toEqual(readings);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps only the envelope keys: a reader cannot forge markers or leak extra top-level properties', async () => {
    const { log, error } = capture();
    const hostile = {
      readings: [measured], staleAfterSeconds: STALE_AFTER_SECONDS,
      schema: 'forged.v9', readOnly: false, error: 'forged error', debug: { pid: 1 },
    };
    expect(await cmdFleetPoolReadings(['--json'], async () => hostile)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.pool-readings.v1',
      readOnly: true,
      readings: [measured],
      staleAfterSeconds: STALE_AFTER_SECONDS,
    });
    expect(error).not.toHaveBeenCalled();
  });

  it('forwards the selected pool to a reader it calls exactly once', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([staleReading]));
    expect(await cmdFleetPoolReadings(['old', '--json'], reader)).toBe(1);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith('old');
    const body = JSON.parse(String(log.mock.calls[0]![0]));
    expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
    expect(body.readings).toEqual([staleReading]);
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps usage and read refusals on the existing failure envelopes', async () => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([measured]));
    expect(await cmdFleetPoolReadings(['--bogus', '--json'], reader)).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.pool-readings.v1', readOnly: true, error: 'unknown option --bogus',
    });
    expect(reader).not.toHaveBeenCalled();

    log.mockClear();
    const throwing: FleetPoolReadingsReader = async () => { throw new Error('fixture unreadable'); };
    expect(await cmdFleetPoolReadings(['--json'], throwing)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.pool-readings.v1', readOnly: true, error: 'pool readings unavailable',
    });
    expect(error).toHaveBeenLastCalledWith('error: pool readings unavailable');
  });

  it('leaves standalone text output free of the JSON envelope markers', async () => {
    const { log, error } = capture();
    expect(await cmdFleetPoolReadings([], fakeReader([measured, unknownReading]))).toBe(1);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('alpha: 12% used · age 5s');
    expect(text).toContain('beta: Reading missing or invalid · age unknown');
    expect(text).not.toContain('fleet.pool-readings.v1');
    expect(error).not.toHaveBeenCalled();
  });
});
