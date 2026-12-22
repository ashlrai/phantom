import { describe, expect, it } from 'vitest';
import { cliErrorMessage } from '../src/cli/errors.js';

const errno = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`${code}: boom`), { code, ...extra });

describe('cliErrorMessage hints for less common system failures', () => {
  it.each<[string, unknown, string]>([
    ['SQLITE_FULL', errno('SQLITE_FULL'), 'phm disk'],
    ['ERR_FS_EISDIR', errno('ERR_FS_EISDIR'), 'path/to/file'],
    ['ERR_INVALID_ARG_VALUE', errno('ERR_INVALID_ARG_VALUE'), 'phm <command> --help'],
    ['ERR_OUT_OF_RANGE', errno('ERR_OUT_OF_RANGE'), 'phm <command> --help'],
    ['UND_ERR_HEADERS_TIMEOUT', errno('UND_ERR_HEADERS_TIMEOUT'), 'VPN or proxy'],
    ['UND_ERR_BODY_TIMEOUT', errno('UND_ERR_BODY_TIMEOUT'), 'VPN or proxy'],
    ['UND_ERR_SOCKET', errno('UND_ERR_SOCKET'), 'VPN or proxy'],
    ['ERR_STREAM_PREMATURE_CLOSE', errno('ERR_STREAM_PREMATURE_CLOSE'), 'VPN or proxy'],
    ['ENOTCONN', errno('ENOTCONN'), 'VPN or proxy'],
    ['EPROTO', errno('EPROTO'), 'http://'],
    ['ERR_SSL_WRONG_VERSION_NUMBER', errno('ERR_SSL_WRONG_VERSION_NUMBER'), 'http://'],
    ['ESRCH', errno('ESRCH'), 'phm daemon status'],
    ['ETXTBSY', errno('ETXTBSY', { path: '/x/phm' }), 'Wait a few seconds'],
    ['EINVAL', errno('EINVAL', { path: '/x' }), '--help'],
    ['EAGAIN', errno('EAGAIN'), 'ps aux'],
    ['ERR_FS_FILE_TOO_LARGE', errno('ERR_FS_FILE_TOO_LARGE'), '--limit'],
    ['ERR_STRING_TOO_LONG', errno('ERR_STRING_TOO_LONG'), '--limit'],
    ['stack overflow', new RangeError('Maximum call stack size exceeded'), 'symlink loops'],
    ['heap OOM', new Error('Reached heap limit Allocation failed - JavaScript heap out of memory'), 'max-old-space-size'],
    ['disk full text', new Error('write failed: No space left on device'), 'phm disk'],
    ['locked worktree', new Error('fatal: cannot remove a locked working tree'), 'git worktree unlock'],
    ['bad git config', new Error('fatal: bad config line 3 in file /h/.gitconfig'), '--show-origin'],
    ['ref lock', new Error("fatal: Unable to create '/r/.git/refs/heads/x.lock': File exists."), 'rm -f <that file>'],
  ])('%s gets why and fix lines', (_name, err, fix) => {
    const msg = cliErrorMessage(err);
    expect(msg).toContain('\nWhy: ');
    expect(msg).toContain('\nFix: ');
    expect(msg).toContain(fix);
  });

  it('keeps the index.lock hint specific', () => {
    expect(cliErrorMessage(new Error("Unable to create '/r/.git/index.lock': File exists."))).toContain('rm -f .git/index.lock');
  });

  it('never prints stack frames by default', () => {
    expect(cliErrorMessage(errno('ESRCH'))).not.toMatch(/^\s+at /m);
  });
});
