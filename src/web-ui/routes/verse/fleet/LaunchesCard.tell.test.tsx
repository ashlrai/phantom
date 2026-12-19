import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LaunchRateReport } from '../../../../core/fleet/launch-rate.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import { LaunchesCard } from './LaunchesCard.js';

const state = vi.hoisted(() => ({ status: 'success', data: undefined as unknown }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => vi.fn() }));
vi.mock('../../../data/client.js', () => ({ apiGet: vi.fn() }));
vi.mock('../fleet-job-log/worker-log-selection.js', () => ({ requestWorkerLogJob: vi.fn() }));
vi.mock('../dock/dock-store.js', () => ({ openDockPane: vi.fn() }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

beforeEach(() => { vi.clearAllMocks(); state.data = undefined; state.status = 'success'; });

const job = (id: number): LaunchRateReport['repeat_jobs'][number] => ({
  job: `RQ-PHX-FAKEJOB${id}`, launches: 4, lanes: ['zai'], minutes_spent: 97.6, prs: 0, merged: 0,
  summary: 'Server summary', suggest: 'Inspect prior attempts.',
});

const show = (metrics: 'ok' | 'unknown', status = 'success') => {
  state.data = {
    schema: 'fleet.launches.v1', as_of: '2026-11-18T20:00:00.000Z', hours: 24, metrics, plans: 'ok',
    waste_rule: { merged_per_start_under: 0.1, min_starts_24h: 10 },
    starts: 60, starts_per_hour: 2.5, wasted_starts: 21, longest_gap: null,
    lanes: [], relaunches: {}, repeat_jobs: [job(1), job(2)], headline: 'h', recommendations: ['r'],
  } as unknown as LaunchRateReport;
  state.status = status;
  return render(<LaunchesCard />);
};

it('offers a Tell the leaders button on each repeat row', () => {
  show('ok');
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about job / })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about job RQ-PHX-FAKEJOB2' }));
  expect(openInterjectDialog).toHaveBeenCalledTimes(1);
  expect(openInterjectDialog).toHaveBeenCalledWith({
    prefill: expect.stringMatching(/^Re job RQ-PHX-FAKEJOB2: relaunched with no merge \(/),
  });
});

it('renders no button when the metrics are not ok', () => {
  show('unknown');
  expect(screen.queryByRole('button', { name: /Tell the leaders/ })).toBeNull();
});

it('hides the button while showing a stale reading', () => {
  show('ok', 'error');
  expect(screen.queryByRole('button', { name: /Tell the leaders/ })).toBeNull();
});
