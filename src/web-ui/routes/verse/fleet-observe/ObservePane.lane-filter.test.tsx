import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub() {
  const runs = {
    v: 1,
    generatedAt: new Date().toISOString(),
    lanes: [
      { lane: 'alpha', running: 2, target: 2, queued: 0 },
      { lane: 'beta', running: 1, target: 3, queued: 1 },
    ],
    workers: [
      { job: 'job-a1', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 300 },
      { job: 'job-a2', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 200 },
      { job: 'job-b1', repo: 'a/b', lane: 'beta', tier: 'work', ageSeconds: 100 },
    ],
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

const jobs = () => within(screen.getByRole('region', { name: 'Sessions' })).queryAllByRole('button', { name: /^Open log for / })
  .map((b) => b.textContent);

it('filters sessions to the clicked lane, restores via Show all, and toggles off on a second click', async () => {
  stub();
  render(<ObservePane {...props} />);
  const button = await screen.findByRole('button', { name: 'Show sessions for beta' });
  expect(jobs()).toEqual(['job-a1', 'job-a2', 'job-b1']);
  expect(button).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(button);
  expect(jobs()).toEqual(['job-b1']);
  expect(button).toHaveAttribute('aria-pressed', 'true');
  const sessionsRegion = () => within(screen.getByRole('region', { name: 'Sessions' }));
  expect(sessionsRegion().getByText(/^Showing/)).toHaveTextContent('Showing 1 of 3 sessions · lane beta');
  expect(within(screen.getByRole('region', { name: 'Lanes' })).getAllByRole('row')).toHaveLength(3);

  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  expect(jobs()).toEqual(['job-a1', 'job-a2', 'job-b1']);
  expect(sessionsRegion().queryByText(/^Showing/)).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Show sessions for alpha' }));
  expect(jobs()).toEqual(['job-a1', 'job-a2']);
  fireEvent.click(screen.getByRole('button', { name: 'Show sessions for alpha' }));
  expect(jobs()).toEqual(['job-a1', 'job-a2', 'job-b1']);
  expect(screen.getByRole('button', { name: 'Show sessions for alpha' })).toHaveAttribute('aria-pressed', 'false');
});
