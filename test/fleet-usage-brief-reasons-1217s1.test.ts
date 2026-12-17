import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief } from '../src/cli/fleet-usage-brief.js';
import type { UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

afterEach(() => vi.restoreAllMocks());

it('projects only bounded unknown-runway reasons in JSON and text', async () => {
  const cases = [
    ['no readings yet', 'no_readings'],
    ['reset time unknown', 'reset_time_unknown'],
    ['reset passed; waiting for a new reading', 'reset_passed'],
    ['only one reading', 'only_one_reading'],
    ['latest reading is stale', 'latest_reading_stale'],
    ['readings are identical; no pace yet', 'readings_identical'],
    ['latest usage change is stale', 'latest_usage_change_stale'],
    [undefined, 'unknown_evidence'],
    ['fake arbitrary private free-text reason', 'unknown_evidence'],
  ] as const;
  const pools: Array<{ pool: string; runway: { verdict: string; reason: string | undefined; private_extra: string } }> =
    cases.map(([reason], i) => ({ pool: `pool${i}`, runway: { verdict: 'unknown', reason, private_extra: 'fake extra field value' } }));
  for (const [i, verdict] of ['on pace', 'runs dry early', 'will leave usage unspent'].entries()) {
    pools.push({ pool: `verdict${i}`, runway: { verdict, reason: 'no readings yet', private_extra: 'fake extra field value' } });
  }
  const history = { generated_at: '2026-12-16T12:00:00Z', source_state: 'healthy', pools } as unknown as UsageHistoryV1;
  const read = vi.fn(async () => history);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageBrief(['--json'], read)).toBe(0);
  const output = String(log.mock.calls[0]![0]);
  const report = JSON.parse(output);
  expect(report.pools.map((row: { reason: string | null }) => row.reason)).toEqual([...cases.map(([, code]) => code), null, null, null]);
  expect(await cmdFleetUsageBrief([], read)).toBe(0);
  const human = log.mock.calls.slice(1).map(call => String(call[0])).join('\n');
  for (const [, code] of cases) expect(human).toContain(`(${code.replaceAll('_', ' ')})`);
  for (const value of ['fake arbitrary private free-text reason', 'private_extra', 'fake extra field value']) {
    expect(output).not.toContain(value);
    expect(human).not.toContain(value);
  }
});

it('preserves the 40-row ceiling and healthy and truncated exit statuses', async () => {
  const row = (i: number) => ({ pool: `pool${String(i).padStart(2, '0')}`, runway: { verdict: 'on pace', reason: 'only one reading' } });
  const history = { generated_at: '2026-12-16T12:00:00Z', source_state: 'healthy', pools: Array.from({ length: 40 }, (_, i) => row(i)) } as unknown as UsageHistoryV1;
  const read = async () => history;
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageBrief(['--json'], read)).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ pools_total: 40, pools_omitted: 0, truncated: false });
  history.pools.push(row(40) as UsageHistoryV1['pools'][number]);
  expect(await cmdFleetUsageBrief(['--json'], read)).toBe(1);
  const report = JSON.parse(String(log.mock.lastCall![0]));
  expect(report).toMatchObject({ pools_total: 41, pools_omitted: 1, truncated: true });
  expect(report.pools).toHaveLength(40);
});
