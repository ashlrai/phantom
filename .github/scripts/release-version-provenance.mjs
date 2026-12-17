#!/usr/bin/env node
/* global process, console, fetch */
// Release version provenance (pull_request only, read-only).
//
// release-please owns version bumps: its PR merge leaves the
// `chore(<scope>): release X.Y.Z` commit that the release train admits
// (src/core/release/train.ts isReleasePleaseCommit). A version bump that lands
// through any other PR still gets a tag and draft from auto-tag, but the train
// refuses it as release_message_mismatch and it waits as an orphan draft until
// the next release-please tag supersedes it. That happened twice: #4098
// (3.30.25) and #4735 (3.30.32), both hand-cut by RQ-UPKEEP-REL bridge jobs.
// This check stops the bump at review time instead.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA = /^[0-9a-f]{40}$/;
export const RELEASE_PLEASE_BRANCH = 'release-please--';
export const CANONICAL_REPOSITORY = 'ashlrai/phantom';

/** Read the release version carriers that release-please owns. */
export function versionCarriers(packageJson, manifestJson) {
  const pkg = packageJson === null ? null : JSON.parse(packageJson);
  const manifest = manifestJson === null ? null : JSON.parse(manifestJson);
  return { version: typeof pkg?.version === 'string' ? pkg.version : null, manifest: typeof manifest?.['.'] === 'string' ? manifest['.'] : null };
}

/**
 * Decide whether a PR may change the release version.
 * Unchanged carriers always pass. A change passes only from a same-repository
 * `release-please--*` branch, the branch the train also requires.
 */
export function judgeVersionProvenance({ base, head, headRef, headRepository }) {
  const changed = [];
  if (base.version !== head.version) changed.push(`package.json version ${base.version ?? 'missing'} -> ${head.version ?? 'missing'}`);
  if (base.manifest !== head.manifest) changed.push(`.release-please-manifest.json "." ${base.manifest ?? 'missing'} -> ${head.manifest ?? 'missing'}`);
  if (changed.length === 0) return { ok: true, reason: 'version-unchanged', changed };
  if (typeof headRef === 'string' && headRef.startsWith(RELEASE_PLEASE_BRANCH) && headRepository === CANONICAL_REPOSITORY) {
    return { ok: true, reason: 'release-please-pr', changed };
  }
  return { ok: false, reason: 'version-bump-outside-release-please', changed };
}

function show(cwd, rev, path) {
  try {
    return execFileSync('git', ['show', `${rev}:${path}`], { cwd, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');
  } catch {
    return null;
  }
}

/** Compare the merge base with the PR head in a full-history checkout. */
export function checkPullRequest({ base, head, headRef, headRepository, cwd }) {
  if (!SHA.test(base ?? '') || !SHA.test(head ?? '')) throw new Error('base and head must be exact commit SHAs');
  const mergeBase = execFileSync('git', ['merge-base', base, head], { cwd }).toString('utf8').trim();
  if (!SHA.test(mergeBase)) throw new Error('merge base unavailable');
  const carriers = (rev) => versionCarriers(show(cwd, rev, 'package.json'), show(cwd, rev, '.release-please-manifest.json'));
  return judgeVersionProvenance({ base: carriers(mergeBase), head: carriers(head), headRef, headRepository });
}

/** A merge-queue branch is gh-readonly-queue/<base>/pr-<number>-<base sha>. */
export const MERGE_QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/[^/]+\/pr-([1-9][0-9]{0,9})-[0-9a-f]{40}$/;

/**
 * merge_group has no pull_request payload, so HEAD_REF and HEAD_REPOSITORY are
 * empty there. Read the queued PR named by the merge-queue ref and judge with
 * its real head branch and repository. Only a version bump asks, so ordinary
 * queue runs make no API call.
 */
export async function resolveQueuedPullRequest({ mergeGroupHeadRef, readPull }) {
  const match = MERGE_QUEUE_REF.exec(mergeGroupHeadRef ?? '');
  if (!match) return null;
  const pull = await readPull(Number(match[1]));
  const headRef = pull?.head?.ref;
  const headRepository = pull?.head?.repo?.full_name;
  if (typeof headRef !== 'string' || typeof headRepository !== 'string') throw new Error('queued pull request head unavailable');
  return { number: Number(match[1]), headRef, headRepository };
}

async function readPullFromGitHub(number) {
  const url = 'https://api.github.com/repos/' + CANONICAL_REPOSITORY + '/pulls/' + number;
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GH_TOKEN) headers.Authorization = 'Bearer ' + process.env.GH_TOKEN;
  let response = await fetch(url, { headers });
  if (response.status === 403 && headers.Authorization) {
    delete headers.Authorization;
    response = await fetch(url, { headers });
  }
  if (!response.ok) throw new Error('queued pull request read failed: HTTP ' + response.status);
  return response.json();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input = {
      base: process.env.BASE_SHA, head: process.env.HEAD_SHA,
      headRef: process.env.HEAD_REF, headRepository: process.env.HEAD_REPOSITORY, cwd: process.cwd(),
    };
    let verdict = checkPullRequest(input);
    if (!verdict.ok && !input.headRef) {
      const queued = await resolveQueuedPullRequest({ mergeGroupHeadRef: process.env.MERGE_GROUP_HEAD_REF, readPull: readPullFromGitHub });
      if (queued) {
        console.log('release version provenance: merge queue PR #' + queued.number + ' head ' + queued.headRepository + ':' + queued.headRef);
        verdict = checkPullRequest({ ...input, headRef: queued.headRef, headRepository: queued.headRepository });
      }
    }
    if (verdict.ok) {
      console.log(`release version provenance: ${verdict.reason}`);
    } else {
      console.error(`::error::${verdict.changed.join('; ')}. Only the release-please PR may change the release version; `
        + 'the release train refuses any other tag (release_message_mismatch) and leaves it an orphan draft. '
        + 'Drop the version bump and keep release notes under the changelog Unreleased section. See docs/RELEASING.md.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`release version provenance check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
