import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(map: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows last activity and puts the most recently active session first', async () => {
  const nowMs = Date.parse('2026-01-10T12:00:00.000Z');
  vi.spyOn(Date, 'now').mockReturnValue(nowMs);
  const lastActivity = new Date(nowMs - 5 * 60_000).toISOString();
  const roster = {
    schema: 'agent-roster.v1',
    sessions: [
      { provider: 'devin-cloud', sessionId: 'unseen-session', state: 'running', lastActivity: null },
      { provider: 'devin-cloud', sessionId: 'active-session', state: 'running', lastActivity },
    ],
    sources: [],
  };
  stub({
    '/api/verse/fleet/runs': { v: 1, generatedAt: new Date(nowMs).toISOString() },
    '/api/verse/fleet/agent-roster': roster,
  });
  render(<ObservePane {...props} />);

  const agents = within(await screen.findByRole('region', { name: 'All agents' }));
  expect(await agents.findByRole('columnheader', { name: 'Last active' })).toBeInTheDocument();
  const [, first, second] = agents.getAllByRole('row');
  expect(within(first!).getByRole('cell', { name: 'active-session' })).toBeInTheDocument();
  expect(within(first!).getByRole('cell', { name: '5m ago' })).toHaveAttribute('title', lastActivity);
  expect(within(second!).getByRole('cell', { name: 'unseen-session' })).toBeInTheDocument();
  expect(within(second!).getByRole('cell', { name: 'never seen' })).toBeInTheDocument();
});
