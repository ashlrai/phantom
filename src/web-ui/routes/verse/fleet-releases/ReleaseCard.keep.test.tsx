import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { releaseChainQuery } from '../sections/release-chain-query.js';
import { ReleaseCard } from './ReleaseCard.js';

afterEach(() => { cleanup(); evictAll(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function Harness() {
  const refetch = useRefetch(releaseChainQuery);
  return <><button onClick={refetch}>Refetch</button><ReleaseCard visible /></>;
}

it('keeps the last good reading and notes the failed refresh', async () => {
  const fetchMock = vi.fn()
    .mockImplementationOnce(async () => new Response(JSON.stringify({ release: {
      latestPublishedTag: 'v1.2.3', publishedAt: '2026-11-10T12:00:00Z', signedAssets: false, updaterHttp: 200, recordedAt: '2026-11-10T12:05:00Z', mergedPrsSinceTag: 42,
      nextCandidate: { version: '1.2.4', eta: '2026-11-10T13:00:00Z', cadenceMinutes: 60 }, autorun: { rc: 12, reason: 'Reason: signature missing', log: 'START v1.2.4\nReason: signature missing' },
    } })))
    .mockImplementation(async () => { throw new Error('offline'); });
  vi.stubGlobal('fetch', fetchMock);
  render(<Harness />);
  expect(await screen.findByText(/Published: v1.2.3/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refetch' }));
  const status = await screen.findByText(/Last refresh failed: offline/);
  expect(status).toHaveAttribute('role', 'status');
  expect(screen.getByText(/Published: v1.2.3/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'See log' }));
  expect(screen.getByText(/START v1.2.4/)).toBeTruthy();
});
