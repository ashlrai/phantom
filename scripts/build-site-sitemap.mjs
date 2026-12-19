#!/usr/bin/env node

// Regenerate site/sitemap.xml from the pages that are actually in site/.
//
// Each <loc> is the page's own canonical URL (absolute, https://verse.ashlr.ai).
// Each <lastmod> is the date of the last git commit that touched the file.
// When a page is new or has uncommitted changes, git cannot date it yet, so
// lastmod falls back to today (UTC): the honest "content changed now" date.
//
// Usage:
//   node scripts/build-site-sitemap.mjs          # rewrite sitemap.xml
//   node scripts/build-site-sitemap.mjs --check  # exit 1 if it would change
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sitemapPathFor = (rootDir) => resolve(rootDir, 'site', 'sitemap.xml');

function* htmlFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) yield* htmlFiles(path);
    else if (entry.isFile() && entry.name.endsWith('.html')) yield path;
  }
}

function canonicalOf(path, rootDir = defaultRoot) {
  const html = readFileSync(path, 'utf8');
  const match = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"\s*\/?>/i)
    ?? html.match(/<link\s+href="([^"]+)"\s+rel="canonical"\s*\/?>/i);
  if (!match) throw new Error(`no canonical link in ${relative(rootDir, path)}`);
  return match[1];
}

function git(rootDir, args) {
  try {
    return execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// A shallow clone (CI checks out with fetch-depth 1) grafts every file onto
// the boundary commit, so "git log" dates each page with HEAD's date instead
// of its real last change. In that case keep the lastmod the committed
// sitemap already records for a clean page: it was dated from full history,
// and the shallow date is only an upper bound.
export function committedLastmods(xml) {
  const map = new Map();
  for (const m of xml.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod><\/url>/g)) {
    map.set(m[1], m[2]);
  }
  return map;
}

export function chooseLastmod({ committed, dirty, shallow, recorded, today }) {
  if (dirty || committed === '') return today;
  if (shallow && recorded && recorded <= committed) return recorded;
  return committed;
}

// Each root gets its own git and recorded-sitemap lookups, so one process can
// build the repository's sitemap and a fixture's without sharing caches.
function lastmodReader(rootDir) {
  let shallow;
  let recorded;
  return (path, loc) => {
    const rel = relative(rootDir, path);
    const committed = git(rootDir, ['log', '-1', '--format=%cs', '--', rel]);
    const dirty = committed !== '' && git(rootDir, ['status', '--porcelain', '--', rel]) !== '';
    shallow ??= git(rootDir, ['rev-parse', '--is-shallow-repository']) === 'true';
    if (shallow && recorded === undefined) {
      try {
        recorded = committedLastmods(readFileSync(sitemapPathFor(rootDir), 'utf8'));
      } catch {
        recorded = new Map();
      }
    }
    return chooseLastmod({
      committed,
      dirty,
      shallow,
      recorded: recorded?.get(loc),
      today: new Date().toISOString().slice(0, 10),
    });
  };
}

export function buildSitemap({ root: rootDir = defaultRoot, readFile = (path) => canonicalOf(path, rootDir), readLastmod = lastmodReader(rootDir) } = {}) {
  const urls = [...htmlFiles(resolve(rootDir, 'site'))].map((path) => {
    const loc = readFile(path);
    return { loc, lastmod: readLastmod(path, loc) };
  }).sort((a, b) => a.loc.localeCompare(b.loc));
  const seen = new Set();
  for (const { loc } of urls) {
    if (!/^https:\/\/verse\.ashlr\.ai\//.test(loc)) throw new Error(`non-canonical loc ${loc}`);
    if (seen.has(loc)) throw new Error(`duplicate canonical ${loc}`);
    seen.add(loc);
  }
  const lines = urls.map(({ loc, lastmod }) => `  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${lines.join('\n')}\n</urlset>\n`;
}

/**
 * Rewrite site/sitemap.xml under rootDir. The release sync calls this after
 * it rewrites the site/*.html release facts, so the release commit carries
 * the home page's new lastmod instead of leaving the sitemap check red on
 * master after every release. Returns true when the file changed.
 */
export function writeSitemap(rootDir = defaultRoot) {
  const path = sitemapPathFor(rootDir);
  const next = buildSitemap({ root: rootDir });
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    current = '';
  }
  if (current === next) return false;
  writeFileSync(path, next);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sitemapPath = sitemapPathFor(defaultRoot);
  const next = buildSitemap();
  if (process.argv.includes('--check')) {
    const current = readFileSync(sitemapPath, 'utf8');
    if (current !== next) {
      console.error('site/sitemap.xml is stale; run `node scripts/build-site-sitemap.mjs`');
      process.exit(1);
    }
    console.log('site/sitemap.xml is current');
  } else {
    writeFileSync(sitemapPath, next);
    console.log(`wrote ${relative(defaultRoot, sitemapPath)}`);
  }
}
