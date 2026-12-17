import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(observe: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/fleet/runs') ? Response.json({ v: 1, generatedAt: new Date().toISOString(), lanes: [], workers: [] })
      : String(input).includes('/api/verse/observe') ? Response.json(observe) : new Response('{}', { status: 404 })));
}
const snapshot = (items: unknown[]) => ({
  schema: 'observe.human.v1',
  resources: { counts: { coordinated: 1, idle: 0, duplicated: 0, unknown: 0 }, items },
  pulls: { repos: [] }, bottlenecks: { top: [] }, humans: { stepsRemaining: null, decisions: [] },
  roster: { sessions: [] }, graph: { stages: [] },
});

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('lists the no-headroom resource first and counts it', async () => {
  stub(snapshot([
    { id: 'a', label: 'Fake A', state: 'coordinated', reason: 'ok' },
    { id: 'b', label: 'Fake B', state: 'no-headroom', reason: 'full' },
  ]));
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Resources' }));
  const rows = await region.findAllByText(/^Fake [AB]:/);
  expect(rows.map((row) => row.textContent)).toEqual(['Fake B: no-headroom. full', 'Fake A: coordinated. ok']);
  expect(region.getByText('no headroom', { exact: false }).closest('li')).toHaveTextContent('1 no headroom');
});

it('hides the no headroom count when none are blocked', async () => {
  stub(snapshot([{ id: 'a', label: 'Fake A', state: 'coordinated', reason: 'ok' }]));
  render(<ObservePane {...props} />);
  const region = within(await screen.findByRole('region', { name: 'Resources' }));
  await region.findByText(/^Fake A:/);
  expect(region.queryByText(/no headroom/)).toBeNull();
});
