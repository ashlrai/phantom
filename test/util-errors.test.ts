import { describe, expect, it } from 'vitest';
import { boundedErrorMessage, errorMessage, isEnoent } from '../src/core/util/errors.js';

describe('util/errors', () => {
  it('errorMessage returns Error.message, else String(value)', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new TypeError(''))).toBe('');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
  });

  it('boundedErrorMessage caps length, survives hostile toString', () => {
    expect(boundedErrorMessage(new Error('boom'))).toBe('boom');
    const long = boundedErrorMessage(new Error('x'.repeat(500)));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
    expect(boundedErrorMessage('x'.repeat(200))).toHaveLength(200);
    const hostile = { toString() { throw new Error('no'); } };
    expect(boundedErrorMessage(hostile)).toBe('unknown error');
  });

  it('isEnoent matches only code ENOENT and tolerates non-objects', () => {
    expect(isEnoent(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe(true);
    expect(isEnoent({ code: 'ENOENT' })).toBe(true);
    expect(isEnoent(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(false);
    expect(isEnoent(new Error('ENOENT'))).toBe(false);
    expect(isEnoent(null)).toBe(false);
    expect(isEnoent(undefined)).toBe(false);
    expect(isEnoent('ENOENT')).toBe(false);
  });
});
