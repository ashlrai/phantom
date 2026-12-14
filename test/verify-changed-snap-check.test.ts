import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runSnapSyntaxCheck, selectChangedFiles, snapSuitesOnDisk } from '../scripts/verify-changed.mjs';

describe('selectChangedFiles snap coverage', () => {
  it('selects existing .snap files and skips deleted or near-miss paths', () => {
    const selection = selectChangedFiles(
      [
        'test/__snapshots__/cli-status-json.test.ts.snap', 'src/web-ui/design/__snapshots__/high-contrast.test.ts.snap',
        'src/core/x.ts', 'gone.snap', 'notes.snap.md', 'data.snapshot', 'fixture.SNAP',
      ],
      [
        'test/__snapshots__/cli-status-json.test.ts.snap', 'src/web-ui/design/__snapshots__/high-contrast.test.ts.snap',
        'src/core/x.ts', 'notes.snap.md', 'data.snapshot', 'fixture.SNAP',
      ],
    );
    expect(selection.snapFiles).toEqual([
      'fixture.SNAP',
      'src/web-ui/design/__snapshots__/high-contrast.test.ts.snap',
      'test/__snapshots__/cli-status-json.test.ts.snap',
    ]);
  });
});

describe('selectChangedFiles snap suite selection', () => {
  it('resolves a changed snapshot module to its owning unit-lane suite', () => {
    const snap = 'test/__snapshots__/resource-view.test.ts.snap';
    const suite = 'test/resource-view.test.ts';
    // The suite need not be a changed path — selection is pure path math;
    // snapSuitesOnDisk applies the on-disk verdict at the run sites.
    const selection = selectChangedFiles([snap], [snap]);
    expect(selection.snapUnitFiles).toEqual([suite]);
    expect(selection.snapWebFiles).toEqual([]);
  });

  it('resolves web-ui and desktop snapshot modules to their web-lane suites', () => {
    const snaps = [
      'src/web-ui/design/__snapshots__/high-contrast.test.ts.snap',
      'desktop/__snapshots__/board.test.tsx.snap',
    ];
    const selection = selectChangedFiles(snaps, snaps);
    // snapSuites follows the sorted changed order: desktop sorts before src/.
    expect(selection.snapWebFiles).toEqual([
      'desktop/board.test.tsx',
      'src/web-ui/design/high-contrast.test.ts',
    ]);
    expect(selection.snapUnitFiles).toEqual([]);
  });

  it('resolves a snap whose suite is gone — the disk check drops it later', () => {
    const snap = 'test/__snapshots__/deleted-suite.test.ts.snap';
    const selection = selectChangedFiles([snap], [snap]);
    expect(selection.snapUnitFiles).toEqual(['test/deleted-suite.test.ts']);
  });

  it('keeps snaps outside the convention or lane globs out of suite selection', () => {
    const selection = selectChangedFiles(
      [
        'test/__snapshots__/helper-utils.ts.snap',
        'test/__snapshots__/orphan.test.tsx.snap',
        'notes.snap',
        'deep/nested.snap',
      ],
      [
        'test/__snapshots__/helper-utils.ts.snap',
        'test/__snapshots__/orphan.test.tsx.snap',
        'notes.snap',
        'deep/nested.snap',
      ],
    );
    // helper-utils.ts is not a .test.ts suite, orphan.test.tsx matches no
    // lane glob, and the last two snaps sit outside __snapshots__.
    expect(selection.snapUnitFiles).toEqual([]);
    expect(selection.snapWebFiles).toEqual([]);
    expect(selection.snapFiles).toHaveLength(4);
  });

  it('excludes real-I/O and serial-CPU lane members from snap selection', () => {
    const snap = 'test/__snapshots__/fleet-bundle-m2.test.ts.snap';
    const serialSnap = 'test/__snapshots__/memory-evaluation-performance.test.ts.snap';
    const selection = selectChangedFiles([snap, serialSnap], [snap, serialSnap]);
    expect(selection.snapUnitFiles).toEqual([]);
    expect(selection.snapWebFiles).toEqual([]);
  });
});

describe('snapSuitesOnDisk', () => {
  it('keeps candidates with a real file and drops missing or unreachable ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-snapdisk-'));
    try {
      writeFileSync(join(root, 'live.test.ts'), '');
      writeFileSync(join(root, 'blocker'), '');
      expect(snapSuitesOnDisk(root, [
        'live.test.ts',
        'gone.test.ts',
        'blocker/child.test.ts',
      ])).toEqual(['live.test.ts']);
      expect(snapSuitesOnDisk(root, [])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('runSnapSyntaxCheck', () => {
  it('parses real snapshot modules and rejects real syntax errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-snap-'));
    try {
      writeFileSync(join(root, 'ok.snap'), '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`a test 1`] = `\n{\n  "a": 1\n}\n`;\n\nexports[`b test 1`] = {\n  "x": [1, 2],\n};\n');
      writeFileSync(join(root, 'empty.snap'), '');
      writeFileSync(join(root, 'unterminated.snap'), 'exports[`a`] = `never closed\n');
      writeFileSync(join(root, 'marker.snap'), 'exports[`a`] = `ok`;\n<<<<<<< HEAD\nexports[`b`] = `conflict`;\n=======\n>>>>>>> other\n');
      expect(runSnapSyntaxCheck(root, ['ok.snap', 'empty.snap'])).toBe(true);
      expect(runSnapSyntaxCheck(root, ['unterminated.snap'])).toBe(false);
      expect(runSnapSyntaxCheck(root, ['marker.snap'])).toBe(false);
      expect(runSnapSyntaxCheck(root, ['ok.snap', 'unterminated.snap'])).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names every failing file with its line in one pass', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-snap-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      writeFileSync(join(root, 'one.snap'), 'exports[`a`] = `ok`;\nexports[`b`] = ;\n');
      writeFileSync(join(root, 'two.snap'), 'exports[`c`] = `fine`;\nexports[`d`] = ;\n');
      writeFileSync(join(root, 'ok.snap'), 'exports[`e`] = `fine`;\n');
      expect(runSnapSyntaxCheck(root, ['one.snap', 'ok.snap', 'two.snap'])).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0]));
      expect(reported.some((line) => line.includes('one.snap:2'))).toBe(true);
      expect(reported.some((line) => line.includes('two.snap:2'))).toBe(true);
      expect(reported.every((line) => line.startsWith('FAIL snap syntax check: '))).toBe(true);
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns false when a file cannot be read', () => {
    const read = () => {
      throw new Error('EACCES: permission denied');
    };
    expect(runSnapSyntaxCheck('/repo', ['locked.snap'], read as never)).toBe(false);
  });

  it('passes an empty file list without touching the filesystem', () => {
    const read = () => {
      throw new Error('must not be called');
    };
    expect(runSnapSyntaxCheck('/repo', [], read as never)).toBe(true);
  });
});
