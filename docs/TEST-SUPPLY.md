# Test supply: reviewed gate for regression-test queue lines

Phantom's regression-test supply is a DRIVER-3 seam:
[src/core/driver/test-supply.ts](../src/core/driver/test-supply.ts)
`generateTestSupply`/`planTestSupply` mints `RQ-TESTSUPPLY-<digest>` P1
queue lines — batches of 4-8 missing test cases for one `.test.*` file —
and [src/core/driver/restock.ts](../src/core/driver/restock.ts)
`restockTestQueue` wraps it, returning the appended queue for the caller
to persist under the queue lock.

`phm fleet test-supply` is the reviewed gate that gives the seam its
production caller. It is deterministic: no model call, no network access
and no queue mutation in the read path. Nothing reaches a queue by
default; `--apply` writes the minted `- READY` lines.

## Evidence inputs

All inputs are local JSON files the caller supplies — the command never
invents candidates:

- `--candidates <cases.json>` — **required**. A JSON array of
  `{"repo","file","title"}` objects naming test cases that should exist
  (`title` is the exact test title or stable case identity; `file` a
  `.test.*` path; `repo` the fleet repo label). Generate the
  todo-declaration class rather than hand-writing it:
  `phm fleet test-supply --emit-candidates candidates.json` scans the
  checkout's `*.test.*` files and writes the array (see
  [Emitting the candidate snapshot](#emitting-the-candidate-snapshot)).
- `--existing <cases.json>` — **required**. Same shape: cases already in
  the repository, from the caller's current snapshot. Dedup compares
  titles normalized (lowercased, whitespace-collapsed), so an honest
  snapshot matters. Generate it rather than hand-writing it:
  `phm fleet test-supply --emit-existing existing.json` scans the
  checkout's `*.test.*` files and writes the array (see
  [Emitting the existing-case snapshot](#emitting-the-existing-case-snapshot)).
- `--active <files.json>` — optional. A JSON array of `{"repo","file"}`
  objects naming files targeted by other active jobs, including claims
  outside the queue. The planner also treats any `READY`/`CLAIMED`/`RUNNING`
  queue row mentioning a `.test.*` path (scoped to its `repo=`) as busy.
- `--queue <queue.md>` — optional. The queue file to plan against and,
  with `--apply`, rewrite. Default: the runs dir's `queue/router-queue.md`
  (`$ASHLR_RUNS_DIR` when absolute, else `~/.ashlr-runs`).

Each input is read through the bounded stable-file reader (1 MiB cap, no
symlink follow, owner-safe regular file). Malformed JSON, a non-array
document, or an entry missing a string field fails the run; entries that
parse but fail the planner's validity rules are `invalid-input` drops.

## Planning rules

`planTestSupply` — the pure core `generateTestSupply` delegates to —
applies the seam's contract:

- Candidates dedup against `existing` cases and earlier candidates
  (`already-known` drops).
- A busy file refuses every candidate (`file-busy` drops).
- Candidates group per `{repo, file}`; a group needs at least 4 remaining
  cases or it is withheld (`below-minimum`).
- Each eligible group mints at most one batch of up to 8 cases. The batch
  id `RQ-TESTSUPPLY-<sha256-16>` is stable: if the queue already records
  that id the group is withheld (`already-queued`) rather than twinned.
- The minted line is `- READY <id> (P1, pool=codex-personal, tier=work,
  repo=<repo>, size<=200, src=leader): Add tests to <file> for:
  <title> | ... . Run the affected tests.`

The report — text or `--json` (`fleet.test-supply.v1`) — shows every
minted batch (id, repo, file, case count, titles, the exact line) plus
every `dropped` candidate with its reason and every `withheld` group with
its case count and reason, so a reviewer sees what the evidence failed to
produce, not only what would queue.

## Review gate and queueing

```sh
phm fleet test-supply --candidates candidates.json --existing existing.json --json
phm fleet test-supply --candidates candidates.json --existing existing.json \
  --active active.json --apply --json
```

`--apply` re-reads the queue inside an exclusive
`<queue>.research-digest.lock` — the same lock
[fleet research-digest](RESEARCH-LOOP.md) and
[ideation](IDEATION.md) share — calls `restockTestQueue` on that fresh
snapshot and persists its returned queue once (atomic temp-file write,
1 MiB cap). A busy lock is refused, never stolen; a second `--apply` of
the same evidence mints nothing because the minted `READY` row marks the
file busy.

The command installs no timer and dispatches nothing: a human or agent
reviews the dry-run plan, then applies. Minted rows are P1 dispatch work —
queueing regression-test supply unattended may need an owner decision;
surface it rather than silently spending.

## Emitting the existing-case snapshot

`--existing` dedups candidates against every case the repository already
declares — with ~9k `.test.*` files that snapshot cannot be hand-written.
`--emit-existing` is the producer half for that one input:

```sh
phm fleet test-supply --emit-existing existing.json --json
phm fleet test-supply --emit-existing existing.json --root /path/to/checkout --repo phantom
```

It walks `--root` (default `~/Projects/ashlrai/phantom`, the fleet
checkout convention) for `*.test.*` files, parses each with the
TypeScript compiler, and writes the compact `{repo,file,title}` JSON
array `--existing` consumes — atomically, mode `0600`. `--repo` is the
fleet repo label stamped on every row (default `phantom`). The `--json`
report (`fleet.test-supply-cases.v1`) carries the scan counts, the
written byte size and any truncation; the case rows themselves stay in
the file.

What counts as a case: a call to `it`, `test`, `xit` or `xtest` —
including vitest's member forms (`it.each(table)(...)`, `it.skip(...)`,
`test.todo(...)`, `test.extend(fixtures)(...)`, the conditional
`it.skipIf(cond)(...)`/`test.runIf(cond)(...)` gates, and the
fixture-scoped `test.override(fixtures)(...)`/`test.scoped(fixtures)(...)`
chains, which may interleave calls and members such as
`it.skipIf(c).each(table)('title')`) — whose first argument is a string
literal or a no-substitution template literal. The title is the
literal's cooked text: the exact test title, or the printf-style
template `it.each` expands at run time. `skipIf`/`runIf` decide at run
time whether a case executes, never whether it exists, so they count —
a candidate naming one would still duplicate real coverage. `describe`/
`suite` containers, dynamic titles, comments, strings and regex
literals never count. `const` aliases of a test callable resolve
file-wide by name — `const posixIt = it.skipIf(...)`,
`const myTest = test.extend(...)`, plain re-exports and chains of them —
so `posixIt('...')` and `myTest.each(table)('...')` count; `let`/`var`
bindings, destructured aliases and `describe`-scoped helpers that wrap
`it` remain a stated blind spot.

Every recognized call lands in one of two partitions. Todo-mode
declarations — vitest's own proof that a case never verifies — emit
under `--emit-candidates`; everything else, including `skip`/`only`/
conditional cases whose titles are real coverage the dedup oracle must
protect, emits under `--emit-existing`. A file holding both
`test.todo('x')` and `it('x', fn)` reports the title in each partition:
the real case still drops the candidate as `already-known` at plan time
while the todo remains visible supply until someone writes it.

The scan is bounded (file count, per-file bytes, total bytes) and skips
dependency trees, VCS internals and build output; a truncated scan says
so in the report rather than implying full coverage. Because
under-counting `existing` is the unsafe direction — a candidate for a
real case would mint a duplicate — anything unparsable is skipped and
counted, never guessed.

Emit mode is mutually exclusive with every consume-side flag
(`--candidates`, `--existing`, `--active`, `--queue`, `--apply`); it
writes only its output file.

## Emitting the candidate snapshot

`--candidates` is the other required input: `{repo,file,title}` triples
naming cases that should exist. `--emit-candidates` is its producer for
the one evidence class a checkout records itself — vitest's todo-mode
declarations, the tests an author already wrote down as pending work:

```sh
phm fleet test-supply --emit-candidates candidates.json --json
phm fleet test-supply --emit-existing existing.json --emit-candidates candidates.json \
  --root /path/to/checkout --repo phantom
```

It scans the same bounded walk as `--emit-existing` and writes only the
todo partition. A declaration is todo-mode when vitest's own mode
resolution proves it: a `todo` flag anywhere in the callee chain
(`test.todo`, `it.todo`, `const t = test.todo`) that no `skip`/`only`
flag or literal option overrides — vitest folds chain flags and the
options object per key, then `only` beats `skip` beats `todo`, so
`test.todo.skip('x')` and `test.todo('x', {skip: true})` stay real
cases. A literal `{todo: true}` in either options position
(`test('x', {todo: true}, fn)` or the Vitest 3 `fn, options` order)
declares todo directly, `{todo: false}` vetoes it, and any non-literal
value resolves to doubt — which always lands in `existing`, never
`candidates`, because a false candidate mints duplicate work. A call
with no implementation argument at all — `test('name')`,
`it('name', {retry: 2})` — is todo at run time too and counts the same
way. `skipIf`/`runIf` gates count as `skip`, which outranks `todo`.

The two emit flags may be given together; the pair shares one checkout
scan for both partitions, and dual `--json` reports arrive as a
two-element array. What this class honestly is: pending-work
declarations, not failing coverage. The planner still applies every
rule — dedup against `existing`, `below-minimum` withholding,
`file-busy` drops — so a file needs at least four todo declarations
before a batch mints.

## What is still missing

Both snapshot inputs now have checkout producers covering the
vitest-declared evidence class. What remains agent-derived is every
other evidence class: no journal records missing-case `{repo, file,
title}` evidence — `review-signals.jsonl` journals finding counts only,
never bodies or paths, and the CI flake journals name tests that
already exist — so candidates beyond todo declarations must still be
derived by an agent from evidence it can name and written to the JSON
inputs above.

A scheduled consumer now exists but only half-closes the loop: the
daemon's `test-supply-probe` off-tick job (self-improvement cadence,
every twentieth maintenance tick while `foundry.selfImprove` is armed)
runs the gate's dry-run half in a child process — the same
`inventoryTestCases` scan the `--emit-*` flags use, the same bounded
queue read, and the pure `planTestSupply` preview — then journals one
`{v:1, at, state, scanned, signals[], detail, supply?}` row per pass to
`metrics/improve-test-supply-probe.jsonl`
(`src/core/improve/test-supply-probe-pass-journal.ts`). The scan
self-throttles to once per `TEST_SUPPLY_PROBE_MIN_INTERVAL_MS` (24h)
against the journal's newest scanned row; cadence passes inside the
interval journal a `fresh` heartbeat without spawning. The supply block
carries counts only — files scanned/skipped, implemented and todo-mode
cases, todo files, truncation flags, the queue read state, and (when the
queue read landed) the plan's batch/withhold/drop tallies and live
`RQ-TESTSUPPLY-` id count — never titles, paths or queue text. What it
does not do is apply: nothing turns a reviewed plan into queued
`RQ-TESTSUPPLY-` lines unattended, and recurring adverse signals
(`pass-error`, `src-queue-<state>`, `scan-truncated`) surface through
`testSupplyProbePassBacklogItems` in `phm improve discover` while they
are still occurring. The starvation item itself now quotes the probe's
newest measured supply when the journal holds a scanned row.

Until a minted id lands, `phm improve discover` keeps reporting the gap:
`src/core/improve/test-supply-backlog.ts` reads the runs dir's retained
`queue/router-queue.md` window and emits a backlog item while zero
`RQ-TESTSUPPLY-` ids appear.

## Exit codes

`0` success (plan emitted, apply persisted, or snapshot written), `1`
unreadable input, unwritable output or apply failure, `2` bad usage.
