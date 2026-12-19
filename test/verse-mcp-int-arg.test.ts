import { describe, expect, it } from 'vitest';

import { intArg } from '../src/core/verse/verse-mcp.js';

describe('verse MCP intArg', () => {
  it('falls back on missing or non-finite values, otherwise floors and clamps', () => {
    expect(intArg({}, 'limit', 1, 200, 50)).toBe(50);
    expect(intArg({ limit: '10' }, 'limit', 1, 200, 50)).toBe(50);
    expect(intArg({ limit: Number.NaN }, 'limit', 1, 200, 50)).toBe(50);
    expect(intArg({ limit: Number.POSITIVE_INFINITY }, 'limit', 1, 200, 50)).toBe(50);
    expect(intArg({ limit: 10.9 }, 'limit', 1, 200, 50)).toBe(10);
    expect(intArg({ limit: 0 }, 'limit', 1, 200, 50)).toBe(1);
    expect(intArg({ limit: 9999 }, 'limit', 1, 200, 50)).toBe(200);
  });
});
