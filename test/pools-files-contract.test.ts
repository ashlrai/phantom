import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertPoolDirectory, poolsDirectory, readPoolFile, withPoolsLock, writePoolFile } from '../src/core/pools/files.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pools-files-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('pools metadata files', () => {
  it('keeps pool metadata under <home>/.phantom/pools', () => {
    expect(poolsDirectory(root)).toBe(join(root, '.phantom', 'pools'));
  });

  it('reads a missing file as undefined and returns written contents', () => {
    expect(readPoolFile(join(root, 'absent.json'))).toBeUndefined();
    const path = join(root, 'a.json');
    writeFileSync(path, '{"ok":true}');
    expect(readPoolFile(path)).toBe('{"ok":true}');
  });

  it('refuses oversize files, symlinks and hard-linked files', () => {
    const big = join(root, 'big.json');
    writeFileSync(big, 'x'.repeat(100));
    expect(() => readPoolFile(big, 50)).toThrow('Invalid pool metadata file.');
    const link = join(root, 'link.json');
    symlinkSync(big, link);
    expect(() => readPoolFile(link)).toThrow();
    const hard = join(root, 'hard.json');
    linkSync(big, hard);
    expect(() => readPoolFile(hard)).toThrow('Invalid pool metadata file.');
    expect(() => readPoolFile(root)).toThrow('Invalid pool metadata file.');
  });

  it('writes pretty JSON with a trailing newline, privately, and rejects oversize payloads', () => {
    const dir = poolsDirectory(root);
    mkdirSync(join(root, '.phantom'), { mode: 0o700 });
    assertPoolDirectory(dir, true);
    const path = join(dir, 'pool.json');
    writePoolFile(path, { a: 1 });
    expect(readFileSync(path, 'utf8')).toBe('{\n  "a": 1\n}\n');
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o077).toBe(0);
    expect(() => writePoolFile(path, { blob: 'x'.repeat(300 * 1024) })).toThrow('too large');
    expect(readFileSync(path, 'utf8')).toBe('{\n  "a": 1\n}\n');
  });

  it.skipIf(process.platform === 'win32')('rejects group/world-writable pool directories', () => {
    const base = join(root, '.phantom');
    mkdirSync(base, { mode: 0o700 });
    const dir = join(base, 'pools');
    mkdirSync(dir, { mode: 0o700 });
    expect(() => assertPoolDirectory(dir)).not.toThrow();
    chmodSync(dir, 0o777);
    expect(() => assertPoolDirectory(dir)).toThrow('Unsafe pools directory.');
  });

  it('treats a missing directory as fine for reads but creates it for writers', () => {
    const dir = poolsDirectory(root);
    expect(() => assertPoolDirectory(dir)).not.toThrow();
    mkdirSync(join(root, '.phantom'), { mode: 0o700 });
    assertPoolDirectory(dir, true);
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it('serialises withPoolsLock and releases it after the callback, even on throw', () => {
    mkdirSync(join(root, '.phantom'), { mode: 0o700 });
    const dir = poolsDirectory(root);
    expect(withPoolsLock(dir, () => 42)).toBe(42);
    expect(() => withPoolsLock(dir, () => { throw new Error('inner'); })).toThrow('inner');
    expect(withPoolsLock(dir, () => 'again')).toBe('again');
  });
});
