import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief, USAGE_BRIEF_SCHEMA } from '../src/cli/fleet-usage-brief.js';
import {
  projectUsageHistory, USAGE_HISTORY_SCHEMA, type UsageHistoryV1, type UsageReading,
} from '../src/core/fleet/usage-history.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000, D = 24 * H;
const iso = (t: number): string => new Date(t).toISOString();
const RESET = iso(NOW + 3 * D);
const reading = (pool: string, hoursAgo: number, used: number, reset: string | null = RESET): UsageReading =>
  ({ pool, used_pct: used, observed_at: iso(NOW - hoursAgo * H), reset_at: reset, source: 'test' });
const snap = (source_state: UsageHistoryV1['source_state'], pools: UsageHistoryV1['pools']): UsageHistoryV1 =>
  ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state, pools });
const fakeReader = (history: UsageHistoryV1) => vi.fn(async () => history);
const POOL_KEYS = ['pool', 'used_pct', 'observed_at', 'reset_at', 'verdict', 'reason', 'pace_per_hour', 'pace_6h_per_hour',
  'runway_hours', 'hours_to_reset', 'hours_early', 'unspent_pct', 'target_pace_per_hour'];

const HEALTHY = snap('healthy', projectUsageHistory([
  reading('claude', 12, 10), reading('claude', 0, 40),
  reading('devin', 1, 0),
], NOW));

afterEach(() => vi.restoreAllMocks());

