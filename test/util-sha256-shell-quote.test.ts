import { describe, expect, it } from 'vitest';

import { isSha256Hex, sha256Hex } from '../src/core/util/sha256.js';
import { shellJoin, shellQuote, shellWord } from '../src/core/util/shell-quote.js';

describe('sha256Hex', () => {
  it('returns the lowercase hex digest, hashing strings as UTF-8', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('héllo ✓')).toBe(sha256Hex(new TextEncoder().encode('héllo ✓')));
    expect(sha256Hex(Buffer.from('phantom'))).toBe(sha256Hex('phantom'));
    expect(sha256Hex('phantom')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('isSha256Hex', () => {
  it('accepts only a lowercase 64-char hex string', () => {
    expect(isSha256Hex('a'.repeat(64))).toBe(true);
    expect(isSha256Hex('A'.repeat(64))).toBe(false);
    expect(isSha256Hex('a'.repeat(63))).toBe(false);
    expect(isSha256Hex('z'.repeat(64))).toBe(false);
    expect(isSha256Hex(123)).toBe(false);
    expect(isSha256Hex(null)).toBe(false);
  });
});

describe('shell quoting', () => {
  it('shellQuote always single-quotes and escapes embedded quotes', () => {
    expect(shellQuote('plain')).toBe(`'plain'`);
    expect(shellQuote('')).toBe(`''`);
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`);
  });

  it('shellWord leaves plain words bare and quotes everything else', () => {
    for (const bare of ['npm', 'dev:web', '--model', 'a/b.c', 'x@1', 'k=v', '50%', 'a+b,c', 'snake_case']) {
      expect(shellWord(bare)).toBe(bare);
    }
    expect(shellWord('')).toBe(`''`);
    expect(shellWord('a b')).toBe(`'a b'`);
    expect(shellWord('$HOME')).toBe(`'$HOME'`);
    expect(shellWord('~/x')).toBe(`'~/x'`);
    expect(shellWord(`x'; rm -rf ~`)).toBe(`'x'\\''; rm -rf ~'`);
  });

  it('shellJoin renders an argv with bare words left bare', () => {
    expect(shellJoin(['ollama', 'launch', 'claude', '--model', 'qwen3:8b'])).toBe('ollama launch claude --model qwen3:8b');
    expect(shellJoin(['echo', 'a b', `it's`])).toBe(`echo 'a b' 'it'\\''s'`);
    expect(shellJoin([])).toBe('');
  });
});
