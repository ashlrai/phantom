/**
 * `phm publish resume` and `phm publish orphans`: finish a publish that pushed
 * its fork branch and then stopped before a PR existed (for example the shallow
 * fetch race that ended jobs with "RESULT ABORT default-fetch").
 *
 * Everything goes through the autopilot `Gh` wrapper, so tests inject a fake
 * and there is no new credential, scope or bypass path. The only writes are
 * "open a PR" and "turn on auto-merge through the merge queue" (`gh pr merge
 * --auto --squash --match-head-commit`, never `--admin`); callers that cannot
 * prove a branch is safe to arm pass `armAutoMerge: false` and the merge
 * queue's own gated path decides instead. Branches must live
 * under `codex-bridge/` on the signed-in user's own fork.
 *
 * Reads retry transient GitHub failures a bounded number of times (see
 * `retry.ts`). If GitHub stays down the result is `deferred`: the pushed branch
 * is untouched, the reason is plain, and the same command is safe to run again.
 *
 * Before any write, `resolvePublishTarget` checks the target (upstream name,
 * live default branch, the viewer's fork, found by owner if it was renamed). A
 * bad target ends as `invalid-target` with one fix and the branch kept.
 */
import { assertRepo, createPr, defaultGh, queuePrMerge, readViewer, type Gh } from '../autopilot/github.js';
import { scrubSecrets } from '../util/scrub.js';
import { FetchDeferredError, retryReads, type RetryOptions } from './retry.js';

export const PUBLISH_RESUME_SCHEMA = 'publish.resume.v1';
export const PUBLISH_ORPHANS_SCHEMA = 'publish.orphans.v1';
export const PUBLISH_BRANCH_PREFIX = 'codex-bridge/';
export const PUBLISH_UPSTREAM_OWNER = 'ashlrai';
/** Same allowlist as the pinned publisher. */
export const PUBLISH_REPOS = ['phantom', 'phantom-secrets', 'ashlr-plugin', 'locus', 'lexicon', 'ashlr-md', 'ashlr-stack'] as const;
export const ORPHAN_WINDOW_MS = 48 * 3_600_000;
const BRANCH = /^codex-bridge\/[A-Za-z0-9._-]{1,80}$/;

export type PublishResumeStatus = 'opened' | 'already-open' | 'already-merged' | 'already-on-main' | 'missing' | 'deferred' | 'invalid-target';

/** Why the publish target failed preflight; every code leaves the pushed branch untouched. */
export type PublishTargetProblem = 'upstream-missing' | 'upstream-moved' | 'no-default-branch' | 'fork-missing';

/** A resolved, verified publish target: the PR head lives on `fork`, the PR base is `defaultBranch` of `upstream`. */
export interface PublishTarget { upstream: string; owner: string; fork: string; defaultBranch: string; forkRenamed: boolean }

export interface PublishResumeResult {
  schema: typeof PUBLISH_RESUME_SCHEMA;
  status: PublishResumeStatus;
  pr_url: string | null;
  branch: string;
  repo: string;
  /** Only for `opened`: whether auto-merge is now on, and one plain sentence why not. */
  auto_merge?: { on: boolean; detail: string };
  /** Only for `deferred`: why, how many tries were made, and the command to run later. The branch is kept. */
  deferred?: { reason: string; attempts: number; retry: string };
  /** Only for `invalid-target`: what is wrong, the one fix, and the branch that was kept. Nothing was written. */
  invalid_target?: { code: PublishTargetProblem; reason: string; fix: string; retry: string; retained: { branch: string } };
  /** Set when the fork was found under a different name than the upstream's (a renamed fork). */
  fork?: string;
}

