/**
 * The contributor plan names its repository: every repo-relative path it
 * carries — the working-today docs, the enrollment spec, each verb answer —
 * resolves against `repo`/`repoUrl` so a --json consumer on a machine with no
 * clone fetches them directly instead of guessing the tracker. Text mode
 * prints the same repository line over the plan.
 */
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdNodeContributor } from '../src/cli/node-contributor.js';
import {
  CONTRIBUTOR_PLAN_COMMAND,
  CONTRIBUTOR_REPO,
  CONTRIBUTOR_REPO_URL,
  CONTRIBUTOR_SPEC,
  CONTRIBUTOR_VERBS,
  contributorPlan,
  contributorVerbAnswer,
} from '../src/core/drive/nodes/contributor.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  return { log, error };
}

describe('contributor plan names its repository', () => {
  it('carries the repo slug and HTTPS URL every path resolves against', () => {
    const plan = contributorPlan();
    expect(plan.repo).toBe('ashlrai/phantom');
    expect(plan.repoUrl).toBe('https://github.com/ashlrai/phantom');
    expect(CONTRIBUTOR_REPO).toBe(plan.repo);
    expect(CONTRIBUTOR_REPO_URL).toBe(plan.repoUrl);
  });

  it('gives every working-today path a fetchable URL on the default branch', () => {
    const plan = contributorPlan();
    expect(plan.today.length).toBeGreaterThan(0);
    for (const p of plan.today) {
      expect(p.url).toBe(`${plan.repoUrl}/blob/master/${p.path}`);
      // The URL must actually resolve the named path — a stray prefix or a
      // path that is already a URL would break the join silently.
      expect(p.path).not.toMatch(/^https?:/);
      expect(p.url.startsWith(`${plan.repoUrl}/blob/master/docs/`) ||
        p.url.startsWith(`${plan.repoUrl}/blob/master/examples/`)).toBe(true);
    }
  });

  it('gives the enrollment spec the same fetchable URL treatment', () => {
    const plan = contributorPlan();
    expect(plan.broker.spec).toBe(CONTRIBUTOR_SPEC);
    expect(plan.broker.specUrl).toBe(`${plan.repoUrl}/blob/master/${CONTRIBUTOR_SPEC}`);
  });

  it('every advertised repo-relative path exists in the checkout', () => {
    // The plan's today/spec/guide paths become blob URLs an outside
    // contributor's agent fetches verbatim — a renamed or moved doc would
    // 404 every onboarding surface while the URL-shape tests above still
    // pass, so the paths themselves are pinned against the tree.
    const plan = contributorPlan();
    const advertised = [...new Set([...plan.today.map(p => p.path), plan.guide, plan.broker.spec])];
    for (const path of advertised) {
      expect(path.startsWith('/') || path.split('/').includes('..')).toBe(false);
      expect(existsSync(new URL(`../${path}`, import.meta.url)),
        `${path} is advertised but missing from the checkout`).toBe(true);
    }
  });

  it('every verb answer names the repo its repo-relative paths resolve against', () => {
    for (const v of CONTRIBUTOR_VERBS) {
      const answer = contributorVerbAnswer(v);
      expect(answer).toMatchObject({ verb: v, repo: CONTRIBUTOR_REPO, repoUrl: CONTRIBUTOR_REPO_URL,
        plan: CONTRIBUTOR_PLAN_COMMAND });
      const today = answer['today'] as { path: string; url: string }[];
      expect(today.length).toBe(contributorPlan().today.length);
      for (const p of today) {
        expect(p.url).toBe(`${CONTRIBUTOR_REPO_URL}/blob/master/${p.path}`);
      }
    }
  });
});

describe('contributor CLI surfaces the repository', () => {
  it('the --json plan carries repo, repoUrl, per-path urls and specUrl', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['--json'])).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const plan = JSON.parse(log.mock.calls[0]![0] as string);
    expect(plan).toMatchObject({
      command: 'contributor', readOnly: true, repo: 'ashlrai/phantom',
      repoUrl: 'https://github.com/ashlrai/phantom',
      broker: { specUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md' },
    });
    expect(plan.today[0]).toMatchObject({
      path: 'examples/first-verified-change/README.md',
      url: 'https://github.com/ashlrai/phantom/blob/master/examples/first-verified-change/README.md',
    });
  });

  it('text mode prints the repository over the repo-relative paths', async () => {
    const { log, error } = capture();
    expect(await cmdNodeContributor([])).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('Repository: https://github.com/ashlrai/phantom');
    expect(out).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(error).not.toHaveBeenCalled();
  });

  it('verb --json answers carry repo and repoUrl beside the local-registry fields', async () => {
    const { log } = capture();
    const localNodes = vi.fn(async () => []);
    // ghAuth, ghScopes, fork, providerSignIn, npmRegistry, githubGit and
    // githubApi are injected so the status read never spawns a real
    // `gh auth status`, `gh api` fork read, `codex login status`,
    // `claude auth status`, `npm ping` or github.com/api.github.com
    // fetch.
    expect(await cmdNodeContributor(['status', '--json'],
      { localNodes, ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok' })).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({
      verb: 'status', readOnly: true, enrolled: false, repo: 'ashlrai/phantom',
      repoUrl: 'https://github.com/ashlrai/phantom', localNodes: [],
    });
    expect(out.today[0].url).toContain('https://github.com/ashlrai/phantom/blob/master/');
  });
});
