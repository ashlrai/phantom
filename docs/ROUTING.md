# Typed routing decisions

`phm route decide --input <file|-> [--root <directory>] --json` returns an
advisory `route.decision.v1` report. It never launches a job, reserves capacity,
changes lane targets or overrides admission. `--root` defaults to
`$ASHLR_RUNS_DIR`, then `~/.ashlr-runs`.

## Copy-paste offline example

This uses disposable snapshots and one candidate, so no model call is needed.

```sh
route_demo=$(mktemp -d)
mkdir -p "$route_demo/queue"
cat > "$route_demo/models.json" <<'JSON'
{"codex.work":"gpt-6-sol","effort.codex.work":"high"}
JSON
cat > "$route_demo/queue/slots.json" <<'JSON'
{"codex-personal":{"target":2,"hard_cap":2}}
JSON
cat > "$route_demo/queue/admission.json" <<'JSON'
{"admit":true}
JSON
cat > "$route_demo/request.json" <<'JSON'
{"task_class":"bug-fix","repo":"phantom","tier_hint":"work","lane_candidates":["codex-personal"],"quota_state":{"codex-personal":"available"},"machine_state":{"admit":true,"running_by_lane":{"codex-personal":0}}}
JSON
phm route decide --input "$route_demo/request.json" --root "$route_demo" --json
```

From a source checkout, substitute `npm run dev -- route decide` for
`phm route decide`. Use `--input -` to read the same JSON shape from stdin.
Exit codes: 0 for a report (including deterministic fallback or no eligible
lane), 2 for usage/schema errors, 1 for unreadable input or an internal failure.
Errors are fixed JSON objects and never echo input or provider errors.

## Request and eligibility

See [Failover chains](#failover-chains) for optional job constraints and fallback planning.

## Failover chains

`phm route failover --input request.json --failed-lane seat --failure quota --json`
plans and selects without launching anything. Optional `--attempted a,b` skips
previous attempts; `--root` selects snapshots; `--record` requires request `job`
and appends a receipt to `metrics/jobs.jsonl`. Exit 0 selects a lane, 2 refuses.
All plans are `advisory:true`, `live:false` with `failover_dispatcher_unwired`.

Optional request fields: `job`, `needs` (at most 32 capability names),
`min_tier`, `max_cost_class` (local/included/metered), `data_class`
(public/internal/confidential/restricted), and up to three unique pins:
`"fallback":[{"lane":"backup","on":["quota","5xx","timeout","near_reset"]}]`.
Pins preserve order but never bypass gates. Without pins, eligible candidates
use the existing reset-first ranking; chains have at most three lanes and
never include the primary. `fallback_pinned` / `fallback_ranked` identifies
the source; `fallback_chain_empty` identifies an empty chain.

Every lane must pass admission, available quota, valid slots/model/capacity,
no hold, known running count and unsaturated slots, plus speed/mode adequacy.
Job gates require advertised capabilities, adequate tier_hint and advertised
slot tiers, cost at or below the ceiling, and sufficient data clearance
(missing clearance means public). Failover defaults to an included cost ceiling:
metered requires explicit `max_cost_class:"metered"`. Unknown cost/tier/capacity
fails closed. Capacity needs `observedAt` ISO evidence no older than 900 seconds
(at most 5 seconds future skew), non-null remainingPercent or positive credits,
and no passed reset. Zero remaining without credits is exhausted. Local lanes
codex-local/omlx require explicit pins. Primary selection is unchanged.

Exclusions include `admission_blocked`, `quota_unavailable`, `slot_invalid`,
`held`, `running_unknown`, `saturated`, `model_invalid`, `capacity_invalid`,
`tier_inadequate`, `missing_capability`, `tier_below_minimum`,
`tier_unavailable`, `tier_unknown`, `cost_class_unknown`, `cost_class_exceeded`,
`data_class_exceeded`, `capacity_unknown`, `capacity_stale`, `capacity_exhausted`
and `local_opt_in_required`. Selection skips attempted/failed lanes and mismatched
`on` kinds, returning `failover_quota`, `failover_5xx`, `failover_timeout` or
`failover_near_reset`; refusal returns `fallback_chain_exhausted`, plus
`failure_unknown` for an unsupported failure kind.

The pinned live dispatcher is NOT connected. A separately reviewed/re-pinned
integration must classify failures, retain the original chain/attempt history,
recheck fresh policy/admission/quota/capacity before every attempt, enforce
single-job execution and bounded retries, and append receipts. No plan or CLI
receipt is permission to spend, install or launch. Explain exposes nullable
`fallback_chain` and the last three matching job receipts as `fallback_used`.

The request requires `task_class`, `repo`, `tier_hint`, `lane_candidates`,
`quota_state` and `machine_state`, with optional `mode`, `job`, `needs`,
`min_tier`, `max_cost_class`, `data_class`, `work_class` and `fallback`.
Task classes use the existing
[Jev vocabulary](JEV-INTEGRATION.md). Tiers are `frontier`, `work`, `mid`,
`fast`. `work_class` is the market vocabulary (`bulk`, `standard`,
`judgment`) and is inert for live routing — the shadow policy joins outcome
evidence on it. Unknown fields, malformed identifiers and unknown tiers are
rejected. At most 64 lane candidates and 32 KiB of input are accepted.

Quota entries are `available`, `exhausted` or `unknown`. Only `available`
candidates qualify. Machine state requires a boolean `admit` and an explicit
nonnegative `running_by_lane` count for each eligible lane. Optional telemetry
is `load1`, `procs`, `worktrees` and `tick_age_s`; it cannot waive admission.
The caller supplies current evidence; this command cannot prove its freshness.

Registry reads are bounded to 1 MiB per regular file and refuse symlinks.
Both request and `queue/admission.json` must say `admit: true`. Missing or
malformed admission fails closed. `queue/slots.json` provides each lane's
`target`, `hard_cap`, optional `effective_target` and `held` flag. Held lanes
and lanes whose running count reaches any applicable cap are excluded.

`models.json` resolution matches launcher precedence: `<pool>.<tier>`,
`<pool>`, `<family>.<tier>`, `<family>`. Codex pools inherit `codex`, except
`codex-local`, which must have its own local model. Effort resolves from
`effort.<pool>.<tier>` then `effort.<family>.<tier>`, defaulting to `xhigh` for
frontier and `high` otherwise. Invalid configured model/effort values exclude
the candidate. Adaptive targets remain owned by dispatchd; this service reads
the effective slot/admission projection and never recomputes or writes it.

## Mode tiers and spend order

A job requests `"mode":"lite"`, `"normal"`, `"ultra"` or `"fusion"` in its
route request. Mode is a capability/cost class independent of company,
transport and queue scope (`tier_hint` stays `frontier|work|mid|fast`). A CLI
subscription seat, API key, Devin cloud/CLI resource or loopback model can fill
any class it qualifies for. Lite covers small efficient models; normal covers
Opus 5.5 / GPT-6.2 Sol peers; ultra covers Fable 5.2 / Astra 6.2 peers. Fusion
returns `route.pairing.v1`: an ultra lead plans/reviews and lite/normal
sidekicks implement. Missing roles stay null; no single-model downgrade occurs.

Exact known model classifications live in
[`model-mode-data.ts`](../src/core/run/model-mode-data.ts). Catalog entries
expose `modeTier`; single-route decisions expose `requested_mode`, selected
`mode_tier` and nullable `capacity` evidence. Unclassified models cannot satisfy
an explicit mode. Classify a custom connected model in `models.json`, for
example `"mode.my-loopback-model":"normal"`. Eligibility still requires
quota, admission and a free slot. Model identifiers can contain `:` and `/`.

### Gemini 4 and Antigravity

[Gemini 4 Neon](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/)
(released Nov 18, 2026; [model card](https://deepmind.google/models/model-cards/gemini-4-neon/))
is adapted from Carbon. Neon is fast enough for everyday frontier-quality work
and is the balanced work choice; choose Carbon for the hardest, long-horizon
tasks and Hydrogen for fast, routine work. These are model recommendations,
not fleet engine admission or merge authority.

Which Google seats reach Neon on included capacity, and the Workspace
`starter-quota` rule, are in [subscription capacity](SUBSCRIPTION-CAPACITY.md).

| Gemini API ID | Router mode | Use | USD / 1M tokens (input / cached input / output) |
| --- | --- | --- | --- |
| [`gemini-4-carbon`](https://ai.google.dev/gemini-api/docs/models/gemini-4-carbon) | ultra | Hardest frontier | $4 / $0.20 / $20 standard; $2 / $0.10 / $10 through Nov 30, 2026 |
| [`gemini-4-neon`](https://aistudio.google.com/docs/models/gemini-4-neon) | normal | Fast frontier/work quality | $3 / $0.15 / $15 |
| [`gemini-4-hydrogen`](https://ai.google.dev/gemini-api/docs/models/gemini-4-hydrogen) | lite | Fast everyday | $1.50 / $0.075 / $7.50 |

Each has a 1,048,576-token API context and a 65,536-token synchronous
output limit. These limits and token prices are for the API/AI Studio,
not Antigravity seat capacity.

The local-first router never adds Gemini API to the default provider chain.
To permit a metered escalation, the owner must add `gemini` to
`models.providerChain`, supply `GEMINI_API_KEY` and explicitly allow cloud
use. Cloud escalation still requires a non-empty escalation reason (other
than `none`), respects local-only mode and tries configured cloud providers in
order, skipping those without keys. If Gemini is selected, it defaults to
Neon; an explicit API model selection can choose Carbon or Hydrogen. A
request failure does not silently buy a retry from another Gemini model.

[`agy` (Antigravity CLI)](https://antigravity.google/blog/gemini-4-neon-in-google-antigravity/)
is a separate Google AI Pro/Ultra subscription seat, never a Gemini API fallback.
Neon is rolling out to paid seats, but the observed `agy` 1.5.3 model listing
did not offer it. Use only IDs returned by the specific seat's `agy models`.
For a seat that does not list Neon, the Gemini-family fallback is a listed
`gemini-4-hydrogen-high` (work) or `gemini-4-hydrogen-medium` (fast), then
a listed `gemini-3.8-flash-*` variant. The checked-in Mac launcher keeps
its pinned choices: `claude-opus-4-6-thinking` for frontier,
`gemini-3.8-flash-high` for work and `gemini-3.8-flash-medium` for fast.
It runs with `useG1Credits=false` and does not inherit API keys; the catalog
refresh does not change those choices or install a launcher.

Optional `queue/route-capacity.json` maps lane IDs to readings, for example:

```json
{"seat":{"resetAt":"2026-11-18T12:00:00Z","remainingPercent":1},"loopback":{"resetAt":null,"remainingPercent":null,"costPerMTok":0}}
```

Among lanes satisfying the requested minimum class, spend the allowance with
the closest future reset and positive remainder first (even below the calendar
margin), then zero-cost capacity, then lowest known marginal `costPerMTok`
(USD/M tokens). Missing cost is unknown, never inferred free from a subscription
catalog price. Stale/exhausted allowance is excluded unless positive
`creditBalance` remains. Invalid lane readings exclude that lane; missing
snapshots supply no evidence. Callers own snapshot freshness.

A lane may also carry `burnPerHour`, the measured window percent burned per
hour. With it the router knows the lane's runway (`phm pool runway`). A lane
that will run dry before reset (`starve`) takes only frontier work, or a job
kind that merges at least 0.3 PRs per launch over the last 24 hours, as `phm jobs yield` reports.
Other work goes elsewhere and prefers lanes that will reset with usage left (`spend`).
Without a burn rate the runway is unknown and changes nothing.

Explicit modes resolve deterministically without decision-model calls; reasons
include `mode-tier`, `reset-pressure`, `free-capacity`, `cheapest`, or `cost-prior`
when marginal price is unknown. Equal
economic priority falls back to ordinal model cost/latency priors and lane ID.
Without a mode, legacy queue-tier adequacy and bounded decision backends remain.
Backend output cannot override a better evidenced spending opportunity.

Save a job's route request as `queue/route-request.json`, then run
`phm route explain --json`: its nullable `decision` shows the selected tier,
reason codes and allowance/cost evidence (or the fusion pairing). Explanation
recomputes from local snapshots with zero model calls. Missing/invalid requests
yield `decision: null`; existing hysteresis and quality fields remain available.

## Legacy adequacy, cost and latency priors

The directive's table is encoded as ordinal preferences, with no invented
dollar prices or measured latency. The checked-in
[router benchmark](../benchmarks/router-eval/baseline.md) measures historical
lanes; it does not establish comparative Sol/Sonnet/Astra/Fable model latency.

| Models | Speed tier | Cost / latency preference |
| --- | --- | --- |
| Lite models (including Sonnet) | everyday | 1 / 1 |
| Normal models (including Opus, Sol) | workhorse | 2 / 2 |
| Astra, Fable | premium | 3 / 3 |
| Other configured models | tier hint | unknown, sorted after known priors |

`frontier` requires premium, `work` requires workhorse or premium, and
`mid`/`fast` accept everyday or above. After spend order, fallback sorts by
cost rank, latency rank, then lane ID. No low-effort route is invented;
each complete candidate tuple comes from the registry. Unknown model priors
are advisory policy defaults, never evidence of quality or free funding.

## Backend order and failure behavior

For multiple eligible candidates, the service asks local `fast` at
`http://127.0.0.1:8123/v1`, using the existing strict streaming client with
redirects refused, tools disabled and bounded request/response bytes. The
complete tuple is schema-validated and must match an eligible candidate.
Invalid output gets one schema retry across the whole chain. Further invalid
output escalates to the existing cheap Jev `resource-choice` client, then local
`strong`. A valid answer ends the chain. Availability, timeout, throttling,
budget or confidence failures go directly to deterministic fallback; they do
not generate extra paid retries.

Jev uses existing enablement, confidence threshold, kill switches, credentials,
call-count budget, cache and accounting. Local stages honor
`ASHLR_CLASSIFY_DISABLE` and `ASHLR_JEV_DISABLE`. Only bounded task class and
tier plus candidate policy metadata reach Jev, using ordinal choice IDs. No
repository identifier, prompt body, account name or machine telemetry is sent.

All stages share a 450 ms service budget: local attempts get at most 100 ms,
Jev gets at most 120 ms. There are at most four attempts. A client that ignores
abort still loses the race against the deadline. File reads, module loading,
CLI startup and host scheduling are outside this model-service budget; live
sub-500 ms end-to-end latency needs measurement on the deployed host.

Reports contain `lane`, `model`, `mode_tier`, `requested_mode`, `capacity`, `effort`, `speed_tier`, fixed `reason_codes`,
`path`, `duration_ms`, `attempts`, `candidate_count`, `schema` and `advisory`.
With no eligible candidates the four route fields are all `null`; there is no
synthetic runnable lane. No candidates or one candidate means zero model calls.

## Lane capability fit

`phm route fit --input <file|-> [--worktree <directory>] --json` answers one
question before a launch slot is spent: can this lane's sandbox do this job?

Each lane declares four capabilities: `gh`, `network`, `browser` and
`local_fs_outside_worktree`. A value is `true`, `false` or unknown. Today the
only declared fact is that `claude` has no `gh`: its sandbox cannot read the gh
config. Only a declared `false` refuses a route. Unknown is reported in
`unknown` and is never treated as proof either way.

The request is `{job, lane, prompt, candidates?, gh_context?}`. What the job
needs is inferred from the prompt with fixed patterns: `gh pr`, `gh run` and
`gh api` commands, requests to list open PRs, and requests to read failed-run
logs. The fleet CONTEXT block and sentences that forbid a tool are not needs.
No model is called.

The `route.fit.v1` report has `decision`, a typed `code` and one plain `line`:

| decision | meaning |
|---|---|
| `route` | The lane can take the job. |
| `route_skip` | The lane lacks a capability. `code` is `route_skip: lane lacks gh`; `next_lane` is the first candidate that can take it, or `null`. |
| `route_with_pack` | The lane lacks gh, but a gh context pack covers the job's read-only needs. |

### gh context pack

For a job that only reads PR or run data, the dispatcher fetches that data
outside the sandbox and passes it as `gh_context`
(`{repo, prs?, failed_run?}`) with `--worktree`. Phantom scrubs and bounds it,
writes `.ashlr/gh-context.json` in the worktree and returns `pack.prompt_note`
to append to the prompt. The note tells the worker to read the file instead of
calling gh, so no credential enters the sandbox. A section that was not
supplied is `null` (unknown), not an empty list. A pack never covers a gh
write such as `gh pr comment`; those jobs still move to another lane.

`phm queue --json` shows the same check for every ready job under
`routeSkips`. Wiring the check into the live dispatcher is a
[proposal for Security](proposals/lane-capability-route-fit.md); until it is
pinned, nothing here changes a launch.

## Dispatcher observation

The repository dispatcher samples the first valid ready row of each tick
against its post-tick snapshots, with task class `other`. It invokes the fixed
`~/.local/bin/phm route decide --input - --root ~/.ashlr-runs --json` command
with a 0.9-second subprocess timeout. Held/backed-off pools project exhausted
quota; other pools project available quota. This is an observation of dispatcher
state, not an independent provider quota probe.

It appends an allowlisted `route.explain.v1` record to
`metrics/route.explain.jsonl`. Observed decisions include the five typed fields
and bounded latency/attempt counts. Missing CLI, invalid output and timeout
record `status: unavailable`. Provider text and request bodies are never
persisted. Audit errors cannot hold admission. Decisions never feed launch,
lane targets, queue edits or model selection in this change.

No live dispatcher is installed by this change. Installation follows the
existing [dispatcher review and pin workflow](../contrib/mac/README.md#installing-the-dispatcher).
`phm route explain --json` adds the optional job `decision` to its hysteresis report.

The same journal now feeds the report's `typed_decisions` field: a bounded
`route.typed-decisions.v1` digest (`src/core/router/typed-decisions.ts`)
folds the newest `TYPED_DECISIONS_LEDGER_LIMIT` (8 MiB) of
`metrics/route.explain.jsonl` — `readTypedDecisions({runsDir?, limit?})` for
the file read, `foldTypedDecisions(text, path, truncated)` for the pure
fold. Rows count only under the exact producer contract (schema
`route.explain.v1`, the `route.explain` event, advisory `true`, a finite
epoch-second `ts`, and `status` `observed`/`unavailable`); an observed row
must also carry a decision inside the producer's own allowlist, so a row
the dispatcher could not have written counts as `invalid_rows`, never a
partial pick. The digest reports `records`, `observed`/`unavailable`
counts, top lane/model/reason-code tallies (each capped at eight), mean
and max for the recorded `duration_ms`, `attempts` and `candidate_count`
metrics, and the `oldest_ts`/`newest_ts` window. Malformed metric values
stay unrecorded (`known` counts only well-formed figures; means stay null
when none exist), a missing journal is `state: missing`, and a cut tail
reports `truncated: true`. The rows carry no job identity, so the digest is
fleet-level service evidence only — it describes what the typed layer
decided and how the call behaved, never which job it decided for, and it
routes, weights and applies nothing.

The report's `lane_auto` field is the sibling digest for the resident
fleet's own lane-auto verdicts: a bounded `route.lane-auto-decisions.v1`
fold (`src/core/router/lane-auto-decisions.ts`,
`readLaneAutoDecisions({journalPath?, limit?})` /
`foldLaneAutoDecisions(texts, path, truncated)`) over the dispatch
journal's `route.lane-auto.v1` `autoModel` receipts — the evidence
`chooseLaneAuto` attaches when a lane's `models.json` entry resolves
`auto`. The journal lives at `~/.ashlr/fleet/runtime/runs.jsonl`, outside
the runs directory the rest of the report reads, and rotates at
`RUNS_JOURNAL_MAX_BYTES` keeping one `.1.jsonl` predecessor; both tails
fold oldest-first so the retained window reaches back across a rotation,
each bounded by `readLedgerTail` with `truncated` marking a cut tail. A
dispatch row counts only under the writer's contract (`v: 1`,
`type: 'dispatch'`, parseable `at`, item id, `dispatched` boolean);
`landing` rows are skipped as the journal's other record kind, and a
receipt counts only under the exact `route.lane-auto.v1` producer contract
— closed lane/tier/reason vocabularies, the `models.json`-key `via` shape,
a positive finite `minimumSamples`, and a `candidates` array whose
entries validate field by field (bounded model, non-negative sample
count, rates in `[0, 1]`, non-negative finite cost). Anything less is
`invalid_rows`, never a partial pick; malformed candidate entries drop
while the receipt stands, matching the runtime-journal backlog's
`parseAutoReceipt` semantics (a non-string `model` folds as unnamed).
Per `lane`/`tier`/`via` config cell the digest reports receipt and
`scored`/`threshold-fallback`/`held` tallies plus the newest receipt's
recorded detail — `at`, `reason`, picked `model`, `minimum_samples` and
up to sixteen validated candidate score rows with `candidates_omitted`
accounting for the rest — capped at 32 cells most-receipts-first, with
`configs_omitted` for the remainder and `oldest_at`/`newest_at` bounding
the receipt-carrying rows (null when none recorded). A missing journal is
`state: missing` — an absent append-only journal means no recorded
lane-auto verdicts, not an error — while `unreadable`/`not-file` mean
evidence exists but cannot be trusted, and every tally stays empty rather
than zeroed. The digest routes, weights and applies nothing.

### Advisory lead/sidekick pairing

The report's `pairing` field is a typed `route.pairing.v1` advisory decision,
not dispatch authority. Optional `<runs>/queue/pairing-lanes.json` supplies
`{ "lanes": [{ "lane": "lead", "laneClass": "frontier", "available": true,
"pool": { "pool": "lead", "resetAt": null, "remainingPercent": null } }] }`.
Lane classes are `frontier` or `cheap`; pools may also carry `creditBalance`
and marginal `costPerMTok`. Lanes may carry `model` and `mode_tier`; an explicit
mode must agree with its lane class (ultra frontier, lite/normal cheap).
Missing or invalid input yields `pairing: null`; an empty list yields unassigned roles.
Existing runs snapshots do not publish this lane-class/calendar combination.

The pure `decidePairing(lanes, nowMs, { bottleneck })` contract assigns frontier
`plan`/`verify` and cheap `implement`, ordering each class by closest reset,
then free capacity, then cheapest; absent cost falls back to the calendar order.
Reasons are closed:
`reset-pressure`, `credits-only`, `no-capacity-evidence`, `no-frontier-lane`,
`no-cheap-lane`, `implement-escalated`, `paired`, `free-capacity`, `cheapest`. Only an explicit `implement`
bottleneck permits a second frontier lane to implement; route explain declares
no bottleneck. Assignments include reset, remaining allowance and burn pace;
unknown evidence is null, never invented capacity.
Zero remaining or stale allowance excludes a lane unless positive credits remain.
Positive allowance with a future reset is `reset-pressure` even when burn pace is zero.

## Recorded job outcomes

The reward feed records merge evidence once both the jobs-ledger receipt time
and the effective merge time have been reached. For merge and close verdicts,
the reward uses the repository identified by the verdict's GitHub PR URL or
its qualified repository field. If the receipt lacks repository evidence,
the feed uses the single distinct repository observed at the latest dispatch
timestamp at or before the outcome. Repository names are case-insensitive.
Missing or conflicting dispatch repository evidence leaves the reward's
repository null when the verdict supplies none.
If the latest dispatch receipts identify multiple distinct PRs, the reward
stays unwritten even when the verdict supplies only a repository or job ID.
These receipts may disagree across URL fields or across rows at the same
dispatch timestamp. Equivalent GitHub PR URLs count as one identity.
For pool attribution, each receipt at that latest dispatch timestamp supplies
its first valid `lane`, `pool` or `arm`, skipping case-insensitive `unknown`
placeholders. The reward records a pool when there is exactly one distinct
observed value at that timestamp. Missing or conflicting values leave the
pool null.

`phm router outcomes [--json] [--runs-dir <dir>] [--lane <lane>] [--limit <1..1000>]`
reads the newest bounded tail of `<runs-dir>/metrics/jobs.jsonl` (default
`ASHLR_RUNS_DIR`, then `~/.ashlr-runs`; 16 MiB retained) joined with the
same bound of `<runs-dir>/metrics/api-spend.jsonl`,
`<runs-dir>/metrics/work-market.jsonl`,
`<runs-dir>/metrics/empty-tags.jsonl`,
`<runs-dir>/metrics/merge-events.jsonl` and
`<runs-dir>/metrics/launch-cost.jsonl`, plus the reward-signal
substrate under the ASHLR home root
(`<ashlr>/metrics/reward-signals.jsonl`, `ASHLR_HOME` honored), and
reports one
`router.outcome.v1` record per job in that window, newest
first. Jobs receipts with a recognized ledger timestamp after report start
are excluded before outcome folding, PR attribution and handoff comparison.
An explicit merge, close or revert timestamp after report start also
withholds that verdict when the row's general timestamp is in range.
Receipts at the boundary and legacy receipts without a parseable timestamp
remain eligible. A lane on a receipt marked `launched: false` serves as a
fallback for queue diagnostics when no other receipt for the job records a lane.
Each record includes merge and revert state, CI first pass, cost, wall
time, recorded merge latency (`ttm_s` — the jobs-ledger `ttm_s`/`ttmS`
opened-to-merged seconds, taken only from the row that stands as the
merge verdict and cleared when a later verdict is not a merge), recorded
token usage (`tokens_total` — the finish row's `tokens_total`/`tokensTotal`
usage total, newest explicit row wins like `cost_usd` and `wall_s`), the
rest of the finish row's recorded usage block — `acus` (the Devin lane's
billed ACU spend, a different unit than `cost_usd` and never summed with
it), the token breakdown `tokens_in`/`tokens_out`/`tokens_cache_read`/
`tokens_cache_write`, and the bounded provenance labels `usage_source`
(the recorded measurement path) and `usage_missing` (the recorded
capture-gap reason) — plus the finish row's recorded diff size
(`diff_files`/`diff_lines`; `diff_lines` stays `null` when untracked
files made the line total unmeasurable),
`work_class`, the recorded repo cell (`repo` — the dispatcher's
repo name on its queue rows, joining only in the bounded
bare-name-or-`owner/repo` shape with the newest recognized value
winning like `lane`/`model`/`tier`; absolute paths, whitespace and
deeper paths are skipped, never recorded raw, and the field stays
`null` when no retained row recorded one), the batch's recorded
source-area label (`area` — the `batch_claim` row's stamp of the
shared batch's `batcher.area_of` output, `src/<a>/<b>`, `<top>/<a>`,
`test/<a>` or the `family:<PFX>` job-id fallback, joining on the
newest `claim`/`batch_claim` row under the same newest-claim-stands
rule as the lane override so a later solo claim clears it; solo
claims record none, rows of every other event never touch it, and
the value validates through the telemetry channel's `pr.areas`
label shape — it stays `null` for unbatched work, unknown not
"no area"), the batch session the
job's work ran inside (`batch` — the `RQ-BATCH-*` session id
`batch_claim`/`task_outcome` rows stamp in `batch` and a handed-off
member's `finish` row carries in `bundle`, the publish-time
`.bundled-in` link that is an explicit null on every other finish;
joining newest-explicit-wins like the lane override so a later solo
`claim` or a null-bundle finish clears an earlier membership, rows
of every other event never touch it, and the value validates
through the bounded `RQ-BATCH-`-prefixed identifier shape — it
stays `null` when no retained row tied the job to a batch session,
unknown not "no batch"), the job's recorded attempt identity
(`task_hash`/`prompt_hash`/`base_sha`/`rebase_hash` — the
launch_precheck digests dispatchd's `claim_identity` spreads onto
`claim` rows and the empty gate's `skipped_empty` declines:
`task_hash` is the sha256 of the normalized task text alone — job
id, attrs, case and whitespace excluded — so re-cuts under new job
ids, re-routes across lanes and retries on newer bases share one
identity, the same key the empty gate's `task_empty_repeat_24h`
count uses; `prompt_hash` the whole prompt file's sha256;
`base_sha` the upstream base commit; `rebase_hash`
launch_precheck.request_hash's digest on phantom
`RQ-DRAIN-PHX-REB-*` rebase jobs; each joins only in its bounded
lowercase hex shape — 64 hex chars for the digests, 40-64 for the
object id — newest recognized value winning like `model`/`tier`,
batch members' `batch_claim`/`task_outcome` rows carry no identity
spread so batch-only jobs read null — a recorded floor, never a
guessed identity — and all four stay `null` when nothing recorded
them), the finish-row
productivity verdicts (`empty`,
`exit_code`, `failure_class` — the recorded failure
classification, resolved `failure_class` → `failure_reason` →
`pool_error` on a finish row so non-devin lanes' causes join too, or
the fixed `reason` on a `launch_failed` row whose `action` is
`give_up` — the dead launch's recorded cause; retry receipts and
`launch_terminal` rows never join — and `empty_class`,
the row's recorded empty-diff classification in dispatchd's closed
`classify_empty` vocabulary `no_diff`/`error`/`unknown`; explicit row
fields only, `null` when unrecorded), the batch member's recorded
`task_outcome` word (a `task_outcome` event row's `outcome` in
dispatchd's closed `batcher.OUTCOMES` vocabulary
`done`/`skipped`/`failed`/`deferred`/`unreported` — the member's finish
boundary, since batch members get no per-member finish row), the
dispatch claim's recorded lane override (`lane_hint`/`lane_override` —
the pair a `claim`/`batch_claim` row writes when the launch left its
hinted lane: the preferred lane left and the recorded reason, the work
market's `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
codes or `batch_session` for a member that moved lanes with its
session; the newest claim stands, so a later on-hint claim clears an
earlier override, and advisory `failover` receipts never join), the
recorded dispatch claim itself (`claimed` — true once the retained
window carries at least one `claim`/`batch_claim` receipt for the
job, dispatchd's claim metric taking it off the ready line into a
launch attempt or batch session; sticky-true like `model` since a
claim is a historical dispatch fact preserved even when the attempt
was released or requeued, and the evidence the override pair cannot
express — an on-hint solo claim leaves the pair null and writes no
`model`/`batch`/`area` label yet still claims the job; it reads false
when no retained row recorded a claim, the same retained-tail lower
bound every field carries), the
dispatch-stamped job labels (`sublane`/`ab`/`arm` — the tags
dispatchd's `metric()` writes on every jobs row for the job: the
recorded sublane word, `fable` when the job's `.base.meta` declares
`SUBLANE claude:fable`, and the router-queue line's `ab=`/`arm=`
attributes, the A/B experiment tag and arm; each joins only in a
bounded mixed-case identifier shape with the newest recognized value
winning like `lane`/`model`/`tier`, and `arm` joins as the
experiment-arm label only on rows that also record an explicit
`lane` or `pool` since it doubles as a lane alias in this dialect —
or on rows carrying the `ab=` experiment tag, where the stamped
`ab=`/`arm=` pair makes it the arm label by definition and keeps it
out of the lane fallback; on rows where it was the lane fallback
`lane` already carries the value; all three stay `null` when nothing
recorded them), the
publish station's recorded verdict (`publish_class`/
`publish_inferred` — the `class`/`inferred` fields of the
jobs.jsonl publish receipts: reap-one.sh's RESULT-line fold records
`pr`/`archived`/`empty`/`denied`/`unknown`/`abort_<word>` and tags
reaper-inferred empties through the 12.1 heuristic; the value joins
only in the bounded lowercase label shape the producer's sanitizer
emits, the newest publish row carrying a recognized class wins like
the other newest-explicit scalars — a republish's newer verdict
supersedes an earlier abort and a publish row without one leaves the
standing record — rows of every other event never touch it,
including the outcomes reconciler's terminal MERGED/CLOSED publish
copies which are merge evidence, never a second publish, and
`publish_inferred` is `true` only when the standing verdict was
reaper-inferred, `false` on any other recorded verdict and `null`
whenever `publish_class` is; both stay `null` when no retained
publish row recorded a bounded class — unknown, not "no publish"),
the fleet's recorded launch-retry receipt
(`launch_fail_reason`/`launch_fail_class`/`launch_fail_action`/
`launch_fail_attempt` — the `reason`/`class`/`action`/`attempt`
fields of dispatchd's `launch_failed` receipts, the
launch_precheck.launch_failure vocabulary: `reason` the fixed
cause label joining only in the bounded identifier-label shape
`failure_class` uses, `class` the retryability verdict
(`retryable`/`permanent`), `action` the recorded
`retry`/`give_up` decision and `attempt` the cumulative failure
count under the job+prompt key joining only as a positive safe
integer; the row counts only on the `launch_failed` event name
with a bounded `reason`, class/action/attempt join independently
so a malformed value drops to `null` without discarding the
recorded reason, the newest recognized row replaces the quad
wholesale — attempt evidence that competes with nothing, so a
retried-then-relaunched job keeps its failure history — and rows
of every other event never touch it; all four stay `null` when no
retained launch_failed row named the job — unknown, not "every
launch succeeded")
and the
advisory `passk` join from
`eval.lane-scores.v1`. The report's `arms` block is the experiment
rollup those labels exist for: `foldExperimentArms`
(`src/core/router/experiment-arms.ts`) tallies every retained-window
outcome per recorded `(ab, arm)` pair — an outcome joins a cell when
either label is non-null, keyed on the pair so an arm recorded without
its experiment tag (or vice versa) tallies under its own honest key —
reporting jobs, resolved (`merged` non-null), held merges
(`merged === true` with `reverted !== true`, the weight fold's
held-merge rule), reverted merges, the held-merge rate
(`held / resolved`, null when no verdict was recorded), the CI
first-pass rate over its own known count, and the mean recorded
`cost_usd`/`wall_s` over their own known counts — every denominator
stated, unknown never zero-filled. Cells sort by jobs descending then
ab/arm and cap at 200; the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained outcome
carried an experiment label. The report's `models` block is the same
rollup for the recorded execution model: `foldModelOutcomes`
(`src/core/router/model-outcomes.ts`) tallies every retained-window
outcome per recorded `(lane, model)` pair — an outcome joins a cell
when `model` is non-null, keyed on the pair so the same recorded model
running under two lanes (or an outcome whose lane stayed unknown)
tallies under its own honest cell rather than blending — reporting
the same jobs, resolved, held, reverted, held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures the arms
block reports, each over its own stated denominator. This is the
model-level verdict the per-job `model=` label alone could not answer:
the weight fold's `(work_class, lane)` groups and the seat penalty's
per-resource pool both blend every model a lane ran into one figure.
Cells sort by jobs descending then lane/model and cap at 200; the
block covers the whole retained window, not just the `--limit` page,
and stays empty when no retained outcome carried a recorded model.
The report's `lanes` block is the same rollup for the recorded
executor lane: `foldLaneOutcomes`
(`src/core/router/lane-outcomes.ts`) tallies every retained-window
outcome per recorded `lane` — the jobs.jsonl `lane` cell or its
`pool`/`arm` dialect alias the outcome fold resolved — reporting the
same jobs, resolved, held, reverted, held-merge rate, CI first-pass
rate, mean `cost_usd`, mean `wall_s` and recorded merge latency
(`ttm_s_mean` over `ttm_known` — the opened-to-merged seconds the
weight fold's per-group `ttm_s_mean` reads), plus the recorded
empty-finish verdict and the merge-queue evidence the lane's
standing PRs carried: `mq_known` coverage and the per-signal
`mq_blocked`/`mq_check_failures`/`mq_required_check_failures`/
`mq_checks_passed`/`mq_conflicts`/`mq_retries`/`mq_recuts` member
counts — how many of the lane's merge-observed PRs recorded a formal
block, a failed or merge-blocking check observation, the
all-required-green `checks_passed` boundary, a merge conflict, a
merge-retry request or a recut request. The lane is the fleet's
primary routing
dimension — the dispatch claim picks the executor and every routing
label (sublane, ab, arm, lane_hint/lane_override, the market's
preferred/chosen lanes) hangs off it — so this is the per-lane
outcome verdict the per-job `lane=` label, the `models` block's
(lane, model) split, the launch-window lane-yield weight
(`lanes.yield.v1`'s last-50-launches merge yield feeding the
admission ranker), the lane-yield empty-rate verdict, `phm lanes
health`'s operational tallies, the weight fold's (work_class, lane)
proposals, lane-auto-score's fused index and the merge_queue_reasons /
merge_signals blocks pooled across every lane cannot show: which lanes
actually produce held merges, first-pass CI and diffs at what cost,
wall and merge latency over the whole retained window — pooling every
recorded outcome for the lane even when its model, tier, repo or
class stayed unrecorded — which lanes keep finishing empty while the
market keeps routing them work, and which lanes' PRs traverse the
merge queue clean versus fighting a block, a red check, a conflict, a
retry or a recut before they land. Cells sort by jobs descending then
lane and cap at 64; the block covers the whole retained window, not
just the `--limit` page, and stays empty when no retained outcome
carried a recorded lane.
The report's `tiers` block is the same rollup for the recorded queue
tier: `foldTierOutcomes` (`src/core/router/tier-outcomes.ts`) tallies
every retained-window outcome per recorded `tier` — an outcome joins a
cell when `tier` is non-null — reporting the same jobs, resolved, held,
reverted, held-merge rate, CI first-pass rate, mean `cost_usd` and
mean `wall_s` figures, plus the recorded empty-finish verdict
(`empty_known`/`empty`/`empty_rate` over the finish row's `empty`
field — the waste signal a merge-rate-only view cannot see, since a
job that finishes with no diff never reaches a merge verdict). The
tier is the queue's scope-budget axis — `frontier`/`work`/`mid`/`fast`
map to the tier-scaled session budgets in [docs/QUEUE.md](QUEUE.md) —
so this is the per-tier verdict the per-job `tier=` label and the
tier-as-secondary-key consumers (the lane-auto score index, the
`byModelTier` cost hints, the admission ranker's cohort prior) cannot
show: whether each budget actually produces held merges and diffs at
the rate the budget implies. Cells sort by jobs descending then tier
and cap at 64; the block covers the whole retained window, not just
the `--limit` page, and stays empty when no retained outcome carried
a recorded tier.
The report's `repos` block is the same rollup for the recorded repo
cell: `foldRepoOutcomes` (`src/core/router/repo-outcomes.ts`) tallies
every retained-window outcome per recorded `repo` — an outcome joins a
cell when `repo` is non-null, and a bare fleet name and an
`owner/repo` pair stay distinct recorded labels — reporting the same
jobs, resolved, held, reverted, held-merge rate, CI first-pass rate,
mean `cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict. The repo is the work market's allocation axis —
`repo_share` receipts in `metrics/work-market.jsonl` decide how much
dispatch attention each repository's ready work earns — so this is
the per-repo outcome verdict the per-job `repo=` label, the market's
attention receipts and the fleet eval report's post-merge `repo`
durability groups cannot show: which repositories' dispatched jobs
actually produce held merges, first-pass CI and diffs at what cost
and wall — and which repos' work keeps finishing empty or coming
back reverted while the market keeps feeding them attention. Cells
sort by jobs descending then repo and cap at 64; the block covers
the whole retained window, not just the `--limit` page, and stays
empty when no retained outcome carried a recorded repo.
The report's `classes` block is the same rollup for the recorded
`work_class` label: `foldWorkClassOutcomes`
(`src/core/router/work-class-outcomes.ts`) tallies every
retained-window outcome per recorded `work_class` — an outcome joins
a cell when `work_class` is non-null — reporting the same jobs,
resolved, held, reverted, held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict. The class is the work market's task-type axis —
`route_decision` rows in `metrics/work-market.jsonl` classify each
job's work and the weight fold's `(work_class, lane)` proposals and
lane-auto-score's fused `(lane, tier, work_class, model)` index both
key on it — so this is the per-class outcome verdict those fused-key
consumers cannot show: which kinds of dispatched work actually
produce held merges, first-pass CI and diffs at what cost and wall —
and which classes' work keeps finishing empty or coming back reverted
while the market keeps feeding them jobs. Because class joins ride
the market ledger's newest `route_decision` row, a cut market tail
(`market_truncated`) leaves the cells covering only the newest bytes.
Cells sort by jobs descending then `work_class` and cap at 64; the
block covers the whole retained window, not just the `--limit` page,
and stays empty when no retained outcome carried a recorded class.
The report's `publishes` block is the same rollup for the publish
station's recorded verdict: `foldPublishOutcomes`
(`src/core/router/publish-outcomes.ts`) tallies every
retained-window outcome per recorded `publish_class` — an outcome
joins a cell when `publish_class` is non-null — reporting the same
jobs, resolved, held, reverted, held-merge rate, CI first-pass rate,
mean `cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict and `inferred`, the count of standing publish
verdicts the reaper inferred rather than measured
(`publish_inferred === true`). The publish station is where finished
work either becomes a PR or dies — reap-one.sh's RESULT-line fold
records `pr` a pull request opened, `archived`/`empty`/`denied`/
`unknown` the recorded non-PR verdicts and `abort_<word>` the
publish gate's recorded refusal (`abort_secret_shape` the
secret-shape gate among them) — so this is the publish-yield verdict
the per-job `publish_class=` label, the finish→publish wait boundary
and every merge/CI/cost tally (which count only jobs that got past
the station) cannot show: of the work each verdict recorded, how
much became a held merge, how much died at the gate, and which
verdicts recur. A `pr` cell's merge rate is the publish-to-merge
yield; an `abort_*`/`denied`/`empty` cell's resolved count is the
recorded leak — merges there mean the verdict was superseded by a
later publish or the PR landed anyway. Cells sort by jobs descending
then `publish_class` and cap at 32; the block covers the whole
retained window, not just the `--limit` page, and stays empty when
no retained outcome carried a recorded publish verdict.
The report's `batch_sizes` block is the same rollup for the batch
session's recorded member count: `foldBatchSizeOutcomes`
(`src/core/router/batch-size-outcomes.ts`) tallies every
retained-window outcome per recorded `batch_size` — an outcome joins
a cell when `batch_size` is non-null — reporting the same jobs,
resolved, held, reverted, held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict. `batch_size` is the session's own receipt,
not the member's: dispatchd's `launch` row for the `RQ-BATCH-*` id
writes the claimed member count and its `finish` row the reaped
member count, and the outcome fold joins it onto each member
outcome through the shared session id (member rows never carry the
field). The member count is the batcher's dose axis —
`contrib/mac/batcher.py` forms sessions of bounded sizes (2 through
10 by default) and tunes them per lane — so this is the
dose-response verdict the per-job `batch_size=` label, the
batched/solo cohort tallies (which answer *whether* work ran
batched, not *how large* the session was) and the batcher's size
constants cannot show: whether size-8 sessions merge as often as
size-2 ones, at what cost and wall, and whether the recorded
empty-finish rate climbs with session size. Cells present by member
count ascending — the size ladder — then jobs descending, capped at
32 keeping the best-evidenced cells; the block covers the whole
retained window, not just the `--limit` page, and stays empty when
no retained outcome's batch session recorded a member count.
The report's `launch_failures` block is the same rollup for the
launch_failed receipt's recorded reason: `foldLaunchFailureOutcomes`
(`src/core/router/launch-failure-outcomes.ts`) tallies every
retained-window outcome per recorded `launch_fail_reason` — an
outcome joins a cell when `launch_fail_reason` is non-null —
reporting jobs, the standing receipt's `gave_up`/`retried` action
counts (`give_up` the line was dropped — budget spent or failure
permanent — `retry` it went back to ready.tsv under backoff; the
action describes the last recorded failure, not the job's final
state), the `permanent`/`retryable` class counts (the fleet's own
verdict on whether another attempt could succeed), the mean
recorded `attempt` over its own known count (retry-budget depth),
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, plus
the recorded empty-finish verdict — each over its own stated
denominator. The launch side of the fleet's churn story is what
this answers: `failure_class` borrows only the give_up row's
`reason` as a job's terminal cause, so a job that burned retries
and then launched read identically to one that never failed, and
a session-lifecycle abandoned count sees the row but keeps none of
its classification. Which classified launch causes recur
fleet-wide, how often the bounded budget is spent versus
recovered, and what the jobs behind each cause went on to produce
— a `gave_up` cell's resolved count is the recorded leak, merges
there meaning the job was requeued under a new key or landed
anyway. Cells sort by jobs descending then `reason` and cap at
32; the block covers the whole retained window, not just the
`--limit` page, and stays empty when no retained outcome carried
a recorded launch failure.
The report's `failure_classes` block is the same rollup for the
job's standing recorded failure classification:
`foldFailureClassOutcomes`
(`src/core/router/failure-class-outcomes.ts`) tallies every
retained-window outcome per recorded `failure_class` — an
outcome joins a cell when `failure_class` is non-null —
reporting jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd` and mean
`wall_s` figures, plus the recorded empty-finish verdict, each
over its own stated denominator. The class is the fleet's
recorded answer to "why did this job's work fail": the finish
row's `failure_class` (the devin lane's `devin_failure` labels —
`authentication`, `quota`, `failed_with_work`,
`failed_diff_unknown`, `failed_empty_unknown`), then
`failure_reason` (launch_precheck's `classify_empty_failure`
labels every lane shares — `launch_timeout`,
`provider_<pool_error>`, `agent_exit_nonzero`,
`exit_status_missing`) and `pool_error` (the slot-throttle
detector's closed CLS classes — `credits_exhausted`,
`usage_limit`, `model_capacity`, `rate_limit`), or a
`launch_failed` row's `reason` when its `action` is `give_up`;
the newest recognized row wins, so the field is the job's
standing recorded failure cause — kept even when a later
finish produced a diff, since a row without a recognized label
never clears it. The label mixes evidence kinds by design: a
finish classification and a launch give_up reason share one
vocabulary and the standing field does not record which receipt
supplied it — the cell is the job's newest recorded failure
cause, whichever side recorded it. This is the
transient-versus-terminal verdict no other surface shows: the
per-job `failure_class=` label answers one job at a time, the
`launch_failures` block keys on `launch_fail_reason` — every
classified launch death with its retry depth, blind to the
run-side finish classifications a launched-cleanly job records
— and the weight fold's `unknown_failure_classes` tallies the
same field only inside its unresolved-outcome cohort to
explain jobs that never landed. Which recorded failure causes
precede held merges and first-pass CI — failures a retry
recovered — and which precede work that never resolves or still
finishes empty, and whether the provider-side labels and the
agent-side labels carry different outcome profiles, were
unanswerable until now. The classification is attempt evidence,
not a terminal verdict: it stays recorded after a later attempt
succeeds, so a job that failed, retried and merged still
tallies — `merge_rate` is the recorded-failure cohort's
realized yield, correlation never a causal claim. Cells sort by
jobs descending then class and cap at 32; the block covers the
whole retained window, not just the `--limit` page, and stays
empty when no retained outcome carried a recorded failure
classification.
The report's `areas` block is the same rollup for the batch
claim's recorded source-area label: `foldBatchAreaOutcomes`
(`src/core/router/batch-area-outcomes.ts`) tallies every
retained-window outcome per recorded `area` — an outcome joins a
cell when `area` is non-null — reporting jobs, resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures, the recorded empty-finish
verdict, and the member `task_outcome` word tallies (`done`,
`skipped`, `failed`, `deferred`, `unreported` over its own known
count) — the session-end verdict the merge tallies cannot see.
`area` is the batcher's own grouping of the fleet's dispatched
work: `contrib/mac/dispatchd.py`'s `batch_claim` receipt stamps the
shared batch's `batcher.area_of` label — `src/<a>/<b>`,
`<top>/<a>`, `test/<a>` or the `family:<PFX>` job-id fallback — on
every member's claim, and the outcome fold keeps the newest
claim's usable label, so only batched member jobs carry it and
unbatched work joins no cell. This is the axis no other tally
covers: two repos' jobs can share `src/core/improve`, and a repo's
jobs spread across every area its prompts name, so "which source
areas' batched jobs produce held merges and diffs — and which keep
finishing empty or coming back reverted" is answerable here as
recorded evidence. The same fold feeds the batch-area improvement
backlog's adverse-signal items (recurring no-diff finishes,
recurring reverted merges). Cells sort by jobs descending then
`area` and cap at 64; the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained
outcome carried a recorded area.
The report's `empty_tags` block is the same rollup for the fleet's
recorded empty-job WHY tag: `foldEmptyTagOutcomes`
(`src/core/router/empty-tag-outcomes.ts`) tallies every
retained-window outcome per recorded `empty_tag` — an outcome joins
a cell when `empty_tag` is non-null — reporting jobs, resolved,
held and reverted merges, the held-merge rate, CI first-pass rate,
mean `cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict, each over its own stated denominator. The tag
is the fleet's post-hoc diagnosis of an empty episode the job
experienced: the daemon's `empty-tag-sync` off-tick job and `phm
jobs empty --record` append `job.empty-tag.v1` rows to
`metrics/empty-tags.jsonl` classifying each job's newest in-window
empty finish from its log tail into the closed five-tag vocabulary
(`already_done` — the work was already on master or a duplicate,
`pool_cap` — a model limit or quota wall, `blocked` — a missing
file, tool or permission, `no_change_needed`, `unknown` — the
classifier's own could-not-classify bucket;
src/core/fleet/empty-tags.ts). The tag attaches regardless of the
job's standing finish verdict and is written once per job, never
removed — so a job tagged `pool_cap` that later retried into a
merge still tallies, `merge_rate` carrying the diagnosed-episode
cohort's realized yield while `empty_rate` carries the share still
standing empty. This is the classifier-calibration verdict no
other surface shows: the per-job `empty_tag=` label answers one
job at a time, the weight fold's `unknown_empty_tags` diagnostic
tallies tags only inside its unknown-outcome cohort to explain
unresolved jobs rather than score the classifier, and the
empty-tag improvement backlog turns recurring tags into queue
items over a 72-hour window without joining outcomes — so which
diagnosed empty causes precede held merges and first-pass CI,
which precede work that never resolves or stays empty, and
whether the `unknown` bucket hides the same outcome profile as
the named causes were unanswerable until now. Cells sort by jobs
descending then tag and cap at 16; the block covers the whole
retained window, not just the `--limit` page, and stays empty when
no retained outcome carried a recorded tag — including when the
tags ledger was not read, which leaves every `empty_tag` null
(`empty_tag_state`/`empty_tag_truncated` report that coverage).
The report's `provider_walls` block is the same rollup for the
fleet's recorded provider-wall lane holds: `foldProviderWallOutcomes`
(`src/core/router/provider-wall-outcomes.ts`) tallies every
retained-window outcome per recorded (trigger, pattern) pair — an
outcome joins a cell when `provider_wall_pattern` is non-null —
reporting jobs, resolved, held and reverted merges, the held-merge
rate, CI first-pass rate, mean `cost_usd` and mean `wall_s` figures,
the recorded empty-finish verdict and `lane_known`, the count of
holds whose recorded `provider_wall_lane` joined in the bounded
lane-id shape, each rate over its own stated denominator. The wall
is dispatchd's confirmed provider-wall verdict: the usage/quota and
auth backoff scanners append one `autobackoff_hold` receipt through
`metric()` when a finished run's log tail matched a provider error
pattern and the lane was held — covering the auth walls the
session-handoff advisory never sees and the usage walls whose hold
landed where no advisory did. The fold derives `trigger` from the
producer's mirrored pattern tables (`usage-limit` for the
usage/quota family, `auth-failure` for the auth family, a recorded
`auth_failures` count marking the auth streak holds outright), keeps
the receipt's bounded `pattern` id as the signature and the held
lane in the bounded lane-id shape; the newest recognized hold row
replaces the triple wholesale, the helper-unavailable
`autobackoff_skip`/`authbackoff_skip` receipts never join, and a
pattern outside both tables still records its bounded id with
trigger null — that cell's family reads null, unknown, never
guessed. Cells key on the recorded (trigger, pattern) pair rather
than the trigger alone because the same pattern id can record under
either family (`claude_oauth_expired` sits in the producer's usage
table yet a row carrying `auth_failures` derives `auth-failure`), so
a dual-family pattern honestly occupies two cells. This is the
per-wall outcome verdict no other surface shows: the per-job
`provider_wall_*=` labels answer one job at a time, the weight
fold's `provider_wall_triggers` tallies triggers only as per-group
diagnostics and `unknown_provider_walls`/
`unknown_provider_wall_triggers` count holds inside its
unknown-outcome cohort, with
`unknown_provider_wall_lanes`/`unknown_provider_wall_patterns`
tallying the receipt's own recorded held lane and bounded
`pattern` signature over the same cohort (the pattern tallies even
when its id sat outside the mirrored trigger tables, its trigger
staying null while the signature still records), and the backoff
backlogs turn recurring
holds into queue items without joining outcomes — so which recorded
provider walls precede held merges and first-pass CI, which precede
work that never resolves or still finishes empty, and whether auth
walls and usage walls carry different outcome profiles were
unanswerable until now. The receipt is attempt evidence, not a
terminal verdict, and a hold describes the job's newest recognized
receipt — a job that recovered and merged still tallies, so
`merge_rate` is the walled cohort's yield, correlation never a
causal claim. Cells sort by jobs descending, then trigger
(unresolved families last), then pattern and cap at 24; the block
covers the whole retained window, not just the `--limit` page, and
stays empty when no retained outcome carried a recorded hold.
The report's `defers` block is the same rollup for the fleet's
recorded keep-queued launch verdict: `foldDeferOutcomes`
(`src/core/router/defer-outcomes.ts`) tallies every retained-window
outcome per recorded `defer_reason` — an outcome joins a cell when
`deferred === true` — reporting jobs, `covered` (the count of holds
whose row recorded a covering job in `defer_repeat_of`), resolved,
held and reverted merges, the held-merge rate, CI first-pass rate,
mean `cost_usd` and mean `wall_s` figures and the recorded
empty-finish verdict, each rate over its own stated denominator.
The hold is dispatchd's recorded "evaluated this ready line, kept it
queued" decision: `dispatch_deferred` when the job's request digest
is already covered (`duplicate-request` naming the earlier claim's
owner, `active-attempt` naming the job's own in-flight attempt),
`recut_admission` rows whose `action` is `defer` (`recut-in-flight`,
the loop identity's owner still running — `ready`/`skip` resolve the
blocker instead), and `precheck_parked` when the precheck parks the
line for a bounded retry (`files_and_tests_exist`,
`symbols_defined`, `unproven_completion`,
`invalid_or_unknown_receipt`). The fold keeps the newest
keep-queued receipt standing until a later
`claim`/`batch_claim`/`launch` dispatch, a skip-gate decline or a
recut `ready`/`skip` verdict supersedes it to `false`. The cell key
is the weight fold's `unknown_defer_reasons` vocabulary verbatim —
the bounded `defer_reason` label or `unlabeled` when the hold
recorded no reason — so the two surfaces share vocabulary. This is
the hold-precision verdict no other surface shows: the per-job
`deferred=`/`defer_reason=`/`defer_repeat_of=` labels answer one job
at a time, the precheck-park and ready-skip backlogs turn recurring
holds into queue items without joining outcomes, and the weight
fold's `unknown_deferred`/`unknown_defer_reasons` count holds only
inside its unknown-outcome cohort — so which recorded keep-queued
reasons precede held merges (work the fleet held for a covering
attempt or a bounded retry that landed anyway) and which precede
work that never resolves were unanswerable until now. A standing
hold is a launch decision, not a terminal verdict: merge and
outcome rows never supersede the defer verdict, so a job held and
later merged through the covering attempt or a requeue still
tallies, `merge_rate` carrying the hold cohort's realized yield.
Cells sort by jobs descending then reason and cap at 32; the block
covers the whole retained window, not just the `--limit` page, and
stays empty when no retained outcome's standing verdict is a
recorded keep-queued hold.
The report's `skip_declines` block is the same rollup for the skip
gate's standing recorded launch decline: `foldSkipDeclineOutcomes`
(`src/core/router/skip-decline-outcomes.ts`) tallies every
retained-window outcome whose standing verdict is a recorded
decline — `skipped === true`, the `skipped_empty`/`precheck_skip`
receipts dispatchd's empty-gate and precheck skip paths and
restock's empty gate append, which a later
`claim`/`batch_claim`/`launch` dispatch or the gate's own
`applied:false` dry-run receipt supersedes to `false` — per
recorded decline key: the weight fold's `unknown_skip_reasons`
vocabulary verbatim, the bounded `skip_reason` label (the empty
gate's `upkeep_empty_same_base`/`prompt_empty_same_base_24h`/
`task_empty_repeat_24h` reasons and bounded `code` strings like
`open_pr`/`dup`), `code:<n>` for a gate-code-only decline whose
`skip_code` precheck exit status is the only recorded label, and
`unlabeled` when the decline recorded neither. Each cell reports
jobs, resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, plus
the recorded empty-finish verdict, each over its own stated
denominator. A standing decline is a launch decision, not a
terminal verdict — merge and outcome rows never supersede the
skip verdict, so a job declined and later merged through another
path still tallies and a cell's `merge_rate` is the decline
cohort's realized yield: the decline-precision evidence no other
surface shows. `phm jobs skipped` folds the same receipts into a
per-job skip table without joining outcomes, `phm fleet
skip-reasons`/`dead-heads` report the queue side, the empty-gate
improvement backlog turns recurring declines into queue items
over its own window, and the weight fold tallies the reasons only
inside its unknown-outcome cohort to explain unresolved jobs — so
which recorded decline reasons precede held merges (work the
fleet declined to launch that landed anyway) and which precede
work that never resolves were unanswerable until now. Cells sort
by jobs descending then key and cap at 32; the block covers the
whole retained window, not just the `--limit` page, and stays
empty when no retained outcome's standing verdict is a recorded
decline.
The report's `noops` block is the same rollup for the fleet's
recorded terminal no-op verdict: `foldNoopOutcomes`
(`src/core/router/noop-outcomes.ts`) tallies every retained-window
outcome whose standing verdict is a recorded no-op — `noop ===
true`, the empty-family outcome rows (`DONE-NOOP` and kin) that
mark the fleet's "no publishable work needed" decision — per
recorded `noop_reason`: the weight fold's `unknown_noop_reasons`
vocabulary verbatim, the bounded label (`already-merged`, the
`target_pr_*` family, `recut-already-merged`, the precheck
retirement labels) or `unlabeled` when the verdict recorded no
reason. Each cell reports jobs, `covered` (the count of verdicts
whose row recorded a covering job in `noop_repeat_of` — the
recut verdict's prior attempt; the admission, repair-freshness
and restock retirements record no cover), resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures and the recorded
empty-finish verdict, each over its own stated denominator. The
verdict is dispatchd's recorded terminal answer for a queued job
whose target already resolved — its admission check finding the
job already merged or its target PR terminal, a recut's prior
attempt already landed, or restock's precheck retiring the line
— and it competes with the other launch-decision rows on row
order: the newest empty-family row marks it and resolves any
standing `skipped`/`deferred` verdict, while every newer
launch-decision receipt — a `claim`/`batch_claim`/`launch`
dispatch, a skip-gate row, a keep-queued receipt or a
`recut_admission` verdict — supersedes it to `false`. This is
the verdict-precision evidence no other surface shows: the
per-job `noop=`/`noop_reason=`/`noop_repeat_of=` labels answer
one job at a time, the `covers` block joins only the verdicts
that recorded a covering job, the weight fold's
`unknown_noop`/`unknown_noop_reasons` count verdicts only
inside its unknown-outcome cohort — never the ones that
resolved — and the summary `noop=` count carries no reasons.
The verdict is terminal in intent yet merge and outcome
evidence still lands independently — merge and outcome rows of
other phases are not launch decisions and never supersede the
no-op verdict, so a job no-op'd and later recorded as merged
still tallies — so which recorded no-op reasons coincide with
held merges (the fleet judged the work already covered and
the merge evidence stands — the expected signature for
`already-merged`, `target_pr_merged` and
`recut-already-merged`) and which precede work that never
resolves or closed unmerged (`target_pr_closed`, the precheck
retirement labels) had no aggregate answer. `merge_rate` is
the recorded no-op cohort's realized yield, correlation never
a causal claim that the verdict produced the outcome; the
untallied remainder is the not-no-op cohort — jobs whose
verdict was superseded, never recorded or aged out of the
tail — never guessed onto a reason. Cells sort by jobs
descending then reason and cap at
`NOOP_OUTCOMES_MAX_CELLS` (32); the block covers the whole
retained window, not just the `--limit` page, renders one
`noop_reason=` text line per cell before the outcome rows, and
stays empty when no retained outcome's standing verdict is a
recorded terminal no-op.
The report's `task_outcomes` block is the same rollup for the batch
member's recorded end-of-session word: `foldTaskOutcomeOutcomes`
(`src/core/router/task-outcome-outcomes.ts`) tallies every
retained-window outcome per recorded `task_outcome` — an outcome
joins a cell when `task_outcome` is non-null — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures and the
recorded empty-finish verdict, each rate over its own stated
denominator. The word is dispatchd's batch reap receipt
(`contrib/mac/batcher.py`'s closed five-word `OUTCOMES`
vocabulary): when a shared `RQ-BATCH-*` session ends, the reap
writes one `task_outcome` row per member — `done`/`skipped` hand
the member's line to its own publish while
`failed`/`deferred`/`unreported` requeue it to run solo under the
same job id — and the outcome fold keeps the newest recognized
word standing as `o.task_outcome`. This is the member's only
recorded per-member productivity verdict, since batch members get
no per-member finish row. The per-word conversion question went
unreported until now: the per-job `task_outcome=` label answers
one member at a time, the `areas` block nests the word counts
inside each source-area cell, the batch-cohort comparison counts
words per execution cohort for its retry-churn signal and
batcher.tune consumes the done+skipped ratio inside the producer
— so of the members recorded `done` or `skipped`, how many merged,
passed CI first time and at what cost and wall, and of the members
recorded `failed`, `deferred` or `unreported` and requeued to run
solo, did the solo retry convert — and did `unreported`, the
session's own could-not-report bucket, hide the same yield as the
named words or mark lost work — had no aggregate answer. The word
describes the batch session's end-of-session verdict, not the
job's final state: a member recorded `failed` that merged on its
solo retry still tallies under `failed`, so `merge_rate` is the
word cohort's realized yield — evidence worth seeing, never a
causal claim about which path produced the merge. `task_outcome`
null — solo jobs record no `task_outcome` row, and a member whose
receipt aged out of the retained tail reads the same — joins no
cell: the untallied remainder is the no-recorded-word cohort,
unbatched work plus members with no surviving receipt, never
guessed onto a word. Cells sort by jobs descending then word and
cap at 16 — the closed vocabulary bounds the honest cells, the cap
only guards a pathological ledger or future vocabulary growth;
the block covers the whole retained window, not just the
`--limit` page, and stays empty when no retained outcome carried
a recorded word.
The report's `hint_blocks` block is the same rollup for the
dispatch claim's recorded lane-hint blocking codes:
`foldHintBlockOutcomes` (`src/core/router/hint-block-outcomes.ts`)
tallies every retained-window outcome per distinct recorded code —
an outcome joins a cell for each distinct code its standing claim's
`lane_hint_blocked_by` list carries, cells overlapping by design —
reporting jobs, `hinted` (the count of joins whose claim also
recorded the blocked lane in `lane_hint`), resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures and the recorded empty-finish
verdict, each rate over its own stated denominator. The codes are
the market's clause-level verdict for why the job's hinted lane
could not take it: dispatchd spreads the rejected preferred lane's
`reason_codes` (`quota_exhausted`, `saturated`, `held`,
`provider_backoff`, `hysteresis_*`, `cost_class_*`,
`auth_failed_or_zero_quota`, `lower_rank` and kin) onto solo `claim`
rows as `preferred_lane_blocked_by`, and the outcome fold keeps the
newest claim's list under the same newest-claim-stands rule the
lane-override pair follows. A recorded empty list stays `[]` — the
market's own "nothing blocked it" verdict (the preferred lane was
unknown to the market or merely outranked rather than rejected) —
and joins no cell, as does an unrecorded field (`null`) and every
`batch_claim`, which never carries the record. This is the
clause-level blocking verdict no other surface shows: the per-job
`lane_hint_blocked_by=` label answers one job at a time, the weight
fold's `lane_blocked_known`/`lane_blocked_reasons` tally the codes
only as per-(work_class, lane) group diagnostics inside its
proposal evidence alongside its `lane_override_reasons` and
`market_rejected_reasons` code tallies and `unknown_market_*`
cohort diagnostics, and the route-journal backlog quotes the field
inside its hunt text without joining outcomes — so which recorded
blocking codes precede held merges and first-pass CI, which precede
work that never resolves or still finishes empty, and whether a
recorded block is capacity noise or a predictor of bad outcomes were
unanswerable until now. The codes describe the job's newest
recorded claim — a job that overrode its hint and then merged still
tallies, so `merge_rate` is the blocked cohort's realized yield,
correlation never a causal claim about the block. Cells sort by jobs
descending then code and cap at 32; the block covers the whole
retained window, not just the `--limit` page, and stays empty when
no retained outcome's standing claim recorded a blocking code.
recorded claude-recovery spawn links: `foldRecoveryOutcomes`
(`src/core/router/recovery-outcomes.ts`) tallies every
retained-window outcome per recorded spawn cause — an outcome
joins a cell when `recovery_parent` is non-null, the child side
of dispatchd's `claude_recovery` receipt (the exit-1/empty
respawn machinery that requeues a `<job>-CR1` child under a new
id) — reporting jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd` and mean
`wall_s` figures and the recorded empty-finish verdict, each rate
over its own stated denominator. The cell key is the recorded
`recovery_reason` in the bounded identifier-label shape
(`claude_exit_1_empty_repeated` today), or `unlabeled` when the
link recorded no usable cause — the same verdict-without-reason
convention the skip, defer and no-op folds keep. Each cell also
carries the parent side: `parents_known` counts the cell's
distinct recorded `recovery_parent` job ids that resolved to an
outcome inside the same retained window, and the `parent_*`
merge figures tally those parents' own standing verdicts — what
the attempts the respawn replaced finally recorded, the
respawn-precision verdict (a parent that landed anyway needed no
child; a parent that never resolved justified it). A parent
whose rows aged out of the window or never resolved stays
unknown and joins no parent figure, duplicate children naming
one parent count it once, and `parent_merge_rate` stays null
when no known parent recorded a merge verdict. This is the
respawn-yield verdict no other surface shows: the per-job
`recovery_*`/`spawned_recovery_*` labels answer one job at a
time, the weight fold's `recovery_children_known`/
`recovery_reasons`/`spawned_recovery_known` tally the links only
as per-(work_class, lane) proposal diagnostics, and the
claude-recovery backlog turns recurring spawn rows into queue
items without joining outcomes — so of the jobs the dispatcher
respawned, per recorded cause, how many merged, passed CI first
time and at what cost and wall, and how the replaced attempts
ended, had no aggregate answer. The link is spawn-time evidence,
not a launch or terminal verdict: a child that merged tallies
under its recorded cause, so `merge_rate` is the respawn
cohort's realized yield — evidence worth seeing, never a causal
claim that the respawn produced the merge. Outcomes with no
recorded link join no cell: the untallied remainder is the
no-recorded-respawn cohort — jobs never respawned plus parents
whose child aged out while `spawned_recovery` survived — never
guessed onto a reason. Cells sort by jobs descending then reason
and cap at 16; the block covers the whole retained window, not
just the `--limit` page, and stays empty when no retained
outcome carried a recorded spawn link.
The report's `nodes` block is the same rollup for the node pool's
recorded execution verdicts:
`foldNodeOutcomes` (`src/core/router/node-outcomes.ts`) tallies every
retained-window outcome per recorded node — an outcome joins the cell
its standing `node_id` names (`unlabeled` when the runner row that
supplied the verdict recorded no usable node label), once, since the
standing `node_outcome`/`node_id`/`node_pack` triple comes from a
single newest recognized `phm-node-runner.v1` finish row — reporting
jobs, the `succeeded`/`fenced`/`failed` verdict counts that partition
them, resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, the
recorded empty-finish verdict and `pack_known` (the count whose
standing runner row also recorded a pack — a coverage count, never a
rate), each rate over its own stated denominator. This is the
per-machine verdict no other surface shows: the per-job
`node_outcome=`/`node_id=`/`node_pack=` labels answer one job at a
time, the weight fold tallies verdicts only as per-(work_class,
lane) group evidence (`node_outcomes_known`/`node_verdicts`) plus
unknown-cohort `unknown_node_*` diagnostics that never attribute a
verdict to the machine that ran it, and the node bridge backlog
tracks offload leases, not executions — so which machines carry
reliable `succeeded` verdicts, which leak `fenced`/`failed`, and
whether node-attempted jobs still reach their merge, CI, cost and
wall evidence through the paths that produce it were unanswerable
until now. Node-pack jobs produce result artifacts, not pull
requests, so `merged` stays `null` for the pure offload cohort and
`merge_rate` reads the realized yield of whatever merge evidence the
window recorded — correlation, never a causal claim that the
machine caused the outcome. A job that fenced on one node and
succeeded on a later retry tallies once under the newest row's node
and verdict — the standing record, attempt-level churn stays in the
ledger. Cells sort by jobs descending, `unlabeled` last on ties,
then node id and cap at 24; the block covers the whole retained
window, not just the `--limit` page, and stays empty when no
retained outcome's standing runner row recorded a verdict.
The report's `session_pools` block is the same rollup for the node
session pool's recorded execution verdicts:
`foldSessionPoolOutcomes` (`src/core/router/session-pool-outcomes.ts`)
tallies every retained-window outcome per recorded verdict — an
outcome joins the cell its standing `session_pool_outcome` names,
once, since the standing `session_pool_outcome`/`session_pool_id`
pair comes from a single newest recognized `fleet.session-pool.v1`
finish row — reporting jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd` and mean
`wall_s` figures, the recorded empty-finish verdict and
`session_known` (the count whose finish row also recorded a
pool-run id — a coverage count, never a rate), each rate over its
own stated denominator. This is the per-verdict verdict no other
surface shows: the per-job `session_pool_outcome=`/`session_pool_id=`
labels answer one job at a time, the session-lease backlog counts
lease-expiry finishes without joining realized outcomes, and the
weight fold's per-group diagnostics never split the pool's recorded
verdicts — so whether pooled tasks whose attempt `completed`
versus lost its `lease-expiry` still reach their merge, CI, cost
and wall evidence through the paths that produce it was
unanswerable until now. The pool's `sessionId` is a fresh run id
per `phm fleet session run` invocation, so per-session cells would
be singletons — the verdict word is the only recorded per-task
discriminator. Pooled tasks produce queue result references, not
pull requests, so `merged` stays `null` for the pure offload
cohort and `merge_rate` reads the realized yield of whatever merge
evidence the window recorded — correlation, never a causal claim
that the verdict caused the outcome. A job that lease-expired on
one attempt and completed on a later retry tallies once under the
newest row's verdict — the standing record, attempt-level churn
stays in the ledger. Cells sort by jobs descending then verdict
and cap at 4; the block covers the whole retained window, not just
the `--limit` page, and stays empty when no retained outcome's
standing pool finish row recorded a verdict.
The report's `diff_sizes` block is the same rollup for the finish
row's recorded diff measurement:
`foldDiffSizeOutcomes` (`src/core/router/diff-size-outcomes.ts`)
tallies every retained-window outcome per recorded size band — an
outcome joins a cell when its standing finish row recorded a
usable `diff_lines` total (dispatchd's job_diff_metrics
additions-plus-deletions figure for the job's final tracked tree
against its launch base), banded on the fold's fixed ladder
(`lines_0`, `lines_1_99`, `lines_100_499`, `lines_500_1999`,
`lines_2000_plus`), or the `unmeasured` cell when the probe
recorded `diff_files` while `diff_lines` stayed null — untracked
files made the line total unknowable, a recorded coverage state
distinct from missing evidence — reporting jobs, resolved, held
and reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures, the recorded empty-finish
verdict and `diff_files_mean` (the mean recorded changed-path
count over its own `files_known` denominator). This is the
change-size dose verdict no other surface shows: the per-job
diff figures never print on the outcome line, the weight fold
reads the pair only as per-(work_class, lane) group means, the
outside-PR backlogs quote means for reverted merges only, and the
tier scope budgets (docs/QUEUE.md's file/line limits) are
constants, not evidence — so whether the fleet's recorded change
sizes track their merge, CI, cost and wall evidence the way the
budgets assume was unanswerable until now. The `lines_0` band
overlaps the recorded-empty cohort by construction — a zero-line
measured diff is what `empty === true` records — plus the rarer
zero-delta file touches; both are real recorded states, tallied as
measured. Outcomes with neither figure recorded — never finished,
pre-field rows, vitals-less dialects — join no cell: the untallied
remainder is the no-recorded-size cohort, never guessed onto a
band. The size describes the job's final tree at its last recorded
finish — a recut or retry that finished again replaces it
wholesale, and correlation never a causal claim that size caused
the outcome. Cells present ascending on the size ladder with
`unmeasured` last and cap at 16 — the closed vocabulary bounds
the honest cells, the cap only guards a pathological ledger or
future band growth; the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained
outcome's standing finish recorded a diff measurement.
The report's `cross_reviews` block is the same rollup for the
standing pull request's newest recorded cross-model review
verdict: `foldCrossReviewOutcomes`
(`src/core/router/cross-review-outcomes.ts`) tallies every
retained-window outcome per recorded verdict — an outcome joins
the cell its `cross_review.outcome` names, once, since the
standing `{outcome, at, reasons}` evidence comes from a single newest
recognized `kind:'review'` row joined through the job's standing
PR claim — reporting jobs, resolved, held and reverted merges,
the held-merge rate, CI first-pass rate, mean `cost_usd` and
mean `wall_s` figures, the recorded empty-finish verdict and
`at_known` (the count whose review record carried a parseable
`at` timestamp — the staleness signal a consumer weighs against
the merge timeline, a coverage count, never a rate), each rate
over its own stated denominator. This is the review-quality
verdict no other surface shows: the per-job `cross_review=`
label answers one job at a time, the weight fold tallies verdicts
only as per-(work_class, lane) group evidence
(`cross_review_known`/`cross_review`'s approve/reject/failed/
skipped counts) — a proposal diagnostic that sees only jobs
carrying a work_class or lane join and never prices the
verdicts — and the unknown-cohort `unknown_cross_review_*`
diagnostics explain unresolved jobs without scoring the
reviewer, while the Devin review-gate ledger (`review_load`) is
a different producer's observation of the same PRs. So which
recorded verdicts precede held merges and first-pass CI, which
precede work that never resolves or still stands empty, and
whether `failed`/`skipped` — review-process verdicts, not
judgments of the diff — hide the same outcome profile as the
judged `approve`/`reject` pair, had no aggregate answer. The
verdict describes the standing PR's newest recorded review, not
the job's final state — a job reviewed `reject` that later
addressed the findings and merged still tallies under `reject`,
so `merge_rate` is the reviewed cohort's realized yield per
verdict — correlation, never a causal claim that the verdict
caused the outcome. An undated review receipt (`at` unparseable)
still tallies its verdict but joins no `at_known`, and joins the
outcome at all only while the job has no recorded resolution
time — the same resolvedAt cutoff the per-job join applies.
Outcomes with no recorded review join no cell: the untallied
remainder is the unreviewed cohort — jobs that never claimed a
PR, whose PR attracted no recorded verdict, whose review
evidence aged out of the retained tail, or whose ledger was not
read — never guessed onto a verdict. The four producer words
partition the cohort. Cells sort by jobs descending then verdict
and cap at 8; the block covers the whole retained window, not
just the `--limit` page, and stays empty when no retained
outcome's standing PR claim carried a recorded review verdict.
The report's `cross_review_reasons` block is the same rollup one
dimension deeper — the reviewer's recorded WHY against realized
outcomes: `foldCrossReviewReasonOutcomes`
(`src/core/router/cross-review-reason-outcomes.ts`) tallies every
retained-window outcome per distinct (verdict, reason code) pair —
an outcome joins a cell for each distinct code its standing
review's `reasons` list carries, so cells overlap by design, the
same rule `market_reasons` keeps — reporting jobs, resolved,
held and reverted merges, the held-merge rate, CI first-pass
rate, mean `cost_usd` and mean `wall_s` figures, the recorded
empty-finish verdict and `at_known`. The codes are the newest
`kind:'review'` row's `reasons` in the producer's closed
vocabulary — `correct-and-scoped`/`tests-adequate` on approvals,
the rejection findings (`incorrect-logic`, `missing-tests`,
`weakens-tests`, `weakens-security`, `out-of-scope`, `incomplete`,
`unsafe-side-effects`, `suspicious-instructions`,
`unreadable-diff`, `other`) — joined on `cross_review.reasons`
under the same latest-review and conflict-withholding rules the
verdict follows. This is the review-why verdict no other surface
shows: the per-verdict `cross_reviews` block scores the verdict
alone, the weight fold counts verdicts only as per-(work_class,
lane) group evidence, and the xreview backlog folds the raw
ledger rows into recurrence items without joining realized
outcomes — so which recorded codes precede held merges and
first-pass CI, which precede work that never resolves or still
finishes empty, and whether a `reject` citing `unreadable-diff`
carries the same outcome profile as one citing `out-of-scope`,
had no aggregate answer. The pair describes the standing PR's
newest recorded review, not the job's final state — a job
reviewed `reject` citing `missing-tests` that later added them
and merged still tallies under (reject, missing-tests), so
`merge_rate` is the cited-reason cohort's realized yield —
correlation, never a causal claim that the code caused the
outcome. A recorded empty list (`[]`, what `failed`/`skipped`
rows carry) and outcomes whose review evidence stayed
unrecorded (`cross_review` null, or `reasons` null — an unread
tail, a conflicting newest timestamp, a row with no recognizable
list) join no cell: the untallied remainder is the
no-recorded-reason cohort, never guessed onto a code. Cells
sort by jobs descending then verdict then code and cap at 64 —
the closed vocabulary bounds the honest cells at forty-eight
pairs, the cap only guards a pathological ledger or future
vocabulary growth; the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained
outcome's standing review recorded a usable reason list.
The report's `market_reasons` block is the same rollup for the
work market's own routing verdict:
`foldMarketReasonOutcomes` (`src/core/router/market-reason-outcomes.ts`)
tallies every retained-window outcome per recorded
`route_decision` reason code — an outcome joins a cell for each
distinct code its standing decision's `reason_codes` list carries
(the same newest-decision collapse that fills `market_reasons`,
under the same `market_state` health), reporting jobs, `chosen`
(the count whose decision also recorded a `chosen_lane` — a
coverage count, never a rate), resolved, held and reverted merges,
the held-merge rate, CI first-pass rate, mean `cost_usd` and mean
`wall_s` figures and the recorded empty-finish verdict. This is
the decision-code verdict no other surface shows: the per-job
`market_reasons=[...]` label prints the list but never aggregates
it, the weight fold tallies the codes only inside its
unknown-cohort `unknown_market_reasons` diagnostic — queue-side
context never joined to realized outcomes — and the
market-ranking backlog folds the decision rows' `ranking_inputs`
quality signals into recurrence items without touching outcomes
at all. The vocabulary is the dispatcher's own bounded reason-code
table — `preferred_lane`/`healthy_capacity` behind a chosen lane,
the `resource_fit`/`unknown_preference`/`preferred_lane_fallback`
override causes, the `hysteresis_*` residency and move-cap holds,
`hard_down`/`residency_elapsed` prior-pool switches and the
`no_runnable_lane`/`global_admission`/`invalid_requirements`
unrouted verdicts — so the block answers which recorded routing
causes precede held merges and first-pass CI, which precede work
that never resolves or still finishes empty, and whether a
capacity-driven or hysteresis-held routing yields the same as a
hint-honored one. Cells overlap by design — a decision citing
several causes honestly evidences each — and the unrouted codes
read `chosen` near zero by construction, which the count makes
visible rather than implied. Outcomes whose standing decision
recorded no usable code list — `market_reasons` null (no
decision row, an unread market tail, a conflicting newest
timestamp) or a recorded empty list — join no cell: the untallied
remainder is the no-recorded-reason cohort, never guessed onto a
code. The codes describe the job's newest recorded routing
decision — correlation, never a causal claim that the cited
cause produced the outcome. Cells sort by jobs descending then
code and cap at 32 — well above the bounded vocabulary, the cap
only guards a pathological ledger or future code growth; the
block covers the whole retained window, not just the `--limit`
page, and stays empty when no retained outcome's standing
decision recorded a reason code.
The report's `market_moves` block is the same rollup for the
work market's recorded routing decisions:
`foldMarketMoveOutcomes`
(`src/core/router/market-move-outcomes.ts`) tallies every
retained-window outcome per recorded
(`market_preferred` → `market_lane`) pair — the newest
`route_decision` row's `preferred_lane` hint and `chosen_lane`
pick, both verbatim with null halves kept — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, the
recorded empty-finish verdict, `overridden` (the count whose
decision also recorded an `override.reason` — the market's own
verdict it moved off the hint) and the decision-vs-launch
fidelity counts: `landed` when the job's standing claim lane
equals the market's chosen lane, `diverged` when it ran on a
different recorded lane, and `ran_anyway` when the market
routed nowhere (`chosen_lane` null inside a recorded decision)
yet the job still ran on a recorded lane. An outcome joins a
cell when its standing decision recorded any market verdict —
a non-null lane, preferred, override, reason or rejected field,
the same newest-decision presence test the per-job labels keep —
so a recorded route-nowhere decision tallies under a null
chosen half and an open-hint decision under a null preferred
half; the untallied remainder is the no-decision cohort — jobs
the market never decided, whose decision row recorded no
verdict field at all, or whose market ledger was not read —
never guessed onto a pair. The pair names decision-side intent,
not the launch record: the claim rows' `lane` is where the job
actually ran, and a later hysteresis release, batch move or
lane change can legitimately diverge from the market's pick —
`landed`/`diverged`/`ran_anyway` measure exactly that gap, each
a coverage count, never a rate, and an outcome whose lane
stayed unrecorded counts in none of them. This is the
move-outcome verdict no other surface shows: the per-job
`market_*=` labels answer one job at a time, the weight fold
tallies `market_reasons` codes only as per-group diagnostics
without outcomes, and `phm fleet unfed` counts hinted→chosen
pairs fleet-wide without merge, CI, cost or wall evidence — so
which recorded moves precede held merges and first-pass CI,
which precede work that never resolves or still finishes
empty, whether the market's own override reasons perform
differently from hint-confirming picks, and how often the
fleet runs a job the market routed nowhere, had no aggregate
answer. Cells sort by jobs descending then the recorded pair
with null halves first and cap at 128; the block covers the
whole retained window, not just the `--limit` page, and stays
empty when no retained outcome carried a recorded market
decision.
The report's `market_rejected` block is the same rollup for the
work market's recorded per-lane rejections:
`foldMarketRejectedOutcomes`
(`src/core/router/market-reject-outcomes.ts`) tallies every
retained-window outcome per recorded (rejected lane, reason
code) pair — the `rejected_lanes` entries of the same newest
`route_decision` collapse that fills `market_rejected`, each
entry's bounded lane id crossed with its recorded
`reason_codes` (`missing_capability`, `tier_unavailable`,
`tier_ceiling_exceeded`, `repo_unserved`,
`data_class_exceeded`, `local_opt_in_required`,
`local_execution_required`, `cost_class_unknown`,
`cost_class_exceeded`, `held`, `auth_failed_or_zero_quota`,
`quota_exhausted`, `provider_backoff`, `saturated`, the
`unavailable` verdicts like
`invalid_capability_advertisement`, the `hysteresis_*` holds
the residency/move-cap decision appended for
would-have-chosen candidates, and `lower_rank` for eligible
lanes ranked below the pick) — reporting jobs, `chosen` (the
count whose standing decision also recorded a `chosen_lane` —
a coverage count, never a rate), resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures and the recorded
empty-finish verdict. An outcome joins once per distinct
(lane, code) pair its standing decision's rejection record
carries — cells overlap by design, the same rule the
market_reasons and hint_blocks folds keep, since one
decision's refusal record honestly evidences every lane it
turned down and every cause it recorded. This is the
refusal-surface verdict no other surface shows: the per-job
`market_rejected=[lane:code+code;...]` label answers one job
at a time, the market_moves block tallies only the chosen
side, the market_reasons block tallies only the
decision-level codes, the hint_blocks block sees only the
rejected preferred lane's codes claim-side on solo claims
(`batch_claim` rows never carry the field), and `phm fleet
unfed` counts per-lane blocking codes fleet-wide without any
outcome join — so which lanes the market refused, for which
recorded causes, and whether refused-but-routed jobs merge
and pass CI at the same rate route-nowhere cohorts do, had
no aggregate answer. `chosen` separates the two: refused
entries on decisions that still picked a lane read chosen
near jobs, while a `no_runnable_lane` decision's every-lane
refusal reads chosen = 0 by construction — the count makes
that visible rather than implied. A refused lane whose
recorded reason list stayed unrecorded (`null`) or empty
(`[]`), a recorded empty rejection list and outcomes whose
market verdict stayed unrecorded (`null` — no decision row,
an unread market tail, a conflicting newest timestamp)
join no cell: the untallied remainder is the
reason-unrecorded or no-decision cohort, never guessed onto
a pair. The refusals describe the job's newest recorded
routing decision — a job refused from a lane and then merged
through another still tallies, so merge_rate is the
refused-cohort's realized yield, correlation never a causal
claim. Cells sort by jobs descending then lane then code and
cap at 64; the block covers the whole retained window, not
just the `--limit` page, and stays empty when no retained
outcome's standing decision recorded a lane refusal with a
usable reason code.
The report's `market_views` block is the same rollup for the
work market's recorded per-lane view at decision time:
`foldMarketViewOutcomes`
(`src/core/router/market-view-outcomes.ts`) tallies every
retained-window outcome per recorded (signal, band) pair — the
`ranking_inputs` snapshot each `route_decision` row carried,
joined as `market_view` for the lane that actually ran the
job: the lane's recorded `yield_rate` and `empty_rate`
([0, 1] fractions on the shared quartile ladder), its
recorded `latency_s` model-latency estimate (the fleet's
canonical seconds ladder), the derived `utilization`
(recorded `running`/`target`, a saturation-aware ladder whose
top band is the market's own `running >= target` verdict), the
derived `advisory_utilization` (recorded `running` over the
fleet resource plan's `advisory_target` ceiling, on the same
ladder — under 1 is the market's own `below_advisory_target`
verdict), the derived `deadline_lead_s` (the recorded
`deadline_priority` epoch minus the decision row's timestamp —
seconds until the lane's soonest expiring quota window, on its
own urgent-to-distant ladder) and the recorded
`spend_down.projected_unused_pct` (the projected unspent
subscription allowance, a [0, 100] percentage on a quartile
ladder), plus the recorded `cost_class`/`posture` bounded
labels kept verbatim — reporting jobs, resolved, held and
reverted merges,
the held-merge rate, CI first-pass rate, mean `cost_usd` and
mean `wall_s` figures, the recorded empty-finish verdict, the
count of recorded figures for the signal (`figure_known`) and
the exact in-band mean of that figure (`figure_mean`; label
cells carry no figure, so `figure_known` stays 0 there). An
outcome joins once per recorded view field — up to nine cells
per job, the same overlap rule the market_reasons and
market_rejected folds keep. This is the market-calibration
verdict no other surface shows: the per-job `market_view=`
label answers one job at a time, the market_moves block tallies
only the chosen side, the market_rejected block tallies only
the refusal surface, the unfed report counts per-lane
blocking and utilization fleet-wide without any outcome join,
and the market-ranking backlog folds the same `ranking_inputs`
into recurring-adverse lane items without touching realized
outcomes — so whether the lane-quality and capacity readings
the market sorted on at decision time predict the merge, CI
and empty outcomes of the jobs that lane ran had no aggregate
answer. The view describes the lane that ran the job at its
newest recorded decision — decision-time market evidence about
the executor, correlation never a causal claim that the
reading produced the outcome; a job re-routed after the
decision keeps the newest decision's view of its standing
lane. Outcomes with `market_view` null — no resolved decision,
no standing lane (unlaunched outcomes), a lane the decision
never named, or a decision without `ranking_inputs` — and
outcomes whose field stayed null for a given signal join no
cell for that signal: the untallied remainder is the
no-reading cohort, never guessed onto a band — a lane with no
recorded deadline, advisory target or fresh spend-down
projection likewise joins no cell for those signals rather
than banding as zero. Cells present
signal by signal in declaration order — `yield_rate`,
`empty_rate`, `latency_s`, `utilization`,
`advisory_utilization`, `deadline_lead_s`,
`spend_down_projected_unused_pct`, `cost_class`,
`posture` — numeric ladders running low to steep and label
cells alphabetically, capped at 48; the block covers the whole
retained window, not just the `--limit` page, and stays empty
when no retained outcome's standing decision recorded a market
view for the lane that ran it. The same `market_view` pairs feed
a per-lane calibration check the pooled bands cannot see:
`foldMarketViewCalibration`
(`src/core/router/market-view-calibration.ts`) scores each
lane's recorded `yield_rate`/`empty_rate` against the realized
held-merge/empty verdicts of the jobs that lane ran — Brier
score plus signed mean gap per lane — and the
market-view-calibration backlog feed
(`marketViewCalibrationBacklogItems` in
`src/core/improve/discover.ts`) turns a lane whose estimate is
materially biased (the scored-pair floor plus the absolute gap
bar, bias wide enough to reorder `choose()`'s eligible-lane
sort) into self-improvement work, so a lane the market keeps
ranking on a wrong signal becomes a queue item rather than
silently skewing every close ranking.
The report's `merge_signals` block is the same rollup for the
merge queue's own per-PR signals:
`foldMergeSignalOutcomes` (`src/core/router/merge-signal-outcomes.ts`)
tallies every retained-window outcome per recorded signal kind —
the counted dimensions of the joined `merge_queue` record:
`blocked` (any recorded in-vocabulary blocker, summed as the
distinct recorded reasons per job), `conflict`, `check_observed`
(check rows of any conclusion), `check_failed`,
`required_check_failed`, `checks_passed` (the all-required-green
boundary), `retried`, `retry_failed`, `recut`, and the
`auto_merge_enabled`/`auto_merge_disabled` toggles (the record's
last recorded toggle, one observation per job). An outcome joins a
cell for each kind its standing `merge_queue` record carries —
cells overlap by design, the same rule the hint_blocks and
market_reasons folds keep, since one PR's queue history honestly
evidences several kinds at once (`check_failed` inside
`check_observed`, `required_check_failed` inside `check_failed`,
`retry_failed` beside `retried`, `blocked` beside whichever
friction the block recorded). Each cell reports jobs, the summed
recorded instances of the kind (`observations` — blocker-reason
counts for `blocked`, row counts for the count kinds, one per job
for the auto-merge states — a magnitude count, never a rate),
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures and
the recorded empty-finish verdict, each rate over its own stated
denominator. This is the queue-friction verdict no other surface
shows: the per-job `merge_queue=` label prints the whole
collapsed record but never aggregates it, the weight fold tallies
the counts only as per-(work_class, lane) group evidence
(`merge_queue_*_known` coverage counts and the unknown-cohort
`unknown_merge_queue_*` diagnostics) — proposal-group diagnostics
that never join realized per-signal outcomes — and the merge
latency readers score per-PR queue delay without touching job
outcomes at all. The block answers which recorded queue signals —
including friction recorded without any `blocked` row, like a
conflict the queue never formally blocked on, a retry that later
passed or a recut that landed — precede held merges and first-pass
CI, which precede work that never resolves or still finishes
empty, and whether formally blocked PRs carry the same outcome
profile as the friction-only cohort. The signal describes the
PR's whole retained queue record, not necessarily the attempt
that produced the outcome, and the auto-merge kinds record only
the ledger's last toggle — earlier toggles are history the
collapse already dropped — so `merge_rate` is the recorded
cohort's realized yield, correlation never a causal claim that
the signal caused the outcome. Outcomes whose `merge_queue` is
null — no claimed PR, no qualifying merge-events row for it, or
an unread/cut merge-events tail — and outcomes whose record
carried only untallied row kinds (bare
opened/queued/eligible/merged/closed state rows with no counted
signal) join no cell: the untallied remainder is the
no-recorded-signal cohort, never guessed onto a kind. Cells sort
by jobs descending then signal and cap at
`MERGE_SIGNAL_OUTCOMES_MAX_CELLS` (16 — the vocabulary is the
fixed eleven-kind table, the cap only bounds a pathological
ledger); the block covers the whole retained window, not just
the `--limit` page, and stays empty when no retained outcome's
standing PR claim carried a recorded queue signal.
The report's `wall_times` block is the same rollup for the
finish row's recorded run wall time:
`foldWallTimeOutcomes`
(`src/core/router/wall-time-outcomes.ts`) tallies every
retained-window outcome per recorded duration band — the
standing `wall_s`, the wall-clock seconds dispatchd's finish
receipts stamp, banded on the fold's fixed ladder
(`secs_0_59`, `secs_60_299`, `secs_300_899`, `secs_900_3599`,
`secs_3600_7199`, `secs_7200_plus`) whose edges sit on the
dispatcher's own reap constants — `secs_60_299` collects the
finishes below `JOB_MAX_RUNTIME_MIN_S`'s 300-second floor,
`secs_3600_7199` the runs approaching the default cap and
`secs_7200_plus` the finishes at or past `JOB_MAX_RUNTIME_S`'s
two-hour default — reporting jobs, resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean
`cost_usd`, mean `wall_s` and the recorded empty-finish
verdict. Every cell member carries a recorded `wall_s` by
construction, so `wall_known` equals `jobs` inside a cell and
`wall_s_mean` is the exact in-band mean — where the band's mass
sits between its edges. An outcome joins a cell when its
standing wall figure is non-null — the newest recognized value
across the retained rows, the same newest-explicit rule the
other finish fields keep — so the untallied remainder is the
no-recorded-wall cohort: jobs that never reached a finish,
pre-field rows and vitals-less dialects, never guessed onto a
band. This is the time dose-response verdict no other surface
shows: the per-job `wall_s=` label answers one job at a time,
every sibling tally reports `wall_s_mean` inside its own cell
without banding the dose itself, the weight fold reads wall
only as per-group means, the lane-yield verdicts consume it
inside their own projections, and the tier scope budgets price
files and lines, never minutes — so whether the fleet's
recorded run durations track their merge, CI, cost and wall
evidence the way the budgets assume, whether the sub-minute and
over-cap bands hide different yields, and where the fleet's
wall evidence sits against the dispatcher's reap limits, had
no aggregate answer. Cells present ascending on the duration
ladder and cap at `WALL_TIME_OUTCOMES_MAX_CELLS` (16, a bound
on pathological growth — the vocabulary is closed at six);
the block covers the whole retained window, not just the
`--limit` page, and stays empty when no retained outcome
carried a recorded wall time.
The report's `passk_bands` block is the same rollup for the
advisory pass^k eval score:
`foldPasskOutcomes` (`src/core/router/passk-outcomes.ts`)
tallies every retained-window outcome per recorded score band —
the standing `passk` the outcome fold joined from the latest
`eval.lane-scores.v1` projection (the (lane, model) pair's
passPowK, the offline suite's estimate that all k recorded trials
pass) banded on the fold's fixed ladder over the producer's
[0, 1] range: `score_0` the recorded floor of zero trial passes,
then `score_0_0_25`, `score_0_25_0_50`, `score_0_50_0_75` and
`score_0_75_1_00` quartiles — the floor split out because zero
trial passes is categorically different evidence from a pair
that passed some trials but never swept all k. Each cell reports
jobs, `pairs` — the count of distinct recorded (lane, model)
pairs the cell's scores were looked up under, the band's breadth:
a one-pair cell is that pair's models-block row re-banded, not
independent fleet evidence — resolved, held and reverted merges,
the held-merge rate, CI first-pass rate, mean `cost_usd`, mean
`wall_s`, the recorded empty-finish verdict and `passk_mean`, the
exact in-band mean of the recorded scores, each rate and mean
over its own stated denominator. This is the eval-calibration
verdict no other surface shows: the per-job `passk=` label
prints the raw score without context, the models block answers
"how did THIS pair end" without reference to its eval score, the
weight fold reports `passk_known`/`passk_mean` only as
proposal-group evidence, and lane-rank surfaces the score
advisory-only as `evalScore` — none joins the score against
realized per-band outcomes, so whether pairs the eval scored
high actually precede held merges and first-pass CI in
production, or read as noise the router would be wrong to
trust, had no aggregate answer. The score is a snapshot, not a
history: every outcome resolves against the LATEST published
projection, so a pair re-scored by a newer eval moves its whole
job history to the new band at once — the block is a
standing-score calibration, never a point-in-time claim.
Outcomes whose standing `passk` is null — missing or degraded
projection, an unlisted or ambiguous pair, a pair whose row
recorded no score — or outside the producer's [0, 1] range join
no cell: the untallied remainder is the no-recorded-score
cohort, never zero. Cells present ascending on the score
ladder — the dose-response read the block exists for — and cap
at `PASSK_OUTCOMES_MAX_CELLS` (16 — the vocabulary is the
closed five-cell ladder, the cap only bounds a pathological
ledger or future band growth); the block covers the whole
retained window, not just the `--limit` page, and stays empty
when no retained outcome carried a recorded score.
The report's `phase_times` block is the same rollup for the
three recorded lifecycle phase durations the outcome fold keeps
beside the run wall:
`foldPhaseTimesOutcomes`
(`src/core/router/phase-times-outcomes.ts`) tallies every
retained-window outcome per recorded (phase, duration band)
pair — `queue_wait_s` (the jobs-ledger arrival stamp
`enqueue`/`enqueued`/`queued` to the job's first dispatch
`claim`/`batch_claim`/`launch`, earliest dispatch minus latest
arrival at or before it), `publish_wait_s` (the finish →
publish boundary pair — how long finished work sat waiting for
the publish station) and `ci_wall_s` (the `ci_start` →
`ci_complete` event pair — the PR's recorded check wall
seconds, fill-only from reward-signals when the retained tail
dropped the pair) — each banded on the fold's fixed ladder
(`secs_0_59`, `secs_60_299`, `secs_300_899`,
`secs_900_3599`, `secs_3600_14399`, `secs_14400_plus`) whose
first four bands mirror wall_times' edges and whose top two
extend past the dispatcher's two-hour run cap because waits
legitimately outlast runs — queue starvation on a held or
daily-cadence lane and a publish station falling behind run to
many hours. Each cell reports jobs, resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean
`cost_usd`, mean `wall_s`, the recorded empty-finish verdict
and `wait_s_mean` — the exact in-band mean of that phase's
seconds, since every cell member carries a recorded figure for
the cell's phase by construction (`wait_known` equals `jobs`
inside a cell). An outcome joins once per recorded phase — up
to three cells — and a phase figure that stayed null (missing
or ambiguous boundary evidence, a direct dispatch with no
recorded arrival, a re-run's second CI pair) joins no cell for
that phase: the untallied remainder per phase is the
no-recorded-duration cohort, never guessed onto a band. This
is the phase dose-response verdict no other surface shows: the
per-job `queue_wait_s=`/`publish_wait_s=`/`ci_wall_s=` labels
answer one job at a time, job-latency's phase projection
answers per-job latency, the merge-latency readers consume
`ttm_s`, and every sibling tally reports `wall_s_mean` inside
its own cell without banding the waits themselves — so whether
the fleet's recorded queue, publish and CI durations track
their merge, CI, cost and wall evidence the way the budgets
assume, and whether the sub-minute and multi-hour bands hide
different yields, had no aggregate answer. Cells present phase
by phase in lifecycle order (`queue_wait`, `publish_wait`,
`ci_wall` — the PR's checks run after publish), ascending on
the duration ladder inside each, and cap at
`PHASE_TIME_OUTCOMES_MAX_CELLS` (24 — the vocabulary is closed
at eighteen, the cap only bounds pathological growth); the
block covers the whole retained window, not just the
`--limit` page, and stays empty when no retained outcome
carried a recorded phase duration.
The report's `launch_postures` block is the same rollup for the
dispatching host's recorded memory posture at the job's last
launch: `foldLaunchPostureOutcomes`
(`src/core/router/launch-posture-outcomes.ts`) tallies every
retained-window outcome per recorded (signal, band) pair — the
standing `launch_mem_free_pct`/`launch_swap_gb` pair the outcome
fold keeps newest-launch-wins from dispatchd's `launch` receipts —
banded on the fold's fixed ladders: `mem_free_pct`, the macOS
`memory_pressure` free percentage recorded inside [0, 100], in
headroom-first quintiles `pct_80_100`, `pct_60_80`, `pct_40_60`,
`pct_20_40`, `pct_0_20` so the ladder runs calm to pressured, and
`swap_gb`, the `vm.swapusage` used figure recorded non-negative,
in low-debt-first steps `gb_0_1`, `gb_1_4`, `gb_4_16`,
`gb_16_64`, `gb_64_plus` running the same direction. Each cell
reports jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd`, mean
`wall_s`, the recorded empty-finish verdict and
`posture_mean`/`posture_known` — the exact in-band mean of the
cell's own signal figure (percentage points for `mem_free_pct`,
gigabytes for `swap_gb`, the unit riding the `signal` column) —
each rate and mean over its own stated denominator, and
`posture_known` equals `jobs` inside a cell by construction. An
outcome joins a cell once per signal whose standing figure is
non-null — up to two cells per outcome — so the untallied
remainder per signal is the no-recorded-posture cohort: jobs
whose last launch row recorded no usable reading for it — never
launched through dispatchd on this host, off-host lanes, batched
members, launches whose `mem()` readings came back unmeasured —
never guessed onto a band. This is the launch-pressure
dose-response verdict no other surface shows: the pair appears
on no per-job line at all, the weight fold never reads it, the
sibling `pool_*` triple records host readings only at
throttle-detection time on detected jobs — a different evidence
family — and the admission gate's memory-pressure and
swap-growth thresholds (dispatchd's per-tick `mem()` decisions)
act with no outcome evidence behind them, so whether jobs
launched while the host was memory-pressured or carrying swap
debt merge, pass CI first time and finish cheap and fast at the
same rate jobs launched into headroom had had no aggregate
answer. Two honesty bounds ride every cell: the posture
describes the dispatching host, not the executor — off-host
lanes record a posture that does not describe where the work
ran, so consumers judge per lane — and it is tick-correlated
host-level evidence, every launch in a tick sharing that tick's
reading, so cell members are cohorts of same-tick launches, not
independent per-job samples. Cells present signal by signal —
`mem_free_pct` then `swap_gb`, the pair's declaration order —
each ladder calm to pressured, and cap at
`LAUNCH_POSTURE_OUTCOMES_MAX_CELLS` (16 — the vocabulary is the
closed ten-cell pair of ladders, the cap only bounds a
pathological ledger or future band growth); the block covers the
whole retained window, not just the `--limit` page, and stays
empty when no retained outcome carried a recorded posture
figure.
The report's `pool_throttles` block is the same rollup for the
fleet's recorded slot-throttle detections:
`foldPoolThrottleOutcomes`
(`src/core/router/pool-throttle-outcomes.ts`) tallies every
retained-window outcome per recorded `pool_kind` — the `kind`
inside the producer's closed CLS vocabulary (`credits_exhausted`,
`usage_limit`, `model_capacity`, `rate_limit`) that dispatchd's
per-tick `ratelimited()` scan writes on its `pool` receipts when a
launched job's recent error-log tail matched a provider-limit
pattern, the outcome fold keeping the newest recognized detection
wholesale as `pool_kind`/`pool_mem_free_pct`/`pool_swap_gb`. Each
cell reports jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd`, mean
`wall_s`, the recorded empty-finish verdict and
`mem_free_pct_mean`/`mem_free_pct_known` plus
`swap_gb_mean`/`swap_gb_known` — the exact means of the recorded
detection-time host readings (the `mem()` free percentage inside
[0, 100] and the `vm.swapusage` used figure in gigabytes), each
over its own stated denominator — so a detection whose host
readings came back unmeasured contributes jobs but not posture.
This is the per-class throttle verdict no other surface shows:
the per-job `pool_kind=`/`pool_mem_free_pct=`/`pool_swap_gb=`
labels answer nothing in aggregate, the weight fold tallies kinds
only as per-group diagnostics (`pool_kinds`) and inside its
unknown-outcome cohort (`unknown_pool_kinds`), the sibling
`provider_walls` block covers the later confirmed
`autobackoff_hold` verdicts — a different evidence family — and
the `launch_postures` block bands the dispatch-time `launch_*`
readings, leaving this detection-time triple as its own domain.
Whether scan-time detections precede held merges and first-pass
CI at the same rate clean jobs do, and whether the classes fired
under host memory pressure or calm, had had no aggregate answer.
Two honesty bounds ride every cell: the detection is scan-time
evidence, not a terminal verdict — the producer fires once per
(job, class) on a log-tail match for any job whose `.base` still
stands, so a recovered run, an in-flight run and a finished run
whose finish row never recorded `pool_error` all carry the same
receipt, and a job that recovered and merged still tallies
(merge_rate is the detected cohort's yield) — and the posture is
host-level and tick-correlated, every detection in a tick sharing
that tick's `mem()` reading, describing the dispatching host
rather than the executor, so consumers judge per lane. Cells sort
by jobs descending then kind and cap at
`POOL_THROTTLE_OUTCOMES_MAX_CELLS` (8 — the vocabulary is the
closed four-class CLS table, the cap only bounds a pathological
ledger or future vocabulary growth); the block covers the whole
retained window, not just the `--limit` page, and stays empty
when no retained outcome carried a recorded detection.
The report's `launch_costs` block is the same rollup for the
fleet's recorded first-minute launch resource probe:
`foldLaunchCostOutcomes`
(`src/core/router/launch-cost-outcomes.ts`) tallies every
retained-window outcome per recorded (signal, band) pair — the
standing launch-cost.jsonl row's three first-minute figures
(`launch_peak_processes`, the peak session process count;
`launch_mean_cpu_pct`/`launch_peak_cpu_pct`, mean and peak CPU as
percent of one core) banded on fixed ladders running calm to the
launch-cost backlog feed's own storm bounds: the process ladder
`procs_1_4` … `procs_65_99` then `procs_100_plus` (the documented
>=100-process storm threshold) and the shared cpu ladder
`cpu_0_50` … `cpu_400_800` then `cpu_800_plus` (the documented
>=800%-of-one-core storm threshold). Each cell reports jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd`, mean `wall_s`, the recorded
empty-finish verdict, `figure_known`/`figure_mean` — the exact
in-band mean of the cell's own signal figure (process count or
percent of one core, the unit riding the signal column) — and
the `measured`/`partial` coverage split, which partitions `jobs`
inside a cell by construction since only figure-carrying rows
join and the producer's contract gives them exactly those two
statuses. This is the per-band resource-cost verdict no other
surface shows: `phm router outcomes` prints the four
`launch_cost_*`/`launch_*` labels per job but no aggregate;
contrib/mac/launch_cost.py's probe is the only per-attempt
resource-cost evidence subscription lanes record — their finish
rows carry no `cost_usd` — and the weight fold reads the figures
only as per-group means inside its (work_class, lane) evidence;
the launch-cost backlog feed turns coverage gaps and storm-level
rows into work items but never joins them to merge/CI/cost
verdicts; and the `launch_postures` block bands the dispatching
host's `mem()`/`vm.swapusage` readings — host-level posture at
dispatch time, a different evidence family from the per-session
first-minute process/CPU figures this probe records. Whether
launches whose first minute ran process or CPU storms merge,
pass CI first time and finish cheap and fast at the same rate
launches whose first minute stayed calm did, had had no
aggregate answer. Two honesty bounds ride every cell: the probe covers
only the FIRST MINUTE of the standing attempt — a storm that
begins later, or a quiet first minute followed by a long burn,
both read exactly as recorded — and a `partial` row's peaks are
lower bounds, its shorter window having had fewer chances to
observe the maximum, so consumers weigh a band dominated by
partial rows as weaker evidence than the same band under full
`measured` coverage. The untallied remainder is the
no-recorded-figure cohort — `unknown`-status probes, jobs whose
launchId resolved to nothing, ledgers never read — never guessed
onto a band. Cells present signal by signal
(`peak_processes`, `mean_cpu_pct`, `peak_cpu_pct` — the fields'
declaration order), each ladder calm to pressured, and cap at
`LAUNCH_COST_OUTCOMES_MAX_CELLS` (20 — the vocabulary is closed
at fifteen cells, the cap only bounds a pathological ledger or
future band growth); the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained
outcome carried a recorded probe figure.
The report's `review_loads` block is the same rollup for the
standing pull request's newest recorded Devin review-gate
observation: `foldReviewLoadOutcomes`
(`src/core/router/review-load-outcomes.ts`) tallies every
retained-window outcome per recorded (state, findings-cohort)
cell — the `v:1` review-signals.jsonl rows the merge autopilot's
`fleetDevinReview` gate journals once per observation, joined as
`review_load` through the job's standing PR claim under the same
review-signal ledger health (`review_signal_state`/
`review_signal_truncated`) the cross_review join shares. The
vocabulary is closed at four cells: `refused`/`not_fetched` (the
gate declined — its contract never reads findings, so the band
is `not_fetched`, distinct from a failed fetch), `triggered`/
`clean` (the fetch recorded zero devin-bot items),
`triggered`/`findings` (the fetch recorded one or more) and
`triggered`/`unknown` (the fetch failed — `findingsCount` null,
the producer's own unknown-stays-null verdict). Each cell
reports jobs, resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd`, mean
`wall_s`, the recorded empty-finish verdict and
`findings_known`/`findings_mean` — the exact mean recorded
devin-bot item count over its own coverage (clean and findings
members carry it for every job; the fetch-failed and refused
cohorts for none — a coverage count and mean pair, never a
rate). This is the review-load verdict no other surface shows:
the per-job `review_load=` label prints the whole observation
(`state,findings:N,sampled:M@at`) but never aggregates it; the
`phm devin signals` report rolls the raw journal per producer
tuple and per repository without joining realized job outcomes;
the weight fold tallies the load only as per-(work_class, lane)
group evidence (`review_load_known` coverage and the
`review_load` {triggered, refused, findings_mean} diagnostic) —
a proposal diagnostic that sees only jobs carrying a work_class
or lane join; and the sibling `cross_reviews` block scores the
independent cross-model VERDICT, a different producer's answer
for the same PRs. So whether a PR whose newest gate observation
fired clean merges and passes CI at the same rate one whose
observation drew recorded findings does — and how the refused
and fetch-failed cohorts yield — had no aggregate answer. The
observation describes the standing PR's newest gate call pinned
to one head at or before the standing merge or close verdict,
not necessarily the attempt that produced the outcome, and a
`refused` row never splits by its unrecorded
DevinPrReviewReason — `merge_rate` is the recorded cohort's
realized yield, correlation never a causal claim that the review
load caused the outcome. `sampled` (the bounded item-body sample,
≤20 and always `min(count, 20)` on a successful fetch) adds
nothing the count does not already say and never tallies.
Outcomes whose `review_load` stayed unrecorded — no claimed PR,
no qualifying observation, an unread or cut review-signal tail —
join no cell: the untallied remainder is the unobserved cohort,
never guessed onto a cell. Cells sort by jobs descending then
state then band and cap at `REVIEW_LOAD_OUTCOMES_MAX_CELLS` (8 —
the vocabulary is closed at four cells, the cap only bounds a
pathological ledger or future vocabulary growth); the block
covers the whole retained window, not just the `--limit` page,
and stays empty when no retained outcome's standing PR claim
carried a recorded review-gate observation.
The report's `costs` block is the same rollup for the recorded
per-job cost figures: `foldCostOutcomes`
(`src/core/router/cost-outcomes.ts`) tallies every retained-window
outcome per recorded (signal, band) pair — the outcome's standing
`cost_usd` (a jobs-row cost field, the api-spend.jsonl join or the
reward row's `cost.costUsd`), `tokens_total` (the finish row's
recorded usage total), `acus` (the Devin lane's billed ACU spend)
and `pool_pct_used` (the reward-signals ledger's
`cost.pctUsedDelta` subscription-pool percentage points) — banded
on each signal's fixed roughly-quadrupling ladder running cheap
to steep: dollars `usd_0_1` … `usd_16_64` then `usd_64_plus`,
tokens `tok_0_250k` … `tok_4m_16m` then `tok_16m_plus`, ACU
`acu_0_2` … `acu_32_128` then `acu_128_plus`, pool points
`pct_0_1` … `pct_16_64` then `pct_64_plus` (the figure's bounded
[0, 100] tail). Each cell reports jobs, resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd`, mean `wall_s`, the recorded empty-finish verdict,
`figure_known`/`figure_mean` — the exact in-band mean of the
cell's own signal figure, the unit riding the signal column —
and nothing else: the four units describe different billing
evidence and are never summed, averaged or compared as one
number. This is the per-band cost verdict no other surface
shows: `phm router outcomes` prints the four cost labels per job
but no aggregate; the weight fold reads the figures only as
per-(work_class, lane) group means inside its evidence and
unknown-cohort diagnostics; every sibling tally reports
`cost_usd_mean` as a dependent measure — cost as an outcome,
never cost as the signal under test; and the launch-cost block
bands the first-minute process/CPU probe, a different evidence
family from the per-job spend totals this block bands. Whether
expensive, token-heavy, ACU-burning or pool-draining jobs merge,
pass CI first time and finish cheap and fast at the same rate
cheap ones did — and which recorded unit's bands separate held
merges from reverted ones — had had no aggregate answer. An
outcome joins one cell per recorded figure, so the same job can
feed up to four cells across the four units; a null figure
joins no cell for its signal, the no-recorded-figure cohort per
unit staying untallied rather than guessed onto a band. Cells
present signal by signal (`cost_usd`, `tokens_total`, `acus`,
`pool_pct_used` — the fields' declaration order), each ladder
cheap to steep, and cap at `COST_OUTCOMES_MAX_CELLS` (24 — the
vocabulary is closed at twenty cells, the cap only bounds a
pathological ledger or future band growth); the block covers the
whole retained window, not just the `--limit` page, and stays
empty when no retained outcome carried a recorded cost figure.
The report's `job_costs` block is the same rollup for the
job-cost-model ledger's modeled per-job spend estimate:
`foldJobCostOutcomes` (`src/core/router/job-cost-outcomes.ts`)
tallies every retained-window outcome per recorded lane over the
modeled-spend cohort — the outcomes carrying both a lane and a
recorded `modeled_cost_usd` — into jobs, `modeled_usd_mean`,
resolved, held and reverted merges, the held-merge rate,
`modeled_per_merge_usd` (the cohort's summed modeled spend over
its held merges, the modeled analog of cost_per_merged_usd), CI
first-pass rate, mean billed `cost_usd`, mean `wall_s` and the
recorded empty-finish rate. `modeled_cost_usd` is the
subscription lanes' only per-job dollar figure — lanes billed on
a flat subscription record no `cost_usd` because no per-token
invoice exists, so the modeled estimate from
metrics/job-cost-model.jsonl is the only recorded evidence of
what their work costs; the `costs` block's `cost_usd` bands never
see them and the weight fold reads the figure only as a
per-(work_class, lane) `modeled_cost_usd_mean` advisory. This is
the per-lane modeled-cost verdict no other surface shows: which
executor lanes' modeled spend actually buys held merges and at
what modeled cost per merge. An outcome joins a cell only with
both a recorded lane and a recorded modeled figure — outcomes
whose modeled estimate never joined contribute to no cell, so
cells describe each lane's modeled-evidence subset, not its whole
retained window. Cells sort by summed modeled spend descending
then lane and cap at `JOB_COST_OUTCOMES_MAX_CELLS` (64); the
block covers the whole retained window and stays empty when no
retained outcome carried a recorded modeled cost beside a lane.
The report's `token_mix` block is the same rollup for the
finish row's recorded token breakdown: `foldTokenMixOutcomes`
(`src/core/router/token-mix-outcomes.ts`) tallies every
retained-window outcome per recorded lane — the outcome's
standing merge, CI first-pass, cost, wall and empty-finish
figures exactly as the sibling per-key blocks report them, plus
`tokens_total_known`/`tokens_total_mean` over every recorded
total and `mix_known` with the four composition shares. The
breakdown itself — `tokens_in` (input-side tokens, uncached
input plus the cache read/write subsets), `tokens_out`,
`tokens_cache_read`, `tokens_cache_write` — is recorded by
dispatchd's job_usage spread beside `tokens_total` on the
metered lanes (the claude and devin usage paths); the
tokens-line fallback records the total alone, so a lane whose
jobs carry only `tokens_total` joins the cell's `jobs` count
but contributes no mix evidence — coverage, never failure.
`tokens_total` is input plus output by producer construction,
so the breakdown partitions it: fresh input is
`tokens_in - tokens_cache_read - tokens_cache_write`, and the
four shares — `fresh_input_share_mean`,
`cache_read_share_mean`, `cache_write_share_mean`,
`output_share_mean` — each divide `mix_known` and stay null
when it is zero. An outcome joins `mix_known` only with all
four component figures recorded, non-negative, against a
positive `tokens_total` and the producer's own consistency
(`cache_read + cache_write <= tokens_in`) holding — a partial,
non-positive or inconsistent breakdown joins the cell's job
count but never its mix evidence, and outcomes whose lane
stayed unrecorded join no cell at all. This is the per-lane
composition verdict no other surface shows: `phm router
outcomes` prints `tokens_total=` per job; the `costs` block
bands the total on its `tok_*` ladder as a volume signal; the
weight fold reads only `tokens_total_mean` per (work_class,
lane) group — none of them can show that two lanes' equal
token totals are not equal bills, cache reads billing at a
fraction of fresh input on the metered lanes, so a
cache-read-dominated lane spends its token figure
differently than one burning fresh context. Cells sort by
jobs descending then lane and cap at
`TOKEN_MIX_OUTCOMES_MAX_CELLS` (64); the block covers the
whole retained window, not just the `--limit` page, renders
one `mix_lane=` text line per cell before the outcome rows
(the qualified key keeps it distinct from the `lane=` model
cells), and stays empty when no retained outcome carried a
recorded lane.
The report's `covers` block is the same rollup for the fleet's
recorded covering-job links: `foldCoverOutcomes`
(`src/core/router/cover-outcomes.ts`) tallies every
retained-window outcome per (kind, reason) pair — `defer` for the
standing keep-queued hold's `defer_repeat_of` (dispatchd's
`dispatch_deferred` duplicate-request owner and `recut_admission`'s
in-flight prior attempt) and `noop` for the standing terminal
no-op's `noop_repeat_of` (the recut verdict's cited prior attempt) —
keyed by the verdict's recorded reason (`unlabeled` when none). Each
cell reports `links` — the outcomes carrying the link, self-citations
included — `self_links` (links naming the outcome's own `job_id`, the
`active-attempt` defer whose cover is the job itself, excluded from
every cover figure), `covers` (the cell's distinct non-self cover job
ids), `cover_known`/`cover_absent` (covers that resolved to an
outcome inside the same retained window versus aged out or never
resolved — unknown stays unknown), and the known covers' standing
merge verdicts: `cover_open` (`merged` still null), `cover_closed`
(`merged === false`), `cover_held` (`merged === true` with
`reverted !== true`) and `cover_reverted`, with `cover_resolved`
the merged-non-null covers and `cover_merge_rate` held merges over
resolved, null when no known cover recorded a verdict. This is the
dedupe-precision verdict no other surface shows: `phm router
outcomes` prints `defer_repeat_of=`/`noop_repeat_of=` per job; the
`defers` block counts `defer_repeat_of` non-null as a `covered`
coverage figure — it counts that a cover was recorded, never what
the cover did; and foldRecoveryOutcomes joins only the recovery
spawn link's parent side, a different link family. Which recorded
hold and no-op reasons cite covers that landed — work the verdict
correctly let the cover deliver — versus covers that closed
unmerged or came back reverted had had no aggregate answer. An outcome joins a cell
only when its standing verdict is recorded true and the cover field
is non-null — precheck parks, admission and restock retirements
record no cover and join no cell; verdicts with no recorded cover
stay untallied rather than guessed onto a reason. Cells sort by
links descending then kind then reason and cap at
`COVER_OUTCOMES_MAX_CELLS` (32); the block covers the whole
retained window, not just the `--limit` page, renders one
`cover_kind=`/`cover_reason=` text line per cell before the outcome
rows, and stays empty when no retained outcome's standing verdict
recorded a covering job. The same per-cell tallies feed a backlog
source: `coverOutcomeBacklogItems`
(`src/core/improve/cover-outcome-backlog.ts`, registered in
`discoverBacklog`) emits a self-improvement item when a cell's
cited covers keep dying — dead covers (`cover_closed` +
`cover_reverted` = `cover_resolved` - `cover_held`) recurring at
>=2 absolute and covering >=a third of >=6 resolved cover
verdicts — so a recorded hold or no-op reason whose covers
repeatedly close unmerged or come back reverted queues a session
instead of waiting for someone to run the report. `cover_absent`
and `cover_open` covers are unknown or pending, never dead;
self-links join no cover figure; `merged:null` unknowns never
count; every rate stays null on a zero denominator; item ids hash
the (kind, reason, signal) identity so refreshes re-derive rather
than twin; and items emit only for the fleet's own repository
since the ledgers describe this install's dispatch machinery.
The report's `attempt_identities` block is the same rollup for the
fleet's recorded attempt identities: `foldAttemptIdentityOutcomes`
(`src/core/router/attempt-identity-outcomes.ts`) groups every
retained-window outcome by each recorded claim-time identity digest —
`task_hash` (the normalized task text launch_precheck.task_hash
computes, stable across re-cuts under new job ids and re-routes to
other lanes), `prompt_hash` (the whole prompt file's bytes) and
`rebase_hash` (launch_precheck.request_hash's digest on phantom
`RQ-DRAIN-PHX-REB-*` rebase jobs, the job id normalized out so recuts
of one rebase request collide — the key the durable retry cap counts
resolved claims under) — and keeps only the identities carried by at
least two outcomes, the repeat cohort. `base_sha`, the upstream base
commit the identity was computed against, is a qualifier rather than
an identity: it joins each cell only as `bases`, the count of
distinct recorded base commits the members span, never as a cell key.
Each cell reports `identity_kind` (`task`/`prompt`/`rebase`),
`identity` (the recorded digest verbatim — the join key back to
metrics/jobs.jsonl, never truncated), `members` (the repeat cohort's
size), `lanes` (the sorted distinct recorded lane labels — a re-route
keeps the task identity while changing the lane) and `bases`, then
the members' standing merge verdicts under the weight fold's held
rule: `resolved`, `held`, `reverted`, `merge_rate`, plus `verdicts` —
the count of distinct realized verdict classes among the resolved
members, 1 when every resolved member landed the same verdict
(converged) and more when the repeat cohort diverged — the
determinism evidence the fleet's retry machinery implicitly assumes:
the same task text merging on one attempt and closing unmerged on
another says the outcome moved with something other than the task.
The recorded CI/cost/wall/empty coverage follows the sibling
convention (`ci_first_pass_known`/`ci_first_pass_rate`,
`cost_known`/`cost_usd_mean`, `wall_known`/`wall_s_mean`,
`empty_known`/`empty`/`empty_rate`, each null on a zero denominator),
and `deferred`/`noop`/`skipped` count the members whose standing
verdicts are the dedupe machinery's own catches — keep-queued holds,
terminal no-ops and skip-gate declines — orthogonal to merge verdicts
since a declined job can still merge through another path. This is
the duplicate-work verdict no other surface shows: the per-job
identity fields are recorded on the outcome but never displayed, the
`covers` block tallies the cited cover job ids rather than the
identity collisions, and the defer/no-op/skip folds tally the
verdicts themselves — which recorded task, prompt and rebase
identities ran more than once and whether the repeats converged had
no aggregate answer. Cells sort by members descending then kind then
identity and cap at `ATTEMPT_IDENTITY_OUTCOMES_MAX_CELLS` (32); the
block covers the whole retained window, not just the `--limit` page,
renders one `identity_kind=`/`identity=` text line per cell before
the outcome rows, and stays empty when no recorded identity value
repeated inside the window.
The report's `handoffs` block is the same rollup for the fleet's
recorded session-handoff advisories: `foldHandoffOutcomes`
(`src/core/router/handoff-outcomes.ts`) tallies every
retained-window outcome per recorded (trigger, lane, target)
triple — an outcome joins a cell when `handoff_trigger` is
non-null, the fold's marker that a recognized
`session_handoff_advisory` row (`session-failover.v1`, the
contrib/mac/session_handoff.py producer mirrored in the fold)
stands as the job's newest advisory. The two recorded triggers
cover the provider-wall family the `provider_walls` block's
confirmed holds only partially see: `rate-limit`, the
once-per-attempt jobs.jsonl receipt the usage-limit wall scan
appends when a finished run's log tail matched a provider
usage-limit pattern and the run produced no work — `lane` names
the lane whose run died and `target` is always null, the packet
itself validating repo, capabilities and claims on resume; and
`quota-exhausted`, the work-market.jsonl receipt dispatchd
re-records every tick a waiting job's standing lane measures zero
quota — `lane` names the zero-quota lane and `target` carries the
market's `chosen_lane` for that tick. Each cell reports jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, the
recorded empty-finish verdict and the advisory-target fidelity
counts `landed`/`diverged` — outcomes whose standing claim lane
equals the cell's recorded target versus recorded a different
lane, both zero when the advisory recorded no target (a
rate-limit advisory makes no routing decision) and for members
whose lane stayed unrecorded. This is the per-advisory outcome
verdict no other surface shows: the per-job `handoff_*=` labels
answer one job at a time, the weight fold's `handoff_known`/
`handoff_triggers` tallies triggers only as per-group diagnostics
and `unknown_handoffs`/`unknown_handoff_triggers` count advisories
inside its unknown-outcome cohort, with
`unknown_handoff_lanes`/`unknown_handoff_targets` tallying the
advisory's own recorded lane and reroute target over the same
cohort (a target cell only when the advisory recorded one — a
`rate-limit` advisory makes no routing decision and tallies no
target) — a `rate-limit` verdict
counting there because it explains a missing merge verdict — the
session-failover backlog turns recurring advisories into queue
items without joining outcomes, and the sibling `provider_walls`
block covers the later confirmed `autobackoff_hold` verdicts, a
different receipt — so which recorded handoffs precede held
merges and first-pass CI, which precede work that never resolves
or still finishes empty, and whether the market's recorded
reroute targets are where advised jobs actually ran had no
aggregate answer. The advisory is attempt or wait-tick evidence,
not a launch or terminal verdict: a job that recovered and merged
still tallies, so `merge_rate` is the advised cohort's realized
yield, correlation never a causal claim; a market-side advisory
supersedes the jobs-ledger triple only when its recorded `ts` is
strictly newer, so the standing triple is whichever ledger's
newest recognized receipt wrote it. Cells key on the recorded
triple verbatim with null halves included — a quota-exhausted row
whose target stayed unrecorded (the market itself routed
nowhere) reads the null half honestly — sort by jobs descending
then trigger then lane then target with null halves first, and
cap at `HANDOFF_OUTCOMES_MAX_CELLS` (64); the block covers the
whole retained window, not just the `--limit` page, renders one
`handoff_trigger=`/`handoff_lane=`/`handoff_target=` text line per
cell before the outcome rows, and stays empty when no retained
outcome's standing advisory recorded a handoff verdict.
The report's `empty_classes` block is the same rollup for the
finish row's recorded empty-diff classification: `foldEmptyClassOutcomes`
(`src/core/router/empty-class-outcomes.ts`) tallies every
retained-window outcome per recorded `empty_class` — an outcome
joins a cell when `empty_class` is non-null — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures and the
recorded empty-finish verdict, each over its own stated
denominator. The class is dispatchd's own `classify_empty` verdict
on the run's measured empty diff (`launch_precheck.py`, mirrored
in the outcome fold): `no_diff` is a clean exit that produced
nothing publishable — a healthy no-op such as research or
already-done work; `error` is a nonzero exit or a classified pool
error — the lane-penalizing infrastructure share the dispatcher's
own 24h `empty_error_rate` rollup counts; `unknown` means no exit
status was recorded — a possible capture gap, never blamed on the
prompt. The vocabulary is closed at those three labels —
unrecognized spellings are skipped by the outcome fold, never
recorded raw — and like `failure_class` the newest row carrying a
recognized value wins, so the standing class is episode evidence:
a job classified `error` that retried into a merge still tallies,
`merge_rate` carrying the classified-episode cohort's realized
yield. This is the classifier verdict no other surface shows: the
per-job `empty_class=` label answers one job at a time, the
weight fold's `unknown_empty_classes` diagnostic tallies classes
only inside its unknown-outcome cohort to explain unresolved jobs
rather than score the classifier, the sibling `empty_tags` block
covers the fleet's post-hoc WHY diagnosis — a different evidence
class with its own coverage gaps — and the dispatcher's per-lane
24h rollup counts the `error` share without joining outcomes — so
which recorded empty classes precede held merges and first-pass
CI, which precede work that never resolves or still finishes
empty, and whether the `error` share actually carries worse
outcomes than the healthy `no_diff` no-ops or hides inside the
`unknown` capture gaps had no aggregate answer. Cells sort by
jobs descending then class and cap at
`EMPTY_CLASS_OUTCOMES_MAX_CELLS` (8); the block covers the whole
retained window, not just the `--limit` page, renders one
`empty_class=` text line per cell before the outcome rows, and
stays empty when no retained outcome carried a recorded
classification — including finishes that produced a diff,
pre-field rows and evidence that aged out of the tail, whose
untallied remainder is the no-recorded-classification cohort,
never guessed onto a class.
The report's `sublanes` block is the same rollup for the
dispatch-stamped sublane label: `foldSublaneOutcomes`
(`src/core/router/sublane-outcomes.ts`) tallies every
retained-window outcome per recorded `sublane` — an outcome
joins a cell when `sublane` is non-null — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures and
the recorded empty-finish verdict, each over its own stated
denominator. The label is dispatchd's own broker-share marker:
`metric()` writes `sublane` on every jobs.jsonl row for a
`claude`-lane job whose `.base.meta` declares
`SUBLANE claude:fable` — the Fable orchestrator's share of the
claude pool spent on planning and orchestration rather than
catalog-model coding
(docs/FABLE-ORCHESTRATOR.md) — and the outcome fold keeps the
newest recognized value in the bounded mixed-case identifier
shape `ab`/`arm` share, so a later row without the field leaves
the standing record and a malformed value is skipped, never
recorded raw. Until now the standing label reached only the
per-job `sublane=` label, the `fleet.session-pool` and
resource-plan readers that flag the fable share, and
lane-auto-score — which deliberately excludes every sublane row
from its model cells, because dispatchd stamps the lane's
configured launch label as `model` on a broker-share pick, not
the model that ran, so the row is never a catalog-model sample.
Excluding the cohort kept the model cells honest but left the
cohort itself unmeasured: which recorded sublane shares precede
held merges and first-pass CI at what cost and wall, and which
precede work that never resolves or still finishes empty, had
no aggregate answer. The cohort is episode evidence — a job
whose sublane label was stamped on one attempt still tallies
after a later unlabeled attempt resolves it — so `merge_rate`
is the recorded-sublane cohort's realized yield, correlation
never a causal claim; the untallied remainder is the
unlabeled cohort — catalog-model work, pre-field rows and
evidence that aged out of the tail — never guessed onto a
sublane. The producer's vocabulary is open (the fold records
whatever bounded label a producer wrote — `fable` today), so
cells are not restricted to a closed list. Cells sort by jobs
descending then sublane and cap at
`SUBLANE_OUTCOMES_MAX_CELLS` (32); the block covers the whole
retained window, not just the `--limit` page, renders one
`sublane=` text line per cell before the outcome rows, and
stays empty when no retained outcome carried a recorded
sublane.
The report's `lane_overrides` block is the same rollup for the
dispatch claim's recorded lane-override verdict:
`foldLaneOverrideOutcomes`
(`src/core/router/lane-override-outcomes.ts`) tallies every
retained-window outcome per recorded `lane_override` — an
outcome joins a cell when its newest `claim`/`batch_claim`
row's override reason is non-null — reporting jobs, the
`hinted` coverage count of claims that also recorded the lane
they left (`lane_hint` non-null), resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures and the recorded
empty-finish verdict, each over its own stated denominator.
dispatchd's claim rows journal the launch's own routing
decision beside the lane it ran on: when the newest claim left
the job's recorded lane hint, the row spreads the reason the
fleet moved it — the work market's `resource_fit` /
`unknown_preference` / `preferred_lane_fallback` chooser
verdicts on solo claims, the literal `batch_session` when a
batch member moved lanes with its session
(contrib/mac/dispatchd.py, docs/QUEUE.md) — and the outcome
fold keeps the newest claim's verdict under the same
newest-claim-stands rule the blocking-code join follows: a
later claim that ran on its hint clears the pair, rows of
every other event leave it alone, the reason joins only in
the bounded lowercase code shape and the hint only in the
bounded lane shape — an override reason without a recorded
hint still joins with `lane_hint` null. Until now the
standing verdict reached only the per-job `lane_override=`/
`lane_hint=` labels, the weight fold's per-(work_class, lane)
`lane_overrides_known`/`lane_override_reasons` group
diagnostics — counts inside each proposal group's known
cohort, never the whole window and never joined to merge, CI,
cost or wall evidence — `phm fleet unfed`'s outcome-free
override counts, and the market-side blocks answering the
decision record's own question (`market_moves` tallies the
market's preferred→chosen pairs, `market_reasons` its reason
codes): the claim row is the launch record, and a later
hysteresis release, batch move or lane change can
legitimately diverge from the market's pick, so what
dispatchd actually did is different evidence. Which recorded
override reasons precede held merges and first-pass CI at
what cost and wall, and which precede work that never
resolves or still finishes empty, had no aggregate answer.
The reason describes the job's newest recorded claim — a job
that overrode its hint and then merged still tallies — so
`merge_rate` is the overridden cohort's realized yield,
correlation never a causal claim that the override produced
the outcome; the untallied remainder is the on-hint-or-
unrecorded cohort — claims that ran on their hint, claims
whose rows aged out of the tail and jobs that never recorded
a claim — never guessed onto a reason. The producer's
vocabulary is closed today but the fold records whatever
bounded code a producer wrote, so cells are not restricted
to a closed list. Cells sort by jobs descending then reason
and cap at `LANE_OVERRIDE_OUTCOMES_MAX_CELLS` (32); the block
covers the whole retained window, not just the `--limit`
page, renders one `lane_override=` text line per cell before
the outcome rows, and stays empty when no retained outcome's
newest claim recorded a lane override.
The report's `claim_moves` block is the same rollup one level
down, on the pair the override verdict leaves implicit:
`foldClaimMoveOutcomes`
(`src/core/router/claim-move-outcomes.ts`) tallies every
retained-window outcome per recorded (`lane_hint` → `lane`)
pair — an outcome joins a cell when its newest
`claim`/`batch_claim` row's `lane_override` is non-null, the
same cohort the lane_overrides fold keys on — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures,
the recorded empty-finish verdict, a nested `reasons` tally of
the cell's recorded override codes, and two launch-vs-decision
fidelity counts: `market_matched` when the claim's recorded
pair equals the market's newest recorded
(`market_preferred` → `market_lane`) pair and
`market_diverged` when the fully recorded pairs differ, each
counting only outcomes where both halves are recorded on both
sides. The reason rollup answers which *why* moved work; this
block answers which recorded *pair* carried it: moves onto
the same lane from different recorded hints key different
cells and never blend, while the same recorded pair reached
for different whys shares one cell with the nested `reasons`
tally keeping each recorded code beside it. `market_matched`/
`market_diverged` are the fidelity verdict the per-job labels
cannot aggregate: of the launches that left their hint, how
many followed the market's own recorded move versus improvised
a different one — divergence is recorded-evidence
disagreement, never proof the launch ignored the market, since
a later hysteresis release or re-decision reads diverged even
when dispatch followed an earlier pick. As with every outcome
block the pair describes the job's newest recorded claim, so
`merge_rate` is the moved cohort's realized yield —
correlation, never a causal claim — and the untallied
remainder is the on-hint-or-unrecorded cohort, never guessed
onto a pair. Cells sort by jobs descending then the recorded
pair with null halves first and cap at
`CLAIM_MOVE_OUTCOMES_MAX_CELLS` (128); the block covers the
whole retained window, not just the `--limit` page, renders
one `lane_hint=` text line per cell before the outcome rows,
and stays empty when no retained outcome's newest claim
recorded a lane override. The same fold feeds the claim-move
improvement backlog's adverse-signal items — recurring
no-diff finishes and recurring reverted merges per recorded
(`lane_hint` → `lane`) pair — so a move cohort that keeps
yielding nothing or keeps landing work that does not hold
queues a session instead of waiting for someone to run the
report.
recorded a lane override.
The report's `queue_reroutes` block is the same rollup for the
Leader's recorded queue re-routes: `foldQueueRerouteOutcomes`
(`src/core/router/queue-reroute-outcomes.ts`) tallies every
retained-window outcome per recorded
(`queue_reroute_from` → `queue_reroute_to`) pair — an outcome
joins a cell when any `queue_reroute_*` field recorded a value,
the receipt being atomic so a real join always carries the
target half — reporting jobs, resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean `cost_usd`
and mean `wall_s` figures, the recorded empty-finish verdict, a
nested `reasons` tally of the cell's recorded reason codes
(`resource_plan_under_target` behind every move plus
`expiring_included_quota`/`expiring_reset_bank` naming the
allowance deadline driving it) and three re-hint fidelity
counts: `landed` when the standing claim lane equals the
receipt's target, `diverged` on a different recorded lane, and
`ran_from` when the job ran on the lane it was moved off — the
subset of diverged that names the ignored hint specifically.
The receipt is the Leader's `routeExpiringCapacity` pass
(src/core/fleet/resource-queue-route.ts): on each live tick it
rewrites under-target lanes' free ready.tsv slots toward the
lane whose included quota or reset bank expires soonest and
journals one `work-market.v1` `queue_reroute` row per moved
row, which the outcome fold keeps newest-per-job under the
same market-ledger health as the route_decision verdicts.
This is queue-side intent recorded before dispatch — the
market's own `route_decision` still evaluates the rewritten
hint, so a later market pick, hysteresis release or lane
change can legitimately diverge from the target — which is
why the fidelity counts measure agreement, never a causal
claim. `phm fleet unfed`'s `reroutes` field tallies the same
receipts fleet-wide by reason and lane pair but joins no
outcomes, and the improve queue-reroute backlog turns
recurring receipts into queue items the same way — this block
is the realized-yield verdict those surfaces cannot show:
of the jobs re-hinted toward expiring quota, which recorded
moves precede held merges and first-pass CI at what cost and
wall, and whether jobs actually ran where the re-hint pointed.
A job re-hinted twice tallies once under its newest receipt,
so `merge_rate` is the rerouted cohort's realized yield —
correlation, never a causal claim — and the untallied
remainder is the never-rerouted cohort, never guessed onto a
pair. Cells sort by jobs descending then the recorded pair
with null halves first and cap at
`QUEUE_REROUTE_OUTCOMES_MAX_CELLS` (128); the block covers the
whole retained window, not just the `--limit` page, renders
one `queue_reroute_from=` text line per cell before the
outcome rows, and stays empty when no retained outcome
recorded a queue re-route.
The report's `failure_classes` block is the same rollup for the
recorded failure classification: `foldFailureClassOutcomes`
(`src/core/router/failure-class-outcomes.ts`) tallies every
retained-window outcome per recorded `failure_class` — an outcome
joins a cell when `failure_class` is non-null — reporting the same
jobs, resolved, held, reverted, held-merge rate, CI first-pass
rate, mean `cost_usd`, mean `wall_s` and recorded empty-finish
figures. The label is the job's last recorded cause, joined by the
outcome fold from the finish row's `failure_class`/`failure_reason`/
`pool_error` precedence or a `launch_failed` `give_up` row's fixed
`reason` — the fleet's failure taxonomy the per-job
`failure_class=` label prints but nothing aggregated. What this
answers is the transient-vs-terminal verdict: because the label is
sticky, a job that failed under a cause and later recovered to a
held merge still counts in that class's cell, so a class's
`merge_rate` is its recorded recovery rate — a high rate marks a
transient cause worth retrying (`launch_timeout`,
`provider_unavailable`), a zero rate a terminal one worth fixing
upstream (`authentication`, `quota`, `launch_script_error`). Every
existing consumer sees failure evidence only sliced — the weight
fold's `unknown_failure_classes` counts the labels inside each
proposal group without joining them to outcomes, the
session-outcome and task-churn backlogs fold the label into their
own item shapes, and `launch_failures` sees only the launch-side
receipt's reason, blind to the finish-row causes that make up most
of the failure mass. Cells sort by jobs descending then
`failure_class` and cap at 64; the block covers the whole retained
window, not just the `--limit` page, and stays empty when no
retained outcome carried a recorded failure classification. The
same per-class cells feed a backlog source:
`failureClassBacklogItems`
(`src/core/improve/failure-class-backlog.ts`, registered in
`discoverBacklog`) emits a self-improvement item when a class
cohort is recurring (>=4 outcomes carrying the recorded class on
the target repository's outcomes) AND measurably worse than the
same repository's no-recorded-failure cohort — either the cell's
held-merge rate trailing the clean cohort's by >=0.25 over >=6
resolved verdicts each side, >=2 standing reverts covering >=a
third of >=6 resolved, or >=3 recorded empty finishes covering
>=a half of >=4 known finish verdicts — so a recorded failure
cause whose jobs keep resolving worse than clean work becomes
queued work instead of a report someone had to run and read. A
`merged:null` unknown never counts, every rate stays null on a
zero denominator, repo attribution is the outcome's recorded
target repo under the fleet repo-name rule, and item ids hash
the (repo, class) identity so refreshes re-derive rather than
twin.
The report's `cross_reviews` block is the same rollup for the
standing pull request's newest recorded cross-model review verdict:
`foldCrossReviewOutcomes`
(`src/core/router/cross-review-outcomes.ts`) tallies every
retained-window outcome per recorded `cross_review.outcome` word —
an outcome joins a cell when `cross_review` is non-null — reporting
jobs, resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, plus the
recorded empty-finish verdict, each over its own stated denominator.
`cross_review` is the fleet's independent second opinion on the
diff: `<ashlr>/fleet/cross-review.jsonl` journals one `kind:'review'`
row per cross-model review in the producer's closed
`approve`/`reject`/`failed`/`skipped` vocabulary, and the outcome
fold joins each job's newest recorded verdict through its
unambiguous canonical PR claim, bounded by the standing merge or
close verdict's own timestamp so a review recorded after the verdict
never joins. This is the calibration verdict the per-job
`cross_review=` label and the weight fold's per-group verdict counts
cannot show: whether the recorded verdicts actually separate merge
outcomes — do rejected PRs merge less, do approved ones merge more,
and what do the gate's own `failed`/`skipped` infrastructure
verdicts correlate with. The tally is correlational evidence, never
a causal claim: a review recorded before later head changes still
stands as the PR's newest verdict. Only outcomes whose standing PR
recorded a review verdict join a cell; unreviewed work — unclaimed
PRs, PRs the gate never reviewed inside the retained window, or a
cut cross-review tail — joins none. Cells sort by jobs descending
then verdict and cap at 8; the block covers the whole retained
window, not just the `--limit` page, and stays empty when no
retained outcome carried a recorded review verdict.
The report's `market_reasons` block is the same rollup for the work
market's recorded routing rationale: `foldMarketReasonOutcomes`
(`src/core/router/market-reason-outcomes.ts`) tallies every
retained-window outcome per recorded `market_reasons` code — an
outcome joins each distinct code its standing decision recorded, so
cells overlap by design — reporting jobs, resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd` and mean `wall_s` figures, plus the recorded
empty-finish verdict. The codes are the newest `route_decision`
row's `reason_codes` in the market's closed vocabulary:
`preferred_lane`/`healthy_capacity` behind a chosen lane, the
`resource_fit`/`unknown_preference`/`preferred_lane_fallback`
override codes, `hysteresis_launched`/`hysteresis_move_cap`/
`hysteresis_minimum_residency` holds, `hard_down`/`residency_elapsed`
pool switches and the `no_runnable_lane`/`invalid_requirements`/
`global_admission` non-routing verdicts. This is the
per-rationale outcome verdict the per-job `market_reasons=` label,
the unfed report's decision counts (which join only merge booleans
for its five treatment groups, never per-reason CI, cost or wall)
and the weight fold's per-group code tallies cannot show: which
recorded routing rationales precede held merges and first-pass CI,
which precede work that never resolves, and whether the market's
stated reasons for leaving a hint predict different outcomes — the
calibration evidence outcome-driven router tuning runs on. The code
describes the job's newest recorded decision, not necessarily the
attempt that produced the outcome, so the block is correlational
evidence, never a causal claim; because class and rationale joins
ride the market ledger's newest `route_decision` row, a cut market
tail (`market_truncated`) leaves the cells covering only the newest
bytes. Cells sort by jobs descending then code and cap at 32; the
block covers the whole retained window, not just the `--limit`
page, and stays empty when no retained outcome carried a recorded
market reason.
The report's `handoffs` block is the same rollup for the fleet's
recorded session-handoff advisories: `foldHandoffOutcomes`
(`src/core/router/handoff-outcomes.ts`) tallies every
retained-window outcome per recorded (trigger, lane) pair — an
outcome joins a cell when `handoff_trigger` is non-null — reporting
jobs, resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, the
recorded empty-finish verdict and `target_known`, the count of
advisories whose row recorded a reroute target, each rate over its
own stated denominator. The advisory is dispatchd's
session-failover provider-wall verdict (`session-failover.v1` /
`session_handoff_advisory` rows, the contrib/mac/session_handoff.py
producer): `rate-limit`, the once-per-attempt receipt appended to
jobs.jsonl when a run's log tail matched a usage-limit pattern and
the attempt failed or produced no usable work — the wall that names
the lane whose run died — and `quota-exhausted`, the pending-job
verdict written to work-market.jsonl when the job's lane measured
zero quota, carrying the market's chosen lane as `target`; the
market-side copy joins back newest-ts-wins against the standing
jobs-ledger advisory. `lane` reads the advisory's own recorded
subject — the walled lane on `rate-limit`, the zero-quota lane on
`quota-exhausted`, which need not be the lane the job ran on — and
an advisory whose lane fell outside the bounded lane-id shape still
tallies under a null lane, the trigger recorded and the lane
unknown, never guessed. Cells key on the recorded (trigger, lane)
pair rather than the trigger alone because the two triggers are
different verdict classes — an attempt that died on a usage wall
versus a pending job whose lane measured zero quota — and the lane
names each wall's subject, so which recorded provider walls precede
held merges and first-pass CI, which precede work that never
resolves or still finishes empty, and whether attempt-kill walls
and pre-dispatch capacity verdicts carry different outcome profiles
per lane were unanswerable until now: the per-job `handoff_*=`
labels answer one job at a time, the weight fold's
`handoff_known`/`handoff_triggers` tallies triggers only as
per-group diagnostics and `unknown_handoffs`/
`unknown_handoff_triggers` count advisories inside its
unknown-outcome cohort, and the session-failover backlog turns
recurring advisories and their handoff checkpoint journals into
queue items without joining outcomes. The advisory is attempt or
queue-side evidence, not a launch or terminal verdict, and it
describes the job's newest recognized receipt — a job that
recovered and merged still tallies, so `merge_rate` is the walled
cohort's yield, correlation never a causal claim. Cells sort by
jobs descending, then trigger, then lane (unrecorded lanes last)
and cap at 24; the block covers the whole retained window, not
just the `--limit` page, and stays empty when no retained outcome
carried a recorded advisory.
The report's `empty_classes` block is the same rollup for the
finish row's own empty-diff verdict: `foldEmptyClassOutcomes`
(`src/core/router/empty-class-outcomes.ts`) tallies every
retained-window outcome carrying a recorded `empty_class` —
dispatchd's `classify_empty` triage written beside the finish row's
measured `empty` boolean (`no_diff`, a clean exit that produced
nothing publishable; `error`, a nonzero exit or classified pool
error — the lane-penalizing infrastructure share dispatchd's own
24h rollup scores as `empty_error_rate`; `unknown`, no exit status
recorded — a possible capture gap) — per class into jobs, resolved,
held and reverted merges, the held-merge rate, CI first-pass rate,
mean cost, mean wall and the recorded empty-finish rate. This is
the classifier-calibration verdict the per-job `empty_class=` label,
the weight fold's unjoined top-label and `unknown_empty_classes`
cohort diagnostics and the sibling post-hoc `empty_tag` WHY tally —
a different question on a different evidence source — cannot show:
which recorded empty classifications precede held merges and
first-pass CI, which precede work that never resolves or still
stands empty, and whether `unknown` marks the capture gaps it
claims to be. The class describes a recorded empty-diff episode the
job experienced, not its final state: a job that recovered into a
diff and merged still tallies, `merge_rate` carrying the
classified-episode cohort's yield while `empty_rate` carries the
share still standing empty. Cells sort by jobs descending then
class and cap at 8; the block covers the whole retained window,
not just the `--limit` page, and stays empty when no retained
outcome carried a recorded empty class.
joins a cell when `failure_class` is non-null — reporting jobs,
resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures and the
recorded empty-finish verdict, each rate over its own stated
denominator. The class is the job's newest recorded failure
classification — attempt evidence, not a terminal verdict: a finish
row's `failure_class`, then `failure_reason`, then `pool_error`
(snake_case before camelCase within each — dispatchd writes
`failure_class` only for the devin pool, so the fallbacks carry
every other lane's classified cause: `launch_timeout`,
`provider_*`, `agent_exit_nonzero`, `exit_status_missing` and the
pool error vocabulary like `rate_limit`), or a `launch_failed` row
whose `action` is `give_up` supplying the launch side's fixed
`reason` label — the same precedence the skill-nudge ledger reader
shares, in the bounded ledger-label shape with the newest
recognized row winning like `cost_usd`/`wall_s`. This is the
failure-cause verdict no other surface shows: the per-job
`failure_class=` label answers one job at a time, the weight fold's
`unknown_failure_classes` tallies classes only inside each
(work_class, lane) proposal group's merged===null cohort —
unresolved jobs by class, never joined to realized outcomes and
blind to every resolved job — and the `launch_failures` block
tallies the launch receipt's own quad (reason/class/action/
attempt), the churn evidence around a give_up rather than the
resolved classification the job stands under. So which recorded
failure causes precede held merges and first-pass CI — work that
recovered or was retried into a merge — which precede work that
never resolves or still finishes empty, and whether the launch-side
give_up causes read differently from the finish-side
classifications were unanswerable until now. The class describes a
recorded failure episode, not the job's final state: the fold never
clears it on a clean finish, so a job classified on a failed
attempt that later merged still tallies and `merge_rate` is the
classified cohort's realized yield, correlation never a causal
claim. Cells sort by jobs descending then class and cap at 32 — the
producer vocabulary is an open bounded-label set, so the cap bounds
only a pathological ledger; the block covers the whole retained
window, not just the `--limit` page, and stays empty when no
retained outcome carried a recorded classification.
The report's `sublanes` block is the same rollup for the
dispatch-stamped sublane word: `foldSublaneOutcomes`
(`src/core/router/sublane-outcomes.ts`) tallies every retained-window
outcome per recorded `sublane` — an outcome joins a cell when
`sublane` is non-null — reporting jobs, resolved, held and reverted
merges, the held-merge rate, CI first-pass rate, mean `cost_usd` and
mean `wall_s` figures and the recorded empty-finish verdict, each
rate over its own stated denominator. The stamp is dispatchd's
`metric()` job tag: today the literal `fable` when the job's
`.base.meta` declares `SUBLANE claude:fable` — the claude pool's
recorded fable share, a broker-share pick whose `model` cell names
the lane's configured launch label rather than the model that ran.
The word joins in the bounded mixed-case job-tag shape the
`ab`/`arm` experiment labels share, newest recognized value winning
like `model`/`tier`. This is the broker-share yield verdict no
other surface shows: the per-job `sublane=` label answers one job
at a time, and lane-auto-score deliberately skips every outcome
carrying a recorded sublane — the model label is the lane default,
not a catalog-model sample — so the share's realized outcomes never
moved a model cell, while the weight fold counts jobs without
splitting the share out. Which recorded sublanes precede held
merges and first-pass CI, which precede work that never resolves or
still finishes empty, and whether the share performs differently
from the lane-default cohort the untallied remainder holds were
unanswerable until now. Cells sort by jobs descending then sublane
and cap at 32; the block covers the whole retained window, not just
the `--limit` page, and stays empty when no retained outcome
carried a recorded sublane.
retained-window outcome per recorded `review_load.state` — an
outcome joins a cell when `review_load` is non-null — reporting
jobs, resolved, held and reverted merges, the held-merge rate, CI
first-pass rate, mean `cost_usd` and mean `wall_s` figures, the
recorded empty-finish verdict and `findings_known`/`findings_mean`,
the count and mean of observations whose recorded devin-bot item
count is non-null, each rate over its own stated denominator. The
observation is `fleetDevinReview`'s journaled answer to "did this
head draw review attention": the merge-autopilot review gate
appends one `v:1` row to `<ashlr>/devin/review-signals.jsonl` per
call with `state` `triggered` (the gate fired on the observed head)
or `refused` (the gate declined on quota, auth or plan grounds — a
refused row never carries findings by contract), `findingsCount`
the recorded devin-bot item count pinned to that observation's
`headSha` (`null` when the findings fetch failed — unknown, never
zero), `findingsSampled` the bounded sample's item-body count (≤20)
and `at` the observation's own timestamp. The outcome fold joins
the newest dated observation at or before the standing merge or
close verdict through the job's unambiguous canonical PR claim, so
the cell describes the PR's review load at resolution, not
necessarily the attempt that produced the outcome. This is the
per-state review-load verdict no other surface shows: the per-job
`review_load=` label answers one job at a time, the weight fold's
per-(work_class, lane) groups carry `review_load.triggered`/
`refused` counts and `findings_mean` only as known-cohort
diagnostics, and the review-signal backlog folds the journal for
recurring refusals and findings-fetch failures without joining
outcomes — so whether heads the gate triggered merge held at a
different rate than heads it refused, and how much recorded
devin-bot review load the triggered cohort carried, were
unanswerable until now. The observation is standing-PR evidence,
not a launch verdict: a job whose PR was observed still tallies its
realized yield, and `merge_rate` is the observed cohort's yield,
correlation never a causal claim about which gate state cost the
latency. A `refused` cell's `findings_known` stays 0 and
`findings_mean` null by contract; a `triggered` row whose findings
fetch failed likewise counts in `jobs` but not `findings_known` —
unknown stays unknown. Cells sort by jobs descending then state and
cap at 8; the block covers the whole retained window, not just the
`--limit` page, and stays empty when no retained outcome carried a
recorded observation — including when the review-signal ledger was
not read, which leaves every `review_load` null
(`review_signal_state`/`review_signal_truncated` report that
coverage).
The report's `exit_codes` block is the same rollup for the
finish row's recorded run exit status:
`foldExitCodeOutcomes`
(`src/core/router/exit-code-outcomes.ts`) tallies every
retained-window outcome per derived exit class — an
outcome joins the cell its standing `exit_code` derives
under the fold's closed four-word vocabulary: `zero` the
recorded clean exit, `timeout` the recorded 124
max-runtime kill verdict, `signal` a recorded negative
value or shell 128+n status, and `nonzero` every other
recorded nonzero status — reporting jobs, resolved, held
and reverted merges, the held-merge rate, CI first-pass
rate, mean `cost_usd` and mean `wall_s` figures and the
recorded empty-finish verdict, each rate over its own
stated denominator. The outcome fold keeps the finish
row's exit status newest-explicit-wins — the per-job
`exit_code=` label prints it, weight-proposals reads it
for the unknown cohort's `unknown_nonzero_exit` count and
session-lifecycle maps a negative status onto its
abandoned verdict — but until now no block showed what
the fleet's run endings look like in aggregate: the
finish's `empty_class`/`failure_reason` pair populates
only for empty-diff finishes, `failure_class` only for
the devin pool, and the two recorded abnormal endings —
the 124 launch-timeout kill and signal deaths recorded as
`-9`, `143` or `137` — reach no verdict about whether
timeout-killed, signal-killed and error-exit runs still
resolve merges, pass first CI, spend and burn wall
differently through the paths that produce them. The
class is the recorded shape only: outcomes whose standing
exit status stayed null — jobs that never recorded a
finish or whose exits all aged out of the tail — join no
cell, the untallied remainder is the no-recorded-exit
cohort, never guessed onto a class; a recorded status
joins whatever its value derives to, so a producer that
records 124 for a reason other than the max-runtime kill
still lands on `timeout` — the fold records the number,
not the producer's intent. Cells sort by jobs descending
then class and cap at `EXIT_CODE_OUTCOMES_MAX_CELLS` (8);
the block covers the whole retained window, not just the
`--limit` page, renders one `exit_class=` text line per
cell before the outcome rows, and stays empty when no
retained outcome recorded an exit status.
The report's `merge_queue_reasons` block is the same rollup for the
merge queue's recorded per-PR blocker reasons:
`foldMergeQueueReasonOutcomes`
(`src/core/router/merge-queue-reason-outcomes.ts`) tallies every
retained-window outcome per distinct reason its standing PR's
`merge_queue.blocked_reasons` carries — the merge-events ledger's
closed `required_checks`/`review`/`conflict`/`queue`/`other`
vocabulary, joined through the job's unambiguous canonical PR claim —
reporting jobs, resolved, held and reverted merges, the held-merge
rate, CI first-pass rate, mean `cost_usd` and mean `wall_s` figures,
the recorded empty-finish verdict and the count of blocked jobs whose
queue record also counted a conflict, a failed check observation, a
merge-retry request or a recut request, each rate over its own stated
denominator. An outcome joins a cell for each distinct reason its
record carries — a PR routinely recorded several blockers across its
queue lifetime, so cells overlap by design — while outcomes with no
merge-events evidence or no recorded `blocked` row join no cell: the
untallied remainder is the no-recorded-block cohort, never guessed
onto a reason. This is the queue-friction verdict no other surface
shows: the per-job `merge_queue=` label answers one job at a time,
the weight fold's per-group `merge_queue_blocked_reasons` diagnostic
counts blocks without joining that group's outcomes, and the
merge-wait/merge-latency readers score queue delay without splitting
it by recorded cause — so which recorded merge-queue blockers precede
held merges and first-pass CI, which precede work that never resolves
or still finishes empty, and whether blocked PRs carried other queue
friction were unanswerable until now. The blocker describes the PR's
whole retained queue record, not necessarily the attempt that
produced the outcome, and a blocked PR that later merged still
tallies — `merge_rate` is the blocked cohort's realized yield,
correlation never a causal claim about which block cost the latency.
Cells sort by jobs descending then reason and cap at 16; the block
covers the whole retained window, not just the `--limit` page, and
stays empty when no retained outcome's standing PR recorded a
merge-queue block — including when the merge-events ledger was not
read, which leaves every `merge_queue` null
(`merge_events_state` reports the coverage). The same per-reason
cells feed a backlog source: `mergeQueueBlockBacklogItems`
(`src/core/improve/merge-queue-block-backlog.ts`, registered in
`discoverBacklog`) emits a self-improvement item when a reason
cohort is recurring (>=4 blocked jobs on the target repository's
outcomes) AND measurably worse than the same repository's
queue-observed unblocked cohort — either the cell's held-merge rate
trailing the no-block cohort's by >=0.25 over >=6 resolved verdicts
each side, or >=2 standing reverts covering >=a third of >=6
resolved — so a blocker reason whose blocked PRs keep failing to
hold merges becomes queued work instead of a report someone had to
run and read. Repo attribution is the outcome's recorded target
repo under the fleet repo-name rule, cells overlap by design, and
item ids hash the (repo, reason) identity so refreshes re-derive
rather than twin.
The report's `usage_gaps` block is the same rollup for the finish
row's recorded usage-capture gap: `foldUsageGapOutcomes`
(`src/core/router/usage-gap-outcomes.ts`) tallies every
retained-window outcome per recorded `usage_missing` label — an
outcome joins a cell when `usage_missing` is non-null — reporting
jobs, `usage_known` (the count still carrying recorded usage
evidence beside the standing label — `tokens_total` or `acus`
non-null, which a recovered capture or a lane billing ACUs without
token totals both produce), resolved, held and reverted merges, the
held-merge rate, CI first-pass rate, mean `cost_usd` and mean
`wall_s` figures and the recorded empty-finish verdict, each rate
over its own stated denominator. The label is dispatchd's
`job_usage()` vocabulary verbatim — `devin-session-db-missing`,
`devin-session-db-unreadable`, `devin-no-session-for-worktree`,
`devin-usage-incomplete`, `devin-usage-not-reported`,
`claude-usage-incomplete`, `claude-result-not-in-log`,
`tokens-line-not-in-log` — kept in the same bounded identifier-label
shape `failure_class` keeps, so a producer's own bounded drift joins
as its own visible cell rather than being dropped. The fold's
newest-recognized-label rule keeps a standing gap even when a later
finish captured usage (the explicit null never overwrites), so the
cell key marks a gap episode, not the job's final capture state —
`merge_rate` and the other figures carry that gap-episode cohort's
realized outcome. This is the capture-gap calibration verdict no
other surface shows: the per-job `usage_missing` field is JSON-only
(the text line never printed it), the weight fold tallies usage
coverage as counts inside its weight evidence, and the usage-gap
improvement backlog turns recurring labels into queue items over a
7-day window with lane/repo attribution but no outcome join — so
which recorded capture gaps precede held merges and first-pass CI
at what cost and wall, which precede work that never resolves or
still finishes empty, and whether a gap marks a pure metrics blind
spot (the work itself healthy) or a symptom of runs that were
already failing were unanswerable until now. Cells sort by jobs
descending then reason and cap at 32; the block covers the whole
retained window, not just the `--limit` page, and stays empty when
no retained outcome carried a recorded `usage_missing` label.
The report's `usage_provenance` block is the same rollup for the
finish row's recorded usage provenance labels:
`foldUsageProvenanceOutcomes`
(`src/core/router/usage-provenance-outcomes.ts`) tallies every
retained-window outcome per recorded (kind, label) — an outcome
joins a `source` cell when `usage_source` is non-null and a
`missing` cell when `usage_missing` is non-null, both when it
carries both — reporting jobs, the `tokens_known` capture-success
count of members with a recorded `tokens_total`, resolved, held
and reverted merges, the held-merge rate, CI first-pass rate,
mean `cost_usd` and mean `wall_s` figures and the recorded
empty-finish verdict, each over its own stated denominator. The
labels are dispatchd's own `job_usage()` provenance: `usage_source`
names the measurement path that supplied the usage block
(`devin-sessions-db`, `claude-result-json`, `tokens-line`) and
`usage_missing` names why the token total stayed unknowable —
the devin-*, claude-* and tokens-line- capture-gap vocabulary
(contrib/mac/dispatchd.py) — and the two are independent evidence,
not a partition: the Devin lane records `devin-sessions-db` source
and `devin-usage-incomplete` missing on the same finish when its
sessions.db answered with billed ACUs but a response lacked token
metrics. Until now the pair reached only the weight fold's
`usage_missing`/`usage_sources` top-label diagnostics — raw label
counts joined to no outcome evidence — the token-mix and cost
blocks' measured figures, which never name which path produced
them or which gap left a job unmeasured, and nowhere on the
per-job line, so which recorded provenance labels precede held
merges and first-pass CI, which precede work that never resolves
or still finishes empty, and whether a `missing` cohort still
recorded a token total through another attempt or the Devin
lane's tokens-line fallback had no aggregate answer. The labels
are attempt evidence — they stay recorded after a later attempt
measures usage or merges — so `merge_rate` is the recorded-
provenance cohort's realized yield, correlation never a causal
claim; the untallied remainder is the no-recorded-provenance
cohort — pre-field rows and evidence that aged out of the tail —
never guessed onto a path or a gap. Cells sort by jobs descending,
then kind (`missing` before `source`), then label, and cap at
`USAGE_PROVENANCE_OUTCOMES_MAX_CELLS` (24); the block covers the
whole retained window, not just the `--limit` page, renders one
`kind=`/`label=` text line per cell before the outcome rows, and
stays empty when no retained outcome carried a recorded usage
provenance label.
The report's `empty_verdicts` block is the same rollup for the
fleet's recorded finish productivity verdict:
`foldEmptyVerdicts`
(`src/core/router/empty-verdict-outcomes.ts`) tallies every
retained-window outcome per recorded `empty` — the finish row's
boolean (`true` when the finished worktree held no publishable
diff, `false` when it held one; dispatchd's job_diff_metrics
writes it on finish metric rows and the outcome fold keeps the
newest explicit boolean) — reporting jobs, resolved, held and
reverted merges, the held-merge rate, CI first-pass rate, mean
`cost_usd`, mean `wall_s` and the recorded diff-size means
(`diff_files`/`diff_lines`, each over its own known subset),
each figure over its own stated denominator. Until now the
verdict reached only the per-job `empty=` label, every
per-group tally's `empty_known`/`empty_rate` figure — each
cell answers "of THIS group's jobs, how many finished empty"
inside its own cohort — the `empty_classes`/`empty_tags` cause
folds, which split only the empty side by recorded cause, and
`phm fleet empties`, which groups the same empty side for a
bounded window: the cohort-level question the verdict exists
for — of the jobs whose finish recorded a diff versus those
whose finish recorded none, what did each cohort realize — had
no aggregate answer. Merge and outcome evidence lands
independently of the finish verdict, so a cell's `merge_rate`
is the recorded cohort's realized yield, correlation never a
causal claim; an outcome whose finish rows never recorded
`empty` joins no cell — missing evidence is not a third
verdict. Cells sort by jobs descending then verdict and cap at
`EMPTY_VERDICT_OUTCOMES_MAX_CELLS` (8); the block covers the
whole retained window, not just the `--limit` page, renders
one `empty_verdict=` text line per cell before the outcome
rows, and stays empty when no retained outcome recorded the
finish verdict.
The report's `red_masters` block is the same rollup for the
merge pipeline's recorded red-default-branch incidents:
`foldRedMasterOutcomes`
(`src/core/router/red-master-outcomes.ts`) tallies every
retained-window outcome whose standing PR was a recorded culprit
in `metrics/red-master.jsonl` — the `red_master` join, proof the
merge landed and observably broke the default branch — per
recorded incident state: `unresolved` while the standing record
carries no fix span at the report cutoff (the fold nulls the
whole fix triple for a fix that landed after it, so the cell also
covers incidents fixed later), `fixed` once the journal recorded
the detection-to-fix span. Each cell reports jobs, resolved,
held and reverted merges, the held-merge rate, CI first-pass
rate, mean `cost_usd`, mean `wall_s`, the recorded empty-finish
rate and the mean recorded `minutes_to_fix` (every `fixed` member
carries one by construction; `unresolved` cells report the
coverage count 0 and a null mean, never a zeroed span), each
figure over its own stated denominator. Until now the incident
reached only the per-job `red_master=` label, every per-group
tally's `red_master_known`/`red_master_unresolved`/
`red_master_minutes_to_fix_mean` diagnostics inside its own
cohort, and the merge-bisect backlog's outcome-free fix
queueing: the cohort-level question the evidence exists for — of
the merges that broke the default branch, what did each
incident-state cohort realize — had no aggregate answer. Merge
and outcome evidence lands independently of the incident, so a
cell's `merge_rate` is the recorded cohort's realized yield,
correlation never a causal claim that the breakage caused the
outcome; an outcome whose standing PR was never a recorded
culprit joins no cell — missing evidence is not an incident.
Cells sort by jobs descending then state and cap at
`RED_MASTER_OUTCOMES_MAX_CELLS` (4); the block covers the whole
retained window, not just the `--limit` page, renders one
`red_master_state=` text line per cell before the outcome rows,
and stays empty when no retained outcome carried a recorded
incident.
Batch sessions fold per member like the sibling
fleet readers: `RQ-BATCH-*` session rows — the bundle's launch, finish
and session-aggregate usage — are infrastructure evidence counted in the
report's `session_rows`, never outcomes and never PR-URL claims, while
members fold through their own `batch_claim`/`task_outcome`/publish rows.
Member finish verdicts and usage stay `null` rather than split from the
session aggregate. Node session-pool rows (`fleet.session-pool.v1`)
resolve job identity by the producer's contract: `job` is the unique
per-attempt id (`<sessionId>:<n>`) and `jobId` the logical queue id the
attempt worked, so only `jobId` keys an outcome — the attempt id never
mints a phantom outcome, `session_start`/`session_stop` carry no job
fields and stay unattached, and a queue job's `session_rotate`/`launch`/
`finish` rows fold into one outcome whether one session or a later
retry ran them; the finish row's recorded verdict folds as
`session_pool_outcome`/`session_pool_id` (documented below).
Node-runner finish rows (`phm-node-runner.v1`, the
multi-Mac node pool's pack executor) carry the same dual-id contract —
`job` is the per-claim id (`<jobId>:<token>`) and `jobId` the logical
node-queue id — so only `jobId` keys an outcome, and the runner's
recorded verdict folds as `node_outcome`/`node_id`/`node_pack`: the
producer's closed `succeeded`/`fenced`/`failed` execution word for the
offloaded pack job (result artifacts, never pull requests, so `merged`
stays `null`) plus the node and pack that ran it in the bounded id
shape. `work_class` uses the last usable class on a jobs row. Otherwise,
it uses the class from the job's newest `work-market.v1` `route_decision`.
Both sources require a valid route identifier and treat the
case-insensitive `unknown` placeholder as missing. A jobs row with a
missing or invalid class leaves any earlier usable class intact.
An unusable class on the newest market decision leaves the market
classification unknown. The outcome's class stays `null` when neither
source supplies one. The market read
degrades independently: the report's
`market_state` mirrors the jobs `state` vocabulary and `market_truncated`
marks a cut decision tail, in which case joined classes cover only the
newest bytes. The same newest-decision collapse also joins the market's
recorded routing verdict — `market_lane` (the row's `chosen_lane`,
`null` inside a recorded decision that routed nowhere),
`market_preferred` (`preferred_lane`), `market_override` (the override
object's recorded `reason` — `resource_fit`/`unknown_preference`/
`preferred_lane_fallback`), `market_reasons` (the row's
`reason_codes`, deduplicated in the bounded reason-code shape and
capped) and `market_rejected` (the row's `rejected_lanes` — the
market's per-lane rejection record, each entry `{lane, reasons}`
joining under the same bounded shapes: a recorded empty list stays
`[]`, a missing or all-malformed `rejected_lanes` reads as
unrecorded `null`, and an entry's `reason_codes` keeps the same
empty-versus-unrecorded distinction) — under the same `market_state`
health and newest-decision
rule. A missing field stays `null` and a recorded empty reason list stays
`[]`. Receipts tied at the newest timestamp must agree on the normalized
routing verdict. If they disagree, all five verdict fields stay `null`
until a newer decision supersedes the tie. Work class uses its own
agreement check. Decision rows naming jobs outside the jobs window
never create outcomes. `lane_hint_blocked_by` carries the dispatch claim's
recorded lane-hint blocking codes — the third field of the claim's
lane-override record: a solo `claim` row that left its hinted lane
spreads the work market's `preferred_lane_blocked_by`, the rejected
preferred lane's `reason_codes` or `[]` when the lane was unknown to
the market or merely outranked rather than rejected (`resource_fit`,
`unknown_preference`, hysteresis-held fallbacks); `batch_claim` rows
never carry the field. The list joins only alongside a well-formed
`lane_override` on the newest `claim`/`batch_claim` row under the same
newest-claim-stands rule — a later on-hint claim clears it, a malformed
reason or hint skips the row, and non-claim rows never touch it.
Entries join only in the bounded lowercase reason-code shape,
deduplicated in recorded order and capped; a non-array value or a list
whose entries are all unrecognizable reads as unrecorded (`null`),
while a recorded empty list stays `[]` — the market's own "nothing
blocked it" verdict, distinct from missing evidence. `skipped`,
`skip_reason` and `skip_code` carry the skip gate's recorded launch
decline: dispatchd's `empty_gate`/precheck skip paths write
`skipped_empty` rows (`precheck_skip` is the spelling the sibling fleet
readers honor for the same receipts), and a row whose `applied` is not
`false` marks the standing decline — the fleet chose not to launch the
job. A dry-run receipt (`applied:false`) records the job still
launched, so it never mints a decline and supersedes a standing one;
a later `claim`/`batch_claim`/`launch` dispatch row supersedes it the
same way, while `finish`/`publish`/`outcome` rows never touch the
verdict. The newest skip row replaces the record wholesale:
`skip_reason` is its recorded label (`reason`, then `empty_reason`,
then `skip_reason`, with a bounded-string `code` as the last resort —
accepted only in the bounded identifier-label shape) and `skip_code`
its recorded gate code (`code`/`precheck_code` as a non-negative safe
integer; a string `code` joins `skip_reason` instead).
`dupcheck_skip` never joins — its paired `skipped_empty` row already
carries the canonical decline — and all three stay `null`/`false` when
no skip receipt stands, distinct from the finish row's measured
`empty` no-diff verdict, the member's `task_outcome` word and terminal
no-op phases. `deferred`, `defer_reason` and `defer_repeat_of` carry
the fleet's recorded keep-queued launch verdict: dispatchd's launch
loop writes `dispatch_deferred` when a ready line's request digest is
already covered by an earlier job's claim (`duplicate-request`, the
covering job under `repeatOf`), `recut_admission` rows carry the recut
coverage verdict under `action` — `defer` marks the standing deferral
(`recut-in-flight`, the in-flight or merged prior under `repeatOf`)
while `ready`/`skip` resolve the blocker — and `precheck_parked` marks
the precheck park (the bounded park reason under `reason`, no cover).
The verdict competes with the other launch-decision rows on row order
like the skip decline: the newest keep-queued receipt stands until a
later `claim`/`batch_claim`/`launch` dispatch row or a skip-gate
decline — the fleet's newer recorded decision about the same queued
job — supersedes it to `false`, while `finish`/`publish`/`outcome`
rows never touch it and an unrecognized recut `action` leaves it
alone. `defer_reason` is the newest defer row's recorded label
(`reason`, then `defer_reason`, in the bounded identifier-label
shape) and `defer_repeat_of` its recorded covering job
(`repeatOf`/`repeat_of` in the bounded job-id shape); both join `null`
when unrecorded or malformed and clear with the verdict — all three
stay `null`/`false` when no keep-queued receipt stands, distinct from
`skipped` (the skip gate's decline), `task_outcome` `deferred` (a
batch member's requeue word) and queue waits that write no receipt.
`noop`/`noop_reason`/`noop_repeat_of` are the fleet's recorded terminal
no-op verdict: an outcome-phase row whose resolved phase sits in the
canonical empty family the sibling readers share — `DONE-NOOP` (the
live spelling; dispatchd's already-merged/terminal-target admission,
recut-skip and repair-freshness verdicts and restock's precheck
retirements write `{event:'outcome', state:'DONE-NOOP'}` with
`launched:false` and the recorded `reason`) plus the defensive
`EMPTY`/`EMPTY_DONE`/`SKIPPED-EMPTY`/`NOOP` spellings
(`SKIPPED` stays out so a batch member's `task_outcome` word never
mints a job verdict). It is the fleet's recorded "no publishable work
needed" decision — the job never ran because its target was already
resolved — distinct from `empty` (the finish row's measured no-diff),
`skipped`, `deferred` and the merge lifecycle (`merged` stays `null`).
The verdict competes with the other launch-decision rows on row order:
the newest empty-family row marks it with its recorded reason
(`reason`, then `empty_reason`, then `noop_reason`, bounded
identifier-label shape — `already-merged`, `target_pr_merged`/
`target_pr_closed`/`target_pr_conflicts_resolved`/
`target_pr_checks_resolved`, `recut-already-merged`, the precheck
retirement labels) and cover
(`repeatOf`/`repeat_of`, the recut verdict's prior attempt), resolves a
standing `skipped`/`deferred` to `false` (a `null` one stays `null` —
no receipt was ever recorded), and every newer launch-decision receipt
— a `claim`/`batch_claim`/`launch` dispatch, a skip-gate row, a
keep-queued receipt or a `recut_admission` verdict — supersedes it to
`false`; `finish`/`publish`/outcome rows of other phases and
non-decision events never touch it. All three stay `null` when no
empty-family row named the job.
`handoff_trigger`/`handoff_lane`/`handoff_target` carry the fleet's
recorded session-handoff advisory — dispatchd's
`session_handoff_advisory` rows (`session-failover.v1`, the
contrib/mac/session_handoff.py producer mirrored in the fold). The
producer's closed trigger vocabulary has two verdicts:
`rate-limit`, the once-per-attempt receipt dispatchd appends to
jobs.jsonl when a run's log tail matched a usage-limit pattern and
the attempt failed or produced no usable work — the provider wall
that names the lane whose run died, distinct from the finish row's
own exit/empty measures since a walled run can exit cleanly and
still produce nothing publishable — and `quota-exhausted`, the
pending-job verdict dispatchd writes to work-market.jsonl when the
job's lane measured zero quota, carrying the market's chosen lane as
`target`. That market-side copy joins back through the
`foldMarketHandoffAdvisories` read under the `market_state` health:
each job's newest recorded advisory supersedes the jobs-ledger
triple only when its recorded `ts` is strictly newer than the
standing jobs-ledger advisory's parseable timestamp. The comparison uses
the same timestamp parser as the report cutoff, including fallback fields
when an earlier field cannot be parsed. No jobs
advisory means the market verdict fills the triple, an unorderable
jobs advisory leaves the jobs verdict standing, and market rows
naming jobs outside the jobs window join nothing. This fold keeps
the producer's full vocabulary so a quota-exhausted row landing in
the jobs window still joins under the same rules. The row counts
only on the exact
schema and event name (the `event`/`type`/`kind` alias set) with a
`trigger` inside the producer's closed vocabulary; lane and target
join independently in the bounded lane-identifier shape — a
malformed trigger skips the row, malformed lane/target values drop
to `null` without discarding the recorded trigger. The newest
recognized advisory replaces the triple wholesale; the advisory is
attempt evidence, not a launch decision, so rows of every other
event leave it standing. All three stay `null` when no advisory row
named the job — the retained window recorded no provider-wall
verdict, which is unknown, not "no wall ever".
`provider_wall_trigger`/`provider_wall_pattern`/`provider_wall_lane`
carry the fleet's recorded provider-wall lane hold — dispatchd's
`autobackoff_hold` receipts (jobs.jsonl rows the usage/quota and
auth backoff scanners append when a finished run's log tail matched
a provider error pattern and the lane was held). A hold only lands
on a failed or no-work run — the auth scanner additionally requires
its `auth_failures` streak — so the receipt is the fleet's confirmed
provider-wall verdict for the attempt, covering the auth walls the
session-handoff advisory never sees and the usage walls whose hold
landed where no advisory did. The row counts only on the
`autobackoff_hold` event name (the `event`/`type`/`kind` alias set)
with a `pattern` id in the bounded identifier-label shape — the
payload field every producer hold row carries; the trigger joins in
the fold's closed two-label derivation (`usage-limit` for the
usage/quota scanner's pattern family, `auth-failure` for the auth
scanner's — a recorded `auth_failures` count marks the auth streak
holds outright, and the router keeps its own copy of the producer's
`AB_RX`/`AB_AUTH_RX` pattern tables so a producer-side rename can
never leak an unbounded label), the pattern records the bounded id
verbatim, and the lane joins in the bounded lane-id shape. An
unrecognized pattern still records the hold with trigger `null`
rather than guessing a family; the `autobackoff_skip`/
`authbackoff_skip` helper-unavailable receipts — scans that
recorded no verdict — never join. The newest recognized hold row
replaces the triple wholesale; the hold is attempt evidence, not a
launch decision, so rows of every other event leave it standing.
All three stay `null` when no hold row named the job — the retained
window recorded no confirmed provider wall, which is unknown, not
"no wall ever".
`pool_kind`/`pool_mem_free_pct`/`pool_swap_gb` carry the fleet's
recorded slot-throttle detection — dispatchd's `pool` receipts
(jobs.jsonl rows the per-tick `ratelimited()` scan appends when a
launched job's recent error-log tail matches a provider-limit
pattern). The receipt is scan-time evidence, not a launch or
terminal verdict: the detector fires on a log-tail match for any
job whose `.base` still stands, once per (job, class), so a
recovered run, an in-flight run and a finished run whose finish row
never recorded `pool_error` all carry it. `pool_kind` joins only in
the producer's closed CLS vocabulary (`credits_exhausted`,
`usage_limit`, `model_capacity`, `rate_limit` — the same classes
the finish row's `pool_error` and the friction ledger's quota set
share), `pool_mem_free_pct` the host free-memory percentage (only
inside [0, 100]) and `pool_swap_gb` the host swap figure (only
non-negative) the detector captured at detection time. The row
counts only on the `pool` event name (the `event`/`type`/`kind`
alias set) with a `kind` inside the vocabulary; a malformed memory
reading drops to `null` without discarding the class, and a `kind`
outside it skips the row entirely. The newest recognized pool row
replaces the triple wholesale; the receipt competes with nothing,
so rows of every other event leave it standing. All three stay
`null` when no pool row named the job — the retained window
recorded no throttle detection, which is unknown, not "no throttle
ever".
`launch_mem_free_pct`/`launch_swap_gb` carry the fleet's recorded
host resource posture at the job's last recorded launch —
dispatchd's `launch` receipts (jobs.jsonl rows the claim loop
appends through `metric()` only after the launcher spawn
succeeds). Every launch in a tick carries that tick's `mem()`
reading — the macOS `memory_pressure` free percentage and the
`vm.swapusage` used figure — so the pair records how much host
memory headroom the dispatch ran under. The pair is dispatch-time
evidence, not a launch or terminal verdict: the newest recognized
launch row replaces it wholesale — including a launch whose own
readings came back unmeasured, which clears an earlier launch's
figures rather than attributing a stale posture to the last
dispatch — and rows of every other event leave it standing. Each
reading joins only as a bounded number (`launch_mem_free_pct`
inside [0, 100], `launch_swap_gb` non-negative); a malformed value
drops to `null` without discarding the row's other reading, never
recorded raw. The reading describes the dispatching host: lanes
whose work executes off this machine (the devin lane's cloud
sessions, the node pool's rows, which carry no host readings at
all) keep both `null` or record a posture that does not describe
their executor — consumers judge per lane. Batch members never get
their own `launch` rows, so batched work reads `null` here — a
recorded floor, never a guessed posture. Both stay `null` when no
launch row named the job — the retained window recorded no
dispatch, which is unknown, not "never launched under pressure".
`node_outcome`/`node_id`/`node_pack` carry the node runner's recorded
execution verdict — `phm-node-runner.v1` finish rows, the multi-Mac
node pool's pack executor receipts (src/core/drive/nodes/runner.ts).
The row counts only on the schema with an `outcome` inside the
producer's closed vocabulary (`succeeded` — the pack completed and
staged its result artifact; `fenced` — the claim's lease was lost
mid-run; `failed` — the pack errored or its result could not be
staged); the newest recognized finish row replaces the triple
wholesale and every other row leaves it standing. The verdict is the
offloaded node-pack job's terminal execution evidence — result
artifacts, never pull requests, so `merged` stays `null` — while
`node_id` joins the row's `node` (the machine that ran the pack) and
`node_pack` its `pack` reference, each only in the bounded identifier
shape (a malformed value drops to `null` without discarding the
recorded verdict). Claim and leader fencing tokens on the same rows
are machinery and never join. All three stay `null` when no
recognized runner row named the job — the retained window recorded
no node execution verdict, which is unknown, not "never ran on a
node".
`session_pool_outcome`/`session_pool_id` carry the session pool's
recorded execution verdict — `fleet.session-pool.v1` finish rows,
the `phm fleet session run` node session pool's per-task receipts
(src/core/fleet/session-pool.ts). The row counts only on the schema
with a `finish` event and an `outcome` inside the producer's closed
two-word vocabulary (`completed` — the attempt's run returned a
result reference and the queue accepted the completion;
`lease-expiry` — the pool stopped or failed with the task still in
flight, so its claim expires and the work becomes routable again
uncompleted); the newest recognized finish row replaces the pair
wholesale and every other row leaves it standing. The verdict is
the pooled queue job's terminal execution evidence — queue result
references, never pull requests, so `merged` stays `null` — while
`session_pool_id` joins the row's `sessionId` (the pool run that
attempted the task) only in the bounded identifier shape (a
malformed value drops to `null` without discarding the recorded
verdict). The `job` attempt id, `context` index and session
lifecycle fields are machinery and never join. Both stay `null`
when no recognized finish row named the job — the retained window
recorded no session-pool verdict, which is unknown, not "never
pooled".
`recovery_parent`/`recovery_reason` and
`spawned_recovery`/`spawned_recovery_child` carry the fleet's
recorded claude-recovery spawn link — dispatchd's
`claude_recovery` receipts (jobs.jsonl rows appended when
`claude_recoveries()` finds two fresh exit-1/empty claude finishes
on distinct attempts of one parent job and the dispatcher spawns
the `-CR1` recovery child). The row's `job` field names the
recovery CHILD, so `recovery_parent` joins the row's `parent_job`
in the bounded job-id shape and `recovery_reason` its `reason`
label in the bounded identifier-label shape (a malformed value
drops to `null` without discarding the recorded link, never
recorded raw). The row counts only on the `claude_recovery` event
name (the `event`/`type`/`kind` alias set) with a `parent_job`
inside the id shape and distinct from the row's own job. The
receipt is spawn-time evidence, not a launch or terminal verdict:
it competes with nothing, the newest recognized row replaces the
pair wholesale, and rows of every other event leave it standing.
The parent side marks only parents the retained window already
resolved — `spawned_recovery === true` plus
`spawned_recovery_child` naming the spawned child — so a recovery
row never mints an outcome for a job the window dropped. The
receipt's `line`/`source` payloads (the raw queue line and prompt
path), its `done` flag and its `evidence` finish receipts never
join. All four stay `null` when no recovery row named the job on
either side — the retained window recorded no respawn, which is
unknown, not "never retried".
`empty_tag` is the fleet's recorded WHY for a job that
ended empty — the `job.empty-tag.v1` rows the daemon's
`empty-tag-sync` off-tick job and `phm jobs empty --record`
append to `metrics/empty-tags.jsonl` from empty-final-reason's verdict
(src/core/fleet/empty-tags.ts, src/core/fleet/empty-tag-sync.ts): the closed
`already_done`/`pool_cap`/`blocked`/`no_change_needed`/`unknown`
vocabulary. New receipts carry their recording time. Router outcomes and
improvement discovery exclude receipts recorded after their start time and
receipts with invalid timestamps. Older receipts without timestamps remain
eligible. The first eligible append in the retained evidence supplies each
job's tag, matching the writer's first-write rule. The
tag attaches regardless of the standing finish verdict —
it is the fleet's post-hoc triage of the job's final output, distinct
from the finish row's own `empty`/`empty_class` measures — and rows
naming jobs outside the jobs window never create outcomes. Only rows
with the exact schema, a bounded job id and an in-vocabulary tag join;
malformed rows, other schemas and unrecognized tags are skipped. The recorder
also ignores these rows and invalid timestamps when deciding whether a job
already has a tag. A later sync can append a valid receipt while preserving
the original ledger bytes, including an unterminated final line. The tags read
degrades independently like the market and
spend joins: the report's `empty_tag_state` mirrors the jobs `state`
vocabulary and `empty_tag_truncated` marks a cut tags tail, in which case
joined tags cover only the newest bytes; anything but `read` leaves
every `empty_tag` `null` — unknown, never a guessed cause — while a
recorded `unknown` tag stays distinct from missing evidence.
The daemon waits for a finish on or after the job's latest recorded launch
or batch claim before reading its log or recording a duplicate-check outcome.
When timestamps match, ledger order decides which receipt came first.
`dupcheck_action`/`dupcheck_confidence`/`dupcheck_tag` join the same
bound of `metrics/dupcheck.jsonl` — the `queue.dupcheck-event.v1`
rows the pre-launch duplicate screen records before the dispatcher
claims a row (`phm queue dupcheck --gate`,
src/core/queue/dupcheck-gate.ts): the standing skip/warn/launch
decision with its recorded confidence, and the post-hoc
`action:"outcome"` confirmations (`already_done` today) the daemon
appends when a warned or launched job finishes empty. The newest
recognized decision row stands — a skip later superseded by a warn
or launch reads as that later verdict, matching the gate's own
relaunch accounting — and the outcome tag folds independently, so a
warn decision and an already_done confirmation stand together.
Decision actions are the gate's closed skip/warn/launch vocabulary;
confidence joins only in its closed high/medium/low/none vocabulary
(an unrecognized or absent value leaves `dupcheck_confidence` null
while the action still stands); outcome tags join as bounded
lowercase identifiers. Rows stamped after the report's start time
are excluded; rows without a parseable timestamp keep ledger order
behind dated evidence, ties resolving to the later append. Only
rows with the exact schema and a bounded job id count — malformed
rows, other schemas and unrecognized actions are skipped, never
guessed — and rows naming jobs outside the jobs window never create
outcomes. The jobs-ledger `dupcheck_skip` receipt deliberately
never joins: its paired `skipped_empty` row already carries the
decline through `skipped`/`skip_reason`/`skip_code`. The read
degrades independently like the tags and market joins: the report's
`dupcheck_state` mirrors the jobs `state` vocabulary and
`dupcheck_truncated` marks a cut dupcheck tail, in which case joined
evidence covers only the newest bytes; anything but `read` leaves
every `dupcheck_*` field `null` — unknown, never a guessed gate
verdict. The weight fold tallies the standing decision words and
outcome tags per (work_class, lane) evidence group as
`dupcheck_known`/`dupcheck_actions`/`dupcheck_tags` — advisory
context, never the weight — and the unknown cohort's
`unknown_dupcheck_actions`/`unknown_dupcheck_tags` diagnostics name
which unresolved jobs carry a recorded gate verdict, null under the
same coverage rule.
`merge_queue` is the merge queue's recorded per-PR history for the
job's standing pull request — the `metrics/merge-events.jsonl`
observations the host merge observer and `phm fleet merge-retry`
append (the same ledger `phm fleet merge-latency` reads), joined
through the canonical github.com pull URL on the job's winning merge or
close verdict. An older verdict appended later cannot change the join.
If the winning verdict lacks a URL, the job must have exactly one claimed
PR identity in the retained ledger. Unresolved jobs use the newest
unambiguous canonical claim. A contested or foreign verdict URL leaves
the join unknown. Merge-events rows never create outcomes. `foldMergeEvents` keeps only rows passing the
merge-latency reader's own validation — a `blocked` row needs a
recorded in-vocabulary `reason`, a `check_observed` row a recorded
`conclusion` (with `required` only as a boolean when present), and
every type outside the state/terminal set a parseable `at` — and
collapses them per PR to `events` (qualifying row count),
`blocked_reasons` (distinct recorded blockers in first-seen order),
`conflicts`, `check_failures` and `required_check_failures` (failed
check observations split on recorded `required: true`),
`checks_passed` (recorded all-required-green boundary rows) and
`check_observations` (recorded check observations of any conclusion —
the coverage `check_failures` counts the failure subset of),
`retries`/`retry_failures` (distinct `at`+`head_sha` pairs, so a
replayed append counts once), `recuts` and `auto_merge` (the last
recorded toggle in append order). Timestamped receipts with identical JSON
content count once at their first position in the retained ledger, even if
field order or whitespace changes. A replay cannot change the standing
toggle. Untimed receipts
keep their append order and count. The router outcome report uses the same
inclusive report-start cutoff for job and merge-queue receipts, including
merge-queue receipts used to infer first-pass CI. The evidence is post-publish
queue-side context — it never replaces the jobs ledger's merge
verdict and never feeds routing by itself. The same joined check
record also resolves `ci_first_pass` when the jobs ledger supplies no
attributable boolean verdict. PR-scoped verdicts must match the standing PR
and require a unique job claim. Job-only verdicts remain usable with no PR
claim or one unambiguous standing PR. Conflicting attributable verdicts
leave first-pass CI unknown (`null`) even when a later receipt repeats one
of them or the queue has check observations. When there is no attributable
jobs-ledger verdict, any recorded check
failure — required or unrelated — reads `false` even beside a later
`checks_passed` boundary or a merge (a rerun or a new head got it
green, which is not a first pass). A `checks_passed` boundary reads
`true` only in an uncut ledger with zero recorded failures and no
`retry_requested`, `retry_failed` or `recut_requested` receipts for
the PR. Recovery receipts leave the original check attempt unproven.
Individual check observations leave this fallback unknown (`null`)
even when the PR merged. The read degrades
independently like the other side ledgers: the report's
`merge_events_state` mirrors the jobs `state` vocabulary and
`merge_events_truncated` marks a cut merge-events tail, in which case
joined evidence covers only the newest bytes. A cut tail can establish
a recorded failure, but a green boundary alone leaves first-pass CI
unknown because earlier failures may be outside the window. An explicit
jobs-ledger verdict still takes precedence. If any nonblank journal
line fails to decode as a JSON object, the reader also withholds inferred
first-pass success. Malformed check, retry and recut receipts with a valid
PR identity withhold inferred success for that PR alone. If a recognized
receipt of those types has an invalid PR identity, the reader withholds
inferred success across the journal. Valid failure receipts and queue
tallies still join.
Anything but `read`
leaves every `merge_queue` `null` — unknown, never a guessed queue
history. `red_master` is the merge pipeline's recorded
post-merge breakage incident for the job's standing pull request —
the `metrics/red-master.jsonl` rows the merge-bisect machinery
appends (`redMasterRow` in `src/core/fleet/merge-bisect.ts`:
`detected_et`/`culprit_sha`/`culprit_pr`/`fix_pr`/`fixed_et`/
`minutes_to_fix`, with `*_et` wall-time stamps in EST/EDT and the
fix triple null together or set together), joined through the same
unambiguous canonical PR claim the merge-queue, cross-review and
review-load joins use. `foldRedMasterEvents` keeps only rows passing
the backlog reader's own validation — a parseable detection stamp,
the fix triple's all-or-nothing rule, a bounded culprit sha and
null-or-positive culprit/fix PRs — groups rows by culprit identity
+ detection stamp with the last row per incident standing (a later
fix record resolves the incident it answers), and keeps each
culprit PR's newest incident (detection instant descending, ties to
the later-appended row — a re-break is the current state, not the
history). The journal carries no repo column — its rows describe
this install's merge pipeline — so each culprit PR claims under
both of the hub repository's reviewed labels, the same dual-key
rule `redMasterBreakageKeys` applies. The evidence records
`detected_at`, `culprit_sha`, `fix_pr`, `fixed_at` and
`minutes_to_fix` (the fix fields null while the incident is
unresolved); incidents detected after the report's start read as
still-unresolved — a fix stamped later cannot rewrite what the
window saw. A recorded culprit is proof the merge landed and broke
the default branch — advisory post-merge evidence that never feeds
the merge verdict itself, routing, ranking, admission or weight
math. The read degrades independently like the other side ledgers:
the report's `red_master_state` mirrors the jobs `state` vocabulary
and `red_master_truncated` marks a cut red-master tail, in which
case joined evidence covers only the newest bytes; anything but
`read` leaves every `red_master` `null` — unknown, never a guessed
breakage verdict. `cost_usd`
is an explicit `cost_usd`/`usd`/`cost` field on a jobs row when one is
recorded; otherwise it is the sum of api-spend call costs naming the job
(same `job`/`job_id`/`id` attribution and `cost_usd`/`usd`/`cost`
precedence the fleet spend readers use). jobs.jsonl finish rows carry
`cost: null` by design, so the spend join is what populates real cost
evidence; a job whose calls reported no cost stays `null` — unknown,
never zero — and `cost_estimated` calls still count because they report a
USD figure. The spend read degrades independently: the report's
`spend_state` mirrors the jobs `state` vocabulary and `spend_truncated`
marks a cut spend tail. Phantom withholds spend-derived costs when earlier
calls may be missing. Explicit jobs-ledger costs and the reward-signal
fallback still apply.
The spend join includes calls at the report start time and excludes calls
dated after it, including future calls with missing prices. Legacy calls
with no timestamp fields remain eligible. When a call names a job and
carries `ts`, `at`, or `timestamp` but none can be parsed, the spend join
and reward sync leave that job's spend-derived total unknown.
Both consumers also withhold the job's spend total when one call has a
parseable timestamp at or before the cutoff and another after it.
Both the router outcomes and the daemon's reward feed withhold a job's
spend-derived total if any call attributed to that job lacks a usable USD
price or the sum is non-finite. Spend totals for other jobs can still be
measured when every nonblank line decodes as a JSON object. A malformed line
has no reliable job identity or timestamp, so both consumers withhold all
totals derived from that spend read. `spend_state` still reports whether the
file was readable. The reward feed uses its sync start as the inclusive spend cutoff,
the same cutoff it uses for jobs evidence. Future-dated calls affect neither
the sum nor price coverage. Undated calls remain eligible.
The reward-signal ledger joins under the ASHLR home root — the same
root the eval passk projection resolves — because it persists resolved
per-job outcome evidence far longer than the bounded jobs tail: the
daemon's reward-sync feed and supervising bridges append one `v:1` row
per terminal job (`jobId`, resolved `merged` verdict,
`dispatchedAt`/`mergedAt`/`recordedAt` stamps, derived
`timeToMergeMs`, `ciWallMs`, and a `cost` block carrying the metered
pool readings). The router uses the first usable receipt per job in the
retained ledger, so duplicate receipts cannot replace its verdict or
measurements. The quota delta requires a pool reading at or before dispatch
and another after dispatch and at or before recording, both in the same
quota reset window. Each endpoint uses the latest eligible timestamp. If
readings at that timestamp disagree on usage or the reset time, the endpoint
and delta stay unknown. A missing endpoint or an unparseable reset time also
leaves the delta unknown. Equal usage at both endpoints in the same observed
reset window records a measured zero.
The daemon excludes batch session wrappers (`RQ-BATCH-*`)
and node-pool attempt telemetry from the reward fold. Receipts marked
`launched: false` supply no dispatch, PR claim, verdict or timing evidence.
Claims marked `launch_dedupe: true` are pre-spawn reservations. They cannot
supply a dispatch timestamp or lane, supersede an observed launch, or make
dispatch timing ambiguous when the reservation has no timestamp.
Batch members still
use their own `batch_claim` rows and PR verdicts. The daemon records
`ciWallMs` when the rewarded dispatch
and resolution window contains exactly one distinct CI start and one distinct
completion in order. Any PR URLs on the selected boundaries or resolution
receipt must identify the same PR, including claims on replays at the same
boundary timestamp. Recorded repository identities on those boundaries must
also agree with each other and with the reward's repository when available.
When a standalone revert resolves the reward, the reward uses the repository
recorded at the latest effective revert time. A PR URL takes precedence over
the receipt's repository label. Conflicting repository claims at that time
leave repository attribution unknown. CI timing uses the same resolution
evidence, and different PRs tied at that time leave CI timing unknown.
Comparison ignores repository casing, and a boundary's PR URL takes
precedence over its repository label. Receipts without identity metadata
still contribute timing.
CI receipts outside that window are ignored when
checking for ambiguity, so earlier attempts can coexist with a measured
retry. A merge uses its recorded merge time even if its ledger receipt
arrived later. The latest effective merge time selects the rewarded attempt.
A merge, close, or standalone revert that identifies only a repository
can resolve a dispatch with PR links only when each link belongs to that
repository. Conflicts leave the reward unwritten.
When the verdict has no repository evidence, the reward uses the repository
from the latest dispatch timestamp. Conflicting repository claims at that
timestamp, including different repository URLs on a single receipt, leave
repository attribution unknown. Receipts with no repository evidence can
share that timestamp with a receipt that identifies the repository.
Receipt, merge, close and revert timestamps accept ISO strings or numeric
epoch milliseconds. Merge and close receipts enter the reward fold only once
both their receipt and effective resolution timestamps are within the evaluation
time. Merge verdicts use `mergedAt` or `merged_at`, and closed-unmerged verdicts
use `closedAt` or `closed_at`. A matching resolution timestamp can date a
terminal receipt on its own. A generic receipt timestamp dates the resolution
when the matching field is absent or unusable. A future resolution cannot contest a standing revert's PR claim.
A revert at or after that merge changes its verdict. When the revert
receipt identifies a GitHub PR by URL, it can change only the verdict for
that PR, even if another PR used the same job ID. The reward feed reads PR
identity across `url`, `pr_url`, `prUrl`, `pr` and `html_url`. Equivalent
GitHub PR URLs count once. A PR-specific discount requires one distinct PR
identity on the merge receipt and, for a ledger revert, on the revert receipt.
Every valid PR reference counts when checking for competing standing revert
claims. A ledger revert with a repository label and no PR reference discounts
a merge only when the reward resolves to that repository, ignoring case.
Ledger reverts with no PR reference and an omitted, null or blank repository
label retain job-level attribution. A supplied but unusable repository label
without a valid PR reference can neither discount a merge nor resolve a
standalone reward.
The fold uses the recorded revert time when available and the receipt
timestamp otherwise.
Receipts for the same effective merge or close time retain all observed PR
and repository identities, even when they arrive at different times. A sparse
replay preserves earlier identity evidence, and conflicting claims still
withhold PR-specific discounts and CI timing. The original merge time still
bounds dispatch and CI evidence. An explicit
closed-unmerged outcome likewise uses its close time to bound dispatch and
CI evidence. A revert supplies the resolution time only when the job has
neither a merge nor a close receipt.
Missing or ambiguous timing stays unknown, and existing
reward rows retain their original values. When the daemon reads a truncated
spend ledger, it still records resolved rewards and leaves USD cost unknown.
Reward rows have no coverage field for a partial spend total.
The jobs fold uses its outcome attribution rules for the queue, CI and
publish timing boundaries. An explicit job ID takes precedence. A receipt
with only a PR URL contributes when exactly one job claims that PR in the
retained jobs ledger. A contested or unclaimed URL contributes no timing.
`foldRewardSignals` collapses the bounded tail to
each job's recorded evidence and the read fills only what the jobs
fold left null — `merged`, `ttm_s` (only when both the standing verdict
and the reward row record a merge), `ci_wall_s`,
`cost_usd` (after the api-spend join) and `repo` — so verdicts and
cost figures the retained jobs window dropped rejoin from the
substrate without ever contradicting a recorded jobs-ledger value;
the reward row's `merged:false` covers its closed-unmerged and
reverted resolutions alike (the v1 schema has no revert dimension —
`reverted` still joins independently). When the reward row fills a missing
merge verdict, recorded PR-level revert evidence applies only if the
retained jobs ledger links the job to a single, uncontested PR.
A fully qualified reward repository must agree case-insensitively with
any fully qualified jobs-ledger repository label and with the repository
of the attributed PR. The terminal verdict's attributable PR takes
precedence. Without a terminal PR field, a sole uncontested PR claim can
supply the repository. A mismatch withholds the reward verdict and all
reward measurements. If neither source identifies a fully qualified
repository for comparison, the job-ID join still applies.
`pool_pct_used` is the row's
recorded subscription-pool percentage points consumed
(`cost.pctUsedDelta`) — the only per-job subscription-quota cost
figure, since subscription lanes record no `cost_usd` and `acus`
covers only the Devin lane's ACU spend; it is a different unit than
either and never summed with them, and it stays `null` when the pool
window reset or readings were missing (the producer leaves the delta
null — unknown stays unknown, never 0). Only rows with `v:1`, a
bounded `jobId`, a boolean `merged` verdict and parseable
`dispatchedAt`/`recordedAt` stamps count. A merged receipt must also
record a parseable `mergedAt` at or after dispatch, and a receipt with
`merged:false` must leave `mergedAt` empty. Receipts with contradictory
lifecycle timestamps are skipped before first-usable selection. A recorded
`timeToMergeMs` contributes to `ttm_s` only when it equals the elapsed time
between dispatch and merge. Other consumed fields join under their own
bounded shapes and malformed values drop to `null` without discarding
the row. A reward receipt with a dispatch, recording, or
recorded merge time after the report started is excluded before selecting
the first usable receipt for each job. The read degrades independently like the other
side ledgers: the report's `reward_state` mirrors the jobs `state`
vocabulary and `reward_truncated` marks a cut tail, in which case
joined evidence covers only the newest bytes; anything but `read`
leaves every joined field at its jobs-ledger value — unknown, never
a guessed verdict or cost — and reward rows naming jobs outside the
jobs window never create outcomes. The launch-cost ledger joins under
the runs dir — `<runs>/metrics/launch-cost.jsonl`, the bounded
append-only `fleet.launch-cost.v1` journal the `launch_cost.py`
producer appends and `src/core/fleet/launch-cost.ts` reads for fleet
vitals: the fleet's recorded first-minute process/CPU probe per launch
attempt. `foldLaunchCosts` validates each row under the producer's
closed contract (exact schema, bounded lane/launchId identifiers, the
recorded status vocabulary, metric figures inside their shapes —
`unknown` rows carry none, `measured` rows require nearly-full
60-second coverage with at least 12 samples, and mean CPU never
exceeds peak). The producer sets `startedAt` and appends a 12-character
lowercase hex claim hash to the job ID together. The join strips that suffix
when a start is recorded, even if the probe verdict is `unknown`. A receipt
with null `startedAt` keeps its whole ID. The join resolves the job before
folding receipts, so a bare job ID can coexist with
another job's claim ID of the same spelling. The join fills
`launch_cost_status` (`measured`/`partial`/`unknown` — the probe ran
but recorded nothing on `unknown`), `launch_peak_processes`,
`launch_mean_cpu_pct` and `launch_peak_cpu_pct`, the only per-attempt
resource-cost evidence subscription lanes record since their finish
rows carry no `cost_usd`. A replay of a dated receipt keeps its original
position in the retained journal, so it cannot overwrite a later probe
for the same job. Timestamp spellings for the same instant are equivalent.
An older recorded start cannot supersede a newer start for the same job
when its probe arrives late. Distinct receipts with the same start time and
receipts without a recorded start retain their append order. The join skips
receipts whose recorded start is after the report began. A measured probe
becomes eligible 60 seconds after launch. For a partial probe, the recorded
sampling duration sets the earliest possible completion because attachment
can occur after launch. Probes that could only complete after the report
began leave earlier eligible evidence available. The cutoff is inclusive,
and receipts with no recorded start remain eligible. When the selected
probe's lane differs from the outcome's recorded lane, all launch-cost
fields stay null, even if an older probe matches. An outcome with no
recorded lane can still display its probe without lane attribution. Rows resolving
outside the jobs window join nothing and
never create outcomes. The report's `launch_cost_state` mirrors the
jobs `state` vocabulary and `launch_cost_truncated` marks a cut
tail; anything but `read` leaves every `launch_cost_*` field null —
unknown, never a zeroed or guessed resource figure. `cross_review` is
the cross-provider review gate's recorded verdict for the job's
standing pull request — the bounded append-only
`fleet/cross-review.jsonl` audit journal under the ASHLR home root
(the same root the eval passk projection and reward ledger resolve;
`CROSS_REVIEW_SCHEMA_VERSION` 1 rows written by
`src/core/fleet/cross-review-run.ts`). The journal carries `review`
records — one per cross-model review of a standing PR, keyed
`repo`+`pr` — and `decision` records recording the merge-action the
review informed; `foldCrossReviews` keeps only `kind:'review'` rows
under the producer's closed contract (`schemaVersion` 1, an
`owner/repo`-shaped `repo`, a positive integral `pr`, the
`approve`/`reject`/`failed`/`skipped` outcome vocabulary and a
parseable `at` stamp when available) and collapses them to each PR's latest
recorded review time. Router outcome reports consider dated reviews through
the report start, inclusive. A future-dated receipt cannot replace an eligible
verdict or supply evidence for a PR with no eligible review. Replays of older
reviews leave the newer verdict in place. If verdicts disagree at the latest time, the PR's review evidence is
withheld until a later dated review resolves it. If every receipt for a PR
is undated, the last appended verdict stands with a null timestamp.
Decision rows, wrong-schema rows, malformed rows and foreign kinds
are skipped, never counted, and the reviewer's pool/family and
semantic detail stay audit-side rather than joining — the recorded
`reasons` codes do join, bounded to the producer's closed
vocabulary. The join
resolves each outcome's `cross_review` through the same PR identity as
`merge_queue`. Cross-review rows never create outcomes. For a dated standing merge or close,
the join selects the latest dated review at or before the verdict. Reviews
recorded later and undated reviews are excluded before selection. The
review stays unknown when the eligible set is empty or its latest timestamp
has conflicting evidence. The evidence is
review-gate context like `merge_queue`: a `reject` is the recorded
reason the PR may never merge, but a review verdict is not a merge
verdict — the join never feeds routing, ranking, admission or weight
math. The read degrades independently like the other side ledgers:
the report's `cross_review_state` mirrors the jobs `state`
vocabulary and `cross_review_truncated` marks a cut tail, in which
case joined verdicts cover only the newest bytes; anything but
`read` leaves every `cross_review` `null` — unknown, never a guessed
verdict — while an empty readable ledger means zero recorded joins.

`review_load` is the standing pull request's newest recorded Devin
review-gate observation — the `v:1` rows of
`<ashlr>/devin/review-signals.jsonl`, the bounded journal
`src/core/devin/review-signal.ts` appends one row per `fleetDevinReview`
call to (the same ASHLR home root the cross-review and reward ledgers
resolve under). Each row records the gate's `triggered`/`refused` state,
the devin-bot findings count pinned to the observed head (`null` when
the fetch failed — unknown, never 0; a `refused` observation never
carries findings), the bounded sample size (item bodies are untrusted
PR text and never journaled) and the observation's `at`. The join
resolves each outcome's `review_load` through the same PR identity and
resolvedAt cutoff as `cross_review`: for a dated standing merge or
close, the latest observation must have a recorded time at or before
the verdict; conflicting observations at the newest time withhold the
evidence. Observation rows never create outcomes. It is producer-side
load evidence — how much automated review the PR's head attracted —
distinct from `cross_review` (the independent verdict): advisory
context that never feeds routing, ranking, admission or weight math.
The read degrades independently like the other side ledgers: the
report's `review_signal_state` mirrors the jobs `state` vocabulary and
`review_signal_truncated` marks a cut tail, in which case joined
observations cover only the newest bytes; anything but `read` leaves
every `review_load` `null` — unknown, never a guessed review load —
while an empty readable ledger means zero recorded joins.

`modeled_cost_usd` joins the ops-side cost projection's
`ashlr.job-cost-model/v1` journal — `<runs>/metrics/job-cost-model.jsonl`,
one row per finish pricing the job's recorded token usage
(`modeledValueUsd` against the model's list price or plan-window
share on subscription lanes; the metered lane's `realSpendUsd`
duplicates the api-spend `cost_usd` join and never joins). The fold
keeps each job's summed modeled value — the producer's own per-job
aggregate sums the same rows — under a closed check (exact schema,
bounded job id, finite non-negative modeled value); rows recording
no modeled value contribute nothing and stay indistinguishable from
absent rows. The figure is a modeled estimate, never billed spend:
a different unit than `cost_usd`, `acus` and `pool_pct_used`, never
summed with them, and it never feeds routing, ranking, admission or
weight math. `job_cost_state` mirrors the jobs `state`
vocabulary and `job_cost_truncated` marks a cut tail; anything but
`read` leaves `modeled_cost_usd` `null` — unknown, never a zeroed
or guessed cost.

`reverted`
folds explicit revert evidence — a `reverted` boolean, a revert event name
or terminal REVERT/REVERTED state, or a parseable `reverted_at`/`revertedAt`
stamp — plus the authority ledger's verified evidence index: a
`revert:landed` row undoing a `merge:landed` landing marks the merged PR's
outcome reverted when the job's standing merge verdict identifies that
unambiguous canonical github.com pull URL. A legacy merge verdict without
a URL can use the job's sole PR claim in the retained ledger. This keeps
reverts of superseded PRs from discounting a replacement merge. The
index join reads `ledgerSnapshot('cached')` lazily, contributes only
hash-verified rows — a broken chain still marks only its verified prefix —
and degrades to no join on any read failure. `authority_state` reports
that join's own health (`read`/`missing`/`broken`/`unreadable`/`skipped`):
`read` is a complete verified index, `missing` an empty chain, `broken` a
chain whose verified prefix still contributed keys (post-break reverts
stay invisible), `unreadable` a failed live read and `skipped` the
explicit opt-out — so partial or blind revert coverage is never mistaken
for a ledger that records no reverts. Both authority landings must
have been recorded at or before report start. A second, independent revert
source joins under the same claim rule:
`$ASHLR_HOME/improve/revert-outcomes.jsonl`, the bounded append-only
ledger `phm fleet reverts --record` and the cloud scheduler's hourly
`syncRevertOutcomes` pass append from their 72h-window git-history
detections — reverts of fleet PRs that no jobs-ledger or
authority row ever named. Only detections whose recorded revert time is at
or before report start can contribute. The newest eligible record per
`owner/repo#n` key decides, so a later eligible detection whose `relandedBy`
is set clears the key,
and `revert_ledger_state` reports that ledger's health (`read`/`missing`/
`unreadable`/`too-large`); anything but `read` contributes no keys —
corrupt evidence never marks a merge reverted. Evidence is sticky-true like
metrics-ingest, so a recorded revert is never
contradicted by a later `reverted:false`; it stays `null` when neither
source records anything either way. It is read-only; a missing
ledger reports `state: "missing"` rather than failing, while an unreadable or
non-file ledger exits 1. The ledger is append-only and unbounded, so when it
exceeds the bound the read keeps the newest bytes and discards any cut
line prefix. A first line that starts exactly at the byte boundary survives.
The report flags the bounded read with
`truncated: true` — every count covers the retained window only,
a lower bound on the full history. Merge state reads the jobs-ledger
outcome dialect the sibling fleet readers share: a terminal phase across
`phase`/`state`/`outcome`/`status`/`result`/`conclusion`, or a `merged` /
`closed` event name when no phase field resolves — a resolved phase stays
authoritative over the event name, `mergedAt`/`closedAt` stay the preferred
stamps on terminal rows, and every other spelling resolves nothing. The
read also prepends the synthesized `job_terminated` rows the runs
directory's termination journals carry — the dispatch-events.log REAP
kills plus the stray-stop reaper's queue audit ledgers, the same
kill evidence every sibling outcome consumer joins — and a closing
post-pass resolves `merged: false` only for jobs every verdict source
left unresolved and only when the newest kill stamp postdates the job's
last recorded attempt boundary: a kill that ended the standing attempt
is the recorded non-merge, a relaunch boundary after it belongs to a
newer attempt still in flight, and any recorded jobs-ledger or
reward-ledger verdict stays authoritative. Unknown
fields stay `null` in JSON and
`unknown` in text — the fold never infers a merge from a PR URL or VERIFIED
marker, and a PR URL claimed by two jobs attaches to neither. This is the
per-job evidence surface outcome-driven router analysis reads; it does not
feed weights, ranking or dispatch by itself.

## Advisory router-weight proposals

`phm fleet router-weights [--runs-dir <dir>] [--json]` folds the same
`metrics/jobs.jsonl` outcomes into `router.weight-proposals.v1`: per
`(work_class, lane)` group it compares the observed held-merge rate against a
0.5 baseline and proposes a bounded shift — at least 20 known outcomes per
group, shifts capped at 0.1 and clamped to [0, 1]. Production jobs rows
never carry `work_class`, so groups classify through the work-market join:
each job's newest `route_decision` row supplies the market's recorded class,
while the lane stays the one the job actually ran on in jobs.jsonl. If the
newest decision omits the class or records an invalid value, the market
class is unknown. A merged
outcome recorded as reverted counts as known evidence (`reverted_n` reports
the count) but never as a held merge. Groups below the evidence
floor are refused and keep their baseline; `merged: null` outcomes count as
unknown, never as failures. Jobs with a missing or invalid lane or class,
including a case-insensitive `unknown` placeholder, count as unclassified
and supply no samples to a weight proposal. The report also resolves *why* the unknown cohort has no
merge verdict, from the same recorded finish and launch evidence:
`unknown_empty` counts
jobs whose newest finish recorded `empty: true` (the run produced no
diff), `unknown_nonzero_exit` counts jobs whose newest `exit_code` was
not 0 — the two overlap, since a crashed run usually diffs nothing —
and `unknown_diff` counts the positive side of the same verdict: jobs
whose recorded finish evidence measured a nonzero diff (`empty: false`,
or a positive recorded `diff_files`/`diff_lines` where the boolean
stayed unrecorded). A job carrying one produced publishable work, so
its missing merge verdict reads as awaiting the publish/merge
pipeline's recorded verdict — legitimately pending or lost — rather
than as a run that produced nothing; like every tally here it is
diagnostic context and never reduces `unknown_unresolved` —
`unknown_failure_classes` tallies the recorded failure classifications
(`failure_class`, else `failure_reason`, else `pool_error` on a finish
row, or the fixed `reason` on a `launch_failed` give_up receipt; top
entries first), `unknown_empty_classes` tallies the recorded finish-row
`empty_class` verdicts — dispatchd's `classify_empty` triage, so the
empty share splits healthy `no_diff` no-ops from the `error`
infrastructure share and `unknown` capture gaps the way the
dispatcher's own `empty_error_rate` does — `unknown_task_outcomes`
tallies the recorded batch-member `task_outcome` words (the member's
finish boundary; the requeue words `failed`/`deferred`/`unreported` are
the recorded failure signal, while `done`/`skipped` members still await
their own publish verdict) — `unknown_skipped` counts jobs whose
standing launch decision is a recorded skip-gate decline (a
`skipped_empty`/`precheck_skip` receipt no later dispatch superseded)
and `unknown_skip_reasons` tallies their recorded reason labels (the
empty-gate vocabulary, bounded `code` strings and `code:<n>`
gate-code-only declines, top entries first) — `unknown_empty_tags`
tallies the fleet's recorded empty tags inside the same cohort (the
`job.empty-tag.v1` rows the daemon's `empty-tag-sync` job and
`phm jobs empty --record` store in
metrics/empty-tags.jsonl, so an empty finish reads with its recorded
cause — work already on master, quota exhausted, blocked on a missing
tool, genuinely no change needed, or the fleet's own unknown — instead
of only the finish row's bare empty flag) — `unknown_deferred` counts
jobs whose standing launch decision is a recorded keep-queued verdict
(a `dispatch_deferred` duplicate-request receipt, a `recut_admission`
defer, or a `precheck_parked` park no later dispatch or decline
superseded) and `unknown_defer_reasons` tallies their recorded reason
labels (top entries first), so a job the fleet recorded keeping queued
reads as explained rather than unresolved — `unknown_noop` counts jobs
whose standing verdict is the fleet's recorded terminal no-op (an
empty-family outcome phase — `DONE-NOOP` and kin — that no later
launch-decision receipt superseded: dispatchd's
already-merged/terminal-target, recut-skip and repair-freshness
verdicts and restock's precheck retirements, the recorded "no
publishable work needed" decision) and `unknown_noop_reasons` tallies
their recorded reason labels (`already-merged`, `target_pr_*`,
`recut-already-merged`, the precheck retirement labels, `unlabeled`
when the verdict row carried none; top entries first) — so a job the
fleet recorded needing no work reads as explained rather than
unresolved — `unknown_market_reasons`
tallies the work market's recorded `reason_codes` for each
unknown-cohort job's newest `route_decision` row — queue-side
diagnostic context for why the market was or was not routing the job
(`no_runnable_lane`, `global_admission`, `hysteresis_*`,
`preferred_lane`/`healthy_capacity`), never a launch decision and
never a reduction of the unresolved remainder —
`unknown_market_rejected` counts the unknown-cohort jobs whose newest
decision recorded a non-empty `rejected_lanes` list and
`unknown_market_rejected_reasons` tallies the recorded per-lane
rejection codes over the same cohort (each job contributes each code
once however many lanes rejected it for it — the per-lane why behind
`no_runnable_lane`/`global_admission` verdicts, like
`quota_exhausted`, `saturated`, `held`, `provider_backoff`,
`cost_class_*`, the `unavailable` verdicts, `hysteresis_*` and
`lower_rank`) — the same newest decision's lane-level intent joins
too: `unknown_market_lanes` tallies the recorded `chosen_lane` over
the cohort's jobs whose decision named a lane (where the market last
sent work that never recorded a merge verdict) with
`unknown_market_lane_agree`/`unknown_market_lane_diverge` splitting
that chosen-lane cohort by whether the job actually ran on the
market's pick — the launch record can legitimately diverge from
decision-side intent, so a diverging share reads as off-market
arrivals — `unknown_market_preferred` tallies the recorded
`preferred_lane` hints the market evaluated (an open hint records
null and contributes nothing), and `unknown_market_overrides` counts
the cohort's jobs whose decision recorded an `override.reason` with
`unknown_market_override_reasons` tallying the market's own
`resource_fit`/`unknown_preference`/`preferred_lane_fallback`
verdicts — the decision-side sibling of the claim-side
`lane_override` tallies — all queue-side diagnostic context like
`unknown_market_reasons`, never a reduction of the remainder —
`unknown_handoffs` counts the unknown-cohort jobs
whose recorded session-handoff advisory is a `rate-limit` verdict
(the fleet's once-per-attempt receipt — the advisory dispatchd
appends to jobs.jsonl — that the run died on a provider
usage-limit wall and produced no usable work, the same kind of
recorded failure signal `failure_class` carries, so it explains the
missing merge verdict), `unknown_provider_walls` counts the
unknown-cohort jobs carrying a recorded `autobackoff_hold` lane
hold (the confirmed provider-wall verdict — it only lands on a
failed or no-work run, so like a `rate-limit` handoff it explains
the missing merge verdict for both trigger families) and
`unknown_provider_wall_triggers` tallies the recorded
`usage-limit`/`auth-failure` families over the same cohort with
`unknown_provider_wall_lanes`/`unknown_provider_wall_patterns`
tallying the receipt's own recorded held lane and bounded
`pattern` signature (the pattern tallies even outside the mirrored
trigger tables, its trigger staying null),
`unknown_pool_throttles` counts the unknown-cohort jobs carrying a
recorded slot-throttle detection (dispatchd's `pool` receipts —
the per-tick `ratelimited()` scan's provider-limit class for the
job's recent error-log tail, joined as `pool_kind` in the closed
`credits_exhausted`/`usage_limit`/`model_capacity`/`rate_limit`
vocabulary) and `unknown_pool_kinds` tallies the recorded classes
over the same cohort — scan-time diagnostic context like
`unknown_market_reasons`, never a reduction of the remainder since
the detector fires on a log-tail match for any job whose `.base`
still stands and says nothing about the run's terminal state —
`unknown_node_outcomes` counts the unknown-cohort jobs carrying the
node runner's recorded execution verdict (`phm-node-runner.v1`
finish rows joined as `node_outcome` — the offloaded node-pack job's
terminal verdict in the closed `succeeded`/`fenced`/`failed`
vocabulary; node-pack jobs produce result artifacts, not pull
requests, so `merged` stays null however the pack ended and the
verdict is the job's own answer to "did the work run" — a
`failed`/`fenced` attempt is the recorded failure signal and a
`succeeded` attempt is the terminal success the node path exists to
produce, so all three explain the missing merge verdict) and
`unknown_node_verdicts` tallies the recorded verdict words over the
same cohort (most jobs first) —
`unknown_session_pool_outcomes` counts the unknown-cohort jobs
carrying the session pool's recorded execution verdict
(`fleet.session-pool.v1` finish rows joined as `session_pool_outcome`
— the session-pooled node-queue job's verdict in the producer's
closed `completed`/`lease-expiry` vocabulary; pooled tasks produce
queue result references, not pull requests, so `merged` stays null
however the attempt ended) with
`unknown_session_pool_verdicts` tallying the recorded verdict words
over the same cohort (most jobs first) and
`unknown_session_pool_completed` counting the subset whose standing
verdict is `completed` — the pool's recorded terminal success, the
same kind of offloaded-path answer a node `succeeded` gives, so it
explains the missing merge verdict and leaves `unknown_unresolved`.
A `lease-expiry` verdict is transient by the producer's own contract
— the pool stopped or failed with the task still in flight and the
work becomes routable again uncompleted, so the job's next attempt's
outcome is still unrecorded and it stays unresolved however the
verdict tallies, the same rule a `retry` launch_failed receipt
follows — and
`unknown_handoff_triggers` tallies every
recorded advisory trigger in the cohort (`rate-limit` attempt kills
and `quota-exhausted` pending-lane verdicts — the producer's other
closed-vocabulary trigger, which dispatchd writes to the market
ledger and this fold accepts if it lands in the jobs window; like
`unknown_market_reasons` it is queue-side context, never a
reduction of the remainder) with
`unknown_handoff_lanes`/`unknown_handoff_targets` tallying the
advisory's own recorded lane and reroute target over the same
cohort (a target cell only when the advisory recorded one — a
`rate-limit` advisory makes no routing decision and tallies no
target) — `unknown_merge_queue` counts the
unknown-cohort jobs whose standing PR carried recorded
merge-events observations (joined as `merge_queue` — the merge
queue's blocked reasons, check failures, conflicts, retries and
recuts for the job's pull request),
`unknown_merge_queue_blocked` counts those whose queue blocked the
PR at least once with `unknown_merge_queue_blocked_reasons` tallying
the recorded blocker codes (each job contributes each reason once,
most jobs first), and `unknown_merge_queue_check_failures`,
`unknown_merge_queue_required_check_failures`,
`unknown_merge_queue_checks_passed`, `unknown_merge_queue_conflicts`,
`unknown_merge_queue_retries` and `unknown_merge_queue_recuts` count
the same cohort's jobs whose PR recorded at least one of each — the
required-check-failure and checks-passed tallies split the recorded
check verdicts into merge-blocking (`required: true`) failures and
the observer's all-required-green boundary — queue-side diagnostic
context for what the merge queue was doing with the PR while its
merge verdict stayed unrecorded, never a reduction of the remainder —
`unknown_red_masters` counts the unknown-cohort jobs whose standing
pull request was a recorded red-master culprit (joined as
`red_master` from `metrics/red-master.jsonl` through the same
unambiguous canonical PR claim — the merge pipeline's
post-merge breakage incident journal: the incident's own record
proves the merge landed and broke the default branch, so it reads
beside the merge-queue history as queue-side diagnostic context,
never a merge verdict and never a reduction of the remainder) —
`unknown_cross_reviews` counts the unknown-cohort jobs whose standing
PR carried a recorded cross-model review verdict (joined as
`cross_review` — the review gate's `approve`/`reject`/`failed`/
`skipped` answer for the job's pull request) with
`unknown_cross_review_verdicts` tallying the recorded verdict words
over the same cohort (most jobs first) — review-gate context like the
merge-queue join: a `reject` is the recorded reason the PR may never
merge, but a review verdict is not a merge verdict, so it never
reduces the remainder —
`unknown_review_loads` counts the unknown-cohort jobs whose standing
PR carried a recorded Devin review-gate observation (joined as
`review_load` from `devin/review-signals.jsonl` through the same
unambiguous canonical PR claim — the observation's `triggered`/
`refused` gate state for the PR's recorded head plus the devin-bot
findings count it attracted) with `unknown_review_load_states`
tallying the recorded gate states over the same cohort (most jobs
first) and `unknown_review_load_findings_sum`/
`unknown_review_load_findings_known` carrying the findings-count sum
and its coverage denominator for the mean the report renders — a
`null` findings count (the fetch failed) stays unknown, never a
zero. Like `cross_review` it is queue-side diagnostic: a review
observation is not a merge verdict, so it never reduces the
remainder —
`unknown_publish_verdicts` counts the unknown-cohort jobs whose
standing publish-station verdict is a recorded non-PR disposition
(`publish_class` joined from the publish/published rows as
`empty`/`archived`/`denied`/`abort_*` — the publish gate's own answer
to "did a pull request get produced", so it explains the missing
merge verdict the same way a failure classification does) with
`unknown_publish_classes` tallying every recorded publish_class word
over the same cohort (most jobs first) — the explaining dispositions
beside the awaiting-merge `pr` cells and the unclassifiable `unknown`
cells; a `pr` verdict means a PR opened and the merge verdict is
legitimately pending, and `unknown` or an unrecognized bounded label
carries no recorded disposition, so both stay unresolved —
`unknown_launch_failures` counts the unknown-cohort jobs carrying the
fleet's recorded classified launch-death receipt (dispatchd's
`launch_failed` rows joined as `launch_fail_reason`/
`launch_fail_class`/`launch_fail_action`/`launch_fail_attempt`) with
`unknown_launch_fail_reasons`, `unknown_launch_fail_classes` and
`unknown_launch_fail_actions` tallying the recorded reason, class
(`retryable`/`permanent`) and action (`retry`/`give_up`) words over
the same cohort (most jobs first) — attempt evidence like the
slot-throttle detection rather than a standing verdict: the fold
keeps the newest recognized receipt and a later successful launch
does not supersede it, so a `retry` receipt is transient backoff
whose next attempt is still unrecorded and a `give_up` receipt
explains only through the reason its `failure_class` already feeds,
meaning the tallies name which unexplained jobs carry a recorded
launch death and what killed the launch without ever reducing the
remainder — `unknown_lane_overrides` counts the unknown-cohort jobs
whose standing dispatch claim recorded a lane override (the newest
`claim`/`batch_claim` row's `lane_override` — the recorded reason the
launch left its hinted lane: the market's `resource_fit`/
`unknown_preference`/`preferred_lane_fallback` codes or the literal
`batch_session`) with `unknown_lane_override_reasons` tallying the
recorded reason words over the same cohort (most jobs first), and
`unknown_lane_blocked` counts the subset whose claim also recorded a
non-empty lane-hint blocking-code list (`lane_hint_blocked_by` — the
rejected preferred lane's `reason_codes` the claim spread from the
market's route_decision; a recorded empty list is the market's
"nothing blocked it" verdict and `batch_claim` rows never carry the
field, so neither counts as a block) with
`unknown_lane_blocked_reasons` tallying the recorded blocking codes,
each job contributing each distinct code once however its list
overlaps — claim-time routing diagnostics like `unknown_market_reasons`:
they name how the unexplained jobs were dispatched and what the
market recorded against the refused lane, never whether a merge
verdict exists, so they never reduce the remainder —
`unknown_claimed` counts the unknown-cohort jobs whose retained
window still carries the dispatch claim receipt (`claimed` — the
claim/batch_claim row the lane-override pair cannot express, since
an on-hint claim leaves that pair null yet still claims the job),
splitting the remainder into provably-dispatched work whose terminal
outcome stayed unrecorded versus jobs no claim row survived for — a
coverage-floor distinction, never a reduction of the remainder —
`unknown_defer_covered` counts the subset of `unknown_deferred`
whose standing keep-queued verdict cited a covering attempt
(`defer_repeat_of` non-null and naming a job other than the
outcome's own — an `active-attempt` self-cover is the job's own
in-flight attempt, excluded the same way the cover fold's
`self_links` rule keeps it out of cover verdicts) and
`unknown_noop_covered` counts the same non-self cover cite on the
`unknown_noop` terminal-verdict side (`noop_repeat_of` — the prior
attempt the recut/admission machinery resolved against), so the
explained share resting on recorded covers reads differently than
verdicts citing nothing — and `unknown_publish_inferred` counts the
unknown-cohort jobs whose standing publish verdict was a
reaper-inferred empty (`publish_inferred` — the `inferred: true`
tag reap-one.sh puts on RESULT EMPTY lines it inferred through the
12.1 heuristic rather than measuring), splitting the cohort's
recorded publish verdicts into inferred and measured evidence — all
jobs-ledger rows like the lane-override tallies, diagnostic context
that never reduces the remainder — and
`unknown_unresolved` is
the remainder with no
recorded failure signal, no requeue word, no standing skip
decline, keep-queued verdict, terminal no-op verdict,
rate-limit handoff verdict, node-runner execution verdict or
non-PR publish-station verdict
(finished
cleanly awaiting a
verdict, still in flight, or carrying only transient launch receipts). These are counts over the retained window; when the ledger was
not read they are `null`, never zero — and `unknown_empty_tags` is
`null` whenever the empty-tags ledger itself was not read, since an
absent tag journal means tag coverage is unknown rather than zero;
`unknown_market_reasons`, `unknown_market_rejected` and
`unknown_market_rejected_reasons` are `null` the same way whenever the
market ledger itself was not read, the `unknown_merge_queue*`
tallies are `null` whenever the merge-events ledger itself was not
read, `unknown_red_masters` is `null` whenever the red-master
ledger itself was not read, `unknown_cross_reviews`/`unknown_cross_review_verdicts` are
`null` whenever the cross-review ledger itself was not read,
`unknown_review_loads`/`unknown_review_load_states`/
`unknown_review_load_findings_sum`/`unknown_review_load_findings_known`
are `null` whenever the review-signal ledger itself was not read
(`unknown_noop`/`unknown_noop_reasons` and the handoff,
provider-wall, pool-throttle, node-runner, publish-verdict,
launch-failure, lane-override, claim-coverage, cover-cite and
publish-inferred tallies read jobs-ledger rows
only, so they are real
whenever the jobs read succeeded). When the ledger exceeds the retained tail the
report carries `truncated: true` and every count covers the newest bytes
only; `market_state`/`market_truncated` report the decision journal's
health, `empty_tag_state`/`empty_tag_truncated` the tags journal's,
`merge_events_state`/`merge_events_truncated` the merge-events
journal's, `red_master_state`/`red_master_truncated` the
red-master incident journal's, `revert_ledger_state` the scan-detected revert ledger's,
`authority_state` the authority ledger's verified-index join health,
`reward_state`/`reward_truncated` the reward-signal substrate's,
`launch_cost_state`/`launch_cost_truncated` the launch-cost journal's,
`cross_review_state`/`cross_review_truncated` the cross-review
journal's, `review_signal_state`/`review_signal_truncated` the
Devin review-observation journal's and
`job_cost_state`/`job_cost_truncated` the job-cost-model journal's
the same way. `eval_state` reports the eval lane-scores projection's
health (`healthy`/`missing`/`degraded`) behind the per-group `passk`
evidence — anything but `healthy` means no passk scores joined, so
every `passk_known` reads 0 and `passk_mean` stays null — and
`spend_state`/`spend_truncated` report the api-spend journal's health
behind spend-derived `cost_usd` joins, the same passthrough
`phm router outcomes` already prints. The report also carries the fleet controller's own recorded
lane-quality verdicts: `controller_quality_state` reports the health of
`<runs-dir>/queue/fleet-controller.json` (`'unreported'` when the caller
supplied no read — distinct from `missing`, and `invalid` when the state
document parsed but its `quality_receipts` member did not match the
recorded contract), and `controller_quality` lists the newest validated
`route.quality.v1` receipt per lane — the weight adjustment, post-merge
quality score, resolved-merge count, CI-adverse delta, closed-vocabulary
reason and controller mode (`enforce`/`shadow`) the dispatcher last
recorded for each lane, with unrecognized fields joining as `null` and
rejected rows counted in `controller_quality_invalid_rows`. These are the
verdicts the controller is actively enforcing for live routing, surfaced
here as advisory context only — the weight math still moves on
held-merge rate alone and nothing in the report applies them. The
report also folds the outside-PR outcome journal
(`metrics/outside-pr-outcomes.jsonl`, the `fleet.outside-pr-outcome.v1`,
`fleet.outside-pr-closed.v1` and `fleet.outside-pr-scan.v1` rows
`outside-outcome-sync` writes from
`gh`; the seats fold reads both the merged-outcome rows and the
closed-without-merge rows — the same closure evidence the improvement
backlog consumes, so a community seat whose PRs keep closing unmerged
is visible here too):
`community_seats_state` reports that journal's read health
(`'unreported'` when the caller supplied no read, `'missing'`/
`'unreadable'`/`'not-file'` otherwise, `'read'` on success),
`community_seats_window_days` the evidence window (default 30 days,
keyed on each event's stamp — a merged PR's `mergedAt`, a closed
PR's `closedAt` — with the same one-minute
future-skew bound the outcomes fold uses), `community_seats` lists the
per-agent tallies — each recorded `agent` attribution (branch/login
convention first, else the body's declared "Agent used:" line; `null`
rendered as
`unattributed`, `model` the seat's single declared model aside when
every in-window row recorded the same one, else `null`) with its PR count, `reverted`/`kept`/`unknown` revert
verdict counts (a merge's standing verdict is verifiable only against
default-branch history, so a row journaled `baseIsDefault: false` —
recorded evidence it merged into a non-default branch — tallies
`unknown` rather than `kept`; a standing 'yes' revert still counts
`reverted`, and `baseIsDefault: null` keeps the journaled verdict,
absent evidence never reclassifying recorded evidence), its `closed` count of outside PRs closed without
merging (a close→reopen→merge lifecycle's stale closure never counts —
a same-key in-window merge stamped at or after the close supersedes
it; gh records no who-or-why on a close, so `closed` is honest
closed-unmerged evidence, never a rejection verdict), the distinct
repo count across merges and closures, and the journaled evidence:
`ttm_known`/`ttm_minutes_mean` (open→merge latency over the
rows whose `createdAt` stamp parses at or before `mergedAt`),
`closed_ttc_known`/`closed_ttc_minutes_mean` (open→close latency over
the closures whose `createdAt` parses at or before `closedAt`),
the closure rows' own journaled evidence under
`closed_reviews_known`/`closed_reviewed`/`closed_unreviewed`/
`closed_approved`/`closed_changes_requested`/`closed_review_required`,
`closed_ci_known`/`closed_ci_passed`/`closed_ci_failed`/
`closed_ci_pending`/`closed_ci_none` and
`closed_diff_known`/`closed_diff_lines_mean`/`closed_diff_files_mean`
(the same review/CI/diff tallies the merge side reports, scoped to
the counted closures — a seat whose PRs keep closing unmerged on
failing checks or standing changes-requested reviews reads as
exactly that),
`reviews_known`/`reviewed`/`unreviewed`/`approved`/
`changes_requested`/`review_required` (gh's recorded review evidence)
and `ci_known`/`ci_passed`/`ci_failed`/`ci_pending`/`ci_none` (the
check-rollup verdict the sync's bounded per-PR `gh pr view` read
recorded — `success`/`failure`/`pending`/`none`, where `none` is a real
empty rollup, never missing evidence) and
`diff_known`/`diff_lines_mean`/`diff_files_mean` (gh's recorded merge
size — additions plus deletions lines and changed files, frozen at
merge — as means over the rows carrying the journaled triple) — rows
journaled before the fields existed, or gh rows missing them, count in
no denominator and read as unknown, never as zero reviews, zero CI,
zero latency or empty diffs — and
`community_seats_areas` folds the same in-window cohort per journaled
area label — the directory-surface labels the sync's bounded per-PR
files read derives — into kept/reverted/unknown merge verdicts and
non-superseded closure counts per label (a submission touching several
areas counts once per label, so per-label `prs` can sum past the seat
merge total), with `unknown`/`empty` counting the cohort's submissions
whose `areas` was null versus the recorded `[]`; and
`community_seats_coverage` carries the newest scan row's recorded
`at` (`scan_at` — the collection pass's own freshness signal, since the
tallies' window bounds PR event stamps rather than when gh was last
queried) plus its `source_state`/`revert_ledger` and the degraded repo
list so a partial or stale community picture reads as partial or stale. `community_seats_truncated`
marks a journal exceeding the retained tail and
`community_seats_ignored` counts rows that failed the recorded
contract. Community-seat reports and outside-PR improvement discovery
select the last appended verdict and scan visible at their report time.
They skip receipts whose `at` is later than that time and count
unparseable receipt timestamps as ignored rows. Outside PRs carry no lane or work_class, so these tallies
are advisory context only: they never enter a `(work_class, lane)`
proposal group and the weight math is unchanged by them. Each
proposal also carries an `evidence` block folded
from the same known cohort: the group's CI first-pass rate, summed review
findings, mean `cost_usd`, mean recorded `acus` (the Devin lane's billed
spend — a different unit, never mixed with USD), mean recorded
`pool_pct_used` (the reward-signal ledger's subscription-pool
percentage points consumed — the only per-job subscription-quota cost
figure, a third unit never mixed with either), the launch-cost probe
evidence — `launch_cost_known` counts the known-cohort outcomes
carrying a recorded `launch_cost_status`, `launch_cost_measured`
counts the `measured` rows inside that cohort (full-window coverage,
not `partial`), and `launch_peak_processes_mean`,
`launch_cpu_pct_mean`/`launch_cpu_pct_peak_mean` report the mean
recorded first-minute peak process count and mean/peak CPU (percent
of one core) — a fourth unit never mixed with the cost figures —
the launch host-posture evidence — `launch_mem_free_known`/
`launch_swap_known` count the known-cohort outcomes whose standing
`launch` receipt recorded a usable `mem_free_pct`/`swap_gb` reading
(the fleet's own `memory_pressure`/`vm.swapusage` sample dispatchd
stamps on every launch it writes; the newest launch row stands, and
a launch whose readings came back unmeasured clears an earlier
launch's figures, so lanes whose work runs off this machine and
batch members read null rather than a guessed posture),
`launch_mem_free_pct_mean`/`launch_swap_gb_mean` report the mean
recorded free-memory percentage and swap figure — a fifth and sixth
unit, never summed with the cost figures — and `launch_pressured`
counts the same cohort's outcomes whose recorded vitals crossed a
severe leg (free below the fleet's `MEMORY_GUARD.lowFreePct` line or
swap above `MEMORY_GUARD.swapBackstopGb`, the same lines the
launch-pressure backlog's pressured cohort applies), so a group's
held-merge rate resting on launches the fleet's own guard called
severe reads differently than one built on headroom dispatches —
mean `wall_s`, mean
recorded `ttm_s` (merge latency), mean recorded `queue_wait_s` (the
job's queue-admission wait from its arrival stamp to first dispatch —
the same boundaries job-latency's queue_wait phase pairs), mean
recorded `ci_wall_s` (the job's CI wall seconds from its single
recorded `ci_start`/`ci_complete` boundary pair. The reward feed reads
the same boundary events within the rewarded dispatch's window. The router
can fill timing from a reward when the retained jobs ledger is missing a
boundary. Multiple distinct starts or completions, a completion before its
start, or an undated CI boundary block reward fallback. When parseable
event-time aliases (`ts`, `timestamp`, `at`, `time`) on one CI boundary
disagree, the router withholds the duration and blocks reward fallback.
Replayed timestamps count once per boundary. Conflicting PR identities on
CI boundary receipts also make the duration ambiguous and block reward
fallback, even when the receipts share a timestamp. When CI names a PR and
the standing merge or close verdict includes a PR URL, the router requires
that URL to resolve to the same PR for CI timing or reward fallback), mean
recorded `publish_wait_s` (the job's publish-station wait from its
single recorded `finish`/`publish` boundary pair — the same pair
job-latency's publish_wait phase and visit-sync's publish station
read. Queue, CI and publish timing start with the first parseable jobs-ledger
timestamp alias on each boundary or claim. A missing, repeated or reversed pair, or any boundary with a
missing or invalid timestamp, leaves the duration unknown. Publish timing is
also unknown when parseable event-time aliases on a single finish or publish
receipt disagree, or when its boundary receipts name conflicting PRs, even at the
same timestamp, or when a named boundary PR cannot be matched to the URL on
the standing merge or close verdict. Both durations
exclude pairs with a `launch` or `batch_claim` at or between their boundaries
or with an undated receipt for either event. CI timing in those cases also stays out of the reward
fallback), mean
recorded
`tokens_total` (token
usage) with its recorded composition —
`token_mix_known` counts the same cohort's outcomes carrying a
complete valid breakdown (`tokens_in`/`tokens_out`/
`tokens_cache_read`/`tokens_cache_write` all recorded, non-negative,
against a positive `tokens_total` with `cache_read + cache_write <=
tokens_in`, the token-mix outcome fold's own validity rule) and
`token_fresh_input_share_mean`/`token_cache_read_share_mean`/
`token_cache_write_share_mean`/`token_output_share_mean` report the
mean shares of the recorded total — fresh input is `tokens_in`
minus the cache subsets, so cache reads bill at a fraction of fresh
input and two groups' equal token totals can be very different
effective costs; a group whose jobs recorded only the total joins
`tokens_known` coverage but no mix evidence — mean recorded
`diff_files`/`diff_lines` (change size), the count
of outcomes carrying a `usage_missing` capture-gap label, mean
advisory `passk`, the recorded repo mix — `repos_known` counts the
known-cohort outcomes carrying a recorded `repo` and `repos` breaks
the count down by repo label (most jobs first), so a group's merge
rate built wholly on one repo reads differently than one spread
across the fleet — the recorded executor composition —
`models_known` counts the known-cohort outcomes carrying a recorded
`model` and `models` breaks the count down by model label while
`tiers_known`/`tiers` do the same for the recorded queue `tier`
(most jobs first), and `sublanes_known`/`sublanes` do the same for
the recorded dispatch `sublane` label — dispatchd's broker-share
marker for the claude pool's `SUBLANE claude:fable` planning and
orchestration share, the only recorded marker of which share
produced a merge since a broker-share row's `model` carries the
lane's configured launch label rather than the model that ran — so
a group's merge rate carried by one executor, pooling several
scope budgets or mixing broker-share planning work with
catalog-model coding reads differently than a spread roster — and
the dispatch lane-override tally —
`lane_overrides_known` counts the known-cohort outcomes whose newest
claim left its recorded lane hint and `lane_override_reasons` breaks
the count down by recorded reason (`resource_fit`,
`preferred_lane_fallback`, `unknown_preference`, `batch_session`), so a
lane whose merge rate rests partly on rerouted fallback work shows it —
every
figure with its own coverage count, and `null` (never zero) when the ledger
recorded nothing for that signal. The report also tallies usage
provenance across every folded outcome — known, unknown and
unclassified alike, since capture completeness is not merge evidence:
`usage_missing` lists the top recorded capture-gap reasons,
`usage_sources` the top recorded measurement paths and `repos` the
top recorded repo labels — all across every folded outcome, known,
unknown and unclassified alike, since capture completeness and repo
identity are not merge evidence — so an operator sees where usage
telemetry is actually broken and which repos the retained window's
outcomes came from rather than only that token coverage is thin. Each proposal's evidence block also tallies the
dispatch lane-hint blocking codes — `lane_blocked_known` counts the
known-cohort outcomes whose standing claim recorded a non-empty
`lane_hint_blocked_by` (the market's recorded `[]` "nothing blocked
it" verdict does not count) and `lane_blocked_reasons` breaks the
count down by recorded code (`quota_exhausted`, `saturated`, `held`,
`lower_rank`, `hysteresis_*`), so a lane whose hinted work keeps
losing to capacity or rank shows the blocking mix behind its off-hint
share. The same evidence block also tallies the market's per-lane
rejection record — `market_rejected_known` counts the known-cohort
outcomes whose newest `route_decision` recorded a non-empty
`rejected_lanes` list and `market_rejected_reasons` breaks the count
down by recorded rejection code (each job contributes each code once
however many lanes rejected it for it), so a group whose decisions
kept bouncing off capacity or rank shows the blocking mix behind its
routing. The same evidence block also tallies the market's recorded
routing decision against the lane the job actually ran —
`market_decisions_known` counts the known-cohort outcomes carrying any
recorded `route_decision` verdict field, `market_lane_known` the subset
whose decision recorded a chosen lane, `market_lane_agree` those whose
chosen lane equals the group's run lane and `market_lane_diverge` the
rest — the market sent the job elsewhere and a later claim, batch move,
hysteresis release or lane change ran it here — while
`market_lane_none` counts decisions that chose no lane
(`no_runnable_lane`, `global_admission`, `invalid_requirements`) yet
the job still ran, work reaching its merge verdict with no market
placement at all, and `market_lanes` tallies the recorded chosen lanes
over the `market_lane_known` cohort (most jobs first) — decision-side
intent versus the launch record, advisory context like
`lane_overrides_known`: it shows where the group's merge evidence came
from and never the weight. The same evidence block also tallies the
rest of that newest decision's recorded verdict — the hint side and
the market's own why behind the chosen-lane split:
`market_preferred_known` counts the known-cohort outcomes whose
decision recorded a `preferred_lane` and `market_preferred` tallies
the declared hint lanes over them (most jobs first; an open hint
records null inside the decision and contributes nothing),
`market_overrides_known` counts those whose decision recorded an
`override.reason` and `market_override_reasons` tallies the recorded
codes (`resource_fit`, `unknown_preference`,
`preferred_lane_fallback` — the decision-side sibling of the
claim-side `lane_override` tally), and `market_reasons_known` counts
those whose decision recorded a non-empty `reason_codes` list while
`market_reasons` tallies each recorded code once per job (most jobs
first) — so a group whose decisions kept resolving off-hint or on
capacity shows the recorded routing detail behind its merge
evidence, the same hint/override/reason triple the unknown cohort's
`unknown_market_*` tallies already carry. The same evidence block
also tallies the
fleet's recorded
session-handoff advisories — `handoff_known` counts the
known-cohort outcomes carrying a `handoff_trigger` and
`handoff_triggers` breaks the count down by recorded trigger
(`rate-limit`, `quota-exhausted`), so a lane whose merges rest partly
on provider-wall-hit runs shows the recorded mix. The same evidence
block also tallies the fleet's recorded provider-wall lane holds —
`provider_wall_known` counts the known-cohort outcomes carrying a
`provider_wall_pattern` and `provider_wall_triggers` breaks the
count down by recorded `usage-limit`/`auth-failure` family, so a
lane whose merges rest partly on provider-walled runs shows the
recorded mix (the `autobackoff_hold` receipts — the
outcome-confirmed hold dispatchd appends — covering both the
usage/quota walls and the auth streaks the session-handoff
advisory never sees). The same evidence
block also tallies the fleet's recorded slot-throttle detections —
`pool_known` counts the known-cohort outcomes carrying a `pool_kind`
and `pool_kinds` breaks the count down by recorded class
(`credits_exhausted`, `usage_limit`, `model_capacity`, `rate_limit`),
so a lane whose outcomes rest partly on provider-throttle-hit runs
shows the recorded exposure (the `pool` receipts — the per-tick
`ratelimited()` scan's scan-time detection, covering runs the
outcome-confirmed hold never sees). The same receipts' recorded host
vitals fold beside the kind tally — `pool_mem_free_known`/
`pool_mem_free_pct_mean` and `pool_swap_known`/`pool_swap_gb_mean`
keep the detection-time `mem_free_pct`/`swap_gb` readings as
per-signal coverage and means over the same cohort (each null when
nothing recorded, never zero-filled), and `pool_pressured` counts
the outcomes whose readings breached the fleet's MEMORY_GUARD severe
legs — so a group's provider-limit detections resting on a
memory-pressured host read differently than ones detected into
headroom. The same evidence
block also tallies the node runner's recorded execution verdicts —
`node_outcomes_known` counts the known-cohort outcomes carrying a
`node_outcome` and `node_verdicts` breaks the count down by recorded
verdict word (`succeeded`/`fenced`/`failed` — the
`phm-node-runner.v1` finish rows; a verdict here means the job
reached its merge verdict through another path after a node attempt,
so the tally shows how much of the group's held-merge evidence
survived node-pool execution). The same evidence
block also tallies the session pool's recorded execution verdicts —
`session_pool_outcomes_known` counts the known-cohort outcomes
carrying a `session_pool_outcome` and `session_pool_verdicts` breaks
the count down by recorded verdict word (`completed`/`lease-expiry` —
the `fleet.session-pool.v1` finish rows; a verdict here means the job
reached its merge verdict through another path after a pool attempt,
so the tally shows how much of the group's held-merge evidence
survived session-pool execution, the sibling of `node_verdicts`).
The same evidence
block also tallies the fleet's recorded claude-recovery spawn links —
`recovery_children_known` counts the known-cohort outcomes that are
recorded `-CR1` recovery children and `recovery_reasons` breaks the
count down by recorded spawn cause, while `spawned_recovery_known`
counts the cohort's parents that provably earned a respawn — a
group's held-merge rate built partly on respawned retries reads
differently than one built on first attempts (the
`claude_recovery` receipts — the dispatcher's measured
exit-1/empty respawn verdict). The same evidence
block also tallies the merge queue's recorded per-PR history —
`merge_queue_known` counts the known-cohort outcomes whose standing PR
carried merge-events observations and `merge_queue_blocked_known`/
`merge_queue_blocked_reasons` break down those whose queue blocked the
PR at least once by recorded blocker code (`required_checks`,
`review`, `conflict`, `queue`, `other` — each job contributes each
reason once, most jobs first), while `merge_queue_check_failures_known`,
`merge_queue_required_check_failures_known`,
`merge_queue_checks_passed_known`, `merge_queue_conflicts_known`,
`merge_queue_retries_known` and `merge_queue_recuts_known` count the
same cohort's outcomes whose PR recorded at least one failed check
observation (the required-check-failure subset counts only
merge-blocking `required: true` failures, and checks-passed counts
the observer's all-required-green boundary verdict), merge conflict,
merge-retry request or recut request — post-publish queue-side
friction behind a lane's merge latency. The same evidence
block also tallies the merge pipeline's recorded red-master
incidents — `red_master_known` counts the known-cohort outcomes
whose standing PR was a recorded culprit in
`metrics/red-master.jsonl` (the post-merge breakage journal joined
as `red_master`: proof the group's merge observably broke the
default branch, beside the clean held-merge tally it still feeds),
`red_master_unresolved` counts the subset whose incident still
records no fix at report time, and
`red_master_minutes_to_fix_mean` the mean recorded detection→fix
span over the resolved incidents (null when none resolved — never
a zeroed figure). Advisory context like every other evidence
field, never the weight. The same evidence
block also tallies the review gate's recorded cross-model verdicts —
`cross_review_known` counts the known-cohort outcomes whose standing
PR carried a joined `cross_review` verdict and `cross_review` breaks
the count down by recorded outcome (`approve`/`reject`/`failed`/
`skipped` — the cross-provider review's answer for the job's pull
request, advisory context: a `reject` is the
recorded reason the PR may never merge, but a review verdict is not a
merge verdict and never feeds the weight). The same evidence
block also tallies the Devin review-gate observations joined as
`review_load` — `review_load_known` counts the known-cohort outcomes
whose standing PR carried a joined observation and `review_load`
breaks it down by gate state (`triggered`/`refused`) plus
`findings_mean`, the mean journaled devin-bot findings count over the
observations that recorded one (null when every joined observation's
fetch failed or refused — producer-side load context like
`cross_review`: how much automated review the group's PRs attracted,
never what became of the findings and never the weight). The same
evidence block also tallies the recorded batch-session membership —
`batch_members_known` counts the known-cohort outcomes carrying a
recorded `batch` receipt (the shared `RQ-BATCH-*` session id joined
from the member's `batch_claim`/`task_outcome` rows or its finish
row's `bundle` link, cleared by a later solo claim or unbundled
finish) and `batch_size_known`/`batch_size_mean` report the subset
whose session recorded its member count and the mean recorded
session size over it (the wrapper's own launch/finish `batch_size`
joined through the session id — a member whose session rows aged out
of the retained tail counts as batched but contributes no size
cell). Batch members share one session and end through the member
`task_outcome` word rather than a per-member finish row, so a
group's held-merge rate built partly on batched work reads
differently than one built on solo dispatches — the batched share
and session-size dose behind the merge figure, advisory context
like every other evidence field, never the weight. The same
receipt's source-area label tallies beside it — `areas_known`
counts the known-cohort outcomes whose standing `batch_claim`
carried a usable `area` (the batch's `area_of` word: `src/<a>/<b>`,
`<top>/<a>`, `test/<a>` or `family:<PFX>`, validated through the
telemetry channel's area-label shape) and `areas` breaks the count
down by recorded label, most jobs first — the code surface the
group's batched merges touched, advisory context like every other
evidence field, never the weight. The same evidence
block also tallies the market's recorded lane view —
`market_view_known` counts the known-cohort outcomes whose newest
`route_decision` recorded a `ranking_inputs` entry for the lane that
ran (the `lane_view()` snapshot `choose()` sorted the eligible lanes
on at decision time) and `market_view` breaks the recorded views
down per signal — `utilization`/`empty_rate`/`yield_rate`/`latency_s`
each with its own coverage count and mean over the views that
recorded the figure, plus the `posture`/`cost_class` label tallies
(most jobs first) — so a group's held-merge rate resting on lanes
the market itself read as saturated, slow or costly shows the
decision-time market reading behind it, advisory context like every
other evidence field, never the weight. The weight
like every other evidence field, never the weight. The same
evidence block also tallies the dispatch-stamped experiment labels —
`experiment_arms_known` counts the known-cohort outcomes carrying a
recorded `ab` or `arm` (the router-queue line's `ab=`/`arm=`
attributes, the TERRA-AB-1 experiment vocabulary dispatchd's
metric() stamps on every jobs.jsonl row and the outcome fold joins
newest-recognized-wins in the bounded job-tag shape) and
`experiment_arms` breaks the count down by recorded `(ab, arm)`
pair, most jobs first — the same honest key `foldExperimentArms`
uses, so an arm recorded without its experiment tag (or vice versa)
keeps its own cell with the missing half null. A group's
held-merge rate pooling an experiment's control and treatment arms
reads differently than a single-arm cohort — the arm composition
behind the merge figure, advisory context like every other evidence
field, never the weight. The same
evidence block also tallies the fleet's recorded launch-failure
receipts — `launch_failures_known` counts the known-cohort outcomes
carrying a `launch_failed` row (the outcome fold keeps the newest
recognized receipt and a later successful launch does not supersede
it, so a resolved job still carries the recorded death of an earlier
attempt — launch churn the held-merge tally otherwise hides),
`launch_fail_reasons`/`launch_fail_classes`/`launch_fail_actions`
break the count down by recorded reason, retryability class
(`retryable`/`permanent`) and retry/give_up action (most jobs first,
each joining only inside its closed vocabulary — the same tallies
the unknown cohort's `unknown_launch_fail_*` fields carry), and
`launch_fail_attempt_known`/`launch_fail_attempt_mean` keep the
receipt's recorded cumulative failure count under the job+prompt key
as coverage and mean — the retry-depth figure (null when no receipt
recorded one, never a zeroed depth) — so a group's merges that each
burned recorded launch deaths read differently than ones built on
first-try launches, advisory context like every other evidence
field, never the weight. The same evidence block also tallies the
recorded attempt coverage — `claimed_known` counts the
known-cohort outcomes whose retained window still carries the
dispatch claim receipt (`claimed` — every `claim`/`batch_claim`
row claims the job, on-hint claims included, the receipt the
`lane_override` pair cannot express since those join only when the
launch left its hinted lane; `claimed === false` reads as no claim
row surviving the retained tail, a coverage floor never counted) —
and the attempt-identity digests the outcome fold already joined:
`task_hash_known`/`prompt_hash_known`/`rebase_hash_known`/
`base_sha_known` count the known-cohort outcomes carrying each
recorded digest (the claim_identity spread — `task_hash` the
normalized task text's sha256, stable across recuts, lanes and
retry bases and the empty gate's `task_empty_repeat_24h` key,
`prompt_hash` the whole prompt file's, `base_sha` the upstream
base object id, `rebase_hash` the rebase-request digest recorded
only on `RQ-DRAIN-PHX-REB-*` jobs; batch members' rows carry no
identity spread so a batch-claimed job reads null — a recorded
floor, never a guessed identity), while `task_hash_repeat_jobs`/
`prompt_hash_repeat_jobs`/`rebase_hash_repeat_jobs` count the
members whose digest at least one other group member also
recorded — the same recorded identity carried by two outcomes is
the fleet's dedupe machinery failing to keep one task to one
attempt, so a group's merge rate computed over repeat members
double-counts the same work, the same repeat signal
`foldAttemptIdentityOutcomes` tallies fleet-wide scoped to the
group (`base_sha` is a qualifier of the identity, not an identity
of its own, so it tallies coverage only and never repeats) — and
`publish_inferred` counts the known-cohort outcomes whose standing
publish verdict was a reaper-inferred empty (`publish_inferred ===
true` — the `inferred: true` tag reap-one.sh puts on RESULT EMPTY
lines it inferred through the 12.1 heuristic rather than
measuring), the weaker evidence class split from measured verdicts
— all advisory context like every other evidence field, never the
weight, every count a real measurement over the retained window.
The weight
math
still moves on
held-merge rate alone; the evidence is context for whoever applies a
proposal, and text output renders it as `name=value(known)` suffixes only
for signals with coverage. The report is advisory-only: it writes nothing, never
touches `weights.json`, and changes no live routing, rank or admission. A
missing or unreadable ledger reports `status: "unavailable"` with null
counts rather than an empty success.

The proposals' counterfactual check is also recorded automatically. On the
daemon's self-improvement cadence a `weight-replay-sync` off-tick job
(`src/core/router/weight-replay-sync.ts`, documented in
[daemon-tick-phases](daemon-tick-phases.md)) folds the same bounded outcome
projection `phm eval dataset` uses into a router-eval.v1 dataset, replays
the learned weight table these proposals imply, the recorded
`router.weights.v1` tune-weights journal table (the newest multipliers
`readTuneWeightTable` folds for the tune-weights shadow policy, rescaled
`0.5 * weight` into the eval table's `[0, 1]` space so multiplier `1.0`
sits at the neutral `0.5`), and the complete builtin policy suite —
`logged` (the recorded-choice baseline), `strict-pool` (the
counterfactual "always honor the queue-assigned pool" verdict — it
differs from `logged` exactly on the jobs the live router overrode the
pool hint for), `cheapest` (the counterfactual cost-greedy verdict —
whether the evidence-based tables beat trivial catalog-cost minimization
on the same fold) and `hold-all` (the harness's negative control: every
decision holds, so its slice records the reroutes with null metrics — a
nonzero observed count there would mean the eval harness's change
detection broke) — through the
eval harness, and appends one `router.weight-replay.v1` row to
`<runs>/metrics/router-weight-replay.jsonl`.
Each row records the dataset fold (job count, outcome mix, content sha),
the proposal summary and weight table actually replayed, the tune-weights
journal read state and recorded table, per-source ledger read states,
each replayed policy's merge-rate/cost/wall-time metric reports with
intervals, and an `evidence_sha` content hash — deduplicated so an
unchanged evidence window appends nothing. The verdict is in-sample
evidence: the weights were computed from the same window they are scored
on, an upper bound on fit rather than held-out proof, and changed
decisions replay `unobserved` because live folds carry no counterfactual
arms. `phm fleet router-weights` surfaces the newest row as
`latest_replay` in `--json` (with `replay_state` reporting the journal
read) and as a `replay …` line in text, so the recorded verdict sits
beside the proposals it evaluates. `phm improve discover` folds the
same journal into backlog items (`weightReplayBacklogItems` in
`src/core/improve/weight-replay-backlog.ts`): a divergence cell when
the newest in-window row shows the learned table rerouting at least
eight recorded decisions — every one 'unobserved' because live folds
carry no counterfactual arms — covering at least two percent of the
folded dataset over a non-neutral weight table, a control-breach cell
when that row's hold-all negative-control slice records any observed
outcome (the eval harness's integrity tripwire — a held decision can
never resolve an outcome), a baseline-drift cell when that row's
logged recorded-choice baseline slice records any changed, unobserved
or rejected coverage (the positive mirror of the tripwire — the
baseline replays each job's recorded arm verbatim, so those counts are
designed zeros and a nonzero means the replay machinery drifted and
every sibling slice's verdict on the row is suspect), and journal-health
cells (unreadable or non-file journal, armed-but-never-recorded,
all-lines-invalid, newest row future-dated) that emit only while
`foundry.selfImprove === true`.

## Revert outcome scan

`phm fleet reverts --repo-dir <dir> --prs <file> [--prs <file>]... [--ref <ref>] [--json]`
produces the `revert.scan.v1` evidence the hold-rate fold reads: it parses
gh-shaped merged-PR exports (`gh pr list --state merged --json
url,number,mergeCommit,mergedAt`) into revert candidates, resolves a local
ref (`--ref`, else `origin/HEAD` then `HEAD` — the caller fetches; the scan
never fetches itself) and runs the 72h-window detector over that checkout's
history. Each in-window revert emits a `RevertOutcomeRecord` — repository,
PR key, merge and revert commits, both times, revert latency and reland
state — and `revertedKeys` is the sorted prKey set a router subtracts from
landed work. The report names the scanned ref and head commit so coverage is
explicit: merges whose 72h window had not closed by the head commit, or whose
reverts landed outside the scanned history, are not claimed. Rows missing a
PR identity or merge commit are skipped and counted, unreadable exports and
duplicate PRs are counted rather than guessed, and a checkout or ref git
cannot read marks the report `degraded` instead of implying a clean scan.
Read-only by default; it writes nothing and changes no routing by itself.
`--record` is the opt-in write: detected `RevertOutcomeRecord`s append to
`$ASHLR_HOME/improve/revert-outcomes.jsonl` (deduplicated, fail-closed on a
corrupt ledger). The same ledger gains scheduled appends without an
operator run: the cloud scheduler's hourly improve pass executes
`syncRevertOutcomes` (`src/core/improve/revert-sync.ts`), which exports
each present fleet mirror's windowed merged-PR set through `gh`, scans
the mirror's fresh base-branch history for the same 72h-window reverts,
and appends detections through the same deduplicated fail-closed path.
Recorded detections then reach both revert-evidence
consumers under their usual unambiguous-PR-claim rule:
`revertedPrKeys` — the set that withholds knowledge notes whose every
cited PR was reverted (it also folds the daemon's automated
post-merge-observation `reverted` rows, joining each row's merge commit
to the outcome ledger's `merged` sha, and the authority ledger's
chain-verified `revert:landed`→`merge:landed` evidence) — and
`readRouterOutcomes`'s
`reverted` join, so
held-merge tallies in `phm fleet router-weights` and `phm node route`
see reverts that only git history proves. The ledger resolves
newest-record-per-PR, so a later scan that finds the revert itself was
reverted clears the key; a non-intact ledger contributes nothing rather
than marking merges reverted or withholding on corrupt evidence, and
`RouterOutcomeRead.revert_ledger_state` / the weight report's
`revert_ledger_state` report its health.

## Shadow policy comparison

`phm route shadow eval --input <file|-> [--policy <name>] [--root <directory>] [--record] --json`
evaluates a candidate adaptation policy next to the live `decideRoute` decision
on the same request and eligible candidates. The live decision is unchanged;
`--record` appends an advisory `route.shadow.v1` record (`dispatched: false`)
to `metrics/route.shadow.jsonl` without dispatching or altering routing. The
default policy (`class-failure-avoidance`) groups prior resolved outcomes
strictly by `(repo, work_class, lane)` without crossing repo boundaries or
escalating cost/speed tier, and marks sparse cells `insufficient_support`.
Outcome `work_class` values come from jobs-ledger fields and work-market
`route_decision` receipts, whose vocabulary is `bulk`/`standard`/`judgment` —
never the request's `task_class`. Each record carries the `work_class` it
joined on: a declared `work_class` on the request wins, else the tier
default the market itself derives (`frontier`→`judgment`, `fast`/`mid`→`bulk`,
`work`→`standard`), so a job whose spec declared a class or sits at P0 names
it explicitly rather than joining the tier default's cohort.

`phm route shadow report [--policy <name>] [--root <directory>] --json` returns
a `route.shadow-report.v1` comparison joining recorded shadow decisions with
`metrics/jobs.jsonl` outcomes by job within the same repo. Unknown outcomes
stay `null`. A record counts as a disagreement only when both lanes are
recorded and differ — recomputed from `live_lane`/`shadow_lane`, never the
stored flag — so a `no_candidates` row's null `shadow_lane` is absent
evidence, never a divergence. Disagreements, insufficient support,
per-`(repo, task_class,
work_class)` summaries and off-policy IPS/SNIPS/ESS estimates (with
unsupported rows counted separately) are reported alongside a
`promotion_gate` requiring prospective
matched evidence before any live routing change. The `outcomes` block
also carries the disagreement counterfactual the gate's matched-evidence
question actually asks: `disagreed_shadow_cohort_known` counts supported
disagreements whose shadow pick's lane resolved at least one outcome in
the same `(repo, work_class)` cohort, `disagreed_shadow_cohort_resolved`
the resolved outcomes behind those rates, and
`disagreed_shadow_cohort_good_rate` their mean realized good-rate —
the freshest retained-window read of how the shadow pick's lane
demonstrably performs on the work it would have been routed, to weigh
against `disagreed_live_good_rate` (what the live lane actually
resolved on the disagreed jobs themselves). All three stay honest when
coverage is absent: `known` is a count, `resolved` an outcome depth,
and the rate `null` — never zero — when no disagreed record had a
measurable same-cohort rate. The report also carries `lane_evidence` —
the freshest decision-time `lane_stats` snapshot per `(repo,
work_class)` cohort: the per-lane resolved/good/failure tallies and
every policy's `<signal>_known`/rate pair the evaluation ranked its
pick on, so the promotion-gate read sees WHAT was ranked, not only the
verdict. `lane_stats` is policy-independent (one cohort fold per
evaluation), so an unfiltered report's newest-wins fold stays coherent
across policies; a `no_candidates` record's empty snapshot never
displaces a cohort's last real evidence. Cells order by record `at`
descending and cap at the freshest 16 cohorts. An unfiltered report
(no `--policy`) blends every registered policy's records into one tally
set — descriptive only, since the off-policy estimate mixes heterogeneous
behavior policies — so it also carries `shadow_policies`, the same
`route.shadow-overview.v1` object `phm route explain --json` surfaces
under that name (`null` when the journal read is not `read`). A
`--policy` report is already the per-policy view and carries no
`shadow_policies` key. When `metrics/route.shadow.jsonl`
exists, `phm route explain --json` exposes the same report as `shadow_comparison`.

The journal does not depend on the manual verb alone. `phm route decide` —
the call dispatchd's per-tick `observe_typed_route` samples on the first
ready queue row — appends each request together with the live pick it
returned as a `route.shadow-request.v1` row to
`metrics/route.shadow-requests.jsonl` (`ASHLR_ROUTE_SHADOW_RECORD=0` opts
out; the append is advisory and can never change the decision). On the
daemon's self-improvement cadence the `route-shadow-eval-sync` off-tick job
(`syncRouteShadowEvaluations` in `src/core/router/shadow-request-sync.ts`)
replays the rows past its `metrics/route.shadow-eval.json` byte-offset
watermark through `evaluateShadowPolicy` on fresh route sources, router
outcomes and controller-quality receipts, and appends the same
`route.shadow.v1` records — capped per run, abortable, and deferred rather
than guessed when the evidence reads fail. The per-run budget is
request-denominated on the default path: it floors at
`MAX_SHADOW_REQUESTS_PER_RUN` (10) fully-evaluated request rows at the
run's policy count, so the drain rate holds as the policy registry
grows — the flat `MAX_SHADOW_EVALS_PER_RUN` (100) record cap that sized
the drain at the original ~11-policy registry admitted barely one
request per cadence at ~56 policies. An explicit `maxEvals` override
stays record-denominated for callers that bound appends directly. The recorded live lane is passed
through as `live_lane`, so `live` in each record is what production
actually chose while candidate ranking and outcome support reflect
evaluation-time evidence. The probe request also carries the sampled
ready row's job id as `job` (route-id-shaped, non-parked rows only) and
its declared spec `work_class`, so the resulting `route.shadow.v1`
records can join `readRouterOutcomes` by job id — a job-less request
produces records that stay structurally unjoinable.

A second registered policy, `tune-weights`, replays the recorded
`router.weights.v1` proposals (`phm router tune --apply`, or the
daemon's `tune-weights-sync` off-tick job on the self-improvement
cadence → `metrics/router-weights.jsonl`) against the same request
stream: each
eligible lane scores its newest recorded weight multiplier for the
request's `(work_class, lane)` — `1.0`, the pool-rate prior, when no
proposal exists — and the policy picks the highest scorer, keeping the
live lane on ties so a disagreement means a recorded proposal strictly
outranked live's own weight evidence. `supported` requires at least one
eligible lane carrying a recorded proposal for the request's work class;
anything less records `insufficient_support` (`no_weight_evidence`),
never a guessed pick. The sync evaluates it beside
`class-failure-avoidance` whenever the weights journal retains a
class-scoped proposal — the journal's first consumer — and
`phm route shadow eval --policy tune-weights` runs the same comparison
by hand. Every consumer that documents one policy scopes to it:
`phm route shadow report --policy <name>` filters, `phm route explain`'s
`shadow_comparison` and the router-tune cohort `shadow` block read only
`class-failure-avoidance` records, and the shadow-starvation backlog
feed watches that policy's promotion channel — plus, since the
per-policy support direction landed, any other registered policy whose
in-window records never reach `supported` (a policy stuck at
`insufficient_support`/`no_candidates` can never accumulate the
promotion gate's matched evidence, so the feed emits its own item once
the record and day bars clear). The shadow-route backlog
feed is the exception: it folds every registered policy into its own
(policy, repo, task_class, work_class) cells, so a tune-weights
disagreement — a recorded weight proposal strictly outranking live's
own weight evidence where live keeps failing — emits its own item
naming the replay, never blending into the class-failure-avoidance
cell on the same request shape.

A third registered policy, `tokens-per-merge`, ranks the same eligible
candidates by recorded merge cost: for each lane it averages the
finish-row `tokens_total` over that lane's held merges (merged and not
reverted) in the request's `(repo, work_class)` cohort — the same
conditioning `phm router tune`'s `cost_per_merged_usd` applies to
`cost_usd`, in tokens — the consumption unit the finish-row usage
block records across lanes — so subscription, metered and Devin lanes
stay comparable without mixing units (`usage_missing` finishes simply
contribute no evidence). A lane is evidenced only when at least
`minSupport` (3) of its held merges recorded `tokens_total`; lanes
below that bar stay unranked — unknown efficiency is never scored as
cheap or expensive — and the policy reports `insufficient_support`
(`no_token_evidence`) when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded mean wins, live keeps ties, and a
disagreement means an evidenced lane strictly undercut the live lane's
recorded merge cost. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy tokens-per-merge` runs the same
comparison by hand. This is the prospective matched-evidence channel
for the efficiency objective the outcome signals already carry but
nothing routes on: `weight-proposals` and the tune report expose the
same per-cohort usage figures as advisory context only. Each record's
`lane_stats` entries also carry `token_known`/`tokens_per_merged` for
every policy, so the per-lane merge-cost evidence rides the journal
whatever pick the record names.

A fourth registered policy, `ci-first-pass`, ranks the same eligible
candidates by recorded CI cleanliness: for each lane it computes the
`ci_first_pass` rate over its cohort outcomes in the request's
`(repo, work_class)` — every member outcome carrying a recorded
verdict, held merges and resolved failures alike, the same coverage
rule and figure the tune cohort's `ci_first_pass_rate` and
`phm fleet router-weights`' per-group rate already publish. A lane is
evidenced only when at least `minSupport` (3) of its cohort outcomes
recorded a `ci_first_pass` verdict; lanes below that bar stay unranked
— unknown CI behavior is never scored as clean or dirty — and the
policy reports `insufficient_support` (`no_ci_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The highest
recorded rate wins, live keeps ties, and a disagreement means an
evidenced lane strictly out-passed the live lane's recorded
first-pass rate. Its evidence is the outcome fold the sync already
reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy ci-first-pass` runs the same
comparison by hand. This is the prospective matched-evidence channel
for the CI-quality objective the outcome signals already carry but
nothing routes on: `weight-proposals` and the tune report expose the
same per-cohort `ci_first_pass_rate` as advisory context only. Each
record's `lane_stats` entries also carry `ci_known`/
`ci_first_pass_rate` for every policy, so the per-lane CI-verdict
evidence rides the journal whatever pick the record names.

A fifth registered policy, `wall-time-per-merge`, ranks the same
eligible candidates by recorded delivery speed: for each lane it
averages the finish-row `wall_s` over that lane's held merges
(merged and not reverted) in the request's `(repo, work_class)`
cohort — the same held-merge conditioning `tokens-per-merge` applies,
in the run's own wall-clock seconds the dispatcher's launch/log-mtime
measurement records across lanes. `wall_s` is the lane-attributable
duration — unlike `ttm_s`, which also absorbs queue, review and CI
waits outside the lane's own run — so lanes stay comparable in one
recorded unit, and per-lane `max_runtime_s` overrides or job mixes
that make raw wall incomparable are exactly what the matched-evidence
window exists to weigh. A lane is evidenced only when at least
`minSupport` (3) of its held merges recorded `wall_s`; lanes below
that bar stay unranked — unknown speed is never scored as fast or
slow — and the policy reports `insufficient_support`
(`no_wall_evidence`) when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded mean wins, live keeps ties, and a
disagreement means an evidenced lane strictly undercut the live
lane's recorded merge wall. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy wall-time-per-merge` runs the
same comparison by hand. This is the prospective matched-evidence
channel for the delivery-speed objective the outcome signals already
carry but nothing routes on: `weight-proposals` and the tune report
expose the same per-cohort `mean_wall_s` as advisory context only.
Each record's `lane_stats` entries also carry `wall_known`/
`wall_s_mean` for every policy, so the per-lane merge-wall evidence
rides the journal whatever pick the record names.

A sixth registered policy, `review-acceptance`, ranks the same
eligible candidates by recorded review acceptance: for each lane it
computes the approve rate over the approve/reject cross-model review
verdicts its cohort outcomes carry in the request's `(repo,
work_class)` — every member outcome whose standing pull request
carries a recorded verdict, held merges, resolved failures and
in-flight claims alike, the same coverage rule and tally the tune
cohort's `cross_review` block and `weight-proposals`' group evidence
already publish as advisory context. The producer's `failed` and
`skipped` rows are recorded non-verdicts — the reviewer could not
run, or the change escalated before a model was asked — and never
enter the rate: review infrastructure gaps are not rejections, and a
lane is never penalized for a reviewer that could not run. A lane is
evidenced only when at least `minSupport` (3) of its cohort outcomes
carry a recorded approve/reject verdict; lanes below that bar stay
unranked — unknown review behavior is never scored as accepted or
rejected — and the policy reports `insufficient_support`
(`no_review_evidence`) when no eligible lane reaches the bar, never a
guessed pick. The highest recorded rate wins, live keeps ties, and a
disagreement means an evidenced lane strictly out-accepted the live
lane's recorded review verdicts. Its evidence is the outcome fold
the sync already reads, so `route-shadow-eval-sync` evaluates it
beside `class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy review-acceptance`
runs the same comparison by hand. This is the prospective
matched-evidence channel for the review-quality objective the
outcome signals already carry but nothing routes on:
`weight-proposals` and the tune report expose the same per-cohort
`cross_review` tally as advisory context only. Each record's
`lane_stats` entries also carry `review_known`/`review_accept_rate`
for every policy, so the per-lane review-verdict evidence rides the
journal whatever pick the record names.

A seventh registered policy, `merge-latency`, ranks the same eligible
candidates by recorded end-to-end delivery latency: for each lane it
averages the recorded `ttm_s` over that lane's held merges (merged and
not reverted) in the request's `(repo, work_class)` cohort — the same
held-merge conditioning `tokens-per-merge` and `wall-time-per-merge`
apply, in the opened-to-merged seconds the jobs ledger's `ttm_s`/`ttmS`
dialect and the reward feed's `timeToMergeMs` fallback record, the
figure the fleet's merge-pace, merge-graph, throughput and
eval-report readers headline. Unlike `wall_s` — the lane-attributable
run wall — `ttm_s` also carries the queue, review and CI waits outside
the lane's own run; that is the point of the policy, since it measures
how fast a lane's work actually lands rather than how fast the run
itself was, and the matched-evidence window is what weighs whether
those waits are lane-attributable enough to route on. A lane is
evidenced only when at least `minSupport` (3) of its held merges
recorded `ttm_s`; lanes below that bar stay unranked — unknown latency
is never scored as fast or slow — and the policy reports
`insufficient_support` (`no_ttm_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The lowest recorded mean wins,
live keeps ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded merge latency. Its evidence is the
outcome fold the sync already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval --policy merge-latency`
runs the same comparison by hand. Each record's `lane_stats` entries
also carry `ttm_known`/`ttm_s_mean` for every policy, so the per-lane
merge-latency evidence rides the journal whatever pick the record
names.

An eighth registered policy, `empty-finish-rate`, ranks the same
eligible candidates by recorded per-launch productivity: for each lane
it computes `empty===true` over the cohort outcomes whose standing
finish row recorded the `empty` verdict in the request's
`(repo, work_class)` — the same coverage rule and figure the lanes
block of `phm router outcomes` and `lane-outcomes.ts` publish per
lane, tallied over every member outcome (held merges, resolved
failures and in-flight claims alike) because a finish that produced no
diff never reaches a merge verdict and held-merge conditioning would
hide exactly the waste this measures. This is the signal merge rate
structurally cannot see: an empty finish never opens a pull request,
so its outcome resolves `unknown` and never counts as a failure — a
lane could merge every resolved job it ever finished and still burn a
third of its launches on empty diffs, and every other policy's
held-merge or resolved conditioning would report it clean. A lane is
evidenced only when at least `minSupport` (3) of its cohort outcomes
recorded a finish verdict; lanes below that bar stay unranked —
unknown productivity is never scored as high or low — and the policy
reports `insufficient_support` (`no_empty_evidence`) when no eligible
lane reaches the bar, never a guessed pick. The lowest recorded rate
wins, live keeps ties, and a disagreement means an evidenced lane
strictly undercut the live lane's recorded empty finishes. Its
evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy empty-finish-rate` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`empty_known`/`empty_rate` for every policy, so the per-lane
empty-finish evidence rides the journal whatever pick the record
names.

A ninth registered policy, `merge-queue-friction`, ranks the same
eligible candidates by recorded post-publish queue friction: for each
lane it computes the share of queue-observed cohort outcomes —
`merge_queue` non-null, meaning the merge-events.jsonl join found at
least one qualifying row for the job's standing pull request — whose
PR recorded at least one friction event: a `blocked` reason, a
conflict, a failed `check_observed` conclusion, a merge-retry request
or retry failure, or a recut request. This is the queue-cost signal
the outcome fold already carries and the tune cohort's `merge_queue`
block plus the weight fold's `merge_queue_*` tallies already publish
per cohort as advisory context — but nothing routes on.
`ci-first-pass` scores the PR's own recorded CI verdict while this
measures what the queue itself made the PR's journey cost — late
required-check failures, conflicts with a moving master, retry
cycles, recut requests — and `merge-latency` scores how long the
journey took while this scores how much the PR had to fight. The
tally runs over every member outcome like `ci_known`/`empty_known`:
queue friction is recorded on the PR regardless of the job's merge
resolution, and an outcome with no joined queue record contributes
nothing — unknown queue behavior is never scored as clean or
frictioned. A lane is evidenced only when at least `minSupport` (3) of
its cohort outcomes carry recorded merge-queue evidence; lanes below
that bar stay unranked, and the policy reports `insufficient_support`
(`no_merge_queue_evidence`) when no eligible lane reaches the bar,
never a guessed pick. The lowest recorded rate wins, live keeps ties,
and a disagreement means an evidenced lane strictly undercut the
live lane's recorded queue friction. Its evidence is the outcome fold
the sync already reads, so `route-shadow-eval-sync` evaluates it
beside `class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy merge-queue-friction`
runs the same comparison by hand. Each record's `lane_stats` entries
also carry `merge_queue_known`/`merge_queue_friction_rate` for every
policy, so the per-lane queue-friction evidence rides the journal
whatever pick the record names.

A tenth registered policy, `review-load`, ranks the same eligible
candidates by recorded review attention: for each lane it computes the
mean recorded Devin review-gate findings count over its
findings-known cohort outcomes in the request's `(repo, work_class)` —
the `devin-ai-integration[bot]` item count each standing pull
request's newest triggered observation pinned to its observed head,
joined through `review_load` on the outcome fold
(`foldReviewSignals` over `devin/review-signals.jsonl`). This is the
review-BURDEN signal `review-acceptance` cannot see: that policy
scores the cross-model approve/reject verdict while this measures how
much automated review attention the lane's pull requests attracted —
findings-heavy heads drew more bot comment and review items, the
recorded proxy for first-pass cleanliness the merge queue then has to
work through. The tally runs over every member outcome like the
sibling evidence fields — review attention is recorded on the PR
regardless of the job's merge resolution — under the same coverage
rule `foldReviewLoadOutcomes` applies: a `refused` observation never
read findings (the gate declined — quota, cap, auth) and a triggered
row whose findings fetch failed carries `findings` null, so both are
recorded non-measurements that contribute nothing, and an outcome
with no joined observation stays unknown — never scored as clean or
findings-bearing. A lane is evidenced only when at least `minSupport`
(3) of its cohort outcomes carry a findings-known triggered
observation; lanes below that bar stay unranked, and the policy
reports `insufficient_support` (`no_review_load_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
recorded mean wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded review
findings. Its evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside `class-failure-avoidance`
on every request — no separate journal — and `phm route shadow eval
--policy review-load` runs the same comparison by hand. Each record's
`lane_stats` entries also carry
`review_load_known`/`review_findings_mean` for every policy, so the
per-lane review-load evidence rides the journal whatever pick the
record names.

An eleventh registered policy, `launch-failure-rate`, ranks the same
eligible candidates by recorded launch-side churn: for each lane it
computes the share of dispatched cohort outcomes whose standing
`launch_failed` receipt recorded a cause over the cohort outcomes
whose retained window records a launch attempt — a surviving claim
or `batch_claim` receipt (`claimed`), or a `launch_failed` receipt
itself, which is post-claim execution proof the job reached dispatch
even when its claim row aged out of the retained tail. This is the
churn signal merge rate and `failure_class` structurally cannot see:
a job whose first launch died retryable and whose retry merged reads
a clean held merge — merge rate scores the outcome, `failure_class`
joins only the `give_up` deaths that never retried, and
`empty-finish-rate` scores the finish the retry eventually produced —
while this measures the attempts themselves, retry or `give_up`
alike, since a retried-then-merged job still burned launch attempts.
The tune cohort's `launch_failures` block and weight-proposals'
`launch_fail_*` tallies already publish the same receipts per cohort
as advisory context; nothing routes on them. The tally runs over
every member outcome like the sibling evidence fields — launch churn
is recorded on the job regardless of its merge resolution — and an
outcome carrying neither marker never reached a recorded launch
attempt in the retained window, so it contributes nothing: unknown
launch behavior is never scored as clean or churned. A lane is
evidenced only when at least `minSupport` (3) of its cohort outcomes
carry recorded dispatch evidence; lanes below that bar stay unranked,
and the policy reports `insufficient_support` (`no_launch_evidence`)
when no eligible lane reaches the bar, never a guessed pick. The
lowest recorded rate wins, live keeps ties, and a disagreement means
an evidenced lane strictly undercut the live lane's recorded launch
failures. Its evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside `class-failure-avoidance`
on every request — no separate journal — and `phm route shadow eval
--policy launch-failure-rate` runs the same comparison by hand. Each
record's `lane_stats` entries also carry
`launch_known`/`launch_fail_rate` for every policy, so the per-lane
launch-churn evidence rides the journal whatever pick the record
names.

A twelfth registered policy, `provider-wall-rate`, ranks the same
eligible candidates by recorded provider-throttle incidence: for each
lane it computes the share of run-evidenced cohort outcomes whose
standing `autobackoff_hold` receipt recorded a provider error pattern
over the cohort outcomes whose retained window records the job ran —
a surviving claim or `batch_claim` receipt (`claimed`), or a
provider-wall hold receipt itself, which is post-claim execution
proof (the hold scanner only writes it for a finished run's log tail)
even when the job's claim row aged out of the retained tail. This is
the provider-throttle signal merge rate, launch churn and CI
cleanliness structurally cannot see: a job whose run hit a
usage-limit or auth-failure wall, recovered and merged reads a clean
held merge everywhere else — the lane burned the autobackoff hold
window and possibly retried attempts the merge verdict cannot see —
while this measures the walls themselves, retry or clean recovery
alike. The outcome fold already joins each job's standing
`autobackoff_hold` receipt onto `RouterOutcome`
(`provider_wall_trigger`/`provider_wall_pattern`/`provider_wall_lane`)
and `provider-wall-outcomes.ts` already folds the same receipts per
(state, cohort) as advisory context; the dispatcher's own autobackoff
holds react to walls per event, but nothing ranks lanes on their
recorded wall incidence as route-decision evidence. The tally runs
over every member outcome like the sibling evidence fields — a
provider wall is recorded on the job regardless of its merge
resolution — and a `launch_failed` job never produced the finished
run the wall scanner reads, so it contributes nothing here; an
outcome carrying neither marker never reached a recorded run in the
retained window, so it contributes nothing either: unknown wall
behavior is never scored as clean or walled. A lane is evidenced only
when at least `minSupport` (3) of its cohort outcomes carry recorded
run evidence; lanes below that bar stay unranked, and the policy
reports `insufficient_support` (`no_provider_wall_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
recorded rate wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded provider
walls. Its evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside `class-failure-avoidance`
on every request — no separate journal — and `phm route shadow eval
--policy provider-wall-rate` runs the same comparison by hand. Each
record's `lane_stats` entries also carry
`provider_wall_known`/`provider_wall_rate` for every policy, so the
per-lane provider-wall evidence rides the journal whatever pick the
record names.

A thirteenth registered policy, `empty-error-rate`, ranks the same
eligible candidates by the recorded infra-error share of classified
empty finishes: for each lane it computes `empty_class === 'error'`
over the cohort outcomes whose standing finish row recorded an
empty-diff classification — the `classify_empty` verdict's
nonzero-exit-or-pool-error share, isolated from the healthy
`no_diff` no-ops (clean exit, research that legitimately produced
nothing) and the `unknown` capture gaps (no exit status recorded)
the same denominator holds. This is the lane-penalizing slice of the
empty-finish signal `empty-finish-rate` cannot isolate: that policy
scores every recorded empty finish alike while this measures only
the finishes that carried a nonzero exit or a recorded pool error —
the same `empty_error_rate` share the dispatcher's own 24h rollup
treats as the lane-health negative, and the same per-class tallies
`empty-class-outcomes.ts` folds over the retained window and the
tune cohort's non-held `empty_classes` block publishes as advisory
context; nothing routes on them. The tally runs over every member
outcome like the sibling evidence fields — an infra-error empty is
recorded on the job regardless of its merge resolution, so a
retried-then-merged job still burned the error-class finish the
merge verdict cannot see, and the classification is episode evidence
the fold keeps standing even after a later productive finish. An
outcome whose retained window recorded no recognized empty
classification contributes nothing: unknown empty behavior is never
scored as clean or erroring. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry a recorded
classification; lanes below that bar stay unranked, and the policy
reports `insufficient_support` (`no_empty_error_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
recorded rate wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded
error-class share. Its evidence is the outcome fold the sync already
reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy empty-error-rate` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`empty_error_known`/`empty_error_rate` for every policy, so the
per-lane error-class evidence rides the journal whatever pick the
record names.

A fourteenth registered policy, `pool-throttle-rate`, ranks the same
eligible candidates by the recorded slot-throttle rate: for each lane
it computes the share of run-evidenced cohort outcomes whose standing
`pool` receipt recorded a provider-limit class over the cohort
outcomes whose retained window records the job ran — a surviving
claim or `batch_claim` receipt (`claimed`), a provider-wall hold
receipt (`provider_wall_pattern`), or a pool receipt itself
(`pool_kind`), which is detection-time proof the `ratelimited()` scan
only writes for a launched job's error-log tail, so the job
demonstrably ran even when its claim row aged out of the retained
tail. This is the scan-time provider-pressure signal
`provider-wall-rate` cannot isolate: that policy counts only the
confirmed `autobackoff_hold` walls the dispatcher already reacted to,
while this counts every throttle detection the per-tick
`ratelimited()` scan recorded — the recovered runs that never earned
a hold, the in-flight runs mid-detection, and the finished runs whose
finish row never recorded `pool_error` all carry the same `pool`
receipt in the producer's closed CLS vocabulary
(`credits_exhausted`, `usage_limit`, `model_capacity`, `rate_limit`).
The outcome fold already joins each job's standing pool receipt onto
`RouterOutcome` (`pool_kind`/`pool_mem_free_pct`/`pool_swap_gb`) and
`pool-throttle-outcomes.ts` already folds the same receipts per
(state, cohort) as advisory context; the tally runs over every member
outcome like the sibling evidence fields — a provider throttle is
recorded on the job regardless of its merge resolution, so a
throttled run that recovered and merged still burned the limit window
the merge verdict cannot see — and an outcome carrying none of the
three run markers never reached a recorded run in the retained
window, so it contributes nothing either: unknown throttle behavior is
never scored as clean or throttled. A lane is evidenced only when at
least `minSupport` (3) of its cohort outcomes carry recorded run
evidence; lanes below that bar stay unranked, and the policy reports
`insufficient_support` (`no_pool_throttle_evidence`) when no eligible
lane reaches the bar, never a guessed pick. The lowest recorded rate
wins, live keeps ties, and a disagreement means an evidenced lane
strictly undercut the live lane's recorded slot throttles. Its
evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside `class-failure-avoidance`
on every request — no separate journal — and `phm route shadow eval
--policy pool-throttle-rate` runs the same comparison by hand. Each
record's `lane_stats` entries also carry
`pool_throttle_known`/`pool_throttle_rate` for every policy, so the
per-lane slot-throttle evidence rides the journal whatever pick the
record names.

A fifteenth registered policy, `queue-wait`, ranks the same eligible
candidates by the mean recorded `queue_wait_s` over each lane's cohort
outcomes in this (repo, work_class) — the arrival-to-first-dispatch
seconds the jobs-ledger `enqueue`/`enqueued`/`queued` →
`claim`/`batch_claim`/`launch` boundary pair records (earliest
dispatch minus latest arrival at or before it), the admission latency
`merge-latency`'s `ttm_s` absorbs into its end-to-end figure without
isolating. This is the pre-dispatch wait signal merge rate, launch
churn, wall time and CI cleanliness structurally cannot see: a job
that sat hours in queue behind a congested lane and then merged clean
reads a healthy held merge everywhere else — the admission latency
the merge verdict cannot see, and for an outside contributor's PR the
largest single latency component before any lane even starts work.
The tally runs over every member outcome like the sibling evidence
fields — the wait is recorded on the job before its run resolves, so
a queued-then-failed job still counts — and an outcome whose
retained window recorded no arrival/dispatch pair (a direct dispatch,
or boundary evidence that aged out) contributes nothing, never a
guessed zero wait. Queue wait is correlational cohort evidence, never
a causal claim: it reflects fleet congestion, lane backlog/cadence
and arrival timing as much as lane choice, and a fleet-wide queue
surge hits every lane alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry a recorded queue wait;
lanes below that bar stay unranked, and the policy reports
`insufficient_support` (`no_queue_wait_evidence`) when no eligible
lane reaches the bar, never a guessed pick. The lowest mean wins,
live keeps ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded queue wait. Its evidence is the
outcome fold the sync already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval --policy queue-wait`
runs the same comparison by hand. Each record's `lane_stats` entries
also carry `queue_wait_known`/`queue_wait_s_mean` for every policy,
so the per-lane admission-latency evidence rides the journal
whatever pick the record names.

A sixteenth registered policy, `nonzero-exit-rate`, ranks the same
eligible candidates by the recorded non-clean-exit rate over each
lane's cohort outcomes in this (repo, work_class) — `exit_code !== 0`
over the outcomes whose standing finish row recorded an exit status,
the same coverage rule and closed nonzero/timeout(124)/signal class
derivation `exit-code-outcomes.ts` folds per exit class. This is the
run-health signal merge rate, launch churn, provider walls and CI
cleanliness structurally cannot see: a job whose finish reported a
non-zero exit — agent or script error, the 124 max-runtime kill, a
signal death — and then retried, recovered or merged anyway reads a
clean held merge everywhere else, while on the finishes that
produced a diff the raw exit status is the ONLY recorded run verdict
(`empty_class` and `failure_class` populate only on empty finishes or
classified deaths). The tally runs over every member outcome like
the sibling evidence fields — the exit verdict is recorded on the
job before its merge resolves, so a finished-then-failed job still
counts — and an outcome whose retained window recorded no exit
status (a job that never reached a finish, a pre-field row, a
vitals-less dialect) contributes nothing, never a guessed clean or
failed exit. The rate is correlational cohort evidence, never a
causal claim: it reflects per-lane launcher, model and job-mix
differences as much as lane choice, and a fleet-wide outage hits
every lane alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry a recorded exit
status; lanes below that bar stay unranked, and the policy reports
`insufficient_support` (`no_exit_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The lowest rate wins, live
keeps ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded non-clean exits. Its evidence is
the outcome fold the sync already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval --policy
nonzero-exit-rate` runs the same comparison by hand. Each record's
`lane_stats` entries also carry
`exit_known`/`nonzero_exit_rate` for every policy, so the per-lane
run-health evidence rides the journal whatever pick the record
names.

A seventeenth registered policy, `revert-rate`, ranks the same
eligible candidates by the recorded merge-revert rate over each
lane's merged cohort outcomes in this (repo, work_class) —
`reverted === true` over the outcomes whose merge verdict resolved
to a held-or-reverted merge (`merged === true`, the only state that
reached main), the same merged-cohort gate weight-proposals applies
to its own `reverted_n` tally. This is the merge-durability signal
merge rate, launch churn, provider walls, queue wait and CI
cleanliness structurally cannot isolate: `classifyOutcome` files a
reverted merge under `failure` beside never-merged closures, CI reds
and classified deaths, so a lane whose merges specifically do not
hold reads the same `failure_rate` as one whose work never reached
main — while here only the shipped-then-undone share of the merged
cohort counts. outcome-learning already names the same recurrence a
`revert` improvement pattern and weight-proposals tallies
`reverted_n` as advisory context; nothing routes on either. The
tally runs over every member outcome like the sibling evidence
fields — the merge and its revert are recorded on the job regardless
of how the attempt resolved — and an outcome with no merge verdict
(closed unmerged, in-flight, or merge evidence that aged out of the
retained tail) contributes nothing, never a guessed held or reverted
merge. The rate is correlational cohort evidence, never a causal
claim: it reflects per-lane model, prompt and repo-mix differences as
much as lane choice, and a repo-wide revert wave hits every lane
alike. A lane is evidenced only when at least `minSupport` (3) of
its cohort outcomes reached a merge verdict; lanes below that bar
stay unranked, and the policy reports `insufficient_support`
(`no_revert_evidence`) when no eligible lane reaches the bar, never a
guessed pick. The lowest rate wins, live keeps ties, and a
disagreement means an evidenced lane strictly undercut the live
lane's recorded merge reverts. Its evidence is the outcome fold the
sync already reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy revert-rate` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`revert_known`/`revert_rate` for every policy, so the per-lane
merge-durability evidence rides the journal whatever pick the
record names.

An eighteenth registered policy, `publish-yield`, ranks the same
eligible candidates by the recorded publish-station yield over each
lane's cohort outcomes in this (repo, work_class) —
`publish_class === 'pr'` over the outcomes whose standing publish
row recorded a bounded class, the same per-class tally
`publish-outcomes.ts` folds over the retained window. This is the
station-side productivity signal merge rate, empty finishes, exit
health and CI cleanliness structurally cannot see: a job that
finishes with a diff, exits clean, produces no empty verdict and
still ends `denied`, `archived`, secret-shape-aborted (`abort_*`)
or unclassified (`unknown`) at publish never becomes a pull
request — every merge-conditioned policy reads it `unknown` and
every run-health policy reads it clean — while this rate counts
the disposition the station actually recorded. The tally runs over
every member outcome like the sibling evidence fields — the publish
verdict is recorded on the job when its finished work reaches the
station, regardless of the merge resolution it later earns — and
an outcome whose retained window recorded no publish verdict (a
job that never reached the station, a pre-field row, or publish
evidence that aged out of the tail) contributes nothing, never a
guessed PR or refusal. The `pr` class records the station opened
the PR, not that it merged — merge and revert outcomes stay the
merge-rate policies' question — and the rate is correlational
cohort evidence, never a causal claim: it reflects per-lane prompt,
model and job-mix differences as much as lane choice, and
publish-gate strictness or fleet-side retirement waves hit every
lane alike. A lane is evidenced only when at least `minSupport` (3)
of its cohort outcomes carry a recorded publish verdict; lanes
below that bar stay unranked, and the policy reports
`insufficient_support` (`no_publish_evidence`) when no eligible
lane reaches the bar, never a guessed pick. The highest rate wins,
live keeps ties, and a disagreement means an evidenced lane
strictly out-yielded the live lane's recorded publish verdicts.
Its evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy publish-yield` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`publish_known`/`publish_yield` for every policy, so the per-lane
station-yield evidence rides the journal whatever pick the record
names.

A nineteenth registered policy, `empty-starvation-rate`, ranks the
same eligible candidates by the recorded capacity-starvation share
of tagged empty finishes over each lane's cohort outcomes in this
(repo, work_class) — `empty_tag === 'pool_cap'` over the outcomes
whose job carried a recorded empty-job WHY tag, the same per-tag
evidence `empty-tag-outcomes.ts` folds over the retained window and
the weight fold's `unknown_empty_tags` diagnostic names. This is
the WHY dimension `empty-finish-rate` and `empty-error-rate`
cannot isolate: those policies score every recorded empty finish
(or every error-class one) alike while this measures only the
empties the lane's own capacity state produced — a model limit or
quota wall, or the lane's own hold (`usage-out`/`lane-held` in
empty-final-reason's vocabulary) — versus the benign
`already_done`/`no_change_needed` no-ops, the work-and-environment
`blocked` causes and the classifier's `unknown` bucket that share
the same tagged-empty denominator. The tally runs over every member
outcome like the sibling evidence fields — the tag is episode
evidence (the empty-tag-sync off-tick job writes it once per job
and never removes it), so a job that once ended pool_cap-empty and
then merged still counts the starvation episode the merge verdict
cannot see — and an outcome whose retained window recorded no tag
contributes nothing, never a guessed cause. The rate is
correlational cohort evidence, never a causal claim: it reflects
fleet-wide quota squeezes and shared provider outages as much as
lane choice, and `provider-wall-rate`/`pool-throttle-rate` measure
the same capacity pressure at hold-detection and scan-detection
time while this counts the finished-run verdict they precede. A
lane is evidenced only when at least `minSupport` (3) of its cohort
outcomes carry a recorded empty tag; lanes below that bar stay
unranked, and the policy reports `insufficient_support`
(`no_empty_starvation_evidence`) when no eligible lane reaches the
bar, never a guessed pick. The lowest rate wins, live keeps ties,
and a disagreement means an evidenced lane strictly undercut the
live lane's recorded starvation share. Its evidence is the outcome
fold the sync already reads, so `route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy empty-starvation-rate`
runs the same comparison by hand. Each record's `lane_stats`
entries also carry `empty_starvation_known`/`empty_starvation_rate`
for every policy, so the per-lane empty-cause evidence rides the
journal whatever pick the record names.

A twentieth registered policy, `pool-pct-per-merge`, ranks the same
eligible candidates by the mean recorded `pool_pct_used` over each
lane's held merges in this (repo, work_class) cohort — the
subscription-pool percentage points the job's reward-signal row
recorded consumed across its dispatch window (`cost.pctUsedDelta`):
the quota burn per delivered merge. This is the subscription-quota
cost signal the other efficiency policies cannot see: subscription
lanes record no `cost_usd`, `acus` covers only the Devin lane's ACU
spend, and `tokens_total` measures consumption rather than
quota-window burn — while this figure is the pool-level percentage
the seat actually spent, the same `pool_pct_used_mean` the tune
cohort and weight-proposals already publish per cohort as advisory
context (those folds count every member outcome; this policy's
held-merge conditioning keeps the denominator to delivered merges,
the same rule `tokens-per-merge` applies). The figure is pool-level
attribution, not per-job metering — a shared pool's window delta can
absorb concurrent jobs' burn — so it is correlational cohort
evidence, never a causal claim, and it is a different unit than
`cost_usd`, `tokens_total`, `acus` and `modeled_cost_usd`, never
summed or averaged with them. A lane is evidenced only when at
least `minSupport` (3) of its held merges recorded `pool_pct_used`;
lanes below that bar stay unranked, and the policy reports
`insufficient_support` (`no_pool_pct_evidence`) when no eligible
lane reaches the bar, never a guessed pick. The lowest mean wins,
live keeps ties, and a disagreement means an evidenced lane
strictly undercut the live lane's recorded pool burn per merge. Its
evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside `class-failure-avoidance`
on every request — no separate journal — and
`phm route shadow eval --policy pool-pct-per-merge` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`pool_pct_known`/`pool_pct_per_merged` for every policy, so the
per-lane subscription-burn evidence rides the journal whatever pick
the record names.

A twenty-first registered policy, `publish-wait`, ranks the same
eligible candidates by the mean recorded `publish_wait_s` over each
lane's cohort outcomes in this (repo, work_class) — the jobs-ledger
finish → publish boundary pair (exactly one finish stamp and one
publish stamp across the retained rows, the publish not preceding
the finish) the outcome fold derives once per job: the
finish-to-publish-station seconds finished work sat waiting for the
publisher, the post-run pre-ship latency `queue-wait`'s
arrival→first-dispatch wait brackets on the other side of the run.
This is the publish-station wait signal merge rate, launch churn,
wall time, queue admission and publish yield structurally cannot
see: a job that finished clean, merged first-pass and still sat
hours at the station before its PR opened reads a healthy held
merge everywhere else — and for an outside contributor's PR this
wait sits between a finished run and the reviewable pull request,
the latency a contributor actually feels before CI even starts.
The tally runs over every member outcome like the sibling evidence
fields — the wait is recorded when finished work reaches the
station, before its merge resolution, so a finished-then-failed
job still counts — and an outcome whose retained window recorded
no finish→publish pair (ambiguous boundary stamps, a job that
never reached the station, or boundary evidence that aged out)
contributes nothing, never a guessed zero wait. Publish wait is
correlational cohort evidence, never a causal claim: it reflects
publish-station congestion, per-lane publish volume and station
cadence as much as lane choice, and a fleet-wide station backlog
hits every lane alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry a recorded publish
wait; lanes below that bar stay unranked, and the policy reports
`insufficient_support` (`no_publish_wait_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
mean wins, live keeps ties, and a disagreement means an evidenced
lane strictly undercut the live lane's recorded publish wait. Its
evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy publish-wait` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`publish_wait_known`/`publish_wait_s_mean` for every policy, so
the per-lane station-latency evidence rides the journal whatever
pick the record names.

A twenty-second registered policy, `diff-size`, ranks the same
eligible candidates by the mean recorded `diff_lines` over each
lane's cohort outcomes in this (repo, work_class) — the finish
row's `job_diff_metrics` additions-plus-deletions total for the
job's final tracked tree against its launch base (tracked diff
paths union untracked files, `BRIDGE_NOTES.md` excluded), kept
newest-explicit-wins: the recorded change size per finished job.
This is the output-economy signal merge rate, launch churn, wall
time, the queue/publish wait family, CI cleanliness and the
token/cost burn structurally cannot see: two lanes can post
identical merge rates while one routinely ships several times
the diff for the same class of work — the review burden, CI
runtime, conflict surface and revert risk that size carries
surface only as downstream latency and friction everywhere else,
and the fleet's own tier-scaled scope budgets (docs/QUEUE.md)
exist precisely because unbounded diffs are the expensive failure
mode. The tally runs over every member outcome like the sibling
evidence fields — the size is recorded when the job's last finish
ran, before its merge resolution, so a finished-then-failed job
still counts, and a recorded `0` — an empty finish's measured
tree — counts as real size evidence (`empty-finish-rate` carries
the waste verdict; the two policies read the same rows
differently on purpose) — and an outcome whose retained window
recorded no usable line total (pre-field rows, a probe that never
ran, or untracked files that left the total unmeasurable)
contributes nothing, never a guessed size. Diff size is
correlational cohort evidence, never a causal claim: it reflects
the task's scope as much as the lane's discipline, and a
work_class cohort's task mix is uncontrolled. A lane is evidenced
only when at least `minSupport` (3) of its cohort outcomes carry
a recorded `diff_lines`; lanes below that bar stay unranked, and
the policy reports `insufficient_support` (`no_diff_evidence`)
when no eligible lane reaches the bar, never a guessed pick. The
lowest mean wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded mean
diff size. Its evidence is the outcome fold the sync already
reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy diff-size` runs the same
comparison by hand. Each record's `lane_stats` entries also carry
`diff_lines_known`/`diff_lines_mean` for every policy, so the
per-lane output-size evidence rides the journal whatever pick the
record names.

A twenty-third registered policy, `session-handoff-rate`, ranks the
same eligible candidates by the recorded session-handoff advisory
rate over each lane's cohort outcomes in this (repo, work_class) —
the outcomes whose standing `session_handoff_advisory` names a
trigger (`handoff_trigger` in the producer's closed `rate-limit`/
`quota-exhausted` vocabulary) over the outcomes whose retained
window proves at least one advisory channel was live: a surviving
claim or batch_claim receipt (`claimed` — the run existed, so the
rate-limit verdict's once-per-job scan had a log tail to read, and
the job passed the pending market evaluation where dispatchd's
per-tick zero-quota check ran), the advisory itself
(`handoff_trigger` — the `quota-exhausted` verdict lands on
pending jobs that may never launch, so the advisory is its own
evidence), or a joined market view (`market_view` — the newest
`route_decision` carried `ranking_inputs`, proof the job reached
`work_market.choose` while pending and the quota check ran on it
each tick it stayed in cand). This is the provider-wall signal
merge rate, launch churn, the autobackoff hold receipts and the
scan-time pool throttle structurally cannot fully see: a walled
run that recovered and merged reads a clean held merge everywhere
else, a usage-limit wall whose attempt still produced work earns
no hold receipt at all, and the `quota-exhausted` verdict lands on
pending jobs that never launched — invisible to every
run-conditioned policy — while this rate counts the advisories
themselves, the same `session-failover.v1` rows dispatchd writes
through `metric()` and `market_metric()` and the outcome fold
joins as `handoff_trigger`/`handoff_lane`/`handoff_target`.
Handoff rate is correlational cohort evidence, never a causal
claim: the advisory names the lane that walled, which can differ
from the outcome's standing lane after a market move, per-lane
model, quota-pool and account differences are the attributable
residue, and a fleet-wide quota squeeze hits every lane alike. A
lane is evidenced only when at least `minSupport` (3) of its
cohort outcomes carry a live wall-check channel; lanes below that
bar stay unranked, and the policy reports `insufficient_support`
(`no_handoff_evidence`) when no eligible lane reaches the bar,
never a guessed pick. The lowest recorded rate wins, live keeps
ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded session handoffs. Its evidence
is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy session-handoff-rate` runs
the same comparison by hand. Each record's `lane_stats` entries
also carry `handoff_known`/`handoff_rate` for every policy, so
the per-lane wall-check evidence rides the journal whatever pick
the record names.

A twenty-fourth registered policy, `launch-give-up-rate`, ranks
the same eligible candidates by the recorded launch give-up share
over each lane's severity-resolved launch-attempt cohort outcomes
in this (repo, work_class) — `launch_fail_action==='give_up'`
outcomes over the outcomes whose standing `launch_failed` receipt
recorded a `give_up` or `retry` verdict, plus the claimed outcomes
whose receipt recorded no launch failure at all. This is the
unrecoverable-churn slice `launch-failure-rate` cannot isolate:
that policy scores every classified `launch_failed` receipt alike
— a first-launch retryable death that recovered and merged reads
the same failure there as a launch the bounded retry budget
abandoned — while `failure_class` joins only the give_up deaths
that never resolved, and here the give_up share of the attempts
themselves is measured, the same `launch_fail_action` tally
weight-proposals publishes per cohort as unresolved-reason
diagnostics and nothing routes on. A `launch_failed` receipt
carrying no action — pre-field rows or a foreign producer — stays
out of both sides: unknown severity is never scored as recovered
or abandoned. Give-up rate is correlational cohort evidence,
never a causal claim: a lane whose launches die on a saturated
host, a provider outage or shared launch infrastructure reads
give-ups no routing choice removes, per-lane launcher, model and
precheck-path differences are the attributable residue, and a
fleet-wide launch outage hits every lane alike. A lane is
evidenced only when at least `minSupport` (3) of its cohort
outcomes reached the severity-resolved launch-attempt bar; lanes
below that bar stay unranked, and the policy reports
`insufficient_support` (`no_launch_giveup_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
recorded rate wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded launch
give-ups. Its evidence is the outcome fold the sync already
reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy launch-give-up-rate` runs
the same comparison by hand. Each record's `lane_stats` entries
also carry `launch_giveup_known`/`launch_giveup_rate` for every
policy, so the per-lane launch-severity evidence rides the journal
whatever pick the record names.

A twenty-fifth registered policy, `break-master-rate`, ranks the
same eligible candidates by the recorded default-branch breakage
rate over each lane's merged cohort outcomes in this (repo,
work_class) — `red_master != null` over the outcomes whose merge
verdict resolved to a held-or-reverted merge (`merged === true`,
the only state that reached main), the same merged-cohort gate
`revert-rate` applies so the two durability rates share a
denominator. This is the post-merge failure mode `revert-rate`
cannot see: a merge that observably broke the default branch and
was then fixed forward — no revert recorded — reads a clean held
merge on every merge-conditioned tally, while the red-master
incident journal (`metrics/red-master.jsonl`, the merge pipeline's
ops-side record of detected default-branch breakage) still recorded
the culprit PR and the outcome fold joins it as `o.red_master`
through the same standing-PR claim the merge-queue, cross-review
and review-load joins use. The tally runs over every member
outcome like the sibling evidence fields — a recorded culprit is
proof the merge landed, so held merges, resolved failures and
in-flight claims all count — and an outcome with no merge verdict
(closed unmerged, in-flight, or merge evidence that aged out of
the retained tail) contributes nothing, never a guessed held or
reverted merge. The rate is correlational cohort evidence, never
a causal claim: it reflects per-lane model, prompt and repo-mix
differences as much as lane choice, a repo-wide breakage wave hits
every lane alike, and the journal records only detected incidents
— a dark or truncated red-master tail reads as recorded-clean,
never as proven-clean; the outcome read's `red_master_state`
reports the ledger's own health beside it. tune.ts's red_master
block, weight-proposals' `red_master_known` tally and the
skill-nudge `brokeMaster` mark already fold the same evidence as
advisory context; nothing routes on it. A lane is evidenced only
when at least `minSupport` (3) of its cohort outcomes reached a
merge verdict; lanes below that bar stay unranked, and the policy
reports `insufficient_support` (`no_break_master_evidence`) when
no eligible lane reaches the bar, never a guessed pick. The lowest
recorded rate wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded
breakage. Its evidence is the outcome fold the sync already reads,
so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate journal —
and `phm route shadow eval --policy break-master-rate` runs the
same comparison by hand. Each record's `lane_stats` entries also
carry `break_master_known`/`break_master_rate` for every policy,
so the per-lane breakage evidence rides the journal whatever pick
the record names.

A twenty-sixth registered policy, `ci-wall`, ranks the same eligible
candidates by the mean recorded CI wall over each lane's cohort
outcomes in this (repo, work_class) — `ci_wall_s`, the jobs-ledger
`ci_start` → `ci_complete` boundary pair (or the reward-signal row's
`ciWallMs` fallback) the outcome fold derives once per job. This is
the check-phase latency the end-to-end figures cannot isolate:
`queue-wait` measures the admission wait before the run,
`wall-time-per-merge` the job's own run, `publish-wait` the
finish→publish station wait, and `merge-latency`'s `ttm_s` carries
the CI wall inside the whole submit-to-merge figure — while here the
PR's own check runtime is measured directly. The wall is recorded on
the job's standing pull request when its check boundaries resolve,
regardless of merge outcome — a PR whose checks ran long and then
failed still burned the wall the merge verdict cannot see — so the
tally runs over every member outcome like the sibling evidence
fields: held merges, resolved failures and in-flight claims all
count, and a job that never reached a recorded boundary pair —
never published, ambiguous repeated pairs the fold honestly drops,
or evidence that aged out of the retained tail — contributes
nothing, never a guessed zero wait. The mean is correlational
cohort evidence, never a causal claim: it reflects the PR's check
cost (diff size, test selection, required-check count) and repo CI
health as much as lane choice, a repo-wide CI slowdown or
runner-queue surge hits every lane alike, and tune.ts's cohort
reports plus weight-proposals' `ci_wall_*` tallies already publish
the same evidence as advisory context; nothing routes on it. A lane
is evidenced only when at least `minSupport` (3) of its cohort
outcomes carried a recorded `ci_wall_s`; lanes below that bar stay
unranked, and the policy reports `insufficient_support`
(`no_ci_wall_evidence`) when no eligible lane reaches the bar,
never a guessed pick. The lowest recorded mean wins, live keeps
ties, and a disagreement means an evidenced lane strictly undercut
the live lane's recorded mean CI wall. Its evidence is the outcome
fold the sync already reads, so `route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy ci-wall` runs the
same comparison by hand. Each record's `lane_stats` entries also
carry `ci_wall_known`/`ci_wall_s_mean` for every policy, so the
per-lane CI-wall evidence rides the journal whatever pick the
record names.

A twenty-seventh registered policy, `batch-retry-rate`, ranks the
same eligible candidates by the recorded batch-member requeue
share over each lane's cohort outcomes in this (repo,
work_class) — the `batcher.RETRY` words (`failed`, `deferred`,
`unreported`) over every outcome carrying a recorded
`task_outcome` word, the jobs-ledger `task_outcome` event row's
`outcome` field in dispatchd's closed `batcher.OUTCOMES`
vocabulary (`done`/`skipped`/`failed`/`deferred`/`unreported`)
the outcome fold validates once per job. This is the
batched-work non-delivery signal merge rate, launch churn and
the wait family structurally cannot see: a member session that
reported `done` whose publish later failed reads a clean outcome
everywhere else, while its batch siblings that reported `failed`,
`deferred` or `unreported` burned a full session each and
returned to the queue — the same words `batch-area-outcomes`
and `batch-cohort-backlog` already fold as advisory context;
nothing routes on them per lane. Only batch members carry
`task_outcome` — solo jobs record no word and contribute
nothing, so the rate is honestly absent on lanes whose retained
cohort ran no evidenced batch members. The tally runs over every
member outcome like the sibling evidence fields — held merges,
resolved failures and in-flight claims all count, because the
word is the session's recorded verdict regardless of the job's
merge resolution — and a member whose retained window recorded
no word contributes nothing, never a guessed delivered or
retried session. The rate is correlational cohort evidence,
never a causal claim: it reflects per-lane model, prompt and
batch-composition differences as much as lane choice, a
repo-wide batch stall or dispatch outage hits every lane alike,
and members whose evidence aged out of the retained tail shrink
the denominator rather than guess. A lane is evidenced only
when at least `minSupport` (3) of its cohort outcomes carried a
recorded `task_outcome` word; lanes below that bar stay
unranked, and the policy reports `insufficient_support`
(`no_batch_retry_evidence`) when no eligible lane reaches the
bar, never a guessed pick. The lowest recorded rate wins, live
keeps ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded requeues. Its evidence is the
outcome fold the sync already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on every request —
no separate journal — and `phm route shadow eval --policy
batch-retry-rate` runs the same comparison by hand. Each
record's `lane_stats` entries also carry
`batch_retry_known`/`batch_retry_rate` for every policy, so the
per-lane batch-retry evidence rides the journal whatever pick
the record names.

A twenty-eighth registered policy, `noop-rate`, ranks the same
eligible candidates by the recorded terminal no-op share over
each lane's cohort outcomes in this (repo, work_class) — the
standing `DONE-NOOP` verdicts (`already-merged`,
`target_pr_merged`/`target_pr_closed` and the
`target_pr_*_resolved` freshness verdicts,
`recut-already-merged`, and the restock precheck retirements)
the outcome fold keeps as `noop` over every outcome carrying a
recorded verdict, `true` or `false`. This is the
already-resolved-work signal every merge-conditioned and
finish-conditioned policy structurally cannot see: a job whose
target was already done resolves `DONE-NOOP` without publishable
work — the fleet burned a slot on a redundant job — while its
merge verdict reads the same held-or-failed share a productive
finish does, and `empty-finish-rate` only sees the finishes
that produced no diff at all. `noop-outcomes.ts` and
weight-proposals' `unknown_noop` tallies already fold the same
verdicts as advisory context; nothing routes on them per lane.
The tally runs over every verdict-carrying outcome like the
sibling evidence fields — held merges, resolved failures and
in-flight claims all count, because the verdict is recorded on
the job regardless of its merge resolution — and a newer
launch-decision receipt that superseded the verdict to `false`
is the recorded non-no-op share. An outcome whose retained
window recorded no verdict — a job still in flight before its
first finish, a pre-field row, or evidence that aged out —
contributes nothing, never a guessed productive or no-op job.
The share is correlational cohort evidence, never a causal
claim: it reflects per-lane task-assignment and
queue-freshness differences as much as lane choice, a
repo-wide stale-queue episode or restock retirement wave hits
every lane alike, and verdicts whose evidence aged out shrink
the denominator rather than guess. A lane is evidenced only
when at least `minSupport` (3) of its cohort outcomes carried
a recorded verdict; lanes below that bar stay unranked, and
the policy reports `insufficient_support`
(`no_noop_evidence`) when no eligible lane reaches the bar,
never a guessed pick. The lowest recorded rate wins, live
keeps ties, and a disagreement means an evidenced lane
strictly undercut the live lane's recorded no-op share. Its
evidence is the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy noop-rate` runs
the same comparison by hand. Each record's `lane_stats`
entries also carry `noop_known`/`noop_rate` for every policy,
so the per-lane no-op evidence rides the journal whatever
pick the record names.

A twenty-ninth registered policy, `cost-per-merge`, ranks the same
eligible candidates by the mean recorded `cost_usd` over each
lane's held merges in this (repo, work_class) cohort — the billed
USD spend per delivered merge, the same figure the tune cohort
publishes as `cost_per_merged_usd` and the fleet's
`cost_per_merged_pr` metric headlines. This is the money-cost
objective `tokens-per-merge` and `pool-pct-per-merge` cannot
answer: tokens and percentage points are different units that
never sum or average with USD, and `acus` covers only the Devin
lane's ACU spend — `cost_usd` is the one recorded billed figure
metered lanes and explicit cost rows both populate, joined from
`api-spend.jsonl` where the finish rows carry none. The tally
accumulates under the same held-merge conditioning the sibling
per-merge policies apply: only a held merge's own recorded
`cost_usd` counts, so a lane's billed-spend figure never absorbs
failed or unresolved work's cost, and a held merge that recorded
no cost contributes coverage honesty, never a guessed zero.
Subscription lanes record no `cost_usd` and a metered job whose
api-spend rows never named it contributes nothing either —
unknown cost is never scored as cheap or expensive, and a lane
is never compared across units. The mean is correlational cohort
evidence, never a causal claim: it reflects per-lane model,
prompt and task-mix differences as much as lane choice, and a
repo-wide price or billing change hits every lane alike. A lane
is evidenced only when at least `minSupport` (3) of its held
merges recorded `cost_usd`; lanes below that bar stay unranked,
and the policy reports `insufficient_support`
(`no_cost_evidence`) when no eligible lane reaches the bar,
never a guessed pick. The lowest recorded mean wins, live keeps
ties, and a disagreement means an evidenced lane strictly
undercut the live lane's recorded merge cost. Its evidence is
the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy cost-per-merge`
runs the same comparison by hand. Each record's `lane_stats`
entries also carry `cost_known`/`cost_per_merged` for every
policy, so the per-lane billed-cost evidence rides the journal
whatever pick the record names.

A thirtieth registered policy, `cache-write-share`, ranks the same
eligible candidates by the mean recorded `tokens_cache_write /
tokens_total` over each lane's mix-known cohort outcomes in this
(repo, work_class) — the per-outcome cache-write share the
token-mix outcome fold's `cache_write_share_mean` already reports
per lane cell and the tune cohort publishes as
`usage.token_cache_write_share_mean`, re-scoped here to the
request's cohort. This is the premium-churn composition signal
the volume and read-side figures cannot isolate:
`tokens-per-merge` counts total tokens, `cost-per-merge` reads
only the lanes whose held merges recorded `cost_usd`, and a
cache-read-share tally would score the cheap side — while
cache-write tokens carry the write premium, the most expensive
token category on the metered lanes, so the share measures how
much of a lane's recorded spend churns context writes rather
than reusing reads, and on subscription lanes the breakdown is
the only usage evidence recorded at all. The tally accumulates
under the same coverage rule the token-mix fold applies: every
member outcome carrying a complete recorded breakdown counts —
held merges, resolved failures and in-flight claims alike,
because the mix is recorded when the job's finish row carried
the usage breakdown, before its merge resolution — gated by the
producer's own validity rule (all four component figures
recorded, non-negative, against a positive `tokens_total` with
`cache_read + cache_write <= tokens_in`): a partial,
non-positive or inconsistent breakdown contributes nothing,
never a guessed share, and an outcome whose retained window
recorded only the total (the tokens-line fallback) joins the
cohort's job count but no mix evidence. The mean is
correlational cohort evidence, never a causal claim: it
reflects prompt-prefix reuse and lane cache behavior as much as
lane choice, a lane can post a high read share and a high write
share alike, and a repo-wide prompt-shape change hits every
lane alike. A lane is evidenced only when at least `minSupport`
(3) of its cohort outcomes carry a complete recorded breakdown;
lanes below that bar stay unranked — unknown mix is never
scored as cache-heavy or cache-light — and the policy reports
`insufficient_support` (`no_cache_write_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The lowest
recorded mean wins, live keeps ties, and a disagreement means
an evidenced lane strictly undercut the live lane's recorded
cache-write share. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy cache-write-share`
runs the same comparison by hand. Each record's `lane_stats`
entries also carry `cache_write_known`/`cache_write_share_mean`
for every policy, so the per-lane cache-write evidence rides
the journal whatever pick the record names.

A thirty-first registered policy, `recovery-respawn-rate`, ranks
the same eligible candidates by the recorded claude
recovery-respawn rate over each lane's finish-evidenced cohort
outcomes in this (repo, work_class) —
`spawned_recovery === true` over the outcomes whose retained
window recorded finish evidence — a standing finish row's
`exit_code` or `empty` verdict (the two finish-verdict channels
dispatchd's `claude_recoveries()` scan itself reads when it
looks for the exit-1/empty pattern) or the `claude_recovery`
spawn receipt naming the job as parent — re-scoped here to the
request's cohort. This is
the attempt-churn signal the merge-conditioned and
exit-conditioned policies cannot isolate: a job whose claude
attempts produced the measured exit-1/empty pattern twice
earns the dispatcher's `-CR1` respawn, recorded on the outcome
as `spawned_recovery`, and a lane whose cohort keeps triggering
that machinery is burning attempts on finishes that produced
nothing — churn the merge verdict, the single standing
`exit_code` and the `empty` rate each read only their own slice
of. The tally accumulates under the same coverage rule the
sibling verdict folds apply: every finish-evidenced member
outcome counts — held merges, resolved failures and in-flight
claims alike, because the respawn receipt is spawn-time
evidence recorded on the job regardless of its merge
resolution — while a job that never reached a recorded finish
(queued, claimed-not-launched, parked, launch-dead, skipped)
can never be a recovery parent and contributes nothing, never
a guessed clean or churned job. The rate is correlational
cohort evidence, never a causal claim: it reflects the lane's
claude attempt quality — prompt, model and task-mix
differences — as much as lane choice, and a repo-wide
prompt-shape change that empties every lane's finishes hits
them alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry finish evidence;
lanes below that bar stay unranked — unknown churn is never
scored as clean or churned — and the policy reports
`insufficient_support` (`no_respawn_evidence`) when no
eligible lane reaches the bar, never a guessed pick. The
lowest recorded rate wins, live keeps ties, and a disagreement
means an evidenced lane strictly undercut the live lane's
recorded respawn share. Its evidence is the outcome fold the
sync already reads, so `route-shadow-eval-sync` evaluates it
beside `class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval --policy
recovery-respawn-rate` runs the same comparison by hand.
Each record's `lane_stats` entries also carry
`respawn_known`/`respawn_rate` for every policy, so the
per-lane respawn evidence rides the journal whatever pick the
record names.

A thirty-second registered policy, `launch-footprint`, ranks
the same eligible candidates by the recorded first-minute
launch footprint over each lane's probe-evidenced cohort
outcomes in this (repo, work_class) — the mean
`launch_peak_processes` over the outcomes whose standing
launch-cost row recorded the figure. The figure is the
fleet's only per-attempt resource-cost evidence:
contrib/mac/launch_cost.py's first-minute ps probe appends
one `fleet.launch-cost.v1` row per launch attempt —
session-process peak plus mean/peak CPU percent of one core —
which metrics/launch-cost.jsonl retains and
readRouterOutcomes joins as `launch_cost_status`/
`launch_peak_processes`/`launch_mean_cpu_pct`/
`launch_peak_cpu_pct` on every router.outcome.v1, since
subscription lanes' finish rows carry no cost_usd. This is
the launch-weight signal the merge-, cost- and
churn-conditioned policies cannot isolate: a lane whose
cohort launches spawn heavy process trees at startup — MCP
servers, watchers, build steps — burns shared-host resources
the merge verdict, the billed `cost_usd` and the
launch-attempt tallies each read only their own slice of.
The tally accumulates under the same coverage rule the
sibling evidence fields apply: every member outcome carrying
a recorded figure counts — held merges, resolved failures
and in-flight claims alike, because the probe is
launch-time evidence recorded on the job before its merge
resolution — while an outcome whose retained window
resolved no probe row (never launched, an `unknown` probe
whose metrics are null by contract, or a ledger read that
was not 'read') contributes nothing, never a guessed
footprint. The mean is correlational cohort evidence, never
a causal claim: it reflects the lane's launch shape —
agent harness, MCP surface, model and task-mix
differences — as much as lane choice, and a repo-wide
prompt-shape change that fattens every lane's launches hits
them alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry probe
evidence; lanes below that bar stay unranked — unknown
footprint is never scored as light or heavy — and the
policy reports `insufficient_support`
(`no_launch_proc_evidence`) when no eligible lane reaches
the bar, never a guessed pick. The lowest recorded mean
wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded
launch footprint. Its evidence is the outcome fold the
sync already reads, so `route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval --policy
launch-footprint` runs the same comparison by hand.
Each record's `lane_stats` entries also carry
`launch_proc_known`/`launch_proc_mean` for every policy,
so the per-lane launch-probe evidence rides the journal
whatever pick the record names.

A thirty-third registered policy, `cpu-footprint`, ranks
the same eligible candidates by the recorded first-minute
launch CPU footprint over each lane's probe-evidenced
cohort outcomes in this (repo, work_class) — the mean
`launch_mean_cpu_pct` over the outcomes whose standing
launch-cost row recorded the figure. It reads the same
fleet.launch-cost.v1 probe launch-footprint does — the
first-minute `cpuPercentOneCore` sample mean, percent of
one core — but scores the compute-burn axis the
process-count figure cannot see: a lane whose cohort
launches sustain heavy first-minute CPU burns shared-host
cycles the process count, the merge verdict, the billed
`cost_usd` and the launch-attempt tallies each read only
their own slice of. The ranking reads the sustained
first-minute mean rather than the single-sample
`launch_peak_cpu_pct` maximum: a sustained burn is the
stabler cohort signal and the more faithful footprint of
how much CPU the launch actually consumes, while the peak
stays available to the launch-cost backlog's storm bands.
The tally accumulates under the same coverage rule the
sibling evidence fields apply: every member outcome
carrying a recorded figure counts — held merges, resolved
failures and in-flight claims alike, because the probe is
launch-time evidence recorded on the job before its merge
resolution — while an outcome whose retained window
resolved no probe row (never launched, an `unknown` probe
whose metrics are null by contract, or a ledger read that
was not 'read') contributes nothing, never a guessed
footprint. The mean is correlational cohort evidence,
never a causal claim: it reflects the lane's launch shape
— agent harness, MCP surface, model and task-mix
differences — as much as lane choice, and a repo-wide
prompt-shape change that fattens every lane's launches
hits them alike. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry probe
evidence; lanes below that bar stay unranked — unknown
footprint is never scored as light or heavy — and the
policy reports `insufficient_support`
(`no_cpu_footprint_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The lowest recorded
mean wins, live keeps ties, and a disagreement means an
evidenced lane strictly undercut the live lane's recorded
launch CPU footprint. Its evidence is the outcome fold
the sync already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on every
request — no separate journal — and `phm route shadow
eval --policy cpu-footprint` runs the same comparison by
hand. Each record's `lane_stats` entries also carry
`launch_cpu_known`/`launch_cpu_mean` for every policy,
so the per-lane launch-CPU evidence rides the journal
whatever pick the record names.

A thirty-fourth registered policy, `memory-headroom`, ranks
the same eligible candidates by the recorded launch-time
host memory headroom over each lane's launch-evidenced
cohort outcomes in this (repo, work_class) — the mean
`launch_mem_free_pct` over the outcomes whose standing
launch row recorded the figure. The figure is the
dispatching host's `memory_pressure` free percentage
(bounded [0, 100]) that contrib/mac/dispatchd.py's `mem()`
reads once per tick and stamps on every `launch` receipt
the tick's claim loop writes to metrics/jobs.jsonl, which
the outcome fold joins under the newest-launch-stands
rule — dispatch-time evidence recorded on the job before
its merge resolution, so held merges, resolved failures
and in-flight claims all count. This is the
dispatch-environment signal the merge-, cost-, churn- and
footprint-conditioned policies cannot isolate: a job
launched while the host was memory-pressured is a
different bet than the same job launched into headroom,
and until now that difference stopped at the ledger row —
the launch-pressure backlog reads it only as a global
pressured-versus-unpressured cohort contrast, never a
per-lane route pick. The tally accumulates under the same
coverage rule the sibling launch-posture folds apply: an
outcome whose retained window resolved no launch row —
never launched, a launch whose own readings came back
unmeasured (the pair clears rather than attributing a
stale posture), or a dialect whose launch rows carry no
host readings (the node session pool's `launch` events,
remote executors) — contributes nothing, never a guessed
headroom. A lane is evidenced only when at least
`minSupport` (3) of its cohort outcomes carry a recorded
figure; lanes below that bar stay unranked — unknown
headroom is never scored as roomy or pressured — and the
policy reports `insufficient_support`
(`no_memory_headroom_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The mean is
correlational cohort evidence, never a causal claim: it
describes the dispatching host's posture at the tick each
lane's last recorded launch ran, so it reflects the lane's
launch timing relative to fleet-wide pressure as much as
lane choice; lanes whose work executes off the dispatching
host keep null or record a posture that does not describe
their executor, and lanes that shared a tick's reading tie
honestly. The highest recorded mean wins — more headroom
is the healthier recorded launch environment, the same
direction the fleet's MEMORY_GUARD/memoryAllowsRaise
lines treat as the adverse leg's opposite — live keeps
ties, and a disagreement means an evidenced lane strictly
recorded more launch-time memory headroom than the live
lane's. Its evidence is the outcome fold the sync already
reads, so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no separate
journal — and `phm route shadow eval --policy
memory-headroom` runs the same comparison by hand. Each
record's `lane_stats` entries also carry
`launch_mem_free_known`/`launch_mem_free_mean` for every
policy, so the per-lane launch-memory evidence rides the
journal whatever pick the record names.

A thirty-fifth registered policy, `passk`, ranks
the same eligible candidates by the recorded eval
pass^k score over each lane's score-evidenced cohort
outcomes in this (repo, work_class) — the mean
standing `passk` over the outcomes whose (lane,
model) pair resolved an unambiguous
eval.lane-scores.v1 row. The figure is the pair's
`passPowK` — (passes/trials)^k over the eval's task
trials — that `phm eval passk` publishes and
readRouterOutcomes joins onto every outcome through
laneScoreLookup, so it is a snapshot attached before
merge resolution: held merges, resolved failures and
in-flight claims all count. This is the one policy
whose evidence no fleet job produces: every sibling
figure is realized by the jobs themselves (merges, CI
verdicts, wall time, host posture), while this one
asks whether the pair's eval-measured capability
predicts which lane the cohort should prefer — the
same `passk_known`/`passk_mean` tallies tune.ts and
weight-proposals.ts already publish as advisory
context, and the calibration passk-outcomes.ts bands
for `phm router outcomes`; nothing routes on it. The
tally accumulates under the coverage rule the eval
folds apply: an outcome whose pair is unlisted or
ambiguous in the projection, whose row recorded no
score, or whose score falls outside the producer's
own [0, 1] range is corrupt or absent evidence and
contributes nothing, never a guessed score. A lane is
evidenced only when at least `minSupport` (3) of its
cohort outcomes carry a recorded score; lanes below
that bar stay unranked — unknown eval evidence is
never scored as strong or weak — and the policy
reports `insufficient_support` (`no_passk_evidence`)
when no eligible lane reaches the bar, never a
guessed pick. The mean is correlational cohort
evidence, never a causal claim: it describes how the
lane's recorded pairs scored on the LATEST eval
projection, so a newer eval re-scores the whole job
history at once, and lanes sharing a pair's score tie
honestly. The highest recorded mean wins — a higher
pass^k is the stronger eval-measured capability, the
same direction the eval report's own lane ordering
treats as better — live keeps ties, and a
disagreement means an evidenced lane strictly
recorded a higher mean eval score than the live
lane's. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance` on every request
— no separate journal — and `phm route shadow eval
--policy passk` runs the same comparison by hand.
Each record's `lane_stats` entries also carry
`passk_known`/`passk_mean` for every policy, so the
per-lane eval-score evidence rides the journal
whatever pick the record names.

A thirty-sixth registered policy, `node-failure-rate`,
ranks the same eligible candidates by the recorded
node-runner failure share over each lane's
verdict-evidenced cohort outcomes in this (repo,
work_class) — `node_outcome === 'failed'` over the
outcomes whose standing `phm-node-runner.v1` finish
row recorded a verdict, the producer's closed
succeeded/fenced/failed vocabulary. Only `failed` —
the pack errored or its result could not be staged —
marks the failure share; `fenced` (the claim's lease
was lost mid-run, orchestration churn) and
`succeeded` stay in the denominator as non-failure
evidence. This is the node-execution failure axis
merge rate, launch churn, exit health, CI cleanliness
and the empty family structurally cannot see: a job
offloaded to the node pool whose pack errored reads
a clean outcome everywhere else while this rate
counts the verdict the runner recorded — the same
`node_verdicts`/`node_outcomes_known` tallies tune.ts
and weight-proposals.ts already publish as advisory
context and node-outcomes.ts folds per machine for
`phm router outcomes`; nothing routes on it per lane.
The tally runs over every node-evidenced member
outcome — held merges, resolved failures and
in-flight claims alike — because the verdict is
attempt evidence recorded on the job before its
merge resolution. The share is correlational cohort
evidence, never a causal claim: node-attempted work
can fail on shared pool infrastructure, pack defects
and capacity fences that hit every lane alike. A lane
is evidenced only when at least `minSupport` (3) of
its cohort outcomes carry a recorded verdict; lanes
below that bar stay unranked — unknown node behavior
is never scored as reliable or flaky — and the policy
reports `insufficient_support`
(`no_node_failure_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The lowest
recorded share wins — a lane whose node executions
keep erroring burns offloaded work the merge path
never sees — live keeps ties, and a disagreement
means an evidenced lane strictly recorded a lower
node-failure share than the live lane's. Its
evidence is the outcome fold the sync already reads,
so `route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval
--policy node-failure-rate` runs the same comparison
by hand. Each record's `lane_stats` entries also
carry `node_known`/`node_failure_rate` for every
policy, so the per-lane node-verdict evidence rides
the journal whatever pick the record names.

A thirty-seventh registered policy,
`session-pool-lease-rate`, ranks the same eligible
candidates by the recorded session-pool
lease-expiry share over each lane's pool-evidenced
cohort outcomes in this (repo, work_class) —
`session_pool_outcome === 'lease-expiry'` over the
outcomes whose standing `fleet.session-pool.v1`
finish row recorded a verdict, the producer's closed
completed/lease-expiry vocabulary. Only
`lease-expiry` — the pool session stopped or failed
with the task still in flight, so the work became
routable again uncompleted — marks the failure
share; `completed` (the pool's recorded terminal
success, work done through the offloaded path)
stays in the denominator as non-failure evidence.
This is the session-pool reliability axis merge
rate, launch churn, node-runner verdict, exit
health, CI cleanliness and the empty family
structurally cannot see: a job offloaded to the
session pool whose lease lapsed before finishing
reads a clean or unresolved outcome everywhere
else — the merge resolution describes whatever
path eventually carried the work, launch receipts
predate the offload, and the node-runner verdict
describes the node pool's own execution, not the
session pool's — while this rate counts the finish
verdict the pool session recorded; the same
`unknown_session_pool_outcomes`/`unknown_session_pool_verdicts`
tallies weight-proposals.ts already publishes as
advisory context in its `unknown_unresolved`
diagnostics; nothing routes on it per lane. The
tally runs over every pool-evidenced member
outcome — held merges, resolved failures and
in-flight claims alike — because the verdict is
attempt evidence recorded on the job before its
merge resolution. The share is correlational cohort
evidence, never a causal claim: pooled sessions can
expire on shared pool churn, capacity fences and
session-lifetime limits that hit every lane alike.
A lane is evidenced only when at least `minSupport`
(3) of its cohort outcomes carry a recorded
verdict; lanes below that bar stay unranked —
unknown session-pool behavior is never scored as
reliable or leaky — and the policy reports
`insufficient_support` (`no_session_pool_evidence`)
when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded share wins — a
lane whose pooled sessions keep expiring burns
offloaded work the merge path never sees — live
keeps ties, and a disagreement means an evidenced
lane strictly recorded a lower lease-expiry share
than the live lane's. Its evidence is the outcome
fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval
--policy session-pool-lease-rate` runs the same
comparison by hand. Each record's `lane_stats`
entries also carry
`session_pool_known`/`session_pool_lease_rate`
for every policy, so the per-lane pool-verdict
evidence rides the journal whatever pick the
record names.

A thirty-eighth registered policy,
`quota-wall-rate`, ranks the same eligible
candidates by the recorded quota-wall share over
each lane's run-evidenced cohort outcomes in
this (repo, work_class) — `pool_kind` inside
{`credits_exhausted`, `usage_limit`} over the
outcomes whose retained window records the job
ran (a surviving claim or batch_claim receipt, a
provider-wall hold receipt, or a pool receipt
itself), the same coverage `pool-throttle-rate`
divides by. This is the quota-vs-transient split
`pool-throttle-rate` structurally cannot make:
that policy counts every detected throttle
alike, while this rate isolates the CLS classes
that are billing/usage allowance walls — they
persist until the plan's allowance resets or is
topped up — from transient provider congestion
(`model_capacity`, `rate_limit`) that clears on
retry or capacity release. The tally runs over
every run-evidenced member outcome — held
merges, resolved failures and in-flight claims
alike — because the receipt is attempt evidence
recorded on the job before its merge resolution.
The share is correlational cohort evidence,
never a causal claim: quota walls reflect the
seat's plan and a fleet-wide allowance squeeze
hits every lane alike. A lane is evidenced only
when at least `minSupport` (3) of its cohort
outcomes carry recorded run evidence — the same
bar `pool-throttle-rate` applies, since the two
rates share the denominator; lanes below that
bar stay unranked, and the policy reports
`insufficient_support` (`no_quota_wall_evidence`)
when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded share wins — a
lane whose runs keep hitting allowance walls is
the worse bet even when its total throttle rate
looks ordinary — live keeps ties, and a
disagreement means an evidenced lane strictly
recorded a lower quota-wall share than the live
lane's. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on
every request — no separate journal — and
`phm route shadow eval --policy quota-wall-rate`
runs the same comparison by hand. Each record's
`lane_stats` entries also carry
`pool_throttle_known`/`quota_wall_rate` for every
policy, so the per-lane quota-wall evidence rides
the journal whatever pick the record names.

A thirty-ninth registered policy,
`modeled-cost-per-merge`, ranks the same eligible
candidates by the mean recorded
`modeled_cost_usd` over each lane's held merges in
this (repo, work_class) cohort — the modeled USD
spend per delivered merge, the figure the
job-cost-model ledger sums per job from the finish
rows' recorded token usage at the model's list
price or plan-window share. This is the
modeled-cost objective `cost-per-merge` cannot
answer for subscription lanes: `cost_usd` is the
billed figure metered lanes and explicit cost rows
populate while subscription finish rows carry no
billed cost — `acus` covers only the Devin lane's
ACU spend, and `pool_pct_used` is a percentage
point of plan allowance, a different unit that
never sums or averages with USD.
`modeled_cost_usd` is the ops-side cost
projection's own estimate for exactly those
lanes — a modeled estimate, never a billed figure,
and a different unit than `cost_usd` that never
compares across it: the two policies rank disjoint
evidence populations, and this one never reads the
metered lane's real-spend rows (the ledger
contributes nothing for them by contract). The
tally accumulates under the same held-merge
conditioning the sibling per-merge policies apply:
only a held merge's own recorded
`modeled_cost_usd` counts, so a lane's
modeled-spend figure never absorbs failed or
unresolved work's estimated cost, and a held
merge that recorded no modeled value contributes
coverage honesty, never a guessed zero. An
unpriced model, missing usage, or a pre-field row
contributes nothing either — unknown cost is never
scored as cheap or expensive, and a lane is never
compared across units. The mean is correlational
cohort evidence, never a causal claim: it
reflects per-lane model, prompt and task-mix
differences as much as lane choice, and a
repo-wide price or plan change hits every lane
alike. A lane is evidenced only when at least
`minSupport` (3) of its held merges recorded
`modeled_cost_usd`; lanes below that bar stay
unranked, and the policy reports
`insufficient_support` (`no_modeled_cost_evidence`)
when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded mean wins, live
keeps ties, and a disagreement means an evidenced
lane strictly undercut the live lane's recorded
modeled merge cost. Its evidence is the outcome
fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval
--policy modeled-cost-per-merge` runs the same
comparison by hand. Each record's `lane_stats`
entries also carry
`modeled_cost_known`/`modeled_cost_per_merged` for
every policy, so the per-lane modeled-cost evidence
rides the journal whatever pick the record names.

A fortieth registered policy,
`review-defect-rate`, ranks the same eligible
candidates by the recorded defect-citing reject
share over each lane's judged, reason-evidenced
cohort outcomes in this (repo, work_class) —
rejects whose standing cross-model review cited at
least one substantive defect code
(`incorrect-logic`, `weakens-tests`,
`weakens-security`, `unsafe-side-effects`,
`suspicious-instructions`) over the approves plus
the rejects whose reason list was recorded. This is
the reject-severity split `review-acceptance`
structurally cannot make: that policy counts every
reject alike, so a lane whose rejects all ask for
more coverage or tighter scope reads the same as a
lane whose rejects keep finding broken logic or
weakened security, while this rate isolates the
findings that mean the change itself is wrong or
dangerous. The tally runs under the same
approve/reject coverage `review_known` applies —
held merges, resolved failures and in-flight claims
alike, because the verdict judges the PR's quality
independent of its merge resolution — while a
reject whose review recorded no usable reason list
has unknown defect severity and contributes
nothing, never a guessed clean finding, exactly as
an unjudged outcome contributes nothing. The share
is correlational cohort evidence, never a causal
claim: it reflects per-lane model, prompt and
task-mix differences as much as lane choice. A lane
is evidenced only when at least `minSupport` (3) of
its cohort outcomes carry a determinable defect
status; lanes below that bar stay unranked, and the
policy reports `insufficient_support`
(`no_review_defect_evidence`) when no eligible lane
reaches the bar, never a guessed pick. The lowest
recorded share wins — a lane whose judged work
keeps drawing defect-citing rejects is the worse
bet even when its overall accept rate looks
ordinary — live keeps ties, and a disagreement
means an evidenced lane strictly recorded a lower
defect share than the live lane's. Its evidence is
the outcome fold the sync already reads, so
`route-shadow-eval-sync` evaluates it beside
`class-failure-avoidance` on every request — no
separate journal — and `phm route shadow eval
--policy review-defect-rate` runs the same
comparison by hand. Each record's `lane_stats`
entries also carry
`review_defect_known`/`review_defect_rate` for
every policy, so the per-lane defect-reject evidence
rides the journal whatever pick the record names.

A forty-first registered policy,
`skip-decline-rate`, ranks the same eligible
candidates by the recorded standing skip-gate
decline share over each lane's
decline-evidenced cohort outcomes in this
(repo, work_class) — `skipped === true` over the
outcomes whose retained window recorded a decline
verdict (`skipped` non-null: the standing decline
itself, or a recorded decline a later dispatch
superseded to `false`). This is the launch-churn
signal the merge, finish, exit and wait tallies
structurally cannot see: a job the empty gate or
precheck declined and nothing ever dispatched again
never ran — it resolves no merge verdict and no
finish row, so every delivery-conditioned policy
reads it as absence rather than waste — while a
superseded decline did launch and reads like any
other run. The tally runs over every member
outcome under the same coverage the sibling
launch-verdict fields apply — held merges, resolved
failures and in-flight claims alike, because the
decline is recorded on the job at its launch
decision, before any merge resolution — while an
outcome whose retained window recorded no decline
(never evaluated by the gate, only dry-run
receipts, or evidence that aged out) contributes
nothing, never a guessed declined or clean launch.
The share is correlational cohort evidence, never
a causal claim: it reflects per-lane task mix
(which cohorts draw already-done or repeat work
the gate proves empty) as much as lane choice.
skip-decline-outcomes.ts already folds the same
standing verdicts per reason over the retained
window for `phm router outcomes`, and the
empty-gate backlog turns recurring declines into
queue items over the raw receipts; nothing routes
on them per lane. A lane is evidenced only when at
least `minSupport` (3) of its cohort outcomes
carry a recorded decline verdict; lanes below that
bar stay unranked, and the policy reports
`insufficient_support` (`no_skip_decline_evidence`)
when no eligible lane reaches the bar, never a
guessed pick. The lowest recorded share wins — a
lane whose declines keep standing starves more of
its routed work than one whose declines resolve
into launches — live keeps ties, and a
disagreement means an evidenced lane strictly
undercut the live lane's recorded standing-decline
share. Its evidence is the outcome fold the sync
already reads, so `route-shadow-eval-sync`
evaluates it beside `class-failure-avoidance` on
every request — no separate journal — and `phm
route shadow eval --policy skip-decline-rate` runs
the same comparison by hand. Each record's
`lane_stats` entries also carry
`skip_decline_known`/`skip_decline_rate` for every
policy, so the per-lane decline evidence rides the
journal whatever pick the record names.

A forty-second registered policy,
`defer-rate`, ranks the same eligible
candidates by the recorded standing
keep-queued share over each lane's
defer-evidenced cohort outcomes in this
(repo, work_class) — `deferred === true`
over the outcomes whose retained window
recorded a keep-queued launch verdict
(`deferred` non-null: the standing hold
itself — dispatchd's `dispatch_deferred`
duplicate-request/active-attempt,
`recut_admission` defer or
`precheck_parked` bounded-retry park — or
a recorded hold a later dispatch,
decline or terminal no-op superseded to
`false`). This is the launch-churn
signal the merge, finish, exit and wait
tallies structurally cannot see: a job
the fleet's defer paths held queued and
nothing ever dispatched again never ran —
it resolves no merge verdict and no
finish row, so every delivery-conditioned
policy reads it as absence rather than
waste — while a superseded hold did
reach a newer recorded decision and
reads like any other run.
defer-outcomes.ts already folds the same
standing verdicts per recorded reason
over the retained window for `phm router
outcomes`, and the precheck-park and
ready-skip backlogs turn recurring holds
into queue items over the raw receipts;
nothing routes on them per lane. The
tally runs over every member outcome
under the same coverage the sibling
launch-verdict fields apply — held
merges, resolved failures and in-flight
claims alike, because the verdict is
recorded on the job at its launch
decision, before any merge resolution —
while an outcome whose retained window
recorded no keep-queued verdict (never
evaluated by the defer paths, only
silent keeps that write no receipt —
launch_hold waits, lane-admission
rejects, market rejections — or evidence
that aged out) contributes nothing,
never a guessed deferred or clean
launch. The share is correlational
cohort evidence, never a causal claim:
it reflects per-lane task mix (which
cohorts draw duplicate, in-flight-recut
or precheck-unready work the holds keep
queued) as much as lane choice. A lane
is evidenced only when at least
`minSupport` (3) of its cohort outcomes
carry a recorded keep-queued verdict;
lanes below that bar stay unranked, and
the policy reports `insufficient_support`
(`no_defer_evidence`) when no eligible
lane reaches the bar, never a guessed
pick. The lowest recorded share wins —
a lane whose holds keep standing
starves more of its routed work than one
whose holds resolve into launches —
live keeps ties, and a disagreement
means an evidenced lane strictly
undercut the live lane's recorded
standing-hold share. Its evidence is
the outcome fold the sync already
reads, so `route-shadow-eval-sync`
evaluates it beside
`class-failure-avoidance` on every
request — no separate journal — and
`phm route shadow eval --policy
defer-rate` runs the same comparison by
hand. Each record's `lane_stats` entries
also carry `defer_known`/`defer_rate`
for every policy, so the per-lane
keep-queued evidence rides the journal
whatever pick the record names.

A forty-third registered policy,
`preferred-lane-keep-rate`, ranks the
same eligible candidates by the recorded
hint-keep share over each lane's
preferred-evidenced cohort outcomes in
this (repo, work_class) —
`chosen_lane === preferred_lane` over
the outcomes whose newest work-market
`route_decision` recorded the lane as
the job's declared `preferred_lane`,
jobs that never launched included. This
is the market hint-fidelity surface
every realized-outcome policy
structurally cannot see: a lane whose
declared hints the market keeps routing
around — the `preferred_lane_fallback`/
`resource_fit`/`unknown_preference`
override reasons and the saturated,
quota and hysteresis walls behind them —
reads a low keep rate while its
realized record only shows the work
that landed, and work that never
dispatched at all carries no realized
outcome for any sibling tally to count.
The tally is decision-side evidence
keyed on the lane id the market named
as preferred — the sibling
market-refusal-rate policy measures the
refused lane's could-not-take codes
over market-evaluated outcomes; this
measures whether the market honored
the declared hint at all, a different
recorded surface of the same
`route_decision` rows. An outcome whose
newest decision carried an open hint
(`preferred_lane` null — work_market.py
records null for an unhinted spec)
contributes nothing: unknown hint
fidelity is never scored. The share is
correlational cohort evidence, never a
causal claim — it reflects live market
state and per-lane capacity at decision
time as much as lane fitness. A lane
is evidenced only when at least
`minSupport` (3) of its cohort outcomes
carry a recorded `preferred_lane`
naming it; lanes below that bar stay
unranked, and the policy reports
`insufficient_support`
(`no_preferred_keep_evidence`) when no
eligible lane reaches the bar, never a
guessed pick. The highest recorded
share wins — a lane the market keeps
honoring hints for is the better bet
for hinted work than one whose
preferences it keeps routing around —
live keeps ties, and a disagreement
means an evidenced lane strictly
recorded a higher keep share than the
live lane's. Its evidence is the
outcome fold the sync already reads,
so `route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance` on
every request — no separate journal —
and `phm route shadow eval --policy
preferred-lane-keep-rate` runs the
same comparison by hand. Each record's
`lane_stats` entries also carry
`preferred_known`/`preferred_keep_rate`
for every policy, so the per-lane
hint-fidelity evidence rides the
journal whatever pick the record names.

A forty-fourth registered policy,
`usage-coverage`, ranks the same
eligible candidates by the recorded
token-capture share over each lane's
usage-evidenced cohort outcomes in
this (repo, work_class) — a standing
measured `tokens_total` over the
outcomes whose retained window
recorded any trace of the finish
row's usage block (`usage_source`,
`usage_missing` or the total
itself). This is the per-lane
usage-evidence completeness the cost
and token policies structurally
cannot see: tokens-per-merge,
cost-per-merge and
modeled-cost-per-merge each average
over their own `*_known` subsets,
so a lane whose finishes
systematically leave the token total
unknowable posts the same clean mean
over a much thinner evidence base
while a fully measured lane posts it
over every outcome — the mean alone
cannot tell measured-cheap from
mostly-unmeasured, and nothing else
in the shadow eval distinguishes a
lane whose economics are measurable
from one whose usage capture is
broken. usage-provenance-outcomes.ts
already folds the same standing
labels per (kind, label) over the
retained window for `phm router
outcomes`, and the usage-gaps report
block plus usage-gap-backlog turn
recurring capture holes into queue
items fleet-wide; nothing ranks lanes
on capture completeness. An outcome
whose retained window recorded no
usage trace — never finished inside
the window, only pre-field rows, or
evidence that aged out — contributes
nothing: unknown stays unknown, never
a guessed measured or unmeasured job.
The share is correlational cohort
evidence, never a causal claim — it
reflects the lane's finish-dialect
usage coverage (which measurement
path its jobs' finish rows reach:
devin-sessions-db, claude-result-
json, tokens-line) as much as lane
choice, and a fleet-wide ledger or
dispatcher change that drops usage
labels hits every lane alike. A lane
is evidenced only when at least
`minSupport` (3) of its cohort
outcomes carry a recorded usage
trace; lanes below that bar stay
unranked, and the policy reports
`insufficient_support`
(`no_usage_evidence`) when no
eligible lane reaches the bar, never
a guessed pick. The highest recorded
share wins — a lane whose usage the
fleet actually measures gives the
cost policies real evidence to rank
on — live keeps ties, and a
disagreement means an evidenced lane
strictly recorded a higher capture
share than the live lane's. Its
evidence is the outcome fold the sync
already reads, so
`route-shadow-eval-sync` evaluates it
beside `class-failure-avoidance` on
every request — no separate journal —
and `phm route shadow eval --policy
usage-coverage` runs the same
comparison by hand. Each record's
`lane_stats` entries also carry
`usage_known`/`usage_coverage` for
every policy, so the per-lane
usage-capture evidence rides the
journal whatever pick the record
names.

A forty-fifth registered policy,
`already-done-rate`, ranks the same
eligible candidates by the recorded
already-on-master share over each
lane's dupcheck-evidenced cohort
outcomes in this (repo, work_class)
— a standing `skip` gate decision or
a recorded `already_done` outcome
tag over the outcomes whose retained
window carries any dupcheck-gate
decision or post-hoc tag
(`dupcheck_action`/`dupcheck_tag`).
This is the per-lane redundant-work
surface every realized-outcome
policy structurally cannot see: a
job the fleet's own
already-on-master check proved or
confirmed redundant resolves no
merge verdict, no finish row and no
exit status, so every
delivery- and run-conditioned tally
reads it as absence rather than
waste, while the queue-churn
tallies (skip-decline-rate,
defer-rate) only see the declines
that never launched and cannot
distinguish a declined already-done
job from any other empty-gate
decline. dupcheck-gate.ts writes
the `queue.dupcheck-event.v1`
decisions and `recordDupcheckOutcomes`
appends the `already_done` outcome
tags to `metrics/dupcheck.jsonl`,
and the outcome fold joins them
onto each outcome as
`dupcheck_action`/`dupcheck_confidence`/
`dupcheck_tag`; nothing ranks lanes
on them. An outcome whose retained
window recorded no dupcheck
decision or tag — the gate never
ran on the job, only rows that aged
out of the retained dupcheck tail,
or a malformed receipt —
contributes nothing: unknown stays
unknown, never a guessed redundant
or clean launch. A `warn` or
`launch` decision with no
`already_done` tag is
suspected-or-clean work that
produced a real outcome — evidence,
never a hit. The share is
correlational cohort evidence,
never a causal claim — it reflects
per-lane task mix (which cohorts
draw already-on-master or repeat
work the check catches) as much as
lane choice, and a fleet-wide
stale-queue or dedupe episode hits
every lane alike. A lane is
evidenced only when at least
`minSupport` (3) of its cohort
outcomes carry recorded dupcheck
evidence; lanes below that bar stay
unranked, and the policy reports
`insufficient_support`
(`no_dupcheck_evidence`) when no
eligible lane reaches the bar,
never a guessed pick. The lowest
recorded share wins — a lane whose
routed work keeps proving
already-on-master starves more of
its dispatch budget on redundant
changes than one whose check
evidence stays clean — live keeps
ties, and a disagreement means an
evidenced lane strictly undercut
the live lane's recorded
already-done share. Its evidence is
the outcome fold the sync already
reads, so `route-shadow-eval-sync`
evaluates it beside
`class-failure-avoidance` on every
request — no separate journal — and
`phm route shadow eval --policy
already-done-rate` runs the same
comparison by hand. Each record's
`lane_stats` entries also carry
`dupcheck_known`/`already_done_rate`
for every policy, so the per-lane
redundant-work evidence rides the
journal whatever pick the record
names.

A forty-sixth registered policy,
`repeat-task-rate`, ranks the same
eligible candidates by the recorded
redundant-repeat share over each
lane's task-identified cohort
outcomes in this (repo, work_class)
— the share of `task_hash`-carrying
outcomes that sat inside an attempt
identity carried by two or more
cohort outcomes where at least one
member held a merge, excluding
members that themselves held it.
dispatchd's `claim_identity` stamps
`attempt_identity`
(`task_hash`/`prompt_hash`/`base_sha`/
`rebase_hash`) on `claim` and
`skipped_empty` rows and the outcome
fold joins them onto each outcome;
`task_hash` is the sha256 of the
normalized task text — job id,
scheduling attrs, case and
whitespace excluded — so a re-cut
under a new job id or a re-route to
another lane keeps the same
identity. This is the post-launch
duplicate-work surface every
realized-outcome policy
structurally cannot see: a job that
re-ran or raced work another
attempt already delivered reads the
same clean merge, failure or
pending tally as first-run work —
the merge verdict records what this
job produced, never that the same
normalized task already ran —
while the already-done tally only
sees the runs the dupcheck gate
caught and the queue-churn tallies
only see the declines that never
launched; a confirmed re-run that
failed, stayed in flight, or
slipped the check hides inside all
of them. The identity join is
cohort-wide — members on any lane,
or none, count toward whether the
hash was multiply run — but the
per-lane credit only ever lands on
the lane that executed the outcome,
so a lane is never blamed for
another lane's repeat. An identity
whose every member failed or stayed
unresolved is a retry chain the
machinery worked — evidence, never
a hit; only non-delivering members
of identities where a sibling held
a merge count, and a held merge
itself is never the redundant run
— which attempt was the duplicate
is unknowable without ordering
evidence. An outcome whose retained
row carries no `task_hash`
contributes nothing: unknown
identity is never scored (batch
members' rows carry no identity
spread, so batch-claimed jobs read
null by design — a recorded floor,
never a guessed identity). The
share is correlational cohort
evidence, never a causal claim —
it reflects per-lane task mix
(which cohorts draw recut, retried
or racing work) as much as lane
choice, and a fleet-wide
duplication episode hits every
lane alike. A lane is evidenced
only when at least `minSupport` (3)
of its cohort outcomes carry a
recorded `task_hash`; lanes below
that bar stay unranked, and the
policy reports `insufficient_support`
(`no_task_identity_evidence`) when
no eligible lane reaches the bar,
never a guessed pick. The lowest
recorded share wins — a lane whose
routed work keeps re-running
delivered tasks starves more of its
dispatch budget on duplicate spend
than one whose identified outcomes
stay first-run — live keeps ties,
and a disagreement means an
evidenced lane strictly undercut
the live lane's recorded repeat
share. Its evidence is the outcome
fold the sync already reads, so
`route-shadow-eval-sync` evaluates
it beside `class-failure-avoidance`
on every request — no separate
journal — and `phm route shadow eval
--policy repeat-task-rate` runs the
same comparison by hand. Each
record's `lane_stats` entries also
carry `repeat_known`/`repeat_rate`
for every policy, so the per-lane
redundant-repeat evidence rides the
journal whatever pick the record
names.

A forty-seventh registered policy,
`failure-class-coverage`, ranks the
same eligible candidates by the
recorded failure-attribution share
over each lane's
classifiable-failure cohort outcomes
in this (repo, work_class) —
`failure_class`-carrying outcomes
over the outcomes whose recorded
verdicts made a classification
owed. The owed set is exactly the
surfaces the producer contract
always labels: a finish row's
`empty_class` resolved to the
producer's classified-empty `error`
or `unknown` kinds — the two kinds
`classify_empty_failure` labels
unconditionally (`agent_exit_nonzero`,
`exit_status_missing` and the
provider, sandbox and tool-missing
families) — or a standing
`launch_failed` `give_up` whose
recorded bounded `reason`
(`launch_fail_reason` non-null) is
the same label `failure_class`
joins. This is the per-lane
failure-diagnosis completeness
every realized-outcome policy
structurally cannot see: merge
rate, failure rate, exit health,
launch churn and the wait/cost
family all score a dead job the
same whether the fleet recorded
WHY it died or not — a lane whose
classifiable failures systematically
arrive with no joined
`failure_class` posts the same
tallies over evidence no audit can
decompose into provider walls,
agent errors, timeouts or capture
gaps, while a fully attributed
lane's identical `failure_rate` is
diagnosable down to the recorded
cause. The outcome fold already
joins the label — the finish row's
`failure_class`/`failure_reason`/
`pool_error` precedence and the
`give_up` reason — and the tune
cohort's non-held `failure_classes`
tally plus weight-proposals'
`unknown_failure_classes`
diagnostic already publish the same
per-cohort tallies as advisory
context; nothing ranks lanes on
attribution coverage. Surfaces
the outcome fields cannot prove
owed — a non-empty finish's
`pool_error` label, the devin
pool's nonzero-exit
`failure_class`, and pre-field
finish rows whose `empty_class`
never resolved — stay out of the
denominator rather than guessed
at: unknown stays unknown. The
share is correlational cohort
evidence, never a causal claim —
it reflects the lane's
finish/launch dialect coverage
(which producers stamp
`failure_reason`, `pool_error` and
`give_up` reasons onto the rows
the lane's jobs produce) as much
as lane choice, and a fleet-wide
dispatcher or ledger change that
drops the labels hits every lane
alike. A lane is evidenced only
when at least `minSupport` (3) of
its cohort outcomes carry
classifiable-failure evidence;
lanes below that bar stay
unranked, and the policy reports
`insufficient_support`
(`no_failure_class_evidence`) when
no eligible lane reaches the bar,
never a guessed pick. The highest
recorded share wins — a lane
whose failures the fleet can
actually explain gives every
sibling policy's verdicts on it an
actionable cause to route
around — live keeps ties, and a
disagreement means an evidenced
lane strictly recorded a higher
attribution share than the live
lane's. Its evidence is the
outcome fold the sync already
reads, so `route-shadow-eval-sync`
evaluates it beside
`class-failure-avoidance` on every
request — no separate journal —
and `phm route shadow eval
--policy failure-class-coverage`
runs the same comparison by hand.
Each record's `lane_stats` entries
also carry
`failure_class_known`/
`failure_class_coverage` for every
policy, so the per-lane
failure-attribution evidence rides
the journal whatever pick the
record names.

A forty-eighth registered policy,
`merge-conflict-rate`, ranks the
same eligible candidates by the
recorded merge-conflict share
over each lane's queue-observed
cohort outcomes in this (repo,
work_class) — outcomes whose
standing `merge_queue` record
carries conflict evidence: a
`'conflict'` member of
`blocked_reasons` or `conflicts > 0`
— over `merge_queue_known`, the
same coverage `merge-queue-friction`
divides by. This is the collision
slice merge-queue-friction
structurally cannot isolate: that
policy counts every recorded
friction kind alike — a 'conflict'
blocked reason or conflict event
row reads the same there as a
review block, a required-check
failure, a merge retry or a recut
request — while this measures only
the friction where the standing
PR's diff collided with the
default branch, the slice most
attributable to what the lane's
work touched (diff scope, base
freshness, rebase behavior) rather
than to queue process. The tally
runs over every queue-observed
member outcome like the sibling
evidence fields — held merges,
resolved failures and in-flight
claims alike — because the
receipts are recorded on the PR
regardless of the job's merge
resolution; a conflicted-then-
merged PR still burned the
collision the merge verdict cannot
see. An outcome with no joined
queue record contributes nothing:
unknown queue behavior is never
scored as clean or conflicted.
The share is correlational cohort
evidence, never a causal claim —
conflicts reflect master movement
and diff scope as much as lane
choice, and a repo-wide conflict
wave hits every lane alike. A lane
is evidenced only when at least
`minSupport` (3) of its cohort
outcomes carry recorded
merge-queue evidence — the same
bar merge-queue-friction applies,
since the two rates share the
denominator; lanes below that bar
stay unranked, and the policy
reports `insufficient_support`
(`no_merge_conflict_evidence`)
when no eligible lane reaches the
bar, never a guessed pick. The
lowest recorded share wins — a
lane whose PRs keep colliding with
master is the worse bet even when
its total friction rate looks
ordinary — live keeps ties, and a
disagreement means an evidenced
lane strictly recorded a lower
conflict share than the live
lane's. Its evidence is the
outcome fold the sync already
reads, so `route-shadow-eval-sync`
evaluates it beside
`merge-queue-friction` on every
request — no separate journal —
and `phm route shadow eval
--policy merge-conflict-rate`
runs the same comparison by hand.
Each record's `lane_stats` entries
also carry `merge_conflict_rate`
— divided by the same
`merge_queue_known` coverage
`merge_queue_friction_rate`
reports, so the two figures read
on one denominator — for every
policy, so the per-lane
merge-collision evidence rides
the journal whatever pick the
record names.

A forty-ninth registered policy,
`acus-per-merge`, ranks the
same eligible candidates by the
mean recorded `acus` over each
lane's held merges in this (repo,
work_class) cohort — the billed
ACU spend per delivered merge,
the only cost figure subscription
lanes record in a billed unit:
the Devin lane's sessions.db
`total_acu_cost` per job,
stamped onto the jobs.jsonl rows
the outcome fold joins. This is
the billed-unit objective the
cost family cannot answer for
that lane: `cost_usd` is the
metered-lane billed figure
subscription finish rows never
carry, `modeled_cost_usd` the
ops-side estimate rather than a
billed figure, and
`pool_pct_used` a percentage
point of plan allowance —
`acus` is the Devin lane's own
billed consumption unit, a
different unit than all of them
that never sums or averages with
them, so the policy ranks only
lanes whose held merges actually
recorded the figure. Held-merge
conditioning keeps failed and
unresolved work's spend out of
the mean, and the figure honestly
stays absent where no `acus` was
recorded — every non-devin
lane's rows carry null by
contract, a devin job whose
sessions.db lookup found no
session or no `total_acu_cost`
contributes nothing, and a
pre-field row contributes
nothing: unknown spend is never
scored as cheap or expensive,
and a lane is never compared
across units. The mean is
correlational cohort evidence,
never a causal claim — it
reflects per-lane model, prompt
and task-mix differences as much
as lane choice, and a fleet-wide
ACU price or plan change hits
every lane alike. A lane is
evidenced only when at least
`minSupport` (3) of its held
merges recorded `acus`; lanes
below that bar stay unranked, and
the policy reports
`insufficient_support`
(`no_acus_evidence`) when no
eligible lane reaches the bar,
never a guessed pick. The
lowest recorded mean wins, live
keeps ties, and a disagreement
means an evidenced lane strictly
undercut the live lane's
recorded ACU merge cost. Its
evidence is the outcome fold the
sync already reads, so
`route-shadow-eval-sync`
evaluates it beside
`cost-per-merge` on every
request — no separate journal —
and `phm route shadow eval
--policy acus-per-merge` runs
the same comparison by hand.
Each record's `lane_stats`
entries also carry
`acus_known` and
`acus_per_merged` for every
policy, so the per-lane billed
ACU evidence rides the journal
whatever pick the record names.

A fiftieth registered policy,
`merge-check-failure-rate`,
ranks the same eligible
candidates by the recorded
merge-check-failure share over
each lane's queue-observed
cohort outcomes in this (repo,
work_class) — outcomes whose
standing `merge_queue` record
carries at least one failed
check observation
(`check_failures > 0`, the
producer's own count of
`check_observed` rows whose
conclusion is `failure`,
required and unrelated check
failures alike) — over
`merge_queue_known`, the same
coverage `merge-queue-friction`
divides by. This is the
check-failure slice
merge-queue-friction
structurally cannot isolate:
that policy counts every
recorded friction kind alike —
a failed check observation
reads the same there as a
review block, a conflict, a
merge retry or a recut request —
while this measures only the
friction where the merge
queue's own observer recorded
a check verdict of failure on
the standing PR's heads, the
slice most attributable to
whether the lane's work passes
the repo's checks.
`ci-first-pass` scores the
job's own recorded CI verdict
while this reads the queue-side
observation record — re-run
heads, unrelated checks and
post-review pushes the
job-level verdict never sees.
The `required_checks` blocked
reason stays out of the tally:
it can record pending checks
still running, never a failed
verdict, so only the observed
failure conclusion marks it.
The tally runs over every
queue-observed member outcome
like the sibling evidence
fields — held merges, resolved
failures and in-flight claims
alike — because the receipts
are recorded on the PR
regardless of the job's merge
resolution; a
failed-check-then-merged PR
still burned the CI cycle the
merge verdict cannot see. An
outcome with no joined queue
record contributes nothing:
unknown queue behavior is
never scored as clean or
check-failed. The share is
correlational cohort evidence,
never a causal claim — check
failures reflect suite
flakiness and repo state as
much as lane choice, and a
repo-wide CI outage hits
every lane alike. A lane is
evidenced only when at least
`minSupport` (3) of its cohort
outcomes carry recorded
merge-queue evidence — the same
bar merge-queue-friction
applies, since the two rates
share the denominator; lanes
below that bar stay unranked,
and the policy reports
`insufficient_support`
(`no_merge_check_failure_evidence`)
when no eligible lane reaches
the bar, never a guessed pick.
The lowest recorded share
wins — a lane whose PRs keep
failing recorded checks is the
worse bet even when its total
friction rate looks ordinary —
live keeps ties, and a
disagreement means an
evidenced lane strictly
recorded a lower check-failure
share than the live lane's. Its
evidence is the outcome fold
the sync already reads, so
`route-shadow-eval-sync`
evaluates it beside
`merge-queue-friction` on
every request — no separate
journal — and `phm route shadow
eval --policy
merge-check-failure-rate` runs
the same comparison by hand.
Each record's `lane_stats`
entries also carry
`merge_check_failure_rate` —
divided by the same
`merge_queue_known` coverage
`merge_queue_friction_rate`
reports, so the two figures
read on one denominator — for
every policy, so the per-lane
merge-check-failure evidence
rides the journal whatever
pick the record names.

A fifty-first registered policy,
`merge-recut-rate`, ranks the
same eligible candidates by the
recorded merge-recut share over
each lane's queue-observed
cohort outcomes in this (repo,
work_class) — outcomes whose
standing `merge_queue` record
carries at least one recut
request (`recuts > 0`, the
recorded `recut_requested` rows)
— over `merge_queue_known`, the
same coverage `merge-queue-friction`
divides by. This is the redo
slice merge-queue-friction
structurally cannot isolate:
that policy counts every
recorded friction kind alike —
a recut request reads the same
there as a review block, a
conflict, a failed check or a
merge retry — while
`merge-conflict-rate` counts
every recorded collision alike,
including conflicts the queue
resolved without asking for
fresh work. This measures
only the friction where the
merge machinery judged the
standing PR's head unable to
merge and recorded a recut
request — the strongest
recorded "this work could not
land as written" verdict the
merge-events ledger carries,
the slice most attributable to
whether the lane's diff scope
and base freshness survive
queue review. The tally runs
over every queue-observed
member outcome like the
sibling evidence fields —
held merges, resolved
failures and in-flight claims
alike — because the receipts
are recorded on the PR
regardless of the job's merge
resolution; a
recut-then-merged PR still
burned the redo cycle the
merge verdict cannot see. An
outcome with no joined queue
record contributes nothing:
unknown queue behavior is
never scored as clean or
recut. The share is
correlational cohort evidence,
never a causal claim — recuts
reflect master movement and
diff scope as much as lane
choice, and a repo-wide
conflict wave that forced
recuts on every lane's PRs
alike hits every lane alike.
A lane is evidenced only when
at least `minSupport` (3) of
its cohort outcomes carry
recorded merge-queue evidence —
the same bar
merge-queue-friction applies,
since the rate shares its
denominator; lanes below that
bar stay unranked, and the
policy reports
`insufficient_support`
(`no_merge_recut_evidence`)
when no eligible lane reaches
the bar, never a guessed pick.
The lowest recorded share
wins — a lane whose PRs keep
drawing recut requests is the
worse bet even when its total
friction rate or collision
share looks ordinary — live
keeps ties, and a disagreement
means an evidenced lane
strictly recorded a lower
recut share than the live
lane's. Its evidence is the
outcome fold the sync already
reads, so
`route-shadow-eval-sync`
evaluates it beside
`merge-check-failure-rate` on
every request — no separate
journal — and `phm route shadow
eval --policy merge-recut-rate`
runs the same comparison by
hand. Each record's
`lane_stats` entries also
carry `merge_recut_rate` —
divided by the same
`merge_queue_known` coverage
`merge_queue_friction_rate`
reports, so the figures read
on one denominator — for every
policy, so the per-lane
merge-recut evidence rides the
journal whatever pick the
record names.

A fifty-second registered
policy, `hint-execution-rate`,
ranks the same eligible
candidates by the recorded
hint-execution share over
each lane's hinted-and-
executed cohort outcomes in
this (repo, work_class) —
`o.lane === market_preferred`
over the outcomes whose
newest work-market
route_decision named the lane
as the job's declared
`preferred_lane` AND which
carry a recorded claim and a
standing execution lane. This
is the launch-side sibling of
`preferred-lane-keep-rate`:
that policy measures whether
the market's `chosen_lane`
honored the hint when it
decided (decision-side
evidence, unlaunched jobs
included); this measures
whether the fleet's recorded
execution lane honored it
after dispatch resolved — the
`batch_session` moves,
launch-time
`preferred_lane_fallback`s
and hysteresis releases
between the route_decision
and the claim that the
decision row structurally
cannot see. A hinted job
that never dispatched (no
recorded claim or no
standing execution lane)
contributes nothing:
execution fidelity is a
launch-side measure and
unknown execution is never
scored as kept or
overridden. The share is
correlational cohort
evidence, never a causal
claim — it reflects live
market state and per-lane
capacity at claim time as
much as lane fitness. A lane
is evidenced only when at
least `minSupport` (3) of
its cohort outcomes carry a
recorded hinted-and-executed
verdict; lanes below that
bar stay unranked, and the
policy reports
`insufficient_support`
(`no_hint_execution_evidence`)
when no eligible lane reaches
the bar, never a guessed
pick. The highest recorded
share wins — a lane the fleet
keeps executing hinted work
on is the better bet for
hinted work than one whose
preferences keep landing on
other lanes — live keeps
ties, and a disagreement
means an evidenced lane
strictly recorded a higher
execution-keep share than
the live lane's. Its evidence
is the outcome fold the sync
already reads, so
`route-shadow-eval-sync`
evaluates it beside
`preferred-lane-keep-rate` on
every request — no separate
journal — and `phm route shadow
eval --policy hint-execution-rate`
runs the same comparison by
hand. Each record's
`lane_stats` entries also
carry `hint_exec_known` and
`hint_exec_rate` — the
hinted-and-executed evidence
count and the
execution-keep share — for
every policy, so the per-lane
hint-execution evidence rides
the journal whatever pick
the record names.

A fifty-third registered
policy, `merge-retry-rate`,
ranks the same eligible
candidates by the recorded
merge-retry share over each
lane's queue-observed
cohort outcomes in this
(repo, work_class) —
outcomes whose standing
`merge_queue` record
carries merge-retry
evidence: at least one
recorded `retry_requested`
row (`retries > 0`, the
fleet merge-retry pass's
re-arm request for a
dropped auto-merge) or a
recorded `retry_failed`
row (`retry_failures > 0`,
a submitted re-arm that
failed) — over
`merge_queue_known`, the
same coverage
`merge-queue-friction`
divides by. This is the
retry slice
merge-queue-friction
structurally cannot
isolate: that policy
counts every recorded
friction kind alike — a
retry request reads the
same there as a review
block, a conflict, a
failed check or a recut
request — while
`merge-conflict-rate`
counts every recorded
collision alike,
`merge-check-failure-rate`
every failed check and
`merge-recut-rate` every
recut request. This
measures only the
friction where the
queue's retry machinery
engaged — the slice most
attributable to whether
the lane's PRs keep their
auto-merge armed through
queue review. Either
receipt marks the outcome:
the two record different
producer rows (a re-arm
request versus a failed
submission), so a PR can
carry one without the
other and the union is
the honest retry evidence.
The tally runs over every
queue-observed member
outcome like the sibling
evidence fields — held
merges, resolved failures
and in-flight claims
alike — because the
receipts are recorded on
the PR regardless of the
job's merge resolution; a
retried-then-merged PR
still burned the stall the
merge verdict cannot see.
An outcome with no joined
queue record contributes
nothing: unknown queue
behavior is never scored
as clean or retried. The
share is correlational
cohort evidence, never a
causal claim — retries
reflect queue timing and
transient merge-state
races as much as lane
choice, and a repo-wide
queue stall hits every
lane alike. A lane is
evidenced only when at
least `minSupport` (3) of
its cohort outcomes carry
recorded merge-queue
evidence — the same bar
merge-queue-friction
applies, since the rate
shares its denominator;
lanes below that bar stay
unranked, and the policy
reports
`insufficient_support`
(`no_merge_retry_evidence`)
when no eligible lane
reaches the bar, never a
guessed pick. The lowest
recorded share wins — a
lane whose PRs keep
drawing retry requests is
the worse bet even when
its total friction or
collision share looks
ordinary — live keeps
ties, and a disagreement
means an evidenced lane
strictly recorded a lower
retry share than the live
lane's. Its evidence is
the outcome fold the sync
already reads, so
`route-shadow-eval-sync`
evaluates it beside
`hint-execution-rate` on
every request — no
separate journal — and
`phm route shadow eval
--policy merge-retry-rate`
runs the same comparison
by hand. Each record's
`lane_stats` entries also
carry `merge_retry_rate` —
divided by the same
`merge_queue_known`
coverage
`merge_queue_friction_rate`
reports, so the figures
read on one denominator —
for every policy, so the
per-lane merge-retry
evidence rides the
journal whatever pick the
record names.

A fifty-fourth registered
policy, `merge-review-block-rate`,
ranks the same eligible
candidates by the recorded
merge-review-block share over
each lane's queue-observed
cohort outcomes in this
(repo, work_class) —
outcomes whose standing
`merge_queue` record carries
a recorded `'review'`
member of `blocked_reasons`
(the merge queue's own
reviewDecision block:
CHANGES_REQUESTED or
REVIEW_REQUIRED at
observation time) — over
`merge_queue_known`, the
same coverage
`merge-queue-friction`
divides by. This is the
review-gate slice
merge-queue-friction
structurally cannot isolate:
that policy counts every
recorded friction kind
alike — a review block
reads the same there as a
queue wait, a
required-checks or conflict
block, a failed check, a
retry or a recut request —
while `merge-conflict-rate`
counts every recorded
collision alike,
`merge-check-failure-rate`
every observed check
failure and
`merge-retry-rate` every
retry receipt. This
measures only the friction
where the queue's review
gate held the standing PR —
the slice most attributable
to whether the lane's work
satisfies the repo's review
decision. The blocked
reason rides the producer's
closed vocabulary, so a
fresh block and a block
still standing at the next
observation mark the
outcome the same way. The
tally runs over every
queue-observed member
outcome like the sibling
evidence fields — held
merges, resolved failures
and in-flight claims alike
— because the receipt is
recorded on the PR
regardless of the job's
merge resolution; a
review-blocked-then-merged
PR still burned the stall
the merge verdict cannot
see. An outcome with no
joined queue record
contributes nothing:
unknown queue behavior is
never scored as clean or
review-blocked. The share
is correlational cohort
evidence, never a causal
claim — review blocks
reflect reviewer
availability and repo
review policy as much as
lane choice, and a
repo-wide review backlog
hits every lane alike. A
lane is evidenced only when
at least `minSupport` (3)
of its cohort outcomes carry
recorded merge-queue
evidence — the same bar
merge-queue-friction
applies, since the rate
shares its denominator;
lanes below that bar stay
unranked, and the policy
reports
`insufficient_support`
(`no_merge_review_block_evidence`)
when no eligible lane
reaches the bar, never a
guessed pick. The lowest
recorded share wins — a
lane whose PRs keep
drawing review blocks is
the worse bet even when
its total friction or
collision rate looks
ordinary — live keeps
ties, and a disagreement
means an evidenced lane
strictly recorded a lower
review-block share than
the live lane's. Its
evidence is the outcome
fold the sync already
reads, so
`route-shadow-eval-sync`
evaluates it beside
`merge-retry-rate` on
every request — no
separate journal — and
`phm route shadow eval
--policy merge-review-block-rate`
runs the same comparison
by hand. Each record's
`lane_stats` entries also
carry `merge_review_block_rate`
— divided by the same
`merge_queue_known`
coverage
`merge_queue_friction_rate`
reports, so the figures
read on one denominator —
for every policy, so the
per-lane merge-review-block
evidence rides the
journal whatever pick the
record names.

A fifty-fifth registered
policy, `review-unjudged-rate`,
ranks the same eligible
candidates by the recorded
review non-verdict share over
each lane's review-evidenced
cohort outcomes in this
(repo, work_class) —
outcomes whose standing pull
request's newest recorded
cross-model review verdict
was a producer non-verdict
(`failed`: the reviewer
could not run; `skipped`:
the change escalated before
a model was asked) — over
`review_unjudged_known`,
every outcome whose standing
PR carries any recorded
verdict, approve, reject,
failed or skipped alike.
This is the review-pipeline
coverage signal the
verdict-conditioned policies
structurally cannot see:
`review-acceptance` and
`review-defect-rate` both
divide by approve/reject
rows only, so a lane whose
PRs keep drawing failed or
skipped reviews reads an
ordinary accept rate and
defect share over the
judged subset while most of
its work never reached a
verdict at all. The tally
runs over every
review-evidenced member
outcome like the sibling
evidence fields — held
merges, resolved failures
and in-flight claims alike
— because the review record
is written on the PR
regardless of the job's
merge resolution; an outcome
whose standing PR carries no
recorded review row
contributes nothing: unknown
review coverage is never
scored as judged or
unjudged. The share is
correlational cohort
evidence, never a causal
claim — failed/skipped rows
mix reviewer-infrastructure
gaps with changes that
escalated before review, and
a fleet-wide reviewer outage
or review-policy change hits
every lane alike. A lane is
evidenced only when at least
`minSupport` (3) of its
cohort outcomes carry a
recorded review verdict —
the same bar the sibling
review policies apply to
their own denominators;
lanes below that bar stay
unranked, and the policy
reports
`insufficient_support`
(`no_review_unjudged_evidence`)
when no eligible lane
reaches the bar, never a
guessed pick. The lowest
recorded share wins — a
lane whose PRs keep failing
to reach a verdict is the
worse bet even when its
judged accept rate looks
clean — live keeps ties, and
a disagreement means an
evidenced lane strictly
recorded a lower non-verdict
share than the live lane's.
Its evidence is the outcome
fold the sync already reads,
so `route-shadow-eval-sync`
evaluates it beside
`merge-review-block-rate` on
every request — no separate
journal — and `phm route
shadow eval --policy
review-unjudged-rate` runs
the same comparison by hand.
Each record's `lane_stats`
entries also carry
`review_unjudged_known` and
`review_unjudged_rate` —
divided by the same wider
verdict coverage
`review_known`'s approve/
reject tally cannot see —
for every policy, so the
per-lane review non-verdict
evidence rides the journal
whatever pick the record
names.

A fifty-sixth registered
policy, `launch-local-failure-rate`,
ranks the same eligible
candidates by the recorded
local-infrastructure
launch-failure share over
each lane's launch-evidenced
cohort outcomes in this
(repo, work_class) —
launch_failed receipts whose
recorded `reason` names a
death of the lane's own
launch infrastructure
(`launch_timeout`,
`launch_interrupted`,
`launch_script_error`,
`local_backend_unavailable`,
`resource_exhausted`) —
over `launch_known`, the
same dispatch-evidence
coverage `launch-failure-rate`
divides by. This is the
lane-attributable slice of
launch churn the sibling
policies structurally cannot
isolate: `launch-failure-rate`
counts every classified
launch_failed receipt alike,
so a lane whose launches
keep dying on a saturated
host, a wedged local
backend or a launcher
timeout reads the same rate
as a lane whose launches die
on `provider_unavailable`
or `authentication` — and
the run-time wall policies
(`provider-wall-rate`,
`quota-wall-rate`) never see
either side of this surface,
because a launch that dies
before any run exists leaves
no autobackoff hold receipt
for them to count. The tally
runs over every launch-
evidenced member outcome
like the sibling evidence
fields — held merges,
resolved failures and
in-flight claims alike —
because the receipt records
that a classified launch
failure happened regardless
of the job's merge
resolution; an outcome whose
retained window carries
neither a claim nor a
launch_failed receipt
contributes nothing: unknown
launch behavior is never
scored as clean or locally
churned. The share is
correlational cohort
evidence, never a causal
claim — a fleet-wide
launcher regression, a
host-image fault or a shared
local-backend outage hits
every lane alike. A lane is
evidenced only when at least
`minSupport` (3) of its
cohort outcomes carry
recorded dispatch evidence —
the same bar
`launch-failure-rate`
applies to its own
denominator; lanes below
that bar stay unranked, and
the policy reports
`insufficient_support`
(`no_launch_local_failure_evidence`)
when no eligible lane
reaches the bar, never a
guessed pick. The lowest
recorded share wins — a
lane whose launches keep
dying on its own
infrastructure is the
worse bet even when its
total launch churn looks
ordinary — live keeps ties,
and a disagreement means an
evidenced lane strictly
recorded a lower local
failure share than the live
lane's. Its evidence is the
outcome fold the sync
already reads, so
`route-shadow-eval-sync`
evaluates it beside
`review-unjudged-rate` on
every request — no separate
journal — and `phm route
shadow eval --policy
launch-local-failure-rate`
runs the same comparison by
hand. Each record's
`lane_stats` entries also
carry
`launch_local_failure_rate`
— divided by the same
`launch_known` coverage
`launch_fail_rate` reports —
for every policy, so the
per-lane local launch
failure evidence rides the
journal whatever pick the
record names.

A fifty-seventh registered
policy, `diff-breadth`, ranks
the same eligible candidates
by the mean recorded
`diff_files` over each lane's
cohort outcomes in this
(repo, work_class) — the
finish row's
`job_diff_metrics` file
count for the job's final
tracked tree against its
launch base (tracked diff
paths union untracked
files, `BRIDGE_NOTES.md`
excluded), kept
newest-explicit-wins. This
is the change-dispersion
signal `diff-size`'s line
volume structurally cannot
see: two lanes can post
identical `diff_lines`
means while one spreads the
same change across several
times the files — the
conflict surface a wide
diff collides with on a
moving master, the review
spread attention divides
across more files, and the
mechanical-vs-semantic mix
breadth carries surface
only as downstream
merge-queue friction and
review load everywhere
else — while this measures
the recorded file counts
themselves, the same
`diff_lines`/`diff_files`
pair the outcome fold joins
per job, and the tune
cohort's `diff_lines_mean`/
`diff_files_mean` publish
as advisory context. The
file count stands even
where the line total stayed
unmeasurable — untracked
files leave `diff_lines`
null while `diff_files`
still records — so this
evidence base is at least
as wide as `diff-size`'s,
never narrower. The tally
runs over every member
outcome like the sibling
evidence fields — the
breadth is recorded when
the job's last finish ran,
before its merge
resolution, so a
finished-then-failed job
still counts, and a
recorded `0` — an empty
finish's measured tree —
counts as real breadth
evidence (`empty-finish-rate`
carries the waste verdict;
the policies read the same
rows differently on
purpose) — and an outcome
whose retained window
recorded no usable file
count contributes nothing,
never a guessed breadth.
Breadth is correlational
cohort evidence, never a
causal claim — it reflects
the task's shape as much as
the lane's discipline (a
wide mechanical rename is
not the same failure a
scattered semantic change
is), and a work_class
cohort's task mix is
uncontrolled. A lane is
evidenced only when at
least `minSupport` (3) of
its cohort outcomes carry
a recorded `diff_files`;
lanes below that bar stay
unranked, and the policy
reports `insufficient_support`
(`no_diff_breadth_evidence`)
when no eligible lane
reaches the bar, never a
guessed pick. The lowest
mean wins, live keeps ties,
and a disagreement means an
evidenced lane strictly
undercut the live lane's
recorded mean diff breadth.
Its evidence is the outcome
fold the sync already
reads, so
`route-shadow-eval-sync`
evaluates it beside
`launch-local-failure-rate`
on every request — no
separate journal — and
`phm route shadow eval
--policy diff-breadth` runs
the same comparison by
hand. Each record's
`lane_stats` entries also
carry `diff_files_known`/
`diff_files_mean` for every
policy, so the per-lane
change-dispersion evidence
rides the journal whatever
pick the record names.
