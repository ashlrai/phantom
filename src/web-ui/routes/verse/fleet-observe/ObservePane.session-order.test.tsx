import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

// alpha: stuck after 3600s, long after 1800s. devin: stuck after 10800s, long after 5400s.
function stub() {
  const runs = {
    v: 1,
    generatedAt: new Date().toISOString(),
    lanes: [
      { lane: 'alpha', running: 2, target: 2, queued: 0 },
      { lane: 'devin', running: 1, target: 3, queued: 0 },
    ],
    workers: [
      { job: 'job-old-devin', repo: 'a/b', lane: 'devin', tier: 'work', ageSeconds: 5000 },
      { job: 'job-stuck-alpha', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 3700 },
      { job: 'job-young-alpha', repo: 'a/b', lane: 'alpha', tier: 'work', ageSeconds: 60 },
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

it('renders a younger stuck session above older healthy ones, and orders the filtered rows', async () => {
  stub();
  render(<ObservePane {...props} />);
  await screen.findByRole('button', { name: 'Show sessions for alpha' });
  expect(jobs()).toEqual(['job-stuck-alpha', 'job-old-devin', 'job-young-alpha']);

  fireEvent.click(screen.getByRole('button', { name: 'Show sessions for alpha' }));
  expect(jobs()).toEqual(['job-stuck-alpha', 'job-young-alpha']);
});
