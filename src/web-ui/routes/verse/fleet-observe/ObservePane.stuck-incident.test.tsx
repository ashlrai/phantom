import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { resetWorkerLogSelection, takeRequestedWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const openPane = vi.fn();
const props = { visible: true, host: { openPane } } as unknown as PaneProps;
const job = 'RQ-PHX-FAKESTUCK1';

function stubRuns(ageSeconds: number, generatedAt = new Date().toISOString()) {
  const runs = {
    v: 1, generatedAt,
    lanes: [{ lane: 'devin', running: 1, target: 1, queued: 0, held: false }],
    workers: [{ job, repo: 'fake/repo', lane: 'devin', tier: 'work', ageSeconds }],
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 }),
  ));
}

beforeEach(() => { evictAll(); openPane.mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetWorkerLogSelection(); });

it('opens the worker log from an Observe stuck incident', async () => {
  stubRuns(190 * 60);
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));
  expect(incidents.getByRole('listitem')).toHaveAttribute('data-tone', 'warn');
  expect(incidents.getByText(`${job} on devin may be stuck: running 3h 10m, over 180 min`)).toBeInTheDocument();
  expect(incidents.queryByText('No open incidents.')).toBeNull();

  fireEvent.click(incidents.getByRole('button', { name: `Open log for ${job}` }));
  expect(takeRequestedWorkerLogJob()).toBe(job);
  expect(openPane).toHaveBeenCalledWith('worker-log');
});

it('uses the live session age for the Observe stuck incident threshold', async () => {
  stubRuns(179 * 60, new Date(Date.now() - 120_000).toISOString());
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));
  expect(incidents.getByText(`${job} on devin may be stuck: running 3h 1m, over 180 min`)).toBeInTheDocument();
});

it('shows the Observe incidents empty state for a normal-age worker', async () => {
  stubRuns(10 * 60);
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));
  expect(incidents.getByText('No open incidents.')).toBeInTheDocument();
});
