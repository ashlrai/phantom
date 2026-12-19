import { afterEach, expect, it, vi } from 'vitest';
import { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';
import { handleCommsSlackEvidenceTool, type CommsSlackEvidenceBundle } from '../src/core/comms/slack-evidence-mcp.js';
import { readFleetSlackEvidence } from '../src/mcp/fleet-slack-evidence.js';

vi.mock('../src/core/agents/slack-evidence-bundle.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/agents/slack-evidence-bundle.js')>();
  return { ...actual, readSlackEvidenceBundle: vi.fn() };
});

const input = { thread: '1731000000.000100', channelId: 'C0FAKE0001', messageTs: '1731000010.000100', maxAgeSeconds: 60 };
const sibling = '1731000020.000100';
const success: CommsSlackEvidenceBundle = {
  schema: 'phantom.fleet.slack-evidence.v1', scope: 'synthetic', thread: input.thread,
  collectionScope: { thread: input.thread, channelId: input.channelId }, asOf: '2026-01-02T03:00:00.000Z',
  rows: [
    { at: '2026-01-02T02:00:00.000Z', channelId: input.channelId, threadTs: input.thread, messageTs: input.messageTs, ingress: 'posted', outcome: 'answered', replyTs: '1731000050.000100' },
    { at: '2026-01-02T02:59:30.000Z', channelId: input.channelId, threadTs: input.thread, messageTs: sibling, ingress: 'posted', outcome: 'unanswered' },
  ],
  counts: { total: 2, answered: 1, uncertain: 0, busFailed: 0, unanswered: 1 },
  sources: { journal: 'ok', sends: 'ok' },
  freshness: { maxAgeSeconds: 60, verdict: 'fresh', basis: 'synthetic' },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('refuses caller roots, sanitizes default collector failures on both surfaces, and recovers', async () => {
  const collector = vi.mocked(readSlackEvidenceBundle);
  const detail = 'synthetic collector failure';
  const path = '/synthetic-private/evidence.json';
  collector.mockImplementation(() => { throw new Error(`${detail} ${path}`); });

  expect(await handleCommsSlackEvidenceTool({ ...input, runsDir: '/synthetic-root' })).toEqual({ error: 'invalid' });
  expect(collector).not.toHaveBeenCalled();

  for (const read of [() => handleCommsSlackEvidenceTool(input), () => readFleetSlackEvidence(input)]) {
    const result = await read() as CommsSlackEvidenceBundle;
    expect(result).toMatchObject({
      schema: 'phantom.fleet.slack-evidence.v1', thread: input.thread,
      collectionScope: { thread: input.thread, channelId: input.channelId },
      selection: { channelId: input.channelId, messageTs: input.messageTs },
      rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
      failureReason: 'slack-evidence-unavailable',
    });
    expect(Number.isFinite(Date.parse(result.asOf))).toBe(true);
    expect(result).not.toHaveProperty('freshness');
    expect(JSON.stringify(result)).not.toContain(detail);
    expect(JSON.stringify(result)).not.toContain(path);
  }
  expect(collector.mock.calls).toEqual([
    [input.thread, { channelId: input.channelId, maxAgeSeconds: input.maxAgeSeconds }],
    [input.thread, { channelId: input.channelId, maxAgeSeconds: input.maxAgeSeconds }],
  ]);

  collector.mockReturnValue(success);
  const recovered = await handleCommsSlackEvidenceTool(input) as CommsSlackEvidenceBundle;
  expect(recovered).toMatchObject({
    thread: input.thread, collectionScope: success.collectionScope,
    selection: { channelId: input.channelId, messageTs: input.messageTs },
    rows: [success.rows[0]], counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
    sources: { journal: 'ok', sends: 'ok' }, freshness: { maxAgeSeconds: 60, verdict: 'stale' },
  });
  expect(recovered).not.toHaveProperty('failureReason');
  expect(recovered).not.toHaveProperty('sourceState');
  expect(collector).toHaveBeenCalledTimes(3);
  expect(collector).toHaveBeenLastCalledWith(input.thread, { channelId: input.channelId, maxAgeSeconds: input.maxAgeSeconds });
});
