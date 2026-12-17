import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { RunsSwitches } from './RunsSwitches.js';
import type { RunsSwitch } from './runs-switches-queries.js';

const ids = ['ORCH_OFF', 'OPUS_LEADER_OFF', 'PAUSE', 'PUBLISH_HOLD', 'HOLD', 'QUEUE_DISABLE'];
const response = (switches: RunsSwitch[]) => Response.json({ v: 1, switches, sourceState: 'healthy' });

function stubSwitches(stoppedId?: string) {
  const rows = ids.map(id => ({ id, on: id === stoppedId, since: null, effect: `Effect of ${id}.` }));
  const fetcher = vi.fn((_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(response(rows));
    const { id, on } = JSON.parse(String(init.body)) as { id: string; on: boolean };
    return Promise.resolve(response(rows.map(row => row.id === id ? { ...row, on } : row)));
  });
  vi.stubGlobal('fetch', fetcher);
  setMutationToken('d'.repeat(64));
  const posts = () => fetcher.mock.calls.flatMap(([, init]) => init?.method === 'POST' ? [JSON.parse(String(init.body))] : []);
  return { fetcher, posts, rows };
}

afterEach(() => { clearMutationToken(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([
  ['Launches', 'PAUSE', 'Stop all new launches?', 'Stop launches'],
  ['Publishing', 'PUBLISH_HOLD', 'Stop publishing PRs?', 'Stop publishing'],
])('confirms stopping %s and applies the response after one write', async (label, id, question, action) => {
  const { fetcher, posts, rows } = stubSwitches();
  render(<RunsSwitches />);
  const control = await screen.findByRole('switch', { name: label });
  fireEvent.click(control);

  const group = screen.getByRole('group', { name: `Confirm ${label}` });
  expect(within(group).getByText(`${question} Effect of ${id}.`)).toBeInTheDocument();
  expect(posts()).toEqual([]);
  expect(control).toHaveAttribute('aria-checked', 'true');
  expect(within(group).getByRole('button', { name: action })).toHaveFocus();

  let finish!: (value: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(within(group).getByRole('button', { name: action }));
  expect(posts()).toEqual([{ id, on: true }]);
  expect(group).not.toBeInTheDocument();
  expect(control).toHaveAttribute('aria-checked', 'true');
  await act(async () => finish(response(rows.map(row => row.id === id ? { ...row, on: true } : row))));
  expect(control).toHaveAttribute('aria-checked', 'false');
});

it.each(['Cancel', 'Escape'])('%s dismisses a confirmation without a write', async dismissal => {
  const { posts } = stubSwitches();
  render(<RunsSwitches />);
  const launches = await screen.findByRole('switch', { name: 'Launches' });
  fireEvent.click(launches);
  const group = screen.getByRole('group', { name: 'Confirm Launches' });
  if (dismissal === 'Escape') fireEvent.keyDown(group, { key: 'Escape' });
  else fireEvent.click(within(group).getByRole('button', { name: 'Cancel' }));

  expect(group).not.toBeInTheDocument();
  expect(posts()).toEqual([]);
  expect(launches).toHaveAttribute('aria-checked', 'true');
});

it.each([
  ['Launches', 'PAUSE', false],
  ['Queue', 'QUEUE_DISABLE', true],
] as const)('%s writes immediately when changing %s to %s', async (label, id, on) => {
  const { posts } = stubSwitches(on ? undefined : id);
  render(<RunsSwitches />);
  const control = await screen.findByRole('switch', { name: label });
  fireEvent.click(control);

  expect(posts()).toEqual([{ id, on }]);
  expect(screen.queryByRole('group', { name: /^Confirm / })).not.toBeInTheDocument();
  await waitFor(() => expect(control).toHaveAttribute('aria-checked', String(!on)));
});

it('disables read-only switches and dismisses any confirmation', async () => {
  const { posts } = stubSwitches();
  const { rerender } = render(<RunsSwitches readOnly />);
  const launches = await screen.findByRole('switch', { name: 'Launches' });
  expect(launches).toBeDisabled();
  fireEvent.click(launches);
  expect(screen.queryByRole('group', { name: /^Confirm / })).not.toBeInTheDocument();

  rerender(<RunsSwitches />);
  fireEvent.click(launches);
  const group = screen.getByRole('group', { name: 'Confirm Launches' });
  rerender(<RunsSwitches readOnly />);
  expect(group).not.toBeInTheDocument();
  rerender(<RunsSwitches />);
  expect(screen.queryByRole('group', { name: /^Confirm / })).not.toBeInTheDocument();
  expect(posts()).toEqual([]);
});

it.each(['stopped', 'absent'])('clears confirmation when a poll shows Launches is %s', async status => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { fetcher, posts, rows } = stubSwitches();
  render(<RunsSwitches />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Launches' }));
  const group = screen.getByRole('group', { name: 'Confirm Launches' });
  const refreshed = status === 'stopped'
    ? rows.map(row => row.id === 'PAUSE' ? { ...row, on: true } : row)
    : rows.filter(row => row.id !== 'PAUSE');
  fetcher.mockResolvedValueOnce(response(refreshed));

  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(group).not.toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(screen.getByRole('switch', { name: 'Launches' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByRole('group', { name: 'Confirm Launches' })).not.toBeInTheDocument();
  expect(posts()).toEqual([]);
});
