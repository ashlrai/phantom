import { describe, expect, it } from 'vitest';
import { parseCoordinationBoardFilters, projectCoordinationBoard } from '../src/core/fleet/coordination-board-view.js';
import type { FleetBoard } from '../src/core/fleet/coordination.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const board: FleetBoard = {
  schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 2,
  claims: [
    { id: 'c1', repo: 'Org/Repo', task: 'fix flaky test', agent: 'claude', claimedAt: 1000, expiresAt: 9000 },
    { id: 'c2', repo: 'org/other', task: 'docs', agent: 'codex', claimedAt: 2000, expiresAt: 9000 },
  ],
  messages: [
    { id: 'm1', from: 'claude', to: 'all', body: 'Heads   UP', at: 1500, expiresAt: 9000 },
    { id: 'm2', from: 'codex', to: 'claude', body: 'ack', at: 2500, expiresAt: 9000 },
  ],
  proposals: [
    { id: 'p1', repo: 'Org/Repo', task: 'cleanup', to: 'codex', at: 1800, expiresAt: 9000, executionAuthorized: false },
  ],
};
const ids = (b: FleetBoard) => [b.claims.map((c) => c.id), b.messages.map((m) => m.id), b.proposals.map((p) => p.id)];
const parse = (input: Parameters<typeof parseCoordinationBoardFilters>[0]) => {
  const r = parseCoordinationBoardFilters(input, NOW);
  if (!r.ok) throw new Error('expected ok');
  return r.filters;
};

describe('coordination board filters', () => {
  it('rejects malformed labels, repos, empty needles and unparseable windows', () => {
    for (const bad of [{ from: 'a b' }, { to: '' }, { excludeFrom: '-x' }, { repo: 'norepo' }, { contains: '  ' }, { since: 'yesterday-ish' }, { id: 'a', claim: 'b' }]) {
      expect(parseCoordinationBoardFilters(bad, NOW)).toEqual({ ok: false });
    }
  });

  it('returns the very same board when nothing is filtered', () => {
    expect(projectCoordinationBoard(board)).toBe(board);
    expect(projectCoordinationBoard(board, parse({}))).toBe(board);
  });

  it('never turns an unknown board into a verified-empty one', () => {
    const unknown: FleetBoard = { ...board, state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null };
    expect(projectCoordinationBoard(unknown, parse({ from: 'claude' }))).toBe(unknown);
  });

  it('applies each dimension only to the row kinds that carry it', () => {
    expect(ids(projectCoordinationBoard(board, parse({ from: 'claude' })))).toEqual([[], ['m1'], []]);
    expect(ids(projectCoordinationBoard(board, parse({ to: 'codex' })))).toEqual([[], [], ['p1']]);
    expect(ids(projectCoordinationBoard(board, parse({ agent: 'codex' })))).toEqual([['c2'], [], []]);
    // repo is case-insensitive and drops messages, which record no repo
    expect(ids(projectCoordinationBoard(board, parse({ repo: 'ORG/repo' })))).toEqual([['c1'], [], ['p1']]);
    // excludeFrom drops that sender's messages but leaves sender-less rows listed
    expect(ids(projectCoordinationBoard(board, parse({ excludeFrom: 'claude' })))).toEqual([['c1', 'c2'], ['m2'], ['p1']]);
  });

  it('applies a [since, before) window and a whitespace/case-folded needle', () => {
    expect(ids(projectCoordinationBoard(board, parse({ since: '1500', before: '2000' })))).toEqual([[], ['m1'], ['p1']]);
    expect(ids(projectCoordinationBoard(board, parse({ contains: 'heads up' })))).toEqual([[], ['m1'], []]);
    expect(ids(projectCoordinationBoard(board, parse({ id: 'p1' })))).toEqual([[], [], ['p1']]);
  });

  it('keeps the expired-claim count and does not mutate the input board', () => {
    const out = projectCoordinationBoard(board, parse({ agent: 'claude' }));
    expect(out.expiredClaims).toBe(2);
    expect(board.claims).toHaveLength(2);
  });
});
