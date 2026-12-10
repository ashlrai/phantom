/**
 * test-case-inventory.ts — the producer half of the DRIVER-3 test-supply
 * gate's `--existing` input.
 *
 * `phm fleet test-supply` dedups caller-supplied candidate cases against a
 * snapshot of the cases already in the repository, but nothing generated
 * that snapshot: an honest `existing` file means enumerating every declared
 * vitest case across ~9k `.test.*` files, which no hand-written JSON can
 * do. This module scans a checkout and emits exactly the
 * `{repo, file, title}` rows the gate consumes, so `--existing` becomes a
 * generated artifact instead of an impossible manual one.
 *
 * What counts as a case: a call to `it`, `test`, `xit` or `xtest` —
 * including the member-call forms vitest registers (`it.each(table)(...)`,
 * `it.skip(...)`, `test.todo(...)`, `test.extend(fixtures)(...)`,
 * `it.skipIf(cond)(...)`, `test.runIf(cond)(...)`,
 * `test.override(fixtures)(...)`, `test.scoped(fixtures)(...)`, …) —
 * whose first argument is a string literal or a no-substitution template
 * literal. The recorded `title` is the literal's cooked text: the exact
 * test title, or the printf-style template `it.each` expands at run
 * time. `describe`/`suite` containers are not cases. Titles are read
 * through the TypeScript parser (the same compiler the repo already
 * depends on for preparation-typecheck), never regexed, so comments,
 * strings and nested syntax cannot forge or hide a case.
 *
 * `const` bindings that alias a test callable count as cases too:
 * `const posixIt = it.skipIf(...)`, `const myTest = test.extend(...)`,
 * a plain `const t = test`, and chains of them (`const a = it.skip;
 * const b = a`) resolve file-wide by name, so `posixIt('...')` or
 * `myTest.each(table)('...')` register like the direct forms.
 *
 * Conditional and fixture-scoped forms count as cases because they
 * register real ones: `skipIf`/`runIf` gates decide at run time whether
 * the case executes, never whether it exists — a candidate proposing a
 * `skipIf` case's title would still mint a duplicate on the platforms
 * where it runs, so the dedup oracle must see it. `override`/`scoped`
 * return the same callable `extend` does. `fit`/`ftest` are not vitest
 * API and never register cases, so they stay out of the callee set.
 *
 * Honesty rules, same as every other evidence producer:
 *  - Read-only over the checkout. Nothing under `root` is written; the
 *    only write is the caller-chosen `--emit-existing` output file,
 *    replaced atomically.
 *  - Bounded. File count, per-file bytes and total scanned bytes are
 *    capped; a truncated scan says so in `truncated` rather than
 *    implying full coverage.
 *  - Under-counting is the unsafe direction (a candidate for a real case
 *    would mint a duplicate), so anything the parser cannot read
 *    contributes nothing and the file counts as skipped — never a
 *    guessed case. Over-counting is the safe direction and is still
 *    reported: `filesSkipped` names files that yielded no parse.
 *  - Known blind spots, stated not hidden: aliases bound by `let`/`var`
 *    or destructuring, `describe`-scoped helpers that wrap `it`, and
 *    non-vitest runners' case syntax are not inventoried. `const`
 *    alias resolution is per file by name: a `const` whose initializer
 *    is itself a registration call (`const r = it('t', f)`) marks the
 *    name too — harmless, since that return value is not callable and
 *    `r('...')` cannot appear in compiling code (the safe direction).
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

import ts from 'typescript';

import { TEST_SUPPLY_FILE_PATTERN, type TestSupplyCase } from './test-supply.js';

export const TEST_CASE_INVENTORY_SCHEMA = 'fleet.test-supply-cases.v1';
/** The fleet checkout convention merged-pr-feed and siblings already use. */
export function defaultTestSupplyCasesRoot(homeDir: string = homedir()): string {
  return join(homeDir, 'Projects', 'ashlrai', 'phantom');
}

/** Scan bounds: generous over today's ~9k files / ~90 MB of test sources. */
export const TEST_CASE_MAX_FILES = 32_768;
export const TEST_CASE_MAX_FILE_BYTES = 1024 * 1024;
export const TEST_CASE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

/**
 * Directories never descended: VCS internals, dependency trees and build
 * output. Build output matters — `dist/` can carry compiled copies of
 * test files whose cases are not source cases.
 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', '.next', 'coverage', '.turbo', '.cache',
  '.parcel-cache', '.vite', 'myapp', '.ashlrcode',
]);

/** Vitest's global case callees; `describe`/`suite`/`context` are containers. */
const TEST_CALLEES = new Set(['it', 'test', 'xit', 'xtest']);
/**
 * Member calls that still register a case when chained off a test callee:
 * `it.each(table)(title)`, `it.skip(title)`, `test.todo(title)`,
 * `test.extend(fixtures)(title)`, the conditional `skipIf`/`runIf`
 * gates (which return the same callable), the fixture-scoped
 * `override`/`scoped` forms, and the concurrency/retry modifiers.
 */