export interface PublishOrphan { branch: string; sha: string; pushed_at: string; age_hours: number }
export interface PublishOrphansResult {
  schema: typeof PUBLISH_ORPHANS_SCHEMA;
  repo: string;
  window_hours: 48;
  orphans: PublishOrphan[];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const get = async (gh: Gh, path: string): Promise<unknown> =>
  JSON.parse(await gh(['api', '-H', 'Accept: application/vnd.github+json', path]));

/** `phantom` or `ashlrai/phantom` → `phantom`; anything outside the allowlist throws. */
export function resolveRepoName(input = 'phantom'): string {
  const name = input.startsWith(`${PUBLISH_UPSTREAM_OWNER}/`) ? input.slice(PUBLISH_UPSTREAM_OWNER.length + 1) : input;
  if (!(PUBLISH_REPOS as readonly string[]).includes(name)) {
    throw new Error(`Repo "${input}" is not one of: ${PUBLISH_REPOS.join(', ')}.`);
  }
  return name;
}

/** A bare job id means `codex-bridge/<job>`; other prefixes are refused. */
export function resolveBranch(input: string): string {
  const branch = input.includes('/') ? input : `${PUBLISH_BRANCH_PREFIX}${input}`;
  if (!BRANCH.test(branch) || branch.includes('..')) throw new Error(`Branch must look like ${PUBLISH_BRANCH_PREFIX}<job>.`);
  return branch;
}

/** Thrown by `resolvePublishTarget` when the upstream, its default branch or the fork cannot be used. */
export class PublishTargetError extends Error {
  constructor(readonly code: PublishTargetProblem, reason: string, readonly fix: string) {
    super(reason);
    this.name = 'PublishTargetError';
  }
}

/** Same ref shape git accepts for a branch name, minus anything that could break a URL path segment. */
const DEFAULT_BRANCH = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,100}$/;
const isNotFound = (error: unknown): boolean => /\bHTTP 404\b|\bNot Found\b/i.test(error instanceof Error ? error.message : String(error));
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** GET that answers null for a 404 and rethrows everything else (auth errors and deferred outages stay loud). */
async function getOrNull(gh: Gh, path: string): Promise<unknown> {
  try { return await get(gh, path); } catch (error) {
    if (error instanceof FetchDeferredError || !isNotFound(error)) throw error;
    return null;
  }
}

/** A repo payload counts as `owner`'s fork of `upstream` only when GitHub says so (parent or source). */
function isForkOf(repo: Json, upstream: string, owner: string): boolean {
  return repo['fork'] === true
    && sameRepo(str(obj(repo['owner'])['login']), owner)
    && [obj(repo['parent']), obj(repo['source'])].some((r) => sameRepo(str(r['full_name']), upstream));
}

/**
 * Read-only preflight for a publish target. Verifies, before anything is written:
 * the upstream still exists under its allowlisted name (a moved or renamed
 * upstream is refused, never followed), its live default branch (a renamed
 * default such as master → main is used as-is, never guessed), and the signed-in
 * user's fork. A fork renamed away from the upstream's name is recovered by
 * looking it up in the upstream's fork list by owner; only a real fork of this
 * upstream owned by the viewer qualifies. The upstream owner publishing from the
 * upstream itself keeps working as before. Transient outages surface as
 * `FetchDeferredError`; auth and permission errors rethrow unchanged.
 */
export async function resolvePublishTarget(gh: Gh, owner: string, name: string): Promise<PublishTarget> {
  const upstream = assertRepo(`${PUBLISH_UPSTREAM_OWNER}/${name}`);
  const up = await getOrNull(gh, `repos/${upstream}`);
  if (up === null) {
    throw new PublishTargetError('upstream-missing', `${upstream} was not found, or this GitHub login cannot see it.`, `Check access with: gh repo view ${upstream}`);
  }
  const upName = str(obj(up)['full_name']);
  if (upName && !sameRepo(upName, upstream)) {
    throw new PublishTargetError('upstream-moved', `${upstream} now resolves to ${upName}; publishing only targets the allowlisted name.`, 'Update the publish allowlist through a reviewed change before publishing to the new name.');
  }
  const defaultBranch = str(obj(up)['default_branch']);
  if (!DEFAULT_BRANCH.test(defaultBranch)) {
    throw new PublishTargetError('no-default-branch', `${upstream} did not report a usable default branch.`, `Check the default branch with: gh repo view ${upstream} --json defaultBranchRef`);
  }
  const base = { upstream, owner, defaultBranch };
  const named = assertRepo(`${owner}/${name}`);
  if (sameRepo(named, upstream)) return { ...base, fork: upstream, forkRenamed: false };
  const direct = await getOrNull(gh, `repos/${named}`);
  if (direct !== null && isForkOf(obj(direct), upstream, owner)) {
    // GitHub follows the redirect of a renamed fork, so trust the returned name over the guessed one.
    const fork = assertRepo(str(obj(direct)['full_name']) || named);
    return { ...base, fork, forkRenamed: !sameRepo(fork, named) };
  }
  // Renamed fork (or `owner/name` is some unrelated repo): look for the viewer's fork among the upstream's
  // direct forks. Entries there carry no `parent`, but being in this list is what makes them its forks.
  const forks = await getOrNull(gh, `repos/${upstream}/forks?per_page=100&sort=newest`);
  const hit = (Array.isArray(forks) ? forks : []).map(obj)
    .find((f) => f['fork'] === true && sameRepo(str(obj(f['owner'])['login']), owner) && str(f['full_name']).includes('/'));
  if (hit) {
    const fork = assertRepo(str(hit['full_name']));
    return { ...base, fork, forkRenamed: !sameRepo(fork, named) };
  }
  throw new PublishTargetError('fork-missing', `${owner} has no fork of ${upstream}, so there is nothing to open a PR from.`, `Create the fork with: gh repo fork ${upstream} --clone=false, then push the branch again.`);
}

