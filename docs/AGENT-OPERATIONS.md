# Agent operations guide

A cold-start checklist for a coding agent that must build this repository, or
install and operate Phantom. Every command here exists in the current source
(`phm --help`, `phm help <topic>`, `phm <command> --help`); where a capability
is gated or unverified, this guide says so. The binary you run is the authority:
an older install may lack commands described here.

`phm` and `ashlr` are the same binary (`package.json` `bin`). Help text uses
either name.

## 1. Working on this repository

**Step 0 for every queued job.** Before reading anything else, run
`phm bets check --from-prompt <prompt-file> --gate --json`. It is offline, calls no model and
is read-only. Exit 0 means new: go ahead. Exit 2 means partial: build only the `suggestedDelta`.
Exit 3 means exists: stop and finish with a short note naming the matches. Exit 1 means the
check itself failed (unreadable file or no task found): say so and continue normally.
The JSON carries `schema: "bets.check.v1"`, the verdict and `exitCode`.

**Out of work?** Run `phm bets propose --lane <lane> --count <n> --json` to get your own next jobs.
It reads this checkout's backlog (TODO and FIXME comments, open roadmap items, skipped tests, commands
no docs page names), drops anything `bets check` says already exists, and ranks the rest: user-facing
first, smallest size next. Each row has an `id`, `repo`, `size`, `goal` and an `Acceptance:` line
(`schema: "bets.propose.v1"`). It is read-only and never writes a queue file.

`ashlr router rank --tier frontier --routes routes.json --slots codex-personal=2 --json`
returns `{schema: "fleet.lane-rank.v1", tier, lanes}` ordered by nearest budget reset.
`routes.json` maps pool names to existing `routeBackend` decisions, e.g.
`{"codex-personal":{"backend":"codex","tier":"frontier","reason":"prior route"}}`.
Supply currently free slots; missing routes, slots or usable budgets exclude a lane.
For the capacity-only `local-omlx` lane, ranking reports the smaller of the
dispatcher slot count and the observed remaining capacity rounded down to
whole jobs. The lane is omitted when fewer than one whole slot is available.
Each observed budget bucket must be at most two hours old. A manual reading
with a declared reset can qualify until that reset. Spill forecasts still
require a reading from the last two hours.
This reads the pool-budget ledger without writes or reservations. Decisions remain
advisory: the dispatcher must recheck policy, account admission and capacity.
The command consumes route evidence because invoking the legacy router can publish usage.

