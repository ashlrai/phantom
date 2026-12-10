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
  `.test.*` path; `repo` the fleet repo label).
- `--existing <cases.json>` — **required**. Same shape: cases already in
  the repository, from the caller's current snapshot. Dedup compares
  titles normalized (lowercased, whitespace-collapsed), so an honest
  snapshot matters.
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

## What is still missing

The consumer half is wired; the producer half is not. No journal records
missing-case `{repo, file, title}` evidence — `review-signals.jsonl`
journals finding counts only, never bodies or paths, and the CI flake
journals name tests that already exist — so candidates must be derived by
an agent from evidence it can name and written to the JSON inputs above.
No scheduled consumer runs the gate either.

Until a minted id lands, `phm improve discover` keeps reporting the gap:
`src/core/improve/test-supply-backlog.ts` reads the runs dir's retained
`queue/router-queue.md` window and emits a backlog item while zero
`RQ-TESTSUPPLY-` ids appear.

## Exit codes

`0` success (plan emitted, or apply persisted), `1` unreadable input or
apply failure, `2` bad usage.
