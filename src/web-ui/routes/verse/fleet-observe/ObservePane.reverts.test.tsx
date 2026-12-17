import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

beforeEach(() => {
  evictAll();
  const runs = {
    v: 1, generatedAt: new Date().toISOString(), lanes: [], workers: [],
    mergesLastHour: { items: [
      { repo: 'fake/repo', number: 12, title: 'revert: bridge: RQ-FAKE-ONE (auto)', mergedAt: at(1) },
      { repo: 'fake/repo', number: 11, title: 'bridge: RQ-FAKE-ONE', mergedAt: at(5) },
      { repo: 'fake/repo', number: 10, title: 'bridge: RQ-FAKE-TWO', mergedAt: at(9) },
    ] },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('marks an auto-revert and the merge it undid in the Merge ticker', async () => {
  render(<ObservePane {...props} />);
  const ticker = within(await screen.findByRole('region', { name: 'Merge ticker' }));
  expect(await ticker.findByText('1 reverted')).toBeInTheDocument();
  expect(ticker.getByText('Revert')).toBeInTheDocument();
  expect(ticker.getByText('Reverted')).toBeInTheDocument();
  const rows = ticker.getAllByRole('listitem');
  expect(rows[0]).toHaveAttribute('data-tone', 'danger');
  expect(rows[1]!.querySelector('s')).toHaveTextContent('bridge: RQ-FAKE-ONE');
  expect(within(rows[2]!).queryByText('Revert')).toBeNull();
  expect(within(rows[2]!).queryByText('Reverted')).toBeNull();
  expect(rows[2]!.querySelector('s')).toBeNull();
});
