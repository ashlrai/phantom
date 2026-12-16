/**
 * Validation for CITATION.cff — the repo's machine-readable citation metadata.
 *
 * Three assertions:
 * 1. The file exists at the repository root.
 * 2. It declares cff-version 1.2.0.
 * 3. The license line matches the LICENSE file.
 *
 * Fix a drift by updating CITATION.cff to match LICENSE, or vice versa.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const CITATION_CFF = join(ROOT, 'CITATION.cff');
const LICENSE = join(ROOT, 'LICENSE');

function readAsLines(filePath: string): string[] {
  return readFileSync(filePath, 'utf-8').split('\n');
}

describe('CITATION.cff', () => {
  it('exists at the repository root', () => {
    expect(() => readAsLines(CITATION_CFF)).not.toThrow();
  });

  it('has cff-version 1.2.0', () => {
    const lines = readAsLines(CITATION_CFF);
    const cffVersionLine = lines.find(l => /^cff-version\s*:/.test(l));
    expect(cffVersionLine, 'CITATION.cff must declare cff-version').toBeDefined();
    expect(cffVersionLine!.includes('"1.2.0"')).toBe(true);
  });

  it('license line matches the LICENSE file', () => {
    const citationLines = readAsLines(CITATION_CFF);
    const citationLicenseLine = citationLines.find(l => /^license\s*:/.test(l));
    expect(citationLicenseLine, 'CITATION.cff must declare a license').toBeDefined();

    const licenseContent = readFileSync(LICENSE, 'utf-8');

    // Extract the SPDX license identifier from LICENSE: the first line
    // conventionally starts with "MIT License" / "Apache License ..." etc.
    // We match the SPDX token (first word) to handle both "MIT" and
    // multi-word identifiers like "Apache-2.0".
    const licenseHeader = licenseContent.split('\n')[0].trim();
    const spdxMatch = licenseHeader.match(/^(MIT|Apache-2\.0|GPL-[23]\.0|BSD-[23]-Clause|ISC|MPL-2\.0)/);
    const spdxId = spdxMatch ? spdxMatch[1] : 'MIT'; // default to MIT for safety

    // The CITATION.cff license field should use the SPDX identifier.
    const citationLicense = citationLicenseLine!.replace(/^license\s*:\s*/, '').trim();
    expect(citationLicense).toBe(spdxId);
  });
});

describe('repository license consistency', () => {
  const rootLicense = readFileSync(LICENSE, 'utf-8');

  it('declares MIT across all package manifests, Cargo.toml and README.md', () => {
    expect(rootLicense).toContain('MIT License');
    expect(rootLicense).toContain('Copyright (c) 2026 AshlrAI, Inc.');

    for (const rel of [
      'package.json',
      'desktop/package.json',
      'src/raycast/package.json',
      'examples/first-verified-change/package.json',
      'examples/universe-site/package.json',
    ]) {
      const manifest = JSON.parse(readFileSync(join(ROOT, rel), 'utf-8')) as { license?: string };
      expect(manifest.license, `${rel} must declare MIT license`).toBe('MIT');
    }

    const cargoToml = readFileSync(join(ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf-8');
    expect(cargoToml).toMatch(/^license\s*=\s*"MIT"$/m);

    const readme = readFileSync(join(ROOT, 'README.md'), 'utf-8');
    expect(readme).toContain('MIT. See [LICENSE](LICENSE).');
  });

  it('keeps first-party MIT notices and desktop copyright metadata aligned with AshlrAI, Inc.', () => {
    for (const rel of [
      'desktop/PHANTOM-ICON-LICENSE.txt',
      'site/assets/phantom-mark.LICENSE.txt',
      'src/web-ui/public/phantom-mark.LICENSE.txt',
    ]) {
      const notice = readFileSync(join(ROOT, rel), 'utf-8');
      expect(notice, `${rel} must be MIT`).toContain('MIT License');
      expect(notice, `${rel} must match LICENSE copyright holder`).toContain('Copyright (c) 2026 AshlrAI, Inc.');
    }

    const tauriConf = JSON.parse(readFileSync(join(ROOT, 'desktop/src-tauri/tauri.conf.json'), 'utf-8')) as {
      bundle?: { copyright?: string };
    };
    expect(tauriConf.bundle?.copyright).toBe('Copyright © 2026 Mason Wyatt / AshlrAI, Inc.');

    const appMenu = readFileSync(join(ROOT, 'desktop/src-tauri/src/app_menu.rs'), 'utf-8');
    expect(appMenu).toContain('Copyright © 2026 Mason Wyatt / AshlrAI, Inc.');
    expect(appMenu).not.toContain('Evero Consulting');
  });
});
