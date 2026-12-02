import { describe, expect, it } from 'vitest';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { custodyPackagePreflight, runCustodyPackageCheck, selectChangedFiles } from '../scripts/verify-changed.mjs';

describe('selectChangedFiles custody package coverage', () => {
  it('selects manifest, Sources and Tests inputs including deletions', () => {
    const selection = selectChangedFiles(
      [
        'tools/custody/Package.swift',
        'tools/custody/Sources/CustodyCore/GrantContract.swift',
        'tools/custody/Sources/ashlr-custody/main.swift',
        'tools/custody/Tests/CustodyCoreTests/StrictJSONTests.swift',
        'tools/custody/Sources/CustodyCore/Gone.swift',
      ],
      [
        'tools/custody/Package.swift',
        'tools/custody/Sources/CustodyCore/GrantContract.swift',
        'tools/custody/Sources/ashlr-custody/main.swift',
        'tools/custody/Tests/CustodyCoreTests/StrictJSONTests.swift',
      ],
    );
    expect(selection.custodyPackageFiles).toEqual([
      'tools/custody/Package.swift',
      'tools/custody/Sources/CustodyCore/Gone.swift',
      'tools/custody/Sources/CustodyCore/GrantContract.swift',
      'tools/custody/Sources/ashlr-custody/main.swift',
      'tools/custody/Tests/CustodyCoreTests/StrictJSONTests.swift',
    ]);
  });

  it('skips custody paths that are not package inputs', () => {
    const selection = selectChangedFiles(
      [
        'tools/custody/.gitignore',
        'tools/custody/README.md',
        'tools/desktop-operator/main.swift',
        'tools/custody-other/Package.swift',
        'src/core/x.ts',
      ],
      [
        'tools/custody/.gitignore',
        'tools/custody/README.md',
        'tools/desktop-operator/main.swift',
        'tools/custody-other/Package.swift',
        'src/core/x.ts',
      ],
    );
    expect(selection.custodyPackageFiles).toEqual([]);
  });
});

describe('custodyPackagePreflight', () => {
  const okSpawn = () => ({ status: 0, stdout: 'Apple Swift version 6.2.3', stderr: '', error: undefined, signal: null });
  const manifest = () => true;

  it('is ok on macOS with the manifest present and a working swift driver', () => {
    const calls: string[][] = [];
    const spawn = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return okSpawn();
    };
    const preflight = custodyPackagePreflight('/repo', spawn as never, 'darwin', manifest as never);
    expect(preflight.ok).toBe(true);
    expect(calls).toEqual([['swift', '--version']]);
  });

  it('skips off macOS without probing the toolchain', () => {
    let probed = false;
    const spawn = () => {
      probed = true;
      return okSpawn();
    };
    const preflight = custodyPackagePreflight('/repo', spawn as never, 'linux', manifest as never);
    expect(preflight.ok).toBe(false);
    expect(preflight.reason).toContain('macOS');
    expect(probed).toBe(false);
  });

  it('skips when the package manifest is absent', () => {
    let probed = false;
    const spawn = () => {
      probed = true;
      return okSpawn();
    };
    const preflight = custodyPackagePreflight('/repo', spawn as never, 'darwin', (() => false) as never);
    expect(preflight.ok).toBe(false);
    expect(preflight.reason).toContain('Package.swift');
    expect(probed).toBe(false);
  });

  it('fails closed when the swift driver errors, is killed, or exits non-zero', () => {
    for (const result of [
      { status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null },
      { status: null, stdout: '', stderr: '', error: undefined, signal: 'SIGTERM' },
      { status: 1, stdout: '', stderr: 'no toolchain', error: undefined, signal: null },
    ]) {
      const spawn = () => result;
      const preflight = custodyPackagePreflight('/repo', spawn as never, 'darwin', manifest as never);
      expect(preflight.ok).toBe(false);
      expect(preflight).toHaveProperty('reason');
    }
  });
});

describe('runCustodyPackageCheck', () => {
  it('builds the package and its test bundle through the swift driver from the repo root', () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      return { status: 0, stdout: 'Build complete!', stderr: '', error: undefined, signal: null };
    };
    expect(runCustodyPackageCheck('/repo', spawn as never)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('swift');
    expect(calls[0]!.args).toEqual(['build', '--package-path', 'tools/custody', '--build-tests']);
    expect(calls[0]!.opts.cwd).toBe('/repo');
    expect(calls[0]!.opts.timeout).toBe(600000);
  });

  it('returns false and surfaces stderr on a non-zero swift build', () => {
    const spawn = () => ({
      status: 1,
      stdout: '',
      stderr: 'error: cannot find type \'Foo\' in scope',
      error: undefined,
      signal: null,
    });
    expect(runCustodyPackageCheck('/repo', spawn as never)).toBe(false);
  });

  it('returns false when the build times out', () => {
    const spawn = () => ({
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('spawnSync swift ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      signal: 'SIGKILL',
    });
    expect(runCustodyPackageCheck('/repo', spawn as never)).toBe(false);
  });

  it('returns false when swift cannot be spawned', () => {
    const spawn = () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT'), signal: null });
    expect(runCustodyPackageCheck('/repo', spawn as never)).toBe(false);
  });

  it('compiles the real custody package when a macOS toolchain exists', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    if (!custodyPackagePreflight(root).ok) return;
    // Compile-only by design: `swift test` executes suites that assert
    // live Keychain/Security behavior whose verdict differs by host OS
    // and SDK, so test execution stays with custody.yml's pinned lane.
    // A cold build can take a minute on CI.
    expect(runCustodyPackageCheck(root)).toBe(true);
  }, 180_000);
});