const TEST_MODIFIERS = new Set([
  'each', 'for', 'skip', 'skipIf', 'runIf', 'todo', 'only', 'concurrent',
  'sequential', 'fails', 'retry', 'extend', 'override', 'scoped',
]);

const TEST_FILE_NAME = /\.test\.[cm]?[jt]sx?$/;

function scriptKind(file: string): ts.ScriptKind {
  if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * True when `expr` names a vitest case call: an `it`/`test`/`xit`/`xtest`
 * identifier — or a resolved `const` alias of one, when `isTestRoot`
 * admits it — or a member chain rooted at one whose every member is a
 * case modifier (`it.each`, `test.skip.concurrent`, …). Calls and
 * property accesses interleave freely — `it.skipIf(c)` returns a
 * callable, so `it.skipIf(c).each(table)('title')` chains a call between
 * two members — so the walk unwraps both node kinds until the root
 * identifier; every recorded member must still be a modifier.
 */
function isTestCallee(expr: ts.Expression, isTestRoot: (name: string) => boolean): boolean {
  const members: string[] = [];
  let e = expr;
  for (;;) {
    if (ts.isCallExpression(e)) { e = e.expression; continue; }
    if (ts.isPropertyAccessExpression(e)) { members.push(e.name.text); e = e.expression; continue; }
    break;
  }
  return ts.isIdentifier(e) && isTestRoot(e.text) && members.every((m) => TEST_MODIFIERS.has(m));
}

/**
 * Names bound by `const` to a vitest test callable, resolved to a
 * fixpoint so alias chains (`const a = it.skip; const b = a`) resolve
 * regardless of declaration order. Only `const` declarations qualify —
 * a `let`/`var` binding can be reassigned, so its initializer proves
 * nothing about later calls. Matching is per file by name and any one
 * initializer is enough: an unrelated same-named `const` bound to a
 * test callable marks the name for the whole file (over-count, the
 * safe direction). Only identifier, property-access and call
 * initializers are kept — every other shape fails `isTestCallee`
 * immediately.
 */
function testAliasNames(sf: ts.SourceFile): Set<string> {
  const inits = new Map<string, ts.Expression[]>();
  const collect = (node: ts.Node): void => {
    // The source file is parsed without parent pointers, so constness is
    // read off the declaration list's own flags rather than combined flags.
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const) !== 0) {
      for (const decl of node.declarations) {
        const init = decl.initializer;
        if (
          ts.isIdentifier(decl.name)
          && init !== undefined
          && (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init) || ts.isCallExpression(init))
        ) {
          const list = inits.get(decl.name.text);
          if (list === undefined) inits.set(decl.name.text, [init]);
          else list.push(init);
        }
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const resolved = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    const isTestRoot = (name: string) => TEST_CALLEES.has(name) || resolved.has(name);
    for (const [name, exprs] of inits) {
      if (resolved.has(name)) continue;
      if (exprs.some((init) => isTestCallee(init, isTestRoot))) {
        resolved.add(name);
        changed = true;
      }
    }
  }
  return resolved;
}

