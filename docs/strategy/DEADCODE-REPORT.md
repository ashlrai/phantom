# Dead-code report

Last scan: 2026-12-15 (job RQ-EO-PHX-DEADCODE-1215). This page records what the
scan found, what was removed, and — just as important — what it deliberately
left in place.

## Method

Two passes, no new dependencies:

1. **File-level reachability** — the repo's own `scripts/dead-code-report.mjs`
   (guarded by `test/dead-code-report.test.ts`) walks the import graph from the
   shipped entry points and classifies every `src/` module as reachable,
   test-only, or unreachable.
2. **Export-level pruning** — a ts-prune-style pass over the same graph: every
   named export in `src/` was checked against every importer in `src/`, `test/`,
   `scripts/`, `desktop/`, `contrib/`, `site/` and `examples/`, including
   dynamic `import()` specifiers, re-export chains and same-directory relative
   imports. Modules reachable through computed loaders (`import.meta.glob`,
   the generated `fleet-${verb}` registry) were excluded up front.

## File-level findings

`dead-code-report.mjs` reports **0 unreachable files** and **99 test-only
modules**. The test-only list was audited module by module. It is curated
inventory, not dead code:

- **Contracted dormant-proof modules** — milestone contracts (e.g.
  `docs/contracts/CONTRACT-M515.md`, `CONTRACT-M521.md`, `CONTRACT-M568.md`)
  deliberately land wired-off building blocks ahead of their callers; their
  dormancy is part of the contract's acceptance criteria.
- **Convention-protected unwired modules** — verified on every test run by
  `test/unwired-modules-doc-31.test.ts` and
  `test/unwired-modules-self-improvement.test.ts`, and inventoried in
  [docs/fleet/unwired-modules.md](../fleet/unwired-modules.md) and
  [docs/self-improvement/unwired-modules.md](../self-improvement/unwired-modules.md).
  Deleting them fails those suites by design.
- **Recovered-PR corpora** — `src/core/providers/coding-cli/recorded-*.ts`
  hold recovered response shapes kept as fixtures and reference data.
- **Documented staged adapters** — e.g. `src/cli/release-autonomy.ts`, which
  [docs/RELEASE-AUTONOMY.md](../RELEASE-AUTONOMY.md) states is intentionally
  "not yet wired into the top-level CLI dispatcher", and
  `src/core/fabric/action-classes.ts`, the canonical source for a checked-in
  artifact the Python dispatcher reads.

### Modules removed

Two modules were provably dead — orphaned implementations kept alive only by
their own tests, with no contract, doc or registry entry protecting them:

- `src/core/dailyfix/github-actions.ts` — the sole file in
  `src/core/dailyfix/`; unintegrated, tested only by
  `test/dailyfix-github-actions.test.ts` (deleted with it).
- `src/core/world/update-phase.ts` — a five-line re-export shim for
  `world/read.ts`; the three test importers
  (`test/redtest-s131-fix-n1.test.ts`, `test/world-update-phase.test.ts`,
  `test/world-update-recovery-130.test.ts`) were repointed to `./read.js`.

No dead CLI commands or flags were found: every dispatcher in `src/cli/` is
registered, and the verse `*-api.ts` surface mounts through explicit imports
in `web/api.ts`, not file convention — the unwired ones are the staged modules
accounted for above.

## Export-level findings

8,268 exports were flagged as never imported; 6,428 of those names appear in
exactly one file, making them provably dead surface. Pruning applied:

- **6,231 `export` keyword removals** on declarations that stay in use
  internally (constants, helpers, interfaces referenced inside their module).
- **55 whole-declaration removals** of names with no use at all, plus **27
  re-export elements** dropped from `export { ... }` chains and the orphaned
  import specifiers they left behind.
- **13 types re-exported** (`ImpactScore`, `TeamMember`, `MetadataPage`, …)
  where an exported function's inferred signature exposes them — declaration
  emit (TS4058/TS4053) requires the name to be public even though nothing
  imports it directly.
- **8 contract-domain types kept exported** — every declaration in
  `src/core/types/*.ts` must carry `export`:
  `test/core-types.test.ts` enforces the shared-contract invariant at AST
  level, so `export` there is the contract, not dead surface.

### What remains

- The **99 test-only modules** above: dormant by contract or convention.
- **~2,000 flagged exports** the identifier-level check could not prove dead
  — names that appear in more than one file (generated snapshots, doc strings,
  string-keyed lookups) where a text hit can hide a real consumer. These stay
  until a scan can distinguish a genuine reference from a mention.
- **77 scanner diagnostics**: 75 computed-loader edges the graph cannot
  resolve statically (their targets are protected by the blanket exclusion)
  and 2 unresolved relative imports inside `scripts/evaluators/preparation-score.mjs`
  (a script-side issue, not `src/` dead code).

## Verification

- `npm run typecheck` — clean (tsgo: root, `src/web-ui`, `desktop`).
- `npm run lint` — clean (ESLint plus the realio-lane and verse-sync-io
  guards); the pass also removed the dead imports and orphaned `as const`
  tables the pruning exposed.
- `node scripts/verify-changed.mjs` — run once in the foreground; see
  BRIDGE_NOTES.md for the suite list and counts.

Net change: **−658 LOC** across 2,124 files, including the two deleted modules
and one deleted test file.
