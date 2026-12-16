import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { cmdFleetPools } from '../src/cli/fleet-pools.js';
import { POOL_SHARE_SCHEMA, poolShareSnapshot } from '../src/core/usage/runway.js';

afterEach(() => vi.restoreAllMocks());

describe('fleet pools strict probes', () => {
  it.each([['--help'], ['-h']])('accepts standalone help %j without reading', async (...args) => {
    const read = vi.fn();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetPools(args, { read })).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledOnce();
  });

  it.each([
    ['--help', '--json'], ['--json', '-h'], ['-h', '--json'], ['--json', '--help'],
    ['--json', '--json'], ['--runs-dir', '/first', '--runs-dir', '/second', '--json'],
    ['--runs-dir', '--json'], ['--json', '--runs-dir'],
    ['--json', '--runs-dir', 'private-relative-path'], ['--untrusted-option', '--json'],
  ])('rejects ambiguous options %# %j with one fixed receipt and no read', async (...args) => {
    const read = vi.fn();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetPools(args, { read })).toBe(2);
    expect(read).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledOnce();
    expect(JSON.parse(out.mock.calls[0]![0] as string)).toEqual({
      schema: POOL_SHARE_SCHEMA, readOnly: true, error: 'Invalid pool options.',
    });
    expect(err).toHaveBeenCalledOnce();
  });

  it.each([
    ['--json', '--runs-dir', '/fixture'], ['--runs-dir', '/fixture', '--json'],
  ])('reads valid options in either order %j', async (...args) => {
    const shares = poolShareSnapshot([]);
    const read = vi.fn().mockResolvedValue({ shares });
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetPools(args, { read })).toBe(0);
    expect(read).toHaveBeenCalledExactlyOnceWith(join('/fixture', 'queue', 'status.json'));
    expect(JSON.parse(out.mock.calls[0]![0] as string)).toEqual(shares);
  });
});
