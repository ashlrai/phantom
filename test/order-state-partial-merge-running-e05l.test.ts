import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetOrderState } from '../src/cli/fleet-order-state.js';
import type { OrderTraceJob, OrderTraceV1 } from '../src/core/fleet/order-trace.js';
import type { LiveWorkersSnapshot } from '../src/core/fleet/runs-live-workers.js';

const GENERATED = '2026-11-14T11:30:00.000Z';
const LIVE_AT = '2026-11-14T11:59:00.000Z';
const NOW = Date.parse('2026-11-14T12:00:00.000Z');
const PR_URL = 'https://github.com/example/project/pull/100';
const MERGED: OrderTraceJob = { id: 'RQ-MERGED', state: 'merged', lane: 'worker-a', url: PR_URL };
const LAUNCHED: OrderTraceJob = { id: 'RQ-LIVE', state: 'launched', lane: 'worker-b', url: null };
const PUBLISHED: OrderTraceJob = { id: 'RQ-PUBLISHED', state: 'published', lane: 'worker-c', url: null };

async function readOrderState(jobs: OrderTraceJob[], liveJobs: OrderTraceJob[]) {
  const trace: OrderTraceV1 = {
    v: 1, generatedAt: GENERATED,
    sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy' },
    orders: [{ at: '2026-11-14 06:00', source: 'Phantom desktop', key: 'test-order', jobs }],
  };
  const snapshot: LiveWorkersSnapshot = {
    v: 1, generatedAt: LIVE_AT, sourceState: 'healthy',
    workers: liveJobs.map((job, index) => ({
      pid: 9000 + index, job: job.id, repo: 'example', lane: job.lane!, tier: 'work', ageSeconds: 120,
    })),
    leaders: [], orchestratorAgents: 0,
  };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetOrderState(['--json'], {
    read: async () => trace,
    now: () => NOW,
    live: async () => snapshot,
    lanes: async () => ({ v: 1, generatedAt: LIVE_AT, sourceState: 'healthy', lanes: [] }),
  })).toBe(0);
  return (JSON.parse(log.mock.calls[0]![0] as string) as { orders: unknown[] }).orders[0];
}

afterEach(() => vi.restoreAllMocks());

describe('order-state with partial merges', () => {
  it('uses fresh worker evidence while two children remain unfinished', async () => {
    expect(await readOrderState([MERGED, LAUNCHED, PUBLISHED], [LAUNCHED])).toMatchObject({
      state: 'RUNNING', asOf: LIVE_AT, evidenceSource: `live-worker ${LAUNCHED.id}`, pr: PR_URL,
    });
  });

  it('uses trace evidence once every child has a merged pull request', async () => {
    expect(await readOrderState([
      MERGED,
      { ...LAUNCHED, state: 'merged', url: 'https://github.com/example/project/pull/101' },
      { ...PUBLISHED, state: 'merged', url: 'https://github.com/example/project/pull/102' },
    ], [])).toMatchObject({
      state: 'VERIFIED', asOf: GENERATED, evidenceSource: 'order-trace', pr: PR_URL,
    });
  });

  it('reports the unfinished claim when the healthy worker snapshot is empty', async () => {
    // The launched child has a durable claim, but only a fresh live worker can prove execution.
    expect(await readOrderState([MERGED, LAUNCHED], [])).toMatchObject({
      state: 'ASSIGNED', asOf: '2026-11-14T11:00:00.000Z', evidenceSource: `claim:${LAUNCHED.id}`, pr: PR_URL,
    });
  });
});
