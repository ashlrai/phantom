import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPoolReadings, type FleetPoolReadingsReader } from '../src/cli/fleet-pool-readings.js';
import type { PoolReadingView } from '../src/core/usage/pool-reading.js';

const STALE_AFTER_SECONDS = 8 * 3600;

const freshAlpha: PoolReadingView = {
  pool: 'alpha',
  reading: { pct: 12, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture alpha' },
  ageSeconds: 5,
  stale: false,
};
const zeroAlpha: PoolReadingView = {
  ...freshAlpha,
  reading: { pct: 0, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture zero' },
};
const staleAlpha: PoolReadingView = { ...freshAlpha, ageSeconds: 30_000, stale: true };
const missingAlpha: PoolReadingView = {
  pool: 'alpha', reading: null, ageSeconds: null, stale: true, error: 'Reading missing or invalid',
};
const freshBeta: PoolReadingView = {
  pool: 'beta',
  reading: { pct: 77, ts: 1_800_000_000, reset_at: 1_800_000_100, src: 'fixture beta' },
  ageSeconds: 3,
  stale: false,
};
const staleBeta: PoolReadingView = { ...freshBeta, ageSeconds: 30_000, stale: true };
const garbageGamma: PoolReadingView = {
  pool: 'gamma', reading: null, ageSeconds: Number.NaN, stale: true, error: 'fixture malformed age',
};

function fakeReader(readings: PoolReadingView[]): FleetPoolReadingsReader {
  return async () => ({ readings, staleAfterSeconds: STALE_AFTER_SECONDS });
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

function emitted(log: ReturnType<typeof capture>['log'], error: ReturnType<typeof capture>['error']): string {
  return [...log.mock.calls, ...error.mock.calls].map(call => String(call[0])).join('\n');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('fleet pool-readings selected-pool binding', () => {
  it.each([false, true])('fails a probe whose reader returns only another pool\'s fresh row (json=%s)', async json => {
    const { log, error } = capture();
    const reader = vi.fn(fakeReader([freshBeta]));
    expect(await cmdFleetPoolReadings(json ? ['alpha', '--json'] : ['alpha'], reader)).toBe(1);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith('alpha');
    // The other pool's fresh evidence can never stand in for the requested pool.
    expect(emitted(log, error)).not.toContain('beta');
    if (json) {
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true, readings: [] });
    } else {
      expect(log).toHaveBeenLastCalledWith('No readings recorded.');
    }
  });

  it.each([false, true])('selects only the requested pool from mixed rows; unrelated rows cannot sway the verdict (json=%s)', async json => {
    const { log, error } = capture();
    // A stale unrelated row and a malformed unrelated row would each fail the
    // receipt if they counted — under selection they are simply not evidence.
    const rows = [freshAlpha, staleBeta, garbageGamma];
    expect(await cmdFleetPoolReadings(json ? ['alpha', '--json'] : ['alpha'], fakeReader(rows))).toBe(0);
    const out = emitted(log, error);
    expect(out).toContain('alpha');
    expect(out).not.toContain('beta');
    expect(out).not.toContain('gamma');
    if (json) {
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body.readings).toEqual([freshAlpha]);
      expect(body.staleAfterSeconds).toBe(STALE_AFTER_SECONDS);
    } else {
      expect(log).toHaveBeenLastCalledWith(
        'alpha: 12% used · age 5s · reset 1800000100 (Unix seconds) · fixture alpha · fresh (stale after 8h)',
      );
    }
    expect(error).not.toHaveBeenCalled();
  });

  it.each([false, true])('treats duplicate rows for the selected pool as ambiguous evidence on the unavailable receipt (json=%s)', async json => {
    const { log, error } = capture();
    const rows = [freshAlpha, { ...freshAlpha, ageSeconds: 6, reading: { ...freshAlpha.reading!, pct: 90 } }];
    expect(await cmdFleetPoolReadings(json ? ['alpha', '--json'] : ['alpha'], fakeReader(rows))).toBe(1);
    // No row is silently promoted: the receipt is the fixed unavailable refusal.
    expect(error).toHaveBeenCalledWith('error: pool readings unavailable');
    if (json) {
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body).toEqual({ schema: 'fleet.pool-readings.v1', readOnly: true, error: 'pool readings unavailable' });
    } else {
      expect(log).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])('keeps stale, missing and measured-zero semantics for the single selected row (json=%s)', async json => {
    const { log } = capture();
    const args = json ? ['alpha', '--json'] : ['alpha'];
    expect(await cmdFleetPoolReadings(args, fakeReader([staleAlpha, freshBeta]))).toBe(1);
    expect(String(log.mock.lastCall?.[0])).toContain('alpha');
    expect(String(log.mock.lastCall?.[0])).not.toContain('beta');
    expect(await cmdFleetPoolReadings(args, fakeReader([missingAlpha, freshBeta]))).toBe(1);
    expect(String(log.mock.lastCall?.[0])).toContain('Reading missing or invalid');
    expect(await cmdFleetPoolReadings(args, fakeReader([zeroAlpha, freshBeta]))).toBe(0);
    expect(String(log.mock.lastCall?.[0])).toContain(json ? '"pct":0' : '0% used');
  });

  it.each([false, true])('applies --max-age-seconds to the selected row only, in success and failure (json=%s)', async json => {
    const { log, error } = capture();
    const args = (budget: string) => (json ? ['alpha', '--max-age-seconds', budget, '--json'] : ['alpha', '--max-age-seconds', budget]);
    // The unrelated stale row's age cannot break the selected row's budget.
    expect(await cmdFleetPoolReadings(args('5'), fakeReader([freshAlpha, staleBeta]))).toBe(0);
    const satisfied = String(log.mock.lastCall?.[0]);
    expect(satisfied).not.toContain('beta');
    if (json) {
      expect(JSON.parse(satisfied).freshness).toEqual({
        maxAgeSeconds: 5, satisfied: true,
        rows: [{ pool: 'alpha', satisfied: true, ageSeconds: 5 }],
      });
    } else {
      expect(satisfied).toContain('Age budget 5s: satisfied');
    }
    // A selected row older than the budget fails in both modes.
    expect(await cmdFleetPoolReadings(args('4'), fakeReader([freshAlpha, freshBeta]))).toBe(1);
    const failed = String(log.mock.lastCall?.[0]);
    expect(failed).not.toContain('beta');
    if (json) {
      const body = JSON.parse(failed);
      expect(body.freshness).toMatchObject({ maxAgeSeconds: 4, satisfied: false });
      expect(body.freshness.rows).toEqual([{ pool: 'alpha', satisfied: false, ageSeconds: 5 }]);
      expect(body.error).toBeUndefined();
    } else {
      expect(failed).toContain('Age budget 4s: not satisfied');
    }
    // Zero matching rows stay empty evidence under a budget.
    expect(await cmdFleetPoolReadings(args('5'), fakeReader([freshBeta]))).toBe(1);
    expect(error).not.toHaveBeenCalled();
  });

  it('leaves the no-pool inventory reading every row', async () => {
    const { log, error } = capture();
    expect(await cmdFleetPoolReadings(['--json'], fakeReader([freshAlpha, staleBeta]))).toBe(1);
    const body = JSON.parse(String(log.mock.calls[0]![0]));
    expect(body.readings).toEqual([freshAlpha, staleBeta]);
    expect(error).not.toHaveBeenCalled();
  });

  it('reads only the selected pool through the real reader and leaves file bytes unchanged', async () => {
    const fixedNowMs = 1_900_000_000_000;
    const fixedNowSeconds = fixedNowMs / 1000;
    vi.useFakeTimers();
    vi.setSystemTime(fixedNowMs);
    const root = await mkdtemp(join(tmpdir(), 'pool-select-bind-'));
    try {
      await mkdir(join(root, 'queue'), { recursive: true });
      const alphaSample = { pct: 21, ts: fixedNowSeconds - 30, reset_at: fixedNowSeconds + 3600, src: 'fixture alpha file' };
      const betaSample = { pct: 88, ts: fixedNowSeconds - 60, reset_at: fixedNowSeconds + 3600, src: 'fixture beta file' };
      const alphaPath = join(root, 'queue', 'alpha-reading.json');
      const betaPath = join(root, 'queue', 'beta-reading.json');
      await writeFile(alphaPath, JSON.stringify(alphaSample));
      await writeFile(betaPath, JSON.stringify(betaSample));
      const alphaBefore = await readFile(alphaPath);
      const betaBefore = await readFile(betaPath);

      const { log, error } = capture();
      // No injected reader: the default real reader serves this probe.
      expect(await cmdFleetPoolReadings(['alpha', '--runs-dir', root, '--json'])).toBe(0);
      const body = JSON.parse(String(log.mock.calls[0]![0]));
      expect(body).toMatchObject({ schema: 'fleet.pool-readings.v1', readOnly: true });
      expect(body.readings).toHaveLength(1);
      expect(body.readings[0]).toEqual({ pool: 'alpha', reading: alphaSample, ageSeconds: 30, stale: false });
      expect(String(log.mock.calls[0]![0])).not.toContain('beta');
      expect(error).not.toHaveBeenCalled();
      // Read-only: neither recorded file changed by a byte.
      expect(await readFile(alphaPath)).toEqual(alphaBefore);
      expect(await readFile(betaPath)).toEqual(betaBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
