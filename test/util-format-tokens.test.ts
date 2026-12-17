import { describe, expect, it } from 'vitest';
import { formatTokens } from '../src/core/util/format-tokens.js';

describe('formatTokens', () => {
  it.each([
    [0, '0'],
    [1, '1'],
    [999, '999'],
    [1_000, '1k'],
    [1_500, '2k'],
    [999_999, '1000k'],
    [1_000_000, '1.0M'],
    [1_400_000, '1.4M'],
    [2_500_000_000, '2500.0M'],
  ])('formats %s as %s', (n, expected) => {
    expect(formatTokens(n)).toBe(expected);
  });
});
