// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { ClaimExecutionCard } from './ClaimExecutionCard.js';
import { claimExecutionQuery } from './claim-execution-query.js';

const running = {
  claimId: 'claim-fake-1', jobId: 'RQ-FAKE-HOLD', agent: 'worker-fake', repo: 'example/repo', state: 'RUNNING',
  worker: { pid: 123, lane: 'devin', tier: 'work', ageSeconds: 240 }, expiresInSeconds: 600,
};
const okBody = () => ({
  v: 1, authority: 'none', generatedAt: new Date().toISOString(),
  report: {
    schema: 'fleet.claim-execution.v1', authority: 'none', asOf: new Date().toISOString(),
    ledger: 'known', processes: 'healthy', rows: [running], counts: { running: 1, claimedNoWorker: 0, unknown: 0 }, reasons: [],
  },
});
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(claimExecutionQuery);
  return <><button onClick={refresh}>Refetch now</button><ClaimExecutionCard visible /></>;
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the claim rows and notes the failure when a refresh fails', async () => {
  fetcher.mockImplementation(async (url: string) => url.includes('claim-execution') ? Response.json(okBody()) : new Response('{}', { status: 404 }));
  render(<Harness />);
  expect(await screen.findByText('RQ-FAKE-HOLD')).toBeInTheDocument();
  fetcher.mockImplementation(async () => new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(/Last refresh failed/)).toHaveAttribute('role', 'status');
  expect(screen.getByText('RQ-FAKE-HOLD')).toBeInTheDocument();
  expect(screen.queryByText('Claim execution unknown: read failed')).toBeNull();
});

it('shows the existing error text and no rows when the first read fails', async () => {
  fetcher.mockImplementation(async () => { throw new Error('offline'); });
  render(<ClaimExecutionCard visible />);
  expect(await screen.findByText('Claim execution unknown: read failed')).toBeInTheDocument();
  expect(screen.queryByText('RQ-FAKE-HOLD')).toBeNull();
  expect(screen.queryByText(/Last refresh failed/)).toBeNull();
});

it('clears the note after a successful refetch', async () => {
  fetcher.mockImplementation(async (url: string) => url.includes('claim-execution') ? Response.json(okBody()) : new Response('{}', { status: 404 }));
  render(<Harness />);
  expect(await screen.findByText('RQ-FAKE-HOLD')).toBeInTheDocument();
  fetcher.mockImplementation(async () => new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(/Last refresh failed/)).toBeInTheDocument();
  fetcher.mockImplementation(async (url: string) => url.includes('claim-execution') ? Response.json(okBody()) : new Response('{}', { status: 404 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  await vi.waitFor(() => expect(screen.queryByText(/Last refresh failed/)).toBeNull());
  expect(screen.getByText('RQ-FAKE-HOLD')).toBeInTheDocument();
});
