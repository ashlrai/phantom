/**
 * test-case-inventory.ts — the producer half of BOTH DRIVER-3
 * test-supply gate inputs.
 *
 * `phm fleet test-supply` dedups caller-supplied candidate cases against a
 * snapshot of the cases already in the repository, but nothing generated
 * either snapshot: an honest `existing` file means enumerating every
 * declared vitest case across ~9k `.test.*` files, which no hand-written
 * JSON can do. This module scans a checkout and emits exactly the
 * `{repo, file, title}` rows the gate consumes — `--emit-existing` for
 * the dedup oracle, `--emit-candidates` for the supply itself — so both
 * inputs become generated artifacts instead of impossible manual ones.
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
 * Every case also resolves its effective vitest mode — `run`, `skip`,
 * `only` or `todo` — the way the runner itself computes it: chain
 * members and the options object merge per flag (`test.skip.todo` and
 * `test.todo.skip` register identically — order never matters), a
 * literal option value overrides the chain flag for that key, and
 * `only` beats `skip` beats `todo` beats `run`. `skipIf`/`runIf` are
 * conditional getters the scan cannot evaluate, so they count as
 * `skip` — the conservative read, since `skip` outranks `todo`. A
 * title-only call — `test('name')`, `it('name', {retry: 2})` — is `todo`
 * at run time when no implementation argument arrives, so it counts as
 * a candidate too. Only `todo` changes the emitted partition: a
 * todo-mode case is a declared-but-non-verifying test — the recorded
 * intent a `--candidates` row names — so `--emit-existing` excludes it
 * (a candidate for its title SHOULD mint: the work is to make the
 * declaration verify) and `--emit-candidates` emits exactly those rows.
 * `skip`/`only` cases stay in `existing`: they hold a real, implemented
 * title the dedup oracle must protect.
 *
 * `const` bindings that alias a test callable count as cases too, and
 * the alias carries its registration mode: `const posixIt =
 * it.skipIf(...)`, `const myTest = test.extend(...)`, `const todoIt =
 * test.todo`, a plain `const t = test`, and chains of them (`const a =
 * it.skip; const b = a.todo`) resolve file-wide by name to a mode, so
 * `posixIt('...')`, `myTest.each(table)('...')` and `todoIt('...')`
 * register — and partition — like the direct forms. An alias is `todo`
 * only when every initializer that resolves as a test callable resolves
 * to `todo` and none fails to resolve: mixed or partially-unknown
 * bindings stay `run`, because a candidate must be provably todo —
 * emitting a real case as supply would mint a duplicate.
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
 *    only write is the caller-chosen emit output file(s), replaced
 *    atomically.
 *  - Bounded. File count, per-file bytes and total scanned bytes are
 *    capped; a truncated scan says so in `truncated` rather than
 *    implying full coverage.
 *  - Under-counting `existing` is the unsafe direction (a candidate for
 *    a real case would mint a duplicate), so anything the parser cannot
 *    read contributes nothing and the file counts as skipped — never a
 *    guessed case. Over-counting is the safe direction and is still
 *    reported: `filesSkipped` names files that yielded no parse.
 *    Under-counting `candidates` is equally safe: a missed todo simply
 *    waits for a later scan, while a false candidate mints duplicate
 *    work — so todo requires proof, never benefit of the doubt.
 *  - Known blind spots, stated not hidden: aliases bound by `let`/`var`
 *    or destructuring, `describe`-scoped helpers that wrap `it`,
 *    non-literal option values (`{todo: someFlag}`), and non-vitest
 *    runners' case syntax are not inventoried. `const` alias resolution
 *    is per file by name: a `const` whose initializer is itself a
 *    registration call (`const r = it('t', f)`) marks the name too —
 *    harmless, since that return value is not callable and `r('...')`
 *    cannot appear in compiling code (the safe direction).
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
 * The mode a bare callee registers: `it`/`test` run, while `xit`/`xtest`
 * are the jest-compat skip aliases — `xit.todo('x')` merges `{skip,todo}`
 * and `skip` wins, exactly like `it.skip.todo`.
 */
