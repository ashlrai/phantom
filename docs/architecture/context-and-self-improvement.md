# Synthesized context, the constitution, and the self-improvement loop

Status: **Phase 1 shipped**: [CONSTITUTION.md](../../CONSTITUTION.md), the
evidence-scored context compiler (`src/core/teams/context.ts`), and the
draft-PR-only proposal loop (`phm improve propose`, `src/core/improve/loop.ts`).
Companion to [teams.md](teams.md).

## 1. Connectors are evidence, not truth

GitHub, chats, docs, mail, calendars, logs and metrics are **evidence
indicators**. Phantom builds its own living context from them. Each context
entry is a claim with:

| field | meaning |
|---|---|
| `source` | provenance link back to the evidence (URL, `path@sha`, thread id) |
| `observedAt` | when the evidence was observed; drives decay |
| `importance` | 0..1 (0.5 neutral) |
| `supersedes[]` | ids of stale facts this replaces; superseded entries never surface |
| `scope` | personal / company / client:<x>, plus project and person |

Score = relevance (TF-IDF vs. the task) × recency (half-life 14 days, floor
25%) × importance. Connectors are BYO: anything that can produce a pointer and
a short summary (MCP server, CLI, API, local files, infra) is an evidence feed.
Nothing is copied wholesale; secrets are refused.

## 2. Constitution (successor to CLAUDE.md)

`CONSTITUTION.md` is versioned (`version:` front matter) and changes only via
a reviewed PR. It holds the mission (make Phantom the most useful engineering
tool; it improves itself), principles, the always-ask list (push/merge to
main, deploy, rotate credentials, external sends, spend, deletes outside the
workspace) and the self-improvement rules. Phase 2 generates AGENTS.md,
CLAUDE.md and Skills from it so per-tool files never drift.

## 3. Task-scoped context compilation

Context is compiled per task, not read from a static file:
`compileTaskContext(team, task, constitution)` returns a stable prefix (the
constitution version + always-ask list, which caches well) followed by the
evidence pack for this task's title/detail, fitted to the token budget with
provenance and dates on every line.

## 4. Self-improvement loop

```
evidence (team log, steward, tagged feedback) → proposals (why, evidence, eval, metric)
  → ranked by realized leverage of their kind → draft PR from an isolated worktree
  → register hypothesis + deterministic metric → measure at exact merge base and head
  → promotion gate (green checks + measured improvement) → merge
  → outcomes feed the next ranking and the proposer-vs-baseline comparison
```

Signals: repeated declined handoffs, steward over-quota roots, and context
tagged `feedback` / `bug` / `feature-request`. `phm improve propose` prints
proposals, ordered by the realized leverage of their kind (proven kinds first,
unmeasured kinds next, kinds with a zero or negative record last).
`--open-pr --repo <dir>` opens each as a **draft** PR
(`workplans/proposals/<id>.md`) on an `improve/*` branch and never pushes to
the default branch. `--auto-merge` is refused on proposals. GitHub evidence
links require a fresh public-repository visibility check; private or unknown
links and local measurements remain withheld. Every opened PR is journaled to
`$ASHLR_HOME/improve/proposal-prs.jsonl` (proposal id, PR url, parsed
repo/number, bounded title/kind — the outcome ledger cannot carry these
proposals because their metric is prose, not a runnable MetricSpec).
`phm improve propose` annotates each proposal with its recorded PR url, and
`--open-pr` asks GitHub for the recorded PR's live state: a proposal whose
recorded PR is still open or already merged is skipped (`skipped` in `--json`)
instead of crashing on the existing `improve/*` branch; a closed-unmerged or
unverifiable PR is treated as openable, exactly the pre-journal behavior.
Opened PRs' lifecycle outcomes are journaled too: the cloud scheduler's
hourly improve tick runs `syncProposalPrStates`
(`src/core/improve/proposal-pr-sync.ts`), which asks GitHub for each recorded
PR's state — bounded reads per pass, `merged` urls never re-queried since a
merged PR cannot reopen — and appends changed verdicts to
`$ASHLR_HOME/improve/proposal-pr-states.jsonl` (one row per observed change,
deduped; `unknown` reads journal nothing). `phm improve outcomes` folds the
two journals into a `proposalPrs` block — per-PR rows plus per-state and
per-kind tallies, per recorded PR url so a proposal reopened as a new draft
keeps each verdict — and every completed pass journals one row to
`metrics/improve-scheduled-syncs.jsonl` so the shared scheduled-sync feed
folds recurring adverse signals and stalls into discovery. Because GitHub's
PR state never changes after a revert, a journaled `merged` is resolved
through the shared standing revert set (`standingRevertedPrKeys` — the same
union the outcome ledger, fleet outcome fold, outside-PR verdicts and eval
report join) and reported as `reverted` when the merge did not hold: it is
post-merge harm, counted as its own tally and never folded into held
acceptance or review rejection.

