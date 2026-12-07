import { describe, expect, it } from 'vitest';
import { SCRIPT_PARSE_SUITE, repoNodeTestSuites } from '../scripts/verify-changed.mjs';

// Repo *.test.mjs node:test suites outside the .github/tests stem mapping —
// scripts/**, tests/** and test/** (test/contracts/ is the opt-in Secrets
// lane) — guard the repo scripts but sit outside every lane that runs
// tests: vitest collects only test/**, the .github contract mapping covers
// only .github/, and Merge Gate's domainTests had no rule for them — the
// suites were orphans (test/release-prep-retry guards
// .github/scripts/release-prep-dedup.mjs's retry layer, tests/merge-drain-q9
// guards scripts/ci/merge-drain.mjs). These cases pin the local selection so
// a script-tree or suite diff runs them here exactly as ci-fast-select's
// domainTests selects them on the gate.
describe('repoNodeTestSuites', () => {
  const suites = [
    'scripts/metrics-outcomes.test.mjs',
    'scripts/verify-changed-slots.test.mjs',
    'test/deletion-sweep.test.mjs',
    'test/release-prep-retry.test.mjs',
    'tests/merge-drain-q9.test.mjs',
  ];

  it('selects every repo suite for a changed repo script', () => {
    expect(repoNodeTestSuites(['scripts/verify-changed.mjs'], suites)).toEqual(suites);
  });

  it('selects every repo suite for a changed shell script', () => {
    expect(repoNodeTestSuites(['scripts/metrics-outcomes.sh'], suites)).toEqual(suites);
  });

  it('selects every repo suite for a changed .github script', () => {
    expect(repoNodeTestSuites(['.github/scripts/release-prep-dedup.mjs'], suites)).toEqual(suites);
  });

  it('selects every repo suite when only a scripts suite file changed', () => {
    expect(repoNodeTestSuites(['scripts/metrics-outcomes.test.mjs'], suites)).toEqual(suites);
  });

  it('selects every repo suite when a tests/ or test/ suite file changed', () => {
    expect(repoNodeTestSuites(['tests/merge-drain-q9.test.mjs'], suites)).toEqual(suites);
    expect(repoNodeTestSuites(['test/release-prep-retry.test.mjs'], suites)).toEqual(suites);
  });

  it('selects nested scripts suites too', () => {
    const nested = [...suites, 'scripts/bridge/deep.test.mjs'];
    expect(repoNodeTestSuites(['scripts/bridge/helper.py'], nested)).toEqual([...nested].sort());
  });

  it('ignores suite-list entries outside the eligible trees or without the .test.mjs shape', () => {
    const odd = [
      ...suites,
      'test/contracts/phantom-secrets-cli.test.mjs',
      'test/foo.test.ts',
      'contrib/mac/bridge.test.mjs',
      '.github/tests/x.test.mjs',
      'scripts/notes.txt',
      'scripts/.test.mjs',
    ];
    expect(repoNodeTestSuites(['scripts/foo.mjs'], odd)).toEqual(suites);
  });

  it('never selects the opt-in test/contracts lane, even when it changes', () => {
    const withContracts = [...suites, 'test/contracts/phantom-secrets-cli.test.mjs'];
    expect(repoNodeTestSuites(['test/contracts/phantom-secrets-cli.test.mjs'], withContracts)).toEqual([]);
    expect(repoNodeTestSuites(['scripts/foo.mjs'], withContracts)).toEqual(suites);
  });

  it('dedupes a repeated suite listing', () => {
    expect(repoNodeTestSuites(['scripts/foo.mjs'], [...suites, suites[0]])).toEqual(suites);
  });

  it('still runs the scripts parse check when the diff never touches scripts', () => {
    const withParse = [...suites, SCRIPT_PARSE_SUITE];
    expect(repoNodeTestSuites(['src/core/router/router.ts'], withParse)).toEqual([SCRIPT_PARSE_SUITE]);
    expect(repoNodeTestSuites(['docs/verify-changed.md'], withParse)).toEqual([SCRIPT_PARSE_SUITE]);
    expect(repoNodeTestSuites(['scripts/verify-changed.mjs'], withParse)).toEqual([...withParse].sort());
  });

  it('selects nothing for a diff outside the script trees and suites', () => {
    for (const path of [
      'src/core/router/router.ts',
      'test/verify-changed-repo-node-tests.test.ts',
      'test/contracts/phantom-secrets-cli.test.mjs',
      'contrib/mac/bridge.test.mjs',
      '.github/tests/ci-fast-select.test.mjs',
      'docs/verify-changed.md',
      'package.json',
    ]) {
      expect(repoNodeTestSuites([path], suites)).toEqual([]);
    }
  });

  it('selects nothing when no repo suite exists on disk', () => {
    expect(repoNodeTestSuites(['scripts/foo.mjs'], [])).toEqual([]);
  });

  it('tolerates empty and falsy changed paths', () => {
    expect(repoNodeTestSuites([], suites)).toEqual([]);
    expect(repoNodeTestSuites(['', 'src/x.ts'], suites)).toEqual([]);
  });
});
