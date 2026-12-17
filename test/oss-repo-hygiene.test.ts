import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hygiene from '../scripts/oss-repo-hygiene.mjs';

const NOW_S = 1_800_000_000;
const DAY_S = 86_400;
const SHA = (char: string) => char.repeat(40);

type Pr = { number: number; merged: boolean | null };
function ctx(over: Record<string, unknown> = {}) {
  return { defaultBranch: 'main', protectedNames: new Set<string>(), openHeads: new Set<string>(),
    openBases: new Set<string>(), prsBySha: new Map<string, Pr[]>(), nowS: NOW_S, ...over };
}
function branch(over: Record<string, unknown> = {}) {
  return { name: 'feat/x', sha: SHA('a'), committedAt: NOW_S - 30 * DAY_S, merged: false, ...over };
}

describe('classifyBranch', () => {
  it('keeps the default, protected, release, gh-pages and open pull request branches even when merged', () => {
    const merged = { merged: true };
    expect(hygiene.classifyBranch(branch({ name: 'main', ...merged }), ctx())).toEqual({ action: 'keep', reason: 'default' });
    expect(hygiene.classifyBranch(branch(merged), ctx({ protectedNames: new Set(['feat/x']) }))).toEqual({ action: 'keep', reason: 'protected' });
    for (const name of ['release', 'release/1.2', 'releases', 'releases/1.2']) {
      expect(hygiene.classifyBranch(branch({ name, ...merged }), ctx())).toEqual({ action: 'keep', reason: 'reserved' });
    }
    expect(hygiene.classifyBranch(branch({ name: 'gh-pages', ...merged }), ctx()).reason).toBe('reserved');
    expect(hygiene.classifyBranch(branch(merged), ctx({ openHeads: new Set(['feat/x']) })).reason).toBe('open-pr');
  });

  it('keeps the base of an open pull request, because deleting it would close that pull request', () => {
    expect(hygiene.classifyBranch(branch({ merged: true }), ctx({ openBases: new Set(['feat/x']) })))
      .toEqual({ action: 'keep', reason: 'open-pr-base' });
  });

  it('does not treat a name that merely starts like a reserved one as reserved', () => {
    expect(hygiene.classifyBranch(branch({ name: 'release-notes', merged: true }), ctx())).toEqual({ action: 'review', reason: 'merged' });
    expect(hygiene.classifyBranch(branch({ name: 'gh-pages-old', merged: true }), ctx()).action).toBe('review');
  });

  it('flags a branch whose commits are on the default branch, however recent', () => {
    expect(hygiene.classifyBranch(branch({ merged: true, committedAt: NOW_S }), ctx())).toEqual({ action: 'review', reason: 'merged' });
  });

  it('flags a squash-merged branch even when it is recent', () => {
    const prsBySha = new Map([[SHA('a'), [{ number: 7, merged: true }]]]);
    expect(hygiene.classifyBranch(branch({ committedAt: NOW_S - DAY_S }), ctx({ prsBySha })))
      .toEqual({ action: 'review', reason: 'pr-merged', pr: 7 });
  });

  it('keeps a recent branch whose pull request was closed without merging, or is not yet known to be merged', () => {
    for (const merged of [false, null]) {
      const prsBySha = new Map([[SHA('a'), [{ number: 7, merged }]]]);
      expect(hygiene.classifyBranch(branch({ committedAt: NOW_S - 13 * DAY_S }), ctx({ prsBySha })))
        .toEqual({ action: 'keep', reason: 'recent-unmerged' });
    }
  });

  it('flags an old branch whose pull request is closed, and treats exactly 14 days as recent', () => {
    const prsBySha = new Map([[SHA('a'), [{ number: 7, merged: false }]]]);
    expect(hygiene.classifyBranch(branch({ committedAt: NOW_S - 14 * DAY_S - 1 }), ctx({ prsBySha })))
      .toEqual({ action: 'review', reason: 'pr-closed', pr: 7 });
    expect(hygiene.classifyBranch(branch({ committedAt: NOW_S - 14 * DAY_S }), ctx({ prsBySha })).action).toBe('keep');
  });

  it('keeps unmerged work that no pull request holds', () => {
    expect(hygiene.classifyBranch(branch(), ctx())).toEqual({ action: 'keep', reason: 'stale-no-pr' });
    expect(hygiene.classifyBranch(branch({ committedAt: NOW_S }), ctx())).toEqual({ action: 'keep', reason: 'recent-unmerged' });
    // A pull request for a different head does not cover this branch.
    const prsBySha = new Map([[SHA('b'), [{ number: 7, merged: true }]]]);
    expect(hygiene.classifyBranch(branch(), ctx({ prsBySha })).action).toBe('keep');
  });
});

