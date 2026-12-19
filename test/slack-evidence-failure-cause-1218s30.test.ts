import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackEvidence, type CommsSlackEvidenceBundle } from '../src/core/comms/slack-evidence-mcp.js';

const input = { thread: '1731000000.000100', channelId: 'C0FAKE0001', messageTs: '1731000010.000100', maxAgeSeconds: 60 };
const now = () => new Date('2024-11-07T18:00:00.000Z');
const success: CommsSlackEvidenceBundle = {
  schema: 'phantom.fleet.slack-evidence.v1', scope: 'fake', thread: input.thread,
  collectionScope: { thread: input.thread, channelId: input.channelId }, asOf: now().toISOString(),
  rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' },
};

function expectFailure(result: CommsSlackEvidenceBundle, reason: string) {
  expect(result).toMatchObject({
    schema: 'phantom.fleet.slack-evidence.v1', thread: input.thread,
    collectionScope: { thread: input.thread, channelId: input.channelId },
    selection: { channelId: input.channelId, messageTs: input.messageTs },
    asOf: now().toISOString(), rows: [],
    counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
    sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable', failureReason: reason,
  });
  expect(result).not.toHaveProperty('freshness');
  expect(JSON.stringify(result)).not.toMatch(/private|collector deadline|timeout error/);
}

describe('Slack evidence failure causes', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('identifies its own timeout and handles a late rejection', async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<CommsSlackEvidenceBundle>((_, fail) => { reject = fail; });
    const result = readCommsSlackEvidence(input, { now, deadlineMs: 10, readBundle: () => pending });
    await vi.advanceTimersByTimeAsync(10);
    expectFailure(await result, 'slack-evidence-timeout');
    reject(new Error('/private/late failure'));
    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['collector deadline', 'timeout', '/private/source error'])('classifies synchronous source throw %s', async message => {
    const result = await readCommsSlackEvidence(input, { now, readBundle: () => { throw new Error(message); } });
    expectFailure(result, 'slack-evidence-unavailable');
  });

  it('classifies an asynchronous rejection', async () => {
    const result = await readCommsSlackEvidence(input, { now, readBundle: async () => { throw new Error('/private/async'); } });
    expectFailure(result, 'slack-evidence-unavailable');
  });

  it('isolates overlapping success and failure', async () => {
    const failed = readCommsSlackEvidence(input, { now, readBundle: async () => { throw new Error('/private/failure'); } });
    const passed = readCommsSlackEvidence(input, { now, readBundle: async () => success });
    expectFailure(await failed, 'slack-evidence-unavailable');
    const result = await passed;
    expect(result).not.toHaveProperty('failureReason');
    expect(result.sources).toEqual(success.sources);
    expect(vi.getTimerCount()).toBe(0);
  });
});
