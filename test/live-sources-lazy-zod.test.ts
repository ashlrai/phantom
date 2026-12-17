import { describe, expect, it } from 'vitest';
import { parseLiveSources } from '../src/core/usage/resource-live/config.js';

describe('parseLiveSources (lazy zod)', () => {
  it('accepts absolute paths and drops same-home codexPersonalHome', () => {
    const r = parseLiveSources({ codexCmpHome: '/a', codexPersonalHome: '/a', accountsRoot: '/b' });
    expect(r.success).toBe(true);
    expect(r.success && r.data).toEqual({ accountsRoot: '/b' });
  });
  it('rejects relative paths and unknown keys', () => {
    expect(parseLiveSources({ accountsRoot: 'rel' }).success).toBe(false);
    expect(parseLiveSources({ nope: 1 }).success).toBe(false);
  });
});
