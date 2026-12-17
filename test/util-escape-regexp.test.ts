import { describe, expect, it } from 'vitest';

import { escapeRegExp } from '../src/core/util/escape-regexp.js';

describe('escapeRegExp', () => {
  it('escapes every regex metacharacter', () => {
    expect(escapeRegExp('a.b+c?(d)[e]')).toBe('a\\.b\\+c\\?\\(d\\)\\[e\\]');
    expect(escapeRegExp('a*b^c$d{e}f|g\\h')).toBe('a\\*b\\^c\\$d\\{e\\}f\\|g\\\\h');
  });

  it('leaves ordinary text, slashes and hyphens alone', () => {
    expect(escapeRegExp('plain-text/path_123')).toBe('plain-text/path_123');
    expect(escapeRegExp('')).toBe('');
  });

  it('makes interpolated strings match literally in a RegExp', () => {
    const id = 'RQ-X[1](test).job';
    expect(new RegExp(`^${escapeRegExp(id)}$`).test(id)).toBe(true);
    expect(new RegExp(`^${escapeRegExp(id)}$`).test('RQ-X1(test)Xjob')).toBe(false);
  });
});