interface PrHit { number: number; url: string; state: 'open' | 'closed'; merged: boolean }

/** Every PR (any state) opened from `fork-owner:branch` into the upstream repo. */
async function prsForHead(gh: Gh, upstream: string, forkOwner: string, branch: string): Promise<PrHit[]> {
  const raw = await get(gh, `repos/${upstream}/pulls?state=all&head=${encodeURIComponent(`${forkOwner}:${branch}`)}&per_page=20`);
  if (!Array.isArray(raw)) throw new Error('GitHub returned an unexpected PR list.');
  return raw.map(obj)
    .filter((p) => str(obj(p['head'])['ref']) === branch)
    .map((p) => ({ number: Number(p['number']), url: str(p['html_url']), state: p['state'] === 'open' ? 'open' as const : 'closed' as const, merged: p['merged_at'] != null }))
    .filter((p) => Number.isSafeInteger(p.number) && p.number > 0);
}

async function forkRef(gh: Gh, fork: string, branch: string): Promise<string | null> {
  const raw = await get(gh, `repos/${fork}/git/matching-refs/heads/${branch}`);
  if (!Array.isArray(raw)) throw new Error('GitHub returned an unexpected branch list.');
  const hit = raw.map(obj).find((r) => str(r['ref']) === `refs/heads/${branch}`);
  const sha = str(obj(hit?.['object'])['sha']);
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** Same title shape as the publisher: `bridge(<job>): <subject>`. */
export function prTitle(branch: string, commitSubjects: string[]): string {
  const job = branch.slice(PUBLISH_BRANCH_PREFIX.length);
  const subject = (commitSubjects[commitSubjects.length - 1] ?? '').trim();
  if (subject.startsWith('bridge(')) return scrubSecrets(subject).slice(0, 200);
  return scrubSecrets(`bridge(${job}): ${subject || job}`).slice(0, 200);
}

/** Open the PR for a pushed fork branch; a persistent GitHub outage returns `deferred` and keeps the branch.
 * `armAutoMerge: false` opens the PR without queueing auto-merge, leaving arming to the merge queue's gated path. */
export async function resumePublish(
  opts: { branch: string; repo?: string; retry?: RetryOptions; armAutoMerge?: boolean },
  rawGh: Gh = defaultGh,
): Promise<PublishResumeResult> {
  const gh = retryReads(rawGh, opts.retry);
  const name = resolveRepoName(opts.repo);
  const branch = resolveBranch(opts.branch);
  const upstream = assertRepo(`${PUBLISH_UPSTREAM_OWNER}/${name}`);
  const base = (result: PublishResumeStatus, pr_url: string | null): PublishResumeResult =>
    ({ schema: PUBLISH_RESUME_SCHEMA, status: result, pr_url, branch, repo: upstream });
  const retry = `phm publish resume --branch ${branch}`;
  try {
    const owner = await readViewer(gh);
    const target = await resolvePublishTarget(gh, owner, name);
    const result = await resumeChecked(gh, { target, branch, armAutoMerge: opts.armAutoMerge !== false, base });
    if (target.forkRenamed) result.fork = target.fork;
    return result;
  } catch (error) {
    if (error instanceof PublishTargetError) {
      // Abort before any write: the pushed branch (and any local worktree) is kept exactly as it was.
      const result = base('invalid-target', null);
      result.invalid_target = { code: error.code, reason: scrubSecrets(error.message), fix: error.fix, retry, retained: { branch } };
      return result;
    }
    if (!(error instanceof FetchDeferredError)) throw error;
    const result = base('deferred', null);
    result.deferred = { reason: scrubSecrets(error.reason), attempts: error.attempts, retry };
    return result;
  }
}

async function resumeChecked(
  gh: Gh,
  c: { target: PublishTarget; branch: string; armAutoMerge: boolean; base: (s: PublishResumeStatus, url: string | null) => PublishResumeResult },
): Promise<PublishResumeResult> {
  const { branch, armAutoMerge, base } = c;
  const { owner, fork, upstream, defaultBranch } = c.target;

  // 1. The branch must still be on the fork, and must not already have a live PR.
  const headSha = await forkRef(gh, fork, branch);
  if (!headSha) return base('missing', null);
  const prs = await prsForHead(gh, upstream, owner, branch);
  const open = prs.find((p) => p.state === 'open');
  if (open) return base('already-open', open.url);
  const merged = prs.find((p) => p.merged);
  if (merged) return base('already-merged', merged.url);

  // 2. Is anything on the branch still missing from the (live, preflighted) default branch?
  const compare = obj(await get(gh, `repos/${upstream}/compare/${encodeURIComponent(defaultBranch)}...${encodeURIComponent(`${owner}:${branch}`)}`));
  const files = Array.isArray(compare['files']) ? compare['files'] : null;
  if (Number(compare['ahead_by']) === 0 || (files !== null && files.length === 0)) return base('already-on-main', null);

  // 3. Open the PR the way the publisher does, then queue it for auto-merge.
  const commits = (Array.isArray(compare['commits']) ? compare['commits'] : []).map((c) => str(obj(obj(c)['commit'])['message']));
  const subjects = commits.map((m) => m.split('\n')[0] ?? '');
  const tipBody = (commits[commits.length - 1] ?? '').split('\n').slice(1).join('\n').trim();
  const body = scrubSecrets([
    tipBody || subjects.map((s) => `- ${s}`).join('\n'),
    `\nResumed publish of \`${branch}\` from the fork after the first publish stopped before opening a PR.`,
  ].join('\n').trim()).slice(0, 60_000);
  const number = await createPr(upstream, { title: prTitle(branch, subjects), head: `${owner}:${branch}`, base: defaultBranch, body }, gh);
  const result = base('opened', `https://github.com/${upstream}/pull/${number}`);
  if (!armAutoMerge) {
    result.auto_merge = { on: false, detail: 'Auto-merge not armed; the merge queue evaluates the PR.' };
    return result;
  }
  try {
    await queuePrMerge(upstream, number, headSha, gh);
    result.auto_merge = { on: true, detail: 'Queued for auto-merge; required checks still decide.' };
  } catch (error) {
    // The PR exists; say so plainly rather than failing the whole resume.
    result.auto_merge = { on: false, detail: scrubSecrets(error instanceof Error ? error.message : 'Auto-merge could not be turned on.').slice(0, 200) };
  }
  return result;
}

/** Fork `codex-bridge/*` branches pushed in the last 48 h that have no PR in any state. */
export async function listPublishOrphans(
  opts: { repo?: string; now?: () => Date; retry?: RetryOptions } = {},
  rawGh: Gh = defaultGh,
): Promise<PublishOrphansResult> {
  const gh = retryReads(rawGh, opts.retry);
  const name = resolveRepoName(opts.repo);
  const owner = await readViewer(gh);
  // An invalid target throws PublishTargetError with a plain reason; the CLI prints it and exits 1.
  const { upstream, fork } = await resolvePublishTarget(gh, owner, name);
  const now = (opts.now ?? (() => new Date()))().getTime();
  const refs = await get(gh, `repos/${fork}/git/matching-refs/heads/${PUBLISH_BRANCH_PREFIX}`);
  if (!Array.isArray(refs)) throw new Error('GitHub returned an unexpected branch list.');
  const orphans: PublishOrphan[] = [];
  for (const ref of refs.map(obj)) {
    const branch = str(ref['ref']).replace(/^refs\/heads\//, '');
    const sha = str(obj(ref['object'])['sha']);
    if (!BRANCH.test(branch) || !/^[0-9a-f]{40}$/.test(sha)) continue;
    const commit = obj(await get(gh, `repos/${fork}/commits/${sha}`));
    const pushedAt = str(obj(obj(commit['commit'])['committer'])['date']);
    const age = now - Date.parse(pushedAt);
    if (!Number.isFinite(age) || age < 0 || age > ORPHAN_WINDOW_MS) continue;
    if ((await prsForHead(gh, upstream, owner, branch)).length > 0) continue;
    orphans.push({ branch, sha, pushed_at: pushedAt, age_hours: Math.round(age / 360_000) / 10 });
  }
  orphans.sort((a, b) => a.age_hours - b.age_hours || a.branch.localeCompare(b.branch));
  return { schema: PUBLISH_ORPHANS_SCHEMA, repo: upstream, window_hours: 48, orphans };
}
