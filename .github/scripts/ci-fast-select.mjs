#!/usr/bin/env node
/* global process, console, URL */
// Fast-gate test selection (RQ-CI-FASTGATE-1). Pure policy plus a thin git CLI.
//
// The fast gate must finish in about a minute, so it runs a bounded set of
// tests instead of an uncapped `vitest related` walk. When the precomputed
// import graph is fresh, selection is the transitive reverse-import closure
// of the changed sources (nearest tests first), plus colocated web tests,
// capped at MAX_RELATED_TESTS. A changed source the graph shows as having no
// importers and no colocated test runs the versioned smoke set instead of a
// stride sample. The exhaustive suites stay on the master schedule.
//
// Modes: docs (doc-reading tests, see selectDocs), related (selected tests),
// smoke (the fixed smoke set), fallback (a bounded broader set). Nothing
// ever skips tests silently: a missing, stale, or unparsable graph, a global
// input, or a dynamic import the graph cannot resolve resolves to fallback.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { changedPaths } from './ci-changed-paths.mjs';
import { RESOLVER, SCHEMA as GRAPH_SCHEMA } from './ci-dep-graph.mjs';
import { DOCS_ONLY_PATH_PATTERNS } from './ci-site-lane.mjs';
import { REAL_IO_TEST_FILES } from '../../test/config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from '../../test/config/serial-cpu-lane-membership.mjs';

function loadBudget() {
  const parsed = JSON.parse(readFileSync(new URL('../fast-gate-budget.json', import.meta.url), 'utf8'));
  const values = {
    maxRelatedTests: parsed.maxRelatedTests,
    fallbackShards: parsed.fallbackShards,
    fallbackTestsPerShard: parsed.fallbackTestsPerShard,
  };
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`fast-gate budget ${name} is not a positive integer`);
  }
  if (parsed.schema !== 'phantom-fast-gate-budget.v1') throw new Error('fast-gate budget schema mismatch');
  return values;
}

const BUDGET = loadBudget();
export const MAX_RELATED_TESTS = BUDGET.maxRelatedTests;
export const FALLBACK_SHARDS = BUDGET.fallbackShards;
export const FALLBACK_TESTS_PER_SHARD = BUDGET.fallbackTestsPerShard;

// Global inputs: a change here can alter every test, so selection by import
// edge is meaningless. These mirror the globalInputs of ci-impact-policy.
const GLOBAL_INPUT = [
  /^package(?:-lock)?\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^src\/web-ui\/tsconfig[^/]*\.json$/,
  /^vite(?:st)?\.config[^/]*$/,
  /^vitest\.config[^/]*$/,
  /^test\/setup\//,
  /^test\/config\//,
  /^scripts\/test-ci[^/]*\.mjs$/,
];

// Tier-1 and security paths. A change here always adds the named tests, so the
// gate never runs fewer of them than the advisory quick job does today.
export const TIER1_TESTS = Object.freeze([
  'test/authority-codeowners-310b.test.ts',
  'test/authority-tier1-closure-310b.test.ts',
]);
const PACKAGE_FILES_TEST = 'test/package-files-allowlist.test.ts';
// The recorded Tier-1 authority import closure. Any member — or the snapshot
// itself — can grow the closure the guard test protects without touching a
// Tier-1 path, and no test file imports it, so selection names it directly.
export const TIER1_CLOSURE_SNAPSHOT = 'test/fixtures/authority/tier1-closure.json';
export const TIER1_CLOSURE_TEST = 'test/authority-tier1-closure-310b.test.ts';
// Prefixes where a brand-new file becomes a closure root (the `/**` and `*`
// entries of TIER1_SOURCE_PATTERNS in src/core/authority/protected-paths.ts;
// src/core/authority/ itself is already a TIER1_PATH). Every existing file
// under them is already a recorded member, so these only fire on new files —
// exactly the diffs that can grow the closure without touching a member.
// New exact-file roots require editing protected-paths.ts, itself Tier-1.
const CLOSURE_ROOT_PATH = [
  /^src\/core\/(?:memory|desktop|website|sandbox|policy|routing|improve|autopilot)\//,
  /^src\/core\/local-eval\/memory-/,
  /^src\/core\/daemon\/outcome-/,
  /^src\/core\/goals\/outcome-/,
  /^src\/core\/verse\/outcomes-/,
  /^src\/core\/resources\/pool-commissioning/,
];
const TIER1_PATH = [
  /^\.github\/CODEOWNERS$/,
  /^src\/core\/authority\//,
  /^test\/authority-[^/]*310b[^/]*\.test\.ts$/,
  /^\.github\/tests\/secret-shape\//,
];
// The three files test/cli-registry-drift.test.ts diffs against each other:
// the dispatch switch it parses as text, plus the two registries it imports.
const CLI_REGISTRY_TEST = 'test/cli-registry-drift.test.ts';
const CLI_REGISTRY_PATH = /^src\/cli\/(?:index|completions|help)\.ts$/;

// Slow lanes stay out of the derived and fallback sets: real-io suites spawn git,
// npm and daemons (a 34-file related run measured over two minutes locally) and
// serial-cpu suites run one at a time. Tests that need a built dist/ cannot run
// without a build. All of them keep running in the master full suites.
const SLOW = new Set([...REAL_IO_TEST_FILES, ...SERIAL_CPU_TEST_FILES]);
const distBoundCache = new Map();

function distBoundFiles(cwd) {
  let head = '';
  try { head = git(cwd, ['rev-parse', 'HEAD']).trim(); } catch { return null; }
  const cacheKey = `${cwd}\0${head}`;
  if (distBoundCache.has(cacheKey)) return distBoundCache.get(cacheKey);
  let out = '';
  try {
    // One search of the commit. Per-file `git show` on a sparse checkout
    // fetches every test blob on its own and stalls the warm select step.
    out = git(cwd, ['grep', '-l', '-F', 'require-built-dist', 'HEAD', '--', 'test']);
  } catch (error) {
    if (error.status !== 1) {
      distBoundCache.set(cacheKey, null);
      return null;
    }
  }
  const files = new Set(out.split('\n').filter(Boolean).map((file) => file.replace(/^HEAD:/, '')));
  distBoundCache.set(cacheKey, files);
  return files;
}

function trackedPathSet(cwd, paths) {
  if (paths.length === 0) return new Set();
  try {
    return new Set(git(cwd, ['ls-files', '-z', '--', ...paths]).split('\0').filter(Boolean));
  } catch {
    const alive = new Set();
    for (const p of paths) {
      try { if (git(cwd, ['ls-files', '--', p]).trim() !== '') alive.add(p); } catch { /* ignore */ }
    }
    return alive;
  }
}

