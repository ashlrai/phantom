import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { RESOLVER, updateGraph } from '../scripts/ci-dep-graph.mjs';
import {
  classifyPaths, plan, changedPaths, selectRelated, selectFallback, selectSmoke, loadSmokeSet, masterUnion, checkRealIoLane,
  SCRIPT_PARSE_TEST,
  TIER1_TESTS, MAX_RELATED_TESTS, FALLBACK_SHARDS, SMOKE_SCHEMA,
} from '../scripts/ci-fast-select.mjs';
import { commandsFor, failedTestFiles, settleJobs, shardWorkers } from '../scripts/ci-fast-run.mjs';
import { prNumber, related, attribute } from '../scripts/ci-fast-attribute.mjs';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-fast-select-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 'ci@example.invalid');
  sh(dir, 'config', 'user.name', 'ci');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  const write = (map) => {
    for (const [path, text] of Object.entries(map)) {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  write(files);
  const commit = (message, map = {}) => { write(map); sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', message); return sh(dir, 'rev-parse', 'HEAD'); };
  return { dir, commit, write };
}

function freshGraph(dir) {
  const head = sh(dir, 'rev-parse', 'HEAD');
  const listed = sh(dir, 'ls-files', '-z').split('\0').filter((file) => /^(?:src|test|scripts|desktop)\/.+\.[cm]?[jt]sx?$/.test(file));
  const entries = listed.map((path) => ({
    path,
    hash: sh(dir, 'rev-parse', `HEAD:${path}`),
    text: readFileSync(join(dir, path), 'utf8'),
  }));
  const { graph } = updateGraph(null, entries);
  graph.commit = head;
  graph.resolver = RESOLVER;
  return graph;
}

function planned(dir, paths, graph = freshGraph(dir)) {
  return plan({ cwd: dir, paths, graph, base: sh(dir, 'rev-parse', 'HEAD') });
}

const SMOKE_FILES = {
  '.github/fast-gate-smoke.json': `${JSON.stringify({
    schema: 'phantom-fast-gate-smoke.v1',
    version: 1,
    tests: ['test/authority-codeowners-310b.test.ts', 'test/authority-tier1-closure-310b.test.ts'],
  })}\n`,
  'test/authority-codeowners-310b.test.ts': 'export {};\n',
  'test/authority-tier1-closure-310b.test.ts': 'export {};\n',
};

test('docs-only diffs still classify as docs but select the suites that read them', (t) => {
  assert.equal(classifyPaths(['docs/guide.md', 'README.md']).mode, 'docs');
  assert.equal(classifyPaths([]).mode, 'docs');
  assert.equal(classifyPaths(['docs/guide.md', 'src/a.ts']).mode, 'related');
  const { dir, commit } = repo(t, {
    'docs/guide.md': '# Guide\n',
    'docs/other.md': '# Other\n',
    'test/docs-repo-links.test.ts': 'export {};\n',
    'test/guide-reader.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync('docs/guide.md', 'utf8');\n",
    'test/join-reader.test.ts': "import { readFileSync } from 'node:fs';\nreadFileSync(join('docs', 'other.md'), 'utf8');\n",
    'test/unrelated.test.ts': 'export {};\n',
  });
  commit('seed');
  const r = plan({ cwd: dir, paths: ['docs/guide.md'] });
  assert.equal(r.mode, 'related');
  assert.deepEqual(r.tests, ['test/docs-repo-links.test.ts', 'test/guide-reader.test.ts']);
  const joined = plan({ cwd: dir, paths: ['docs/other.md'] });
  assert.equal(joined.mode, 'related');
  assert.deepEqual(joined.tests, ['test/docs-repo-links.test.ts', 'test/join-reader.test.ts']);
  const empty = plan({ cwd: dir, paths: [] });
  assert.deepEqual([empty.mode, empty.tests, empty.node, empty.shards], ['docs', [], [], []]);
});

test('docs selection defers dist-bound readers and caps like related selection', (t) => {
  const files = {
    'docs/guide.md': '# Guide\n',
    'test/docs-repo-links.test.ts': 'export {};\n',
    'test/guide-dist-reader.test.ts': "import './helpers/require-built-dist.js';\nreadFileSync('docs/guide.md', 'utf8');\n",
  };
  for (let i = 0; i < MAX_RELATED_TESTS + 5; i += 1) {
    files[`test/guide-reader-${String(i).padStart(3, '0')}.test.ts`] = "readFileSync('docs/guide.md', 'utf8');\n";
  }
  const { dir, commit } = repo(t, files);
  commit('seed');
  const r = plan({ cwd: dir, paths: ['docs/guide.md'] });
  assert.equal(r.mode, 'related');
  assert.ok(r.tests.includes('test/docs-repo-links.test.ts'));
  assert.ok(!r.tests.includes('test/guide-dist-reader.test.ts'));
  assert.deepEqual(r.deferred, ['test/guide-dist-reader.test.ts']);
  assert.equal(r.tests.length, MAX_RELATED_TESTS);
  assert.ok(r.capped > 0);
});

test('global inputs fall back to a bounded broader set instead of skipping', () => {
  for (const path of ['package-lock.json', 'package.json', 'tsconfig.json', 'src/web-ui/tsconfig.json', 'vitest.config.ts', 'test/setup/home.ts']) {
    assert.equal(classifyPaths(['src/a.ts', path]).mode, 'fallback', path);
  }
  const r = plan({ cwd: process.cwd(), paths: ['package-lock.json'] });
  assert.equal(r.mode, 'fallback');
  assert.equal(r.shards.length, FALLBACK_SHARDS);
  assert.ok(r.tests.length > 0 && r.tests.length <= FALLBACK_SHARDS * 40);
  assert.deepEqual([...r.shards.flat()].sort(), r.tests);
  for (const t of TIER1_TESTS) assert.ok(r.tests.includes(t), `fallback keeps ${t}`);
  const manifest = plan({ cwd: process.cwd(), paths: ['package.json'] });
  assert.ok(manifest.tests.includes('test/package-files-allowlist.test.ts'));
  assert.ok(manifest.shards.some((shard) => shard.includes('test/package-files-allowlist.test.ts')));
  assert.deepEqual(selectFallback({ cwd: process.cwd() }).tests, selectFallback({ cwd: process.cwd() }).tests);
});

test('related selection finds changed, name-matched and importing tests', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/alpha.ts': 'export const a = 1;\n',
    'src/core/beta.ts': 'export const b = 2;\n',
    'test/alpha.test.ts': "import '../src/core/alpha.js';\n",
    'test/uses-beta.test.ts': "import { b } from '../src/core/beta.js';\n",
    'test/unrelated.test.ts': "import 'node:fs';\n",
  });
  commit('seed');
  const r = planned(dir, ['src/core/beta.ts', 'test/unrelated.test.ts']);
  assert.equal(r.mode, 'related');
  assert.deepEqual(r.tests, ['test/unrelated.test.ts', 'test/uses-beta.test.ts']);
  const named = planned(dir, ['src/core/alpha.ts']);
  assert.deepEqual(named.tests, ['test/alpha.test.ts']);
  const missing = plan({ cwd: dir, paths: ['src/core/alpha.ts'] });
  assert.equal(missing.mode, 'fallback');
  assert.match(missing.reason, /dependency graph missing/);
});

