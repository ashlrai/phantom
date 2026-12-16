import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tryEnsureDir } from '../src/core/util/ensure-dir.js';

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ashlr-ensure-dir-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('tryEnsureDir', () => {
  it('creates nested directories', () => {
    const target = join(dir, 'a', 'b', 'c');
    tryEnsureDir(target);
    expect(existsSync(target)).toBe(true);
  });

  it('is idempotent on an existing directory', () => {
    tryEnsureDir(dir);
    expect(existsSync(dir)).toBe(true);
  });

  it('never throws when the path is a file', () => {
    const file = join(dir, 'file');
    writeFileSync(file, 'x');
    expect(() => tryEnsureDir(file)).not.toThrow();
    expect(() => tryEnsureDir(join(file, 'under'))).not.toThrow();
  });
});
