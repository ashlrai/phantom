#!/usr/bin/env node
/**
 * scripts/gate.mjs — the fast local release gate.
 *
 *   npm run gate                 static checks + tests RELATED to your change + smoke set
 *   npm run gate -- --base REF   diff against REF instead of the merge-base with origin/master
 *   npm run gate:full            static checks + the complete backend and web suites
 *   npm run gate -- --json       machine-readable result on stdout
 *
 * This provides fast feedback alongside hosted CI, not full release-admission
 * evidence. See docs/RELEASING-LOCALLY.md for the complete release checks.
 *
 * Phase A (parallel): root build (tsc, then the static-asset copy from `npm run build` — see
 * GATE_BUILD_ASSET_SCRIPTS), the native-compiler typecheck (`npm run typecheck:fast`, tsgo on
 * all three projects — cold tsc in a fresh worker tree can take tens of minutes, so tsgo reports the
 * same diagnostics in seconds), eslint (cached), the real-io lane guard, the
 * Verse route sync-I/O guard (scripts/check-verse-sync-io.mjs), the quarantine-ledger verifier
 * (scripts/check-quarantine-ledger.mjs: every added test skip needs a live ledger row),
 * the docs check. All tsconfig projects are typechecked inside typecheck-fast — the same
 * check `npm run typecheck` and hosted fast-gate run — so there is no separate web step.
 * `--check` typechecks the same projects with the native compiler directly. Then the
 * web build + first-paint budget. Phase B runs the
 * focused backend and web suites in parallel; a full gate runs them serially
 * so load-sensitive UI timing assertions measure the UI rather than backend work.
 *
 * Which tests run. The default mode selects tests through vitest's own import graph — the
 * same mechanism as `vitest --changed <ref>` — but hands vitest the changed-file list
 * itself (`vitest related <files>`). The difference is package.json: vitest treats ANY
 * package.json edit as "rerun everything", and every release bumps the version, which would
 * turn every release gate into the complete backend and web run. So the gate decides instead:
 *   - package-lock.json changed, or a dependency-shaped key of package.json changed
 *     (dependencies, overrides, engines, exports, ...)  → that suite runs in full;
 *   - a vitest/vite config or a vitest setup file changed → that suite runs in full (what
 *     vitest itself would do);
 *   - otherwise → tests whose import graph reaches a changed file, plus the smoke set
 *     (scripts/gate-smoke.json), which always runs.
 * Tests that read a changed file as text have no import edge, so the gate finds
 * them by grep instead: discoverTextReads adds every test file naming the
 * changed path (full repo-relative path, then a basename that adds few enough
 * readers to be a reliable signal), corpusGuardTests adds the suites that walk
 * a whole tree, and scripts/gate-text-reads.json keeps curated entries for
 * readers neither finds. package.json and package-lock.json stay on the
 * dependency-key path above. `gate:full` covers what even this cannot see.
 *
 * Known failures (scripts/gate-known-failures.json) supply diagnostic reasons only.
 * Every failing file, unhandled error, missing JSON report, or non-zero Vitest exit
 * fails the gate; a listed file never receives a passing exemption.
 *
 * Writes only to .ashlr-gate/ (logs, eslint cache, tsbuildinfo, the scratch web build,
 * vitest JSON reports), dist/ (the root build, as `npm run build` does) and OS temp (the
 * isolated HOME each test run gets, removed afterwards).
 *
 * Exit: 0 PASS, 1 FAIL, 2 usage error.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const GATE_DIR = '.ashlr-gate';
export const DEFAULT_BASE_REF = 'origin/master';

const USAGE = `usage: node scripts/gate.mjs [--full | --check] [--base <ref>] [--json] [--fail-fast]
  --full        run the complete backend and web suites (npm run gate:full)
  --check       fast development feedback; no build or first-paint check
  --base <ref>  select tests changed since the merge-base with <ref> (default ${DEFAULT_BASE_REF})
  --json        print one JSON result object on stdout instead of the table
  --fail-fast   stop after the first phase that fails (default: only a failed build stops the tests)`;

export function parseArgs(argv) {
  const out = { full: false, check: false, base: null, json: false, failFast: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--full') out.full = true;
    else if (arg === '--check') out.check = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--fail-fast') out.failFast = true;
    else if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--base') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--base needs a ref');
      out.base = value;
      i += 1;
    } else if (arg.startsWith('--base=')) {
      out.base = arg.slice('--base='.length);
      if (!out.base) throw new Error('--base needs a ref');
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (out.full && out.check) throw new Error('--full and --check cannot be combined');
  if (out.check && out.failFast) throw new Error('--check runs all checks concurrently; --fail-fast has no effect');
  if (out.full && out.base) throw new Error('--full runs every test; --base has no effect with it');
  return out;
}

// ---------------------------------------------------------------------------
// Test selection (pure)
// ---------------------------------------------------------------------------

/** package.json keys whose change can alter what any module resolves to. */
export const DEPENDENCY_KEYS = Object.freeze([
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'overrides', 'bundleDependencies', 'bundledDependencies', 'engines', 'type', 'exports', 'imports',
]);

