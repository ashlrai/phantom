import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('published author identity and license consistency', () => {
  it('uses the current AshlrAI contact, not the retired domain', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { author: string; license: string };
    expect(pkg.author).toBe('Mason Wyatt <mason@ashlr.ai>');
    const desktop = readFileSync('desktop/src-tauri/Cargo.toml', 'utf8');
    expect(desktop).toContain('Mason Wyatt <mason@ashlr.ai>');
    expect(desktop).not.toContain('evero-consulting.com');
  });

  it('declares MIT consistently across LICENSE, manifests, and CITATION.cff', () => {
    const license = readFileSync('LICENSE', 'utf8');
    expect(license).toMatch(/^MIT License\b/);
    expect(license).toContain('Copyright (c) 2026 AshlrAI, Inc.');

    for (const rel of [
      'package.json',
      'desktop/package.json',
      'src/raycast/package.json',
      'examples/first-verified-change/package.json',
      'examples/universe-site/package.json',
    ]) {
      const manifest = JSON.parse(readFileSync(rel, 'utf8')) as { license?: string };
      expect(manifest.license, rel).toBe('MIT');
    }

    for (const lockRel of [
      'package-lock.json',
      'src/raycast/package-lock.json',
      'examples/universe-site/package-lock.json',
    ]) {
      const lock = JSON.parse(readFileSync(lockRel, 'utf8')) as {
        packages?: Record<string, { license?: string }>;
      };
      expect(lock.packages?.['']?.license, lockRel).toBe('MIT');
    }

    expect(readFileSync('desktop/src-tauri/Cargo.toml', 'utf8')).toMatch(/^license\s*=\s*"MIT"$/m);
    expect(readFileSync('CITATION.cff', 'utf8')).toMatch(/^license:\s*MIT$/m);
    const contributing = readFileSync('CONTRIBUTING.md', 'utf8');
    expect(contributing).toContain('[MIT License](LICENSE)');
    const readme = readFileSync('README.md', 'utf8');
    expect(readme).toContain('[![License: MIT](https://img.shields.io/github/license/ashlrai/phantom)](LICENSE)');
    expect(readme).toContain('MIT. See [LICENSE](LICENSE).');
    expect(readFileSync('site/index.html', 'utf8')).toContain(
      '"license": "https://github.com/ashlrai/phantom/blob/master/LICENSE"',
    );
    expect(readFileSync('docs/FAQ.md', 'utf8')).toContain('MIT. See [LICENSE](../LICENSE).');
    expect(readFileSync('examples/universe-site/app/seo.ts', 'utf8')).toContain("'/blob/master/LICENSE'");
  });

  it('matches the desktop bundle and About menu copyright holder to LICENSE', () => {
    const tauriConf = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8')) as {
      bundle?: { copyright?: string };
    };
    expect(tauriConf.bundle?.copyright).toBe('Copyright © 2026 AshlrAI, Inc.');
    expect(tauriConf.bundle?.copyright).not.toContain('Evero Consulting');

    const appMenu = readFileSync('desktop/src-tauri/src/app_menu.rs', 'utf8');
    expect(appMenu).toContain('Copyright © 2026 AshlrAI, Inc.');
    expect(appMenu).not.toContain('Evero Consulting');
  });

  it('ships the root MIT notice with first-party Phantom artwork', () => {
    const license = readFileSync('LICENSE', 'utf8');
    for (const path of ['desktop/PHANTOM-ICON-LICENSE.txt', 'site/assets/phantom-mark.LICENSE.txt']) {
      expect(readFileSync(path, 'utf8'), path).toBe(license);
    }

    const webNotice = readFileSync('src/web-ui/public/phantom-mark.LICENSE.txt', 'utf8');
    const companionNotice = 'Copyright (c) 2026 AshlrAI, Inc. (Ashlr Plugin and Ashlr Stack marks)\n';
    expect(webNotice).toContain(companionNotice);
    expect(webNotice.replace(companionNotice, '')).toBe(license);
  });
});
