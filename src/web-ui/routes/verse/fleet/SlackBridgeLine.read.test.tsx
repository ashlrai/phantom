import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SlackBridgeLine } from './SlackBridgeLine.js';
import { ApiError } from '../../../data/client.js';

const state = vi.hoisted(() => ({ data: undefined as unknown, status: 'success', error: undefined as unknown, updatedAt: null as number | null }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));

const view = {
  v: 1, at: '2026-01-02T03:04:05Z', configState: 'ok', slackSection: 'ok', ready: true, botTokenRefSet: true, appTokenRefSet: true,
  topics: ['a'], slackIdentities: 1, confirmedByMason: true, journal: { state: 'ok', lastAt: null },
  transport: 'unknown', next: null,
};
const set = (over: Partial<typeof state>) => Object.assign(state, { data: undefined, status: 'success', error: undefined, updatedAt: null }, over);

it('says the status is unreadable on a failure with no data', () => {
  set({ status: 'error', error: new Error('boom') });
  render(<SlackBridgeLine />);
  expect(screen.getByTestId('slack-read-note')).toHaveTextContent('Slack bridge status unreadable');
});

it('still renders nothing for a 404', () => {
  set({ status: 'error', error: new ApiError('nope', 404, '/api/fleet/slack-bridge') });
  const { container } = render(<SlackBridgeLine />);
  expect(container).toBeEmptyDOMElement();
});

it('keeps the reading and says the refresh failed', () => {
  set({ status: 'error', error: new Error('boom'), data: view, updatedAt: Date.now() - 60_000 });
  render(<SlackBridgeLine />);
  expect(screen.getAllByRole('status')[0]).toBeInTheDocument();
  expect(screen.getByTestId('slack-read-note')).toHaveTextContent('last refresh failed');
});

it('adds no note for a fresh success', () => {
  set({ data: view, updatedAt: Date.now() });
  render(<SlackBridgeLine />);
  expect(screen.queryByTestId('slack-read-note')).toBeNull();
});