export function needsDist(cwd, file) {
  let text = '';
  try {
    text = readFileSync(resolve(cwd, file), 'utf8');
  } catch {
    // A sparse checkout has not materialized the file. Read the blob. An
    // unreadable test stays out of the fast set.
    try { text = execFileSync('git', ['show', `HEAD:${file}`], { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); }
    catch { return true; }
  }
  return /require-built-dist/.test(text);
}
// These node suites import compiled dist/. The fast gate does not build;
// check:pack-contracts runs them after `npm run build` on the full lane.
const DIST_BOUND_NODE = new Set([
  '.github/tests/ci-pack-smoke.test.mjs',
]);
const TEST_FILE = /^test\/(?:[^/]+\/)*[^/]+\.test\.ts$/;
const SOURCE_FILE = /^(?:src|test|desktop)\/.+\.(?:ts|tsx|mjs|js)$/;
// Desktop component tests run under vitest.config.web.ts's desktop project,
// so they select into the same web bucket as src/web-ui suites.
const WEB_TEST = /^(?:src\/web-ui|desktop)\/(?:[^/]+\/)*[^/]+\.test\.(?:ts|tsx)$/;
const WEB_IMPL = /^(?:src\/web-ui|desktop)\/.+\.(?:ts|tsx)$/;
export const SMOKE_SCHEMA = 'phantom-fast-gate-smoke.v1';
export const SMOKE_SET_PATH = '.github/fast-gate-smoke.json';

function isSource(path) {
  return SOURCE_FILE.test(path) && !TEST_FILE.test(path) && !WEB_TEST.test(path);
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
}

export function isDocsOnly(paths) {
  return paths.length > 0 && paths.every((p) => DOCS_ONLY_PATH_PATTERNS.some((re) => re.test(p)));
}

export function classifyPaths(paths) {
  if (paths.length === 0) return { mode: 'docs', reason: 'empty diff' };
  if (isDocsOnly(paths)) return { mode: 'docs', reason: 'docs-only diff' };
  const global = paths.find((p) => GLOBAL_INPUT.some((re) => re.test(p)));
  if (global) return { mode: 'fallback', reason: `global input changed: ${global}` };
  return { mode: 'related', reason: 'changed sources' };
}

// .github/tests suites also cover files the stem rule cannot name: a suite
// reads '../scripts/<path>' (a .github/scripts sibling), '../../scripts/<path>'
// (a repo scripts/ file), '../workflows/<name>.yml' or scans '../workflows/'
// outright — release-train asserts on every workflow's App-token mint — and
// several suites are grab-bags: ci-os-gates.test.mjs alone exercises five
// .github/scripts files, none of which has a <stem>.test.mjs. Coverage is
// transitive through the contract modules a suite or script imports —
// './helpers/<path>' suite-local modules, '.github/scripts/*.mjs' siblings
// and 'scripts/**' files — so a change to a shared module like
// ci-changed-paths.mjs, which no suite names directly, selects the suites
// its importers run. domainTests is
// path-pure, so callers hand it the dependents index githubScriptDependents
// builds: repo path -> the suites whose source names it, directly or
// through a module chain. Text matching is
// deliberately generous — a specifier inside a comment or fixture string
// still selects the suite (a wasted run), while a missed edge would skip
// real coverage. verify-changed applies the same rule locally
// (githubSuiteScriptIndex in scripts/verify-changed.mjs).
const GITHUB_SUITE_SPEC = /['"`]((?:\.\.\/)+)([A-Za-z0-9_-]+)\/([^'"`]*)['"`]/g;
const GITHUB_LOCAL_SPEC = /['"`](\.\/[^'"`]+)['"`]/g;
const GITHUB_MODULE_SPEC = /['"`]((?:\.{1,2}\/)[^'"`]+)['"`]/g;
const GITHUB_SUITE_PATH = /^\.github\/tests\/[^/]+\.test\.mjs$/;
const GITHUB_MODULE_PATH = /^(?:\.github\/tests\/.+\.mjs|\.github\/scripts\/[^/]+\.mjs|scripts\/(?:[^/]+\/)*[^/]+\.mjs)$/;

/**
 * Repo paths one top-level .github/tests suite source names via relative
 * specifiers. One '../' climbs into .github/, so every subtree there —
 * scripts/, workflows/, path-filters/ — is contract surface; two '../' reach
 * the repo root, where only scripts/ stays indexed (src/, test/ and friends
 * are vitest's import-graph domain, and suite strings naming them are mostly
 * fixture payloads). A specifier that ends at the directory or interpolates
 * a name ('../workflows/${name}') resolves to a trailing-slash directory
 * key: the suite reads whatever the directory holds, so domainTests matches
 * it against every ancestor of a changed path.
 */
export function githubSuiteScriptRefs(suite, text) {
  const refs = new Set();
  const dir = suite.slice(0, suite.lastIndexOf('/'));
  for (const m of text.matchAll(GITHUB_SUITE_SPEC)) {
    const depth = m[1].split('../').length - 1;
    const segs = dir.split('/');
    let escaped = false;
    for (let i = 0; i < depth; i++) {
      if (segs.length === 0) { escaped = true; break; }
      segs.pop();
    }
    if (escaped) continue;
    if (segs.length === 0 && m[2] !== 'scripts') continue;
    const rest = m[3] === '' || m[3].includes('${') ? `${m[2]}/` : `${m[2]}/${m[3]}`;
    refs.add(segs.length === 0 ? rest : `${segs.join('/')}/${rest}`);
  }
  return refs;
}

/**
 * Resolve one `./`/`../` specifier against its source file's directory to a
 * repo path, or null when it climbs past the repo root. `.` and empty
 * segments collapse; a trailing slash or a `${}` interpolation resolves to
 * the containing directory's trailing-slash key — the same directory-scan
 * convention githubSuiteScriptRefs uses, so a module that reads
 * `../workflows/` or interpolates a name covers every file under it.
 * verify-changed resolves specifiers identically (contractRefTarget in
 * scripts/verify-changed.mjs).
 */
function contractRefTarget(sourcePath, spec) {
  const segs = sourcePath.split('/').slice(0, -1);
  let named = false;
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segs.length === 0) return null;
      segs.pop();
      continue;
    }
    if (seg.includes('${')) return segs.length === 0 ? null : `${segs.join('/')}/`;
    named = true;
    segs.push(seg);
  }
  // A specifier of only dots and slashes ('./', '../', '../../') is a
  // prefix constant like startsWith('./'), not a path — it names no file
  // or directory, so it covers nothing.
  if (!named) return null;
  const joined = segs.join('/');
  if (!joined) return null;
  return spec.endsWith('/') ? `${joined}/` : joined;
}

/**
 * Repo paths one `.github/tests` suite source names through `./`
 * specifiers — the suite-local modules under `.github/tests/` itself:
 * `helpers/` fixture builders and `fixtures/` payloads no `../` rule can
 * name.
 */
export function githubSuiteLocalRefs(suite, text) {
  const refs = new Set();
  for (const m of text.matchAll(GITHUB_LOCAL_SPEC)) {
    const target = contractRefTarget(suite, m[1]);
    if (target) refs.add(target);
  }
  return refs;
}

/**
 * Repo paths one contract module source names through any relative
 * specifier. Unlike the suite rule there is no root restriction: helpers,
 * fixtures and scripts are real modules, so `../../scripts/x.mjs`,
 * `../../../scripts/x.mjs` and `../../test/config/x.mjs` specifiers are
 * genuine dependency edges, not fixture payloads.
 */
export function githubModuleRefs(path, text) {
  const refs = new Set();
  for (const m of text.matchAll(GITHUB_MODULE_SPEC)) {
    const target = contractRefTarget(path, m[1]);
    if (target) refs.add(target);
  }
  return refs;
}

/**
 * repo path -> the .github/tests suites that cover it. Coverage is
 * transitive, mirroring githubSuiteScriptIndex in
 * scripts/verify-changed.mjs: suite `../` and `./` specifiers seed the
 * edges, every reached contract module (`.github/tests` helpers and
 * fixtures, `.github/scripts/*.mjs`, the `scripts/` tree's `.mjs` files)
 * contributes its own relative specifiers, and the suite is indexed under
 * every path the walk touches — so a change to a shared module like
 * ci-changed-paths.mjs, which no suite names directly, selects the suites
 * its importers run.
 * `.github/scripts` is not in `existing`'s ls-files set, so its modules
 * are listed here; `existing` already carries `.github/tests` and
 * `scripts`. Only suite roots emit index entries.
 */
export function githubScriptDependents(cwd, existing) {
  const edges = new Map();
  const suites = [];
  for (const suite of existing) {
    if (!GITHUB_SUITE_PATH.test(suite)) continue;
    suites.push(suite);
    let text;
    try {
      text = readFileSync(resolve(cwd, suite), 'utf8');
    } catch {
      continue;
    }
    edges.set(suite, new Set([...githubSuiteScriptRefs(suite, text), ...githubSuiteLocalRefs(suite, text)]));
  }
  const modules = [];
  for (const path of existing) {
    if (!GITHUB_SUITE_PATH.test(path) && GITHUB_MODULE_PATH.test(path)) modules.push(path);
  }
  for (const path of git(cwd, ['ls-files', '-z', '--', '.github/scripts']).split('\0')) {
    if (GITHUB_MODULE_PATH.test(path)) modules.push(path);
  }
  for (const path of modules) {
    let text;
    try {
      text = readFileSync(resolve(cwd, path), 'utf8');
    } catch {
      continue;
    }
    edges.set(path, githubModuleRefs(path, text));
  }
  const index = new Map();
  const cover = (target, suite) => {
    const list = index.get(target) ?? [];
    if (!list.includes(suite)) list.push(suite);
    index.set(target, list);
  };
  for (const suite of suites) {
    const covered = new Set([suite]);
    const stack = [...(edges.get(suite) ?? [])];
    while (stack.length > 0) {
      const node = stack.pop();
      if (covered.has(node)) continue;
      covered.add(node);
      cover(node, suite);
      for (const next of edges.get(node) ?? []) {
        if (!covered.has(next)) stack.push(next);
      }
    }
  }
  return index;
}

const PINNED_SOURCE_PATH = /^(?:src|scripts|test|\.github)\/[A-Za-z0-9_./-]+$/;
const PINNED_TUPLE_PATTERN = /\[\s*'((?:src|scripts|test|\.github)\/[A-Za-z0-9_./-]+)'\s*,\s*'[0-9a-f]{64}'\s*,?\s*\]/g;

function touchesPinnedSource(paths, existing, cwd) {
  const candidates = paths.filter((p) => PINNED_SOURCE_PATH.test(p));
  if (candidates.length === 0) return false;
  const candidateSet = new Set(candidates);
  if (cwd) {
    // One fixed-string grep against HEAD works on both sparse and full checkouts
    // and avoids reading all ~7k test files on every PR.
    let out = '';
    try {
      const grepArgs = candidates.length <= 200
        ? ['grep', '-l', '-F', ...candidates.flatMap((p) => ['-e', `'${p}'`]), 'HEAD', '--', 'test']
        : ['grep', '-l', '-E', "'[0-9a-f]{64}'", 'HEAD', '--', 'test'];
      out = git(cwd, grepArgs);
    } catch (error) {
      if (error.status !== 1) return false;
    }
    let matchingSuites = out.split('\n').filter(Boolean).map((f) => f.replace(/^HEAD:/, '')).filter((f) => TEST_FILE.test(f));
    if (matchingSuites.length === 0) return false;
    if (candidates.length <= 200) {
      // Narrow to only suites that also contain a 64-hex sha256 literal so a
      // widely-referenced path like src/cli/index.ts does not spawn git show
      // per mentioning test file.
      let shaOut = '';
      try { shaOut = git(cwd, ['grep', '-l', '-E', "'[0-9a-f]{64}'", 'HEAD', '--', ...matchingSuites]); }
      catch (error) { if (error.status !== 1) return false; }
      matchingSuites = shaOut.split('\n').filter(Boolean).map((f) => f.replace(/^HEAD:/, ''));
    }
    for (const suite of matchingSuites) {
      let text = '';
      try { text = git(cwd, ['show', `HEAD:${suite}`]); } catch { continue; }
      for (const m of text.matchAll(PINNED_TUPLE_PATTERN)) {
        if (candidateSet.has(m[1])) return true;
      }
    }
    return false;
  }
  for (const suite of existing) {
    if (!TEST_FILE.test(suite)) continue;
    let text = '';
    try { text = readFileSync(new URL(`../../${suite}`, import.meta.url), 'utf8'); } catch { continue; }
    for (const m of text.matchAll(PINNED_TUPLE_PATTERN)) {
      if (candidateSet.has(m[1])) return true;
    }
  }
  return false;
}

// Extra named tests for workflow and script edits, computed from paths only.
export function domainTests(paths, existing, scriptDependents = null, cwd = null) {
  const tests = new Set();
  const node = new Set();
  if (paths.some((p) => TIER1_PATH.some((re) => re.test(p)))) for (const t of TIER1_TESTS) tests.add(t);
  if (paths.includes('.github/workflows/ci.yml') && existing.has('test/m30.ci.test.ts')) tests.add('test/m30.ci.test.ts');
  // A ci.yml edit changes its sha256, and release facts refuse an unpinned ci.yml
  // (ci_workflow_unpinned). That check lives in a real-io suite the fast gate
  // skips, so name the unit pin test here: the PR that changes ci.yml fails
  // unless it also adds the new hash to the reviewed pin set.
  if (paths.some((p) => p === '.github/workflows/ci.yml' || p === 'src/core/release-public-facts.ts')
      && existing.has('test/release-facts-ci-pin.test.ts')) tests.add('test/release-facts-ci-pin.test.ts');
  // Suites that pin a source file by sha256 (['<path>', '<sha256>']) can be
  // real-io, which the fast gate skips, so a PR editing a pinned file used to
  // land and turn master red later (#14239 broke the m454 pins). Discover the
  // pinned source paths from the test files and run the unit digest check on
  // any diff that touches one of them, or the check itself.
  const pinnedDigestTest = 'test/pinned-file-digests.test.ts';
  if (existing.has(pinnedDigestTest)) {
    if (paths.includes(pinnedDigestTest) || touchesPinnedSource(paths, existing, cwd)) {
      tests.add(pinnedDigestTest);
    }
  }
  // The CLI registry anti-drift suite parses src/cli/index.ts's dispatch
  // switch as text — deliberately no import edge — so a diff that only
  // touches the switch gives related selection nothing to follow. Name it
  // for the whole registry surface it guards; an unregistered dispatch once
  // reached master and held every release-gate run red for hours.
  if (paths.some((p) => CLI_REGISTRY_PATH.test(p)) && existing.has(CLI_REGISTRY_TEST)) tests.add(CLI_REGISTRY_TEST);
  for (const p of paths) {
    const m = /^\.github\/(?:scripts\/([^/]+)\.mjs|tests\/([^/]+)\.test\.mjs)$/.exec(p);
    const stem = m?.[1] ?? m?.[2];
    if (stem && existing.has(`.github/tests/${stem}.test.mjs`)) node.add(`.github/tests/${stem}.test.mjs`);
    const dependents = (key) => {
      for (const suite of scriptDependents?.get(key) ?? []) {
        if (existing.has(suite)) node.add(suite);
      }
    };
    dependents(p);
    // A suite that reads a whole directory ('../workflows/') or interpolates
    // a name registers under a trailing-slash key; match it against every
    // ancestor of the changed path.
    const segs = p.split('/');
    for (let i = segs.length - 1; i > 0; i--) dependents(`${segs.slice(0, i).join('/')}/`);
  }
  // Repo node:test suites that guard the script trees but live outside the
  // .github stem mapping — scripts/** beside the scripts, tests/** and
  // test/** (test/contracts/ is the opt-in Secrets lane and stays out).
  // No stem convention ties a suite to one script and vitest never collects
  // them, so a change under scripts/ or .github/scripts/, or to a suite
  // file itself, selects the whole set — verify-changed applies the same
  // rule locally (repoNodeTestSuites).
  const repoSuite = /^(?:scripts\/(?:[^/]+\/)*[^/]+|tests\/(?:[^/]+\/)*[^/]+|test\/(?!contracts\/)(?:[^/]+\/)*[^/]+)\.test\.mjs$/;
  if (paths.some((p) => p.startsWith('scripts/') || p.startsWith('.github/scripts/') || repoSuite.test(p))) {
    for (const p of existing) {
      if (repoSuite.test(p)) node.add(p);
    }
  }
  return { tests: [...tests], node: [...node] };
}

// Members of the recorded Tier-1 closure, read from the committed snapshot.
// An unreadable snapshot yields an empty set: the diff's own paths still
// decide, and the full lane keeps the invariant regardless.
export function tier1ClosureMembers(cwd) {
  try {
    const parsed = JSON.parse(git(cwd, ['show', `HEAD:${TIER1_CLOSURE_SNAPSHOT}`]));
    return new Set(Array.isArray(parsed?.closure) ? parsed.closure.filter((p) => typeof p === 'string') : []);
  } catch {
    return new Set();
  }
}

// Direct importers of a module, found without building a graph: any test file
// whose text names the module path or an exact `/<stem>.js` specifier.
function importersOf(cwd, path, testFiles) {
  const noExt = path.replace(/\.(?:ts|tsx|mjs|js)$/, '');
  const stem = noExt.split('/').pop();
  const needles = [`${noExt}.js`, `${noExt}.ts`, `/${stem}.js'`, `/${stem}.js"`];
  const hits = new Set();
  for (const needle of needles) {
    let out = '';
    try {
      out = git(cwd, ['grep', '-l', '-F', '-e', needle, '--', 'test']);
    } catch (e) {
      if (e.status !== 1) throw e; // 1 = no match
    }
    for (const f of out.split('\n')) if (testFiles.has(f)) hits.add(f);
  }
  return hits;
}

function isAncestor(cwd, ancestor, descendant) {
  if (!/^[0-9a-f]{40}$/.test(ancestor) || !/^[0-9a-f]{40}$/.test(descendant)) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore' });
    return true;
  } catch {
    // Exit 1 is "not an ancestor". Exit 128 is an unknown object. Both mean
    // the graph was not built from this base, so selection fails closed.
    return false;
  }
}

function blobHashes(cwd, paths) {
  const map = new Map();
  if (paths.length === 0) return map;
  let out = '';
  try { out = git(cwd, ['ls-tree', '-z', 'HEAD', '--', ...paths]); } catch { return map; }
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const oid = record.slice(record.lastIndexOf(' ', tab) + 1, tab);
    map.set(record.slice(tab + 1), oid);
  }
  return map;
}

// A graph is fresh when it parses as phantom-dep-graph.v1, names the commit
// it was built from, carries the current resolver, that commit is HEAD or an
// ancestor of the PR base, and every changed source's blob hash matches HEAD.
// Anything else fails closed.
export function assessGraph({ cwd, graph, base, sources }) {
  if (!graph) return { ok: false, reason: 'dependency graph missing' };
  if (graph.schema !== GRAPH_SCHEMA || !graph.files || typeof graph.files !== 'object' || Array.isArray(graph.files)) {
    return { ok: false, reason: 'dependency graph unparsable' };
  }
  if (graph.resolver !== RESOLVER) return { ok: false, reason: 'dependency graph unparsable' };
  const commit = typeof graph.commit === 'string' && /^[0-9a-f]{40}$/.test(graph.commit) ? graph.commit : '';
  if (!commit) return { ok: false, reason: 'dependency graph unparsable' };
  let head = '';
  try { head = git(cwd, ['rev-parse', 'HEAD']).trim(); }
  catch (error) { return { ok: false, reason: `dependency graph freshness check failed: ${error.message}` }; }
  if (commit !== head) {
    const baseSha = typeof base === 'string' && /^[0-9a-f]{40}$/.test(base) ? base : '';
    if (!baseSha || !isAncestor(cwd, commit, baseSha)) {
      return { ok: false, reason: `dependency graph is stale: ${commit} is not an ancestor of the base` };
    }
  }
  const hashes = blobHashes(cwd, sources);
  for (const path of sources) {
    const node = graph.files[path];
    if (!node || typeof node.hash !== 'string') return { ok: false, reason: `dependency graph is missing ${path}` };
    const blob = hashes.get(path) ?? '';
    if (!blob) return { ok: false, reason: `dependency graph is missing ${path}` };
    if (node.hash !== blob) return { ok: false, reason: `dependency graph is stale: ${path} hash does not match HEAD` };
    if (node.dynamic === true) return { ok: false, reason: `dynamic import in ${path}` };
    if (Array.isArray(node.unresolved) && node.unresolved.length > 0) {
      return { ok: false, reason: `unresolved import in ${path}` };
    }
  }
  return { ok: true, reason: commit === head ? 'graph built from HEAD' : 'graph built from an ancestor of the base' };
}

function webTests(cwd) {
  return new Set(git(cwd, ['ls-files', '-z', '--', 'src/web-ui', 'desktop']).split('\0').filter((file) => WEB_TEST.test(file)));
}

function colocatedWeb(path, files) {
  if (!WEB_IMPL.test(path) || WEB_TEST.test(path)) return [];
  const stem = path.replace(/\.(?:ts|tsx)$/, '');
  const found = [];
  for (const ext of ['.test.tsx', '.test.ts']) {
    const file = `${stem}${ext}`;
    if (files.has(file)) found.push(file);
  }
  return found;
}

function buildReverseIndex(graph) {
  const reverse = new Map();
  for (const [file, node] of Object.entries(graph.files)) {
    for (const imported of node.imports ?? []) {
      const list = reverse.get(imported);
      if (list) list.push(file);
      else reverse.set(imported, [file]);
    }
  }
  return reverse;
}

function reverseReach(reverse, sources) {
  const distance = new Map();
  const queue = sources.map((file) => ({ file, distance: 0 }));
  const seen = new Set(sources);
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    for (const next of reverse.get(current.file) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      const step = current.distance + 1;
      queue.push({ file: next, distance: step });
      distance.set(next, step);
    }
  }
  return distance;
}

function sourceHasTest(reverse, source, files) {
  if (colocatedWeb(source, files).length > 0) return true;
  const queue = [source];
  const seen = new Set([source]);
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    for (const next of reverse.get(current) ?? []) {
      if (seen.has(next)) continue;
      if (TEST_FILE.test(next) || WEB_TEST.test(next)) return true;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

export function loadSmokeSet(cwd) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolve(cwd, SMOKE_SET_PATH), 'utf8'));
  } catch (error) {
    return { ok: false, reason: `smoke set unreadable: ${error.message}` };
  }
  if (!parsed || parsed.schema !== SMOKE_SCHEMA || !Number.isInteger(parsed.version) || parsed.version < 1) {
    return { ok: false, reason: 'smoke set unparsable' };
  }
  if (!Array.isArray(parsed.tests) || parsed.tests.some((item) => typeof item !== 'string' || !TEST_FILE.test(item))) {
    return { ok: false, reason: 'smoke set unparsable' };
  }
  return { ok: true, version: parsed.version, tests: parsed.tests };
}

