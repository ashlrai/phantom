import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { poolUsageSeries, projectUsageHistory, USAGE_HISTORY_SCHEMA, type UsageHistoryV1, type UsageReading } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-16T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const resetAt = iso(now + 10 * 3600000);
const reading = (pool: string, hoursAgo: number, usedPct: number): UsageReading => ({
  pool, used_pct: usedPct, observed_at: iso(now - hoursAgo * 3600000), reset_at: resetAt, source: null,
});
const measuredReadings = (pool: string): UsageReading[] => [reading(pool, 1, 94.5), reading(pool, 0, 95)];
const history = (pools: UsageHistoryV1['pools']): UsageHistoryV1 =>
  ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(now), source_state: 'healthy', pools });
async function invoke(value: UsageHistoryV1) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const code = await cmdFleetUsageAttention(['--json'], async () => value);
  const output = String(log.mock.calls.at(-1)?.[0] ?? '');
  log.mockRestore();
  return { code, output };
}
afterEach(() => vi.restoreAllMocks());

describe('measured usage-attention fixtures', () => {
  it('measured healthy on pace succeeds and is omitted from attention', async () => {
    const pools = projectUsageHistory(measuredReadings('fixture-measured-pool'), now);
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({ used_pct: 95, observed_at: iso(now), reset_at: resetAt });
    expect(pools[0]!.runway.verdict).toBe('on pace');
    const result = await invoke(history(pools));
    const report = JSON.parse(result.output);
    expect(result.code).toBe(0);
    expect(report.source_state).toBe('healthy');
    expect(report.counts).toEqual({ dryEarly: 0, unspent: 0, unknown: 0, onPace: 1 });
    expect(report.attention).toEqual([]);
  });

  it('an otherwise equivalent empty series remains unknown and exits 1', async () => {
    const empty = poolUsageSeries('fixture-empty-pool', [], now);
    expect(empty.runway.verdict).toBe('unknown');
    const result = await invoke(history([empty]));
    const report = JSON.parse(result.output);
    expect(result.code).toBe(1);
    expect(report.counts).toEqual({ dryEarly: 0, unspent: 0, unknown: 1, onPace: 0 });
    expect(report.attention).toHaveLength(1);
    expect(report.attention[0]).toMatchObject({ pool: 'fixture-empty-pool', verdict: 'unknown', reason: 'no_readings' });
  });

  it('mixed measured on pace and unknown evidence retains only the unknown row', async () => {
    const pools = projectUsageHistory([
      ...measuredReadings('fixture-mixed-measured'),
      reading('fixture-mixed-unknown', 0, 20),
    ], now);
    expect(pools).toHaveLength(2);
    expect(pools.find(row => row.pool === 'fixture-mixed-measured')?.runway.verdict).toBe('on pace');
    expect(pools.find(row => row.pool === 'fixture-mixed-unknown')?.runway.verdict).toBe('unknown');
    const result = await invoke(history(pools));
    const report = JSON.parse(result.output);
    expect(result.code).toBe(1);
    expect(report.counts).toEqual({ dryEarly: 0, unspent: 0, unknown: 1, onPace: 1 });
    expect(report.attention).toHaveLength(1);
    expect(report.attention[0]).toMatchObject({ pool: 'fixture-mixed-unknown', verdict: 'unknown', reason: 'only_one_reading' });
  });
});
