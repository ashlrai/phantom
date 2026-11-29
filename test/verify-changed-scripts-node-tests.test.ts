import { describe, expect, it } from 'vitest';
import { scriptsNodeTestSuites } from '../scripts/verify-changed.mjs';

// scripts/**/*.test.mjs node:test suites (verify-changed-slots, metrics-outcomes)
// guard the repo scripts but sit outside every lane that runs tests: vitest
// collects only test/**, the .github contract mapping covers only .github/,
// and Merge Gate's domainTests had no scripts/ rule — the suites were
// orphans. These cases pin the local selection so a scripts/ diff runs them
// here exactly as ci-fast-select's domainTests selects them on the gate.
describe('scriptsNodeTestSuites', () => {
  const suites = [
    'scripts/metrics-outcomes.test.mjs',
    'scripts/verify-changed-slots.test.mjs',
  ];

  it('selects every scripts suite for a changed repo script', () => {
    expect(scriptsNodeTestSuites(['scripts/verify-changed.mjs'], suites)).toEqual(suites);
  });

  it('selects every scripts suite for a changed shell script', () => {
    expect(scriptsNodeTestSuites(['scripts/metrics-outcomes.sh'], suites)).toEqual(suites);
  });

  it('selects every scripts suite when only a suite file changed', () => {
    expect(scriptsNodeTestSuites(['scripts/metrics-outcomes.test.mjs'], suites)).toEqual(suites);
  });

  it('selects nested scripts suites too', () => {
    const nested = [...suites, 'scripts/bridge/deep.test.mjs'];
    expect(scriptsNodeTestSuites(['scripts/bridge/helper.py'], nested)).toEqual([...nested].sort());
  });

  it('ignores suite-list entries outside scripts/ or without the .test.mjs shape', () => {
    const odd = [...suites, 'test/foo.test.mjs', 'scripts/notes.txt', 'scripts/.test.mjs', '.github/tests/x.test.mjs'];
    expect(scriptsNodeTestSuites(['scripts/foo.mjs'], odd)).toEqual(suites);
  });

  it('dedupes a repeated suite listing', () => {
    expect(scriptsNodeTestSuites(['scripts/foo.mjs'], [...suites, suites[0]])).toEqual(suites);
  });

  it('selects nothing for a diff outside scripts/', () => {
    for (const path of [
      'src/core/router/router.ts',
      'test/verify-changed-github-tests.test.ts',
      '.github/scripts/ci-fast-select.mjs',
      'docs/verify-changed.md',
      'package.json',
    ]) {
      expect(scriptsNodeTestSuites([path], suites)).toEqual([]);
    }
  });

  it('selects nothing when no scripts suite exists on disk', () => {
    expect(scriptsNodeTestSuites(['scripts/foo.mjs'], [])).toEqual([]);
  });

  it('tolerates empty and falsy changed paths', () => {
    expect(scriptsNodeTestSuites([], suites)).toEqual([]);
    expect(scriptsNodeTestSuites(['', 'src/x.ts'], suites)).toEqual([]);
  });
});
