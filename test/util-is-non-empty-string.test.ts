import { describe, expect, it } from 'vitest';

import { isNonEmptyString } from '../src/core/util/is-non-empty-string.js';

describe('isNonEmptyString', () => {
  it('accepts strings with non-whitespace content only', () => {
    expect(isNonEmptyString('ok')).toBe(true);
    expect(isNonEmptyString('  padded  ')).toBe(true);

    expect(isNonEmptyString('')).toBe(false);
    expect(isNonEmptyString('  ')).toBe(false);
    expect(isNonEmptyString(42)).toBe(false);
    expect(isNonEmptyString(null)).toBe(false);
    expect(isNonEmptyString(undefined)).toBe(false);
    expect(isNonEmptyString({})).toBe(false);
  });
});
