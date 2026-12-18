import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { SlackItemLadderTable } from './SlackItemLadder.js';
import type { LadderRow } from './slack-item-ladder.js';
import { slackRowTellPrefill } from './slack-ladder-tell.js';

vi.mock('../fleet/interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const row = (label: string, o: Partial<LadderRow>): LadderRow => ({
  threadLabel: label, firstSeenIso: '2026-01-01T10:00:00.000Z', state: 'RECEIVED', owner: 'unknown',
  evidence: 'none', asOf: '2026-01-01T11:00:00.000Z', stale: false, ...o });
const blocked = row('1700000000.000100', { state: 'BLOCKED', owner: 'agent-a', evidence: 'claim-1' });
const rows = [blocked, row('1700000000.000200', {}), row('1700000000.000300', { state: 'VERIFIED', owner: 'agent-a', evidence: 'PR #9001' })];

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('offers Tell the leaders on only the blocked and unowned rows and opens the dialog with the prefill', () => {
  render(<SlackItemLadderTable rows={rows} nowMs={NOW} />);
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about Slack thread/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about Slack thread 1700000000.000100' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: 'Re Slack thread 1700000000.000100: BLOCKED, owner agent-a, evidence claim-1, as of 1h ago. ' });
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about Slack thread 1700000000.000200' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: slackRowTellPrefill(rows[1]!, NOW) });
});

it('drops the RECEIVED button but keeps the BLOCKED one when returns are unknown', () => {
  render(<SlackItemLadderTable rows={rows} nowMs={NOW} returnsKnown={false} />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Tell the leaders about Slack thread 1700000000.000100' })).toBeInTheDocument();
});
