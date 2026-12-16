/**
 * V3.10 Track B unit U3 — the Tier-1 closure snapshot (SPEC-310B §2: "A
 * closure-snapshot test fails CI when any Tier-1 import closure grows").
 *
 * The Tier-1 roots are the ashlr-hub source files that decide what the fleet
 * may do (authority/protected-paths.ts TIER1_SOURCE_PATTERNS, minus HTTP API
 * modules). Their RUNTIME import closure is authority code in all but name:
 * a file that joins it can change a gate without touching a protected path.
 * So growth must be a reviewed act — this test fails until the snapshot is
 * regenerated, and the snapshot file is itself Tier-1 protected
 * (test/fixtures/authority/**), so only Mason can bless new members.
 *
 * Regenerate after a reviewed change:
 *   ASHLR_UPDATE_TIER1_CLOSURE=1 npx vitest run test/authority-tier1-closure-310b.test.ts
 *
 * Runtime closure = static imports that survive compilation (type-only
 * imports and type-only named bindings are erased), re-exports, and literal
 * dynamic `import()`s. Pure: reads source files, spawns nothing.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { isTier1ClosureRoot } from '../src/core/authority/protected-paths.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT, 'src');
const SRC_PREFIX = `${SRC_DIR}${sep}`;
const SNAPSHOT = join(ROOT, 'test', 'fixtures', 'authority', 'tier1-closure.json');
const DYNAMIC_IMPORT_HINT = /\bimport\s*(?:\(|\/[/*])/;
// resolveLocal ignores every specifier not starting with `.`, so a file with
// no quoted literal starting with `.` (or a backslash escape) cannot yield any
// local edge.
const RELATIVE_SPECIFIER_HINT = /['"`](?:\.|\\)/;
const TS_SOURCE_EXT = /\.(?:ts|tsx|mts)$/;
const READ_CONCURRENCY = 64;

interface ClosureSnapshot {
  v: 1;
  note: string;
  roots: string[];
  closure: string[];
}

async function listSource(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  const subdirs: Promise<string[]>[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) subdirs.push(listSource(full));
    else if (TS_SOURCE_EXT.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  for (const child of await Promise.all(subdirs)) out.push(...child);
  return out;
}

function collectStaticEdge(stmt: ts.Statement, out: string[]): void {
  if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
    const clause = stmt.importClause;
    let runtime = true;
    if (clause?.isTypeOnly) runtime = false;
    else if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      const elements = clause.namedBindings.elements;
      if (elements.length > 0 && elements.every((element) => element.isTypeOnly)) runtime = false;
    }
    if (runtime) out.push(stmt.moduleSpecifier.text);
  } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
    const elements = stmt.exportClause && ts.isNamedExports(stmt.exportClause) ? stmt.exportClause.elements : null;
    if (!stmt.isTypeOnly && !(elements && elements.length > 0 && elements.every((element) => element.isTypeOnly))) {
      out.push(stmt.moduleSpecifier.text);
    }
  } else if (ts.isModuleDeclaration(stmt) && stmt.body && ts.isModuleBlock(stmt.body)) {
    for (const inner of stmt.body.statements) collectStaticEdge(inner, out);
  }
}

function runtimeSpecifiers(file: string, text: string): string[] {
  if ((!text.includes('import') && !text.includes('export')) || !RELATIVE_SPECIFIER_HINT.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, false);
  const out: string[] = [];
  for (const stmt of source.statements) {
    collectStaticEdge(stmt, out);
  }
  if (DYNAMIC_IMPORT_HINT.test(text)) {
    const visitDynamic = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const first = node.arguments[0];
        if (first && ts.isStringLiteralLike(first)) out.push(first.text);
      }
      ts.forEachChild(node, visitDynamic);
    };
    ts.forEachChild(source, visitDynamic);
  }
  return out;
}

function resolveLocal(
  from: string,
  specifier: string,
  srcFiles: ReadonlySet<string>,
  fileExistsCache: Map<string, boolean>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base.replace(/\.mjs$/, '.mts'),
    `${base}.ts`,
    join(base, 'index.ts'),
  ];
  for (const candidate of candidates) {
    if (candidate.startsWith(SRC_PREFIX) && TS_SOURCE_EXT.test(candidate) && !candidate.endsWith('.d.ts')) {
      if (srcFiles.has(candidate)) return candidate;
      continue;
    }
    let ok = fileExistsCache.get(candidate);
    if (ok === undefined) {
      ok = existsSync(candidate) && statSync(candidate).isFile();
      fileExistsCache.set(candidate, ok);
    }
    if (ok) return candidate;
  }
  return null;
}

async function computeClosure(): Promise<{ roots: string[]; closure: string[] }> {
  const allSrc = await listSource(SRC_DIR);
  const srcFiles = new Set(allSrc);
  const fileExistsCache = new Map<string, boolean>();
  const roots = allSrc
    .map((file) => relative(ROOT, file).split('\\').join('/'))
    .filter((path) => isTier1ClosureRoot(path))
    .sort();
  const seen = new Set<string>();
  let frontier = roots.map((path) => join(ROOT, path));
  while (frontier.length > 0) {
    const batch: string[] = [];
    for (const file of frontier) {
      const rel = relative(ROOT, file).split('\\').join('/');
      if (seen.has(rel)) continue;
      seen.add(rel);
      batch.push(file);
    }
    if (batch.length === 0) break;
    const texts: string[] = new Array(batch.length);
    let next = 0;
    const workers = Math.min(READ_CONCURRENCY, batch.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (next < batch.length) {
        const index = next++;
        texts[index] = await readFile(batch[index]!, 'utf8');
      }
    }));
    const nextFrontier: string[] = [];
    for (let i = 0; i < batch.length; i++) {
      const file = batch[i]!;
      for (const specifier of runtimeSpecifiers(file, texts[i]!)) {
        const target = resolveLocal(file, specifier, srcFiles, fileExistsCache);
        if (target) nextFrontier.push(target);
      }
    }
    frontier = nextFrontier;
  }
  return { roots, closure: [...seen].sort() };
}

const current = await computeClosure();

describe('Tier-1 authority import closure (SPEC-310B §2)', () => {

  if (process.env['ASHLR_UPDATE_TIER1_CLOSURE'] === '1') {
    it('writes the snapshot (ASHLR_UPDATE_TIER1_CLOSURE=1)', () => {
      const snapshot: ClosureSnapshot = {
        v: 1,
        note: 'Runtime import closure of the ashlr-hub Tier-1 roots. Growth must be reviewed: regenerate with ASHLR_UPDATE_TIER1_CLOSURE=1 npx vitest run test/authority-tier1-closure-310b.test.ts',
        roots: current.roots,
        closure: current.closure,
      };
      writeFileSync(SNAPSHOT, `${JSON.stringify(snapshot, null, 2)}\n`);
      expect(current.closure.length).toBeGreaterThan(current.roots.length);
    });
    return;
  }

  const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as ClosureSnapshot;

  it('found the Tier-1 roots (the gate modules are among them)', () => {
    for (const root of ['src/core/inbox/merge.ts', 'src/core/fleet/host-merge.ts', 'src/core/fleet/merge-gates.ts', 'src/core/authority/protected-paths.ts']) {
      expect(current.roots).toContain(root);
    }
    expect(current.roots).not.toContain('src/core/routing/budget-api.ts');
  });

  it('no new Tier-1 root appeared without a reviewed snapshot update', () => {
    const known = new Set(snapshot.roots);
    const added = current.roots.filter((root) => !known.has(root));
    expect(added, `new Tier-1 roots — review, then regenerate: ASHLR_UPDATE_TIER1_CLOSURE=1 npx vitest run test/authority-tier1-closure-310b.test.ts`).toEqual([]);
  });

  it('the runtime import closure has not grown', () => {
    const known = new Set(snapshot.closure);
    const grown = current.closure.filter((file) => !known.has(file));
    expect(grown, [
      'These files joined the Tier-1 authority import closure. Each can now change what a gate does',
      'without touching a protected path. Review why, then regenerate the snapshot:',
      '  ASHLR_UPDATE_TIER1_CLOSURE=1 npx vitest run test/authority-tier1-closure-310b.test.ts',
    ].join('\n')).toEqual([]);
  });

  it('the snapshot is sorted, unique and repo-relative (src/ plus the shipped scripts src/ imports)', () => {
    expect([...snapshot.closure].sort()).toEqual(snapshot.closure);
    expect(new Set(snapshot.closure).size).toBe(snapshot.closure.length);
    for (const file of snapshot.closure) expect(file.startsWith('src/') || file.startsWith('scripts/')).toBe(true);
  });
});
