import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(workers: unknown[]) {
  const runs = {
    v: 1,
    generatedAt: new Date().toISOString(),
    lanes: [{ lane: 'alpha', running: 2, target: 2, queued: 0 }, { lane: 'beta', running: 1, target: 3, queued: 1 }],
    workers,
  };
  const bus = { v: 1, status: 'ok', nextCursor: 1, messages: [] };
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': runs, '/api/verse/agent-bus': bus };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const hit = Object.entries(map).find(([path]) => String(input).includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const ready = async () => { await screen.findByRole('region', { name: 'Sessions' }); };
const region = () => within(screen.getByRole('region', { name: 'Sessions' }));

it('shows a count line, flags stuck, and keeps counting all sessions under a lane filter', async () => {
  stub([
    { job: 'job-a1', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 61 * 60 },
    { job: 'job-a2', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 200 },
    { job: 'job-b1', repo: 'a/b', lane: 'beta', tier: 'work', ageSeconds: 100 },
  ]);
  render(<ObservePane {...props} />);
  await ready();
  const line = await region().findByText('3 running · 1 stuck?');
  expect(line).toHaveAttribute('role', 'status');
  expect(line).toHaveAttribute('data-stuck', 'true');

  fireEvent.click(screen.getByRole('button', { name: 'Show sessions for beta' }));
  expect(region().getByText('3 running · 1 stuck?')).toBeInTheDocument();
  expect(region().getByText(/Showing 1 of 3 sessions/)).toBeInTheDocument();
});

it('omits the line with no workers and still shows the empty message', async () => {
  stub([]);
  render(<ObservePane {...props} />);
  await ready();
  expect(await region().findByText('No sessions running.')).toBeInTheDocument();
  expect(region().queryByRole('status')).toBeNull();
});
