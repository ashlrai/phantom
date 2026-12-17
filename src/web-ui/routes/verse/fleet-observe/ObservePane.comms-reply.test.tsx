import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

vi.mock('../fleet/interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const NOW = Date.parse('2026-01-10T12:00:00.000Z');
const runs = { v: 1, generatedAt: new Date(NOW).toISOString(), lanes: [], workers: [], mergesLastHour: { items: [] } };

const message = (cursor: number, from: string, to: string, priority: string, text: string) => ({
  cursor, receivedAt: 1,
  envelope: { id: `m${cursor}`, from, to, priority, ttl: 1000,
    body: { text, receivedAt: new Date(NOW - cursor * 60_000).toISOString() } },
});

function mockBus(messages: ReturnType<typeof message>[] | null) {
  const bus = messages === null ? null : { v: 1, status: 'ok', nextCursor: messages.length, messages };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/agent-bus') ? Response.json(bus)
      : String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 })));
}

beforeEach(() => {
  evictAll();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('opens a quoted reply for agent traffic and offers a blank fleet message', async () => {
  mockBus([
    message(1, 'dev-a', 'mason', 'P0', 'lane down'),
    message(2, 'mason', 'sol-b', 'P2', 'note mine'),
  ]);
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));

  fireEvent.click(await region.findByRole('button', { name: 'Reply to dev-a' }));
  expect(openInterjectDialog).toHaveBeenNthCalledWith(1, { prefill: 'Re dev-a: "lane down"\n\n' });
  const mine = region.getByText(/note mine/).closest('li')!;
  expect(within(mine).queryByRole('button')).toBeNull();

  fireEvent.click(region.getByRole('button', { name: 'Message the fleet' }));
  expect(openInterjectDialog).toHaveBeenNthCalledWith(2);
});

it.each([
  { state: 'empty', messages: [], notice: 'No agent traffic.' },
  { state: 'unreadable', messages: null, notice: 'The bus is not readable.' },
])('opens a blank fleet message when the bus is $state', async ({ messages, notice }) => {
  mockBus(messages);
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));

  expect(await region.findByText(notice)).toBeInTheDocument();
  fireEvent.click(region.getByRole('button', { name: 'Message the fleet' }));
  expect(openInterjectDialog).toHaveBeenNthCalledWith(1);
});
