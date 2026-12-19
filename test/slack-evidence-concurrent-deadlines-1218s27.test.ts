import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackEvidence, type CommsSlackEvidenceBundle } from '../src/core/comms/slack-evidence-mcp.js';
import { readFleetSlackEvidence } from '../src/mcp/fleet-slack-evidence.js';

const first = { thread: '1731000000.000100', channelId: 'C0FAKE0001', messageTs: '1731000010.000100', maxAgeSeconds: 60 };
const second = { thread: '1732000000.000200', channelId: 'C0FAKE0002', messageTs: '1732000010.000200', maxAgeSeconds: 30 };
const now = () => new Date('2024-11-07T18:00:00.000Z');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function answered(input: typeof first): CommsSlackEvidenceBundle {
  return {
    schema: 'phantom.fleet.slack-evidence.v1',
    scope: 'Local journal and send evidence only; does not prove current runtime reachability, durable task ownership, or execution.',
    thread: input.thread,
    collectionScope: { thread: input.thread, channelId: input.channelId },
    asOf: now().toISOString(),
    rows: [
      { at: '2024-11-07T17:59:50.000Z', channelId: input.channelId, threadTs: input.thread,
        messageTs: input.messageTs, ingress: 'posted', outcome: 'answered', replyTs: '1732000020.000200' },
      { at: '2024-11-07T17:58:00.000Z', channelId: input.channelId, threadTs: input.thread,
        messageTs: '1732000030.000200', ingress: 'posted', outcome: 'unanswered' },
    ],
    counts: { total: 2, answered: 1, uncertain: 0, busFailed: 0, unanswered: 1 },
    sources: { journal: 'ok', sends: 'ok' },
    freshness: { maxAgeSeconds: input.maxAgeSeconds, verdict: 'stale',
      basis: 'Persisted ingress observation times; asOf is collection time, not a live probe.' },
  };
}

describe('concurrent Slack evidence deadlines', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('isolates selections and timers and keeps a timeout unavailable after late success', async () => {
    const slow = deferred<CommsSlackEvidenceBundle>();
    const fast = deferred<CommsSlackEvidenceBundle>();
    const collectSlow = vi.fn(() => slow.promise);
    const collectFast = vi.fn(() => fast.promise);
    const timeout = readCommsSlackEvidence(first, { now, readBundle: collectSlow, deadlineMs: 10 });
    const success = readFleetSlackEvidence(second, { now, readBundle: collectFast, deadlineMs: 30 });

    await vi.advanceTimersByTimeAsync(10);
    const receipt = await timeout;
    expect(receipt).toMatchObject({
      thread: first.thread, collectionScope: { thread: first.thread, channelId: first.channelId },
      selection: { channelId: first.channelId, messageTs: first.messageTs }, rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
    });
    expect(receipt).not.toHaveProperty('freshness');
    expect(JSON.stringify(receipt)).not.toContain(second.thread);
    expect(JSON.stringify(receipt)).not.toContain(second.channelId);
    expect(JSON.stringify(receipt)).not.toContain(second.messageTs);
    const snapshot = JSON.stringify(receipt);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(19);
    expect(vi.getTimerCount()).toBe(1);
    fast.resolve(answered(second));
    const result = await success;
    expect(result).toMatchObject({
      thread: second.thread, collectionScope: { thread: second.thread, channelId: second.channelId },
      selection: { channelId: second.channelId, messageTs: second.messageTs },
      rows: [{ channelId: second.channelId, threadTs: second.thread, messageTs: second.messageTs, outcome: 'answered' }],
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      freshness: { maxAgeSeconds: 30, verdict: 'fresh' },
    });
    expect(result.rows).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    slow.resolve(answered(first));
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.stringify(receipt)).toBe(snapshot);
    expect(collectSlow).toHaveBeenCalledOnce();
    expect(collectSlow).toHaveBeenCalledWith(first.thread, { now, channelId: first.channelId, maxAgeSeconds: 60 });
    expect(collectFast).toHaveBeenCalledOnce();
    expect(collectFast).toHaveBeenCalledWith(second.thread, { now, channelId: second.channelId, maxAgeSeconds: 30 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