const TEST_CALLEE_MODES: Readonly<Record<string, CaseMode>> = {
  it: 'run',
  test: 'run',
  xit: 'skip',
  xtest: 'skip',
};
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

/** Effective vitest registration mode; only 'todo' moves a row to candidates. */
type CaseMode = 'run' | 'skip' | 'only' | 'todo';

/** The three mode flags a chain context or options object can carry. */
type ModeFlag = 'skip' | 'only' | 'todo';
const MODE_FLAGS: readonly ModeFlag[] = ['only', 'skip', 'todo']; // priority order

/**
 * A mode flag's resolved state: `'true'`/`'false'` when proven, `'unknown'`
 * when a non-literal options value or an opaque object could decide it.
 * `unknown` can never prove `todo` — a false candidate mints duplicate
 * work, so doubt always resolves toward `cases`, never `candidates`.
 */
type FlagState = 'true' | 'false' | 'unknown';

/**
 * The mode flag a chain member contributes. `skip`/`only`/`todo` set
 * their own flag — chainable getters accumulate, so member ORDER does
 * not matter (`test.skip.todo` and `test.todo.skip` register identically).
 * `skipIf`/`runIf` are conditional getters that return `this.skip` or
 * `this` on a runtime condition the scan cannot evaluate; counting them
 * as `skip` is the conservative read (the case might be disabled, and
 * `skip` outranks `todo` in vitest's mode priority, so a `todo`-looking
 * chain with a gate stays in `existing` — a missed candidate at worst).
 */
function memberFlag(member: string): ModeFlag | null {
  if (member === 'skip' || member === 'only' || member === 'todo') return member;
  if (member === 'skipIf' || member === 'runIf') return 'skip';
  return null;
}

/** Mode flags contributed by a resolved base mode (a `const` alias root). */
function modeFlagSet(mode: CaseMode): Set<ModeFlag> {
  const flags = new Set<ModeFlag>();
  if (mode !== 'run') flags.add(mode);
  return flags;
}

/**
 * Resolve the effective registration mode the way vitest's runner does:
 * chain flags and the options object merge per key — a literal option
 * value overrides the chain flag for that key — then `only` beats `skip`
 * beats `todo` beats `run`. An `unknown` flag at a priority level blocks
 * every determination below it: the mode cannot be proven, so the case
 * stays out of `candidates`.
 */
function resolveMode(
  chain: ReadonlySet<ModeFlag>,
  options: Partial<Record<ModeFlag, FlagState>>,
): CaseMode | 'unknown' {
  for (const key of MODE_FLAGS) {
    const option = options[key];
    const state: FlagState = option ?? (chain.has(key) ? 'true' : 'false');
    if (state === 'true') return key;
    if (state === 'unknown') return 'unknown';
  }
  return 'run';
}

/**
 * A test callee decomposed: the root identifier and the member names
 * between it and the call, collected outermost-first. `test.skip.todo('x')`
 * yields members `['todo', 'skip']`, `test.each(t).skip('x')` yields
 * `['skip', 'each']`.
 */
interface TestCalleeParts {
  root: string;
  members: string[];
}

/**
 * Decompose `expr` when it names a vitest case call: an
 * `it`/`test`/`xit`/`xtest` identifier — or a resolved `const` alias of
 * one, when `isTestRoot` admits it — or a member chain rooted at one
 * whose every member is a case modifier (`it.each`, `test.skip.concurrent`,
 * …). Calls and property accesses interleave freely — `it.skipIf(c)`
 * returns a callable, so `it.skipIf(c).each(table)('title')` chains a
 * call between two members — so the walk unwraps both node kinds until
 * the root identifier; every recorded member must still be a modifier.
 */