/** Dependency-shaped keys that differ between two package.json texts. Unparseable → all. */
export function packageDependencyChanges(baseText, currentText) {
  let before;
  let after;
  try {
    before = baseText == null ? {} : JSON.parse(baseText);
    after = JSON.parse(currentText);
  } catch {
    return [...DEPENDENCY_KEYS];
  }
  return DEPENDENCY_KEYS.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

/**
 * Did package-lock.json change anything but the root package's own version? A release bump
 * rewrites `version` and `packages[""].version`; that cannot change what a test resolves.
 */
export function lockfileDependencyChanged(baseText, currentText) {
  const strip = (text) => {
    const lock = JSON.parse(text);
    delete lock.version;
    if (lock.packages?.['']) delete lock.packages[''].version;
    return JSON.stringify(lock);
  };
  try {
    return baseText == null || strip(baseText) !== strip(currentText);
  } catch {
    return true;
  }
}

/**
 * Extensions no vitest module graph can contain. Deny-list on purpose: an unknown extension is
 * kept and costs a graph walk; wrongly dropping an importable one would skip its tests.
 */
const NON_MODULE_EXTENSIONS = new Set([
  '.md', '.mdx', '.txt', '.rs', '.swift', '.toml', '.yml', '.yaml', '.lock', '.sh', '.py', '.plist', '.b64',
]);

function isModuleCandidate(file) {
  const name = basename(file);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false; // no extension, or a dotfile such as .gitignore
  return !NON_MODULE_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/** vitest's default forceRerunTriggers glob `**\/{vitest,vite}.config.*`. */
function isVitestConfig(file) {
  return /^(?:vitest|vite)\.config\./.test(basename(file));
}

/** Files that make vitest rerun a whole suite (its forceRerunTriggers incl. setupFiles). */
export const SUITE_TRIGGERS = Object.freeze({
  backend: ['vitest.config.ts', 'vitest.config.mock-compat.ts', 'test/setup/home.ts', 'test/setup/home-isolation-guard.ts'],
  web: ['src/web-ui/test/setup.ts'],
});

/**
 * Pure: what each suite runs.
 * @param {{ full: boolean, changed: string[], dependencyKeys: string[], lockfileChanged?: boolean,
 *   smoke: {backend: string[], web: string[]}, textReads?: Record<string, string[]>,
 *   guards?: string[] }} input
 *   `changed` are repo-relative POSIX paths; `dependencyKeys` / `lockfileChanged` come from
 *   packageDependencyChanges / lockfileDependencyChanged. `guards` are corpus-guard test
 *   files (see corpusGuardTests) that run in every mode, like the smoke set.
 * @returns {{ backend: SuitePlan, web: SuitePlan }} where SuitePlan is
 *   `{ mode: 'full' | 'related' | 'smoke', reason: string, files: string[] }`. `smoke` means
 *   nothing importable changed, so only the smoke files run, without walking the import graph
 *   of every test (the fixed cost of `vitest related`, ~40 s).
 */
export function planTests({ full, changed, dependencyKeys, lockfileChanged = false, smoke, textReads = {}, guards = [] }) {
  const plan = {};
  for (const suite of ['backend', 'web']) {
    let reason = null;
    if (full) reason = 'gate:full';
    else if (lockfileChanged) reason = 'package-lock.json dependencies changed';
    else if (dependencyKeys.length > 0) reason = `package.json ${dependencyKeys.join(', ')} changed`;
    else {
      const trigger = changed.find((file) => isVitestConfig(file) || SUITE_TRIGGERS[suite].includes(file));
      if (trigger) reason = `${trigger} changed`;
    }
    if (reason) {
      plan[suite] = { mode: 'full', reason, files: [] };
      continue;
    }
    // package.json and the lockfile are dropped here: their dependency content was already
    // compared above, and anything else in them (version, scripts, files) cannot change what
    // a test imports — but vitest would rerun everything for any package.json edit.
    const inSuite = (file) => suite === 'backend' ? file.startsWith('test/') : file.startsWith('src/web-ui/');
    const mapped = changed.flatMap((file) => textReads[file] ?? []).filter(inSuite);
    const guardFiles = guards.filter(inSuite);
    const related = [...changed
      .filter((file) => !['package.json', 'package-lock.json'].includes(basename(file)))
      .filter(isModuleCandidate), ...mapped];
    const extra = guardFiles.length ? ` + ${guardFiles.length} guard` : '';
    if (related.length === 0) {
      const files = [...new Set([...smoke[suite], ...guardFiles])].sort();
      plan[suite] = { mode: 'smoke', reason: `no importable change; ${smoke[suite].length} smoke${extra}`, files };
      continue;
    }
    const files = [...new Set([...related, ...smoke[suite], ...guardFiles])].sort();
    plan[suite] = { mode: 'related', reason: `${related.length} changed file(s) + ${smoke[suite].length} smoke${extra}`, files };
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Result evaluation (pure)
// ---------------------------------------------------------------------------

function toRepoPath(file) {
  const rel = isAbsolute(file) ? relative(repoRoot, file) : file;
  return rel.split(sep).join('/');
}

/**
 * Pure: turn a vitest run into a gate status.
 * @param {{ exitCode: number | null, report: any, log: string, known: Set<string> }} input
 * @returns {{ status: 'pass' | 'fail', failedFiles: string[], knownFiles: string[],
 *   tests: { passed: number, failed: number, total: number, files: number } | null, note: string | null }}
 */
export function evaluateVitest({ exitCode, report, log, known }) {
  const unhandled = /Unhandled (?:Errors?|Rejection)/.test(log);
  if (!report || !Array.isArray(report.testResults)) {
    return {
      status: 'fail',
      failedFiles: [], knownFiles: [], tests: null,
      note: 'no vitest JSON report was written',
    };
  }
  const failed = report.testResults
    .filter((result) => result.status === 'failed')
    .map((result) => toRepoPath(result.name))
    .sort();
  const knownFiles = failed.filter((file) => known.has(file));
  const failedFiles = failed;
  const tests = {
    passed: report.numPassedTests ?? 0,
    failed: report.numFailedTests ?? 0,
    total: report.numTotalTests ?? 0,
    // numTotalTestSuites counts describe blocks, not files.
    files: report.testResults.length,
  };
  let note = null;
  let status = 'pass';
  if (failedFiles.length > 0) status = 'fail';
  else if (unhandled) {
    status = 'fail';
    note = 'vitest reported unhandled errors';
  } else if (exitCode !== 0 && failed.length === 0) {
    status = 'fail';
    note = `vitest exited ${exitCode} without a failing test file`;
  }
  return { status, failedFiles, knownFiles, tests, note };
}

export function formatDuration(ms) {
  const seconds = ms / 1000;
  if (seconds < 59.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, '0')}s`;
}

export function renderTable(steps) {
  const rows = steps.map((step) => [
    step.name,
    step.status.toUpperCase(),
    step.durationMs == null ? '-' : formatDuration(step.durationMs),
    step.detail ?? '',
  ]);
  const header = ['step', 'status', 'duration', 'detail'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells) => cells.map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd();
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

// ---------------------------------------------------------------------------
// Side effects
// ---------------------------------------------------------------------------

function git(args) {
  const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${(res.stderr || '').trim() || `exit ${res.status}`}`);
  return res.stdout;
}

function lines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

function resolveChanges(baseRef) {
  let mergeBase;
  try {
    mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
  } catch {
    throw new Error(`cannot find a merge-base with ${baseRef}. Fetch it (git fetch origin master) or pass --base <ref>.`);
  }
  // `git diff <commit>` compares against the working tree: committed + staged + unstaged.
  const changed = new Set([
    ...lines(git(['diff', '--name-only', mergeBase])),
    ...lines(git(['ls-files', '--others', '--exclude-standard'])),
  ]);
  const texts = (file) => {
    let baseText = null;
    try { baseText = git(['show', `${mergeBase}:${file}`]); } catch { /* new file */ }
    let currentText = null;
    try { currentText = readFileSync(join(repoRoot, file), 'utf8'); } catch { /* deleted */ }
    return [baseText, currentText];
  };
  const dependencyKeys = changed.has('package.json') ? packageDependencyChanges(...texts('package.json')) : [];
  const lockfileChanged = changed.has('package-lock.json') && lockfileDependencyChanged(...texts('package-lock.json'));
  return { mergeBase, changed: [...changed].sort(), dependencyKeys, lockfileChanged };
}

function loadJson(rel) {
  return JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));
}

