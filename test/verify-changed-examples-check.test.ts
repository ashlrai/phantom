import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  parserPackagePreflight,
  runExamplesTypecheck,
  selectChangedFiles,
} from '../scripts/verify-changed.mjs';

const repoRoot = process.cwd();

describe('selectChangedFiles examples coverage', () => {
  it('collects every existing .ts-family file under examples/ and benchmarks/', () => {
    for (const path of [
      'examples/agents/job-batch-status.ts', 'examples/channel-host.ts',
      'examples/plugins/org-scaffold/index.ts', 'examples/upgrade/m202.ts',
      'examples/harness-refresh/probe.mts', 'benchmarks/terra-eval.d.mts',
      'benchmarks/resource-engineering-responsiveness.test.ts',
    ]) {
      expect(selectChangedFiles([path], [path]).examplesTypecheckFiles).toEqual([path]);
    }
  });

  it('skips the self-toolchained universe-site subtree, other trees and near-miss prefixes', () => {
    for (const path of [
      'examples/universe-site/app/page.tsx', 'examples/universe-site/test/replay.test.tsx',
      'examples/agents/job-batch-status.js', 'examples/README.md',
      'src/core/x.ts', 'scripts/x.ts', 'test/x.test.ts', 'contrib/router/x.ts',
      'docs/x.md', 'examples-x.ts', 'benchmarks-x.ts', 'examples', 'benchmarks',
    ]) {
      expect(selectChangedFiles([path], [path]).examplesTypecheckFiles).toEqual([]);
    }
  });

  it('drops deleted files — there is no file left to check', () => {
    expect(selectChangedFiles(['examples/agents/gone.ts'], []).examplesTypecheckFiles).toEqual([]);
    expect(selectChangedFiles(['examples/agents/gone.ts', 'benchmarks/live.ts'], ['benchmarks/live.ts']).examplesTypecheckFiles)
      .toEqual(['benchmarks/live.ts']);
  });

  it('sorts and dedupes the file list for a deterministic tsc command line', () => {
    const selection = selectChangedFiles(
      ['examples/b.ts', 'benchmarks/a.ts', 'examples/b.ts'],
      ['examples/b.ts', 'benchmarks/a.ts'],
    );
    expect(selection.examplesTypecheckFiles).toEqual(['benchmarks/a.ts', 'examples/b.ts']);
  });
});

describe('runExamplesTypecheck', () => {
  it('runs one tsc file-list check with the shared flags plus interop, jsx and the shim root', () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    };
    expect(runExamplesTypecheck('/repo', ['examples/b.ts', 'benchmarks/a.ts'], spawn as never)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      '--max-old-space-size=4096',
      'node_modules/typescript/bin/tsc',
      '--noEmit', '--module', 'NodeNext', '--moduleResolution', 'NodeNext',
      '--target', 'ES2022', '--strict', '--skipLibCheck', '--esModuleInterop',
      '--jsx', 'react-jsx',
      'test/untyped-js-imports.d.ts', 'examples/b.ts', 'benchmarks/a.ts',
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
          'examples/agents/stale.ts(3,1): error TS2322: Type string is not assignable to type number.',
          'src/core/unchanged.ts(9,9): error TS2304: Cannot find name \'missing\'.',
        ].join('\n'),
        stderr: '',
      });
      expect(runExamplesTypecheck('/repo', ['examples/a.ts'], spawn as never)).toBe(true);
      expect(logs.some((line) => line.includes('WARN examples typecheck'))).toBe(true);
      expect(logs.some((line) => line.includes('2 pre-existing diagnostic(s)'))).toBe(true);
      expect(logs.at(-1)).toBe('PASS examples typecheck');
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
          'examples/agents/stale.ts(3,1): error TS2322: Type string is not assignable to type number.',
          'benchmarks/bad.ts(7,2): error TS2339: Property \'nope\' does not exist on type \'Foo\'.',
        ].join('\n'),
        stderr: '',
      });
      expect(runExamplesTypecheck('/repo', ['benchmarks/bad.ts'], spawn as never)).toBe(false);
      expect(logs).toContain("benchmarks/bad.ts(7,2): error TS2339: Property 'nope' does not exist on type 'Foo'.");
      expect(logs.some((line) => line.includes('examples/agents/stale.ts(3,1)'))).toBe(false);
      expect(logs.at(-1)).toBe('FAIL examples typecheck');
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
      expect(runExamplesTypecheck('/repo', ['examples/a.ts'], spawn as never)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it('returns false when tsc cannot be spawned or is killed', () => {
    const spawn = () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runExamplesTypecheck('/repo', ['examples/a.ts'], spawn as never)).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it('type-checks a real clean example file and rejects a real type error when typescript exists', () => {
    if (!parserPackagePreflight(repoRoot, 'typescript').ok) return;
    // A shipped example with no recorded type errors: the check must pass it.
    expect(runExamplesTypecheck(repoRoot, ['examples/channel-host.ts'])).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'verify-examples-bad-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bad = join(root, 'bad.ts');
      writeFileSync(bad, 'const answer: number = "not a number";\n');
      expect(runExamplesTypecheck(repoRoot, [bad])).toBe(false);
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180000);
});
