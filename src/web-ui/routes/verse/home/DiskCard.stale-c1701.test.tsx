import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorktreesReport } from '../../../../core/fleet/worktrees.js';
import { mockViewport, type ViewportMock } from '../shell/viewport.test-support.js';
import { DiskCard } from './DiskCard.js';

const state = vi.hoisted(() => ({ read: { status: 'success', data: undefined as unknown, error: undefined as Error | undefined, updatedAt: null as number | null } }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => vi.fn() }));

const REPORT: WorktreesReport = {
  schema: 'worktrees.v1', generatedAt: '2026-11-17T12:00:00.000Z', sourcesOk: true, warnAt: 4,
  counts: { total: 6, safe: 3, live: 1, merged: 2, empty: 1, open: 2, kept: 0, unknown: 0 },
  reclaimableBytes: 2_000_000, reclaimableComplete: true, mode: 'list', rows: [],
};
const GOOD_READ = { status: 'success', data: REPORT, error: undefined, updatedAt: Date.parse('2026-11-17T12:01:00.000Z') };
let viewport: ViewportMock | null = null;
const show = (read: typeof state.read) => {
  viewport = mockViewport(390); state.read = read;
  return render(<DiskCard />);
};
afterEach(() => { cleanup(); viewport?.restore(); viewport = null; });

it('offers the remove command after a successful first read', () => {
  show(GOOD_READ);
  const card = within(screen.getByRole('region', { name: 'Disk' }));
  expect(card.queryByRole('status')).toBeNull();
  expect(card.getByText('phm worktrees --reap --apply').tagName).toBe('CODE');
});

it('keeps cached counts but hides the remove command after a failed refresh', () => {
  const view = show(GOOD_READ);
  state.read = { ...GOOD_READ, status: 'error', error: new Error('HTTP 503') };
  view.rerender(<DiskCard />);
  const card = within(screen.getByRole('region', { name: 'Disk' }));
  const note = card.getByRole('status');
  expect(note.textContent).toBe('Refresh failed; showing the last worktree counts, which may be stale. Last successful update: 2026-11-17T12:01:00.000Z.');
  expect(note.querySelector('time')?.getAttribute('datetime')).toBe('2026-11-17T12:01:00.000Z');
  expect(card.getByText('6 job worktrees, over the warning level of 4.')).toBeTruthy();
  expect(card.getByText('Safe to remove: 3 (2 MB).')).toBeTruthy();
  expect(card.getByText('phm worktrees --reap --plan')).toBeTruthy();
  expect(card.queryByText('phm worktrees --reap --apply')).toBeNull();
  expect(card.getByText('Refresh the card before removing anything.')).toBeTruthy();
});

it('shows the existing unknown message when the first read fails', () => {
  show({ status: 'error', data: undefined, error: new Error('HTTP 503'), updatedAt: null });
  const card = within(screen.getByRole('region', { name: 'Disk' }));
  expect(card.getByText('Unknown: the worktree list could not be read.')).toBeTruthy();
  expect(card.queryByRole('status')).toBeNull();
});

it('reports an unavailable update time when an error accompanies cached data', () => {
  show({ ...GOOD_READ, error: new Error('HTTP 503'), updatedAt: null });
  const card = within(screen.getByRole('region', { name: 'Disk' }));
  expect(card.getByRole('status').textContent).toContain('Last successful update: time unavailable.');
  expect(card.queryByText('phm worktrees --reap --apply')).toBeNull();
});
