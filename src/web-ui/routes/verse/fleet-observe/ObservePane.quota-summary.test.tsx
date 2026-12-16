import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

function account(id: string, label: string, usedPercent: number, limitReached = false, resetsAt: string | null = null) {
  return {
    id,
    label,
    provider: 'claude',
    state: 'observed',
    authentication: 'signed-in',
    windows: [{ id: 'weekly', label: 'Weekly', usedPercent, resetsAt, limitReached, measured: true }],
  };
}

function stub(accounts: unknown[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/verse/fleet/runs')) return Response.json({ v: 1 });
    if (url.includes('/api/verse/accounts')) return Response.json({ sampledAt: '2026-10-31T12:00:00Z', refreshing: false, accounts });
    return new Response('{}', { status: 404 });
  }));
}

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens Quota with a count line for a mixed fixture', async () => {
  const future = new Date(Date.now() + 3 * 3600_000).toISOString();
  stub([
    account('acct-a', 'acct-a', 100, true, future),
    account('acct-b', 'acct-b', 80),
    account('acct-c', 'acct-c', 10),
  ]);
  render(<ObservePane {...({ visible: true } as PaneProps)} />);
  const quota = within(await screen.findByRole('region', { name: 'Quota' }));
  await quota.findAllByRole('meter');
  const line = quota.getByRole('status');
  expect(line.textContent).toMatch(/^1 at limit · 1 near limit · 1 ok · first back in 2h 5\dm$|^1 at limit · 1 near limit · 1 ok · first back in 3h 00m$/);
  expect(line).toHaveAttribute('data-at-limit', 'true');
});

it('renders no summary line when there are no gauges', async () => {
  stub([]);
  render(<ObservePane {...({ visible: true } as PaneProps)} />);
  const quota = within(await screen.findByRole('region', { name: 'Quota' }));
  expect(quota.queryAllByRole('meter')).toHaveLength(0);
  expect(quota.getAllByRole('status')).toHaveLength(1);
  expect(quota.getByRole('status')).not.toHaveAttribute('data-at-limit');
  expect(quota.getByRole('status').textContent).not.toMatch(/limit|ok ·/);
});
