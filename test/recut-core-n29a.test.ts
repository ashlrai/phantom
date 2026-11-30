import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { recordSlackObservation, type SlackObservation } from '../src/core/agents/slack-journal.js';
import { readSlackRequestTrace } from '../src/core/agents/slack-request-trace.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

it('keeps a future-dated duplicate unverified when the original request has a stored reply', () => {
  const root = mkdtempSync(join(tmpdir(), 'recut-core-n29a-'));
  try {
    const runsDir = join(root, 'runs');
    const stateRoot = join(root, 'state');
    const now = new Date('2023-11-14T22:14:00.000Z');
    const requestId = fakeRequestId('recut-core-n29a');
    const channelId = 'C0FAKEN29A';
    const threadTs = '1700000000.000001';
    const replyTs = '1700000010.000100';
    const original: SlackObservation = {
      at: '2023-11-14T22:13:20.000Z',
      decision: 'ingested',
      bus: 'posted',
      channelId,
      messageTs: threadTs,
      threadTs,
      requestId,
    };
    const duplicate: SlackObservation = { ...original, at: '2023-11-14T22:15:00.000Z', bus: 'duplicate' };
    expect(recordSlackObservation(original, { runsDir })).toBe('recorded');
    expect(recordSlackObservation(duplicate, { runsDir })).toBe('recorded');
    mkdirSync(stateRoot, { mode: 0o700 });
    writeFileSync(join(stateRoot, 'messages.json'), JSON.stringify({
      version: 1,
      messages: { [replyKey(requestId)]: storeRow({ channel: channelId, thread: threadTs, state: 'sent', ts: replyTs }) },
    }), { mode: 0o600 });

    const trace = readSlackRequestTrace({ runsDir, stateRoot, now: () => now });

    expect(trace.sources).toEqual({ journal: 'ok', sends: 'ok' });
    expect(trace.counts).toEqual({ total: 2, answered: 1, uncertain: 1, busFailed: 0, unanswered: 0 });
    expect(trace.rows).toMatchObject([
      { at: original.at, ingress: 'posted', outcome: 'answered', replyTs },
      { at: duplicate.at, ingress: 'duplicate', outcome: 'uncertain', evidence: 'unverified' },
    ]);
    expect(trace.rows[1]).not.toHaveProperty('replyTs');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
