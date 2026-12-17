/**
 * Public contract of src/core/verse/path-guard.ts — the roots a Verse
 * workspace root or an enrolled repo may never name.
 *
 * The async/sync equivalence of the guard is pinned in
 * verse-async-folder-access-314.test.ts; this suite pins WHAT the guard
 * answers: which paths are refused, the exact operator-facing wording for each
 * deny root and reach, the symlink-escape rule, and that an accepted path is
 * returned in its physical spelling. Every case runs through both the sync and
 * the async entry point so the two can never disagree about a verdict.
 *
 * HOME is relocated to a fresh temp directory per test; nothing here touches
 * the real home.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  checkGuardedPath,
  checkGuardedPathAsync,
  checkWorkspaceRootPath,
  checkWorkspaceRootPathAsync,
  deniedScopeRoot,
  ENROLLMENT_PHRASING,
  expandHomePrefix,
  isDirectoryPath,
  isDirectoryPathAsync,
  isUnderPath,
  MAX_GUARDED_PATH_CHARS,
  scopeDenyRoots,
  WORKSPACE_ROOT_PHRASING,
  type GuardedPathCheck,
} from '../src/core/verse/path-guard.js';

const savedHome = process.env['HOME'];
let home: string;
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'path-guard-contract-'));
  home = join(scratch, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
});

afterEach(() => {
  process.env['HOME'] = savedHome;
  rmSync(scratch, { recursive: true, force: true });
});

/** Workspace-root verdict through BOTH entry points; fails if they disagree. */
async function workspaceVerdict(raw: string, artifactsRoot?: string): Promise<GuardedPathCheck> {
  const sync = checkWorkspaceRootPath(raw, artifactsRoot);
  const async = await checkWorkspaceRootPathAsync(raw, artifactsRoot);
  expect(async).toEqual(sync);
  return sync;
}

/** Enrollment verdict (directory optional, as `unenroll` uses it) through both entry points. */
async function enrollmentVerdict(raw: string, requireDirectory: boolean): Promise<GuardedPathCheck> {
  const opts = { requireDirectory, phrasing: ENROLLMENT_PHRASING };
  const sync = checkGuardedPath(raw, opts);
  expect(await checkGuardedPathAsync(raw, opts)).toEqual(sync);
  return sync;
}

describe('shape checks come before any filesystem look', () => {
  it.each([
    ['', 'path is required'],
    ['relative/repo', 'path must be absolute'],
    ['./repo', 'path must be absolute'],
    ['~someone-else/repo', 'path must be absolute'],
    [`/tmp/a\0b`, 'path must not contain NUL bytes'],
    [`/${'a'.repeat(MAX_GUARDED_PATH_CHARS)}`, `path must be at most ${MAX_GUARDED_PATH_CHARS} characters`],
  ])('%j is refused: %s', async (raw, error) => {
    expect(await workspaceVerdict(raw)).toEqual({ ok: false, error });
  });

  it('a path of exactly the limit is not refused for length', async () => {
    const raw = `/${'a'.repeat(MAX_GUARDED_PATH_CHARS - 1)}`;
    expect(raw).toHaveLength(MAX_GUARDED_PATH_CHARS);
    expect(await workspaceVerdict(raw)).toEqual({ ok: false, error: 'path must be an existing directory' });
  });
});

