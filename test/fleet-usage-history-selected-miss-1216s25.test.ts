import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-16T12:00:00Z');
const report = (source_state: UsageHistoryV1['source_state'], pools: UsageHistoryV1['pools'] = []): UsageHistoryV1 =>
  ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: new Date(now).toISOString(), source_state, pools });

afterEach(() => vi.restoreAllMocks());

describe('usage-history selected pool evidence', () => {
  it.each(['healthy', 'missing'] as const)('reports a selector miss with %s source in JSON and text', async state => {
    const input = report(state);
    const read = vi.fn(async () => input);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetUsageHistory(['--pool', 'absent', '--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ ...input, selection: { pool: 'absent', matched: false } });
    expect(await cmdFleetUsageHistory(['--pool', 'absent'], read)).toBe(1);
    expect(String(log.mock.calls[1]![0])).toContain('Pool absent: unknown (no matching observation).');
    expect(read.mock.calls).toEqual([['absent', false], ['absent', false]]);
  });

  it('accepts a measured zero and an unfiltered empty report', async () => {
    const zero = poolUsageSeries('selected', [{ pool: 'selected', used_pct: 0, observed_at: new Date(now).toISOString(), reset_at: null, source: 'synthetic' }], now);
    const read = vi.fn(async (pool?: string) => pool ? report('healthy', [zero]) : report('missing'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetUsageHistory(['--pool', 'selected', '--json'], read)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0])).pools[0].used_pct).toBe(0);
    expect(await cmdFleetUsageHistory(['--json'], read)).toBe(0);
    expect(JSON.parse(String(log.mock.calls[1]![0]))).toEqual(report('missing'));
    expect(read.mock.calls).toEqual([['selected', false], [undefined, false]]);
  });

  it('redacts a secret-shaped selector in JSON and text output', async () => {
    const pool = ['ghp', 'a'.repeat(36)].join('_');
    const read = vi.fn(async () => report('missing'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetUsageHistory(['--pool', pool, '--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0])).selection).toEqual({ pool: '[REDACTED]', matched: false });
    expect(await cmdFleetUsageHistory(['--pool', pool], read)).toBe(1);
    expect(String(log.mock.calls[1]![0])).toContain('Pool [REDACTED]: unknown (no matching observation).');
  });

  it('retains degraded, thrown reader and usage error contracts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn(async () => report('degraded'));
    expect(await cmdFleetUsageHistory(['--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(report('degraded'));
    const thrown = vi.fn(async (): Promise<UsageHistoryV1> => { throw new Error('synthetic'); });
    expect(await cmdFleetUsageHistory(['--pool', 'x', '--json'], thrown)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[1]![0]))).toEqual({ schema: USAGE_HISTORY_SCHEMA, error: 'Unable to read usage history. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.' });
    expect(await cmdFleetUsageHistory(['--pool', '--json'], read)).toBe(2);
    expect(read).toHaveBeenCalledTimes(1);
    expect(thrown).toHaveBeenCalledWith('x', false);
  });
});