test('dist-bound tests are deferred, not run without a build', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/gamma.ts': 'export {};\n',
    'test/gamma.test.ts': "import '../src/core/gamma.js';\n",
    'test/gamma-dist.test.ts': "import './helpers/require-built-dist.js';\nimport '../src/core/gamma.js';\n",
  });
  commit('seed');
  const r = planned(dir, ['src/core/gamma.ts']);
  assert.deepEqual(r.tests, ['test/gamma.test.ts']);
  assert.deepEqual(r.deferred, ['test/gamma-dist.test.ts']);
  assert.ok(!selectFallback({ cwd: dir }).tests.includes('test/gamma-dist.test.ts'));
});

test('the native gateway declares its build requirement and stays in the full lane', (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const gateway = 'test/m31.gateway-native.test.ts';
  const { dir: cwd, commit } = repo(t, {
    [gateway]: readFileSync(join(root, gateway), 'utf8'),
    'test/source-only.test.ts': 'export {};\n',
  });
  commit('native gateway suite');
  const selected = selectRelated({ cwd, paths: [gateway] });
  assert.deepEqual(selected.tests, []);
  assert.deepEqual(selected.deferred, [gateway]);
  assert.ok(!selectFallback({ cwd }).tests.includes(gateway));
  const config = readFileSync(join(root, 'vitest.config.ts'), 'utf8');
  assert.match(config, /include: \['test\/\*\*\/\*\.test\.ts'\]/);
  const workflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /- name: Build[\s\S]*npm run build[\s\S]*run: npm run test:ci -- \$\{\{ matrix\.test_args \}\}/);
});

test('a code change with no graph falls back, and a fresh graph with no importers runs the smoke set', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/lonely.ts': 'export {};\n',
    'test/one.test.ts': 'export {};\n',
    ...SMOKE_FILES,
  });
  commit('seed');
  const missing = plan({ cwd: dir, paths: ['src/core/lonely.ts'] });
  assert.equal(missing.mode, 'fallback');
  assert.ok(missing.tests.includes('test/one.test.ts'));
  for (const name of TIER1_TESTS) assert.ok(missing.tests.includes(name), `fallback keeps ${name}`);
  const smoked = planned(dir, ['src/core/lonely.ts']);
  assert.equal(smoked.mode, 'smoke');
  assert.match(smoked.reason, /smoke v1/);
  assert.deepEqual(smoked.tests, [...TIER1_TESTS]);
  assert.ok(!smoked.tests.includes('test/one.test.ts'));
});

test('Tier-1 paths always add the named authority tests, even past the cap', (t) => {
  const files = { 'src/core/authority/protected-paths.ts': 'export {};\n' };
  for (const name of TIER1_TESTS) files[name] = "import '../src/core/authority/protected-paths.js';\n";
  for (let i = 0; i < MAX_RELATED_TESTS + 10; i += 1) files[`test/a-${String(i).padStart(3, '0')}.test.ts`] = "import '../src/core/authority/protected-paths.js';\n";
  const { dir, commit } = repo(t, files);
  commit('seed');
  const r = planned(dir, ['src/core/authority/protected-paths.ts']);
  assert.equal(r.mode, 'related');
  for (const name of TIER1_TESTS) assert.ok(r.tests.includes(name), name);
  assert.equal(r.tests.length, MAX_RELATED_TESTS);
  assert.ok(r.capped > 0);
  const codeowners = plan({ cwd: dir, paths: ['.github/CODEOWNERS'] });
  for (const name of TIER1_TESTS) assert.ok(codeowners.tests.includes(name), `CODEOWNERS adds ${name}`);
});

test('a diff touching a recorded Tier-1 closure member selects the closure invariant', (t) => {
  const snapshot = 'test/fixtures/authority/tier1-closure.json';
  const { dir, commit } = repo(t, {
    'src/core/fleet/lane-console.ts': 'export const lc = 1;\n',
    'src/core/fleet/unrelated.ts': 'export const u = 1;\n',
    'test/lane-console.test.ts': "import '../src/core/fleet/lane-console.js';\n",
    'test/unrelated.test.ts': "import '../src/core/fleet/unrelated.js';\n",
    [snapshot]: JSON.stringify({ closure: ['src/core/fleet/lane-console.ts'] }),
    'test/authority-tier1-closure-310b.test.ts': 'export {};\n',
  });
  commit('seed');
  const member = planned(dir, ['src/core/fleet/lane-console.ts']);
  assert.ok(member.tests.includes('test/authority-tier1-closure-310b.test.ts'), 'closure member diff runs the invariant');
  const snap = plan({ cwd: dir, paths: [snapshot] });
  assert.ok(snap.tests.includes('test/authority-tier1-closure-310b.test.ts'), 'snapshot regen runs the invariant');
  const other = planned(dir, ['src/core/fleet/unrelated.ts']);
  assert.ok(!other.tests.includes('test/authority-tier1-closure-310b.test.ts'), 'non-member diff does not');
  const newRoot = plan({ cwd: dir, paths: ['src/core/memory/brand-new.ts'] });
  assert.ok(newRoot.tests.includes('test/authority-tier1-closure-310b.test.ts'), 'a new root-eligible file runs the invariant');
});

