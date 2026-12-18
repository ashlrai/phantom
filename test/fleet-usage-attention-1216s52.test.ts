import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { poolUsageSeries, projectUsageHistory, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-16T12:00:00Z');
const resetAt = new Date(now + 10 * 3600000).toISOString();
const measuredOnPace = (pool: string) => poolUsageSeries(pool, [
  { pool, used_pct: 94.5, observed_at: new Date(now - 3600000).toISOString(), reset_at: resetAt, source: null },
  { pool, used_pct: 95, observed_at: new Date(now).toISOString(), reset_at: resetAt, source: null },
], now);
const row = (pool: string, verdict: UsageHistoryV1['pools'][number]['runway']['verdict']) => {
  const value = verdict === 'on pace' ? measuredOnPace(pool) : poolUsageSeries(pool, [], now);
  if (verdict !== 'on pace') value.runway.verdict = verdict;
  return value;
};
const history = (pools: UsageHistoryV1['pools'], source_state: UsageHistoryV1['source_state'] = 'healthy'): UsageHistoryV1 =>
  ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: new Date(now).toISOString(), source_state, pools });
async function invoke(args: string[], value: UsageHistoryV1) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const read = vi.fn(async () => value);
  const code = await cmdFleetUsageAttention(args, read);
  const output = String(log.mock.calls.at(-1)?.[0] ?? '');
  log.mockRestore();
  return { code, output, read };
}
afterEach(() => vi.restoreAllMocks());

describe('usage attention', () => {
  it('counts and orders mixed verdicts, omitting on pace', async () => {
    const result = await invoke(['--json'], history([row('z', 'unknown'), row('b', 'runs dry early'), row('a', 'runs dry early'), row('u', 'will leave usage unspent'), row('ok', 'on pace')]));
    const data = JSON.parse(result.output);
    expect(result.code).toBe(1);
    expect(data.counts).toEqual({ dryEarly: 2, unspent: 1, unknown: 1, onPace: 1 });
    expect(data.attention.map((r: { pool: string }) => r.pool)).toEqual(['a', 'b', 'u', 'z']);
    expect(result.read).toHaveBeenCalledOnce();
  });
  it('requires healthy nonempty evidence and handles selections', async () => {
    expect((await invoke(['--json'], history([row('a', 'on pace')]))).code).toBe(0);
    for (const state of ['healthy', 'missing', 'degraded'] as const) expect((await invoke(['--json'], history([], state))).code).toBe(1);
    expect((await invoke(['--json'], history([row('a', 'on pace')], 'degraded'))).code).toBe(1);
    const match = await invoke(['--pool', 'a', '--json'], history([row('a', 'on pace')]));
    expect(match.read).toHaveBeenCalledWith('a');
    expect(JSON.parse(match.output).selection.matched).toBe(true);
    const miss = await invoke(['--pool', 'b', '--json'], history([row('a', 'on pace')]));
    expect(miss.code).toBe(1);
    expect(JSON.parse(miss.output).selection.matched).toBe(false);
  });
  it('bounds rows and scrubs untrusted content and nonfinite numbers', async () => {
    const rows = Array.from({ length: 41 }, (_, i) => row(`p${String(i).padStart(2, '0')}`, 'unknown'));
    rows[0]!.runway.runway_hours = Infinity;
    Object.assign(rows[0]!, { secret: 'private-marker', reason: 'private-marker' });
    rows[0]!.observed_at = 'bad\u001bprivate-marker';
    const result = await invoke(['--json'], history(rows));
    const data = JSON.parse(result.output);
    expect([data.total, data.omitted, data.attention.length]).toEqual([41, 1, 40]);
    expect(data.attention[0].runway_hours).toBeNull();
    expect(result.output).not.toContain('private-marker');
    expect(result.code).toBe(1);
  });
  it('fails closed on bad verdicts and arguments and sanitizes reader errors', async () => {
    const bad = row('a', 'on pace');
    Object.assign(bad.runway, { verdict: 'unexpected' });
    expect((await invoke(['--json'], history([bad]))).code).toBe(1);
    for (const args of [['bad', '--json'], ['--pool', '../bad', '--json'], ['--json', '--json'], ['--pool', 'a', '--pool', 'b', '--json']]) {
      const result = await invoke(args, history([]));
      expect(result.code).toBe(2);
      expect(result.read).not.toHaveBeenCalled();
      expect(JSON.parse(result.output).error).toBe('Invalid arguments.');
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetUsageAttention(['--json'], async () => { throw new Error('private-marker'); })).toBe(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
  });
  it('projects actual synthetic readings through the command', async () => {
    const reset = new Date(now + 10 * 3600000).toISOString();
    const pools = projectUsageHistory([
      { pool: 'a', used_pct: 20, observed_at: new Date(now - 3600000).toISOString(), reset_at: reset, source: null },
      { pool: 'a', used_pct: 40, observed_at: new Date(now).toISOString(), reset_at: reset, source: null },
    ], now);
    const result = await invoke(['--json'], history(pools));
    expect(JSON.parse(result.output).attention[0]).toMatchObject({ pool: 'a', verdict: 'runs dry early', runway_hours: 3, hours_early: 7 });
  });
});