### Measured outcomes (`src/core/improve/outcomes.ts`, `measure.ts`, `promote.ts`)

A proposal earns credit only from a metric it declares up front:

```json
{ "id": "0123456789", "title": "...", "kind": "team-feedback", "predictedDelta": 0.05,
  "source": { "kind": "model", "engine": "claude", "model": "<exact model id>" },
  "metric": { "name": "eval-pass-rate", "direction": "increase",
              "runner": { "kind": "npm", "script": "eval:memory" } },
  "pr": { "repository": "ashlrai/phantom", "number": 123 } }
```

* `phm improve register <file>` appends it to the digest-chained ledger
  `$ASHLR_HOME/improve/outcomes.jsonl` (public fields only).
* `phm improve measure <id> --repo <dir>` runs the metric in private detached
  worktrees at the PR's exact merge base and head (twice each by default). The
  command's last stdout line must be `{"metric": "<name>", "value": <number>}`.
  It runs with a minimal environment (no tokens or API keys) and a private
  empty HOME, with git hooks and fsmonitor disabled. Under a standing grant
  the metric command also runs inside the verification sandbox (writes only
  to its worktree, no network egress, HOME jailed), because the head is
  agent-written code nobody reviewed; when that sandbox cannot be built the
  measurement is unknown and the command does not run. `npm ci
  --ignore-scripts` still runs outside it, since it needs the registry and
  runs no package code. A failed run, a missing script, or two runs of one
  commit that disagree make the outcome **unknown**, never zero.
