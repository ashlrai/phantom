import { expect, it } from 'vitest';
import { readUnifiedInboxView, sourceProblems, type UnifiedInboxSources } from './unified-inbox-model.js';

const ok = { state: 'healthy', pending: 0 };
const entry = (over: Record<string, unknown> = {}) => ({
  id: 'bus:b1', source: 'bus', kind: 'bus-work', severity: 'info', blocking: false, title: 't', since: null, expiresAt: null, act: [], ...over,
});
const view = (items: unknown[]) => readUnifiedInboxView({
  schema: 'comms.unified-inbox.v1', total: items.length, omitted: 0,
  sources: { 'needs-you': ok, imessage: ok, 'owner-thread': ok, drafts: ok, bus: ok, mailbox: ok, conversations: ok, seats: ok, gmail: ok, linkedin: ok, requests: ok, 'email-outbox': ok }, items,
});
const detailOf = (raw: unknown) => {
  const v = view([entry({ detail: raw })]);
  return v && !v.unavailable ? v.items[0]?.detail : undefined;
};

it('keeps a string detail and omits anything else', () => {
  expect(detailOf('teammate-a · waiting 12m')).toBe('teammate-a · waiting 12m');
  expect(detailOf(42)).toBeUndefined();
  expect(detailOf(undefined)).toBeUndefined();
  expect(detailOf({ a: 1 })).toBeUndefined();
});

it('caps detail at 300 characters', () => {
  expect(detailOf('x'.repeat(500))).toBe('x'.repeat(300));
});

it('sourceProblems gives no entry for healthy sources', () => {
<<<<<<< eib
  const sources: UnifiedInboxSources = { 'needs-you': ok, 'needs-you-delivery': ok, imessage: ok, 'teammate-tasks': ok, 'imessage-patches': ok, 'owner-thread': ok, 'owner-delivery': ok, 'owner-mirror': ok, 'owner-pair': ok, 'owner-chat': ok, 'channel-mirror': ok, 'inbox-acks': ok, drafts: ok, 'comms-mail': ok, bus: ok, mailbox: ok, 'context-replies': ok, board: ok, 'work-board': ok, conversations: ok, wakes: ok, seats: ok, 'peer-dispatch': ok, 'peer-inbox': ok, 'session-handoff': ok, 'org-outbox': ok, subagents: ok, gmail: ok, linkedin: ok, requests: ok, 'email-inbox': ok, 'email-outbox': ok, 'team-approvals': ok, proposals: ok, slack: ok, 'slack-sends': ok, 'leader-delivery': ok, 'leader-network': ok, 'leader-replies': ok, coordination: ok, 'claim-drift': ok, 'claim-notices': ok, 'send-gate': ok, 'devin-consumption': ok, 'router-queue': ok, 'jobs-stuck': ok, 'channel-health': ok, 'queue-parked': ok, 'queue-defects': ok, 'stuck-fixes': ok, 'stranded-work': ok, 'stranded-branches': ok, 'dispatch-stuck': ok, 'apps-recovery': ok, forum: ok, trail: ok, 'job-control': ok, 'fleet-live': ok, 'fleet-held': ok, 'main-health': ok, 'node-pool': ok, pins: ok, holds: ok, orchestration: ok, orders: ok, 'cos-delivery': ok, 'autofix-incidents': ok, 'comms-agent': ok, 'bus-mirror': ok, 'work-claims': ok, 'owner-reply': ok} as UnifiedInboxSources;
=======
  const sources: UnifiedInboxSources = { 'needs-you': ok, 'needs-you-delivery': ok, imessage: ok, 'teammate-tasks': ok, 'imessage-patches': ok, 'owner-thread': ok, 'owner-delivery': ok, 'owner-mirror': ok, 'owner-pair': ok, 'owner-chat': ok, 'channel-mirror': ok, 'inbox-acks': ok, drafts: ok, 'comms-mail': ok, bus: ok, mailbox: ok, 'context-replies': ok, board: ok, 'work-board': ok, conversations: ok, wakes: ok, seats: ok, 'peer-dispatch': ok, 'peer-inbox': ok, 'session-handoff': ok, 'org-outbox': ok, subagents: ok, gmail: ok, linkedin: ok, requests: ok, 'email-inbox': ok, 'email-outbox': ok, 'team-approvals': ok, proposals: ok, slack: ok, 'slack-sends': ok, 'leader-delivery': ok, 'leader-network': ok, 'leader-replies': ok, coordination: ok, 'claim-drift': ok, 'claim-notices': ok, 'send-gate': ok, 'devin-consumption': ok, 'router-queue': ok, 'jobs-stuck': ok, 'channel-health': ok, 'queue-parked': ok, 'queue-defects': ok, 'stuck-fixes': ok, 'stranded-work': ok, 'stranded-branches': ok, 'dispatch-stuck': ok, 'apps-recovery': ok, forum: ok, trail: ok, 'job-control': ok, 'fleet-live': ok, 'fleet-held': ok, 'main-health': ok, 'node-pool': ok, pins: ok, holds: ok, orchestration: ok } as UnifiedInboxSources;
>>>>>>> master
  expect(sourceProblems(sources)).toEqual([]);
});

