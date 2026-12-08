/**
 * unwired-modules-doc-31: docs/fleet/unwired-modules.md is the inventory of
 * src/core/fleet modules that have no non-test importer. The doc drifted once
 * already (three listed modules were wired and the page kept calling them
 * unwired), so this suite rebuilds the import graph from the working tree and
 * requires the table and the tree to agree in both directions:
 *
 *   - every module the doc lists exists and still has no non-test importer;
 *   - every fleet module with no non-test importer is listed in the doc.
 *
 * "Non-test importer" is any code file outside test/ whose relative import
 * specifier (import/export-from, side-effect or dynamic import) resolves to
 * the module. Test files are test/**, *.test.* / *.spec.* and tests/ dirs.
 * The graph builder lives in test/helpers/module-import-graph.ts and is shared
 * with test/unwired-modules-self-improvement.test.ts, the same guard for the
 * self-improvement core. The walk reads the working tree (tracked or not) and
 * prunes dependency and build output directories, so it stays in the fast
 * unit lane: no network, no subprocesses.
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
const FLEET_PREFIX = 'src/core/fleet/';
const DOC = 'docs/fleet/unwired-modules.md';

function fleetModules(files: string[]): string[] {
  return files
    .filter((f) => f.startsWith(FLEET_PREFIX) && /\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !TEST_RE.test(f))
    .map((f) => f.slice(FLEET_PREFIX.length));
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
  return graphNonTestImporters(graph, posix.join(FLEET_PREFIX.slice(0, -1), module));
}

describe('unwired-modules-doc-31: the doc lists exactly the fleet modules nothing imports', () => {
  const graph = buildImportGraph(root);
  const modules = fleetModules(graph.files);
  const documented = docModules();
  const unwired = new Set(
    modules.filter((m) => nonTestImporters(graph, m).length === 0),
  );

  it('parses a non-empty module list from the doc table', () => {
    expect(documented.length).toBeGreaterThan(0);
    expect(new Set(documented).size).toBe(documented.length);
  });

  it.each(documented)('docs/fleet/unwired-modules.md row %s exists on disk', (m) => {
    expect(existsSync(join(root, FLEET_PREFIX, m))).toBe(true);
  });

  it.each(documented)('%s still has no non-test importer', (m) => {
    expect(nonTestImporters(graph, m), `${m} is now imported; remove its row from ${DOC}`).toEqual([]);
  });

  it('every fleet module with no non-test importer is listed in the doc', () => {
    const missing = [...unwired].filter((m) => !documented.includes(m)).sort();
    expect(missing, `add these rows to ${DOC}: ${missing.join(', ')}`).toEqual([]);
  });

  it('the doc lists no module that gained a non-test importer', () => {
    const stale = documented.filter((m) => !unwired.has(m)).sort();
    expect(stale, `these rows in ${DOC} are wired now; remove them`).toEqual([]);
  });
});
