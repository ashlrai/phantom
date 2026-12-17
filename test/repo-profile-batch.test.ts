/**
 * `detectRepoExecutionProfiles` is what `phm fleet status` (and every web
 * fleet-status rebuild) runs over the whole enrolled fleet. It must answer
 * exactly what the one-repo detector answers, in input order, and it must not
 * fall back to blocking `git` spawns: 55 repos used to cost 66 of them in a
 * row on every status build.
 */
import { execFileSync as realExecFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const blockingGitCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      blockingGitCalls.count++;
      return actual.execFileSync(...args);
    }) as typeof actual.execFileSync,
  };
});

const { detectRepoExecutionProfile, detectRepoExecutionProfiles } = await import('../src/core/run/repo-profile.js');

const contract = {
  schemaVersion: 1,
  mode: 'replace-detected',
  commands: [{ id: 'merge', kind: 'test', cmd: ['npm', 'test'], required: true, profiles: ['merge'] }],
};

function git(dir: string, ...args: string[]): void {
  realExecFileSync('git', ['-C', dir, '-c', 'user.email=batch@ashlr.test', '-c', 'user.name=Batch', ...args], { stdio: 'pipe' });
}

describe('detectRepoExecutionProfiles', () => {
  let base: string;
  const repos: string[] = [];

  /** One repo per contract provenance, plus plain projects; more repos than the batch runs at once. */
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'repo-profile-batch-'));
    const make = (name: string): string => {
      const dir = join(base, name);
      mkdirSync(dir, { recursive: true });
      repos.push(dir);
      return dir;
    };
    const writeContract = (dir: string, body: unknown = contract): void =>
      writeFileSync(join(dir, 'ashlr.verify.json'), JSON.stringify(body));

    writeContract(make('no-git')); // unavailable

    const untracked = make('untracked');
    git(untracked, 'init', '--quiet');
    writeContract(untracked);

    const ignored = make('ignored');
    git(ignored, 'init', '--quiet');
    writeFileSync(join(ignored, '.gitignore'), 'ashlr.verify.json\n');
    writeContract(ignored);

    for (const name of ['clean', 'modified']) {
      const dir = make(name);
      git(dir, 'init', '--quiet');
      writeContract(dir);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
      git(dir, 'add', '.');
      git(dir, 'commit', '--quiet', '-m', 'contract');
    }
    writeContract(repos[repos.length - 1]!, { ...contract, mode: 'augment-detected' });

    make('empty'); // contract missing, no project

    for (let index = 0; index < 8; index++) {
      const dir = make(`plain-${index}`);
      const nested = join(dir, 'apps', `web-${index}`);
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', lint: 'eslint .' } }));
      writeFileSync(join(nested, 'vitest.config.ts'), 'export default {};\n');
      writeFileSync(join(dir, 'Cargo.toml'), '[package]\nname = "plain"\n');
      mkdirSync(join(dir, 'tests'));
      writeFileSync(join(dir, 'tests', 'test_plain.py'), 'def test_plain():\n    assert True\n');
    }
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('answers what the one-repo detector answers, in input order', async () => {
    const expected = repos.map((repo) => detectRepoExecutionProfile(repo));
    expect(expected.map((profile) => profile.verifyContractSource)).toEqual([
      'unavailable', 'untracked', 'ignored', 'tracked-clean', 'modified', 'missing',
      ...Array.from({ length: 8 }, () => 'missing'),
    ]);
    expect(expected[6]!.projects.map((project) => [project.relativeRoot, project.kind])).toEqual([
      ['.', 'rust'],
      ['apps/web-0', 'node'],
    ]);

    expect(await detectRepoExecutionProfiles(repos)).toEqual(expected);
    expect(await detectRepoExecutionProfiles([])).toEqual([]);
  });

  it('reads contract provenance without a blocking git spawn', async () => {
    blockingGitCalls.count = 0;
    detectRepoExecutionProfile(repos[3]!);
    expect(blockingGitCalls.count).toBe(2); // the counter sees the detector's git reads

    blockingGitCalls.count = 0;
    const profiles = await detectRepoExecutionProfiles(repos);
    expect(profiles.every((profile) => profile !== null)).toBe(true);
    expect(blockingGitCalls.count).toBe(0);
  });

  it('never descends into a symlinked directory', async () => {
    const dir = join(base, 'linked');
    const outside = join(base, 'outside-project');
    mkdirSync(dir);
    mkdirSync(outside);
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
    symlinkSync(outside, join(dir, 'link'), 'dir');

    const [profile] = await detectRepoExecutionProfiles([dir]);
    expect(profile?.projects).toEqual([]);
    expect(detectRepoExecutionProfile(dir).projects).toEqual([]);
  });
});
