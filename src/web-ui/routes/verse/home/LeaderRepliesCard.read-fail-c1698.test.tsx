import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LeaderRepliesV1 } from '../../../../core/fleet/mason-outbox.js';
import { ApiError } from '../../../data/client.js';
import { LeaderRepliesCard } from './LeaderRepliesCard.js';

const state = vi.hoisted(() => ({ read: { status: 'success', data: undefined as unknown, error: undefined as Error | undefined } }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => vi.fn() }));

const good: LeaderRepliesV1 = { schema: 'leader.replies.v1', version: 1, sourceState: 'healthy', replies: [{ at: '2026-11-17 10:00', text: 'Queue is moving.', source: 'plan-log' }], entries: [] };
afterEach(cleanup);

describe('From your leader card when the read fails', () => {
  it('says replies are unavailable after a failed first read', () => {
    state.read = { status: 'error', data: undefined, error: new Error('HTTP 503') };
    render(<LeaderRepliesCard />);
    const note = screen.getByRole('status');
    expect(note.textContent).toBe('Leader replies are unavailable right now. Try again.');
    expect(note.hasAttribute('data-unknown')).toBe(true);
    expect(screen.getByRole('region', { name: 'From your leader' })).toBeTruthy();
  });

  it('renders nothing when the server has no such route (404)', () => {
    state.read = { status: 'error', data: undefined, error: new ApiError('not found', 404, '/x') };
    const { container } = render(<LeaderRepliesCard />);
    expect(container.innerHTML).toBe('');
  });

  it('keeps the last replies and notes a failed refresh', () => {
    state.read = { status: 'error', data: good, error: new Error('HTTP 500') };
    render(<LeaderRepliesCard />);
    expect(screen.getByText('Queue is moving.')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Refresh failed; showing the last replies, which may be stale.');
  });

  it('says "No replies yet." for a healthy empty report', () => {
    state.read = { status: 'success', data: { ...good, replies: [] }, error: undefined };
    render(<LeaderRepliesCard />);
    expect(screen.getByRole('status').textContent).toBe('No replies yet.');
  });
});
