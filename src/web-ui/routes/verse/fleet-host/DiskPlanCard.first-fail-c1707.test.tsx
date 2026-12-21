import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { evictAll, getQuerySnapshot, refetchQuery } from '../../../data/cache.js';
import { DiskPlanCard } from './DiskPlanCard.js';
import { diskPlanQuery } from './disk-plan-query.js';

const sentence = 'Disk: 301 GB free, falling 20 GB an hour, 10 hours to the floor; 212 finished job folders could free about 160 GB';
const reading = {
  schema: 'disk.plan.v1', generatedAt: '2026-11-18T12:00:00.000Z',
  sentence, runway: {}, gaps: [],
  report: { plan: { count: 212, gb: 160, folders: [] }, notSure: [{}, {}], unpublished: [{}] },
};

beforeEach(() => evictAll());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('shows that the disk plan is unknown when the first read fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  render(<DiskPlanCard visible />);
  expect(await screen.findByRole('status')).toHaveTextContent('Disk plan is unknown: the first reading failed. Retrying.');
  expect(screen.getByRole('region', { name: 'Disk plan' })).toBeInTheDocument();
  expect(screen.queryByText(sentence)).toBeNull();
});

it.each([404, 200])('renders nothing when the response is missing or malformed (HTTP %i)', async (status) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status })));
  const { container } = render(<DiskPlanCard visible />);
  await waitFor(() => expect(getQuerySnapshot(diskPlanQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('keeps the last reading and stale note when a refresh fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(reading)));
  render(<DiskPlanCard visible />);
  expect(await screen.findByText(sentence)).toBeInTheDocument();

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  await act(async () => { await refetchQuery(diskPlanQuery.key, diskPlanQuery.fetch); });
  expect(screen.getByRole('status')).toHaveTextContent('Disk plan could not refresh. Showing the last reading.');
  expect(screen.getByText(sentence)).toBeInTheDocument();
});
