/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { describe, expect, it } from 'vitest';

import {
  PR_AREA_PATTERN,
  PR_AREAS_MAX,
  prAreaLabel,
  userFacingArea,
} from '../src/core/metrics/telemetry.js';
import { prAreaForPath, prAreasFromPaths } from '../src/core/metrics/pr-areas.js';

describe('prAreaForPath', () => {
  it('applies the batcher depth rule: src keeps three segments, others two', () => {
    expect(prAreaForPath('src/core/router/outcomes.ts')).toBe('src/core/router');
    expect(prAreaForPath('src/cli/index.ts')).toBe('src/cli');
    expect(prAreaForPath('src/index.ts')).toBe('src');
    expect(prAreaForPath('docs/guide.md')).toBe('docs');
    expect(prAreaForPath('docs/a/b/c.md')).toBe('docs/a');
    expect(prAreaForPath('contrib/mac/batcher.py')).toBe('contrib/mac');
    expect(prAreaForPath('desktop/src/App.tsx')).toBe('desktop/src');
    // Hidden dirs sit outside the label alphabet in both channels.
    expect(prAreaForPath('.github/workflows/ci.yml')).toBeNull();
  });

  it('treats the last segment as the file name, never a directory', () => {
    // A file with no extension still names its parent directory only.
    expect(prAreaForPath('src/foo')).toBe('src');
    expect(prAreaForPath('Makefile')).toBeNull();
  });

  it('returns null for root files, empty and overlong paths', () => {
    expect(prAreaForPath('README.md')).toBeNull();
    expect(prAreaForPath('package.json')).toBeNull();
    expect(prAreaForPath('')).toBeNull();
    expect(prAreaForPath(`src/${'a'.repeat(600)}.ts`)).toBeNull();
  });

  it('rejects directory names outside the label alphabet', () => {
    expect(prAreaForPath('src/my dir/file.ts')).toBeNull();
    expect(prAreaForPath('src/café/file.ts')).toBeNull();
  });
});

describe('prAreasFromPaths', () => {
  it('collects distinct sorted labels and drops test trees when a surface exists', () => {
    expect(prAreasFromPaths([
      'src/core/a.ts', 'src/cli/b.ts', 'test/x.test.ts', 'README.md',
      'src/core/a.ts',
    ])).toEqual(['src/cli', 'src/core']);
  });

  it('keeps test-tree labels only when nothing else is recorded', () => {
    expect(prAreasFromPaths(['test/a.test.ts', 'tests/unit/b.test.ts']))
      .toEqual(['test', 'tests/unit']);
    expect(prAreasFromPaths(['test/a.test.ts', 'src/x.ts'])).toEqual(['src']);
  });

  it('returns [] when paths name no directory surface', () => {
    expect(prAreasFromPaths([])).toEqual([]);
    expect(prAreasFromPaths(['README.md', 'LICENSE'])).toEqual([]);
  });

  it('caps the label set at the telemetry bound', () => {
    const paths = Array.from({ length: PR_AREAS_MAX + 10 }, (_, i) => `src/d${String(i).padStart(3, '0')}/f.ts`);
    const areas = prAreasFromPaths(paths);
    expect(areas).toHaveLength(PR_AREAS_MAX);
    expect(areas[0]).toBe('src/d000');
  });
});

describe('userFacingArea', () => {
  it('matches the recorded surface roots as whole labels or /-bounded prefixes', () => {
    for (const area of ['src/web-ui', 'src/web-ui/components', 'src/tui', 'src/raycast', 'src/cli', 'src/cli/x', 'desktop', 'desktop/src', 'site', 'site/docs', 'docs', 'docs/guide']) {
      expect(userFacingArea(area)).toBe(true);
    }
  });

  it('never claims false on internal machinery, test trees or near-miss labels', () => {
    for (const area of ['src/core', 'src/web-ui-x', 'src/cli2', 'contrib/mac', 'test', 'tests/unit', 'family:PHX', 'rebase:cluster', 'src']) {
      expect(userFacingArea(area)).toBe(false);
    }
  });
});

describe('prAreaLabel', () => {
  it('trims and validates recorded labels', () => {
    expect(prAreaLabel('  src/core  ')).toBe('src/core');
    expect(prAreaLabel('family:PHX')).toBe('family:PHX');
    expect(prAreaLabel('rebase:cluster-1')).toBe('rebase:cluster-1');
    expect(prAreaLabel('has space')).toBeNull();
    expect(prAreaLabel('')).toBeNull();
    expect(prAreaLabel(42)).toBeNull();
    expect(prAreaLabel(null)).toBeNull();
    expect(PR_AREA_PATTERN.test('a'.repeat(200))).toBe(true);
    expect(PR_AREA_PATTERN.test('a'.repeat(201))).toBe(false);
  });
});
