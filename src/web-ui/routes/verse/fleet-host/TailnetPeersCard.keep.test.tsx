import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { evictAll, refetchQuery } from '../../../data/cache.js';
import { TailnetPeersCard } from './TailnetPeersCard.js';
import { tailnetPeersQuery } from './tailnet-peers-query.js';

const good = {
  asOf: '2026-11-14T11:57:00Z', self: 'fake-self-0',
  peers: [{ name: 'fake-mini-1', os: 'macOS', online: true, lastSeen: '2026-11-14T11:59:48Z', ageSeconds: 12 }],
  reasons: [],
};

beforeEach(() => { evictAll(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('keeps the last peer rows and notes a failed refresh', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(good), { status: 200, headers: { 'content-type': 'application/json' } })));
  render(<TailnetPeersCard visible />);
  expect(await screen.findByText('fake-mini-1')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();

  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  await refetchQuery(tailnetPeersQuery.key, () => tailnetPeersQuery.fetch(), true).catch(() => undefined);
  await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^Last refresh failed/));
  expect(screen.getByText('fake-mini-1')).toBeTruthy();
  expect(screen.queryByText('Peer list unavailable')).toBeNull();
});
