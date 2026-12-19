import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { FleetRuns } from '../ops/ops-runs-model.js';
import { FleetLanesPane } from './FleetLanesPane.js';

const fixture: FleetRuns = {
  v: 1, generatedAt: '2026-12-19T01:00:00Z', sources: { runsDir: 'healthy', workers: 'healthy', inbox: 'healthy', codex: 'healthy', merges: 'healthy' },
  lastTick: null, paused: null, memFreePct: null, diskFreeGb: null, switches: [], claudeLane: null,
  lanes: [], workers: [], leaders: [], orchestratorAgents: null, publishesLastHour: [], mergesLastHour: {
    count: 3,
    items: [
      { repo: 'ashlrai/phantom', number: 14654, title: 'bridge: RQ-PHX-OUTCOMESATTENTIONC1522' },
      { repo: 'ashlrai/phantom', number: 14655, title: 'revert: bridge: RQ-PHX-OUTCOMESATTENTIONC1522 (auto)' },
      { repo: 'ashlrai/phantom', number: 14656, title: 'fix(ci): keep lane summary stable' },
    ],
  }, events: [], codexPersonal: null, inbox: [], drop: null,
};

beforeEach(() => { evictAll(); });
afterEach(() => { vi.unstubAllGlobals(); });

it('marks reverted merges and leaves plain merges unmarked', async () => {
  const fetchMock = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/api/verse/fleet/runs')
    ? Response.json(fixture) : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);

  const { container } = render(<FleetLanesPane visible />);
  const merges = (await screen.findByRole('heading', { name: 'Merged last hour' })).parentElement!;

  expect(within(merges).getByText('Reverted by #14655')).toBeInTheDocument();
  expect(within(merges).getByText('Revert of #14654')).toBeInTheDocument();
  expect(within(merges).getByText('1 of 2 merges reverted in this hour')).toBeInTheDocument();

  const reverted = within(merges).getByRole('link', { name: 'ashlrai/phantom #14654 bridge: RQ-PHX-OUTCOMESATTENTIONC1522' }).closest('li');
  const revert = within(merges).getByRole('link', { name: 'ashlrai/phantom #14655 revert: bridge: RQ-PHX-OUTCOMESATTENTIONC1522 (auto)' }).closest('li');
  const plain = within(merges).getByRole('link', { name: 'ashlrai/phantom #14656 fix(ci): keep lane summary stable' }).closest('li');

  expect(reverted).toHaveAttribute('data-reverted', 'true');
  expect(revert).not.toHaveAttribute('data-reverted');
  expect(plain).not.toHaveAttribute('data-reverted');
  expect(within(plain!).queryByText(/^Revert/)).toBeNull();
  expect(container.querySelectorAll('[data-tone="danger"]')).toHaveLength(2);
  expect(fetchMock).toHaveBeenCalledWith('/api/verse/fleet/runs', expect.anything());
});
