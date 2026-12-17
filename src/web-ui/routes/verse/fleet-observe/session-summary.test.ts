import { expect, it } from 'vitest';
import { sessionSummary } from './session-summary.js';

type S = Parameters<typeof sessionSummary>[0][number];
const s = (status: S['status'], ageState: S['ageState'] = 'normal'): S => ({ status, ageState });

it('returns null text for no sessions', () => {
  expect(sessionSummary([])).toEqual({ text: null, stuck: 0, long: 0 });
});

it('summarizes only running sessions', () => {
  expect(sessionSummary([s('running'), s('running')])).toEqual({ text: '2 running', stuck: 0, long: 0 });
});

it('orders mixed statuses with stuck and long', () => {
  const rows = [s('running'), s('running', 'stuck'), s('running', 'long'), s('claimed'), s('held'), s('running', 'stuck')];
  expect(sessionSummary(rows)).toEqual({ text: '4 running · 1 claimed · 1 held · 2 stuck? · 1 long', stuck: 2, long: 1 });
});

it('omits zero buckets', () => {
  expect(sessionSummary([s('claimed'), s('running', 'long')]).text).toBe('1 running · 1 claimed · 1 long');
});

it('counts a held row that is also stuck in both buckets', () => {
  expect(sessionSummary([s('held', 'stuck')])).toEqual({ text: '1 held · 1 stuck?', stuck: 1, long: 0 });
});
