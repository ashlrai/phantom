import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalsList } from '../../../../core/fleet/approvals.js';
import { ApiError } from '../../../data/client.js';
import { ApprovalsCard } from './ApprovalsCard.js';

const state = vi.hoisted(() => ({
  read: { status: 'success', data: undefined as unknown, error: undefined as unknown },
  post: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => state.refetch }));
vi.mock('../../../data/client.js', async original => ({ ...await original<typeof import('../../../data/client.js')>(), apiPost: state.post }));

const LIST: ApprovalsList = {
  schema: 'approvals.asks.v1', asOf: '2026-11-17T15:00:00.000Z', ledger: 'available', count: 2, expired: 0, approvals: [
    { id: 'nm-3f2a00000001', ref: '3f2a', number: null, kind: 'device', question: 'Approve the fake-device sign-in', options: ['yes', 'no', 'later'],
      askedBy: null, created: '2026-11-17T14:00:00.000Z', ageSeconds: 3600, expires: null },
    { id: 'nm-b7c100000002', ref: '3', number: 3, kind: 'approval', question: 'Use the example credit on the fake plan?', options: ['use it', 'not now'],
      askedBy: 'claude', created: null, ageSeconds: null, expires: '2026-11-17T17:00:00.000Z' },
  ],
};
const UNKNOWN = 'Decisions are unknown: the read failed. Retrying.';
const STALE = 'Decisions could not refresh. Showing the last reading.';
const show = (read: { status: string; data: unknown; error?: unknown }) => {
  state.read = { error: undefined, ...read };
  return render(<ApprovalsCard />);
};
afterEach(() => cleanup());

describe('Decisions card when its read fails', () => {
  it('says unknown, with no buttons, when the first read fails', () => {
    show({ status: 'error', data: undefined, error: new Error('fake network down') });
    const card = within(screen.getByRole('region', { name: 'Decisions' }));
    expect(card.getByText(UNKNOWN)).toBeTruthy();
    expect(card.queryAllByRole('button')).toHaveLength(0);
  });

  it('stays hidden when an older server has no route (404)', () => {
    const view = show({ status: 'error', data: undefined, error: new ApiError('fake not found', 404, '/fake') });
    expect(view.container.innerHTML).toBe('');
  });

  it('stays hidden while the first read is loading', () => {
    const view = show({ status: 'loading', data: undefined });
    expect(view.container.innerHTML).toBe('');
  });

  it('keeps the rows and buttons and says the refresh failed', () => {
    show({ status: 'error', data: LIST, error: new Error('fake') });
    expect(screen.getByText(STALE)).toBeTruthy();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Yes', 'No', 'Later', 'Use it', 'Not now']);
  });

  it('shows no refresh warning after a good read', () => {
    show({ status: 'success', data: LIST });
    expect(screen.queryByText(STALE)).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });
});
