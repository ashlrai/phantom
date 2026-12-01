import { describe, expect, it } from 'vitest';
import { selectChangedFiles } from '../scripts/verify-changed.mjs';

describe('selectChangedFiles changedWebTestFiles', () => {
  it('collects every existing .test.{ts,tsx} file under src/web-ui/ and desktop/', () => {
    for (const path of [
      'src/web-ui/routes/console/App.test.tsx',
      'src/web-ui/components/deep/nested.test.ts',
      'src/web-ui/routes/verse/Transcript.test.tsx',
      'desktop/src/main/window.test.ts',
      'desktop/scripts/setup.test.tsx',
    ]) {
      expect(selectChangedFiles([path], [path]).changedWebTestFiles).toEqual([path]);
    }
  });

  it('skips non-test files, other trees and near-miss prefixes', () => {
    for (const path of [
      'src/web-ui/components/Foo.tsx', 'desktop/src/main/index.ts',
      'src/web-ui/Foo.test.ts.snap', 'desktop/x.test.js', 'desktop/x.test.mts',
      'src/web-ui/Foo.spec.tsx', 'src/web-ui-other/x.test.ts',
      'web-ui/x.test.ts', 'desktop-other/x.test.tsx', 'test/foo.test.ts',
      'src/core/x.test.ts', 'src/web-ui', 'desktop',
    ]) {
      expect(selectChangedFiles([path], [path]).changedWebTestFiles).toEqual([]);
    }
  });

  it('drops deleted test files — there is no file left to run', () => {
    expect(selectChangedFiles(['src/web-ui/gone.test.tsx'], []).changedWebTestFiles).toEqual([]);
    expect(selectChangedFiles(
      ['src/web-ui/gone.test.tsx', 'desktop/live.test.ts'],
      ['desktop/live.test.ts'],
    ).changedWebTestFiles).toEqual(['desktop/live.test.ts']);
  });

  it('sorts and dedupes the file list for a deterministic runner command line', () => {
    const selection = selectChangedFiles(
      ['desktop/b.test.tsx', 'src/web-ui/a.test.ts', 'desktop/b.test.tsx'],
      ['src/web-ui/a.test.ts', 'desktop/b.test.tsx'],
    );
    expect(selection.changedWebTestFiles).toEqual(['desktop/b.test.tsx', 'src/web-ui/a.test.ts']);
  });
});
