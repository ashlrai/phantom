import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SlackBridgeLine } from './SlackBridgeLine.js';

const state = vi.hoisted(() => ({ data: {} as Record<string, unknown>, status: 'success' }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));

const view = (journal: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  v: 1, at: '2026-01-02T03:04:05Z', configState: 'ok', slackSection: 'ok', ready: true, botTokenRefSet: true, appTokenRefSet: true,
  topics: ['a'], slackIdentities: 1, confirmedByMason: true, journal: { state: 'ok', lastAt: null, ...journal },
  transport: 'unknown', next: null, ...over,
});

it('warns when every message was ignored', () => {
  state.data = view({ ingested: 0, ignored: 2 });
  render(<SlackBridgeLine />);
  const line = screen.getByTestId('slack-journal-line');
  expect(line).toHaveTextContent('All 2 Slack messages were ignored · none reached the fleet');
  expect(line).toHaveAttribute('data-tone', 'warn');
});

it('shows taken-in counts for a healthy journal', () => {
  state.data = view({ ingested: 3, ignored: 1 });
  render(<SlackBridgeLine />);
  expect(screen.getByTestId('slack-journal-line')).toHaveTextContent('3 taken in · 1 ignored');
});

it('renders no journal line when the bridge is not set up', () => {
  state.data = view({ ingested: 0, ignored: 2 }, { configState: 'missing', slackSection: 'absent', ready: false });
  render(<SlackBridgeLine />);
  expect(screen.queryByTestId('slack-journal-line')).toBeNull();
});
