import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { buildPoolsView, POOLS_PATH } from '../../../../core/fleet/pools-view.js';
import type { ResourceLaneRow, ResourceLedgerV1 } from '../../../../core/fleet/runs-resource-ledger.js';
import { evictAll, refetchQuery } from '../../../data/cache.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { FleetPoolsPane, fleetPoolsQuery } from './FleetPoolsPane.js';

vi.mock('../fleet/interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const lane = (name: string, patch: Partial<ResourceLaneRow>): ResourceLaneRow => ({
  lane: name, running: 1, target: 2, held: false, window: 'weekly', usedPct: 60, creditsRemaining: null, resetAt: at(40),
  burnPctPerHour: 1, tokensPerHour6h: null, projectedExhaustion: null, source: null, deadSignal: null,
  observation: { source: 'claude-native-usage', asOf: at(-0.1) }, ...patch,
});
const view = buildPoolsView({ v: 1, generatedAt: at(0), asOf: at(0), apiSpend: null, jobsMalformedRows: null,
  sources: { status: 'healthy', apiSpend: 'missing', jobs: 'missing' }, lanes: [
    lane('pool-a', { burnPctPerHour: 2 }),
    lane('pool-b', { held: true }),
    lane('pool-c', {}),
    lane('pool-d', { usedPct: null }),
  ] } satisfies ResourceLedgerV1, NOW);
const serve = (status = 200) => vi.stubGlobal('fetch', vi.fn(async (url: string) =>
  url.includes(POOLS_PATH) ? Response.json(view, { status }) : Response.json({}, { status: 404 })));
const props = { visible: true } as PaneProps;
const tell = (id: string) => within(screen.getByRole('listitem', { name: `${id} pool` })).getByRole('button', { name: `Tell the leaders about pool ${id}` });

beforeEach(() => { evictAll(); vi.spyOn(Date, 'now').mockReturnValue(NOW); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('offers Tell the leaders on only the flagged cards and opens the dialog with their readings', async () => {
  serve();
  render(<FleetPoolsPane {...props} />);
  await screen.findByRole('listitem', { name: 'pool-a pool' });
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about pool/ })).toHaveLength(2);
  fireEvent.click(tell('pool-a'));
  const empty = new Date(at(20)).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/\s+/g, ' ');
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: `Re pool pool-a: runs dry early (60% used, empty ${empty}, burn 2%/h vs 1%/h needed). ` });
  fireEvent.click(tell('pool-b'));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: 'Re pool pool-b: 40% will go unused at reset in 1 d 16 h, burn 0%/h vs 1%/h needed; lane is held. ' });
});

it('hides the buttons after a failed pool refresh while retaining the pool cards', async () => {
  serve();
  render(<FleetPoolsPane {...props} />);
  expect(await screen.findByRole('button', { name: 'Tell the leaders about pool pool-a' })).toBeInTheDocument();
  serve(503);
  await act(async () => { await refetchQuery(fleetPoolsQuery.key, () => fleetPoolsQuery.fetch(), true); });
  expect(screen.getByText(/^Could not refresh pool readings/)).toBeInTheDocument();
  expect(screen.getAllByRole('listitem', { name: / pool$/ })).toHaveLength(4);
  expect(screen.queryByRole('button', { name: /^Tell the leaders about pool/ })).not.toBeInTheDocument();
});