test('workflow and script edits select their node and m30 tests', (t) => {
  const { dir, commit } = repo(t, {
    'test/m30.ci.test.ts': 'export {};\n',
    '.github/tests/ci-x.test.mjs': 'export {};\n',
    '.github/scripts/ci-x.mjs': 'export {};\n',
  });
  commit('seed');
  const r = plan({ cwd: dir, paths: ['.github/workflows/ci.yml', '.github/scripts/ci-x.mjs'] });
  assert.deepEqual(r.tests, ['test/m30.ci.test.ts']);
  assert.deepEqual(r.node, ['.github/tests/ci-x.test.mjs']);
});

test('scripts edits select every scripts/*.test.mjs node suite', (t) => {
  const { dir, commit } = repo(t, {
    'scripts/foo.mjs': 'export {};\n',
    'scripts/foo.test.mjs': 'export {};\n',
    'scripts/nested/deep.test.mjs': 'export {};\n',
    'scripts/notes.txt': 'notes\n',
    'test/unrelated.test.ts': 'export {};\n',
  });
  commit('seed');
  // No stem convention ties a scripts suite to one script, so any scripts/
  // change runs the whole set — the same rule verify-changed applies.
  for (const path of ['scripts/foo.mjs', 'scripts/notes.txt', 'scripts/foo.test.mjs']) {
    const r = planned(dir, [path]);
    assert.deepEqual([...r.node].sort(), ['scripts/foo.test.mjs', 'scripts/nested/deep.test.mjs'], path);
  }
  const outside = planned(dir, ['test/unrelated.test.ts']);
  assert.deepEqual(outside.node, []);
});

test('script edits select .github/tests suites that import them beyond the stem rule', (t) => {
  const { dir, commit } = repo(t, {
    '.github/scripts/ci-fast-run.mjs': 'export {};\n',
    '.github/scripts/ci-fast-attribute.mjs': 'export {};\n',
    'scripts/build-sea.mjs': 'export {};\n',
    '.github/tests/ci-os-gates.test.mjs': "import '../scripts/ci-fast-run.mjs';\nimport '../scripts/ci-fast-attribute.mjs';\n",
    '.github/tests/release-train.test.mjs': "import '../../scripts/build-sea.mjs';\n",
    '.github/tests/unrelated.test.mjs': 'export {};\n',
  });
  commit('seed');
  // ci-fast-run has no <stem>.test.mjs — only the grab-bag suite's import
  // edge selects it, the same dependents rule verify-changed applies.
  const run = planned(dir, ['.github/scripts/ci-fast-run.mjs']);
  assert.deepEqual(run.node, ['.github/tests/ci-os-gates.test.mjs']);
  // A repo scripts/ file reaches .github/tests suites the same way; the
  // repo-suite catch-all never covers .github/tests, so the import edge is
  // the only selection.
  const sea = planned(dir, ['scripts/build-sea.mjs']);
  assert.deepEqual(sea.node, ['.github/tests/release-train.test.mjs']);
  assert.ok(!run.node.includes('.github/tests/unrelated.test.mjs'));
  assert.ok(!run.node.includes('.github/tests/release-train.test.mjs'));
});

test('.github file edits select the contract suites that read them', (t) => {
  const { dir, commit } = repo(t, {
    '.github/workflows/ci.yml': 'on: push\n',
    '.github/workflows/unrelated-pr-recover.yml': 'on: push\n',
    '.github/path-filters/phantom.yml': 'paths: []\n',
    '.github/tests/ci-os-gates.test.mjs': "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../path-filters/phantom.yml', import.meta.url));\n",
    '.github/tests/ci-unrelated-recover.test.mjs': "import { readFileSync } from 'node:fs';\nreadFileSync(new URL('../workflows/unrelated-pr-recover.yml', import.meta.url));\n",
    '.github/tests/release-train.test.mjs': "import { readdirSync } from 'node:fs';\nreaddirSync(new URL('../workflows/', import.meta.url));\n",
    '.github/tests/unrelated.test.mjs': 'export {};\n',
  });
  commit('seed');
  // A workflow or path-filter change has no stem mapping and no scripts/
  // specifier, but suites read those files through '../<dir>/' refs — the
  // same dependents edge verify-changed applies locally.
  const recover = planned(dir, ['.github/workflows/unrelated-pr-recover.yml']);
  assert.deepEqual([...recover.node].sort(), [
    '.github/tests/ci-unrelated-recover.test.mjs',
    '.github/tests/release-train.test.mjs',
  ]);
  // The directory scan ('../workflows/') selects its suite for every
  // workflow, named or not; a named read adds only its own suite.
  const filters = planned(dir, ['.github/path-filters/phantom.yml']);
  assert.deepEqual(filters.node, ['.github/tests/ci-os-gates.test.mjs']);
  const ci = planned(dir, ['.github/workflows/ci.yml']);
  assert.deepEqual(ci.node, ['.github/tests/release-train.test.mjs']);
  // Repo-root trees stay out of the index: '../../src/' and '../../test/'
  // strings in suites are mostly fixture payloads.
  const codeowners = planned(dir, ['.github/CODEOWNERS']);
  assert.deepEqual(codeowners.node, []);
});

