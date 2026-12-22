import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { narrowClaimNotices } from './claim-notices-model.js';
import { ClaimNoticesBody } from './ClaimNoticesCard.js';

afterEach(cleanup);
const NOW = Date.parse('2026-11-14T12:00:00Z');
const NOTICE = 'Slack thread notices could not be refreshed. Showing the last reading.';
const raw = (over: object = {}) => ({ v: 1, source: 'ok', bindings: 1,
  sent: { total: 1, recent: [{ claimId: 'claim-fake-sent', state: 'sent', delivery: 'slack-sent', at: NOW - 30_000 }] },
  delivery: { sendStore: 'ok', slackSent: 1, noReceipt: 0, unknown: 0 },
  pending: [], slackConfigured: true,
  unbound: { state: 'known', total: 1, rows: [
    { claimId: 'claim-fake-b', repo: 'fake-org/fake-repo', agent: 'fake-agent', claimedAt: NOW - 60_000 }] },
  ...over });
const view = (over?: object) => narrowClaimNotices(raw(over))!;

it('stale: shows the notice, keeps rows and the command, hides Bind', () => {
  render(<ClaimNoticesBody view={view()} nowMs={NOW} stale />);
  expect(screen.getByText(NOTICE)).toBeInTheDocument();
  expect(screen.getByText('claim-fake-sent')).toBeInTheDocument();
  expect(screen.getByText('ashlr fleet claim-bind claim-fake-b --repo fake-org/fake-repo --thread <threadKey>')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Bind' })).toBeNull();
});

it('not stale: no notice and Bind is offered', () => {
  render(<ClaimNoticesBody view={view()} nowMs={NOW} />);
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.getByRole('button', { name: 'Bind' })).toBeInTheDocument();
});

it('stale with an unreadable source shows both notices', () => {
  render(<ClaimNoticesBody view={view({ source: 'unreadable' })} nowMs={NOW} stale />);
  expect(screen.getByText(NOTICE)).toBeInTheDocument();
  expect(screen.getByText('Claim-notice state is unreadable; counts are unknown.')).toBeInTheDocument();
});
