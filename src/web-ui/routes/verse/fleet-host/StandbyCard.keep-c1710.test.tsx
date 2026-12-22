import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { evictAll, getQuerySnapshot } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { StandbyCard } from './StandbyCard.js';
import { standbyCardQuery } from './standby-card-query.js';

const base = { v: 1, generatedAt: '2026-11-02T00:00:00Z', configured: true, available: true, leaseHolder: 'primary-fake' };
const ready = { ...base, ready: true, blocker: null, snapshotAgeSec: 120 };
const READY_TEXT = 'Second computer can take over. Up to 2m of work would be lost.';
const STALE = 'Could not refresh. Showing the last reading.';

function Harness() {
  const refresh = useRefetch(standbyCardQuery);
  return <><button onClick={refresh}>Refetch now</button><StandbyCard visible /></>;
}
const failNext = () => vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 500 })));

beforeEach(() => evictAll());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('keeps a ready reading when a refresh fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ready)));
  render(<Harness />);
  expect(await screen.findByText(READY_TEXT)).toHaveAttribute('data-tone', 'ok');
  failNext();
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(STALE)).toBeInTheDocument();
  expect(screen.getByText(READY_TEXT)).toHaveAttribute('data-tone', 'ok');
  expect(screen.queryByText('Second computer: no reading.')).toBeNull();
});

it('keeps a not-ready warning when a refresh fails', async () => {
  const warn = 'Second computer cannot take over: snapshot is too old.';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...base, ready: false, blocker: 'snapshot is too old', snapshotAgeSec: 9000 })));
  render(<Harness />);
  expect(await screen.findByText(warn)).toHaveAttribute('data-tone', 'warn');
  failNext();
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(STALE)).toBeInTheDocument();
  expect(screen.getByText(warn)).toHaveAttribute('data-tone', 'warn');
});

it('says it could not read when the first read fails', async () => {
  failNext();
  render(<StandbyCard visible />);
  const region = await screen.findByRole('region', { name: 'Second computer' });
  expect(within(region).getByText('Second computer: could not read standby state.')).toHaveAttribute('data-tone', 'muted');
  expect(within(region).queryByText(/no reading/)).toBeNull();
  expect(within(region).queryByText(STALE)).toBeNull();
});

it('still renders nothing for a 404', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 404 })));
  const { container } = render(<StandbyCard visible />);
  await waitFor(() => expect(getQuerySnapshot(standbyCardQuery.key)).toMatchObject({ status: 'success', data: null }));
  expect(container).toBeEmptyDOMElement();
});

it('drops the refresh note after a successful refresh', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ready)));
  render(<Harness />);
  await screen.findByText(READY_TEXT);
  failNext();
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  await screen.findByText(STALE);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ready)));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  await waitFor(() => expect(screen.queryByText(STALE)).toBeNull());
  expect(screen.getByText(READY_TEXT)).toBeInTheDocument();
});
