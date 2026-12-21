import { describe, expect, it } from 'vitest';
import { sessionAge } from '../src/core/fleet/live-sessions.js';

describe('sessionAge: how long ago a session spoke, for people', () => {
  it('says unknown without a reading', () => {
    expect(sessionAge(null)).toBe('unknown');
  });

  it('uses seconds under a minute, then minutes, then hours and minutes', () => {
    expect(sessionAge(0)).toBe('0s');
    expect(sessionAge(59)).toBe('59s');
    expect(sessionAge(60)).toBe('1m');
    expect(sessionAge(3_599)).toBe('59m');
    expect(sessionAge(3_600)).toBe('1h 0m');
    expect(sessionAge(3_600 + 5 * 60 + 59)).toBe('1h 5m');
    expect(sessionAge(26 * 3_600)).toBe('26h 0m');
  });
});
