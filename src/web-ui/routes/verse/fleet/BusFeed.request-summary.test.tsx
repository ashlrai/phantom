import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { stubSurfaceFetch } from '../command/fetch-stub.test-support.js';
import { BusFeed } from './BusFeed.js';
import type { BusFeedData } from './bus-feed-queries.js';

const busPath = '/api/verse/fleet/live/bus';
const tracePath = '/api/verse/fleet/control/work-trace';
const now = Date.parse('2026-11-17T12:02:00Z');
const ev = (id: string, minute: number) => ({ at: `2026-11-17T12:0${minute}:00Z`, kind: 'inbox' as const, text: `INBOX request id=${id} from fake-lane` });
const feed = (events: BusFeedData['events'], hops: BusFeedData['hops'] = []): BusFeedData =>
  ({ v: 1, hops, hopsDropped: 0, lastHopAt: null, sources: { hops: 'healthy', events: 'healthy' }, events });
const item = (id: string, state: string, extra = {}) => ({ id, state, asOf: '2026-11-17T11:00:00.000Z', source: 's', missing: [], owner: null, claimReceipt: null, inbox: 'found', claims: 'available', ...extra });
const trace = (items: unknown[]) => ({ v: 1, authority: 'none', generatedAt: '2026-11-17T12:02:00.000Z', items });
beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Bus feed request summary', () => {
  it('summarises blocked and verified requests with a danger tone', async () => {
    stubSurfaceFetch({ routes: {
      [busPath]: feed([ev('msg-fake-1', 0), ev('msg-fake-2', 1)]),
      [tracePath]: trace([item('msg-fake-1', 'BLOCKED', { result: { kind: 'blocked', dependency: 'fake-dep' } }),
        item('msg-fake-2', 'VERIFIED', { result: { kind: 'verified', pr: null, head: null, tests: null, artifact: null } })]),
    } });
    render(<BusFeed now={now} />);
    const line = await screen.findByText('Your requests: 1 blocked · 1 verified');
    expect(line).toHaveAttribute('data-request-summary');
    expect(line).toHaveAttribute('data-tone', 'danger');
  });
  it('says state unknown on the line and every row when the trace fails', async () => {
    stubSurfaceFetch({ routes: { [busPath]: feed([ev('msg-fake-1', 0), ev('msg-fake-2', 1)]), [tracePath]: null } });
    render(<BusFeed now={now} />);
    const line = await screen.findByText('Your requests: 2 state unknown');
    expect(line).toHaveAttribute('data-tone', 'warning');
    expect(screen.getAllByText('state unknown')).toHaveLength(2);
  });
  it('shows no line when there are only hop rows', async () => {
    const hop = { id: 'h', from: 'leader', to: 'worker', inputTokens: 1, outputTokens: 1 } as BusFeedData['hops'][number];
    stubSurfaceFetch({ routes: { [busPath]: feed([], [hop]), [tracePath]: trace([]) } });
    const { container } = render(<BusFeed now={now} />);
    await screen.findByText(/Agent bus ·/);
    expect(container.querySelector('[data-request-summary]')).toBeNull();
  });
});
