# Agent harness evolution

Architecture proposal, reviewed against the working candidate and official OpenAI
documentation on **2026-09-30**. The proposals below are not activated connectors,
new provider entitlements, or a claim of unlimited running capacity.

Build one workbench with two jobs: **Work with me** for an interactive chat and
**Work for me** for a continuing fleet responsibility. Keep account selection,
tool evidence, capacity explanations, and recovery in those workflows. Reuse the
existing harness rather than replacing every provider with one invented adapter.

## What to borrow from OpenAI

OpenAI's managed Agents API owns sessions, orchestration, compaction, and recovery;
applications provide tools and an execution environment. This is a different
integration from native Codex sessions or a ChatGPT subscription. Borrow its
session and event concepts without treating an API key as a subscription seat.
[Agents API overview](https://developers.openai.com/api/docs/guides/agents-api/overview)

| Verified concept | Proposed Ashlr use | Existing seam |
| --- | --- | --- |
| Specialists have separate contexts; a manager coordinates their tasks | Delegate a bounded task with an explicit result owner, files, and return contract | [delegation-scope.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/run/delegation-scope.ts), [handoff.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/handoff.ts) |
| Handoff transfers reply ownership; agent-as-tool retains the manager's answer | Show whether a child owns the conversation or returns evidence to its parent | [session-handoff.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/session-handoff.ts), [session-engine.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/session-engine.ts) |
| Live events and saved items serve different purposes | Resume by durable cursor; reconcile saved state after disconnect; never equate child completion or stream EOF with root success | [session-store.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/session-store.ts), [verse-stream.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/verse-stream.ts), [transient-events.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/transient-events.ts) |
| Tool discovery can defer full schemas until needed | Search trusted, scoped tool metadata first; attach schemas only for the selected task | [mcp-registry.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/mcp-registry.ts), [mcp-scope.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/mcp-scope.ts), [verse-mcp-grants.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/verse-mcp-grants.ts) |

These are mappings, not claims that the existing modules implement the provider
protocol. Sources: [multi-agent](https://developers.openai.com/api/docs/guides/agents-api/multi-agent),
[orchestration](https://developers.openai.com/api/docs/guides/agents/orchestration),
[events and items](https://developers.openai.com/api/docs/guides/agents-api/sessions/events),
and [tool search](https://developers.openai.com/api/docs/guides/tools-tool-search).

Tool search is provider/model dependent. Agents API deferred functions require
both enabled tool search and a deferred declaration; MCP/plugin discovery has
different rules from Responses MCP. Discovery never grants invocation rights.
For the Hub, configured MCP inventory, successful discovery, a granted tool, and
a reported call must remain distinct states. Existing
[turn-resource-evidence.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/web-ui/routes/verse/chat/turn-resource-evidence.ts)
already distinguishes reported, pending, failed, unknown, and partial evidence
without exposing tool payloads or arbitrary private names.

Programmatic tool calling can run loops, parallel reads, and result filtering in
an isolated JavaScript runtime. It does not provide Node, ambient network,
filesystem, or subprocess access. Discover deferred tools before entering the
program; tool search is a top-level operation. Prefer direct calls when each
result requires judgment or a write needs separate authorization. The proposed
Hub equivalent batches independent authorized reads, while every call still
passes its existing scope, identity, cancellation, and replay checks.
[Programmatic tool calling](https://developers.openai.com/api/docs/guides/tools-programmatic-tool-calling)

## Capacity controls and remaining seams

The candidate removes the six-seat fanout ceiling, optional agent-retention
ceiling, arbitrary daemon capacity UI ceilings, the hidden batch concurrency
clamp of eight, the separate swarm BUILD preference ceiling of eight, and the
daily USD preference ceiling of 1,000. It preserves
existing defaults and final admission. This inventory records behavior; it
does not change live settings or authorize additional spend.

| Seam | Current behavior | Classification / next treatment |
| --- | --- | --- |
| Budget controls | Items, batch parallelism, and continuous/local/cloud/total concurrency accept positive safe integers; daily USD accepts finite 0 through the exact-safe numeric ceiling, including fractions | Shared existing UI/API bounds in [caps-spec.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/web-ui/routes/verse/autonomy/caps-spec.ts); numeric representability is not a fleet quota. Explicit USD zero remains Stop; signed spend authority is unchanged |
| Batch executor | Explicit safe-integer parallelism is retained; default remains 2; worker allocation uses actual selected inventory | Former hidden clamp removed in [loop.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/daemon/loop.ts); queue, account, resources, and journal admission still apply |
| Swarm BUILD concurrency | `--parallel` accepts a positive safe integer; default remains 3, with no preference ceiling of eight | [runner.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/swarm/runner.ts) launches only actual pending tasks, reserves tokens/steps per batch, and retains provider/authority admission; malformed CLI input is refused and invalid programmatic preferences retain default 3. Planner/task-count and budget semantics are unchanged |
| Durable per-tick journal | At most 64 selected items; a larger item preference does not journal the whole backlog at once | Existing durability contract retained. API reports `journalItemCapacity`; UI explains subsequent ticks and older-server unknown capacity. Expanding or sharding this journal needs separate review |
| Item execution | `maxSteps: 100`; proven-free token ceiling defaults to 50,000 or explicit `daemon.perItemMaxTokens` | Steps remain hardcoded; token limit is a configurable default, not a universal model context guarantee |
| Continuous concurrency | Defaults local 2, cloud 6, total 8; max concurrent defaults to configured total or 8; larger safe-integer preferences survive UI/API/runtime consistently | Requested capacity still passes actual admission; invalid/fractional/nonfinite/unsafe stored values use existing defaults rather than unlimited capacity |
| Execution identity V1 | Shadow registry has 32-identity / 32-concurrency bounds and schema capacity classes also cap concurrency at 32 | Separate bounded shadow contract in [execution-identity.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/fabric/execution-identity.ts) and [config schema](../schema/config.schema.json); do not call it an unlimited account dispatcher |
| Ordinary best-of-N | Candidate cash accounting still uses subscription tier classification | Remaining actual-engine/model accounting seam in [best-of-n.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/run/best-of-n.ts); custom API engines must not become zero-dollar merely by tier |
| CLI context and delegation | Native CLI windows/options vary; context fit is a bounded byte-derived estimate; delegation metadata has projection bounds | Respect actual adapter capabilities; distinguish unknown context from zero, and diagnostic bounds from execution authority |
| Workspace isolation | Finite port range 41000–60000, allocation blocks up to 50; zero ports reserve none | Physical allocation limit; current create/restore guard is process-local, not cross-process reservation proof |
| Actual resource admission | Provider quotas, native seats, operator reserves, model memory, leases, signed scope, and cash/ACU accounting | Real constraints remain; report their observed source and freshness rather than guessing unlimited capacity |

Defaults are useful starting points; arbitrary hidden ceilings are not. Bounded
parsing, public projections, queues, and caches remain necessary to handle
malformed input and backpressure. They should report partial coverage rather
than pretend an unexamined account or omitted tool does not exist.

## Operator goal and Leader preferences

Version 3.19 source replaces Leader's fixed business quotas with two compact
advanced sections in the existing capacity settings. The primary workspaces stay
**Work with me** and **Work for me**. Guiding a session and supervising delegated
work share evidence and navigation; selecting a workspace does not start a fleet.

| Configuration | Preference | Default when absent |
| --- | --- | --- |
| `foundry.goalPreferences.maxOpenGoals` | Open goals | 4 |
| `foundry.goalPreferences.maxNewGoalsPerDay` | New goals in the last 24 hours | 3 |
| `foundry.goalPreferences.maxGoalProposalsPerMemo` | Goal proposals per memo | 3 |
| `foundry.goalPreferences.maxGoalsPerConductorCycle` | Goals considered per ordinary conductor cycle | 3 |
| `foundry.leaderPreferences.maxFullRunsPerDay` | Full Leader runs per day | No preference limit |
| `foundry.leaderPreferences.maxTotalRunsPerDay` | All Leader runs per day | No preference limit |
| `foundry.leaderPreferences.maxGrokLanes` | Requested Grok lanes | No preference limit |

Every preference accepts a positive safe integer or explicit `null`, displayed
as **No preference limit**. Missing fields preserve existing defaults. Partial
updates merge only edited fields into freshly read configuration. Invalid or
unreadable policy is unavailable, never unlimited. Finite goal and daily-run
preferences require complete observed counts; an explicit unlimited preference
skips only that comparison and preserves unknown counts as unknown.

The separate **Prefer finishing current work before expanding** control retains
goal-focus scheduling. Choosing an unlimited goal preference does not silently
disable it. Grok directive `null` still means its existing two-lane default; the
operator's unlimited preference is a different setting. Requested work still
uses actual admitted seats, provider capacity, signed classes, cancellation,
claim/replay checks and backoff. The signed one-shot conductor remains one goal,
one milestone and zero retries. No setting allocates workers from an unbounded
number or changes a live account, grant or service merely by displaying it.

## Evidence without a new dispatch gate

Treat benchmarks and evals as inspectable evidence for the engineer. Regression
checks verify the product's behavior; an optimization score does not become an
extra requirement for an otherwise admitted agent to work.

The existing chat transcript exposes reported tools and context evidence. The
Changes surface uses actual Git or turn checkpoint bases for base/head review.
Local evaluation records checker exits, configuration, task identity, token
coverage and optional private wire traces. The installed CLI exposes this
harness through `ashlr benchmark`. Help and saved-receipt comparison are offline:

```sh
ashlr benchmark --help
ashlr benchmark --compare-reports BASELINE.json CANDIDATE.json
```

These commands launch no model. Matching tasks, model/runtime configuration, recorded cache
protocol and token coverage are required to compare receipts. Missing usage
stays unknown; a successful offline comparison is not an online provider test,
invoice, authenticated receipt or universal token-savings claim. Online tests
must record the actual engine/model/account, outcome and observed capacity.
Historical baselines remain dated evidence until rerun on the current runtime.

To explicitly run one local-agent trial against the configured runtime:

```sh
ashlr benchmark run --task multi-file-rename --trials 1 --concurrency 1 --out report.json
```

The command performs model work and writes a private report and trace artifacts.
Check its exit status and the recorded checker result; a runtime error or failed
task is not a successful benchmark. Default runs use three trials and concurrency
two. Select settings deliberately: concurrency and cache conditions affect timing
and comparisons. Benchmark results never become an extra fleet dispatch gate.

The runner captures each trusted checker source before launching the agent and
executes it as Node ESM source with the trial root as its working directory.
Replacing or symlinking the forensic `check.mjs` file cannot change that checker.
Current checkers resolve fixture paths from the working directory; checker-file
relative imports and `import.meta.url` are unsupported. This is not an OS
sandbox: the Node executable, inherited environment (including `NODE_OPTIONS`),
agent-controlled fixture imports and same-user processes remain part of host
execution. A checker exit alone is not authenticated adversarial evaluation.


Existing OTLP export emits run metadata rather than prompts, tool arguments or
file contents. Private local wire traces are a separate, content-bearing artifact.
Neither feature means a Sentry account or external collector is connected.
Use existing read-only Changes, Sources, Usage and fleet decision surfaces before
adding a second tracing or review pipeline.

## Next source slice: richer admission explanations

The current slice reuses existing cap contracts and configuration; it adds no
new policy subsystem. It validates operator items/parallel/concurrency
preferences consistently and reports the actual 64-item journal capacity. Item
steps remain unchanged at 100. Next, explain effective admission from the
existing runtime observations; automatic scaling can follow after this is
observable. An operator preference expresses desired work, not a new
credential, provider entitlement, resource lease, or signed allowance.

Reuse [headroom.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/routing/headroom.ts),
[execution-capacity-lease.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/fabric/execution-capacity-lease.ts),
[capacity-wait.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/resources/capacity-wait.ts), the queue planner,
and the existing final backend admission. A free producer still needs its exact
resolved engine/model, native account, and actual result identity; locality or a
subscription-like tier alone is insufficient. Hosted Devin ACU remains a
separate configured allowance. Explicit stored daily USD zero continues to mean
Stop. No offline comparison or artificial evaluation becomes a dispatch gate.

Before widening any effective policy, return a bounded explanation containing
requested versus admitted capacity, stable engine/model/account references,
constraint kind, observation timestamp, and available/unknown status. Recheck
at reservation and launch; a UI explanation is not a lease. Use allowlisted
labels, not credentials, raw paths, prompts, or provider error bodies. Reuse
durable accounting and identity ledgers before adding a new receipt schema.

**Files:** existing routing headroom/capacity projections, daemon admission,
and the autonomy capacity explanation. Keep current preference validation in
the existing contracts. Audit ordinary best-of-N candidate and critic cash classification
in a separate focused change, using the same resolved economic proof.

**Acceptance:** unchanged old defaults; explicit requests beyond legacy UI
maxima; NaN/fractional/overflow refusal; UI/runtime agreement; concurrent
reservation conflicts; revoked/stale account observations; unknown provider
capacity; actual hardware saturation; explicit Stop; exhausted positive cash
with proven-free production; paid/unknown fallback refusal; custom frontier API
costs retained. Use deterministic behavioral tests and real admission evidence,
not an optimization benchmark that blocks useful work.

Tradeoff: this improves capacity truth immediately without promising infinite
resources. Dynamic automatic scaling can follow after the system can explain
and replay every admission decision.

## Durable wakeups, steering, and context

**Wakeups:** add an account/repository-scoped durable inbox for queue changes,
completed runs, refreshed readiness, and changed grants. Coalesce by generation,
deduplicate event IDs, reconcile persisted state after restart, and retain timed
rescans/backoff when events are missed. The existing
[fleet event bus](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/fleet/event-bus.ts) is in-process/best-effort and
can include generative handlers; it is not a durable wakeup queue or a promise
that every handler costs zero. Wakeups request reevaluation through normal
admission, never an unconditional dispatch or new service activation.

**Steering:** Phantom already persists follow-ups through
[turn-queue.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/turn-queue.ts), holding them on failure/Stop.
Expose adapter capabilities separately: next-turn queue, stop-and-send, or
genuine mid-turn steering. OpenAI's documented mid-turn steering uses GPT-6
Responses WebSockets; an accepted update is queued, not yet applied, and does
not undo output or started tools. Record requested, accepted, applied/continued,
failed, and unknown states; follow the successor response identity. Do not
represent a queued CLI follow-up as provider-native steering.
[Mid-turn steering](https://developers.openai.com/api/docs/guides/steering)

**Compaction:** use [model-windows.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/model-windows.ts),
[context-fit.ts](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/verse/context-fit.ts), and existing adapter/context
events. Keep the latest user objective, scope, unresolved questions, checked
file citations, and outstanding tool results in a deterministic portable
handoff. Opaque provider compaction belongs to that provider/account/session;
it cannot become another provider's readable history. Responses supports both
automatic and standalone compaction, but standalone `/responses/compact` is
not supported for multi-agent responses; automatic root/child compaction has
its own configuration. Report observed compaction and missing context without
asserting complete recall.
[Compaction](https://developers.openai.com/api/docs/guides/compaction),
[Responses multi-agent](https://developers.openai.com/api/docs/guides/responses-multi-agent)

The Responses multi-agent API currently has no fixed total-agent/depth limit
but defaults to three active subagent turns. Children share the configured
model and tools. Ashlr should preserve those actual provider settings while
assigning narrower application scopes; neither a child nor a handoff inherits
new account access merely because its parent can discover a tool.

## Provider and custody boundaries

The candidate's [OpenAI Agents inventory client](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/openai-agents/client.ts)
is bounded GET-only metadata; listing a session does not qualify a producer or
start a managed agent. Creation, tool execution, streaming, steering, and cost
admission are separate subsequent integrations requiring actual account access
and provider contracts. Keep this provider state separate from native session
IDs and phone/browser authority.

Reuse existing [Locus](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/integrations/locus.ts),
[Phantom secret resolution](https://github.com/ashlrai/ashlr-hub/blob/master/src/core/integrations/secrets.ts), and scoped MCP
surfaces only for their supported credential/identity paths. A new Claude
producer credential broker needs its own verified native contract; do not
substitute an interactive-reserved profile or export subscription credentials.
Plugin installation and tool discovery do not prove per-turn attachment or
execution. Extend reported turn evidence only when an adapter can supply it.

[Dots companion](DOTS-COMPANION.md) describes personal task delegation and the
separate workspace-agent/event APIs; it does not activate a Dot engine.
Unverified Muse Code, external Grok Bot, or Dots transports remain explicit
unknown contracts until supported endpoints, entitlements, custody, and real
acceptance are established. Phone physical acceptance and installed native UI
acceptance remain distinct from browser or source checks.

Review the richer admission and automatic-scaling architecture before
implementing it. Ship the current bounded preference slice with source tests,
then verify the installed product and public
release separately; broader provider activation follows its actual human and
account requirements.

## Recorded local qualification — 2026-10-01

The exact 3.19 npm candidate (then named Verse) ran one `multi-file-rename` trial through the
installed local Anthropic bridge and Claude CLI. The captured original checker
passed after all three source files changed. The run took 392.453 seconds and 12
turns; CLI-reported usage was 2,979 input, 1,638 output and 12,872 cache-read tokens.

The request label was `qwen3.8:27b-q8_0`; captured runtime metadata identified
Q8_0, four serving slots and 65,536 context tokens per slot, but returned an
unknown model name. This was one trial with uncontrolled caches during other
verification work. It establishes the observed end-to-end path and checker
result. It is not a broad model benchmark, a matched speed comparison, a
billing measurement or proof of autonomous fleet activation.

The [sanitized qualification receipt](https://github.com/ashlrai/ashlr-hub/blob/master/benchmarks/local-qualification-2026-10-01.json) records the source and archive
digests without publishing content-bearing traces. Reproduce the task with:

```sh
ashlr benchmark run --task multi-file-rename --trials 1 --concurrency 1 \
  --model qwen3.8:27b-q8_0 --cache-state uncontrolled --out report.json
```

## Closed loop

`phm learn propose [--json] [--apply]` closes the loop from fleet outcomes to
harness experiments. It never adopts a harness, never spends, and touches no
authority surface (`src/core/learn/propose.ts`).

1. **Read.** The last 7 days of `metrics/jobs.jsonl` and the runs-root
   `dispatch-events.log`, plus `phm lanes health` (error rate per lane). Rows
   that are not job outcomes — declined launches (`launched:false`),
   node-pool/session-pool producer rows, `RQ-BATCH-*` session wrappers and
   member `task_outcome` rows (batch bookkeeping whose `outcome` word
   requeues the line, never a lifecycle verdict) — never count; the same
   exclusions the sibling jobs-ledger folds apply. A
   dispatchd `event:'finish'` receipt counts as failed on its own recorded
   evidence — a nonzero exit status (the watchdog's 124 themes `timeout`,
   matching its `launch_timeout` label), a pool error or a classified cause
   (`failure_reason`/`failure_class`), or an `empty:true` flag that does not
   carry the producer's `no_diff` verdict — the solo job's only terminal
   record when no PR publishes; a clean exit-0 finish with a diff stays in
   flight, and so does the legitimate no-op empty `classify_empty` calls
   "never a failure" (the recorded `empty_class` wins, rows predating the
   field re-derive from `exit_code`/`pool_error`, and `error`/`unknown` or
   unproven empties still count).
   A `launch_failed` receipt whose `action` is `give_up` counts the same
   way — dispatchd's bounded launch retry budget spent or the failure
   judged permanent (`launch_precheck.launch_failure`), the ready line
   dropped and the job's only terminal record when the launcher itself
   kept dying; `retry` receipts are transient backoff and stay in flight,
   and `launch_terminal` rows are queue machinery beside the classified
   receipt, never a verdict. Its `reason` label feeds the theme through
   the closed launch vocabulary: provider, host and local-backend
   exhaustion map to `capacity`, `launch_timeout` themes `timeout`, and
   the rest stay `other`.
   The publish station's recorded verdict joins the same way the outcome
   fold's `publish_class` does: the newest recognized `class` per job wins,
   and a `denied`/`abort_*` refusal — produced work that never became a PR —
   counts the job failed when no merge or earlier failure already stands;
   `pr`/`archived`/`empty`/`unknown` verdicts stay non-failure, and the
   refusal's class label feeds the reason theme (`abort_timeout` themes
   `timeout`, `abort_quota` `capacity`).
   The event log contributes its `REAP TIMEOUT <job> lane=… age=… limit=…`
   kill verdicts as timeout failures — the fleet's terminal record for jobs
   the watchdog killed past their lane's runtime limit whose finish rows
   aged out of the retained tail; admission and skip lines
   (`DONE-NOOP`, `SKIP_*`) and the event log's launch-side markers
   (`LAUNCH_GAVE_UP`, `LAUNCH_DEFERRED`, `LAUNCH_SKIPPED`,
   `LAUNCH_INTERRUPTED`, `LAUNCH_FAILED`, `FORK_FAILED`) stay out — a
   terminal launch death's counted form is the jobs.jsonl `launch_failed`
   `give_up` receipt described above. The verdict names the lane that timed
   out but never a tier, and a `lane=?` verdict names no lane, so tier —
   and a missing lane — join from the job's newest stamped jobs.jsonl row,
   the same attribution join the reaper journals below make.
   The stray-stop reaper's own audit ledgers contribute the terminations
   jobs.jsonl never records: `queue/job-stops.jsonl` rows the reaper
   itself wrote (`by:'stuck-jobs'`, `outcome:'stopped'` — jobs hung past
   the stuck bar and SIGKILLed) count as timeout failures, and
   `queue/stuck-jobs.jsonl` `ghost-closed` rows — run markers the reaper
   closed after the pid was already gone, the only terminal record of a
   job that died before writing finish evidence — count as `other`-theme
   failures. The reap-kill and reaper row builders live in
   `src/core/fleet/jobs-ledger-dialect.ts`, shared with the
   learned-skills nudge fold; every synthesized row carries
   `event:'job_terminated'` so consumers can tell journal-derived
   evidence from a verdict the job itself reached in the jobs ledger.
   Neither ledger records a lane, so engine and tier join from
   the job's newest stamped jobs.jsonl row; operator, mobile and desktop
   stops are deliberate acts and never count, and a recorded kill stands
   over the ghost close that bookkeeping-follows it for the same job.
   One fact per job: the newest terminal row wins and a merge is
   final — unless revert evidence (`reverted:true`, a `reverted_at`/`revertedAt`
   stamp, or a `revert`/`reverted` event or phase name, the vocabulary the sibling
   outcome folds share) is stamped at or after the merge, in which case the
   merge did not hold and the job counts as failed. The merge pipeline's
   red-master journal (`metrics/red-master.jsonl`) contributes the
   breakage those rows never spell: a fix-forward resolution leaves no
   revert row and no REVERTED verdict, so the fold joins the standing
   culprit set (`redMasterBreakageKeys`, resolved under both reviewed
   repo labels — the same keys `learnFleetOutcomes` joins): a merged job
   whose verdict row names exactly one `owner/repo#n` pull URL claimed by
   that job alone and standing in the set counts as failed, theme
   `checks` — the incident is default-branch check breakage. The set
   carries no timestamp, so the merge's own stamp stays, and a contested
   or foreign claim never resolves.
   The standing revert sets every sibling outcome consumer joins —
   `improve/reverted.ts`'s `revertedPrKeys()` union of the outcome
   ledger's reverted outcomes, cloud tasks' `outcome.revertedBy`, the
   `improve/revert-outcomes.jsonl` scan detections (`phm fleet reverts
   --record`, reverts only git history proves), the daemon's
   post-merge observation ledger's git-revert detections and the
   authority ledger's chain-verified `merge:landed`/`revert:landed`
   evidence index (the merge pipeline's own landing records, which name
   a landed revert at landing time — before any git-history scan can
   see it) — contribute
   the reverted merges the jobs ledger never spells: a reverted merge
   often leaves no `jobs.jsonl` row for the original job (a hand-landed
   revert commit, or a revert PR that never wrote one), so without the
   join a merged-then-reverted job reads merged forever and its failure
   never clusters. A merged job whose verdict row names exactly one
   `owner/repo#n` pull URL claimed by that job alone and standing in
   the set counts as failed, theme `checks` — the same theme the
   fold's own `reverted` fallback produces (`failureTheme` maps the
   revert word to checks): recorded evidence the merge failed
   verification downstream. The set carries no per-revert timestamp the
   fold can order, so the merge's own stamp stays; a re-landed change
   is already absent from the standing set upstream
   (`standingRevertKeys` keeps only newest records with no
   `relandedBy`); jobs an inline revert already flipped keep that
   evidence's theme; and a contested or foreign claim never resolves.
   The cross-review ledger (`<ashlr>/fleet/cross-review.jsonl`, the same
   audit journal the outcome fold's `cross_review` join reads through
   `foldCrossReviews`) contributes the review verdicts a bare CLOSED row
   cannot name: a failed job whose standing terminal verdict was an
   unmerged close/reject, whose theme is still `other` — a recorded
   timeout, empty, capacity, checks or format cause always wins — whose
   verdict row names exactly one `owner/repo#n` pull URL claimed by that
   job alone, and whose claimed PR's newest recorded verdict is a `reject`
   stamped at or before the job's terminal stamp reads theme `review`.
   `approve`, `failed` and `skipped` outcomes are non-rejections, an
   undated verdict orders nothing and never joins, a reject recorded
   after the close cannot have caused it, merged jobs are untouched, and
   a contested or foreign claim never resolves.
   The merge queue's sampled check ledger (`metrics/merge-events.jsonl`,
   the same `foldMergeEvents` collapse the outcome fold's `merge_queue`
   join reads) contributes the red rollups a bare CLOSED row cannot
   name: a failed job whose standing terminal verdict was an unmerged
   close/reject, whose theme is still `other` — a recorded cause always
   wins, and a review reject already claimed `review` — whose verdict
   row names exactly one `owner/repo#n` pull URL claimed by that job
   alone, and whose claimed PR recorded at least one `check_observed`
   failure conclusion reads theme `checks`. Pending and success
   observations, `blocked` reasons that fire on an in-flight wait,
   conflicts, retries and recuts are not check failures and never join;
   the fold keeps no per-failure timestamp, so the job's own stamp
   stays, merged jobs are untouched, and a contested or foreign claim
   never resolves.
   The same ledger's standing queue-blocker stage — `foldMergeQueueStages`,
   the mergeQueueStatus replay over the `blocked` reasons, `conflict`
   rows, `eligible`/`checks_passed` boundaries and required non-success
   `check_observed` rows the check-failure set cannot see — contributes
   the queue's own verdict on why the PR never landed: a failed job
   whose standing terminal verdict was an unmerged close/reject, whose
   theme is still `other` — a recorded cause always wins, and the
   review, check-failure and decision joins already claimed theirs —
   whose verdict row names exactly one `owner/repo#n` pull URL claimed
   by that job alone, and whose claimed PR's standing stage maps to a
   theme (`review` → `review`, `required_checks`/`conflict` → `checks`)
   stamped at or before the job's terminal stamp reads that theme. The
   stage's `at` is the instant the standing stage began, so a block
   recorded after the close cannot have caused it; `queue` and `other`
   stages name no theme-vocabulary cause and never join, contradictory
   same-instant verdicts withhold the PR's evidence, merged jobs are
   untouched, and a contested or foreign claim never resolves.
   The empty-tags ledger (`metrics/empty-tags.jsonl`, the same
   `foldEmptyTags` collapse the outcome fold's `empty_tag` join reads —
   the `job.empty-tag.v1` rows the daemon's empty-tag-sync job and
   `phm jobs empty --record` append) contributes the WHY a bare EMPTY
   verdict cannot name: a failed job whose theme is still the generic
   `empty` bucket and whose recorded tag is `pool_cap` — the
   classifier's usage-out/lane-held verdict, a model limit or quota
   wall — reads theme `capacity`, the failure mode the `lambdaPressure`
   routing patch exists for. The tag describes the empty episode,
   never the standing verdict, so it joins only that generic bucket: a
   specific recorded cause always wins, merged jobs are untouched (a
   stale tag on a retried-into-merge job is episode evidence), and the
   tags that name no theme-vocabulary cause — `blocked`,
   `already_done`, `no_change_needed` and the classifier's own
   `unknown` — leave the `empty` theme standing.
   The jobs ledger's own provider-wall receipts — rows of the same
   `metrics/jobs.jsonl` the fold already parses — contribute the
   recorded proof a run died on a provider wall that a bare
   `CLOSED`/`EMPTY` verdict cannot name: the session-handoff
   advisory's `rate-limit` verdicts (`schema:'session-failover.v1'`,
   `event:'session_handoff_advisory'`, `trigger:'rate-limit'` — a run
   attempt's log tail matched a usage-limit pattern and the attempt
   failed or produced no usable work) and the autobackoff scanners'
   `autobackoff_hold` receipts (a bounded `pattern` id — the confirmed
   usage/quota or auth wall hold dispatchd writes only after the run's
   outcome was proven failed or workless). Like the empty-tag join they
   are per-job post-hoc cause evidence the fold cannot order against
   the terminal stamp — the scanners write after the run ends — so a
   failed job still reading the generic `other` or `empty` bucket takes
   theme `capacity`, the failure mode the `lambdaPressure` routing
   patch exists for. Every specific recorded cause always wins (a
   timeout, checks, format, review or capacity theme keeps its
   verdict), merged jobs are untouched (a retried-into-merge job's wall
   is episode evidence), and the publish-gate refusals keep their own
   class themes. The advisory's `quota-exhausted` verdict — a
   pending-job market decision about dispatch, not a run failure — and
   the slot-throttle `pool` rows — scan-time log-tail detections that
   fire on recovered and in-flight runs alike — never join, and a wall
   receipt alone mints no job fact.
   The same ledger's `kind:'decision'` rows — the merge pipeline's own
   recorded action on the PR (`foldCrossReviewDecisions`, consumed
   through `crossReviewDecisionThemes`) — contribute the gate verdicts
   neither the review-verdict nor the merge-events join can always
   name: a `reject` action's `verdict-reject`/`review:*` codes theme
   `review` (plus `tier1-semantic-reject`/`semantic:*`, the second-pass
   semantic review's reject while the primary verdict approved), its
   `tier1-failed`/tier1 failure codes theme `checks` as deterministic
   verification evidence, and a `hold` action carrying a checks-gate
   code (`checks-unreadable`/`checks-stale`/`checks-missing`/
   `checks-not-successful`/`tier1-full-ci-missing`) themes `checks` —
   recorded CI-gate evidence for the heads that never produced a
   `check_observed` failure conclusion. Escalate, re-review and
   enable-auto-merge actions, kill-switch/paused/invalid-head holds,
   review-failed holds and every unmapped code are pipeline or
   reviewer-infrastructure states and never join; only a dated decision
   stamped at or before the job's terminal stamp orders against the
   close, the same claim rule applies, and merged jobs are untouched.
2. **Cluster.** Failed jobs group by engine, tier and reason theme (`timeout`,
   `empty`, `capacity`, `checks`, `format`, `review`, `other`). A cluster needs at least
   3 failures; its score is failures weighted by the lane's error rate (an
   unknown rate counts as 0, and the report says so).
3. **Hypothesize.** Each cluster maps to one bounded patch: a producer prompt
   overlay (at most 4 KB), lower effort for timeouts, a lower temperature for
   malformed output, or a higher `lambdaPressure` for capacity failures. At
   most 3 hypotheses are kept. Each must pass `validateHarnessHypothesis`; one
   that fails, changes nothing in force, or duplicates another is refused with
   its reason, never clamped. Patches the local evaluator can run
   (`prompts.producer`, `effort.local`) sort first and are marked testable.
4. **Dry run by default.** Without `--apply` nothing is written.
5. **Apply.** `--apply` submits each accepted hypothesis through
   `startExperiment()` as `daemon`: a held-out paired A/B on free local slots.
   A patch the evaluator cannot exercise is refused there and reported. A
   candidate config already measured to a verdict on the same task set is
   refused too — the recorded answer stands and only a different patch is a
   new experiment; crashed (`failed`) and cancelled runs stay re-queueable.
   The adoption gate and the 48 h canary are unchanged, and adoption stays a
   separate Leader class-B action.

The `weekly-harness-propose` automation template (Monday 07:30, created
disabled) runs the apply form once a week.

The daemon's `learn-propose` off-tick job runs the same fold on the
self-improvement cadence (`foundry.selfImprove`, every 20th resident tick,
beside `reward-sync` and `skill-nudge`) and records the accepted
hypotheses as OPEN through `recordHypotheses`
(`src/core/learn/propose-sync.ts`) — the DATA-only write the reflection
cycle's tuning derivation already uses, so dispatch-outcome failure
clusters reach the hypothesis pool without a human running the CLI. It is
a dry run only: no experiment is started, nothing is adopted, and cluster
scoring runs without lane health — each engine's score then weights by its
share of failed outcomes inside the same proposal window
(`engineFailureShare`), real ledger evidence rather than raw counts
(`laneHealthKnown: false` stays honest: no fleet snapshot was read). The
sync result carries that flag through and every pass journal's detail
records which evidence mode scored the fold (`lane=health` vs
`lane=share-fallback`), so the day a snapshot read is wired in the
journal shows it instead of looking identical to the share-scored
passes before it.
Hypothesis ids are
content-stable (`loop-<digest>` over the cluster key and patch), so a
cadence re-deriving the same evidence is refused 'already recorded'
instead of accumulating daily duplicates; a hypothesis the Leader or
`--apply` already tested is never re-offered. Every pass — healthy ones
included — journals one bounded row to
`metrics/improve-learn-propose.jsonl` under the runs dir
(`src/core/improve/learn-propose-pass-journal.ts`), and the report's
`sources` field records each of the eight evidence ledgers' read state
(`read`/`missing`/`unreadable`/`not-file` plus a truncation marker), so a
dark evidence pipeline no longer reports `state:'ok'` with all-zero
tallies indistinguishable from a healthy empty window;
`learn-propose-pass-backlog.ts` folds recurring adverse signals into
`improve discover`.
`--apply` already tested is never re-offered.

Recording alone does not test anything: an OPEN hypothesis reaches the
experiment queue only when something calls `startExperiment()`. Leader
memos auto-convert their own `hyp-*` hypotheses to `experiment.start`
actions, but the registry's other producers — learn-propose's `loop-*`,
the reflection cycle's `tuning-*` and insight sweeps — had no automated
road to the queue (only the manual `--apply` or the opt-in weekly
automation). The daemon's `hypothesis-promote` off-tick job on the same
`selfImprove` cadence closes that gap
(`src/core/learn/experiments.ts` `promoteOpenHypotheses`): it walks the
OPEN pool oldest-first and queues at most 3 exercisable hypotheses per
pass as `daemon`, and only while fewer than 4 experiments are queued or
running, so the idle/overnight runner's one-at-a-time drain stays the
bottleneck rather than the queue growing faster than it runs. The pass
reports honest buckets — `unexercisable` (the local evaluator cannot run
the patch; it stays OPEN), `alreadyQueued` and `alreadyTested` (the same
candidate config is already under test or already measured a verdict on
the held-out task set) — and records `startExperiment` refusals
verbatim. Queueing spends nothing and changes nothing in force; the
adoption gate and the 48 h canary are unchanged.
