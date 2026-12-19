import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetApiPools } from '../src/cli/fleet-api-pools.js';

const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'api-pools-snapshot-')); dirs.push(dir);
  return dir;
}

async function fixture(value: unknown, path?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'api-pools-snapshot-')); dirs.push(dir);
  const finalPath = path ?? join(dir, 'status.json');
  await writeFile(finalPath, JSON.stringify(value));
  return vi.fn(async (_path: string) => readFile(finalPath, 'utf8'));
}

const status = { 
  budget: { 
    'claude-api': { 
      estimated_cost_per_job: 2, 
      ceiling: 8, 
      pools: [
        { open: true, remaining: 100, need_usd_per_hour: 17, hours_left: 5, projected_end_pct: 12, private: 'omit' },
        { status: 'open', remaining: 80, need_usd_per_hour: 8, hours_left: 10, projected_end_pct: 0 },
        { open: false, remaining: 200, need_usd_per_hour: 999 },
      ] 
    } 
  } 
};

it('handles exact absolute path selection for snapshots', async () => {
  const testPath = join(await tempDir(), 'test-snapshot.json');
  const testStatus = { budget: { 'claude-api': { estimated_cost_per_job: 1, ceiling: 4, pools: [ { open: true, remaining: 50, need_usd_per_hour: 20, hours_left: 2, projected_end_pct: 5 } ] } } };
  await writeFile(testPath, JSON.stringify(testStatus));
  
  const reader = vi.fn(async (path: string) => {
    if (path === testPath) {
      return readFile(testPath, 'utf8');
    }
    throw new Error('Wrong path - should not read default queue/status.json');
  });
  
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot', testPath, '--json'], reader)).toBe(0);
  expect(reader.mock.calls[0]![0]).toBe(testPath);
  const report = JSON.parse(output.mock.calls[0]![0]);
  expect(report).toMatchObject({ 
    readOnly: true, 
    need_usd_per_hour: 20, 
    jobs_per_slot_hour: 4,
    // $20/h at $1 x 4 jobs per slot-hour needs 5 slots, capped by the snapshot's ceiling of 4.
    slot_target: 4,
    source: 'snapshot'
  });
  expect(report.pools).toHaveLength(1);
});

it('preserves default path behavior when no snapshot option is provided', async () => {
  const reader = await fixture(status);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  
  vi.stubEnv('ASHLR_RUNS_DIR', undefined);
  expect(await cmdFleetApiPools(['--json'], reader)).toBe(0);
  expect(reader.mock.calls[0]![0]).toMatch(/\.ashlr-runs\/queue\/status\.json$/);
  const report = JSON.parse(output.mock.calls[0]![0]);
  expect(report).toMatchObject({ readOnly: true, need_usd_per_hour: 25, jobs_per_slot_hour: 4, slot_target: 4 });
  expect(report.pools).toHaveLength(2);
});

it('validates snapshot path is absolute and throws appropriate error for relative paths', async () => {
  const reader = vi.fn(async () => '{}');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot', 'relative-path.json'], reader)).toBe(2);
  expect(error.mock.calls[0]![0]).toContain('Snapshot path must be absolute');
});

it('validates snapshot path is provided and throws appropriate error for missing path', async () => {
  const reader = vi.fn(async () => '{}');
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot'], reader)).toBe(2);
  expect(error.mock.calls[0]![0]).toContain('Usage:');
});

it('fails with zero reads when snapshot path is invalid', async () => {
  const reader = vi.fn(async (_path: string): Promise<string> => {
    throw new Error('File not found');
  });

  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot', '/nonexistent.json'], reader)).toBe(1);
  expect(reader.mock.calls.length).toBe(1);
  expect(reader.mock.calls[0]![0]).toBe('/nonexistent.json');
});

it('handles invalid JSON in snapshot file properly', async () => {
  const testPath = join(await tempDir(), 'invalid.json');
  await writeFile(testPath, '{ invalid json }');
  
  const reader = vi.fn(async (path: string) => {
    if (path === testPath) {
      return readFile(testPath, 'utf8');
    }
    throw new Error('Should not read other paths');
  });

  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot', testPath], reader)).toBe(1);
  expect(reader.mock.calls.length).toBe(1);
  expect(reader.mock.calls[0]![0]).toBe(testPath);
});

it('preserves existing functionality with options and snapshot', async () => {
  const testPath = join(await tempDir(), 'test-snapshot.json');
  const testStatus = { budget: { 'claude-api': { estimated_cost_per_job: 5, ceiling: 6, pools: [ { open: true, remaining: 50, need_usd_per_hour: 20, hours_left: 2, projected_end_pct: 5 } ] } } };
  await writeFile(testPath, JSON.stringify(testStatus));
  
  const reader = vi.fn(async (path: string) => {
    if (path === testPath) {
      return readFile(testPath, 'utf8');
    }
    throw new Error('Wrong path');
  });
  
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--snapshot', testPath, '--cost-per-job', '1', '--ceiling', '3', '--json'], reader)).toBe(0);
  expect(reader.mock.calls[0]![0]).toBe(testPath);
  
  // The command should still process the cost-per-job option
  const report = JSON.parse(output.mock.calls[0]![0]);
  expect(report).toMatchObject({ 
    readOnly: true, 
    estimated_cost_per_job: 1,
    ceiling: 3,
    source: 'snapshot'
  });
});

it('ensures help command works with snapshot option', async () => {
  const reader = vi.fn(async () => '{}');
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  
  expect(await cmdFleetApiPools(['--help'], reader)).toBe(0);
  expect(output.mock.calls[0]![0]).toContain('--snapshot');
});
