/**
 * unwired-modules-self-improvement: docs/self-improvement/unwired-modules.md
 * is the inventory of self-improvement-core modules that have no non-test
 * importer — the sibling of docs/fleet/unwired-modules.md (guarded by
 * test/unwired-modules-doc-31.test.ts) for the directories that implement
 * Phantom's learning, evaluation, routing-outcome, metrics and improvement
 * machinery. Like the fleet guard, the doc drifted before it was guarded, so
 * this suite rebuilds the import graph from the working tree and requires the
 * table and the tree to agree in both directions:
 *
 *   - every module the doc lists exists under a covered prefix and still has
 *     no non-test importer;
 *   - every module under the covered prefixes with no non-test importer is
 *     listed in the doc.
 *
 * "Non-test importer" is any code file outside test/ whose relative import
 * specifier (import/export-from, side-effect or dynamic import) resolves to
 * the module. Test files are test/**, *.test.* / *.spec.* and tests/ dirs.
 * The graph builder lives in test/helpers/module-import-graph.ts, shared with
 * the fleet guard. The walk reads the working tree (tracked or not) and prunes
 * dependency and build output directories, so it stays in the fast unit lane:
 * no network, no subprocesses.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  buildImportGraph,
  nonTestImporters as graphNonTestImporters,
  TEST_RE,
  type ImportGraph,
} from './helpers/module-import-graph.js';

const root = join(__dirname, '..');
const CORE_PREFIX = 'src/core/';
const DOC = 'docs/self-improvement/unwired-modules.md';

/**
 * The self-improvement core: directories holding learned configuration,
 * trajectory learning, evaluation, routing outcomes, tuning, outcome metrics
 * and improvement discovery. src/core/fleet/ is deliberately absent — it has
 * its own inventory (docs/fleet/unwired-modules.md).
 */
const SELF_IMPROVEMENT_PREFIXES = [
  'src/core/autonomy/',
  'src/core/ci/',
  'src/core/decide/',
  'src/core/eval/',
  'src/core/genome/',
  'src/core/improve/',
  'src/core/learn/',
  'src/core/learning/',
  'src/core/local-eval/',
  'src/core/metrics/',
  'src/core/router/',
  'src/core/routing/',
  'src/core/tune/',
] as const;

function scopedModules(files: string[]): string[] {
  return files
    .filter((f) => SELF_IMPROVEMENT_PREFIXES.some((p) => f.startsWith(p))
      && /\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !TEST_RE.test(f))
    .map((f) => f.slice(CORE_PREFIX.length));
}

function docModules(): string[] {
  const text = readFileSync(join(root, DOC), 'utf8');
  const modules: string[] = [];
  for (const line of text.split('\n')) {
    const cell = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (cell && /\.(?:ts|tsx)$/.test(cell[1]!)) modules.push(cell[1]!);
  }
  return modules;
}

function nonTestImporters(graph: ImportGraph, module: string): string[] {
  return graphNonTestImporters(graph, posix.join(CORE_PREFIX.slice(0, -1), module));
}

describe('unwired-modules-self-improvement: the doc lists exactly the self-improvement modules nothing imports', () => {
  const graph = buildImportGraph(root);
  const modules = scopedModules(graph.files);
  const documented = docModules();
  const unwired = new Set(
    modules.filter((m) => nonTestImporters(graph, m).length === 0),
  );

  it('parses a non-empty module list from the doc table', () => {
    expect(documented.length).toBeGreaterThan(0);
    expect(new Set(documented).size).toBe(documented.length);
  });

  it.each(SELF_IMPROVEMENT_PREFIXES)('covered prefix %s still contains modules', (p) => {
    expect(graph.files.some((f) => f.startsWith(p) && /\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !TEST_RE.test(f)),
      `${p} has no modules; if the directory moved, update SELF_IMPROVEMENT_PREFIXES`).toBe(true);
  });

  it.each(documented)('docs/self-improvement/unwired-modules.md row %s exists on disk', (m) => {
    expect(existsSync(join(root, CORE_PREFIX, m))).toBe(true);
  });

  it.each(documented)('%s lives under a covered self-improvement prefix', (m) => {
    const full = posix.join(CORE_PREFIX.slice(0, -1), m);
    const covered = SELF_IMPROVEMENT_PREFIXES.some((p) => full.startsWith(p));
    expect(covered, `${m} is outside SELF_IMPROVEMENT_PREFIXES; move its row to the right inventory`).toBe(true);
  });

  it.each(documented)('%s still has no non-test importer', (m) => {
    expect(nonTestImporters(graph, m), `${m} is now imported; remove its row from ${DOC}`).toEqual([]);
  });

  it('every self-improvement module with no non-test importer is listed in the doc', () => {
    const missing = [...unwired].filter((m) => !documented.includes(m)).sort();
    expect(missing, `add these rows to ${DOC}: ${missing.join(', ')}`).toEqual([]);
  });

  it('the doc lists no module that gained a non-test importer', () => {
    const stale = documented.filter((m) => !unwired.has(m)).sort();
    expect(stale, `these rows in ${DOC} are wired now; remove them`).toEqual([]);
  });
});
