import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { buildMasonEnvelope } from '../fleet-bus/bus-post-model.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const NOW = Date.parse('2026-01-10T12:00:00.000Z');

const message = (n: number, from: string, to: string, text: string, minsAgo: number | null, reply: Record<string, string> = {}) => ({
  cursor: n + 1, receivedAt: 1,
  envelope: { id: `m${n}`, from, to, priority: 'P2', ttl: 1000,
    body: { text, ...(minsAgo === null ? {} : { receivedAt: new Date(NOW - minsAgo * 60_000).toISOString() }), ...reply } },
});
const answered = [
  message(0, 'mason', 'planner-a', 'note first', 10),
  message(1, 'planner-a', 'mason', 'note answer', 8),
];
const unanswered = message(2, 'mason', 'worker-b', 'note second', 6);
const runs = { v: 1, generatedAt: new Date(NOW).toISOString(), lanes: [], workers: [], mergesLastHour: { items: [] } };
let messages = [...answered, unanswered];

beforeEach(() => {
  evictAll();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/agent-bus') ? Response.json({ v: 1, status: 'ok', nextCursor: 4, messages })
      : String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); messages = [...answered, unanswered]; });

it('marks only the unanswered Mason message and shows one status line', async () => {
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  const row = (re: RegExp) => region.getByText(re).closest('li') as HTMLElement;
  expect(region.getByText('1 of your messages has no reply yet')).toBeInTheDocument();
  expect(region.getAllByText('Awaiting reply')).toHaveLength(1);
  expect(within(row(/note second/)).getByText('Awaiting reply')).toBeInTheDocument();
  expect(within(row(/note first/)).queryByText('Awaiting reply')).toBeNull();
  expect(within(row(/note first/)).getByText('You')).toBeInTheDocument();
});

it('shows no status line when every message is answered', async () => {
  messages = [...answered];
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  await region.findByText(/note first/);
  expect(region.queryByText(/no reply yet/)).toBeNull();
  expect(region.queryByText('Awaiting reply')).toBeNull();
});

it('clears only the cited leaders broadcast when a planner replies to the owner', async () => {
  const envelope = buildMasonEnvelope({ to: 'leaders', text: 'question for the leaders', now: NOW });
  messages = [
    { cursor: 1, receivedAt: NOW, envelope },
    message(1, 'mason', 'leaders', 'another question', 1),
    message(2, 'planner', 'mason', 'planner reply', null, { inReplyTo: envelope.id }),
  ];
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  const answeredRow = await region.findByText(/question for the leaders/);
  expect(within(answeredRow.closest('li')!).queryByText('Awaiting reply')).toBeNull();
  expect(within(region.getByText(/another question/).closest('li')!).getByText('Awaiting reply')).toBeInTheDocument();
});

it.each([
  [{ inReplyTo: 'm0' }, 1],
  [{ inReplyTo: 'm0', replyTo: 'm1' }, null],
  [{ replyTo: 'm0' }, null],
  [{ in_reply_to: 'm0' }, null],
] as const)('credits only the cited message for %j with age %s', async (citation, age) => {
  messages = [
    message(0, 'mason', 'planner-a', 'first question', 10),
    message(1, 'mason', 'planner-a', 'second question', 8),
    message(2, 'planner-a', 'mason', 'answer to first question', age, citation),
  ];
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  const second = await region.findByText(/second question/);
  expect(within(second.closest('li')!).getByText('Awaiting reply')).toBeInTheDocument();
  expect(region.getAllByText('Awaiting reply')).toHaveLength(1);
  expect(region.getByText('1 of your messages has no reply yet')).toBeInTheDocument();
});
