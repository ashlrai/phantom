import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { SectionVisibilityProvider } from '../shell/section-visibility.js';
import { resetActivityForTest } from '../shell/useActivity.js';
import { stubSurfaceFetch } from './fetch-stub.test-support.js';
import { RunsNowRow } from './RunsNowRow.js';

const now = Date.parse('2026-01-01T12:00:00Z');
const fixture = (generatedAt: string) => ({
  v: 1, generatedAt, workers: [{ job: 'a' }, { job: 'b' }],
  mergesLastHour: { count: 3 }, codexPersonal: { usedPct: 64, resetsAt: null, asOf: null },
  leaders: [{ label: 'a', ageSeconds: 240 }], sources: { workers: 'healthy', merges: 'healthy', codex: 'healthy' },
});
const row = (clock = now) => <SectionVisibilityProvider visible><RunsNowRow now={clock} /></SectionVisibilityProvider>;
const generated = (ageMs: number) => new Date(now - ageMs).toISOString();
beforeEach(() => { evictAll(); resetActivityForTest(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('shows a fresh snapshot age without a status announcement', async () => {
  stubSurfaceFetch({ routes: { '/api/verse/fleet/runs': fixture(generated(30_000)) } });
  render(row());
  const age = await screen.findByTestId('runs-now-read-age');
  expect(age).toHaveTextContent('as of 30 sec ago');
  expect(age).not.toHaveAttribute('role');
  expect(screen.getByRole('group', { name: /Numbers as of 30 sec ago\./ })).toBeInTheDocument();
});

it('announces a stale snapshot', async () => {
  stubSurfaceFetch({ routes: { '/api/verse/fleet/runs': fixture(generated(300_000)) } });
  render(row());
  expect(await screen.findByRole('status')).toHaveTextContent('as of 5 min ago');
});

it('retains the KPIs and reports a failed poll until the next successful read', async () => {
  vi.useFakeTimers();
  const { fetchMock } = stubSurfaceFetch({ routes: { '/api/verse/fleet/runs': fixture(generated(0)) } });
  const view = render(row());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByTestId('runs-now-read-age')).toHaveTextContent('as of 0 sec ago');

  fetchMock.mockImplementationOnce(async () => new Response('{}', { status: 500 }));
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  view.rerender(row(now + 10_000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('status')).toHaveTextContent('last refresh failed · showing as of 10 sec ago');
  const group = screen.getByRole('group', { name: /2 workers, 3 merged last hour, personal Codex 64% used, 1 leader pass.*Numbers last refresh failed/ });
  expect(within(group).getByText('64%')).toBeInTheDocument();
  expect(group.querySelectorAll('[data-stat-tile]')).toHaveLength(4);

  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(screen.getByTestId('runs-now-read-age')).toHaveTextContent('as of 10 sec ago');
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('omits the read age for legacy snapshots with unparseable timestamps', async () => {
  stubSurfaceFetch({ routes: { '/api/verse/fleet/runs': fixture('now') } });
  render(row());
  expect(await screen.findByRole('group', { name: 'Right now: 2 workers, 3 merged last hour, personal Codex 64% used, 1 leader pass (newest 4 min ago).' })).toBeInTheDocument();
  expect(screen.queryByTestId('runs-now-read-age')).not.toBeInTheDocument();
});