function testCalleeParts(expr: ts.Expression, isTestRoot: (name: string) => boolean): TestCalleeParts | null {
  const members: string[] = [];
  let e = expr;
  for (;;) {
    if (ts.isCallExpression(e)) { e = e.expression; continue; }
    if (ts.isPropertyAccessExpression(e)) { members.push(e.name.text); e = e.expression; continue; }
    break;
  }
  if (!ts.isIdentifier(e) || !isTestRoot(e.text)) return null;
  if (!members.every((m) => TEST_MODIFIERS.has(m))) return null;
  return { root: e.text, members };
}

/**
 * Mode flags a call's options object sets, scanned over the two
 * argument positions vitest has accepted options in — `test(name,
 * options, fn)` in every version and `test(name, fn, options)` in
 * Vitest 3 (removed in 4, where the object there throws; a checkout old
 * enough to use it still scans honestly). Literal `true`/`false` are
 * proven states; any other value form — identifier, call, shorthand,
 * spread or computed key — makes its key (or the whole object, for
 * spread/computed) `unknown` rather than guessed.
 */
function optionFlags(node: ts.CallExpression): Partial<Record<ModeFlag, FlagState>> {
  const flags: Partial<Record<ModeFlag, FlagState>> = {};
  const isModeKey = (key: string): key is ModeFlag => key === 'skip' || key === 'only' || key === 'todo';
  for (const arg of node.arguments.slice(1, 3)) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    let opaque = false;
    for (const prop of arg.properties) {
      if (ts.isSpreadAssignment(prop)) { opaque = true; continue; }
      if (ts.isShorthandPropertyAssignment(prop)) {
        if (isModeKey(prop.name.text)) flags[prop.name.text] = 'unknown';
        continue;
      }
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name;
      if (ts.isComputedPropertyName(name)) { opaque = true; continue; }
      const key = ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null;
      if (key === null || !isModeKey(key)) continue;
      if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) flags[key] = 'true';
      else if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) flags[key] = 'false';
      else flags[key] = 'unknown';
    }
    if (opaque) {
      // A spread or computed key could carry any mode flag — nothing in
      // this object is provable, including keys set before it.
      for (const key of MODE_FLAGS) flags[key] = 'unknown';
    }
  }
  return flags;
}

/**
 * Names bound by `const` to a vitest test callable, resolved to a
 * fixpoint so alias chains (`const a = it.skip; const b = a.todo`)
 * resolve regardless of declaration order. Only `const` declarations
 * qualify — a `let`/`var` binding can be reassigned, so its initializer
 * proves nothing about later calls. Matching is per file by name and
 * any one initializer is enough to mark the name (over-count, the safe
 * direction for case detection) — but the resolved MODE is `todo` only
 * when every initializer resolves to `todo` and none fails to resolve:
 * a mixed or partially-unknown binding could be a real case at the call
 * site, and a false candidate mints duplicate work, so doubt resolves
 * to `run`. Only identifier, property-access and call initializers are
 * kept — every other shape fails `testCalleeParts` immediately.
 */
function testAliases(sf: ts.SourceFile): Map<string, CaseMode> {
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

  const modes = new Map<string, CaseMode>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, exprs] of inits) {
      if (modes.has(name)) continue;
      const resolved: CaseMode[] = [];
      let unresolved = 0;
      for (const init of exprs) {
        const parts = testCalleeParts(init, (n) => TEST_CALLEES.has(n) || modes.has(n));
        if (parts === null) { unresolved += 1; continue; }
        const base = TEST_CALLEES.has(parts.root) ? TEST_CALLEE_MODES[parts.root]! : modes.get(parts.root)!;
        if (base === undefined) { unresolved += 1; continue; }
        const chain = modeFlagSet(base);
        for (const member of parts.members) {
          const flag = memberFlag(member);
          if (flag !== null) chain.add(flag);
        }
        const mode = resolveMode(chain, {});
        resolved.push(mode === 'unknown' ? 'run' : mode);
      }
      if (resolved.length === 0) continue;
      const provable = unresolved === 0 && resolved.every((m) => m === resolved[0]);
      modes.set(name, provable ? resolved[0]! : 'run');
      changed = true;
    }
  }
  return modes;
}

