import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { evictAll, getQuerySnapshot, runQuery } from '../../../data/cache.js';
import { clearMutationToken } from '../../../data/auth-store.js';
import { stubSurfaceFetch } from '../command/fetch-stub.test-support.js';
import { fleetControl } from '../command/fixtures.test-support.js';
import { homeRunsQuery } from '../mobile/home-runs-query.js';
import { resetCommandBus } from '../shell/command-bus.js';
import { FleetControl } from './FleetControl.js';
import { fleetControlQuery } from './fleet-control-queries.js';
import { openInterjectDialog } from './interject-dialog-store.js';

vi.mock('./interject-dialog-store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./interject-dialog-store.js')>()), openInterjectDialog: vi.fn(),
}));

beforeEach(() => {
  evictAll();
  resetCommandBus();
  clearMutationToken();
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearMutationToken();
});

function panel({ running = 0, readOnly = false, fail = false } = {}) {
  const now = Date.now();
  const runs = {
    v: 1, lastTick: new Date(now - 90_000).toISOString(), claudeLane: null, switches: [],
    lanes: [
      { lane: 'codex', running, target: 2, queued: 5, held: false },
      { lane: 'claude', running: 0, target: 2, queued: 3, held: false },
    ],
    mergesLastHour: { count: 0 }, codexPersonal: null,
  };
  stubSurfaceFetch({ kind: 'live', now, routes: {
    '/api/verse/fleet/control': fleetControl('live', now, { working: 0 }),
    '/api/verse/fleet/runs': fail ? () => new Response('failed', { status: 500 }) : runs,
  } });
  render(<FleetControl actions={{ act: vi.fn(), busy: false, error: null, clearError: vi.fn(), readOnly, dialogs: null }}
    grantFlow={{ open: vi.fn(), sheet: null }} />);
}

it('shows the stall with a counts-only interjection', async () => {
  panel();
  const row = await screen.findByTestId('dispatchd-stall');
  expect(row).toHaveTextContent('Nothing running: 8 queued on 2 open lanes · read 1 m ago');
  expect(row.previousElementSibling).toHaveTextContent('dispatchd · 0 workers on 0 lanes');
  expect(row).toHaveAttribute('role', 'status');
  fireEvent.click(within(row).getByRole('button', { name: 'Tell the leaders that nothing is running' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: 'Re dispatch: 0 running, 8 queued on 2 open lanes, tick read 1 m ago. ' });
});

it('omits the stall when a lane is working', async () => {
  panel({ running: 1 });
  await screen.findByText('dispatchd · 1 worker on 1 lane · read 1 m ago');
  expect(screen.queryByTestId('dispatchd-stall')).not.toBeInTheDocument();
});

it('omits the stall when the runs read fails', async () => {
  panel({ fail: true });
  await waitFor(() => {
    expect(screen.getByRole('region', { name: 'Fleet control' })).not.toHaveAttribute('data-state', 'unknown');
    expect(getQuerySnapshot(homeRunsQuery.key).error).toBeDefined();
  });
  expect(screen.queryByTestId('dispatchd-stall')).not.toBeInTheDocument();
});

it.each([homeRunsQuery.key, fleetControlQuery.key])('hides the cached stall after %s fails to refresh', async key => {
  panel();
  await screen.findByTestId('dispatchd-stall');
  await act(async () => { await runQuery(key, async () => { throw new Error('read failed'); }); });
  expect(screen.queryByTestId('dispatchd-stall')).not.toBeInTheDocument();
});

it('shows the stall without the button in a read-only session', async () => {
  panel({ readOnly: true });
  const row = await screen.findByTestId('dispatchd-stall');
  expect(row).toHaveTextContent('Nothing running: 8 queued on 2 open lanes · read 1 m ago');
  expect(within(row).queryByRole('button')).not.toBeInTheDocument();
});
