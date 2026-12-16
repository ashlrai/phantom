import { expect, it } from 'vitest';
import type { ObserveRosterRow } from './observe-model.js';
import { isBlockedRow, rosterSummary } from './roster-summary.js';

function row(id: string, over: Partial<ObserveRosterRow> = {}): ObserveRosterRow {
  return { provider: 'p', sessionId: id, title: null, state: 'running', ownership: 'job-1', claims: 0, lastActivity: null, blockers: '', ...over };
}

it('has no text for an empty roster', () => {
  expect(rosterSummary([])).toEqual({ total: 0, blocked: 0, ownerUnknown: 0, text: null });
});

it('shows only the count when nothing is blocked and all are owned', () => {
  expect(rosterSummary([row('a'), row('b'), row('c')]).text).toBe('3 sessions');
});

it('uses the singular for one session', () => {
  expect(rosterSummary([row('a')]).text).toBe('1 session');
});

it('counts blocked and owner-unknown rows', () => {
  const rows = [row('a', { blockers: 'waiting on review' }), row('b', { blockers: 'x; y', ownership: null }), row('c'), row('d')];
  expect(rosterSummary(rows)).toEqual({ total: 4, blocked: 2, ownerUnknown: 1, text: '4 sessions · 2 blocked · 1 owner unknown' });
});

it('does not treat whitespace-only blockers as blocked', () => {
  expect(isBlockedRow(row('a', { blockers: '  \t ' }))).toBe(false);
  expect(rosterSummary([row('a', { blockers: '   ' })]).text).toBe('1 session');
});
