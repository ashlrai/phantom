import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const privateDetail = '/private/example/usage\n\u001b[31mprivate detail';

afterEach(() => vi.restoreAllMocks());

describe('usage-history reader failures', () => {
  it.each([new Error(privateDetail), privateDetail])('emits a safe JSON receipt for a rejection (case %#)', async rejection => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetUsageHistory(['--json'], async () => { throw rejection; })).toBe(1);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual({
      schema: USAGE_HISTORY_SCHEMA,
      error: 'Unable to read usage history. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.',
    });
    expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls])).not.toContain(privateDetail);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('prints a fixed text diagnostic without leaking the rejection', async () => {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetUsageHistory([], async () => { throw new Error(privateDetail); })).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith('Unable to read usage history. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.');
    expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls])).not.toContain(privateDetail);
  });

  it('preserves healthy output and rejects invalid arguments before reading', async () => {
    const observedAt = '2026-12-16T12:00:00.000Z';
    const reading = { pool: 'example', used_pct: 10, observed_at: observedAt, reset_at: null, source: 'synthetic' };
    const healthy: UsageHistoryV1 = {
      schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: observedAt, source_state: 'healthy',
      pools: [poolUsageSeries('example', [reading], Date.parse(observedAt))],
    };
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reader = vi.fn(async () => healthy);
    expect(await cmdFleetUsageHistory(['--pool', 'example', '--json'], reader)).toBe(0);
    expect(reader).toHaveBeenCalledExactlyOnceWith('example', false);
    expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toEqual(healthy);
    reader.mockClear();
    expect(await cmdFleetUsageHistory(['--pool', '../invalid', '--json'], reader)).toBe(2);
    expect(reader).not.toHaveBeenCalled();
  });
});
