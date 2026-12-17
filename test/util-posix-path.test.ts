import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { toPosixPath } from '../src/core/util/posix-path.js';

describe('toPosixPath', () => {
  it('leaves forward-slash paths unchanged on every platform', () => {
    expect(toPosixPath('a/b/c')).toBe('a/b/c');
    expect(toPosixPath('')).toBe('');
    expect(toPosixPath('.')).toBe('.');
    expect(toPosixPath('..')).toBe('..');
  });

  it('rewrites only the platform separator', () => {
    // POSIX keeps a literal backslash (a legal filename character); Windows
    // turns it into a forward slash. Either way the result matches the
    // `split(sep).join('/')` idiom this replaces.
    const windowsResult = 'a/b/c';
    const posixResult = 'a\\b\\c';
    expect(toPosixPath('a\\b\\c')).toBe(sep === '/' ? posixResult : windowsResult);
    expect(toPosixPath('a\\b/c')).toBe(sep === '/' ? 'a\\b/c' : windowsResult);
  });
});
