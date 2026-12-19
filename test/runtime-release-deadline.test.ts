import { describe, expect, it } from 'vitest';
import {
  RuntimeReleaseObservationDeadlineExceededError,
  requireBeforeRuntimeReleaseObservationDeadline,
} from '../src/core/daemon/runtime-release-observation-deadline.js';

const check = (observation: Parameters<typeof requireBeforeRuntimeReleaseObservationDeadline>[0]) =>
  () => requireBeforeRuntimeReleaseObservationDeadline(observation, 'probe');

describe('requireBeforeRuntimeReleaseObservationDeadline', () => {
  it('is a no-op without an observation', () => {
    expect(check(undefined)).not.toThrow();
  });

  it('passes while the clock is strictly before the deadline', () => {
    expect(check({ deadline: 100, now: () => 99 })).not.toThrow();
  });

  it('fails at and after the deadline, naming the step', () => {
    expect(check({ deadline: 100, now: () => 100 })).toThrow(RuntimeReleaseObservationDeadlineExceededError);
    expect(check({ deadline: 100, now: () => 101 })).toThrow('probe observation deadline exceeded');
  });

  it('fails closed on a throwing clock and on non-finite values', () => {
    expect(check({ deadline: 100, now: () => { throw new Error('clock'); } })).toThrow(RuntimeReleaseObservationDeadlineExceededError);
    expect(check({ deadline: Number.NaN, now: () => 1 })).toThrow(RuntimeReleaseObservationDeadlineExceededError);
    expect(check({ deadline: Infinity, now: () => 1 })).toThrow(RuntimeReleaseObservationDeadlineExceededError);
    expect(check({ deadline: 100, now: () => Number.NaN })).toThrow(RuntimeReleaseObservationDeadlineExceededError);
  });

  it('carries a stable error name for callers that match on it', () => {
    try { check({ deadline: 0, now: () => 1 })(); } catch (error) {
      expect((error as Error).name).toBe('RuntimeReleaseObservationDeadlineExceededError');
    }
  });
});