* Measurement does not only wait for that verb either:
  `syncImproveMeasurements` (`src/core/improve/measure-sync.ts`) runs on its
  own cloud-scheduler job (`CLOUD_MEASURE_EVERY_MS`, hourly, held by
  Stop/Pause like the launch) and appends the same `measured` events for the
  stalest measurable registered proposals — at most two proposals and eight
  PR lookups per pass, the fleet mirror as the only checkout, `measureAt`
  under the same standing confinement, a phase re-measured only when its
  commit moved or it still scores unknown past a 24-hour retry window.
  The same PR-facts read also fills a missing merge observation: a
  candidate whose PR GitHub reports MERGED with a usable `mergeCommit`
  oid gets its `observed: merged` event appended on that lookup, so a
  registered proposal whose PR merged outside the task stores and
  journals the checkout-free observation pass covers (a standalone
  register, an outside agent's PR) no longer waits for the manual
  `phm improve observe` pass — existing evidence is never revised.
  Promotion stays manual: the pass records evidence, never gate decisions.
* The built-in cloud improvement backlog
  (`src/core/cloud/improvement-backlog.ts`) is the first in-repo source of
  declared metrics: `server-slot-plurals` measures `slot-plural-literals`
  through `scripts/metric-slot-plural-count.mjs`, a dependency-free node
  runner that prints the `{"metric","value"}` contract as its last line.
  A built-in item earns outcome credit only by declaring `metric` the same
  way; its runner path must exist at both the merge base and the head, so a
  metric script introduced by the same PR cannot measure its own base.
* `phm improve outcomes` lists outcomes and compares proposers. Proposals
  chosen by the deterministic rules are the baseline; each exact engine/model
  pair is a fixed-model group. A rate or comparison needs at least three
  measured outcomes on each side, otherwise it is reported as unknown.
  The same report joins each scored proposal back to the backlog task that
  delivered it (`src/core/improve/proposal-cost.ts`, the same
  `backlogProposalId(task.id)` hash registration uses) and prints per-kind
  delivery-cost coverage: Devin sessions contribute their last-read measured
  `acusConsumed` (the `maxAcu` cap is a budget bound, never spend, and is
  never substituted), cloud tasks contribute the flat `estimatedCostUsd`
  launch estimate — labeled an estimate, never measured spend, and never
  summed with ACUs. Per kind it reports recorded totals plus cost per unit
  of *measured* net improvement (spend on unmeasured or unchanged
  deliveries counts in the numerator), which stays unknown unless the
  cost-known subset nets positive. Proposals with no task record — manual
  `register` entries and `improve propose` PRs — stay unpriced, and an
  unreadable task store degrades to "no cost evidence", never a throw.
  This is evidence only: ranking and admission still key on measured
  outcome leverage, not cost.
  The same report ends with the pick-order evidence the backlog ordering
  ranks on (`pickOrder` in `--json`): per area kind, the measured
  `kindLeverage` value (null = unmeasured, never zero) and the
  merge/revert cell `backlogAreaOutcomes` resolves from task outcomes,
  fleet merge state, the revert journal and the standing revert set
  (`revertedPrKeys`: outcome ledger, cloud-task revert flags, the scan
  journal, post-merge observations and the authority ledger's verified
  revert landings — consulted only for a merged carrier the journal and
  task fields left unresolved, with a recorded re-land still winning) —
  the two signals
  `cloud/backlog.ts`'s `ordered()` combines into its proven /
  unmeasured / last tiers, now computed by the shared `areaPickTier` so
  the report and the picker can never disagree. A kind with no evidence
  on either side has no row. Each row also carries its kind's
  delivery-cost cell (`joinKindCosts` in `proposal-cost.ts`): the same
  per-kind `ProposalKindCost` the cost section prints, or null when the
  kind has no scored outcome — so the decision table shows leverage,
  merge/revert and cost evidence together instead of making the reader
  correlate two lists. Cost stays evidence, never a ranking input.
* `phm improve promote <id> --repo <dir> [--queue-merge]` evaluates the promotion
  gate: the PR is on an improvement-owned branch (`improve/*`, `ashlr-cloud/*`),
  targets the default branch, is not from a fork, has every reported check
  green on its exact head (at least one actually passed, not only skipped), and
  its metric improved between the current merge base and that head. It also
  refuses when Stop or Pause is on; when the diff touches an owner-lane path
  (`src/core/authority/protected-paths.ts`: CI, manifests, test config, Tier-1
  code), the promotion gate itself, the autopilot, Stop/Pause or the governance
  documents; when it changes its own metric script; or when it weakens tests
  (G1b: deleted test files, removed `it`/`expect` calls, added `.skip`/`.only`).
  The ledger's numbers are claims, so the gate re-measures base and head itself
  and refuses unless its own run reproduces the recorded values and improves.
  The default branch comes from GitHub, the checkout's `origin` must be the PR's
  repository, and the PR is re-read after measuring. With `--queue-merge` and an admitted gate it queues GitHub auto-merge
  (`--squash --auto --match-head-commit <head>`) and then re-reads the PR,
  disabling auto-merge again if its head or base changed, so branch protection and
  required checks still decide the merge; it never uses `--admin`. Anything
  else is refused with reasons, and every decision is recorded in the ledger.
  Without `--queue-merge` it only reports the decision. CONSTITUTION.md v3's
  self-improvement section admits exactly this gate and nothing wider.

### Lessons from matched outcomes (`src/core/improve/lesson-trial.ts`)

Approved lessons (learn/retro knowledge notes) are only worth injecting if
runs that receive them land more often than runs that do not. That is measured
with a randomized holdout, not with hit counts:

* When a cloud launch has applicable notes, a hash of the task id picks its
  arm. A fixed share (`ASHLR_LESSON_HOLDOUT`, default 0.2, 0 turns it off, at
  most 0.5) runs without the lessons block. Both arms record which notes
  applied (`CloudTaskV1.lessons`).
* When the task's PR merges or closes, the cloud tracker records the exact
  head and merge commit, the CI rollup on that head and the review verdict
  (`CloudTaskV1.outcome`). A failed read leaves it absent, which is unknown,
  never green. A task superseded by a fleet App PR records the fleet PR's
  verdict the same way — that PR is the one that landed.
* `phm improve observe --repo <dir>` also checks merged cloud tasks for a
  later default-branch revert and records it (`outcome.revertedBy`); for a
  superseded task the revert is matched against the fleet PR number.
* Post-merge observation does not only wait for that verb:
  `syncCloudOutcomeObservations` (the cloud scheduler's improve tick and
  `phm improve sync-backlog`) appends `observed` events to the outcome
  ledger from checkout-free evidence — a merged task's recorded
  `outcome.mergeSha`/`revertedBy`, the fleet merge-state landing record for
  a superseded task's intake proposal (the merge machinery's own merge SHA,
  covering landings whose tracker read failed or predates it), the
  newest record per PR in `improve/revert-outcomes.jsonl` (the
  git-verified revert journal `phm fleet reverts --record` writes and the
  cloud scheduler's hourly `syncRevertOutcomes` pass appends, whose
  `relandedBy` is positive re-land evidence), and the merge-bisect
  pipeline's `metrics/red-master.jsonl` breakage journal, whose recorded
  culprit commits become `broke-master` observations — permanent incident
  evidence that `scoreOutcomes` reads beside the merge state as a
  regression reason (`broke-master-after-merge`), never as merge state
  itself. Both delivery lanes feed the pass — Devin
  tasks carry no `outcome` block, so their merge evidence is the fleet
  merge-state record and the revert journal. Evidence keys on the carrier PR: a proposal
  whose ledger `pr` event still names the closed cloud PR is re-pointed at
  the fleet PR that superseded it. A standing revert clears only on re-land
  evidence; an unreadable revert or red-master journal contributes nothing
  rather than a stale prefix.
