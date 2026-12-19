import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { RESOLVER, SCHEMA, affectedProjects, graphCoversCommit, lintFiles, normalizeGraph, parseImports, resolveSpecifier, updateGraph } from '../scripts/ci-dep-graph.mjs';

test('parse and resolve relative imports, then update only changed files', () => {
  const files = new Set(['src/a.ts', 'src/b.ts', 'src/web-ui/app.ts']);
  assert.deepEqual(parseImports("import { b } from './b.js';\nexport type { T } from './a.js';\n"), ['./b.js', './a.js']);
  assert.equal(resolveSpecifier('src/web-ui/app.ts', '../a.js', files), 'src/a.ts');
  assert.equal(resolveSpecifier('test/uses.test.ts', '../src/a.js', new Set([...files, 'test/uses.test.ts'])), 'src/a.ts');
  assert.equal(resolveSpecifier('test/nested/uses.test.ts', '../../src/a.js', new Set([...files, 'test/nested/uses.test.ts'])), 'src/a.ts');
  const first = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: 'export const a = 1;\n' },
    { path: 'src/b.ts', hash: '2', text: "import { a } from './a.js';\n" },
    { path: 'src/web-ui/app.ts', hash: '3', text: "import { a } from '../a.js';\n" },
  ]);
  assert.equal(first.reparsed, 3);
  assert.deepEqual(first.graph.files['src/web-ui/app.ts'].imports, ['src/a.ts']);
  const next = updateGraph(first.graph, [
    { path: 'src/a.ts', hash: '1' },
    { path: 'src/b.ts', hash: '9', text: 'export const b = 2;\n' },
    { path: 'src/web-ui/app.ts', hash: '3' },
  ]);
  assert.equal(next.reparsed, 1);
  assert.deepEqual(next.graph.files['src/b.ts'].imports, []);
  assert.throws(() => updateGraph(first.graph, [{ path: 'src/a.ts', hash: '4' }]), /missing text/);
});

test('affected projects follow the graph and fail closed on an unknown module', () => {
  const graph = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: 'export const a = 1;\n' },
    { path: 'src/web-ui/app.ts', hash: '3', text: "import { a } from '../a.js';\n" },
  ]).graph;
  assert.equal(affectedProjects(['docs/guide.md'], graph), 'none');
  assert.equal(affectedProjects(['src/web-ui/app.ts'], graph), 'web');
  assert.equal(affectedProjects(['src/a.ts'], graph), 'both');
  assert.equal(affectedProjects(['src/missing.ts'], graph), 'both');
  assert.equal(affectedProjects(['package-lock.json'], graph), 'both');
  assert.equal(affectedProjects(['README.md'], null), 'none');
  assert.equal(affectedProjects(['src/a.ts'], null), 'both');
  const unresolved = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: "import { missing } from './missing.js';\n" },
    { path: 'src/web-ui/app.ts', hash: '3', text: 'export const app = 1;\n' },
  ]).graph;
  assert.equal(unresolved.unknown, true);
  assert.equal(affectedProjects(['src/a.ts'], unresolved), 'both');
  assert.equal(affectedProjects(['docs/guide.md'], unresolved), 'both');
});

test('a non-literal import is recorded unresolved so selection can fail closed', () => {
  const graph = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: 'export const load = (name) => import(`./${name}.js`);\n' },
    { path: 'src/b.ts', hash: '2', text: "const value = await import('./a.js');\nexport const b = value;\n" },
  ]).graph;
  assert.equal(graph.files['src/a.ts'].dynamic, true);
  assert.equal(graph.unknown, undefined);
  assert.deepEqual(graph.files['src/b.ts'].imports, ['src/a.ts']);
  assert.equal(graph.files['src/b.ts'].dynamic, undefined);
});

