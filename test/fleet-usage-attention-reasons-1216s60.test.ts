import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-16T12:00:00Z');
const resetAt = new Date(now + 10 * 3600000).toISOString();
const measuredOnPace = (pool: string) => poolUsageSeries(pool, [
  { pool, used_pct: 94.5, observed_at: new Date(now - 3600000).toISOString(), reset_at: resetAt, source: null },
  { pool, used_pct: 95, observed_at: new Date(now).toISOString(), reset_at: resetAt, source: null },
], now);
const cases = [
  ['stale', 'latest reading is stale', 'latest_reading_stale'],
  ['one', 'only one reading', 'only_one_reading'],
  ['missing-reset', 'reset time unknown', 'reset_time_unknown'],
  ['passed-reset', 'reset passed; waiting for a new reading', 'reset_passed'],
  ['empty', 'no readings yet', 'no_readings'],
  ['identical', 'readings are identical; no pace yet', 'readings_identical'],
  ['change-stale', 'latest usage change is stale', 'latest_usage_change_stale'],
  ['unrecognized', 'private-marker arbitrary evidence', 'unknown_evidence'],
] as const;

afterEach(() => vi.restoreAllMocks());

it('projects only bounded reasons in JSON and text without changing counts or exits', async () => {
  const pools = cases.map(([pool, reason]) => {
    const row = poolUsageSeries(pool, [], now);
    row.runway.reason = reason;
    Object.assign(row, { private_field: 'private-marker' });
    Object.assign(row.runway, { private_field: 'private-marker' });
    return row;
  });
  const dry = poolUsageSeries('dry', [], now);
  dry.runway.verdict = 'runs dry early';
  dry.runway.reason = 'private-marker';
  pools.push(dry);
  const onPace = measuredOnPace('healthy');
  pools.push(onPace);
  const history: UsageHistoryV1 = { schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: new Date(now).toISOString(), source_state: 'healthy', pools };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetUsageAttention(['--json'], async () => history)).toBe(1);
  const json = String(log.mock.calls.at(-1)?.[0]);
  const report = JSON.parse(json);
  expect(report.counts).toEqual({ dryEarly: 1, unspent: 0, unknown: 8, onPace: 1 });
  expect(report.total).toBe(9);
  for (const [pool, , reason] of cases) expect(report.attention.find((row: { pool: string }) => row.pool === pool).reason).toBe(reason);
  expect(report.attention.find((row: { pool: string }) => row.pool === 'dry').reason).toBeNull();
  expect(json).not.toContain('private-marker');
  expect(await cmdFleetUsageAttention([], async () => history)).toBe(1);
  const output = String(log.mock.calls.at(-1)?.[0]);
  expect(output).toContain('stale: unknown (latest reading stale)');
  expect(output).toContain('passed-reset: unknown (reset passed)');
  expect(output).toContain('unrecognized: unknown (unknown evidence)');
  expect(output).not.toContain('private-marker');
  expect(await cmdFleetUsageAttention(['--json'], async () => ({ ...history, pools: [onPace] }))).toBe(0);
});

it('uses unknown evidence for an absent reason and documents the field', async () => {
  const row = poolUsageSeries('absent', [], now);
  row.runway.reason = null;
  const history: UsageHistoryV1 = { schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: new Date(now).toISOString(), source_state: 'healthy', pools: [row] };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetUsageAttention(['--json'], async () => history)).toBe(1);
  expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).attention[0].reason).toBe('unknown_evidence');
  expect(await cmdFleetUsageAttention(['--help'], async () => history)).toBe(0);
  expect(String(log.mock.calls.at(-1)?.[0])).toContain('reason: a bounded code');
});