test('pack-smoke stays out of the fast gate because it imports compiled dist', (t) => {
  const { dir, commit } = repo(t, {
    '.github/workflows/ci.yml': 'on: push\n',
    '.github/tests/ci-pack-smoke.test.mjs': "readFileSync(new URL('../workflows/ci.yml', import.meta.url));\n",
    '.github/tests/release-train.test.mjs': "import { readdirSync } from 'node:fs';\nreaddirSync(new URL('../workflows/', import.meta.url));\n",
  });
  commit('seed');
  const selected = planned(dir, ['.github/workflows/ci.yml']);
  assert.deepEqual(selected.node, ['.github/tests/release-train.test.mjs']);
  assert.deepEqual(selected.deferred, ['.github/tests/ci-pack-smoke.test.mjs']);
});

test('script edits select suites through transitive contract-module imports', (t) => {
  const { dir, commit } = repo(t, {
    '.github/scripts/ci-fast-run.mjs': "import { shared } from './ci-shared.mjs';\nexport const run = shared;\n",
    '.github/scripts/ci-shared.mjs': 'export const shared = 1;\n',
    'scripts/build-lib.mjs': 'export const lib = 1;\n',
    '.github/tests/ci-os-gates.test.mjs': "import '../scripts/ci-fast-run.mjs';\n",
    '.github/tests/helpers/fixture.mjs': "import '../../../scripts/build-lib.mjs';\n",
    '.github/tests/hosted.test.mjs': "import { fixture } from './helpers/fixture.mjs';\n",
    '.github/tests/unrelated.test.mjs': 'export {};\n',
  });
  commit('seed');
  // ci-shared has no suite naming it and no <stem>.test.mjs — only the
  // script→script edge reaches it, the same transitive rule
  // verify-changed's githubSuiteScriptIndex applies locally.
  const shared = planned(dir, ['.github/scripts/ci-shared.mjs']);
  assert.deepEqual(shared.node, ['.github/tests/ci-os-gates.test.mjs']);
  // A suite-local './helpers' module seeds the walk, and the helper's own
  // '../../../scripts' specifier extends coverage to repo scripts.
  const lib = planned(dir, ['scripts/build-lib.mjs']);
  assert.deepEqual(lib.node, ['.github/tests/hosted.test.mjs']);
  assert.ok(!shared.node.includes('.github/tests/unrelated.test.mjs'));
  assert.ok(!lib.node.includes('.github/tests/ci-os-gates.test.mjs'));
});

test('script-tree and repo suite edits select every repo node:test suite', (t) => {
  const { dir, commit } = repo(t, {
    'scripts/foo.mjs': 'export {};\n',
    'scripts/foo.test.mjs': 'export {};\n',
    'tests/drain.test.mjs': 'export {};\n',
    'test/retry.test.mjs': 'export {};\n',
    'test/sweep.test.mjs': 'export {};\n',
    'test/contracts/optin.test.mjs': 'export {};\n',
    'contrib/mac/bridge.test.mjs': 'export {};\n',
    '.github/scripts/gh-x.mjs': 'export {};\n',
    '.github/tests/gh-x.test.mjs': 'export {};\n',
    'test/unrelated.test.ts': 'export {};\n',
  });
  commit('seed');
  // scripts/**, tests/** and test/** .test.mjs suites guard the script trees
  // but sit outside the .github stem mapping and vitest's test/** collection;
  // test/contracts/ is the opt-in Secrets lane and contrib/mac is pinned
  // host machinery — neither joins the set. A script-tree change or a suite
  // file change runs all of them, the same rule verify-changed applies.
  const repoSuites = ['scripts/foo.test.mjs', 'test/retry.test.mjs', 'test/sweep.test.mjs', 'tests/drain.test.mjs'];
  for (const path of ['scripts/foo.mjs', 'tests/drain.test.mjs', 'test/retry.test.mjs', 'test/sweep.test.mjs']) {
    const r = planned(dir, [path]);
    assert.deepEqual([...r.node].sort(), repoSuites, path);
  }
  const gh = planned(dir, ['.github/scripts/gh-x.mjs']);
  assert.deepEqual([...gh.node].sort(), [...repoSuites, '.github/tests/gh-x.test.mjs'].sort());
  for (const path of ['test/contracts/optin.test.mjs', 'contrib/mac/bridge.test.mjs', 'test/unrelated.test.ts']) {
    const r = planned(dir, [path]);
    assert.ok(!r.node.some((p) => repoSuites.includes(p)), `${path} selects no repo suite`);
  }
});

test('the scripts parse check is selected on every plan once the suite is tracked', (t) => {
  const { dir, commit } = repo(t, {
    'docs/guide.md': '# guide\n',
    'src/core/a.ts': 'export {}\n',
    [SCRIPT_PARSE_TEST]: 'test(() => {});\n',
    ...SMOKE_FILES,
  });
  commit('seed');
  for (const path of ['docs/guide.md', 'src/core/a.ts', 'package.json']) {
    const selected = plan({ cwd: dir, paths: [path] });
    assert.ok(selected.node.includes(SCRIPT_PARSE_TEST), path);
  }
});

test('CLI registry edits select the anti-drift suite that reads the dispatch switch as text', (t) => {
  const { dir, commit } = repo(t, {
    'src/cli/index.ts': 'export {};\n',
    'src/cli/completions.ts': 'export const c = 1;\n',
    'src/cli/help.ts': 'export const h = 1;\n',
    'src/cli/outbox.ts': 'export const o = 1;\n',
    'test/cli-registry-drift.test.ts': 'export {};\n',
    'test/unrelated.test.ts': 'export {};\n',
    ...SMOKE_FILES,
  });
  commit('seed');
  // index.ts has no import edge into the suite — it parses the switch as
  // text — so only the named rule can select it.
  for (const path of ['src/cli/index.ts', 'src/cli/completions.ts', 'src/cli/help.ts']) {
    const r = planned(dir, [path]);
    assert.equal(r.mode, 'related');
    assert.ok(r.tests.includes('test/cli-registry-drift.test.ts'), `${path} selects the drift suite`);
  }
  const impl = selectRelated({ cwd: dir, paths: ['src/cli/outbox.ts'] });
  assert.ok(!impl.tests.includes('test/cli-registry-drift.test.ts'), 'a command implementation alone does not');
});

