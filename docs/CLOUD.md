# The cloud lane (3.11)

The cloud lane lets Phantom start **Claude Code cloud sessions**
(claude.ai/code) and follow what they deliver. You can start one from chat, from
Command or from the CLI. Phantom can also start them itself, to work through its
own improvement backlog. Sessions run on your Claude account. That includes its
cloud credits, so work continues after the subscription's weekly window is
spent.

The lane never merges anything on its own. Each task is instructed to open a
**draft pull request** on GitHub. Phantom tracks a matching PR if one arrives;
failed launches and missing deliveries remain distinct states. Under a
standing grant, a cloud PR on a granted repo is taken in by the standing merge
pass and lands only through its gates, from the fleet App's own PR (see
[Intake into the standing gates](#intake-into-the-standing-gates-313)).
Everything else is triaged in **Needs you**: each row shows what the merge
gates would say about its diff, and you land, close or update it there (see
[Triage in Needs you](#triage-in-needs-you)).

The contracts live in `src/core/cloud/types.ts`. The user guide in Phantom is
[the Cloud lane section of VERSE.md](VERSE.md#cloud-lane-311).

**A second lane: Devin (3.15).** Devin sessions follow the same pattern: a
task, a branch per task, one PR with a report block, the same Needs-you triage
and the same intake into the standing gates. Cloud Devin PRs need a live stage
that names Devin and judges from two different model families; eligible local
CLI work can follow a signed elite-direct grant. Otherwise the PR is shadow.
See [The Devin lane](#the-devin-lane-315)
below and [DEVIN.md](DEVIN.md).

---

## How a launch works

These mechanics were checked against Claude Code 2.1.280 on 2026-09-24. They
decide the shape of everything else.

- **Only the interactive CLI can create a session.** The command is
  `claude --cloud "<task>"`, and with `-p` it is refused. Phantom therefore runs
  the CLI under a pseudo-terminal: `script -q /dev/null <argv…>` on macOS and
  `script -qec "<quoted argv>" /dev/null` on Linux. On success the CLI prints
  three lines and exits 0:

  ```text
  Created cloud session: <title>
  View: https://claude.ai/code/session_<id>?from=cli&m=0
  Resume with: claude --teleport session_<id>
  ```

  Phantom strips ANSI and OSC sequences from the output and reads the session id,
  link and title from those lines. Anything else is classified as a failure
  (see [Failure codes](#failure-codes)).
- **It runs as the `claude-a` seat.** The launcher is the argv array in that
  seat's native profile (`~/.ashlr/native-profiles/claude-a/command.json`),
  which is signed in with a claude.ai account. Phantom never uses the `claude`
  on your `PATH`, which may be API-key authenticated: cloud sessions refuse API
  keys. The prompt is passed as a single argv element, never through a shell
  on macOS.
- **The session clones the working directory's GitHub `origin` at its current
  branch,** and that branch must already be pushed. So Phantom never launches
  from your own clones. It keeps a separate shallow checkout per repository
  under `~/.ashlr/cloud/checkouts/<owner>__<name>`, fetches the base branch
  into it, checks it out with its upstream set, and launches from there. It
  uses your normal git credentials. Launches in one checkout run one at a time,
  because two `--cloud` runs in the same folder conflict.
- **Phantom cannot read a session back.** Attaching to an existing session is not
  enabled for this account, so every task is told to deliver to GitHub
  instead (the [delivery contract](#the-delivery-contract)), and Phantom tracks
  it with `gh`.
- **A launch times out after 90 seconds.** If no session has appeared by then,
  the process group is killed and the task fails with `timeout`.

The whole flow, in order: validate the request, check the budget gates, save
the task as `queued`, wait for the repository's launch slot, prepare the
checkout, build the prompt, launch, then save `running` with the session link,
or `failed` with a plain reason.

<a id="what-verse-checks-before-launching"></a>

### What Phantom checks before launching

- The repository must look like `owner/name` (letters, digits, `.`, `_`,
  `-`).
- The task text is cut to 20,000 characters. The title is its first line, at
  most 80 characters, unless one is given.
- **Seat status is read from disk only.** The seat is ready when the `claude-a`
  profile's `command.json` exists and parses to an argv array. Otherwise
  Phantom says "The Claude seat isn't set up on this Mac." It does not run the
  CLI to check sign-in, because that would cost a process on every page load.
  A signed-out seat shows up at launch time as an `auth` failure.

---

## The delivery contract

Every prompt Phantom sends is your task text, any task guidance that applies
(a resolved playbook, approved lessons for the repo, and verified learned
skills the factory selected for the task — metadata-only workflow hints, empty
when no eligible card matches), followed by a fixed contract. The
stored task keeps only your text. The contract tells the session to:

1. create and work on the branch `ashlr-cloud/<taskId>`, starting from the
   base branch you chose, and never push to any other branch;
2. never merge anything;
3. run the repository's relevant tests, commit and push;
4. open a **draft** pull request against the base branch titled
   `[ashlr-cloud] <title>`;
5. end the PR body with a fenced `ashlr-cloud-report` JSON block:

   ````text
   ```ashlr-cloud-report
   {
     "status": "done",
     "summary": "One or two sentences on what changed.",
     "testsRun": ["npx vitest run test/example.test.ts"],
     "risks": ["Anything a reviewer should look at first."],
     "filesChanged": 3
   }
   ```
   ````

   `status` is one of `done`, `partial`, `blocked` or `no-change`.
   `filesChanged` is optional. When the repository's `.mcp.json` declares
   Phantom's companion servers, the prompt also names each one and when to
   call it, and the report may carry `"toolsUsed"`: the companion tools the
   session called. `ashlr cloud list` prints it as a `Companion tools:` line.
6. If nothing needs changing, still push an empty commit and open the PR with
   status `no-change`, so Phantom sees that the task finished.

Task ids look like `ct_20260924T2331_k3f9q2`: sortable, and safe to use in a
branch name.

Phantom reads the **last tagged** report block in the PR body and validates it.
A missing, malformed, oversized or unfinished final block leaves the task's
report empty, even if an older block was valid; the PR is still tracked.

The report is written by the cloud session. Command and Needs you label its
summary as unverified; `testsRun` records what the session claims to have run,
not an independent test receipt. The tracker only treats a PR as this task's
delivery when its repository, base branch and head branch match the task.

### Task states

| State | Meaning |
|---|---|
| `queued` | Accepted and waiting for its repository's launch slot. |
| `launching` | The CLI is running under the pseudo-terminal. |
| `running` | The session exists. No PR yet. |
| `pr-open` | A draft or ready PR exists on `ashlr-cloud/<id>`, or the cloud PR was superseded by a fleet App PR that is still open (`supersededBy`). |
| `merged` | The PR was merged by you, or the fleet App PR that superseded it was merged by the standing gates. |
| `closed` | The PR was closed without merging, or you dismissed the task in Phantom. Dismissing never touches GitHub. |
| `failed` | The launch failed. The failure code and a plain reason are recorded. |
| `expired` | No PR appeared within 6 hours. The session link still works. |

**Tracking.** For each task that is not finished, Phantom asks GitHub for a PR
whose head is the task's branch (`gh pr list --head ashlr-cloud/<id>`). A task
moves from `running` to `pr-open`, and from `pr-open` to `merged` or
`closed`. A `running` task with no PR after 6 hours becomes `expired`. If `gh`
fails, tasks stay as they were; tracking never throws into the page or the
scheduler.

---

## The budget, and why it is an estimate

Claude does not expose the credit balance. Neither `/usage` nor the CLI shows
it. So every spend figure in the lane is an **estimate**, and Phantom labels it
as one everywhere it appears:

> Estimated at $3 per session — Claude doesn't expose the credit balance.
> Check it on claude.ai and adjust here.

The real balance is at <https://claude.ai/settings/usage>, and Phantom links to
it next to every figure.

**How the estimate is built.** Estimated spend is your adjustment plus the
per-session estimate of every task that reached `running` or later. A failed
launch costs nothing. Estimated remaining is the total minus that. The
estimate for a task is fixed when it launches, so changing the per-session
figure later does not rewrite history. Use the adjustment to correct the
estimate after checking claude.ai, or to count credits spent before Phantom
started tracking.

| Setting | Default | What it does |
|---|---|---|
| Credits total | $250 | What you say the account has. |
| Spent adjustment | $0 | Added to the estimate. Use it to calibrate against claude.ai. |
| Estimate per session | $3 | The flat figure charged to each launched session. |
| Max concurrent | 4 | Sessions launching or running at once, from any origin. |
| Max sessions per day | 20 | Launches per local calendar day, from any origin. |
| Self-improvement | on | Whether Phantom may launch backlog items without a click. |
| Self-improvement repo | `ashlrai/ashlr-hub` | Where self-improvement tasks go. |
| Self-improvement per day | 4 | Self-improvement launches per local day. |
| Open self-improvement PRs | 3 | Self-improvement waits while this many of its PRs are open for review. |
| Self-improvement reserve | $40 | Self-improvement stops when estimated remaining credits fall below this. |

"Today" is your local calendar day, not UTC. Settings are saved in
`~/.ashlr/cloud/budget.json`. Every update is validated and clamped, and a
missing or corrupt file falls back to the defaults.

**Gates.** Before anything is saved or launched, the budget answers two
questions, each with a plain sentence when the answer is no:

- **Can launch?** Checked for every launch. It holds the concurrency limit, the
  daily session cap and the credit estimate.
- **Can self-improve?** Checked additionally for launches Phantom starts on its
  own. It adds the self-improvement switch, review backpressure ("3
  self-improvement PRs are waiting for review."), the self-improvement daily
  cap ("4 of 4 self-improvement launches used today.") and the reserve.
  Backpressure lifts as you land or close those PRs; the **Improve Phantom**
  button and manual launches are not held by it.

A refused launch is recorded nowhere and costs nothing. It comes back with the
`budget` failure code and the gate's sentence.

---

## Self-improvement

Phantom keeps a backlog of work on itself and can hand items to cloud sessions.

- **Built-in items** live in `src/core/cloud/improvement-backlog.ts`. Each is
  a complete brief for a session working in `ashlrai/phantom`, re-verified
  against master before it is added. The delivery contract is appended to
  each brief.
- **Your items and the Leader's** are added to `~/.ashlr/cloud/backlog.json`.
  The file is validated and holds at most 200 items. The Leader turns
  code-change actions from its memos into items with ids like
  `leader-<memoId>-<n>`. Its class-C actions still go to Needs you.
- **Discovered items** are added by `phm improve discover` and the
  scheduler's refresh: a red default branch, issues someone with triage
  rights labelled `phantom`, evidence-backed proposals, the fleet's own
  outcome learning — recurring breakage, revert, dirty, fixup,
  empty-failure, launch-death, publish-death, pool-cap, provider-wall,
  empty-cause, review-reject, ci-failure, low-merge and slow-merge
  patterns the
  jobs ledger and dispatch log already prove become items
  whose ids embed the stable `improve-<hash>` job id, so refreshes add only new
  patterns — the nightly local retro's proposals, the recurring
  verification, scope, safety, review and execution findings it mines from
  fleet, cloud and Devin job records (`~/.ashlr/learn/retro-proposals.json`,
  otherwise only visible through `phm improve nightly`) — and the fleet
  outcome metrics' advisory policy suggestions, the measured empty-lane
  prompt-template flags and within-tier model routing hints
  `phm fleet metrics suggest|weekly` computes from the same jobs ledger
  (otherwise only visible in that report) — and the local pre-merge
  gate ledger's recurring step failures, the per-step pass/fail tallies
  every gated worker run records to `metrics/local-gate.jsonl` and
  `phm fleet vitals` folds (otherwise only visible in that report) — and
  the same ledger's sustained wall-time regressions, the per-step and
  total `seconds` each report records but the failure fold discards
  (otherwise only the newest report's total is visible) — and
  the pass^k eval's regression alerts, the task, pass^k and dimension
  regressions the nightly golden-set eval journals to
  `~/.ashlr/eval/passk/alerts.jsonl` (otherwise only visible through
  `phm eval passk alerts`). An alert identity becomes an item while the
  newest persisted eval report still shows the regression or the journal
  shows it recurring across eval reports — and the fleet friction fold's
  firing categories, the dispatch→merge drags `phm friction` scores over
  a 7-day window across jobs.jsonl, the merge-events ledger, the dispatch
  event log, ready.tsv, guardian state, lane slots, overrides and its own
  note ledger
  (otherwise only visible in that report). A friction category becomes an
  item while its own open condition holds — the primary signal or a
  declared open-on signal counted something in the window — and no
  operator note suppresses it; a note marked `fixed` whose signal is back
  emits as regressed, while `in-progress` and `wontfix` notes stay out —
  and the resident daemon's own tick ledger, the per-phase ledgers and
  whole-tick reasons `daemon.json` retains for the last 100 ticks
  (otherwise only visible through `phm daemon status`, which prints just
  the last tick's phases and outcome). A tick phase becomes an item while
  its degraded, timed-out, abandoned, budget-starved or failing off-tick
  outcomes recur inside a 7-day window — one settled off-tick run failure
  observed on many ticks counts once — and a whole-tick reason becomes an
  item while `state-persistence-failed` or `activation-refused` recurs;
  policy reasons like `budget-exhausted` never do. A missing or unreadable
  state file emits nothing —
  and the resident daemon's own heartbeat journal, the metadata-only
  `DaemonActivityRowV1` rows `writeDaemonActivity` appends to
  `daemon-activity/<UTC-date>.jsonl` under the state home on every
  lock-heartbeat beat and phase transition (otherwise only visible
  through `phm fleet status`'s daemon card and the web journal model,
  both point-in-time freshness views — and the tick ledger only sees
  exits inside a recorded tick). Each daemon process run mints one
  `instanceId`, and the loop's cleanup writes a final `stopping` row on
  every handled exit, so an instance whose heartbeats stop on any other
  phase provably never ran it — SIGKILL, an OOM kill, a native crash,
  power loss or an ownership loss that suppressed the heartbeat. The
  cell — unclean exits — becomes an item only while its count reaches
  three across two distinct UTC days inside the 7-day window; clean
  `stopping` exits and the possibly-live instance that owns the
  journal's newest heartbeat never count, malformed lines drop like the
  writer's contract, a truncated partition tail is stated as a lower
  bound, and rows emit only for the fleet's own repository since the
  journal describes this install's daemon and carries no repository
  column —
  and the auto-merge canary store's recurring adverse shadow outcomes
  and unresolved store/epoch health, the signed `AutoMergeCanaryStateV1`
  revisions `appendShadowObservation` writes under
  `fleet/automerge-canary` in the state home while a manually activated
  shadow epoch classifies each staged auto-merge proposal (otherwise
  only visible through the point-in-time `phm fleet automerge-canary
  status` card — `AUTOMERGE_CANARY_ENFORCE_SUPPORTED` stays false, so
  the canary never grants merge authority). Each observation appends
  one revision whose `lastShadowEvidence` records eligible, rejected,
  binding-mismatch or inspection-error; an outcome cell becomes an
  item only at three adverse observations inside the 7-day window —
  'eligible' rows are context, never evidence — and one health item
  emits while the read is degraded, critical or halt-requested, a
  missing store stays a clean empty source, terminal summaries'
  per-observation counters are stated as not retained, and rows emit
  only for the fleet's own repository since the canary describes this
  install's merge path —
  and the post-merge credit release funnel's recurring machinery
  failures, the per-reason skip tallies and source-completeness verdicts
  `sweepPostMergeCreditReleases` records on each producer-maintenance
  pass's `producerMaintenance.postMergeCredit*` fields in `daemon.json`
  (otherwise only visible through `phm daemon status`'s last-tick
  summary — and released credit is what learned-skill card attestation
  requires, so a stuck funnel starves the skills lane). A skip reason, an
  incomplete-source streak or an unattributed-skip streak becomes an item
  while it recurs across in-window sweep passes; the funnel's designed
  holds — the observation window, missing merge or stability witnesses,
  recorded adverse outcomes and the operational-release ops gate — never
  do. A missing or unreadable state file emits nothing —
  and the daemon producer-maintenance passes' recurring machinery
  failures, the per-pass health counters
  `queueProposalRepairWorkForPendingProposals` and the dispatch
  selection record on each tick's `producerMaintenance.*` fields in
  `daemon.json` — the proposals-inbox and dispatch-event-source abort
  verdicts, the repair-handoff journal's read health and compaction,
  unexplained repair-queue failures, lifecycle and prune errors,
  ambiguous attempt-reservation blocks, missing reslice parents and
  the rejection-learning sweep's source completeness (otherwise only
  visible through `phm daemon status`'s last-tick summary, and the
  repair queue is what turns failed dispatches back into proposals,
  so a pass that keeps aborting starves the self-improvement loop's
  own repair lane). A cell becomes an item while its recorded evidence
  recurs across in-window ticks — the two abort paths each get their
  own cell and never double-count, designed holds (cadence skips, the
  proposalRepair config gate, 'missing' sources, lifecycle
  dispositions, admission guards) and every postMergeCredit* field
  never do. A missing or unreadable state file emits nothing —
  and the cross-model review journal's recurring findings, the reject
  reason codes and review failures `fleet/cross-review.jsonl` records for
  each repository's pull requests (otherwise only visible through
  `phm router outcomes`/`phm fleet router-weights` tallies and the audit
  log). A finding becomes an item when at least three receipts span at
  least two pull requests within the 30-day window ending at evaluation
  time, inclusive, with exact journal replays counted once. These findings
  cover recurring rejection reasons and repeated reviewer failures
  before a verdict. Discovery also reads the
  empty-job tag ledger's recurring
  actionable tags, the `job.empty-tag.v1` rows the daemon's empty-tag-sync
  and `phm jobs empty --record` write to `metrics/empty-tags.jsonl`
  (otherwise only visible through the `phm empties`-family reports and the
  router's outcome fold). A finish becomes an item while its recorded tag
  is `blocked` or `unknown` at least three times inside the same 72-hour
  window the sync uses, or while finishes with no tag row at all are the
  window's majority — the signature of a dead or starved empty-tag-sync;
  gate-skipped finishes never count, and the explained `already_done`,
  `no_change_needed` and `pool_cap` tags never become work. A missing jobs
  ledger or an unjoinable tags ledger emits nothing —
  and the signed post-merge observation ledger's recurring adverse
  outcomes, the reverted, regressed and followed-up rows the
  outcome-watcher and post-merge-stability passes record to
  `fleet/post-merge-observations.jsonl` (otherwise only visible through
  `phm fleet eval-report` and the standing merge pass's internal pacing
  read). The same fold `phm fleet eval-report` prints joins them through
  `metrics/jobs.jsonl` into per-lane, per-tier and per-repo durability
  tallies over a 30-day window; a group becomes an item while its
  recorded adverse outcomes reach the recurring bar — lane and tier
  cells emit only for the fleet's own repository since they describe
  this repo's executor machinery, and a repo cell emits only when the
  fold's recorded repository name matches the discovery target. A
  degraded observation read or a missing jobs ledger emits nothing, and
  prompts quote only the measured merged/adverse counts and the
  deterministic/heuristic confidence split — never a durability rate the
  gh-less fold cannot support —
  and the resident ci-rerun journal's recurring fail verdicts, failed
  rerun calls, fired reruns that expire without a verdict and attempts
  orphaned from their call receipts, the
  probable-flake classifications whose reruns keep
  concluding failure, the `gh run rerun --failed` calls that keep
  erroring, the fired reruns that age past the 24-hour verdict
  polling expiry without a verdict row ever landing and the attempts
  whose pass died or was aborted before journaling the ok/failed call
  receipt — each orphaned runId then skipped as a duplicate forever
  with its verdict never polled — journaled to
  `ci-reruns/journal.jsonl` under the Phantom state
  directory by the daemon's ci-rerun pass (otherwise only visible through
  `phm ci reruns` and `phm daemon status`'s last-pass status). A test
  becomes an item while its recorded fail verdicts reach the recurring
  bar across at least two distinct heads inside the journal's own
  7-day window — the probable-flake classification is not holding, so
  the grouping or the test itself needs work — a repository becomes
  an item while its failed rerun calls reach the recurring bar and
  outnumber the window's successful calls, the signature of a rerun loop
  that cannot fire, a repository becomes an item while its
  expired-unresolved fired reruns reach the recurring bar and outnumber
  the same-age resolved calls, the signature of a verdict half of the
  loop that has gone dark, and a repository becomes an item while its
  receipt-less attempts past the grace window reach the recurring bar
  inside the window, the signature of passes that keep dying mid-call.
  Verdict rows without a recorded test id never emit,
  and a missing or unreadable journal emits nothing —
  and the lost-launch report's corroborated losses, the launches whose
  `<ID>.launch` first line records the launcher dying or whose launch
  event has no finish/publish row and no open run marker once the grace
  passed, folded from `metrics/jobs.jsonl` by `phm jobs lost`
  (otherwise only visible through that report and supply-doctor's 24 h
  count; outcome learning censors the silent vanishes as unresolved
  attempts that never count). A (lane, class) cell becomes an item while
  its corroborated losses reach the recurring bar inside the 72-hour
  window — jobs the dispatcher still counts as running are excluded, so
  a long job never queues work — and an unreadable ledger or run-marker
  directory emits nothing —
  and the jobs ledger's claude_recovery rows, the dispatcher's own
  auto-recovery record — the `claude_recovery` rows
  claudeRecoveryBacklogItems folds from `metrics/jobs.jsonl`, appended
  by the claim loop when `claude_recoveries()` in
  contrib/mac/launch_precheck.py sees two fresh exit-1 empty claude
  finishes on distinct attempts inside a day and dispatchd spawns a
  `<job>-CR1` child carrying the same prompt (until now the one
  jobs.jsonl lifecycle event with no reader at all: every other event
  folds somewhere, but the fleet's record that the claude lane kept
  producing empty exit-1 finishes never became work). A
  recorded-reason cell becomes an item while its distinct parent_job
  count reaches the recurring bar inside the 72-hour window — each
  counted job already burned two exit-1 empty finishes, so three
  recoveries stand for six wasted attempts — truncated tails are
  stated as lower bounds, the row's `line`/`source` local path fields
  never reach a prompt, and items emit only for the fleet's own
  repository since the recovery machinery is this install's
  dispatcher —
  and the swapout-rate ledger's recurring memory evidence, the per-sample
  `free_pct`/`swap_gb`/`swapouts_per_min` rows the daemon's swapout-sync
  job folds from the bridge's memstat.json into
  `metrics/swapout-rate.jsonl` under the fleet runs directory
  (otherwise only visible through `phm fleet vitals`' swapout_rate
  section and the console's memory-guard card — reports someone had to
  open, even though the ledger exists to tune the lane-autopilot
  MEMORY_GUARD constants the code itself marks unmeasured). A sample
  becomes recorded-pressure evidence when any recorded field meets a
  severe line — free below the guard's low line, any swapout activity,
  or swap past the backstop — and a complete three-field reading becomes
  withheld-raise evidence when `memoryAllowsRaise` refuses it. An axis
  becomes an item while its condition holds on at least half of the
  judged samples in at least six distinct hour buckets spanning two UTC
  days inside the 7-day window; partial rows never count as blocked or
  clear, a missing or unreadable ledger emits nothing, and unknown
  fields stay unknown rather than reading as zero —
  and the fleet-controller ledger's recurring control evidence, the
  per-tick `fleet-controller.ledger.v1` rows the dispatcher's fleet
  controller appends to `metrics/fleet-controller.jsonl` under the fleet
  runs directory (and its single `.1` rotation; otherwise only visible
  through `phm fleet admission --details`, `phm amplify` and
  `phm fleet status` — reports someone had to run and read). A
  fail-closed signature, degraded reading, shed driver, ambiguous lane,
  shed umbrella, unapplied would-shed plan, blind merge objective or
  mostly-unmeasured quality receipt becomes an item while its recorded
  condition holds on at least half of a tick-hour's rows in enough
  distinct hour buckets across two UTC days inside the 7-day window —
  umbrella cells at six hours, per-key cells at four — and a missing or
  unreadable ledger emits nothing. Truncated ledger tails are stated in
  the prompt as a lower bound, never hidden —
  and the trajectory outcome projection's recurring adverse skill
  tallies, the per-(skill, revision) selection counts and deterministic
  post-merge realized verdicts `trajectoryLearning.skillOutcomes`
  publishes for learned skill cards once the skill-observation sample
  gate passes (otherwise only visible through
  `phm skills list --outcomes` and `phm fleet status` — reports someone
  had to run and read, even though the skill library is the
  self-improvement loop's own memory). A (skill, revision) row becomes
  an item while its reverted + regressed + followed-up realized
  outcomes reach the recurring bar inside the 7-day window, only while
  that exact revision is still the corpus's newest card and its status
  is candidate or verified — superseded and withdrawn revisions were
  already handled — and only on a healthy corpus, since a degraded card
  history cannot prove which revision is live; a withheld projection, a
  degraded ledger or another repository emits nothing —
  and the precheck-skip ledger's recurring skip evidence, the
  `queue/precheck-skips.tsv` rows the dispatchd claim loop appends for
  every job its empty-run precheck or dupcheck gate finishes as
  DONE-NOOP without a model call (otherwise only visible through
  `phm fleet parked`'s queue-health
  tallies and `phm fleet queue`'s skip sections — reports someone had
  to run and read). A (code, reason-shape) group becomes an item while
  its recorded skips span enough distinct job ids inside the 7-day
  window — reasons group on a digit-normalized shape since they embed
  job- and PR-specific numbers — and a job id becomes an item while
  its recorded skips reach the same recurring bar, the signature of a
  producer resurrecting finished work. A degraded ledger read or a
  missing file emits nothing —
  and the producer-yield scoreboard's recurring no-land sources, the
  per-source launches, PRs, merges, empties and aborts
  `phm jobs yield --by source` folds from `metrics/jobs.jsonl` and the
  queue's `src=` tags into `jobs.yield-by.v1` — the same fold the leader
  digest's `yield_low` line reads (otherwise only visible through that
  report and the digest). A producer — leader bets, Core planner rows,
  cl-stream docs jobs, guardian fixups or restock filler — becomes an
  item while its launches reach the fleet's own judging count inside the
  7-day window, its merged-per-launch stays under the fleet's own
  poor-yield threshold and at least three recorded finishes ended empty
  or aborted; launches still in flight carry no verdict and never count,
  the `other` catch-all never emits, and a missing or unreadable jobs
  ledger emits nothing —
  and the InferenceGateway shadow journal's recurring divergence, the
  observe-only gateway-vs-legacy comparison rows the daemon appends to
  `fabric/gateway-shadow-<UTC-day>.jsonl` under the Phantom state
  directory when `foundry.fabric.gatewayShadow` is on (otherwise only
  visible through `readGatewayShadow`/`divergenceStats` in
  src/core/fabric/gateway-shadow.ts — code with no caller, so the journal
  had no reader at all). A safety-relevant divergence — the gateway
  would have dispatched an item the legacy path blocked on throttle,
  budget or resource pause — becomes an item while such rows reach three
  inside the 7-day window, the CONTRACT-M334 stage-3 bar being zero; a
  divergence item emits while the window holds at least 50 shadowed
  decisions and the measured divergence rate reaches the stage-2
  tolerance of 2%, naming the largest recorded backend disagreements.
  The same journal also feeds the stage-2 exit-criteria verdict itself,
  evaluated over the full journal rather than the window: once the
  journal holds the contract's own 200-decision bar, a soak that clears
  the criteria (under 2% divergence, zero safety-relevant) becomes an
  item queueing the stage-3 `gateway` default flip, and a cumulative
  record that fails them becomes an item naming the blocker the window
  cannot see — an old safety-relevant row or an all-time rate over
  tolerance bars the flip for the life of the append-only journal. A
  missing or unreadable fabric directory emits nothing, and rows emit
  only for the fleet's own repository since the shadow covers this
  install's dispatches —
  and the fleet recheck verdict history's recurring non-clean cells, the
  per-pass `fleet.recheck-record.v1` rows the self-tick recheck-record
  step and `phm fleet recheck-record` append to
  `fleet/recheck-log.jsonl` under the Ashlr home (otherwise only visible
  through `phm fleet recheck-record --last`, the verse recheck history
  parameter and the fleet MCP recheck tool — reports someone had to run
  and read). A cell becomes an item while it is recorded on at least
  three in-window rows inside the 7-day window: an overall UNKNOWN or
  BLOCKED verdict, a runtime/claims/bridge/task section state, or a
  missing reason normalized so count-carrying variants group as one —
  UNKNOWN (the section's evidence never arrived) and BLOCKED (a
  positively identified gap) stay separate cells since they are
  different problems, reasons group across the per-section lists but
  never the flattened overall list, VERIFIED-only history emits
  nothing, and a missing or unreadable log emits nothing —
  and the stuck-job reaper's own audit ledgers, the ghost-close rows the
  stray-stop reaper appends to `queue/stuck-jobs.jsonl` when a run marker
  outlives its dead process and the `by:'stuck-jobs'` kill rows it audits
  to `queue/job-stops.jsonl` when a job past the stuck bar had to be
  SIGTERMed/SIGKILLed (otherwise only visible through `phm jobs stuck`'s
  live marker view and the per-job window — both ledgers
  were write-only audit with no trend fold, while the lost-launch feed
  excludes open-marker jobs by design). A (kind, lane) cell becomes an
  item while its distinct job count reaches the recurring bar of three
  inside the 72-hour window; lane and repo attribution joins
  `metrics/jobs.jsonl` as enrichment that degrades to 'unknown' rather
  than suppressing the reaper evidence, each class reads only its own
  ledger so one missing file silences only its class, truncated tails
  are stated as lower bounds, and rows emit only for the fleet's own
  repository since the reaper is this install's machinery —
  and the stray-stop reaper's own audit ledger, the
  `{at, lane, job, pid, result}` rows `stopStray` appends to
  `stray-stops.jsonl` at the runs dir root — one per SIGTERM (or
  already-gone pid) on a live process still inside a finished job's
  worktree, written by the self-tick's stray-stop step,
  `phm fleet stray-stop --apply` and the fleet-holds stop route
  (otherwise only visible through `phm fleet stray-slots`'s live
  report — the ledger was write-only audit with no trend fold, while
  the sibling stuck-job feed covers the marker and kill ledgers under
  `queue/`, not this runs-dir-root stop ledger). A lane cell becomes
  an item while its distinct job count reaches the recurring bar of
  three inside the 72-hour window; the lane is the ledger's own
  recorded field, repo attribution joins `metrics/jobs.jsonl` as
  enrichment that degrades rather than suppressing the stop evidence,
  the signalled/already-gone result mix is quoted as recorded,
  truncated tails are stated as lower bounds, and rows emit only for
  the fleet's own repository since the reaper is this install's
  machinery —
  and the dispatchd guard's anomaly ledger, the
  `{ts, job, kind, detail}` rows `dispatchd_guard.py`'s `alert()`
  appends to `metrics/anomalies.jsonl` under the fleet runs
  directory — at most one per job+kind per hour while a condition
  holds, alongside point-in-time `bus/eo/ANOMALY-<job>-<kind>.md`
  snapshots the next alert overwrites (the ops-side guard the live
  `~/.ashlr-runs/bin/dispatchd.py` imports; `contrib/mac/dispatchd.py`
  carries no guard module). Kinds are `no_progress` (a job in the
  dispatcher's own alive set whose `<job>.log` went untouched for
  over an hour), `reap_rate` and `launch_rate` (the job's
  trailing-hour counts in `queue/breaker.json`'s `_rate` ledger past
  the per-hour bars). Until now the ledger was write-only audit
  with no reader at all — the bus snapshots are per-alert state,
  not a trend — while the sibling stuck-job feed reads the
  phantom-side reaper's ledgers, a different evidence class
  covering only jobs that reaper can see. A (kind, job) cell
  becomes an item while its rows reach the recurring bar of three
  across at least two distinct UTC days inside the 7-day window —
  the guard alerts at most hourly, so the prompt quotes the
  recorded detail (the growing 'log idle' minutes show whether the
  silence kept deepening) rather than claiming independent
  recurrences — and each kind's fleet-wide cell becomes an item
  while it spans at least three distinct jobs across the same
  days; lane and repo attribution joins `metrics/jobs.jsonl` as
  enrichment that degrades to 'unknown' rather than suppressing
  the guard evidence, each kind folds only its own rows, truncated
  tails are stated as lower bounds, and rows emit only for the
  fleet's own repository since the journal describes this
  install's dispatcher —
  and the cloud lesson holdout trial's adverse verdicts, the
  randomized served-vs-holdout landing comparison `lessonTrial`
  (src/core/improve/lesson-trial.ts) folds from the cloud task files
  under `~/.ashlr/cloud/tasks` and the revert ledgers — overall and
  per knowledge note — that `phm improve lessons` prints and the
  Verse Lessons view exposes as `knowledge.trial` (otherwise only
  visible through those reports — a 'hurts' verdict never became
  work). A scope becomes an item only while its verdict is `hurts` —
  the 95% interval excluding zero on the negative side, served runs
  landing measurably worse than the identical prompt held out — and a
  per-note row only while its note is still `approved`, since that is
  the state that keeps it eligible for injection; rejected, pending
  and unresolvable notes emit nothing, `helps`, `no-difference` and
  `unknown` emit nothing, a withheld trial (a task-store or ledger
  read failure) or a failed knowledge read emits nothing for the
  per-note rows, and another repository emits nothing —
  and the work market journal's recurring unfed-capacity and
  route-decision evidence, the per-tick `route_decision` and
  `unfed_capacity` rows dispatchd's market_metric appends to
  `metrics/work-market.jsonl` under the fleet runs directory
  (otherwise only visible through `phm fleet unfed`, `phm route
  explain` and the router outcome/weight folds — reports someone had
  to run and read). A lane becomes an item while its recorded unfed
  ticks span enough distinct UTC days inside the 7-day window. It counts the
  last usable snapshot per timestamp at or before report time. It shares the
  unfed report's cross-checks for holds, headroom and waiting counts.
  a (lane, reason-code) cell becomes an item while distinct jobs keep
  recording that lane's rejection for the same non-mechanical code
  across days. Each exact lane and code pair must meet the recurrence
  threshold independently (lower_rank, saturated, held and hysteresis_* never
  emit — the market working as designed), and unrouted decisions and
  unknown_preference overrides become umbrella items at the same
  recurring bar; route decisions collapse to each job's latest
  in-window row, a missing or unreadable journal emits nothing,
  truncated tails are stated as lower bounds, and rows emit only for
  the fleet's own repository since the journal describes this
  install's dispatcher and lanes —
  and the pre-launch dupcheck gate's precision ledger, the
  queue.dupcheck-event.v1 rows the dupcheck gate records for
  every claimed job — skip, warn or launch — plus the outcome rows
  empty-tag-sync and `phm jobs empty --record` append when a
  let-through job finishes EMPTY already_done, folded through the same
  per-job semantics the dupcheck stats report and the Ideas list's
  dupcheck-gate signal compute (otherwise only visible through those
  reports — recurring missed duplicates or wrong skips never became
  work). A cell becomes an item only at the Ideas list's recurring
  bars, anchored inside the 7-day window — missed duplicates need
  three let-through jobs ending already_done at a missed share of a
  tenth, false skips need two skipped jobs recorded launching or
  warning later — a missing or unreadable ledger emits nothing,
  malformed lines and unknown actions drop like the stats reader's own
  parse, and another repository emits nothing since the ledger carries
  no repository column —
  and the improve outcome ledger's recurring adverse evidence, the
  digest-chained scorecard `phm improve register`, the scheduler's
  `syncCloudBacklogOutcomes`, `phm improve measure`, `promote` and
  `observe` append to `improve/outcomes.jsonl` under the Ashlr home
  (otherwise only visible through `phm improve outcomes`, the
  north-star vision read and the backlog's own area-leverage ranking —
  reports and joins someone had to run, so the self-improvement
  loop's own measured verdicts never became work). A signal becomes
  an item at the recurring bar of three distinct proposals: registered
  proposals with a recorded PR but no `measured` event past the
  24-hour grace — registration, checkout-free observation and bounded
  measurement (`syncImproveMeasurements`, its own scheduler job driving
  `measureAt` on the fleet mirror) are all automated, so a stall now
  means the pass cannot reach the proposal — no mirror, a closed PR, a
  metric that never measures — is a
  current-state stall tally; in-window `measured` events that keep
  returning no value become an item at three recorded events across
  two distinct proposals, quoting the recorded reasons; measured
  regressions (declared metric worse at head than merge base),
  merged-then-reverted observations and recorded red-master
  breakages (`broke-master` observations — the carrier PR named a
  merge-bisect culprit) become items at three distinct
  proposals whose establishing event lands inside the 7-day window,
  the re-land rule clearing a revert a later merge supersedes and a
  recorded breakage never double-counting under the regression cell.
  A
  missing ledger reads as empty while a broken chain emits nothing,
  proposals whose last observation is a revert never count as
  measurement stalls, and rows emit only for the fleet's own
  repository since the verbs and scheduler sync are this repo's
  machinery —
  and the scheduled outcome-sync passes' own degraded states and
  stalls, the per-pass rows `appendRegistrationSyncPass` /
  `appendObservationSyncPass` / `appendMeasurementSyncPass` /
  `appendOutcomeSyncPassError` in
  `src/core/improve/outcome-sync-pass-journal.ts` append to
  `metrics/improve-outcome-syncs.jsonl` under the runs dir for every
  completed pass of the three hourly outcome-ledger syncs —
  registration and observation inside the improve job,
  measurement inside the measure job (otherwise only happy-path
  counts reached the scheduler log, so a sync whose ledger read
  broke, whose stores went unreadable, whose appends kept failing
  or whose job stopped ticking looked identical to a healthy pass
  with nothing new to record, and the ledger starved while every
  consumer read 'missing' or a stale prefix). A (sync, signal)
  cell becomes an item at three adverse rows across two distinct
  UTC days inside the 7-day window AND only while the signal's
  last sighting sits inside the 24-hour recency bound with no
  clean pass after it — a recovered condition never queues a
  session — a per-sync stall item emits
  when the newest row outlives the six-hour bound and only while
  self-improvement is enabled with no unattended hold (deliberate
  silence is expected, not a stall), a missing journal reads as
  empty while an unreadable one emits the degraded-source item
  alone, and items emit only for the fleet's own repository since
  the machinery is this install's scheduler —
  and the scheduled sync passes' own degraded states and stalls,
  the per-pass rows `appendBetScoreSyncPass` /
  `appendLoopReportSyncPass` / `appendCiMetricsSyncPass` /
  `appendScheduledSyncPassError` in
  `src/core/improve/scheduled-sync-pass-journal.ts` append to
  `metrics/improve-scheduled-syncs.jsonl` under the runs dir for
  every completed pass of the scheduler's three standalone hourly
  jobs — bet scoring (`syncBetScoring`), the self-awareness loop
  report (`syncLoopReport`) and the CI-metrics refresh
  (`syncCiMetrics`) (otherwise each pass's `{intact, reason?}`
  result was computed and only logged once per distinct error, so
  a sync whose gate read broke, whose refresh kept throwing or
  whose writes kept failing looked identical to a healthy pass
  with nothing new to record, and launched bets sat unscored while
  the loop report and ci-metrics froze past their consumers'
  staleness bounds). A (sync, signal) cell becomes an item at
  three adverse rows across two distinct UTC days inside the
  7-day window AND only while the signal's last sighting sits
  inside the 24-hour recency bound with no clean pass after it —
  a recovered condition never queues a session — a per-sync stall
  item emits when the newest row outlives the six-hour bound and
  only while no unattended hold is active (these jobs are the
  fleet's metrics producers and run with self-improvement off,
  so the budget gate does not apply; deliberate silence is
  expected, not a stall), a missing journal reads as empty while
  an unreadable one emits the degraded-source item alone, and
  items emit only for the fleet's own repository since the
  machinery is this install's scheduler —
  and the improve launch pick's own degraded states and stalls,
  the per-pick rows `appendImproveLaunchPass` /
  `appendImproveLaunchPassError` in
  `src/core/improve/improve-launch-pass-journal.ts` append to
  `metrics/improve-launch-passes.jsonl` under the runs dir for
  every completed pick of the scheduler's hourly improve job —
  `runSelfImprove`'s `{launched, skipped}` result, the scheduled
  producer that turns backlog items into cloud sessions (otherwise
  the pick's result was returned to the tick wrapper and dropped,
  so a pick that kept refusing every item — a missing or
  signed-out seat, sessions disabled on the account, a provider
  limit, a checkout that never prepares, launches that time out
  or parse nothing, or an uncoded refusal — looked identical to a
  healthy idle one, and a permanently-refused or starved lane left
  no durable record). A signal cell becomes an item at three
  adverse rows across two distinct UTC days inside the 7-day
  window AND only while the signal's last sighting sits inside
  the 24-hour recency bound with no clean pick after it — a
  recovered condition never queues a session — a stall item emits
  when the newest row outlives the six-hour bound and only while
  no unattended hold is active (the improve job runs and journals
  its pick even with self-improvement off — budget refusals and
  satisfied skips are designed, never adverse; deliberate silence
  is expected, not a stall), a missing journal reads as empty
  while an unreadable one emits the degraded-source item alone,
  and items emit only for the fleet's own repository since the
  machinery is this install's scheduler —
  and the cloud delivery refresh's own degraded states and stalls,
  the per-pass rows `appendCloudRefreshPass` /
  `appendCloudRefreshPassError` in
  `src/core/improve/cloud-refresh-pass-journal.ts` append to
  `metrics/improve-cloud-refresh.jsonl` under the runs dir for
  every completed pass of the scheduler's ten-minute refresh job —
  `refreshCloudTasks` in `src/core/cloud/tracker.ts`, the sweep
  that asks GitHub whether each watched cloud task's branch produced
  its PR (otherwise the pass's `{checked, updated}` result was
  returned to the tick wrapper and dropped, and the tracker is a
  total function that never throws, so a pass whose `gh pr list`
  lookups kept failing, whose deliveries kept coming back ambiguous
  or vanished, whose delivery pins kept being replaced by different
  PRs, or whose task commits kept failing looked identical to a
  healthy pass with nothing new to record, and the task store froze
  while the tracker looked alive). The tallies come from
  `CloudTrackerDeps.onPass`, which the tracker calls once per sweep
  with the failure classes it counted at each site; a signal cell
  becomes an item at three adverse rows across two distinct UTC
  days inside the 7-day window AND only while the signal's last
  sighting sits inside the 24-hour recency bound with no clean pass
  after it — a recovered condition never queues a session — a stall
  item emits when the newest row outlives the two-hour bound with
  NO deliberate-silence gate (the refresh tick is bookkeeping — gh
  reads and task-file writes — and runs under Stop/Pause by design,
  so a live stall is always real evidence; the designed silences —
  scheduler refusal, a down server — are named in the item text), a
  missing journal reads as empty while an unreadable one emits the
  degraded-source item alone, and items emit only for the fleet's
  own repository since the machinery is this install's scheduler —
  and the typed-routing decision journal's recurring unavailability
  and degradation, the per-tick `route.explain.v1` rows dispatchd's
  observe_typed_route appends to `metrics/route.explain.jsonl` after
  each advisory `phm route decide` sample (otherwise only visible
  through `phm route explain`'s typed_decisions digest — a report
  someone had to run and read). An item emits only while the evidence
  spans enough distinct UTC days inside the 7-day window at the
  recurring row and share bars — 'unavailable' samples (the whole
  decide call failing before a decision exists) must reach a tenth of
  all valid records, and a decideRoute failure code
  (backend-unavailable, deadline, schema-invalid) must ride a
  twentieth of observed decisions while also carrying the
  deterministic-fallback marker, so a degraded code a later backend
  recovered never counts; path and policy codes never emit, a missing
  or unreadable journal emits nothing, malformed lines and decisions
  outside the producer's allowlist drop like the digest reader's own
  parse, truncated tails are stated as lower bounds, and another
  repository emits nothing since the journal describes this install's
  dispatcher —
  and the branch gardener's audit journal, the per-repo `result` rows
  the launchd branch gardener (contrib/mac/branch-gardener.py,
  docs/BRANCH-GARDENER.md) appends to
  `metrics/branch-gardener.jsonl` under the fleet runs directory on
  every scheduled pass (otherwise only visible as append-only audit —
  the journal had no reader at all). A repository becomes an item
  while its recorded `result` events inside the 7-day window show
  recurring evidence of three kinds: branches whose `flag` rows — the
  gardener's documented triage list of PR-less branches with unique or
  recent commits and branches whose tip moved after their PR — persist
  across flag observations spanning at least a day, at two or more
  distinct branches; `failed-or-uncertain` delete rows — branches
  inside atomic `git push --delete` batches that errored or timed out,
  so the remote ref may or may not be gone — reach three rows across
  two distinct UTC days; or errored result events reach two distinct
  UTC days, the signature of evidence gathering that keeps failing and
  leaving that repo's branches unclassified. Only `result` events
  fold — plan, delete-intent and deleted rows repeat the same
  classifications — repo matching is exact owner/name since each
  audited remote owns its own branch namespace, a missing or
  unreadable journal emits nothing, and truncated tails are stated in
  the prompt as lower bounds —
  and the reward-signal ledger's recurring per-pool not-held collapse,
  the resolved-job rows the daemon's reward-sync off-tick job folds
  from `metrics/jobs.jsonl` into `metrics/reward-signals.jsonl` under
  the Ashlr home — one scrubbed reward-signal.v1 row per job whose PR
  lifecycle reached an authoritative resolution, `merged:true` for a
  verified merge and `merged:false` for a PR closed unmerged or a merge
  later reverted (otherwise only visible through `phm
  router-calibration`, the eval harness's `readRewardSignals`, the
  dashboard's `latestRewardSignals` and the `phm router outcomes`
  join — reports and joins someone had to run and read, so a dispatch
  pool whose resolved work kept not holding never became work even
  though the ledger exists to score which arm deserves the next
  dispatch). Discovery uses the first valid retained row for each job ID
  before applying the time window, so replays cannot inflate counts or
  make an older resolution recent. A pool becomes an item while its
  in-window resolved jobs reach the recurring bars — enough jobs, enough not-held jobs, a
  strict majority not held and evidence spanning distinct UTC days
  inside the 7-day window — with rows whose pool field went unrecorded
  grouping as the calibration arm's own 'unknown' cell, in-flight jobs
  absent by design and never counted. A missing, unreadable or truncated
  ledger emits nothing. An invalid JSON row or a row failing the writer's
  closed contract also withholds all reward briefs. Either omitted or
  invalid rows could change the majority and first-row attribution.
  Another repository emits nothing since the ledger is
  this install's dispatch record —
  and the job-control steering ledger's recurring unacknowledged
  requests, the fleet.job.control.v1 rows `phm job <action>`, POST
  /api/verse/fleet/runs/control and the desktop job detail append to
  `queue/job-control.jsonl` under the fleet runs directory — requests
  still standing at 'requested' because the documented dispatcher
  contract's apply-and-acknowledge side has no consumer (otherwise only
  visible through the session-thread display, which renders a standing
  request as "The dispatcher has not applied it yet." — the ledger's
  only readers were display surfaces, so steering verbs that are dead
  letters never became work). The cell becomes an item while
  unacknowledged requests inside the 7-day window reach three, cover
  two distinct job ids and span two distinct UTC days — one job's
  retries or one afternoon of trials never emit — with the synchronous
  'applied'/'refused' paths quoted as context, a missing or unreadable
  ledger emitting nothing, truncated tails stated as lower bounds, and
  rows emitting only for the fleet's own repository since the ledger is
  this install's steering record —
  and the jobs ledger's recurring usage-capture gaps, the
  `usage_missing` provenance labels dispatchd's `job_usage()`
  (contrib/mac/dispatchd.py — `devin_usage()` reading the Devin
  sessions.db, `claude_usage()` reading the claude result JSON usage
  block, and the 'tokens used' log-line fallback) writes on every
  finish row in `metrics/jobs.jsonl` under the fleet runs directory
  when a lane's own usage evidence cannot be flattened — sessions.db
  missing or unreadable, no session for the worktree, incomplete or
  unreported Devin usage, a missing claude result usage block, a
  tokens line absent from the log (otherwise only visible through
  `phm fleet router-weights`'s usage_missing/usage_sources coverage
  tallies and `phm router outcomes`'s per-job fields — reports
  someone had to run and read, so a capture path that kept failing
  starved the router's weight, calibration and cost evidence while
  looking like ordinary absent data). Each job collapses to its
  newest in-tail finish row — a retry whose later finish captured
  usage is evidence the gap closed, not that it persists — and a
  label becomes an item only while its standing finishes reach the
  recurring bars of distinct jobs across distinct UTC days inside
  the 7-day window; lane and repo attribution joins the same tail's
  jobTimelines fold and degrades to 'unknown'/'unattributed' rather
  than suppressing the gap evidence, a missing or unreadable ledger
  emits nothing, malformed lines, non-finish events, node-pool
  producer schemas and unsafe job ids drop like the sibling
  jobs-ledger readers' own parse, truncated tails are stated as
  lower bounds, and rows emit only for the fleet's own repository
  since the capture paths are this install's dispatcher and lanes —
  and the fleet runtime journal's recurring adverse dispatch
  evidence, the fleet.runtime dispatch rows tick-hooks-live's
  afterDispatch appends to fleet/runtime/runs.jsonl under the ASHLR
  home — one row per work-item outcome carrying the route decision
  behind it (backend, lane, seatId, the SeatRouter seatDecision with
  per-seat exclusion details, the park/split RouteHold, the
  skipReason, the harness version) alongside landing rows for merges
  and reverts (otherwise only visible through the Fleet live
  projection behind `phm fleet lane-slots`/`phm lanes`/`phm map`, the
  ops board and scheduling's work-history join — display and
  attribution surfaces, while tick.json keeps only the LAST tick's
  held list, so recurring holds, chronic seat exclusions and
  repeating skip codes never became work). A (seat, reason-kind)
  exclusion becomes an item only for evidence-broken kinds —
  unknown-usage, unreachable, signed-out, other — while
  capacity-truth and policy kinds stay silent; a (hold kind, repo)
  cell emits only for seat-evaluated parks (policy holds carry no
  seatDecision) and splits; a skip cell needs a code-shaped reason
  on a hold-free non-dispatched row; every cell reaches the
  recurring bars of distinct items across distinct UTC days inside
  the 7-day window, a missing or unreadable journal emits nothing,
  landing rows and malformed lines drop like the sibling readers'
  own parse, the current and rotated .1 tails read bounded at the
  writer's RUNS_JOURNAL_MAX_BYTES with truncation stated as lower
  bounds, and rows emit only for the fleet's own repository since
  the journal is this install's dispatch record —
  and the queue generation journal's recurring candidate refusals,
  the queue.generation-event.v1 decisions planAutofill's trace
  (src/core/fleet/queue-autofill.ts) records and the autofill runner
  and supply-floor pass append to metrics/generation.jsonl under the
  fleet runs directory on every applied pass — 'drafted' and
  'rejected' rows per candidate with the refusal reason, otherwise
  only visible through the generator yield report (queue.generator-yield.v1),
  the metrics panel and queue-autofill's per-pass candidate
  ranking — surfaces that steer one pass at a time or that someone
  had to run and read). A (src, reason) cell becomes an item only
  while its recorded rejections reach the recurring bars of four
  events across two distinct UTC days inside the 7-day window, with
  the src's drafted events tallied as refusal-share context; the
  'unknown' src catch-all never emits, a missing or unreadable
  ledger emits nothing, malformed lines and foreign-schema rows drop
  like the writers' own contract, truncated tails read as lower
  bounds, and another repository emits nothing since the journal
  carries no repository column —
  and the incident-gate decision ledger's recurring failure classes
  and stuck tightenings, the per-class rows the incident-gate
  apply path appends to
  `fleet/incident-gates.jsonl` under the Ashlr home (~/.ashlr/fleet)
  after mining `metrics/jobs.jsonl` and `dispatch-events.log` under
  the fleet runs directory for repeated failure signatures —
  lane-error, test-failure and merge-conflict classes that cross the
  >=3-fresh-signals bar (otherwise only visible as append-only audit:
  appendIncidentGateLedger has no reader and the verb has no report
  mode, so the fleet's own incident response never became work). A
  class becomes an item while its watermark-advancing rows — applied
  tightenings, or lane-hold refusals that record manual-hold or an
  unknown lane — span two distinct UTC days inside the 7-day window:
  each refire needed fresh failure signals, so the bounded holds keep
  treating a cause that stays unfixed. A second item emits while the
  class's tightenings that never landed — 'error' rows and
  repo-cooldown refusals, which leave the watermark stuck so the same
  signals re-fire every --apply run — span two distinct UTC days, the
  signature of a broken apply path rather than a transient. lane-error
  rows carry this install's lane scope and emit only for the fleet's
  own repository; test-failure and merge-conflict rows carry the
  qualified owner/repo scope and emit only when it matches the
  discovery target exactly, case-insensitive. Only writer-appended
  rows count — dry-run evaluations leave no trace — rows failing the
  writer's closed contract or whose cls disagrees with its gate drop
  like the sibling readers' own parse, a missing or unreadable ledger
  emits nothing, truncated tails are stated as lower bounds, and
  secret-shaped detail text is scrubbed before it reaches a prompt,
  and the Jev decision ledger's recurring fallback-dominant kinds, the
  DecisionRecords `decide()` appends to `jev/decisions/YYYY-MM-DD.jsonl`
  under the Ashlr home for every wired call site — engine-error
  classification, task-class, the judge/taste/red-team verdicts,
  completion-claim, retro-root-cause, needs-you-priority,
  interrupt-worthiness, lane-choice, resource-choice, trigger-triage,
  action-class and operator-intent (otherwise only visible through
  `phm jev status [--day]` and the Verse Jev card — day-scoped reports
  someone had to run and read, so a kind whose Jev path kept losing
  across a week, or a provider-side fallback reason recurring across
  kinds, never became work). Deliberate-off fallbacks — no-key,
  disabled, killed, kind-disabled, no-input — are filtered before the
  write, so every recorded fallback is a decision Jev was eligible for
  and lost; a kind becomes an item only while its in-window decisions,
  fallback rows across distinct UTC days and fallback share reach the
  recurring bars inside the 7-day window, day files read bounded with
  truncation stated as lower bounds, estimated cost stays unknown
  rather than zero when calls were unpriced, a missing day file means
  no decisions were recorded while an unreadable one emits nothing,
  malformed lines and off-contract rows drop like the writer's own
  contract, and rows emit only for the fleet's own repository since
  every call site is this install's own code and the ledger carries no
  repository column,
  and the scheduled worktree reap's removal-attempt journal, the
  per-attempt rows `removeSafe` in `src/core/fleet/worktrees.ts` appends
  to `queue/worktree-reap.jsonl` under the fleet runs directory every
  time the self-tick's planner-tick stage runs the reap — failed git
  removals, unsafe-path refusals and the unpushed-commits /
  uncommitted-changes holds that strand finished jobs' worktrees
  (otherwise only visible through `phm worktrees --reap --status`'s
  last-run summary and the worktrees report's ReaperHealth verdict —
  reports someone had to run and read, while the journal's recurring
  failures never folded into work). A (kind, lane) cell becomes an item
  while its distinct job count reaches the recurring bar of three
  inside the 7-day window — 'removed' successes and 'state-changed'
  recheck refusals never emit — with lane and repo attribution joining
  `metrics/jobs.jsonl` as enrichment that degrades to 'unknown' rather
  than suppressing the reap evidence, truncated tails stated as lower
  bounds, and rows emitting only for the fleet's own repository since
  the reap is this install's machinery,
  and the gap proposer's own queue-write journal, the {at, id, title,
  repo} rows `phm jobs gaps --propose` — run by the fleet self-tick's
  autofill harvest (autofill-run.ts harvestGaps → readJobGaps) —
  appends to metrics/gap-proposed.jsonl under the fleet runs
  directory for every successful drop-job write, where id is the
  deterministic content key gapJobId = 'GAP' + the first ten hex chars
  of sha256(normalizeTitle(title)), uppercased, and the minted queue
  job id is RQ-PHX-<id>
  (otherwise only visible through the proposer's own 24-hour dedupe
  and `phm doctor supply`'s proposed count — a report someone had to
  run, so a gap whose attempts keep finishing without the work
  holding, and which the narrow dedupe windows let through again on
  later ticks, never became work). A gap id becomes an item only
  while its recorded queue writes reach the recurring bars of three
  proposals across two distinct UTC days inside the 7-day window,
  with each cell joined to the same gap job's launches, finishes,
  publishes and resolved outcomes in metrics/jobs.jsonl so the prompt
  quotes what the earlier attempts actually did; a missing or
  unreadable proposal journal emits nothing, a withheld jobs ledger
  degrades the tallies to unknown rather than suppressing the
  proposal evidence or zero-filling it, malformed lines and
  off-contract rows drop like the writer's own contract, truncated
  tails are stated as lower bounds, and rows emit only for the
  fleet's own repository since the proposer and its dedupe are this
  install's machinery,
  and the merge-bottleneck recut loop's own journals, the {at, pr, id,
  headSha, baseSha?, file} rows `recutLoopTick` in
  `src/core/fleet/recut-loop.ts` appends to `queue/recut-loop.jsonl`
  under the fleet runs directory for every published recut job, plus
  the pre-publication reservations it appends to
  `queue/recut-loop-leases.jsonl` before each publish attempt
  (otherwise only visible through the in-tick dedupe guards — the
  24-hour same-head window, the in-flight scan, the empty-yield streak
  and the caps — and the last-tick outcome kept in module state for the
  health endpoint and the Verse recut-loop model, so a PR the loop
  keeps re-cutting and reservations that never produced their
  published-job row never became work). A PR number becomes an item
  only while its recorded publishes reach the recurring bars of three
  writes across two distinct UTC days inside the 7-day window, each
  cell joined to the minted RQ-PHX-RECUT<pr>L<k> jobs' launches,
  finishes, publishes and resolved outcomes in metrics/jobs.jsonl;
  expired reservations whose (pr, id, headSha) triple never appears as
  a same-tick write become one fleet-level item only while the write
  tail is whole — a truncated write journal could hide the matching
  row — and only once the orphans reach the same recurring bars, a
  withheld jobs ledger degrades the tallies to unknown rather than
  suppressing the journal evidence or zero-filling it, truncated tails
  are stated as lower bounds, and items emit only for the fleet's own
  repository since the loop is hardcoded to this install's
  repository,
  and the judge-trace ledger's recurring adverse ship verdicts, the
  metadata-only JudgeTrace rows `judgeProposal` in
  `src/core/fleet/manager.ts` appends to
  `~/.ashlr/judge-traces/YYYY-MM-DD.jsonl` for every proposal the
  inbox merge path judges before auto-merge, with append-only outcome
  patches materialized by `readJudgeTracesDetailed` — 'rejected' when
  `setStatus` turns the proposal rejected, 'reverted' and
  'followed-up' reserved for the post-merge observation writers,
  'merged' reserved for the proof-bound release writer (otherwise
  only visible through `phm fleet judge-traces` and
  `phm fleet judge-health` — reports someone had to run — plus the
  build-only counterfactual replay nothing schedules, so a judge
  engine whose ship verdicts kept resolving to work that did not
  hold never became work). A judge engine becomes an item only while
  its qualified adverse ship outcomes — rejected before landing, or
  reverted/followed-up after — reach the recurring bars of three
  across two distinct UTC days inside the 7-day window anchored on
  each trace's realized-evidence time; review, noise and harmful
  verdicts tally as validated-caution context only, a qualified
  merged outcome counts as held work rather than adverse, the
  bounded materializing read treats a degraded or incomplete ledger
  as no evidence rather than folding partial rows, unqualified
  outcome labels never guess, and rows emit only for the fleet's own
  repository since every judgeProposal call site is this install's
  merge path,
  and the fleet host disk sample files' recurring freeze-line evidence,
  the {at, free_gb} rows the self-tick appends to
  `queue/host-disk-samples.json` under the fleet runs directory (one
  reading per 5 minutes, 48 hours kept) and the contrib/mac
  disk-growth.py sampler keeps in `queue/disk-growth-history.json`
  (otherwise only visible through `phm host disk`, `phm fleet
  vitals`' disk section, `phm host top`'s disk trend, the hourly
  digest's disk_low blocker and the Ideas disk-trend signal — reports
  and a transient warning someone had to see, so a host whose disk
  kept trending into the lane-freeze line never became work). Each
  judged hour's closing verdict is the same diskBurn/diskLowLine
  computation `phm host disk` runs against the freeze line
  `compact.lanes.raise_freeze_below_gb`; an axis becomes an item only
  while its verdict recurs in at least six distinct judged hour
  buckets spanning two UTC days inside the 7-day window — below the
  freeze line, or falling with under 24 hours of runway — a missing,
  degraded or invalid sample file degrades only its own coverage,
  malformed rows drop like the writer's contract, and rows emit only
  for the fleet's own repository since the samples describe this
  install's host,
  and the Devin autoland decision journal's recurring adverse
  outcomes, the per-decision DevinAutolandDecision rows
  `runDevinAutoland` in `src/core/devin/autoland.ts` appends to
  `devin/autoland.jsonl` under the Ashlr home on every apply pass —
  the resident daemon's ten-minute autoland timer and manual
  `phm devin autoland --apply` runs (otherwise only visible through
  the pass's own idempotency checks — already-landed, backoff,
  gave-up, supersede retries — and `phm devin autoland --json`,
  which prints just the current pass, so a landing path that kept
  failing bundles, a superseded-PR close that kept erroring, or
  sessions that kept finishing without the required attachments
  never became work). A failure class becomes an item only while its
  distinct units — session ids for per-session decisions, pass ids
  for pass-scoped ones — reach the recurring bars of three across
  two distinct UTC days inside the 7-day window, covering
  land-failed/gave-up landings, pending-supersede/supersede-gave-up
  closes, archive-failed cleanup, missing-attachments sessions,
  session-failed throws, pass-failed passes and no-identity stalls;
  gave-up rows fold into their path's cell as terminal tallies,
  killed/paused/scanned and the success and pacing decisions never
  emit since they are deliberate state or the pipeline working, a
  missing journal is a clean empty source while an unreadable read
  yields nothing rather than folding partial evidence, truncated
  tails are stated as lower bounds, malformed lines and off-contract
  rows drop like the writer's own contract, and rows emit only for
  the fleet's own repository since the journal carries no repository
  column — every pass scans this install's connected Devin org,
  and the host-load history journal's recurring blocked-launch
  evidence, the `host.load.history.v1` {at, load1, hostMax,
  contributors:[{name, sharePercent}]} rows `takeLoadSnapshot` in
  `src/core/fleet/load-history.ts` appends to
  `queue/host-load-history.jsonl` under the fleet runs directory —
  at most one per ten minutes and only while the dispatcher's
  queue/admission-ctl.json reports over_host blocking, so every
  recorded row is a blocked moment by construction (otherwise only
  visible through `phm host load --history`'s summarizeLoadHistory
  fold, the pulse and the hourly digest's blockedHourLine warning —
  which prints only while the last hour tops
  BLOCKED_LINE_OVER_MINUTES — and the contributor cross-references
  inside the sibling memory- and controller-pressure prompts, so a
  host whose launches kept being held for load never became work).
  The fold is summarizeLoadHistory itself, so an hour bucket's
  blockedMinutes and a contributor's sharePercent mean exactly what
  the report prints; an item emits only while at least six distinct
  hour buckets each recorded at least BLOCKED_LINE_OVER_MINUTES
  blocked minutes across two UTC days inside the 7-day window — the
  same worth-saying line the digest applies — and a second item
  refines that claim only while the window's top contributor is
  fleet-side machinery ('fleet jobs' or 'local model server', the
  two labels contributorsOf attributes to this install) holding at
  least half of blocked-time CPU share, since an owner-side dominant
  app has no repo-side fix, a missing or unreadable journal emits
  nothing, truncated tails are stated as lower bounds, malformed
  lines drop like the writer's contract, and rows emit only for the
  fleet's own repository since the journal describes this install's
  host and carries no repository column,
  and the fleet self-tick run-record journal's recurring adverse
  evidence, the per-run `fleet.self-tick-record.v1` lines
  appendSelfTickLine in `src/core/fleet/self-tick-last.ts` appends to
  `queue/self-tick.jsonl` under the fleet runs directory on every
  `ashlr fleet self-tick` pass — the launchd/systemd-scheduled
  maintenance cadence — ran or bounced off the single-runner lock,
  carrying the run's mode, ran/busy state, failedSteps with error
  text, the planner-tick intake hooks' folded outcomes and any
  empty-family auto-stop proposals (otherwise only visible through
  `phm fleet self-tick --last`/`--status`, which read only
  queue/self-tick-last.json — the LAST run — so a step failing every
  tick, a pass bouncing off its lock, an intake hook throwing or
  silently going unrecorded, and an empty producer family re-earning
  its 12-hour auto-stop each expiry never became work). A cell — a
  failed step, the busy state, a hook's failed or not-recorded
  outcome, or a family auto-stop — becomes an item only while its
  in-window records reach the recurring bars of three across two
  distinct UTC days inside the 7-day window; skipped steps and hooks,
  ran hooks, clean runs and single lock collisions are the writer's
  deliberate-off or working vocabulary and never emit, rows written
  before familyStops existed carry no such key and read as no stop
  evidence, malformed lines and off-contract rows drop like the
  writer's contract with entries inside a valid row dropped rather
  than folded, a truncated tail is stated as a lower bound, and rows
  emit only for the fleet's own repository since the journal
  describes this install's machinery and carries no repository
  column,
  and the scheduled self-tick stdout/stderr journal's pre-report
  failures, the `~/.ashlr/logs/self-tick.jsonl` sink the launchd or
  systemd unit appends every `ashlr fleet self-tick --json`
  invocation's stdout and stderr to. Completed invocations leave one
  single-line run report carrying the logCap stamp; an invocation
  that dies before `runSelfTick`, or is refused at argument parsing,
  never reaches `queue/self-tick.jsonl` and is invisible to the
  run-record feed above. Only exact runtime or CLI signatures count:
  Node's `Node.js v…` footer, `FATAL ERROR:` header or heap-OOM text,
  and the command's own `Invalid arguments. Usage: ashlr fleet
  self-tick` exit-2 line. Three signatures in the bounded retained
  tail emit at most one fatal item and one refusal item; stderr text
  itself is never quoted, noise and off-contract JSON are coverage
  only, truncation is stated as a lower bound, and no days are
  invented for undated stderr. Because signatures carry no
  timestamps, a completed run report closes the active episode:
  only signatures after the newest valid report (or the whole tail
  when no report survives) count as evidence, while older episodes
  stay recovered context rather than noisy work. Prompts quote the
  retained report count and span as the honest time bound,
  and the dispatcher batch-tuning state's exhausted lever, the
  `queue/batch-tuning.json` document `contrib/mac/dispatchd.py`
  rewrites after each reaped `RQ-BATCH-*` session from
  `batcher.tune` (`contrib/mac/batcher.py`). The tuner shrinks a
  lane's batch size on timeouts, low completion or measured
  worse-than-single throughput and grows it on healthy completion,
  but size is its only lever. A lane emits only while its recorded
  size is pinned at the minimum, its newest in-window move is still
  adverse, and at least three adverse moves span two distinct UTC
  days inside the 7-day window; grows and neutral holds are recovery
  context, malformed lanes or history rows are skipped and stated as
  uncertainty, a missing or off-schema document emits nothing, and
  items emit only for the fleet's own repository because the writer
  is this install's managed batching machinery,
  and the dispatcher batch-session lifecycle journal's recurring
  adverse cells, the `<local-ts> <KIND> ...` lines
  `contrib/mac/dispatchd.py`'s ev() appends to the runs-ROOT
  `<runs>/dispatch-events.log` bracketing every RQ-BATCH-* bundle's
  life — BATCH on claim (manifest queue/batches/<bid>.json, member
  .batched leases, batch_claim rows), BATCH_RELEASED when
  release_batch() requeues every member before the session ran
  (launch held/interrupted/skipped/failed, route lock busy, spawn
  failed), BATCH_REAPED when reap_batch() folds the checklist
  tallies (done/skipped hand off per-job; failed, deferred and
  unreported members requeue solo) beside the batcher.tune size
  move, BUNDLE_MEMBER_KEPT when a member worktree's retire answers
  a kept-* class, and `KEPT <bid> bundle worktree` when the
  bundle's own checklist worktree holds edits outside
  BRIDGE_NOTES.md or refuses removal. Until now none of these
  kinds had a reader: batch-tuning folds only the size moves, a
  released bundle never reaches tune() at all, and the
  unreported/deferred tallies and kept-worktree receipts existed
  only as journal lines, so claims dying before launch or
  sessions leaving members unreported looked like quiet ticks. A
  release reason emits on three releases across two distinct UTC
  days inside the 7-day window, a lane's unreported or deferred
  member tally on six member tasks across two distinct UTC days,
  and the kept aggregate on three receipts across two distinct
  UTC days; in-flight bundles are context never evidence of loss,
  a truncated tail is stated as a lower bound, malformed bodies
  are counted never guessed, free-text tails are scrubbed and
  capped, and items emit only for the fleet's own repository
  since the journal describes this install's dispatcher and
  queue,
  and the empty-stop apply stage's commit health, the
  `queue/empty-family-actions.json` action record
  (jobs.empty.actions.v1 — last_run_ms plus the stop/reroute
  entries still nominally in force) that applyEmptyFamilies in
  `src/core/fleet/empty-family-apply.ts` commits at most once an
  hour inside the planner-tick step of every `ashlr fleet
  self-tick` — a stage that never fails the tick and whose
  ran/reason is merged into the step's --json output but never
  journaled, so a stage that stopped committing looked exactly
  like a healthy quiet fleet and last_run_ms had no reader but
  `phm jobs empty --by-family --undo`. Three cells — a stalled
  last_run_ms older than three times the stage's hourly gate
  with at least two apply-mode self-tick records stamped at or
  past the gate boundary, a record that fails the writer's own
  parseState contract (runEmptyApplyTick then skips 'action
  record unknown' on every tick forever), and a record never
  created while apply-mode records prove the stage attempts
  every tick — become items only while at least one apply-mode
  record sits inside the recent window (dry-run ticks never
  count, since they cannot commit by design), the corrupt and
  missing cells additionally need two such records, the
  empty_stop.off kill switch suppresses every cell while a
  degraded config read leaves the evidence standing with the
  uncertainty named, a missing or unreadable self-tick journal
  yields nothing since the stage's health is then
  unverifiable, item ids key on the cell kind so a refresh
  re-adds nothing and a resumed stage simply stops re-adding,
  a truncated journal tail is stated as a lower bound, and
  items emit only for the fleet's own repository since the
  evidence describes this install's machinery,
  and the autonomous-action audit journal's recurring adverse
  outcomes, the per-action {ts, action, repo, sandboxId, summary,
  result} rows audit() in `src/core/sandbox/audit.ts` appends to
  `~/.ashlr/audit/<UTC-date>.jsonl` — one append-only partition per
  UTC day under the account home, never rotated or deleted — on
  every audited action across the daemon loop, the inbox apply and
  merge path, plugins, sandbox lifecycle, verify commands and verse
  surfaces (otherwise only visible through `ashlr audit`'s human
  tail, the verse control-api's bounded recent window and `phm
  fleet` status's newest-eight list, so an action a gate kept
  refusing or machinery kept failing never became work). A cell —
  an action's 'refused' or 'error' result — becomes an item only
  while its in-window records reach the recurring bars of three
  across two distinct UTC days inside the 7-day window; 'ok' rows,
  including the deliberate-off vocabulary several call sites record
  as ok with explanatory summaries, never emit, malformed lines and
  off-contract rows drop like the writer's contract, partitions
  outside the window and non-partition names are never read, a
  truncated partition tail is stated as a lower bound, and rows emit
  only for the fleet's own repository since the journal describes
  this install's machinery and carries no repository column,
  and the desktop render-crash journal's recurring fingerprints, the
  per-crash {at, surface, message, stack?, componentStack?,
  appVersion?, fingerprint} rows recordDesktopError in
  `src/core/verse/desktop-error-report.ts` appends to
  `<runs>/desktop/errors.jsonl` — with a single errors.1.jsonl
  rotation once the live file passes 2 MiB — on every caught render
  crash the console's error boundaries report through
  `src/web-ui/lib/report-desktop-error.ts` to POST
  /api/verse/desktop-errors (otherwise only visible through the desktop
  error report, a report someone had to run with a
  24-hour window and a 50-group cap, so a crash recurring day after
  day in this repo's own console never became work). A cell — one
  fingerprint, the writer's sha256 of surface + first stack frame +
  message — becomes an item only while its in-window records reach
  the recurring bars of three across two distinct UTC days inside
  the 7-day window; every record is already a post-dedupe sighting
  (the writer drops a repeat fingerprint inside ten minutes), so
  units count distinct sightings, malformed lines and off-contract
  rows drop like the writer's contract, a truncated ledger tail is
  stated as a lower bound, and rows emit only for the fleet's own
  repository since the journal describes this install's console and
  carries no repository column,
  and the repair-handoff journals' recurring adverse evidence, the
  per-handoff observations recordRepairHandoffs in
  `src/core/fleet/repair-handoff-journal.ts` appends to
  `~/.ashlr/fleet/repair-handoffs.jsonl` (schemaVersion 1) and
  `repair-handoffs-v2.jsonl` (schemaVersion 2) under the account home
  on every dispatch production event whose parent proposal finished
  'empty-diff', 'proposal-capture-error' or 'gate-blocked' — each row
  already a minted repair child — fed by the daemon loop in
  src/core/daemon/loop.ts while foundry.proposalRepair stays enabled
  (otherwise only visible through readRepairHandoffs' fleet status
  repair summary, the generated-repair lifecycle fold and
  proposal-repair work admission — lifecycle and status surfaces
  answering whether a handoff is still live, never whether its
  failure class keeps recurring — so a backend whose parents keep
  finishing empty, a capture path that keeps erroring, or a gate that
  keeps blocking proposals into repair children never became work).
  A cell — one (repo checkout basename, parentOutcome, parentBackend)
  group — becomes an item only while its in-window rows name at least
  three distinct parentItemIds across two distinct UTC days inside
  the 7-day window; units count distinct parent items, not rows, so a
  retry storm on one item never recurs, rows without provenance fold
  under an unrecorded backend, malformed lines and off-contract rows
  drop like the writer's record contract (the semantic hash
  derivations stay the canonical reader's job), both journal files are
  read through bounded no-follow tails whose truncation is stated as a
  lower bound, repo attribution is the canonical checkout path's
  basename matched to the discovery target's repository name — a
  checkout enrolled under a differently-named directory is
  conservatively unmatched — and a full path is never quoted since it
  would carry the account's home directory into a prompt,
  and the router catalog refresh report series' recurring adverse
  evidence, the `router.catalog-refresh.v1` reports refreshCatalog in
  `src/core/routing/catalog-refresh.ts` writes one per
  `phm router catalog refresh` run — the weekly catalogSchedule unit
  (`src/core/routing/catalog-schedule.ts`) plus manual runs — to
  `router/catalog/catalog-refresh-<stamp>.json` under the account home,
  each carrying the per-source probe statuses, the additions and
  reappeared lists, the unseen/deprecated/proposedRemovals model lists,
  the `unknown` list of catalog models no ok source could verify, and
  `rejectedRules` pattern-table rejections, with a review-only patch
  beside each (otherwise only visible as each run's own stdout and the
  accumulating artifacts no reader folded, so a catalog source whose
  probe kept failing — its models never discovered and its owned
  models never even flagged missing, since diffCatalog skips unseen
  marks while an owning source reads unknown — catalog models that
  kept failing verification while their tiers kept them routable, a
  pattern rule rejected every week, and removal proposals that piled
  up unreviewed — refresh never removes and MODEL_CATALOG_UNSEEN and
  MODEL_CATALOG_UNASSIGNED have no consumers — never became work). A
  cell — a source stuck at status 'unknown', a model stuck on the
  unknown list, a rule stuck in rejectedRules, or a model stuck in
  proposedRemovals — becomes an item only while it appears in at least
  two distinct in-window reports spanning two distinct UTC days inside
  the 28-day window, four scheduled observations being the honest
  recurring bar for a weekly pass, AND only while the newest in-window
  report still shows it adverse: these are state snapshots, not events,
  so a source whose newest containing report reads 'ok', a model that
  left the unknown or removal lists and a rule that left rejectedRules
  all resolved and emit nothing, while an opt-in source absent from
  later reports keeps its last recorded verdict. Rows count only
  under the writer's contract — the schema stamp, a parseable
  generatedAt and the four evidence collections — with off-contract
  entries inside a valid report dropped rather than folded, malformed
  files counted in the prompt's coverage note, future-dated artifacts
  beyond a minute of skew ignored, bounded no-follow tail reads of the
  newest report files with older files past the read bound stated, and
  items emitted only for the fleet's own repository since the reports
  describe this install's router catalog and carry no repository
  column,
  and the MCP gateway activity journal's recurring policy blocks, the
  per-call {ts, session, caller, tool, verdict, args} rows the
  gateway's audit() in `src/core/mcp-gateway.ts` appends to
  `<account home>/gateway/activity.jsonl` through
  recordGatewayActivity on every CallToolRequest — 'deny' and
  'approval_required' verdicts where checkGatewayPolicy in
  `src/core/mcp-gateway-policy.ts` refused the call, and 'revoked'
  verdicts where the call arrived on a session whose record is revoked
  or unreadable (otherwise only visible through the writer's own
  14-day/8 MiB rotation and tests — the log was write-only evidence,
  so a (caller, tool) pair the policy kept denying, a tool whose
  approval gate kept stalling calls and calls that kept arriving on
  dead session records never became work). A cell — one (caller, tool,
  verdict) group — becomes an item only while its in-window records
  reach the recurring bars of three across two distinct UTC days
  inside the 7-day window; 'allow' rows, the call running, never
  emit, rows count only under the writer's contract (gs_ session ids,
  the caller/tool length bounds, the closed verdict vocabulary, args
  as at most 20 '[redacted]'-valued keys), malformed lines and
  off-contract rows drop like the writer's contract, a bounded
  no-follow tail read at a bound above the writer's own 8 MiB
  self-trim is stated as a lower bound when it truncates, argument
  signatures quote key names only, and rows emit only for the fleet's
  own repository since the journal describes this install's gateway
  and carries no repository column,
  and the scheduled-routines attempt journal's recurring adverse
  evidence, the per-attempt {routine, executor, at, duration,
  costEstimate, outcome, slot} rows run() in
  `src/core/routines/scheduler.ts` appends to `runs.jsonl` under the
  routines directory of the Ashlr home on every `phm routines tick`
  firing and `phm routines run` — outcome the writer's closed
  vocabulary, 'success' and 'submitted' the working states, 'failed'
  the classify() fallback for an invocation error that is not quota,
  rate-limit or unhealthy, 'quota', 'rate-limit' and 'unhealthy' the
  provider-side limits and 'unavailable' the no-eligible-executor
  record always under the 'none' executor sentinel (otherwise only
  visible through the scheduler's own point-in-time folds —
  history() feeding candidates()' cooldowns and daily-limit tallies
  and status() rendering STATUS.md's last-attempt table — so a
  routine whose attempts keep failing, a routine that keeps finding
  no eligible executor and an executor that keeps recording
  provider-side failures across the routines that use it never
  became work). A cell — a (routine, outcome) group on the
  routine-side outcomes 'failed' and 'unavailable', or an
  (executor, outcome) group on 'failed', 'quota', 'rate-limit' and
  'unhealthy' — becomes an item only while its in-window rows reach
  the recurring bars of three across two distinct UTC days inside
  the 7-day window; 'success' and 'submitted' rows never emit and
  'unavailable' rows never form executor cells since the 'none'
  sentinel names no executor, rows count only under the writer's
  contract (the scheduler's own id pattern on routine and executor,
  a parseable `at`, finite non-negative duration and costEstimate,
  the closed outcome vocabulary, an optional string slot), a bounded
  no-follow tail read is stated as a lower bound when it truncates,
  and rows emit only for the fleet's own repository since the
  journal describes this install's schedules and executors and
  carries no repository column,
  and the Claude CLI rate-limit journal's recurring adverse
  pressure, the sanitized {type, status, rateLimitType, utilization,
  resetsAt, capturedAt} rows recordClaudeRateLimitEventLine in
  `src/core/fabric/claude-rate-limit-event.ts` appends to
  `~/.ashlr/fabric/claude-rate-limit-events.jsonl` from every Claude
  run's captured output — the CLI's own rate_limit_event metadata
  line, prompts, diffs, tool arguments and model text never
  persisted (otherwise only visible through the resource monitor's
  live snapshot — readLatestClaudeRateLimitEvent's newest unexpired
  event per window type, a point-in-time verdict that resets every
  poll — so a fleet that kept exhausting the same provider window
  week after week looked healthy between events, never work). A
  cell — a (rateLimitType, tier) group on 'exhausted' (utilization
  >= 1, the provider reports the window fully consumed) and
  'near-limit' (utilization >= 0.75, the monitor's 'near' band) —
  becomes an item only while its in-window rows reach the recurring
  bars of three across two distinct UTC days AND two distinct
  provider reset windows inside the 7-day window; healthier rows
  count as events but never form cells, rows count only under the
  writer's own parser (type 'rate_limit_event', finite utilization,
  positive resetsAt, a capturedAt inside the window — undated rows
  fold as the epoch, outside every window), a bounded no-follow tail
  read at the writer's compaction bound is stated as a lower bound
  when it truncates, and rows emit only for the fleet's own
  repository since the journal describes this install's Claude runs
  and carries no repository column,
  and the queue-visit journal's recurring saturation and parked
  visits, the per-attempt {id, station, pool, arrivedAt, startedAt?,
  completedAt?} snapshots the daemon's visit-sync off-tick job
  (syncQueueVisits in src/core/queue/visit-sync.ts) appends to
  queue/visits.jsonl under the Ashlr home — each a job attempt's
  (<job>:a<attempt>) recorded dwell through a pipeline station, READY
  queue wait, claimed worker service, publish slot, pr-ci CI dwell,
  merge-queue dwell and the zero-dwell merged marker — folded from
  metrics/jobs.jsonl and the live `- READY` rows of
  queue/router-queue.md (otherwise only visible through
  point-in-time reports — `phm queue stats` and GET /api/queue/stats,
  the Fleet Dashboard's station graph — that rate only the windows
  asked for, so a station that kept rating red or visits that kept
  parking open week after week looked like ordinary current-state
  numbers, never work). A cell — a (station|pool, name) group —
  becomes an item only while its in-window evidence reaches the
  recurring bars: 'saturated' needs the same estimateQueueStats fold
  the dashboard runs to rate the cell's rho at or above 0.9, the
  documented red band, on at least two distinct UTC days inside the
  7-day window with at least three in-window arrivals, and 'stuck'
  needs at least two distinct latest snapshots with no completedAt
  aged at least 24h at the clock spanning two distinct UTC days;
  rows count only under the writer's own contract (isQueueVisit —
  non-empty id/station/pool, finite arrivedAt, startedAt >= arrivedAt
  and completedAt >= startedAt when present — with the last appended
  snapshot per (station, pool, id) winning, the same dedup the
  journal's own compaction applies), a bounded no-follow tail read at
  twice the writer's 4 MiB compaction bound is stated as a lower
  bound when it truncates, and rows emit only for the fleet's own
  repository since the journal is this install's dispatch record and
  carries no repository column,
  and the Devin PR-review journal's recurring adverse outcomes and
  oversize condition, the per-attempt {v, key, repo, number, headSha,
  at, day, origin, outcome, reason?, status?} rows
  triggerDevinPrReviewOnce in `src/core/devin/pr-review.ts` appends to
  pr-reviews.jsonl under the devin directory of the Ashlr home on
  every `ashlr devin review` (origin 'cli') and every merge-autopilot
  advisory review (origin 'fleet') — outcome the writer's closed
  vocabulary, 'requested' always paired with exactly one terminal row
  ('triggered', 'failed' or 'quota-exhausted') since the writer
  captures `now` once per call and refusals journal nothing (otherwise
  only visible through the writer's own dedupe scans — journalRows
  inside triggerDevinPrReviewOnce and the fleetDevinReview duplicate
  check — point-in-time "have we already asked" reads that never fold
  a recurrence, so a review path whose API calls kept failing, whose
  provider quota kept exhausting, or whose requests kept orphaning
  mid-flight — a 'requested' row with no terminal sibling refuses
  'duplicate' for that PR head forever — never became work, and the
  append-only file's growth past its own 8 MiB read bound, which
  makes every trigger refuse 'unavailable', was invisible). A cell —
  a per-outcome group on 'failed', 'quota-exhausted' or
  'orphaned-request' (a 'requested' row older than an hour whose key
  has no terminal sibling among the parsed rows) — becomes an item
  only while its in-window rows reach the recurring bars of three
  across two distinct UTC days AND two distinct pull requests inside
  the 7-day window; 'requested' and 'triggered' rows are the healthy
  path and never form cells, rows count only under the writer's
  contract (v === 1, the repo#number@headSha key bounds, the owner/name
  repo pattern, a safe-integer PR number, the 40-64 hex headSha, a
  parseable `at`, the closed origin/outcome vocabularies and the
  bounded reason/status strings), a bounded no-follow tail read at
  the writer's own read bound is stated as a lower bound when it
  truncates — and truncation IS the oversize condition, since the
  file has no rotation and past the bound the writer's journalRows
  refuses every trigger, which emits its own item for the fleet's own
  repository while the outcome cells emit only for the repository the
  rows name, case-insensitively,
  and the fleet custody spawns ledger's recurring unwrapped reasons,
  the {schema, at, wrapped, engine, preflight_exit, reason?} rows
  appendCustodyRecord (src/core/run/custody-ledger.ts) appends to
  ~/.ashlr/custody/spawns.jsonl — plus its one rotated generation
  spawns.jsonl.1 — on every engine spawn runEngine makes, carrying the
  closed UnwrappedReason vocabulary decidePhantomCustody names when a
  spawn runs without `phantom exec` (otherwise only visible through
  `phm status`'s point-in-time custody summary and the receipt
  timeline's per-run window — reports someone had to run — so a fleet
  whose spawns kept missing custody for the same reason never became
  work). An (engine, reason) cell becomes an item only while its
  in-window rows reach the recurring bars of three across two distinct
  UTC days inside the 7-day window; the by-design verdicts
  self-authenticating-engine and phantom-disabled count toward spawn
  totals but never emit, rows count only under the writer's contract
  (schema 1, a parseable at, boolean wrapped, the engine shape bound,
  preflight_exit null or a bounded integer, the closed reason
  vocabulary on unwrapped rows), a bounded no-follow tail read at the
  writer's own read bound is stated as a lower bound when it
  truncates, and rows emit only for the fleet's own repository since
  the ledger describes this install's spawn machinery and carries no
  repository column, and the launch-cost probe journal's silent,
  coverage and storm cells, the fleet.launch-cost.v1 rows
  contrib/mac/launch_cost.py appends to
  <runs>/metrics/launch-cost.jsonl — the fleet's only per-attempt
  first-minute process/CPU probe and the only resource-cost evidence
  subscription lanes record, since their finish rows carry no
  cost_usd — read until now only by `phm fleet vitals`, `phm router
  outcomes` and `phm fleet router-weights`, reports that never queued
  work (launchCostBacklogItems). A silent cell becomes an item when
  the jobs ledger proves at least three distinct launches inside the
  window while the probe file yields zero in-window valid rows — the
  producer exists and is tested but nothing in the launch path invokes
  it; per-lane coverage cells become items when non-measured rows
  ('unknown'/'partial' — the probe ran but could not fully measure)
  reach the recurring bars of three rows across two distinct UTC days
  of dated evidence, a lane whose non-measured evidence is entirely
  undated emitting on attempt count instead with the unrecorded dates
  stated; and per-lane cost cells become items when measured launches
  keep crossing the feed's documented storm bar (>=100 session
  processes or >=800% of one core for the full minute) across two
  distinct UTC days. Rows count only under the producer's closed
  contract (exact schema, bounded lane/launchId identifiers,
  windowSeconds 60, the measured/partial/unknown vocabulary, metric
  figures inside their shapes — unknown rows carry none, measured rows
  require nearly-full coverage with at least 12 samples, mean CPU never
  exceeds peak); dated rows window on startedAt inside the 7-day
  window, undated rows join only by append order after the window's
  first dated row — or wholesale when the file holds no dated row at
  all, the probe-blind case — truncated tails are stated as lower
  bounds, and items emit only for the fleet's own repository since the
  probe is this install's launch machinery —
  and the knowledge-note trajectory outcome tallies' recurring adverse
  evidence, the per-note {runs, joined, outcomes?, realized?} rows
  readKnowledgeNoteOutcomes (src/core/learn/retro/knowledge-outcomes.ts)
  folds from the knowledge-runs ledger — the per-injection
  {trajectoryId, ids, at} rows recordKnowledgeRuns appends when an
  approved note reaches a fleet producer brief — against trajectory
  records, published on each approved note's `outcomes` field in the
  Lessons state (otherwise only visible inside that one API payload —
  the Verse Lessons panel renders the causal holdout `trial` line but
  not `outcomes`, and no CLI folds them — so a note whose served runs
  keep company with merges that did not hold never became work). A
  note becomes an item only while its realized adverse tally —
  reverted + regressed + followed-up, the same adverse trio the
  skill-outcome feed counts — reaches the recurring bar of three
  among its joined runs AND the note is still `approved`, the state
  that keeps it eligible for injection; pending, rejected and
  unresolvable notes emit nothing, a withheld projection (a degraded
  or truncated runs log, degraded trajectory sources) or a failed
  knowledge read emits nothing, and another repository emits nothing
  since the ledger describes this install's injection machinery —
  and the approved-knowledge consumption gap, the learn store's
  approved-note corpus (readKnowledge over knowledge.json) joined to
  the injection hits log (readKnowledgeHits over
  knowledge-hits.jsonl) — the counters every rendered
  knowledgeBlockFor/withApprovedKnowledge injection records, reaching
  until now only the Verse Lessons panel's per-note numbers, so
  approved notes that never reached a task prompt or whose recorded
  injections went quiet never became work (knowledgeServeBacklogItems).
  A never-served cell becomes an item at the population bar of
  qualifying notes — approved at least seven days with zero recorded
  hits — or for a single note approved past the thirty-day long bar,
  and a stale-served cell at its own higher bar of notes whose newest
  recorded hit is thirty-plus days old; only 'approved' notes count
  since pending was never injected by design and rejected was already
  handled, the approval clock is decidedAt falling back to createdAt
  with unparseable dates skipped and disclosed, stored and logged hits
  sum exactly as the Lessons view publishes them, a failed notes or
  hits read withholds rather than guesses, and another repository
  emits nothing since the store describes this install's lesson
  machinery —
  and the playbook-version trajectory outcome tallies' recurring
  adverse evidence, the per-version {merged, refused, reverted,
  failed, total} buckets countPlaybookOutcomes
  (src/core/playbooks/stats.ts) folds from the learn/retro
  ended-run store's playbookRef field — attached by the retro
  sweep's uses.jsonl lane:key join for fleet dispatches and by
  playbookForLaunch for cloud/Devin tasks — the same tallies `phm
  playbook show` prints per version and the playbooks API serves
  (otherwise only visible through those two surfaces — reports
  someone had to run and read — so a playbook version whose runs
  kept being reverted or failing never became work even though
  every matching launch pays the injected prompt bytes). A version
  becomes an item only at the recurring bars of three adverse runs
  (reverted + failed — the refused bucket stays reported but never
  counts, since gate-refused, owner-laned, closed and vetoed are
  gate and owner decisions, not evidence about the version)
  across two distinct UTC days inside the 7-day window AND only
  while its playbook id still resolves — built-ins are always
  live, disk playbooks only while the id remains in the store; a
  deleted playbook's history is moot, rows with malformed refs or
  unparseable endedAt never reach a cell, a retro store whose
  newest-500 bound lands wholly inside the window states its
  tallies as lower bounds, and another repository emits nothing
  since the store describes this install's procedure memory —
  and the landed-close attempt journal's recurring adverse cells, the
  {at, pr, head, outcome, reason?} rows `ashlr fleet landed-close
  --apply` appends to <runs>/queue/landed-closes.jsonl for each
  attempted close of a DIRTY bridge PR whose changed paths already
  match master, fed every applied self-tick by step 14's landed-sweep
  (landedCloseBacklogItems). Until now the ledger's only readers were
  the Verse Live home card — a last-256-KiB/24-hour view — and the
  self-tick step's aggregate closed=/planned= counts, so recurring
  per-PR `gh pr close` failures (the run stops at the first failure,
  leaving the PR at the head of every later plan), 'head-moved' skips
  (the PR's head or state keeps changing between the dirty-landed
  report and the close re-read — churn the sweeper re-plans every
  tick), 'view-failed' skips recurring across PRs (the gh read path
  degraded while the step still reports success, since skips never
  fail the sweep) and skipped rows whose reason sits outside the
  writer's {view-failed, head-moved} vocabulary never became work. A
  cell emits only at the recurring bars of three adverse rows across
  two distinct UTC days inside the 7-day window, truncated tails are
  stated as lower bounds, and items emit only for the fleet's own
  repository since the journal carries no repo column,
  and the live fleet-config audit journal's recurring per-key churn
  and off-contract rows, the {v, at, op, key, from, to, by, reason}
  fleet.config.audit.v1 rows `phm fleet config set|unset` appends to
  <runs>/queue/live-config-audit.jsonl — the runtime-dynamic layer
  above slots.json, budget-overrides.json and the pinned dispatcher's
  own lane controller (liveConfigBacklogItems). Until now the
  journal's only reader was `phm fleet config audit`'s point-in-time
  display, so a mutable key that kept being hand-retuned — lane
  bounds, the fleet hard_cap, the *.off kill switches,
  local.worker_gb, the compact.lanes.* freeze lines — or audit rows
  whose keys fell outside the writer's current mutable vocabulary
  never became work. A cell emits only at the recurring bars of three
  change rows across two distinct UTC days inside the 7-day window —
  per-key for keys in the mutable vocabulary, global for off-contract
  rows — truncated tails are stated as lower bounds, actor and reason
  text is never emitted, and items emit only for the fleet's own
  repository since the journal describes this install's config and
  carries no repo column,
  and the owner-thread delivery ledger's recurring failed deliveries,
  the {messageId, channel, state, reason?, at} rows recordDelivery
  (src/core/leader/delivery-receipts.ts) appends per fanout destination
  on every sendOwnerReply — `phm comms send-owner`, the MCP send tool,
  the leader-live notices — to <real home>/.ashlr-runs/leader/
  delivery-receipts.jsonl (deliveryReceiptsBacklogItems). Until now the
  ledger's only reader was readReceipts' point-in-time
  latest-receipt-per-channel join behind `phm comms thread`'s marks and
  the undelivered-replies read, so a channel whose deliveries kept
  failing never became work. A (channel, signal) cell emits at the
  recurring bars of three in-window 'failed' rows across two distinct
  UTC days AND two distinct message ids — a retried reply re-records
  the same send — where the signal is the fixed reason vocabulary
  (transport refusal, no transport attached, owner-policy, or
  unclassified with the recorded reason quoted bounded); the designed
  holds (KILL, comms pause, unconfigured adapters) never emit, rows
  written before the `at` stamp existed stay undated context, the read
  mirrors the writer's own bounded tail and line cap with truncation
  stated as lower bounds, and items emit only for the fleet's own
  repository since the ledger describes this install's comms and
  carries no repo column,
  and the post-run publish journal's recurring adverse cells, the
  `POSTRUN_PR <action> <job>` outcome lines contrib/mac/postrun_pr.py
  appends to <runs>/dispatchd.log per spawned publish — dispatchd's
  reap step spawns it once per finished RESULT EMPTY job whose
  worktree is ahead of origin/master, counting spawns in
  queue/run/<job>.postrun up to three ever — plus dispatchd's own
  `postrun_pr err` spawn failures (postrunBacklogItems). Until now the
  lines had no reader at all: the tick reports that scan dispatchd.log
  never fold POSTRUN_PR outcomes, and the only other surfaces (`phm
  fleet republish`, `phm fleet stranded`) are point-in-time reports
  someone had to run, so a publish path that kept failing across jobs,
  a gh PR-lookup that kept refusing, or jobs whose three-attempt budget
  burned on pre-publish skips and spawn failures with the work still
  unpublished never became work. Because the child writes
  queue/run/<job>.postrun.json on every outcome past the PR lookup —
  making any publish-step result final per job — publish failures
  aggregate globally by exception type and RESULT-prefix class while a
  job with three consumed non-terminal attempts and no terminal outcome
  emits an 'exhausted' item on its own bar; the global skip and spawn
  cells emit at the recurring bars of three adverse rows across two
  distinct UTC days inside the 7-day window, designed outcomes
  (off-switch, repo-not-allowlisted, exists, published, in-flight
  publish markers) count as context only, truncated tails are stated as
  lower bounds, recorded exception/result text is scrubbed and capped,
  and items emit only for the fleet's own repository since the journal
  describes this install's dispatch machinery and carries no repo
  column,
  and the dispatchd degradation journal's recurring failure cells, the
  `<local-ts> <msg>` lines contrib/mac/dispatchd.py's log() appends to
  <runs>/dispatchd.log from its own per-tick failure paths —
  `job_watchdog err`/`batch reap err`/`metric finish err` per-job
  sweeps, `autobackoff err`/`authbackoff err` per-lane scans, the
  autopilot disk-gate, fleet-controller plan/state and backpressure
  writes, and the repo-freshness, restock-budget, disk-maintenance and
  worktree-maintenance availability checks (dispatchdHealthBacklogItems).
  Every handler is a try/except so the tick survives and the line is
  the only trace; until now nothing folded them — the postrun feed
  reads only POSTRUN_PR on the same file, process-snapshot reads the
  state file, ready-lock reads dispatch-events.log, and SLOW/TICK
  telemetry feeds reports — so a sweep, emit, scan or write that kept
  throwing every tick looked like quiet ticks. Cells key on the
  failure kind (plus lane for the backoff scans) and emit at three
  adverse rows across two distinct UTC days inside the 7-day window;
  job-subject err lines aggregate per kind since jobs are ephemeral,
  covered-elsewhere lines are never re-counted, truncated tails are
  stated as lower bounds, recorded exception/helper text is scrubbed
  and capped, and items emit only for the fleet's own repository since
  the journal describes this install's dispatch machinery and carries
  no repo column —
  and the jobs ledger's Git-operation observations' recurring adverse
  cells, the `git_operation` rows `observeGit`/`observeGitSync`/
  `observeGitAsync` (src/core/fleet/git-observations.ts) and
  `router_git_observed` (contrib/router/lib/git_safety.sh) append to
  `metrics/jobs.jsonl` under the fleet runs directory around every
  fleet and router Git invocation — `index.lock` rows written only
  when a Git call failed on a detected index.lock, `fetch`/`push`
  rows carrying the recorded retries count, and timed
  `worktree_add`/`worktree_remove`/`fetch`/`push` rows (otherwise only
  visible through `phm fleet job-latency`'s git_contention section — a
  report someone had to run and read, so recurring Git contention
  never became work). A cell emits only at the recurring bars of three
  adverse rows across two distinct UTC days inside the 7-day window —
  replays of the same JSON receipt count once toward both recurrence and
  recorded retry totals, regardless of field order or whitespace. Distinct
  receipts can contribute even when they share a timestamp. The job latency
  report uses the same rule for timestamped Git-operation receipts in its timing,
  failure, retry, and cross-lane overlap tallies. Undated observations
  retain their per-row counts and supply no overlap evidence. For recurrence,
  index.lock cells count rows recorded `failed`, fetch/push cells
  count rows whose `retries` is a recorded positive integer, timed
  rows and clean retries are context never counted as adverse — a
  missing or unreadable ledger emits nothing, malformed lines and
  off-contract rows drop like the sibling jobs-ledger readers' own
  parse, truncated tails are stated as lower bounds, and items emit
  only for the fleet's own repository since the rows describe this
  install's hosts and lanes and carry no repository column —
  and the jobs ledger's per-phase latency totals, the phases and
  top_wastes sections of `phm fleet job-latency`
  (src/core/fleet/job-latency.ts) folded from the same lifecycle
  boundary rows in `metrics/jobs.jsonl` — queue_wait, checkout,
  model, worker, publish_wait, check_wait, ci and merge, each carrying
  measured_jobs, missing_jobs, total_seconds and the report's own
  fix_line (otherwise only visible through that report — a report
  someone had to run and read, so a fleet whose jobs kept piling
  wall time into one stage never became work). For phases bounded by PR
  events, fleet job latency and pulse merge latency withhold a sample when
  publish, CI, merge or close receipts identify conflicting PRs within the
  span. Undated PR receipts can also make the span ambiguous. A batch claim
  at either endpoint or inside the span withholds the sample. A solo claim
  follows the same rule after queue wait, with an exception for a claim
  sharing the phase's starting launch timestamp. Undated claims also withhold
  affected samples. Queue wait includes solo claims because failed attempts
  are part of the admission delay.
  A phase emits only
  when measured on at least ten job attempts and carrying at least
  six hours of recorded wait across the bounded tail — enough
  samples that the total is not one fluke and enough accumulated
  wait that the phase is a fleet-level bottleneck — with totals and
  counts quoted only as recorded, missing boundary coverage quoted
  as the report counts it, truncated tails stated as lower bounds,
  and items emitting only for the fleet's own repository since the
  phases describe this install's dispatch, checkout, model, publish,
  CI and merge path and carry no repository column —
  and the job-reissue audit ledger's recurring rescue cells, the
  {at, from, to, lane, tier, file} rows reissueJob (src/core/fleet/
  job-reissue.ts) appends to queue/job-reissues.jsonl under the fleet
  runs directory for POST /api/verse/outcomes/fleet-reissue and the
  Fleet Outcomes pane's Reissue button — one per successful re-drop of
  a finished job's prompt under the next <stem>R<n> id, published as
  RQ-PHX-<to> under leader/drop/<lane>/ (otherwise only visible as
  unrelated R-suffix generations scattered across jobs.jsonl — the
  ledger had no reader at all, so a job family that kept needing
  manual rescue never became work). A family emits only at the
  recurring bars of two rescue rows across two distinct UTC days
  inside the 7-day window, a wave cell emits only at three distinct
  rescued families across two days, lane/tier tallies ride inside the
  prompts while the local `file` path is never quoted, a missing or
  unreadable ledger emits nothing, malformed lines and off-contract
  ids drop like the sibling queue-ledger readers' own parse, whether a
  rescue landed is left to the RQ-PHX-<to> generations' own jobs.jsonl
  rows rather than claimed, truncated tails are stated as lower
  bounds, and items emit only for the fleet's own repository since
  the ledger is this install's rescue record and carries no
  repository column —
  and the session-handoff checkpoint journals' recurring failover
  pressure, stranded open state and unreadable files, the
  session-handoff.v1 revision records checkpointSession atomically
  rewrites to <runs>/handffs/<job>.jsonl on every `phm checkpoint
  handoff save` — rate-limit, quota-exhausted and budget signals
  beside plain checkpoints and completions (otherwise only visible
  through `phm checkpoint handoff list|show`,
  `ashlr fleet session-handoffs list|show`, the
  fleet_session_handoffs MCP tool, unified-inbox, bus-status and
  bus-work-mine — point-in-time surfaces answering what one
  checkpoint says now, never what keeps happening). A (lane, signal)
  cell becomes an item while its handoffPressure revisions — the
  fleet's own failover verdict — span enough distinct UTC days
  inside the 7-day window, a lane's stranded cell becomes an item
  while distinct jobs' latest open revisions sit past
  planSessionResume's 24-hour expiry, unreadable journals become one
  item at the recurring count, journals are read under the same
  validation `show` applies, truncated scans are stated as lower
  bounds, and items emit only for the fleet's own repository since
  the journals describe this install's session machinery —
  and the route shadow journal's recurring adverse divergence
  cells, the advisory route.shadow.v1 records `phm route shadow
  eval --record` and the daemon's route-shadow-eval-sync off-tick
  job append to metrics/route.shadow.jsonl under the
  fleet runs directory through recordShadowPolicyDecision
  (src/core/router/shadow-policy.ts) — the live router's pick next
  to the named policy's pick per evaluation,
  always dispatched:false. Until now the journal's only readers
  were `phm route shadow report` and the shadow_comparison inside
  `phm route explain` — reports someone had to run — so a
  (policy, repo, task_class, work_class) cell where a registered
  shadow policy kept disagreeing with live and the live lane's
  resolved picks kept failing never became
  work. A cell emits only at the recurring bars of supported
  disagreements across distinct UTC days inside the 7-day window
  with resolved live failures at the adverse bar — at least two
  failures and at least half of the cell's resolved disagreed
  outcomes — where disagreement is recomputed
  live_lane !== shadow_lane like the report (the stored flag is
  never trusted), insufficient_support and no_candidates rows
  never count, the outcome join reads the canonical
  readRouterOutcomes projection only once a cell is already
  recurring on disagreements and days, the shadow pick's own
  outcome stays counterfactual and unobserved, truncated tails
  are stated as lower bounds, and items emit only for the fleet's
  own repository since the journal describes this install's
  routing —
  and the scheduled disk-maintenance journals' recurring adverse
  run verdicts, the pretty-printed disk-maint.v1 documents
  `phm disk-maint schedule --install`'s units append to
  ~/.ashlr/logs/disk-maint.jsonl (daily, all classes) and
  disk-maint-worktrees.jsonl (every 30 minutes, worktree classes
  only) — applied runs' per-class failures, jobsSource reads of
  'missing'/'degraded', worktree protectReasons on the
  evidence-unknown family and report-only reclaimAdvice verdicts
  of 'insufficient' (otherwise only visible through the units' own
  log files and a hand-run `phm disk-maint --json` — the standing
  mitigation's recorded outcomes never became work). A cell becomes
  an item while its adverse documents span enough distinct UTC
  days inside the 7-day window measured on the documents' own
  generatedAt — per class for apply failures, per state for the
  jobs source, per worktree class and reason for evidence-unknown
  protects, per unit for the advice verdict; malformed documents,
  torn mid-writes, stray stderr lines, exact replays and truncated
  tails count as coverage, and items emit only for the fleet's own
  repository since the journals describe this install's host and
  maintenance policy and carry no repo column — and the research
  intake's two stages no cadence consumes, the fleet mirror's
  docs/research corpus read against the runs dir's retained
  queue/router-queue.md window: TOPICS.md's declared DRIVER-3 topics
  with zero recorded RQ-RESEARCH- job ids (the
  restockQueue/generateResearchLines seam's only caller is the
  reviewed `phm fleet research-restock` gate — nothing runs it on a
  cadence) and digest `## Proposals` bullets that
  planResearchDigest admits against the queue and shipped corpora
  today (the research-digest review gate installs no timer and
  dispatches nothing) — otherwise only visible by reading the mirror
  and queue by hand, so a designed research-work supply can starve
  unremarked. Degraded corpora yield no items, truncated tails are
  stated as lower bounds, and items emit only for the fleet's own
  repository since the corpus describes this install's phantom
  checkout — and the regression-test supply seam's dormancy, the
  DRIVER-3 restockTestQueue/generateTestSupply pair that mints
  RQ-TESTSUPPLY- P1 missing-case batches behind the reviewed
  `phm fleet test-supply` gate, which now has one candidate producer
  (--emit-candidates covers the vitest todo-declaration class) but no
  producer for the other evidence classes and no scheduled consumer,
  read against the runs dir's retained queue/router-queue.md window:
  zero recorded RQ-TESTSUPPLY- job ids means the designed supply never
  queued work, otherwise only visible by reading the seam's source and
  the queue by hand. A degraded queue yields no items, a truncated tail is
  stated as a lower bound, and the item emits only for the fleet's own
  repository since the runs dir describes this install's phantom
  checkout.
  Fleet, nightly, policy, local-gate, gate-latency, pass^k, friction, tick-health,
  daemon-activity, automerge-canary, credit-release, cross-review, empty-tag, post-merge, ci-rerun, lost-launch,
  claude-recovery, memory-pressure, fleet-controller, skill-outcome, skill-jobs, precheck-skip,
  source-yield, gateway-shadow, recheck, stuck-job, stray-stop, lesson-trial,
  work-market, dupcheck, improve-outcome, typed-route, branch-gardener,
  reward, job-control, usage-gap, runtime-journal, generator-yield,
  incident-gate, jev-decisions, worktree-reap, gap-proposal,
  recut-loop, judge-verdicts, disk-pressure, devin-autoland, host-load,
  audit-trail, desktop-console, fleet-self-tick, repair-handoff,
  catalog-refresh, mcp-gateway, routines, rate-limit, queue-visit,
  devin-review, custody, launch-cost, knowledge-outcome, knowledge-serve, playbook-outcome, landed-close, live-config, delivery-receipts, postrun, git-contention, job-latency, job-reissue, route-shadow, producer-maintenance, session-handoff, session-lease, disk-maintenance, self-tick-log, batch-tuning, batch-lifecycle, research-intake and test-supply items carry priority 3;
  and the typed-routing observation journal's recurring failures, the
  dispatcher's per-tick `phm route decide` samples journaled to
  `metrics/route.explain.jsonl` under the fleet runs directory (otherwise
  only visible through `phm route explain`'s typed_decisions digest, a
  report someone had to run). An 'unavailable' service cell becomes an
  item while unavailable samples reach the recurring bar inside the
  7-day window AND outnumber the window's observed picks — the signature
  of a dark typed-routing service — and each degraded reason code
  (schema-invalid, schema-retry, backend-unavailable, deadline,
  deterministic-fallback) becomes an item at the same recurring bar on
  observed decisions; healthy state codes like no-candidates and
  admission-blocked never emit, rows count only under the same producer
  contract the digest validates, and a missing or unreadable journal
  emits nothing.
  catalog-refresh, mcp-gateway and source-heal items carry priority 3;
  fleet items name the fleet repo label in the prompt, nightly items keep the
  proposal's advisory framing and name the evidence record ids to
  inspect, policy items keep the suggestion's advisory framing and name
  the jobs-ledger evidence references — they emit only for the fleet's
  own repository, since the advice describes this repo's lanes, models
  and tiers — and local-gate items name the gate ledger and keep the
  find-the-gate-or-the-worker-output framing, emitting only for the
  fleet's own repository since the gate is this repo's machinery, and
  gate-latency items name the same ledger's timing fields and keep the
  find-where-the-time-goes framing under the same fleet-repo gate.
  Pass^k items name the alerts journal and keep the reproduce-with-
  `phm eval passk` framing, emitting only for the fleet's own repository
  since the eval machinery is this repo's. Friction items name the fold's
  sources and keep the find-the-machinery-or-queue-path framing, emitting
  only for the fleet's own repository since the drag is this repo's
  dispatch, queue and lane machinery. Tick-health items name the state
  ledger and keep the inspect-the-phase-deadlines framing, emitting only
  for the fleet's own repository since the daemon is this install's
  machinery. Credit-release items name the daemon state ledger and the
  post-merge-credit sweep, keep the find-why-the-release-funnel-keeps-
  failing-closed framing — a degraded ledger, witness producer or
  eligibility path this repository owns versus a designed hold or the
  ops gate — and emit only for the fleet's own repository since the
  sweep is this install's machinery. Producer-maintenance items name the
  daemon state ledger and the proposal-repair pass's recorded fields,
  keep the find-which-ledger-or-lock-keeps-failing framing per cell —
  inbox, dispatch source, handoff journal, compaction, lifecycle, prune,
  reservations, reslice parents or the learning sweep — and emit only
  for the fleet's own repository since the repair machinery is this
  install's. Cross-review items name the review
  journal and keep the find-why-review-keeps-failing framing, emitting
  only when a review row's recorded repository matches the discovery
  target — findings on another repository's pull requests never land on
  this one. Empty-tag items name the tag and jobs ledgers and keep the
  find-the-tag-vocabulary-or-the-sync framing, emitting only for the
  fleet's own repository since the tag machinery is this repo's.
  Post-merge items name the observation and jobs ledgers and the
  eval-report fold, keep the find-why-merges-keep-not-holding framing,
  and emit lane and tier cells only for the fleet's own repository while
  repo cells emit only for the repository the fold recorded. Ci-rerun
  items name the rerun journal and the `phm ci reruns`/`phm ci baseline`
  commands, keep the find-which-side-is-wrong framing for fail verdicts
  and the find-why-the-calls-error framing for call failures, and emit
  only when a journal row's recorded repository matches the discovery
  target. Lost-launch items name the jobs-lost report and the runs-dir
  evidence, keep the find-which-side-owns-the-cause framing — pinned ops
  machinery versus the queue/job lifecycle this repository owns — and
  emit only for the fleet's own repository since the launch machinery is
  this install's. Claude-recovery items name the jobs ledger and the
  claude-recoveries state file, keep the find-which-side-owns-the-cause
  framing — a lane or job-spec defect this repository owns versus pinned
  ops machinery or host state — and emit only for the fleet's own
  repository since the recovery machinery is this install's
  dispatcher. Memory-pressure items name the swapout-rate ledger,
  `phm fleet vitals` and the lane-memory-pressure throttle, keep the
  find-what-is-holding-the-memory framing for recorded pressure and the
  retune-the-unmeasured-guard-constants framing for withheld raises —
  with the same owner-side no-change escape — and emit only for the
  fleet's own repository since the evidence describes this install's
  host and fleet machinery. Disk-pressure items name the two sample
  files, `phm host disk`, the digest's disk_low warning and the
  worktree/reap surfaces, keep the
  find-what-is-consuming-the-disk framing for below-freeze hours and
  the find-the-sustained-burn framing for runway hours — with the same
  owner-side no-change escape — and emit only for the fleet's own
  repository since the samples describe this install's host.
  Fleet-controller items name the controller
  ledger, `phm fleet admission --details` and the pinned
  contrib/mac machinery boundary, keep the find-why-the-controller-keeps-
  doing-this framing per cell — dead readings, mis-tuned or mis-firing
  shed bands, broken hold attribution, a blind merge feed, an
  unmeasured quality cohort — and emit only for the fleet's own
  repository since the ledger describes this install's dispatcher.
  Skill-outcome items name the
  trajectory-learning projection, the skill-use and card ledgers and
  the `phm skills list --outcomes` report, keep the
  association-not-causation framing — shadow selections never steered
  those runs — with the same owner-side no-change escape for a card
  withdrawal, which is a host-signed ledger act, and emit only for the
  fleet's own repository since the learned-skill machinery is this
  repo's. Precheck-skip items name the skip ledger and the
  `phm fleet parked`/`phm fleet queue`
  folds, keep the find-which-producer-keeps-minting-or-resurrecting-
  finished-work framing — pinned contrib/mac precheck machinery
  versus the queue producers and dedup this repository owns — and
  emit only for the fleet's own repository since the ledger records
  this install's dispatch skips and carries no repository column.
  Source-yield items name the yield-by fold, the jobs and
  router-queue ledgers and the `phm jobs yield --by source` /
  `phm jobs producers` reports, keep the association-not-causation
  framing — a bad yield may be misrouting, starvation or host state,
  not a broken producer — with the same owner-side no-change escape,
  and emit only for the fleet's own repository since the producers are
  this install's machinery. Gateway-shadow items name the shadow journal,
  the CONTRACT-M334 exit criteria and the gateway/legacy routing modules,
  keep the find-which-side-is-wrong framing — a missing gateway guard
  versus an over-blocking legacy path — with the same owner-side
  no-change escape when shadow is off or the gateway already flipped,
  and emit only for the fleet's own repository since the shadow covers
  this install's dispatches and carries no repository column. Recheck
  items name the verdict log, the
  `phm fleet recheck-record` verb and the self-tick recheck-record
  step, keep the find-why-the-fleet's-own-verification-keeps-failing
  framing — a degraded evidence path versus a positively identified gap
  this repository owns — and emit only for the fleet's own repository
  since the recheck verifies this install's claimed state. Stuck-job
  items name the two reaper ledgers, `phm jobs stuck` and the pinned
  contrib/mac machinery boundary, keep the find-which-side-owns-the-cause
  framing per class — the launch→reap handoff dropping finish evidence
  versus jobs hanging past the stuck bar — with the same owner-side
  no-change escape, and emit only for the fleet's own repository since
  the reaper is this install's machinery. Stray-stop
  items name the stray-stops ledger, `phm fleet stray-slots` and the
  pinned contrib/mac machinery boundary, keep the
  find-where-finished-jobs-leak-processes framing — the finish
  lifecycle and queue/marker protocol's consumers this repository owns
  versus the pinned dispatcher and launcher — quoting the recorded
  signalled/already-gone result mix, with the same owner-side
  no-change escape, and emit only for the fleet's own repository since
  the reaper is this install's machinery. Lesson-trial
  items name the holdout trial, the `phm improve lessons` report and the
  cloud task store, keep the find-why-served-runs-land-worse framing —
  scope matching or injection assembly in learn/retro/inject.ts, the
  retro suggestion pipeline, or a biased arm assignment or landing fold —
  with the same owner-side no-change escape, since approving, editing or
  rejecting a lesson note is a Verse act only the owner takes, and emit
  only for the fleet's own repository since the trial covers this
  install's cloud runs. Work-market items name the market journal,
  `phm fleet unfed` and the pinned contrib/mac machinery boundary, keep
  the find-why-capacity-keeps-going-unused-or-jobs-keep-failing-
  requirements framing per cell — stale lane advertisements versus
  drifting queue specs and hint vocabulary, mechanical rejection codes
  excluded — with the same owner-side no-change escape, and emit only
  for the fleet's own repository since the journal describes this
  install's dispatcher and carries no repository column. Dupcheck items
  name the dupcheck ledger, the dupcheck stats report and the gate
  module src/core/queue/dupcheck.ts, keep the
  find-which-side-owns-the-miss framing per cell — gate recall versus
  producers minting already-done work — with the same owner-side
  no-change escape, and emit only for the fleet's own repository since
  the gate is this repo's machinery and the ledger carries no
  repository column. Improve-outcome items name the outcome ledger,
  the `phm improve outcomes` report and the measure/promote/observe
  verbs, keep the find-which-pipeline-stage-is-failing framing per
  signal — an unscheduled measurement stage, a broken metric-runner
  contract, intake shipping work that fails its own declared metric,
  or championed changes that do not hold — and emit only for the
  fleet's own repository since the verbs and scheduler sync are this
  repo's machinery. Branch-gardener items name the audit journal, the
  gardener script and its docs, keep the per-bucket framing — triage
  the persistently flagged branches, find why the atomic deletes keep
  failing, find which evidence source keeps the audits erroring — with
  the same owner-side no-change escape, and emit only when a journal
  row's recorded repository matches the discovery target, since each
  audited remote owns its own branch namespace. Generator-yield items
  name the generation journal, the generator yield report and the
  queue-autofill refusal checks, keep the
  which-side-owns-the-refusals framing per cell — candidate sources
  minting work the fleet already refuses versus refusal checks or
  capability/stop-verdict vocabulary drift — with the same owner-side
  no-change escape, and emit only for the fleet's own repository
  since the journal describes this install's queue intake and carries
  no repository column. Incident-gate items name the decision ledger,
  `src/cli/fleet-incident-gate.ts` and the mining sources, keep
  the find-why-the-class-keeps-recurring-or-the-tightening-keeps-
  failing framing per bucket — an unfixed lane, credential, quota,
  test or merge cause versus a broken apply path (slots.json or
  runs-dir writability, the repo-hold store, the KILL switch) — with
  the same owner-side no-change escape, and emit lane-error cells only
  for the fleet's own repository while repo-scoped cells match the
  discovery target's owner/repo exactly. Jev items name the decision
  ledger, `phm jev status`, and the decide registry, ledger and call
  sites, keep the which-side-is-losing framing per kind — miscalibrated
  thresholds or drifting question maps and interpret functions versus
  a degraded TypeSafe provider path versus owner-side key, quota or
  budget state — with the same owner-side no-change escape for a kind
  that legitimately falls back by design, and emit only for the fleet's
  own repository since the ledger is this install's decision record and
  carries no repository column. Worktree-reap items name the reap
  journal, `phm worktrees --reap --status` and the pinned contrib/mac
  machinery boundary, keep the find-why-removals-keep-failing-or-
  worktrees-keep-stranding framing per kind — a broken removal path,
  unsafe paths the minting side should never produce, unpushed commits
  the publish path dropped, or dirty worktrees the finish path left —
  with the same owner-side no-change escape, and emit only for the
  fleet's own repository since the reap is this install's machinery.
  Gap-proposal items name the proposal
  journal, `phm jobs gaps`, the `phm jobs yield`/`phm jobs empty`
  folds and the gap extraction and dedupe sources, keep the
  find-why-this-gap-keeps-coming-back-unsatisfied framing per gap id —
  gap extraction minting work master already has versus failed or
  aborted attempts versus launches that never happened versus a dedupe
  leg that cannot see the landing — with the same owner-side
  no-change escape for legitimate re-discovery of a recurring gap, and
  emit only for the fleet's own repository since the proposer and its
  dedupe are this install's machinery. Judge items name the
  judge-trace ledger, `phm fleet judge-traces`,
  `phm fleet judge-health` and the judgeProposal call site in
  src/core/fleet/manager.ts, keep the find-which-side-is-wrong
  framing — a miscalibrated verdict, rubric or engine-resolution
  drift versus rejections that trace to pipeline gates orthogonal to
  judge quality — with the same owner-side no-change escape for a
  retired engine, a rolled-forward window or healthy judge-health
  evidence, and emit only for the fleet's own repository since the
  ledger records this install's merge-path verdicts and carries no
  repository column. Devin-autoland items name the decision journal,
  `phm devin autoland`, the landings ledger and the Devin land path in
  src/core/devin/, keep the find-which-side-is-failing framing per
  class — the fork-only publish path, merge-base or bundle handling
  versus gh close/auth versus terminate/archive versus the attachment
  contract versus Devin API or identity state — with the same
  owner-side no-change escape for transient outages, deliberate pause
  or key scope only Mason can change, and emit only for the fleet's
  own repository since the journal records this install's passes and
  carries no repository column. Host-load items name the history
  journal, `phm host load --history`, the digest and pulse warnings
  and the takeLoadSnapshot writer in src/core/fleet/load-history.ts,
  keep the find-what-is-loading-the-host framing — recurring fleet
  jobs or model-server dominance meaning this fleet's own parallelism,
  worker footprints or model-server concurrency versus owner-side
  apps and pinned ops machinery — with the same owner-side no-change
  escape for a rolled-forward window or pinned caps, and emit only
  for the fleet's own repository since the journal records this
  install's host and carries no repository column. Audit-trail items
  name the audit journal, `ashlr audit`, `src/core/sandbox/audit.ts`
  and the action's call sites under src/, keep the
  deliberate-hold-versus-misfire framing for refusals and the
  find-which-call-path-is-failing framing for errors, with the same
  owner-side no-change escape for a correctly configured hold, a
  rolled-forward window or pinned ops machinery, and emit only for
  the fleet's own repository since the journal records this
  install's actions and carries no repository column. Desktop-console
  items name the crash journal,
  `src/core/verse/desktop-error-report.ts` and the reporting call
  sites under src/web-ui, keep the find-the-throwing-surface framing —
  the surface's error boundary catching a recurring fault versus a
  crash a restart or deploy already fixed — with the same owner-side
  no-change escape for a rolled-forward window or pinned ops
  machinery, and emit only for the fleet's own repository since the
  journal records this install's console and carries no repository
  column. Repair-handoff items name the two journals,
  readRepairHandoffs and the daemon loop's repair wiring in
  src/core/fleet and src/core/daemon, keep the
  producer-quality-versus-repair-coverage-versus-correctly-blocked
  framing per outcome cell — the proposal pipeline and work-item
  scoping that feeds unworkable parents, the reslice and capture
  repair treatments, or gate thresholds that misfire — with the same
  owner-side no-change escape for legitimately unworkable items,
  pinned ops machinery or a rolled-forward window, and emit only for
  the fleet's own repository or a checkout whose canonical path ends
  in the discovery target's repository name, since the journals
  record this install's repair handoffs. Catalog-refresh items name the
  report series, refreshCatalog and the catalog-schedule unit, keep the
  which-side-is-wrong framing per cell — a missing or moved provider
  CLI, a changed help or listing format the extract patterns no longer
  match, or a hung endpoint versus a stale catalog entry, a pattern
  rule hand-edited into a shape the validator rejects, or a model the
  owner intentionally keeps — with the same owner-side no-change escape
  for a missing login, billing or host state only the owner can fix,
  pinned ops machinery or a rolled-forward window, and emit only for
  the fleet's own repository since the reports record this install's
  router catalog and carry no repository column. MCP-gateway items
  name the activity journal, `src/core/gateway-sessions.ts`,
  `src/core/mcp-gateway.ts`, `src/core/mcp-gateway-policy.ts` and the
  policy file the verdict does not record, keep the
  stale-policy-versus-caller-behavior framing per verdict — a rule
  left refusing work the fleet now needs, ask_before_every_change
  broader than the read-tool list intends, approval gates nobody
  clears, or revoked sessions still serving calls — with the same
  owner-side no-change escape for owner-pinned policy, foreign
  callers, pinned ops machinery or a rolled-forward window, and emit
  only for the fleet's own repository since the journal records this
  install's gateway and carries no repository column — and the desktop
  friction-flag journal's reported surfaces, the per-flag rows the
  console's Improve this screen action's Just flag it choice appends to
  `~/.ashlr/router/feedback.jsonl` through `enqueueFrictionFlag` in
  `src/core/verse/feedback-queue.ts` (otherwise write-only evidence:
  `contrib/router/queue-writer.mjs` only re-exports the writer and
  nothing else read the file, so every report a user filed sat
  unopened). A surface becomes an item while it has at least one
  on-contract row in the retained tail — a deliberate authenticated
  human report needs no machine-telemetry recurrence bar, and flags
  carry no expiry so the fold covers every retained row — with
  descriptions scrubbed, deduped, capped and quoted inside a DATA
  fence. Routine items
  name the attempt journal, `phm routines status` and
  `src/core/routines/scheduler.ts`, keep the
  routine-definition-versus-executor-versus-operator-config framing
  per cell — a classify() gap, an executor adapter or eligibility bug
  this repository owns versus routines.yaml definitions, credentials,
  billing and provider-side quota only the owner can fix — with the
  same owner-side no-change escape, and emit only for the fleet's own
  repository since the journal describes this install's schedules and
  executors and carries no repository column. Rate-limit items name
  the rate-limit journal,
  `src/core/fabric/claude-rate-limit-event.ts` and
  `src/core/fabric/resource-monitor.ts`, keep the
  provider-window-versus-seat-spread-versus-plan-cap framing per
  tier — too many concurrent Claude runs on one account, the budget
  policy scheduling work into an already-exhausted window, demand
  genuinely growing toward the cap, or the provider plan's own
  window limit only the owner can change — with the same owner-side
  no-change escape for a rolled-forward window, a planned burst or
  owner-pinned plan limits, and emit only for the fleet's own
  repository since the journal describes this install's Claude runs
  and carries no repository column. Queue-visit items name the
  visits journal, `src/core/queue/visit-sync.ts`,
  `src/core/queue/stats.ts` and the `phm queue stats` / Fleet
  Dashboard station-graph readers, keep the
  capacity-versus-arrival-versus-parked-work framing per cell — a
  station whose service rate is genuinely the binding constraint
  (worker concurrency, CI runner capacity, publisher or merge
  throughput), a lane absorbing work shaped for other lanes, or
  visits parked because the boundary that should close the dwell is
  never recorded upstream — with the same owner-side no-change escape
  for deliberately held jobs (KILL, park, foreign-owner rows), a
  planned capacity push the later days recovered from, or a producer
  that stopped feeding leaving stale residue, and emit only for the
  fleet's own repository since the journal is this install's dispatch
  record and carries no repository column. Devin-review items name the
  review journal, `src/core/devin/pr-review.ts`,
  `src/core/devin/client.ts` and `src/core/devin/weekly-capacity.ts`,
  keep the find-why-the-review-path-keeps-failing framing per outcome
  cell — a client timeout or retry gap versus a Devin-side incident,
  provider quota only Mason's plan can raise versus review volume the
  capacity gate should have refused earlier, or host instability
  orphaning requests mid-flight versus a dedupe that treats a stale
  unresolved request as permanently 'duplicate' — with the same
  owner-side no-change escape for a transient incident, a rolled-
  forward window or pinned ops machinery, and emit outcome cells only
  for the repository the rows name while the journal-oversize item —
  the file-level condition with no repo attribution — emits only for
  the fleet's own repository. Custody items name the
  custody spawns ledger, `src/core/run/custody-ledger.ts`,
  `src/core/run/phantom-custody.ts` and the `phm status` custody
  summary, keep the find-why-spawns-keep-missing-custody framing per
  cell — init coverage, the pending worktree source binding, a
  preflight check or a classification gap this repository owns versus
  owner-side install state, config and posture — quoting the recorded
  wrapped share of the engine's in-window spawns, with the same
  owner-side no-change escape, and emit only for the fleet's own
  repository since the ledger describes this install's spawn machinery
  and carries no repository column. Git-contention items name the
  jobs-ledger git_operation rows, `phm fleet job-latency`'s
  git_contention fold and the observation wrappers in
  src/core/fleet/git-observations.ts, keep the
  find-what-serializes-or-wedges-fleet-git framing per cell — fleet
  Git call patterns, worktree lifecycle serialization or a missing
  lock-retry posture this repository owns versus pinned contrib/mac
  machinery, host Git or AV/indexing state only the owner can fix —
  quoting recorded lanes, host and day counts without hostnames, with
  the same owner-side no-change escape, and emit only for the fleet's
  own repository since the rows describe this install's hosts and
  lanes. Job-latency items name the jobs-ledger lifecycle boundary
  rows, `phm fleet job-latency`'s phases/top_wastes fold and the
  per-phase ownership map in src/core/improve/job-latency-backlog.ts,
  keep the find-where-this-stage's-wall-time-concentrates framing per
  phase — dispatch admission, worktree checkout, model execution,
  publish, the CI critical path or merge-queue dwell this repository
  owns versus pinned contrib/mac machinery, the .github/workflows
  files, host capacity or owner-side state only the owner can fix —
  quoting the report's own fix_line and the recorded totals, counts
  and mean wait, with the same owner-side no-change escape, and emit
  only for the fleet's own repository since the phases describe this
  install's job lifecycle and carry no repository column —
  and the session-pool lease-loss cells, the fleet.session-pool.v1
  lifecycle rows `phm fleet session run --runner` appends to
  metrics/jobs.jsonl whose finish outcome 'lease-expiry' records a
  pool ending with a task still in flight — abort or held stop, lost
  claim lease, task timeout, refused completion or executor error —
  after which the claim requeues at expiry and the work can run twice
  (the rows the router outcome fold excludes from attribution and
  slot-yield, lane-adapt and outcome-metrics read only for their own
  metrics — recurring mid-task lease loss never became work). A pool
  cell becomes an item at the recurring bars of expiry finishes
  across distinct UTC days holding a material share of recorded
  finishes, a per-job cell at the same job's own recurrence bars
  (`ready:<job>:<attempt>` normalized to the logical job — a poison
  pill whose attempts keep dying unresolved), quoting recorded
  sessions, launches, finishes and expiry counts with truncated
  tails stated as lower bounds, keeping the find-which-pool-path-
  ended-the-task-unresolved framing — session-pool policy and
  fencing, host rpc verbs, node claim leases or the session runner
  this repository owns versus host sleep, pinned contrib/mac
  machinery or node hardware only the owner can fix — with the same
  owner-side no-change escape, and emitting only for the fleet's own
  repository since the rows describe this install's node-pool
  session machinery and carry no repository column —
  and the fleet scorecard history journal's sustained week-over-week
  regressions, the ScorecardSnapshotRecord lines appendScorecardSnapshot
  writes to ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — one '7d' and
  one '30d' computeFleetScorecard snapshot per daily
  snapshotScorecardIfDue pass driven by the daemon's self-improvement
  off-tick cadence or a served fleet-history view (otherwise only visible through
  readScorecardTrend's Growth
  snapshotScorecardIfDue pass — driven by the resident daemon's
  scorecard-snapshot off-tick job on the self-improvement cadence and,
  while the Verse fleet-history service is up, by its hourly
  demand-driven maintenance (otherwise only visible through readScorecardTrend's Growth
  charts and the fleet-history API — trend surfaces answering what the
  scorecard looks like now, never what kept getting worse). A
  (window, signal) cell becomes an item when the window's newest
  snapshot sits inside the freshness bound, a same-window snapshot at
  least 7 days older supplies the baseline, both endpoints' section
  source reads were healthy and complete at snapshot time, and the
  recorded values cross the signal's own bar — realized merges at
  least halved against a >=5 baseline, the newest persisted eval
  resolve rate down >=10 points to <=70% of the prior on >=20-task
  reports, cost per merged change up >=50%
  from a positive baseline or recorded tokens per realized merge
  (cost.totalTokensIn/totalTokensOut over cost.mergedChanges) up
  >=50% on >=3-merge endpoints, proposals filed or rejection lessons
  written stalled at zero against theirs, judge calls stalled at zero
  while the newest endpoint still filed >=3 proposals, judge failure
  rate up >=15 points to >=25% on >=10-call endpoints, zero real
  judge verdicts on >=10-call endpoints against a verdict-landing
  prior, judge failure mixes whose >=70%-dominant class flipped
  between parse and network on >=10-call, >=5-failure endpoints,
  dispatch-to-verdict median latency doubled past 4h on >=8-pair
  endpoints, the
  partial-capture proposal share up >=20 points to >=40%, per-job
  recorded memory footprint (RSS·hours per memory-accounted job) up
  >=50% on >=5-job endpoints, or recorded merges per GB·hour of job
  memory (memory.impactPerGbHour — realized merges among
  memory-accounted jobs over recorded RSS·hours) down >=33% to <=2/3
  of the prior on >=5-job endpoints with >=3 prior recorded merges,
  or verified skill-card writes
  ('skill-library:written' decision rows) stalled at zero against a
  >=1 prior-window baseline; the cost section's own capped flag
  emits when the newest endpoint records the per-proposal join
  bound was hit — its degraded sourceQuality is the evidence, so
  the healthy+complete gate that guards the numeric reads cannot
  apply to the flag itself; the capability section's own recorded
  availability flag emits when the newest endpoint records state
  'unavailable' where the baseline endpoint recorded 'observed' —
  the eval report store's 'missing' shape (no persisted swe-bench
  report) or 'degraded' shape (the eval directory read threw,
  'eval-report-read-error') — quoting both endpoints' state, the
  newest sourceQuality.sourceState and recorded reason and the
  prior's last persisted report, read directly off the section
  body since the unavailable shape's degraded or missing
  sourceQuality is the evidence the healthy+complete gate cannot
  apply to, while capability-resolve-drop and every numeric
  capability read go dark for as long as the section stays down;
  the snapshot's byEngine split folds the
  same endpoint comparison per (engine, model) cell — a lane that
  recorded >=3 realized merges at the baseline, kept >=3 dispatches
  coming and recorded zero realized merges at the newest endpoint
  (engine-merge-stall), or whose cost per realized merge rose >=50%
  with >=3 merges on both endpoints (engine-cost-rise), or whose
  recorded tokens per realized merge (the cell's tokensIn+tokensOut
  over its realized merges) rose >=50% from a positive baseline with
  >=3 merges on both endpoints (engine-token-spend-rise — the
  per-lane read of the subscription-seat token axis a no-USD lane's
  flat cost-per-merge cannot show) — each cell
  emitting its own hash-suffixed item naming the engine and model so
  a second regressing lane still becomes work, at most 3 offenders
  per (window, signal); a frozen
  journal, degraded endpoints, thin series and improving moves emit
  nothing, degraded reads are stated inside the prompts, and items
  emit only for the fleet's own repository since the journal describes
  this install's fleet scorecard. Disk-maintenance items name the two scheduled
  journals and the `phm disk-maint [--apply] --json` reports they
  record, keep the
  find-why-the-mitigation-keeps-failing framing per cell — the
  removal path inside applyDiskMaint, the jobs-ledger read bound or
  path resolution, the failing evidence read behind an
  evidence-unknown protect, or the reclaim shortlist's coverage of
  the 150 GB target — with the same owner-side no-change escape, and
  emit only for the fleet's own repository since the journals
  describe this install's host and carry no repository column —
  and the retro sweep outcome journal's recurring source failures,
  the learn.retro-sweep.v1 rows recordRetroSweep appends to
  ~/.ashlr/learn/retro-sweeps.jsonl at the end of every completed
  runSweep — {sweptAt, created, candidates, modelRefined,
  unavailable} (otherwise the outcome reached only the POST
  /api/verse/learning/lessons/sweep response, since the hourly
  sweep-timer and the stale-GET kick discard the result and
  retro-sweep.json keeps cursors only, so a sweep whose sources kept
  failing produced created:0 with a fresh sweptAt — indistinguishable
  from a quiet window — and the learning pipeline could stall
  silently forever). A source cell becomes an item while in-window
  completed sweep rows carrying it in their unavailable list span
  enough distinct UTC days inside the 7-day window, partial-evidence
  labels (execution-feedback-partial, execution-proposal-join)
  count as degradation the sweep itself flags, missing or degraded
  journals and off-vocabulary rows emit nothing, a truncated tail
  read is stated as a lower bound, and items emit only for the
  fleet's own repository since the journal describes this install's
  learning machinery — and the nightly retro run journal's recurring
  adverse outcomes, the learn.nightly-retro.v1 rows
  recordNightlyRetroRun appends to ~/.ashlr/learn/nightly-retro.jsonl
  per terminal runNightlyRetro attempt — 'completed' carrying the
  mined jobs/reviews/proposals counts, 'unavailable' or 'busy'
  carrying none — whose {status, jobs, reviews, proposals} result
  otherwise reached only the sweep timer's onNightly observability
  callback, which production never wires, so a due night that threw
  inside the state transaction returned 'unavailable' with the same
  empty counts a quiet night carries and retried silently forever,
  stalling the priors/lessons/proposals mining
  (~/.ashlr/learn/retro-proposals.json) with no surface. An
  adverse-status cell becomes an item while in-window journaled rows
  carrying it span enough distinct UTC days inside the 7-day window —
  'completed' is the healthy baseline the prompts quote, never
  evidence; routine gate outcomes ('disabled', 'not-due') write no
  row; missing or degraded journals and off-contract rows emit
  nothing; a truncated tail read is stated as a lower bound; and
  items emit only for the fleet's own repository since the journal
  describes this install's learning machinery — and the planner-pass
  stream's recurring per-executor failures, the LEADER rows of
  queue/dispatch-events.log (falling back to dispatch-events.log)
  that the planner-tick pass's runPlannerPass and the
  ops-side hourly executor append — `ok` on a clean exit, the `rc=`
  shape on a failure whose value is unreliable — beside the
  PLANNER_TICK rows that record only the tick's run/skip decision
  (otherwise only visible through `phm fleet brains` staleness,
  `phm fleet leader-health` streaks and readPlannerHealth's
  newest-streak read — point-in-time reports someone had to run, so
  a planner login that kept dying still ticked on time and never
  became work). An executor cell becomes an item while its failed
  LEADER rows reach three across two distinct UTC days inside the
  7-day window, pass rows count as recovery context, other event
  kinds on the stream stay with their own feeds, a truncated tail is
  stated as a lower bound, and rows emit only for the fleet's own
  repository since the stream describes this install's planner
  machinery —
  and the leader orchestration cycle's assignment journal, the
  `queue/specialists/orchestration.json` receipts `orchestrateFleet`
  appends under the specialists directory (~/.ashlr-runs, or
  <runsDir>/queue/specialists when ASHLR_RUNS_DIR redirects the CLI
  while the CoS peer-plan path and MCP read always use the default)
  for every advisory `phm fleet orchestrate --apply` assignment
  (otherwise only visible through the apply report's ephemeral
  unresolved list and the fleet-orchestration-read MCP tool). A
  'reserved' receipt — persisted before sendPeerMessage so a crash
  cannot duplicate a send, with no transition path out — becomes an
  item at the first stuck send since each one pins its specialist
  busy and forces attention verdicts forever; 'admitted' receipts
  released only by a later observed finish become an item at three
  receipts older than the module's own 168-hour outcome window; a
  journal file that exists but fails the read or the writer's own
  schema becomes an item since every apply run throws on it; and the
  never-pruned receipt count becomes an item at 80% of the schema's
  2000-receipt cap where every apply run throws
  'Orchestration receipt capacity reached'. Receipts merge by key
  across the writer resolutions, fields are scrubbed and capped, and
  items emit only for the fleet's own repository since the journal
  describes this install's coordination machinery and carries no
  repo column. Research-intake items name the fleet mirror's
  docs/research corpus, the retained router-queue.md window and the
  jobs-ledger tail, keep the wire-the-seam-or-run-the-review-pass
  framing with the owner-side no-change escape for a since-landed
  intake, and emit only for the fleet's own repository since the
  corpus describes this install's phantom checkout. Typed-routing items
  name the observation journal and the `phm route explain` digest, keep the
  find-why-the-service-or-its-backends-degrade framing, and emit only
  for the fleet's own repository since the journal is this install's
  dispatcher machinery. They
  install's gateway and carries no repository column. Source-heal items
  name the bridge-source-repair journal, healSource in
  scripts/bridge-heal.mjs and the `phm doctor worktree` reader,
  keep the find-what-keeps-breaking-or-blocking-the-source-toolchain
  framing per event kind — a source checkout whose node_modules keeps
  losing tsgo or eslint, npm ci repairs that keep failing, or heals
  deferred by a wedged repair lock or the hourly cap — with the same
  owner-side no-change escape for npm registry, disk or credential
  state only the owner can fix, pinned ops machinery or a
  rolled-forward window, and emit only for the fleet's own repository
  since the journal records this install's source checkout and
  carries no repository column. They
  launch only for the repository self-improvement is pointed at.
- **Claims.** An item is claimed by its newest task. It becomes available
  again 3 days after that task ends `closed`, `failed` or `expired` —
  doubling per consecutive unmerged ending (6, 12, 24 days) and capped at
  30 days, so a persistently failing item still retries about monthly
  instead of spending a session every 3 days forever — and never
  after it ends `merged` or its session reported `no-change` (the work was
  already done); a merged, no-change or still-running older task breaks the
  consecutive-ending count — with one exception: every append stamps the item
  `assertedAt`, and re-emitting an id already in the file refreshes its
  prompt and stamp in place instead of duplicating. When the newest task
  ended `merged` but the item's `assertedAt` is later than that task's
  creation, evidence arrived after the prompt was minted — evidence the
  merge cannot have covered — so the claim releases and the item is
  claimable again. A `no-change` end releases the same way — the verdict
  covered only the evidence its prompt saw — but only once the first retry
  window (3 days) has also passed, so a feed whose condition keeps firing
  without producing change cannot spend a session every pass. Items never
  re-asserted (built-in, hand-written, or a producer whose condition
  cleared) carry no later stamp and stay done for good.
- **Order.** The next item is the highest priority (1 first). Within a
  priority, areas whose measured outcomes improved their metric go first
  (higher measured leverage first), unmeasured areas next, and areas with a
  measured zero or negative record last (`phm improve outcomes` shows the
  ledger). Most discovered items declare no metric, so their areas never
  leave "unmeasured"; for those, merge/revert evidence folded from the
  tasks' own post-merge records (merged task outcomes, fleet merge state,
  the revert journal and the standing revert set `phm improve outcomes`
  joins — the same checkout-free evidence `improve observe` syncs)
  orders the unmeasured tier: areas whose carrier PRs still stand
  ahead of areas with none, and an area whose items keep ending in
  standing reverts drops behind the clean ones. Then built-in order.

There are two ways to launch backlog items:

- **Improve Phantom** (the button on Command, `ashlr cloud improve`, or
  `POST /api/verse/cloud/improve`) launches up to `count` items now: one by
  default, five at most. It checks only the launch gate, because you asked.
- **The scheduler** runs inside the Phantom server. It starts when the cloud
  module first loads, never under a test runner. Every 10 minutes it refreshes
  task states from GitHub. Two minutes after start, and then every 60 minutes,
  it launches the next backlog item. Before each launch pick it also registers
  every backlog task — cloud or Devin lane, which claims items from the same
  backlog — whose item declares a metric and whose carrier PR is
  still live into the outcome ledger — the same records `phm improve
  sync-backlog` writes by hand — so measured outcomes keep feeding the order
  above. When the standing-pass intake has superseded a task's cloud PR, the
  carrier is the fleet App PR (`supersededBy`): that is the PR number the
  ledger records, measures and watches. The same pass records
  checkout-free post-merge observations (`syncCloudOutcomeObservations`)
  for both lanes: merged task outcomes (cloud tasks only — a Devin task
  carries no outcome block, so its merge evidence is the fleet merge-state
  record and the revert journal), the fleet merge-state landing record for a
  superseded task's intake proposal, and the revert-outcomes journal become
  `observed` events — a proposal still naming the closed cloud PR is
  re-pointed at the fleet PR — so standing reverts discount the proposals
  that caused them without anyone running `phm improve observe` by hand.
  Earlier in the same pass, `syncRevertOutcomes` journals git-history
  reverts into `improve/revert-outcomes.jsonl`: each present fleet
  mirror's windowed `gh` merged-PR export meets a bounded scan of the
  mirror's fresh base-branch history, and detections append through the
  same deduplicated fail-closed path `phm fleet reverts --record` uses —
  so reverts of fleet and community merges reach the router's hold-rate,
  observe-sync and lesson-withholding consumers on the hourly tick
  instead of only when an operator runs the scan by hand.
  Scheduled launches need
  self-improvement switched on **and** the self-improvement gate open. So with
  the defaults Phantom starts at most 4 sessions a day on its own, and stops
  when the estimate reaches the $40 reserve. A sibling hourly job scores
  launched bets (`syncBetScoring`, the same cycle `phm bets score` runs): it
  folds `metrics/bets.jsonl` first and only pays for the full loop collection
  — `gh` reads, the installed-bundle probe, node and teammate sources — while
  a bet is actually launched, so the common tick is one small file read. A
  sibling hourly job refreshes the self-awareness loop report
  (`syncLoopReport`): `phm metrics loop` stayed a manual verb, so
  `metrics/loop-<day>.json`, `metrics/selection-hints.json`,
  `metrics/bets-share.json` and the morning loop fields went stale past the
  72 h bound their consumers enforce. The sync gates on the hints stamp —
  a fresh report costs one small file read per tick and the full collection
  runs about once a day. A sibling hourly job refreshes
  `~/.ashlr/ci-metrics.json` (`syncCiMetrics`): `phm ci-metrics` stayed a
  manual verb, so the world model's `ci.repos` /
  `ci.medianDailyTtgSeconds` fields read stale or missing evidence between
  operator runs. The sync gates on the saved `generatedAt` stamp — a fresh
  file costs one small file read per tick and the full `gh` sweep runs
  about once a day. `phm improve discover` also folds the same document
  into self-improvement backlog items — a fleet repo whose recorded
  red→green pairs show no measured recovery or a recovery past a day of
  scheduled cycles, and a `generatedAt` stamp frozen past the sync's own
  freshness floor — see
  [core/improve/ci-metrics-backlog.ts](https://github.com/ashlrai/phantom/blob/master/src/core/improve/ci-metrics-backlog.ts).
  The jobs never overlap themselves, and each
  distinct error is logged once.

---

## Using it

**In Phantom.**

- **Command** has a Cloud card beside the burn-downs. It shows estimated
  credits remaining as a meter ("$X of $250 · estimate") with a link to
  claude.ai usage, and sessions today. Each task has a state chip, **Open in
  Claude** for the session and a link to its PR. The card also has **New cloud
  task**, **Improve Phantom**, the self-improvement switch with its daily cap,
  and **Edit budget**.
- In **Chat**, the composer's ⋯ sheet has **Run in cloud**. It sends the typed
  prompt as a cloud task for the chat's project. It is available only when the
  project has a GitHub origin and the seat is ready. Otherwise it is disabled,
  and its tooltip says why.
- **Needs you** lists "Cloud task ready for review" for each task with an open
  PR, with its title, PR link, gate verdict and report summary, and the triage
  actions below. It also lists launches that failed in the last 24 hours, with
  the reason.
- **Fleet** shows a "Cloud · N running" chip in its lanes row.
- **Settings ▸ Usage** has a Cloud credits panel with the same budget fields.

**From the CLI.**

```sh
ashlr cloud launch "Fix the flaky retry test" --repo ashlrai/ashlr-hub --base master
ashlr cloud list [--all] [--json]
ashlr cloud refresh                        # ask GitHub for PRs now
ashlr cloud improve [--count N]            # launch backlog items now
ashlr cloud budget --total 250 --spent 12 --per-session 3 --max-per-day 20 \
                   --self-improve on --self-improve-max 4 --self-improve-max-open 3 --reserve 40
ashlr cloud backlog
ashlr cloud stats [--days N] [--json]      # how tasks ended, and the merged rate
```

`launch` defaults `--repo` to the current directory's GitHub origin.

`stats` counts every task by how it ended (merged, closed, failed with its
launch failure code, expired) and what is still in flight. Its merged rate is
merged PRs over finished PRs that carried a change: a PR closed after the
session reported no change was needed is a correct verdict, so it is counted
under closed but left out of the rate.

### Lesson trial evidence by task family

`phm improve lessons` reports a family gate in addition to the existing
overall and per-note effects. The JSON report includes it as `byFamily`:
the candidate is the served arm and the incumbent is the holdout. Each
family shows both arm counts and landing rates, the rate difference when
measured, and its verdict. A reverted merge does not count as landed.

Repair, test-writing, refactor and any other observed family must each
have at least three finished runs per arm. A missing or undersampled
family has a null difference and an `unknown` verdict. It blocks promotion
just like a family with a lower candidate landing rate; an aggregate gain
cannot compensate. The report retains the incumbent on a refusal.

Tasks without a recorded family appear as `unclassified`; they do not fill
the named cohorts. The live report does not classify launches or change the
active prompt or harness. The separate harness adoption gate checks verified
pairs from its fixed held-out edit and refuse cohorts under the same
evaluation envelope. It refuses adoption if any cohort regressed or if its
evidence is missing or undersampled, even if the aggregate improved.

### Triage in Needs you

Every few minutes Phantom reads each open cloud PR from GitHub and checks the
diff, pinned to its head commit, with the merge gates' own functions:
protected paths (G1), test tampering (G1b), risk and size against your grant's
caps, or the compiled ceilings when no grant covers the repo (G2), and the
session's report against its diff (G4). GitHub supplies conflicts, how far
the branch is behind its base, and its checks. A PR where every check passes
is **Clean**; otherwise it is **Held**, with the first reason on the row.
Verification off the current base, the judge and authority are not part of
the preview. They run only in the standing merge pass.

| Key | Action | What it does |
|---|---|---|
| A | **Land** | Marks the draft ready and squash-merges exactly the commit that was checked. Refused if the diff touches a protected path, conflicts, or the branch moved. |
| R | **Close** | Closes the PR on GitHub with a short comment. The branch is kept. |
| — | **Update branch** | Shown when the branch is behind. GitHub merges the base into it, and checks run again. |
| E | **Dismiss** | Stops tracking the task in Phantom. GitHub is not touched. |

X or Shift-click picks rows, and A / R / E then act on every pick after one
confirmation. **Land all clean** lands every Clean PR the same way. Each
action carries the head commit it was checked on, so a push in between is
refused, not landed. Every action asks for the mutation token.

The same actions are routes: `POST /api/verse/cloud/tasks/<id>/land`,
`/close` and `/update-branch`, each with `{"headSha": "<40 hex>"}` (Close
also takes an optional `reason`, up to 200 characters, recorded as "Closed in
Phantom: <reason>" and included in the GitHub comment), and
`GET /api/verse/cloud/previews` for the verdicts.

### Intake into the standing gates (3.13)

When a standing grant is in force, every standing tick (after the fleet
mirrors are made current, before the merge pass) runs the cloud intake
(`src/core/fleet/cloud-intake.ts`). It looks at tasks that are `pr-open` with a
pinned delivery and, for each, decides:

1. **Eligible?** The repo must be in the grant and have a current fleet
   mirror whose default branch is the task's base branch. Otherwise the task
   is left for Needs you (the reason is reported, not audited every tick).
2. **Same identity?** Read from GitHub now: the pinned PR number and URL, head
   ref exactly `ashlr-cloud/<taskId>` in the same repository, base ref still
   the task's base. A retargeted PR (`base-moved`), a foreign head
   (`head-ref-mismatch`), a changed PR (`pr-identity-changed`) or a fork
   (`cross-repository`) is refused.
3. **The diff, pinned.** The head SHA is read, the diff is downloaded for
   exactly `<merge base>...<head SHA>`, and the head is read again. A push
   during the download means "next tick", never a mixed diff. An empty diff,
   one over the absolute grant ceilings (10 files, 300 lines, 256 KiB), or one
   the proposal store would rewrite (secret-like or long-hex content) is
   refused and remembered for that head.
4. **A pending proposal** is filed in the repo's fleet mirror: origin `agent`,
   kind `pr`, producer `claude:cloud`, the backlog item as its work item. Its
   summary is the session's report, marked UNVERIFIED. For a `blocked` or
   `no-change` report only the status is kept, so a diff under it is the
   "silent change" G4 refuses. The host signs its provenance over the diff
   hash. That vouches for identity only (see
   [AUTHORITY.md](AUTHORITY.md#5-what-is-protected-and-how-the-list-stays-honest)).
5. **The standing pass does the rest**, unchanged: G0 to G6, where G6 needs a
   codex or Grok judge because the producer is Claude; the verified-tree App
   PR; G7 with the App's `ashlr/verify`; the SHA-pinned merge; the post-merge
   watch and auto-revert; and KILL. G1 still sends a diff touching an
   ashlr-Phantom protected path to the owner lane. When the rollout stage does
   not allow merging, the pass's would-merge record is the dry run.

One proposal is filed per task and head SHA (the task's `intake` memo). A new
push supersedes the old pending proposal. A proposal already carried by an
App PR is never touched.

**Superseded.** On the next tick after the pass opens the App PR for exactly
the diff that was filed, the intake comments "Superseded by #N" on the cloud
PR, closes it, and records `supersededBy` on the task. From then on the
tracker follows the App PR: open stays `pr-open`, merged makes the task
`merged` (so its backlog item is done for good unless the item is asserted
again — see Claims), and closed makes it
`closed`. The App PR's own merge/CI/review verdict is kept on the task's
`outcome` at that terminal transition, exactly as the cloud PR's was — it is
the evidence the outcome ledger, retros and lesson trial read for the PR
that actually landed. Needs you no longer offers actions on a superseded PR.

KILL stops the intake before it reads anything. It never runs outside a
standing tick and never merges.

**Over HTTP** (the Phantom server). `GET /api/verse/cloud` needs the read session.
POST routes need the mutation token, a JSON content type and a bounded body:

| Route | What it does |
|---|---|
| `GET /api/verse/cloud` | Overview: seat status, budget view, the newest 100 tasks and the backlog. Refreshes nothing, so it is cheap. |
| `POST /api/verse/cloud/launch` | Launch one task (`repo`, `prompt`, optional `baseBranch` and `title`). |
| `POST /api/verse/cloud/budget` | Change any subset of the budget. |
| `POST /api/verse/cloud/refresh` | Refresh task states from GitHub. |
| `POST /api/verse/cloud/improve` | Launch up to `count` backlog items. |
| `POST /api/verse/cloud/tasks/<id>/dismiss` | Mark a task `closed` ("Dismissed in Phantom."). Does not touch GitHub. |

Responses carry no absolute paths and no secrets.

---

## The Devin lane (3.15)

Devin is the second lane with this shape. Its setup, budget and limits are in
[DEVIN.md](DEVIN.md); this is how it compares.

| | Cloud lane | Devin lane |
|---|---|---|
| Runs on | Claude Code cloud sessions, your Claude credits | Devin sessions, your Devin ACUs |
| Started from | Command's Cloud card, Run in cloud, `ashlr cloud launch`, self-improvement | Run in Devin, `ashlr devin launch`, a Devin (cloud) chat |
| Started by Phantom on its own | Yes, self-improvement under a daily cap | Only under a grant that names Devin, with `ashlr devin fleet on`: the fleet launcher (default 1 at a time, 3 a day), the Leader's `devin.launch`, and automations on the `devin` lane |
| Branch and report | `ashlr-cloud/<taskId>`, `ashlr-cloud-report` | `ashlr-devin/<taskId>`, `ashlr-devin-report` |
| Budget | Dollars, estimated per session | ACUs from Devin, with a per-session hard cap; dollars are an estimate |
| Needs you | Clean/Held verdict, Land, Close, Update branch, Land all clean, Evidence | The same |
| Standing gates | G0–G7; the judge must not be Claude-family | G0–G7; two judges from two different families, neither `devin` |
| May merge under a grant | Yes, from the fleet App's PR, when the ladder stage merges | Only when the live stage names `devin` and the two-judge rule holds; otherwise a would-merge is recorded as shadow and the PR waits for you |

**Triage.** A Devin task with an open PR appears in Needs you as "Devin task
ready for review", with its report marked unverified. The actions are the same
head-pinned routes as the cloud lane's, under `/api/verse/devin/tasks/<id>/`
(`land`, `close`, `update-branch`, `dismiss`, and `message` to reply to a
waiting session), `GET /api/verse/devin/tasks/<id>/timeline` for Evidence, and
`GET /api/verse/devin/previews` for the verdicts. Close, on both lanes, takes
an optional one-line reason (up to 200 characters) that the task records as
"Closed in Phantom: <reason>" and the GitHub close comment includes. PRs that a
Devin (CLI) chat opened are listed with Dismiss only
(`POST /api/verse/devin/cli-prs/<chat>/<n>/dismiss`).

**Intake.** `src/core/fleet/cloud-intake.ts` takes a *source*, so cloud and
Devin PRs go through one intake. For Devin the head must be exactly
`ashlr-devin/<taskId>`, the producer is `devin:<mode>`, and it runs only when
the Devin lane is on. Everything else in [Intake into the standing
gates](#intake-into-the-standing-gates-313) applies, except G6 and the
merge: G6 needs ships from judges of two different families, and the standing
pass merges only when the live stage names `devin` and the recorded judges
still satisfy that rule. The legacy merge pass never merges Devin work.

---

## Failure codes

A failed launch records one of these codes and a plain sentence.

| Code | What happened | What to do |
|---|---|---|
| `seat-unavailable` | The `claude-a` launcher is missing or is not a native profile. | Prepare the seat (`ashlr resources profile prepare --provider claude`) and sign it in. |
| `auth` | The CLI said cloud sessions need a claude.ai account ("requires authentication with a Claude.ai account"). | Sign the `claude-a` seat in with its claude.ai login, not an API key. |
| `not-enabled` | Cloud sessions are not enabled for the account. | Enable them on claude.ai; Phantom cannot. |
| `rate-limited` | The provider refused: rate limit, usage limit or out of credits. | Check the balance on claude.ai and correct the budget. |
| `no-remote` | No GitHub origin, not a git repository, or the branch is not pushed. | Push the base branch; check the repo name. |
| `checkout-failed` | Phantom could not prepare its checkout. | Check your git credentials for that repository. |
| `budget` | A budget gate refused before anything launched. | Read the gate's sentence; raise the limit or wait for tomorrow. |
| `timeout` | No session appeared within 90 seconds. | Retry; if it repeats, run `claude --cloud` by hand from the checkout to see why. |
| `unparsed` | The CLI exited without printing a recognisable session. | Same as `timeout`. |
| `unknown` | Anything else. | The recorded sentence carries what the CLI said. |

---

## Where things are stored

Everything lives under `~/.ashlr/cloud/` (the same Ashlr home the rest of the
Phantom uses). Directories are `0700` and files `0600`. Files are written
atomically and opened without following symlinks.

```text
~/.ashlr/cloud/
├── tasks/<id>.json     # one file per task
├── budget.json         # your budget settings
├── backlog.json        # operator and Leader backlog items
└── checkouts/<owner>__<name>/   # the shallow launch checkouts
```

---

## Turning it off

- **Stop Phantom launching on its own.** Switch self-improvement off: the toggle
  on the Cloud card, **Settings ▸ Usage**, or
  `ashlr cloud budget --self-improve off`. Tracking continues; nothing launches
  unless you ask.
- **Stop the scheduler entirely.** Start the Phantom server with
  `ASHLR_CLOUD_AUTO=0` in its environment. Neither the 10-minute refresh nor
  the hourly self-improvement runs. Manual launches and **Refresh** still work.
- **Nothing launches without the seat.** With no `claude-a` native profile the
  lane refuses every launch with `seat-unavailable`.

Existing sessions keep running on claude.ai whatever you do here. Stop them
there, and close their PRs on GitHub.

---

## Limits

- Spend is an estimate. Only claude.ai knows the balance.
- Phantom cannot read a session back, so it knows what a task did only from its
  PR and report block. A session that ignores the contract shows as `running`
  and then `expired`. Its link still works.
- The lane launches only through the `claude-a` seat. Other seats cannot start
  cloud sessions.
- Nothing in the lane merges on its own. A cloud PR lands only when you click
  Land in Needs you, or, under a standing grant, through the standing gates
  from the fleet App PR that superseded it. Cloud diffs over the absolute
  grant ceilings are never taken in; they stay in Needs you.
