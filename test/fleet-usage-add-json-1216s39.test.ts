import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetUsage } from '../src/cli/fleet-usage.js';

let home: string;
let oldHome: string | undefined;
let path: string;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  oldHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'usage-receipt-'));
  process.env.HOME = home;
  mkdirSync(join(home, '.ashlr'));
  path = join(home, '.ashlr', 'fleet.json');
  writeFileSync(path, JSON.stringify({ usage: { fake: { resetAt: '2100-01-01T00:00:00Z', readings: [] } } }));
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('fleet usage add JSON receipt', () => {
  it('records once and returns the normalized accepted reading', async () => {
    expect(await cmdFleetUsage(['--json', 'add', 'fake', '12', '--at', '2020-01-01T01:00:00+01:00'])).toBe(0);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({ schemaVersion: 1, command: 'usage', action: 'add', recorded: true, pct: 12, at: '2020-01-01T00:00:00.000Z' });
    expect(JSON.parse(readFileSync(path, 'utf8')).usage.fake.readings).toEqual([{ pct: 12, at: '2020-01-01T00:00:00.000Z' }]);
  });
  it('rejects invalid arguments and storage failures without changing bytes', async () => {
    const before = readFileSync(path, 'utf8');
    for (const args of [
      ['add', 'fake', '12', '--at', '2020-01-01T00:00:00Z', '--json', '--json'],
      ['add', 'fake', '12', '--at', '2020-01-01T00:00:00Z', '--json', '--extra'],
      ['add', 'missing', '12', '--at', '2020-01-01T00:00:00Z', '--json'],
      ['add', 'fake', '12', '--at', '--json'],
    ]) {
      log.mockClear();
      expect(await cmdFleetUsage(args)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ schemaVersion: 1, command: 'usage', error: expect.any(Object) });
      expect(String(log.mock.calls[0][0])).not.toContain('recorded');
      expect(readFileSync(path, 'utf8')).toBe(before);
    }
    expect(await cmdFleetUsage(['add', 'fake', '12', '--at', '2020-01-02T00:00:00Z'])).toBe(0);
    const saved = readFileSync(path, 'utf8');
    log.mockClear();
    expect(await cmdFleetUsage(['add', 'fake', '13', '--json', '--at', '2020-01-01T00:00:00Z'])).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ error: { code: 'error', message: 'Failed to record fleet usage' } });
    expect(readFileSync(path, 'utf8')).toBe(saved);
    log.mockClear();
    expect(await cmdFleetUsage(['--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0])).pools.fake.latest.pct).toBe(12);
  });
});
