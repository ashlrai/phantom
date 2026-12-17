import { it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { RunningJobsList } from './RunningJobsList.js';

const state = vi.hoisted(() => ({ data: {} as Record<string, unknown>, status: 'success' }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const job = (id: string, lane: string, elapsed: number, status: string) => ({ id, lane, repo: 'phantom', elapsed, status, started: '2026-01-02T03:00:00Z', lastLogWrite: '2026-01-02T03:04:05Z', lastLine: 'working' });

it('shows the count line and lists the stuck job first with its button', () => {
  state.data = { value: { liveJobs: { known: true, generatedAt: new Date().toISOString(), jobs: [job('RQ-FAKE-1', 'claude', 600, 'moving'), job('RQ-FAKE-2', 'claude', 300, 'moving'), job('RQ-FAKE-3', 'codex-personal', 60, 'stuck')] } } };
  render(<RunningJobsList />);
  expect(screen.getByText('3 running · 1 stuck · claude 2 · codex-personal 1')).toBeVisible();
  const items = screen.getAllByRole('listitem');
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveTextContent('RQ-FAKE-3');
  expect(within(items[0]!).getByRole('button', { name: 'Tell the leaders about RQ-FAKE-3' })).toBeVisible();
  expect(items[1]).toHaveTextContent('RQ-FAKE-1');
});
