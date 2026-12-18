import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackEvidence, SLACK_EVIDENCE_DEADLINE_MS, type CommsSlackEvidenceBundle } from '../src/core/comms/slack-evidence-mcp.js';

const thread = '1731000000.000100';
const channelId = 'C0FAKE0001';
const messageTs = '1731000010.000100';
const now = () => new Date('2024-11-07T18:00:00.000Z');
const input = { thread, channelId, messageTs, maxAgeSeconds: 60 };
const pending = () => new Promise<CommsSlackEvidenceBundle>(() => {});

function expectUnavailable(result: CommsSlackEvidenceBundle) {
  expect(result).toMatchObject({
    thread, collectionScope: { thread, channelId }, selection: { channelId, messageTs },
    rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
    sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
  });
  expect(JSON.stringify(result)).not.toContain('private exception detail');
  expect(result).not.toHaveProperty('freshness');
}

describe('Slack evidence asynchronous deadline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('bounds a never-settling collector and echoes the exact selection', async () => {
    const readBundle = vi.fn(pending);
    const result = readCommsSlackEvidence(input, { now, readBundle });
    await vi.advanceTimersByTimeAsync(SLACK_EVIDENCE_DEADLINE_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expectUnavailable(await result);
    expect(readBundle).toHaveBeenCalledOnce();
    expect(readBundle).toHaveBeenCalledWith(thread, { now, channelId, maxAgeSeconds: 60 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['throw', 'reject'] as const)('degrades an early %s without exposing details', async kind => {
    const readBundle = () => {
      if (kind === 'throw') throw new Error('private exception detail');
      return Promise.reject(new Error('private exception detail'));
    };
    expectUnavailable(await readCommsSlackEvidence(input, { now, readBundle, deadlineMs: 10 }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a successful bundle and clears its timer', async () => {
    const bundle = { thread, rows: [], marker: 'synthetic' } as unknown as CommsSlackEvidenceBundle;
    const result = await readCommsSlackEvidence({ thread }, { readBundle: () => bundle, deadlineMs: 10 });
    expect(result).toBe(bundle);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('observes a rejection after timing out', async () => {
    let reject!: (reason: Error) => void;
    const readBundle = () => new Promise<CommsSlackEvidenceBundle>((_, fail) => { reject = fail; });
    const result = readCommsSlackEvidence(input, { now, readBundle, deadlineMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    expectUnavailable(await result);
    reject(new Error('private exception detail'));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
