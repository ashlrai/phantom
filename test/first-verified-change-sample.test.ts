import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'first-verified-change');
const FIX = "export function slugify(title) {\n  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');\n}\n";

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

function copySample(): string {
  dir = mkdtempSync(join(tmpdir(), 'fvc-'));
  cpSync(SAMPLE, dir, { recursive: true, filter: (src) => !src.endsWith('EVIDENCE.md') });
  return dir;
}

const verify = (cwd: string) =>
  spawnSync(process.execPath, ['scripts/check-evidence.mjs', cwd], { cwd, encoding: 'utf8' });

describe('examples/first-verified-change', () => {
  it('ships with a failing test that verify rejects', () => {
    const result = verify(copySample());
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('tests do not pass yet');
    expect(existsSync(join(dir, 'EVIDENCE.md'))).toBe(false);
  });

  it('accepts the one-line fix and writes evidence', () => {
    const cwd = copySample();
    writeFileSync(join(cwd, 'src', 'slugify.js'), FIX);
    const result = verify(cwd);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(cwd, 'EVIDENCE.md'), 'utf8')).toContain('fail 0');
  });

  it('rejects a change to the test file', () => {
    const cwd = copySample();
    writeFileSync(join(cwd, 'src', 'slugify.js'), FIX);
    writeFileSync(join(cwd, 'test', 'slugify.test.js'), "import { test } from 'node:test';\ntest('ok', () => {});\n");
    const result = verify(cwd);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('changed');
  });
});
