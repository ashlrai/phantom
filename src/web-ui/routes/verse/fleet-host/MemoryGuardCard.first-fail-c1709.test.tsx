import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { evictAll, getQuerySnapshot } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { MemoryGuardCard } from './MemoryGuardCard.js';
import { memoryGuardQuery } from './memory-guard-query.js';

const NOTE = 'Memory guard is unknown: the first reading failed. Retrying.';

function Harness() {
  const refresh = useRefetch(memoryGuardQuery);
  return <><button onClick={refresh}>Refetch now</button><MemoryGuardCard visible /></>;
}

beforeEach(() => evictAll());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('says the guard is unknown when the first read answers 500', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  render(<MemoryGuardCard visible />);
  const region = await screen.findByRole('region', { name: 'Memory guard' });
  expect(within(region).getByRole('status')).toHaveTextContent(NOTE);
  expect(within(region).getByRole('heading', { name: 'Memory guard' })).toBeInTheDocument();
  expect(region.querySelector('[data-tone]')).toBeNull();
  expect(within(region).queryByRole('list', { name: 'Stopped workers' })).toBeNull();
  expect(within(region).queryByText('Stopped workers: none')).toBeNull();
});

it('says the guard is unknown when the first read rejects', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  render(<MemoryGuardCard visible />);
  const region = await screen.findByRole('region', { name: 'Memory guard' });
  expect(within(region).getByRole('status')).toHaveTextContent(NOTE);
  expect(region.querySelector('[data-tone]')).toBeNull();
});

it('still renders nothing for a 404', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 404 })));
  const { container } = render(<MemoryGuardCard visible />);
  await waitFor(() => expect(getQuerySnapshot(memoryGuardQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('still renders nothing for a malformed 200 response', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ v: 2 })));
  const { container } = render(<MemoryGuardCard visible />);
  await waitFor(() => expect(getQuerySnapshot(memoryGuardQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('keeps the memory reading when a refresh fails', async () => {
  const generatedAt = '2026-11-10T03:10:00Z';
  const memory = {
    schema: 'fleet.memory.v1',
    generatedAt,
    sample: { free_pct: 12, swap_gb: 3, swapouts_per_min: 0, disk_gb: 200, age_ms: 1000, sampled_at: '2026-11-10T03:09:59Z', stale: false },
    memguard: { level: null, stopped: [] },
  };
  const line = 'Memory free 12% · disk free 200 GB';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ v: 1, generatedAt, memory })));
  render(<Harness />);
  expect(await screen.findByText(line)).toBeInTheDocument();

  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Memory guard could not refresh. Showing the last reading.');
  expect(screen.getByText(line)).toBeInTheDocument();
  expect(screen.queryByText(NOTE)).toBeNull();
});
