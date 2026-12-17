import { expect, it } from 'vitest';
import { overflowText } from './list-overflow.js';

it.each([
  [8, 8],
  [5, 8],
  [0, 0],
  [-1, 0],
  [8, -1],
  [NaN, 8],
  [8, NaN],
  [Infinity, 8],
  [8, Infinity],
])('omits overflow for %s total and %s shown', (total, shown) => {
  expect(overflowText(total, shown, 'incidents')).toBeNull();
});

it('formats the hidden row count and noun', () => {
  expect(overflowText(14, 8, 'merged in the last hour')).toBe('+6 more merged in the last hour');
  expect(overflowText(3, 0, 'incidents')).toBe('+3 more incidents');
});
