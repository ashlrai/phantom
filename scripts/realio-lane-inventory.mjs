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