test('a graph pinned to HEAD is reused and a foreign pin is not', () => {
  const head = 'a'.repeat(40);
  const pinned = normalizeGraph({
    schema: SCHEMA, commit: head, resolver: RESOLVER, files: { 'src/a.ts': { hash: '1', imports: [] } },
  });
  assert.equal(pinned.commit, head);
  assert.equal(graphCoversCommit(pinned, head), true);
  assert.equal(graphCoversCommit(pinned, 'b'.repeat(40)), false);
  const oldResolver = normalizeGraph({
    schema: SCHEMA, commit: head, resolver: RESOLVER - 1, files: { 'src/a.ts': { hash: '1', imports: [] } },
  });
  assert.equal(oldResolver.resolver, undefined);
  assert.equal(graphCoversCommit(oldResolver, head), false);
  const published = normalizeGraph({ schema: SCHEMA, commit: head, files: { 'src/a.ts': { hash: '1', imports: [] } } });
  assert.equal(published.resolver, undefined);
  assert.equal(graphCoversCommit(published, head), false);
  assert.equal(normalizeGraph({ schema: SCHEMA, commit: 'nope', files: { 'src/a.ts': { hash: '1', imports: [] } } }).commit, undefined);
  assert.equal(graphCoversCommit(normalizeGraph(null), head), false);
});

test('the second update of an unchanged checkout reuses the saved graph', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dep-graph-reuse-'));
  const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/ci-dep-graph.mjs');
  try {
    execFileSync('git', ['init', '-q', '-b', 'master'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'ci@example.invalid'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'ci'], { cwd: dir });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'a'], { cwd: dir });
    const out = join(dir, 'graph.json');
    const run = () => execFileSync('node', [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
    assert.match(run(), /1 files, 1 reparsed/);
    assert.match(run(), /reused 1 files at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lint selection adds direct importers of a changed module', () => {
  const graph = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: 'export const a = 1;\n' },
    { path: 'src/b.ts', hash: '2', text: "import { a } from './a.js';\n" },
  ]).graph;
  assert.deepEqual(lintFiles(['src/a.ts'], graph), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(lintFiles(['docs/guide.md'], graph), []);
});

