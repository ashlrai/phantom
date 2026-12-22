import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { narrowSlackTrace } from './slack-trace-model.js';

const h = vi.hoisted(() => ({ data: null as unknown }));
vi.mock('../../../data/hooks.js', () => ({
  useQuery: () => ({ data: h.data, status: 'error' }),
  useRefetch: () => vi.fn(),
}));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));

import { SlackTraceBody, SlackTraceCard } from './SlackTraceCard.js';

afterEach(cleanup);
const NOW = Date.parse('2026-11-15T12:00:00Z');
const raw = {
  asOf: '2026-11-15T11:50:00.000Z',
  rows: [{ at: '2026-11-15T11:00:00.000Z', channelId: 'C00000000', threadTs: '1700000000.000101', messageTs: '1700000000.000101', ingress: 'posted', outcome: 'answered', replyTs: '1700000001.000200' }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' }, truncated: false };
const view = () => narrowSlackTrace(raw)!;

it('stale: notice names the as-of time and rows stay', () => {
  render(<SlackTraceBody view={view()} nowMs={NOW} stale />);
  const note = screen.getByText(/Slack request trace could not be refreshed\. Showing the reading from .+\./);
  expect(note).toHaveAttribute('role', 'status');
  expect(screen.getByText('ANSWERED')).toBeInTheDocument();
});

it('stale with a non-date asOf says last reading', () => {
  render(<SlackTraceBody view={{ ...view(), asOf: 'unknown' }} nowMs={NOW} stale />);
  expect(screen.getByText(/Showing the last reading\./)).toBeInTheDocument();
});

it('not stale: no notice', () => {
  render(<SlackTraceBody view={view()} nowMs={NOW} />);
  expect(screen.queryByText(/could not be refreshed/)).toBeNull();
});

it('card: a failed refresh over existing data shows the notice', () => {
  h.data = view();
  render(<SlackTraceCard visible nowMs={NOW} />);
  expect(screen.getByText(/could not be refreshed/)).toBeInTheDocument();
  expect(screen.getByText('ANSWERED')).toBeInTheDocument();
});
