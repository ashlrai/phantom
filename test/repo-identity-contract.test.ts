/**
 * Public contract of src/core/fleet/repo-identity.ts — the one bridge from an
 * enrolled checkout path to the GitHub `owner/name` that holds, grants, PRs
 * and merges are keyed by.
 *
 * Pinned here: the mirror-layout shortcut, the origin-only `.git/config`
 * read (directory and linked-worktree forms), that every unprovable case is
 * null rather than a guess, that a changed config is re-read, and how loose
 * labels resolve against the enrolled set. Remote-URL grammar itself is
 * pinned in authority-repository-binding.test.ts and the every-remote read
 * in fleet-supply-work.test.ts.
 *
 * HOME is relocated to a fresh temp directory per test.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  fleetMirrorsDir,
  gitConfigPathOf,
  repoIdentityOfPath,
  resetRepoIdentityCache,
  resolveRepoLabel,
} from '../src/core/fleet/repo-identity.js';

const savedHome = process.env['HOME'];
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'repo-identity-contract-'));
  mkdirSync(join(scratch, 'home'));
  process.env['HOME'] = join(scratch, 'home');
  resetRepoIdentityCache();
});

afterEach(() => {
  process.env['HOME'] = savedHome;
  resetRepoIdentityCache();
  rmSync(scratch, { recursive: true, force: true });
});

function gitConfig(remotes: Record<string, string>): string {
  return [
    '[core]',
    '\trepositoryformatversion = 0',
    ...Object.entries(remotes).flatMap(([name, url]) => [`[remote "${name}"]`, `\turl = ${url}`, `\tfetch = +refs/heads/*:refs/remotes/${name}/*`]),
    '[branch "main"]',
    '\tremote = origin',
    '',
  ].join('\n');
}

/** A checkout with a real `.git` directory holding `config`. */
function checkout(name: string, remotes: Record<string, string>): string {
  const repo = join(scratch, name);
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'config'), gitConfig(remotes));
  return repo;
}

describe('repoIdentityOfPath — the mirror layout', () => {
  it('maps <mirrors>/<owner>__<repo> without reading any file', () => {
    const mirror = join(fleetMirrorsDir(), 'ashlrai__binshield');
    // Deliberately no directory and no .git: the layout alone is the proof.
    expect(repoIdentityOfPath(mirror)).toBe('ashlrai/binshield');
    expect(repoIdentityOfPath(join(fleetMirrorsDir(), 'some-org__repo.with_dots-1'))).toBe('some-org/repo.with_dots-1');
  });

  it('follows a relocated HOME', () => {
    expect(fleetMirrorsDir()).toBe(join(scratch, 'home', '.ashlr', 'fleet', 'mirrors'));
  });

  it.each([
    ['no separator', 'ashlrai-binshield'],
    ['owner starts with a hyphen', '-ashlrai__binshield'],
    ['owner longer than GitHub allows', `${'a'.repeat(40)}__repo`],
    ['dot repo name', 'ashlrai__.'],
    ['dot-dot repo name', 'ashlrai__..'],
  ])('a mirror name that is not a repository (%s) proves nothing', (_why, name) => {
    expect(repoIdentityOfPath(join(fleetMirrorsDir(), name))).toBeNull();
  });

  it('the shortcut applies only directly under the mirrors directory', () => {
    expect(repoIdentityOfPath(join(fleetMirrorsDir(), 'nested', 'ashlrai__binshield'))).toBeNull();
    expect(repoIdentityOfPath(join(scratch, 'ashlrai__binshield'))).toBeNull();
  });

  it('a mirror whose name does not parse still answers from its origin', () => {
    const mirror = join(fleetMirrorsDir(), 'odd-name');
    mkdirSync(join(mirror, '.git'), { recursive: true });
    writeFileSync(join(mirror, '.git', 'config'), gitConfig({ origin: 'git@github.com:ashlrai/phantom.git' }));
    expect(repoIdentityOfPath(mirror)).toBe('ashlrai/phantom');
  });
});

