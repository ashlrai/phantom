import { expect, it } from 'vitest';
import type { ObserveRosterRow } from './observe-model.js';
import { rosterBlockedTellLabel, rosterBlockedTellPrefill } from './roster-tell.js';

const row = (over: Partial<ObserveRosterRow> = {}): ObserveRosterRow => ({
  provider: 'codex', sessionId: 'sess-fake-1', title: null, state: 'running',
  ownership: 'worker-a', claims: 0, lastActivity: null, blockers: 'waiting on review', ...over,
});

it('shapes the prefill with a trailing space', () => {
  expect(rosterBlockedTellPrefill(row())).toBe('Re session sess-fake-1 (codex, owner worker-a) is blocked: waiting on review. ');
});

it('says owner unknown when ownership is missing', () => {
  expect(rosterBlockedTellPrefill(row({ ownership: null }))).toContain('(codex, owner unknown)');
});

it('includes a title only when present, truncated to 60', () => {
  expect(rosterBlockedTellPrefill(row({ title: 'Fix it' }))).toContain('sess-fake-1 "Fix it" (codex');
  expect(rosterBlockedTellPrefill(row({ title: '  ' }))).not.toContain('"');
  const long = rosterBlockedTellPrefill(row({ title: 't'.repeat(80) }));
  expect(long).toContain(`"${'t'.repeat(59)}…"`);
});

it('normalizes em dashes and whitespace', () => {
  expect(rosterBlockedTellPrefill(row({ blockers: 'needs\n  review —  now' }))).toContain(': needs review - now. ');
});

it('truncates at 200 code points without splitting emoji', () => {
  const out = rosterBlockedTellPrefill(row({ blockers: '😀'.repeat(250) }));
  const text = out.slice(out.indexOf(': ') + 2, out.lastIndexOf('. '));
  expect([...text]).toHaveLength(200);
  expect(text.endsWith('😀…')).toBe(true);
  expect(out).not.toContain('�');
});

it('keeps existing terminal punctuation', () => {
  for (const end of ['.', '!', '?', '…']) {
    expect(rosterBlockedTellPrefill(row({ blockers: `stuck${end}` }))).toBe(`Re session sess-fake-1 (codex, owner worker-a) is blocked: stuck${end} `);
  }
});

it('handles blank blockers without throwing', () => {
  expect(rosterBlockedTellPrefill(row({ blockers: '   ' }))).toBe('Re session sess-fake-1 (codex, owner worker-a) is blocked. ');
});

it('labels the button', () => {
  expect(rosterBlockedTellLabel(row())).toBe('Tell the leaders about blocked session sess-fake-1');
});
