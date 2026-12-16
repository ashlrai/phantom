import { describe, expect, it } from 'vitest';
import { isRecord } from '../src/shared/guards.js';

describe('isRecord', () => {
  it('accepts plain objects only', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    for (const v of [null, undefined, [], 'x', 0, true]) expect(isRecord(v)).toBe(false);
  });
});
