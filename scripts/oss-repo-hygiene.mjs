#!/usr/bin/env node
/* global fetch */
/**
 * Branch, tag and front-door hygiene for an organisation's public repositories.
 *
 * Usage:
 *   node scripts/oss-repo-hygiene.mjs plan [--org ashlrai] [--repo <name>]... [--cache <dir>]
 *                                          [--out plan.json] [--md report.md]
 *
 * The plan reads public Git refs and the GitHub REST API. Cached GET responses let a run
 * resume after reaching the rate limit. Branch and tag candidates are advisory.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'oss-repo-hygiene.v1';
export const RECENT_DAYS = 14;
const DAY_S = 24 * 60 * 60;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const RESERVED_BRANCH = /^(?:releases?(?:\/.*)?|gh-pages)$/;
const HEAD_SNAPSHOT = 'refs/oss-hygiene/heads/';
const TAG_SNAPSHOT = 'refs/oss-hygiene/tags/';
const STABLE_TAG = /^v?\d+\.\d+\.\d+$/;
const PRERELEASE_TAG = /^v?\d+\.\d+\.\d+[-.](?:rc|alpha|beta|pre|preview|test|canary|dev|nightly|snapshot)/i;

/**
 * Keep rules win in order. A branch is flagged for review when its commits are on the
 * default branch or its exact head matches a finished pull request.
 *
 * @param {{name: string, sha: string, committedAt: number, merged: boolean}} branch
 * @param {{defaultBranch: string, protectedNames: Set<string>, openHeads: Set<string>,
 *   openBases: Set<string>, prsBySha: Map<string, {number: number, merged: boolean | null}[]>,
 *   nowS: number}} ctx
 */
export function classifyBranch(branch, ctx) {
  const keep = reason => ({ action: 'keep', reason });
  if (branch.name === ctx.defaultBranch) return keep('default');
  if (ctx.protectedNames.has(branch.name)) return keep('protected');
  if (RESERVED_BRANCH.test(branch.name)) return keep('reserved');
  if (ctx.openHeads.has(branch.name)) return keep('open-pr');
  // Deleting the base of an open pull request closes that pull request.
  if (ctx.openBases.has(branch.name)) return keep('open-pr-base');
  if (branch.merged) return { action: 'review', reason: 'merged' };
  const recent = ctx.nowS - branch.committedAt <= RECENT_DAYS * DAY_S;
  const prs = ctx.prsBySha.get(branch.sha) ?? [];
  if (prs.length === 0) return keep(recent ? 'recent-unmerged' : 'stale-no-pr');
  const merged = prs.find(pr => pr.merged === true);
  if (merged) return { action: 'review', reason: 'pr-merged', pr: merged.number };
  if (recent) return keep('recent-unmerged');
  return { action: 'review', reason: 'pr-closed', pr: prs[0].number };
}

/**
 * Flag unusual or unreleased tags for review.
 *
 * @param {{name: string, sha: string, commit: string, type: string}[]} tags
 * @param {Set<string>} releaseTags
 */
export function tagReviewCandidates(tags, releaseTags) {
  const out = [];
  for (const tag of tags) {
    if (tag.name.startsWith('archive/') || releaseTags.has(tag.name)) continue;
    if (tag.type !== 'commit') out.push({ name: tag.name, sha: tag.sha, reason: `points-at-${tag.type}` });
    else if (PRERELEASE_TAG.test(tag.name)) {
      const twin = tags.find(other => other.commit === tag.commit && STABLE_TAG.test(other.name));
      out.push({ name: tag.name, sha: tag.sha, reason: twin ? `duplicate-of-${twin.name}` : 'prerelease-no-release' });
    }
  }
  return out;
}

const INSTALL_COMMAND = /\b(?:npm (?:i|install)|npx|pnpm (?:add|dlx)|bun (?:add|x|install)|bunx|brew install|cargo install|pip install|pipx install|uvx?|go install|claude plugin|curl [^\n]*\|\s*(?:sh|bash))\b/;
const AGENT_POINTER = /AGENTS\.md|llms\.txt|\bMCP\b|\bagents?\b/i;
const DOCS_LINK = /\]\((?:https?:\/\/[^)\s]+|\.?\/?docs\/[^)\s]*)\)|https?:\/\/[^\s)>"']+/;
const PR_TEMPLATES = ['.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md', 'PULL_REQUEST_TEMPLATE.md', 'docs/pull_request_template.md',
  'docs/PULL_REQUEST_TEMPLATE.md'];

