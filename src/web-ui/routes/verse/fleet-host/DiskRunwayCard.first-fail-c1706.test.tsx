import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { DiskRunwayCard } from './DiskRunwayCard.js';

const NOTE = 'Disk runway could not be read. Free space and runway are unknown.';
const fetcher = vi.fn();

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('says the reading could not be read when the first read answers 500', async () => {
  fetcher.mockImplementation(async () => Response.json({}, { status: 500 }));
  render(<DiskRunwayCard visible />);
  expect(await screen.findByText(NOTE)).toHaveAttribute('role', 'status');
  expect(screen.getByRole('region', { name: 'Disk runway' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Disk runway' })).toBeInTheDocument();
  expect(screen.queryByText(/GB free/)).toBeNull();
  expect(screen.queryByText(/h until/)).toBeNull();
});

it('says the same when the first read rejects', async () => {
  fetcher.mockImplementation(async () => { throw new Error('offline'); });
  render(<DiskRunwayCard visible />);
  expect(await screen.findByText(NOTE)).toBeInTheDocument();
  expect(screen.queryByText(/GB free/)).toBeNull();
});

it('renders nothing while the first read is still loading', () => {
  fetcher.mockImplementation(() => new Promise(() => {}));
  const { container } = render(<DiskRunwayCard visible />);
  expect(container).toBeEmptyDOMElement();
});

it('still renders the headline for a successful reading', async () => {
  fetcher.mockImplementation(async () => Response.json({
    schema: 'fleet.disk-runway.v1', lines: { reuseOnlyGb: 100, hardStopGb: 30 }, hoursToReuseOnly: 7.01, hoursToHardStop: null,
    forecast: { schema: 'fleet.disk-forecast.v1', status: 'projected', thresholdGb: 150, samples: 2, freeGb: 283, consumptionGbPerHour: 26.1,
      observedFrom: '2026-11-09T10:00:00.000Z', observedTo: '2026-11-09T12:00:00.000Z', hoursUntilThreshold: null, crossingAt: null, launchedJobs: null },
  }));
  render(<DiskRunwayCard visible />);
  expect(await screen.findByText('Disk: 283 GB free')).toHaveAttribute('data-tone', 'ok');
  expect(screen.queryByText(NOTE)).toBeNull();
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
});
