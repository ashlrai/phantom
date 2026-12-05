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

// The sample normally runs inside a clone of ashlrai/phantom. Give the temp
// copy the same shape: one baseline commit plus the remote-tracking ref a
// clone leaves behind, so check-evidence's merge-base has a real base.
function gitInitRepo(cwd: string): void {
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0);
  };
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.email=dev@example.com', '-c', 'user.name=dev', 'commit', '-qm', 'baseline');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
}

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
    const evidence = readFileSync(join(cwd, 'EVIDENCE.md'), 'utf8');
    expect(evidence).toContain('fail 0');
    // Outside git there is no diff to record; the evidence says so.
    expect(evidence).toContain('no git diff available');
  });

  it('records a staged src/ change in the evidence diff', () => {
    const cwd = copySample();
    gitInitRepo(cwd);
    writeFileSync(join(cwd, 'src', 'slugify.js'), FIX);
    spawnSync('git', ['add', 'src/slugify.js'], { cwd });
    const result = verify(cwd);
    expect(result.status, result.stderr).toBe(0);
    const evidence = readFileSync(join(cwd, 'EVIDENCE.md'), 'utf8');
    expect(evidence).toContain('slugify.js');
    expect(evidence).not.toContain('no git diff available');
  });

  it('records a committed src/ change in the evidence diff', () => {
    const cwd = copySample();
    gitInitRepo(cwd);
    writeFileSync(join(cwd, 'src', 'slugify.js'), FIX);
    spawnSync('git', ['add', 'src/slugify.js'], { cwd });
    spawnSync('git', ['-c', 'user.email=dev@example.com', '-c', 'user.name=dev',
      'commit', '-qm', 'fix slugify'], { cwd });
    const result = verify(cwd);
    expect(result.status, result.stderr).toBe(0);
    const evidence = readFileSync(join(cwd, 'EVIDENCE.md'), 'utf8');
    expect(evidence).toContain('slugify.js');
    expect(evidence).not.toContain('no git diff available');
  });

  it('records an untracked src/ file in the evidence diff and leaves it untracked', () => {
    const cwd = copySample();
    gitInitRepo(cwd);
    writeFileSync(join(cwd, 'src', 'slugify.js'), FIX);
    // A fix that adds a helper module: `git diff` alone never lists it, so
    // without intent-to-add the evidence would silently omit part of the change.
    writeFileSync(join(cwd, 'src', 'helper.js'), 'export const separator = \'-\';\n');
    const result = verify(cwd);
    expect(result.status, result.stderr).toBe(0);
    const evidence = readFileSync(join(cwd, 'EVIDENCE.md'), 'utf8');
    expect(evidence).toContain('helper.js');
    expect(evidence).toContain('new file mode');
    expect(evidence).not.toContain('no git diff available');
    // The intent-to-add is rolled back: the contributor's index is untouched.
    const status = spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
    expect(status.stdout).toContain('?? src/helper.js');
    expect(status.stdout).not.toContain('A src/helper.js');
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