describe('tagReviewCandidates', () => {
  const tag = (name: string, commit = SHA('c'), type = 'commit') => ({ name, sha: commit, commit, type });

  it('never lists a released tag, a stable version or an archive restore point', () => {
    const tags = [tag('v1.0.0'), tag('v1.1.0-rc.1', SHA('d')), tag('archive/feat/v2.0.0-beta', SHA('e')), tag('desktop-v1.0.0')];
    expect(hygiene.tagReviewCandidates(tags, new Set(['v1.1.0-rc.1']))).toEqual([]);
  });

  it('lists an unreleased pre-release tag, naming the stable tag on the same commit when there is one', () => {
    const tags = [tag('v1.0.0'), tag('v1.0.0-rc.1'), tag('v2.0.0-beta.1', SHA('d')), tag('v0.9.0-dmg-test', SHA('e'))];
    expect(hygiene.tagReviewCandidates(tags, new Set())).toEqual([
      { name: 'v1.0.0-rc.1', sha: SHA('c'), reason: 'duplicate-of-v1.0.0' },
      { name: 'v2.0.0-beta.1', sha: SHA('d'), reason: 'prerelease-no-release' },
    ]);
  });

  it('lists a tag that does not point at a commit', () => {
    expect(hygiene.tagReviewCandidates([tag('assets', SHA('f'), 'blob')], new Set()))
      .toEqual([{ name: 'assets', sha: SHA('f'), reason: 'points-at-blob' }]);
  });
});

describe('digestGaps', () => {
  const complete = () => ({
    description: 'A thing', topics: ['cli'],
    files: new Set(['README.md', 'CONTRIBUTING.md', 'AGENTS.md', '.github/ISSUE_TEMPLATE/bug.yml', '.github/pull_request_template.md']),
    readme: '# Thing\n\nWhat it is.\n\n```bash\nnpm install -g thing\n```\n\nDocs: https://example.test/docs\n\nAgents: read AGENTS.md.\n',
    labels: new Set(['good first issue']),
  });

  it('reports nothing for a complete front door', () => {
    expect(hygiene.digestGaps(complete())).toEqual([]);
  });

  it('names every missing piece', () => {
    expect(hygiene.digestGaps({ description: ' ', topics: [], files: new Set(), readme: null, labels: new Set(['bug']) })).toEqual([
      'description', 'topics', 'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'issue templates', 'PR template', 'good first issue label',
    ]);
  });

  it('only counts the install command, docs link and agent pointer when they sit in the top section', () => {
    const repo = complete();
    repo.readme = `# Thing\n\nWhat it is.\n\n## A\n\n## B\n\n## C\n\nnpm install -g thing\nhttps://example.test\nAGENTS.md\n`;
    expect(hygiene.digestGaps(repo)).toEqual(['README top: one-command install', 'README top: docs link', 'README top: agent quickstart']);
  });

  it('marks community files the organisation .github repository supplies, but not AGENTS.md', () => {
    const orgFiles = new Set(['CONTRIBUTING.md', 'AGENTS.md', '.github/ISSUE_TEMPLATE/bug.yml', '.github/PULL_REQUEST_TEMPLATE.md']);
    const repo = { ...complete(), files: new Set(['README.md']) };
    expect(hygiene.digestGaps(repo, orgFiles)).toEqual([
      'CONTRIBUTING.md (organisation default applies)', 'AGENTS.md',
      'issue templates (organisation default applies)', 'PR template (organisation default applies)',
    ]);
  });

  it('does not report the label when labels could not be read', () => {
    expect(hygiene.digestGaps({ ...complete(), labels: null })).toEqual([]);
  });
});