describe('deny roots and their reach (workspace-root wording)', () => {
  it('the filesystem root itself is refused, but only exactly', async () => {
    expect(await workspaceVerdict(sep)).toEqual({ ok: false, error: 'the filesystem root cannot be used as a workspace root' });
  });

  it('the home directory is refused, spelled plainly or as ~ / ~/', async () => {
    const error = 'your home directory cannot be used as a workspace root';
    expect(await workspaceVerdict(home)).toEqual({ ok: false, error });
    expect(await workspaceVerdict('~')).toEqual({ ok: false, error });
    expect(await workspaceVerdict('~/')).toEqual({ ok: false, error });
    expect(await workspaceVerdict(`${home}/./`)).toEqual({ ok: false, error });
  });

  it('a directory that contains the home directory is refused', async () => {
    expect(await workspaceVerdict(dirname(home))).toEqual({
      ok: false, error: 'path contains your home directory and cannot be used as a workspace root',
    });
    expect(await workspaceVerdict('~/..')).toEqual({
      ok: false, error: 'path contains your home directory and cannot be used as a workspace root',
    });
  });

  it('~/.ashlr, anything under it, and anything around it are refused', async () => {
    mkdirSync(join(home, '.ashlr', 'verse'), { recursive: true });
    expect(await workspaceVerdict('~/.ashlr')).toEqual({ ok: false, error: '~/.ashlr cannot be used as a workspace root' });
    expect(await workspaceVerdict('~/.ashlr/verse')).toEqual({
      ok: false, error: 'path is under ~/.ashlr and cannot be used as a workspace root',
    });
  });

  it('the artifacts root is refused under and around, and an override replaces the default', async () => {
    const artifacts = join(scratch, 'elsewhere', 'artifacts');
    mkdirSync(join(artifacts, 'run-1'), { recursive: true });
    expect(await workspaceVerdict(join(artifacts, 'run-1'), artifacts)).toEqual({
      ok: false, error: 'path is under ~/.codex/artifacts and cannot be used as a workspace root',
    });
    expect(await workspaceVerdict(join(scratch, 'elsewhere'), artifacts)).toEqual({
      ok: false, error: 'path contains ~/.codex/artifacts and cannot be used as a workspace root',
    });
    // With the override in place, the default ~/.codex/artifacts is an ordinary directory.
    mkdirSync(join(home, '.codex', 'artifacts'), { recursive: true });
    expect((await workspaceVerdict('~/.codex/artifacts', artifacts)).ok).toBe(true);
    expect(await workspaceVerdict('~/.codex/artifacts')).toEqual({
      ok: false, error: '~/.codex/artifacts cannot be used as a workspace root',
    });
  });

  it('a sibling whose name merely starts like a deny root is allowed (segment boundaries)', async () => {
    mkdirSync(join(home, '.ashlr-old'), { recursive: true });
    const verdict = await workspaceVerdict('~/.ashlr-old');
    expect(verdict).toEqual({ ok: true, path: realpathSync.native(join(home, '.ashlr-old')) });
  });
});

describe('accepted paths', () => {
  it('an existing project under home is accepted and returned in its physical spelling', async () => {
    mkdirSync(join(home, 'code', 'app'), { recursive: true });
    const physical = realpathSync.native(join(home, 'code', 'app'));
    expect(await workspaceVerdict(join(home, 'code', 'app'))).toEqual({ ok: true, path: physical });
    expect(await workspaceVerdict('~/code/app')).toEqual({ ok: true, path: physical });
    expect(await workspaceVerdict(join(home, 'code', 'x', '..', 'app'))).toEqual({ ok: true, path: physical });
  });

  it('a workspace root must be an existing directory', async () => {
    writeFileSync(join(home, 'notes.txt'), 'x');
    expect(await workspaceVerdict('~/missing')).toEqual({ ok: false, error: 'path must be an existing directory' });
    expect(await workspaceVerdict('~/notes.txt')).toEqual({ ok: false, error: 'path must be an existing directory' });
  });

  it('enrollment without requireDirectory accepts a deleted repo and returns its lexical path', async () => {
    expect(await enrollmentVerdict(join(home, 'gone', '..', 'gone-repo'), false)).toEqual({
      ok: true, path: join(home, 'gone-repo'),
    });
    expect(await enrollmentVerdict(join(home, 'gone-repo'), true)).toEqual({
      ok: false, error: 'path must be an existing directory',
    });
  });
});

describe('symlink escapes are judged by where they resolve', () => {
  it('a link that resolves under ~/.ashlr is refused with the "resolves" wording', async () => {
    mkdirSync(join(home, '.ashlr', 'fleet'), { recursive: true });
    symlinkSync(join(home, '.ashlr', 'fleet'), join(home, 'innocent'));
    expect(await workspaceVerdict('~/innocent')).toEqual({
      ok: false, error: 'path resolves under ~/.ashlr and cannot be used as a workspace root',
    });
  });

  it('a link to the home directory or one of its ancestors is refused', async () => {
    const outside = join(scratch, 'links');
    mkdirSync(outside);
    symlinkSync(home, join(outside, 'my-home'));
    symlinkSync(sep, join(outside, 'root'));
    symlinkSync(scratch, join(outside, 'around-home'));
    expect(await workspaceVerdict(join(outside, 'my-home'))).toEqual({
      ok: false, error: 'your home directory cannot be used as a workspace root',
    });
    expect(await workspaceVerdict(join(outside, 'root'))).toEqual({
      ok: false, error: 'the filesystem root cannot be used as a workspace root',
    });
    expect(await workspaceVerdict(join(outside, 'around-home'))).toEqual({
      ok: false, error: 'path contains your home directory and cannot be used as a workspace root',
    });
  });

  it('a link to an ordinary project is accepted as the link target', async () => {
    mkdirSync(join(home, 'code', 'real'), { recursive: true });
    symlinkSync(join(home, 'code', 'real'), join(home, 'alias'));
    expect(await workspaceVerdict('~/alias')).toEqual({ ok: true, path: realpathSync.native(join(home, 'code', 'real')) });
  });
});

