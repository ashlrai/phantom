/**
 * `ashlr fleet union-apply` end to end against a throwaway local git "remote":
 * the pipeline (fetch → merge-tree → union resolve → patch) is real, only the
 * `gh pr view` answer is injected. Output must land only under --out.
 */
import { execFileSync } from 'node:child_process';
import { delimiter } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cmdFleetUnionApply } from '../src/cli/fleet-union-apply.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const GIT_ENV = {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let scratch: string;
let remote: string;
let headSha: string;
let conflictHeadSha: string;
const prView = (over: Record<string, unknown> = {}) => async () => ({
  ok: true,
  stdout: JSON.stringify({ number: 7, state: 'OPEN', mergeStateStatus: 'DIRTY', headRefOid: headSha, baseRefName: 'master', headRefName: 'feat', ...over }),
  stderr: '',
});
const printed = (spy: ReturnType<typeof vi.spyOn>): string => spy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');

beforeAll(() => {
  // `git fetch` is a credential CLI: the runner looks for a `phantom` executable on PATH and refuses
  // when discovery is denied. Drop PATH entries holding one so the test does not depend on the host.
  vi.stubEnv('PATH', (process.env.PATH ?? '').split(delimiter).filter(dir => dir !== '' && !existsSync(join(dir, 'phantom'))).join(delimiter));
  scratch = mkdtempSync(join(tmpdir(), 'union-apply-test-'));
  remote = join(scratch, 'remote');
  const work = join(scratch, 'work');
  mkdirSync(work);
  git(work, 'init', '--quiet', '-b', 'master');
  writeFileSync(join(work, 'list.txt'), 'start\nend\n');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'base');
  // The PR adds a line in the middle; master adds a different one at the same spot.
  git(work, 'checkout', '--quiet', '-b', 'feat');
  writeFileSync(join(work, 'list.txt'), 'start\ntheirs\nend\n');
  git(work, 'commit', '--quiet', '-am', 'pr');
  headSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '--quiet', 'master');
  writeFileSync(join(work, 'list.txt'), 'start\nours\nend\n');
  git(work, 'commit', '--quiet', '-am', 'master moves');
  // A second PR that rewrites a base line (not add-only) so it needs a model.
  git(work, 'checkout', '--quiet', '-b', 'rewrite', 'feat~1');
  writeFileSync(join(work, 'list.txt'), 'begin\nend\n');
  git(work, 'commit', '--quiet', '-am', 'rewrite');
  conflictHeadSha = git(work, 'rev-parse', 'HEAD');
  git(scratch, 'init', '--quiet', '--bare', remote);
  git(work, 'push', '--quiet', remote, 'master:refs/heads/master', `${headSha}:refs/pull/7/head`, `${conflictHeadSha}:refs/pull/8/head`);
});
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); vi.unstubAllEnvs(); });
afterEach(() => vi.restoreAllMocks());

describe('fleet union-apply', () => {
  it('is registered for dispatch', () => {
    expect(FLEET_SUBCOMMAND_LOADERS['union-apply']).toBeDefined();
  });

  it('resolves an add-only conflict into --out with a patch, ours first', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = join(scratch, 'out-ok');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out, '--json'], { gh: prView(), remote })).toBe(0);
    expect(JSON.parse(printed(log))).toEqual({ ok: true, pr: 7, out, files: ['list.txt'], patch: 'union-apply.patch' });
    expect(readFileSync(join(out, 'list.txt'), 'utf8')).toBe('start\nours\ntheirs\nend\n');
    const patch = readFileSync(join(out, 'union-apply.patch'), 'utf8');
    expect(patch).toContain('--- a/list.txt');
    expect(patch).toContain('+theirs');
    expect(readdirSync(out).sort()).toEqual(['list.txt', 'union-apply.patch']);
  });

  it('prints a human summary naming each resolved file and the patch', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = join(scratch, 'out-human');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out], { gh: prView(), remote })).toBe(0);
    expect(printed(log)).toContain('PR #7 — 1 file(s) resolved');
    expect(printed(log)).toContain('  list.txt');
    expect(printed(log)).toContain('  union-apply.patch');
  });

  it('refuses to overwrite an existing output file and leaves it untouched', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = join(scratch, 'out-clobber');
    mkdirSync(out);
    writeFileSync(join(out, 'list.txt'), 'precious\n');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out], { gh: prView(), remote })).toBe(1);
    expect(readFileSync(join(out, 'list.txt'), 'utf8')).toBe('precious\n');
    expect(existsSync(join(out, 'union-apply.patch'))).toBe(false);
  });

  it('writes nothing and exits 1 when a hunk is not add-only', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = join(scratch, 'out-needs-model');
    expect(await cmdFleetUnionApply(['--pr', '8', '--out', out], { gh: prView({ number: 8, headRefOid: conflictHeadSha }), remote })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain('list.txt');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses when the PR head moved since gh looked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = join(scratch, 'out-moved');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out], { gh: prView({ headRefOid: 'a'.repeat(40) }), remote })).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it('refuses an --out directory inside a git working tree', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tree = join(scratch, 'a-work-tree');
    mkdirSync(tree);
    git(tree, 'init', '--quiet');
    const out = join(tree, 'deep', 'out');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out], { gh: prView(), remote })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain('inside a git working tree');
    expect(existsSync(join(tree, 'deep'))).toBe(false);
  });

  it.each([
    ['not dirty', { mergeStateStatus: 'CLEAN' }],
    ['not open', { state: 'MERGED' }],
    ['undescribed', { headRefOid: 'nope' }],
  ])('refuses a PR that is %s without touching --out', async (_name, over) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = join(scratch, 'out-refused');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out], { gh: prView(over), remote })).toBe(1);
    expect(String(err.mock.calls[0]?.[0])).toContain('not a dirty open PR');
    expect(existsSync(out)).toBe(false);
  });

  it('reports gh failures and garbage as JSON when --json is set', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const out = join(scratch, 'out-gh');
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out, '--json'], { gh: async () => ({ ok: false, stdout: '', stderr: 'x' }), remote })).toBe(1);
    expect(JSON.parse(printed(log))).toEqual({ ok: false, pr: 7, reason: 'gh pr view failed' });
    log.mockClear();
    expect(await cmdFleetUnionApply(['--pr', '7', '--out', out, '--json'], { gh: async () => ({ ok: true, stdout: '{nope', stderr: '' }), remote })).toBe(1);
    expect(JSON.parse(printed(log))).toMatchObject({ ok: false, reason: 'invalid gh response' });
  });

  it.each([
    [[]], [['--pr', '7']], [['--out', 'x']], [['--pr', '0', '--out', 'x']], [['--pr', 'abc', '--out', 'x']],
    [['--pr', '1', '--pr', '2', '--out', 'x']], [['--pr', '1', '--out', '--json']], [['--pr', '1', '--out', 'x', 'extra']],
  ])('rejects bad usage %j with exit 2 before calling gh', async (args) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const gh = vi.fn(prView());
    expect(await cmdFleetUnionApply(args, { gh })).toBe(2);
    expect(gh).not.toHaveBeenCalled();
  });
});
