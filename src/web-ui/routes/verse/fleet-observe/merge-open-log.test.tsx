import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { resetWorkerLogSelection, takeRequestedWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); resetWorkerLogSelection(); vi.unstubAllGlobals(); });

it('opens the worker log for the job in a bridge merge', async () => {
  const openPane = vi.fn();
  const props = { visible: true, host: { openPane } } as unknown as PaneProps;
  const jobId = 'RQ-PHX-SPENDREADFAIL1215S14';
  const releaseTitle = 'chore(master): release 4.0.5';
  const now = new Date().toISOString();
  const runs = {
    v: 1, generatedAt: now, lanes: [], workers: [],
    mergesLastHour: { items: [
      { repo: 'ashlrai/phantom', number: 14107, title: `bridge: ${jobId}`, mergedAt: now },
      { repo: 'ashlrai/phantom', number: 14106, title: releaseTitle, mergedAt: now },
    ] },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 })));

  render(<ObservePane {...props} />);
  const ticker = within(await screen.findByRole('region', { name: 'Merge ticker' }));
  const openLog = ticker.getByRole('button', { name: `Open log for ${jobId}` });
  expect(ticker.getAllByRole('button')).toEqual([openLog]);
  const releaseRow = ticker.getByText(releaseTitle).closest('li')!;
  expect(within(releaseRow).queryByRole('button')).toBeNull();

  fireEvent.click(openLog);
  expect(takeRequestedWorkerLogJob()).toBe(jobId);
  expect(openPane).toHaveBeenCalledWith('worker-log');
});
