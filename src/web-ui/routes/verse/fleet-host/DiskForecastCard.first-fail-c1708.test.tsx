import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { diskForecast } from '../../../../core/fleet/disk-forecast.js';
import { evictAll, getQuerySnapshot } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { DiskForecastCard } from './DiskForecastCard.js';
import { diskForecastQuery } from './disk-forecast-query.js';

const NOTE = 'Disk forecast is unknown: the first reading failed. Retrying.';

function Harness() {
  const refresh = useRefetch(diskForecastQuery);
  return <><button onClick={refresh}>Refetch now</button><DiskForecastCard visible /></>;
}

beforeEach(() => evictAll());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('says the forecast is unknown when the first read answers 500', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  render(<DiskForecastCard visible />);
  const region = await screen.findByRole('region', { name: 'Disk forecast' });
  expect(within(region).getByRole('status')).toHaveTextContent(NOTE);
  expect(within(region).getByRole('heading', { name: 'Disk forecast' })).toBeInTheDocument();
  expect(region.querySelector('[data-tone]')).toBeNull();
});

it('says the forecast is unknown when the first read rejects', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  render(<DiskForecastCard visible />);
  const region = await screen.findByRole('region', { name: 'Disk forecast' });
  expect(within(region).getByRole('status')).toHaveTextContent(NOTE);
  expect(region.querySelector('[data-tone]')).toBeNull();
});

it('still renders nothing for a 404', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 404 })));
  const { container } = render(<DiskForecastCard visible />);
  await waitFor(() => expect(getQuerySnapshot(diskForecastQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('still renders nothing for a malformed 200 response', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ v: 2 })));
  const { container } = render(<DiskForecastCard visible />);
  await waitFor(() => expect(getQuerySnapshot(diskForecastQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('keeps the projected line and stale note when a refresh fails', async () => {
  const forecast = { ...diskForecast(null, null), status: 'projected', hoursUntilThreshold: 9, consumptionGbPerHour: 4.2,
    crossingAt: '2026-11-10T03:10:00Z', confidence: 'low', growthByCategory: [{ category: 'logs', gbPerHour: 1.2 }] };
  const line = /Free disk reaches 150 GB in about 9 h .* at 4.2 GB\/h/;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ v: 1, forecast })));
  render(<Harness />);
  expect(await screen.findByText(line)).toHaveAttribute('data-tone', 'warn');

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Disk forecast could not refresh. Showing the last reading.');
  expect(screen.getByText(line)).toHaveAttribute('data-tone', 'warn');
  expect(screen.queryByText(NOTE)).toBeNull();
});