export function loadSmoke(data = loadJson('scripts/gate-smoke.json')) {
  return { backend: data.backend.map((entry) => entry.file), web: data.web.map((entry) => entry.file) };
}

export function loadTextReads(data = loadJson('scripts/gate-text-reads.json')) {
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Invalid text-read map');
  for (const [source, tests] of Object.entries(data)) {
    if (!source || !Array.isArray(tests) || !tests.length || tests.some((file) =>
      typeof file !== 'string' || !/^(?:test\/.*\.test\.ts|src\/web-ui\/.*\.test\.[jt]sx?)$/.test(file) || !existsSync(join(repoRoot, file)))) {
      throw new Error(`Invalid text-read mapping: ${source}`);
    }
  }
  return data;
}

export function loadKnownFailures(data = loadJson('scripts/gate-known-failures.json')) {
  return new Map(data.files.map((entry) => [entry.file, entry.reason]));
}

// ---------------------------------------------------------------------------
// Text-reader discovery
// ---------------------------------------------------------------------------

/** Directories git grep searches for test files that name a changed path as text. */
const TEXT_READER_DIRS = Object.freeze(['test', 'src/web-ui']);

/** The same shape loadTextReads validates: backend test/*.test.ts, web *.test.[jt]sx. */
const TEXT_READER_FILE = /^(?:test\/.*\.test\.ts|src\/web-ui\/.*\.test\.[jt]sx?)$/;