/** The first screen of a README: everything before the third `## ` heading, at most 80 lines. */
export function readmeTop(text) {
  const lines = text.split('\n');
  let headings = 0, end = Math.min(lines.length, 80);
  for (let i = 0; i < end; i++) if (/^## /.test(lines[i]) && ++headings === 3) { end = i; break; }
  return lines.slice(0, end).join('\n');
}

/**
 * What a newcomer or an agent would miss. `orgFiles` holds the organisation `.github`
 * repository's paths; GitHub serves those as defaults for CONTRIBUTING and the templates.
 *
 * @param {{description: string, topics: string[], files: Set<string>, readme: string | null,
 *   labels: Set<string> | null}} repo
 * @param {Set<string>} orgFiles
 */
export function digestGaps(repo, orgFiles = new Set()) {
  const gaps = [];
  const has = (files, paths) => paths.some(path => files.has(path));
  const fileGap = (id, paths, inheritable) => {
    if (has(repo.files, paths)) return;
    gaps.push(inheritable && has(orgFiles, paths) ? `${id} (organisation default applies)` : id);
  };
  if (!repo.description.trim()) gaps.push('description');
  if (repo.topics.length === 0) gaps.push('topics');
  if (repo.readme === null) gaps.push('README.md');
  else {
    const top = readmeTop(repo.readme);
    if (!INSTALL_COMMAND.test(top)) gaps.push('README top: one-command install');
    if (!DOCS_LINK.test(top)) gaps.push('README top: docs link');
    if (!AGENT_POINTER.test(top)) gaps.push('README top: agent quickstart');
  }
  fileGap('CONTRIBUTING.md', ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md'], true);
  fileGap('AGENTS.md', ['AGENTS.md'], false);
  if (![...repo.files].some(path => path.startsWith('.github/ISSUE_TEMPLATE/'))) {
    gaps.push([...orgFiles].some(path => path.startsWith('.github/ISSUE_TEMPLATE/'))
      ? 'issue templates (organisation default applies)' : 'issue templates');
  }
  fileGap('PR template', PR_TEMPLATES, true);
  if (repo.labels && !repo.labels.has('good first issue')) gaps.push('good first issue label');
  return gaps;
}

export function renderMarkdown(plan) {
  const lines = [`Plan generated ${plan.generatedAt} for ${plan.org} (${plan.repos.length} public repositories).`, ''];
  for (const repo of plan.repos) {
    lines.push(`### ${repo.name}`, '');
    if (repo.skipped) {
      lines.push(`Branches skipped: ${repo.skipped}.`);
      if (!repo.tags) { lines.push(''); continue; }
    } else {
      const candidates = repo.branches.filter(branch => branch.action === 'review');
      const kept = repo.branches.filter(branch => branch.action === 'keep');
      lines.push(`Branches: ${repo.branches.length} total, ${candidates.length} for review, ${kept.length} kept.`);
      if (candidates.length) {
        lines.push('', '| Branch | Head SHA | Reason |', '| --- | --- | --- |',
          ...candidates.map(b => `| \`${b.name}\` | \`${b.sha}\` | ${b.reason}${b.pr ? ` (#${b.pr})` : ''} |`));
      }
      const reasons = new Map();
      for (const branch of kept) reasons.set(branch.reason, (reasons.get(branch.reason) ?? 0) + 1);
      if (kept.length) lines.push('', `Kept: ${[...reasons].map(([reason, n]) => `${n} ${reason}`).join(', ')}.`);
    }
    lines.push('', `Tags: ${repo.tags.total} total, ${repo.tags.review.length} for owner review.`,
      ...repo.tags.review.map(t => `- \`${t.name}\` \`${t.sha}\` ${t.reason}`));
    lines.push('', repo.gaps.length ? `Front door gaps: ${repo.gaps.join('; ')}.` : 'Front door: complete.', '');
  }
  return lines.join('\n');
}

// ---- IO ---------------------------------------------------------------------------------------

function git(dir, args) {
  return execFileSync('git', dir ? ['-C', dir, ...args] : args,
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

function tryGit(dir, args) {
  try { return git(dir, args); } catch { return null; }
}

export function createApi({ cacheDir = null, token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'oss-repo-hygiene' };
  if (token) headers.Authorization = `Bearer ${token}`;
  async function request(path) {
    const res = await fetchImpl(`https://api.github.com${path}`, { method: 'GET', headers });
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      const reset = new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000).toISOString();
      throw new Error(`rate-limited until ${reset}; rerun with the same --cache to resume${token ? '' : ', or set GH_TOKEN'}`);
    }
    return res;
  }
  /** GET every page; null on 404. Cached on disk when cacheDir is set. */
  async function get(path) {
    const file = cacheDir && join(cacheDir, `${encodeURIComponent(path)}.json`);
    if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    let body = null;
    for (let page = 1; ; page++) {
      const paged = path.includes('per_page=') ? `${path}&page=${page}` : path;
      const res = await request(paged);
      if (res.status === 404) break;
      if (!res.ok) throw new Error(`GET ${paged} -> ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json) || !path.includes('per_page=')) { body = json; break; }
      body = [...(body ?? []), ...json];
      if (json.length < 100) break;
    }
    if (file) writeFileSync(file, JSON.stringify(body));
    return body;
  }
  return { get };
}

const githubUrl = (org, name) => `https://github.com/${org}/${name}.git`;

function syncClone(url, name, cacheDir) {
  const dir = join(cacheDir, 'repos', `${name}.git`);
  if (!existsSync(dir)) git(null, ['clone', '-q', '--bare', '--no-tags', '--filter=tree:0', url, dir]);
  // Refresh cached observations in a private namespace, leaving branches and tags untouched.
  git(dir, ['fetch', '-q', '--prune', '--no-prune-tags', '--no-tags', '--refmap=', '--filter=tree:0',
    url, `+refs/heads/*:${HEAD_SNAPSHOT}*`, `+refs/tags/*:${TAG_SNAPSHOT}*`]);
  return dir;
}

function readRepoFiles(dir, defaultBranch) {
  const files = new Set();
  const ref = `${HEAD_SNAPSHOT}${defaultBranch}`;
  for (const path of ['', '.github/', '.github/ISSUE_TEMPLATE/', 'docs/']) {
    const out = tryGit(dir, ['ls-tree', '--name-only', ref, ...(path ? [path] : [])]);
    for (const line of (out ?? '').split('\n')) if (line) files.add(line);
  }
  const readmeName = [...files].find(path => /^readme(\.md)?$/i.test(path));
  return { files, readme: readmeName ? tryGit(dir, ['show', `${ref}:${readmeName}`]) : null };
}

async function planRepo(meta, { org, api, cacheDir, nowS, orgFiles, remoteUrl }) {
  const base = { name: meta.name, defaultBranch: meta.default_branch };
  if (!SAFE_NAME.test(meta.name)) return { ...base, skipped: 'unsafe repository name' };
  if (meta.archived) return { ...base, skipped: 'archived (read-only)' };
  if (meta.size === 0) return { ...base, skipped: 'empty repository' };
  const url = remoteUrl(org, meta.name);
  const dir = syncClone(url, meta.name, cacheDir);
  const repoPath = `/repos/${org}/${meta.name}`;
  const { files, readme } = readRepoFiles(dir, meta.default_branch);
  const labels = await api.get(`${repoPath}/labels?per_page=100`);
  const gaps = digestGaps({ description: meta.description ?? '', topics: meta.topics ?? [], files, readme,
    labels: labels && new Set(labels.map(label => label.name.toLowerCase())) }, meta.name === '.github' ? new Set() : orgFiles);

  const tags = git(dir, ['for-each-ref', TAG_SNAPSHOT, '--format=%(refname)%09%(objectname)%09%(*objectname)%09%(objecttype)%09%(*objecttype)'])
    .split('\n').filter(Boolean).map(line => {
      const [ref, sha, peeled, type, peeledType] = line.split('\t');
      return { name: ref.slice(TAG_SNAPSHOT.length), sha, commit: peeled || sha, type: peeledType || type };
    });
  // Releases only matter when some tag would be listed without them.
  const releases = tagReviewCandidates(tags, new Set()).length ? await api.get(`${repoPath}/releases?per_page=100`) : [];
  const tagPlan = { total: tags.length, review: tagReviewCandidates(tags, new Set((releases ?? []).map(r => r.tag_name))) };

  // A fork's extra branches mirror its upstream; they are not this organisation's to prune.
  if (meta.fork) return { ...base, skipped: 'fork (branches mirror upstream)', tags: tagPlan, gaps };

  const heads = git(dir, ['for-each-ref', HEAD_SNAPSHOT, '--format=%(refname)%09%(objectname)%09%(committerdate:unix)'])
    .split('\n').filter(Boolean).map(line => {
      const [ref, sha, at] = line.split('\t');
      return { name: ref.slice(HEAD_SNAPSHOT.length), sha, committedAt: Number(at) };
    });
  const mergedNames = new Set(git(dir, ['for-each-ref', HEAD_SNAPSHOT, '--merged', `${HEAD_SNAPSHOT}${meta.default_branch}`, '--format=%(refname)'])
    .split('\n').filter(Boolean).map(ref => ref.slice(HEAD_SNAPSHOT.length)));
  let branches = heads.map(head => ({ ...head, action: 'keep', reason: 'default' }));
  if (heads.length > 1) {
    const open = await api.get(`${repoPath}/pulls?state=open&per_page=100`) ?? [];
    const prsBySha = new Map();
    const wanted = new Set(heads.map(head => head.sha));
    for (const line of git(dir, ['ls-remote', url, 'refs/pull/*/head']).split('\n')) {
      const match = /^([0-9a-f]{40})\trefs\/pull\/(\d+)\/head$/.exec(line);
      if (match && wanted.has(match[1])) prsBySha.set(match[1], [...(prsBySha.get(match[1]) ?? []), { number: Number(match[2]), merged: null }]);
    }
    const ctx = { defaultBranch: meta.default_branch, nowS, prsBySha, protectedNames: new Set(),
      openHeads: new Set(open.filter(pr => pr.head.repo?.full_name?.toLowerCase() === `${org}/${meta.name}`.toLowerCase()).map(pr => pr.head.ref)),
      openBases: new Set(open.map(pr => pr.base.ref)) };
    const classifyAll = async () => {
      const out = [];
      for (const head of heads) {
        const branch = { ...head, merged: mergedNames.has(head.name) };
        let verdict = classifyBranch(branch, ctx);
        // Only a recent head with a finished pull request needs the merged/closed distinction.
        if (verdict.reason === 'recent-unmerged' && prsBySha.has(head.sha)) {
          for (const pr of prsBySha.get(head.sha)) pr.merged ??= Boolean((await api.get(`${repoPath}/pulls/${pr.number}`))?.merged_at);
          verdict = classifyBranch(branch, ctx);
        }
        out.push({ name: head.name, sha: head.sha, committedAt: head.committedAt, ...verdict });
      }
      return out;
    };
    branches = await classifyAll();
    // Protection can only turn a review candidate into a keep, so it is read when there is one.
    if (branches.some(planned => planned.action === 'review')) {
      ctx.protectedNames = new Set((await api.get(`${repoPath}/branches?protected=true&per_page=100`) ?? []).map(b => b.name));
      branches = await classifyAll();
    }
  }
  return { ...base, branches, tags: tagPlan, gaps };
}

export async function buildPlan({ org, only = [], cacheDir, api, now = Date.now(), remoteUrl = githubUrl }) {
  mkdirSync(join(cacheDir, 'repos'), { recursive: true });
  const all = await api.get(`/orgs/${org}/repos?type=public&per_page=100`);
  if (!all) throw new Error(`organisation not found: ${org}`);
  const metas = all.filter(meta => only.length === 0 || only.includes(meta.name)).sort((a, b) => a.name.localeCompare(b.name));
  const orgMeta = all.find(meta => meta.name === '.github');
  const orgFiles = orgMeta ? readRepoFiles(syncClone(remoteUrl(org, '.github'), '.github', cacheDir), orgMeta.default_branch).files : new Set();
  const repos = [];
  for (const meta of metas) repos.push(await planRepo(meta, { org, api, cacheDir, nowS: Math.floor(now / 1000), orgFiles, remoteUrl }));
  return { schema: SCHEMA, org, generatedAt: new Date(now).toISOString(), repos };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'plan') throw new Error('usage: oss-repo-hygiene.mjs plan (see the header of this file)');
  const options = { command, org: 'ashlrai', only: [] };
  const flags = { '--org': 'org', '--cache': 'cache', '--out': 'out', '--md': 'md' };
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i + 1];
    if (rest[i] !== '--repo' && !flags[rest[i]]) throw new Error(`unknown argument: ${rest[i]}`);
    if (!value || value.startsWith('--')) throw new Error(`missing value for ${rest[i]}`);
    if (rest[i] === '--repo') options.only.push(value); else options[flags[rest[i]]] = value;
    i++;
  }
  if (!SAFE_NAME.test(options.org)) throw new Error('invalid --org');
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const print = line => process.stdout.write(`${line}\n`);
  const cacheDir = resolve(options.cache ?? mkdtempSync(join(tmpdir(), 'oss-repo-hygiene-')));
  mkdirSync(join(cacheDir, 'api'), { recursive: true });
  const plan = await buildPlan({ org: options.org, only: options.only, cacheDir, api: createApi({ cacheDir: join(cacheDir, 'api') }) });
  if (options.out) writeFileSync(resolve(options.out), `${JSON.stringify(plan, null, 2)}\n`);
  const markdown = renderMarkdown(plan);
  if (options.md) writeFileSync(resolve(options.md), `${markdown}\n`);
  if (!options.out && !options.md) print(markdown);
  const candidates = plan.repos.reduce((sum, repo) => sum + (repo.branches ?? []).filter(b => b.action === 'review').length, 0);
  print(`${plan.repos.length} repositories, ${candidates} branches for review (cache: ${cacheDir})`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`oss-repo-hygiene: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
