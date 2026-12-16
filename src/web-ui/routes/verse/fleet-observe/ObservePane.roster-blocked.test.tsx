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

it('summarises blocked and unowned sessions and warn-tones blocked rows', async () => {
  const nowMs = Date.parse('2026-01-10T12:00:00.000Z');
  vi.spyOn(Date, 'now').mockReturnValue(nowMs);
  const roster = {
    schema: 'agent-roster.v1',
    sessions: [
      { provider: 'devin-cloud', sessionId: 'stuck-session', state: 'running', ownership: 'job-1', blockers: ['waiting on review'] },
      { provider: 'devin-cloud', sessionId: 'orphan-session', state: 'running', blockers: [] },
    ],
    sources: [],
  };
  stub({
    '/api/verse/fleet/runs': { v: 1, generatedAt: new Date(nowMs).toISOString() },
    '/api/verse/fleet/agent-roster': roster,
  });
  render(<ObservePane {...props} />);

  const agents = within(await screen.findByRole('region', { name: 'All agents' }));
  expect(await agents.findByText('2 sessions · 1 blocked · 1 owner unknown')).toBeInTheDocument();
  const blocked = agents.getByRole('cell', { name: 'stuck-session' }).closest('tr');
  const other = agents.getByRole('cell', { name: 'orphan-session' }).closest('tr');
  expect(blocked).toHaveAttribute('data-tone', 'warn');
  expect(other).not.toHaveAttribute('data-tone');
});
