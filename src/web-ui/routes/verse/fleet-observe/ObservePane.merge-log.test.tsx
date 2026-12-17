import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

vi.mock('../fleet-job-log/worker-log-selection.js', () => ({ requestWorkerLogJob: vi.fn() }));

beforeEach(() => { evictAll(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens the worker log for the fleet merge in the ticker', async () => {
  const openPane = vi.fn();
  const props = { visible: true, host: { openPane } } as unknown as PaneProps;
  const mergedAt = new Date().toISOString();
  const runs = {
    v: 1, generatedAt: mergedAt, lanes: [], workers: [],
    mergesLastHour: { items: [
      { repo: 'example/demo', number: 1, title: 'bridge: RQ-PHX-DEMOJOB1', mergedAt },
      { repo: 'example/demo', number: 2, title: 'fix: plain change', mergedAt },
    ] },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/fleet/runs') ? Response.json(runs) : new Response('{}', { status: 404 }),
  ));

  render(<ObservePane {...props} />);
  const ticker = within(await screen.findByRole('region', { name: 'Merge ticker' }));
  expect(ticker.getByText('fix: plain change')).toBeInTheDocument();
  const openLog = ticker.getByRole('button', { name: 'Open log for RQ-PHX-DEMOJOB1' });
  expect(ticker.getAllByRole('button')).toEqual([openLog]);
  expect(openLog.closest('li')).toHaveTextContent('bridge: RQ-PHX-DEMOJOB1');

  fireEvent.click(openLog);
  expect(requestWorkerLogJob).toHaveBeenCalledExactlyOnceWith('RQ-PHX-DEMOJOB1');
  expect(openPane).toHaveBeenCalledExactlyOnceWith('worker-log');
});
