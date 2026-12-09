/**
 * Shared import-graph builder for the unwired-module inventory guards
 * (test/unwired-modules-doc-31.test.ts for src/core/fleet,
 * test/unwired-modules-self-improvement.test.ts for the self-improvement
 * core). Both suites rebuild the same graph from the working tree and
 * require their doc table and the tree to agree in both directions.
 *
 * "Non-test importer" is any code file outside test/ whose relative import
 * specifier (import/export-from, side-effect or dynamic import) resolves to
 * the module. Test files are test/**, *.test.* / *.spec.* and tests/ dirs.
 * The walk reads the working tree (tracked or not) and prunes dependency and
 * build output directories, so it stays in the fast unit lane: no network,
 * no subprocesses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

export const CODE_RE = /\.(?:[cm]?[jt]sx?)$/;
export const TEST_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** Any quoted relative specifier: import/export-from, side-effect and dynamic imports all use one. */
export const SPEC_RE = /['"`](\.{1,2}\/[^'"`]*)['"`]/g;
const EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
/** Directories that cannot hold first-party importers of src/core modules. */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'coverage', '.next', 'build', 'target', '.turbo', '.cache', 'vendor']);

/** Strip a code extension and normalize separators so specifiers and file paths compare equal. */
export const normalizeModulePath = (p: string): string => posix.normalize(p).replace(EXT_RE, '');
export const isTestPath = (file: string): boolean => TEST_RE.test(file);

export interface ImportGraph {
  /** Repo-relative POSIX paths of every first-party code file found. */
  files: string[];
  /** Normalized module path (extension stripped) -> files whose relative specifiers resolve to it. */
  importers: Map<string, Set<string>>;
}

/** Walk rootDir for code files, then map every relative specifier to its resolved module path. */
export function buildImportGraph(rootDir: string): ImportGraph {
  const files: string[] = [];
  const walk = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(abs);
      } else if (entry.isFile() && CODE_RE.test(entry.name)) {
        files.push(relative(rootDir, abs).split(sep).join('/'));
      }
    }
  };
  walk(rootDir);

  const importers = new Map<string, Set<string>>();
  const add = (target: string, file: string): void => {
    let set = importers.get(target);
    if (!set) importers.set(target, (set = new Set()));
    set.add(file);
  };
  for (const file of files) {
    let text: string;
    try { text = readFileSync(join(rootDir, file), 'utf8'); } catch { continue; }
    const dir = file.split('/').slice(0, -1).join('/');
    for (const m of text.matchAll(SPEC_RE)) {
      const spec = m[1]!;
      if (spec.includes('${')) continue; // interpolated specifier: not statically resolvable
      const base = normalizeModulePath(posix.join(dir, spec));
      add(base, file);
      add(`${base}/index`, file); // `./dir.js` may resolve to `dir/index.ts`
    }
  }
  return { files, importers };
}

/**
 * Non-test files that statically import the module at repo-relative `moduleFile` (extension optional).
 * A module is never its own importer: SPEC_RE also matches quoted specifiers
 * inside comments, so a usage example like `from '../improve/api.js'` in the
 * module's own doc block resolves back to the module and would otherwise count
 * as the wiring edge that keeps it off the unwired inventory.
 */
export function nonTestImporters(graph: ImportGraph, moduleFile: string): string[] {
  const target = normalizeModulePath(moduleFile);
  return [...(graph.importers.get(target) ?? [])]
    .filter((f) => !isTestPath(f) && normalizeModulePath(f) !== target)
    .sort();
}