test('changedPaths uses the merge-base diff and rejects a mismatched checkout', (t) => {
  const { dir, commit, write } = repo(t, { 'a.txt': '1\n' });
  const base = commit('base');
  write({ 'b.txt': '2\n' });
  const head = commit('feature (#7)');
  assert.deepEqual(changedPaths({ base, head, cwd: dir }), ['b.txt']);
  assert.throws(() => changedPaths({ base, head: base, cwd: dir }), /checkout does not match head/);
  assert.throws(() => changedPaths({ base: 'main', head, cwd: dir }), /exact commit SHAs/);
});

test('the first failing shard aborts the ones still running', async () => {
  const aborted = [];
  const runJob = (_command, args, signal) => new Promise((done) => {
    if (args[0] === 'fail') {
      setTimeout(() => done({ code: 1, log: 'fail' }), 15);
      return;
    }
    const timer = setTimeout(() => done({ code: 0, log: 'done' }), 500);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      aborted.push(args[0]);
      done({ code: 1, log: 'cancelled' });
    });
  });
  const results = await settleJobs([
    { command: 'node', args: ['fail'] },
    { command: 'node', args: ['slow'] },
  ], runJob);
  assert.equal(results[0].code, 1);
  assert.deepEqual(aborted, ['slow']);
});

test('fallback shards share the runner instead of each taking every CPU', () => {
  assert.equal(shardWorkers(4, 3), 1);
  assert.equal(shardWorkers(16, 3), 5);
  assert.equal(shardWorkers(2, 3), 1);
  assert.equal(shardWorkers(8, 0), 8);
});

test('failed test files parse from vitest and node output', () => {
  const log = ' FAIL  |unit| test/a.test.ts > suite > case\nAssertionError\n × test/b.test.ts 12ms\n✗ .github/tests/c.test.mjs\n FAIL  |real-io| test/a.test.ts > other\n';
  assert.deepEqual(failedTestFiles(log), ['.github/tests/c.test.mjs', 'test/a.test.ts', 'test/b.test.ts']);
  assert.deepEqual(failedTestFiles('all passed'), []);
});

test('failed test files parse colored Vitest project badges without matching passing lines', () => {
  const log = '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m unit \x1b[49m\x1b[39m test/authority-tier1-closure-310b.test.ts\x1b[2m > \x1b[22mTier-1 authority import closure (SPEC-310B §2)\n';
  assert.deepEqual(failedTestFiles(log), ['test/authority-tier1-closure-310b.test.ts']);
  assert.deepEqual(failedTestFiles(' FAIL  real-io test/a.test.ts > case\n × unit test/b.test.ts\n'), ['test/a.test.ts', 'test/b.test.ts']);
  assert.deepEqual(failedTestFiles('\x1b[32m✓\x1b[39m \x1b[30m\x1b[42m unit \x1b[49m\x1b[39m test/passed.test.ts\n ✓ |unit| test/also-passed.test.ts\n'), []);
});

test('an explicit cap can keep more than the fast-gate maximum', (t) => {
  const files = { 'src/core/wide.ts': 'export const w = 1;\n' };
  for (let i = 0; i < 30; i += 1) files[`test/wide-${i}.test.ts`] = "import '../src/core/wide.js';\n";
  const { dir, commit } = repo(t, files);
  commit('seed');
  const capped = selectRelated({ cwd: dir, paths: ['src/core/wide.ts'] });
  const wide = selectRelated({ cwd: dir, paths: ['src/core/wide.ts'], cap: 100 });
  assert.equal(capped.tests.length, MAX_RELATED_TESTS);
  assert.equal(wide.tests.length, 30);
  assert.ok(capped.capped > 0);
  assert.equal(wide.capped, 0);
});

function fastGateSparsePatterns() {
  const yml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const start = yml.indexOf('\n  fast-gate:\n');
  assert.ok(start > 0, 'fast-gate job');
  const rest = yml.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/);
  const job = next < 0 ? rest : rest.slice(0, next + 1);
  const marker = 'sparse-checkout: |';
  const at = job.indexOf(marker);
  assert.ok(at > 0, 'fast-gate sparse-checkout');
  const patterns = [];
  for (const line of job.slice(at + marker.length).split('\n').slice(1)) {
    if (line.trim() === '') continue;
    if (line.search(/\S/) < 12) break;
    patterns.push(line.trim());
  }
  return patterns;
}

function coveredBySparse(file, patterns) {
  return patterns.some((pattern) => file === pattern || file.startsWith(`${pattern}/`));
}

function relativeSpecifiers(text) {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g)].map((match) => match[1]);
}

test('a warm sparse checkout covers every import of ci-fast-select', () => {
  // Runs while fast-gate is still sparse. A restored graph does not expand it.
  // The select step runs while the fast-gate sparse checkout is still on.
  // A restored dependency graph does not expand it, so every relative import
  // has to be inside that list or the step cannot load the module.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const patterns = fastGateSparsePatterns();
  const missing = [];
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!coveredBySparse(file, patterns)) missing.push(file);
    const text = readFileSync(join(repoRoot, file), 'utf8');
    for (const spec of relativeSpecifiers(text)) {
      const next = normalize(join(dirname(file), spec)).replaceAll('\\', '/');
      walk(next);
    }
  };
  walk('.github/scripts/ci-fast-select.mjs');
  assert.deepEqual(missing, []);
  assert.ok(patterns.includes('test/config'));
});

