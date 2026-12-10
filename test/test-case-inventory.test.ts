import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  emitTestSupplyCases,
  inventoryTestCases,
  TEST_CASE_INVENTORY_SCHEMA,
} from '../src/core/driver/test-case-inventory.js';
import { runTestSupply } from '../src/core/driver/test-supply-run.js';
import type { TestSupplyCase } from '../src/core/driver/test-supply.js';

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'test-case-inventory-'));
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

const titles = (root: string, repo = 'phantom') =>
  inventoryTestCases({ root, repo }).cases.map((c) => `${c.file} :: ${c.title}`);

describe('inventoryTestCases', () => {
  it('extracts vitest case titles across callee and modifier forms', () => {
    const root = fixture({
      'test/example.test.ts': [
        "import { describe, it, test, expect } from 'vitest';",
        "describe('suite', () => {",
        "  it('simple case', () => {});",
        '  test("double quoted", () => {});',
        "  it.each([[1], [2]])('table row %s', () => {});",
        "  it.skip('skipped case', () => {});",
        "  test.todo('todo case');",
        "  test.extend({})('extended case', () => {});",
        "  it.concurrent('concurrent case', async () => {});",
        "  it.skipIf(process.platform !== 'darwin')('conditional skip case', () => {});",
        "  test.runIf(process.platform === 'win32')('conditional run case', () => {});",
        "  it.skipIf(true).each([[1]])('gated table %s', () => {});",
        "  test.override({ port: 1 })('override case', () => {});",
        "  test.scoped({ db: null })('scoped case', () => {});",
        "  xit('jasmine skipped', () => {});",
        "  xtest('jasmine older', () => {});",
        '  it(`no-substitution template`, () => {});',
        "  it('multi\\n  line title', () => {});",
        '});',
      ].join('\n'),
    });
    expect(titles(root)).toEqual([
      'test/example.test.ts :: concurrent case',
      'test/example.test.ts :: conditional run case',
      'test/example.test.ts :: conditional skip case',
      'test/example.test.ts :: double quoted',
      'test/example.test.ts :: extended case',
      'test/example.test.ts :: gated table %s',
      'test/example.test.ts :: jasmine older',
      'test/example.test.ts :: jasmine skipped',
      'test/example.test.ts :: multi line title',
      'test/example.test.ts :: no-substitution template',
      'test/example.test.ts :: override case',
      'test/example.test.ts :: scoped case',
      'test/example.test.ts :: simple case',
      'test/example.test.ts :: skipped case',
      'test/example.test.ts :: table row %s',
      'test/example.test.ts :: todo case',
    ]);
  });

  it('never counts containers, dynamic titles, non-string args or lookalikes', () => {
    const root = fixture({
      'test/tricky.test.ts': [
        "import { describe, it, test } from 'vitest';",
        "describe('only a container', () => {});",
        "suite('also a container', () => {});",
        'const name = "dynamic";',
        "it(name, () => {});",
        'it(`has ${name} interpolation`, () => {});',
        "it(42, () => {});",
        "foo.it('member call is not a case', () => {});",
        "obj.test('nor this', () => {});",
        "describe.skipIf(true)('gated suite is a container', () => {});",
        "suite.runIf(false)('gated suite two', () => {});",
        "test.describe('nested suite via test api', () => {});",
        "test.step('a step inside a case is not a case', () => {});",
        "fit('focused alias is not vitest API', () => {});",
        "ftest('focused test alias is not vitest API', () => {});",
        '// it(\'commented out\', () => {});',
        '/* test("block commented", () => {}); */',
        'const snippet = "it(\'inside a string\', () => {})";',
        "const pattern = /it\\('inside a regex'\\)/;",
        "it('real case survives', () => {});",
      ].join('\n'),
    });
    expect(titles(root)).toEqual(['test/tricky.test.ts :: real case survives']);
  });

  it('resolves const aliases of test callables, including member and chained forms', () => {
    const root = fixture({
      'test/alias.test.ts': [
        "import { describe, it, test } from 'vitest';",
        'const posixIt = it.skipIf(process.platform === \'win32\');',
        'const myTest = test.extend({ port: 1 });',
        'const plainTest = test;',
        'const skipAlias = it.skip;',
        'const chained = skipAlias;',
        'const helper = () => {};',
        'const notTest = compute();',
        'let mutableIt = it.skipIf(false);',
        "describe('suite', () => {",
        "  posixIt('posix only case', () => {});",
        "  myTest('extended alias case', () => {});",
        "  myTest.each([[1], [2]])('extended table %s', () => {});",
        "  plainTest('plain alias case', () => {});",
        "  chained('chained alias case', () => {});",
        "  helper('helper is not a case', () => {});",
        "  notTest('compute result is not a case', () => {});",
        "  mutableIt('let-bound alias stays a blind spot', () => {});",
        '});',
      ].join('\n'),
    });
    expect(titles(root)).toEqual([
      'test/alias.test.ts :: chained alias case',
      'test/alias.test.ts :: extended alias case',
      'test/alias.test.ts :: extended table %s',
      'test/alias.test.ts :: plain alias case',
      'test/alias.test.ts :: posix only case',
    ]);
  });

  it('walks nested directories, skips build trees, and stamps repo + posix paths', () => {
    const root = fixture({
      'test/a.test.ts': "it('top', () => {});",
      'src/core/deep/b.test.tsx': "test('nested tsx', () => {});",
      'node_modules/pkg/c.test.ts': "it('dependency', () => {});",
      'dist/d.test.js': "it('build output', () => {});",
      '.git/e.test.ts': "it('vcs internals', () => {});",
      'benchmarks/f.test.mjs': "it('benchmark case', () => {});",
      'notes.txt': "it('not a test file', () => {});",
    });
    const report = inventoryTestCases({ root, repo: 'phantom' });
    expect(report.cases.map((c) => `${c.repo}/${c.file} :: ${c.title}`)).toEqual([
      'phantom/benchmarks/f.test.mjs :: benchmark case',
      'phantom/src/core/deep/b.test.tsx :: nested tsx',
      'phantom/test/a.test.ts :: top',
    ]);
    expect(report.filesScanned).toBe(3);
    expect(report.filesSkipped).toBe(0);
    expect(report.schema).toBe(TEST_CASE_INVENTORY_SCHEMA);
  });

  it('dedupes identical file+title rows and counts them', () => {
    const root = fixture({
      'test/dup.test.ts': [
        "it('same title', () => {});",
        "describe('other suite', () => { it('same title', () => {}); });",
        "it('same title', () => {});",
        "it('different', () => {});",
      ].join('\n'),
    });
    const report = inventoryTestCases({ root, repo: 'phantom' });
    expect(report.cases.map((c) => c.title)).toEqual(['different', 'same title']);
    expect(report.duplicateCases).toBe(2);
  });

  it('honors file and byte budgets and reports truncation', () => {
    const root = fixture({
      'test/one.test.ts': "it('one', () => {});",
      'test/two.test.ts': "it('two', () => {});",
      'test/huge.test.ts': `it('huge', () => {});\n// ${'x'.repeat(2048)}`,
    });
    const report = inventoryTestCases({ root, repo: 'phantom', maxFiles: 2 });
    expect(report.cases.length).toBeLessThanOrEqual(2);
    expect(report.truncated.files).toBe(true);
    const byteReport = inventoryTestCases({ root, repo: 'phantom', maxFileBytes: 64 });
    expect(byteReport.filesSkipped).toBeGreaterThan(0);
  });

  it('throws on a missing or non-directory root', () => {
    expect(() => inventoryTestCases({ root: join(tmpdir(), 'definitely-missing-xyz'), repo: 'phantom' })).toThrow();
    const file = join(mkdtempSync(join(tmpdir(), 'test-case-file-')), 'f.txt');
    writeFileSync(file, 'x');
    expect(() => inventoryTestCases({ root: file, repo: 'phantom' })).toThrow();
  });
});

