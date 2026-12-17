import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

function account(id: string, label: string, usedPercent: number) {
  return {
    id,
    label,
    provider: 'claude',
    state: 'observed',
    authentication: 'signed-in',
    windows: [{ id: 'weekly', label: 'Weekly', usedPercent, resetsAt: null, limitReached: false, measured: true }],
  };
}

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders the most constrained account window first in Quota', async () => {
  const accounts = {
    sampledAt: '2026-10-31T12:00:00Z',
    refreshing: false,
    accounts: [account('fake-a', 'Fake Account A', 20), account('fake-b', 'Fake Account B', 95)],
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/verse/fleet/runs')) return Response.json({ v: 1 });
    if (url.includes('/api/verse/accounts')) return Response.json(accounts);
    return new Response('{}', { status: 404 });
  }));

  render(<ObservePane {...({ visible: true } as PaneProps)} />);

  const quota = within(await screen.findByRole('region', { name: 'Quota' }));
  const meters = await quota.findAllByRole('meter');
  expect(meters).toHaveLength(2);
  expect(meters[0]).toHaveAccessibleName('Fake Account B Weekly used');
  expect(meters.map((meter) => meter.getAttribute('aria-valuenow'))).toEqual(['95', '20']);
});
