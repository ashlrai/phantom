/**
 * V3.10 Track B unit B-U1 — .github/CODEOWNERS stays the server-side copy of
 * the owner lane (merge gate G1, src/core/authority/protected-paths.ts).
 *
 * 3.10 review c14: this test used to compare CODEOWNERS with
 * renderCodeownersBlock() alone — the same renderer that produced it — so when
 * the renderer dropped the `tier1-test` rule (which lives in
 * matchProtectedPath, not in PROTECTED_PATH_RULES) GitHub owned none of the
 * ~500 invariant suites and the test stayed green. Now it checks CODEOWNERS
 * against the RULES SOURCE independently of the renderer:
 *   - every pattern of every owner-lane rule appears as a CODEOWNERS line;
 *   - every file under test/ that matchProtectedPath (G1 itself) protects is
 *     matched by some CODEOWNERS pattern (a small CODEOWNERS glob matcher
 *     below, not the renderer);
 * and it still pins the generated block byte for byte.
 *
 * Regenerate after a reviewed change (new Tier-1 tests, new rules):
 *   ASHLR_UPDATE_CODEOWNERS=1 npx vitest run test/authority-codeowners-310b.test.ts
 * CODEOWNERS is itself owner-lane, so only Mason's own change can land it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  PROTECTED_PATH_RULES,
  type ProtectedPathHit,
  matchProtectedPath,
  renderCodeownersBlock,
  testContentImportsTier1,
  tier1TestPathsIn,
} from '../src/core/authority/protected-paths.js';

const ROOT = join(import.meta.dirname, '..');
const CODEOWNERS_PATH = join(ROOT, '.github', 'CODEOWNERS');
const OWNER = '@masonwyatt23';
const MARKER = '# Generated from src/core/authority/protected-paths.ts';
const MAX_TEST_FILE_BYTES = 8 * 1024 * 1024;
const READ_CONCURRENCY = 64;
const script = (await import(pathToFileURL(join(ROOT, 'scripts', 'authority-surface.mjs')).href)) as { AUTHORITY_SURFACE_ROOTS: readonly string[] };

interface ScannedTestFile {
  path: string;
  content: string | null;
  pathHit: ProtectedPathHit | null;
  importsTier1: boolean;
}

async function listTestFiles(dir: string): Promise<{ full: string; path: string }[]> {
  const out: { full: string; path: string }[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  const subdirs: Promise<{ full: string; path: string }[]>[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') subdirs.push(listTestFiles(full));
    } else if (entry.isFile()) {
      out.push({ full, path: relative(ROOT, full).split('\\').join('/') });
    }
  }
  for (const child of await Promise.all(subdirs)) out.push(...child);
  return out;
}

/**
 * Every file under test/ classified against G1 once:
 * - If matchProtectedPath(path, { selfRepo: true }) already hits (path rule,
 *   safety suite or Tier-1 stem), testsImportingTier1 cannot change the G1
 *   verdict, so disk read + import regex are skipped.
 * - Otherwise read in parallel (bounded at 8 MiB) and scan for Tier-1 imports
 *   once; resolveRelativeImport requires `./` or `../` (both contain `./`), so
 *   files without `./` cannot match.
 */
async function scanTestTree(): Promise<ScannedTestFile[]> {
  const entries = (await listTestFiles(join(ROOT, 'test'))).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: ScannedTestFile[] = new Array(entries.length);
  const toRead: { index: number; full: string; path: string }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const pathHit = matchProtectedPath(entry.path, { selfRepo: true });
    if (pathHit) {
      out[i] = { path: entry.path, content: null, pathHit, importsTier1: false };
    } else {
      toRead.push({ index: i, full: entry.full, path: entry.path });
    }
  }
  let next = 0;
  const workers = Math.min(READ_CONCURRENCY, toRead.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < toRead.length) {
      const item = toRead[next++]!;
      const info = await stat(item.full);
      const content = info.size <= MAX_TEST_FILE_BYTES ? await readFile(item.full, 'utf8') : null;
      const importsTier1 = content !== null && content.includes('./') && testContentImportsTier1(item.path, [content]);
      out[item.index] = {
        path: item.path,
        content: importsTier1 ? content : null,
        pathHit: null,
        importsTier1,
      };
    }
  }));
  return out;
}

