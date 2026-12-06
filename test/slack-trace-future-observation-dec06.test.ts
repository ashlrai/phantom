import { expect, it } from 'vitest';
import type { SlackObservation } from '../src/core/agents/slack-journal.js';
import type { SentReceipt } from '../src/core/agents/slack-reply-binding.js';
import { leaderReplySendKey } from '../src/core/agents/slack-reply-identity.js';
import { traceSlackRequests } from '../src/core/agents/slack-request-trace.js';

it('verifies a future Slack observation only once its receive time is reached', () => {
  const at = new Date('2026-11-06T01:46:45.000Z');
  const requestId = 'c'.repeat(64);
  const identity = {
    at: at.toISOString(),
    channelId: 'D0FAKEFUTURE',
    threadTs: '1793929600.000001',
    messageTs: '1793929601.000001',
  };
  const entry: SlackObservation = { ...identity, requestId, decision: 'ingested', bus: 'posted' };
  const receipt = {
    key: leaderReplySendKey(requestId),
    state: 'sent',
    channel: identity.channelId,
    thread: identity.threadTs,
    ts: '1793929604.000001',
  } satisfies SentReceipt;
  const row = { ...identity, ingress: 'posted' };

  const before = traceSlackRequests({ entries: [entry], receipts: [receipt], now: new Date(at.getTime() - 1) });
  expect(before.rows).toStrictEqual([{ ...row, outcome: 'uncertain', evidence: 'unverified' }]);
  expect(before.counts.uncertain).toBe(1);

  const current = traceSlackRequests({ entries: [entry], receipts: [receipt], now: at });
  expect(current.rows).toStrictEqual([{ ...row, outcome: 'answered', replyTs: receipt.ts }]);

  // One microsecond past the binder's five-second clock-skew allowance.
  const lateReceipt = { ...receipt, ts: '1793929610.000001' };
  const late = traceSlackRequests({ entries: [entry], receipts: [lateReceipt], now: at });
  expect(late.rows).toStrictEqual([{ ...row, outcome: 'unanswered' }]);
});
