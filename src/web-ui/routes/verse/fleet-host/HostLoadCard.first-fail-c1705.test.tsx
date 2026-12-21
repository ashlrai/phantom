import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { groupHostLoad } from '../../../../core/fleet/host-load.js';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { HostLoadCard } from './HostLoadCard.js';
import { hostLoadQuery } from './host-load-query.js';

const NOTE = 'Host load is unknown: the first reading failed. Retrying.';
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(hostLoadQuery);
  return <><button onClick={refresh}>Refetch now</button><HostLoadCard visible /></>;
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('says the reading is unknown when the first read answers 500', async () => {
  fetcher.mockImplementation(async () => Response.json({}, { status: 500 }));
  render(<HostLoadCard visible />);
  expect(await screen.findByText(NOTE)).toHaveAttribute('role', 'status');
  expect(screen.getByRole('region', { name: 'Host' })).toBeInTheDocument();
  expect(screen.queryByRole('img')).toBeNull();
});

it('says the reading is unknown when the first read rejects', async () => {
  fetcher.mockImplementation(async () => { throw new Error('offline'); });
  render(<HostLoadCard visible />);
  expect(await screen.findByText(NOTE)).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Host' })).toBeInTheDocument();
  expect(screen.queryByRole('img')).toBeNull();
});

it('still renders nothing for a 404', async () => {
  fetcher.mockImplementation(async () => Response.json({}, { status: 404 }));
  const { container } = render(<HostLoadCard visible />);
  await waitFor(() => expect(fetcher).toHaveBeenCalled());
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

it('keeps the last reading, not the unknown note, when a refresh fails', async () => {
  fetcher.mockImplementation(async () => Response.json(groupHostLoad(null, null, { load1: 80, cores: 18 })));
  render(<Harness />);
  expect(await screen.findByText('Load 80: sources unknown')).toBeInTheDocument();
  fetcher.mockImplementation(async () => Response.json({}, { status: 500 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText('Host load could not refresh. Showing the last reading.')).toBeInTheDocument();
  expect(screen.getByText('Load 80: sources unknown')).toBeInTheDocument();
  expect(screen.queryByText(NOTE)).toBeNull();
});
