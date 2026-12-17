import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import {
  projectUsageHistory, USAGE_HISTORY_SCHEMA, type UsageHistoryV1, type UsageReading,
} from '../src/core/fleet/usage-history.js';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const H = 3_600_000;
const iso = (t: number): string => new Date(t).toISOString();
const RESET = iso(NOW + 3 * 24 * H);

const ROWS: UsageReading[] = [
  { pool: 'claude', used_pct: 15, observed_at: iso(NOW - 3 * H), reset_at: RESET, source: 'test' },
  { pool: 'claude', used_pct: 23, observed_at: iso(NOW - H), reset_at: RESET, source: 'test' },
];

const snapshot = (source_state: UsageHistoryV1['source_state'], pools = projectUsageHistory(ROWS, NOW)): UsageHistoryV1 =>
  ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(NOW), source_state, pools });

afterEach(() => vi.restoreAllMocks());

describe('phm fleet usage-history degraded exit status', () => {
  it('returns 1 on degraded evidence and still prints the usable report as JSON and text', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = vi.fn(async () => snapshot('degraded'));
    expect(await cmdFleetUsageHistory(['--json'], reader)).toBe(1);
    const out = JSON.parse(String(log.mock.calls[0]![0])) as UsageHistoryV1;
    expect(out.source_state).toBe('degraded');
    expect(out.pools).toHaveLength(1);
    expect(out.pools[0]!.runway.sentence).toContain('Claude:');
    expect(await cmdFleetUsageHistory([], reader)).toBe(1);
    const text = String(log.mock.calls[1]![0]);
    expect(text).toContain('evidence is degraded');
    expect(text).toContain('claude: 23% used');
  });

  it('returns 1 on degraded evidence with no usable pools', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = vi.fn(async () => snapshot('degraded', []));
    expect(await cmdFleetUsageHistory([], reader)).toBe(1);
    expect(String(log.mock.calls[0]![0])).toBe('Usage history unavailable (unknown).');
    expect(await cmdFleetUsageHistory(['--json'], reader)).toBe(1);
    expect(JSON.parse(String(log.mock.calls[1]![0]))).toMatchObject({ source_state: 'degraded', pools: [] });
  });

  it.each([
    ['healthy', projectUsageHistory(ROWS, NOW)],
    ['missing', []],
  ] as const)('returns 0 when source_state is %s', async (state, pools) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await cmdFleetUsageHistory([], vi.fn(async () => snapshot(state, [...pools])))).toBe(0);
    expect(String(log.mock.calls[0]![0]).length).toBeGreaterThan(0);
  });

  it('keeps exit 2 on bad arguments and never calls the reader', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reader = vi.fn(async () => snapshot('degraded'));
    for (const args of [['--bogus'], ['--pool'], ['--pool', '../x'], ['--bogus', '--json']]) {
      expect(await cmdFleetUsageHistory(args, reader)).toBe(2);
    }
    expect(reader).not.toHaveBeenCalled();
  });

  it('help still exits 0 without reading and documents the exit contract', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = vi.fn(async () => snapshot('degraded'));
    expect(await cmdFleetUsageHistory(['--help'], reader)).toBe(0);
    expect(reader).not.toHaveBeenCalled();
    expect(String(log.mock.calls[0]![0])).toContain('Exit status: 0 when source_state is healthy or missing, 1 when degraded, 2 on a usage error');
  });
});
