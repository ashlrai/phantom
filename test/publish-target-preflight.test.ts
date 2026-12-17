/**
 * Publish target preflight: `phm publish resume|orphans|sweep` verify the
 * upstream, its live default branch and the signed-in user's fork before any
 * write. Invalid targets abort with `invalid-target`, open nothing and keep the
 * pushed branch; renamed forks and renamed default branches are recovered
 * safely; the allowlist, auth errors and the no-arm sweep path stay intact.
 */
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Gh } from '../src/core/autopilot/github.js';
import { cmdPublish } from '../src/cli/publish.js';
import { sweepPublishResumes } from '../src/core/fleet/publish-resume-sweep.js';
import { listPublishOrphans, PublishTargetError, resolvePublishTarget, resumePublish } from '../src/core/publish/resume.js';

const SHA = 'a'.repeat(40);
const BRANCH = 'codex-bridge/RQ-DEMO';
const instant = { sleep: async () => {} };
const notFound = (path: string) => new Error(`gh api ${path}: HTTP 404: Not Found (https://api.github.com/${path})`);
const forkOf = (full: string, login = 'mine') => ({ full_name: full, fork: true, owner: { login }, parent: { full_name: 'ashlrai/phantom' } });

interface Target {
  /** Upstream payload; `null` means 404. */
  upstream?: Record<string, unknown> | null;
  /** `repos/mine/phantom` payload; `null` means 404. */
  named?: Record<string, unknown> | null;
  /** `repos/ashlrai/phantom/forks` list. */
  forks?: Array<Record<string, unknown>>;
  /** Repo that holds the pushed branch. */
  branchOn?: string;
  login?: string;
  /** Error thrown for every read of the upstream (auth / outage cases). */
  upstreamError?: string;
}

function fakeGh(t: Target) {
  const calls: string[][] = [];
  const login = t.login ?? 'mine';
  const branchOn = t.branchOn ?? 'mine/phantom';
  const gh: Gh = async (args) => {
    calls.push(args);
    const line = args.join(' ');
    const path = args[args.length - 1]!;
    if (args[0] === 'pr') return '';
    if (args.includes('POST')) return JSON.stringify({ number: 42 });
    if (path === 'user') return JSON.stringify({ login });
    if (path.startsWith('repos/ashlrai/phantom/forks?')) return JSON.stringify(t.forks ?? []);
    if (path.includes('/git/matching-refs/')) {
      if (!path.startsWith(`repos/${branchOn}/`)) throw notFound(path);
      return JSON.stringify([{ ref: `refs/heads/${BRANCH}`, object: { sha: SHA } }]);
    }
    if (path.includes('/pulls?')) return '[]';
    if (path.includes('/compare/')) return JSON.stringify({ ahead_by: 1, files: [{ filename: 'a.ts' }], commits: [{ commit: { message: 'Add it' } }] });
    if (path.startsWith(`repos/${branchOn}/commits/`)) return JSON.stringify({ commit: { committer: { date: '2026-12-15T07:00:00Z' } } });
    if (path === 'repos/ashlrai/phantom') {
      if (t.upstreamError) throw new Error(t.upstreamError);
      if (t.upstream === null) throw notFound(path);
      return JSON.stringify(t.upstream ?? { full_name: 'ashlrai/phantom', default_branch: 'master' });
    }
    if (path === `repos/${login}/phantom`) {
      if (t.named === null) throw notFound(path);
      return JSON.stringify(t.named ?? forkOf(`${login}/phantom`, login));
    }
    throw new Error(`unexpected call: ${line}`);
  };
  return { gh, calls };
}
const writes = (calls: string[][]) => calls.filter((c) => c[0] === 'pr' || c.some((a) => a === 'POST' || a === 'PUT' || a === 'PATCH' || a === 'DELETE'));

