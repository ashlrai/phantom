import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveMergeConflictPr, type MergeQueueGit, type MergeQueueResolveDeps,
} from '../src/core/fleet/merge-queue-resolve.js';

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

async function tmpdirPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mergeq-resolve-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** git runner shaped like the production dep: nonzero exits are data. The
 *  -c identity flags stand in for the host's global git config, which a temp
 *  HOME does not have — merge commits need an author either way. */
const git: MergeQueueGit = async (dir, args) => {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C', dir, '-c', 'user.name=MergeQ Test', '-c', 'user.email=mergeq@test', ...args,
    ], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { code: 0, stdout };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: unknown };
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: typeof err.stdout === 'string' ? err.stdout : '' };
  }
};

async function gitOut(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return stdout.trim();
}

interface Fixture {
  root: string;
  remote: string;
  repo: string;
  deps: MergeQueueResolveDeps;
  headSha: string;
}

/**
 * A local-path "GitHub": bare remote with master plus a PR head branch, and
 * refs/pull/<n>/head standing in for the canonical PR ref the fetch reads.
 * ghPr is faked; remoteUrl points clone and push at the same bare repo, so
 * 'resolved' is verified by reading the remote's head branch back.
 */
async function fixture(opts: {
  base?: Record<string, string>;
  master?: Record<string, string>;
  pr?: Record<string, string>;
  prNumber?: number;
  headRepo?: string;
  ghState?: string;
  ghHeadSha?: string;
} = {}): Promise<Fixture> {
  const root = await tmpdirPath();
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  const repo = 'test/repo';
  const prNumber = opts.prNumber ?? 7;

  await execFileAsync('git', ['init', '--bare', '--quiet', remote]);
  await execFileAsync('git', ['init', '--quiet', work]);
  await seedGit(work, ['config', 'user.name', 'Seed']);
  await seedGit(work, ['config', 'user.email', 'seed@test']);

  const base = opts.base ?? { 'f.txt': 'base\n' };
  const master = opts.master ?? {};
  const prFiles = opts.pr ?? { 'pr-default.txt': 'pr\n' };
  for (const [path, text] of Object.entries(base)) {
    await writeSeed(work, path, text);
  }
  await seedGit(work, ['add', '-A']);
  await seedGit(work, ['commit', '--quiet', '-m', 'base']);
  await seedGit(work, ['branch', '-M', 'master']);
  await seedGit(work, ['remote', 'add', 'origin', remote]);
  await seedGit(work, ['push', '--quiet', 'origin', 'master']);

  await seedGit(work, ['checkout', '--quiet', '-b', 'pr-branch']);
  for (const [path, text] of Object.entries(prFiles)) {
    await writeSeed(work, path, text);
  }
  await seedGit(work, ['add', '-A']);
  await seedGit(work, ['commit', '--quiet', '-m', 'pr head']);
  await seedGit(work, ['push', '--quiet', 'origin', 'pr-branch']);
  const headSha = await gitOut(work, ['rev-parse', 'HEAD']);

  await seedGit(work, ['checkout', '--quiet', 'master']);
  // PR-added files stay behind as untracked; drop them so the master move
  // contains only its own changes.
  await seedGit(work, ['clean', '-fdq']);
  for (const [path, text] of Object.entries(master)) {
    await writeSeed(work, path, text);
  }
  if (Object.keys(master).length > 0) {
    await seedGit(work, ['add', '-A']);
    await seedGit(work, ['commit', '--quiet', '-m', 'master move']);
    await seedGit(work, ['push', '--quiet', 'origin', 'master']);
  }

  await gitOut(remote, ['update-ref', `refs/pull/${prNumber}/head`, headSha]);

  const state = opts.ghState ?? 'OPEN';
  const ghHeadSha = opts.ghHeadSha ?? headSha;
  const ghPr = async () => ({
    state,
    isDraft: false,
    headRefOid: ghHeadSha,
    headRefName: 'pr-branch',
    baseRefName: 'master',
    headRepository: { nameWithOwner: opts.headRepo ?? repo, owner: { login: (opts.headRepo ?? repo).split('/')[0] }, name: (opts.headRepo ?? repo).split('/')[1] },
  });

  return {
    root, remote, repo, headSha,
    deps: {
      git,
      root: join(root, 'mergeq'),
      remoteUrl: () => remote,
      ghPr,
      // Generators never run for real in tests: union paths need none and
      // regenerate paths accept the base copy the fake "regeneration" leaves.
      runGenerator: async () => true,
    },
  };
}

async function seedGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return stdout;
}

async function writeSeed(dir: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), text);
}