* Cloud retros cite that evidence: a PR closed with failing checks becomes a
  lesson candidate naming the checks and `owner/repo#n @sha`; a review that
  asked for changes or a revert is cited as the cause. Candidates still need
  approval before any run sees them, and a reason a person wrote outranks the
  machine signals.
* `phm improve lessons [--json]` compares the landed rate (merged and not
  reverted) with and without lessons, overall and per note, with a 95%
  interval. Below three finished runs in either arm the effect is unknown.
  The same read is joined into the Lessons view state (`buildLessonsState`)
  at read time — per note on each approved note and as an all-notes summary
  on the Approved knowledge card — so the causal verdict sits next to the
  decision it informs; a degraded task store or ledger withholds it rather
  than reporting a verdict.

### Nightly ONE-TEAM proposals

The Verse retro timer also checks for a nightly run after 02:00 UTC, once per
UTC day, when `foundry.selfImprove` is explicitly `true`. It shares the existing
startup delay, shutdown handling and `ASHLR_RETRO_SWEEP_TIMER=0` kill switch.
An hourly sweep being recent or busy does not suppress the nightly check. A
missed night catches up on the next eligible tick while Verse is running.

The local producer supplies two newline-terminated JSONL files under
`~/.ashlr/learn/retro-input/`. Both must exist; an empty review file is valid.
This is a versioned adapter contract because the router queue format is not
part of this repository. Phantom's own nightly feed (`learn/retro/feed.ts`)
produces both halves once per due night, inside the state lock, merging by
latest `updatedAt` per (repo,id) — externally supplied rows are kept, never
clobbered, conflicting same-version rows abort the feed, and a file whose
merged rows are unchanged is left byte-for-byte intact.