describe('resolvePublishTarget', () => {
  it('accepts the usual fork and the live default branch', async () => {
    expect(await resolvePublishTarget(fakeGh({}).gh, 'mine', 'phantom'))
      .toEqual({ upstream: 'ashlrai/phantom', owner: 'mine', fork: 'mine/phantom', defaultBranch: 'master', forkRenamed: false });
  });
  it('keeps the upstream owner publishing from the upstream itself', async () => {
    const t = await resolvePublishTarget(fakeGh({ login: 'ashlrai' }).gh, 'ashlrai', 'phantom');
    expect(t).toMatchObject({ fork: 'ashlrai/phantom', forkRenamed: false });
  });
  it('refuses a same-named repo that is not a fork of the upstream', async () => {
    const named = { full_name: 'mine/phantom', fork: false, owner: { login: 'mine' } };
    await expect(resolvePublishTarget(fakeGh({ named }).gh, 'mine', 'phantom')).rejects.toMatchObject({ code: 'fork-missing' });
    const otherParent = { ...forkOf('mine/phantom'), parent: { full_name: 'evil/phantom' }, source: { full_name: 'evil/phantom' } };
    await expect(resolvePublishTarget(fakeGh({ named: otherParent }).gh, 'mine', 'phantom')).rejects.toBeInstanceOf(PublishTargetError);
  });
  it('ignores forks owned by someone else', async () => {
    const gh = fakeGh({ named: null, forks: [forkOf('other/phantom-x', 'other')] }).gh;
    await expect(resolvePublishTarget(gh, 'mine', 'phantom')).rejects.toMatchObject({ code: 'fork-missing' });
  });
  it.each(['', 'a..b', '/main', 'main/', 'has space', 'x'.repeat(101)])('refuses default branch %j', async (bad) => {
    const gh = fakeGh({ upstream: { full_name: 'ashlrai/phantom', default_branch: bad } }).gh;
    await expect(resolvePublishTarget(gh, 'mine', 'phantom')).rejects.toMatchObject({ code: 'no-default-branch' });
  });
  it('auth failures are not turned into a target problem', async () => {
    const gh = fakeGh({ upstreamError: 'gh api repos/ashlrai/phantom: HTTP 401: Bad credentials' }).gh;
    await expect(resolvePublishTarget(gh, 'mine', 'phantom')).rejects.toThrow(/401/);
  });
});

describe('phm publish resume target preflight', () => {
  it('missing fork: invalid-target, nothing written, branch retained, one plain fix', async () => {
    const { gh, calls } = fakeGh({ named: null, forks: [] });
    const r = await resumePublish({ branch: BRANCH }, gh);
    expect(r).toMatchObject({
      schema: 'publish.resume.v1', status: 'invalid-target', pr_url: null, branch: BRANCH, repo: 'ashlrai/phantom',
      invalid_target: { code: 'fork-missing', retry: `phm publish resume --branch ${BRANCH}`, retained: { branch: BRANCH } },
    });
    expect(r.invalid_target!.fix).toContain('gh repo fork ashlrai/phantom');
    expect(writes(calls)).toEqual([]);
    expect(calls.some((c) => c.join(' ').includes('/git/matching-refs/'))).toBe(false);
  });
  it('renamed fork: found by owner in the fork list, PR head stays owner:branch, reported to the caller', async () => {
    const { gh, calls } = fakeGh({ named: null, forks: [forkOf('other/phantom', 'other'), forkOf('mine/phantom-work')], branchOn: 'mine/phantom-work' });
    const r = await resumePublish({ branch: BRANCH }, gh);
    expect(r).toMatchObject({ status: 'opened', fork: 'mine/phantom-work', pr_url: 'https://github.com/ashlrai/phantom/pull/42' });
    const create = calls.find((c) => c.includes('POST'))!;
    expect(create).toContain(`head=mine:${BRANCH}`);
    expect(calls.some((c) => c.join(' ').includes('repos/mine/phantom-work/git/matching-refs/'))).toBe(true);
  });
  it('renamed fork reached through GitHub\'s redirect uses the returned name', async () => {
    const { gh } = fakeGh({ named: forkOf('mine/phantom-renamed'), branchOn: 'mine/phantom-renamed' });
    expect(await resumePublish({ branch: BRANCH }, gh)).toMatchObject({ status: 'opened', fork: 'mine/phantom-renamed' });
  });
  it('renamed default branch: the PR targets the live default, never a guessed master', async () => {
    const { gh, calls } = fakeGh({ upstream: { full_name: 'ashlrai/phantom', default_branch: 'main' } });
    expect((await resumePublish({ branch: BRANCH }, gh)).status).toBe('opened');
    expect(calls.find((c) => c.includes('POST'))).toContain('base=main');
    expect(calls.some((c) => c.join(' ').includes('/compare/main...'))).toBe(true);
    expect(calls.flat().join(' ')).not.toContain('base=master');
  });
  it('missing default branch: aborts instead of falling back to master', async () => {
    const { gh, calls } = fakeGh({ upstream: { full_name: 'ashlrai/phantom' } });
    expect(await resumePublish({ branch: BRANCH }, gh)).toMatchObject({ status: 'invalid-target', invalid_target: { code: 'no-default-branch' } });
    expect(writes(calls)).toEqual([]);
  });
  it('moved upstream: refused, never followed outside the allowlist', async () => {
    const { gh, calls } = fakeGh({ upstream: { full_name: 'elsewhere/phantom', default_branch: 'main' } });
    expect(await resumePublish({ branch: BRANCH }, gh)).toMatchObject({ status: 'invalid-target', invalid_target: { code: 'upstream-moved' } });
    expect(writes(calls)).toEqual([]);
    expect(calls.flat().join(' ')).not.toContain('elsewhere/phantom/');
  });
  it('unreachable upstream: invalid-target with the access check as the fix', async () => {
    const { gh } = fakeGh({ upstream: null });
    expect(await resumePublish({ branch: BRANCH }, gh)).toMatchObject({ status: 'invalid-target', invalid_target: { code: 'upstream-missing' } });
  });
  it('a transient outage during preflight still defers, it is not an invalid target', async () => {
    const { gh, calls } = fakeGh({ upstreamError: 'gh api repos/ashlrai/phantom: HTTP 502' });
    expect(await resumePublish({ branch: BRANCH, retry: instant }, gh)).toMatchObject({ status: 'deferred', deferred: { attempts: 3 } });
    expect(writes(calls)).toEqual([]);
  });
  it('retained work after abort: fixing the fork and rerunning the same command opens the PR', async () => {
    const before = await resumePublish({ branch: BRANCH }, fakeGh({ named: null, forks: [] }).gh);
    expect(before.status).toBe('invalid-target');
    const after = fakeGh({});
    expect(await resumePublish({ branch: BRANCH }, after.gh)).toMatchObject({ status: 'opened', auto_merge: { on: true } });
    expect(after.calls.find((c) => c[0] === 'pr')).toEqual(['pr', 'merge', '42', '--repo', 'ashlrai/phantom', '--squash', '--auto', '--match-head-commit', SHA]);
  });
});

