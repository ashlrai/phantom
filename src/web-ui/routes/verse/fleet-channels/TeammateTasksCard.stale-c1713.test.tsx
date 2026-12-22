import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { narrowTeammateTasks } from './teammate-tasks-model.js';

const h = vi.hoisted(() => ({ data: null as unknown }));
vi.mock('../../../data/hooks.js', () => ({
  useQuery: () => ({ data: h.data, status: 'error' }),
  useRefetch: () => vi.fn(),
}));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));

import { TeammateTasksBody, TeammateTasksCard } from './TeammateTasksCard.js';

afterEach(cleanup);
const NOW = Date.parse('2026-11-15T12:00:00Z');
const counts = { queued: 0, sending: 0, pending: 1, replied: 0, expired: 0, cancelled: 0 };
const mk = (rows: unknown[], asOf = '2026-11-15T12:00:00.000Z') => narrowTeammateTasks({ schema: 'imessage.teammate-tasks.v1', asOf, counts, rows, truncated: false })!;
const row = (i: number, workState: string, deadline: string) => ({
  jobId: `RQ-FAKE-${i}`, peer: 'dot', kind: 'review', repo: 'ashlrai/phantom', prRefs: [1], state: 'pending',
  workState, deadline, createdAt: '2026-11-15T10:00:00.000Z', attemptedAt: null, receiptSent: null, resultStatus: null, resultAt: null, evidence: 'none' });
const assigned = () => mk([row(1, 'ASSIGNED', '2026-11-15T14:00:00.000Z')]);

it('stale: notice names the as-of time, rows stay, no Withdraw', () => {
  const onWithdraw = vi.fn();
  render(<TeammateTasksBody view={assigned()} nowMs={NOW} onWithdraw={onWithdraw} stale />);
  expect(screen.getByText(/Teammate tasks could not be refreshed\. Showing the reading from .+\./)).toBeInTheDocument();
  expect(screen.getByText('RQ-FAKE-1')).toBeInTheDocument();
  expect(screen.getByText('ASSIGNED')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
});

it('not stale: no notice and Withdraw is offered', () => {
  render(<TeammateTasksBody view={assigned()} nowMs={NOW} onWithdraw={vi.fn()} />);
  expect(screen.queryByText(/could not be refreshed/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Withdraw' })).toBeInTheDocument();
});

it('stale with an empty asOf does not invent a time', () => {
  const { container } = render(<TeammateTasksBody view={mk([row(1, 'ASSIGNED', '2026-11-15T14:00:00.000Z')], '')} nowMs={NOW} onWithdraw={vi.fn()} stale />);
  expect(screen.getByText(/Showing the last reading\./)).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/unknown|Invalid/i);
});

it('card: a failed refresh over existing data shows the notice and no Withdraw', () => {
  h.data = assigned();
  render(<TeammateTasksCard visible nowMs={NOW} />);
  expect(screen.getByText(/could not be refreshed/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
});
