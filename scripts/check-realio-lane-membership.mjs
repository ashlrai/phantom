#!/usr/bin/env node
/**
 * Guard: a test file that clearly does REAL subprocess/filesystem/network
 * work (spawns a real child process, binds a real network server, or writes
 * a large real fixture) should be a member of the `real-io` vitest lane
 * (test/config/realio-lane-membership.mjs), not the fast, parallel `unit` lane —
 * otherwise it becomes the next `Test timed out in 5000ms` flake under
 * parallel load.
 *
 * This is a best-effort heuristic, not a proof: it greps for markers rather
 * than tracing data flow, so it can both miss real-io files that use an
 * unusual pattern and — before the mock check below — flag files that merely
 * assert on what WOULD be passed to a fully mocked `child_process`. The goal
 * per M3xx is that the *next* heavy suite lands in the right lane by default,
 * not perfect classification of every file that exists today.
 *
 * A companion walk also fails on test-pattern files under test/ that NO
 * lane collects at all (*.test.tsx, *.test.jsx, *.spec.*, ...): the vitest
 * projects take only .test.ts files under test/ and the manifests are
 * .test.ts paths, while node:test suites are *.test.mjs — anything else is
 * dead coverage that still costs a typecheck (see uncollectedTestFiles in
 * scripts/realio-lane-inventory.mjs).
 *
 * The same dead-coverage class exists one tree over: a *.test.{ts,tsx}
 * file under src/ outside src/web-ui/ and src/raycast/ is a colocated
 * backend suite the vitest projects never collect directly — it runs only
 * when a .test.ts file under test/ imports it (the registration-shim
 * convention). A colocated suite with no registering import is the
 * orphan class ff552fe578 had to move five of by hand; this guard fails
 * on the next one at lint time instead of letting it sit dead until an
 * audit notices (see colocatedBackendTestFiles and
 * unregisteredColocatedSuites in scripts/realio-lane-inventory.mjs).
 *
 * Run via `npm run lint:realio-lane` (wired into `npm run lint`).
 */
