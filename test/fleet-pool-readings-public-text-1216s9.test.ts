import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';
import { sanitizePublicJson } from '../src/core/util/public-json.js';

const STALE_AFTER_SECONDS = 8 * 3600;

// Plainly fake secret shape (sk- + 29 chars): scrubSecrets must redact it.
const FAKE_SECRET = 'sk-TESTONLYNOTAREALKEY0123456789';

const measuredZero: PoolReadingView = {
  pool: 'alpha',
  reading: { pct: 0, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture measured zero' },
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

function fakeReader(readings: PoolReadingView[]): FleetPoolReadingsReader {
  return async () => ({ readings, staleAfterSeconds: STALE_AFTER_SECONDS });
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('fleet pool-readings public text', () => {
  it('keeps an ordinary measured zero and a plainly missing reading on one row each', async () => {
    const { log, error } = capture();
    const result = { readings: [measuredZero, missing], staleAfterSeconds: STALE_AFTER_SECONDS };
    expect(await cmdFleetPoolReadings([], fakeReader(result.readings))).toBe(1);
    expect(log).toHaveBeenLastCalledWith(
      'alpha: 0% used · age 5s · reset 1800000100 (Unix seconds) · fixture measured zero · fresh (stale after 8h)\n'
      + 'beta: Reading missing or invalid · age unknown · stale (stale after 8h)',
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('flattens injected error text and pool labels to one row per reading and scrubs fake secrets', async () => {
    const { log } = capture();
    const hostileError = `provider \u0007 said\u200bline\u2028two\n${FAKE_SECRET} tail`;
    const readings: PoolReadingView[] = [
      { pool: 'alpha', reading: null, ageSeconds: null, stale: true, error: hostileError },
      { pool: 'bad\u0007pool\nname', reading: null, ageSeconds: null, stale: true, error: 'plain failure' },
      {
        pool: 'gamma',
        reading: { pct: 0, ts: 1_800_000_000, reset_at: 1_800_000_100, src: `fixture\nsrc ${FAKE_SECRET}` },
        ageSeconds: 0,
        stale: false,
      },
    ];
    expect(await cmdFleetPoolReadings([], fakeReader(readings))).toBe(1);
    const text = String(log.mock.calls.at(-1)?.[0]);
    const rows = text.split('\n');
    expect(rows).toHaveLength(readings.length);
    for (const row of rows) expect(row).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    expect(text).not.toContain(FAKE_SECRET);
    expect(text).not.toContain('TESTONLYNOTAREALKEY');
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('alpha: provider said line two [REDACTED] tail · age unknown · stale (stale after 8h)');
    expect(text).toContain('bad pool name: plain failure · age unknown · stale (stale after 8h)');
    expect(text).toContain('gamma: 0% used · age 0s · reset 1800000100 (Unix seconds) · fixture src [REDACTED] · fresh (stale after 8h)');
  });

  it('keeps the --json report contract: sanitizePublicJson output, secrets scrubbed, error text not flattened', async () => {
    const { log } = capture();
    const hostileError = `provider said\nline two ${FAKE_SECRET} tail`;
    const result = {
      readings: [
        { pool: 'alpha', reading: null, ageSeconds: null, stale: true, error: hostileError },
        measuredZero,
      ],
      staleAfterSeconds: STALE_AFTER_SECONDS,
    };
    expect(await cmdFleetPoolReadings(['--json'], fakeReader(result.readings))).toBe(1);
    const parsed = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(parsed).toEqual({
      schema: 'fleet.pool-readings.v1', readOnly: true,
      ...(sanitizePublicJson(result) as Record<string, unknown>),
    });
    expect(parsed.readings[0].error).toContain('\n');
    expect(parsed.readings[0].error).toContain('[REDACTED]');
    expect(parsed.readings[0].error).not.toContain(FAKE_SECRET);
    expect(parsed.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);
  });
});
