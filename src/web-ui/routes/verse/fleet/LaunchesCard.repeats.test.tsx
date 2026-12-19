import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { LaunchRateReport } from '../../../../core/fleet/launch-rate.js';
import { openDockPane } from '../dock/dock-store.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { LaunchesCard } from './LaunchesCard.js';

const state = vi.hoisted(() => ({ status: 'success', data: undefined as unknown }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => vi.fn() }));
const get = vi.hoisted(() => vi.fn());
vi.mock('../../../data/client.js', () => ({ apiGet: get }));
vi.mock('../fleet-job-log/worker-log-selection.js', () => ({ requestWorkerLogJob: vi.fn() }));
vi.mock('../dock/dock-store.js', () => ({ openDockPane: vi.fn() }));

beforeEach(() => { state.data = undefined; state.status = 'success'; });

const REPORT: LaunchRateReport = {
  schema: 'fleet.launches.v1', as_of: '2026-11-18T20:00:00.000Z', hours: 24, metrics: 'ok', plans: 'ok',
  waste_rule: { merged_per_start_under: 0.1, min_starts_24h: 10 },
  starts: 60, starts_per_hour: 2.5, wasted_starts: 21, longest_gap: null,
  lanes: [], relaunches: {}, repeat_jobs: [], headline: '60 starts in the last 24 h',
  recommendations: ['Inspect repeated launches.'],
};

const job = (id: number, prs = 0): LaunchRateReport['repeat_jobs'][number] => ({
  job: `RQ-PHX-FAKEJOB${id}`, launches: 4, lanes: ['zai'], minutes_spent: 97.6, prs, merged: 0,
  summary: 'Server summary', suggest: 'Inspect prior attempts.',
});

const show = (repeat_jobs: LaunchRateReport['repeat_jobs'], status = 'success') => {
  state.data = { ...REPORT, repeat_jobs };
  state.status = status;
  return render(<LaunchesCard />);
};

const heading = 'Relaunched with no merge';

it('shows the repeat jobs and opens the clicked job in the worker log', () => {
  show([job(1), job(2, 2)]);
  expect(screen.getByRole('heading', { name: heading })).toBeVisible();
  const list = screen.getByRole('list', { name: heading });
  const items = within(list).getAllByRole('listitem');
  expect(items.map(item => item.textContent?.trim())).toEqual([
    // Each row also offers Tell the leaders (LaunchesCard.tell.test.tsx covers it).
    'RQ-PHX-FAKEJOB1: 4 starts on zai, 98 min, no PR came out Tell the leaders',
    'RQ-PHX-FAKEJOB2: 4 starts on zai, 98 min, 2 PRs came out, none merged Tell the leaders',
  ]);
  expect(items[0]).toHaveAttribute('title', 'Inspect prior attempts.');
  fireEvent.click(within(list).getByRole('button', { name: 'RQ-PHX-FAKEJOB1' }));
  expect(requestWorkerLogJob).toHaveBeenCalledWith('RQ-PHX-FAKEJOB1');
  expect(openDockPane).toHaveBeenCalledWith('worker-log');
});

it('omits the repeat section when the list is empty', () => {
  show([]);
  expect(screen.queryByRole('heading', { name: heading })).toBeNull();
});

it('shows three jobs and the number of remaining jobs', () => {
  show([job(1), job(2), job(3), job(4), job(5)]);
  const list = screen.getByRole('list', { name: heading });
  expect(within(list).getAllByRole('button').map(button => button.textContent)).toEqual([
    'RQ-PHX-FAKEJOB1', 'Tell the leaders', 'RQ-PHX-FAKEJOB2', 'Tell the leaders', 'RQ-PHX-FAKEJOB3', 'Tell the leaders',
  ]);
  expect(screen.getByText(/^and 2 more/)).toHaveTextContent('and 2 more (phm fleet relaunches --json lists all)');
});

it('keeps job log buttons usable when showing the last reading after a failed refresh', () => {
  show([job(1)], 'error');
  expect(screen.getByText('Could not refresh. Showing the last reading.')).toBeVisible();
  const button = screen.getByRole('button', { name: 'RQ-PHX-FAKEJOB1' });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  expect(requestWorkerLogJob).toHaveBeenCalledWith('RQ-PHX-FAKEJOB1');
  expect(openDockPane).toHaveBeenCalledWith('worker-log');
});
