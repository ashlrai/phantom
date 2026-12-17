import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageAttention } from '../src/cli/fleet-usage-attention.js';
import { USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const ledger = vi.hoisted(() => vi.fn());
vi.mock('../src/core/fleet/runs-resource-ledger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/fleet/runs-resource-ledger.js')>(), readResourceLedger: ledger,
}));
const now = Date.parse('2026-12-16T12:00:00Z');
const hour = 3_600_000;
const iso = (n: number) => new Date(n).toISOString();
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); ledger.mockReset();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'attention-stored-')); dirs.push(dir);
  vi.stubEnv('ASHLR_RUNS_DIR', dir); vi.useFakeTimers(); vi.setSystemTime(now);
  return dir;
}
const reading = (pool: string, used_pct: number, at: number) => ({ pool, used_pct, observed_at: iso(at), reset_at: iso(now + 72 * hour), source: 'fixture' });

it('projects stored measurements, selects pools and evaluates freshness without mutation or provider reads', async () => {
  const dir = await setup();
  await mkdir(join(dir, 'metrics'));
  const path = usageHistoryPath(dir);
  await writeFile(path, JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows: [
    reading('dry', 20, now - 2 * hour), reading('dry', 24, now - hour),
    reading('steady', 20, now - 2 * hour), reading('steady', 21.1, now - hour),
  ], private_extra: 'not-public' }));
  const before = await readFile(path); const root = await readdir(dir); const entries = await readdir(join(dir, 'metrics'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageAttention(['--stored-only', '--json'])).toBe(1);
  const all = JSON.parse(String(log.mock.lastCall![0]));
  expect(all).toMatchObject({ generated_at: iso(now), source_mode: 'stored-only', readOnly: true, counts: { dryEarly: 1, onPace: 1 }, attention: [{ pool: 'dry', verdict: 'runs dry early' }] });
  expect(JSON.stringify(all)).not.toContain('not-public');
  expect(await cmdFleetUsageAttention(['--stored-only', '--pool', 'steady', '--json'])).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ selection: { pool: 'steady', matched: true }, counts: { dryEarly: 0, onPace: 1 }, attention: [] });
  expect(await cmdFleetUsageAttention(['--stored-only', '--pool', 'steady', '--max-age-seconds', '60', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ generated_at: iso(now), freshness: { satisfied: false, pools: [{ pool: 'steady', ageSeconds: 3600 }] } });
  expect(await cmdFleetUsageAttention(['--stored-only', '--pool', 'missing', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ selection: { pool: 'missing', matched: false } });
  await cmdFleetUsageAttention(['--stored-only']);
  expect(String(log.mock.lastCall![0])).toContain('generated_at is projection time, not fresh measurement time');
  expect(await readFile(path)).toEqual(before); expect(await readdir(dir)).toEqual(root); expect(await readdir(join(dir, 'metrics'))).toEqual(entries);
  expect(ledger).not.toHaveBeenCalled();
});

it('fails closed on absent and malformed stores without creating or changing files', async () => {
  const dir = await setup(); const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageAttention(['--stored-only', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0])).source_state).toBe('missing');
  expect(await readdir(dir)).toEqual([]);
  await mkdir(join(dir, 'metrics')); const path = usageHistoryPath(dir); await writeFile(path, '{broken');
  const entries = await readdir(join(dir, 'metrics'));
  expect(await cmdFleetUsageAttention(['--stored-only', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0])).source_state).toBe('degraded');
  expect(await readFile(path, 'utf8')).toBe('{broken'); expect(await readdir(join(dir, 'metrics'))).toEqual(entries);
  expect(ledger).not.toHaveBeenCalled();
});

it('rejects duplicate mode before reading and preserves the default reader call', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const read = vi.fn(async (): Promise<UsageHistoryV1> => ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(now), source_state: 'missing', pools: [] }));
  expect(await cmdFleetUsageAttention(['--stored-only', '--stored-only', '--json'], read)).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(await cmdFleetUsageAttention(['--json'], read)).toBe(1);
  expect(read).toHaveBeenCalledWith(undefined);
  expect(await cmdFleetUsageAttention(['--stored-only', '--pool', 'dry', '--json'], read)).toBe(1);
  expect(read).toHaveBeenLastCalledWith('dry', true);
});
