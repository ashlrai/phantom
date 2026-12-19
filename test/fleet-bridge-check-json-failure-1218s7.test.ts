import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetBridgeCheck } from '../src/cli/fleet-bridge-check.js';

afterEach(() => vi.restoreAllMocks());

it('returns a sanitized JSON blocker when the reader rejects', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const deps = { now: () => Number.NaN };
  expect(await cmdFleetBridgeCheck(['--json'], deps)).toBe(3);
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    verdict: 'BLOCKED', missing: ['bridge-check'], reason: 'reader-failed',
  });
  expect(error).not.toHaveBeenCalled();
  log.mockClear();
  expect(await cmdFleetBridgeCheck([], deps)).toBe(3);
  expect(log).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledExactlyOnceWith('Bridge: BLOCKED (missing: bridge-check)');
});

it('keeps argument errors and help independent of the reader', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const now = vi.fn(() => Number.NaN);
  expect(await cmdFleetBridgeCheck(['--json', '--bad'], { now })).toBe(2);
  expect(error).toHaveBeenCalledTimes(1);
  expect(await cmdFleetBridgeCheck(['--json', '--help'], { now })).toBe(0);
  expect(log).toHaveBeenCalledTimes(1);
  expect(now).not.toHaveBeenCalled();
});
