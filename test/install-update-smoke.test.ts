import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSync } from 'tar';
import { expect, it } from 'vitest';

const repo = fileURLToPath(new URL('..', import.meta.url));
const registry = 'https://registry.npmjs.org';
const metadataUrl = `${registry}/%40ashlr%2Fphantom/latest`;
const installed = '1.2.9';
const candidate = '1.2.10';
const tarballUrl = `${registry}/@ashlr/phantom/-/phantom-${candidate}.tgz`;

it.skipIf(process.platform === 'win32')('installs and updates phm from a disposable POSIX release layout', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'phantom-install-update-')));
  try {
    const tools = join(home, 'tools');
    const base = join(home, '.local/share/ashlr');
    const release = join(base, 'releases/original');
    const current = join(base, 'current');
    const bins = join(home, '.local/bin');
    const phm = join(bins, 'phm');
    const ashlr = join(bins, 'ashlr');
    const archive = join(home, 'candidate.tgz');
    const metadata = join(home, 'metadata.json');
    const requests = join(home, 'requests.log');
    const preload = join(home, 'registry.cjs');
    const packageDir = join(home, 'package');
    const stagePackage = (dir: string, version: string, entrypoint: string) => {
      mkdirSync(join(dir, 'bin'), { recursive: true });
      mkdirSync(join(dir, 'dist/cli'), { recursive: true });
      copyFileSync(join(repo, 'bin/ashlr'), join(dir, 'bin/ashlr'));
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', type: 'module', version }));
      writeFileSync(join(dir, 'dist/cli/index.js'), entrypoint);
    };
    // The initial launcher's CLI runs the repository source with the installed
    // package identity. The candidate needs only the version command for smoke.
    stagePackage(release, installed, "import '../../src/cli/index.ts';\n");
    stagePackage(packageDir, candidate, `
import { createRequire } from 'node:module';
if (process.argv[2] !== '--version') process.exit(2);
console.log(createRequire(import.meta.url)('../../package.json').version);
`);
    symlinkSync(join(repo, 'src'), join(release, 'src'));
    symlinkSync(join(repo, 'node_modules'), join(release, 'node_modules'));
    symlinkSync(release, current);
    copyFileSync(join(repo, 'install.sh'), join(release, 'install.sh'));
    createSync({ file: archive, cwd: home, gzip: true }, ['package']);
    const integrity = (bytes: Buffer | string) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const checksum = integrity(readFileSync(archive));

    mkdirSync(tools);
    symlinkSync(process.execPath, join(tools, 'node'));
    const tool = (name: string, code: string) => writeFileSync(join(tools, name), `#!/bin/sh\n${code}\n`, { mode: 0o755 });
    tool('npm', `case "$*" in
  "install --silent"|"run build --silent") exit 0 ;;
  *) exit 2 ;;
esac`);
    tool('launchctl', `case "$1" in
  print|list) echo "Could not find service" >&2; exit 1 ;;
  *) exit 2 ;;
esac`);
    tool('systemctl', `case "$*" in
  "--user is-active ashlr-daemon") echo inactive; exit 3 ;;
  "--user is-enabled ashlr-daemon") echo not-found; exit 1 ;;
  *) exit 2 ;;
esac`);
    tool('gh', `case "$1" in
  --version) exit 0 ;;
  attestation) [ "$2" = verify ] && [ -f "$3" ] && [ "$4 $5 $6 $7" = "--repo ashlrai/phantom --hostname github.com" ] ;;
  *) exit 2 ;;
esac`);

    // All registry reads stay in this process. Unrecognized URLs fail closed.
    writeFileSync(preload, `
const { appendFileSync, readFileSync } = require('node:fs');
globalThis.fetch = async (url, options) => {
  if (options.credentials !== 'omit' || options.redirect !== 'error') throw new Error('Unsafe registry request');
  appendFileSync(${JSON.stringify(requests)}, url + '\\n');
  if (url === ${JSON.stringify(metadataUrl)}) return new Response(readFileSync(${JSON.stringify(metadata)}));
  if (url === ${JSON.stringify(tarballUrl)}) return new Response(readFileSync(${JSON.stringify(archive)}));
  throw new Error('Unexpected registry URL');
};
`);
    const run = (command: string, args: string[]) => spawnSync(command, args, {
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: `${tools}:${bins}:/usr/bin:/bin`,
        NODE_OPTIONS: `--preserve-symlinks --import=${import.meta.resolve('tsx')} --require="${preload}"` },
      encoding: 'utf8', timeout: 10_000,
    });
    const succeeded = (command: string, ...args: string[]) => {
      const result = run(command, args);
      expect(result.status, `${command} ${args.join(' ')}: ${result.error ?? ''}\n${result.stderr}\n${result.stdout}`).toBe(0);
      return result.stdout.trim();
    };
    const update = (version: string, digest = checksum, args = ['--json']) => {
      const tarball = `${registry}/@ashlr/phantom/-/phantom-${version}.tgz`;
      writeFileSync(metadata, JSON.stringify({ name: '@ashlr/phantom', version, dist: { tarball, integrity: digest } }));
      writeFileSync(requests, '');
      return run(phm, ['update', ...args]);
    };
    const unchanged = () => {
      expect(readlinkSync(current)).toBe(release);
      expect(readlinkSync(phm)).toBe(join(release, 'bin/ashlr'));
      expect(readlinkSync(ashlr)).toBe(join(release, 'bin/ashlr'));
    };
    succeeded('/bin/bash', join(release, 'install.sh'));
    unchanged();
    expect(succeeded(phm, '--version')).toBe(installed);
    succeeded('/bin/bash', join(release, 'install.sh'));
    unchanged();

    const upToDate = update(installed);
    expect(upToDate.status, upToDate.stdout + upToDate.stderr).toBe(0);
    expect(JSON.parse(upToDate.stdout)).toMatchObject({ from: installed, to: installed, updated: false, error: null });
    expect(readFileSync(requests, 'utf8')).toBe(`${metadataUrl}\n`);

    const downgrade = update('1.2.8');
    expect(downgrade.status, downgrade.stdout + downgrade.stderr).toBe(1);
    expect(JSON.parse(downgrade.stdout)).toMatchObject({ updated: false, error: expect.stringContaining('Release downgrade refused') });
    expect(readFileSync(requests, 'utf8')).toBe(`${metadataUrl}\n`);
    unchanged();

    const corrupt = update(candidate, integrity('wrong bytes'), []);
    expect(corrupt.status, corrupt.stdout + corrupt.stderr).toBe(1);
    expect(corrupt.stdout.trim()).toBe('Release integrity verification failed');
    expect(readFileSync(requests, 'utf8')).toBe(`${metadataUrl}\n${tarballUrl}\n`);
    unchanged();
    expect(succeeded(phm, '--version')).toBe(installed);

    const upgraded = update(candidate);
    expect(upgraded.status, upgraded.stdout + upgraded.stderr).toBe(0);
    expect(JSON.parse(upgraded.stdout)).toMatchObject({ from: installed, to: candidate, updated: true, verified: true, attestation: 'verified' });
    expect(succeeded(phm, '--version')).toBe(candidate);
    expect(succeeded(ashlr, '--version')).toBe(candidate);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
