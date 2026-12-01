import { describe, expect, it } from 'vitest';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';
import {
  selectChangedFiles,
  vitestPreflight,
} from '../scripts/verify-changed.mjs';

const REALIO_MEMBER = REAL_IO_TEST_FILES[0]!;
const SERIAL_MEMBER = SERIAL_CPU_TEST_FILES[0]!;

describe('selectChangedFiles changedUnitTestFiles', () => {
  it('collects every existing .test.ts file under test/ at any depth', () => {
    for (const path of [
      'test/foo.test.ts',
      'test/bar/baz.test.ts',
      'test/mcp/deep/nested.test.ts',
      'test/contracts/cli-json.test.ts',
      'test/setup/home.test.ts',
    ]) {
      expect(selectChangedFiles([path], [path]).changedUnitTestFiles).toEqual([path]);
    }
  });

  it('excludes the real-I/O and serial-CPU lane members — they stay with Merge Gate', () => {
    expect(REALIO_MEMBER.startsWith('test/')).toBe(true);
    expect(SERIAL_MEMBER.startsWith('test/')).toBe(true);
    const selection = selectChangedFiles([REALIO_MEMBER, SERIAL_MEMBER, 'test/unit.test.ts'],
      [REALIO_MEMBER, SERIAL_MEMBER, 'test/unit.test.ts']);
    expect(selection.changedUnitTestFiles).toEqual(['test/unit.test.ts']);
  });

  it('skips non-.test.ts files, other trees and near-miss prefixes', () => {
    for (const path of [
      'test/foo.test.tsx', 'test/foo.test.mts', 'test/foo.test.cts',
      'test/foo.test.js', 'test/helpers/helper.ts', 'test/README.md',
      'test/foo.spec.ts', 'src/core/x.test.ts', 'scripts/x.test.ts',
      'contest/x.test.ts', 'testing/x.test.ts', 'test',
    ]) {
      expect(selectChangedFiles([path], [path]).changedUnitTestFiles).toEqual([]);
    }
  });

  it('drops deleted test files — there is no file left to run', () => {
    expect(selectChangedFiles(['test/gone.test.ts'], []).changedUnitTestFiles).toEqual([]);
    expect(selectChangedFiles(['test/gone.test.ts', 'test/live.test.ts'], ['test/live.test.ts']).changedUnitTestFiles)
      .toEqual(['test/live.test.ts']);
  });

  it('sorts and dedupes the file list for a deterministic runner command line', () => {
    const selection = selectChangedFiles(
      ['test/b.test.ts', 'test/a.test.ts', 'test/b.test.ts'],
      ['test/a.test.ts', 'test/b.test.ts'],
    );
    expect(selection.changedUnitTestFiles).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });
});

describe('vitestPreflight', () => {
  it('is ok when node_modules/vitest/vitest.mjs exists', () => {
    const exists = (path: string) => path.endsWith('node_modules/vitest/vitest.mjs');
    expect(vitestPreflight('/repo', exists)).toEqual({ ok: true });
  });

  it('reports the npm ci remedy when the vitest binary is absent', () => {
    const exists = () => false;
    const preflight = vitestPreflight('/repo', exists);
    expect(preflight.ok).toBe(false);
    expect(preflight.reason).toContain('node_modules/vitest/vitest.mjs');
    expect(preflight.reason).toContain('npm ci');
  });
});