test('merge group attribution maps a failing test to the PR whose commit touched its source', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/one.ts': 'export {};\n', 'src/core/two.ts': 'export {};\n',
    'test/one.test.ts': "import '../src/core/one.js';\n", 'test/two.test.ts': "import '../src/core/two.js';\n",
  });
  const base = commit('base (#1)');
  commit('touch one (#11)', { 'src/core/one.ts': 'export const x = 1;\n' });
  const head = commit('touch two (#12)', { 'src/core/two.ts': 'export const y = 1;\n' });
  const report = attribute({ cwd: dir, base, head, failed: ['test/two.test.ts', 'test/missing.test.ts'] });
  assert.deepEqual(report.batchPrs.sort(), [11, 12]);
  assert.deepEqual(report.failures.find((f) => f.file === 'test/two.test.ts').prs, [12]);
  assert.deepEqual(report.failures.find((f) => f.file === 'test/missing.test.ts').prs, []);
  assert.equal(prNumber('fix thing (#42)'), 42);
  assert.equal(prNumber('no number'), null);
  assert.equal(related('test/x.test.ts', "import '../src/core/y.js'", ['src/core/y.ts']), true);
  assert.equal(related('test/x.test.ts', "import '../src/core/y.js'", ['src/core/z.ts']), false);
});

test('a fresh graph follows transitive importers and keeps nearer tests under the cap', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/leaf.ts': 'export const leaf = 1;\n',
    'src/core/mid.ts': "import { leaf } from './leaf.js';\n",
    'test/mid.test.ts': "import '../src/core/mid.js';\n",
  });
  commit('seed');
  const reached = planned(dir, ['src/core/leaf.ts']);
  assert.equal(reached.mode, 'related');
  assert.deepEqual(reached.tests, ['test/mid.test.ts']);
});

test('near importers fill the cap before a transitive test', (t) => {
  const files = {
    'src/core/leaf.ts': 'export const leaf = 1;\n',
    'src/core/mid.ts': "import { leaf } from './leaf.js';\n",
    'test/mid.test.ts': "import '../src/core/mid.js';\n",
  };
  for (let i = 0; i < 30; i += 1) files[`test/leaf-${i}.test.ts`] = "import '../src/core/leaf.js';\n";
  const { dir, commit } = repo(t, files);
  commit('seed');
  const capped = selectRelated({ cwd: dir, paths: ['src/core/leaf.ts'], graph: freshGraph(dir) });
  assert.ok(capped.tests.includes('test/leaf-0.test.ts'));
  assert.ok(!capped.tests.includes('test/mid.test.ts'));
  assert.equal(capped.tests.length, MAX_RELATED_TESTS);
  assert.ok(capped.capped > 0);
});

test('colocated and transitively reached web tests are selected for the web runner', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/util.ts': 'export const u = 1;\n',
    'src/web-ui/Widget.tsx': "import { u } from '../core/util.js';\nexport const Widget = u;\n",
    'src/web-ui/Widget.test.tsx': "import { Widget } from './Widget.js';\n",
    'src/web-ui/Plain.tsx': 'export const plain = 1;\n',
    'src/web-ui/Plain.test.tsx': 'export {};\n',
    'test/util.test.ts': "import '../src/core/util.js';\n",
  });
  commit('seed');
  const reached = planned(dir, ['src/core/util.ts']);
  assert.equal(reached.mode, 'related');
  assert.deepEqual(reached.web, ['src/web-ui/Widget.test.tsx']);
  assert.ok(reached.tests.includes('test/util.test.ts'));
  const colocated = planned(dir, ['src/web-ui/Plain.tsx']);
  assert.equal(colocated.mode, 'related');
  // Same-directory web siblings are pinned too (MAS-31).
  assert.deepEqual(colocated.web, ['src/web-ui/Plain.test.tsx', 'src/web-ui/Widget.test.tsx']);
  const changed = plan({ cwd: dir, paths: ['src/web-ui/Widget.test.tsx'] });
  assert.equal(changed.mode, 'related');
  assert.deepEqual(changed.web, ['src/web-ui/Widget.test.tsx', 'src/web-ui/Plain.test.tsx']);
});

test('desktop component tests select into the web runner like src/web-ui suites', (t) => {
  const { dir, commit } = repo(t, {
    'desktop/fleet-map/map.ts': 'export const map = 1;\n',
    'desktop/fleet-map/map.test.ts': "import { map } from './map.js';\nimport { shared } from '../../src/core/shared.js';\nexport const seen = [map, shared];\n",
    'src/core/shared.ts': 'export const shared = 1;\n',
    'src/web-ui/uses-desktop.ts': "import { map } from '../../desktop/fleet-map/map.js';\nexport const uses = map;\n",
  });
  commit('seed');
  // Without the graph, selection degrades to fallback but still pins the
  // colocated suite for the web runner.
  const colocated = plan({ cwd: dir, paths: ['desktop/fleet-map/map.ts'], graph: null });
  assert.equal(colocated.mode, 'fallback');
  assert.deepEqual(colocated.web, ['desktop/fleet-map/map.test.ts']);
  // The import graph reaches the same suite, including through the
  // src/core module the desktop test imports (the real suite reads
  // src/core/graph/registry.js the same way).
  const reached = planned(dir, ['desktop/fleet-map/map.ts']);
  assert.equal(reached.mode, 'related');
  assert.deepEqual(reached.web, ['desktop/fleet-map/map.test.ts']);
  const viaCore = planned(dir, ['src/core/shared.ts']);
  assert.equal(viaCore.mode, 'related');
  assert.ok(viaCore.web.includes('desktop/fleet-map/map.test.ts'));
});

