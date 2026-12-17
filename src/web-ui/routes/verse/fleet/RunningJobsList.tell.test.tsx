import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RunningJobsList } from './RunningJobsList.js';
import { openInterjectDialog } from './interject-dialog-store.js';

const state = vi.hoisted(() => ({ data: {} as Record<string, unknown>, status: 'success' }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const job = (id: string, status: string) => ({ id, lane: 'local', repo: 'phantom', elapsed: 120, status, started: '2026-01-02T03:00:00Z', lastLogWrite: '2026-01-02T03:04:05Z', lastLine: 'working' });
const report = (generatedAt: string, known = true) => ({ value: { liveJobs: { known, generatedAt, jobs: [job('RQ-FAKE-RUN', 'moving'), job('RQ-FAKE-STUCK', 'stuck')] } } });
beforeEach(() => { vi.clearAllMocks(); });

it('offers the button only on the stuck row and prefills the dialog', () => {
  state.data = report(new Date().toISOString());
  render(<RunningJobsList />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Tell the leaders about RQ-FAKE-RUN' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about RQ-FAKE-STUCK' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: 'Re RQ-FAKE-STUCK (local, phantom): stuck, running 2m, last log write 2026-01-02T03:04:05Z. Last line: "working". ' });
});
it('renders no button when the report is stale or unknown', () => {
  state.data = report('2026-01-01T00:00:00Z');
  const view = render(<RunningJobsList />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
  state.data = report(new Date().toISOString(), false);
  view.rerender(<RunningJobsList />);
  expect(screen.getByText('Running jobs: unknown')).toBeVisible();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
