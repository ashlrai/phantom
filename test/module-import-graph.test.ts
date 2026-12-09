/**
 * module-import-graph: the shared import-graph builder behind the
 * unwired-module inventory guards (test/unwired-modules-doc-31.test.ts for
 * src/core/fleet, test/unwired-modules-self-improvement.test.ts for the
 * self-improvement core).
 *
 * SPEC_RE matches any quoted relative specifier — including ones inside
 * comments — so a module whose own doc block shows a usage example like
 * `from '../improve/api.js'` produces a self-edge. nonTestImporters must not
 * count that as wiring: a module is never its own importer. This suite pins
 * that verdict on a synthetic tree so the exclusion cannot silently regress
 * (src/core/improve/api.ts was kept off the unwired inventory by exactly this
 * edge until the guard was fixed).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildImportGraph, nonTestImporters } from './helpers/module-import-graph.js';

let dir = '';

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function fixture(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), 'module-import-graph-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

describe('nonTestImporters', () => {
  it('does not count a module as its own importer via a comment specifier', () => {
    const root = fixture({
      'src/core/improve/api.ts': [
        '/**',
        ' *   import { recordProposal } from \'../improve/api.js\';',
        ' */',
        'export const x = 1;',
      ].join('\n'),
      'src/core/improve/other.ts': 'export const y = 2;',
    });
    const graph = buildImportGraph(root);
    // The raw graph does record the self-edge (the builder is specifier-faithful)…
    expect(graph.importers.get('src/core/improve/api')?.has('src/core/improve/api.ts')).toBe(true);
    // …but the wiring verdict excludes it: the module has no non-test importer.
    expect(nonTestImporters(graph, 'src/core/improve/api.ts')).toEqual([]);
  });

  it('still counts a real importer in another file', () => {
    const root = fixture({
      'src/core/improve/api.ts': 'export const x = 1;',
      'src/core/improve/consumer.ts': 'import { x } from \'./api.js\';\nexport const z = x;',
    });
    const graph = buildImportGraph(root);
    expect(nonTestImporters(graph, 'src/core/improve/api.ts')).toEqual(['src/core/improve/consumer.ts']);
  });

  it('still ignores test-file importers', () => {
    const root = fixture({
      'src/core/improve/api.ts': 'export const x = 1;',
      'test/improve-api.test.ts': 'import { x } from \'../src/core/improve/api.js\';\nvoid x;',
    });
    const graph = buildImportGraph(root);
    expect(nonTestImporters(graph, 'src/core/improve/api.ts')).toEqual([]);
  });
});
