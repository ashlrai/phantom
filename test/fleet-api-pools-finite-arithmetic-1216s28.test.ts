import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiPools, cmdFleetApiPools } from '../src/cli/fleet-api-pools.js';

afterEach(() => vi.restoreAllMocks());

describe('API pool finite pacing arithmetic', () => {
  const cases = [
    { name: 'total overflow', needs: [Number.MAX_VALUE, Number.MAX_VALUE], cost: 1, jobs: 1, ceiling: 10, total: null, target: null },
    { name: 'product overflow', needs: [1], cost: Number.MAX_VALUE, jobs: 2, ceiling: 10, total: 1, target: null },
    { name: 'product underflow', needs: [1], cost: Number.MIN_VALUE, jobs: Number.MIN_VALUE, ceiling: 10, total: 1, target: null },
    { name: 'quotient overflow', needs: [Number.MAX_VALUE], cost: Number.MIN_VALUE, jobs: 1, ceiling: 10, total: Number.MAX_VALUE, target: null },
    { name: 'quotient underflow', needs: [Number.MIN_VALUE], cost: Number.MAX_VALUE, jobs: 1, ceiling: 10, total: Number.MIN_VALUE, target: null },
    { name: 'finite ceiling', needs: [30, 10], cost: 2, jobs: 2, ceiling: 3, total: 40, target: 3 },
    { name: 'measured zero', needs: [0], cost: Number.MAX_VALUE, jobs: 2, ceiling: 10, total: 0, target: 0 },
    { name: 'unknown need', needs: [null], cost: 1, jobs: 1, ceiling: 10, total: null, target: null },
    { name: 'unknown cost', needs: [1], cost: null, jobs: 1, ceiling: 10, total: 1, target: null },
  ];

  it.each(cases)('$name agrees with JSON command output', async ({ needs, cost, jobs, ceiling, total, target }) => {
    const status = { budget: { 'claude-api': {
      pools: needs.map(need_usd_per_hour => ({ open: true, need_usd_per_hour })),
      estimated_cost_per_job: cost, jobs_per_slot_hour: jobs, ceiling,
    } } };
    const report = apiPools(status);
    expect(report.need_usd_per_hour).toBe(total);
    expect(report.slot_target).toBe(target);
    expect(report.estimated_cost_per_job).toBe(cost);
    expect(report.jobs_per_slot_hour).toBe(jobs);
    expect(report.pools.map(pool => pool.need_usd_per_hour)).toEqual(needs);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetApiPools(['--json'], async () => JSON.stringify(status))).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual(report);
  });
});
