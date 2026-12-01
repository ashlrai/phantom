import { beforeEach, describe, expect, it, vi } from 'vitest';
const io = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), lock: vi.fn(), release: vi.fn() }));
vi.mock('node:fs', () => ({ readFileSync: io.read }));
vi.mock('../src/core/fleet/local-store-lock.js', () => ({ acquireLocalStoreLock: io.lock, releaseLocalStoreLock: io.release }));
vi.mock('../src/core/util/private-file-write.js', () => ({ writePrivateFileAtomically: io.write }));
import { addFleetUsage, fleetUsageReport, readFleetUsage, usagePacing } from '../src/core/fleet/usage-pacing.js';
import { cmdFleetUsage } from '../src/cli/fleet-usage.js';
const now = Date.parse('2026-10-26T13:15:00Z');
const pool = () => ({ resetAt: '2026-10-28T13:15:00Z', readings: [
  { pct: 49, at: '2026-10-26T01:30:00Z' }, { pct: 63, at: '2026-10-26T13:15:00Z' },
] });
beforeEach(() => {
  vi.restoreAllMocks();
  io.read.mockReset().mockImplementation(() => JSON.stringify({ retained: true, usage: { 'grok-ultra-weekly': pool() } }));
  io.write.mockReset(); io.lock.mockReset().mockReturnValue({}); io.release.mockReset();
});
describe('manual fleet pacing', () => {
  it('measures the acceptance fixture and publishes the same router/parity numbers', () => {
    const result = usagePacing(pool(), now);
    expect(result.pointsPerHour).toBeCloseTo(1.19149, 4);
    expect(result.pointsPerHour12h).toBe(result.pointsPerHour);
    expect(result.paceNeeded).toBeCloseTo(37 / 48);
    expect(result).toMatchObject({ throttle: true, preferMacPools: true, boxAgentTurnMultiplier: 0.5 });
    expect(Date.parse(result.projectedRunOutAt!)).toBeCloseTo(now + 37 / (14 / 11.75) * 3600000, 0);
    expect(fleetUsageReport(readFleetUsage(), now).pools['grok-ultra-weekly']).toEqual(result);
  });
  it('does not invent a 12h rate from old samples', () => {
    expect(usagePacing(pool(), now + 3600000).pointsPerHour12h).toBeNull();
  });
  it('handles flat use, missing samples, expired reset, future samples and a quota decrease', () => {
    const flat = pool(); flat.readings[1].pct = 49;
    expect(usagePacing(flat, now)).toMatchObject({ pointsPerHour: 0, throttle: false, projectedRunOutAt: null });
    expect(usagePacing({ ...pool(), readings: [] }, now).status).toBe('no-readings');
    expect(usagePacing(pool(), Date.parse(pool().resetAt))).toMatchObject({ status: 'reset-expired', throttle: false, paceNeeded: null });
    expect(usagePacing(pool(), now - 1).pointsPerHour).toBeNull();
    flat.readings[1].pct = 2;
    expect(usagePacing(flat, now).pointsPerHour).toBeNull();
  });
  it('throttles at the target even with one observation', () => {
    expect(usagePacing({ ...pool(), readings: [{ pct: 100, at: pool().readings[1].at }] }, now).throttle).toBe(true);
  });
  it('appends under a lock and preserves unrelated fleet fields', () => {
    addFleetUsage('grok-ultra-weekly', 64, '2026-10-26T14:15:00Z', '/tmp/fleet.json', now + 3600000);
    const saved = JSON.parse(io.write.mock.calls[0][2]);
    expect(saved.retained).toBe(true);
    expect(saved.usage['grok-ultra-weekly'].readings).toHaveLength(3);
    expect(io.release).toHaveBeenCalledOnce();
  });
  it.each([NaN, -1, 101])('rejects invalid percentage %s before accessing storage', pct => {
    expect(() => addFleetUsage('grok-ultra-weekly', pct, pool().readings[1].at, '/tmp/fleet.json', now)).toThrow();
    expect(io.write).not.toHaveBeenCalled();
  });
  it('refuses duplicate, future, unknown and ambiguous readings without writing', () => {
    expect(() => addFleetUsage('grok-ultra-weekly', 63, pool().readings[1].at, '/tmp/fleet.json', now)).toThrow('increasing');
    expect(() => addFleetUsage('grok-ultra-weekly', 63, '2026-10-26T13:16:00Z', '/tmp/fleet.json', now)).toThrow('future');
    expect(() => addFleetUsage('unknown', 63, pool().readings[1].at, '/tmp/fleet.json', now)).toThrow('Unknown');
    expect(() => addFleetUsage('grok-ultra-weekly', 63, '2026-10-26T13:16:00', '/tmp/fleet.json', now)).toThrow('timezone');
    expect(io.write).not.toHaveBeenCalled();
  });
  it('fails closed on corruption or lock contention', () => {
    io.read.mockReturnValue('{');
    expect(() => readFleetUsage()).toThrow();
    io.lock.mockReturnValue(null);
    expect(() => addFleetUsage('grok-ultra-weekly', 64, pool().readings[1].at, '/tmp/fleet.json', now)).toThrow('busy');
    expect(io.write).not.toHaveBeenCalled();
  });
  it('CLI emits one JSON contract and rejects invalid arguments', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetUsage(['--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls[0][0]).schemaVersion).toBe(1);
    expect(await cmdFleetUsage(['add', 'grok-ultra-weekly', 'bad', '--at', pool().readings[1].at])).toBe(2);
    expect(await cmdFleetUsage(['--typo'])).toBe(2);
  });
  it('reads an absent fleet.json as an empty pool map, not a crash', async () => {
    const enoent = () => { const e = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException; e.code = 'ENOENT'; throw e; };
    io.read.mockImplementation(enoent);
    expect(readFleetUsage()).toEqual({ usage: {} });
    expect(fleetUsageReport(readFleetUsage(), now).pools).toEqual({});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetUsage(['--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ schemaVersion: 1, pools: {} });
    log.mockClear();
    expect(await cmdFleetUsage([])).toBe(0);
    expect(log.mock.calls.flat().join(' ')).toContain('No usage pools configured');
    expect(log.mock.calls.flat().join(' ')).toContain('docs/FLEET-USAGE-PACING.md');
  });
  it('still fails closed on unreadable or malformed fleet.json', async () => {
    const eacces = () => { const e = new Error('EACCES: permission denied') as NodeJS.ErrnoException; e.code = 'EACCES'; throw e; };
    io.read.mockImplementation(eacces);
    expect(() => readFleetUsage()).toThrow('EACCES');
    io.read.mockReturnValue('{not json');
    expect(() => readFleetUsage()).toThrow('not valid JSON');
    // A parse failure names the path and the format doc, never file contents.
    expect(() => readFleetUsage()).not.toThrow('not json');
  });
  it('answers --json failures with the standard command envelope on stdout', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Operational failure: unreadable store.
    const eacces = () => { const e = new Error('EACCES: permission denied') as NodeJS.ErrnoException; e.code = 'EACCES'; throw e; };
    io.read.mockImplementation(eacces);
    expect(await cmdFleetUsage(['--json'])).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      schemaVersion: 1, command: 'usage', error: { code: 'error' },
    });
    expect(err).not.toHaveBeenCalled();
    log.mockClear();
    // Usage failure: bad arguments still exit 2 with code 'usage'.
    io.read.mockImplementation(() => JSON.stringify({ usage: { 'grok-ultra-weekly': pool() } }));
    expect(await cmdFleetUsage(['--json', '--typo'])).toBe(2);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      schemaVersion: 1, command: 'usage', error: { code: 'usage' },
    });
    // Text mode keeps the plain message on stderr.
    log.mockClear();
    err.mockClear();
    io.read.mockImplementation(eacces);
    expect(await cmdFleetUsage([])).toBe(2);
    expect(log).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join(' ')).toContain('EACCES');
    expect(err.mock.calls.flat().join(' ')).toContain('Fix:');
  });
  it('names the declaring file when add hits an unknown pool', () => {
    expect(() => addFleetUsage('unknown', 63, pool().readings[1].at, '/tmp/fleet.json', now))
      .toThrow("Unknown usage pool 'unknown'");
    expect(() => addFleetUsage('unknown', 63, pool().readings[1].at, '/tmp/fleet.json', now))
      .toThrow('docs/FLEET-USAGE-PACING.md');
    expect(io.write).not.toHaveBeenCalled();
  });
  it('human output names each pool evidence status, not just unknown numbers', async () => {
    // A far-future reset keeps `active` true so the status is deterministic.
    io.read.mockReturnValue(JSON.stringify({ usage: {
      'empty-pool': { resetAt: '2100-01-01T00:00:00Z', readings: [] },
      'steady-pool': { resetAt: '2100-01-01T00:00:00Z', readings: [
        { pct: 10, at: '2020-01-01T00:00:00Z' }, { pct: 20, at: '2020-01-02T00:00:00Z' }] },
    }}));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetUsage([])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines.find(line => line.startsWith('empty-pool:'))).toContain('status no-readings');
    expect(lines.find(line => line.startsWith('steady-pool:'))).toContain('status ready');
  });
});
