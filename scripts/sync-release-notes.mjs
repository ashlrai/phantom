// Normalize release-please's generated heading to Phantom's changelog contract,
// and commit the same candidate version across desktop/docs/manifest carriers.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncCandidateVersion } from './sync-candidate-version.mjs';
import { docsSync } from './docs-sync.mjs';
import { writeSitemap } from './build-site-sitemap.mjs';

export function normalizeReleaseNotes(text, version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const lines = text.split('\n');
  const prefix = `## [${version}]`;
  const matches = lines.flatMap((line, i) => line === prefix || line.startsWith(`${prefix} — `) || line.startsWith(`${prefix} - `) || line.startsWith(`${prefix}(`) ? [i] : []);
  assert.equal(matches.length, 1, 'release notes must contain one current version section');
  const start = matches[0];
  let end = lines.findIndex((line, i) => i > start && line.startsWith('## ['));
  if (end < 0) end = lines.length;
  const section = lines.slice(start, end);
  const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(section[0])?.[0];
  assert.ok(date, 'release notes need a release date');
  section[0] = `${prefix} - ${date}`;
  assert.ok(section.slice(1).join('\n').trim().length > 50, 'release notes body is empty or too short');
  lines.splice(start, end - start);
  const unreleased = lines.findIndex(line => line === '## [Unreleased]');
  assert.ok(unreleased >= 0, 'changelog must preserve Unreleased');
  // Release-please prepends entries. Keep Phantom's explicit Unreleased section
  // first, while preserving its content and every previous release verbatim.
  let insertion = lines.findIndex((line, i) => i > unreleased && line.startsWith('## ['));
  if (insertion < 0) insertion = lines.length;
  lines.splice(insertion, 0, ...section);
  return lines.join('\n')
    .replace(/^\| Source package \| [^|]+ \|$/m, `| Source package | ${version} |`)
    .replace(/^\| Latest dated changelog release \([^)]+\) \| [^|]+ \|$/m, `| Latest dated changelog release (${date}) | ${version} |`);
}

export function syncReleaseNotes(root, version) {
  // Validate notes before the multi-file candidate update writes anything.
  const path = join(root, 'CHANGELOG.md');
  const notes = normalizeReleaseNotes(readFileSync(path, 'utf8'), version);
  const manifestPath = join(root, '.release-please-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(Object.keys(manifest), ['.']);
  const result = syncCandidateVersion(root, version);
  manifest['.'] = version;
  writeFileSync(path, notes);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  // Managed generated facts depend on the newly normalized dated heading
  // as well as the candidate carriers; synchronize only after both
  // sources are saved. The release's version and first dated CHANGELOG
  // section feed three committed surfaces — the markdown fresh: blocks
  // (markdown-freshness), the site/*.html fresh: blocks (site-freshness)
  // and site/llms*.txt (site-llms) — so the release sync runs exactly
  // those through docs-sync's local surfaces. codemap and docs-llms
  // derive from the src//docs layout, not release facts, and stay out.
  // Without them every release commit leaves verify-changed's docs-sync
  // freshness gate drifted until an unrelated change regenerates the
  // surfaces by hand.
  const report = docsSync(root, { external: false, surfaces: ['markdown-freshness', 'site-freshness', 'site-llms'] });
  const failed = report.surfaces.filter((surface) => surface.status === 'error');
  if (failed.length > 0) {
    throw new Error(`docs-sync release surfaces failed: ${failed.map((surface) => `${surface.id} (${surface.detail})`).join('; ')}`);
  }
  // site-freshness just rewrote site/index.html's release facts, so the page
  // is dirty and its sitemap <lastmod> becomes today's date. Regenerate the
  // sitemap in the same release commit; otherwise every release leaves
  // site/sitemap.xml stale on master and the full suite's site-seo check red
  // until someone regenerates it by hand.
  writeSitemap(root);
  return result;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.equal(process.argv.length, 3, 'Usage: sync-release-notes.mjs X.Y.Z');
    console.log(JSON.stringify(syncReleaseNotes(join(dirname(fileURLToPath(import.meta.url)), '..'), process.argv[2])));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
