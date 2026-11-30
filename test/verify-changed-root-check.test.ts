import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  parserPackagePreflight,
  runRootTypecheck,
  selectChangedFiles,
} from '../scripts/verify-changed.mjs';

const repoRoot = process.cwd();

describe('selectChangedFiles root coverage', () => {
  it('collects every existing .ts-family file at the repository root', () => {
    for (const path of [
      'vitest.config.ts', 'vitest.config.web.ts',
      'vitest.config.engineering-performance.ts', 'vitest.config.mock-compat.ts',
      'vite.config.web.ts', 'vitest.config.new-lane.mts', 'helper.cts',
    ]) {
      expect(selectChangedFiles([path], [path]).rootTypecheckFiles).toEqual([path]);
    }
  });

  it('skips nested .ts files, other trees and non-TypeScript root files', () => {
    for (const path of [
      'test/x.test.ts', 'src/core/x.ts', 'scripts/x.ts', 'contrib/router/x.ts',
      'examples/x.ts', 'benchmarks/x.ts', 'desktop/x.ts', 'src/web-ui/x.ts',
      'vitest.config.coverage.mjs', 'eslint.config.js', 'package.json',
      'docs/x.md', './vitest.config.ts',
    ]) {
      expect(selectChangedFiles([path], [path]).rootTypecheckFiles).toEqual([]);
    }
  });

  it('drops deleted root files — there is no file left to check', () => {
    expect(selectChangedFiles(['vitest.config.gone.ts'], []).rootTypecheckFiles).toEqual([]);
    expect(selectChangedFiles(['vitest.config.gone.ts', 'vitest.config.ts'], ['vitest.config.ts']).rootTypecheckFiles)
      .toEqual(['vitest.config.ts']);
  });

  it('sorts and dedupes the file list for a deterministic tsc command line', () => {
    const selection = selectChangedFiles(
      ['vitest.config.web.ts', 'vite.config.web.ts', 'vitest.config.web.ts'],
      ['vitest.config.web.ts', 'vite.config.web.ts'],
    );
    expect(selection.rootTypecheckFiles).toEqual(['vite.config.web.ts', 'vitest.config.web.ts']);
  });
});

describe('runRootTypecheck', () => {
  it('runs one tsc file-list check with the shared flags plus interop, jsx and the shim root', () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(runRootTypecheck('/repo', ['vitest.config.web.ts', 'vite.config.web.ts'], spawn as never)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      '--max-old-space-size=4096',
      'node_modules/typescript/bin/tsc',
      '--noEmit', '--module', 'NodeNext', '--moduleResolution', 'NodeNext',
      '--target', 'ES2022', '--strict', '--skipLibCheck', '--esModuleInterop',
      '--jsx', 'react-jsx',
      'test/untyped-js-imports.d.ts', 'vitest.config.web.ts', 'vite.config.web.ts',
    ]);
    expect(calls[0]!.opts.cwd).toBe('/repo');
  });

  it('passes when tsc reports diagnostics only in unchanged files', () => {
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => { logs.push(String(msg)); });
    try {
      const spawn = () => ({
        status: 1, error: undefined, signal: null,
        stdout: [
          'vitest.config.stale.ts(3,1): error TS2322: Type string is not assignable to type number.',
          'src/core/unchanged.ts(9,9): error TS2304: Cannot find name \'missing\'.',
        ].join('\n'),
        stderr: '',
      });
      expect(runRootTypecheck('/repo', ['vitest.config.live.ts'], spawn as never)).toBe(true);
      expect(logs.some((line) => line.includes('WARN root typecheck'))).toBe(true);
      expect(logs.some((line) => line.includes('2 pre-existing diagnostic(s)'))).toBe(true);
      expect(logs.at(-1)).toBe('PASS root typecheck');
    } finally {
      log.mockRestore();
    }
  });

  it('fails and prints only the changed-file diagnostics when tsc reports errors in them', () => {
    const logs: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((msg?: unknown) => { logs.push(String(msg)); });
    try {
      const spawn = () => ({
        status: 1, error: undefined, signal: null,
        stdout: [
          'vitest.config.stale.ts(3,1): error TS2322: Type string is not assignable to type number.',
          'vite.config.web.ts(7,2): error TS2339: Property \'nope\' does not exist on type \'Foo\'.',
        ].join('\n'),
        stderr: '',
      });
      expect(runRootTypecheck('/repo', ['vite.config.web.ts'], spawn as never)).toBe(false);
      expect(logs).toContain("vite.config.web.ts(7,2): error TS2339: Property 'nope' does not exist on type 'Foo'.");
      expect(logs.some((line) => line.includes('vitest.config.stale.ts(3,1)'))).toBe(false);
      expect(logs.at(-1)).toBe('FAIL root typecheck');
    } finally {
      log.mockRestore();
    }
  });

  it('fails on a non-zero tsc result with no parseable diagnostics', () => {
    const spawn = () => ({
      status: 1, error: undefined, signal: null,
      stdout: "error TS5023: Unknown compiler option '--bogus'.",
      stderr: '',
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runRootTypecheck('/repo', ['vitest.config.ts'], spawn as never)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it('returns false when tsc cannot be spawned or is killed', () => {
    const spawn = () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runRootTypecheck('/repo', ['vitest.config.ts'], spawn as never)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it('type-checks a real clean root config and rejects a real type error when typescript exists', () => {
    if (!parserPackagePreflight(repoRoot, 'typescript').ok) return;
    // A shipped root config with no recorded type errors: the check must pass it.
    expect(runRootTypecheck(repoRoot, ['vitest.config.mock-compat.ts'])).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'verify-root-bad-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bad = join(root, 'bad.ts');
      writeFileSync(bad, 'const answer: number = "not a number";\n');
      expect(runRootTypecheck(repoRoot, [bad])).toBe(false);
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180000);
});
