import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownedByCurrentUser } from '../src/core/util/stable-file-read.js';

describe('ownedByCurrentUser', () => {
  afterEach(() => vi.restoreAllMocks());

  it('matches the current uid in number and bigint form and rejects others', () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1234);
    expect(ownedByCurrentUser(1234)).toBe(true);
    expect(ownedByCurrentUser(1234n)).toBe(true);
    expect(ownedByCurrentUser(0)).toBe(false);
    expect(ownedByCurrentUser(1235n)).toBe(false);
  });

  it('holds where the platform has no getuid (callers enforce their own policy)', () => {
    const original = process.getuid;
    Object.defineProperty(process, 'getuid', { value: undefined, configurable: true });
    try {
      expect(ownedByCurrentUser(99999)).toBe(true);
    } finally {
      Object.defineProperty(process, 'getuid', { value: original, configurable: true });
    }
  });
});
