import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetUsageBrief } from '../src/cli/fleet-usage-brief.js';
import { USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageHistoryV1 } from '../src/core/fleet/usage-history.js';

const ledger = vi.hoisted(() => vi.fn());
vi.mock('../src/core/fleet/runs-resource-ledger.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/fleet/runs-resource-ledger.js')>(), readResourceLedger: ledger,
}));
const now = Date.parse('2026-12-16T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); ledger.mockReset();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function root(pool?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'attention-snapshot-')); dirs.push(dir);
  if (pool) {
    await mkdir(join(dir, 'metrics'));
    await writeFile(usageHistoryPath(dir), JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows: [
      { pool, used_pct: 20, observed_at: iso(now - 7200000), reset_at: iso(now + 72 * 3600000), source: 'fixture' },
      { pool, used_pct: 24, observed_at: iso(now - 3600000), reset_at: iso(now + 72 * 3600000), source: 'fixture' },
    ] }));
  }
  return dir;
}
async function snapshot(dir: string): Promise<unknown> {
  const entries = await readdir(dir, { withFileTypes: true });
  return Promise.all(entries.map(async entry => [entry.name, entry.isDirectory() ? await snapshot(join(dir, entry.name)) : await readFile(join(dir, entry.name), 'utf8')]));
}

it('usage-brief --runs-dir selects only the requested stored snapshot and evaluates its measurement time without writes', async () => {
  const a = await root('default-pool'); const b = await root('selected-pool');
  vi.stubEnv('ASHLR_RUNS_DIR', a); vi.useFakeTimers(); vi.setSystemTime(now);
  const beforeA = await snapshot(a); const beforeB = await snapshot(b);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  expect(await cmdFleetUsageBrief(['--stored-only', '--runs-dir', b, '--json'])).toBe(0);
  const report = JSON.parse(String(log.mock.lastCall![0]));
  expect(report).toMatchObject({ source_mode: 'stored-only', readOnly: true, pools: [{ pool: 'selected-pool' }] });
  expect(JSON.stringify(report)).not.toContain('default-pool');
  expect(JSON.stringify(report)).not.toContain(b);
  expect(report.pools[0].observed_at).toBe(iso(now - 3600000));
  expect(await cmdFleetUsageBrief(['--stored-only', '--runs-dir', b, '--pool', 'selected-pool'])).toBe(0);
  expect(String(log.mock.lastCall![0])).toContain('selected-pool');
  expect(log.mock.calls.flat().join(' ')).not.toContain(b);
  expect(await cmdFleetUsageBrief(['--runs-dir', b, '--stored-only', '--pool', 'selected-pool', '--max-age-seconds', '60', '--json'])).toBe(1);
  expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ generated_at: iso(now), source_mode: 'stored-only', readOnly: true, freshness: { satisfied: false, pools: [{ pool: 'selected-pool', ageSeconds: 3600 }] } });
  expect(await snapshot(a)).toEqual(beforeA); expect(await snapshot(b)).toEqual(beforeB);
  expect(ledger).not.toHaveBeenCalled();
});

it('usage-brief --runs-dir does not fall back to the default for absent or malformed selected snapshots', async () => {
  const a = await root('default-pool'); const b = await root();
  vi.stubEnv('ASHLR_RUNS_DIR', a); vi.useFakeTimers(); vi.setSystemTime(now);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const beforeA = await snapshot(a); const beforeB = await snapshot(b);
  expect(await cmdFleetUsageBrief(['--stored-only', '--runs-dir', b, '--json'])).toBe(0);
  expect(JSON.parse(String(log.mock.lastCall![0])).source_state).toBe('missing');
  expect(await snapshot(b)).toEqual(beforeB);
  await mkdir(join(b, 'metrics')); await writeFile(usageHistoryPath(b), '{broken');
  const malformed = await snapshot(b);
  expect(await cmdFleetUsageBrief(['--stored-only', '--runs-dir', b, '--json'])).toBe(1);
  const output = String(log.mock.lastCall![0]);
  expect(JSON.parse(output).source_state).toBe('degraded');
  expect(output).not.toContain(b); expect(output).not.toContain('default-pool');
  expect(await snapshot(a)).toEqual(beforeA); expect(await snapshot(b)).toEqual(malformed);
  expect(ledger).not.toHaveBeenCalled();
});

it('usage-brief --runs-dir rejects invalid selectors before invoking any reader', async () => {
  const read = vi.fn(async (): Promise<UsageHistoryV1> => ({ schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: iso(now), source_state: 'missing', pools: [] }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const args of [
    ['--stored-only', '--runs-dir'], ['--stored-only', '--runs-dir', '--json'],
    ['--stored-only', '--runs-dir', 'relative'], ['--stored-only', '--runs-dir', '  '],
    ['--stored-only', '--runs-dir', '/bad\npath'], ['--stored-only', '--runs-dir', '/one', '--runs-dir', '/two'],
    ['--runs-dir', '/private'],
  ]) {
    expect(await cmdFleetUsageBrief([...args, '--json'], read)).toBe(2);
    expect(JSON.parse(String(log.mock.lastCall![0]))).toMatchObject({ schema: 'fleet.usage-brief.v1', error: expect.stringContaining('Usage:') });
  }
  expect(read).not.toHaveBeenCalled();
  await cmdFleetUsageBrief(['--stored-only', '--json'], read);
  expect(read).toHaveBeenLastCalledWith(undefined, true);
  await cmdFleetUsageBrief(['--json'], read);
  expect(read).toHaveBeenLastCalledWith(undefined);
  await cmdFleetUsageBrief(['--stored-only', '--runs-dir', '/fixture', '--json'], read);
  expect(read).toHaveBeenCalledWith(undefined, true, '/fixture');
});
