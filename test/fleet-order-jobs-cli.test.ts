import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetOrderJobs } from '../src/cli/fleet-order-jobs.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { OrderTraceV1 } from '../src/core/fleet/order-trace.js';
import type { LiveWorkersSnapshot } from '../src/core/fleet/runs-live-workers.js';

const PR_URL = 'https://github.com/ashlrai/phantom/pull/123';
const KEY = '11-12 22:29';
const trace = (sources: Partial<OrderTraceV1['sources']> = {}): OrderTraceV1 => ({
  v: 1, generatedAt: '2026-11-13T12:00:00.000Z',
  sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy', ...sources },
  orders: [
    { at: '2026-11-12 22:29', source: 'Phantom desktop', key: KEY, jobs: [
      { id: 'RQ-PHX-FAKE1', lane: 'devin', state: 'merged', url: PR_URL },
      { id: 'RQ-PHX-FAKE2', lane: null, state: 'queued', url: null },
      { id: 'RQ-PHX-FAKE3', lane: 'codex', state: 'published', url: 'https://example.com/pull/9' }] },
    { at: '2026-11-01 00:08', source: 'Phantom desktop', key: '11-01 00:08', jobs: [] },
  ],
});
const now = () => Date.parse('2026-11-13T12:00:00Z');
const snapshot = (jobs: string[], sourceState: 'healthy' | 'unavailable' = 'healthy'): LiveWorkersSnapshot => ({
  v: 1, generatedAt: '2026-11-13T12:00:00.000Z', sourceState, leaders: [], orchestratorAgents: 0,
  workers: jobs.map((job, i) => ({ pid: 100 + i, job, repo: 'phantom', lane: 'codex', tier: 'T1', ageSeconds: 5 })),
});
const run = (args: string[], over: { t?: OrderTraceV1; live?: () => Promise<LiveWorkersSnapshot> } = {}) =>
  cmdFleetOrderJobs(args, { read: async () => over.t ?? trace(), now, live: over.live ?? (async () => snapshot([])) });
const out = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

afterEach(() => vi.restoreAllMocks());

describe('fleet order-jobs', () => {
  it('is registered for dispatch', () => {
    expect(FLEET_SUBCOMMAND_LOADERS['order-jobs']).toBeDefined();
  });

  it('lists each job with lane, state, live status and only github pull URLs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run([KEY, '--json'], { live: async () => snapshot(['RQ-PHX-FAKE2']) })).toBe(0);
    const body = JSON.parse(out(log));
    expect(body).toMatchObject({ v: 1, key: KEY, live: 'healthy', sources: { inbox: 'healthy' } });
    expect(body.jobs).toEqual([
      { id: 'RQ-PHX-FAKE1', lane: 'devin', state: 'merged', live: false, pr: PR_URL },
      { id: 'RQ-PHX-FAKE2', lane: null, state: 'queued', live: true, pr: null },
      { id: 'RQ-PHX-FAKE3', lane: 'codex', state: 'published', live: false, pr: null },
    ]);
    expect(out(log)).not.toContain('"pid"');
  });

  it('prints one summary line then one line per job in human mode', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run([KEY])).toBe(0);
    const lines = log.mock.calls.map(c => String(c[0]));
    expect(lines[0]).toMatch(/^11-12 22:29 2026-11-12 22:29 Phantom desktop \S+ as-of=\S+ source=\S+ missing=/);
    expect(lines.slice(1)).toEqual([
      `job RQ-PHX-FAKE1 lane=devin state=merged live=false pr=${PR_URL}`,
      'job RQ-PHX-FAKE2 lane=- state=queued live=false pr=-',
      'job RQ-PHX-FAKE3 lane=codex state=published live=false pr=-',
    ]);
  });

  it('reports live as null (not false) and warns when the process table is unavailable or throws', async () => {
    for (const live of [async () => snapshot([], 'unavailable'), async () => { throw new Error('ps failed'); }]) {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await run([KEY], { live })).toBe(0);
      expect(out(log)).toContain('warning: live workers unavailable');
      expect(out(log)).toContain('live=null');
      log.mockRestore();
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await run([KEY, '--json'], { live: async () => snapshot([], 'unavailable') });
    const body = JSON.parse(out(log));
    expect(body.live).toBe('unavailable');
    expect(body.jobs.every((j: { live: unknown }) => j.live === null)).toBe(true);
  });

  it('warns about degraded trace sources in human output', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run([KEY], { t: trace({ queue: 'missing' }) })).toBe(0);
    expect(out(log)).toContain('warning: order sources not healthy: queue=missing');
  });

  it('exits 0 with an empty job list for an order that has no jobs', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['11-01 00:08', '--json'])).toBe(0);
    expect(JSON.parse(out(log)).jobs).toEqual([]);
  });

  it('exits 1 for an unknown order key and for an unreadable trace', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run(['01-01 00:00'])).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toBe('no order with key 01-01 00:00');
    err.mockClear();
    expect(await cmdFleetOrderJobs([KEY], { read: async () => { throw new Error('boom /Users/x'); } })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toBe('fleet order-jobs: unable to read the order trace');
  });

  it.each([
    [[]], [['11-12']], [['11-12 25:00']], [['11-12 22:60']], [['2026-11-12 22:29']], [[KEY, 'extra']], [[KEY, '--bogus']],
  ])('rejects bad usage %j with exit 2 before reading the trace', async (args) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn(async () => trace());
    expect(await cmdFleetOrderJobs(args, { read })).toBe(2);
    expect(read).not.toHaveBeenCalled();
    expect(String(err.mock.calls[0]?.[0])).toContain('Usage: ashlr fleet order-jobs');
  });

  it('prints usage for --help and exits 0', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['--help'])).toBe(0);
    expect(out(log)).toContain('Usage: ashlr fleet order-jobs');
  });
});