test('a v2 cache file without resolver 2 is rebuilt and then takes the narrow path', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/beta.ts': 'export const b = 1;\n',
    'test/beta.test.ts': "import '../src/core/beta.js';\n",
  });
  const head = commit('seed');
  const published = freshGraph(dir);
  delete published.resolver;
  published.files['test/beta.test.ts'] = { ...published.files['test/beta.test.ts'], imports: [] };
  const raw = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph: published, base: head });
  assert.equal(raw.mode, 'fallback');
  assert.match(raw.reason, /unparsable/);
  const out = join(dir, 'dep-graph.json');
  writeFileSync(out, JSON.stringify(published));
  const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/ci-dep-graph.mjs');
  execFileSync(process.execPath, [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
  const restored = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(restored.schema, 'phantom-dep-graph.v1');
  assert.equal(restored.commit, head);
  assert.equal(restored.resolver, RESOLVER);
  assert.deepEqual(restored.files['test/beta.test.ts'].imports, ['src/core/beta.ts']);
  const selected = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph: restored, base: head });
  assert.equal(selected.mode, 'related');
  assert.deepEqual(selected.tests, ['test/beta.test.ts']);
});

test('stale, unparsable, and dynamic graphs fall back toward the broader set', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/beta.ts': 'export const b = 1;\n',
    'src/core/dyn.ts': 'export const load = (name) => import(`./${name}.js`);\n',
    'test/beta.test.ts': "import '../src/core/beta.js';\n",
    'README.md': '# base\n',
  });
  const base = commit('base');
  const graph = freshGraph(dir);
  commit('docs', { 'README.md': '# next\n' });
  const ancestor = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph, base });
  assert.equal(ancestor.mode, 'related');
  assert.deepEqual(ancestor.tests, ['test/beta.test.ts']);
  const stale = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph: { ...graph, commit: 'b'.repeat(40) }, base });
  assert.equal(stale.mode, 'fallback');
  assert.match(stale.reason, /not an ancestor of the base/);
  const shifted = freshGraph(dir);
  shifted.files['src/core/beta.ts'] = { ...shifted.files['src/core/beta.ts'], hash: '0'.repeat(40) };
  const mismatch = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph: shifted, base });
  assert.equal(mismatch.mode, 'fallback');
  assert.match(mismatch.reason, /hash does not match HEAD/);
  const broken = plan({ cwd: dir, paths: ['src/core/beta.ts'], graph: { schema: 'nope', files: {} }, base });
  assert.equal(broken.mode, 'fallback');
  assert.match(broken.reason, /unparsable/);
  const dynamic = planned(dir, ['src/core/dyn.ts']);
  assert.equal(dynamic.mode, 'fallback');
  assert.match(dynamic.reason, /dynamic import in src\/core\/dyn.ts/);
  assert.ok(dynamic.tests.includes('test/beta.test.ts'));
});

test('a smoke file cannot drop Tier-1 suites, and secret-shape paths still select them', (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const checked = loadSmokeSet(root);
  assert.equal(checked.ok, true);
  assert.equal(checked.version, 1);
  assert.equal(JSON.parse(readFileSync(join(root, '.github/fast-gate-smoke.json'), 'utf8')).schema, SMOKE_SCHEMA);
  for (const name of TIER1_TESTS) assert.ok(checked.tests.includes(name), name);
  for (const name of ['test/cli-reference-drift.test.ts', 'test/fleet-lane-console.test.ts']) {
    assert.ok(!checked.tests.includes(name), name);
  }
  const selected = selectSmoke({ cwd: root });
  for (const name of TIER1_TESTS) assert.ok(selected.tests.includes(name), name);
  const { dir, commit } = repo(t, {
    'src/core/lonely.ts': 'export {};\n',
    'src/core/seen.ts': 'export const s = 1;\n',
    'test/seen.test.ts': "import '../src/core/seen.js';\n",
    'test/one.test.ts': 'export {};\n',
    '.github/tests/secret-shape/scrub.pl': '1\n',
    '.github/fast-gate-smoke.json': `${JSON.stringify({ schema: SMOKE_SCHEMA, version: 1, tests: ['test/one.test.ts'] })}\n`,
    ...Object.fromEntries(TIER1_TESTS.map((name) => [name, 'export {};\n'])),
  });
  commit('seed');
  const smoked = planned(dir, ['src/core/lonely.ts']);
  assert.equal(smoked.mode, 'smoke');
  for (const name of TIER1_TESTS) assert.ok(smoked.tests.includes(name), name);
  assert.ok(smoked.tests.includes('test/one.test.ts'));
  const mixed = planned(dir, ['src/core/seen.ts', 'src/core/lonely.ts']);
  assert.equal(mixed.mode, 'related');
  assert.ok(mixed.tests.includes('test/seen.test.ts'));
  for (const name of TIER1_TESTS) assert.ok(mixed.tests.includes(name), name);
  const shape = plan({ cwd: dir, paths: ['.github/tests/secret-shape/scrub.pl'] });
  assert.equal(shape.mode, 'related');
  for (const name of TIER1_TESTS) assert.ok(shape.tests.includes(name), `secret-shape keeps ${name}`);
});