The jobs half folds the tail of the fleet jobs ledger
(`<runs>/metrics/jobs.jsonl`, bounded to the input byte cap) plus the
synthesized `job_terminated` rows the runs directory's termination
journals carry — the watchdog's REAP kills on `dispatch-events.log`,
stray-stop kills on `queue/job-stops.jsonl` and ghost closes on
`queue/stuck-jobs.jsonl`, deaths that never reach a terminal jobs.jsonl
row — plus terminal
cloud and Devin task records and the outside-PR outcome journal
(`<runs>/metrics/outside-pr-outcomes.jsonl`) into `retro-input/jobs.jsonl`.
A synthesized kill resolves `failed` only for a job the retained tail
never resolved to a terminal verdict: recorded jobs.jsonl outcomes stay
authoritative, the same never-override rule the sibling outcome folds
apply.
Only explicit
terminal outcomes become jobs (MERGED counts as `succeeded`;
FAILED/CLOSED-unmerged/reverted evidence as `failed`; CANCELLED as
`cancelled`), a job is emitted only with a proven `owner/repo` and routing arm
(fleet lane/pool/arm, else `model:<model>`; task lanes use `cloud:<seat>` and
`devin:<mode>`; outside PRs use `agent:<product>` from the journal's recorded
attribution, else `model:<model>`), and rows that cannot prove attribution are skipped — unknown
stays unknown. A merged-then-reverted task counts as `failed`, matching the
fleet revert rule. Fleet merges join the same standing revert set every
other outcome consumer reads (`improve/reverted.ts revertedPrKeys` —
outcome-ledger, cloud-task, `improve/revert-outcomes.jsonl`,
post-merge-observation and authority-ledger detections):
a merge verdict whose own unambiguous PR claim stands in that set counts
`failed`, restamped at feed time so the correction wins the
latest-observation merge over the stale `succeeded` row, while a contested
or unnamed claim resolves nothing. Tasks superseded by a fleet PR are
skipped because the carrying PR reports its own outcome. Batch-member `task_outcome` rows are
session bookkeeping, not lifecycle evidence: their `outcome` word
(done/skipped/failed/deferred/unreported) reports what the bundle session
did with the line — `failed` and kin mean it went back to `ready.tsv` — so
the member's own publish/reconciler rows carry its real outcome.

Outside-PR rows resolve per `repo#number` across the journal's merged and
closed kinds on gh's evidence clock (`mergedAt`/`closedAt`, never the sync
receipt time): a close→reopen→merge lifecycle keeps the merge, a merged row
maps through the journal's own standing verdict (`reverted` → `failed`,
`kept` → `succeeded`, `unknown` → no job — an unknown merge also suppresses
an older closure rather than falling back to `failed`), and a
closed-unmerged row is `failed`, the same CLOSED-unmerged rule. A missing
journal means the outside-PR sync never recorded evidence; it contributes
no rows and does not count as a looked source. Emitted ids are
`outside-pr:<number>` per repo, so community outcomes land in the same
advisory priors and lessons as fleet work, honestly namespaced by the
recorded `agent:`/`model:` arm.

The review half produces `retro-input/review-blocks.jsonl` from recorded
GitHub review verdicts: the cloud tracker's `reviewDecision` /
`changesRequested` on each task at its terminal transition, and the
outside-PR journal's computed `reviewDecision` per community PR (never
review prose). Each recorded
changes-requested verdict becomes one row whose `body` is a bounded factual
summary of those fields, so it classifies as the `review` cause; the row's
`jobId` is the task ID — `outside-pr:<number>` for community rows — so it
joins the contribution's own job row, and a suppressed job emits no review.
When no local
source recorded a review block the feed writes an empty file — the file's
existence means the producer looked. An unreadable task store counts as
unknown: it suppresses task-derived rows for that attempt, while a read
outside-PR journal still proves its own evidence set — the file is written
when at least one source looked. A missing review input still keeps the run
`unavailable` until a feed attempt succeeds.

* `jobs.jsonl`: `v: 1`, `id`, `repo` (`owner/repo`), `arm` (a producer-assigned,
  provider-agnostic routing arm), `status`, `updatedAt` (canonical ISO UTC),
  and optional `playbook` (string or null). Status is one of `succeeded`,
  `failed`, `running`, `blocked`, or `cancelled`.