describe('emitTestSupplyCases', () => {
  it('writes a compact JSON array the gate reads as --existing', async () => {
    const root = fixture({
      'test/supply.test.ts': [
        "it('already covered', () => {});",
        "it('also covered', () => {});",
        "it('third covered', () => {});",
        "it('fourth covered', () => {});",
      ].join('\n'),
    });
    const dir = mkdtempSync(join(tmpdir(), 'test-case-emit-'));
    const outPath = join(dir, 'existing.json');
    const report = emitTestSupplyCases({ root, repo: 'phantom', outPath });
    expect(report.ok).toBe(true);
    expect(report.cases).toBe(4);
    expect(report.bytes).toBe(readFileSync(outPath, 'utf8').length);

    const written = JSON.parse(readFileSync(outPath, 'utf8')) as TestSupplyCase[];
    expect(written).toEqual([
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'already covered' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'also covered' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'fourth covered' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'third covered' },
    ]);

    // The emitted file is a valid --existing input: a candidate repeating a
    // covered title drops as already-known inside a real plan.
    const candidatesPath = join(dir, 'candidates.json');
    const queuePath = join(dir, 'queue.md');
    writeFileSync(candidatesPath, JSON.stringify([
      ...written,
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'brand new case one' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'brand new case two' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'brand new case three' },
      { repo: 'phantom', file: 'test/supply.test.ts', title: 'brand new case four' },
    ]));
    writeFileSync(queuePath, '# queue\n');
    const run = await runTestSupply({ candidatesPath, existingPath: outPath, queuePath });
    const known = run.plan.dropped.filter((d) => d.reason === 'already-known');
    const fresh = run.plan.batches.flatMap((b) => b.titles);
    expect(known).toHaveLength(4);
    expect(fresh).toEqual(expect.arrayContaining(['brand new case one', 'brand new case two', 'brand new case three', 'brand new case four']));
    expect(fresh).not.toContain('already covered');
  });
});
