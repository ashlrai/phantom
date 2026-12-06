import { describe, expect, it } from 'vitest';
import { readFleetOrderState } from '../src/mcp/fleet-order-state.js';
import type { OrderTraceJob, OrderTraceV1 } from '../src/core/fleet/order-trace.js';
import type { LiveWorkersSnapshot } from '../src/core/fleet/runs-live-workers.js';

const NOW = new Date('2026-12-06T20:42:00.000Z');
const FIRST_PR = 'https://github.com/ashlrai/phantom/pull/4242';
const SECOND_PR = 'https://github.com/ashlrai/phantom/pull/4243';
const firstMerged: OrderTraceJob = { id: 'RQ-PHX-MERGED1', state: 'merged', lane: 'claude', url: FIRST_PR };

async function readOrder(jobs: OrderTraceJob[], workers: LiveWorkersSnapshot['workers'] = []) {
  const generatedAt = NOW.toISOString();
  const trace: OrderTraceV1 = {
    v: 1,
    generatedAt,
    sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy' },
    orders: [{ at: '2026-12-06 15:40 ET', source: 'mason', key: 'all-children-merged', jobs }],
  };
  const body = await readFleetOrderState({
    read: async () => trace,
    live: async () => ({
      v: 1, generatedAt, sourceState: 'healthy', workers, leaders: [], orchestratorAgents: 0,
    }),
    lanes: async () => ({ v: 1, generatedAt, sourceState: 'missing', lanes: [] }),
    now: () => NOW.getTime(),
  }) as { orders: Array<Record<string, unknown>> };
  return body.orders[0]!;
}

describe('readFleetOrderState — all children must be merged to verify', () => {
  it('verifies two merged siblings with valid pull URLs using the first sibling as evidence', async () => {
    const order = await readOrder([
      firstMerged,
      { id: 'RQ-PHX-MERGED2', state: 'merged', lane: 'devin', url: SECOND_PR },
    ]);
    expect(order).toMatchObject({
      state: 'VERIFIED',
      owner: { job: 'RQ-PHX-MERGED1', lane: 'claude' },
      pr: FIRST_PR,
    });
  });

  it('reports RUNNING and assigns ownership to the live launched sibling with no pr', async () => {
    const order = await readOrder([
      firstMerged,
      { id: 'RQ-PHX-LIVE2', state: 'launched', lane: 'devin', url: null },
    ], [
      { pid: 9000, job: 'RQ-PHX-LIVE2', repo: 'phantom', lane: 'devin', tier: 'work', ageSeconds: 30 },
    ]);
    expect(order).toMatchObject({
      state: 'RUNNING',
      owner: { job: 'RQ-PHX-LIVE2', lane: 'devin' },
      pr: null,
    });
  });

  it('withholds verification and pr while a sibling is queued', async () => {
    const order = await readOrder([
      firstMerged,
      { id: 'RQ-PHX-QUEUED2', state: 'queued', lane: 'devin', url: null },
    ]);
    expect(order.state).not.toBe('VERIFIED');
    expect(order.pr).toBeNull();
  });
});
