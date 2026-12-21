import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLaunchStall } from '../src/cli/fleet-launch-stall.js';

describe('launch-stall unavailable log receipt', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stall-receipt-'));
    path = join(dir, 'dispatchd.log');
    vi.stubEnv('ASHLR_RUNS_DIR', dir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  it.each(['missing', 'directory'])('reports %s log as unavailable and recovers', async kind => {
    if (kind === 'directory') mkdirSync(path);
    expect(await cmdFleetLaunchStall(['--json'])).toBe(2);
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toEqual({
      readOnly: true, status: 'unavailable', reason: 'dispatchd-log-unreadable',
    });
    rmSync(path, { recursive: true, force: true });
    vi.mocked(console.log).mockClear();
    writeFileSync(path, '2026-11-03 11:00:00 tick run={"fake": 1} q=2 launched=0 reap=1\n');
    expect(await cmdFleetLaunchStall(['--json'])).toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({ minutes: 0, lastQ: 2, lastReap: 1, min: 30, stalled: false });
    vi.mocked(console.log).mockClear();
    writeFileSync(path, '2026-11-03 11:00:00 tick run={"fake": 1} q=2 launched=0 reap=1\n2026-11-03 11:31:00 tick run={"fake": 1} q=3 launched=0 reap=0\n');
    expect(await cmdFleetLaunchStall(['--json'])).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({ minutes: 31, lastQ: 3, lastReap: 0, min: 30, stalled: true });
  });
  it('preserves text failures and argument handling', async () => {
    expect(await cmdFleetLaunchStall([])).toBe(2);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith('Unable to read dispatchd.log.');
    vi.mocked(console.error).mockClear();
    expect(await cmdFleetLaunchStall(['--json', '--min', 'bad'])).toBe(2);
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Usage: phm fleet launch-stall'));
    expect(await cmdFleetLaunchStall(['--help'])).toBe(0);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Usage: phm fleet launch-stall'));
  });
});
