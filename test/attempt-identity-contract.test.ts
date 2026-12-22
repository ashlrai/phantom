import { describe, expect, it } from 'vitest';
import {
  assertSafeExecutionIdentity,
  createOuterAttemptIdentity,
  isCandidateAttemptIdentity,
  isOuterAttemptIdentity,
  isSafeExecutionIdentity,
} from '../src/core/fleet/attempt-identity.js';

describe('attempt identity predicates', () => {
  it('safe execution ids are 1-160 path-safe characters starting alphanumeric', () => {
    for (const id of ['a', 'run-1', 'A_b.c-d', '9', 'a'.repeat(160)]) {
      expect(isSafeExecutionIdentity(id), id).toBe(true);
      expect(assertSafeExecutionIdentity(id)).toBe(id);
    }
  });

  it('rejects traversal, separators, leading punctuation, empties and over-long ids', () => {
    for (const id of ['', '.hidden', '-flag', '_x', '../x', 'a/b', 'a\\b', 'a b', 'a\n', 'a'.repeat(161), 'a\0b']) {
      expect(isSafeExecutionIdentity(id), JSON.stringify(id)).toBe(false);
      expect(() => assertSafeExecutionIdentity(id)).toThrow(TypeError);
    }
  });

  it('rejects non-string values', () => {
    for (const value of [undefined, null, 1, {}, ['a'], Symbol.iterator]) {
      expect(isSafeExecutionIdentity(value)).toBe(false);
      expect(isOuterAttemptIdentity(value)).toBe(false);
      expect(isCandidateAttemptIdentity(value)).toBe(false);
    }
  });

  it('generated outer ids are valid, unique and distinct from candidate ids', () => {
    const a = createOuterAttemptIdentity();
    const b = createOuterAttemptIdentity();
    expect(a).not.toBe(b);
    expect(isOuterAttemptIdentity(a)).toBe(true);
    expect(isCandidateAttemptIdentity(a)).toBe(false);
    expect(isSafeExecutionIdentity(a)).toBe(true);
  });

  it('outer ids must be lowercase v4 UUIDs; candidate ids exactly 32 lowercase hex', () => {
    expect(isOuterAttemptIdentity('attempt-123e4567-e89b-42d3-a456-426614174000')).toBe(true);
    expect(isOuterAttemptIdentity('attempt-123e4567-e89b-12d3-a456-426614174000')).toBe(false);
    expect(isOuterAttemptIdentity('attempt-123E4567-e89b-42d3-a456-426614174000')).toBe(false);
    expect(isCandidateAttemptIdentity(`attempt-${'a1'.repeat(16)}`)).toBe(true);
    expect(isCandidateAttemptIdentity(`attempt-${'a1'.repeat(15)}`)).toBe(false);
    expect(isCandidateAttemptIdentity(`attempt-${'A1'.repeat(16)}`)).toBe(false);
  });
});
