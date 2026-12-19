import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const observed = '2026-12-16T12:00:00Z';
const reset = '2026-12-17T12:00:00Z';
const now = Date.parse(observed);
function row() {
  const value = poolUsageSeries('fake-pool', [], now);
  Object.assign(value, { used_pct: 50, observed_at: observed, reset_at: reset, private_field: 'sk-fake-secret-shaped-data' });
  Object.assign(value.runway, { verdict: 'on pace', reason: 'sk-fake-secret-shaped-data' });
  return value;
}
async function invoke(value: ReturnType<typeof row>, args: string[] = ['--json']) {
  const history: UsageHistoryV1 = { schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: observed, source_state: 'healthy', pools: [value] };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const code = await cmdFleetUsageAttention(args, async () => history);
  const output = String(log.mock.lastCall?.[0]);
  log.mockRestore();
  return { code, output };
}
afterEach(() => vi.restoreAllMocks());

describe('on-pace measurement evidence', () => {
  it.each([
    ['null usage', { used_pct: null }], ['NaN usage', { used_pct: NaN }],
    ['infinite usage', { used_pct: Infinity }], ['negative usage', { used_pct: -1 }],
    ['excess usage', { used_pct: 101 }], ['absent observation', { observed_at: null }],
    ['invalid observation', { observed_at: 'invalid' }], ['absent reset', { reset_at: null }],
    ['invalid reset', { reset_at: 'invalid' }], ['equal timestamps', { reset_at: observed }],
    ['reversed timestamps', { reset_at: '2026-12-15T12:00:00Z' }],
  ])('demotes %s in JSON and text', async (_name, fields) => {
    const value = row();
    Object.assign(value, fields);
    const json = await invoke(value);
    const report = JSON.parse(json.output);
    expect(json.code).toBe(1);
    expect(report.counts).toEqual({ dryEarly: 0, unspent: 0, unknown: 1, onPace: 0 });
    expect(report.attention).toHaveLength(1);
    expect(report.attention[0]).toMatchObject({ pool: 'fake-pool', verdict: 'unknown', reason: 'invalid_measurement_evidence' });
    expect(json.output).not.toContain('sk-fake-secret-shaped-data');
    const text = await invoke(value, []);
    expect(text.code).toBe(1);
    expect(text.output).toContain('1 unknown, 0 on pace');
    expect(text.output).toContain('fake-pool: unknown (invalid measurement evidence)');
    expect(text.output).not.toContain('sk-fake-secret-shaped-data');
  });
  it.each([0, 100])('accepts endpoint usage %s with ordered timestamps', async used => {
    const value = row();
    value.used_pct = used;
    const result = await invoke(value);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ counts: { unknown: 0, onPace: 1 }, attention: [] });
    expect(result.output).not.toContain('sk-fake-secret-shaped-data');
  });
  it('preserves existing unknown reason mapping and other verdicts', async () => {
    const value = row();
    value.runway.verdict = 'unknown';
    value.runway.reason = 'only one reading';
    value.used_pct = null;
    expect(JSON.parse((await invoke(value)).output).attention[0].reason).toBe('only_one_reading');
    for (const verdict of ['runs dry early', 'will leave usage unspent'] as const) {
      value.runway.verdict = verdict;
      expect(JSON.parse((await invoke(value)).output).attention[0]).toMatchObject({ verdict, reason: null });
    }
  });
});