/**
 * Whether the call carries an implementation argument. Vitest treats a
 * title-only call — `test('name')`, `it('name', {retry: 2})` — as `todo`
 * when no function arrives in the option/fn positions, so every
 * post-title argument must be an object literal (options) for the call
 * to prove handler-less. An identifier, call or any other expression
 * could be the function, so it counts as a handler — doubt resolves to
 * `run`, the safe side.
 */
function hasNoHandler(node: ts.CallExpression): boolean {
  return node.arguments.slice(1, 3).every((arg) => ts.isObjectLiteralExpression(arg));
}

/** First-argument literal case entries — title plus todo-mode flag — of one parsed file. */
function caseEntriesOf(source: string, fileName: string): { title: string; todo: boolean }[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, scriptKind(fileName));
  const aliases = testAliases(sf);
  const isTestRoot = (name: string) => TEST_CALLEES.has(name) || aliases.has(name);
  const entries: { title: string; todo: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const parts = testCalleeParts(node.expression, isTestRoot);
      const first = node.arguments[0];
      if (
        parts !== null
        && first !== undefined
        && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
      ) {
        const base = TEST_CALLEES.has(parts.root) ? TEST_CALLEE_MODES[parts.root]! : aliases.get(parts.root)!;
        const chain = modeFlagSet(base);
        for (const member of parts.members) {
          const flag = memberFlag(member);
          if (flag !== null) chain.add(flag);
        }
        const mode = resolveMode(chain, optionFlags(node));
        const todo = mode === 'todo' || (mode === 'run' && hasNoHandler(node));
        entries.push({ title: first.text, todo });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return entries;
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
  /**
   * `{repo, file, title}` rows for cases that are not todo-mode — the
   * `--emit-existing` snapshot. Skip/only/conditional cases stay here:
   * they hold a real title the dedup oracle must protect.
   */
  cases: TestSupplyCase[];
  /**
   * `{repo, file, title}` rows for todo-mode cases — declared but never
   * verifying — the `--emit-candidates` snapshot. Deduped per
   * file+title independently of `cases`, so a file holding both
   * `test.todo('x')` and `it('x', f)` reports both rows: the real case
   * still blocks a candidate while the todo remains visible supply.
   */
  todos: TestSupplyCase[];
  /** Rows dropped because an identical file+title(+mode) was already emitted. */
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
  const todos = new Map<string, TestSupplyCase>();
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
      let entries: { title: string; todo: boolean }[];
      try {
        entries = caseEntriesOf(source, rel);
      } catch {
        filesSkipped += 1;
        continue;
      }
      filesScanned += 1;
      for (const entry of entries) {
        const trimmed = entry.title.trim().replace(/\s+/g, ' ');
        if (!trimmed) continue;
        // The partition is part of the dedup key: a todo and a real case
        // may share a title, and each partition must keep its own row.
        const key = `${rel}\0${entry.todo ? 'todo' : 'case'}\0${trimmed}`;
        const table = entry.todo ? todos : cases;
        if (table.has(key)) { duplicateCases += 1; continue; }
        table.set(key, { repo: opts.repo, file: rel, title: trimmed });
      }
    }
  }

  const byFileThenTitle = (a: TestSupplyCase, b: TestSupplyCase): number =>
    a.file === b.file ? a.title.localeCompare(b.title) : a.file.localeCompare(b.file);
  return {
    schema: TEST_CASE_INVENTORY_SCHEMA,
    repo: opts.repo,
    root: opts.root,
    filesScanned,
    filesSkipped,
    cases: [...cases.values()].sort(byFileThenTitle),
    todos: [...todos.values()].sort(byFileThenTitle),
    duplicateCases,
    truncated: { files: fileBudgetHit, totalBytes: byteBudgetHit },
  };
}

/** Which inventory partition an emit writes: the dedup oracle or the supply. */
export type TestSupplySnapshotKind = 'existing' | 'candidates';

