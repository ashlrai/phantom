import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RunsLanesCard } from './RunsLanesCard.js';
import { openInterjectDialog } from './interject-dialog-store.js';

const state = vi.hoisted(() => ({ data: {} as unknown, status: 'success', error: null as unknown }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const base = { running: 0, target: 0, queued: 3, held: false, heldReason: null, tokensLastHour: null, merged24h: null, mergeRate24h: null };
const lanes = [
  { ...base, lane: 'fake-held', held: true, heldReason: 'fake_limit' },
  { ...base, lane: 'fake-draining', running: 2, target: 4, queued: 2 },
  { ...base, lane: 'fake-saturated', queued: 6 },
];
const report = { v: 1, generatedAt: '2026-10-31T12:00:40Z', lastTick: '2026-10-31T12:00:00Z', paused: false, switches: [], sources: { runsDir: 'healthy' }, lanes };
beforeEach(() => { vi.clearAllMocks(); state.data = report; state.error = null; });

it('offers Tell the leaders only on held and saturated lanes and prefills the dialog', () => {
  render(<RunsLanesCard />);
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about lane/ })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Tell the leaders about lane fake-draining' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about lane fake-held' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: 'Re lane fake-held: held (fake_limit), 0 / 0 running, 3 queued. ' });
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about lane fake-saturated' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: 'Re lane fake-saturated: 6 queued but target 0, nothing can start. ' });
});
it('hides the buttons while the rows are from the last good read', () => {
  state.error = new Error('offline');
  render(<RunsLanesCard />);
  expect(screen.getByRole('table')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Tell the leaders/ })).not.toBeInTheDocument();
});
