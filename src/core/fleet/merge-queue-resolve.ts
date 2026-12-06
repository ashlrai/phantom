/**
 * core/fleet/merge-queue-resolve.ts: host-side mechanical conflict resolution
 * for the merge-queue loop's `resolveConflict` hook
 * (src/core/drive/merge-queue-loop.ts).
 *
 * A DIRTY bridge PR whose conflicts are all mechanical — the repo-root
 * lockfile, generated docs, an append-only changelog — never needed an agent:
 * `core/fleet/conflict-resolve.ts` already classifies the paths and resolves
 * them, but nothing ran it, so every such conflict drained to a
 * `RQ-DRAIN-<repo>-<n>-<head7>` lane. This module is the missing host half:
 * it checks out the PR head in a throwaway worktree off a bare cache of the
 * base repo, runs `resolveMechanically`, and — only on `resolved` /
 * `clean-merge` — pushes the merge commit to the PR head branch
 * (fast-forward only; a moved head is refused by git, never forced).
 *
 * FAIL CLOSED. Every doubt — unreadable PR, foreign head repository, moved
 * head, fetch/worktree/push failure, a `real` or `failed` merge outcome —
 * returns 'real', which is exactly what the loop did before the hook
 * existed: the conflict goes to the agent lane. The hook is synchronous, so
 * scripts/merge-queue-loop.mjs reaches this module through
 * scripts/merge-queue-resolve.mjs (a child process), keeping all git work
 * async here where it is testable. Same-repo heads only: a fork head needs
 * the agent lane's publish path. Pushes rely on the host's git credential
 * helper; a host without push auth simply never resolves and keeps draining.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  resolveMechanically, type ConflictResolveIo, type ResolveOutcome,
} from './conflict-resolve.js';

const execFileAsync = promisify(execFile);

/** What the loop's synchronous `resolveConflict` hook needs back. */
export type MergeQueueResolveVerdict = 'resolved' | 'real';

export interface MergeQueueResolveResult {
  verdict: MergeQueueResolveVerdict;
  /** Constant reason code for host logs; absent on 'resolved'. */
  reason?: string;
}

/** git invoked as `git -C <dir> <args>`; resolves {code, stdout} and rejects
 *  only when the process cannot run at all (ENOENT). Non-zero exits are
 *  data, not exceptions. */
export type MergeQueueGit = (dir: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;

export interface MergeQueueResolveDeps {
  git: MergeQueueGit;
  /** `gh pr view`-equivalent: resolves the parsed PR record for repo#number. */
  ghPr(repo: string, number: number): Promise<unknown>;
  /** Root for the bare caches (`<root>/repos`) and worktrees (`<root>/wt`). */
  root: string;
  /** Clone and push URL for the base repo; default https://github.com/<repo>.git. */
  remoteUrl?: (repo: string) => string;
  /** Generator runner for conflict-resolve's `io.run` (argv only — the
   *  worktree is the implied cwd); default spawns argv with a bounded
   *  timeout. Tests inject a fake. */
  runGenerator?: (argv: readonly string[]) => Promise<boolean>;
  generatorTimeoutMs?: number;
}

export interface MergeQueueResolveInput {
  repo: string;
  number: number;
}

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const DEFAULT_GENERATOR_TIMEOUT_MS = 300_000;

const real = (reason: string): MergeQueueResolveResult => ({ verdict: 'real', reason });

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

interface PrHead {
  headSha: string;
  headRef: string;
  baseRef: string;
  headRepo: string;
}

/** Parse the gh/graphql PR record; null when any field needed for a safe
 *  push is missing or malformed. */
function parsePrHead(value: unknown): PrHead | null {
  const row = record(value);
  const head = record(row?.['headRepository']);
  const owner = record(head?.['owner']);
  const headRepo = typeof head?.['nameWithOwner'] === 'string' && head['nameWithOwner'].trim() !== ''
    ? head['nameWithOwner']
    : typeof owner?.['login'] === 'string' && typeof head?.['name'] === 'string'
      ? `${owner['login']}/${head['name']}` : null;
  const headSha = row?.['headRefOid'], headRef = row?.['headRefName'], baseRef = row?.['baseRefName'];
  const state = row?.['state'], isDraft = row?.['isDraft'];
  if (state !== 'OPEN' || isDraft === true || headRepo === null) return null;
  if (typeof headSha !== 'string' || !SHA_RE.test(headSha)) return null;
  if (typeof headRef !== 'string' || headRef === '' || typeof baseRef !== 'string' || baseRef === '') return null;
  return { headSha, headRef, baseRef, headRepo };
}

const safeName = (repo: string): string => repo.replace(/[^A-Za-z0-9._-]/g, '_');

async function gitOr(deps: MergeQueueResolveDeps, dir: string, args: readonly string[]): Promise<{ code: number; stdout: string } | null> {
  try {
    return await deps.git(dir, args);
  } catch {
    return null;
  }
}

/** `git check-ref-format` is the authority on what a ref name may be; the
 *  cheap charset pre-filter runs first. */
async function refFormatOk(deps: MergeQueueResolveDeps, dir: string, ref: string): Promise<boolean> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(ref) || ref.includes('..')) return false;
  const result = await gitOr(deps, dir, ['check-ref-format', `refs/heads/${ref}`]);
  return result !== null && result.code === 0;
}

/** Confined to the worktree: conflict paths are already validated upstream,
 *  this is the belt for the read/write IO. */
