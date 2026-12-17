import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const NOW = Date.parse('2026-12-16T08:00:00.000Z');

beforeEach(() => {
  evictAll();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function renderSnapshot(ageMs: number) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/verse/fleet/runs')) {
      return Response.json({ v: 1, generatedAt: new Date(NOW - ageMs).toISOString() });
    }
    return new Response('{}', { status: 404 });
  }));

  return render(<ObservePane {...({ visible: true } as PaneProps)} />);
}

it('shows the stale snapshot warning in the Observe header', async () => {
  renderSnapshot(10 * 60_000);

  const headline = await screen.findByRole('heading', { name: /^0 running/ });
  const warning = within(headline.closest('header')!).getByRole('status');
  expect(warning).toHaveAttribute('data-stale', 'true');
  expect(warning).toHaveTextContent('Fleet snapshot is 10m 00s old. Lanes and sessions may have changed.');
});

it('has no stale snapshot warning for a 30-second-old reading', async () => {
  const { container } = renderSnapshot(30_000);

  await screen.findByRole('heading', { name: /^0 running/ });
  expect(container.querySelector('[data-stale]')).toBeNull();
});
