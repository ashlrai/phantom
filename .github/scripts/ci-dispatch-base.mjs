/* global process, console */
// Secret-scan base for a workflow_dispatch on a merge queue ref or a revert/ ref.
//
// HEAD^1 hides every earlier commit of a multi-commit branch, so a dispatch on
// these refs scans from merge-base(origin/master, HEAD) instead. Anything that
// cannot be resolved throws, and the calling step fails closed. Other events
// and other dispatch refs print nothing and keep their existing scan base.
//
// GitHub expressions have no regex, so job conditions use the prefix
// refs/heads/gh-readonly-queue/master/pr- and this exact pattern is enforced here and in the
// gate. A ref under gh-readonly-queue/ that does not match fails the scan.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const BASE_BRANCH = 'master';
export const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/master\/pr-[1-9][0-9]*-[0-9a-f]{40}$/;
const QUEUE_PREFIX = 'refs/heads/gh-readonly-queue/';
const REVERT_PREFIX = 'refs/heads/revert/';
const SHA = /^[0-9a-f]{40}$/;

/** The base branch to diff against, null when this event keeps its normal scan base. */
export function dispatchBaseBranch({ event, ref }) {
  if (event !== 'workflow_dispatch') return null;
  const name = String(ref ?? '');
  if (name.startsWith(QUEUE_PREFIX)) {
    if (!QUEUE_REF.test(name)) throw new Error('refusing a merge queue ref that is not gh-readonly-queue/master/pr-N-<sha>');
    return BASE_BRANCH;
  }
  if (name.startsWith(REVERT_PREFIX)) {
    if (name.includes('..') || !/^refs\/heads\/revert\/[A-Za-z0-9._/-]+$/.test(name)) throw new Error('refusing a malformed revert ref');
    return BASE_BRANCH;
  }
  return null;
}

function defaultGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** merge-base(origin/<base>, head), or null when the event keeps its normal base. Throws when unresolved. */
export function resolveDispatchScanBase({ event, ref, head, cwd = process.cwd(), git = defaultGit }) {
  const branch = dispatchBaseBranch({ event, ref });
  if (!branch) return null;
  if (!SHA.test(head ?? '')) throw new Error('head sha missing');
  if (git(cwd, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    git(cwd, ['fetch', '--no-tags', '--filter=blob:none', '--unshallow', 'origin']);
  }
  git(cwd, ['fetch', '--no-tags', '--filter=blob:none', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  let base = '';
  try {
    base = git(cwd, ['merge-base', `refs/remotes/origin/${branch}`, head]).trim();
  } catch {
    base = '';
  }
  if (!SHA.test(base)) throw new Error(`no merge base between origin/${branch} and ${head}`);
  return base;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const base = resolveDispatchScanBase({ event: process.env.EVENT_NAME, ref: process.env.REF_NAME_FULL, head: process.env.HEAD_SHA });
    if (base) process.stdout.write(`${base}\n`);
  } catch (error) {
    console.error(`secret scan base unresolved: ${error.message}`);
    process.exit(1);
  }
}
