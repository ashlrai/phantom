import { describe, expect, it } from 'vitest';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';
import { selectRelatedImportTests } from '../scripts/verify-changed.mjs';

const REALIO_MEMBER = REAL_IO_TEST_FILES[0]!;
const SERIAL_MEMBER = SERIAL_CPU_TEST_FILES[0]!;

const deps = (overrides: {
  select?: (paths: string[]) => { tests?: string[]; web?: string[]; deferred?: string[]; node?: string[] };
  exists?: (path: string) => boolean;
} = {}) => ({
  select: () => ({ tests: [], web: [], deferred: [], node: [] }),
  exists: () => true,
  ...overrides,
});

describe('selectRelatedImportTests', () => {
  it('returns empty lanes for an empty change set without calling select', () => {
    let called = false;
    const found = selectRelatedImportTests([], deps({
      select: () => {
        called = true;
        return { tests: ['test/should-not-run.test.ts'] };
      },
    }));
    expect(found).toEqual({ unit: [], web: [], deferred: 0 });
    expect(called).toBe(false);
  });

  it('passes the deduped change set to the selector', () => {
    let seen: string[] = [];
    selectRelatedImportTests(['src/core/a.ts', 'src/core/a.ts', '', 'src/core/b.ts'], deps({
      select: (paths) => {
        seen = paths;
        return {};
      },
    }));
    expect(seen).toEqual(['src/core/a.ts', 'src/core/b.ts']);
  });

  it('keeps unit-lane picks and drops shapes no lane collects', () => {
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({
        tests: [
          'test/imports-foo.test.ts',
          'test/nested/dir/name-match.test.ts',
          'test/contracts/cli-json.test.mjs',
          'test/foo.test.tsx',
          'src/core/foo.test.ts',
          'scripts/x.test.ts',
        ],
      }),
    }));
    expect(found.unit).toEqual(['test/imports-foo.test.ts', 'test/nested/dir/name-match.test.ts']);
    expect(found.web).toEqual([]);
  });

  it('excludes real-I/O and serial-CPU members — they stay with Merge Gate', () => {
    expect(REALIO_MEMBER.startsWith('test/')).toBe(true);
    expect(SERIAL_MEMBER.startsWith('test/')).toBe(true);
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({ tests: [REALIO_MEMBER, SERIAL_MEMBER, 'test/ok.test.ts'] }),
    }));
    expect(found.unit).toEqual(['test/ok.test.ts']);
  });

  it('drops picks with no file on disk — a stale selector result cannot fail the run', () => {
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({ tests: ['test/gone.test.ts', 'test/live.test.ts'], web: ['src/web-ui/gone.test.tsx', 'src/web-ui/live.test.tsx'] }),
      exists: (path) => !path.includes('gone'),
    }));
    expect(found.unit).toEqual(['test/live.test.ts']);
    expect(found.web).toEqual(['src/web-ui/live.test.tsx']);
  });

  it('keeps web-lane picks under src/web-ui and desktop only', () => {
    const found = selectRelatedImportTests(['src/web-ui/foo.ts'], deps({
      select: () => ({
        web: [
          'src/web-ui/foo.test.tsx',
          'desktop/src/bar.test.ts',
          'src/web-ui/foo.test.js',
          'test/not-web.test.ts',
        ],
      }),
    }));
    expect(found.web).toEqual(['src/web-ui/foo.test.tsx', 'desktop/src/bar.test.ts']);
    expect(found.unit).toEqual([]);
  });

  it('ignores the contract-suite picks — verify-changed runs those itself', () => {
    const found = selectRelatedImportTests(['scripts/x.mjs'], deps({
      select: () => ({
        tests: ['test/ok.test.ts'],
        node: ['.github/tests/ci-fast-select.test.mjs', 'scripts/x.test.mjs'],
      }),
    }));
    expect(found.unit).toEqual(['test/ok.test.ts']);
    expect(found.web).toEqual([]);
    expect(found.deferred).toBe(0);
  });

  it('counts deferred suites without queueing them', () => {
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({
        tests: ['test/ok.test.ts'],
        deferred: ['test/realio-member.test.ts', 'test/dist-bound.test.ts'],
      }),
    }));
    expect(found.unit).toEqual(['test/ok.test.ts']);
    expect(found.deferred).toBe(2);
  });

  it('preserves the selector order — pins ahead of derived picks', () => {
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({ tests: ['test/z-pin.test.ts', 'test/a-importer.test.ts', 'test/m-name.test.ts'] }),
    }));
    expect(found.unit).toEqual(['test/z-pin.test.ts', 'test/a-importer.test.ts', 'test/m-name.test.ts']);
  });

  it('propagates a selection error so the caller can warn and continue', () => {
    expect(() => selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => {
        throw new Error('git exploded');
      },
    }))).toThrow('git exploded');
  });

  it('tolerates a sparse selector result', () => {
    const found = selectRelatedImportTests(['src/core/foo.ts'], deps({
      select: () => ({}),
    }));
    expect(found).toEqual({ unit: [], web: [], deferred: 0 });
  });
});

describe('selectRelatedImportTests on the real tree', () => {
  it('selects nothing for a docs-only change', () => {
    // A docs path is no vitest source: no stem match, no importer, no
    // domain pin — the git-grep path has nothing to add.
    expect(selectRelatedImportTests(['docs/verify-changed.md'])).toEqual({ unit: [], web: [], deferred: 0 });
  });
});
