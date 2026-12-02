import { describe, expect, it } from 'vitest';
import { deriveBusWorkItemEvidence, sameBusReplyThread } from '../src/core/comms/work-item-bus-evidence.js';
import type { BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';

const now = Date.parse('2026-11-25T12:00:00Z');
const canonical = 'slack:T123:C123:00123.4500';
const slack = (channel_ref?: string) => ({ channel: 'slack' as const, channel_ref });

describe('bus result reply thread metadata', () => {
  it('compares workspace, channel and precise decimal timestamp across Slack spellings', () => {
    expect(sameBusReplyThread(slack(canonical), slack('T123/C123/123.45'))).toBe(true);
    expect(sameBusReplyThread(slack(canonical), slack('T999/C123/123.45'))).toBe(false);
    expect(sameBusReplyThread(slack(canonical), slack('T123/C999/123.45'))).toBe(false);
    expect(sameBusReplyThread(slack(canonical), slack('T123/C123/123.4501'))).toBe(false);
    expect(sameBusReplyThread(slack(canonical), slack('T123/C123:123/45'))).toBe(false);
    expect(sameBusReplyThread(slack('slack:T123:C123:12345678901234567890.1'),
      slack('T123/C123/12345678901234567891.1'))).toBe(false);
  });

  it('keeps same references and the legacy absent-reference path', () => {
    expect(sameBusReplyThread(slack(canonical), slack(canonical))).toBe(true);
    expect(sameBusReplyThread(slack(canonical), slack())).toBe(true);
    expect(sameBusReplyThread(slack(), slack(canonical))).toBe(true);
  });

  it('keeps legitimate same-thread results under the current evidence rules', () => {
    const request: BusInboxReceipt = { cursor: 1, receivedAt: now - 10,
      envelope: { id: 'request', from: 'owner', to: 'worker', priority: 'P1', ttl: 100_000,
        ...slack(canonical), body: {} } };
    const reply: BusInboxReceipt = { cursor: 2, receivedAt: now - 5,
      envelope: { id: 'reply', from: 'worker', to: 'owner', priority: 'P1', ttl: 100_000,
        ...slack('T123/C123/123.45'), body: { inReplyTo: 'request', verified: { tests: 'passed' } } } };
    const { evidence } = deriveBusWorkItemEvidence('request', [request, reply], [], now);
    expect(evidence.verified?.source).toBe('bus-reply:reply');
    expect(evidence.verified?.tests).toBe('passed');
  });
});
