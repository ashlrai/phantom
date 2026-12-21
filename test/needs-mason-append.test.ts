import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendNeedsMasonLine } from '../src/core/fleet/needs-mason-append.js';

describe('appendNeedsMasonLine', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'needs-append-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const file = () => join(root, 'runs', 'NEEDS-MASON.md');

  it('creates the runs dir and file, and writes one open checkbox item', () => {
    appendNeedsMasonLine(join(root, 'runs'), 'approve the thing');
    expect(readFileSync(file(), 'utf8')).toBe('- [ ] approve the thing\n');
  });

  it('appends after existing items without touching them', () => {
    appendNeedsMasonLine(join(root, 'runs'), 'first');
    appendNeedsMasonLine(join(root, 'runs'), 'second');
    expect(readFileSync(file(), 'utf8')).toBe('- [ ] first\n- [ ] second\n');
  });

  it('starts a new line when the file does not end with a newline', () => {
    appendNeedsMasonLine(join(root, 'runs'), 'seed');
    writeFileSync(file(), '# Needs\n- [x] done');
    appendNeedsMasonLine(join(root, 'runs'), 'next');
    expect(readFileSync(file(), 'utf8')).toBe('# Needs\n- [x] done\n- [ ] next\n');
  });

  it('refuses to follow a symlinked NEEDS-MASON.md', () => {
    appendNeedsMasonLine(join(root, 'runs'), 'seed');
    const target = join(root, 'elsewhere.md');
    writeFileSync(target, 'untouched\n');
    rmSync(file());
    symlinkSync(target, file());
    expect(() => appendNeedsMasonLine(join(root, 'runs'), 'leak')).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('untouched\n');
    expect(existsSync(file())).toBe(true);
  });
});