describe('phm publish orphans target preflight', () => {
  it('lists a renamed fork\'s branches', async () => {
    const { gh } = fakeGh({ named: null, forks: [forkOf('mine/phantom-work')], branchOn: 'mine/phantom-work' });
    const r = await listPublishOrphans({ now: () => new Date('2026-12-15T08:00:00Z') }, gh);
    expect(r.orphans.map((o) => o.branch)).toEqual([BRANCH]);
  });
  it('a missing fork throws a plain PublishTargetError', async () => {
    await expect(listPublishOrphans({}, fakeGh({ named: null }).gh)).rejects.toMatchObject({ name: 'PublishTargetError', code: 'fork-missing' });
  });
});

describe('cmdPublish invalid target', () => {
  it('prints why, the fix and the rerun command, and exits 1', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdPublish(['resume', '--branch', BRANCH], fakeGh({ named: null }).gh)).toBe(1);
    const text = String(out.mock.calls[0]![0]);
    expect(text).toMatch(/nothing was opened\. Your branch was kept/);
    expect(text).toContain('Fix: Create the fork with: gh repo fork ashlrai/phantom');
    expect(text).toContain(`Then run: phm publish resume --branch ${BRANCH}`);
    expect(await cmdPublish(['resume', '--branch', BRANCH, '--json'], fakeGh({ named: null }).gh)).toBe(1);
    expect(JSON.parse(String(out.mock.calls[1]![0]))).toMatchObject({ status: 'invalid-target', invalid_target: { code: 'fork-missing' } });
    out.mockRestore();
  });
});

describe('publish sweep with an invalid target', () => {
  let runsDir: string;
  beforeEach(async () => { runsDir = await mkdtemp(join(tmpdir(), 'phm-target-sweep-')); });
  afterEach(async () => { await rm(runsDir, { recursive: true, force: true }); });

  it('records invalid-target as retryable, opens nothing, and retries after the backoff once fixed', async () => {
    const log = join(runsDir, 'RQ-DEMO.publish');
    await writeFile(log, [
      "remote: Create a pull request for 'codex-bridge/RQ-DEMO' on GitHub by visiting:",
      'remote:      https://github.com/mine/phantom/pull/new/codex-bridge/RQ-DEMO',
      'RESULT ABORT pr',
    ].join('\n'));
    const t0 = Date.parse('2026-12-15T08:00:00Z');
    await utimes(log, new Date(t0 - 3_600_000), new Date(t0 - 3_600_000));
    const bad = fakeGh({ named: null });
    const first = await sweepPublishResumes({ runsDir, apply: true, now: () => t0, gh: bad.gh, retry: instant });
    expect(first.resumed).toEqual([expect.objectContaining({ job: 'RQ-DEMO', status: 'invalid-target', error: expect.stringContaining('fork-missing') })]);
    expect(writes(bad.calls)).toEqual([]);
    const state = JSON.parse(await readFile(join(runsDir, 'queue', 'publish-resume.json'), 'utf8'));
    expect(state.branches['phantom:codex-bridge/RQ-DEMO'].status).toBe('invalid-target');
    const soon = await sweepPublishResumes({ runsDir, apply: true, now: () => t0 + 60_000, gh: bad.gh, retry: instant });
    expect(soon.deferred).toEqual([{ job: 'RQ-DEMO', why: 'backoff' }]);
    const fixed = fakeGh({});
    const later = await sweepPublishResumes({ runsDir, apply: true, now: () => t0 + 31 * 60_000, gh: fixed.gh, retry: instant });
    expect(later.resumed).toEqual([expect.objectContaining({ status: 'opened' })]);
    // The sweep path never arms auto-merge, preflight or not.
    expect(fixed.calls.some((c) => c[0] === 'pr')).toBe(false);
  });
});
