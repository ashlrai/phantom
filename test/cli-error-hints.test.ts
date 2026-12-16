import { describe, expect, it } from 'vitest';
import { cliErrorMessage, explainSystemError } from '../src/cli/errors.js';

const errno = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`${code}: boom`), { code, ...extra });

describe('cliErrorMessage hints', () => {
  it.each([
    ['ENOENT', 'phm init'],
    ['EACCES', 'chmod u+rw'],
    ['EPERM', 'chmod u+rw'],
    ['ENOSPC', 'phm disk'],
    ['EROFS', 'ASHLR_HOME'],
    ['EMFILE', 'ulimit -n'],
    ['EISDIR', 'path/to/file'],
    ['EEXIST', 'ls -la'],
    ['EADDRINUSE', 'lsof -i'],
    ['ECONNREFUSED', 'phm doctor'],
    ['ENOTFOUND', 'ping'],
    ['ETIMEDOUT', 'VPN or proxy'],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'NODE_EXTRA_CA_CERTS'],
    ['ERR_MODULE_NOT_FOUND', 'npm ci'],
  ])('%s gets why and fix lines', (code, fix) => {
    const msg = cliErrorMessage(errno(code));
    expect(msg).toContain('\nWhy: ');
    expect(msg).toContain('\nFix: ');
    expect(msg).toContain(fix);
  });

  it('distinguishes a missing program from a missing file', () => {
    expect(explainSystemError(errno('ENOENT', { syscall: 'spawn git' }))?.fix).toContain('brew install git');
  });

  it('unwraps fetch failures to the socket cause', () => {
    const err = new TypeError('fetch failed', { cause: errno('ENOTFOUND') });
    expect(cliErrorMessage(err)).toContain('could not be resolved');
  });

  it('explains malformed JSON and non-repo folders', () => {
    expect(cliErrorMessage(new SyntaxError('Unexpected token } in JSON at position 4'))).toContain('Fix: ');
    expect(cliErrorMessage(new Error('fatal: not a git repository'))).toContain('git init');
  });

  it('leaves messages that already name a phm command, and unknown errors, untouched', () => {
    expect(cliErrorMessage(Object.assign(new Error('Run `phm init` first.'), { code: 'ENOENT' }))).toBe('Run `phm init` first.');
    expect(cliErrorMessage(new Error('plain'))).toBe('plain');
  });

  it('never includes stack frames', () => {
    const e = errno('EACCES', { path: '/tmp/x' });
    e.message += '\n    at foo (bar.js:1:1)';
    expect(cliErrorMessage(e)).not.toContain('at foo');
  });
});
