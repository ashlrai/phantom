import { describe, expect, it } from 'vitest';
import { selectChangedFiles, colocatedUnitRegistrars } from '../scripts/verify-changed.mjs';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';

// The realio-lane and verse-sync-io guards scan fixed input sets, so
// verify-changed only runs them when the diff can move their verdict.
describe('selectChangedFiles lane guard coverage', () => {
  it('selects the realio lane check for every scanned test file, including deletions', () => {
    for (const path of [
      'test/foo.test.ts',
      'test/nested/dir/suite.test.ts',
      'test/fixtures/payload.test.ts',
      'test/gone.test.ts',
      // Test-pattern files no lane collects (*.test.tsx, *.spec.*, ...)
      // are the guard's orphan class: adding or renaming one moves its
      // verdict, so they select the check too.
      'test/x.test.tsx',
      'test/x.test.mts',
      'test/x.test.jsx',
      'test/x.test.mjs',
      'test/x.spec.ts',
    ]) {
      // A deleted path is absent from existingPaths but still selects the
      // guard: removing a member file can stale the lane manifest.
      expect(selectChangedFiles([path], path === 'test/gone.test.ts' ? [] : [path]).realioLaneCheck).toBe(true);
    }
  });

  it('selects the realio lane check for every manifest, allowlist and checker input', () => {
    for (const path of [
      'test/config/realio-lane-membership.mjs',
      'test/config/serial-cpu-lane-membership.mjs',
      'scripts/check-realio-lane-membership.mjs',
      'scripts/realio-lane-inventory.mjs',
      'scripts/realio-lane-known-fast-spawns.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).realioLaneCheck).toBe(true);
    }
  });

  it('skips the realio lane check for diffs that cannot add a spawn marker', () => {
    for (const path of [
      'src/core/x.ts',
      'docs/guide.md',
      'test/helper.ts',
      'test/fixtures/data.json',
      'test/x.test.py',
      'test/x.helper.test-helper.ts',
      'src/web-ui/x.test.ts',
      'contest/x.test.ts',
      'latest/test/x.test.ts',
      'scripts/check-verse-sync-io.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).realioLaneCheck).toBe(false);
    }
  });

  it('selects the realio lane check for colocated backend suites, including deletions', () => {
    for (const path of [
      'src/core/x.test.ts',
      'src/core/nested/deep.test.tsx',
      'src/x.test.ts',
      // Only the top-level web-ui/raycast subtrees are carved out.
      'src/core/web-ui/x.test.ts',
    ]) {
      const selection = selectChangedFiles([path], path === 'src/core/x.test.ts' ? [] : [path]);
      expect(selection.realioLaneCheck).toBe(true);
      expect(selection.colocatedBackendSuites).toEqual([path]);
    }
  });

  it('keeps non-collected src/ test paths out of the colocated set', () => {
    for (const path of [
      'src/web-ui/x.test.ts',
      'src/web-ui/nested/x.test.tsx',
      'src/raycast/ext/x.test.ts',
      'src/core/x.ts',
      'src/core/x.test.mts',
      'src/core/x.test.jsx',
      'src/core/x.spec.ts',
    ]) {
      const selection = selectChangedFiles([path], [path]);
      expect(selection.realioLaneCheck).toBe(false);
      expect(selection.colocatedBackendSuites).toEqual([]);
    }
  });

  it('selects the verse sync-I/O check for route files and the checker, including deletions', () => {
    for (const path of [
      'src/core/verse/foo-api.ts',
      'src/core/verse/nested/bar-api.ts',
      'src/core/verse/-api.ts',
      'scripts/check-verse-sync-io.mjs',
    ]) {
      expect(selectChangedFiles([path], path === 'src/core/verse/foo-api.ts' ? [] : [path]).verseSyncIoCheck).toBe(true);
    }
  });

  it('skips the verse sync-I/O check outside its scanned route set', () => {
    for (const path of [
      'src/core/verse/foo.ts',
      'src/core/verse/api.ts',
      'src/core/verse-other/x-api.ts',
      'src/core/x-api.ts',
      'test/x-api.test.ts',
      'scripts/check-realio-lane-membership.mjs',
    ]) {
      expect(selectChangedFiles([path], [path]).verseSyncIoCheck).toBe(false);
    }
  });

  it('keeps the two guards independent', () => {
    expect(selectChangedFiles(['test/x.test.ts'], ['test/x.test.ts'])).toMatchObject({ realioLaneCheck: true, verseSyncIoCheck: false });
    expect(selectChangedFiles(['src/core/verse/x-api.ts'], ['src/core/verse/x-api.ts'])).toMatchObject({ realioLaneCheck: false, verseSyncIoCheck: true });
  });
});

describe('colocatedUnitRegistrars', () => {
  const colocated = ['src/core/comms/email-drop-bridge.test.ts'];

  it('returns the unit-lane test/ suites whose imports register the colocated suites', () => {
    const sources = [
      { path: 'test/email-drop-bridge.test.ts', text: "import '../src/core/comms/email-drop-bridge.test.js';\n" },
      { path: 'test/unrelated.test.ts', text: "import '../src/core/other.js';\n" },
    ];
    expect(colocatedUnitRegistrars(colocated, sources)).toEqual(['test/email-drop-bridge.test.ts']);
  });

  it('keeps real-I/O and serial-CPU registrars with Merge Gate', () => {
    for (const registrar of [REAL_IO_TEST_FILES[0], SERIAL_CPU_TEST_FILES[0]]) {
      const sources = [{ path: registrar, text: "import '../src/core/comms/email-drop-bridge.test.js';\n" }];
      expect(colocatedUnitRegistrars(colocated, sources)).toEqual([]);
    }
  });

  it('returns nothing for unregistered suites, type-only imports or empty input', () => {
    expect(colocatedUnitRegistrars(colocated, [])).toEqual([]);
    expect(colocatedUnitRegistrars([], [{ path: 'test/x.test.ts', text: "import '../src/core/comms/email-drop-bridge.test.js';" }])).toEqual([]);
    expect(colocatedUnitRegistrars(colocated, [{ path: 'test/x.test.ts', text: "import type { T } from '../src/core/comms/email-drop-bridge.test.js';" }])).toEqual([]);
  });

  it('unions registrars across colocated suites and dedupes shared ones', () => {
    const sources = [
      { path: 'test/a.test.ts', text: "import '../src/core/a.test.js';\nimport '../src/core/b.test.js';\n" },
      { path: 'test/b.test.ts', text: "import '../src/core/b.test.js';\n" },
    ];
    expect(colocatedUnitRegistrars(['src/core/a.test.ts', 'src/core/b.test.ts'], sources))
      .toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });
});
