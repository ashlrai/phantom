import { describe, expect, it } from 'vitest';
import { statusLine, turnAcknowledgement, turnResult } from '../src/core/verse/turn-status.js';

const NO_LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('statusLine', () => {
  it('collapses whitespace and control characters into single spaces', () => {
    expect(statusLine('  Fix\n the\tparser\x00  ', 100)).toBe('Fix the parser');
  });

  it('strips ANSI color and cursor sequences without leaving markup behind', () => {
    expect(statusLine('\x1b[32mgreen\x1b[0m text', 100)).toBe('green text');
    expect(statusLine('\x1b[1;31mError:\x1b[0m \x1b[2Ktests failed', 100)).toBe('Error: tests failed');
  });

  it('strips OSC sequences such as terminal titles', () => {
    expect(statusLine('\x1b]0;job running\x07done', 100)).toBe('done');
    expect(statusLine('a\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\b', 100)).toBe('alinkb');
  });

  it('returns the cleaned line when it already fits the limit', () => {
    expect(statusLine('abc', 100)).toBe('abc');
    expect(statusLine('a'.repeat(100), 100)).toBe('a'.repeat(100));
  });

  it('truncates one character over the limit to limit - 1 plus an ellipsis', () => {
    expect(statusLine('a'.repeat(101), 100)).toBe(`${'a'.repeat(99)}…`);
    expect(statusLine('a'.repeat(200), 100)).toHaveLength(100);
  });

  it('trims trailing whitespace left by the cut before the ellipsis', () => {
    expect(statusLine(`${'a'.repeat(98)} ${'b'.repeat(60)}`, 100)).toBe(`${'a'.repeat(98)}…`);
  });

  it('never emits a lone surrogate when the cut lands inside a surrogate pair', () => {
    const out = statusLine(`${'a'.repeat(98)}😀b`, 100);
    expect(out).toBe(`${'a'.repeat(98)}…`);
    expect(out).not.toMatch(NO_LONE_SURROGATE);
  });

  it('returns an empty line for control-only input', () => {
    expect(statusLine('\x00\x1b[31m\n\t', 100)).toBe('');
  });
});

describe('turnAcknowledgement', () => {
  it('names the accepted task in one short line', () => {
    expect(turnAcknowledgement('Fix the parser')).toBe('I’m working on: Fix the parser');
    expect(turnAcknowledgement('a'.repeat(200)).length).toBeLessThanOrEqual('I’m working on: '.length + 100);
    expect(turnAcknowledgement('a'.repeat(200))).toMatch(/…$/);
  });
});

describe('turnResult', () => {
  it('reports the returned answer for an ok turn', () => {
    expect(turnResult('Fix it', 'Fixed and verified.', 'ok')).toBe('Result for Fix it: Fixed and verified.');
  });

  it('does not claim an empty ok turn completed anything', () => {
    expect(turnResult('Fix it', ' ', 'ok')).toBe('Turn finished: Fix it. No response text was returned.');
    expect(turnResult('Fix it', '', 'ok')).toBe('Turn finished: Fix it. No response text was returned.');
  });

  it('drops the answer for failed and cancelled outcomes', () => {
    expect(turnResult('Fix it', 'misleading partial success', 'failed')).toBe('Turn failed: Fix it');
    expect(turnResult('Fix it', 'misleading partial success', 'cancelled')).toBe('Stopped: Fix it');
  });

  it('strips ANSI markup from task and answer copy', () => {
    expect(turnResult('\x1b[1mFix\x1b[0m it', '\x1b[32mdone\x1b[0m', 'ok')).toBe('Result for Fix it: done');
  });

  it('bounds a very long answer to its own budget', () => {
    const out = turnResult('task', 'b'.repeat(300), 'ok');
    expect(out.length).toBeLessThanOrEqual('Result for : '.length + 100 + 160);
    expect(out).toMatch(/…$/);
  });
});
