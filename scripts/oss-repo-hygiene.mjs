#!/usr/bin/env node
/* global fetch */
/**
 * Branch, tag and front-door hygiene for an organisation's public repositories.
 *
 * Usage:
 *   node scripts/oss-repo-hygiene.mjs plan [--org ashlrai] [--repo <name>]... [--cache <dir>]
 *                                          [--out plan.json] [--md report.md]
 *   node scripts/oss-repo-hygiene.mjs apply --plan plan.json [--ledger deleted.tsv]
 *
 * `plan` only reads: public git refs (treeless bare clones) and the GitHub REST API. It works
 * without a token inside the anonymous quota; GET responses are cached under --cache, so a run
 * that stops on the rate limit resumes where it left off. `apply` needs GH_TOKEN or GITHUB_TOKEN
 * and deletes only the branches a plan marks `delete`, after re-reading each head: a branch that
 * moved or gained an open pull request since the plan is skipped. Every deletion is appended to
 * the ledger with its head SHA before the next one starts, so
 * `git push origin <sha>:refs/heads/<branch>` restores it.
 *
 * Tags are never deleted here. `plan` lists pre-release tags without a GitHub Release for an
 * owner to review; `archive/*` tags are restore points and are always kept.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'oss-repo-hygiene.v1';
export const RECENT_DAYS = 14;
export const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DAY_S = 24 * 60 * 60;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const RESERVED_BRANCH = /^(release\/.*|gh-pages)$/;
const STABLE_TAG = /^v?\d+\.\d+\.\d+$/;
const PRERELEASE_TAG = /^v?\d+\.\d+\.\d+[-.](?:rc|alpha|beta|pre|preview|test|canary|dev|nightly|snapshot)/i;

/**
 * Decide one branch. Keep rules win in order; a branch is deleted only when its commits are on
 * the default branch, or when its exact head is the head of a pull request that is no longer
 * open (so the commits stay reachable at refs/pull/<n>/head after the branch is gone).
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
  if (branch.merged) return { action: 'delete', reason: 'merged' };
  const recent = ctx.nowS - branch.committedAt <= RECENT_DAYS * DAY_S;
  const prs = ctx.prsBySha.get(branch.sha) ?? [];
  if (prs.length === 0) return keep(recent ? 'recent-unmerged' : 'stale-no-pr');
  const merged = prs.find(pr => pr.merged === true);
  if (merged) return { action: 'delete', reason: 'pr-merged', pr: merged.number };
  if (recent) return keep('recent-unmerged');
  return { action: 'delete', reason: 'pr-closed', pr: prs[0].number };
}

/**
 * Tags an owner may want to remove. Report only: nothing here proves that no package registry,
 * tap or install script still points at the tag.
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
      const deletes = repo.branches.filter(branch => branch.action === 'delete');
      const kept = repo.branches.filter(branch => branch.action === 'keep');
      lines.push(`Branches: ${repo.branches.length} total, ${deletes.length} to delete, ${kept.length} kept.`);
      if (deletes.length) {
        lines.push('', '| Branch | Head SHA | Reason |', '| --- | --- | --- |',
          ...deletes.map(b => `| \`${b.name}\` | \`${b.sha}\` | ${b.reason}${b.pr ? ` (#${b.pr})` : ''} |`));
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
  async function request(method, path) {
    const res = await fetchImpl(`https://api.github.com${path}`, { method, headers });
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
      const res = await request('GET', paged);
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
  return { get, request, hasToken: Boolean(token) };
}

const githubUrl = (org, name) => `https://github.com/${org}/${name}.git`;

function syncClone(url, name, cacheDir) {
  const dir = join(cacheDir, 'repos', `${name}.git`);
  if (existsSync(dir)) git(dir, ['fetch', '-q', '--prune', '--filter=tree:0', url, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*']);
  else git(null, ['clone', '-q', '--bare', '--filter=tree:0', url, dir]);
  return dir;
}

function readRepoFiles(dir, defaultBranch) {
  const files = new Set();
  const ref = `refs/heads/${defaultBranch}`;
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

  const tags = git(dir, ['for-each-ref', 'refs/tags', '--format=%(refname)%09%(objectname)%09%(*objectname)%09%(objecttype)%09%(*objecttype)'])
    .split('\n').filter(Boolean).map(line => {
      const [ref, sha, peeled, type, peeledType] = line.split('\t');
      return { name: ref.slice('refs/tags/'.length), sha, commit: peeled || sha, type: peeledType || type };
    });
  // Releases only matter when some tag would be listed without them.
  const releases = tagReviewCandidates(tags, new Set()).length ? await api.get(`${repoPath}/releases?per_page=100`) : [];
  const tagPlan = { total: tags.length, review: tagReviewCandidates(tags, new Set((releases ?? []).map(r => r.tag_name))) };

  // A fork's extra branches mirror its upstream; they are not this organisation's to prune.
  if (meta.fork) return { ...base, skipped: 'fork (branches mirror upstream)', tags: tagPlan, gaps };

  const heads = git(dir, ['for-each-ref', 'refs/heads', '--format=%(refname)%09%(objectname)%09%(committerdate:unix)'])
    .split('\n').filter(Boolean).map(line => {
      const [ref, sha, at] = line.split('\t');
      return { name: ref.slice('refs/heads/'.length), sha, committedAt: Number(at) };
    });
  const mergedNames = new Set(git(dir, ['for-each-ref', 'refs/heads', '--merged', `refs/heads/${meta.default_branch}`, '--format=%(refname)'])
    .split('\n').filter(Boolean).map(ref => ref.slice('refs/heads/'.length)));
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
    // Protection can only turn a delete into a keep, so it is read when there is one.
    if (branches.some(planned => planned.action === 'delete')) {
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

/**
 * Delete the branches a plan marks `delete`. Each head is re-read first; anything that changed
 * since the plan is skipped, never forced.
 */