// Fixed set for a changed source the fresh graph cannot see a test for.
// Tier-1 suites are unioned in, so a smoke file cannot drop them.
export function selectSmoke({ cwd }) {
  const loaded = loadSmokeSet(cwd);
  if (!loaded.ok) return loaded;
  const dist = distBoundFiles(cwd);
  const existing = new Set(git(cwd, ['ls-files', '-z', '--', 'test']).split('\0').filter(Boolean));
  const ordered = [];
  for (const file of [...TIER1_TESTS, ...loaded.tests]) {
    if (ordered.includes(file) || !existing.has(file) || SLOW.has(file)) continue;
    if (dist ? dist.has(file) : needsDist(cwd, file)) continue;
    ordered.push(file);
  }
  for (const file of TIER1_TESTS) {
    if (existing.has(file) && !ordered.includes(file)) return { ok: false, reason: `smoke set dropped ${file}` };
  }
  return { ok: true, version: loaded.version, tests: ordered, web: [], node: [], shards: [], capped: 0, deferred: [] };
}

// `cap` defaults to the fast-gate budget. Preflight passes a larger cap; the
// fast gate keeps MAX_RELATED_TESTS. Changed tests and named Tier-1 tests are
// pinned and are never cut below that count. When `graph` covers every changed
// source, tests are the transitive reverse-import closure, nearest first.
// Otherwise git grep finds direct importers, the same set preflight uses.
export function selectRelated({ cwd, paths, cap = MAX_RELATED_TESTS, graph = null }) {
  const testFiles = new Set(git(cwd, ['ls-files', '-z', '--', 'test']).split('\0').filter((f) => TEST_FILE.test(f)));
  const webFiles = webTests(cwd);
  const existing = new Set(git(cwd, ['ls-files', '-z', '--', '.github/tests', 'test', 'tests', 'scripts']).split('\0'));
  const extraTracked = trackedPathSet(cwd, paths.filter((p) => !existing.has(p)));
  const alive = paths.filter((p) => existing.has(p) || extraTracked.has(p));
  const dist = distBoundFiles(cwd);
  const ranked = [];
  const web = [];
  const deferred = [];
  const added = new Set();
  const add = (file, derived = false, into = ranked) => {
    if (added.has(file)) return false;
    const known = into === web ? webFiles.has(file) : testFiles.has(file);
    if (!known) return false;
    const fileNeedsDist = into === web ? needsDist(cwd, file) : (dist ? dist.has(file) : needsDist(cwd, file));
    if (fileNeedsDist || (derived && SLOW.has(file) && !TIER1_TESTS.includes(file))) {
      added.add(file);
      deferred.push(file);
      return false;
    }
    added.add(file);
    into.push(file);
    return true;
  };
  for (const p of alive) if (TEST_FILE.test(p)) add(p); // changed tests first
  for (const p of alive) if (WEB_TEST.test(p)) add(p, false, web);
  const domain = domainTests(paths, existing, paths.some((p) => p.startsWith('.github/') || p.includes('scripts/')) ? githubScriptDependents(cwd, existing) : null, cwd);
  const node = [];
  for (const file of domain.node) {
    if (DIST_BOUND_NODE.has(file)) deferred.push(file);
    else node.push(file);
  }
  for (const t of domain.tests) add(t); // named Tier-1 tests are never capped away
  // A diff touching a recorded closure member — the snapshot itself, or a
  // prefix where a new file becomes a root — can grow the authority import
  // closure without touching a Tier-1 path, and no test file imports it, so
  // the invariant runs by name on exactly those diffs.
  const closure = tier1ClosureMembers(cwd);
  if (paths.some((p) => p === TIER1_CLOSURE_SNAPSHOT || closure.has(p) || CLOSURE_ROOT_PATH.some((re) => re.test(p)))) {
    add(TIER1_CLOSURE_TEST);
  }
  const sources = alive.filter((p) => isSource(p));
  for (const p of sources) for (const file of colocatedWeb(p, webFiles)) add(file, false, web);
  const pinned = ranked.length + web.length;
  const covered = graph?.schema === GRAPH_SCHEMA && graph.files && sources.every((p) => graph.files[p]);
  const orphans = [];
  if (covered && sources.length > 0) {
    const reverse = buildReverseIndex(graph);
    const distance = reverseReach(reverse, sources);
    const derived = [];
    const derivedByFile = new Map();
    const seen = new Set(added);
    for (const p of sources) {
      const stem = p.replace(/\.(?:ts|tsx|mjs|js)$/, '').split('/').pop();
      for (const file of testFiles) {
        if (!file.endsWith(`/${stem}.test.ts`) || seen.has(file)) continue;
        const item = { file, web: false, distance: 1_000_000 };
        derived.push(item);
        derivedByFile.set(file, item);
        seen.add(file);
      }
    }
    for (const [file, step] of distance) {
      const asWeb = WEB_TEST.test(file);
      if (!asWeb && !testFiles.has(file)) continue;
      const prior = derivedByFile.get(file);
      if (prior) {
        if (step < prior.distance) prior.distance = step;
        continue;
      }
      if (seen.has(file)) continue;
      const item = { file, web: asWeb, distance: step };
      derived.push(item);
      derivedByFile.set(file, item);
      seen.add(file);
    }
    derived.sort((a, b) => a.distance - b.distance || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    const limit = Math.max(cap, pinned);
    let used = pinned;
    let capped = 0;
    for (const item of derived) {
      if (used >= limit) { capped += 1; continue; }
      if (add(item.file, true, item.web ? web : ranked)) used += 1;
    }
    for (const source of sources) if (!sourceHasTest(reverse, source, webFiles)) orphans.push(source);
    return { tests: ranked, web, capped, deferred, node, orphans };
  }
  for (const p of sources) {
    const stem = p.replace(/\.(?:ts|tsx|mjs|js)$/, '').split('/').pop();
    for (const f of testFiles) if (f.endsWith(`/${stem}.test.ts`)) add(f, true); // name-matched
  }
  const importers = new Set();
  for (const p of sources) for (const f of importersOf(cwd, p, testFiles)) importers.add(f);
  for (const f of [...importers].sort()) add(f, true);
  // Pins sit at the front of `ranked`. Web pins stay outside this budget so
  // a git-grep selection keeps the same unit cap it had before web tests.
  const limit = Math.max(cap, pinned - web.length);
  return {
    tests: ranked.slice(0, limit),
    web,
    capped: Math.max(0, ranked.length - limit),
    deferred,
    node,
    orphans,
  };
}

// A docs diff has no import edges, so related selection finds nothing — but
// suites that read pages as text can still fail. The whole-tree link guard
// always runs; every other suite whose source names a changed path (full
// repo-relative path first, then bare basename for join()-style readers) is
// added through the same dist/slow filters and cap as related selection.
export const DOCS_TREE_TESTS = Object.freeze(['test/docs-repo-links.test.ts']);

function docReaderTests(cwd, needles) {
  if (needles.length === 0) return [];
  let out = '';
  try {
    out = git(cwd, ['grep', '-l', '-F', ...needles.flatMap((n) => ['-e', n]), 'HEAD', '--', 'test']);
  } catch (error) {
    if (error.status !== 1) throw error; // 1 = no match
  }
  return out.split('\n').filter(Boolean).map((f) => f.replace(/^HEAD:/, '')).filter((f) => TEST_FILE.test(f)).sort();
}

export function selectDocs({ cwd, paths }) {
  const testFiles = new Set(git(cwd, ['ls-files', '-z', '--', 'test']).split('\0').filter((f) => TEST_FILE.test(f)));
  const dist = distBoundFiles(cwd);
  const ranked = [];
  const deferred = [];
  const added = new Set();
  const add = (f, derived = false) => {
    if (!testFiles.has(f) || added.has(f)) return;
    added.add(f);
    if ((dist ? dist.has(f) : needsDist(cwd, f)) || (derived && SLOW.has(f))) { deferred.push(f); return; }
    ranked.push(f);
  };
  for (const t of DOCS_TREE_TESTS) add(t);
  const pinned = ranked.length;
  const full = [...new Set(paths)].sort();
  const base = [...new Set(full.map((p) => p.split('/').pop()).filter((b) => b && !full.includes(b)))].sort();
  for (const f of docReaderTests(cwd, full)) add(f, true);
  for (const f of docReaderTests(cwd, base)) add(f, true);
  const limit = Math.max(MAX_RELATED_TESTS, pinned);
  return { tests: ranked.slice(0, limit), capped: Math.max(0, ranked.length - limit), deferred, node: [] };
}

// Bounded broader set: every Tier-1 test plus an even, deterministic spread of
// the repository's test files, split round-robin so shards have equal counts.
export function selectFallback({ cwd, requiredTests = [] }) {
  const dist = distBoundFiles(cwd);
  const all = git(cwd, ['ls-files', '-z', '--', 'test']).split('\0')
    .filter((f) => TEST_FILE.test(f) && !SLOW.has(f) && (dist ? !dist.has(f) : !needsDist(cwd, f))).sort();
  const budget = FALLBACK_SHARDS * FALLBACK_TESTS_PER_SHARD;
  const step = Math.max(1, Math.ceil(all.length / budget));
  const picked = new Set([...TIER1_TESTS, ...requiredTests].filter((t) => all.includes(t)));
  for (let i = 0; i < all.length && picked.size < budget; i += step) picked.add(all[i]);
  const list = [...picked].sort();
  const shards = Array.from({ length: FALLBACK_SHARDS }, () => []);
  list.forEach((f, i) => shards[i % FALLBACK_SHARDS].push(f));
  return { tests: list, shards, node: [] };
}

export { changedPaths };

// A master push runs the same diff selection a pull request would, then unions
// the bounded fallback sample. That sample is the set most red pull requests
// actually run, so a failure on master shows up on the push instead of only
// on the next pull request.
export function masterUnion(sel, cwd) {
  const broad = selectFallback({
    cwd,
    requiredTests: [...(sel.tests ?? []), ...(sel.node ?? [])],
  });
  return {
    mode: 'fallback',
    reason: `master push unions the diff selection with the bounded fallback sample (${sel.reason ?? sel.mode ?? 'no diff selection'})`,
    tests: broad.tests,
    shards: broad.shards,
    node: sel.node ?? [],
    web: sel.web ?? [],
    capped: sel.capped ?? 0,
    deferred: sel.deferred ?? [],
  };
}

function pinnedWeb(paths, files) {
  const web = [];
  for (const path of paths) {
    if (WEB_TEST.test(path) && files.has(path) && !web.includes(path)) web.push(path);
    for (const file of colocatedWeb(path, files)) if (!web.includes(file)) web.push(file);
  }
  return web;
}

// Stride sample plus the pins a precise selection would have kept, and any
// colocated web test. Used whenever the precise set would be a guess.
function broaden({ cwd, paths, reason, extraRequired = [] }) {
  const existing = new Set(git(cwd, ['ls-files', '-z', '--', '.github/tests', 'test', 'tests', 'scripts']).split('\0').filter(Boolean));
  const domain = domainTests(paths, existing, paths.some((p) => p.startsWith('.github/') || p.includes('scripts/')) ? githubScriptDependents(cwd, existing) : null, cwd);
  const changed = paths.filter((path) => TEST_FILE.test(path) && existing.has(path));
  const picked = selectFallback({ cwd, requiredTests: [...extraRequired, ...changed, ...domain.tests] });
  const node = [];
  const deferred = [];
  for (const file of domain.node) {
    if (DIST_BOUND_NODE.has(file)) deferred.push(file);
    else node.push(file);
  }
  return {
    mode: 'fallback',
    reason,
    ...picked,
    node,
    web: pinnedWeb(paths, webTests(cwd)),
    capped: 0,
    deferred,
  };
}

function withSmoke(sel, smoke) {
  const tests = [...smoke.tests];
  for (const file of sel.tests) if (!tests.includes(file)) tests.push(file);
  return tests;
}

/** node --check of every tracked scripts/*.js and *.mjs. Keep in step with verify-changed. */
export const SCRIPT_PARSE_TEST = 'test/scripts-parse-check.test.mjs';

// The suite does not import the scripts it checks, so a syntax error fails
// this node:test with a path and line instead of aborting a sibling that
// imported the broken file. Present on every plan once the file is tracked.
export function pinScriptParseCheck(selection, cwd) {
  let tracked = '';
  try { tracked = git(cwd, ['ls-files', '--', SCRIPT_PARSE_TEST]).trim(); }
  catch { return selection; }
  if (tracked !== SCRIPT_PARSE_TEST) return selection;
  const node = Array.isArray(selection.node) ? selection.node : [];
  if (node.includes(SCRIPT_PARSE_TEST)) return selection;
  return { ...selection, node: [SCRIPT_PARSE_TEST, ...node] };
}

function planUnpinned({ cwd, paths, graph = null, base = null }) {
  const verdict = classifyPaths(paths);
  if (verdict.mode === 'docs') {
    if (paths.length === 0) return { ...verdict, tests: [], node: [], web: [], shards: [], capped: 0, deferred: [] };
    const sel = selectDocs({ cwd, paths });
    if (sel.tests.length === 0) {
      return { mode: 'fallback', reason: 'docs diff maps to no test', ...selectFallback({ cwd }), web: [], capped: 0 };
    }
    return { mode: 'related', reason: `${verdict.reason}: ${sel.tests.length} doc-reading test(s)`, ...sel, web: [], shards: [] };
  }
  if (verdict.mode === 'fallback') {
    const extra = paths.includes('package.json') ? [PACKAGE_FILES_TEST] : [];
    return broaden({ cwd, paths, reason: verdict.reason, extraRequired: extra });
  }
  const tracked = trackedPathSet(cwd, paths);
  const alive = paths.filter((path) => tracked.has(path));
  const sources = alive.filter((path) => isSource(path));
  if (sources.length === 0) {
    const sel = selectRelated({ cwd, paths });
    if (sel.tests.length === 0 && sel.node.length === 0 && sel.web.length === 0) {
      return broaden({ cwd, paths, reason: 'no test maps to the changed paths' });
    }
    return { ...verdict, ...sel, shards: [] };
  }
  const trust = assessGraph({ cwd, graph, base, sources });
  if (!trust.ok) return broaden({ cwd, paths, reason: trust.reason });
  const sel = selectRelated({ cwd, paths, graph });
  const nothing = sel.tests.length === 0 && sel.node.length === 0 && sel.web.length === 0;
  if (sel.orphans.length > 0) {
    const smoke = selectSmoke({ cwd });
    if (!smoke.ok) return broaden({ cwd, paths, reason: smoke.reason });
    if (nothing) {
      return {
        mode: 'smoke',
        reason: `changed source has no importers or colocated tests (smoke v${smoke.version})`,
        tests: smoke.tests,
        web: [],
        node: [],
        shards: [],
        capped: 0,
        deferred: sel.deferred,
      };
    }
    return {
      ...verdict,
      ...sel,
      tests: withSmoke(sel, smoke),
      reason: `${verdict.reason}; smoke v${smoke.version} for sources with no importers`,
      shards: [],
    };
  }
  if (nothing) return broaden({ cwd, paths, reason: 'no test maps to the changed paths' });
  return { ...verdict, ...sel, shards: [] };
}

// CODEOWNERS coverage: a new, removed or renamed file under test/ or src/ can
// drift .github/CODEOWNERS. The dedicated authority-drift job runs the
// CODEOWNERS test on every fast event but is advisory and not a Merge Gate
// need, so #14264 added a protected test without its entry and merged. Append
// the CODEOWNERS test to every selection mode here, including smoke, so the
// required Fast gate fails that PR. The mode itself is left unchanged.
function withCodeownersCoverage(result, cwd, paths) {
  const test = TIER1_TESTS[0];
  if (!Array.isArray(paths) || !paths.some((p) => /^(?:test|src)\//.test(p) || p === '.github/CODEOWNERS')) return result;
  if (!Array.isArray(result?.tests) || result.tests.includes(test)) return result;
  try { if (git(cwd, ['ls-files', '--', test]).trim() === '') return result; } catch { return result; }
  return { ...result, tests: [...result.tests, test] };
}

// Web sibling suites (MAS-31): a component change can alter rendered text that
// a sibling suite in the same directory asserts on, and the related cap (25)
// can drop that suite. #14303 changed ObserveFacts.tsx and 58 derived web
// suites were capped away, including ObservePane.test.tsx, which then failed
// on master. Pin every web test in the same directory as a changed src/web-ui
// file, outside the cap, in every selection mode. The largest web directories
// measured about 30 s locally.
export function withWebSiblings(result, cwd, paths) {
  if (!Array.isArray(paths) || !result || typeof result !== 'object') return result;
  const changed = paths.filter((p) => /^src\/web-ui\/.+\.(?:ts|tsx)$/.test(p));
  if (changed.length === 0) return result;
  const dirs = new Set(changed.map((p) => p.slice(0, p.lastIndexOf('/'))));
  let files;
  try { files = webTests(cwd); } catch { return result; }
  const web = Array.isArray(result.web) ? [...result.web] : [];
  for (const file of [...files].sort()) {
    if (dirs.has(file.slice(0, file.lastIndexOf('/'))) && !web.includes(file)) web.push(file);
  }
  return { ...result, web };
}

export function plan(args) {
  return withWebSiblings(withCodeownersCoverage(pinScriptParseCheck(planUnpinned(args), args.cwd), args.cwd, args.paths), args.cwd, args.paths);
}

// Real-io lane membership (MAS-31): lint:realio-lane only ran in the full
// suite, so new tests that spawn real processes (#14292, #14323) merged and
// broke master lint. Run the same check here. The select step starts on a
// sparse checkout, so stage only the five checker/config modules from `head`
// into a temp dir and let the checker read test/ and src/ straight from Git
// blobs via --git-ref (avoids archiving and extracting 17k+ files to disk).
const REALIO_CHECKER_FILES = Object.freeze([
  'scripts/check-realio-lane-membership.mjs',
  'scripts/realio-lane-inventory.mjs',
  'scripts/realio-lane-known-fast-spawns.mjs',
  'test/config/realio-lane-membership.mjs',
  'test/config/serial-cpu-lane-membership.mjs',
]);

function stageGitFiles(cwd, head, files, destDir) {
  const specs = files.map((file) => `${head}:${file}`);
  const out = execFileSync('git', ['cat-file', '--batch'], {
    cwd,
    input: `${specs.join('\n')}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  let offset = 0;
  for (let i = 0; i < files.length; i += 1) {
    const headerEnd = out.indexOf(0x0a, offset);
    if (headerEnd === -1) throw new Error(`missing git object header for ${files[i]}`);
    const header = out.subarray(offset, headerEnd).toString('utf8');
    const match = /^[0-9a-f]{40} blob (\d+)$/.exec(header);
    if (!match) throw new Error(`missing checker file ${files[i]} at ${head}: ${header}`);
    const size = Number(match[1]);
    const start = headerEnd + 1;
    const dest = join(destDir, files[i]);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, out.subarray(start, start + size));
    offset = start + size + 1;
  }
}

export function checkRealIoLane({ cwd, head = 'HEAD' }) {
  const dir = mkdtempSync(join(tmpdir(), 'fast-gate-realio-'));
  try {
    stageGitFiles(cwd, head, REALIO_CHECKER_FILES, dir);
    const run = spawnSync(
      process.execPath,
      [join(dir, 'scripts', 'check-realio-lane-membership.mjs'), '--git-ref', head, '--repo', cwd],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    return { ok: run.status === 0, output: ((run.stdout ?? '') + (run.stderr ?? '')).trimEnd() };
  } catch (error) {
    return { ok: false, output: 'real-io lane check could not run: ' + error.message };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cwd = process.cwd();
  let result;
  try {
    const paths = changedPaths({ base: process.env.ASHLR_CI_BASE_SHA, head: process.env.ASHLR_CI_HEAD_SHA, cwd });
    let graph = null;
    if (process.env.CI_DEP_GRAPH) {
      try { graph = JSON.parse(readFileSync(process.env.CI_DEP_GRAPH, 'utf8')); }
      catch { graph = { schema: 'unparsable', files: {} }; }
    }
    result = { paths, ...plan({ cwd, paths, graph, base: process.env.ASHLR_CI_BASE_SHA ?? null }) };
  } catch (error) {
    // Selection errors fall back to the bounded broader set, never to no tests.
    console.error(`fast-gate selection failed (${error.message}); using fallback`);
    result = { paths: [], mode: 'fallback', reason: `selection error: ${error.message}`, ...selectFallback({ cwd }), web: [], capped: 0 };
  }
  if (process.env.ASHLR_CI_FAST_SCOPE === 'master-union') {
    result = { paths: result.paths ?? [], ...masterUnion(result, cwd) };
  }
  const lane = checkRealIoLane({ cwd, head: /^[0-9a-f]{40}$/.test(process.env.ASHLR_CI_HEAD_SHA ?? '') ? process.env.ASHLR_CI_HEAD_SHA : 'HEAD' });
  if (!lane.ok) {
    console.error('lint:realio-lane failed in the Fast gate:\n' + lane.output);
    process.exitCode = 1;
  } else {
    console.log('lint:realio-lane ok');
  }
  const out = process.env.RUNNER_TEMP ?? '.';
  writeFileSync(resolve(out, 'fast-gate-plan.json'), JSON.stringify(result, null, 2));
  const webCount = result.web?.length ?? 0;
  const count = result.tests.length + result.node.length + webCount;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${result.mode}\ncount=${count}\n`);
  const note = `Fast gate selection: ${result.mode} (${result.reason}), ${result.tests.length} vitest + ${webCount} web + ${result.node.length} node test files` +
    (result.capped ? `, ${result.capped} more omitted by the cap` : '') +
    (result.deferred?.length ? `, ${result.deferred.length} slow or dist-bound files left to the master full suites` : '');
  console.log(note);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${note}\n`);
}