import { execFile, execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
// test/config/, not scripts/ — see the comment in vitest.config.ts: M457's
// artifact-firewall guard scans every scripts/ and bin/ file's literal text
// for certain test names, and this list's comments name several of them.
import { REAL_IO_TEST_FILES } from '../test/config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from '../test/config/serial-cpu-lane-membership.mjs';
import { KNOWN_FAST_SPAWN_FILES } from './realio-lane-known-fast-spawns.mjs';
import { canonicalTestPath, realIoLaneInventory, uncollectedTestFiles, colocatedBackendTestFiles, unregisteredColocatedSuites } from './realio-lane-inventory.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

function parseArgs(argv) {
  let gitRef = null;
  let repoDir = repoRoot;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--git-ref') {
      gitRef = argv[i + 1] ?? '';
      i += 1;
      if (!gitRef || gitRef.startsWith('-')) throw new Error('--git-ref requires a revision');
    } else if (argv[i] === '--repo') {
      const value = argv[i + 1] ?? '';
      i += 1;
      if (!value || value.startsWith('-')) throw new Error('--repo requires a directory');
      repoDir = resolve(value);
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return { gitRef, repoDir };
}

const { gitRef, repoDir } = parseArgs(process.argv.slice(2));
const testDir = join(repoDir, 'test');
const srcDir = join(repoDir, 'src');

// All classifier identities are repository-relative POSIX paths, independent
// of the runner's native separator. Without this normalization Windows emits
// paths such as `test/setup\\home.test.ts`, which cannot match the canonical
// lane and measured-fast manifests and creates contradictory classifications.
const realIoSet = new Set(REAL_IO_TEST_FILES.map(canonicalTestPath));
const knownFastSpawnSet = new Set(KNOWN_FAST_SPAWN_FILES.map(canonicalTestPath));

// Real subprocess spawn: execFileSync/execSync/spawnSync/spawn/execFile.
const SPAWN_MARKER = /\b(?:execFileSync|execSync|spawnSync|execFile|spawn)\s*\(/;
// A file that mocks node's child_process module (via vi.mock or vi.spyOn on
// the module namespace) routes ALL of the above through the mock, not a real
// process — skip the spawn marker entirely for files that do this (avoids
// flagging assertions on mocked call args, e.g.
// `expect(opts).toMatchObject({ timeout: 2000 })` against a mocked spawn).
const CHILD_PROCESS_MOCK = /vi\.mock\(\s*['"](?:node:)?child_process['"]|vi\.spyOn\(\s*(?:cp|childProcess|child_process)\b/;
// A describe/it block gated to a platform this machine isn't running (e.g.
// `describe.runIf(process.platform === 'win32')`) never executes its real
// spawn here — CI's dedicated Windows/macOS jobs cover it with their own
// generous ASHLR_VITEST_TEST_TIMEOUT_MS, independent of this lane split.
const PLATFORM_GATED = /\b(?:runIf|skipIf)\(process\.platform\b/;
// Real local network server bind (e.g. a real HTTP capture server in a test).
const SERVER_BIND_MARKER = /\bcreateServer\s*\([\s\S]{0,200}?\.listen\s*\(|\.listen\s*\(\s*0\s*[,)]/;
// Large real fixture write: an explicit multi-hundred-KB+ buffer allocation,
// or an explicit MiB/MB callout near a real writeFileSync — soft signal only
// (reported, not gate-failing on its own — too easy to false-positive on an
// unrelated large constant).
const LARGE_FIXTURE_MARKER = /Buffer\.alloc\(\s*\d{6,}\s*\)|\b\d+\s*(?:MiB|MB)\b/i;

const execFileAsync = promisify(execFile);
const READ_CONCURRENCY = 64;
const DIGIT_MB_FLAGS = Array.from({ length: 10 }, (_, digit) => ['-e', `${digit}mb`, '-e', `${digit}mib`]).flat();

function relPath(absPath) {
  return canonicalTestPath(`test/${absPath.slice(testDir.length + 1)}`);
}

// Single walk of test/ collecting both vitest suites (*.test.ts) and every
// test-pattern file outside test/fixtures/ for the orphan scan.
async function walkTestTree(dir, inFixtures = false) {
  const testFiles = [];
  const testPatternPaths = [];
  const entries = await readdir(dir, { withFileTypes: true });
  const subdirs = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const childInFixtures = inFixtures || (dir === testDir && entry.name === 'fixtures');
      subdirs.push(walkTestTree(full, childInFixtures));
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.test.ts')) testFiles.push(full);
      if (!inFixtures && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
        testPatternPaths.push(relPath(full));
      }
    }
  }
  for (const child of await Promise.all(subdirs)) {
    testFiles.push(...child.testFiles);
    testPatternPaths.push(...child.testPatternPaths);
  }
  return { testFiles, testPatternPaths };
}

// Colocated candidates under src/: every *.test.{ts,tsx} file, pruning the
// two top-level subtrees colocatedBackendTestFiles carves out anyway —
// src/web-ui/ is the web lane's own collected tree and src/raycast/ is the
// vendored extension package — so the walk never descends into them.
async function findColocatedFiles(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  const subdirs = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === srcDir && (entry.name === 'web-ui' || entry.name === 'raycast')) continue;
      subdirs.push(findColocatedFiles(full));
    } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  for (const child of await Promise.all(subdirs)) out.push(...child);
  return out;
}

function readGitBlobs(cwd, oids) {
  const unique = [...new Set(oids)];
  if (unique.length === 0) return new Map();
  const out = execFileSync('git', ['cat-file', '--batch'], {
    cwd,
    input: `${unique.join('\n')}\n`,
    maxBuffer: 512 * 1024 * 1024,
  });
  const texts = new Map();
  let offset = 0;
  for (const oid of unique) {
    const headerEnd = out.indexOf(0x0a, offset);
    if (headerEnd === -1) throw new Error(`truncated git cat-file header for ${oid}`);
    const header = out.subarray(offset, headerEnd).toString('utf8');
    const match = /^[0-9a-f]{40} blob (\d+)$/.exec(header);
    if (!match) throw new Error(`unexpected git object header: ${header}`);
    const size = Number(match[1]);
    const start = headerEnd + 1;
    texts.set(oid, out.subarray(start, start + size).toString('utf8'));
    offset = start + size + 1;
  }
  return texts;
}

async function gitGrepTestFiles(cwd, ref, grepArgs) {
  try {
    const { stdout } = await execFileAsync('git', ['grep', ...grepArgs, ref, '--', 'test'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const prefix = `${ref}:`;
    const matched = new Set();
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const raw = record.startsWith(prefix) ? record.slice(prefix.length) : record.slice(record.indexOf(':') + 1);
      const rel = canonicalTestPath(raw);
      if (rel.endsWith('.test.ts')) matched.add(rel);
    }
    return matched;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 1) return new Set();
    return null;
  }
}

function colocatedGrepStems(colocatedCandidates) {
  if (colocatedCandidates.length === 0) return [];
  if (colocatedCandidates.length > 32) return ['.test'];
  const stems = [...new Set(colocatedCandidates.map((file) => {
    const slash = file.lastIndexOf('/');
    const name = slash === -1 ? file : file.slice(slash + 1);
    return name.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  }))];
  return stems.every((stem) => stem.includes('.test')) ? stems : ['.test'];
}

async function loadFromGit(cwd, ref) {
  const markerPromise = gitGrepTestFiles(cwd, ref, [
    '-a', '-l', '-z', '-F', '-i',
    '-e', 'execFile',
    '-e', 'execSync',
    '-e', 'spawn',
    '-e', '.listen',
    '-e', 'Buffer.alloc(',
    ...DIGIT_MB_FLAGS,
  ]);
  const wordMbPromise = gitGrepTestFiles(cwd, ref, ['-a', '-l', '-z', '-F', '-w', '-i', '-e', 'MB', '-e', 'MiB']);
  const { stdout: listed } = await execFileAsync('git', ['ls-tree', '-r', '-z', ref, '--', 'test', 'src'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const testBlobs = [];
  const testPatternPaths = [];
  const colocatedCandidates = [];
  for (const record of listed.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const meta = record.slice(0, tab);
    const space1 = meta.indexOf(' ');
    const space2 = meta.indexOf(' ', space1 + 1);
    const mode = meta.slice(0, space1);
    const type = meta.slice(space1 + 1, space2);
    if (type !== 'blob' || mode === '120000') continue;
    const oid = meta.slice(space2 + 1);
    const rel = canonicalTestPath(record.slice(tab + 1));
    const slash = rel.lastIndexOf('/');
    const name = slash === -1 ? rel : rel.slice(slash + 1);
    if (rel.startsWith('test/')) {
      if (name.endsWith('.test.ts')) testBlobs.push({ rel, oid });
      if (!rel.startsWith('test/fixtures/') && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)) {
        testPatternPaths.push(rel);
      }
    } else if (rel.startsWith('src/') && !rel.startsWith('src/web-ui/') && !rel.startsWith('src/raycast/') && /\.test\.tsx?$/.test(name)) {
      colocatedCandidates.push(rel);
    }
  }
  const colocatedStems = colocatedGrepStems(colocatedCandidates);
  const colocatedPromise = colocatedStems.length > 0
    ? gitGrepTestFiles(cwd, ref, ['-a', '-l', '-z', '-F', ...colocatedStems.flatMap((stem) => ['-e', stem])])
    : Promise.resolve(new Set());
  const [markerMatches, wordMbMatches, colocatedMatches] = await Promise.all([
    markerPromise,
    wordMbPromise,
    colocatedPromise,
  ]);
  const canFilter = markerMatches !== null && wordMbMatches !== null && colocatedMatches !== null;
  const oidsToRead = canFilter
    ? testBlobs
      .filter(({ rel }) => colocatedMatches.has(rel) || (!realIoSet.has(rel) && (markerMatches.has(rel) || wordMbMatches.has(rel))))
      .map((entry) => entry.oid)
    : testBlobs.map((entry) => entry.oid);
  const texts = readGitBlobs(cwd, oidsToRead);
  return {
    testFiles: testBlobs.map(({ rel, oid }) => ({ rel, source: texts.get(oid) ?? '' })),
    testPatternPaths,
    colocatedCandidates,
  };
}

async function loadFromDisk() {
  const [{ testFiles: absFiles, testPatternPaths }, colocatedAbs] = await Promise.all([
    walkTestTree(testDir),
    findColocatedFiles(srcDir),
  ]);
  const colocatedCandidates = colocatedAbs.map((absPath) => canonicalTestPath(`src/${absPath.slice(srcDir.length + 1)}`));
  const needRealIoSources = colocatedCandidates.length > 0;
  const testFiles = new Array(absFiles.length);
  let nextIndex = 0;
  const workers = Math.min(READ_CONCURRENCY, absFiles.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (nextIndex < absFiles.length) {
      const index = nextIndex;
      nextIndex += 1;
      const absPath = absFiles[index];
      const rel = relPath(absPath);
      const source = !needRealIoSources && realIoSet.has(rel) ? '' : await readFile(absPath, 'utf8');
      testFiles[index] = { rel, source };
    }
  }));
  return {
    testFiles,
    testPatternPaths,
    colocatedCandidates,
  };
}

const loaded = gitRef ? await loadFromGit(repoDir, gitRef) : await loadFromDisk();
const inventory = realIoLaneInventory(REAL_IO_TEST_FILES, loaded.testFiles.map((entry) => entry.rel), SERIAL_CPU_TEST_FILES);
const orphans = uncollectedTestFiles(loaded.testPatternPaths);
const missing = [];
const softSignals = [];

const unrecognizedAllowlistEntries = new Set(knownFastSpawnSet);

// Every test/**/*.test.ts file's text, kept for the colocated-registration
// check below: a suite under src/ runs only when one of these files imports
// it, so the import specifiers — not the suite's own contents — decide
// whether it is dead coverage. Real-I/O members are read here too; their
// spawn-marker verdict is skipped but a shim can live in any suite.
const testSources = [];
const hasColocated = loaded.colocatedCandidates.length > 0;

for (const { rel, source } of loaded.testFiles) {
  if (!source) continue;
  if (hasColocated) testSources.push({ path: rel, text: source });
  if (realIoSet.has(rel)) continue; // already a member — nothing to flag
  const hasSpawnMarker = SPAWN_MARKER.test(source) && !CHILD_PROCESS_MOCK.test(source) && !PLATFORM_GATED.test(source);
  const hasServerBind = source.includes('.listen') && SERVER_BIND_MARKER.test(source);

  if (hasSpawnMarker || hasServerBind) {
    if (knownFastSpawnSet.has(rel)) {
      unrecognizedAllowlistEntries.delete(rel);
      continue; // measured fast in the quiet baseline (see the allowlist file) — not contention-prone
    }
    missing.push({
      file: rel,
      reason: hasSpawnMarker ? 'spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)' : 'binds a real local network server',
    });
    continue;
  }

  if (LARGE_FIXTURE_MARKER.test(source)) {
    softSignals.push(rel);
  }
}

if (missing.length > 0) {
  console.error('\n[check-realio-lane-membership] The following test files use a real-io marker');
  console.error('but are not in REAL_IO_TEST_FILES (test/config/realio-lane-membership.mjs):\n');
  for (const { file, reason } of missing) {
    console.error(`  ${file}`);
    console.error(`    ${reason}`);
  }
  console.error('\nEither add them to REAL_IO_TEST_FILES with a comment explaining why, or — if this');
  console.error('is a false positive (e.g. the spawn call is exercised through a mock this script');
  console.error("didn't recognize) — leave a short comment near the match explaining why it's safe");
  console.error('in the fast lane, so the next reader (or the next run of this guard) isn\'t confused.\n');
}

if (softSignals.length > 0) {
  console.error('[check-realio-lane-membership] soft signal only (not gate-failing) — large fixture');
  console.error('marker found outside the real-io lane, worth a second look:');
  for (const file of softSignals) console.error(`  ${file}`);
  console.error('');
}

if (unrecognizedAllowlistEntries.size > 0) {
  console.error('[check-realio-lane-membership] stale KNOWN_FAST_SPAWN_FILES entries (no longer');
  console.error('matched, or file no longer exists) — remove from scripts/realio-lane-known-fast-spawns.mjs:');
  for (const file of unrecognizedAllowlistEntries) console.error(`  ${file}`);
  console.error('');
}

if (inventory.stale.length > 0) {
  console.error('[check-realio-lane-membership] stale real-I/O or serial-CPU entries (not collected test files)');
  console.error('— remove from test/config/realio-lane-membership.mjs or add the missing tests:');
  for (const file of inventory.stale) console.error(`  ${file}`);
  console.error('');
}

if (inventory.overlap.length > 0) {
  console.error('[check-realio-lane-membership] files cannot belong to both real-I/O and serial-CPU lanes:');
  for (const file of inventory.overlap) console.error(`  ${file}`);
}

if (orphans.length > 0) {
  console.error('\n[check-realio-lane-membership] test files no vitest or node:test lane collects:');
  console.error('under test/, only *.test.ts (vitest lanes and manifests) and *.test.mjs');
  console.error('(node:test suites, including the opt-in test/contracts/ lane) run. These');
  console.error('match a test pattern but are collected by nothing — dead coverage:\n');
  for (const file of orphans) console.error(`  ${file}`);
  console.error('\nMove web-UI suites under src/web-ui/ or desktop/ (vitest.config.web.ts),');
  console.error('name backend vitest suites *.test.ts and node:test suites *.test.mjs — or');
  console.error('delete files that only duplicate a suite a lane already runs.\n');
}

const unregisteredColocated = unregisteredColocatedSuites(
  colocatedBackendTestFiles(loaded.colocatedCandidates),
  testSources,
);

if (unregisteredColocated.length > 0) {
  console.error('\n[check-realio-lane-membership] colocated backend suites no test/ file registers:');
  console.error('vitest collects src/**/*.test.{ts,tsx} outside src/web-ui/ and src/raycast/');
  console.error('only when a test/**/*.test.ts imports them (the registration-shim');
  console.error('convention) — these match the naming convention but nothing imports them,');
  console.error('so they are dead coverage that still costs a typecheck:\n');
  for (const file of unregisteredColocated) console.error(`  ${file}`);
  console.error('\nRegister each in test/ — a thin suite carrying');
  console.error("`import '../src/.../<name>.test.js'` — or move it under test/ with its");
  console.error('imports rewritten (ff552fe578 is the move precedent).\n');
}

if (missing.length > 0 || unrecognizedAllowlistEntries.size > 0 || inventory.stale.length > 0 || inventory.overlap.length > 0 || orphans.length > 0 || unregisteredColocated.length > 0) {
  process.exitCode = 1;
} else {
  console.log(`[check-realio-lane-membership] ok — ${inventory.realIoCount} real-io files, ${inventory.serialCpuCount} serial-cpu files, ${inventory.unitCount} unit files, no unclassified real-io markers found.`);
}
