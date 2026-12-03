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
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// test/config/, not scripts/ — see the comment in vitest.config.ts: M457's
// artifact-firewall guard scans every scripts/ and bin/ file's literal text
// for certain test names, and this list's comments name several of them.
import { REAL_IO_TEST_FILES } from '../test/config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from '../test/config/serial-cpu-lane-membership.mjs';
import { KNOWN_FAST_SPAWN_FILES } from './realio-lane-known-fast-spawns.mjs';
import { canonicalTestPath, realIoLaneInventory, uncollectedTestFiles, colocatedBackendTestFiles, unregisteredColocatedSuites } from './realio-lane-inventory.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const testDir = join(repoRoot, 'test');
const srcDir = join(repoRoot, 'src');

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

function findTestFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

// Orphan scan: every file under test/ whose name looks like a vitest or
// node:test suite, so uncollectedTestFiles can keep only the ones no lane
// claims. test/fixtures/ is skipped — fixture payloads are data (a fixture
// repo may legitimately carry foreign test files), not suites.
function findTestPatternFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === testDir && entry.name === 'fixtures') continue;
      out.push(...findTestPatternFiles(full));
    } else if (entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function relPath(absPath) {
  return canonicalTestPath(`test/${absPath.slice(testDir.length + 1)}`);
}

// Colocated candidates under src/: every *.test.{ts,tsx} file, pruning the
// two top-level subtrees colocatedBackendTestFiles carves out anyway —
// src/web-ui/ is the web lane's own collected tree and src/raycast/ is the
// vendored extension package — so the walk never descends into them.
function findColocatedFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === srcDir && (entry.name === 'web-ui' || entry.name === 'raycast')) continue;
      out.push(...findColocatedFiles(full));
    } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const files = findTestFiles(testDir);
const inventory = realIoLaneInventory(REAL_IO_TEST_FILES, files.map(relPath), SERIAL_CPU_TEST_FILES);
const orphans = uncollectedTestFiles(findTestPatternFiles(testDir).map(relPath));
const missing = [];
const softSignals = [];

const unrecognizedAllowlistEntries = new Set(knownFastSpawnSet);

// Every test/**/*.test.ts file's text, kept for the colocated-registration
// check below: a suite under src/ runs only when one of these files imports
// it, so the import specifiers — not the suite's own contents — decide
// whether it is dead coverage. Real-I/O members are read here too; their
// spawn-marker verdict is skipped but a shim can live in any suite.
const testSources = [];

for (const absPath of files) {
  const rel = relPath(absPath);
  const source = readFileSync(absPath, 'utf8');
  testSources.push({ path: rel, text: source });
  if (realIoSet.has(rel)) continue; // already a member — nothing to flag
  const mocksChildProcess = CHILD_PROCESS_MOCK.test(source);
  const platformGated = PLATFORM_GATED.test(source);

  const hasSpawnMarker = !mocksChildProcess && !platformGated && SPAWN_MARKER.test(source);
  const hasServerBind = SERVER_BIND_MARKER.test(source);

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
  colocatedBackendTestFiles(findColocatedFiles(srcDir).map((absPath) => canonicalTestPath(`src/${absPath.slice(srcDir.length + 1)}`))),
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
