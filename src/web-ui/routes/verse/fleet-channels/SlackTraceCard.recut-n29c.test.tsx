import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { SlackTraceBody } from './SlackTraceCard.js';
import { narrowSlackTrace } from './slack-trace-model.js';

const now = Date.parse('2026-11-29T15:00:00Z');
const threadTs = '1234567890.000100';
const unmatchedThread = '1234567890.000200';
const view = narrowSlackTrace({
  asOf: '2026-11-29T15:00:00Z',
  truncated: false,
  counts: { total: 2, answered: 2 },
  sources: { journal: 'ok', sends: 'ok' },
  rows: [threadTs, unmatchedThread].map((thread) => ({
    at: '2026-11-29T14:00:00Z',
    channelId: 'CFAKE',
    threadTs: thread,
    ingress: 'posted',
    outcome: 'answered',
    replyTs: null,
  })),
})!;
const item = {
  id: 'fake-work-item',
  channel: 'slack',
  channelRef: `TFAKE/CFAKE/${threadTs}`,
  state: 'RUNNING',
  owner: 'fake-owner',
};
const board = { inbox: 'ok', items: [item] };

it('shows work attribution and absence only if the board is explicitly complete', () => {
  const { rerender } = render(<SlackTraceBody view={view} nowMs={now} board={{ ...board, truncated: false }} />);
  const matchedRow = within(screen.getByRole('row', { name: (name) => name.includes(threadTs) }));
  const unmatchedRow = within(screen.getByRole('row', { name: (name) => name.includes(unmatchedThread) }));
  expect(matchedRow.getByRole('cell', { name: 'RUNNING · fake-owner' })).toBeInTheDocument();
  expect(unmatchedRow.getByRole('cell', { name: 'no work item' })).toBeInTheDocument();

  for (const partialBoard of [{ ...board, truncated: true }, board]) {
    rerender(<SlackTraceBody view={view} nowMs={now} board={partialBoard} />);
    expect(matchedRow.getByRole('cell', { name: 'unknown' })).toBeInTheDocument();
    expect(unmatchedRow.getByRole('cell', { name: 'unknown' })).toBeInTheDocument();
  }
});

it('shows ambiguity for two visible matches even on a truncated board', () => {
  const items = [item, { ...item, id: 'fake-second-item', owner: 'fake-second-owner' }];
  render(<SlackTraceBody view={view} nowMs={now} board={{ inbox: 'ok', truncated: true, items }} />);
  const matchedRow = within(screen.getByRole('row', { name: (name) => name.includes(threadTs) }));
  expect(matchedRow.getByRole('cell', { name: 'ambiguous (2 items)' })).toBeInTheDocument();
});