it('sourceProblems explains each unhealthy state with its command', () => {
  const sources = {
    'needs-you': ok, 'needs-you-delivery': ok, imessage: { state: 'missing', pending: 0 }, 'teammate-tasks': ok, 'imessage-patches': ok, 'owner-thread': ok, 'owner-delivery': ok, 'owner-mirror': ok, 'owner-pair': ok, 'owner-chat': ok, 'channel-mirror': ok, 'inbox-acks': ok, drafts: { state: 'degraded', pending: 2 }, 'comms-mail': ok,
    bus: { state: 'unavailable', pending: 0 }, mailbox: ok, 'context-replies': ok, board: ok, 'work-board': ok, conversations: ok, wakes: ok, seats: ok, 'peer-dispatch': ok, 'peer-inbox': ok, 'session-handoff': ok, 'org-outbox': ok, subagents: ok, gmail: { state: 'missing', pending: 0 }, linkedin: ok, requests: ok, 'email-inbox': ok, 'email-outbox': ok,
<<<<<<< eib
    'team-approvals': ok, proposals: ok, slack: ok, 'slack-sends': ok, 'leader-delivery': ok, 'leader-network': ok, 'leader-replies': ok, coordination: ok, 'claim-drift': ok, 'claim-notices': ok, 'send-gate': ok, 'devin-consumption': ok, 'router-queue': ok, 'jobs-stuck': ok, 'channel-health': ok, 'queue-parked': ok, 'queue-defects': ok, 'stuck-fixes': ok, 'stranded-work': ok, 'stranded-branches': ok, 'dispatch-stuck': ok, 'apps-recovery': ok, forum: ok, trail: ok, 'job-control': ok, 'fleet-live': ok, 'fleet-held': ok, 'main-health': ok, 'node-pool': ok, pins: ok, holds: ok, 'owner-reply': ok, 'comms-agent': ok, orders: ok, 'autofix-incidents': ok, 'cos-delivery': ok, 'work-claims': ok, 'bus-mirror': ok, orchestration: ok,
=======
    'team-approvals': ok, proposals: ok, slack: ok, 'slack-sends': ok, 'leader-delivery': ok, 'leader-network': ok, 'leader-replies': ok, coordination: ok, 'claim-drift': ok, 'claim-notices': ok, 'send-gate': ok, 'devin-consumption': ok, 'router-queue': ok, 'jobs-stuck': ok, 'channel-health': ok, 'queue-parked': ok, 'queue-defects': ok, 'stuck-fixes': ok, 'stranded-work': ok, 'stranded-branches': ok, 'dispatch-stuck': ok, 'apps-recovery': ok, forum: ok, trail: ok, 'job-control': ok, 'fleet-live': ok, 'fleet-held': ok, 'main-health': ok, 'node-pool': ok, pins: ok, holds: ok, orchestration: ok,
>>>>>>> master
  } as UnifiedInboxSources;
  expect(sourceProblems(sources)).toEqual([
    { source: 'imessage', name: 'iMessage', meaning: 'not set up on this Mac', command: 'phm fleet teammate-texts' },
    { source: 'drafts', name: 'Drafts', meaning: 'read partly; some items may be missing', command: 'phm drafts list --status pending' },
    { source: 'bus', name: 'Bus', meaning: 'could not be read', command: 'phm fleet bus-claim' },
    { source: 'gmail', name: 'Gmail', meaning: 'not set up on this Mac', command: 'phm fleet gmail-archive-plan' },
  ]);
});
