import { expect, it } from 'vitest';
import { RESOURCE_STATE_RANK, noHeadroomCount, orderResourceItems } from './resource-rows.js';

const item = (id: string, state: string) => ({ id, state });

it('ranks no-headroom, duplicated, idle, unknown, coordinated', () => {
  const ordered = orderResourceItems([
    item('c', 'coordinated'), item('u', 'unknown'), item('i', 'idle'), item('d', 'duplicated'), item('n', 'no-headroom'),
  ]);
  expect(ordered.map((i) => i.id)).toEqual(['n', 'd', 'i', 'u', 'c']);
  expect(Object.keys(RESOURCE_STATE_RANK)).toHaveLength(5);
});

it('keeps source order within equal states', () => {
  const ordered = orderResourceItems([item('a', 'idle'), item('b', 'no-headroom'), item('c', 'idle'), item('d', 'no-headroom')]);
  expect(ordered.map((i) => i.id)).toEqual(['b', 'd', 'a', 'c']);
});

it('ranks an unrecognised state like unknown, before coordinated', () => {
  const ordered = orderResourceItems([item('c', 'coordinated'), item('x', 'mystery'), item('p', 'toString')]);
  expect(ordered.map((i) => i.id)).toEqual(['x', 'p', 'c']);
});

it('does not mutate the input', () => {
  const input = [item('c', 'coordinated'), item('n', 'no-headroom')];
  const copy = [...input];
  const out = orderResourceItems(input);
  expect(input).toEqual(copy);
  expect(out).not.toBe(input);
});

it('counts no-headroom items', () => {
  expect(noHeadroomCount([])).toBe(0);
  expect(noHeadroomCount([item('a', 'idle')])).toBe(0);
  expect(noHeadroomCount([item('a', 'no-headroom'), item('b', 'idle'), item('c', 'no-headroom')])).toBe(2);
});
