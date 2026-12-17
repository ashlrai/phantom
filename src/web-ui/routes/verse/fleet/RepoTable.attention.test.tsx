import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { SurfaceActions } from '../command/actions.js';
import { fleetLive } from '../command/fixtures.test-support.js';
import { RepoTable } from './RepoTable.js';

const NOW = Date.parse('2026-09-24T15:00:00Z');
const actions = { act: () => undefined, busy: false, error: null, clearError: () => undefined, readOnly: true, dialogs: null } as SurfaceActions;

function renderRepos(compact: boolean) {
  const live = fleetLive('live', NOW);
  const base = live.repos[0]!;
  const held = live.repos[2]!.holds[0]!;
  live.repos = [
    { ...base, repo: 'acme/alpha', lastMergeAt: '2026-09-24T13:00:00Z', openFleetPrs: 0 },
    { ...base, repo: 'acme/beta', lastMergeAt: '2026-09-23T14:00:00Z', openFleetPrs: 7 },
    { ...base, repo: 'acme/gamma', lastMergeAt: null, openFleetPrs: null, holds: [{ ...held, repo: 'acme/gamma', reason: 'Paused for review', landingId: null }] },
  ];
  render(<RepoTable read={{ value: live, available: true, reason: null }} actions={actions} now={NOW} compact={compact} />);
}

describe('RepoTable attention', () => {
  it('orders table rows by attention and explains held and quiet counts in the caption', () => {
    renderRepos(false);

    const table = screen.getByRole('table', { name: 'Enrolled repositories' });
    const headers = within(table).getAllByRole('rowheader');
    expect(headers.map((header) => header.textContent)).toEqual(['acme/gamma', 'acme/beta', 'acme/alpha']);
    expect(screen.getByText('3 enrolled · 1 held · 1 no merge in 24 h · stage is what the grant and rollout allow right now')).toBeInTheDocument();

    const [held, quiet, normal] = within(table).getAllByRole('row').slice(1);
    expect(held).toHaveAttribute('data-held');
    expect(held).not.toHaveAttribute('data-quiet');
    expect(quiet).toHaveAttribute('data-quiet');
    expect(within(quiet!).getByRole('cell', { name: /quiet 24 h\+/ })).toBeInTheDocument();
    expect(normal).not.toHaveAttribute('data-quiet');
  });

  it('orders compact cards by attention and shows Open PRs for every repo', () => {
    renderRepos(true);

    const cards = within(screen.getByRole('list')).getAllByRole('listitem');
    const expected = [
      ['acme/gamma', '—'],
      ['acme/beta', '7'],
      ['acme/alpha', '0'],
    ] as const;
    expect(cards).toHaveLength(expected.length);
    for (const [index, [repo, openPrs]] of expected.entries()) {
      const card = within(cards[index]!);
      expect(card.getByText(repo)).toBeInTheDocument();
      expect(card.getByText('Open PRs').nextElementSibling?.textContent).toBe(openPrs);
    }
    expect(cards[1]).toHaveAttribute('data-quiet');
    expect(within(cards[1]!).getByText(/quiet 24 h\+/)).toBeInTheDocument();
  });
});
