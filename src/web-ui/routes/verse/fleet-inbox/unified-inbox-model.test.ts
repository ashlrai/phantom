import { expect, it } from 'vitest';
import { itemLine, readUnifiedInboxView, sourceSummary, type UnifiedInboxEntry } from './unified-inbox-model.js';

const NOW = Date.parse('2026-11-09T12:00:00Z');
const report = (state: string, pending: number) => ({ state, pending });
const raw = (over: Record<string, unknown> = {}) => ({
  schema: 'comms.unified-inbox.v1', generatedAt: '2026-11-09T12:00:00Z', total: 2, omitted: 0,
  sources: { 'needs-you': report('healthy', 1), imessage: report('healthy', 0), drafts: report('healthy', 1), bus: report('healthy', 0) },
  items: [{ id: 'drafts:d-test1', source: 'drafts', kind: 'draft-approval', severity: 'warn', blocking: true, title: 'Reply to +15550000000', since: '2026-11-09T11:00:00Z', expiresAt: null, act: ['phm comms drafts show d-test1', 7] }],
  ...over,
});
const entry = (over: Partial<UnifiedInboxEntry> = {}): UnifiedInboxEntry => ({
  id: 'bus:b-test1', source: 'bus', kind: 'bus-work', severity: 'info', blocking: false, title: 't', since: null, expiresAt: null, act: [], ...over,
});

it('narrows a valid response and keeps only string act entries', () => {
  const view = readUnifiedInboxView(raw());
  expect(view).toMatchObject({ total: 2, omitted: 0 });
  expect(view && !view.unavailable && view.items[0]).toMatchObject({ id: 'drafts:d-test1', blocking: true, act: ['phm comms drafts show d-test1'] });
});

it('reports unavailable', () => {
  expect(readUnifiedInboxView({ schema: 'comms.unified-inbox.v1', unavailable: true, items: [] })).toEqual({ unavailable: true });
});

it('returns null for malformed responses', () => {
  for (const bad of [null, 'x', [], {}, raw({ schema: 'other' }), raw({ total: '2' }), raw({ sources: null }), raw({ items: {} })]) {
    expect(readUnifiedInboxView(bad)).toBeNull();
  }
});

it('drops items without id or title and with unknown enum values', () => {
  const good = raw().items[0]!;
  const view = readUnifiedInboxView(raw({ items: [
    { ...good, id: undefined }, { ...good, title: 4 }, { ...good, source: 'fax' }, { ...good, kind: 'x' }, { ...good, severity: 'urgent' }, good,
  ] }));
  expect(view && !view.unavailable && view.items.map(i => i.id)).toEqual(['drafts:d-test1']);
});

