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
- `--candidates-journal <candidates.jsonl>` — optional. The agent-derived
  candidates journal (see
  [The agent-derived candidates journal](#the-agent-derived-candidates-journal)):
  its valid `test-supply-candidate.v1` rows merge into the plan after the
  `--candidates` rows. The read is tolerant — a missing file reports
  `candidatesJournalState: "absent"` and contributes nothing, malformed
  lines are counted in `counts.candidatesJournalIgnored`, and the run
  never fails on the journal alone.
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
produce, not only what would queue. `inputs.candidatesJournal` names the
journal path when `--candidates-journal` was passed, `counts.candidates`
counts only the `--candidates` file rows, `counts.candidatesJournal`
counts the valid journal rows merged in, `counts.candidatesJournalIgnored`
counts malformed journal lines, and `candidatesJournalState` carries the
read verdict (`absent` | `read` | `unreadable` | `not-file` | `too-large`,
`null` when no journal was passed).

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

## The agent-derived candidates journal

Every evidence class no checkout scan can see — review findings, flake
reports, coverage gaps an agent names — still has to be derived by an
agent into `{repo, file, title}` rows. The journal is the standard
drop point for those rows:

- **Path**: `<runsDir>/metrics/test-supply-candidates.jsonl`
  (`$ASHLR_RUNS_DIR` when absolute, else `~/.ashlr-runs`), one
  `test-supply-candidate.v1` row per line:

  ```json
  {"v":1,"repo":"phantom","file":"src/x.test.ts","title":"handles y","at":"2026-12-01T10:00:00.000Z","source":"review-signals"}
  ```

  `repo`, `file` and `title` carry the same triple `--candidates` rows
  do; `at` and `source` are optional provenance fields (the writer
  stamps `at` when omitted and caps `source` at 128 chars). Readers
  mark journal-folded cases so plan drops can attribute consumed
  supply — a `source` label rides the drop for provenance while the
  probe's supply tallies stay counts only, never values.
- **Writer**: `phm fleet test-supply append <repo> <file> <title>
  [<repo> <file> <title> ...] [--source <label>] [--journal <path>]
  [--apply] [--json]` is the agent-facing producer: each group of three
  positionals is one candidate triple, preview is the default (writes
  nothing), and `--apply` appends the rows through
  `appendTestSupplyCandidate`
  (`src/core/driver/test-supply-candidates.ts`) — `O_APPEND`, mode
  `0600`, one shared timestamp per call, race-safe between producers.
  Every triple must pass the same admission contract
  `planTestSupply` applies (`admitTestSupplyCase` in
  `src/core/driver/test-supply.ts` — repo slug, repo-relative `*.test.*`
  file, title bounds), so the verb refuses the whole call on any bad
  triple instead of writing a row the planner must drop; repeated
  triples inside one call collapse to the first, `--` ends flag parsing
  for dash-led titles, and `--journal` overrides the default path for
  tests and alternate runs dirs. Hand-written rows in the same shape
  are equally valid.
- **Reader**: `readTestSupplyCandidatesFile` bounds the file at the
  gate's own 1 MiB, reads it no-follow through the stable-file reader,
  and validates only the row shape — semantic validity (the `.test.*`
  pattern, title bounds) stays `planTestSupply`'s job exactly as for
  `--candidates` rows, so a bad row drops `invalid-input` in the plan
  rather than being second-guessed at read time. A line that is not a
  `v:1` object with string `repo`/`file`/`title` counts `ignored`;
  missing file is `absent`, a designed empty source — never an error
  and never a fabricated zero.
- **Consumers**: `phm fleet test-supply --candidates-journal <file>`
  merges the rows into the reviewed plan after the `--candidates`
  rows (an explicit caller file wins dedup ties), and the scheduled
  `test-supply-probe` folds the default-path journal into its dry-run
  plan so `improve discover` can see whether agent-derived supply
  exists and whether it would mint — counts only, never titles or
  paths. Rows stay harmless until the case they name exists: dedup
  drops them `already-known`, and the planner's `below-minimum`,
  `file-busy` and `already-queued` rules apply unchanged.

```sh
# preview the rows an agent derived from named evidence, then append:
phm fleet test-supply append phantom test/x.test.ts "handles y" \
  phantom test/x.test.ts "rejects z" --source review-signals
phm fleet test-supply append phantom test/x.test.ts "handles y" \
  phantom test/x.test.ts "rejects z" --source review-signals --apply
```

## What is still missing

Both snapshot inputs now have checkout producers covering the
vitest-declared evidence class, and the agent-derived classes have a
journal contract with a writer verb (`phm fleet test-supply append`)
and two consumers (the reviewed gate's `--candidates-journal` flag and
the scheduled probe's supply block). What remains missing is agents
actually deriving and appending rows — no existing journal records
missing-case `{repo, file, title}` evidence an agent can replay
wholesale (`review-signals.jsonl` journals finding counts only, never
bodies or paths, and the CI flake journals name tests that already
exist — so each candidate still needs an agent to name the missing
case from evidence it can cite, never invented titles). To point
that derivation at the fleet's own evidence, `testSupplyDeriveBacklogItems`
(`src/core/improve/test-supply-derive-backlog.ts`) folds the jobs ledger's
per-area adverse outcomes — merged-then-reverted, recorded
red-default-branch culprits (`red_master`), cross-model review `reject`
verdicts citing a defect reason (`incorrect-logic`, `weakens-security`,
`unsafe-side-effects`, `suspicious-instructions` — counted as
`review_defect`) or a coverage reason (`missing-tests`/`weakens-tests` —
counted as `review_gap`; both join through the standing PR
claim as the reviewer's own recorded finding), `task_outcome=failed`,
and `failure_class` on unmerged jobs — and emits a `phm improve discover`
backlog item naming the recurring areas while the candidates journal
holds zero valid agent-derived rows. Once valid rows exist the bootstrap
prompt retires, but the feed does not go silent: journal rows are
consumed supply — each shipped case turns its row `already-known` at
the next probe plan and malformed rows drop `invalid-input` — so when
the newest probe pass measured every current journal row dead
(`already-known` + `invalid-input` journal drops equal the measured
`journalCandidates`, with no valid row appended since that scan) and
the adverse areas still recur, a second item asks for FRESH candidates
pointed at the same evidence — never a re-append of consumed triples.
Live supply, rows appended after the scan, a queue-dark pass or a
supply block without the drop tallies all stay quiet: exhaustion is a
measured claim, not an inference. When the cross-review ledger never
joined the outcome
fold, the item's prompt says the review evidence is absent coverage,
never a recorded zero. The
apply-time consumer now exists but is opt-in: the same scheduled probe
persists the minted lines only while `foundry.testSupplyApply` is
armed, because queue writes spend dispatch capacity and unattended
apply stays an explicit owner decision.

A scheduled consumer now exists but only half-closes the loop by
default: the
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
cases, todo files, truncation flags, the queue read state, the
candidates journal's read verdict with its valid/ignored row counts,
and (when the queue read landed) the plan's batch/withhold/drop tallies
plus the journal-sourced drop tallies (`journalDroppedAlreadyKnown`,
`journalDroppedInvalidInput`, `journalDroppedFileBusy` — the consumed
vs transient split of the agent-derived rows) and live
`RQ-TESTSUPPLY-` id count — never titles, paths or queue text.
The plan's candidate pool is the todo declarations plus whatever valid
`test-supply-candidate.v1` rows the journal holds, so its tallies
measure the full known supply, not just the scan's share.

The apply half is armed per pass: while `foundry.testSupplyApply ===
true` the daemon passes `ASHLR_TEST_SUPPLY_APPLY=1` to the probe child,
`runTestSupplyProbe` runs the same plan and — only when it minted at
least one batch — persists the minted `- READY` lines through
`restockTestQueue` inside `researchQueueRewriteTransaction`, the
reviewed gate's own caller-owned contract re-planned on the fresh queue
snapshot the lock hands it. The outcome rides the supply block as
`applyState` (`applied` | `empty` | `busy` | `failed`) plus `applied`
(the persisted line count on `applied`); recurring `apply-busy` or
`apply-failed` rows surface through
`testSupplyProbePassBacklogItems` in `phm improve discover` while they
are still occurring. With the flag unset — the default — the pass
writes nothing, exactly the dry-run it always was. The starvation item
itself now quotes the probe's newest measured supply when the journal
holds a scanned row.

The loop's last unmeasured link is delivery: once `RQ-TESTSUPPLY-` ids
are minted, claimed and run, their outcomes land in `metrics/jobs.jsonl`
like every other job, but every supply-side feed above reads healthy
whether the batches ship tests or not. `testSupplyOutcomeBacklogItems`
(`src/core/improve/test-supply-outcome-backlog.ts`) folds the retained
`router.outcome.v1` window for the minted id shape into delivery
tallies — held merges, merged-then-reverted, recorded red-master
culprits, `task_outcome=failed`, `failure_class` and empty finishes on
unmerged jobs, closed-unmerged, skip-gate declines and still-pending —
and emits one `phm improve discover` backlog item while adverse delivery
recurs (at least four evidenced outcomes, at least two adverse, adverse
at least half of evidenced — the sibling feeds' recurring-AND-
predominant bar). The item's prompt names the recorded adverse job ids
as jobs-ledger pointers and reports the side-ledger states the tallies
depend on, so degraded merge/revert/breakage evidence reads as
recorded floors, never recorded zeros. The item id hashes the adverse
bucket set — an unchanged failure mode dedupes while a recovered
pipeline simply stops re-adding and a new failure mode mints a fresh
prompt.

Until a minted id lands, `phm improve discover` keeps reporting the gap:
`src/core/improve/test-supply-backlog.ts` reads the runs dir's retained
`queue/router-queue.md` window and emits a backlog item while zero
`RQ-TESTSUPPLY-` ids appear, and `src/core/improve/test-supply-derive-backlog.ts`
emits a second item naming the adverse outcome areas while the
agent-derived candidates journal holds no valid rows — then a refill
item once the probe measures every journal row consumed while those
areas keep recurring.

## Exit codes

`0` success (plan emitted, apply persisted, or snapshot written), `1`
unreadable input, unwritable output or apply failure, `2` bad usage.
