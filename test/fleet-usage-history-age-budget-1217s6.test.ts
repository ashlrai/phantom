import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { poolUsageSeries, usageHistoryPath, USAGE_HISTORY_SCHEMA, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const now = Date.parse('2026-12-16T12:00:00Z');
const iso = (n: number) => new Date(n).toISOString();
const make = (observations: (string | null)[]): UsageHistoryV1 => ({
  schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(now), source_state: 'healthy',
  pools: observations.map((observed_at, i) => ({
    ...poolUsageSeries(`pool${i}`, [], now), observed_at,
  })),
});
afterEach(() => vi.restoreAllMocks());

it('evaluates measurement ages at one captured time, preserving the history', async () => {
  const report = make([iso(now - 60000), iso(now - 60001), null, 'invalid', iso(now + 1)]);
  const read = vi.fn(async () => report);
  const clock = vi.fn(() => now);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageHistory(['--max-age-seconds', '60', '--json'], read, clock)).toBe(1);
  const result = JSON.parse(String(log.mock.lastCall![0]));
  expect(result.pools).toEqual(report.pools);
  expect(result.freshness).toEqual({ budgetSeconds: 60, evaluatedAt: iso(now), satisfied: false, omittedCount: 0, pools: [
    { pool: 'pool0', ageSeconds: 60, verdict: 'fresh' }, { pool: 'pool1', ageSeconds: 60.001, verdict: 'stale' },
    { pool: 'pool2', ageSeconds: null, verdict: 'invalid' }, { pool: 'pool3', ageSeconds: null, verdict: 'invalid' },
    { pool: 'pool4', ageSeconds: -0.001, verdict: 'future' },
  ] });
  expect(read).toHaveBeenCalledTimes(1); expect(clock).toHaveBeenCalledTimes(1);
});

it('requires nonempty selection and checks omitted rows, with clear text and existing exits', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const [rows, exit] of [[[], 1], [[iso(now - 60000)], 0], [[...Array(100).fill(iso(now)), iso(now - 61000)], 1]] as const) {
    const read = vi.fn(async () => make([...rows]));
    expect(await cmdFleetUsageHistory(['--max-age-seconds', '60', '--json'], read, () => now)).toBe(exit);
    const freshness = JSON.parse(String(log.mock.lastCall![0])).freshness;
    expect(freshness.satisfied).toBe(exit === 0);
    if (rows.length > 100) expect(freshness).toMatchObject({ omittedCount: 1, pools: expect.any(Array) });
    expect(read).toHaveBeenCalledTimes(1);
  }
  const read = vi.fn(async () => make([iso(now - 61000)]));
  expect(await cmdFleetUsageHistory(['--max-age-seconds', '60'], read, () => now)).toBe(1);
  expect(String(log.mock.lastCall![0])).toContain('Freshness not satisfied');
  expect(await cmdFleetUsageHistory([], read, () => now)).toBe(0);
  expect(String(log.mock.lastCall![0])).not.toContain('Freshness');
  expect(await cmdFleetUsageHistory(['--max-age-seconds', '60', '--pool', 'missing'], read, () => now)).toBe(1);
  expect(await cmdFleetUsageHistory(['--max-age-seconds', '60'], async () => ({ ...make([iso(now)]), source_state: 'degraded' }), () => now)).toBe(1);
});

it('forwards existing modes and rejects malformed arguments before any read', async () => {
  const read = vi.fn(async () => make([iso(now)]));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', '/snapshot', '--pool', 'pool0', '--max-age-seconds', '1'], read, () => now)).toBe(0);
  expect(read).toHaveBeenCalledOnce(); expect(read).toHaveBeenCalledWith('pool0', true, '/snapshot');
  expect(String(log.mock.lastCall![0])).toContain('Freshness satisfied');
  read.mockClear();
  for (const args of [ ['--max-age-seconds'], ['--max-age-seconds', '0'], ['--max-age-seconds', '-1'],
    ['--max-age-seconds', '1.5'], ['--max-age-seconds', '9007199254740992'], ['--max-age-seconds', 'abc'],
    ['--max-age-seconds', '1', '--max-age-seconds', '2'], ['--help', '--max-age-seconds', '1'] ]) {
    expect(await cmdFleetUsageHistory([...args, '--json'], read, () => now)).toBe(2);
    expect(JSON.parse(String(log.mock.lastCall![0])).error).toContain('Usage:');
  }
  expect(read).not.toHaveBeenCalled();
  expect(await cmdFleetUsageHistory(['--help'], read)).toBe(0);
  expect(read).not.toHaveBeenCalled();
});

it('reads a stored snapshot without changing its bytes or metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-age-'));
  try {
    await mkdir(join(dir, 'metrics'));
    const path = usageHistoryPath(dir);
    const bytes = JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows: [{ pool: 'fake', used_pct: 20, observed_at: iso(now - 3600000), reset_at: null, source: 'fixture' }] });
    await writeFile(path, bytes); const before = await stat(path);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.useFakeTimers(); vi.setSystemTime(now);
    expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', dir, '--max-age-seconds', '60', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.lastCall![0])).freshness).toMatchObject({ satisfied: false, pools: [{ verdict: 'stale' }] });
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
    expect(await readdir(join(dir, 'metrics'))).toEqual(['usage-history.json']);
  } finally { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); }
});