* `review-blocks.jsonl`: `v: 1`, `id`, `jobId`, `repo`,
  `kind: "review-block"`, `updatedAt`, and `body` (at most 16,384 characters).
  Review IDs are stable across edits. Job IDs identify attempts; use a new ID
  for a retry and a newer timestamp to correct an observation.

The latest observation for each repository and ID wins. Conflicting normalized records
at the same timestamp, invalid versions, future timestamps, torn JSONL,
unsafe paths, and unreadable inputs fail the run without advancing completion.
Each input is bounded to 8 MiB and 10,000 rows. Retained jobs and reviews are
each capped at 10,000; the output is capped at 8 MiB. Exceeding a bound requires
operator attention and never silently drops deduplication evidence.

The atomic private file `~/.ashlr/learn/retro-proposals.json` contains:

* Advisory routing priors grouped by repository and arm: `alpha = 1 + successes`,
  `beta = 1 + failures`. Only explicit terminal outcomes count. Review comments
  do not add failures, and these producer observations do not establish verified
  merge credit or automatically change router policy.
* Pending playbook lessons with local job or review evidence references. Raw
  comments are classified into finite categories and discarded. A review joins
  only its exact repository and job; unmatched reviews wait for later input.
* Proposed improvement jobs derived through `fleet/self-improve.ts`, each with
  a stable ID, evaluation and target metric. These are local suggestions only.
* Retained normalized observations and the completed UTC night, committed in
  the same write so retries and process restarts cannot duplicate credit.

No queue, approved knowledge, active playbook, provider, git remote, or live
routing policy is written. Source files are read-only. The nightly path calls
no model and requires no new credentials. Rotating source files is safe after
a successful run because normalized observations remain in the proposal file.
Corrupt output fails closed instead of resetting that history.

Every terminal run outcome is also journaled: `recordNightlyRetroRun` appends
one `learn.nightly-retro.v1` row — `{v, at, status}` plus the mined
jobs/reviews/proposals counts on `completed` — to
`~/.ashlr/learn/nightly-retro.jsonl`, fire-and-forget under the same private
directory inspection the state transaction uses. `completed`, `unavailable`
and `busy` are recorded; routine gate outcomes (`disabled`, `not-due`) are
schedule position, not run evidence, and write no row — while a run whose
clock cannot produce a timestamp still ends `unavailable` and is journaled
on the wall clock. Until this journal
the result reached only the sweep timer's `onNightly` observability callback,
which production never wires, so a due night that threw inside the state
transaction returned `unavailable` with the same empty counts a quiet night
carries and retried silently forever. `readNightlyRetroRuns` folds the
bounded tail back for the improvement backlog's recurring-adverse-outcome
feed (`improve/nightly-retro-backlog.ts`); the file compacts at 512 KiB
keeping the newest 2,048 rows.

`phm improve nightly [--json] [--limit <1-200>]` reads that file back
(read-only, `learn.nightly-report.v1`): the completed UTC night, exact retained
counts for jobs, reviews, priors, lessons and proposals, and up to `--limit`
items per section. A missing file reports `state: "missing"` (no completed
run yet); unsafe, corrupt or raced output reports `state: "unreadable"` with
unknown counts — never zero-filled. The report writes nothing and dispatches
nothing; proposals remain advisory until a human or a gated flow acts on them.

## 5. Roadmap

* Proposals implement code (agent run in the worktree) and register their own
  metric; cloud backlog items and goal-loop milestones register through the
  same ledger so all autonomous work shares one outcome record.
* Post-merge re-measurement and revert/regression observations
  (`src/core/fleet/post-merge-observations.ts`) subtract credit.
* ~~Leverage per unit of cost once usage receipts can be joined to
  proposals.~~ Joined: `phm improve outcomes` reports per-kind delivery-cost
  coverage and cost per measured net improvement (`proposal-cost.ts`).
  Remaining: enough measured-cost coverage to weight ranking or admission —
  today the figures are evidence for a human or a later gated change, not a
  policy input.

## 6. Decisions for the operator

1. Initial evidence feeds to wire first (GitHub is the obvious first).
2. Which change classes should earn auto-merge first, and on what record.
