import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetPools } from '../src/cli/fleet-pools.js';
import { POOL_SHARE_SCHEMA, poolShareSnapshot } from '../src/core/usage/runway.js';

afterEach(() => vi.restoreAllMocks());

describe('fleet pools reader failures', () => {
  it.each([new Error('fake /private/example/status.json stack detail'), 'fake non-Error detail'])(
    'returns a fixed receipt for a rejected reader in both modes (case %#)', async rejected => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const read = vi.fn(async () => { throw rejected; });
      const deps = { read, runsDir: '/fake/runs-directory' };

      const unavailable = 'Pool usage is unavailable — the dispatcher status ledger could not be read. Check the dispatcher with `phm daemon status` and the runs dir with `phm doctor`, then retry.';
      expect(await cmdFleetPools(['--json'], deps)).toBe(1);
      expect(log).toHaveBeenCalledOnce();
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
        schema: POOL_SHARE_SCHEMA, readOnly: true, error: unavailable,
      });
      expect(error).not.toHaveBeenCalled();
      log.mockClear();

      expect(await cmdFleetPools([], deps)).toBe(1);
      expect(log).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith(unavailable);
      const output = JSON.stringify([...log.mock.calls, ...error.mock.calls]);
      expect(output).not.toContain('fake');
      expect(output).not.toContain('stack');
    },
  );

  it('preserves the successful report, including unknown measurements', async () => {
    const shares = poolShareSnapshot([
      { pool: 'claude', usedPercent: 10, burnPerHour: 1, hoursToReset: 10 },
      { pool: 'unknown', usedPercent: null, burnPerHour: null, hoursToReset: null },
    ], '2026-12-16T00:00:00.000Z');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetPools(['--json'], { read: async () => ({ shares }) })).toBe(0);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(shares);
  });

  it('does not read on help or malformed arguments', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn(async () => { throw new Error('unexpected read'); });
    expect(await cmdFleetPools(['--help'], { read })).toBe(0);
    expect(await cmdFleetPools(['--bogus', '--json'], { read })).toBe(2);
    expect(read).not.toHaveBeenCalled();
  });
});