describe('repoIdentityOfPath — the origin remote', () => {
  it.each([
    ['https', 'https://github.com/ashlrai/phantom.git'],
    ['https without .git', 'https://github.com/ashlrai/phantom'],
    ['scp-style ssh', 'git@github.com:ashlrai/phantom.git'],
    ['ssh URL', 'ssh://git@github.com/ashlrai/phantom'],
  ])('reads a %s origin', (_kind, url) => {
    expect(repoIdentityOfPath(checkout('repo', { origin: url }))).toBe('ashlrai/phantom');
  });

  it('reads only origin, never another remote', () => {
    const repo = checkout('fork', { upstream: 'https://github.com/ashlrai/phantom.git' });
    expect(repoIdentityOfPath(repo)).toBeNull();
    const both = checkout('both', {
      upstream: 'https://github.com/ashlrai/phantom.git',
      origin: 'https://github.com/someone/phantom.git',
    });
    expect(repoIdentityOfPath(both)).toBe('someone/phantom');
  });

  it('a non-GitHub origin is unknown, not guessed', () => {
    expect(repoIdentityOfPath(checkout('gl', { origin: 'https://gitlab.com/ashlrai/phantom.git' }))).toBeNull();
    expect(repoIdentityOfPath(checkout('local', { origin: '/srv/git/phantom.git' }))).toBeNull();
  });

  it('no .git, an empty config, or an oversized config is null', () => {
    mkdirSync(join(scratch, 'plain'));
    expect(repoIdentityOfPath(join(scratch, 'plain'))).toBeNull();
    expect(repoIdentityOfPath(join(scratch, 'does-not-exist'))).toBeNull();
    const empty = checkout('empty', {});
    expect(repoIdentityOfPath(empty)).toBeNull();
    const big = checkout('big', { origin: 'https://github.com/ashlrai/phantom.git' });
    writeFileSync(join(big, '.git', 'config'), `${gitConfig({ origin: 'https://github.com/ashlrai/phantom.git' })}#${'x'.repeat(256 * 1024)}\n`);
    expect(repoIdentityOfPath(big)).toBeNull();
  });

  it('re-reads the config after it changes', () => {
    const repo = checkout('moving', { origin: 'https://github.com/ashlrai/old-name.git' });
    expect(repoIdentityOfPath(repo)).toBe('ashlrai/old-name');
    writeFileSync(join(repo, '.git', 'config'), gitConfig({ origin: 'https://github.com/ashlrai/new-name.git' }));
    // Force a distinct mtime so the test does not depend on filesystem timestamp granularity.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, '.git', 'config'), later, later);
    expect(repoIdentityOfPath(repo)).toBe('ashlrai/new-name');
  });
});

describe('linked worktrees', () => {
  function worktree(gitdirLine: (main: string) => string): { main: string; wt: string } {
    const main = checkout('main', { origin: 'git@github.com:ashlrai/phantom.git' });
    const gitdir = join(main, '.git', 'worktrees', 'wt1');
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    const wt = join(scratch, 'wt1');
    mkdirSync(wt);
    writeFileSync(join(wt, '.git'), `${gitdirLine(main)}\n`);
    return { main, wt };
  }

  it('follows an absolute gitdir and its commondir to the main repo config', () => {
    const { main, wt } = worktree(m => `gitdir: ${join(m, '.git', 'worktrees', 'wt1')}`);
    expect(gitConfigPathOf(wt)).toBe(join(main, '.git', 'config'));
    expect(repoIdentityOfPath(wt)).toBe('ashlrai/phantom');
  });

  it('resolves a relative gitdir against the worktree', () => {
    const { main, wt } = worktree(() => 'gitdir: ../main/.git/worktrees/wt1');
    expect(gitConfigPathOf(wt)).toBe(join(main, '.git', 'config'));
    expect(repoIdentityOfPath(wt)).toBe('ashlrai/phantom');
  });

  it('a .git file without a gitdir line proves nothing', () => {
    mkdirSync(join(scratch, 'broken'));
    writeFileSync(join(scratch, 'broken', '.git'), 'not a pointer\n');
    expect(gitConfigPathOf(join(scratch, 'broken'))).toBeNull();
    expect(repoIdentityOfPath(join(scratch, 'broken'))).toBeNull();
  });
});

describe('resolveRepoLabel', () => {
  it('passes an owner/name label through, trimmed', () => {
    expect(resolveRepoLabel('  ashlrai/phantom \n', [])).toBe('ashlrai/phantom');
  });

  it('resolves an absolute path and a unique bare directory name (case-insensitive)', () => {
    const repo = checkout('Phantom', { origin: 'https://github.com/ashlrai/phantom.git' });
    expect(resolveRepoLabel(repo, [repo])).toBe('ashlrai/phantom');
    expect(resolveRepoLabel('phantom', [repo])).toBe('ashlrai/phantom');
    expect(resolveRepoLabel('PHANTOM', [repo])).toBe('ashlrai/phantom');
  });

  it('an ambiguous bare name resolves to nothing', () => {
    const a = checkout(join('a', 'phantom'), { origin: 'https://github.com/ashlrai/phantom.git' });
    const b = checkout(join('b', 'phantom'), { origin: 'https://github.com/someone/phantom.git' });
    expect(resolveRepoLabel('phantom', [a, b])).toBeNull();
  });

  it('a bare repo name finds its unique mirror', () => {
    const mirror = join(fleetMirrorsDir(), 'ashlrai__binshield');
    expect(resolveRepoLabel('binshield', [mirror])).toBe('ashlrai/binshield');
    expect(resolveRepoLabel('binshield', [mirror, join(fleetMirrorsDir(), 'other__binshield')])).toBeNull();
  });

  it('an unknown name is null', () => {
    expect(resolveRepoLabel('nothing-here', [])).toBeNull();
    expect(resolveRepoLabel('', [])).toBeNull();
  });
});
