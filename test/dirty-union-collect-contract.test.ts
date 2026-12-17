import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectPrConflicts, parseConflictEntry } from '../src/core/fleet/dirty-union-collect.js';

const dirs: string[] = [];
let origin: string;
let scratch: string;
let git: (...args: string[]) => string;

/** Commit `files` (null deletes) on top of the current branch. */
function commit(message: string, files: Record<string, string | Buffer | null>) {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) git('rm', '-q', name);
    else { writeFileSync(join(origin, name), content); git('add', name); }
  }
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** Two branches off one base: `master` and a PR head published at refs/pull/7/head. */
function scenario(base: Record<string, string | Buffer>, ours: Record<string, string | Buffer | null>, theirs: Record<string, string | Buffer | null>) {
  commit('base', base);
  git('checkout', '-qb', 'topic');
  const headSha = commit('topic', theirs);
  git('update-ref', 'refs/pull/7/head', headSha);
  git('checkout', '-q', 'master');
  commit('master', ours);
  return { number: 7, headSha, baseRef: 'master' };
}

beforeEach(() => {
  // Keep the fixture independent of any operator wrapper around git.
  const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
  vi.stubEnv('PATH', [dirname(gitPath), ...(process.platform === 'win32' ? [] : ['/usr/bin', '/bin'])].join(delimiter));
  origin = mkdtempSync(join(tmpdir(), 'union-collect-origin-')); dirs.push(origin);
  scratch = mkdtempSync(join(tmpdir(), 'union-collect-scratch-')); dirs.push(scratch);
  git = (...args) => execFileSync('git', args, { cwd: origin, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'master'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T');
  execFileSync('git', ['init', '-q', '--bare'], { cwd: scratch });
});
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('collectPrConflicts', () => {
  it('returns all three stage texts and the diff3 rendering for a content conflict', async () => {
    const pr = scenario({ 'a.txt': 'start\nend\n' }, { 'a.txt': 'start\nmaster\nend\n' }, { 'a.txt': 'start\ntopic\nend\n' });
    const out = await collectPrConflicts(scratch, pr, origin);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.base).toMatch(/^[0-9a-f]{40}$/);
    expect(out.files).toHaveLength(1);
    const [file] = out.files;
    expect(file).toMatchObject({ path: 'a.txt', mode: '100644', base: 'start\nend\n', ours: 'start\nmaster\nend\n', theirs: 'start\ntopic\nend\n' });
    expect(file!.diff3).toContain('<<<<<<< ours');
    expect(file!.diff3).toContain('||||||| base');
    expect(file!.diff3).toContain('>>>>>>> theirs');
  });

  it('keeps the executable mode and never touches the source repository', async () => {
    const pr = scenario({ 'run.sh': 'echo a\n' }, { 'run.sh': 'echo b\n' }, { 'run.sh': 'echo c\n' });
    const before = git('status', '--porcelain');
    const out = await collectPrConflicts(scratch, pr, origin);
    expect(out.ok).toBe(true);
    expect(git('status', '--porcelain')).toBe(before);
    expect(git('rev-parse', 'master')).not.toBe(pr.headSha);
  });

  it('refuses a base ref that git would not accept, before any fetch', async () => {
    const pr = scenario({ 'a.txt': 'x\n' }, { 'a.txt': 'y\n' }, { 'a.txt': 'z\n' });
    expect(await collectPrConflicts(scratch, { ...pr, baseRef: 'bad..ref' }, origin)).toEqual({ ok: false, reason: 'invalid base ref' });
    // Option-shaped names stay inside refs/heads/..., so they can never reach git as flags.
    expect(await collectPrConflicts(scratch, { ...pr, baseRef: '--upload-pack=x' }, origin)).toMatchObject({ ok: false });
  });

  it('fails closed when the remote lacks the PR ref or the base branch', async () => {
    const pr = scenario({ 'a.txt': 'x\n' }, { 'a.txt': 'y\n' }, { 'a.txt': 'z\n' });
    expect(await collectPrConflicts(scratch, { ...pr, number: 99 }, origin)).toEqual({ ok: false, reason: 'fetch failed' });
    expect(await collectPrConflicts(scratch, { ...pr, baseRef: 'nope' }, origin)).toEqual({ ok: false, reason: 'fetch failed' });
  });

  it('reports a head that moved after the PR snapshot', async () => {
    const pr = scenario({ 'a.txt': 'x\n' }, { 'a.txt': 'y\n' }, { 'a.txt': 'z\n' });
    expect(await collectPrConflicts(scratch, { ...pr, headSha: 'a'.repeat(40) }, origin))
      .toEqual({ ok: false, reason: 'head moved or base unavailable' });
  });

  it('says so when the branches merge cleanly', async () => {
    const pr = scenario({ 'a.txt': 'x\n', 'b.txt': 'x\n' }, { 'a.txt': 'y\n' }, { 'b.txt': 'z\n' });
    expect(await collectPrConflicts(scratch, pr, origin)).toEqual({ ok: false, reason: 'merge-tree did not produce a conflict' });
  });

  it('does not classify delete/modify conflicts as text', async () => {
    const pr = scenario({ 'a.txt': 'x\n' }, { 'a.txt': 'y\n' }, { 'a.txt': null });
    const out = await collectPrConflicts(scratch, pr, origin);
    expect(out).toMatchObject({ ok: false, files: ['a.txt'] });
  });

  it('rejects binary content and files that already carry conflict markers', async () => {
    const bin = scenario({ 'b.bin': Buffer.from([1, 2, 3, 0, 4, 5, 10]) }, { 'b.bin': Buffer.from([1, 2, 3, 0, 9, 5, 10]) }, { 'b.bin': Buffer.from([1, 2, 3, 0, 8, 5, 10]) });
    const out = await collectPrConflicts(scratch, bin, origin);
    expect(out.ok).toBe(false);
    expect((out as { files?: string[] }).files).toEqual(['b.bin']);
  });

  it('rejects text whose own lines look like conflict markers', async () => {
    const pr = scenario({ 'doc.md': 'a\n' }, { 'doc.md': 'a\n=======\nours\n' }, { 'doc.md': 'a\n=======\ntheirs\n' });
    expect(await collectPrConflicts(scratch, pr, origin)).toEqual({ ok: false, reason: 'unsupported file content', files: ['doc.md'] });
  });

  it('rejects text lacking a trailing newline', async () => {
    const pr = scenario({ 'a.txt': 'x\n' }, { 'a.txt': 'y' }, { 'a.txt': 'z' });
    expect(await collectPrConflicts(scratch, pr, origin)).toEqual({ ok: false, reason: 'unsupported file content', files: ['a.txt'] });
  });
});

describe('parseConflictEntry', () => {
  const oid = 'c'.repeat(40);
  it('parses mode, oid, stage and a path containing spaces and newlines', () => {
    expect(parseConflictEntry(`100644 ${oid} 2\tdir/my file\nx.txt`)).toEqual({ mode: '100644', oid, stage: '2', path: 'dir/my file\nx.txt' });
  });
  it.each([
    `100644 ${oid} 0\tpath`,
    `100644 ${oid.slice(1)} 1\tpath`,
    `10064 ${oid} 1\tpath`,
    `100644 ${oid} 1 path`,
    '',
  ])('rejects %j', entry => { expect(parseConflictEntry(entry)).toBeNull(); });
});