/**
 * A basename only counts as a reader signal when it adds at most this many tests beyond the
 * full-path hits; generic names (index.ts, types.ts, jobs.json) would otherwise pull in
 * hundreds of unrelated suites.
 */
export const MAX_BASENAME_EXTRA_READERS = 25;

export function isTextReaderTest(file) {
  return TEXT_READER_FILE.test(file);
}

/**
 * Corpus guards: tests that validate a whole tree rather than a named file, so no
 * per-file grep can find them. Each matcher maps a changed repo path to the test
 * files that walk the tree it belongs to.
 */
export const CORPUS_GUARDS = Object.freeze([
  // docs-repo-links walks docs/**/*.md plus each top-level *.md.
  { test: 'test/docs-repo-links.test.ts', match: (file) => /^(?:docs\/.+\.md|[^/]+\.md)$/.test(file) },
  // docs-fleet-links walks docs/fleet/*.md.
  { test: 'test/docs-fleet-links.test.ts', match: (file) => /^docs\/fleet\/[^/]+\.md$/.test(file) },
  // docs-panes validates docs/PANES.md against every verse pane source.
  { test: 'test/docs-panes.test.ts', match: (file) => file === 'docs/PANES.md' || /^src\/web-ui\/routes\/verse\//.test(file) },
  // schemas/registry.test.ts walks schemas/.
  { test: 'test/schemas/registry.test.ts', match: (file) => /^schemas\//.test(file) },
  // The web suites walk the verse and design trees for structure and styles.
  { test: 'src/web-ui/routes/verse/shell/pane-sections.test.ts', match: (file) => /^src\/web-ui\/routes\/verse\//.test(file) },
  { test: 'src/web-ui/routes/verse/shell/section-modules.test.ts', match: (file) => /^src\/web-ui\/routes\/verse\/sections\//.test(file) },
  { test: 'src/web-ui/routes/verse/mobile/mobile-overflow.test.ts', match: (file) => /^src\/web-ui\/routes\/verse\/mobile\//.test(file) },
  { test: 'src/web-ui/design/font-ranges.test.ts', match: (file) => /^src\/web-ui\/design\//.test(file) },
  { test: 'src/web-ui/design/subset-glyphs.test.ts', match: (file) => /^src\/web-ui\/design\//.test(file) },
]);

/** The corpus-guard test files a change set calls for, deduplicated and sorted. */
export function corpusGuardTests(changed) {
  const guards = new Set();
  for (const file of changed) {
    for (const guard of CORPUS_GUARDS) {
      if (guard.match(file)) guards.add(guard.test);
    }
  }
  return [...guards].sort();
}

/**
 * Test files containing any of `needles`, searched as fixed strings over the
 * working tree (tracked and untracked). git grep exits 1 on no match; every
 * failure degrades to no discovery rather than failing the gate.
 */
function defaultTextReaderGrep(needles) {
  const res = spawnSync('git', ['grep', '-l', '-F', '--untracked', ...needles.flatMap((n) => ['-e', n]), '--', ...TEXT_READER_DIRS], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    if (res.status !== 1 && res.status != null) console.warn(`gate: text-reader discovery unavailable (git grep exit ${res.status})`);
    return [];
  }
  return res.stdout.split('\n').filter(Boolean);
}

/**
 * Tests that read a changed file as text rather than importing it. For each
 * changed path, grep finds test files naming its repo-relative path; the bare
 * basename is added only when it contributes few extra readers, since generic
 * names would pull in unrelated suites. `grep`/`read` are injectable for tests.
 * @returns {Record<string, string[]>} changed path → sorted test files.
 */
export function discoverTextReads(changed, deps = {}) {
  const grep = deps.grep ?? defaultTextReaderGrep;
  const read = deps.read ?? ((file) => readFileSync(join(repoRoot, file), 'utf8'));
  const needles = new Set();
  for (const file of changed) {
    if (!file) continue;
    needles.add(file);
    const base = basename(file);
    if (base !== file) needles.add(base);
  }
  if (needles.size === 0) return {};
  const candidates = [...new Set(grep([...needles]))].filter(isTextReaderTest).sort();
  const hits = new Map();
  for (const candidate of candidates) {
    let text;
    try {
      text = read(candidate);
    } catch {
      continue;
    }
    for (const needle of needles) {
      if (!text.includes(needle)) continue;
      let set = hits.get(needle);
      if (!set) hits.set(needle, (set = new Set()));
      set.add(candidate);
    }
  }
  const discovered = {};
  for (const file of changed) {
    if (!file) continue;
    const readers = new Set(hits.get(file) ?? []);
    const base = basename(file);
    if (base !== file) {
      const extra = [...(hits.get(base) ?? [])].filter((test) => !readers.has(test));
      if (extra.length <= MAX_BASENAME_EXTRA_READERS) {
        for (const test of extra) readers.add(test);
      }
    }
    if (readers.size > 0) discovered[file] = [...readers].sort();
  }
  return discovered;
}

/** Run one command, streaming stdout+stderr into .ashlr-gate/<name>.log. */
function runCommand(name, cmd, args, env = {}, { append = false } = {}) {
  const logPath = join(repoRoot, GATE_DIR, `${name}.log`);
  const log = createWriteStream(logPath, { flags: append ? 'a' : 'w' });
  log.write(`${append ? '\n' : ''}$ ${[cmd, ...args].join(' ')}\n\n`);
  const started = performance.now();
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd: repoRoot, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    let spawnError = null;
    child.on('error', (err) => { spawnError = err; });
    child.on('close', (code, signal) => {
      if (spawnError) log.write(`\n[gate] could not start: ${spawnError.message}\n`);
      if (signal) log.write(`\n[gate] killed by ${signal}\n`);
      log.end(() => resolvePromise({
        exitCode: spawnError ? null : code,
        durationMs: performance.now() - started,
        logPath,
      }));
    });
  });
}

function tail(path, count) {
  try {
    return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-count).join('\n');
  } catch {
    return '';
  }
}

const node = process.execPath;
const bin = {
  tsc: join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
  tsgo: join(repoRoot, 'node_modules', '@typescript', 'native-preview', 'bin', 'tsgo'),
  eslint: join(repoRoot, 'node_modules', 'eslint', 'bin', 'eslint.js'),
  vitest: join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'),
};
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * The `npm run build` steps (package.json `scripts.build`, each `node <script>`) the gate's build
 * runs after tsc. tsc emits only .js/.d.ts, so without the asset copy dist/core/web/public/ is
 * never written and every test that reads a copied asset (test/activation-readiness-package
 * reads dist/core/web/public/app.js) fails in a fresh worktree. Only the fast steps: the copy
 * is a millisecond cpSync. The rest of `npm run build` stays out of Phase A on purpose — the
 * vite build is the first-paint step's job (into a scratch dir), and the esbuild/inventory/
 * identity steps cost seconds for outputs no gate-selected test reads. test/gate.test.ts
 * asserts every entry is still a step of `npm run build`, so this reuses that script, never
 * forks it.
 */
export const GATE_BUILD_ASSET_SCRIPTS = Object.freeze(['scripts/copy-assets.mjs']);

/** The build step's commands, in order: tsc, then each asset script. Pure. */
export function buildCommands({ nodeBin, tscBin, tsBuildInfoFile }) {
  return [
    { cmd: nodeBin, args: [tscBin, '-p', 'tsconfig.json', '--incremental', '--tsBuildInfoFile', tsBuildInfoFile] },
    ...GATE_BUILD_ASSET_SCRIPTS.map((script) => ({ cmd: nodeBin, args: [script] })),
  ];
}

/**
 * Phase A step specs, run in parallel by runStatic. The web-ui and desktop
 * projects are typechecked inside `typecheck-fast` — `npm run typecheck:fast`
 * runs tsgo on every tsconfig project, the same compiler `npm run typecheck`
 * and hosted fast-gate use — so there is no separate project step here.
 */
export function phaseASpecs({ nodeBin, npmCmd, tscBin, eslintBin, gateDir, mergeBase = null }) {
  const gate = (file) => join(gateDir, file);
  const [tsc, ...assets] = buildCommands({ nodeBin, tscBin, tsBuildInfoFile: gate('tsc.tsbuildinfo') });
  return [
    { name: 'build', ...tsc, then: assets },
    { name: 'typecheck-fast', cmd: npmCmd, args: ['run', '--silent', 'typecheck:fast'] },
    { name: 'eslint', cmd: nodeBin, args: [eslintBin, '--cache', '--cache-location', gate('eslintcache'), '.'] },
    { name: 'realio-lane', cmd: npmCmd, args: ['run', '--silent', 'lint:realio-lane'] },
    { name: 'verse-sync-io', cmd: npmCmd, args: ['run', '--silent', 'lint:verse-sync-io'] },
    { name: 'docs', cmd: npmCmd, args: ['run', '--silent', 'check:docs'] },
    // With a merge-base the duplicate-name scan is diff-scoped like the
    // quarantine step: it fails only on collisions this change grew, while
    // --full (no base) keeps the strict scan as the legacy-debt alarm.
    { name: 'test-names', cmd: nodeBin, args: ['scripts/check-test-names.mjs', ...(mergeBase ? ['--base', mergeBase] : [])] },
  ];
}

/** Phase A: independent static checks, run in parallel. */
function staticSteps(mergeBase) {
  const gate = (file) => join(GATE_DIR, file);
  // A tsbuildinfo whose outputs are gone would skip re-emitting them; start clean then.
  if (!existsSync(join(repoRoot, 'dist'))) rmSync(join(repoRoot, gate('tsc.tsbuildinfo')), { force: true });
  return phaseASpecs({ nodeBin: node, npmCmd: npm, tscBin: bin.tsc, eslintBin: bin.eslint, gateDir: GATE_DIR, mergeBase });
}

/**
 * `--check` typecheck steps: the canonical native compiler on each tsconfig
 * project, in parallel — `npm run typecheck`'s coverage at native speed.
 */
export function checkTypeSpecs({ nodeBin, tsgoBin }) {
  return [
    { name: 'typecheck', cmd: nodeBin, args: [tsgoBin, '--noEmit', '-p', 'tsconfig.json'] },
    { name: 'typecheck-web', cmd: nodeBin, args: [tsgoBin, '--noEmit', '-p', 'src/web-ui/tsconfig.json'] },
    { name: 'typecheck-desktop', cmd: nodeBin, args: [tsgoBin, '--noEmit', '-p', 'desktop/tsconfig.json'] },
  ];
}

/**
 * The quarantine verifier in the same static-step shape. With a merge-base it
 * checks the diff's added skips against queue/quarantine.tsv; in --full there is
 * no diff, so it validates the ledger itself (shape, expiry, live coverage).
 */
function quarantineStep(mergeBase) {
  const args = ['scripts/check-quarantine-ledger.mjs'];
  if (mergeBase) args.push('--base', mergeBase);
  return { name: 'quarantine-ledger', cmd: node, args };
}

async function runStatic(step) {
  let result = await runCommand(step.name, step.cmd, step.args);
  let durationMs = result.durationMs;
  // `then`: follow-up commands in the same step and log, each only after the previous passed.
  for (const next of step.then ?? []) {
    if (result.exitCode !== 0) break;
    result = await runCommand(step.name, next.cmd, next.args, {}, { append: true });
    durationMs += result.durationMs;
  }
  return {
    name: step.name,
    status: result.exitCode === 0 ? 'pass' : 'fail',
    durationMs,
    detail: result.exitCode === 0 ? null : `exit ${result.exitCode ?? 'spawn error'} — ${relative(repoRoot, result.logPath)}`,
    logPath: result.logPath,
  };
}

async function runSuite(suite, plan, known, workers) {
  const name = `tests-${suite}`;
  const reportRel = join(GATE_DIR, `${name}.json`);
  const reportPath = join(repoRoot, reportRel);
  rmSync(reportPath, { force: true });
  const args = [bin.vitest];
  if (plan.mode === 'related') args.push('related', ...plan.files);
  else args.push('run', ...plan.files); // smoke: explicit files; full: no files
  args.push('--run', '--passWithNoTests', '--reporter=default', '--reporter=json', `--outputFile.json=${reportRel}`);
  if (suite === 'web') args.push('--config', 'vitest.config.web.ts', `--maxWorkers=${workers}`);
  // Hermetic HOME, as scripts/test-ci.mjs does: nothing a test writes reaches the real ~.
  const home = mkdtempSync(join(tmpdir(), `ashlr-gate-${suite}-home-`));
  let result;
  try {
    result = await runCommand(name, node, args, { HOME: home, USERPROFILE: home, ASHLR_HOME: join(home, '.ashlr') });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  let report = null;
  try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { /* evaluated as missing */ }
  const verdict = evaluateVitest({ exitCode: result.exitCode, report, log: readFileSync(result.logPath, 'utf8'), known });
  const counts = verdict.tests ? `${verdict.tests.files} files, ${verdict.tests.passed}/${verdict.tests.total} tests` : '';
  // File lists are printed under the table, not in it.
  const detail = [
    `${plan.mode} (${plan.reason})`,
    counts,
    verdict.failedFiles.length ? `${verdict.failedFiles.length} failed file(s)` : '',
    verdict.knownFiles.length ? `${verdict.knownFiles.length} known` : '',
    verdict.note ?? '',
  ].filter(Boolean).join('; ');
  return { name, status: verdict.status, durationMs: result.durationMs, detail, logPath: result.logPath, verdict, plan };
}

function skipped(name, why) {
  return { name, status: 'skipped', durationMs: null, detail: why };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`gate: ${err.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const say = args.json ? () => {} : (text) => process.stderr.write(`${text}\n`);
  const started = performance.now();
  mkdirSync(join(repoRoot, GATE_DIR), { recursive: true });

  let smoke;
  let known;
  let textReads;
  let changes = { mergeBase: null, changed: [], dependencyKeys: [], lockfileChanged: false };
  let guards = [];
  const baseRef = args.base ?? DEFAULT_BASE_REF;
  try {
    smoke = loadSmoke();
    known = loadKnownFailures();
    textReads = loadTextReads();
    if (!args.full) {
      changes = resolveChanges(baseRef);
      // vitest related sees import edges only; tests that read files as text are
      // found by grep instead. package.json and the lockfile stay on the
      // dependency-key path: a version or script edit cannot change what a test imports.
      const discoverable = changes.changed.filter((file) => !['package.json', 'package-lock.json'].includes(basename(file)));
      for (const [file, tests] of Object.entries(discoverTextReads(discoverable))) {
        textReads[file] = [...new Set([...(textReads[file] ?? []), ...tests])].sort();
      }
      guards = corpusGuardTests(changes.changed);
    }
  } catch (err) {
    console.error(`gate: ${err.message}`);
    return 2;
  }
  const plan = planTests({ ...changes, full: args.full, smoke, textReads, guards });
  say(args.full
    ? 'gate:full — every backend and web test'
    : `gate — base ${baseRef} @ ${changes.mergeBase.slice(0, 10)}, ${changes.changed.length} changed file(s); backend ${plan.backend.mode}, web ${plan.web.mode}`);

  const steps = [];
  const record = (step) => {
    steps.push(step);
    say(`  ${step.status === 'pass' ? '✓' : step.status === 'skipped' ? '-' : '✗'} ${step.name} ${step.durationMs == null ? '' : formatDuration(step.durationMs)}`);
    return step;
  };

  if (args.check) {
    // Development feedback only: full release checks remain in gate. The native
    // compiler covers every project at `npm run typecheck` parity, and tests
    // have isolated homes just as in the gate.
    const checkSteps = [
      ...checkTypeSpecs({ nodeBin: node, tsgoBin: bin.tsgo }),
      { name: 'eslint', cmd: node, args: [bin.eslint, '--cache', '--cache-location', join(GATE_DIR, 'eslintcache'), '.'] },
    ];
    const workers = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 3)));
    await Promise.all([
      ...checkSteps.map((step) => runStatic(step).then(record)),
      runSuite('backend', plan.backend, known, null).then(record),
      runSuite('web', plan.web, known, workers).then(record),
    ]);
    const ok = steps.every((step) => step.status === 'pass');
    const durationMs = Math.round(performance.now() - started);
    if (args.json) console.log(JSON.stringify({ ok, mode: 'check', base: { ref: baseRef, mergeBase: changes.mergeBase, changedFiles: changes.changed }, durationMs, steps }, null, 2));
    else {
      console.log(`\n${renderTable(steps)}`);
      for (const step of steps.filter((item) => item.status === 'fail')) console.log(`\n── ${step.name} (${relative(repoRoot, step.logPath)}):\n${tail(step.logPath, 25)}`);
      console.log(`\nCHECK ${ok ? 'PASS' : 'FAIL'} in ${formatDuration(durationMs)} - development feedback; run npm run gate for release checks`);
    }
    return ok ? 0 : 1;
  }

  say('phase A: build, typecheck-fast, eslint, realio-lane, verse-sync-io, docs, quarantine-ledger, test-names (parallel)');
  const phaseA = await Promise.all([...staticSteps(changes.mergeBase), quarantineStep(changes.mergeBase)].map((step) => runStatic(step).then(record)));
  const buildFailed = phaseA.find((step) => step.name === 'build').status === 'fail';
  const phaseAFailed = phaseA.some((step) => step.status === 'fail');

  if (args.failFast && phaseAFailed) {
    record(skipped('first-paint', 'phase A failed (--fail-fast)'));
  } else {
    say('first-paint: web build + budget');
    const scratch = join(GATE_DIR, 'web-dist');
    record(await runStatic({ name: 'first-paint', cmd: npm, args: ['run', '--silent', 'check:first-paint', '--', '--out-dir', scratch] }));
  }

  const failedSoFar = steps.some((step) => step.status === 'fail');
  if (buildFailed || (args.failFast && failedSoFar)) {
    const why = buildFailed ? 'build failed (tests import dist/)' : 'an earlier phase failed (--fail-fast)';
    record(skipped('tests-backend', why));
    record(skipped('tests-web', why));
  } else {
    // Backend projects carry their own worker caps (unit 4, real-io 2; vitest.config.ts).
    // Web gets roughly a third of the machine alongside them.
    const webWorkers = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 3)));
    if (args.full) {
      say(`phase B: backend, then web tests (serial; web maxWorkers=${webWorkers})`);
      record(await runSuite('backend', plan.backend, known, null));
      record(await runSuite('web', plan.web, known, webWorkers));
    } else {
      say(`phase B: backend + web tests (parallel; web maxWorkers=${webWorkers})`);
      await Promise.all([
        runSuite('backend', plan.backend, known, null).then(record),
        runSuite('web', plan.web, known, webWorkers).then(record),
      ]);
    }
  }

  const durationMs = performance.now() - started;
  // A skipped step never passes: it was skipped because something before it failed.
  const ok = steps.every((step) => step.status === 'pass');
  const knownHits = steps.flatMap((step) => step.verdict?.knownFiles ?? []);

  if (args.json) {
    console.log(JSON.stringify({
      ok,
      mode: args.full ? 'full' : 'related',
      base: args.full ? null : { ref: baseRef, mergeBase: changes.mergeBase, changedFiles: changes.changed },
      durationMs: Math.round(durationMs),
      steps: steps.map((step) => ({
        name: step.name,
        status: step.status,
        durationMs: step.durationMs == null ? null : Math.round(step.durationMs),
        detail: step.detail ?? null,
        log: step.logPath ? relative(repoRoot, step.logPath) : null,
        ...(step.verdict ? {
          mode: step.plan.mode,
          reason: step.plan.reason,
          tests: step.verdict.tests,
          failedFiles: step.verdict.failedFiles,
          knownFailures: step.verdict.knownFiles.map((file) => ({ file, reason: known.get(file) })),
        } : {}),
      })),
    }, null, 2));
  } else {
    console.log('');
    console.log(renderTable(steps));
    for (const file of knownHits) console.log(`known failure: ${file} — ${known.get(file)}`);
    for (const step of steps.filter((s) => s.status === 'fail')) {
      if (step.verdict?.failedFiles.length) {
        console.log(`\n── ${step.name}: failing test files (${relative(repoRoot, step.logPath)})`);
        for (const file of step.verdict.failedFiles) console.log(`  ${file}`);
      } else {
        console.log(`\n── ${step.name} (${relative(repoRoot, step.logPath)}), last lines:`);
        console.log(tail(step.logPath, 25));
      }
    }
    console.log(`\nGATE ${ok ? 'PASS' : 'FAIL'} in ${formatDuration(durationMs)} — logs in ${GATE_DIR}/`);
  }
  return ok ? 0 : 1;
}

// Import-safe: tests import the pure helpers without running the gate.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
