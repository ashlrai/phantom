import { describe, expect, it } from 'vitest';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';
import { selectTextReaderTests } from '../scripts/verify-changed.mjs';

const REALIO_MEMBER = REAL_IO_TEST_FILES[0]!;
const SERIAL_MEMBER = SERIAL_CPU_TEST_FILES[0]!;

const deps = (overrides: {
  curated?: Record<string, string[]>;
  grep?: (needles: string[]) => string[];
  read?: (file: string) => string;
  exists?: (path: string) => boolean;
  distBound?: (path: string) => boolean;
} = {}) => ({
  curated: {} as Record<string, string[]>,
  grep: () => [] as string[],
  read: () => '',
  exists: () => true,
  distBound: () => false,
  ...overrides,
});

describe('selectTextReaderTests corpus guards', () => {
  it('maps doc markdown to the whole-tree link guards in the unit lane', () => {
    for (const path of ['docs/CHANNELS.md', 'README.md', 'docs/fleet/status.md']) {
      const { unit, web } = selectTextReaderTests([path], deps());
      expect(unit).toContain('test/docs-repo-links.test.ts');
      expect(web).toEqual([]);
    }
    expect(selectTextReaderTests(['docs/fleet/status.md'], deps()).unit)
      .toEqual(['test/docs-fleet-links.test.ts', 'test/docs-repo-links.test.ts']);
  });

  it('splits corpus guards across the unit and web lanes', () => {
    expect(selectTextReaderTests(['src/web-ui/routes/verse/apps/Apps.tsx'], deps()))
      .toEqual({
        unit: ['test/docs-panes.test.ts'],
        web: ['src/web-ui/routes/verse/shell/pane-sections.test.ts'],
      });
    expect(selectTextReaderTests(['src/web-ui/design/tokens.css'], deps()))
      .toEqual({
        unit: [],
        web: ['src/web-ui/design/font-ranges.test.ts', 'src/web-ui/design/subset-glyphs.test.ts'],
      });
    expect(selectTextReaderTests(['schemas/registry.json'], deps()))
      .toEqual({ unit: ['test/schemas/registry.test.ts'], web: [] });
  });
});

describe('selectTextReaderTests grep discovery', () => {
  it('adds suites whose text names the changed repo path, split by lane', () => {
    const files: Record<string, string> = {
      'test/reads-src.test.ts': 'const target = "src/core/foo.ts";',
      'src/web-ui/reads-src.test.tsx': 'mentions foo.ts only',
      'test/unrelated.test.ts': 'no match',
    };
    const found = selectTextReaderTests(['src/core/foo.ts'], deps({
      grep: () => Object.keys(files),
      read: (file: string) => files[file] ?? '',
    }));
    expect(found).toEqual({
      unit: ['test/reads-src.test.ts'],
      web: ['src/web-ui/reads-src.test.tsx'],
    });
  });

  it('merges the curated gate-text-reads entries with discovered readers', () => {
    const found = selectTextReaderTests(['src/core/vision/mission-graph.ts'], deps({
      curated: { 'src/core/vision/mission-graph.ts': ['test/m491.ecosystem-mission-graph.test.ts'] },
      grep: () => ['test/m491.ecosystem-mission-graph.test.ts'],
      read: () => 'src/core/vision/mission-graph.ts',
    }));
    expect(found.unit).toEqual(['test/m491.ecosystem-mission-graph.test.ts']);
    expect(found.web).toEqual([]);
  });

  it('keeps package.json and the lockfile out of the grep needles', () => {
    let grepCalled = false;
    const found = selectTextReaderTests(['package.json', 'package-lock.json'], deps({
      grep: () => {
        grepCalled = true;
        return ['test/reads-manifest.test.ts'];
      },
      read: () => 'package.json',
    }));
    expect(grepCalled).toBe(false);
    expect(found).toEqual({ unit: [], web: [] });
  });

  it('returns empty lanes for an empty change set without calling grep', () => {
    let grepCalled = false;
    const found = selectTextReaderTests([], deps({
      grep: () => {
        grepCalled = true;
        return [];
      },
    }));
    expect(found).toEqual({ unit: [], web: [] });
    expect(grepCalled).toBe(false);
  });
});

describe('selectTextReaderTests lane split', () => {
  it('excludes real-I/O and serial-CPU members — they stay with Merge Gate', () => {
    expect(REALIO_MEMBER.startsWith('test/')).toBe(true);
    expect(SERIAL_MEMBER.startsWith('test/')).toBe(true);
    const files: Record<string, string> = {
      [REALIO_MEMBER]: 'docs/CHANNELS.md',
      [SERIAL_MEMBER]: 'docs/CHANNELS.md',
    };
    const found = selectTextReaderTests(['docs/CHANNELS.md'], deps({
      grep: () => Object.keys(files),
      read: (file: string) => files[file] ?? '',
    }));
    // docs/CHANNELS.md also trips the docs-repo-links corpus guard, a plain
    // unit member that stays; only the lane members drop out.
    expect(found.unit).toEqual(['test/docs-repo-links.test.ts']);
    expect(found.unit).not.toContain(REALIO_MEMBER);
    expect(found.unit).not.toContain(SERIAL_MEMBER);
  });

  it('drops deleted suites and shapes no lane collects', () => {
    const files: Record<string, string> = {
      'test/gone.test.ts': 'docs/CHANNELS.md',
      'src/web-ui/x.test.js': 'docs/CHANNELS.md',
      'test/ok.test.ts': 'docs/CHANNELS.md',
    };
    const found = selectTextReaderTests(['docs/CHANNELS.md'], deps({
      grep: () => Object.keys(files),
      read: (file: string) => files[file] ?? '',
      exists: (path: string) => path !== 'test/gone.test.ts',
    }));
    expect(found.unit).toEqual(['test/docs-repo-links.test.ts', 'test/ok.test.ts']);
    expect(found.web).toEqual([]);
  });

  it('excludes dist-bound suites — verify-changed never builds dist/', () => {
    const found = selectTextReaderTests(['docs/CHANNELS.md'], deps({
      grep: () => ['test/cli-tidy-json.test.ts', 'test/ok.test.ts'],
      read: () => 'docs/CHANNELS.md',
      distBound: (path: string) => path === 'test/cli-tidy-json.test.ts',
    }));
    // docs/CHANNELS.md also trips the docs-repo-links corpus guard.
    expect(found.unit).toEqual(['test/docs-repo-links.test.ts', 'test/ok.test.ts']);
  });

  it('sorts and dedupes across curated and discovered sources', () => {
    const found = selectTextReaderTests(['src/core/vision/mission-graph.ts'], deps({
      curated: {
        'src/core/vision/mission-graph.ts': ['test/m491.ecosystem-mission-graph.test.ts'],
        'src/core/other.ts': ['test/aaa.test.ts'],
      },
      grep: () => ['test/m491.ecosystem-mission-graph.test.ts', 'test/zzz.test.ts'],
      read: (file: string) => (file === 'test/zzz.test.ts' ? 'src/core/vision/mission-graph.ts' : ''),
    }));
    // test/aaa.test.ts is curated under a path that did not change, so it stays out.
    expect(found.unit).toEqual(['test/m491.ecosystem-mission-graph.test.ts', 'test/zzz.test.ts']);
  });
});
