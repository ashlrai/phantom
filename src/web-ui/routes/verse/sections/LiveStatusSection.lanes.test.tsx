import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LiveStatusSection } from './LiveStatusSection.js';
import { STALE_STANDING_TICK_REASON } from '../../../../core/fleet/fleet-types.js';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../../data/client.js', () => ({ apiGet: get }));
vi.mock('../../../data/hooks.js', async () => {
  const { useEffect, useState } = await import('react');
  return {
    useQuery: (q: { fetch: (s: AbortSignal) => Promise<unknown> }) => {
      const [data, setData] = useState<unknown>(undefined);
      useEffect(() => { void q.fetch(new AbortController().signal).then(setData); }, [q]);
      return { status: data ? 'success' : 'loading', data };
    },
    useRefetch: () => vi.fn(),
  };
});
afterEach(() => get.mockReset());

const live = {
  v: 1, generatedAt: '2026-11-02T00:00:00Z', state: 'idle', stateReason: 'ok',
  summary: { building: 0, queued: 0, parked: 0, waitingVerify: 0, mergedToday: 0, revertsToday: 0, merged7d: 0, postMergeGreenPct7d: null, cycleTimeP50Ms7d: null },
  laneSlotsObserved: false,
  lanes: [
    { lane: 'codex', slots: 0, busy: 1, capReason: STALE_STANDING_TICK_REASON },
    { lane: 'local', slots: 0, busy: 0, capReason: 'No standing grant is in force.' },
    { lane: 'devin-cli', slots: 2, busy: 1, capReason: null },
  ],
  runs: [], merged24h: [], blockedHolds: [], repos: [],
};

it('reads a stale-standing placeholder as capacity unknown and keeps genuine readings', async () => {
  get.mockImplementation(async (path: string) => {
    if (path === '/api/verse/fleet/live') return live;
    if (path === '/api/resource') return { pools: [] };
    if (path === '/api/verse/fleet/merge-pace') return { known: true, rows: [] };
    if (path === '/api/verse/fleet/landed-closes') return { known: true, rows: [], closed: 0, skipped: 0, failed: 0 };
    if (path === '/api/verse/fleet/slow-prs') return { known: true, repos: [] };
    if (path === '/api/verse/fleet/doctor') return { v: 1, level: 'ok', checks: [] };
    return {};
  });
  render(<LiveStatusSection />);
  expect(await screen.findByText(/codex: 1 busy \/ capacity unknown/)).toBeTruthy();
  expect(screen.getByText(/local: 0 busy \/ 0 slots/)).toBeTruthy();
  expect(screen.getByText(/devin-cli: 1 busy \/ 2 slots/)).toBeTruthy();
});
