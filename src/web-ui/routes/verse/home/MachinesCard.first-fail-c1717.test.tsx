import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildNodesPool } from '../../../../core/fleet/nodes-pool.js';
import type { NodeRow, NodesView } from '../../../../core/fleet/nodes-view.js';
import { MachinesCard } from './MachinesCard.js';

const state = vi.hoisted(() => ({ read: { status: 'success', data: undefined as unknown, error: undefined as Error | undefined } }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => vi.fn() }));

const GIB = 1024 ** 3, AT = '2026-11-17T12:00:00.000Z';
const row = (name: string): NodeRow => ({ name, isSelf: true, reachable: true, lastSeen: AT, heartbeatAgeSeconds: 2, phantom: 'running',
  freeMemoryBytes: 12 * GIB, freeMemoryPercent: 37, diskFreeBytes: 'unknown', load: 1.5, cpuHeadroomPercent: 80, lanes: ['claude'], auth: 'unknown', jobsRunning: [], openJobs: 'unknown', fencedJobs: 'unknown', freeSlots: 2, stateCode: 'ready', state: 'ready for work', joined: true, joinCommand: null });
const view: NodesView = { schema: 'phantom.nodes-view.v1', readOnly: true, schemaVersion: 1, asOf: AT, self: 'alpha', registry: 'local', nodes: [row('alpha')], reasons: [] };
const POOL = buildNodesPool(view, { selfOffload: true, disk: new Map([['alpha', 100 * GIB]]) });

const set = (status: string, data: unknown, error?: Error) => { state.read = { status, data, error }; };
afterEach(cleanup);

describe('Machines card when the first read fails', () => {
  it('says the Macs are unknown, with no tiles, figures, command text or buttons', () => {
    set('error', undefined, new Error('boom'));
    const { container } = render(<MachinesCard onOpenJob={vi.fn()} />);
    const card = within(screen.getByRole('region', { name: 'Machines' }));
    expect(card.getByRole('heading', { name: 'Machines' })).toBeTruthy();
    expect(card.getByRole('status').textContent).toBe('Machines are unknown: the first reading failed. Retrying.');
    expect(card.queryByRole('list')).toBeNull();
    expect(card.queryAllByRole('button')).toHaveLength(0);
    expect(container.textContent).not.toContain('phm nodes pool');
    expect(container.textContent).not.toContain('Snapshot');
  });

  it('stays hidden with no data before the first read', () => {
    set('success', undefined);
    expect(render(<MachinesCard />).container.textContent).toBe('');
  });

  it('stays hidden for a payload that is not a pool report and carries no error', () => {
    set('success', { schema: 'something.else' });
    expect(render(<MachinesCard />).container.textContent).toBe('');
  });

  it('keeps the last reading with the could-not-refresh line when a later read fails', () => {
    set('error', POOL, new Error('boom'));
    render(<MachinesCard />);
    expect(screen.getByRole('status').textContent).toBe('Machines could not refresh. Showing the last reading.');
    expect(screen.getByRole('list', { name: 'Macs in the pool' })).toBeTruthy();
  });

  it('drops the failure line once a reading arrives', () => {
    set('error', undefined, new Error('boom'));
    const { rerender } = render(<MachinesCard />);
    expect(screen.getByRole('status').textContent).toMatch(/first reading failed/);
    set('success', POOL);
    rerender(<MachinesCard />);
    expect(screen.queryByText(/first reading failed/)).toBeNull();
    expect(screen.getByText(POOL.total.line)).toBeTruthy();
  });
});
