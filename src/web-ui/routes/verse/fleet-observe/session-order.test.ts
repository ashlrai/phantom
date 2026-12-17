import { expect, it } from 'vitest';
import type { ObserveSession } from './observe-model.js';
import { orderSessions } from './session-order.js';

const mk = (job: string, o: Partial<ObserveSession> = {}): ObserveSession => ({
  job, repo: 'a/b', lane: 'alpha', tier: 'work', status: 'running', ageSeconds: 60, ageState: 'normal',
  laneTokensLastHour: null, etaMinutes: null, ...o,
});
const names = (l: readonly ObserveSession[]) => l.map((s) => s.job);

it('orders stuck, then long, then overrun, then normal', () => {
  const input = [
    mk('normal', { ageSeconds: 600 }),
    mk('overrun', { ageSeconds: 1000 }),
    mk('long', { ageSeconds: 2000, ageState: 'long' }),
    mk('stuck', { ageSeconds: 100, ageState: 'stuck' }),
  ];
  expect(names(orderSessions(input))).toEqual(['stuck', 'long', 'overrun', 'normal']);
});

it('ranks claimed rows with the rest (never ahead of an overrun session)', () => {
  const input = [mk('claimed', { status: 'claimed', ageSeconds: null }), mk('overrun', { ageSeconds: 1000 })];
  expect(names(orderSessions(input))).toEqual(['overrun', 'claimed']);
});

it('keeps input order inside one rank', () => {
  const input = [mk('s2', { ageState: 'stuck' }), mk('n1'), mk('s1', { ageState: 'stuck' }), mk('n2')];
  expect(names(orderSessions(input))).toEqual(['s2', 's1', 'n1', 'n2']);
});

it('returns an empty array for empty input', () => {
  expect(orderSessions([])).toEqual([]);
});

it('does not mutate the input', () => {
  const input = [mk('n'), mk('s', { ageState: 'stuck' })];
  const copy = [...input];
  const out = orderSessions(input);
  expect(out).not.toBe(input);
  expect(input).toEqual(copy);
});
