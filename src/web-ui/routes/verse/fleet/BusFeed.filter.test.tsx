import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { stubSurfaceFetch } from '../command/fetch-stub.test-support.js';
import { BusFeed } from './BusFeed.js';
import type { BusFeedData } from './bus-feed-queries.js';

const path = '/api/verse/fleet/live/bus';
const tracePath = '/api/verse/fleet/control/work-trace';
const now = Date.parse('2026-11-17T12:02:00Z');
const requestText = 'INBOX request id=msg-fake from fake-lane';
const fixture = (): BusFeedData => ({
  v: 1, hops: [{ id: 'fake-hop', from: 'leader', to: 'worker', inputTokens: 1, outputTokens: 2 }],
  hopsDropped: 0, lastHopAt: '2026-11-17T12:00:00Z', sources: { hops: 'healthy', events: 'healthy' },
  events: [
    { at: '2026-11-17T12:00:00Z', kind: 'inbox', text: requestText },
    { at: '2026-11-17T12:01:00Z', kind: 'incident', text: 'Fake incident' },
  ],
});
const trace = { v: 1, authority: 'none', generatedAt: '2026-11-17T12:02:00Z', items: [
  { id: 'msg-fake', state: 'RECEIVED', asOf: '2026-11-17T12:00:00Z', source: 'fake', missing: [], owner: null, claimReceipt: null, inbox: 'found', claims: 'available' },
] };
const storageKey = 'phantom.verse.busFeedFilter';

beforeEach(() => { evictAll(); window.localStorage.removeItem(storageKey); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.localStorage.removeItem(storageKey); });

describe('Agent bus filters', () => {
  it('filters rows with counts, preserves the summary and trace reads, and restores the selection', async () => {
    const { fetchMock, posted } = stubSurfaceFetch({ routes: { [path]: fixture(), [tracePath]: trace } });
    const view = render(<BusFeed now={now} />);
    const summary = (await screen.findByText('Your requests: 1 received')).textContent;
    const group = within(screen.getByRole('group', { name: 'Bus filter' }));
    const all = group.getByRole('button', { name: 'All (3)' });
    const requests = group.getByRole('button', { name: 'Requests (1)' });
    const events = group.getByRole('button', { name: 'Events (2)' });
    const list = screen.getByRole('list', { name: 'Agent bus' });
    const fetchCount = fetchMock.mock.calls.length;
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(list.children).toHaveLength(3);

    fireEvent.click(events);
    expect(events).toHaveAttribute('aria-pressed', 'true');
    expect(list.children).toHaveLength(2);
    expect(within(list).getByText('Fake incident')).toBeInTheDocument();
    fireEvent.click(requests);
    expect(requests).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(events).toHaveAttribute('aria-pressed', 'false');
    expect(list.children).toHaveLength(1);
    expect(within(list).getByText(requestText)).toBeInTheDocument();
    expect(view.container.querySelector('[data-request-summary]')?.textContent).toBe(summary);
    expect(fetchMock).toHaveBeenCalledTimes(fetchCount);

    view.unmount();
    render(<BusFeed now={now} />);
    expect(await screen.findByRole('button', { name: 'Requests (1)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('list', { name: 'Agent bus' }).children).toHaveLength(1);
    expect(screen.getByText(requestText)).toBeInTheDocument();
    expect(posted).toEqual([]);
  });

  it('shows the selected filter empty state when only hops exist', async () => {
    const { posted } = stubSurfaceFetch({ routes: { [path]: { ...fixture(), events: [] } } });
    render(<BusFeed now={now} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Requests (0)' }));
    expect(screen.getByText('No requests on the bus yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Events (0)' }));
    expect(screen.getByText('No events on the bus yet.')).toBeInTheDocument();
    expect(posted).toEqual([]);
  });
});
