import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const instant = Date.parse('2026-12-16T12:00:00Z');
const row = (pool: string, observed: string | null, verdict: UsageHistoryV1['pools'][number]['runway']['verdict'] = 'on pace') => {
  const value = poolUsageSeries(pool, [], instant);
  value.used_pct = 50;
  value.observed_at = observed;
  value.reset_at = at(3600000);
  value.runway.verdict = verdict;
  return value;
};
const at = (offset: number) => new Date(instant + offset).toISOString();
const history = (pools: UsageHistoryV1['pools']): UsageHistoryV1 => ({
  schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: at(0), source_state: 'healthy', pools,
});
async function invoke(args: string[], pools: UsageHistoryV1['pools']) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const read = vi.fn(async () => history(pools));
  const clock = vi.fn(() => instant);
  const code = await cmdFleetUsageAttention(args, read, clock);
  const output = String(log.mock.calls[0]?.[0] ?? '');
  const calls = log.mock.calls.length;
  log.mockRestore();
  return { code, output, read, clock, calls };
}
afterEach(() => vi.restoreAllMocks());

it('accepts the inclusive boundary and rejects stale, future, missing and invalid evidence', async () => {
  for (const [observed, satisfied, age] of [[at(-60000), true, 60], [at(-60001), false, 60.001], [at(1), false, null], [null, false, null], ['invalid', false, null]] as const) {
    const result = await invoke(['--max-age-seconds', '60', '--json'], [row('a', observed)]);
    expect(result.code).toBe(satisfied ? 0 : 1);
    expect(JSON.parse(result.output).freshness).toMatchObject({ evaluatedAt: at(0), maxAgeSeconds: 60, satisfied, pools: [{ pool: 'a', ageSeconds: age, satisfied }] });
    expect(result.clock).toHaveBeenCalledOnce();
  }
});

it('fails empty selections and checks on-pace and omitted rows before bounding the receipt', async () => {
  const empty = await invoke(['--json', '--max-age-seconds', '60'], []);
  expect(JSON.parse(empty.output).freshness).toMatchObject({ satisfied: false, pools: [] });
  expect(empty.code).toBe(1);
  const rows = Array.from({ length: 41 }, (_, i) => row(`p${i}`, at(i === 40 ? -60001 : 0)));
  const result = await invoke(['--json', '--max-age-seconds', '60'], rows);
  const data = JSON.parse(result.output);
  expect(result.code).toBe(1);
  expect(data.counts.onPace).toBe(41);
  expect(data.attention).toEqual([]);
  expect(data.freshness).toMatchObject({ satisfied: false, pools_total: 41, pools_omitted: 1 });
  expect(data.freshness.pools).toHaveLength(40);
  const text = await invoke(['--max-age-seconds', '60'], rows);
  expect(text.output).toContain('Freshness budget 60s: not satisfied.');
});

it('filters before evaluating and preserves unflagged behavior', async () => {
  const rows = [row('fresh', at(0)), row('stale', at(-60001))];
  const result = await invoke(['--pool', 'fresh', '--max-age-seconds', '60', '--json'], rows);
  expect(result.code).toBe(0);
  expect(result.read).toHaveBeenCalledWith('fresh');
  expect(JSON.parse(result.output).freshness.pools).toEqual([{ pool: 'fresh', ageSeconds: 0, satisfied: true }]);
  const old = await invoke(['--json'], rows);
  expect(old.code).toBe(0);
  expect(JSON.parse(old.output)).not.toHaveProperty('freshness');
  expect(old.clock).not.toHaveBeenCalled();
});

it('rejects malformed flags before reading and never exposes arguments or reader errors', async () => {
  for (const args of [
    ['--max-age-seconds', '--json'], ['--max-age-seconds', '0', '--json'], ['--max-age-seconds', '-1', '--json'],
    ['--max-age-seconds', '1.5', '--json'], ['--max-age-seconds', '9007199254740992', '--json'],
    ['--max-age-seconds', '1', '--max-age-seconds', '2', '--json'], ['private-marker', '--json'], ['--json', '--json'],
  ]) {
    const result = await invoke(args, []);
    expect(result.code).toBe(2);
    expect(result.read).not.toHaveBeenCalled();
    expect(result.clock).not.toHaveBeenCalled();
    expect(result.calls).toBe(1);
    expect(JSON.parse(result.output)).toEqual({ schema: 'fleet.usage-attention.v1', error: 'Invalid arguments.' });
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetUsageAttention(['--json'], async () => { throw new Error('private-marker'); })).toBe(2);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
});