test('update stamps HEAD and rebuilds edges from a graph outside this history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-dep-graph-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'user.name', 'ci');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), "import { b } from './b.js';\n");
  writeFileSync(join(dir, 'src/b.ts'), 'export const b = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/ci-dep-graph.mjs');
  const out = join(dir, 'dep-graph.json');
  const run = () => execFileSync(process.execPath, [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
  run();
  const first = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(first.commit, git('rev-parse', 'HEAD'));
  assert.equal(first.resolver, RESOLVER);
  assert.deepEqual(first.files['src/a.ts'].imports, ['src/b.ts']);
  assert.match(run(), /reused 2 files at /);
  first.commit = 'b'.repeat(40);
  first.files['src/a.ts'].imports = ['src/missing.ts'];
  writeFileSync(out, JSON.stringify(first));
  const logged = execFileSync(process.execPath, [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
  const rebuilt = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(rebuilt.commit, git('rev-parse', 'HEAD'));
  // Stored content scans are history-free: the foreign graph's edges are
  // re-resolved against this checkout (tampered edge discarded), no reparse.
  assert.deepEqual(rebuilt.files['src/a.ts'].imports, ['src/b.ts']);
  assert.match(logged, /0 reparsed/);
  // A legacy foreign node without a content scan is reparsed, not trusted.
  rebuilt.commit = 'b'.repeat(40);
  rebuilt.files['src/a.ts'].imports = ['src/missing.ts'];
  delete rebuilt.files['src/a.ts'].scan;
  writeFileSync(out, JSON.stringify(rebuilt));
  const legacy = execFileSync(process.execPath, [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')).files['src/a.ts'].imports, ['src/b.ts']);
  assert.match(legacy, /1 reparsed/);
});

test('an unscanned node in the same history is reparsed once and stores its scan', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-dep-graph-heal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'user.name', 'ci');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), "import { b } from './b.js';\n");
  writeFileSync(join(dir, 'src/b.ts'), 'export const b = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  const script = join(dirname(fileURLToPath(import.meta.url)), '../scripts/ci-dep-graph.mjs');
  const out = join(dir, 'dep-graph.json');
  const run = () => execFileSync(process.execPath, [script, 'update', '--out', out], { cwd: dir, encoding: 'utf8' });
  run();
  // A graph published before content scans: pinned to an ancestor of HEAD,
  // with nodes that carry edges but no scan.
  const legacy = JSON.parse(readFileSync(out, 'utf8'));
  for (const node of Object.values(legacy.files)) delete node.scan;
  writeFileSync(out, JSON.stringify(legacy));
  writeFileSync(join(dir, 'src/c.ts'), 'export const c = 1;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'next');
  assert.match(run(), /3 files, 3 reparsed/);
  const healed = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(healed.files['src/a.ts'].imports, ['src/b.ts']);
  for (const node of Object.values(healed.files)) assert.ok(node.scan, 'every node stores its content scan');
  // The healed graph is reused from outside this history without a reparse,
  // with the same edges a cold build produces.
  healed.commit = 'b'.repeat(40);
  writeFileSync(out, JSON.stringify(healed));
  assert.match(run(), /3 files, 0 reparsed/);
  const reused = JSON.parse(readFileSync(out, 'utf8'));
  rmSync(out);
  assert.match(run(), /3 files, 3 reparsed/);
  const cold = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(reused.files, cold.files);
});

test('updateGraph reparses an unchanged node that has no stored scan', () => {
  const { graph } = updateGraph(null, [
    { path: 'src/a.ts', hash: '1', text: "import { b } from './b.js';\n" },
    { path: 'src/b.ts', hash: '2', text: 'export const b = 1;\n' },
  ]);
  delete graph.files['src/a.ts'].scan;
  assert.throws(() => updateGraph(graph, [{ path: 'src/a.ts', hash: '1' }, { path: 'src/b.ts', hash: '2' }]), /unscanned graph file src\/a\.ts/);
  const next = updateGraph(graph, [
    { path: 'src/a.ts', hash: '1', text: "import { b } from './b.js';\n" },
    { path: 'src/b.ts', hash: '2' },
  ]);
  assert.equal(next.reparsed, 1);
  assert.deepEqual(next.graph.files['src/a.ts'].imports, ['src/b.ts']);
  assert.ok(next.graph.files['src/a.ts'].scan);
});

test('lexical scanner ignores comments, strings, regexes, and method names while keeping real imports and package.json', () => {
  const { graph } = updateGraph(null, [
    { path: 'src/target.ts', hash: '1', text: 'export const t = 1;\n' },
    {
      path: 'src/clean.ts',
      hash: '2',
      text: [
        "// lazy import() and import { nope } from './missing-line.js'",
        "/* Example: component: lazy(() => import('./MissingPane.js')) */",
        "const fixture = \"const { add } = require('./src/math.js');\";",
        "const snippet = `import('./lazy.js'); await import(${JSON.stringify('x')});`;",
        'const flagRe = /^(?:--import(?:=|$)|--require(?:=|$))/;',
        'class Store { async import(doc: unknown) { return doc; } }',
        'export async function run(store: Store) { return store.import({}); }',
        "export type M = readonly import('./target.js').T[];",
        "export const load = async () => import('./target.js' as string);",
        "export { version } from '../package.json';",
      ].join('\n'),
    },
    {
      path: 'src/dynamic.ts',
      hash: '3',
      text: 'export const load = (p: string) => import(/* @vite-ignore */ p);\n',
    },
    {
      path: 'src/concat.ts',
      hash: '4',
      text: "export const load = (name: string) => import('./' + name);\n",
    },
    { path: 'src/web-ui/app.ts', hash: '5', text: 'export const app = 1;\n' },
  ]);
  assert.equal(graph.unknown, undefined);
  assert.equal(graph.files['src/clean.ts'].dynamic, undefined);
  assert.equal(graph.files['src/clean.ts'].unresolved, undefined);
  assert.deepEqual(graph.files['src/clean.ts'].imports, ['src/target.ts', 'src/target.ts']);
  assert.equal(graph.files['src/dynamic.ts'].dynamic, true);
  assert.equal(graph.files['src/concat.ts'].dynamic, true);
  assert.equal(affectedProjects(['src/clean.ts'], graph), 'backend');
  assert.equal(affectedProjects(['src/web-ui/app.ts'], graph), 'web');
  assert.equal(affectedProjects(['docs/README.md'], graph), 'none');
});
