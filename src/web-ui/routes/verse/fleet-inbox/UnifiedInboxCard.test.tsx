import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evictAll } from '../../../data/cache.js';
import { UnifiedInboxCard } from './UnifiedInboxCard.js';

const item = (over: Record<string, unknown> = {}) => ({
  id: 'drafts:d-test1', source: 'drafts', kind: 'draft-approval', severity: 'warn', blocking: true,
  title: 'Reply to +15550000000', since: new Date(Date.now() - 3_600_000).toISOString(), expiresAt: null,
  act: ['phm comms drafts show d-test1'], ...over,
});
const healthy = { state: 'healthy', pending: 0 };
const inbox = (over: Record<string, unknown> = {}) => Response.json({
  schema: 'comms.unified-inbox.v1', generatedAt: new Date().toISOString(), total: 1, omitted: 0,
<<<<<<< eib
  sources: { 'needs-you': healthy, 'needs-you-delivery': healthy, imessage: healthy, 'teammate-tasks': healthy, 'imessage-patches': healthy, 'owner-thread': healthy, 'owner-delivery': healthy, 'owner-mirror': healthy, 'owner-pair': healthy, 'owner-chat': healthy, 'channel-mirror': healthy, 'inbox-acks': healthy, drafts: { state: 'healthy', pending: 1 }, 'comms-mail': healthy, bus: healthy, mailbox: healthy, 'context-replies': healthy, board: healthy, 'work-board': healthy, conversations: healthy, wakes: healthy, seats: healthy, 'peer-dispatch': healthy, 'peer-inbox': healthy, 'session-handoff': healthy, 'org-outbox': healthy, subagents: healthy, gmail: healthy, linkedin: healthy, requests: healthy, 'email-inbox': healthy, 'email-outbox': healthy, 'team-approvals': healthy, proposals: healthy, slack: healthy, 'slack-sends': healthy, 'leader-delivery': healthy, 'leader-network': healthy, 'leader-replies': healthy, coordination: healthy, 'claim-drift': healthy, 'claim-notices': healthy, 'send-gate': healthy, 'devin-consumption': healthy, 'router-queue': healthy, 'jobs-stuck': healthy, 'channel-health': healthy, 'queue-parked': healthy, 'queue-defects': healthy, 'stuck-fixes': healthy, 'stranded-work': healthy, 'stranded-branches': healthy, 'dispatch-stuck': healthy, 'apps-recovery': healthy, forum: healthy, trail: healthy, 'job-control': healthy, 'fleet-live': healthy, 'fleet-held': healthy, 'main-health': healthy, 'node-pool': healthy, pins: healthy, holds: healthy, 'owner-reply': healthy, orchestration: healthy, orders: healthy, 'cos-delivery': healthy, 'autofix-incidents': healthy, 'comms-agent': healthy, 'bus-mirror': healthy, 'work-claims': healthy },
=======
  sources: { 'needs-you': healthy, 'needs-you-delivery': healthy, imessage: healthy, 'teammate-tasks': healthy, 'imessage-patches': healthy, 'owner-thread': healthy, 'owner-delivery': healthy, 'owner-mirror': healthy, 'owner-pair': healthy, 'owner-chat': healthy, 'channel-mirror': healthy, 'inbox-acks': healthy, drafts: { state: 'healthy', pending: 1 }, 'comms-mail': healthy, bus: healthy, mailbox: healthy, 'context-replies': healthy, board: healthy, 'work-board': healthy, conversations: healthy, wakes: healthy, seats: healthy, 'peer-dispatch': healthy, 'peer-inbox': healthy, 'session-handoff': healthy, 'org-outbox': healthy, subagents: healthy, gmail: healthy, linkedin: healthy, requests: healthy, 'email-inbox': healthy, 'email-outbox': healthy, 'team-approvals': healthy, proposals: healthy, slack: healthy, 'slack-sends': healthy, 'leader-delivery': healthy, 'leader-network': healthy, 'leader-replies': healthy, coordination: healthy, 'claim-drift': healthy, 'claim-notices': healthy, 'send-gate': healthy, 'devin-consumption': healthy, 'router-queue': healthy, 'jobs-stuck': healthy, 'channel-health': healthy, 'queue-parked': healthy, 'queue-defects': healthy, 'stuck-fixes': healthy, 'stranded-work': healthy, 'stranded-branches': healthy, 'dispatch-stuck': healthy, 'apps-recovery': healthy, forum: healthy, trail: healthy, 'job-control': healthy, 'fleet-live': healthy, 'fleet-held': healthy, 'main-health': healthy, 'node-pool': healthy, pins: healthy, holds: healthy, orchestration: healthy },
>>>>>>> master
  items: [item()], ...over,
});

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders titles, the blocking tag, the first act command and +N more', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => inbox({ total: 5, items: [item(), item({ id: 'bus:b-test2', source: 'bus', title: 'Second', blocking: false, act: [] })] })));
  render(<UnifiedInboxCard visible />);
  expect(await screen.findByText('Reply to +15550000000')).toBeInTheDocument();
  expect(screen.getByText('Second')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Waiting' })).toBeInTheDocument();
  expect(screen.getByText('blocking')).toBeInTheDocument();
  expect(screen.getByText('phm comms drafts show d-test1')).toBeInTheDocument();
  expect(screen.getByText('phm comms inbox')).toBeInTheDocument();
  expect(screen.getByText('+3 more')).toBeInTheDocument();
  expect(screen.getByText('Draft')).toBeInTheDocument();
});

it('shows the empty state when nothing waits and every source is healthy', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => inbox({ total: 0, items: [] })));
  render(<UnifiedInboxCard visible />);
  expect(await screen.findByText('Nothing waiting')).toBeInTheDocument();
});

it('shows one muted line when unavailable', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ schema: 'comms.unified-inbox.v1', unavailable: true, items: [] })));
  render(<UnifiedInboxCard visible />);
  expect(await screen.findByText('Unified inbox unavailable')).toBeInTheDocument();
});

it('renders nothing on a fetch error', async () => {
  const fetchMock = vi.fn(async () => new Response('nope', { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
  const { container } = render(<UnifiedInboxCard visible />);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  await new Promise(r => setTimeout(r, 20));
  expect(container).toBeEmptyDOMElement();
});

it('renders markup in a title as literal text', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => inbox({ items: [item({ title: '<b>x</b>' })] })));
  const { container } = render(<UnifiedInboxCard visible />);
  expect(await screen.findByText('<b>x</b>')).toBeInTheDocument();
  expect(container.querySelector('b')).toBeNull();
});
