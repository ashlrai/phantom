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

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows overruns and remaining time from live ages and a dash for claimed jobs', async () => {
  stub({ '/api/verse/fleet/runs': {
    v: 1,
    generatedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    lanes: [
      { lane: 'claude', running: 1, target: 2, queued: 0, held: false },
      { lane: 'codex-personal', running: 1, target: 2, queued: 0, held: true },
    ],
    workers: [
      { job: 'job-overrun', repo: 'a/b', lane: 'claude', tier: 'work', ageSeconds: 29 * 60 },
      { job: 'job-fresh', repo: 'a/b', lane: 'codex-personal', tier: 'work', ageSeconds: 2 * 60 },
    ],
    claimed: [{ job: 'job-claimed', lane: 'claude', tier: 'work' }],
  } });
  render(<ObservePane {...props} />);

  const sessions = within(await screen.findByRole('region', { name: 'Sessions' }));
  const columns = sessions.getAllByRole('columnheader');
  const etaIndex = columns.indexOf(sessions.getByRole('columnheader', { name: 'ETA' }));
  const etaCell = (job: string) => {
    const row = sessions.getByRole('row', { name: new RegExp(`^${job} `) });
    return within(row).getAllByRole('cell')[etaIndex];
  };

  const overrun = etaCell('job-overrun');
  expect(overrun).toHaveTextContent(/^over /);
  expect(overrun).toHaveAttribute('data-overrun', 'true');
  expect(overrun).toHaveAttribute('title', "Past this lane's typical length of 15m");

  const fresh = etaCell('job-fresh');
  expect(fresh).toHaveTextContent(/^~7m$/);
  expect(fresh).toHaveAttribute('title', 'Typical job length for this lane, minus age');
  expect(fresh).not.toHaveAttribute('data-overrun');

  expect(etaCell('job-claimed')).toHaveTextContent(/^—$/);
  expect(etaCell('job-claimed')).not.toHaveAttribute('data-overrun');
});
