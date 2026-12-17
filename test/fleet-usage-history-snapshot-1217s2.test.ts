import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { poolUsageSeries, USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const ledger = vi.hoisted(() => vi.fn());
vi.mock('../src/core/fleet/runs-resource-ledger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/fleet/runs-resource-ledger.js')>(), readResourceLedger: ledger,
}));
const now = Date.parse('2026-12-16T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); ledger.mockReset();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
const report = (): UsageHistoryV1 => ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(now), source_state: 'healthy',
  pools: [poolUsageSeries('fake-pool', [{ pool: 'fake-pool', used_pct: 20, observed_at: iso(now - 3600000), reset_at: null, source: 'fixture' }], now)] });

it('passes selected and legacy arguments with their original call shapes and renders both formats', async () => {
  const read = vi.fn(async () => report());
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageHistory(['--runs-dir', '/snapshot', '--pool', 'fake-pool', '--json', '--stored-only'], read)).toBe(0);
  expect(read).toHaveBeenLastCalledWith('fake-pool', true, '/snapshot');
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ source_mode: 'stored-only', readOnly: true, pools: [{ pool: 'fake-pool' }] });
  expect(String(log.mock.lastCall![0])).not.toContain('/snapshot');
  expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', '/snapshot', '--pool', 'fake-pool'], read)).toBe(0);
  expect(String(log.mock.lastCall![0])).toContain('generated_at is projection time, not measurement time');
  expect(String(log.mock.lastCall![0])).toContain('fake-pool');
  await cmdFleetUsageHistory([], read);
  expect(read).toHaveBeenLastCalledWith(undefined, false);
  await cmdFleetUsageHistory(['--pool', 'fake-pool', '--stored-only'], read);
  expect(read).toHaveBeenLastCalledWith('fake-pool', true);
});

it('rejects invalid paths and options before reading and hides errors', async () => {
  const read = vi.fn(async () => report());
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const args of [
    ['--stored-only', '--runs-dir'], ['--stored-only', '--runs-dir', '--json'],
    ['--stored-only', '--runs-dir', 'relative'], ['--stored-only', '--runs-dir', '  '],
    ['--stored-only', '--runs-dir', '/bad\npath'], ['--stored-only', '--runs-dir', '/bad\u200bpath'],
    ['--stored-only', '--runs-dir', '/one', '--runs-dir', '/two'], ['--runs-dir', '/private'],
  ]) expect(await cmdFleetUsageHistory([...args, '--json'], read)).toBe(2);
  expect(read).not.toHaveBeenCalled();
  expect(await cmdFleetUsageHistory(['--runs-dir', '/private', '--stored-only', '--json'], async () => { throw new Error('/private secret'); })).toBe(1);
  expect(String(log.mock.lastCall![0])).not.toContain('/private');
  expect(String(error.mock.lastCall![0])).not.toContain('/private');
});

it('reads an existing snapshot without modifying it or probing, and preserves missing and damaged truth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'history-snapshot-')); dirs.push(dir);
  const path = usageHistoryPath(dir);
  await mkdir(join(dir, 'metrics'));
  const observed = iso(now - 3600000);
  const bytes = JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows: [
    { pool: 'fake-pool', used_pct: 20, observed_at: observed, reset_at: iso(now + 7200000), source: 'fixture' },
    { pool: 'other-pool', used_pct: 30, observed_at: observed, reset_at: null, source: 'fixture' },
  ] });
  await writeFile(path, bytes);
  const before = await stat(path);
  vi.useFakeTimers(); vi.setSystemTime(now);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageHistory(['--stored-only', '--pool', 'fake-pool', '--runs-dir', dir, '--json'])).toBe(0);
  const output = String(log.mock.lastCall![0]);
  expect(JSON.parse(output)).toMatchObject({ source_state: 'healthy', source_mode: 'stored-only', readOnly: true, pools: [{ pool: 'fake-pool', observed_at: observed, points: [{ at: observed }] }] });
  expect(output).not.toContain(dir); expect(output).not.toContain('other-pool');
  expect(await readFile(path, 'utf8')).toBe(bytes);
  expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  expect(await readdir(join(dir, 'metrics'))).toEqual(['usage-history.json']);
  await rm(path);
  expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', dir, '--json'])).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0])).source_state).toBe('missing');
  expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', dir, '--pool', 'fake-pool', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ source_state: 'missing', selection: { pool: 'fake-pool', matched: false } });
  await writeFile(path, '{broken');
  expect(await cmdFleetUsageHistory(['--stored-only', '--runs-dir', dir, '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0])).source_state).toBe('degraded');
  expect(await readFile(path, 'utf8')).toBe('{broken');
  expect(ledger).not.toHaveBeenCalled();
});
