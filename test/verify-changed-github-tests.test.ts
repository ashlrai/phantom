import { describe, expect, it } from 'vitest';
import { githubContractSuites } from '../scripts/verify-changed.mjs';

// Merge Gate's fast gate maps a changed `.github/scripts/<stem>.mjs` to its
// node:test contract suite `.github/tests/<stem>.test.mjs` (ci-fast-select
// domainTests) and runs a changed suite itself, but verify-changed only
// linted the script — the suite's verdict arrived only after push. These
// cases pin the local selection to the same stem rule so the worker gets
// the hosted verdict before opening the PR.
describe('githubContractSuites', () => {
  const repo = new Set([
    '.github/tests/ci-foo.test.mjs',
    '.github/tests/ci-bar.test.mjs',
    '.github/tests/changed.test.mjs',
    '.github/tests/orphaned.test.mjs',
  ]);
  const fileExists = (path: string) => repo.has(path);

  it('selects the contract suite for a changed .github script', () => {
    expect(githubContractSuites(['.github/scripts/ci-foo.mjs'], fileExists)).toEqual([
      '.github/tests/ci-foo.test.mjs',
    ]);
  });

  it('selects a changed contract suite itself', () => {
    expect(githubContractSuites(['.github/tests/ci-bar.test.mjs'], fileExists)).toEqual([
      '.github/tests/ci-bar.test.mjs',
    ]);
  });

  it('selects nothing for a script with no contract suite', () => {
    expect(githubContractSuites(['.github/scripts/no-such-thing.mjs'], fileExists)).toEqual([]);
  });

  it('still maps a deleted script to its surviving suite', () => {
    // fileExists answers only for suite paths here — the script itself is
    // gone — yet the suite still maps, exactly what CI's path-based
    // selection runs against the surviving suite.
    const suiteOnly = (path: string) => path.startsWith('.github/tests/');
    expect(githubContractSuites(['.github/scripts/ci-foo.mjs'], suiteOnly)).toEqual([
      '.github/tests/ci-foo.test.mjs',
    ]);
  });

  it('skips a deleted suite', () => {
    const noSuite = (path: string) => path !== '.github/tests/orphaned.test.mjs' && repo.has(path);
    expect(githubContractSuites(['.github/tests/orphaned.test.mjs'], noSuite)).toEqual([]);
  });

  it('dedupes when a script and its suite both changed', () => {
    expect(githubContractSuites([
      '.github/scripts/ci-foo.mjs',
      '.github/tests/ci-foo.test.mjs',
    ], fileExists)).toEqual(['.github/tests/ci-foo.test.mjs']);
  });

  it('sorts multiple selected suites', () => {
    expect(githubContractSuites([
      '.github/scripts/ci-bar.mjs',
      '.github/scripts/ci-foo.mjs',
    ], fileExists)).toEqual([
      '.github/tests/ci-bar.test.mjs',
      '.github/tests/ci-foo.test.mjs',
    ]);
  });

  it('ignores paths outside the .github script/test surface', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      '.github/CODEOWNERS',
      '.github/tests/helpers/hosted-artifact-fixture.mjs',
      '.github/tests/fixtures/release-prepared.mjs',
      'scripts/verify-changed.mjs',
      'test/verify-changed-script.test.ts',
    ]) {
      expect(githubContractSuites([path], fileExists)).toEqual([]);
    }
  });
});
