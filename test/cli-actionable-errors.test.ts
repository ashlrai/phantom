import { describe, expect, it, vi } from 'vitest';
import { cliErrorMessage, commandLoadMessage, reportCliError } from '../src/cli/errors.js';

function codeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('cliErrorMessage hints', () => {
  it.each([
    ['ENOENT', 'ENOENT: no such file or directory, open \'/x\'', 'phm doctor'],
    ['EACCES', 'EACCES: permission denied, open \'/x\'', 'chmod u+rwX'],
    ['EPERM', 'EPERM: operation not permitted', 'ls -ld'],
    ['ENOSPC', 'ENOSPC: no space left on device', 'df -h'],
    ['EMFILE', 'EMFILE: too many open files', 'ulimit -n'],
    ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:1', 'phm doctor'],
    ['ENOTFOUND', 'getaddrinfo ENOTFOUND example.invalid', 'proxy'],
    ['EAI_AGAIN', 'getaddrinfo EAI_AGAIN example.invalid', 'DNS'],
    ['ETIMEDOUT', 'connect ETIMEDOUT', 'timed out'],
    ['ERR_MODULE_NOT_FOUND', 'Cannot find module \'/x.js\'', 'npm ci && npm run build'],
    ['MODULE_NOT_FOUND', 'Cannot find module \'x\'', 'npm i -g @ashlr/phantom@latest'],
  ])('%s gets a why and a fix command', (code, message, needle) => {
    const out = cliErrorMessage(codeError(code, message));
    expect(out.startsWith(message)).toBe(true);
    expect(out).toContain('\n  fix: ');
    expect(out).toContain(needle);
  });

  it('explains malformed JSON', () => {
    const out = cliErrorMessage(new SyntaxError('Unexpected token } in JSON at position 4'));
    expect(out).toContain('fix: A JSON file is malformed');
    expect(out).toContain('phm doctor');
  });

  it('leaves unrecognised errors alone and drops stack frames', () => {
    expect(cliErrorMessage(new Error('plain'))).toBe('plain');
    expect(cliErrorMessage('boom')).toBe('boom');
    expect(cliErrorMessage(new Error('msg\n    at foo (bar.js:1:1)'))).toBe('msg');
  });

  it('ignores prototype-key codes', () => {
    expect(cliErrorMessage(codeError('toString', 'x'))).toBe('x');
  });
});

describe('commandLoadMessage', () => {
  it('names the command, the fix and the debug flag, without milestone jargon', () => {
    const out = commandLoadMessage('mcp');
    expect(out).toContain('`phm mcp` could not be loaded');
    expect(out).toContain('npm ci && npm run build');
    expect(out).toContain('phm --debug mcp');
    expect(out).not.toMatch(/module not yet built|M\d+/);
  });
});

describe('reportCliError', () => {
  it('hides the cause by default and shows it under --debug', () => {
    const err = new Error('inner failure');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const argv = process.argv;
    try {
      process.argv = [...argv.slice(0, 2), 'mcp'];
      reportCliError('outer', err);
      expect(spy).toHaveBeenCalledTimes(1);
      process.argv = [...argv.slice(0, 2), '--debug', 'mcp'];
      reportCliError('outer', err);
      expect(spy).toHaveBeenCalledTimes(3);
      expect(String(spy.mock.calls[2]?.[0])).toContain('Error: inner failure');
    } finally {
      process.argv = argv;
      spy.mockRestore();
    }
  });
});
