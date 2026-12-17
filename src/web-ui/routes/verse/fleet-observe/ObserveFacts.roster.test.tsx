import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ObserveSnapshot, SessionDetail } from '../../../../core/observe/types.js';
import { evictAll } from '../../../data/cache.js';
import { apiGet } from '../../../data/client.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { ObserveFacts } from './ObserveFacts.js';

vi.mock('../../../data/client.js', () => ({ apiGet: vi.fn() }));
vi.mock('../fleet/interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const detailA: SessionDetail = {
  schema: 'observe.human.v1', state: 'live', reason: 'Fake detail A.', sessionId: 'sess-fake-a',
  provider: 'fake-provider', task: 'fake-task', status: 'running', transcript: '/fake/transcript-a.jsonl',
};
const detailB: SessionDetail = { ...detailA, sessionId: 'sess-fake-b', reason: 'Fake detail B.', transcript: null };
const sessions: ObserveSnapshot['roster']['sessions'] = [detailA, detailB].map(({ sessionId }) => ({
  sessionId, provider: 'fake-provider', task: 'fake-task', status: 'running', role: null, claim: null, model: null, ageSeconds: null,
}));
const snapshot = {
  schema: 'observe.human.v1',
  resources: { counts: {}, items: [] },
  pulls: { repos: [] }, bottlenecks: { top: [] }, humans: { stepsRemaining: null, decisions: [] },
  roster: { sessions }, graph: { stages: [] },
};

function pendingDetail() {
  let resolve!: (value: SessionDetail) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<SessionDetail>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function renderRoster(a = Promise.resolve(detailA), b = Promise.resolve(detailB)) {
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/api/verse/observe') return snapshot;
    if (path === '/api/verse/observe/session?id=sess-fake-a') return a;
    if (path === '/api/verse/observe/session?id=sess-fake-b') return b;
    throw new Error(`Unexpected path: ${path}`);
  });
  render(<ObserveFacts visible />);
  const roster = within(await screen.findByRole('region', { name: 'Roster' }));
  return { roster, buttonA: roster.getByRole('button', { name: 'sess-fake-a' }), buttonB: roster.getByRole('button', { name: 'sess-fake-b' }) };
}

beforeEach(() => { evictAll(); });
afterEach(cleanup);

it('shows which session is loading and ignores an older response', async () => {
  const a = pendingDetail();
  const b = pendingDetail();
  const { roster, buttonA, buttonB } = await renderRoster(a.promise, b.promise);
  fireEvent.click(buttonA);
  expect(roster.getByRole('status')).toHaveTextContent('Reading sess-fake-a…');
  expect(buttonA).toHaveAttribute('aria-pressed', 'true');

  fireEvent.click(buttonB);
  expect(roster.getByRole('status')).toHaveTextContent('Reading sess-fake-b…');
  expect(buttonA).toHaveAttribute('aria-pressed', 'false');
  expect(buttonB).toHaveAttribute('aria-pressed', 'true');
  await act(async () => { b.resolve(detailB); });
  const region = roster.getByRole('region', { name: 'Session sess-fake-b' });
  expect(region).toHaveTextContent('sess-fake-b: live. Fake detail B. Transcript: unknown.');

  await act(async () => { a.resolve(detailA); });
  expect(roster.getByRole('region', { name: 'Session sess-fake-b' })).toBe(region);
  expect(roster.queryByText(/Fake detail A/)).not.toBeInTheDocument();
});

it('closes the detail and keeps it closed when an older request finishes', async () => {
  const a = pendingDetail();
  const { roster, buttonA, buttonB } = await renderRoster(a.promise);
  fireEvent.click(buttonA);
  fireEvent.click(buttonB);
  const region = await roster.findByRole('region', { name: 'Session sess-fake-b' });
  fireEvent.click(within(region).getByRole('button', { name: 'Close' }));
  expect(buttonB).toHaveAttribute('aria-pressed', 'false');
  expect(roster.queryByRole('region', { name: 'Session sess-fake-b' })).not.toBeInTheDocument();

  await act(async () => { a.resolve(detailA); });
  expect(roster.queryByRole('region', { name: /^Session / })).not.toBeInTheDocument();
});

it('opens the interject dialog with a prefill that omits the transcript path', async () => {
  const { roster, buttonA } = await renderRoster();
  fireEvent.click(buttonA);
  const region = await roster.findByRole('region', { name: 'Session sess-fake-a' });
  expect(region).toHaveTextContent('/fake/transcript-a.jsonl');
  fireEvent.click(within(region).getByRole('button', { name: 'Tell the leaders about session sess-fake-a' }));
  expect(openInterjectDialog).toHaveBeenCalledExactlyOnceWith({
    prefill: 'Re session sess-fake-a (fake-provider, task fake-task): live. Fake detail A. ',
  });
  expect(vi.mocked(openInterjectDialog).mock.calls[0]?.[0]?.prefill).not.toContain(detailA.transcript);
});

it('shows the unknown detail only when the selected session cannot be read', async () => {
  const a = pendingDetail();
  const b = pendingDetail();
  const { roster, buttonA, buttonB } = await renderRoster(a.promise, b.promise);
  fireEvent.click(buttonA);
  fireEvent.click(buttonB);
  await act(async () => { a.reject(new Error('Fake failure A')); });
  expect(roster.getByRole('status')).toHaveTextContent('Reading sess-fake-b…');
  expect(roster.queryByText(/could not be read/)).not.toBeInTheDocument();

  await act(async () => { b.reject(new Error('Fake failure B')); });
  const region = roster.getByRole('region', { name: 'Session sess-fake-b' });
  expect(region).toHaveTextContent('sess-fake-b: unknown. The session could not be read. Transcript: unknown.');
  expect(roster.queryByRole('region', { name: 'Session sess-fake-a' })).not.toBeInTheDocument();
});
