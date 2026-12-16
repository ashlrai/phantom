import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const NOW = Date.parse('2026-01-10T12:00:00.000Z');

const message = (n: number, from: string, priority: string, text: string) => ({
  cursor: n + 1, receivedAt: 1,
  envelope: { id: `m${n}`, from, to: 'fake-b', priority, ttl: 1000,
    body: { text, receivedAt: new Date(NOW - (4 + n) * 60_000).toISOString() } },
});
const bus = { v: 1, status: 'ok', nextCursor: 4, messages: [
  message(0, 'mason', 'P2', 'note mine'),
  message(1, 'fake-a', 'P0', 'note urgent'),
  message(2, 'fake-a', 'P2', 'note plain'),
] };
const runs = { v: 1, generatedAt: new Date(NOW).toISOString(), lanes: [], workers: [], mergesLastHour: { items: [] } };

beforeEach(() => {
  evictAll();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/agent-bus') ? Response.json(bus)
      : String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('tags Mason\'s own messages with You and P0 messages with P0', async () => {
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  const row = (re: RegExp) => region.getByText(re).closest('li') as HTMLElement;
  const mine = row(/note mine/);
  const urgent = row(/note urgent/);
  const plain = row(/note plain/);
  expect(within(mine).getByText('You')).toBeInTheDocument();
  expect(mine).toHaveAttribute('data-mine', 'true');
  expect(within(mine).queryByText('P0')).toBeNull();
  expect(within(urgent).getByText('P0')).toBeInTheDocument();
  expect(urgent).toHaveAttribute('data-tone', 'danger');
  expect(within(urgent).queryByText('You')).toBeNull();
  expect(within(plain).queryByText('You')).toBeNull();
  expect(within(plain).queryByText('P0')).toBeNull();
  expect(plain).not.toHaveAttribute('data-mine');
});