export async function applyPlan(plan, { api, ledger, now = Date.now(), write = () => {} }) {
  if (plan?.schema !== SCHEMA) throw new Error('not an oss-repo-hygiene plan');
  if (!api.hasToken) throw new Error('apply needs GH_TOKEN or GITHUB_TOKEN');
  const age = now - Date.parse(plan.generatedAt);
  if (!(age >= 0 && age <= PLAN_MAX_AGE_MS)) throw new Error('plan is older than 24 hours; run plan again');
  const results = [];
  for (const repo of plan.repos) {
    if (repo.skipped || !SAFE_NAME.test(repo.name)) continue;
    for (const branch of repo.branches.filter(candidate => candidate.action === 'delete')) {
      const repoPath = `/repos/${plan.org}/${repo.name}`;
      const ref = encodeURIComponent(branch.name).replaceAll('%2F', '/');
      const done = status => { results.push({ repo: repo.name, branch: branch.name, sha: branch.sha, status }); write(`${repo.name}\t${branch.name}\t${branch.sha}\t${status}`); };
      const head = await api.request('GET', `${repoPath}/git/ref/heads/${ref}`);
      if (head.status === 404) { done('already-gone'); continue; }
      if (!head.ok) { done(`read-failed-${head.status}`); continue; }
      if ((await head.json()).object?.sha !== branch.sha) { done('skipped-moved'); continue; }
      const open = await api.request('GET', `${repoPath}/pulls?state=open&head=${encodeURIComponent(`${plan.org}:${branch.name}`)}`);
      const asBase = await api.request('GET', `${repoPath}/pulls?state=open&base=${encodeURIComponent(branch.name)}`);
      if (!open.ok || !asBase.ok) { done('read-failed-pulls'); continue; }
      if ((await open.json()).length || (await asBase.json()).length) { done('skipped-open-pr'); continue; }
      appendFileSync(ledger, `${new Date(now).toISOString()}\t${repo.name}\t${branch.name}\t${branch.sha}\t${branch.reason}\n`);
      const res = await api.request('DELETE', `${repoPath}/git/refs/heads/${ref}`);
      done(res.status === 204 ? 'deleted' : `delete-failed-${res.status}`);
    }
  }
  return results;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'plan' && command !== 'apply') throw new Error('usage: oss-repo-hygiene.mjs plan|apply (see the header of this file)');
  const options = { command, org: 'ashlrai', only: [] };
  const flags = { '--org': 'org', '--cache': 'cache', '--out': 'out', '--md': 'md', '--plan': 'plan', '--ledger': 'ledger' };
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i + 1];
    if (rest[i] !== '--repo' && !flags[rest[i]]) throw new Error(`unknown argument: ${rest[i]}`);
    if (!value || value.startsWith('--')) throw new Error(`missing value for ${rest[i]}`);
    if (rest[i] === '--repo') options.only.push(value); else options[flags[rest[i]]] = value;
    i++;
  }
  if (!SAFE_NAME.test(options.org)) throw new Error('invalid --org');
  if (command === 'apply' && !options.plan) throw new Error('apply needs --plan <file>');
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const print = line => process.stdout.write(`${line}\n`);
  if (options.command === 'plan') {
    const cacheDir = resolve(options.cache ?? mkdtempSync(join(tmpdir(), 'oss-repo-hygiene-')));
    mkdirSync(join(cacheDir, 'api'), { recursive: true });
    const plan = await buildPlan({ org: options.org, only: options.only, cacheDir, api: createApi({ cacheDir: join(cacheDir, 'api') }) });
    if (options.out) writeFileSync(resolve(options.out), `${JSON.stringify(plan, null, 2)}\n`);
    const markdown = renderMarkdown(plan);
    if (options.md) writeFileSync(resolve(options.md), `${markdown}\n`);
    if (!options.out && !options.md) print(markdown);
    const deletes = plan.repos.reduce((sum, repo) => sum + (repo.branches ?? []).filter(b => b.action === 'delete').length, 0);
    print(`${plan.repos.length} repositories, ${deletes} branches to delete (cache: ${cacheDir})`);
    return 0;
  }
  const plan = JSON.parse(readFileSync(resolve(options.plan), 'utf8'));
  const ledger = resolve(options.ledger ?? 'oss-repo-hygiene-deleted.tsv');
  const results = await applyPlan(plan, { api: createApi(), ledger, write: print });
  print(`${results.filter(row => row.status === 'deleted').length} deleted, ${results.filter(row => row.status !== 'deleted').length} not deleted (ledger: ${ledger})`);
  return results.some(row => /failed/.test(row.status)) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`oss-repo-hygiene: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
