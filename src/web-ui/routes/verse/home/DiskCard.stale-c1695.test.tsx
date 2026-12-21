import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorktreesReport } from '../../../../core/fleet/worktrees.js';
import { mockViewport, type ViewportMock } from '../shell/viewport.test-support.js';
import { DiskCard } from './DiskCard.js';

const state = vi.hoisted(() => ({ read: { status: 'success', data: undefined as unknown, updatedAt: undefined as number | undefined } }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => vi.fn() }));

const UPDATED_AT = '2026-11-17T12:00:00.000Z';
const REPORT: WorktreesReport = {
  schema: 'worktrees.v1', generatedAt: UPDATED_AT, sourcesOk: true, warnAt: 40,
  counts: { total: 540, safe: 412, live: 9, merged: 300, empty: 130, open: 80, kept: 6, unknown: 15 },
  reclaimableBytes: 612_400_000_000, reclaimableComplete: true, mode: 'list', rows: [],
};
let viewport: ViewportMock | null = null;
const show = (status: string, data: unknown, updatedAt?: number) => {
  viewport = mockViewport(390);
  state.read = { status, data, updatedAt };
  return render(<DiskCard />);
};
afterEach(() => { cleanup(); viewport?.restore(); viewport = null; });

it('offers the removal command for a current successful report', () => {
  show('success', REPORT, Date.parse(UPDATED_AT));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('phm worktrees --reap --apply')).toBeTruthy();
});

it('labels retained counts as stale after a refresh failure and hides the removal command', () => {
  show('error', REPORT, Date.parse(UPDATED_AT));
  const warning = screen.getByRole('status');
  expect(warning.textContent).toContain('may be stale');
  expect(warning.textContent).toContain(UPDATED_AT);
  expect(warning.querySelector('time')?.getAttribute('datetime')).toBe(UPDATED_AT);
  expect(screen.getByText('540 job worktrees, over the warning level of 40.')).toBeTruthy();
  expect(screen.getByText('Safe to remove: 412 (612.4 GB).')).toBeTruthy();
  expect(screen.getByText('phm worktrees --reap --plan')).toBeTruthy();
  expect(screen.queryByText('phm worktrees --reap --apply')).toBeNull();
});

it('keeps the unknown state when the first read fails', () => {
  show('error', undefined);
  expect(screen.getByText('Unknown: the worktree list could not be read.')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
});

it('reports an unavailable update time when the stale report has no timestamp', () => {
  show('error', REPORT);
  expect(screen.getByRole('status').textContent).toContain('time unavailable');
});