describe('renderMarkdown', () => {
  it('lists each review candidate with its head SHA', () => {
    const text = hygiene.renderMarkdown({ org: 'o', generatedAt: '2026-01-01T00:00:00.000Z', repos: [
      { name: 'r', branches: [
        { name: 'main', sha: SHA('1'), action: 'keep', reason: 'default' },
        { name: 'feat/x', sha: SHA('a'), action: 'review', reason: 'pr-merged', pr: 7 },
      ], tags: { total: 1, review: [] }, gaps: ['AGENTS.md'] },
      { name: 'f', skipped: 'fork (branches mirror upstream)' },
    ] });
    expect(text).toContain(`| \`feat/x\` | \`${SHA('a')}\` | pr-merged (#7) |`);
    expect(text).toContain('Branches: 2 total, 1 for review, 1 kept.');
    expect(text).toContain('Kept: 1 default.');
    expect(text).toContain('Front door gaps: AGENTS.md.');
    expect(text).toContain('Branches skipped: fork (branches mirror upstream).');
  });
});

describe('parseArgs', () => {
  it('parses plan and rejects mutation commands and flags', () => {
    expect(hygiene.parseArgs(['plan', '--repo', 'a', '--repo', 'b', '--out', 'p.json']))
      .toEqual({ command: 'plan', org: 'ashlrai', only: ['a', 'b'], out: 'p.json' });
    expect(() => hygiene.parseArgs(['apply'])).toThrow('usage');
    expect(() => hygiene.parseArgs(['plan', '--force'])).toThrow('unknown argument');
    expect(() => hygiene.parseArgs(['plan', '--org'])).toThrow('missing value');
    expect(() => hygiene.parseArgs(['plan', '--org', 'a/b'])).toThrow('invalid --org');
    expect(() => hygiene.parseArgs(['delete'])).toThrow('usage');
    expect(() => hygiene.parseArgs(['plan', '--ledger', 'deleted.tsv'])).toThrow('unknown argument');
  });
});

describe('read-only CLI', () => {
  it('rejects the apply command before reading a plan or writing a ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oss-hygiene-cli-'));
    try {
      const script = new URL('../scripts/oss-repo-hygiene.mjs', import.meta.url);
      const result = spawnSync(process.execPath, [fileURLToPath(script), 'apply', '--plan', 'missing.json',
        '--ledger', 'deleted.tsv'], { cwd: dir, encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('usage: oss-repo-hygiene.mjs plan');
      expect(result.stdout).toBe('');
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createApi', () => {
  it('uses GET to follow pages, handles 404 and reports limits without exposing the token', async () => {
    const seen: { url: string; method: string; auth?: string }[] = [];
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));
    const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string> }) => {
      seen.push({ url, method: init.method, auth: init.headers.Authorization });
      const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        ({ status, ok: status < 300, json: async () => body, headers: { get: (key: string) => headers[key] ?? null } });
      if (url.includes('/missing')) return res(404, {});
      if (url.includes('/limited')) return res(403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' });
      return res(200, url.endsWith('page=1') ? page(100) : page(3));
    };
    const api = hygiene.createApi({ token: 'sekret', fetchImpl });
    expect(await api.get('/repos/o/r/labels?per_page=100')).toHaveLength(103);
    expect(await api.get('/repos/o/missing')).toBeNull();
    const error = await api.get('/repos/o/limited').catch((caught: Error) => caught);
    expect(error.message).toContain('rate-limited until 2027-01-15T08:00:00.000Z');
    expect(error.message).not.toContain('sekret');
    expect(seen.every(call => call.method === 'GET' && call.auth === 'Bearer sekret' && call.url.startsWith('https://api.github.com/'))).toBe(true);
  });
});

