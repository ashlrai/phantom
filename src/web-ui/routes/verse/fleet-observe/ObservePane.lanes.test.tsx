import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(lanes: unknown[]) {
  const runs = { v: 1, generatedAt: new Date().toISOString(), lanes };
  const bus = { v: 1, status: 'ok', nextCursor: 1, messages: [] };
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': runs, '/api/verse/agent-bus': bus };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows held and idle lanes first with their load, queue count, and state', async () => {
  stub([
    { lane: 'claude', running: 3, target: 3, queued: 0 },
    { lane: 'codex', running: 0, target: 2, queued: 5 },
    { lane: 'devin', running: 0, target: 1, queued: 1, held: true, heldReason: 'quota' },
  ]);
  render(<ObservePane {...props} />);

  await screen.findByRole('heading', { name: 'Lanes' });
  const lanes = screen.getByRole('region', { name: 'Lanes' });
  expect(lanes.previousElementSibling).toBe(screen.getByRole('region', { name: 'Sessions' }));
  expect(within(lanes).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
    'Lane', 'Running', 'Queued', 'State',
  ]);
  const rows = within(lanes).getAllByRole('row').slice(1);
  expect(rows.map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent))).toEqual([
    ['devin', '0/1', '1', 'held: quota'],
    ['codex', '0/2', '5', 'idle, 5 queued'],
    ['claude', '3/3', '0', 'full'],
  ]);
  expect(rows.map((row) => row.getAttribute('data-tone'))).toEqual(['danger', 'warn', null]);
});

it('shows an empty state when all lanes are switched off', async () => {
  stub([{ lane: 'off', running: 0, target: 0, queued: 0 }]);
  render(<ObservePane {...props} />);

  const lanes = within(await screen.findByRole('region', { name: 'Lanes' }));
  expect(lanes.getByText('No active lanes.')).toBeInTheDocument();
  expect(lanes.queryByRole('table')).toBeNull();
});
