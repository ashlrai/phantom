import { describe, expect, it } from 'vitest';
import { cliErrorHint, cliErrorWithHint } from '../src/cli/errors.js';

const coded = (code: string, message = code, path?: string) =>
  Object.assign(new Error(message), { code, ...(path ? { path } : {}) });

describe('cliErrorHint: the 15 most likely failures', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['kill switch', new Error('autonomy kill switch is ON'), /KILL switch.*phm status/],
    ['EADDRINUSE', coded('EADDRINUSE'), /--port/],
    ['EACCES', coded('EACCES', 'denied', '/x/y'), /for \/x\/y.*chown/],
    ['EPERM', coded('EPERM'), /writable/],
    ['ENOSPC', coded('ENOSPC'), /df -h/],
    ['EMFILE', coded('EMFILE'), /ulimit -n/],
    ['ENOTFOUND', coded('ENOTFOUND'), /network/],
    ['ECONNREFUSED', coded('ECONNREFUSED'), /phm serve/],
    ['ETIMEDOUT', coded('ETIMEDOUT'), /timed out/],
    ['missing build', coded('ERR_MODULE_NOT_FOUND'), /npm run build/],
    ['ENOENT', coded('ENOENT', 'nope', '/a/b'), /phm init/],
    ['bad JSON', new SyntaxError('Unexpected token } in JSON at position 4'), /phm doctor/],
    ['auth', new Error('Request failed: 401 Unauthorized'), /phm setup/],
    ['rate limit', new Error('429 Too Many Requests'), /phm config/],
    ['not a repo', new Error('fatal: not a git repository'), /git init/],
  ];
  it.each(cases)('%s gets a fix', (_n, err, re) => {
    expect(cliErrorHint(err)).toMatch(re);
  });

  it('keeps messages that already name a command unchanged', () => {
    const e = coded('EADDRINUSE', 'Port busy. Run `phm serve --port 7879`.');
    expect(cliErrorHint(e)).toBeUndefined();
    expect(cliErrorWithHint(e)).toBe('Port busy. Run `phm serve --port 7879`.');
  });

  it('leaves unknown errors alone and never leaks stack frames', () => {
    const e = new Error('boom\n    at fn (/x.js:1:1)');
    expect(cliErrorWithHint(e)).toBe('boom');
  });

  it('appends the hint on its own fix line', () => {
    expect(cliErrorWithHint(coded('ENOSPC', 'write failed'))).toBe(
      'write failed\n  fix: The disk is full. Free space (`df -h ~`), then retry.');
  });
});
