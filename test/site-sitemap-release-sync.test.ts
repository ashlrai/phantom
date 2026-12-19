import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSitemap, writeSitemap } from '../scripts/build-site-sitemap.mjs';

// Every release rewrites site/index.html's release facts (softwareVersion,
// dateModified). Until the release sync regenerated the sitemap too, each
// release commit left site/sitemap.xml stale on master and the full suite's
// site-seo sitemap check red (#6404). These cases drive the builder against a
// real temp git repository, the way the release-please job runs it.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const page = (canonical: string, body: string) =>
  `<!doctype html><html><head><link rel="canonical" href="${canonical}"><title>t</title></head><body>${body}</body></html>\n`;

function git(root: string, args: string[], date?: string) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, '.no-global-gitconfig') };
  if (date) Object.assign(env, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'phantom-sitemap-release-'));
  roots.push(root);
  mkdirSync(join(root, 'site'));
  git(root, ['init', '-q']);
  writeFileSync(join(root, 'site/index.html'), page('https://verse.ashlr.ai/', '"softwareVersion": "1.0.0"'));
  writeFileSync(join(root, 'site/connect.html'), page('https://verse.ashlr.ai/connect', 'connect'));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'pages'], '2026-11-09T12:00:00Z');
  writeFileSync(join(root, 'site/sitemap.xml'), buildSitemap({ root }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'sitemap'], '2026-11-10T12:00:00Z');
  return root;
}

describe('sitemap regeneration during the release sync', () => {
  it('dates the page a release rewrites today and keeps every other page at its commit date', () => {
    const root = repo();
    const committed = readFileSync(join(root, 'site/sitemap.xml'), 'utf8');
    expect(committed).toContain('<url><loc>https://verse.ashlr.ai/</loc><lastmod>2026-11-09</lastmod></url>');
    // The release sync's site-freshness pass rewrites the home page's facts.
    writeFileSync(join(root, 'site/index.html'), page('https://verse.ashlr.ai/', '"softwareVersion": "1.0.1"'));
    const before = new Date().toISOString().slice(0, 10);
    expect(writeSitemap(root)).toBe(true);
    const after = new Date().toISOString().slice(0, 10);
    const written = readFileSync(join(root, 'site/sitemap.xml'), 'utf8');
    const home = /<loc>https:\/\/verse\.ashlr\.ai\/<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/.exec(written)?.[1];
    expect([before, after]).toContain(home);
    expect(written).toContain('<url><loc>https://verse.ashlr.ai/connect</loc><lastmod>2026-11-09</lastmod></url>');
  });

  it('agrees with the --check view once the release commit lands that day', () => {
    const root = repo();
    writeFileSync(join(root, 'site/index.html'), page('https://verse.ashlr.ai/', '"softwareVersion": "1.0.1"'));
    writeSitemap(root);
    const dated = /<loc>https:\/\/verse\.ashlr\.ai\/<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/
      .exec(readFileSync(join(root, 'site/sitemap.xml'), 'utf8'))?.[1];
    expect(dated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '-m', 'release 1.0.1'], `${dated}T12:00:00Z`);
    // A release commit dated the same UTC day leaves nothing to regenerate.
    expect(buildSitemap({ root })).toBe(readFileSync(join(root, 'site/sitemap.xml'), 'utf8'));
    expect(writeSitemap(root)).toBe(false);
  });

  it('leaves a current sitemap byte-for-byte untouched', () => {
    const root = repo();
    const committed = readFileSync(join(root, 'site/sitemap.xml'), 'utf8');
    expect(writeSitemap(root)).toBe(false);
    expect(readFileSync(join(root, 'site/sitemap.xml'), 'utf8')).toBe(committed);
  });
});