/** First-argument literal titles of every test call in one parsed file. */
function caseTitlesOf(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind(fileName));
  const aliases = testAliasNames(sf);
  const isTestRoot = (name: string) => TEST_CALLEES.has(name) || aliases.has(name);
  const titles: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isTestCallee(node.expression, isTestRoot)) {
      const first = node.arguments[0];
      if (first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        titles.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return titles;
}

export interface TestCaseInventoryOptions {
  /** Checkout root scanned for `*.test.*` files; relative case paths come from it. */
  root: string;
  /** Fleet repo label stamped on every emitted row (e.g. 'phantom'). */
  repo: string;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface TestCaseInventory {
  schema: typeof TEST_CASE_INVENTORY_SCHEMA;
  repo: string;
  root: string;
  /** `.test.*` files parsed successfully. */
  filesScanned: number;
  /**
   * Entries skipped: directories that could not be listed, plus test
   * files skipped for oversize, unreadable, symlink refusal, parse
   * failure or budget stop.
   */
  filesSkipped: number;
  /** `{repo, file, title}` rows, sorted by file then title, deduped per file+title. */
  cases: TestSupplyCase[];
  /** Rows dropped because an identical file+title was already emitted. */
  duplicateCases: number;
  truncated: { files: boolean; totalBytes: boolean };
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * Scan `root` for vitest case titles. Pure over the filesystem: reads
 * only, writes nothing, never throws on a single bad file — an unreadable
 * or oversize file counts as skipped and the scan continues. A missing
 * root throws: there is no honest inventory of nothing.
 */
export function inventoryTestCases(opts: TestCaseInventoryOptions): TestCaseInventory {
  const maxFiles = opts.maxFiles ?? TEST_CASE_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? TEST_CASE_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? TEST_CASE_MAX_TOTAL_BYTES;
  const rootStat = statSync(opts.root);
  if (!rootStat.isDirectory()) throw new Error(`test-case inventory root is not a directory: ${opts.root}`);

  const cases = new Map<string, TestSupplyCase>();
  let filesScanned = 0;
  let filesSkipped = 0;
  let duplicateCases = 0;
  let totalBytes = 0;
  let fileBudgetHit = false;
  let byteBudgetHit = false;

  const stack: string[] = [opts.root];
  while (stack.length > 0 && !fileBudgetHit && !byteBudgetHit) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      filesSkipped += 1;
      continue;
    }
    for (const entry of entries) {
      if (fileBudgetHit || byteBudgetHit) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Descend hidden dirs too (.github/tests carries node:test suites);
        // only the named skip set and VCS/dependency/build trees stay out.
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      // Dirent types can be DT_UNKNOWN on some filesystems, so lstat
      // settles directories (still descended) and symlinks (never
      // followed out of root) before the cheap name gate.
      let st;
      try {
        st = lstatSync(full);
      } catch {
        filesSkipped += 1;
        continue;
      }
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      if (st.isSymbolicLink()) {
        // A symlinked test file is refused but counted — it is evidence
        // the scan chose not to read.
        if (TEST_FILE_NAME.test(entry.name)) filesSkipped += 1;
        continue;
      }
      if (!st.isFile() || !TEST_FILE_NAME.test(entry.name)) continue;
      const rel = toPosix(relative(opts.root, full));
      if (!TEST_SUPPLY_FILE_PATTERN.test(rel) || rel.split('/').some((p) => p === '.' || p === '..')) continue;
      if (filesScanned + filesSkipped >= maxFiles) { fileBudgetHit = true; break; }
      const size = st.size;
      if (size > maxFileBytes || totalBytes + size > maxTotalBytes) {
        filesSkipped += 1;
        if (totalBytes + size > maxTotalBytes) byteBudgetHit = true;
        continue;
      }
      let source: string;
      try {
        source = readFileSync(full, 'utf8');
      } catch {
        filesSkipped += 1;
        continue;
      }
      totalBytes += size;
      let titles: string[];
      try {
        titles = caseTitlesOf(source, rel);
      } catch {
        filesSkipped += 1;
        continue;
      }
      filesScanned += 1;
      for (const title of titles) {
        const trimmed = title.trim().replace(/\s+/g, ' ');
        if (!trimmed) continue;
        const key = `${rel}\0${trimmed}`;
        if (cases.has(key)) { duplicateCases += 1; continue; }
        cases.set(key, { repo: opts.repo, file: rel, title: trimmed });
      }
    }
  }

  const sorted = [...cases.values()].sort((a, b) =>
    a.file === b.file ? a.title.localeCompare(b.title) : a.file.localeCompare(b.file));
  return {
    schema: TEST_CASE_INVENTORY_SCHEMA,
    repo: opts.repo,
    root: opts.root,
    filesScanned,
    filesSkipped,
    cases: sorted,
    duplicateCases,
    truncated: { files: fileBudgetHit, totalBytes: byteBudgetHit },
  };
}

export interface EmitTestSupplyCasesOptions extends TestCaseInventoryOptions {
  /** Destination JSON-array file, written atomically (temp + rename). */
  outPath: string;
}

export interface TestSupplyCasesEmitReport {
  schema: typeof TEST_CASE_INVENTORY_SCHEMA;
  ok: true;
  repo: string;
  root: string;
  out: string;
  filesScanned: number;
  filesSkipped: number;
  cases: number;
  duplicateCases: number;
  truncated: { files: boolean; totalBytes: boolean };
  /** Bytes written to `out` (the compact JSON array plus newline). */
  bytes: number;
}

/**
 * Scan `root` and write the `{repo,file,title}` array `phm fleet
 * test-supply --existing` reads. The payload is compact JSON — a full
 * suite snapshot is several MB and the gate's stable-file reader bounds
 * it, so whitespace would only spend the budget.
 */
export function emitTestSupplyCases(opts: EmitTestSupplyCasesOptions): TestSupplyCasesEmitReport {
  const inventory = inventoryTestCases(opts);
  const payload = `${JSON.stringify(inventory.cases)}\n`;
  mkdirSync(dirname(opts.outPath), { recursive: true });
  const tmp = `${opts.outPath}.tmp-${process.pid}`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, opts.outPath);
  return {
    schema: TEST_CASE_INVENTORY_SCHEMA,
    ok: true,
    repo: inventory.repo,
    root: inventory.root,
    out: opts.outPath,
    filesScanned: inventory.filesScanned,
    filesSkipped: inventory.filesSkipped,
    cases: inventory.cases.length,
    duplicateCases: inventory.duplicateCases,
    truncated: inventory.truncated,
    bytes: Buffer.byteLength(payload, 'utf8'),
  };
}