test('web failures are named and web tests run under the web vitest config', () => {
  assert.deepEqual(failedTestFiles(' FAIL  console src/web-ui/Widget.test.tsx > renders\n'), ['src/web-ui/Widget.test.tsx']);
  const jobs = commandsFor({
    mode: 'related',
    tests: ['test/a.test.ts'],
    web: ['src/web-ui/Widget.test.tsx'],
    node: ['.github/tests/a.test.mjs'],
    shards: [],
  });
  assert.deepEqual(jobs.map((job) => job.args), [
    ['scripts/test-ci.mjs', '--bail=1', 'test/a.test.ts'],
    ['scripts/test-ci.mjs', '--bail=1', '--config', 'vitest.config.web.ts', 'src/web-ui/Widget.test.tsx'],
    ['--test', '.github/tests/a.test.mjs'],
  ]);
  const smoke = commandsFor({ mode: 'smoke', tests: [...TIER1_TESTS], web: [], node: [], shards: [] });
  assert.deepEqual(smoke.map((job) => job.args), [['scripts/test-ci.mjs', '--bail=1', ...TIER1_TESTS]]);
  const fallback = commandsFor({
    mode: 'fallback',
    tests: ['test/a.test.ts', 'test/b.test.ts'],
    web: ['src/web-ui/Widget.test.tsx'],
    node: [],
    shards: [['test/a.test.ts'], [], ['test/b.test.ts']],
  }, 4);
  assert.deepEqual(fallback.map(({ args }) => args), [
    ['scripts/test-ci.mjs', '--bail=1', '--maxWorkers=4', 'test/a.test.ts', 'test/b.test.ts'],
    ['scripts/test-ci.mjs', '--bail=1', '--config', 'vitest.config.web.ts', 'src/web-ui/Widget.test.tsx'],
  ]);
});

test('a master push unions the diff selection with the bounded fallback sample', (t) => {
  const { dir, commit } = repo(t, {
    'test/alpha.test.ts': 'export {};\n',
    'test/beta.test.ts': 'export {};\n',
  });
  commit('seed');
  const union = masterUnion({
    mode: 'related',
    reason: 'one file',
    tests: ['test/alpha.test.ts'],
    node: [],
    web: ['src/web-ui/Widget.test.tsx'],
  }, dir);
  assert.equal(union.mode, 'fallback');
  assert.ok(union.tests.includes('test/alpha.test.ts'));
  assert.ok(union.tests.includes('test/beta.test.ts'));
  assert.ok(union.shards.flat().includes('test/beta.test.ts'));
  assert.deepEqual(union.web, ['src/web-ui/Widget.test.tsx']);
});

test('fallback does not oversubscribe a two-vCPU runner or drop any shard', () => {
  const jobs = commandsFor({
    mode: 'fallback', tests: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'],
    shards: [['test/a.test.ts'], ['test/b.test.ts'], ['test/c.test.ts']],
    node: ['.github/tests/a.test.mjs'],
  }, 2);
  assert.deepEqual(jobs.map(({ args }) => args), [
    ['scripts/test-ci.mjs', '--bail=1', '--maxWorkers=2', 'test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'],
    ['--test', '.github/tests/a.test.mjs'],
  ]);
});

test('checkRealIoLane reads git blobs directly on sparse checkouts and flags unclassified spawns', (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
  const checkerFiles = {
    'scripts/check-realio-lane-membership.mjs': readFileSync(join(root, 'scripts/check-realio-lane-membership.mjs'), 'utf8'),
    'scripts/realio-lane-inventory.mjs': readFileSync(join(root, 'scripts/realio-lane-inventory.mjs'), 'utf8'),
    'scripts/realio-lane-known-fast-spawns.mjs': 'export const KNOWN_FAST_SPAWN_FILES = [];\n',
    'test/config/realio-lane-membership.mjs': 'export const REAL_IO_TEST_FILES = [];\nexport const REAL_IO_LANE_TIMEOUT_MS = 60000;\n',
    'test/config/serial-cpu-lane-membership.mjs': 'export const SERIAL_CPU_TEST_FILES = [];\n',
  };
  const { dir, commit } = repo(t, {
    ...checkerFiles,
    'src/core/unit.ts': 'export const u = 1;\n',
    'test/unit.test.ts': "import { u } from '../src/core/unit.js';\nexport const ok = u;\n",
  });
  const okHead = commit('clean');
  // Clone sparsely (only .github-like subset: test/config) to prove checkRealIoLane never needs a materialized tree.
  const sparse = mkdtempSync(join(tmpdir(), 'ci-realio-sparse-'));
  t.after(() => rmSync(sparse, { recursive: true, force: true }));
  sh(sparse, 'clone', '-q', '--sparse', `file://${dir}`, '.');
  sh(sparse, 'sparse-checkout', 'set', '--no-cone', 'test/config');
  sh(sparse, 'checkout', '-q');
  const ok = checkRealIoLane({ cwd: sparse, head: okHead });
  assert.equal(ok.ok, true, ok.output);
  assert.match(ok.output, /\[check-realio-lane-membership\] ok/);

  const badHead = commit('add unclassified spawn', {
    'test/bad-spawn.test.ts': "import { execFileSync } from 'node:child_process';\nexecFileSync('echo', ['hi']);\n",
  });
  const bad = checkRealIoLane({ cwd: dir, head: badHead });
  assert.equal(bad.ok, false);
  assert.match(bad.output, /test\/bad-spawn\.test\.ts/);
});

test('pinned-file-digests selection works on sparse checkouts when a pinned source changes', (t) => {
  const { dir, commit } = repo(t, {
    'src/core/pinned.ts': 'export const p = 1;\n',
    'test/pinned-file-digests.test.ts': 'export {};\n',
    'test/m999.pin.test.ts': `const PINS = [['src/core/pinned.ts', '${'a'.repeat(64)}']];\nexport { PINS };\n`,
    ...SMOKE_FILES,
  });
  commit('seed');
  const graph = freshGraph(dir);
  // Sparse checkout without test/m999.pin.test.ts materialized on disk
  const sparse = mkdtempSync(join(tmpdir(), 'ci-pin-sparse-'));
  t.after(() => rmSync(sparse, { recursive: true, force: true }));
  sh(sparse, 'clone', '-q', '--sparse', `file://${dir}`, '.');
  sh(sparse, 'sparse-checkout', 'set', '--no-cone', '.github');
  sh(sparse, 'checkout', '-q');
  const selected = plan({ cwd: sparse, paths: ['src/core/pinned.ts'], graph, base: sh(sparse, 'rev-parse', 'HEAD') });
  assert.ok(selected.tests.includes('test/pinned-file-digests.test.ts'), `expected pinned-file-digests in ${JSON.stringify(selected.tests)}`);
});
