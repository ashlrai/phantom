import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const NOW = Date.parse('2026-01-10T12:00:00.000Z');

const message = (n: number) => ({
  cursor: n + 1, receivedAt: 1,
  envelope: { id: `m${n}`, from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 1000,
    body: { text: `fake note ${n}`, receivedAt: new Date(NOW - (4 + n) * 60_000).toISOString() } },
});
const bus = { v: 1, status: 'ok', nextCursor: 15, messages: Array.from({ length: 14 }, (_, i) => message(i)) };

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

it('shows when each comms row was sent and how many older rows are hidden', async () => {
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Agent comms' }));
  expect(await region.findByText('+2 older not shown')).toBeInTheDocument();
  const items = region.getAllByRole('listitem');
  expect(items).toHaveLength(13);
  expect(within(items[0]!).getByText('4m ago')).toHaveAttribute('datetime', new Date(NOW - 4 * 60_000).toISOString());
  expect(region.getByText(/fake note 11/)).toBeInTheDocument();
  expect(region.queryByText(/fake note 12/)).toBeNull();
});
