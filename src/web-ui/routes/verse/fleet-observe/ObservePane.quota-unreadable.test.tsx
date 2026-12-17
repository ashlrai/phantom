import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

beforeEach(() => { evictAll(); });
afterEach(() => { vi.unstubAllGlobals(); });

it('reports unreadable provider usage in the Quota region when the accounts query errors', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/verse/fleet/runs')) return Response.json({ v: 1 });
    if (url.includes('/api/verse/accounts')) return new Response(null, { status: 401 });
    return new Response(null, { status: 404 });
  }));

  render(<ObservePane {...({ visible: true } as PaneProps)} />);

  const quota = within(await screen.findByRole('region', { name: 'Quota' }));
  expect(await quota.findByText(/Provider usage could not be read/)).toHaveAttribute('role', 'status');
  expect(quota.queryByText('No provider readings.')).not.toBeInTheDocument();
});