describe('phm fleet usage-brief', () => {
  it('prints one compact healthy briefing in JSON and text, measured zero distinct from unknown', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = fakeReader(HEALTHY);
    expect(await cmdFleetUsageBrief(['--json'], read)).toBe(0);
    expect(read).toHaveBeenCalledExactlyOnceWith(undefined);
    const doc = JSON.parse(String(log.mock.calls[0]![0])) as Record<string, any>;
    expect(doc).toMatchObject({ schema: USAGE_BRIEF_SCHEMA, v: 1, generated_at: iso(NOW), source_state: 'healthy',
      pools_total: 2, pools_omitted: 0, truncated: false });
    expect(doc.selection).toBeUndefined();
    expect(doc.pools.map((p: any) => p.pool)).toEqual(['claude', 'devin']);
    expect(Object.keys(doc.pools[0]).sort()).toEqual([...POOL_KEYS].sort());
    expect(doc.pools[0]).toMatchObject({ used_pct: 40, verdict: 'runs dry early', pace_per_hour: 2.5,
      target_pace_per_hour: 0.83, hours_to_reset: 72, runway_hours: 24, hours_early: 48 });
    expect(doc.pools[1]).toMatchObject({ pool: 'devin', used_pct: 0, verdict: 'unknown', pace_per_hour: null });

    expect(await cmdFleetUsageBrief([], read)).toBe(0);
    const text = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    expect(text).toContain(`Usage brief generated ${iso(NOW)}; source healthy.`);
    expect(text).toContain('does not authorize dispatch or certify provider balance');
    expect(text).toContain('may record fresh observations locally');
    expect(text).toContain('claude: 40% used · resets ');
    expect(text).toContain('(in 3d 0h) · verdict runs dry early · pace 2.5 pts/h · target 0.83 pts/h');
    expect(text).toContain('devin: 0% used');
    expect(text).toContain('verdict unknown (only one reading) · pace unknown · target unknown');
  });

  it('keeps an unmeasured pool explicitly unknown in both formats', async () => {
    const unknown = { pool: 'mystery', used_pct: null, observed_at: null, reset_at: null,
      runway: { verdict: 'unknown', pace_per_hour: null, pace_6h_per_hour: null, runway_hours: null,
        hours_to_reset: null, hours_early: null, unspent_pct: null, target_pace_per_hour: null } };
    const history = snap('healthy', [unknown] as unknown as UsageHistoryV1['pools']);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--json'], fakeReader(history))).toBe(0);
    const doc = JSON.parse(String(log.mock.calls[0]![0])) as any;
    expect(doc.pools[0]).toMatchObject({ pool: 'mystery', used_pct: null, reset_at: null, verdict: 'unknown' });
    expect(await cmdFleetUsageBrief([], fakeReader(history))).toBe(0);
    const text = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    expect(text).toContain('mystery: used unknown · reset time unknown · verdict unknown');
  });

  it('exits 1 on degraded evidence and still prints the briefing', async () => {
    const history = snap('degraded', HEALTHY.pools);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--json'], fakeReader(history))).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ source_state: 'degraded', pools_total: 2 });
    expect(await cmdFleetUsageBrief([], fakeReader(history))).toBe(1);
    const text = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    expect(text).toContain('source degraded');
    expect(text).toContain('Evidence is degraded');
    expect(text).toContain('claude: 40% used');
  });

  it('exits 1 when the read is unavailable', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = vi.fn(async (): Promise<UsageHistoryV1> => { throw new Error('synthetic'); });
    expect(await cmdFleetUsageBrief(['--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ schema: USAGE_BRIEF_SCHEMA, error: 'Unable to read the usage briefing. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.' });
    expect(await cmdFleetUsageBrief([], read)).toBe(1);
  });

  it('reports a selected match and a selected miss with match evidence', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = fakeReader(HEALTHY);
    expect(await cmdFleetUsageBrief(['--pool', 'devin', '--json'], read)).toBe(0);
    expect(read).toHaveBeenCalledExactlyOnceWith('devin');
    const doc = JSON.parse(String(log.mock.calls[0]![0])) as any;
    expect(doc.selection).toEqual({ pool: 'devin', matched: true });
    expect(doc.pools.map((p: any) => p.pool)).toEqual(['devin']);
    expect(doc.pools_total).toBe(1);

    expect(await cmdFleetUsageBrief(['--pool', 'ghost', '--json'], read)).toBe(1);
    const miss = JSON.parse(String(log.mock.calls[1]![0])) as any;
    expect(miss.selection).toEqual({ pool: 'ghost', matched: false });
    expect(miss.pools).toEqual([]);
    expect(miss.pools_total).toBe(0);
    expect(await cmdFleetUsageBrief(['--pool', 'ghost'], read)).toBe(1);
    expect(log.mock.calls.slice(2).map(c => String(c[0])).join('\n')).toContain('Pool ghost: unknown (no matching observation).');
  });

  it('keeps an absent reset unknown and never invents a window, especially for claude', async () => {
    const history = snap('healthy', projectUsageHistory([reading('claude', 12, 10, null), reading('claude', 0, 40, null)], NOW));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--pool', 'claude', '--json'], fakeReader(history))).toBe(0);
    const pool = (JSON.parse(String(log.mock.calls[0]![0])) as any).pools[0];
    expect(pool).toMatchObject({ reset_at: null, verdict: 'unknown', hours_to_reset: null, pace_per_hour: null, target_pace_per_hour: null });
    expect(await cmdFleetUsageBrief(['--pool', 'claude'], fakeReader(history))).toBe(0);
    const line = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    expect(line).toContain('claude: 40% used · reset time unknown · verdict unknown');
    expect(line).not.toContain('resets ');
    expect(line).not.toContain('(in ');
  });

  it('keeps the unknown verdict for a single reading and for stale evidence', async () => {
    const single = snap('healthy', projectUsageHistory([reading('claude', 1, 30)], NOW));
    const stale = snap('healthy', projectUsageHistory([reading('claude', 10, 10), reading('claude', 8, 40)], NOW));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const history of [single, stale]) {
      expect(await cmdFleetUsageBrief(['--json'], fakeReader(history))).toBe(0);
      const pool = (JSON.parse(String(log.mock.calls.at(-1)![0])) as any).pools[0];
      expect(pool.verdict).toBe('unknown');
      expect(pool.pace_per_hour).toBeNull();
      expect(pool.target_pace_per_hour).toBeNull();
    }
  });

  it('bounds the briefing at 40 pools with explicit totals and exits 1 when truncated', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => reading(`pool-${String(i).padStart(2, '0')}`, 1, i % 100));
    const history = snap('healthy', projectUsageHistory(rows, NOW));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--json'], fakeReader(history))).toBe(1);
    const doc = JSON.parse(String(log.mock.calls[0]![0])) as any;
    expect(doc.pools).toHaveLength(40);
    expect(doc.pools_total).toBe(45);
    expect(doc.pools_omitted).toBe(5);
    expect(doc.truncated).toBe(true);
    expect(doc.pools[0].pool).toBe('pool-00');
    expect(doc.pools[39].pool).toBe('pool-39');
    expect(await cmdFleetUsageBrief([], fakeReader(history))).toBe(1);
    const text = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    expect(text).toContain('Showing 40 of 45 pools; 5 omitted.');
    expect(text).not.toContain('pool-44:');
    expect(text).toContain('pool-00:');
  });

  it('excludes free-text, source, path and control-string fields in JSON and text', async () => {
    const marker = 'LEAK-MARKER-9f3';
    const evil = {
      pool: 'evil\u001b[31m', used_pct: 12, observed_at: iso(NOW - H), reset_at: RESET,
      pace: 'ahead', reason: `why ${marker}`, window_start: iso(NOW - D), ideal_pct: 50,
      points: [{ at: iso(NOW), used_pct: 1 }], ideal: { from: {}, to: {} },
      resets: [{ at: iso(NOW), from_pct: 1, to_pct: 2 }],
      runway: { verdict: 'on pace', pace_per_hour: 1.5, pace_6h_per_hour: null, runway_hours: 10,
        hours_to_reset: 20, hours_early: null, unspent_pct: null, target_pace_per_hour: 1,
        advice: `do ${marker}`, reason: `why ${marker}`, sentence: `say ${marker}` },
      source: `/Users/brief-test/${marker}`, sentence: `say ${marker}`, advice: `do ${marker}`,
      nested: { path: `/private/${marker}` },
    };
    const history = { ...snap('healthy', [evil, null, 'junk'] as unknown as UsageHistoryV1['pools']),
      secret_extra: `/Users/brief-test/${marker}`, rows: [{ pool: 'x' }] } as unknown as UsageHistoryV1;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageBrief(['--json'], fakeReader(history))).toBe(0);
    const rawJson = String(log.mock.calls[0]![0]);
    const doc = JSON.parse(rawJson) as any;
    expect(doc.pools).toHaveLength(3);
    expect(doc.pools.find((p: any) => p.pool === 'evil [31m')).toEqual({ pool: 'evil [31m', used_pct: 12,
      observed_at: iso(NOW - H), reset_at: RESET, verdict: 'on pace', reason: null, pace_per_hour: 1.5, pace_6h_per_hour: null,
      runway_hours: 10, hours_to_reset: 20, hours_early: null, unspent_pct: null, target_pace_per_hour: 1 });
    expect(Object.keys(doc).sort()).toEqual(['generated_at', 'pools', 'pools_omitted', 'pools_total',
      'schema', 'source_state', 'truncated', 'v'].sort());
    for (const banned of [marker, '/Users/', '/private/', '\u001b',
      '"source":', '"sentence":', '"advice":', '"points":', '"ideal":', '"resets":',
      '"window_start":', '"ideal_pct":', '"nested":', '"secret_extra":', '"rows":', '"pace":']) {
      expect(rawJson).not.toContain(banned);
    }

    expect(await cmdFleetUsageBrief([], fakeReader(history))).toBe(0);
    const text = log.mock.calls.slice(1).map(c => String(c[0])).join('\n');
    for (const banned of [marker, '/Users/', '/private/', '\u001b']) {
      expect(text).not.toContain(banned);
    }
    expect(text).toContain('evil [31m: 12% used');
  });

  it('never leaks a thrown reader, even with private-looking fake text', async () => {
    const privateDetail = '/private/brief-secret\n\u001b[31mghp_' + 'a'.repeat(36);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = vi.fn(async (): Promise<UsageHistoryV1> => { throw new Error(privateDetail); });
    expect(await cmdFleetUsageBrief(['--json'], read)).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ schema: USAGE_BRIEF_SCHEMA, error: 'Unable to read the usage briefing. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.' });
    expect(await cmdFleetUsageBrief([], read)).toBe(1);
    expect(err).toHaveBeenCalledExactlyOnceWith('Unable to read the usage briefing. Check the runs dir with `phm doctor`, or drop `--stored-only` to take a fresh reading, then retry.');
    const all = JSON.stringify([...log.mock.calls, ...err.mock.calls]);
    expect(all).not.toContain('/private/brief-secret');
    expect(all).not.toContain('ghp_');
  });

  it('refuses invalid argv before reading and answers --json refusals with one document', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = fakeReader(HEALTHY);
    for (const args of [['--bogus'], ['--pool'], ['--pool', '../x'], ['--pool', 'a', '--pool', 'b'],
      ['--json', '--json'], ['--help', '--json'], ['--pool', 'claude', '--help'], ['positional'], ['--pool', '--json']]) {
      expect(await cmdFleetUsageBrief(args, read)).toBe(2);
    }
    expect(read).not.toHaveBeenCalled();
    log.mockClear();
    expect(await cmdFleetUsageBrief(['--bogus', '--json'], read)).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    const refusal = JSON.parse(String(log.mock.calls[0]![0])) as any;
    expect(refusal.schema).toBe(USAGE_BRIEF_SCHEMA);
    expect(refusal.error).toContain('Usage: phm fleet usage-brief');
    expect(read).not.toHaveBeenCalled();
  });

  it('standalone help exits 0 without reading', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = fakeReader(HEALTHY);
    expect(await cmdFleetUsageBrief(['--help'], read)).toBe(0);
    expect(await cmdFleetUsageBrief(['-h'], read)).toBe(0);
    expect(read).not.toHaveBeenCalled();
    const help = String(log.mock.calls[0]![0]);
    expect(help).toContain('Usage: phm fleet usage-brief [--pool <name>] [--json]');
    expect(help).toContain('authorize dispatch');
    expect(help).toContain('certify any provider balance');
    expect(help).toContain('record fresh observations locally');
    expect(help).toContain('Exit status: 0');
  });
});
