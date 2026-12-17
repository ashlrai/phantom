import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const STALE_AFTER_SECONDS = 8 * 3600;
const UNAVAILABLE = { schema: 'fleet.pool-readings.v1', readOnly: true, error: 'pool readings unavailable' };

const fresh: PoolReadingView = {
  pool: 'alpha',
  reading: { pct: 12, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture fresh' },
  ageSeconds: 5,
  stale: false,
};

const missing: PoolReadingView = {
  pool: 'beta',
  reading: null,
  ageSeconds: null,
  stale: true,
  error: 'Reading missing or invalid',
};

const zeroAge: PoolReadingView = { ...fresh, pool: 'zero', ageSeconds: 0 };

function readerWith(readings: PoolReadingView[], staleAfterSeconds: number): FleetPoolReadingsReader {
  return async () => ({ readings, staleAfterSeconds });
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('fleet pool-readings stale-age metadata boundary', () => {
  const invalid: Array<{ name: string; readings: PoolReadingView[]; staleAfterSeconds: number }> = [
    { name: 'NaN age', readings: [{ ...fresh, ageSeconds: NaN }], staleAfterSeconds: STALE_AFTER_SECONDS },
    { name: 'Infinity age', readings: [{ ...fresh, ageSeconds: Infinity }], staleAfterSeconds: STALE_AFTER_SECONDS },
    { name: '-Infinity age', readings: [{ ...fresh, ageSeconds: -Infinity }], staleAfterSeconds: STALE_AFTER_SECONDS },
    { name: 'negative age', readings: [{ ...fresh, ageSeconds: -1 }], staleAfterSeconds: STALE_AFTER_SECONDS },
    { name: 'missing age field', readings: [{ pool: 'alpha', reading: fresh.reading, stale: false } as PoolReadingView], staleAfterSeconds: STALE_AFTER_SECONDS },
    { name: 'NaN threshold', readings: [fresh], staleAfterSeconds: NaN },
    { name: 'Infinity threshold', readings: [fresh], staleAfterSeconds: Infinity },
    { name: 'zero threshold', readings: [fresh], staleAfterSeconds: 0 },
    { name: 'negative threshold', readings: [fresh], staleAfterSeconds: -3600 },
  ];

  it.each([false, true])('refuses nonfinite or invalid stale-age metadata (json=%s)', async json => {
    const { log, error } = capture();
    for (const row of invalid) {
      log.mockClear();
      error.mockClear();
      const args = json ? ['--json'] : [];
      expect(await cmdFleetPoolReadings(args, readerWith(row.readings, row.staleAfterSeconds)), row.name).toBe(1);
      if (json) {
        // Exactly one parseable refusal document: the versioned read-only
        // unavailable receipt, never a success envelope carrying reader numbers.
        expect(log).toHaveBeenCalledTimes(1);
        const output = String(log.mock.calls[0]![0]);
        const body = JSON.parse(output);
        expect(body).toEqual(UNAVAILABLE);
        expect(body.readings).toBeUndefined();
        expect(body.staleAfterSeconds).toBeUndefined();
        expect(output).not.toContain('"ageSeconds":null');
        expect(output).not.toContain('"staleAfterSeconds":null');
      } else {
        expect(log).not.toHaveBeenCalled();
      }
      expect(error).toHaveBeenCalledWith('error: pool readings unavailable');
    }
  });

  it('refuses invalid metadata even when a fresh-looking row sits beside a valid one', async () => {
    const { log, error } = capture();
    const readings = [zeroAge, { ...fresh, pool: 'bad', ageSeconds: Number.NaN }];
    expect(await cmdFleetPoolReadings(['--json'], readerWith(readings, STALE_AFTER_SECONDS))).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(UNAVAILABLE);
    expect(error).toHaveBeenCalledWith('error: pool readings unavailable');
  });

  it('never leaks raw reader fields or thrown details through the refusal', async () => {
    const { log, error } = capture();
    const hostile = {
      readings: [{ ...fresh, ageSeconds: NaN, pool: 'leakpool', error: 'reader detail xyz' }],
      staleAfterSeconds: NaN,
      debug: { pid: 1, note: 'reader detail xyz' },
    };
    expect(await cmdFleetPoolReadings(['--json'], async () => hostile)).toBe(1);
    const output = String(log.mock.calls[0]![0]);
    expect(JSON.parse(output)).toEqual(UNAVAILABLE);
    expect(output).not.toContain('reader detail xyz');
    expect(output).not.toContain('leakpool');
    expect(output).not.toContain('debug');
    expect(error).toHaveBeenCalledWith('error: pool readings unavailable');
  });

  it('keeps valid zero age, legitimate missing-reading null age and ordinary results on the success path', async () => {
    const { log, error } = capture();
    expect(await cmdFleetPoolReadings(['--json'], readerWith([zeroAge], STALE_AFTER_SECONDS))).toBe(0);
    let body = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
    expect(body.error).toBeUndefined();
    expect(body.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);
    expect(body.readings[0].ageSeconds).toBe(0);
    expect(body.readings[0].stale).toBe(false);

    log.mockClear();
    // A missing reading keeps its null age and still reports through the
    // readings payload — degraded, not refused.
    expect(await cmdFleetPoolReadings(['--json'], readerWith([missing], STALE_AFTER_SECONDS))).toBe(1);
    body = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
    expect(body.error).toBeUndefined();
    expect(body.readings).toEqual([missing]);
    expect(body.readings[0].ageSeconds).toBeNull();

    log.mockClear();
    expect(await cmdFleetPoolReadings(['--json'], readerWith([], STALE_AFTER_SECONDS))).toBe(0);
    body = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(body.readings).toEqual([]);
    expect(body.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);

    log.mockClear();
    expect(await cmdFleetPoolReadings([], readerWith([zeroAge, missing], STALE_AFTER_SECONDS))).toBe(1);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('zero: 12% used · age 0s');
    expect(text).toContain('beta: Reading missing or invalid · age unknown');
    expect(error).not.toHaveBeenCalled();
  });

  it('keeps the thrown-reader refusal on the same sanitized receipt', async () => {
    const { log, error } = capture();
    const throwing: FleetPoolReadingsReader = async () => { throw new Error('private reader detail'); };
    expect(await cmdFleetPoolReadings(['--json'], throwing)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(UNAVAILABLE);
    expect(String(log.mock.calls[0]![0])).not.toContain('private reader detail');
    expect(error).toHaveBeenCalledWith('error: pool readings unavailable');
  });
});
