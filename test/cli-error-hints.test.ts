import { afterEach, describe, expect, it, vi } from 'vitest';
import { cliErrorHint, reportCliError } from '../src/cli/errors.js';

const withCode = (code: string, message = 'boom'): Error => Object.assign(new Error(message), { code });

describe('cliErrorHint', () => {
  it.each([
    [withCode('EADDRINUSE'), 'phm serve --port'],
    [withCode('ECONNREFUSED'), 'phm doctor'],
    [withCode('ENOTFOUND'), 'host name'],
    [withCode('EAI_AGAIN'), 'DNS'],
    [withCode('ETIMEDOUT'), 'timed out'],
    [withCode('ECONNRESET'), 'dropped'],
    [withCode('ENOSPC'), 'df -h'],
    [withCode('EMFILE'), 'ulimit -n'],
    [withCode('EACCES'), 'ls -ld'],
    [withCode('EPERM'), 'not permitted'],
    [withCode('ENOENT'), 'phm init'],
    [withCode('ENOENT', 'spawn git ENOENT'), 'git was not found'],
    [withCode('EEXIST'), 'already exists'],
    [withCode('ERR_MODULE_NOT_FOUND'), 'npm run build'],
    [new Error('fatal: not a git repository'), 'git init'],
    [new Error('database is locked'), 'Another phm process'],
    [new SyntaxError('Unexpected token } in JSON at position 4'), 'phm doctor'],
    [new Error('HTTP 401 Unauthorized'), 'provider key'],
    [new Error('429 Too Many Requests'), 'rate limiting'],
    [new Error('503 Service Unavailable'), 'temporarily unavailable'],
  ])('maps %s to an actionable line', (error, expected) => {
    const hint = cliErrorHint(error, error.message);
    expect(hint).toContain(expected);
  });

  it('adds nothing when the message already names a command or is unknown', () => {
    expect(cliErrorHint(withCode('ENOENT'), 'Missing. Run `phm init` first.')).toBeUndefined();
    expect(cliErrorHint(new Error('something odd'), 'something odd')).toBeUndefined();
  });
});

describe('reportCliError', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints error then hint, and no stack frames by default', () => {
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    reportCliError('listen EADDRINUSE', withCode('EADDRINUSE'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('listen EADDRINUSE');
    expect(lines[1]).toContain('phm serve --port');
    expect(lines.join('\n')).not.toMatch(/^\s+at /m);
  });
});
