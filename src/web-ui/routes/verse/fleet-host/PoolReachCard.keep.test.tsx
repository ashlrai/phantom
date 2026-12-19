import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { PoolReachCard } from './PoolReachCard.js';
import { poolReachQuery } from './pool-reach-query.js';

const host = (slot: string, alias: string, extra: Record<string, unknown> = {}) =>
  ({ slot, alias, matched: true, online: true, lastSeen: new Date().toISOString(), ageSeconds: 30, isSelf: false, ...extra });
const okBody = () => ({ v: 1, generatedAt: new Date().toISOString(), reach: {
  asOf: new Date().toISOString(), self: 'mac-primary', role: 'primary',
  hosts: [host('primary', 'mac-primary', { isSelf: true }), host('backup', 'mac-backup')], reasons: [] } });
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(poolReachQuery);
  return <><button onClick={refresh}>Refetch now</button><PoolReachCard visible /></>;
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the last reading and notes the failure when a refresh fails', async () => {
  fetcher.mockImplementation(async () => Response.json(okBody()));
  render(<Harness />);
  expect(await screen.findByText(/Primary and backup reachable/)).toBeInTheDocument();
  fetcher.mockImplementation(async () => new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(/Last refresh failed/)).toHaveAttribute('role', 'status');
  expect(screen.getByText('primary mac-primary')).toBeInTheDocument();
  expect(screen.getByText('backup mac-backup')).toBeInTheDocument();
  expect(screen.queryByText('Pool reach unavailable')).toBeNull();
});

it('still shows unavailable when the first read fails', async () => {
  fetcher.mockImplementation(async () => { throw new Error('offline'); });
  render(<PoolReachCard visible />);
  expect(await screen.findByText('Pool reach unavailable')).toBeInTheDocument();
});

it('still shows not-landed on 404 with nothing cached', async () => {
  fetcher.mockImplementation(async () => new Response('{}', { status: 404 }));
  render(<PoolReachCard visible />);
  expect(await screen.findByText('The pool reach API has not landed in this build yet.')).toBeInTheDocument();
});