function worktreePath(wt: string, path: string): string {
  const resolved = join(wt, path);
  if (resolved !== wt && !resolved.startsWith(`${wt}/`)) throw new Error('path escapes worktree');
  return resolved;
}

async function spawnGenerator(cwd: string, argv: readonly string[], timeoutMs: number): Promise<boolean> {
  try {
    await execFileAsync(argv[0]!, [...argv.slice(1)], {
      cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempt mechanical resolution of one conflicting PR. Returns 'resolved'
 * only when a merge commit was pushed to the PR head branch; every other
 * outcome — including all infrastructure failures — is 'real' so the loop
 * falls back to the conflict-resolution lane exactly as before.
 */
export async function resolveMergeConflictPr(
  deps: MergeQueueResolveDeps,
  input: MergeQueueResolveInput,
): Promise<MergeQueueResolveResult> {
  const { repo, number } = input;
  if (!REPO_RE.test(repo) || !Number.isSafeInteger(number) || number < 1) return real('bad-input');

  let pr: PrHead;
  try {
    const parsed = parsePrHead(await deps.ghPr(repo, number));
    if (parsed === null) return real('pr-unreadable');
    pr = parsed;
  } catch {
    return real('gh-unavailable');
  }
  // Fork heads publish through the agent lane's own path; never push there.
  if (pr.headRepo !== repo) return real('foreign-head');

  const url = deps.remoteUrl?.(repo) ?? `https://github.com/${repo}.git`;
  const bare = join(deps.root, 'repos', `${safeName(repo)}.git`);
  const wt = join(deps.root, 'wt', `${safeName(repo)}-${number}-${process.pid.toString(36)}-${Date.now().toString(36)}`);
  // `git -C <root>` needs the directories to exist before the first call.
  await mkdir(join(deps.root, 'repos'), { recursive: true });
  await mkdir(join(deps.root, 'wt'), { recursive: true });

  // Bare cache: clone once, then refresh only the base branch per attempt.
  // A non-repo directory at the cache path is left alone and fails closed.
  if (!existsSync(join(bare, 'HEAD'))) {
    if (existsSync(bare)) return real('cache-not-repo');
    const cloned = await gitOr(deps, deps.root, ['clone', '--bare', '--quiet', url, bare]);
    if (cloned === null || cloned.code !== 0) return real('clone-failed');
  }

  // One fetch pulls the fresh base branch and this PR's head ref
  // (refs/pull/<n>/head is GitHub's canonical PR head). The '+' refspecs are
  // cache-owned refs, safe to force-update.
  const fetched = await gitOr(deps, bare, [
    'fetch', '--quiet', 'origin',
    `+refs/heads/${pr.baseRef}:refs/heads/${pr.baseRef}`,
    `+refs/pull/${number}/head:refs/mergeq/head-${number}`,
  ]);
  if (fetched === null || fetched.code !== 0) return real('fetch-failed');

  const head = await gitOr(deps, bare, ['rev-parse', `refs/mergeq/head-${number}`]);
  const base = await gitOr(deps, bare, ['rev-parse', `refs/heads/${pr.baseRef}`]);
  if (head === null || base === null || head.code !== 0 || base.code !== 0) return real('rev-parse-failed');
  // The head moved between the PR read and the fetch: resolving the stale
  // head would push a merge commit onto a branch GitHub no longer has.
  if (head.stdout.trim() !== pr.headSha) return real('head-moved');
  const baseSha = base.stdout.trim();
  if (!SHA_RE.test(baseSha)) return real('bad-base');
  if (!(await refFormatOk(deps, bare, pr.headRef)) || !(await refFormatOk(deps, bare, pr.baseRef))) {
    return real('bad-ref');
  }

  const added = await gitOr(deps, bare, ['worktree', 'add', '--detach', '--quiet', wt, `refs/mergeq/head-${number}`]);
  if (added === null || added.code !== 0) return real('worktree-failed');

  const cleanup = async (): Promise<void> => {
    await gitOr(deps, bare, ['worktree', 'remove', '--force', wt]);
    await rm(wt, { recursive: true, force: true }).catch(() => null);
    await gitOr(deps, bare, ['worktree', 'prune']);
    await gitOr(deps, bare, ['update-ref', '-d', `refs/mergeq/head-${number}`]);
  };

  try {
    const io: ConflictResolveIo = {
      git: async (args, opts) => {
        const result = await deps.git(wt, args);
        if (result.code !== 0 && opts?.allowFail !== true) throw new Error('git failed');
        return { code: result.code, stdout: result.stdout };
      },
      read: (path) => readFile(worktreePath(wt, path), 'utf8'),
      write: async (path, text) => { await writeFile(worktreePath(wt, path), text); },
      run: deps.runGenerator ?? ((argv) => spawnGenerator(wt, argv, deps.generatorTimeoutMs ?? DEFAULT_GENERATOR_TIMEOUT_MS)),
    };
    const outcome: ResolveOutcome = await resolveMechanically(io, baseSha);
    if (outcome.status !== 'resolved' && outcome.status !== 'clean-merge') {
      return real(outcome.status === 'real' ? 'merge-real' : 'merge-failed');
    }
    // Fast-forward only: the merge commit's first parent is the PR head, so
    // a head that moved since the fetch makes git refuse the push.
    const pushed = await gitOr(deps, wt, ['push', '--quiet', url, `${outcome.commit}:refs/heads/${pr.headRef}`]);
    if (pushed === null || pushed.code !== 0) return real('push-failed');
    return { verdict: 'resolved' };
  } catch {
    return real('git-error');
  } finally {
    await cleanup();
  }
}
