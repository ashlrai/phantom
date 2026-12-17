import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetResources } from '../src/cli/fleet-resources.js';

afterEach(() => vi.restoreAllMocks());

describe('fleet resources public argv refusals', () => {
  const marker = 'FAKE_PRIVATE_MARKER_1216';
  const cases = [
    { args: [`--${marker}`], error: 'unknown option' },
    { args: [`${marker}\n\u0001extra`], error: 'unexpected positional argument' },
    { args: ['--', `${marker}\nextra`], error: 'unexpected positional argument' },
    { args: ['--runs-dir', `${marker}\nextra`], error: '--runs-dir requires an absolute path' },
    { args: ['--runs-dir'], error: '--runs-dir requires a value' },
  ];

  it.each(cases)('does not expose rejected input: $error', async ({ args, error }) => {
    for (const json of [false, true]) {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const read = vi.fn(async () => '{}');
      const code = await cmdFleetResources(json ? ['--json', ...args] : args, { read });
      expect(code).toBe(2);
      expect(read).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(stderr.mock.calls[0]![0]).toContain('Usage: ashlr fleet resources');
      expect(stderr.mock.calls[0]![0]).toContain(error);
      expect(JSON.stringify([...log.mock.calls, ...stderr.mock.calls])).not.toContain(marker);
      if (json) {
        expect(log).toHaveBeenCalledTimes(1);
        expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({
          schema: 'fleet.resources.v1', readOnly: true, error,
        });
      } else {
        expect(log).not.toHaveBeenCalled();
      }
      vi.restoreAllMocks();
    }
  });

  it('reads a valid absolute runs directory and reports its in-memory data', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = vi.fn(async (path: string) => path.endsWith('slots.json')
      ? JSON.stringify({ lane: { target: 2 } })
      : JSON.stringify({ lane: { used_frac: 0.5 } }));
    const code = await cmdFleetResources(['--runs-dir', '/fake-runs', '--json'], {
      read, now: () => new Date('2026-12-16T00:00:00Z'),
    });
    expect(code).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
      schema: 'fleet.resources.v1', readOnly: true, slots: 'healthy', resources: 'healthy',
      unseenLanes: [], lanes: [{ lane: 'lane', target: 2, usedFrac: 0.5, status: 'ok' }],
    });
  });
});
