import { describe, expect, it } from 'vitest';
import { sanitizeGithubMergedAt } from '../src/core/inbox/remote-handoff-time.js';

describe('sanitizeGithubMergedAt', () => {
  it('returns a valid GitHub UTC timestamp byte-for-byte', () => {
    for (const value of ['2026-12-21T10:00:00Z', '2026-12-21T10:00:00.5Z', '2026-12-21T10:00:00.123Z', '2024-02-29T23:59:59Z']) {
      expect(sanitizeGithubMergedAt(value), value).toBe(value);
    }
  });

  it('refuses anything that is not a string', () => {
    for (const value of [undefined, null, 0, 1766311200000, new Date(0), {}, []]) {
      expect(sanitizeGithubMergedAt(value)).toBeUndefined();
    }
  });

  it('refuses zones, local time and padded or extended precision instead of guessing', () => {
    for (const value of [
      '', ' 2026-12-21T10:00:00Z', '2026-12-21T10:00:00Z ', '2026-12-21', '2026-12-21T10:00:00',
      '2026-12-21T10:00:00+00:00', '2026-12-21T10:00:00.1234Z', '2026-12-21T10:00:00.Z', '2026-12-21 10:00:00Z',
    ]) {
      expect(sanitizeGithubMergedAt(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('refuses calendar dates and times that JavaScript would silently roll over', () => {
    for (const value of [
      '2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '2026-13-01T00:00:00Z',
      '2026-12-21T24:00:00Z', '2026-12-21T23:59:60Z', '2026-12-21T10:60:00Z',
    ]) {
      expect(sanitizeGithubMergedAt(value), value).toBeUndefined();
    }
  });
});