describe('buildPlan against a local remote', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');
  const OLD = '2026-04-01T00:00:00Z';
  const RECENT = '2026-05-30T00:00:00Z';

  function fixture(dir: string) {
    const work = join(dir, 'work');
    const remote = join(dir, 'remote', 'r.git');
    const run = (cwd: string, args: string[], date = OLD) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
    mkdirSync(work, { recursive: true });
    mkdirSync(remote, { recursive: true });
    run(remote, ['init', '-q', '--bare', '-b', 'main']);
    run(work, ['init', '-q', '-b', 'main']);
    const commit = (file: string, text: string, date = OLD) => {
      mkdirSync(join(work, file, '..'), { recursive: true });
      writeFileSync(join(work, file), text);
      run(work, ['add', '-A'], date);
      run(work, ['commit', '-q', '-m', file], date);
      return run(work, ['rev-parse', 'HEAD']);
    };
    commit('README.md', '# R\n\nnpx r\n\nhttps://example.test/docs\n\nAgents: see AGENTS.md\n');
    for (const name of ['landed', 'open-one', 'release/1.0', 'guarded']) run(work, ['branch', name]);
    run(work, ['tag', 'v1.0.0']);
    run(work, ['tag', 'v1.0.0-rc.1']);
    run(work, ['tag', 'archive/feat/old']);
    commit('AGENTS.md', 'agents\n');
    const side = (name: string, date: string) => {
      run(work, ['checkout', '-q', '-b', name, 'main']);
      const sha = commit(`${name}.txt`, name, date);
      run(work, ['checkout', '-q', 'main']);
      return sha;
    };
    const shas = { squashedOld: side('squashed-old', OLD), squashedRecent: side('squashed-recent', RECENT),
      closedRecent: side('closed-recent', RECENT), wipOld: side('wip-old', OLD), wipRecent: side('wip-recent', RECENT),
      landed: run(work, ['rev-parse', 'landed']) };
    run(work, ['push', '-q', remote, '--all']);
    run(work, ['push', '-q', remote, '--tags']);
    run(remote, ['update-ref', 'refs/pull/7/head', shas.squashedOld]);
    run(remote, ['update-ref', 'refs/pull/8/head', shas.squashedRecent]);
    run(remote, ['update-ref', 'refs/pull/9/head', shas.closedRecent]);
    return { remote, shas, run };
  }

  it('reports candidates from real refs and asks the API only what can change a verdict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oss-hygiene-plan-'));
    try {
      const { remote, shas, run } = fixture(dir);
      const asked: string[] = [];
      const responses: Record<string, unknown> = {
        '/orgs/o/repos?type=public&per_page=100': [
          { name: 'r', default_branch: 'main', description: 'A repo', topics: ['x'], size: 1 },
          { name: 'old', default_branch: 'main', archived: true, size: 1 },
          { name: 'blank', default_branch: 'main', size: 0 },
          { name: 'mirror', default_branch: 'main', fork: true, size: 1 },
        ],
        '/repos/o/r/labels?per_page=100': [{ name: 'Good First Issue' }],
        '/repos/o/r/releases?per_page=100': [{ tag_name: 'v1.0.0' }],
        '/repos/o/r/pulls?state=open&per_page=100': [{ head: { ref: 'open-one', repo: { full_name: 'O/r' } }, base: { ref: 'main' } }],
        '/repos/o/r/branches?protected=true&per_page=100': [{ name: 'guarded' }],
        '/repos/o/r/pulls/8': { merged_at: '2026-05-30T01:00:00Z' },
        '/repos/o/r/pulls/9': { merged_at: null },
        '/repos/o/mirror/labels?per_page=100': null,
        '/repos/o/mirror/releases?per_page=100': [],
      };
      const api = { get: async (path: string) => { asked.push(path); if (!(path in responses)) throw new Error(`unexpected GET ${path}`); return responses[path]; } };
      const cacheDir = join(dir, 'cache');
      const options = { org: 'o', cacheDir, api, now: NOW, remoteUrl: () => remote };
      const remoteRefs = run(remote, ['show-ref']);
      const plan = await hygiene.buildPlan(options);

      expect(plan.repos.map((repo: { name: string; skipped?: string }) => [repo.name, repo.skipped])).toEqual([
        ['blank', 'empty repository'], ['mirror', 'fork (branches mirror upstream)'], ['old', 'archived (read-only)'], ['r', undefined]]);
      // A fork's branches are never planned, and no pull request or protection is read for it.
      expect(plan.repos[1].branches).toBeUndefined();
      expect(asked.filter(path => path.startsWith('/repos/o/mirror/')).sort()).toEqual(['/repos/o/mirror/labels?per_page=100', '/repos/o/mirror/releases?per_page=100']);
      const repo = plan.repos[3];
      const verdicts = Object.fromEntries(repo.branches.map((b: { name: string; action: string; reason: string }) => [b.name, `${b.action}:${b.reason}`]));
      expect(verdicts).toEqual({
        main: 'keep:default', landed: 'review:merged', 'open-one': 'keep:open-pr', 'release/1.0': 'keep:reserved', guarded: 'keep:protected',
        'squashed-old': 'review:pr-closed', 'squashed-recent': 'review:pr-merged', 'closed-recent': 'keep:recent-unmerged',
        'wip-old': 'keep:stale-no-pr', 'wip-recent': 'keep:recent-unmerged',
      });
      const planned = (name: string) => repo.branches.find((b: { name: string }) => b.name === name);
      expect(planned('landed').sha).toBe(shas.landed);
      expect(planned('squashed-recent')).toMatchObject({ sha: shas.squashedRecent, pr: 8 });
      expect(repo.tags).toEqual({ total: 3, review: [{ name: 'v1.0.0-rc.1', sha: shas.landed, reason: 'duplicate-of-v1.0.0' }] });
      expect(repo.gaps).toEqual(['CONTRIBUTING.md', 'issue templates', 'PR template']);
      // The old head qualifies for review whether the pull request merged or closed.
      expect(asked).not.toContain('/repos/o/r/pulls/7');
      expect(asked.filter(path => path.includes('/pulls/')).sort()).toEqual(['/repos/o/r/pulls/8', '/repos/o/r/pulls/9']);

      const cacheRepo = join(cacheDir, 'repos', 'r.git');
      const localRefs = ['for-each-ref', 'refs/heads', 'refs/tags'];
      expect(run(cacheRepo, ['for-each-ref', 'refs/tags'])).toBe('');
      run(cacheRepo, ['update-ref', 'refs/tags/local-only', shas.squashedRecent]);
      run(cacheRepo, ['update-ref', 'refs/tags/v1.0.0', shas.squashedRecent]);
      run(cacheRepo, ['update-ref', 'refs/oss-hygiene/tags/stale', shas.landed]);
      run(cacheRepo, ['update-ref', 'refs/oss-hygiene/tags/v1.0.0', shas.squashedRecent]);
      run(cacheRepo, ['config', 'fetch.pruneTags', 'true']);
      const beforeRefresh = run(cacheRepo, localRefs);

      expect(await hygiene.buildPlan(options)).toEqual(plan);
      expect(run(remote, ['show-ref'])).toBe(remoteRefs);
      expect(run(cacheRepo, localRefs)).toBe(beforeRefresh);
      expect(run(cacheRepo, ['for-each-ref', '--format=%(refname)', 'refs/oss-hygiene/tags'])).toBe(
        ['archive/feat/old', 'v1.0.0', 'v1.0.0-rc.1'].map(name => `refs/oss-hygiene/tags/${name}`).join('\n'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
