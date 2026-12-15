import { afterEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ cycle: vi.fn(), stop: vi.fn(), load: vi.fn(() => ({})), devin: { used: 12, remaining: 88, state: 'live' } }));
vi.mock('../src/core/devin/weekly-capacity.js', () => ({ publishDevinWeeklyCapacity: async () => h.devin, devinWeeklyLine: () => 'devin weekly' }));
vi.mock('../src/core/config.js', () => ({ loadConfig: h.load }));
vi.mock('../src/core/daemon/capacity-publisher.js', () => ({
  createDaemonCapacityPublisher: () => ({ cycle: h.cycle, stop: h.stop }),
  defaultDaemonCapacityPublisherDeps: () => ({}),
}));
import { cmdCapacity } from '../src/cli/capacity.js';
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
describe('capacity publish', () => {
  it.each(['published', 'published-shared', 'dormant', 'fresh', 'failed', 'sample-timeout', 'unconfigured', 'lease-held-elsewhere'])('reports %s with an actionable exit code and stops', async state => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const status = { state, reason: 'safe metadata', lastPublishedAt: null };
    h.cycle.mockResolvedValue(status);
    expect(await cmdCapacity(['publish', '--json'])).toBe(['published', 'published-shared', 'dormant', 'fresh'].includes(state) ? 0 : 1);
    expect(JSON.parse(out.mock.calls[0]![0])).toEqual({ ...status, devin: h.devin });
    expect(h.stop).toHaveBeenCalledOnce();
  });
  it('rejects invalid arguments before collecting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdCapacity(['publish', '--force'])).toBe(2);
    expect(h.cycle).not.toHaveBeenCalled();
  });
  it.each([
    ['--help'],
    ['-h'],
    ['publish', '--help'],
    ['publish', '-h'],
    ['publish', '--json', '--help'],
    ['--json', '--help'],
    ['--help', '--json'],
    ['publish', '--help', '--json'],
  ])('prints usage for %j and never collects (row %#)', async (...args: string[]) => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdCapacity(args)).toBe(0);
    expect(out).toHaveBeenCalledTimes(1);
    expect(out.mock.calls[0]![0]).toContain('Usage: phm capacity publish');
    expect(h.cycle).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
  });
  it.each([
    ['publish', '--force', '--json'],
    ['publish', '--json', '--json'],
    ['status', '--json'],
    ['--json'],
  ])('answers bad usage %j with the standard error envelope on stdout (%#)', async (...args: string[]) => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdCapacity(args)).toBe(2);
    expect(out).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out.mock.calls[0]![0] as string)).toMatchObject({
      schemaVersion: 1, command: 'capacity', error: { code: 'usage' },
    });
    expect(err).not.toHaveBeenCalled();
    expect(h.cycle).not.toHaveBeenCalled();
  });
  it('keeps the plain-text usage line on stderr without --json', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdCapacity(['publish', '--force'])).toBe(2);
    expect(out).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join(' ')).toContain('Usage: phm capacity publish');
    expect(h.cycle).not.toHaveBeenCalled();
  });
  it('does not echo configuration exceptions', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    h.load.mockImplementationOnce(() => { throw new Error('secret-canary'); });
    expect(await cmdCapacity(['publish', '--json'])).toBe(2);
    expect(JSON.parse(out.mock.calls[0]![0] as string)).toMatchObject({
      schemaVersion: 1, command: 'capacity', error: { code: 'error' },
    });
    expect(out.mock.calls.flat().join()).not.toContain('secret-canary');
    expect(out.mock.calls.flat().join()).toContain('retry phm capacity publish');
  });
});
