import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { openInterjectDialog } from './interject-dialog-store.js';
import { RunsLanesCard } from './RunsLanesCard.js';
import type { RunsLanes } from './runs-lanes-model.js';

const state = vi.hoisted(() => ({ data: null as RunsLanes | null, status: 'success', error: null as Error | null, now: 0 }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state }));
vi.mock('../autonomy/use-ticker.js', () => ({ useNow: () => state.now }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const base = { running: 0, target: 0, queued: 3, held: false, heldReason: null, tokensLastHour: null, merged24h: null, mergeRate24h: null };
const report: RunsLanes = {
  generatedAt: '2026-10-31T12:00:40Z',
  lastTick: '2026-10-31T12:00:00Z',
  paused: false,
  switches: [],
  sources: { runsDir: 'healthy' },
  lanes: [
    { ...base, lane: 'codex-cmp', held: true, heldReason: 'usage_limit', queued: 4 },
    { ...base, lane: 'claude-api' },
    { ...base, lane: 'normal', running: 2, target: 4, queued: 2 },
    { ...base, lane: 'idle', target: 1, queued: 0 },
  ],
};

beforeEach(() => {
  state.data = report;
  state.error = null;
  state.now = Date.parse(report.generatedAt);
});

it('offers Tell the leaders only on held and saturated lanes and prefills the dialog', () => {
  render(<RunsLanesCard />);
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about lane/ })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Tell the leaders about lane normal' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Tell the leaders about lane idle' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about lane codex-cmp' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({
    prefill: 'Lane codex-cmp is held (usage_limit) with 4 queued, 0 of 0 running. Please re-route or confirm the hold.',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about lane claude-api' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({
    prefill: 'Lane claude-api has 3 queued and target 0, so nothing launches. Please raise its target or move the work.',
  });
});

it.each([
  ['late', '2026-10-31T11:55:00Z'],
  ['stale', '2026-10-31T11:30:00Z'],
  ['unknown', null],
])('hides the buttons when the tick is %s', (_level, lastTick) => {
  const { rerender } = render(<RunsLanesCard />);
  expect(screen.getAllByRole('button', { name: /^Tell the leaders/ })).toHaveLength(2);
  state.data = { ...report, lastTick };
  rerender(<RunsLanesCard />);
  expect(screen.getByRole('table')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Tell the leaders/ })).not.toBeInTheDocument();
});

it('hides the buttons after a refresh error even when the retained tick is fresh', () => {
  state.error = new Error('offline');
  render(<RunsLanesCard />);
  expect(screen.getByRole('table')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Tell the leaders/ })).not.toBeInTheDocument();
});
