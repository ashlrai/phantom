import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { evictAll } from '../../../data/cache.js';
import type { ComputeNode, FleetCompute } from '../../../../core/fleet/compute-view.js';
import { ComputeMap, machineStateWords } from './ComputeMap.js';
import { at, NOW } from './company.test-support.js';

const node = (id: string, state: ComputeNode['state'], ageMs: number | null, local = false): ComputeNode => ({
  id, local, owners: [], heartbeatAt: ageMs === null ? null : NOW - ageMs, state, stats: null, jobs: [], slots: null, ramSlots: null,
  pressure: null, memguardPaused: null,
});
const compute: FleetCompute = {
  schema: 'fleet.compute.v1', generatedAt: at(), localNodeId: '@local:mac', truncated: false, sources: {}, dispatcherAt: null, lanes: {},
  nodes: [node('@local:mac', 'unknown', null, true), node('mbp-w1', 'ready', 62_000), node('mbp-w2', 'unknown', null),
    node('air', 'ready', 20_000), node('muse', 'offline', 45_700_000), node('muse-w4', 'offline', 2e9)],
  machines: [
    { id: 'macbook-pro', local: true, nodeIds: ['@local:mac', 'mbp-w1', 'mbp-w2'], heartbeatAt: NOW - 62_000, state: 'ready' },
    { id: 'air', local: false, nodeIds: ['air'], heartbeatAt: NOW - 20_000, state: 'ready' },
    { id: 'muse', local: false, nodeIds: ['muse', 'muse-w4'], heartbeatAt: NOW - 45_700_000, state: 'offline' },
  ],
};

afterEach(() => { cleanup(); evictAll(); vi.unstubAllGlobals(); });

it('lists the Macs with their pool workers nested; a wholly offline Mac folds into Offline machines', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/verse/fleet/control/compute'
    ? Response.json(compute) : Response.json({}, { status: 503 })));
  render(<ComputeMap visible />);
  const mbp = await screen.findByRole('region', { name: 'macbook-pro, this Mac' });
  expect(within(mbp).getByText('macbook-pro · this Mac')).toBeInTheDocument();
  expect(mbp).toHaveTextContent(/Online · 3 nodes/);
  expect(within(mbp).getByText('mbp-w1')).toBeInTheDocument();
  expect(within(mbp).getByText('mbp-w2')).toBeInTheDocument();
  const air = screen.getByRole('region', { name: 'air' });
  expect(air).toHaveTextContent(/Online · 1 node/);
  const offline = screen.getByText(/Offline machines/).closest('details')!;
  expect(within(offline).getByText('1')).toBeInTheDocument();
  const muse = within(offline).getByRole('region', { name: 'muse', hidden: true });
  expect(within(muse).getByText('muse-w4')).toBeInTheDocument();
  expect(offline).not.toContainElement(air);
});

it('names machine states in plain words', () => {
  expect(['ready', 'stale', 'offline', 'unknown'].map(s => machineStateWords(s as ComputeNode['state'])))
    .toEqual(['Online', 'Heartbeat late', 'Offline', 'Status unknown']);
});
