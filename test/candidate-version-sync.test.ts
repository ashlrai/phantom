import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { syncCandidateVersion } from '../scripts/sync-candidate-version.mjs';
import { syncReleaseNotes } from '../scripts/sync-release-notes.mjs';
import { readFacts, synchronize } from '../scripts/site-freshness.mjs';

const roots: string[] = [];
const paths = [
  'package.json', 'package-lock.json', 'desktop/package.json',
  'desktop/src-tauri/tauri.conf.json', 'desktop/src-tauri/Cargo.toml', 'desktop/src-tauri/Cargo.lock',
  'server.json',
  'CHANGELOG.md', '.github/workflows/release.yml',
  'desktop/README.md',
  'README.md', 'docs/QUICKSTART.md',
];
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const json = (root: string, path: string) => JSON.parse(read(root, path));
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'phantom-candidate-version-'));
  roots.push(root);
  mkdirSync(join(root, 'desktop/src-tauri'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'examples'), { recursive: true });
  const putJson = (path: string, value: unknown) => writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
  putJson('package.json', { name: '@ashlr/phantom', version: '3.27.0', dependencies: { unrelated: '3.27.0' } });
  putJson('package-lock.json', { name: '@ashlr/phantom', version: '3.27.0', lockfileVersion: 3, packages: {
    '': { name: '@ashlr/phantom', version: '3.27.0', dependencies: { unrelated: '3.27.0' } },
    'node_modules/unrelated': { version: '3.27.0', integrity: 'preserve-me' },
  } });
  putJson('desktop/package.json', { name: 'ashlr-desktop', version: '3.27.0', devDependencies: { unrelated: '3.27.0' } });
  putJson('desktop/src-tauri/tauri.conf.json', { version: '3.27.0', app: { windows: [
    { label: 'main', url: 'http://127.0.0.1:7777/verse/?v=3.27.0&keep=yes#anchor' },
    { label: 'launch', url: 'index.html' },
  ] }, bundle: { shortDescription: 'Phantom — workbench' } });
  putJson('server.json', { name: 'io.github.ashlrai/phantom', version: '3.27.0', packages: [
    { registryType: 'npm', identifier: '@ashlr/phantom', version: '3.27.0', runtimeHint: 'npx' },
  ] });
  writeFileSync(join(root, 'desktop/src-tauri/Cargo.toml'), '[package]\nname = "ashlr-desktop"\nversion = "3.27.0" # own version\n\n[dependencies]\nunrelated = "3.27.0"\n');
  writeFileSync(join(root, 'desktop/src-tauri/Cargo.lock'), '# Locked dependencies\nversion = 4\n\n[[package]]\nname = "unrelated"\nversion = "3.27.0"\nchecksum = "preserve-me"\n\n[[package]]\nname = "ashlr-desktop"\nversion = "3.27.0"\ndependencies = ["unrelated"]\n');
  writeFileSync(join(root, 'CHANGELOG.md'), '## [3.27.0] — historical published release\n');
  writeFileSync(join(root, '.github/workflows/release.yml'), '# frozen 3.3.2\n');
  writeFileSync(join(root, 'desktop/README.md'), 'This source tree targets version 3.27.0; check canonical release availability and exact matching assets before installation.\n\nThe published 3.27.0 release is historical.\n');
  for (const path of ['README.md', 'docs/QUICKSTART.md']) writeFileSync(join(root, path), 'This source tree targets version 3.27.0; check canonical release availability and exact matching assets before installation.\n\nThe published 3.27.0 release is historical.\n');
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('candidate version synchronization', () => {
  it('refreshes managed site facts after a future release-note and candidate update', () => {
    const root = fixture(); const sourceRoot = join(__dirname, '..');
    // Reuse the real CLI/model/MCP facts without importing or executing them.
    for (const path of ['.mcp.json', 'src/cli/index.ts', 'src/cli/completions.ts', 'src/cli/resources.ts',
      'src/cli/resource-profile.ts', 'src/core/verse/model-windows.ts', 'site/index.html', 'site/ecosystem.html']) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      copyFileSync(join(sourceRoot, path), join(root, path));
    }
    const sourcePackage = json(sourceRoot, 'package.json');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...json(root, 'package.json'), bin: sourcePackage.bin, engines: sourcePackage.engines }, null, 2) + '\n');
    // The generator scans source spelling for flags. Preserve that complete
    // actual inventory in a comment instead of copying the whole application.
    writeFileSync(join(root, 'src/site-fixture-flags.ts'), `// ${[...readFacts(sourceRoot).srcFlags].sort().join(' ')}\n`);
    writeFileSync(join(root, '.release-please-manifest.json'), JSON.stringify({ '.': '3.27.0' }) + '\n');
    const historical = '## [3.27.0] — 2026-10-01\n\nHistorical release notes stay byte-for-byte intact after the future source update.\n';
    const baseline = `# Changelog\n\n## [Unreleased]\n\nUnreleased work stays first.\n\n${historical}`;
    writeFileSync(join(root, 'CHANGELOG.md'), baseline);
    synchronize(root);
    const prose = (text: string) => text.replace(/(<!-- fresh:begin [a-z-]+ -->)[\s\S]*?(<!-- fresh:end -->)/g, '$1$2');
    const beforeProse = ['index.html', 'ecosystem.html'].map(file => prose(read(root, `site/${file}`)));
    const future = '## [3.28.0] — 2026-11-06\n\nThis future source release verifies that notes, candidate metadata and managed site facts stay coherent.\n\n';
    writeFileSync(join(root, 'CHANGELOG.md'), baseline.replace('## [Unreleased]', `${future}## [Unreleased]`));
    // A stale managed freshness block proves the release sync regenerates
    // the markdown surface, not only the site/*.html one it always ran.
    writeFileSync(join(root, 'docs/QUICKSTART.md'), `${read(root, 'docs/QUICKSTART.md')}\n<!-- fresh:begin install-snippet -->\nstale\n<!-- fresh:end -->\n`);
    syncReleaseNotes(root, '3.28.0');
    expect(syncCandidateVersion(root, '3.28.0', { check: true }).matches).toBe(true);
    expect(json(root, '.release-please-manifest.json')).toEqual({ '.': '3.28.0' });
    expect(synchronize(root, { check: true })).toEqual([]);
    // The release sync also regenerated the markdown fresh: block and the
    // site/llms*.txt surface from the new release facts — the drift every
    // release commit used to leave for verify-changed's docs-sync gate.
    const quickstart = read(root, 'docs/QUICKSTART.md');
    expect(quickstart).toContain('Source tree targets `3.28.0`');
    expect(quickstart).toContain('npm install -g @ashlr/phantom@latest');
    expect(quickstart).not.toContain('@ashlr/phantom@3.28.0');
    expect(read(root, 'site/llms-full.txt')).toContain('3.28.0');
    const notes = read(root, 'CHANGELOG.md');
    expect(notes.indexOf('## [Unreleased]')).toBeLessThan(notes.indexOf('## [3.28.0]'));
    expect(notes.endsWith(historical)).toBe(true);
    const html = read(root, 'site/index.html');
    expect(html).toContain('"softwareVersion": "3.28.0"');
    expect(html).toContain('"dateModified": "2026-11-06"');
    expect(['index.html', 'ecosystem.html'].map(file => prose(read(root, `site/${file}`)))).toEqual(beforeProse);
    // The release sync regenerates site/sitemap.xml in the same commit as the
    // rewritten site facts, so a release no longer leaves the sitemap stale.
    const sitemap = read(root, 'site/sitemap.xml');
    expect(sitemap).toContain('<loc>https://verse.ashlr.ai/</loc>');
    expect(sitemap).toContain('<loc>https://verse.ashlr.ai/ecosystem</loc>');
  });

  it('derives only read-only checks from the root and reports CLI drift without editing', () => {
    const root = fixture();
    mkdirSync(join(root, 'scripts'));
    copyFileSync(new URL('../scripts/sync-candidate-version.mjs', import.meta.url), join(root, 'scripts/sync-candidate-version.mjs'));
    expect(syncCandidateVersion(root, undefined, { check: true }).matches).toBe(true);
    const desktop = json(root, 'desktop/package.json'); desktop.version = '3.26.0';
    writeFileSync(join(root, 'desktop/package.json'), `${JSON.stringify(desktop, null, 2)}\n`);
    const before = paths.map((path) => read(root, path));
    const check = spawnSync(process.execPath, [join(root, 'scripts/sync-candidate-version.mjs'), '--check'], { encoding: 'utf8' });
    expect(check.status).toBe(1);
    expect(JSON.parse(check.stdout)).toMatchObject({ version: '3.27.0', check: true, matches: false, changed: ['desktop/package.json'] });
    const missing = spawnSync(process.execPath, [join(root, 'scripts/sync-candidate-version.mjs')], { encoding: 'utf8' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Usage:');
    expect(() => syncCandidateVersion(root, undefined)).toThrow(/canonical release version/);
    expect(paths.map((path) => read(root, path))).toEqual(before);
  }, 5_000);

  it('checks without edits, synchronizes only candidate identities, then checks idempotently', () => {
    const root = fixture();
    const before = paths.map((path) => read(root, path));
    const check = syncCandidateVersion(root, '3.28.0', { check: true });
    expect(check.matches).toBe(false);
    expect(check.changed).toHaveLength(10);
    expect(paths.map((path) => read(root, path))).toEqual(before);
    expect(syncCandidateVersion(root, '3.28.0').changed).toHaveLength(10);
    for (const path of ['package.json', 'package-lock.json', 'desktop/package.json', 'desktop/src-tauri/tauri.conf.json', 'server.json']) {
      expect(json(root, path).version).toBe('3.28.0');
    }
    expect(json(root, 'server.json').packages[0].version).toBe('3.28.0');
    expect(json(root, 'package-lock.json').packages[''].version).toBe('3.28.0');
    expect(json(root, 'package-lock.json').packages['node_modules/unrelated']).toEqual({ version: '3.27.0', integrity: 'preserve-me' });
    expect(json(root, 'package.json').dependencies.unrelated).toBe('3.27.0');
    expect(json(root, 'desktop/package.json').devDependencies.unrelated).toBe('3.27.0');
    const tauri = json(root, 'desktop/src-tauri/tauri.conf.json');
    expect(tauri.app.windows[0].url).toBe('http://127.0.0.1:7777/verse/?v=3.28.0&keep=yes#anchor');
    expect(tauri.app.windows[1].url).toBe('index.html');
    expect(read(root, 'desktop/src-tauri/Cargo.toml')).toContain('version = "3.28.0" # own version');
    expect(read(root, 'desktop/src-tauri/Cargo.toml')).toContain('unrelated = "3.27.0"');
    expect(read(root, 'desktop/src-tauri/Cargo.lock')).toContain('name = "unrelated"\nversion = "3.27.0"\nchecksum = "preserve-me"');
    expect(read(root, 'desktop/src-tauri/Cargo.lock')).toContain('name = "ashlr-desktop"\nversion = "3.28.0"');
    expect(read(root, 'CHANGELOG.md')).toBe(before[7]);
    expect(read(root, '.github/workflows/release.yml')).toBe(before[8]);
    expect(read(root, 'desktop/README.md')).toContain('This source tree targets version 3.28.0;');
    expect(read(root, 'desktop/README.md')).toContain('The published 3.27.0 release is historical.');
    for (const path of ['README.md', 'docs/QUICKSTART.md']) {
      expect(read(root, path)).toContain('This source tree targets version 3.28.0;');
      expect(read(root, path)).toContain('The published 3.27.0 release is historical.');
    }
    const synced = paths.map((path) => read(root, path));
    expect(syncCandidateVersion(root, '3.28.0').changed).toEqual([]);
    expect(syncCandidateVersion(root, '3.28.0', { check: true }).matches).toBe(true);
    expect(paths.map((path) => read(root, path))).toEqual(synced);
  });

  it.each(['v3.28.0', '03.28.0', '3.028.0', '3.28', '3.28.0-rc.1', '3.28.0+build', '3.28.0\n', '', '../3.28.0'])('rejects noncanonical release version %j before writing', (version) => {
    const root = fixture();
    const before = paths.map((path) => read(root, path));
    expect(() => syncCandidateVersion(root, version)).toThrow(/canonical release version/);
    expect(paths.map((path) => read(root, path))).toEqual(before);
  });

  it('refuses ambiguous own Cargo identities before any candidate file is written', () => {
    const root = fixture();
    const lockPath = join(root, 'desktop/src-tauri/Cargo.lock');
    writeFileSync(lockPath, `${read(root, 'desktop/src-tauri/Cargo.lock')}\n[[package]]\nname = "ashlr-desktop"\nversion = "3.27.0"\n`);
    const before = paths.map((path) => read(root, path));
    expect(() => syncCandidateVersion(root, '3.28.0')).toThrow(/one ashlr-desktop entry/);
    expect(paths.map((path) => read(root, path))).toEqual(before);
  });

  it.each(['desktop/README.md', 'README.md', 'docs/QUICKSTART.md'].flatMap((path) => ['missing', 'duplicate'].map((mutation) => [path, mutation])))('refuses %s %s candidate documentation before any metadata is written', (relativePath, mutation) => {
    const root = fixture();
    const path = join(root, relativePath);
    const original = read(root, relativePath);
    writeFileSync(path, mutation === 'missing' ? 'No candidate marker.\n' : `${original}\n${original}`);
    const before = paths.map((file) => read(root, file));
    expect(() => syncCandidateVersion(root, '3.28.0')).toThrow(/candidate documentation/);
    expect(paths.map((file) => read(root, file))).toEqual(before);
  });

  it('refuses wrong package identities and a nonlocal or duplicate version URL without editing', () => {
    for (const mutation of ['identity', 'remote', 'duplicate']) {
      const root = fixture();
      const path = mutation === 'identity' ? 'package.json' : 'desktop/src-tauri/tauri.conf.json';
      const value = json(root, path);
      if (mutation === 'identity') value.name = '@someone/else';
      else value.app.windows[0].url = mutation === 'remote' ? 'https://example.com/verse/?v=3.27.0' : 'http://127.0.0.1:7777/verse/?v=3.27.0&v=3.27.0';
      writeFileSync(join(root, path), `${JSON.stringify(value, null, 2)}\n`);
      const before = paths.map((file) => read(root, file));
      expect(() => syncCandidateVersion(root, '3.28.0')).toThrow();
      expect(paths.map((file) => read(root, file))).toEqual(before);
    }
  });

  it('refuses an MCP registry manifest that is not the Phantom npm package, without editing', () => {
    for (const mutate of [
      (manifest: { name: string }) => { manifest.name = 'io.github.someone/else'; },
      (manifest: { packages: { identifier: string }[] }) => { manifest.packages[0].identifier = '@someone/else'; },
      (manifest: { packages: { registryType: string }[] }) => { manifest.packages[0].registryType = 'oci'; },
    ]) {
      const root = fixture();
      const manifest = json(root, 'server.json');
      mutate(manifest);
      writeFileSync(join(root, 'server.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      const before = paths.map((file) => read(root, file));
      expect(() => syncCandidateVersion(root, '3.28.0')).toThrow(/MCP registry manifest/);
      expect(paths.map((file) => read(root, file))).toEqual(before);
    }
  });
});
