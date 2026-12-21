import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { BridgeCheckCard } from './BridgeCheckCard.js';
import { bridgeCheckQuery } from './bridge-check-query.js';

const sec = (extra: Record<string, unknown> = {}) => ({
  status: 'ok', source: 'fleet-runtime', asOf: '2026-11-15T12:00:00.000Z', ...extra,
});
const okBody = () => ({ v: 1, authority: 'none', check: {
  verdict: 'READY', asOf: '2026-11-15T12:00:00.000Z', missing: [],
  runtime: sec({ host: 'host-test', stateRoot: '/home/user/.ashlr-runs', lastFleetStateRead: { ageSeconds: 120 } }),
  claims: sec({ source: 'coordination-ledger', live: 3, newestAgeSec: 240 }),
  peers: sec({ source: 'peer-ledger' }),
} });
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(bridgeCheckQuery);
  return <><button onClick={refresh}>Refetch now</button><BridgeCheckCard visible /></>;
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the last reading and notes the failure when a refresh fails', async () => {
  fetcher.mockImplementation(async () => Response.json(okBody()));
  render(<Harness />);
  expect(await screen.findByText('Bridge: READY')).toBeInTheDocument();
  fetcher.mockImplementation(async () => new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(/Last refresh failed/)).toHaveAttribute('role', 'status');
  expect(screen.getByText('runtime')).toBeInTheDocument();
  expect(screen.getByText('3 live, newest 4m')).toBeInTheDocument();
  expect(screen.queryByText('Bridge: unknown (read failed)')).toBeNull();
});

it('still shows unknown when the first read fails', async () => {
  fetcher.mockImplementation(async () => { throw new Error('offline'); });
  render(<BridgeCheckCard visible />);
  expect(await screen.findByText('Bridge: unknown (read failed)')).toBeInTheDocument();
});

it('still shows not-landed on 404 with nothing cached', async () => {
  fetcher.mockImplementation(async () => new Response('{}', { status: 404 }));
  render(<BridgeCheckCard visible />);
  expect(await screen.findByText('The bridge check API has not landed in this build yet.')).toBeInTheDocument();
});