describe('resolveMergeConflictPr', () => {
  it('resolves a clean merge and pushes the merge commit to the PR head', async () => {
    const f = await fixture({
      base: { 'a.txt': 'a\n' },
      master: { 'm.txt': 'master\n' },
      pr: { 'p.txt': 'pr\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'resolved' });
    const remoteHead = await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch']);
    expect(remoteHead).not.toBe(f.headSha);
    const parents = (await gitOut(f.remote, ['rev-list', '--parents', '-n1', remoteHead])).split(' ');
    expect(parents).toHaveLength(3);
    expect(parents[1]).toBe(f.headSha);
    // The pushed merge carries both sides' files.
    expect(await gitOut(f.remote, ['show', `${remoteHead}:m.txt`])).toBe('master');
    expect(await gitOut(f.remote, ['show', `${remoteHead}:p.txt`])).toBe('pr');
  });

  it('resolves an append-only CHANGELOG conflict by union and pushes', async () => {
    const f = await fixture({
      base: { 'CHANGELOG.md': '# Changelog\n' },
      master: { 'CHANGELOG.md': '# Changelog\n- master entry\n' },
      pr: { 'CHANGELOG.md': '# Changelog\n- pr entry\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'resolved' });
    const remoteHead = await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch']);
    const changelog = await gitOut(f.remote, ['show', `${remoteHead}:CHANGELOG.md`]);
    expect(changelog).toContain('- master entry');
    expect(changelog).toContain('- pr entry');
  });

  it('regenerates a root lockfile conflict and pushes', async () => {
    const f = await fixture({
      base: { 'package-lock.json': '{"lockfileVersion":3}\n' },
      master: { 'package-lock.json': '{"lockfileVersion":3,"master":true}\n' },
      pr: { 'package-lock.json': '{"lockfileVersion":3,"pr":true}\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'resolved' });
    const remoteHead = await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch']);
    expect(remoteHead).not.toBe(f.headSha);
  });

  it('returns real for a source-file conflict and leaves the head untouched', async () => {
    const f = await fixture({
      base: { 'src/x.ts': 'base\n' },
      master: { 'src/x.ts': 'master\n' },
      pr: { 'src/x.ts': 'pr\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result.verdict).toBe('real');
    expect(await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch'])).toBe(f.headSha);
  });

  it('returns real for a security-pinned path conflict', async () => {
    const f = await fixture({
      base: { '.github/workflows/ci.yml': 'on: push\n' },
      master: { '.github/workflows/ci.yml': 'on: push\nmaster: true\n' },
      pr: { '.github/workflows/ci.yml': 'on: push\npr: true\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result.verdict).toBe('real');
    expect(await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch'])).toBe(f.headSha);
  });

  it('returns real for a mixed mechanical+real conflict without pushing', async () => {
    const f = await fixture({
      base: { 'CHANGELOG.md': '# Changelog\n', 'src/x.ts': 'base\n' },
      master: { 'CHANGELOG.md': '# Changelog\n- master\n', 'src/x.ts': 'master\n' },
      pr: { 'CHANGELOG.md': '# Changelog\n- pr\n', 'src/x.ts': 'pr\n' },
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'real', reason: 'merge-real' });
    expect(await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch'])).toBe(f.headSha);
  });

  it('returns real for a fork head repository without cloning', async () => {
    const f = await fixture({
      base: { 'f.txt': 'base\n' },
      master: { 'f.txt': 'master\n' },
      pr: { 'f.txt': 'pr\n' },
      headRepo: 'someone-else/repo',
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'real', reason: 'foreign-head' });
    expect(existsSync(join(f.deps.root, 'repos'))).toBe(false);
  });

  it('returns real when the fetched head moved past the PR read', async () => {
    const f = await fixture({
      base: { 'f.txt': 'base\n' },
      master: { 'f.txt': 'master\n' },
      pr: { 'f.txt': 'pr\n' },
      // gh reports a stale head sha; the fetched refs/pull head is the real one.
      ghHeadSha: '0'.repeat(40),
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'real', reason: 'head-moved' });
    expect(await gitOut(f.remote, ['rev-parse', 'refs/heads/pr-branch'])).toBe(f.headSha);
  });

  it('returns real for a closed PR', async () => {
    const f = await fixture({
      base: { 'f.txt': 'base\n' },
      master: { 'f.txt': 'master\n' },
      pr: { 'f.txt': 'pr\n' },
      ghState: 'MERGED',
    });
    const result = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(result).toEqual({ verdict: 'real', reason: 'pr-unreadable' });
  });

  it('returns real for a malformed repo or PR number', async () => {
    const f = await fixture();
    expect((await resolveMergeConflictPr(f.deps, { repo: 'not a repo', number: 7 })).reason).toBe('bad-input');
    expect((await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 0 })).reason).toBe('bad-input');
  });

  it('reuses the bare cache across attempts', async () => {
    const f = await fixture({
      base: { 'f.txt': 'base\n' },
      master: { 'm.txt': 'master\n' },
      pr: { 'p.txt': 'pr\n' },
    });
    await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    const bare = join(f.deps.root, 'repos', 'test_repo.git');
    expect(existsSync(join(bare, 'HEAD'))).toBe(true);
    // A second attempt on a now-clean head still resolves (clean-merge path
    // only fires while the PR still conflicts; a fresh fetch keeps it honest).
    const again = await resolveMergeConflictPr(f.deps, { repo: f.repo, number: 7 });
    expect(['resolved', 'real']).toContain(again.verdict);
  });
});