| Need | Command |
| --- | --- |
| Node version | `>=22.15.0` (`package.json` `engines`) |
| Install dependencies in a single clone, in CI or for release packaging | `npm ci` |
| Install dependencies in several trusted local worktrees sharing one store | `npm run install:worktree` (pnpm 10.28.2; same volume; see [setup](../CONTRIBUTING.md#shared-installs-for-trusted-local-worktrees)) |
| Build `dist/` (CLI, assets, web console, build identity) | `npm run build` |
| Build web console UI bundle only (`dist/core/web/public/next/`, used by `npm run dev -- verse`) | `npm run build:web` |
| Run the CLI from source, no build | `npm run dev -- <command>` or `npx tsx src/cli/index.ts <command>` |
| Run the built CLI | `node bin/ashlr <command>` (shim that imports `dist/cli/index.js`) |
| Install the source build on `PATH` | `./install.sh` (builds, symlinks `bin/ashlr` into `~/.local/bin`); on Windows `powershell -ExecutionPolicy Bypass -File .\install.ps1` (writes `phm.cmd`, `ashlr.cmd` and Git Bash shims there instead of symlinks) |
| Worker pre-PR static checks | `node scripts/verify-changed.mjs` once in the foreground; replaces worker runs of full typecheck and lint, runs the docs link check when the diff touches markdown or deletes files, the quarantine-ledger check when test files or `queue/quarantine.tsv` change, and a syntax check of each changed file by type (Python, shell, Perl, shebang scripts, JSON, XML, Rust, Swift, YAML, TOML, CSS, Vitest snapshots, patch diffs, embedded payloads in HTML files, and scripts in the independently-owned `src/raycast/` and `examples/universe-site/` trees), plus the `contrib/` and `scripts/` program type checks when their inputs change (both run under `tsx`/node and no `tsconfig` project covers them) and file-scoped `tsc` checks of changed `.ts` files under `test/`, `examples/` (outside `examples/universe-site/`) and `benchmarks/`; reference in [verify-changed.md](verify-changed.md) |
| Type check (backend + web + desktop) | `npm run typecheck` |
| Fast type check via the native compiler (same projects as `typecheck`) | `npm run typecheck:fast` |
| Lint (ESLint + real-I/O lane + Phantom console sync-I/O guards) | `npm run lint` |
| Backend tests | `npm test` (all), `npx vitest run test/<file>.test.ts` (focused) |
| Fast unit lane with per-file timing | `npm run test:fast` (report: `.ashlr-gate/test-fast-durations.json`) |
| Backend tests with isolated homes and a runtime cap | `npm run test:ci -- <files>` |
| Web console and desktop component tests | `npm run test:web` |
| Safety invariant suites | `npm run test:invariants` |
| Documentation links and anchors (offline) | `npm run check:docs` |
| Duplicate test names across `test/` (describe path + title) | `node scripts/check-test-names.mjs` |
| Fast local gate: build, static checks, related tests, smoke set | `npm run gate` (`-- --base <ref>`, `-- --json`) |
| Full gate: complete backend and web suites | `npm run gate:full` |
| Release-readiness subset | `npm run check:release` |

`npm run dev` prints npm's own `> pkg dev` banner on stdout before the CLI
runs, so a `--json` command piped to a parser fails on the banner. For
machine-readable output from a source checkout use
`npx tsx src/cli/index.ts <command>` or `npm run --silent dev -- <command>`;
both emit the CLI's stdout alone.

`npm run gate` writes to `.ashlr-gate/` and `dist/`. It selects tests through
the import graph plus a grep for test files that read a changed path as text,
so docs, configs and data files get their readers too; `gate:full` remains the
backstop for readers neither finds. Neither replaces hosted CI or the
[release guide](RELEASING.md).

**Hosted CI.** A pull request or merge-queue commit, docs-only changes
included, runs only fast Ubuntu jobs. `Merge Gate` is the one required check.
It passes only when `Secret-shape scan`, `Secret scan (diff)`,
`Classify PR site lane`, `Check generated files` and `Fast gate (typecheck + affected tests)` succeed
and every full lane was skipped. `Quick typecheck` and
`Check authority drift (hermetic)` (CODEOWNERS and Tier-1 import-closure
drift) also run but are advisory. Auto-tag and the release gate require
`Check authority drift (hermetic)` green on the exact commit; fix drift in
the same pull request. A direct push to master takes the same gate
without the fast gate. No pull request, merge-queue commit or direct `master`
push may occupy a macOS or Windows runner: the `ci` Ubuntu/Windows matrix, the
Mac exhaustive lanes
(`Mac exhaustive (N/4)`, `Mac exhaustive (isolated)`), the shared-macOS and
native-broker lanes, and the Windows service authority run only in the
scheduled run on master (every six hours), on manual dispatch (optionally
sliced by `mac_shard`), or on the reusable release call — where the caller's
push event still defers the macOS and Windows-service legs to the scheduled
run while the `ci` matrix, including its Windows portability legs, stays the
release's native gate (`.github/workflows/ci.yml`). The tests the fast gate
selects are listed in
[Contribute with an agent](CONTRIBUTE-WITH-AN-AGENT.md#which-tests-the-fast-gate-runs).

**Fast test timing.** `npm run test:fast` runs the unit project with the existing isolated-home watchdog. It records Vitest file elapsed times in milliseconds and flags files over 20 seconds with a suggested split. The budget is advisory; test failures still fail the command. Pass Vitest filters after `--` for a focused run. Each run replaces the local report, so focused runs only contain selected files.

**Tests.** Backend suites live in `test/`. Most are named by topic,
`test/<topic>.test.ts`, often with a request or release suffix
(`test/authority-codeowners-310b.test.ts`). Older suites carry the milestone
that introduced them (`test/m<N>.<topic>.test.ts`), and safety-invariant suites
are `test/h<N>.*.test.ts`. Web tests sit next
to their components as `src/web-ui/**/*.test.{ts,tsx}`. Tests that do real I/O
must be listed in `test/config/realio-lane-membership.mjs` (`npm run lint`
checks this). Every test runs with an isolated `HOME` (`test/setup/home.ts`),
and writes under the real `~/.ashlr` fail the test.

**Router outcomes.** `phm router outcomes --json` includes recorded merge and
revert state alongside CI first-pass results, review findings, cost and wall
time. See the [CLI reference](CLI-REFERENCE.md) for the command's filters.

**Layout.** `src/cli/` holds thin argv dispatchers, one file per command group;
`src/core/` holds the logic; `src/web-ui/` the React console; `desktop/` the
desktop app; `scripts/` build, gate and check tooling. See
[CONTRIBUTING.md](../CONTRIBUTING.md#project-layout) and
[ARCHITECTURE.md](ARCHITECTURE.md).

### Routing eval

`npm run eval:routing` scores hybrid local and frontier routing on the corpus in `test/fixtures/routing-eval/corpus.json`. It is offline. The model client is a stub, and the command does not open a network connection or read a key. It is not a CI job. The normal test suite only checks the hard invariants in `test/routing-complexity-invariants.test.ts`.

The command prints a JSON report and writes the same JSON to `eval/routing/out/routing-eval.json`. That directory is gitignored.

Read the report like this:

- `shareRoutedLocal` is the fraction of tasks kept on the local tier.
- `escalationReasons` counts tasks that carried each reason for leaving local. One task can carry more than one reason.
- `accuracy` is the fraction whose tier matches `expectedTier` on the fixture. Misses are listed in `mismatches`.
- `frontierDollarsAvoided` is a labeled estimate of what the local-tier tasks would have cost on the frontier rate card in `src/core/routing-eval/prices.ts`. The rates are not a bill and not a live provider price. `localInputTokens` and `localOutputTokens` are the token totals that produced `usd`.
- `modelCalls` is how many times the stub was invoked. A correct run prints 0.

Exit 0 means every fixture matched and no invariant failed. Exit 1 means a mismatch, a broken invariant, or a model call. Exit 2 means the corpus could not be read.

The decision lives in `src/core/routing/policy.ts` (`decideComplexityTier`) and the limits live in `src/core/routing/tiers.ts`. Local loops are edit, test, lint, and draft. The policy escalates for planning, architecture, a Tier-1 path, a merge onto the default branch, a merge or credential role, a second failed verify attempt, context above the local limit (32,768 tokens), or a local inference host that is not loopback. Tier-1 uses `matchProtectedPath` for this repo, including test paths named in `importsTier1`. The policy does not read file contents.

**Docs.** The map is [docs/README.md](README.md). `scripts/check-documentation.mjs`
checks the operator entrypoints in its `OPERATOR_DOCUMENTATION` list. Each of
those (except `README.md`) must also appear in `package.json` `files`
(`test/documentation-navigation.test.ts`). A packaged guide must link to an
unpackaged one through a `https://github.com/ashlrai/phantom/blob/master/...`
source link, which the checker resolves locally.

### Merged-PR router queue

`phm fleet queue` supplies the RQ bridge with follow-up work. It does not run
jobs or grant review/merge authority. The bridge must deliver **every** verified
GitHub merge (including manual and external merges), retry failed ingestion,
and replay missed events after downtime. The internal `merge:shipped` event
also enqueues authenticated inbox merges when configured; that event is best
effort and is not a complete GitHub event feed.

The operator provisions `~/.ashlr/router-queue/` (0700) and `config.json`
(0600) in the supervisor's HOME, outside every job HOME. Configuration has
exactly the keys `v: 1` and `repositories`, an array of exactly seven unique,
lowercase `ashlrai/<repo>` names from the owner's approved scope. There is no
inferred/default repository list, and forks are not queue targets. Keep this
configuration and the queue's metadata sidecars inaccessible to jobs. Do not
give workers this HOME or the supervisor's environment/credentials.

After independently verifying a PR is merged, the bridge pipes a JSON object
to `phm fleet queue merged --json` on stdin, with exactly these fields:

```json
{
  "v": 1,
  "state": "MERGED",
  "prUrl": "https://github.com/ashlrai/phantom/pull/42",
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "mergeSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "mergedAt": "2026-01-01T00:00:00.000Z"
}
```

This is an example envelope, not evidence that this PR merged. The stdin
adapter validates shape and scope; it cannot authenticate a GitHub event by
itself. Only the trusted bridge should call it with verified metadata.
An accepted PR creates one deterministic follow-up asking for the next bounded,
evidence-supported improvement. Replay is idempotent, even after completion;
conflicting SHA/time metadata for the same PR is refused.

After independently verifying a PR is conflicted on its base branch, the
bridge pipes a JSON object to `phm fleet queue conflicted --json` on stdin,
with exactly these fields:

```json
{
  "v": 1,
  "state": "CONFLICTING",
  "prUrl": "https://github.com/ashlrai/phantom/pull/42",
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "baseRef": "master",
  "observedAt": "2026-01-02T00:00:00.000Z"
}
```

An accepted observation creates one deterministic recut job keyed by
`(prUrl, headSha)`: re-read the source PR, preserve the intended change,
rebuild it on the current base branch, run the required checks and affected
tests, and open exactly one replacement PR through the protected merge path —
the recut task forbids force pushes, admin bypass and protection/rule edits.
Replay is idempotent per head: a repeated observation duplicates, a moved
head supersedes the queued recut for the old one, a stale observation is
obsolete, and a head that moves back revives its receipt only when the
observation postdates every other one on record. A recorded merge for the PR
supersedes every queued recut and blocks new ones. As with merges, this is an
envelope for verified bridge metadata, not evidence by itself.

`phm fleet queue ask --json` reads one `ask.v1` record on stdin —
`{schema:"ask.v1",id,tier,pool,priority,repos,task}` — and prints its fanout
as a `queue.v1` document: N READY jobs, one repo each, N by tier (work 1, mid
2, frontier 3) over the first N listed repos. Every repo must be one of the
seven configured `ashlrai/<repo>` names; a malformed or out-of-scope ask fails
whole. The projection is deterministic, so replayed asks dedupe by job id at
the queue store, and it mutates nothing: no receipts, queue file or audit log
are written. `task` stays untrusted prompt data on each emitted job.

### Outcome learning

`phm fleet outcomes --events <log> --json` reads a dispatch event log plus the
jobs ledger (`metrics/jobs.jsonl`, bounded tail; `--ledger <file>` overrides)
and prints, for each resource, model, job type, and repo, the merge rate, time
to merge, usage, and breakage rate. It also lists improvement jobs for
recurring failures. `phm fleet outcomes route` adds the next assignment and a
plain-language reason. The same types are exported from
`src/core/routing/outcome-learning.ts` for the desktop app. There is no
routing setting to tune: the logs are the memory. Critical jobs are never held
for an exhausted resource, and allowance that resets soon is still spent when
that resource can finish the job. In the jobs ledger, `launch` rows open an
attempt and the reconciler's `MERGED`/`CLOSED` rows close it; a
`launch_failed`/`launch_terminal` row closes the still-open attempt as an
unmerged one, so a dead launch the dispatcher requeues and retries counts as
its own failed attempt rather than disappearing into the relaunch. A `finish`
row recording `empty: true` — the diff check found nothing publishable —
closes the attempt the same way and charges the row's recorded `tokens_total`,
so empty runs count as failed attempts with their real spend instead of
waiting out the censor horizon; `empty` absent, `false` or `null` stays open
for the reconciler. The cell names the cause behind both: `launchDeaths`
counts dead-launch closes and `emptyFailures` counts only infra-class empty
finishes (`empty_class: 'error'`, or `exit_code`/`pool_error` re-deriving it
on rows that predate the field — `no_diff` no-ops and `unknown` capture gaps
never count), and recurring counts feed the `launch-death` and
`empty-failure` improvement patterns alongside the blunt low-merge one. The
publish station's own verdict resolves a still-open attempt the same way:
the newest bounded `class` on its `publish` rows (`empty`, `archived`,
`denied` or an `abort_*` gate abort, with `pr` vetoing the close because a
reported pull request belongs to the reconciler's verdict) closes it as
`closed` and counts `publishDeaths`, feeding the `publish-death`
improvement pattern. The fleet's post-hoc WHY triage joins on top of the
class-derived counts: `metrics/empty-tags.jsonl` (`job.empty-tag.v1` rows
from the daemon's `empty-tag-sync` job and `phm jobs empty --record`) maps
each emptied job to `already_done`/`pool_cap`/`blocked`/`no_change_needed`/
`unknown`, and an `empty: true` finish close whose job carries a recorded
`pool_cap` tag counts the cell's `poolCaps`, feeding the `pool-cap`
improvement pattern — a quota death the class counts cannot name — while
`already_done`/`no_change_needed` tags count `emptyNoops` as evidence,
never a pattern. The tag is consumed by the job's first recorded empty
close so a relaunch's repeated empties never double-count. The jobs
ledger's own provider-wall receipts join without any caller argument —
the session-handoff advisory's `rate-limit` verdict and the autobackoff
scanners' `autobackoff_hold` receipts, the same rows `phm learn propose`
re-themes 'capacity': because the scanners write after the run ends, the
fold attributes each receipt to the attempt whose launch era contains it
and a `closed` attempt with an in-era receipt counts `wallDeaths` (with
`wallCauses` tallying the newest in-era receipt's label per attempt),
feeding the `provider-wall` improvement pattern — merged and reverted
attempts keep their verdicts. The finish
row's own recorded `failure_reason` — dispatchd's `classify_empty_failure`
label naming why the run produced nothing — tallies per cell as
`failureReasons` on every `empty: true` close, including the `unknown`-class
capture gaps `emptyFailures` skips, and a recurring dominant cause feeds
the `empty-cause` improvement pattern with the label's fix direction.
Batch
sessions count per member: a `batch_claim` row is the member's dispatch
record and the session's `launch` row (under its `RQ-BATCH-*` id) opens one
attempt per member; a requeue-word `task_outcome` or a session-id
`launch_failed`/`launch_terminal` closes the member attempts it recorded.
Positive revert evidence (`reverted:true`, a parseable `reverted_at` stamp,
or a `revert`/`reverted` event or state name — the vocabulary slot-yield and
the reward feed share) discounts a merge that did not hold: the attempt
counts as a failure and the cell reports it under `reverted`, never under
`merges` or `goodMerges`, while a merge recorded after the newest revert
stays a fresh held merge. A second source covers reverts only git history
proves: both callers resolve the standing `owner/repo#n` keys recorded in
`$ASHLR_HOME/improve/revert-outcomes.jsonl` (appended by
`phm fleet reverts --record` and the cloud scheduler's hourly
`syncRevertOutcomes` mirror scan),
and a `MERGED` verdict whose own unambiguous PR claim names one resolves
`reverted` the same way — so a merge the jobs ledger never marked as
reverted still counts against the cell instead of inflating its merge rate.

### Selector

`phm select --json` ranks candidates in `~/.ashlr-runs/selector/candidates.jsonl`
by value x leverage / (time + usage), using outcome learning over the dispatch
log and `metrics/jobs.jsonl` for what a candidate leaves out (`--events` and
`--ledger` override the sources). It prints the top five as `READY` lines, appends them with their
predicted value to `~/.ashlr-runs/selector/picks.jsonl`, and never funds an id
twice. `--dry-run` writes nothing. `phm select schedule --write` installs the
hourly launchd agent on the Mac. See
[the selector contract](contracts/CONTRACT-SELECTOR.md).
`phm fleet queue read --json` returns `{v:1,jobs:[{jobId,repo,prompt}]}`.
The bridge passes `prompt` only as untrusted model input, never as shell,
command arguments, configuration, an execution path, or authority. It must
not copy prompts into `fleet.json` or logs. This command is a snapshot, not a
worker lease: the existing supervisor must serialize assignment/claim work
before dispatch. When work finishes, the trusted supervisor acknowledges it
with `phm fleet queue complete <job-id> --json`. `phm fleet queue stats --json`
returns a `{v:1,...}` document measuring queue health over the receipt log:
outstanding/done/superseded totals and per-kind breakdown (merge follow-ups
vs conflict recuts), oldest and mean outstanding queue age, mean/max
event-to-completion latency, mean/max queue residence, and a `latencyUnknown`
count for receipts written before timing metadata existed.

`router-queue.md` holds JSON data in Markdown job sections. Operators can edit
task strings; identities, repositories and SHAs must still match durable
receipts in `state.json`. Every successful read records an ordered, hash-only
replacement hunk in `read-diffs.jsonl` before any task is returned, including
unchanged reads and malformed edits within the size bound. No task/model/diff
text or environment is written to metadata or audit logs. Invalid or unreadable
state fails closed. Queue reads and mutations share the existing process lock;
atomic writes and write-ahead receipts recover an interrupted queue write on
the next read/replay. Deleted outstanding entries are restored; use `complete`
to acknowledge work. Completed receipts are retained for deduplication.

The queue is bounded to 2 MiB and 10,000 lifetime PR receipts; capacity errors
require operator attention, not silent eviction. Missing audit/deduplication
state, unsupported pre-existing Markdown, and scope changes affecting retained
receipts require operator reconciliation. Do not reset sidecars to bypass a
refusal. Review isolation, sensitive-path checks, PAUSE, rate limits, CI/revert
halts and credentials remain the supervisor's independent gates.

### Publish preflight for a proposed PR

Run `node scripts/check-publish.mjs --base origin/master --body /path/to/pr-body.txt --held-path path/to/held` before handing a branch to a publish workflow. Repeat `--held-path` for each held file or directory, or explicitly use `--no-held-paths` when none apply. Supply the actual target base and exact proposed PR body; the script does not discover either or fetch remote state. It checks committed changes since the merge base plus staged, unstaged, and untracked files, reporting `.github` paths, recognized lockfiles under held paths, and em dashes in the body. It does not create a PR or certify CI, permissions, or mergeability. Rerun it after changes to the branch, held paths, or body.

## 2. Installing and running Phantom

```sh
npm install -g @ashlr/phantom
phm --version
phm doctor            # health check; exits 1 when any check fails
phm verse             # console at http://127.0.0.1:7777/verse/
```

- `phm verse [--port N] [--no-open] [--json]` binds `127.0.0.1` only (default
  port 7777) and prints a read token and a mutation token. Keep both private.
  `--json` prints them too, so do not log that output.
- `phm doctor [--json] [--fix]` checks Node, git, config, Phantom Secrets, Locus,
  local providers and MCP registration, and prints a `fix:` line for each problem.
  A missing Locus or local model is a warning, not a failure. The MCP fix lines
  name `phm mcp install claude` and `phm mcp ecosystem --write`.
- `phm init [--wire] [--yes] [--json]` is idempotent onboarding. It writes the
  config, creates `~/.ashlr/genome`, symlinks `phm` and `ashlr` into
  `~/.local/bin`, and
  with `--wire` registers the MCP gateway in detected editors. `phm init --help`
  prints help and writes nothing. With `--json`, the `ready` field matches the
  exit code. A new `config.json` carries only generic defaults (one tidy keeper,
  `github`); an existing one keeps its saved keepers and categories. Its roots
  are `~/Desktop/github` and `~/Desktop` when those exist, otherwise whichever
  of `~/code`, `~/src`, `~/projects`, `~/dev`, `~/Developer` and `~/repos`
  exist, and there are no tidy rules without a `~/Desktop`.
- `phm status [--json]` is the attention board (dirty, off-sync and stale
  repos). `--json` prints one object (`schemaVersion: 1`) with no ANSI.
  In a GitHub repository, status also lists advisory per-PR merge ETA ranges
  (JSON: `github.mergeEtas`). It reads up to ten oldest open PRs and their
  actual GitHub merge-queue positions; PRs outside the queue show `unknown`.
  Supply historical **required** check durations in
  `~/.ashlr/merge-check-history.json`, a JSON array such as
  `[{"repo":"ashlrai/phantom","name":"Merge Gate","durationMs":300000},
  {"repo":"ashlrai/phantom","name":"Merge Gate","durationMs":480000}]`.
  Use completed-check timestamps from your CI history exporter; status never
  writes history or changes a PR. Each currently required check needs at least
  two samples from that repository. The range uses the slowest parallel
  check's observed 10th–90th percentile durations, multiplied by queue position
  under a conservative serial-slot assumption. Reviews, reruns and queue
  batching can change actual timing; these ranges are estimates, not deadlines.
  Missing/malformed history, unavailable required checks, or an unknown queue
  position yields `unknown`. History is bounded to 1 MiB / 10,000 rows.
  Each row also attributes the PR's merge-queue wait (`waitingOn`): `position`
  when entries ahead must land first, `checks` when the head entry waits on
  the merge-group's required checks, or `conflict` when GitHub reports the PR
  conflicting; `waitingMs` is the observed queue time from `enqueuedAt`.
  A conflicting PR carries exactly one idempotent recut request,
  `RQ-RECUT-<repo>-<pr>-<head7>` — the same conflicting head re-read yields
  the same key, so consumers dedupe by it; a moved head makes a new request.
- `phm preflight [--json]` is a read-only readiness check (exit 0 ready, 1 blocked).
- `phm onboard [--yes] [--json]` walks through the first safe activation (preflight, enroll
  one repo, dry-run plan, inbox). `--json` never prompts and prints one object.
  `phm onboard --rollback <repo> [--kill]` undoes it.
- `phm setup` and `phm worker setup` are currently unavailable and refuse
  before changing anything. `phm setup` first lists what to run instead
  (`phm init`, `phm doctor`, `phm verse`, `phm run "<goal>"`). Off macOS,
  `phm authority setup` exits 1 and changes nothing; its `--dry-run` and
  `--help` still run.
- `phm update [--check] [--json]` self-updates (`--check` is read-only);
  `phm upgrade` runs the same command.
- `phm docs --agent [--json]` prints the command registry for agents. `phm docs
  --json` without `--agent` prints a JSON usage error and exits 2.

**Output for agents.** `--help` and `-h` print usage without acting and exit 0,
including on commands that mutate (`fleet pause`, `worker setup`, `roadmap run`,
`gh pr create`, `swarm approve`). A few commands with a strict argument grammar
(`phm skills`, `phm signals`, `phm owner-live`) print the same usage and exit 2
instead; none of them act. After a verb, a few strict parsers do the same
(`phm drafts list --help`, `phm radar run --help` and `phm channels add --help`
exit 2 with usage). Set `NO_COLOR` to any non-empty value to drop
ANSI codes from human output. Commands that take `--json` print one JSON object
on stdout; `enroll add --json` and `authority stop --json` send their prose to
stderr.

For the desktop app and the first useful turn, follow the
[Quickstart](QUICKSTART.md) and [desktop/README.md](../desktop/README.md).

### Inspecting a router job session

`phm fleet session <job> --json [--follow] [--queue-dir <abs>]` reads
`jobs.jsonl` in `~/.ashlr-runs/queue` (or the supplied queue directory).
It combines matching transitions into a `fleet.session.v1` snapshot with
job id, lane, status, repository, tier, timestamp, PR URL, provider session
URLs and the last 64 KiB of log text. Missing links are null; a missing log
is empty. It reads `logPath`, `log_file`, `logFile` or `log` from the ledger,
falling back to `<queue-dir>/logs/<job>.log`. Recognized secret patterns in
log text are redacted. Ledger reads cover the latest 4 MiB.

`--follow` emits complete JSON Lines snapshots whenever the metadata or log
tail changes, polling every 500 ms, and exits on a terminal job status or
SIGINT/SIGTERM. Finished jobs emit once. Unknown jobs return a JSON error
and exit 1; malformed arguments exit 2. This command is read-only and
never contacts providers.

### Local message bus mailbox

`phm bus send|inbox|ack` manages durable local mailboxes. It does not dispatch
remote work, execute agents or grant authority. `phm bus thread|task|board` remains
the separate shared task board (`phm fleet bus ...`). Addresses are routing
labels accessible to processes running as the same OS user, not authenticated
principals.

```sh
phm bus send --from codex-personal --to fleet --id task-1 --body '{"task":"review"}' --priority P1 --ttl 60000 --json
phm bus inbox --to fleet --limit 100 --json
phm bus ack task-1 --to fleet --json
```

The envelope is exactly `id/from/to/priority/ttl/body`; body accepts any JSON
value. Send defaults to a UUID, P2 and 300000 ms. Preserve the original envelope
and ID when retrying a send: identical retries deduplicate without extending
TTL; changed contents under the same ID refuse. Inbox returns unacknowledged,
unexpired envelopes in priority and acceptance order, with remaining TTL and
`hasMore` for a truncated result. Reading never acknowledges. Ack checks the
recipient and is idempotent; unknown IDs refuse.

`phm bus inbox` takes the same read filters every other bus read shares, all
ANDed: `--from`/`--exclude-from` keep or drop mail one sender label wrote
(each resolved through the agent identity registry, so a registered identity's
handle, `agent:` address, id and aliases all match, with exact-label matching
when the ref resolves to nothing or the registry is unreadable), `--priority`
keeps one P0..P3 band, `--job` keeps envelopes whose body cites that job,
`--channel` keeps mail addressed to `group:<name>:*`, `--topic` keeps only
mail whose `to` is a well-formed `group:<room>:<topic>` address carrying
that exact topic component (the shared `groupAddressTopicOf` match every
other bus read's `--topic` applies, composing with `--channel` into one room
AND one topic), `--since`/`--before` bound the store acceptance time as one
`[since, before)` window, `--contains`
keeps envelopes whose scrubbed one-line summary carries the needle, and
`--in-reply-to`/`--thread` keep bodies citing that envelope id or carrying
that conversation label. `--kind` keeps only mail whose body carries that
protocol-v1 kind — task, result, review, status or question — the same
`protocolOf` kind match `comms bus read --kind` and the shared bus page
filter apply, so a body with no protocol object never matches and a value
outside the vocabulary is invalid. `--result` keeps only `work.result` bodies
reporting that outcome — the same `WORK_RESULT_OUTCOMES` vocabulary the
work feed's `--result` filter validates. `--key` keeps only mail whose body
declares a claim key overlapping that v2 claim key — the same
`busBodyClaimKeyMatch`/`claimKeysOverlap` verdict `agents bus inbox --key`,
`comms bus read --key`, `work statuses --key`, `claim list --key`,
`phm bus recent --key` and the work feed's `--key` apply: a `work.post`
body's `claimKeys` entry or a `work.claim`/`work.release`/`work.result`
body's own `claimKey` matches, every other body kind and a body declaring
no key never does, and the value takes the `parseClaimKey` grammar — wider
than the printable-label bound a `path:` glob needs — so a value it
rejects is a usage error, never a widened or emptied page. `--repo` keeps
only mail whose body provably scopes to that owner/name repo — the same
`busBodyRepoMatch` verdict under `busWorkFeedRepoKey` normalization every
other bus read's `--repo` applies: a `work.post` body's own `repo` slug
equal case-insensitively, or any claim key the body declares repo-scoped
to it (a `repo:`, `path:` or `pr:` key; a `queue:` key names no repo)
stays, every other body kind and a body naming no repo never matches, and
a value outside the repo-slug grammar is a usage error, never a widened or
emptied page. `hasMore`
reports truncation of
the filtered set. `--matched` adds `matched`, the true pending total across
the whole filtered set — the same count `agents bus inbox --matched` and
`channel read --matched` report, so a truncated page still answers how much
mail waits without paging through it. `--frame <cli>` prints the same
pending page as one bounded block under the BEGIN/END UNTRUSTED AGENT BUS
MESSAGES markers every other bus read's `--frame` uses — the raw `from`/`to`
labels stay unauthenticated routing data — and `--json` adds the block as a
`framed` field beside the page.

State lives under `$ASHLR_HOME/bus-mailbox`, default `~/.ashlr/bus-mailbox`,
separate from the task board's `$ASHLR_HOME/bus`. Reads create nothing; corrupt,
unsafe or concurrently changing stores refuse rather than reporting an empty
inbox. Retry a transient storage refusal. History is retained with a
5000-message/64 MiB admission limit, reserving space for acknowledgments. At
capacity, existing inboxes, retries and acknowledgments remain available; new
traffic needs a new private `ASHLR_HOME`. No history is automatically deleted.
Credential-shaped payloads refuse; use Phantom Secrets `phm_<name>` references.
`--json` emits one object on stdout, including errors. Exit codes are 0 success,
1 operational refusal and 2 bad usage. `phm bus send --help` performs no work.
Pending (unacked, unexpired) mail also lists in `phm comms inbox` under the
`mailbox` source — a read-only projection across every recipient label; the
mailbox stays the store of record and `phm bus ack` still clears each row.

### Owner Assist

The desktop menu bar's **Owner Assist** opens the personal floating chat. It uses
the existing Verse runtime with its own store and one concurrent turn, outside
fleet job admission. Project editing, configured local/API models, shared memory,
inline terminal approval and explicit Phantom fleet handoff are described in
[Owner Assist](https://github.com/ashlrai/phantom/blob/master/docs/OWNER-ASSIST.md).

### MCP server

`phm mcp` runs the MCP aggregation gateway on stdio. Its subcommands are `list`,
`doctor` (exit 1 when a required server is down), `install <claude|ashlrcode>`,
`ecosystem [--write] [--json]` and `fleet`. The last starts the separate
read-only fleet server; discover its observation tools with MCP `tools/list`.
See the [fleet MCP onramp](FLEET-MCP-ONRAMP.md).

`phm wire [claude|codex|cursor|gemini|all] [--config <path>] [--json]` registers the
gateway as server `ashlr-hub` with command `ashlr` and args `["mcp"]`. It backs
up the target config first and is idempotent.

`phm mcp install claude` also writes `~/.claude.json`, under the same
`ashlr-hub` key (with an absolute path to this package's `bin/ashlr`), so
running both commands leaves one gateway entry. Each of them also removes a
legacy `ashlr` entry when it launches this product's own gateway, and refuses
to overwrite an `ashlr-hub` entry that is not the gateway. Releases up to
3.29.15 register `phm mcp install claude` as a second server, `ashlr`; with one
of those, use one registration command, or delete one of the two entries from
`mcpServers` if the agent sees every gateway tool twice. `phm mcp install
ashlrcode` still writes the `ashlr` key.

| Client | Default config | How `wire` writes it |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | JSON merge into `mcpServers` |
| Codex | `~/.codex/config.toml` | runs `codex mcp add ashlr-hub -- ashlr mcp` |
| Cursor | `~/.cursor/mcp.json` | JSON merge into `mcpServers` |
| Gemini CLI | `~/.gemini/settings.json` | JSON merge into `mcpServers` |

Without a target, or with `all`, it wires only the editors it detects. An
editor counts as detected when its config exists (`~/.claude` or
`~/.claude.json`, `~/.codex`, `~/.cursor`, `~/.gemini`) or its CLI (`claude`,
`codex`, `cursor`, `gemini`) is on `PATH`, so a fresh Claude Code install is
found before its
first run. `phm init --wire` and `phm doctor --fix` use the same
detection. To test
without touching real configs, pass one explicit target with `--config`, for
example `phm wire claude --config /tmp/x/.claude.json` or
`phm wire codex --config /tmp/x/config.toml` (Codex still needs the `codex` CLI).
`phm wire --claude-md` prints a CLAUDE.md snippet and writes nothing.

`phm wire status [claude|codex|cursor|gemini|all] [--config <path>] [--json]` is read-only: for each client it reports the config path, whether the client is detected, whether the `ashlr-hub` entry is registered, whether it matches what `wire` writes, and whether a `<config>.bak` exists. It reports all four clients unless one is named, never writes or creates files, never runs a vendor CLI (Codex is read from `config.toml`), and never prints entry env values. Exit code 1 means a config could not be read or parsed.

`phm wire gemini` (also included in the default all-client report) writes the same `ashlr-hub` entry into Gemini CLI's `mcpServers` object in `~/.gemini/settings.json` ([source](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)) through the shared JSON merge path: backup-first, deep-merge, idempotent, and it refuses to overwrite a different `ashlr-hub` entry or an unparseable config.

The Codex check matches `[mcp_servers.ashlr-hub]` in `config.toml` with line-based regexes, not a TOML parser. An entry that uses multi-line `args` or an inline table is reported as `wired, entry differs` even if it is equivalent; re-run `phm wire codex` or inspect it with `codex mcp get ashlr-hub --json`.

### Daemon

`phm daemon status|doctor|pause|resume|stop|service-status`. In this build,
`daemon start --once` refuses before taking any action because the compiled
daemon trust roots are empty. `daemon start --once --dry-run` only plans, and
`daemon install` is withheld. `phm authority resident start|stop|status` manages
the resident daemon under an active grant. See
[RESIDENT-RUNTIME.md](RESIDENT-RUNTIME.md).

### Where state lives

Runtime state uses several roots. The paths below are relative to
`$ASHLR_HOME` (default `~/.ashlr/`):

| Path | Contents |
| --- | --- |
| `config.json` | configuration (`phm config path`, `phm config effective --json`) |
| `KILL` | the global kill switch / Stop marker |
| `account-connections/connections.json` | native account roster that Phantom seats come from |
| `authority/ledger.jsonl` | hash-chained authority ledger |
| `manager/<ts>.json` | `phm manager` reports |
| `logs/` | supervised local-runtime stdout and stderr |
| `daemon.launchd.out.log`, `daemon.launchd.err.log` (macOS), `daemon.systemd.log` (Linux) | daemon service output |
| `fleet/mirrors/` | the fleet's own mirror clones (`phm mirror`) |
| `bus/` | shared task board state (`phm bus thread|task|board`, `phm fleet bus`) |
| `bus-mailbox/` | durable local message mailboxes (`phm bus send|inbox|ack`) |
| `fleet/bus-inbox/` | cursor-based Agent Bus (`phm comms bus`, HTTP and fleet MCP) |

Host queue, metrics, specialist coordination and iMessage state normally live
under `~/.ashlr-runs/`; connector profiles use `~/.phantom/connectors/`.
Check each command's root options before comparing evidence from different processes.

[RELIABILITY.md](RELIABILITY.md#where-state-lives) lists the rest
(`enrollment.json`, `daemon.json`, `inbox/`, `sandboxes/`, `audit/`).

## 3. Operating

| Group | Purpose (from `phm help`) |
| --- | --- |
| `phm sweep report [--repo <dir>]` | Weekly, local deletion review report; see [DELETION-SWEEP.md](https://github.com/ashlrai/phantom/blob/master/docs/DELETION-SWEEP.md) |
| `phm orient [--repo <r>] [--json]` | Read-only session-start context: memory hits, health, backlog, pending proposals |
| `phm enroll list\|add\|remove\|kill` | Repos open to autonomous work, plus the global kill switch (`enroll add <repo> --json` never prompts) |
| `phm backlog [refresh]` | Scored work queue across enrolled repos |
| `phm inbox [show\|approve\|submit\|reject] <id>` | Approval gate for proposals; `approve` applies to a local branch, `submit` hands off to a protected PR and never merges main |
| `phm goals add\|plan\|advance\|status\|pause\|resume` | Objectives decomposed into milestones; `advance` runs a sandboxed, proposal-only swarm on an enrolled repo |
| `phm goal "<objective>" --project <repo>` | One owner-invoked plan plus one proposal-only advance on an enrolled repo (`--plan-only` plans without advancing and needs no repo) |
| `phm run "<goal>"` / `phm swarm "<goal>"` | Local agent run / contracts-first multi-agent run (`run --engine <id>`; both accept `--allow-cloud`) |
| `phm fleet status\|watch\|lanes\|direction\|doctor\|scorecard\|oversight` | Read-only fleet snapshot, per-lane engineering console, direction report, engine readiness and quality metrics |
| `phm manager [--apply-rejects]` | Judges pending proposals; shadow mode by default, never merges |
| `phm leader show\|run\|tick\|say\|thread\|approve\|veto\|directives` | The Leader: memos, actions, directives and veto ([LEADER.md](LEADER.md)) |
| `phm leader status\|ask\|org\|assign --json` | One co-founder: world, org chart, RQ accountability, and the owner inbox. Hard limits escalate; KILL stops it |
| `phm improve propose [--open-pr --repo <dir>]` | Evidence-backed self-improvement proposals; `--open-pr` opens draft PRs from an isolated worktree and never merges or deploys |
| `phm cloud ...` / `phm devin ...` | Claude Code cloud and Devin lanes ([CLOUD.md](CLOUD.md), [DEVIN.md](DEVIN.md)) |
| `phm automations ...` | Turn triggers (labels, red CI, schedules, webhooks) into fleet tasks |
| `phm website status\|auto\|pause\|off` | Inspect or pause automatic phm.dev publication |
| `phm top [--once] [--json]` | Read-only per-account pool capacity and reset-pressure snapshot; always includes codex-personal. JSON schemaVersion is 1; missing telemetry stays unknown. Local subscription readings are engine-wide, with no account attribution. |
| `phm resources [--json]`, `phm usage [--json]`, `phm usage sensors --json` | Per-backend capacity and usage, read-only. `phm usage --json` preserves engine totals and adds `spend`, the desktop Resources snapshot described below. `phm usage sensors --json` prints each lane's reading, age and stale status (`usage.sensors.v1`). A reading at or after `staleAfter` is unknown and its headroom is null. `phm usage sensors --refresh --json` pulls the Devin official daily ACU API and official Codex, Claude and Grok status output. It does not read `~/.codex` or print secret values. |
| `phm audit [N] [--json]` | Tail the append-only audit trail |

### Desktop pool usage

Resources → Spend down shows used share, reset time, burn per hour and projected
unused capacity for each pool, with `on pace`, `behind`, `exhausted` or `unknown`.
`phm spend` prints the same answer in a terminal: one sentence naming the pool
that will waste the most, then one line per pool. `phm spend --json` and
`GET /api/usage/spend` return the snapshot (`schema: "usage.spend.v1"`, `v: 1`,
`asOf`, `headline`, `pools`); `phm usage --json` carries it in `spend`.
Each row keeps `pool`, `unit`, `usedPercent`, `resetAt`, `hoursLeft`, `burnPerHour`,
`projectedUnusedPercent`, `projectedUnusedUsd` and the existing `verdict` keys, and
adds `status`: `on-pace`, `behind`, `exhausted` or `unknown`. Behind pools come
first, largest projected waste on top. An unknown value is `null`, never zero.
Percent burn means percentage points per hour; gifts use USD per hour and expiry.
Missing, stale or malformed status reads produce nulls, displayed as unknown.
The seven core pools remain visible, including the Claude API gift and local;
other recorded pools remain supported. Local has no inferred quota or reset.

### Pool runway

Spend down asks whether usage will go unused. Runway also asks whether a pool
runs dry before reset. `phm pool runway` prints one sentence, then one line per
pool: used, burn per hour, hours to empty, hours to reset, a state and plain
advice. The states are:

- `starve`: the pool empties before reset and then sits idle for `idleHours`.
- `spend`: the pool resets with at least 2% unused.
- `pace`: the pool is on track.
- `unknown`: a reading or burn rate is missing. Runway never guesses one.

`phm pool runway --json` and `GET /api/usage/runway` return `pool.runway.v1`.
The Usage view shows the same data as a Runway strip, with STARVE in red. The
advisory route ranking (`phm route decide`) reads `burnPerHour` from
`queue/route-capacity.json`. It sends work below frontier tier to a starving
pool only when that job kind merges at least 0.3 PRs per launch over the last
24 hours, as reported by `phm jobs yield`. Such work prefers `spend` pools.

### Metrics levers

`phm metrics levers --json` returns a versioned report with the top three
opportunity proxies from the activity rollup and fleet digest. Use
`--window 7d` (default) or `--window 30d`; omit `--json` for a ranked list.
The command reads local metadata without model calls or writes.

Scores are opportunity indices from 0 to 100, not predicted gains:

| Lever | Score basis | Limitation |
| --- | --- | --- |
| Lane imbalance | (largest minus smallest active project session count) / attributed sessions | Projects are not execution lanes; needs two active projects. |
| Template merge rate | 1 minus window witnessed merges / window proposals, clamped to [0, 1] | Fleet flow is not a template cohort; the digest excludes pending from proposals, and merges can belong to older proposals. |
| Wait time | Live pending / (live pending + window merges + window declines) | Mixed live/window backlog share is not elapsed wait duration. |
| Empty jobs | Sessions in projects with zero window commits / attributed sessions | Research or uncommitted work can be useful; this does not prove empty jobs. |

Every reason names the proxy limitation. Missing samples and incomplete or
legacy proposal read quality yield `score: null` and `evidence: "unavailable"`.
Known scores sort first, descending, rounded to two decimals. Ties use the table
order, including unavailable entries, so the report always contains three rows.
Use the reasons to investigate before changing routing or templates.

`phm fleet act <pause|resume|kill|reassign|set-slot|vision-edit> --dry-run
[--path <target>] [--json]` records a proposal only. Each successful call appends
one versioned intent to the operator-provisioned `~/.ashlr/router-queue/actions.jsonl`;
it does not apply the action. Targets are confined to that queue or
`~/.ashlr/vision/leader/`, without symlink components. Audit failures fail the
command; no executor consumes these intents automatically. The improvement
discovery pass does read the journal: recurring proposals — one verb at three
intents across two UTC days, or five intents across three days spanning verbs —
become backlog items, since repeated intervention proposals are evidence the
autonomous machinery needed help it could not provide.

### Drive routine offload

`phm fleet drive [--once] [--root <directory>] [--json]` refreshes local
`~/.ashlr/drive/relay-status.json`. `--root <directory>` selects another state
directory; `--json` also prints the report, including the same top three
actionable levers ranked by affected count with stable ties. A quiet fleet can
have fewer than three levers. It reuses the fleet digest for proposal activity
and needs no model, transport or new credentials.

The relay consumes a versioned local file contract owned by the driver:

- `status.json`: `{ "schemaVersion": 1, "observedAt": "<ISO timestamp>",
  "main": "green|red|unknown", "lanes": [{ "id": "mac", "queued": 0,
  "running": 0, "paused": false }] }`. The main value is one enum member.
- `jobs.jsonl`: one job transition per line with `id`, `state`
  (`queued|running|completed|failed`), `updatedAt` (ISO timestamp), and optional
  `prUrl`. Last record per job wins. An empty journal is valid.

Snapshots older than 15 minutes or more than one minute ahead are reported
as unhealthy. Running jobs without an update for 30 minutes are stuck. Idle,
unpaused lanes produce restock findings. These routines only report findings;
Grok Bot retains orchestration decisions and the existing dispatch gates.
Only exact HTTPS GitHub pull request URLs enter the deduplicated PR list.
Malformed or missing inputs cause exit 1 without refreshing the previous report.

Masbot owns delivery. It reads `generatedAt`, `health`, `levers`, `prLinks`
and `fleet` from the atomically replaced, owner-only relay file. It must refuse
stale reports, deduplicate deliveries, and never treat an old report as a fresh
health check. This command sends no messages. Grok Bot should stop polling
these routine inputs once the local job and Masbot relay are commissioned.

To restock a Mac, run `phm fleet drive jobs --bin /absolute/path/to/phm` with an
optional absolute `--root`. It emits a JSON array containing a launchd label
and plist whose program runs `fleet drive --once`. Save the `plist` value as
`~/Library/LaunchAgents/ai.ashlr.drive-routines.plist`, then load it with
`launchctl bootstrap gui/$(id -u) <absolute-plist-path>`. The single recurring
Mac job refreshes health, levers and PR links every five minutes and at load.
Generation does not install or activate jobs. Use an installed `phm` executable
that resolves Node on launchd's PATH. When the driver snapshot producer lands,
adapt it to this contract; the report and relay need no transport changes.

### Fleet graph, orchestration and teammate evidence

The desktop Graph pane shows lane/worker relationships and live seat state.
The Channels pane shows the Leader orchestration journal. The
[fleet coordination guide](FLEET-COORDINATION.md) covers their CLI and MCP
readers, advisory assignment previews, and the distinction between the router
topology and the engine/account registry graph.

For iMessage, use the [intake and teammate guide](IMESSAGE.md): it covers
local replies, fleet-originated scoped tasks, unsent-task cancellation, and
counts-only path, acknowledgement and latency readers. Ordinary intake polling
does not activate teammate delivery.

### Stop and pause

| Control | Effect |
| --- | --- |
| `phm authority stop [--no-wait] [--json]` / `clear-stop` | Engages Stop (`~/.ashlr/KILL`): halts running agents and cancels armed merges. With `--json`, stdout carries only the JSON result. Clearing is written to the ledger first. |
| `phm authority revoke [--reason <text>]` | Stop, set autonomy off, and require a new signed grant to resume |
| `phm authority switch off\|propose\|autonomous` | Lowers autonomy at once; can raise it only as far as the grant allows |
| `phm fleet pause` / `phm fleet resume` | Engage or release the global kill switch (idempotent) |
| `phm enroll kill on\|off` | Same global kill switch |
| `phm daemon pause` / `resume` | Halt autonomous dispatch only |
| `phm daemon stop` | Orderly shutdown; also sets the global kill switch |
| `phm website pause` | Pause automatic site publication |

### Per-agent Auto-merge

Agents started from the Agents board in the Phantom app can Auto-fix CI and
Auto-merge their PR. Both are off for each agent until the operator turns them
on. Auto-merge also needs `ASHLR_VERSE_AUTOMERGE_CHECKS` set to the exact,
comma-separated names of the required code checks; an unset or malformed value
holds every automatic merge. The gates run in this order, and the first refusal
is shown on the agent (`src/core/verse/agents/checks.ts`):

1. Auto-merge is on for this agent.
2. Stop (`~/.ashlr/KILL`) and pause (daemon or comms) are both clear.
3. The PR is open, not a draft, mergeable, and green on the head the checks
   ran on.
4. Git's own diff from the merge base to that head is readable, not empty,
   does not weaken tests (deleted tests, removed `it(` or `expect(`, added
   `.skip` or `.only`), and touches no protected path: CI, manifests,
   lockfiles, CODEOWNERS, hooks and, in Phantom itself, its Tier-1 authority
   code.
5. In Phantom's own repository, the standing grant's self-land policy is
   `merge-non-authority`. The repository is recognised by package name
   (`@ashlr/phantom` or `@ashlr/hub`) or by an `ashlrai/phantom` or
   `ashlrai/ashlr-hub` origin.
6. GitHub's branch protection. The squash merge is pinned to the head commit
   and never uses `--admin` or `--auto`.

The merge runs under the machine-wide outward-mutation fence, and Stop and
pause are read again inside it, so Stop or unenroll cannot report quiescence
while a merge is in flight. A busy fence holds the merge for a later pass.

Seats are not allowed to merge on their own. A seat's terminal asks the
operator before `gh pr merge`, a `gh api` merge or auto-merge call, or
`gh pr review --approve` (rule `gh-merge`). When Auto-fix sends failing CI log
tails back to the seat, they arrive fenced and labelled as untrusted data.

### Authority

`phm authority status [--json]` shows grant state, the switch, Stop, the
rollout stage, the ledger chain and custody. Grants (`authority grant`,
`re-approve`) are signed with Touch ID through custody and verify only against
the standing-grant trust roots compiled into the release
(`src/core/authority/trust-roots.ts`). The separate daemon and conductor
activation trust roots are empty, so permit-based daemon and conductor
execution stays dormant. `phm authority setup --dry-run` previews
Phase 0. Agents do not sign grants. The policy reserved for the owner is in
[AGENTS.md](../AGENTS.md). Design and procedures:
[STANDING-AUTHORITY.md](STANDING-AUTHORITY.md) and [AUTHORITY.md](AUTHORITY.md).

### Offline router backlog planning

`phm backlog plan` (RQ-BACKLOG-GEN) proposes READY jobs from captured VISION
checklists, open issues and repository scanner findings. Invoke it after each
bridge queue refresh. Below three READY jobs per active slot it refills toward
five per slot; at or above three it emits nothing. Zero slots emits nothing.
Existing excess work is preserved. If sources run out, it emits the available
jobs and reports the remaining gap rather than inventing work.

```sh
phm backlog plan --config rq-config.json --input rq-sources.json \
  --queue router-queue.md --previous-queue previous-queue.md
```

The command is offline and read-only: no model, GitHub, subprocess, credential
access, queue writes or dispatch. The bridge supplies fresh source snapshots
and the active slot count, invokes the planner repeatedly, and applies output
under its own queue lock only if the current queue SHA-256 matches the `sha`
in the stderr `rq-plan` record. If the queue changed, replan. READY here means
available work data; it grants no execution, review or merge authority. The
supervisor still owns isolated review, exact-head checks, denylist/sensitive-path
checks, credential isolation, merge caps, PAUSE and post-merge stop controls.

Configuration is separate from untrusted queue/source data. Its allowlist must
contain exactly the bridge's seven approved `ashlrai/<repo>` identities. The
following names are illustrative; replace all seven with the approved list.
The command cannot discover or expand that authority:

```json
{
  "v": 1,
  "activeSlots": 2,
  "allowedRepos": [
    "ashlrai/repo-0", "ashlrai/repo-1", "ashlrai/repo-2", "ashlrai/repo-3",
    "ashlrai/repo-4", "ashlrai/repo-5", "ashlrai/repo-6"
  ]
}
```

Source snapshots have this shape (repositories may be an approved subset):

```json
{
  "v": 1,
  "repositories": [{
    "repo": "ashlrai/repo-0",
    "vision": "# VISION\n- [ ] Restore offline search",
    "issues": [{
      "number": 42, "state": "open", "title": "Fix search pagination",
      "body": "Reproduce duplicate results on the second page."
    }],
    "scans": [{
      "id": "search:test:pagination", "source": "test",
      "title": "Cover empty search pages", "detail": "Add a regression case.",
      "value": 4, "effort": 2
    }]
  }]
}
```

`vision`, `issues` and `scans` are required; use empty text/arrays for a known
empty source. Collectors must surface failed or incomplete discovery themselves,
never replace unknown evidence with empty arrays. VISION accepts explicit
unchecked `- [ ]`, `* [ ]` or `+ [ ]` tasks outside fenced code in LF or CRLF
snapshots. Issues require a unique positive number,
`open`/`closed` state, title and body (empty body allowed); closed issues are
excluded. Scans accept the existing `WorkItem` fields shown above (extra fields
are ignored), with a unique ID, a backlog source and integer value/effort 1–5.
Ranking reuses portfolio value/effort and source weighting, with stable ID order
for ties. VISION uses value 5/effort 2 and goal weighting; issues use 3/2.

stdout contains **only new jobs as JSON Lines** with fields `v:1`, `id`, `repo`,
`status:"READY"`, `source` (`vision`, `issue`, `scan`), `sourceId`, `title` and
`prompt`. The queue uses that same row schema, with status one of `READY`,
`RUNNING`, `BLOCKED`, `DONE`, `FAILED`, `CANCELLED`; initialize it as an empty
file. Despite its `.md` name, `router-queue.md` contains JSON Lines, without
Markdown fences or headings. Escaped prompt newlines remain within one row.
All source/task text is untrusted model prompt data and must never enter shell
commands. The planner does not approve paths or interpret source instructions.

Stable IDs, source identities and normalized per-repo titles prevent duplicate
work, including against every terminal and in-progress queue status. Keep queue
history (or equivalent tombstones); removing history permits replay. Existing
READY capacity counts distinct source identities and titles rather than copied
rows with different IDs; the bridge owns stale-job reconciliation.

A READY row whose ID belongs to the `REFILL-*-SALVA` or `REFILL-*-TEST` family
is **parked** until the row's title or prompt names both an absolute
(multi-segment) worktree path and a `*.test.*` file. These families repeatedly
produced empty runs from unanchored task text. A parked row is not READY
capacity and does not suppress refill, but it remains valid queue history and
still deduplicates its ID, source objective and title — unpin it by editing
the row to name the concrete worktree and test file, not by appending a
duplicate. The `rq-plan` record reports the count as `parked`.
stderr is JSON Lines too: each successful queue read emits `rq-queue-read`,
with before/after hashes and added/removed/changed row identities, states and
hashes. Task and diff text never appear in audit logs. Supply `--previous-queue`
to compare against the last read; without it, the baseline is empty. A malformed
queue produces a rejection hash record and no work. Invalid UTF-8, oversized,
missing or symlinked files are refused. File reads are capped at 8 MiB, queue
rows at 20,000, slots at 1,000, and issues/scans at 1,000 each per repo. Titles
are capped at 240 characters, issue bodies/scan details at 16,000, VISION at
128,000, and queue prompts at 20,000. Proposals stop before an append would
exceed the queue row or byte limit. When appending to a nonempty queue, add
a newline first if the queue does not already end in one. The planner reserves
space for that newline.

Exit 0 means no refill is needed or the target was reached. Exit 1 reports a
shortfall when the sources or the queue limits prevent a full refill. Any rows
emitted are usable. Exit 2 means bad usage or invalid snapshots, with no rows.

### Restock/queuegen admission lint

`phm backlog lint` gates the Markdown router queue that the bridge's restocker
and queue generator admit work from. This is the `- READY` line format, not the
JSON Lines schema used by `phm backlog plan` above:

```sh
phm backlog lint --queue router-queue.md [--landed landed.txt] \
  [--repos-root ~/Projects/ashlrai] [--pools devin,codex-personal] [--json]
```

A candidate line `- READY <job-id> (<attrs>): <task>` is admitted only when all
of the following hold: the id starts with an uppercase letter and is unique
among candidates; `repo=` (or the `LAND-<repo>-<n>` id fallback) names one of
the seven fleet repositories — `phantom`, `phantom-secrets`, `locus`, `lexicon`,
`ashlr-stack`, `ashlr-plugin`, `ashlr-md`; the repo's folder exists under the
repos root; the task names a concrete file path (a `name.ext` token, a slash
path, or a known extensionless basename — schema handles like `queue.v1` do not
count); the task names a test or acceptance command (a package/verification
script, a test runner, a test-file reference, or an `Acceptance:`/`Tests:`
label); every `after`/`depends` reference is landed; and `pool=`, when
`--pools` is supplied, is in the allowlist (`pool=any` is always allowed).
`.github/` references outside an explicit negation are rejected.

Dependencies are job ids or PR references (`pull` URLs, `<repo>#<n>`, `PR#<n>`,
`#<n>` bound to the line's repo); a trailing `-<LETTER>` dep reuses the job's
own suffix base. `esc=<pool> after <N> failed` is parsed as an escalation spec,
never as a dependency. `--landed` supplies evidence one token per line: job
ids, or PR refs as a full URL, `ashlrai/<repo>/pull/<n>`, `<repo>#<n>`, or a
bare `#<n>` matching any repo. A job dep also counts as landed when the same
document marks it DONE, MERGED or LANDED. Anything else — including unmerged
PRs — is `unlanded-dep`.

Every rejected candidate is logged: one `rq-lint-drop` JSON event per line on
stderr with `line`, `job`, `reasons` and a SHA-256 of the line — never the
untrusted task text — followed by an `rq-lint` summary. Drop reasons:
`unparseable`, `bad-id`, `dup-line`, `no-repo`, `bad-repo`,
`repo-folder-missing`, `github-protected`, `no-file-path`, `no-test-command`,
`bad-dep`, `unlanded-dep`, `unknown-pool`. stdout carries only the admitted
lines verbatim (or the full report object with `--json`), so a restock or
queuegen step can pipe `phm backlog lint --queue q.md > admitted.md`. The
command is offline and read-only: no model, GitHub, subprocess, credential
access or queue writes. Exit 0 means no drops, exit 1 means at least one drop,
exit 2 means bad usage or an unreadable/oversized input.

## 4. Native engines

There are two registries:

- **Phantom chat routing** (`ROUTABLE_ENGINES` in
  `src/core/verse/multimodel/advisor.ts`): `claude`, `codex`, `devin`, `grok`,
  `local`. Native seats (claude, codex, grok) come from
  `~/.ashlr/account-connections/connections.json`. Local seats are Ollama
  models: the base URL is `cfg.models.ollama`, otherwise the default. Devin
  chat seats are separate: a cloud seat, and a CLI seat that is listed when the
  `devin` binary is found.
- **Fleet and run engines** (`src/core/run/engine-registry.ts`). The fleet
  dispatches only to `cfg.foundry.allowedBackends`, which defaults to
  `["builtin"]`. `phm fleet init [--write]` prints or merges a starter `foundry`
  block ([FOUNDRY-CONFIG.md](FOUNDRY-CONFIG.md)). `phm fleet doctor [--json]`
  probes each allowed engine.

How `fleet doctor` decides readiness (`src/core/fleet/engine-readiness.ts`):

| Engine id | Kind | Detected by | Auth signal |
| --- | --- | --- | --- |
| `builtin` | built-in | always present | always ready |
| `claude` | CLI | `claude` on `PATH` | `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN` set, or `~/.claude/credentials.json` exists |
| `codex` | CLI | `codex` on `PATH` | `codex login status` output |
| `grok-cli` | CLI | `grok` on `PATH` | not probed |
| `devin-cli` | CLI | `devin` on `PATH` | not probed by `fleet doctor` |
| `aw`, `ashlrcode` (`ac`), `hermes`, `opencode` | CLI | binary on `PATH` | not probed |
| `claude-api`, `grok`, `kimi`, `nim`, `meta-muse`, `openai-compat` | API | env key set (`ANTHROPIC_API_KEY`, `XAI_API_KEY`, `MOONSHOT_API_KEY`, `NVIDIA_NIM_API_KEY`, `MODEL_API_KEY`, `OPENAI_COMPAT_API_KEY`) | a set key counts as ready |
| `local-coder` (Ollama), `llama-server` | local API | loopback `/models` lists the configured model ID (`OLLAMA_BASE_URL`, `LLAMA_SERVER_BASE_URL`) | not applicable |

**Not verified by these probes:** that a credential is valid or unexpired, that
a model completes a request, quota or plan entitlement, and auth for any CLI
marked "not probed". A key that is present, or a `codex` that reports logged
in, can still fail at runtime. For per-account capacity, use
[RESOURCE-POOLS.md](RESOURCE-POOLS.md) and `phm resources`. For local models,
use [LOCAL-FLEET.md](LOCAL-FLEET.md), `phm models` and `phm local-runtime status`.

## 5. Troubleshooting

| Symptom | Command |
| --- | --- |
| Not sure what is wrong | `phm doctor` (then `phm doctor --fix` for safe fixes), `phm preflight` |
| `phm` not found after install | `phm doctor` checks `~/.local/bin` on `PATH`; from source run `./install.sh` (Windows: `.\install.ps1`) |
| Agent does not see Phantom tools | `phm mcp doctor`, `phm mcp list`, then `phm wire <client>` |
| No local provider reachable | `phm models`, `phm models start`, `phm local-runtime status\|logs` |
| `phm run --engine claude --sandbox-engine` refuses with exit 2 | Run as a non-root user (Claude Code refuses unattended mode as root), or hand the task to `phm cloud launch "<task>"`. Inside a Claude Code cloud container the session's sign-in is not passed into the sandbox: export `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) first |
| `repo not enrolled for autonomous work` | `phm enroll add <repo>` |
| An engine is not ready | `phm fleet doctor` and its `fix:` line. For a Claude engine with no credential under the daemon, the line names this platform's way to set `CLAUDE_CODE_OAUTH_TOKEN` (`launchctl setenv`, `systemctl --user set-environment` or `setx`) |
| `phm resources profile prepare` refuses the executable | The error names the failed check. Install symlinks are refused by design: pass the real path the error prints. The file must be a regular, executable file that is not group- or world-writable, and the profile's parent must be an existing owned mode-0700 directory |
| `daemon status` reports a state issue | `phm daemon recover-state --dry-run --expected-sha256 <sha256>`, then `--execute --plan-id <uuid> --plan-sha256 <sha256> --authorize <plan-sha256>` to quarantine; resolve the quarantine with `phm daemon resolve-state --dry-run --quarantine-plan-id <uuid> --quarantine-receipt-sha256 <sha256>` (see `phm daemon <sub> --help`) |
| Daemon claims running but is not | `phm daemon doctor`, then `phm daemon doctor --clear-stale` |
| Is the fleet on track (merges per day, PR open-to-merge time, launches that merge, default branches green, releases, pools)? | `phm goals` (plain words, behind first) or `phm goals --json` (`fleet.goal-scorecard.v3`: top-level `endState` (one sentence) and per goal `id`, `title`, `why`, `metric`, `unit`, `target`, `current` (null is unknown, never 0), `trend` (up, down, flat or unknown), `updated_at`, `source`, plus `next` (the linked next step, null when none), 24 h and 7 d points and status text such as `unknown: <reason>`); the desktop and phone Goals views show the same cards |
| Goals stuck in progress with no proposal | `phm goals recover-stale --dry-run` |
| Leftover sandbox worktrees | `phm sandbox list`, `phm sandbox gc` |
| Agent worktrees using too much disk | `phm disk` (read-only: each folder's size and lifecycle state, and the bytes safe to reclaim; `phm disk --json` for agents) |
| Rebuildable disk growth (logs, sessions, staging, worktrees) | `phm disk-maint` (dry run: bytes reclaimable per class; `--apply` frees them; `phm disk-maint schedule --install` installs the daily job; the protect-list keeps `~/.codex*`, model weights, Docker, client trees and secrets always) |
| Log roots using too much disk | `phm steward disk` (dry run; `--apply` deletes expired or over-quota plain logs and gzip-archives cold Codex and Claude sessions to `~/.ashlr/archive`; files modified in the last 24 hours are untouched) |
| Ledger integrity questions | `phm authority ledger verify` |
| Safety invariants | `phm verify-safety` |
| Ledger-specific diagnosis | `phm fleet evidence doctor <source> [--json]` |
| Undo a first activation | `phm onboard --rollback <repo> [--kill]` |

For more failure modes and their recovery, see
[RELIABILITY.md](RELIABILITY.md#failure-modes--recovery).

## Per-pool budget ledger

`phm budget get --json` reads the owner spend budget (`spend.budget.v1`) from the account home. A provider the owner has not named is 0 USD for the month. A stored amount above 0 stays 0 until a Security pin-chain or owner signature root exists in the repo; a ledger note or operator approval does not count. Lowering or zeroing an entry revokes older files. A missing or corrupt file stays 0. `phm budget set --provider claude-api --period month --usd 0 --json` is the explicit owner change from an interactive terminal and appends one audit line. Agent processes and non-TTY calls are refused, and the MCP tool `phantom_spend_budget` can only read. The committed config stays at 0, so pay-per-use lanes stay closed. `phm budget show --json` returns `{ "budgets": ... }`; fleet status includes the
same `budgets` projection. Its schema is `fleet.budgets.v1`. It is an advisory
observation ledger, with no dispatch or spending authority. Pools are
`codex-personal`, `devin`, `claude`, `grok-build`, `local-omlx`, and
`grok-ultra`. Claude remains `held`; local oMLX reports capacity only.

```sh
phm budget add codex-personal --bucket weeklyPct --remaining 0 --reset-at 2026-11-01T12:00:00Z --json
phm budget add codex-personal --bucket credits --remaining 42 --json
phm budget add devin --bucket acus --remaining 12.5 --json
phm budget add local-omlx --bucket capacity --remaining 2 --json
phm budget add codex-personal --source log --input ./quota.log --json
phm budget show --json
```

Manual is the default source. `--at` sets an observation's UTC ISO timestamp;
future readings are rejected. Manual readings override later automatic readings
in the same pool and bucket until their explicit reset. Without a reset, that
manual override persists until another manual reading. Record a new manual
reading to correct it. A reset makes an old balance unknown until a new reading
arrives; it never assumes a full refill. Weekly percentages and credit balances
are independent, including when the weekly allowance is exhausted.

Automatic imports accept `--source cli|log --input <file|->` (`-` is stdin).
The caller supplies the pool explicitly, so personal and company accounts cannot
be inferred from account identifiers. Input is limited to 1 MiB. Supported
labelled lines are `weekly remaining: 25% reset: 2026-11-01T12:00:00Z`,
`weekly used: 75%`, `credits remaining: 42`, `acus remaining: 12.5`, and
`capacity remaining: 2`, optionally prefixed with `rate-limit`. Codex native
`event_msg` / `token_count` JSONL rate-limit records are also supported: only
10080-minute windows, finite credit balances, and observation/reset times are
kept. Unknown output is ignored; an import with no recognized readings fails.
No provider CLI is launched, no authentication file is read, and no raw log,
transcript, account identifier, or credential is stored.

Records are immutable batches under `~/.ashlr/fleet/budgets/`. Concurrent
imports cannot overwrite each other's batches. Unreadable or malformed records
make the snapshot `unavailable`, with unknown balances. Bucket projections
include remaining amount, source, timestamp, reset, last-two and trailing-12-hour
burn per hour, and projected exhaustion. Rates use observations in the current
uninterrupted window. Refills, resets, and transitions between automatic and
manual readings break the series for both burn estimates and final-hour usage.
The 12-hour rate uses
the earliest available reading within that interval, so it can cover less than
12 hours. Projection uses the last-two rate from the observation timestamp and
is unknown if exhaustion would occur after reset. Capacity has no burn estimate.

The router queue's external `fleet.v1` and `dispatchd/status.json` producers are
not present in this repository. Their consumer contract is to embed the same
`budgets` object from `phm budget show --json`; this change does not create or
replace those external files. The core reader is `readPoolBudgets` in
`src/core/fleet/pool-budget-store.ts`.

## Fleet event stream

`phm fleet events --json [--follow] [--cursor <cursor>] [--queue-dir <path>]`
replays complete JSON-object lines from `dispatch-events.log` and `jobs.jsonl`
in `~/.ashlr-runs/queue`. It needs no fleet state. `--follow` polls for appended
records (including files created later); SIGINT/SIGTERM stop it cleanly.
Each NDJSON row has `v: 1`, `id`, `cursor`, `source`, `at`, `type`, `job`, and
`pool`. Only these normalized fields are emitted. Timestamp aliases include
`ts`, `time`, `timestamp`; event aliases include `event`, `type`, `to`, `status`,
`state`. Missing fields are null, with `type` defaulting to `unknown`.

Save the last consumed row's opaque cursor and pass it to `--cursor` to resume
both files. IDs are stable for an unchanged record at the same file position.
Source order is dispatch then jobs per read batch, not global timestamp order.
Malformed complete lines are skipped; incomplete final lines wait for newline.
Lines are limited to 64 KiB. A replaced, shortened, or changed checkpoint
restarts that source, so consumers should deduplicate IDs after recovery.
Cursors are local to these log files; they cannot recover deleted history.

## Engineering lanes console

`phm fleet lanes [--json] [--queue-dir <abs>]` prints the `fleet.lanes.v1`
projection — one row per router lane (pool) with credit left, ready-queue
depth, live jobs and merges per hour — and the same projection is served on
the loopback console at `GET /api/fleet/lanes` and rendered in the Fleet
view. It is strictly read-only: bounded file reads, no writes, no spawned
readers, no provider calls, no secrets.

Inputs are the existing readers' artifacts. From the router queue directory
(`~/.ashlr-runs/queue` by default, `--queue-dir` overrides for fixtures):
`ready.tsv` (queue depth; LAND rows with timestamps count toward merges/hour; lane-open rows carrying no lane hint count as `unhinted` in `sources.queue`, never guessed onto a lane; rows the work market rejects outright — `invalid_requirements` — count as `invalid` there: dead work that is supply for no lane),
`queue.v1.json` (authoritative live jobs plus the job→pool map), `jobs.jsonl`
(merge outcomes and transitions in the trailing hour), and `usage-readings.log`.
The merge rate counts a GitHub PR once across repeated observations and jobs;
legacy transitions without a PR URL deduplicate by job, including LAND rows in
`ready.tsv`. Rows with neither identifier remain separate observations. Event
timestamps must include a timezone; the trailing window includes both endpoints
and uses the event timestamp, not reconciliation time. An explicit merge time
after the report time cannot override another receipt or supply its lane.
The bounded ledger is read in full because backfilled events can arrive out of
event-time order. Credit
comes from the pool-budget ledger; a queue-local `budgets/` directory or the
usage journal fill pools the ledger has not observed.

Every input degrades independently: a missing file reports `missing`, a
corrupt one `degraded`, and the affected cells come back null/`unknown` rather
than fabricated zeros. `test/fixtures/fleet-lanes/` is a captured queue
directory covering every source.

Proposal apply cleanup and crash-leftover reaping use plain `git worktree remove`,
which also reclaims ignored build directories such as `node_modules` and `target`. Dirty or locked
checkouts remain available for recovery. To retain an inbox checkout for a
FIXUP, put its absolute path in the JSON array at
`~/.ashlr/kept-worktrees.json`. Exact paths and their filesystem aliases match;
entries are not glob patterns. A missing file means no pins, while a malformed,
unreadable or symlinked file stops inbox reaping. These pins apply to proposal
apply cleanup and the crash-leftover reaper; sandbox and merge terminal cleanup
have separate retention controls.

The doctor storage line estimates logical GB in clean, inactive inbox worktrees,
excluding pinned checkouts and symlink targets. It does not delete files or
measure shared repository objects. A bounded or failed scan reports an unknown
total; reported logical bytes are not a promise of physical disk space freed.

`phm home` answers one question: is the fleet healthy and moving? It prints a
headline (healthy, stalled when no PR merged in 60 minutes, red main, or unknown),
merged PRs, median time to merge, main per repo, running jobs per lane, the
resource most at risk of going unused (with its used percent and burn per
hour, the reading behind the projection), the last 5 work-log items and unread
Leader replies (these need `--leader-seen <time>`), and `needsYou`: the open asks
with the one-word answers each takes. `phm home --json` prints schema `home.v1`
(the `schema` field is the version): each field is `{state:"ok",value}` or
`{state:"unknown",reason}`. It is read-only. The desktop app's Home shows this
summary. The phone's first screen shows exactly four things, top to bottom: one
line of fleet health from this summary (merges in the last hour, lanes running,
main green or red), approvals as one-tap buttons (`phm approvals`), a message
box that posts to the fleet inbox, and what shipped in the last 24 hours
(`phm shipped --since 1d`).

`phm today` is the phone's Today screen in a terminal: one sentence (PRs merged
in the last hour, jobs running, the empty pool and when it is back, questions
waiting), jobs running per lane, the empty pools with their return time, and
the open asks with the answers each takes (reply with `phm asks answer`, or
tap on the phone, which uses the same verified route). `phm today --json`
prints schema `today.v1` and is exactly what the screen shows; a source that
cannot be read is `null` with a reason in `unknown`, never zero.

`phm mobile check` renders every registered desktop view 390 px wide in the web
UI's test renderer and reports, per view, content wider than the screen, tap
targets under 44 px and text under 12 px, worst view first.
`phm mobile check --json` prints schema `mobile.check.v1` with a `version`
field. It needs a source checkout; anywhere else, and for any size no stylesheet
rule states, it says unknown. It exits 1 on measured failures and 3 when a size
is unknown or the views could not be rendered.

`phm asks` lists what only Mason can do: a password, a 2FA code, a device
approval or a payment. Each row has a short id, the kind, its age and one plain
line. `phm asks answer <id> yes|no|done` records the answer once, with its
source and time, on the existing needs-you ledger and bus; a repeat changes
nothing. Agents raise one with `phm asks add <kind> "<request>"` and never put
the secret itself in the request. Any other kind is refused: the fleet decides
this itself. From Telegram, Mason replies `yes 3f2a` (or `no`, `done`) in his
own private chat. `--json` prints schemas `asks.v1` and `asks.answer.v1`.

Nobody has to remember to raise the two common asks. `phm asks sync
[--dry-run] [--json]` (`asks.sync.v1`) reads the resource ledger and raises one
ask per pool that is blocked on a one-time sign-in (a `password` ask, answered
`done` or `later`) or whose credit ends unused with its lane set to zero (a
`payment` ask, `yes` or `no`). Each expires at the pool's reset or expiry. It
keeps one open ask per pool, so a re-run adds nothing, and it closes the ask when
the pool clears. A ledger it cannot read is reported as unknown and nothing is
raised or closed. It never signs in and never spends. The self-tick runs it once
per tick (the `asksSync` field of the planner-tick report).

The fleet self-tick is a dry run unless told otherwise: pass `--apply`, or set
`PHM_SELF_TICK_APPLY=1` for a run with no terminal (a host timer); a person at a
terminal still needs `--apply`. Every run, dry or applied, writes
`queue/self-tick-last.json` (`fleet.self-tick-record.v1`: start and finish times,
mode, the autofill, gaps and reap hooks, failed steps with their errors) and
appends one line to `queue/self-tick.jsonl` (newest 500 kept). A hook that did not
run reads "skipped" with its reason, never 0. Its `--status` flag reads it.

Two kinds carry more than a word. A `usage` ask (`phm asks add usage "<question>"
--subject grok-ultra --unblocks "<what it frees>"`) takes a percent: `phm asks
answer <id> 40` stores a usage reading with `source: mason` and its own time in
the append-only `asks-ledger.jsonl` beside NEEDS-MASON.md, and a reply like
"forty" is refused with a plain hint and records nothing. `phm asks usage
[<pool>] --json` (`asks.usage.v1`) hands the newest reading and its age to the
usage reader and spend guard, which keep their own freshness limit. An
`approval` ask takes yes or no and stores an approval record only: no spending
and no billing call. Every answer appends one `asks.ledger.v1` line (kind,
subject, reply, channel, source, time) after its `needs_mason.resolved` event.
The open asks show first on the phone home and in the desktop Leader chat, one
tap per allowed reply.

`phm approvals` puts every decision only Mason can make first: those asks plus
an agent's own questions with their own options. An agent raises one with
`phm approvals ask --question "<one line>" --options "use it,not now"` and may
add `--expires <iso>` and `--by <name>`. It gets a number, and an identical
open question is reused. Each row shows the number, the question, the options,
who asked, the age and the expiry. `phm approvals answer <number> <option>`
records the option once, with who answered, the channel and the time, on the
same needs-you ledger and bus; a repeat changes nothing. Only Mason can answer:
the CLI refuses agent processes (the same local-human check as
`phm team approve`), Telegram accepts only his own private chat, and the
desktop and phone need the unlock. From Telegram, `yes 3` answers approval 3,
and a bare `use it` answers when exactly one open approval offers it; when
several do, the reply asks which one. An expired approval cannot be answered.
An answer only records the decision: nothing is paid or sent. The desktop and
phone Home screens show an Approvals card with one big button per option.
`--json` prints `approvals.v1`, with the list in `asks`
(`approvals.asks.v1`); answers print `approvals.answer.v1`.

`phm throughput` shows what the fleet produced, hour by hour: jobs launched, PRs
published, PRs merged, empty jobs and the median time from publish to merge. It
prints JSON (schema `throughput.v1`) with `as_of`, a plain `headline` such as
"38 merged in the last 6 hours, median 2m 50s", `totals`, one entry in `buckets`
per hour and `groups` by lane. `--hours N` sets the window (1 to 168, default 24),
`--by repo`, `--by tier` or `--by model` changes the grouping and `--text` prints plain lines.
A job belongs to the model its launch row names; work whose job record names no
model is the `unknown` group, never spread over the others.
It reads `~/.ashlr-runs/metrics/jobs.jsonl` and the main-guardian status, and
changes nothing. Each PR counts once. A value that was not measured is `null`
(or "unknown"), never zero; lines that are not JSON are skipped and counted in
`malformed_lines`. Exit 1 means the metrics file could not be read. The desktop
Throughput pane shows the same report (`GET /api/verse/fleet/runs/throughput`)
for 6 hours, 24 hours or 7 days, with launched, published and merged drawn as one flow.
The Models pane reads it with `by=model` for the work line on each model's card.

`phm fleet launches --json` answers the question that comes before throughput: how
many jobs the fleet starts per hour and which lanes those starts go to. It prints
starts per hour, the longest stretch with no start, starts and merged PRs per start
by lane, and wasted starts (starts on a lane with 10 or more starts in the last 24
hours that merged under 0.1 per start). It also prints a short list of changes in plain
words, such as "zai took 21 of 60 starts in 24 h and merged 0; send its rows to
claude (9% used, 48 h left)". Plan use and reset come from
`~/.ashlr-runs/queue/resources.json`; without it they read as unknown. `--hours N`
sets the window (1 to 168, default 24). The desktop Fleet view's "Job starts" card
shows the same report (`GET /api/verse/fleet/runs/launches`).

`phm metrics` shows how well the self-improving loop is running, in one glance:
PRs merged per hour over the last 1, 6 and 24 hours, the median time from publish
to merge, the empty rate, each lane's jobs, merged PRs, empty rate and merge
rate, merge rate by tier, and spend-down per pool (used, hours to reset,
projected unused, waste risk). `--hours N` (1 to 168, default 24) sets the period
for merge time and empty rate; `--json` prints schema `metrics.glance.v1` with
`version: 1`. Merge numbers come from `~/.ashlr-runs/metrics/jobs.jsonl`; lanes,
tiers and pools come from `rollup_24h` and `budget.*.use_it_all` in
`~/.ashlr-runs/queue/status.json`, and are unknown when the dispatcher has not
ticked for two minutes. A missing or stale value is `null` (or "unknown"), never
zero, and `sources` says which file was unreadable. It changes nothing. Exit 1
only when neither file gives a reading. The desktop Metrics pane shows the same
report (the `glance` field of `GET /api/verse/fleet/runs/metrics`).

`phm fleet repo-rate --json` reads merged PR outcomes from
`~/.ashlr-runs/metrics/jobs.jsonl` for the last six hours. It reports each repo's
merge count, median time to merge in seconds, and newest merge time. Each PR
counts once; missing durations remain unknown. `--hours N` changes the window.
The default target is 20 merges for `ashlrai/phantom`; `--target N` changes it
and `--all` checks every observed repo. Exit 1 means a checked repo is below
target or the ledger could not be read. No work is launched or changed.

`phm fleet slow-prs [--json]` lists open PRs at least 30 minutes old, measured
against the newest timestamp in the last 3000 lines of the jobs ledger. Plain
output shows one line per repository with its count and PR URLs; JSON returns
the typed `fleet.slow-prs.v1` report. This command only reads the local ledger.

`phm fleet outside-outcomes [--days <n>] [--author <login>] [--agent <product|unattributed>] [--json]` reports outcome metrics for
merged PRs that are not fleet work (community-scale RSI evidence): on the
repos running fleet jobs touch plus the workspace checkout, plus the
standing enrolled checkouts (the enrollment registry's repos, scanned in
the budget the active set leaves and rotated across passes so every
enrolled repo is covered over time), it lists
recently-merged PRs whose head is not `codex-bridge/*` and whose author is not
the fleet App, joins each `owner/name#N` against the standing revert set (the
`improve/revert-outcomes.jsonl` scan journal plus the authority ledger's
chain-verified `merge:landed`/`revert:landed` landing evidence — the join a
community PR carries when it lands and is reverted through the sanctioned
pipeline), and rolls up per-author and per-agent
merged counts split by revert verdict — `reverted`, `kept` (a 'no'
standing verdict) and `unknown` (the ledger could not support a verdict,
never counted as kept; `reverted + kept + unknown === prs`). `--author`
keeps only one gh login's PRs (case-insensitive; ghost-author rows carry
no login and never match) and drops other rows before the per-PR evidence
reads; `--agent` keeps only PRs whose recorded attribution is that product
— `Claude Code`, `local model` and `local-model` resolve through the same
aliases the `Agent used:` line uses — or `unattributed` for rows with no
recorded agent, applied after attribution so declared-agent fills still
match. Both narrow the rows and every rollup, and `--json` echoes them
under `filter`. `agent` is
recorded attribution — the
head branch's first path segment against known agent branch namespaces
(`devin/…`, `cursor/…`, `claude/…`, `copilot/…`, …) or a known agent-bot
author login first, and when neither convention matches, the PR body's
own `Agent used:` declaration (the template's optional line, read
through the same bounded per-PR `gh pr view` pass that fetches the
check rollup — the pass asks for `body` on every surviving PR so a
convention-attributed row can still carry its declared model, and
bodies stay out of the light `pr list` read) matched
against a curated product table; nothing recorded matched stays null
(an honest unknown, never a guess), and
`model` is the model label that same declaration records in
parentheses ("Agent used: Devin (SWE-2)", the template's own "local
model (name it)" example) — carried only when it resolves to one
distinct normalized label consistent with the row's attributed product,
so a convention match the body contradicts, several declared products
or several distinct declared models all stay null; it is author-declared
evidence, never a gh-verified claim, and stays null whenever the
declaration is absent, ambiguous or inconsistent. Each PR row also carries the
merge's own evidence — `createdAt` (the PR's open timestamp, so open→merge
latency is computable) and `reviews` (gh's `latestReviews` count plus its
computed `reviewDecision`, the same fields the cloud tracker reads for
fleet outcomes; `null` when gh returned no parseable review fields, and a
real zero-reviewer list stays a real "merged unreviewed" signal) and `ci`
(the check-rollup verdict — `success`/`failure`/`pending`/`none`, the same
vocabulary the cloud tracker reports — read per surviving outside PR
through a bounded `gh pr view --json statusCheckRollup` pass capped at 120
reads per run; `null` when gh returned no parseable rollup, an honest
unknown distinct from a real empty-rollup `none`) and `diff` (gh's
recorded merge size — `additions`, `deletions` and `changedFiles`,
frozen at merge; `null` when gh returned no parseable triple, an honest
unknown distinct from a real empty diff). An
unreadable revert ledger
keeps every verdict without positive authority-ledger evidence `unknown`,
never "not reverted" (a chain-verified `revert:landed` record still reports
`yes` — recorded evidence is not a guess); a missing `gh` reports
`sourceState: 'missing'`. Read-only — `gh pr list`, bounded `gh pr view`
and the local ledger
only; see
[core/fleet/outside-pr-outcomes.ts](../src/core/fleet/outside-pr-outcomes.ts).
The cloud scheduler's hourly improve tick also journals each read into
`metrics/outside-pr-outcomes.jsonl` (`fleet.outside-pr-outcome.v1` /
`fleet.outside-pr-closed.v1` / `fleet.outside-pr-scan.v1` rows via
[core/fleet/outside-outcome-sync.ts](../src/core/fleet/outside-outcome-sync.ts);
the sync re-journals a PR only when its recorded evidence — verdict, open
timestamp, review evidence, CI verdict, merge-size triple, surface-area
labels or the recorded base branch and its default-branch verdict —
changes,
so steady state costs one scan row
per pass),
and `phm improve discover` folds repos whose outside merges keep carrying
standing revert verdicts into self-targeted backlog items — see
[core/improve/outside-pr-backlog.ts](../src/core/improve/outside-pr-backlog.ts).
Every fold over these rows applies the same standing-verdict rule the
community-seat report documents: a merge journaled `baseIsDefault: false`
— recorded evidence it merged into a non-default branch — tallies its
revert verdict `unknown`, never `kept`, because the standing revert
ledger scans only default-branch history; `baseIsDefault: null` keeps
the journaled verdict, absent evidence never reclassifying recorded
evidence.
The same journal is also folded per recorded agent attribution, so an
agent product whose outside merges recurently revert across repos — too
spread out for any single repo cell to reach the bar — becomes a
fleet-repo backlog item; see
[core/improve/outside-pr-agent-backlog.ts](../src/core/improve/outside-pr-agent-backlog.ts).
Each row's `model` field — the parenthesized label the body's declared
"Agent used:" line records, resolved only when exactly one product and
one label parse — is folded per declared label as well, so a model
label whose outside merges keep being reverted across repos and agent
products — too spread out for any per-repo or per-agent cell to reach
the bar — becomes a fleet-repo backlog item; undeclared rows form no
cell and the label is quoted as author-declared evidence, never a
gh-verified claim. See
[core/improve/outside-pr-model-backlog.ts](../src/core/improve/outside-pr-model-backlog.ts).
Each row's `ci` field — the bounded per-PR check-rollup verdict — is
folded per repository too, so outside merges that keep landing without a
completed green check verdict (failed checks, checks still incomplete, or
an empty rollup) become self-targeted backlog items; see
[core/improve/outside-pr-ci-backlog.ts](../src/core/improve/outside-pr-ci-backlog.ts).
Each row's `reviews` field — gh's `latestReviews` count plus its computed
`reviewDecision` — is folded per repository as well, so outside merges
that keep landing with an empty `latestReviews` array (zero recorded
reviewers, a real "merged unreviewed" signal distinct from a null record's
missing evidence) become self-targeted backlog items; see
[core/improve/outside-pr-review-backlog.ts](../src/core/improve/outside-pr-review-backlog.ts).
The same journal is also folded per attributed agent on its positive
verdict, so an agent product whose outside merges keep landing clean —
no standing revert, a `success` check-rollup verdict and at least one
recorded reviewer — becomes a fleet-repo study item asking which
conventions its held merges share that contributor guidance does not
yet name; dependency-automation slugs are excluded as non-study
subjects. See
[core/improve/outside-pr-held-backlog.ts](../src/core/improve/outside-pr-held-backlog.ts).
Each row's `diff` field — gh's recorded merge size (`additions`,
`deletions` and `changedFiles` frozen at merge) — is folded per
repository as well, so outside merges that keep landing oversized (a
changed-lines or changed-files bound either leg can reach) become
self-targeted backlog items once they recur and are at least half of
the repo's diff-evidenced merges — the share bar a raw adverse count
does not need, since a large diff is a pattern only when outside merges
are routinely oversized; see
[core/improve/outside-pr-diff-backlog.ts](../src/core/improve/outside-pr-diff-backlog.ts).
The same sync also runs the sibling closures read
(`listOutsidePrClosures` in
[core/fleet/outside-pr-outcomes.ts](../src/core/fleet/outside-pr-outcomes.ts) —
`gh pr list --state closed`, windowed on `closedAt`) and journals each
outside PR closed WITHOUT merging as a `fleet.outside-pr-closed.v1` row:
the outcome the merged scan cannot see, since a contribution that never
landed leaves no merge, no revert and no fleet-ledger row. gh records
no who-or-why on a close, so the rows are honest "closed without
merging" evidence — author-withdrawn, duplicate, superseded and
maintainer-closed all read the same — and carry the same open/close
timestamps, review evidence, bounded CI verdict, diff-size triple and
recorded agent attribution as
the merged rows (no `mergedAt`, no `reverted`). The closures pass is
best-effort beside the merged rows: a failed or `missing` closures read
appends nothing and never costs merged evidence, and an unchanged
evidence tuple appends nothing so steady state still costs one scan
row. `phm improve discover` folds repos whose outside PRs keep being
closed unmerged — at least three inside the window, with closures
superseded by a same-key merge dropped first — into self-targeted
backlog items quoting the landed merges as the denominator; see
[core/improve/outside-pr-closed-backlog.ts](../src/core/improve/outside-pr-closed-backlog.ts).
Each row's `areas` field — the directory-surface labels the sync's
bounded per-PR files read derives through `pr-areas.ts` — is folded per
(repository, area) cell as well, over the submission cohort the
community-seat fold defines (in-window merges plus non-superseded
closures): `phm improve discover` emits self-targeted items when outside
submissions touching one surface keep failing to land — at least three
reverted merges plus closed-unmerged PRs inside the window — a cut no
per-repo or per-agent sibling can see when the failures spread across
both. Rows carrying no area labels join no cell, kept merges quote as
the landed denominator, and degraded scan coverage is quoted; see
[core/improve/outside-pr-area-backlog.ts](../src/core/improve/outside-pr-area-backlog.ts).
The scan receipts themselves — the sync's own per-pass coverage report
(`sourceState`, the standing revert ledger's read state, and per-repo
read health) — are folded one level up as well, since the sibling
feeds only quote the newest receipt inside prompts for cells that
already cleared their bars: `phm improve discover` emits fleet-repo
items when coverage keeps degrading across the retained receipts
(repo discovery or a per-repo `gh pr list` read degraded, or the
revert ledger reads `unreadable` so every verdict is forced
`unknown`), when a repo's merged-list reads keep hitting gh's result
cap, and when the newest receipt ages past the staleness bound — a
stalled or silent sync writes no receipt at all, so a dead evidence
plane would otherwise look identical to a healthy one with no outside
merges. The stale item honors the same deliberate-silence gates the
scheduler applies (self-improvement disabled or an unattended hold
means expected silence, not a stall). See
[core/improve/outside-pr-scan-backlog.ts](../src/core/improve/outside-pr-scan-backlog.ts).
The sync's own per-pass verdicts — distinct from the receipts it
writes into the outcome journal — are journaled too: every completed
pass appends one bounded row to
`metrics/improve-outside-pr-syncs.jsonl` (healthy passes included, so
the journal doubles as the sync's heartbeat), recording the
journal-gate state, the outcomes read's `sourceState`, the append
tallies and the dedup-tail truncation flag, plus `pass-error` rows for
passes that threw. `phm improve discover` folds recurring adverse
signals — an unreadable, non-file or oversized outcome journal that
skips every pass before its gh read, an absent `gh`, a failed append,
a truncated dedup tail — into fleet-repo items at the usual recurring
bars, and a stall item when the newest row ages past the staleness
bound (gated on no unattended hold only: the improve job runs and
journals the sync even with self-improvement off). Per-repo read
health and degraded source coverage stay with the scan-receipt feed —
this feed owns the pass-level axis the receipts cannot see, since a
pass that skips before its gh read writes no receipt at all. See
[core/improve/outside-pr-sync-pass-journal.ts](../src/core/improve/outside-pr-sync-pass-journal.ts)
and
[core/improve/outside-pr-sync-pass-backlog.ts](../src/core/improve/outside-pr-sync-pass-backlog.ts).

`phm fleet pr-hygiene [--repo <owner/name>] [--stale-days <n>] [--limit <n>] [--json]`
audits one repo's open PRs and emits the `fleet.pr-hygiene.v1` triage report
for the merge cockpit: each PR is flagged superseded (the same merged-job
prompt evidence the fleet superseded report uses), conflicted, stale (idle at
least `--stale-days`, default 7), file-overlapping, behind or draft, then
triaged close-candidate,
refix, review or ok. A failed open-PR read still emits the versioned shape
with `reads.open: 'failed'` (exit 1); a failed merged or prompts read degrades
only the superseded leg. Read-only — `gh pr list` calls only. See
[pr-hygiene](fleet/pr-hygiene.md) for the report shape.

### Production stack-trace hot patches

Set `PHM_HOT_PATCH_LOG` in the Phantom server's environment to the path of a
local, regular log file to opt in. With cloud self-improvement enabled, its
normal discovery pass reads the last 256 KiB and queues up to ten distinct Node.js
error stacks for the configured repository. It extracts only exception class
names and relative `src/` or `lib/` stack locations; log messages, absolute paths,
and function names are not sent to the agent. Configure the log producer to emit
repository-relative frames. The fix agent is asked to reproduce the failure with
a regression test and deliver a small draft PR, or report no-change when the
signal is insufficient. Existing cloud budgets, backlog deduplication, and PR
review gates apply. Unset the variable to disable intake; already queued items
remain in the backlog.

## Fleet dashboard metrics feed

`phm fleet status --json` includes an additive `metrics` object with schema
`fleet-metrics.v1`. Existing status fields are unchanged. `formatFleetMetrics`
in `src/core/fleet/metrics-feed.ts` renders the same rollups, retirement
candidates, impact scoreboard, production and exploration shares, and per-pool
budget projections for text surfaces.

The local RQ-METRICS-ROUTER-FEED and RQ-BUDGET-LEDGER seam lives in
`src/core/fleet/metrics-feed.ts`. Its reader currently returns unavailable until
those upstream modules are integrated. Consumers must check `sourceState`:
unknown rollups and shares are `null`, and unavailable rankings and pools are
empty arrays. A healthy empty work window has zero counts and null shares.
`observedAt` and `windowHours` describe the measurement, not the CLI read time.

Each input work row represents one unique PR. Shares count all work in the
window; impact rankings count merged work only. Scores are supplied by the
upstream feed, never inferred from diff size. Retirement candidates have zero
realized impact and are advisory only, ranked by work count. Rankings contain
at most ten entries with deterministic ties. No routing or retirement is applied.

Each pool carries its own unit and reset time. Remaining capacity is clamped at
zero; burn per hour is used capacity divided by observed hours. Exhaustion
projects that average forward from the observation time and is compared with
reset. Zero burn has no exhaustion date; missing observation duration gives
unknown burn. Expired reset windows and invalid or duplicate evidence degrade
the metrics slice. Projections are observations and grant no spending authority.

## Gap jobs: drop format and proof

`phm jobs gaps --propose` writes one file per gap into the drop queue the host ingest sweeps. The writer (`src/core/fleet/drop-job-writer.ts`) and the ingest patterns are tested against each other in `test/drop-job-ingest-contract.test.ts` and `test/gap-landing.test.ts`.

| Part | Expected |
| --- | --- |
| Drop dir | `<runs dir>/leader/drop/claude/` (the only dir swept for RQ-PHX jobs) |
| File name | `RQ-PHX-<id>.md`, id is 3 to 40 of A-Z and 0-9 (gap ids are `GAP` plus 10 hex digits, upper case) |
| Line 1 | `#job repo=<repo> lane=<lane> tier=<tier>`, repo one of the known repos, gap jobs use `lane=claude` (`codex-personal` when the gap names a gh command) and `tier=work` |
| Size and body | At most 8000 bytes; a body naming `.github/`, `/.codex`, `auth.json` or `CODEOWNERS` is refused |
| After ingest | File moves to `queue/prompts/`; a row lands in `leader/drop/ingested.tsv`; a launch leaves `<runs dir>/RQ-PHX-<id>.prompt` |
| Proposer record | `<runs dir>/metrics/gap-proposed.jsonl`, one line per queued gap; a gap proposed in the last 24 h is not proposed again |

`phm doctor supply` prints `Self-supply today: 3 proposed, 2 ingested, 1 launched` (last 24 h; JSON field `selfSupplyToday`). Proposed comes from the record, ingested from gap rows in `ingested.tsv`, launched from the `.prompt` files of those rows. A file that is missing or unreadable reads `unknown` for that count.

## Daily checks
- `phm metrics loop` (where the loop waits)
- `phm map replay --since 6h` (what happened while you were away)
- `phm asks sync` (the few things only Mason can answer)
- `phm pools --text` (one line per pool: used, hours to reset, the burn it needs, and whether it will leave usage unused); `phm pools --watch` keeps it on screen with an ALERT line for each pool that would leave over 10% unused

Reading `phm pools`: a `wasteRisk` of `high` means that pool will leave included usage unused, so queue more work for it. `unknown` means there is no current reading. It is never zero and never spare capacity.

After a pool resets, its row shows as refilled but waiting for its first reading: `wasteRisk` is `unknown` with the reason `no reading for the new window`. This is expected. Nobody needs to read it by hand; the next automatic reading fills it in, so do not add a manual `phm budget add` reading.