it('summarises sources, marking non-healthy and showing missing as a dash', () => {
  const view = readUnifiedInboxView(raw({ sources: { 'needs-you': report('healthy', 3), imessage: report('healthy', 1), 'teammate-tasks': report('healthy', 2), drafts: report('missing', 0), bus: report('degraded', 2), requests: report('healthy', 1) } }));
<<<<<<< eib
  expect(view && !view.unavailable && sourceSummary(view.sources)).toBe('Needs you 3 · Needs-you delivery — · iMessage 1 · Teammate tasks 2 · Patch transfers — · Owner thread — · Owner delivery — · Owner reply — · Owner mirror — · Owner pair — · Owner chat — · Channel mirror — · Inbox acks — · Drafts — · Comms mail — · Comms agent — · Bus degraded 2 · Mailbox — · Context replies — · Board — · Work board — · Conversations — · Wakes — · Seats — · Peer dispatch — · Peer inbox — · Session handoff — · Org outbox — · Subagents — · Gmail — · LinkedIn — · Requests 1 · Email inbox — · Email outbox — · Team approvals — · Proposals — · Slack — · Slack sends — · Leader delivery — · Leader network — · Leader replies — · Coordination — · Claim drift — · Claim notices — · Send gate — · Devin consumption — · Router queue — · Jobs stuck — · Channel health — · Queue parked — · Queue defects — · Stuck fixes — · Stranded work — · Stranded branches — · Dispatch stuck — · Apps recovery — · Forum — · Trail — · Job control — · Orders — · Fleet live — · Fleet held — · Main health — · Autofix incidents — · CoS delivery — · Node pool — · Pins — · Holds — · Work claims — · Orchestration — · Dispatch mirror —');
  const healthy = readUnifiedInboxView(raw());
  expect(healthy && !healthy.unavailable && sourceSummary(healthy.sources)).toBe('Needs you 1 · Needs-you delivery — · iMessage 0 · Teammate tasks — · Patch transfers — · Owner thread — · Owner delivery — · Owner reply — · Owner mirror — · Owner pair — · Owner chat — · Channel mirror — · Inbox acks — · Drafts 1 · Comms mail — · Comms agent — · Bus 0 · Mailbox — · Context replies — · Board — · Work board — · Conversations — · Wakes — · Seats — · Peer dispatch — · Peer inbox — · Session handoff — · Org outbox — · Subagents — · Gmail — · LinkedIn — · Requests — · Email inbox — · Email outbox — · Team approvals — · Proposals — · Slack — · Slack sends — · Leader delivery — · Leader network — · Leader replies — · Coordination — · Claim drift — · Claim notices — · Send gate — · Devin consumption — · Router queue — · Jobs stuck — · Channel health — · Queue parked — · Queue defects — · Stuck fixes — · Stranded work — · Stranded branches — · Dispatch stuck — · Apps recovery — · Forum — · Trail — · Job control — · Orders — · Fleet live — · Fleet held — · Main health — · Autofix incidents — · CoS delivery — · Node pool — · Pins — · Holds — · Work claims — · Orchestration — · Dispatch mirror —');
=======
  expect(view && !view.unavailable && sourceSummary(view.sources)).toBe('Needs you 3 · Needs-you delivery — · iMessage 1 · Teammate tasks 2 · Patch transfers — · Owner thread — · Owner delivery — · Owner mirror — · Owner pair — · Owner chat — · Channel mirror — · Inbox acks — · Drafts — · Comms mail — · Bus degraded 2 · Mailbox — · Context replies — · Board — · Work board — · Conversations — · Wakes — · Seats — · Peer dispatch — · Peer inbox — · Session handoff — · Org outbox — · Subagents — · Gmail — · LinkedIn — · Requests 1 · Email inbox — · Email outbox — · Team approvals — · Proposals — · Slack — · Slack sends — · Leader delivery — · Leader network — · Leader replies — · Coordination — · Claim drift — · Claim notices — · Send gate — · Devin consumption — · Router queue — · Jobs stuck — · Channel health — · Queue parked — · Queue defects — · Stuck fixes — · Stranded work — · Stranded branches — · Dispatch stuck — · Apps recovery — · Forum — · Trail — · Job control — · Fleet live — · Fleet held — · Main health — · Node pool — · Pins — · Holds — · Orchestration —');
  const healthy = readUnifiedInboxView(raw());
  expect(healthy && !healthy.unavailable && sourceSummary(healthy.sources)).toBe('Needs you 1 · Needs-you delivery — · iMessage 0 · Teammate tasks — · Patch transfers — · Owner thread — · Owner delivery — · Owner mirror — · Owner pair — · Owner chat — · Channel mirror — · Inbox acks — · Drafts 1 · Comms mail — · Bus 0 · Mailbox — · Context replies — · Board — · Work board — · Conversations — · Wakes — · Seats — · Peer dispatch — · Peer inbox — · Session handoff — · Org outbox — · Subagents — · Gmail — · LinkedIn — · Requests — · Email inbox — · Email outbox — · Team approvals — · Proposals — · Slack — · Slack sends — · Leader delivery — · Leader network — · Leader replies — · Coordination — · Claim drift — · Claim notices — · Send gate — · Devin consumption — · Router queue — · Jobs stuck — · Channel health — · Queue parked — · Queue defects — · Stuck fixes — · Stranded work — · Stranded branches — · Dispatch stuck — · Apps recovery — · Forum — · Trail — · Job control — · Fleet live — · Fleet held — · Main health — · Node pool — · Pins — · Holds — · Orchestration —');
>>>>>>> master
});

it('reads comms-request items and labels them', () => {
  const view = readUnifiedInboxView(raw({
    sources: { requests: report('healthy', 1) },
    items: [{ id: 'requests:req-1', source: 'requests', kind: 'comms-request', severity: 'warn', blocking: true, title: 'Merge X?', since: '2026-11-09T11:00:00Z', expiresAt: null, act: ['phm comms status'] }],
  }));
  expect(view && !view.unavailable && view.items[0]).toMatchObject({ source: 'requests', kind: 'comms-request', blocking: true });
  expect(view && !view.unavailable && itemLine(view.items[0]!, NOW)).toMatchObject({ label: 'Comms request', title: 'Merge X?', age: '1h ago' });
});

it('itemLine labels, ages and flags soon-expiring items', () => {
  expect(itemLine(entry({ source: 'imessage', kind: 'teammate-text', since: '2026-11-09T11:00:00Z' }), NOW)).toEqual({ label: 'Teammate text', title: 't', age: '1h ago' });
  expect(itemLine(entry({ source: 'owner-thread', kind: 'owner-message' }), NOW).label).toBe('Owner message');
  expect(itemLine(entry({ source: 'needs-you' }), NOW)).toMatchObject({ label: 'Needs you', age: null });
  expect(itemLine(entry({ source: 'drafts' }), NOW).label).toBe('Draft');
  expect(itemLine(entry({ since: '2026-11-09T11:55:00Z', expiresAt: '2026-11-09T12:20:00Z' }), NOW)).toMatchObject({ label: 'Bus work', age: '5m ago · expires in 20m' });
  expect(itemLine(entry({ expiresAt: '2026-11-09T12:31:00Z' }), NOW).age).toBeNull();
});
