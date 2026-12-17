import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { readUsageHistory, usageHistoryPath, USAGE_HISTORY_SCHEMA } from '../src/core/fleet/usage-history.js';

const ledger = vi.hoisted(() => vi.fn(async () => ({ lanes: [], sources: { status: 'healthy', usageHistory: 'healthy' } })));
vi.mock('../src/core/fleet/runs-resource-ledger.js', () => ({ readResourceLedger: ledger }));
const now = Date.parse('2026-12-16T12:00:00Z');
let dir = '';
afterEach(async () => { vi.restoreAllMocks(); ledger.mockClear(); if (dir) await rm(dir, { recursive: true, force: true }); });

describe('stored-only usage history', () => {
  it('projects stored points through the CLI without changing files or reading the ledger', async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-history-'));
    await mkdir(join(dir, 'metrics'));
    const rows = [7, 8].map((hour, i) => ({ pool: 'claude', used_pct: 20 + i, observed_at: `2026-12-16T0${hour}:00:00Z`, reset_at: '2026-12-19T12:00:00Z', source: 'fixture' }));
    const path = usageHistoryPath(dir);
    await writeFile(path, JSON.stringify({ schema: USAGE_HISTORY_SCHEMA, rows }));
    const before = await readFile(path);
    const inventory = await readdir(join(dir, 'metrics'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = (pool?: string, storedOnly?: boolean) => readUsageHistory({ runsDir: dir, now: () => now, pool, storedOnly });
    expect(await cmdFleetUsageHistory(['--stored-only', '--json'], read)).toBe(0);
    const report = JSON.parse(String(log.mock.lastCall?.[0]));
    expect(report).toMatchObject({ evidence: 'stored-only', readOnly: true, source_state: 'healthy', pools: [{ pool: 'claude', pace: 'unknown', runway: { verdict: 'unknown' } }] });
    expect(report.pools[0].points).toHaveLength(2);
    expect(await cmdFleetUsageHistory(['--stored-only', '--pool', 'absent', '--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.lastCall?.[0])).selection).toEqual({ pool: 'absent', matched: false });
    expect(await cmdFleetUsageHistory(['--stored-only'], read)).toBe(0);
    expect(String(log.mock.lastCall?.[0])).toContain('no fresh provider reading was taken');
    expect(await readFile(path)).toEqual(before);
    expect(await readdir(join(dir, 'metrics'))).toEqual(inventory);
    expect(ledger).not.toHaveBeenCalled();
    await readUsageHistory({ runsDir: dir, now: () => now });
    expect(ledger).toHaveBeenCalledWith(expect.objectContaining({ recordHistory: true }));
  });

  it('preserves missing and damaged evidence and refuses invalid flags before reading', async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-history-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn((pool?: string, storedOnly?: boolean) => readUsageHistory({ runsDir: dir, now: () => now, pool, storedOnly }));
    expect(await cmdFleetUsageHistory(['--stored-only', '--json'], read)).toBe(0);
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ source_state: 'missing', evidence: 'stored-only', readOnly: true });
    expect(await readdir(dir)).toEqual([]);
    await mkdir(join(dir, 'metrics'));
    const path = usageHistoryPath(dir);
    await writeFile(path, '{broken');
    expect(await cmdFleetUsageHistory(['--stored-only', '--json'], read)).toBe(1);
    expect(JSON.parse(String(log.mock.lastCall?.[0])).source_state).toBe('degraded');
    expect(await readFile(path, 'utf8')).toBe('{broken');
    read.mockClear();
    for (const args of [['--stored-only', '--stored-only', '--json'], ['--stored-only', '--pool', '--json'], ['--json', '--json']]) {
      expect(await cmdFleetUsageHistory(args, read)).toBe(2);
      expect(JSON.parse(String(log.mock.lastCall?.[0]))).toHaveProperty('error');
    }
    expect(read).not.toHaveBeenCalled();
    expect(ledger).not.toHaveBeenCalled();
  });
});