/** GitHub CODEOWNERS pattern → RegExp (the subset this repo uses: leading `/`, `**`, `*`, `?`). Independent of the renderer. */
function codeownersRegExp(pattern: string): RegExp {
  const anchored = pattern.startsWith('/');
  const body = anchored ? pattern.slice(1) : pattern;
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // No leading "/": GitHub matches the pattern at any depth.
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${out}$`);
}

const tree = await scanTestTree();
const tier1Tests = tier1TestPathsIn(tree);
const block = renderCodeownersBlock(OWNER, { selfRepo: true, tier1TestPaths: tier1Tests });

describe('.github/CODEOWNERS', () => {
  if (process.env['ASHLR_UPDATE_CODEOWNERS'] === '1') {
    it('regenerates the owner-lane block (ASHLR_UPDATE_CODEOWNERS=1)', () => {
      const current = readFileSync(CODEOWNERS_PATH, 'utf8');
      const at = current.indexOf(MARKER);
      expect(at, 'generated block marker not found').toBeGreaterThanOrEqual(0);
      writeFileSync(CODEOWNERS_PATH, current.slice(0, at) + block);
    });
    return;
  }

  const codeowners = readFileSync(CODEOWNERS_PATH, 'utf8');
  const lines = codeowners.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
  const patterns = lines.map((line) => line.split(' ')[0]!);
  // Most generated entries are anchored literal paths (/test/...); checking them
  // in O(1) via a Set and falling back to compiled glob RegExps is identical to
  // testing every compiled RegExp linearly, without O(files * 1900) regex calls.
  const exactOwnedPaths = new Set(
    patterns.filter((pattern) => pattern.startsWith('/') && !/[*?]/.test(pattern)).map((pattern) => pattern.slice(1)),
  );
  const globRegexes = patterns
    .filter((pattern) => !pattern.startsWith('/') || /[*?]/.test(pattern))
    .map((pattern) => codeownersRegExp(pattern));
  const matchesCodeowners = (path: string): boolean => exactOwnedPaths.has(path) || globRegexes.some((re) => re.test(path));

  it('contains exactly the owner-lane block for this repo (regenerate on drift)', () => {
    expect(codeowners.endsWith(block), 'CODEOWNERS drifted: ASHLR_UPDATE_CODEOWNERS=1 npx vitest run test/authority-codeowners-310b.test.ts').toBe(true);
    expect(lines.every((line) => / @masonwyatt23$/.test(line))).toBe(true);
    expect(codeowners).not.toMatch(/ashlr-fleet\[bot\]|@ashlrai\/ashlr-fleet/);
  });

  it('carries every pattern of every owner-lane rule (checked against the rules, not the renderer)', () => {
    const owned = new Set(patterns);
    for (const rule of PROTECTED_PATH_RULES) {
      for (const pattern of rule.patterns) {
        const expected = pattern.startsWith('**/') ? pattern : `/${pattern}`;
        expect(owned.has(expected), `${rule.id}: ${expected}`).toBe(true);
      }
    }
  });

  it('owns every test/ file G1 protects — including the Tier-1 tests held by name, safety suite or import (c14)', () => {
    expect(tier1Tests.length).toBeGreaterThan(100);
    const missing: string[] = [];
    for (const file of tree) {
      // matchProtectedPath checks path rules, safety suites and name stems before
      // consulting testsImportingTier1; reuse the precomputed G1 classification
      // (independent of renderCodeownersBlock).
      let hit = file.pathHit;
      if (!hit && file.importsTier1) {
        hit = matchProtectedPath(file.path, { selfRepo: true, testsImportingTier1: new Set([file.path]) });
      }
      if (!hit) continue;
      if (!matchesCodeowners(file.path)) missing.push(`${file.path} (${hit.ruleId})`);
    }
    expect(missing, 'G1 protects these but GitHub does not — regenerate CODEOWNERS').toEqual([]);
    // The invariant suites the review named, concretely.
    for (const path of ['test/merge-gates-310b.test.ts', 'test/authority-rollout-310b.test.ts', 'test/host-merge-310b.test.ts', 'test/authority-review-fixes-310.test.ts']) {
      expect(matchesCodeowners(path), path).toBe(true);
    }
    // CPU-bound scan of every test/ file (~3k files, ~40 MB of fixtures) plus the
    // G1 classifier; it runs ~3-6s, so the 5s default flaked under parallel workers.
    // The assertions are unchanged — only the budget for this one whole-tree case.
  }, 30_000);

  it('keeps the external Mac release observer in the release-tooling owner lane', () => {
    expect(matchProtectedPath('contrib/mac/release-autorun.sh', { selfRepo: true })?.ruleId).toBe('release-tooling');
    expect(patterns).toContain('/contrib/mac/release-autorun.sh');
  });

  it('the glob matcher is not vacuous', () => {
    expect(matchesCodeowners('src/core/authority/rollout.ts')).toBe(true);
    expect(matchesCodeowners('pkg/nested/package.json')).toBe(true);
    expect(matchesCodeowners('README.md')).toBe(false);
    expect(matchesCodeowners('src/web-ui/routes/verse/Workspace.tsx')).toBe(false);
    // Exact-path Set + glob RegExp fast path agrees with codeownersRegExp on anchored literals.
    for (const pattern of ['/test/merge-gates-310b.test.ts', '/contrib/mac/release-autorun.sh']) {
      const target = pattern.slice(1);
      expect(exactOwnedPaths.has(target), pattern).toBe(true);
      expect(codeownersRegExp(pattern).test(target), pattern).toBe(true);
      expect(codeownersRegExp(pattern).test(`prefix/${target}`), pattern).toBe(false);
    }
  });

  it('protects every authority-surface root and the authority tooling itself', () => {
    const owned = new Set(patterns.filter((p) => p.startsWith('/')));
    for (const rootSpec of script.AUTHORITY_SURFACE_ROOTS) {
      if (!rootSpec.startsWith('dist/core/')) continue;
      const src = `/${rootSpec.replace(/^dist\//, 'src/').replace(/\.js$/, '.ts')}`;
      const covered = owned.has(src) || [...owned].some((pattern) => pattern.endsWith('/**') && src.startsWith(pattern.slice(0, -2)));
      expect(covered, `${src} is an authority-surface root but not a protected path`).toBe(true);
    }
    for (const path of ['/scripts/*authority*', '/src/core/authority/**', '/src/cli/authority.ts', '/test/setup/**']) {
      expect(owned.has(path), path).toBe(true);
    }
  });
});
