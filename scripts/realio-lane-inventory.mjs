/** Lane identities use POSIX separators even when discovered on Windows. */
export function canonicalTestPath(value) {
  return value.replaceAll('\\', '/');
}

/** Compare with collected tests, not filesystem existence (directories do not count). */
export function realIoLaneInventory(members, discovered, serialCpuMembers = []) {
  const memberSet = new Set(members.map(canonicalTestPath));
  const cpuSet = new Set(serialCpuMembers.map(canonicalTestPath));
  const discoveredSet = new Set(discovered.map(canonicalTestPath));
  const stale = [...new Set([...memberSet, ...cpuSet])].filter((file) => !discoveredSet.has(file));
  const overlap = [...cpuSet].filter((file) => memberSet.has(file));
  const realIoCount = [...memberSet].filter((file) => discoveredSet.has(file)).length;
  const serialCpuCount = [...cpuSet].filter((file) => discoveredSet.has(file) && !memberSet.has(file)).length;
  return { stale, overlap, realIoCount, serialCpuCount, unitCount: discoveredSet.size - realIoCount - serialCpuCount };
}

/**
 * Test-pattern files under test/ that no lane collects. The vitest projects
 * take only .test.ts files under test/ (the unit glob plus the real-I/O and
 * serial-CPU manifests, which are themselves .test.ts paths) while the web
 * lane takes src/web-ui/ and desktop/ trees; node:test suites are
 * *.test.mjs, including the opt-in test/contracts/ lane. A *.test.tsx,
 * *.test.jsx, *.test.mts, *.test.js, *.spec.* or similar file under test/
 * is collected by nothing — dead coverage that still costs a typecheck and
 * misleads audits into counting it. Paths outside test/ (e.g. colocated
 * src/web-ui suites the web lane does run) are not this guard's concern.
 */
export function uncollectedTestFiles(files) {
  return files.filter(
    (file) => file.startsWith('test/')
      && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
      && !/\.test\.(?:ts|mjs)$/.test(file),
  );
}

/**
 * Colocated backend vitest suites: *.test.{ts,tsx} under src/ outside the
 * trees a vitest project collects directly — src/web-ui/ belongs to the web
 * lane (vitest.config.web.ts) and src/raycast/ is the vendored extension
 * package with its own toolchain (the same carve-outs BACKEND_SRC_FILE makes
 * in verify-changed). A colocated suite is collected only when a .test.ts
 * file under test/ imports it — the registration-shim convention
 * (test/<name>.test.ts carrying `import '../src/.../<name>.test.js'`) — so
 * an unregistered one is dead coverage that still costs a typecheck: the
 * same failure class uncollectedTestFiles names under test/, one tree over.
 */
export function colocatedBackendTestFiles(files) {
  return files.filter(
    (file) => file.startsWith('src/')
      && !file.startsWith('src/web-ui/')
      && !file.startsWith('src/raycast/')
      && /\.test\.tsx?$/.test(file),
  );
}

// Specifier resolution mirrors .github/scripts/ci-dep-graph.mjs (RESOLVER 2):
// the same candidate order decides which repo file a relative specifier names,
// so the guard's verdict agrees with the fast gate's import graph.
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx'];
const IMPORT_SPEC = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s*)?['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g;

// Exported for verify-changed's empty-suite check: a registration shim is
// a .test.ts file whose whole payload is a suite import, which the
// declaration scan alone would misread as an empty test.
export function relativeImportSpecifiers(text) {
  const specs = [];
  IMPORT_SPEC.lastIndex = 0;
  let match;
  while ((match = IMPORT_SPEC.exec(String(text))) !== null) {
    // A type-only clause names the module for the checker but never loads
    // it — it cannot register a suite.
    if (/^[\s;]*(?:import|export)\s+type\b/.test(match[0])) continue;
    const spec = match[1] ?? match[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveRepoSpecifier(fromFile, spec, files) {
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const joined = `${dir}/${spec}`.replace(/^\//, '');
  const raw = joined.split('/').reduce((acc, part) => {
    if (part === '' || part === '.') return acc;
    if (part === '..') {
      const slash = acc.lastIndexOf('/');
      return slash === -1 ? '' : acc.slice(0, slash);
    }
    return acc ? `${acc}/${part}` : part;
  }, '');
  const base = raw.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  const candidates = [raw];
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(base + ext, `${raw}/index${ext}`, `${base}/index${ext}`);
  }
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

function colocatedStem(file) {
  const slash = file.lastIndexOf('/');
  const name = slash === -1 ? file : file.slice(slash + 1);
  return name.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
}

/**
 * The registration index behind unregisteredColocatedSuites: colocated
 * suite path -> the test/ files whose imports register it. A suite is
 * "registered" exactly when this map has an entry for it; verify-changed
 * reads the same map to give a changed colocated suite the local verdict
 * its registering suite would get if the registrar itself had changed.
 */
export function colocatedSuiteImporters(colocatedFiles, testSources) {
  const targets = new Set(colocatedFiles.map(canonicalTestPath));
  const importers = new Map();
  if (targets.size === 0) return importers;
  const candidateStems = targets.size <= 32 ? [...new Set([...targets].map(colocatedStem))] : null;
  const stems = candidateStems && candidateStems.every((stem) => stem.includes('.test')) ? candidateStems : null;
  for (const source of testSources) {
    if (stems ? !stems.some((stem) => source.text.includes(stem)) : !source.text.includes('.test')) continue;
    const importer = canonicalTestPath(source.path);
    for (const spec of relativeImportSpecifiers(source.text)) {
      if (!spec.startsWith('.')) continue;
      const resolved = resolveRepoSpecifier(importer, spec, targets);
      if (resolved === null) continue;
      let set = importers.get(resolved);
      if (!set) importers.set(resolved, (set = new Set()));
      set.add(importer);
    }
  }
  return importers;
}

/**
 * Colocated suites no test/ file registers. `testSources` is the
 * { path, text } of every .test.ts file under test/ — the only files that can
 * carry a registration import (node:test .mjs suites cannot load a .ts
 * vitest module, and uncollected test-pattern files run nowhere either).
 * A specifier resolves against the colocated set alone: a hit means a test
 * file names that suite, a miss means the specifier targets some other
 * module and is irrelevant here.
 */
export function unregisteredColocatedSuites(colocatedFiles, testSources) {
  const importers = colocatedSuiteImporters(colocatedFiles, testSources);
  return colocatedFiles.filter((file) => !importers.has(canonicalTestPath(file)));
}