export interface EmitTestSupplyCasesOptions extends TestCaseInventoryOptions {
  /** Destination JSON-array file, written atomically (temp + rename). */
  outPath: string;
  /**
   * Partition to write: `'existing'` (default) emits the non-todo cases
   * `--existing` dedups against; `'candidates'` emits the todo-mode
   * cases `--candidates` consumes.
   */
  kind?: TestSupplySnapshotKind;
}

export interface EmitTestSupplySnapshotsOptions extends TestCaseInventoryOptions {
  /** Destination for the non-todo partition; omit to skip it. */
  existingOut?: string;
  /** Destination for the todo partition; omit to skip it. */
  candidatesOut?: string;
}

export interface TestSupplyCasesEmitReport {
  schema: typeof TEST_CASE_INVENTORY_SCHEMA;
  ok: true;
  kind: TestSupplySnapshotKind;
  repo: string;
  root: string;
  out: string;
  filesScanned: number;
  filesSkipped: number;
  /** `{repo,file,title}` rows written to `out`. */
  cases: number;
  /** Todo-mode cases the scan found — the rows written when kind='candidates'. */
  todoCases: number;
  duplicateCases: number;
  truncated: { files: boolean; totalBytes: boolean };
  /** Bytes written to `out` (the compact JSON array plus newline). */
  bytes: number;
}

/**
 * Write one partition's rows as the compact JSON array a gate input
 * reads, atomically (temp + rename, mode 0600). Returns the byte size.
 */
function writeCaseRows(outPath: string, rows: TestSupplyCase[]): number {
  const payload = `${JSON.stringify(rows)}\n`;
  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp-${process.pid}`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, outPath);
  return Buffer.byteLength(payload, 'utf8');
}

function emitReport(
  inventory: TestCaseInventory,
  kind: TestSupplySnapshotKind,
  outPath: string,
  rows: TestSupplyCase[],
  bytes: number,
): TestSupplyCasesEmitReport {
  return {
    schema: TEST_CASE_INVENTORY_SCHEMA,
    ok: true,
    kind,
    repo: inventory.repo,
    root: inventory.root,
    out: outPath,
    filesScanned: inventory.filesScanned,
    filesSkipped: inventory.filesSkipped,
    cases: rows.length,
    todoCases: inventory.todos.length,
    duplicateCases: inventory.duplicateCases,
    truncated: inventory.truncated,
    bytes,
  };
}

/**
 * Scan `root` and write the `{repo,file,title}` array one `phm fleet
 * test-supply` input reads — `--existing` by default, `--candidates`
 * with `kind: 'candidates'`. The payload is compact JSON — a full
 * suite snapshot is several MB and the gate's stable-file reader bounds
 * it, so whitespace would only spend the budget.
 */
export function emitTestSupplyCases(opts: EmitTestSupplyCasesOptions): TestSupplyCasesEmitReport {
  const inventory = inventoryTestCases(opts);
  const kind = opts.kind ?? 'existing';
  const rows = kind === 'candidates' ? inventory.todos : inventory.cases;
  return emitReport(inventory, kind, opts.outPath, rows, writeCaseRows(opts.outPath, rows));
}

/**
 * Scan `root` once and write BOTH gate inputs — the pairing a caller
 * feeding `phm fleet test-supply` always needs, so the ~9k-file parse
 * runs once rather than once per emit flag. Reports come back in
 * existing-then-candidates order, each naming only the rows it wrote.
 */
export function emitTestSupplySnapshots(opts: EmitTestSupplySnapshotsOptions): TestSupplyCasesEmitReport[] {
  const inventory = inventoryTestCases(opts);
  const reports: TestSupplyCasesEmitReport[] = [];
  if (opts.existingOut !== undefined) {
    reports.push(emitReport(inventory, 'existing', opts.existingOut, inventory.cases, writeCaseRows(opts.existingOut, inventory.cases)));
  }
  if (opts.candidatesOut !== undefined) {
    reports.push(emitReport(inventory, 'candidates', opts.candidatesOut, inventory.todos, writeCaseRows(opts.candidatesOut, inventory.todos)));
  }
  return reports;
}