describe('enrollment wording is the pre-existing copy, verbatim', () => {
  it.each([
    ['~', 'your home directory cannot be enrolled as autonomous scope'],
    ['~/.ashlr', '~/.ashlr cannot be enrolled as autonomous scope'],
    ['~/.ashlr/x', 'path is under ~/.ashlr and cannot be enrolled'],
    ['~/..', 'path contains your home directory and cannot be enrolled'],
  ])('%s → %s', async (raw, error) => {
    expect(await enrollmentVerdict(raw, false)).toEqual({ ok: false, error });
  });

  it('the two phrasings are distinct registries with distinct words', () => {
    expect(ENROLLMENT_PHRASING).toEqual({ self: 'enrolled as autonomous scope', short: 'enrolled' });
    expect(WORKSPACE_ROOT_PHRASING).toEqual({ self: 'used as a workspace root', short: 'used as a workspace root' });
  });
});

describe('building blocks', () => {
  it('expandHomePrefix expands only this user\'s ~ and ~/ forms', () => {
    expect(expandHomePrefix('~')).toBe(home);
    expect(expandHomePrefix('~/a/b')).toBe(join(home, 'a', 'b'));
    expect(expandHomePrefix('~other/a')).toBe('~other/a');
    expect(expandHomePrefix('/abs/~/x')).toBe('/abs/~/x');
  });

  it('isUnderPath is inclusive and respects path-segment boundaries', () => {
    expect(isUnderPath('/a/b', '/a/b')).toBe(true);
    expect(isUnderPath('/a/b/c', '/a/b')).toBe(true);
    expect(isUnderPath('/a/b/c', '/a/b/')).toBe(true);
    expect(isUnderPath('/a/bc', '/a/b')).toBe(false);
    expect(isUnderPath('/a', '/a/b')).toBe(false);
    expect(isUnderPath('/a/b/../c', '/a/b')).toBe(false);
    expect(isUnderPath('/anything', '/')).toBe(true);
  });

  it('isDirectoryPath answers false (never throws) for files and missing paths', async () => {
    writeFileSync(join(home, 'f'), 'x');
    for (const [path, expected] of [[home, true], [join(home, 'f'), false], [join(home, 'nope'), false]] as const) {
      expect(isDirectoryPath(path)).toBe(expected);
      expect(await isDirectoryPathAsync(path)).toBe(expected);
    }
  });

  it('scopeDenyRoots follows a relocated HOME on every call', () => {
    const roots = scopeDenyRoots('/art');
    expect(roots.map(r => [r.label, r.reach])).toEqual([
      ['the filesystem root', 'exact'],
      ['your home directory', 'ancestor'],
      ['~/.ashlr', 'both'],
      ['~/.codex/artifacts', 'both'],
    ]);
    expect(roots[1]!.path).toBe(home);
    const moved = join(scratch, 'moved-home');
    process.env['HOME'] = moved;
    expect(scopeDenyRoots('/art')[2]!.path).toBe(join(moved, '.ashlr'));
  });

  it('deniedScopeRoot reports the first rule tripped and null when clear', () => {
    const roots = scopeDenyRoots('/art');
    expect(deniedScopeRoot(join(home, 'repo'), roots, 'is', WORKSPACE_ROOT_PHRASING)).toBeNull();
    expect(deniedScopeRoot('/art/x', roots, 'resolves', ENROLLMENT_PHRASING))
      .toBe('path resolves under ~/.codex/artifacts and cannot be enrolled');
    expect(deniedScopeRoot('/art/x', roots, 'is', ENROLLMENT_PHRASING))
      .toBe('path is under ~/.codex/artifacts and cannot be enrolled');
  });
});
