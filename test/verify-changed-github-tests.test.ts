import { describe, expect, it } from 'vitest';
import { githubContractSuites, githubSuiteScriptIndex, githubSuiteScriptRefs } from '../scripts/verify-changed.mjs';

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

  it('selects suites that import a changed script beyond the stem rule', () => {
    // ci-os-gates.test.mjs exercises five .github/scripts files, none of
    // which has a <stem>.test.mjs — the stem rule alone would skip it.
    const dependents = new Map([
      ['.github/scripts/ci-os-gate.mjs', ['.github/tests/ci-os-gates.test.mjs']],
      ['.github/scripts/ci-fast-run.mjs', ['.github/tests/ci-os-gates.test.mjs', '.github/tests/ci-fast-select.test.mjs']],
      ['scripts/build-sea.mjs', ['.github/tests/hosted-native-build.test.mjs']],
    ]);
    const all = new Set([
      ...repo,
      '.github/tests/hosted-native-build.test.mjs',
      '.github/tests/ci-os-gates.test.mjs',
      '.github/tests/ci-fast-select.test.mjs',
    ]);
    const exists = (path: string) => all.has(path);
    expect(githubContractSuites(['.github/scripts/ci-os-gate.mjs'], exists, dependents)).toEqual([
      '.github/tests/ci-os-gates.test.mjs',
    ]);
    expect(githubContractSuites(['.github/scripts/ci-fast-run.mjs'], exists, dependents)).toEqual([
      '.github/tests/ci-fast-select.test.mjs',
      '.github/tests/ci-os-gates.test.mjs',
    ]);
    // A repo scripts/ file reaches .github/tests suites the same way.
    expect(githubContractSuites(['scripts/build-sea.mjs'], exists, dependents)).toEqual([
      '.github/tests/hosted-native-build.test.mjs',
    ]);
    // Dependents dedupe against the stem mapping and each other.
    expect(githubContractSuites([
      '.github/scripts/ci-foo.mjs',
      '.github/tests/ci-foo.test.mjs',
    ], fileExists, new Map([
      ['.github/scripts/ci-foo.mjs', ['.github/tests/ci-foo.test.mjs', '.github/tests/ci-bar.test.mjs']],
    ]))).toEqual(['.github/tests/ci-bar.test.mjs', '.github/tests/ci-foo.test.mjs']);
    // A deleted suite selects nothing through the dependents edge either.
    expect(githubContractSuites(['.github/scripts/ci-os-gate.mjs'], () => false, dependents)).toEqual([]);
  });

  it('selects suites that name a changed workflow or other .github file', () => {
    // release-train scans '../workflows/' wholesale; ci-os-gates reads
    // '../path-filters/phantom.yml' — neither has a stem mapping, so the
    // dependents edge is their only verdict, same as Merge Gate's fast gate.
    const dependents = new Map([
      ['.github/workflows/ci.yml', ['.github/tests/ci-pack-smoke.test.mjs']],
      ['.github/workflows/', ['.github/tests/release-train.test.mjs']],
      ['.github/path-filters/phantom.yml', ['.github/tests/ci-os-gates.test.mjs']],
    ]);
    const all = new Set([
      ...repo,
      '.github/tests/ci-pack-smoke.test.mjs',
      '.github/tests/release-train.test.mjs',
      '.github/tests/ci-os-gates.test.mjs',
    ]);
    const exists = (path: string) => all.has(path);
    expect(githubContractSuites(['.github/workflows/ci.yml'], exists, dependents)).toEqual([
      '.github/tests/ci-pack-smoke.test.mjs',
      '.github/tests/release-train.test.mjs',
    ]);
    // A workflow no suite names still selects the directory scanner.
    expect(githubContractSuites(['.github/workflows/release.yml'], exists, dependents)).toEqual([
      '.github/tests/release-train.test.mjs',
    ]);
    expect(githubContractSuites(['.github/path-filters/phantom.yml'], exists, dependents)).toEqual([
      '.github/tests/ci-os-gates.test.mjs',
    ]);
    // A .github file nothing reads selects nothing.
    expect(githubContractSuites(['.github/CODEOWNERS'], exists, dependents)).toEqual([]);
  });
});

describe('githubSuiteScriptRefs', () => {
  it('resolves ../scripts to .github/scripts and ../../scripts to scripts/', () => {
    const suite = '.github/tests/ci-os-gates.test.mjs';
    const text = [
      "import { a } from '../scripts/ci-os-gate.mjs';",
      "import { b } from '../../scripts/build-sea.mjs';",
      "const u = new URL('../../scripts/lib/docs-pages.mjs', import.meta.url);",
    ].join('\n');
    expect([...githubSuiteScriptRefs(suite, text)].sort()).toEqual([
      '.github/scripts/ci-os-gate.mjs',
      'scripts/build-sea.mjs',
      'scripts/lib/docs-pages.mjs',
    ]);
  });

  it('skips specifiers that climb past the repo root and bare script paths', () => {
    const suite = '.github/tests/x.test.mjs';
    const text = [
      "import '../../../scripts/escape.mjs';",
      "'scripts/not-relative.mjs'",
      '`${{ github.workspace }}/.github/scripts/fixture.mjs`',
    ].join('\n');
    expect(githubSuiteScriptRefs(suite, text)).toEqual(new Set());
  });

  it('resolves every .github subtree and directory scans, but not repo-root trees', () => {
    const suite = '.github/tests/x.test.mjs';
    const text = [
      "readFileSync(new URL('../workflows/ci.yml', import.meta.url));",
      "readFileSync(new URL('../path-filters/phantom.yml', import.meta.url));",
      "readdirSync(new URL('../workflows/', import.meta.url));",
      'const read = name => readFileSync(new URL(`../workflows/${name}`, import.meta.url));',
      "import '../../test/config/weighted-sequencer.mjs';",
      "import '../../src/core/authority/repository-binding.ts';",
      "'../../scripts/build-sea.mjs'",
    ].join('\n');
    expect([...githubSuiteScriptRefs(suite, text)].sort()).toEqual([
      '.github/path-filters/phantom.yml',
      '.github/workflows/',
      '.github/workflows/ci.yml',
      'scripts/build-sea.mjs',
    ]);
  });
});

describe('githubSuiteScriptIndex', () => {
  it('maps each named script to the suites whose source references it', () => {
    const suites = [
      '.github/tests/ci-os-gates.test.mjs',
      '.github/tests/release-train.test.mjs',
      '.github/tests/helpers/not-a-suite.mjs',
    ];
    const texts: Record<string, string> = {
      '.github/tests/ci-os-gates.test.mjs': "import '../scripts/ci-os-gate.mjs';\nimport '../../scripts/sync-release-notes.mjs';\n",
      '.github/tests/release-train.test.mjs': "import '../scripts/peel-release-tag.mjs';\n",
      '.github/tests/helpers/not-a-suite.mjs': "import '../scripts/ignored.mjs';\n",
    };
    const index = githubSuiteScriptIndex(suites, (path: string) => texts[path] ?? null);
    expect(index.get('.github/scripts/ci-os-gate.mjs')).toEqual(['.github/tests/ci-os-gates.test.mjs']);
    expect(index.get('scripts/sync-release-notes.mjs')).toEqual(['.github/tests/ci-os-gates.test.mjs']);
    expect(index.get('.github/scripts/peel-release-tag.mjs')).toEqual(['.github/tests/release-train.test.mjs']);
    expect(index.has('.github/scripts/ignored.mjs')).toBe(false);
  });
});
