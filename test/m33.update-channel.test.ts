/**
 * M33 — `ashlr update` channel awareness (src/cli/update.ts detectChannel).
 *
 * Whole command contracts use mocked npm/service operations; no network or
 * installation occurs. The running package keeps its finite identity.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import { sep } from 'node:path';
import { homedir } from 'node:os';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), read: vi.fn(), service: vi.fn(), dashboard: vi.fn(), authorize: vi.fn(), fetch: vi.fn() }));
vi.mock('../src/core/integrations/secrets.js', async () => ({ ...await vi.importActual<typeof import('../src/core/integrations/secrets.js')>('../src/core/integrations/secrets.js'), credentialSpawnSync: mocks.spawn }));
vi.mock('node:fs', async () => ({ ...await vi.importActual<typeof import('node:fs')>('node:fs'), readFileSync: mocks.read }));
vi.mock('../src/core/daemon/service.js', () => ({ serviceStatus: mocks.service }));
vi.mock('../src/cli/dashboard.js', () => ({ queryServeService: mocks.dashboard }));
vi.mock('../src/core/daemon/service-install-authority.js', () => ({ assertResidentServiceInstallAuthorized: mocks.authorize }));

import { cmdUpdate, detectChannel, resolveNpmUpdateIdentity } from '../src/cli/update.js';

let output = '';
let errors = '';

beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  output = ''; errors = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { output += String(chunk); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { errors += String(chunk); return true; });
  mocks.read.mockReturnValue(JSON.stringify({ name: '@ashlr/hub', version: '3.25.3' }));
  mocks.service.mockReturnValue({ running: false, registrationState: 'absent' });
  mocks.dashboard.mockReturnValue({ running: false, registrationState: 'absent' });
  mocks.authorize.mockImplementation(() => { throw new Error('service mutation refused'); });
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.fetch.mockImplementation(async (url: string) => new Response(JSON.stringify({
    name: decodeURIComponent(new URL(url).pathname.split('/')[1]!), version: '3.25.4',
  })));
  mocks.spawn.mockImplementation((command: string, args: string[]) => {
    if (command === 'npm' && args[0] === 'install') return { status: 0, stdout: '' };
    throw new Error('unexpected subprocess');
  });
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('detectChannel', () => {
  it('routes the per-user release layout through the release updater', () => {
    expect(detectChannel(pathToFileURL(`${homedir()}/.local/share/ashlr/releases/releaserelease/dist/cli/update.js`).href)).toBe('release');
  });
  it('reports git for a repo checkout path', () => {
    const url = pathToFileURL(['', 'Users', 'dev', 'ashlr-hub', 'dist', 'cli', 'update.js'].join(sep)).href;
    expect(detectChannel(url)).toBe('git');
  });

  it('reports npm for a node_modules install (global or local)', () => {
    const globalUrl = pathToFileURL(
      ['', 'usr', 'local', 'lib', 'node_modules', '@ashlr', 'hub', 'dist', 'cli', 'update.js'].join(sep),
    ).href;
    expect(detectChannel(globalUrl)).toBe('npm');

    const localUrl = pathToFileURL(
      ['', 'Users', 'dev', 'proj', 'node_modules', '@ashlr', 'hub', 'dist', 'cli', 'update.js'].join(sep),
    ).href;
    expect(detectChannel(localUrl)).toBe('npm');
  });

  it('defaults to this module location (a git checkout in the test env)', () => {
    expect(detectChannel()).toBe('git');
  });

  it('detects canonical global and local installs without changing the channel', () => {
    for (const prefix of [['', 'usr', 'local', 'lib'], ['', 'Users', 'dev', 'proj']]) {
      expect(detectChannel(pathToFileURL([...prefix, 'node_modules', '@ashlr', 'phantom', 'dist', 'cli', 'update.js'].join(sep)).href)).toBe('npm');
    }
  });
});

describe('closed npm package identity', () => {
  it.each(['hub', 'phantom'])('accepts the matching %s installed namespace', leaf => {
    const name = `@ashlr/${leaf}`;
    const identity = resolveNpmUpdateIdentity({ name, version: '3.25.3' }, ['', 'usr', 'lib', 'node_modules', '@ashlr', leaf].join(sep));
    expect(identity.profile.packageName).toBe(name);
    expect(identity.version).toBe('3.25.3');
    expect(identity.profile.binName).toBe('ashlr');
  });

  it.each(['hub', 'phantom'])('accepts an explicit npm channel from an owned %s source package', leaf => {
    expect(resolveNpmUpdateIdentity({ name: `@ashlr/${leaf}` }, ['', 'work', 'checkout'].join(sep)).version).toBeNull();
  });

  it.each([null, [], {}, { name: 'phantom' }, { name: '@other/phantom' }, { name: '@ashlr/hub@latest' }, Object.create({ name: '@ashlr/hub' })])('refuses unsupported metadata %#', metadata => {
    expect(() => resolveNpmUpdateIdentity(metadata, ['', 'work', 'checkout'].join(sep))).toThrow();
  });

  it.each([
    ['@ashlr/hub', ['@ashlr', 'phantom']], ['@ashlr/phantom', ['@ashlr', 'hub']],
    ['@ashlr/phantom', ['@other', 'phantom']], ['@ashlr/hub', ['@ashlr', 'hub', 'nested']],
  ])('refuses a mixed installed package tuple %#', (name, suffix) => {
    expect(() => resolveNpmUpdateIdentity({ name }, ['', 'work', 'node_modules', ...suffix].join(sep))).toThrow();
  });
});

describe('npm channel command fidelity', () => {
  it('emits one JSON result after installation', async () => {
    expect(await cmdUpdate(['--channel', 'npm', '--yes', '--json'])).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ updated: true, versionLatest: '3.25.4' });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });
  it('shows phm update as primary help with the compatible alias and no effects', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(line => { lines.push(String(line)); });
    expect(await cmdUpdate(['--help'])).toBe(0);
    expect(lines.join('\n')).toContain('phm update');
    expect(lines.join('\n')).toContain('Compatible alias: ashlr update');
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.service).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(['@ashlr/hub', '@ashlr/phantom'])('checks only the running %s package', async name => {
    mocks.read.mockReturnValue(JSON.stringify({ name, version: '3.25.3' }));
    expect(await cmdUpdate(['--channel', 'npm', '--check', '--json', '--yes'])).toBe(0);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
      expect.objectContaining({ credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) }));
    expect(JSON.parse(output)).toMatchObject({ updated: false, versionLocal: '3.25.3', versionLatest: '3.25.4' });
    expect(mocks.service).not.toHaveBeenCalled();
  });

  it.each(['@ashlr/hub', '@ashlr/phantom'])('prints %s advice without confirmation or installing', async name => {
    mocks.read.mockReturnValue(JSON.stringify({ name, version: '3.25.3' }));
    expect(await cmdUpdate(['--channel', 'npm'])).toBe(0);
    expect(output).toContain(`npm install -g ${name}@latest`);
    expect(output).toContain('phm update --yes');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['@ashlr/hub', '@ashlr/phantom'])('installs only %s with explicit confirmation and a fresh identity', async name => {
    mocks.read.mockReturnValue(JSON.stringify({ name, version: '3.25.3' }));
    expect(await cmdUpdate(['--channel', 'npm', '--yes'])).toBe(0);
    expect(mocks.spawn.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['npm', ['install', '-g', `${name}@3.25.4`]],
    ]);
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({ timeout: 300_000, stdio: 'inherit' });
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it.each(['@ashlr/hub', '@ashlr/phantom'])('keeps %s up-to-date checks read-only', async name => {
    mocks.read.mockReturnValue(JSON.stringify({ name, version: '3.25.4' }));
    expect(await cmdUpdate(['--channel', 'npm', '--yes', '--json'])).toBe(0);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output)).toMatchObject({ upToDate: true, updated: false });
  });

  it('keeps a newer installed npm version when latest points to an older release', async () => {
    mocks.read.mockReturnValue(JSON.stringify({ name: '@ashlr/phantom', version: '3.25.10' }));
    expect(await cmdUpdate(['--channel', 'npm', '--yes', '--json'])).toBe(0);
    expect(JSON.parse(output)).toMatchObject({
      upToDate: true, updated: false, message: 'installed version 3.25.10 is newer than the registry version 3.25.4',
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('keeps an offline registry unknown and never installs', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await cmdUpdate(['--channel', 'npm', '--yes', '--json'])).toBe(0);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output)).toMatchObject({ versionLatest: null, upToDate: null, updated: false,
      message: expect.stringContaining('npm ping --registry https://registry.npmjs.org') });
  });

  it('reports unusable release metadata without blaming the connection', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response('{}'));
    expect(await cmdUpdate(['--channel', 'npm', '--check'])).toBe(0);
    expect(output).toContain('npm did not return a usable release version');
    expect(output).toContain('npm view @ashlr/hub@latest version --registry https://registry.npmjs.org');
    expect(output).not.toContain('registry unreachable');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each(['not JSON', 'null', '[]', '{}', '{"name":"@other/phantom"}'])('refuses invalid own metadata before any effect %#', async raw => {
    mocks.read.mockReturnValue(raw);
    expect(await cmdUpdate(['--channel', 'npm', '--yes', '--json'])).toBe(1);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.service).not.toHaveBeenCalled();
    expect(mocks.dashboard).not.toHaveBeenCalled();
    expect(JSON.parse(output)).toMatchObject({ updated: false, error: 'npm-package-identity-unavailable' });
    expect(errors).not.toContain(raw);
  });

  it('refuses unreadable metadata before provider or install calls', async () => {
    mocks.read.mockImplementation(() => { throw new Error('private path detail'); });
    expect(await cmdUpdate(['--channel', 'npm', '--check', '--json'])).toBe(1);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(errors).not.toContain('private path detail');
  });

  it.each([
    { name: '@ashlr/phantom', version: '3.25.3' }, { name: '@ashlr/hub', version: '3.25.4' },
    { name: '@other/phantom', version: '3.25.3' },
  ])('refuses metadata drift after checking but before installing %#', async changed => {
    mocks.read.mockReturnValueOnce(JSON.stringify({ name: '@ashlr/hub', version: '3.25.3' })).mockReturnValueOnce(JSON.stringify(changed));
    expect(await cmdUpdate(['--channel', 'npm', '--yes'])).toBe(1);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(output).toContain('package identity is unsupported, inconsistent or changed');
  });

  it('preserves the existing service mutation restriction before npm contact', async () => {
    mocks.service.mockReturnValue({ running: true, registrationState: 'present' });
    expect(await cmdUpdate(['--channel', 'npm', '--yes'])).toBe(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.authorize).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
