# Metrics and observability

Status: **Phase 1 shipped**: telemetry schema + local store
(`src/core/metrics/telemetry.ts`), PR significance/quality scoring, value
attribution, a UCB1 allocator (`scoring.ts`), and a first dashboard
(`phm metrics dashboard`). Feeds the self-improvement loop
([context-and-self-improvement.md](context-and-self-improvement.md)).

## 1. Primary metric

**Value-weighted PRs shipped to production per token**, also per second and
per dollar.

```
value(PR) = significance(PR) [0..10] × quality(PR) [0..1]
```

credited to the session that produced the merged PR only when
`deployedToProduction: true` is recorded explicitly. Missing deployment evidence
earns no shipment credit. Replayed event ids and duplicate PR merges do not
inflate usage or shipment totals. Secondary
metrics are tracked separately and never folded into the primary number:
session success rate, tool error rate, cache hit rate, wall time, disk/context
health.

## 2. Telemetry schema (v1)

Append-only JSONL at `$ASHLR_HOME/metrics/events.jsonl` (0600). Invalid event
kinds, unknown payload fields, credential-shaped values and nonfinite or
negative usage counts are refused before writing. Reads validate saved records
and ignore corrupt lines; `recordEvent` self-compacts the journal on append —
once it passes 32 MiB it is rewritten keeping the newest complete lines within
16 MiB — so rows written through it stay under the 64 MiB read bound, while a
file grown past that bound by a foreign writer still requires rotation before
reading. JSONL keeps
Phase 1 dependency-free; Phase 2 adds a DuckDB/SQLite projection with the same
columns. Every event carries attribution:

| field | |
|---|---|
| `v, id, ts` | schema version, id, ISO time |
| `sessionId, agent, model, resource, strategy, process, taskType, repo, owner` | attribution dimensions |

| `kind` | extra fields |
|---|---|
| `session.started` | none |
| `session.ended` | `outcome` (success/failure/abandoned), `wallMs` |
| `usage` | `inputTokens, outputTokens` (the recorded split, both or neither) **or** `totalTokens` (a recorded total with no split) — at least one token measure is required; `cachedTokens?, costUsd?, wallMs?` |
| `tool.called` | `tool, ok, ms?` |
| `decision` | `choice` (one of the caller's options, or `unknown`), `options` (how many), `confidence` 0..1, `ms`, `attempts`; written by `decide` / `phm decide`, never the question or context |
| `pr.opened / pr.merged / pr.reverted` | `pr: {repo, number, additions, deletions, files, diffLines, areas[], userFacing, risk, ciPassedFirstTry, reviewFindings, followUpFixes, coverageDelta, deployedToProduction}` |
| `pr.rated` | `pr, rater: human/llm-judge, rating 1..5, rubric?` |

Record with `phm metrics record '<json>'` (or `recordEvent()` in-process).
The daemon's `pr-telemetry-sync` off-tick job auto-ingests the fleet's own
merge evidence: on the self-improvement cadence it folds the jobs-ledger
tail (`<runs>/metrics/jobs.jsonl`) into `pr.opened`/`pr.merged`/`pr.reverted`
rows —
only authoritative MERGED verdicts whose pull request is claimed by
exactly one job, with `deployedToProduction` set because fleet merges land
on the default branch, plus a `pr.reverted` row when revert evidence (the
ledger's own receipts or the standing revert set) proves the merge did not
hold, and a `pr.opened` row for each publish/open receipt — the same
evidence the loop report's `opens_per_hour` folds into `openedAt`: a named
`publish`/`published` event or a `PUBLISHED`/`OPEN` phase on a row
carrying a pull URL, never a `MERGED`/`CLOSED`-resolved row, with the
earliest stamp per claimed PR under the same unambiguous-claim rule, so
an opened PR counts as funnel-top evidence even when its merge verdict
sits outside the tail or never lands. The open row carries repo/number
and attribution only — diff size, areas and deployment are merge-time
facts the open cannot know. Attribution comes from the recorded lane/model and stays `unknown`
when the ledger's evidence conflicts; fields the ledger never recorded
stay absent. Finish rows' recorded `diff_lines` total (numstat
additions plus deletions; null when untracked files make it unknowable)
carries onto the rows as `diffLines` — the same churn measure the
additions+deletions split sums to, so `significance()`'s size term sees
fleet merges; a missing or unparseable total stays absent. The split
itself is never fabricated by this channel — it is stamped only from
the merge gate's own record, described below. `batch_claim` receipts also carry the
dispatcher's recorded batch `area` (the source directory a task's prompt
names most, or the job-id family fallback), which rides onto the rows as
`areas` — latest recorded wins, and jobs the ledger never batched stay
absent, so `significance()`'s area term sees real evidence instead of
the default weight on every merge. The same label is the only surface
evidence the ledger holds, so when it names a product surface a user
touches — the console (`src/web-ui`), terminal UI (`src/tui`), editor
extension (`src/raycast`), CLI (`src/cli`), desktop app, site or
published docs — the rows also stamp `userFacing: true`, feeding
`significance()`'s largest single term (+2.5 vs the 0.5 default).
Internal-machinery areas, `family:`/`rebase:` labels and unbatched jobs
leave the field absent — an unproven surface is unknown, never claimed
false. The same sync also stamps
`ciPassedFirstTry` from the merge-queue's own record: it folds the tail
of `<runs>/metrics/merge-events.jsonl` through the same per-PR verdict
rule the router outcome read applies to `outcome.ci_first_pass`
(`foldMergeEventsCiFirstPass`), stamping the resolved boolean onto the
`pr.merged`/`pr.reverted` rows it emits. A recorded check failure reads
`false` even beside a later green boundary; a `checks_passed` boundary
with complete coverage and no failures, retries or recuts reads `true`;
absent, cut, unattributed or unproven evidence leaves the field absent —
unknown stays unknown, and a missing or unreadable merge-events ledger
withholds the flag on every row rather than blocking the lifecycle
rows. `quality()`'s +0.1 first-try term and the telemetry-quality
backlog's `ciNotFirstTry` cell consume the stamped field. The same sync
also stamps `risk` from the merge gate's own verdict: it folds the tail
of `~/.ashlr/authority/ledger.jsonl`'s `merge:landed` entries
(`foldAuthorityLedgerMergeRisk`) into a per-PR map of the `risk` class
the standing merge pass recorded on each `LandingRecord` — `low` or
`medium`, since `high` is path-class only and is never mergeable — and
stamps it onto the rows it emits. Only positive merge landings count:
revert entries and off-contract rows contribute nothing, PRs the ledger
never recorded a landing for (human merges, landings outside the
retained tail) stay absent, and a missing or unreadable authority
ledger withholds the field on every row rather than blocking the
lifecycle rows. `significance()`'s boldness term (+1 medium vs the 0.3
default) consumes the stamped class. The same authority tail also
stamps the additions/deletions split: `foldAuthorityLedgerMergeDiff`
reads each `merge:landed` record's measured diff scope — `files`,
`linesAdded`, `linesDeleted` — into `pr.additions`/`pr.deletions`, the
numstat split `significance()` prefers over the `diffLines` total.
`files` stamps from the landing only when the job's finish rows recorded
no `diff_files` count — recorded evidence wins over the fallback. A
positive `files` count is the measured-scope proof: the landing writer
defaults the triple to 0 when the diff measure failed, so `files: 0`
means unmeasured and the whole triple stays absent — unknown stays
unknown, never a fabricated zero. A missing or unreadable authority
ledger withholds the split on every row on the same terms as `risk`.
The same sync also stamps
`reviewFindings` from the Devin review gate's own record: it folds the
tail of `<ashlr>/devin/review-signals.jsonl` — the journal
`recordDevinReviewSignal` appends one `v:1` row per `fleetDevinReview`
gate call to — through the same per-PR verdict the router outcome read
applies to `outcome.review_load` (`foldReviewSignals`), keeping each
PR's latest non-conflicting observation, and stamps the recorded
findings count onto the rows it emits. Only a recorded count stamps —
a null count (the fetch failed or the gate refused) is unknown, never
zero; a recorded zero is real evidence the gate ran clean; and a
missing, unreadable or oversized journal withholds the field on every
row rather than blocking the lifecycle rows. `quality()` deliberately
does not score the field — review findings are normal iteration
evidence, not a defect count — but the telemetry-quality backlog's
`reviewFindings` cell quotes the stamped totals in its adverse detail.
The same sync also stamps `followUpFixes` from the merge-bisect
pipeline's own record: it folds the tail of
`<runs>/metrics/red-master.jsonl` — the incident journal `redMasterRow`
appends to — through `redMasterFollowUpFixCounts`, counting each
resolved incident (the latest row per incident key records
`fixed_et`/`minutes_to_fix`) that names the merge as `culprit_pr`,
under both of the hub repository's reviewed labels since the journal
carries no repo column. Only resolved incidents count — an open
incident is breakage evidence, not a recorded fix — and a missing,
unreadable or oversized journal withholds the field on every row
rather than blocking the lifecycle rows. `quality()`'s
−0.15-per-recorded-fix term (capped −0.5) and the telemetry-quality
backlog's `followUpFixes` cell consume the stamped count. A sibling
`session-telemetry-sync` off-tick job on the same
cadence folds the same tail into the run-lifecycle kinds: each recorded
`launch` event becomes a `session.started` row and each `finish` event a
`session.ended` row carrying the finish's own outcome verdict
(success/failure/abandoned) and wall time (`wall_s`, else the
launch-to-finish stamp delta), plus a `usage` row when the finish
recorded an honest token measure — the input/output split as
`inputTokens`/`outputTokens`, or, for lanes like Codex that record only
`tokens_total`, that total as `totalTokens` with no fabricated split; a
finish recording neither emits none. Each `launch_failed` event — the
dispatcher's classified verdict that the launcher exited without the
`launched` marker — also becomes a `session.ended` row, outcome
`abandoned` (the attempt ended without a run verdict) with the
launch-to-failure stamp delta as its wall, since the receipt records no
`wall_s`; both `retry` and `give_up` actions count, each a dead attempt
whose retry replacement is a fresh `launch`. `launch_terminal` produces
no row — it also fires on PAUSED/HELD deferrals, BRANCH_IN_WORKTREE
skips and spawn failures that never wrote a `launch` row: queue
machinery, not a session death. The scoring rollup counts the
complete split when present and `totalTokens` otherwise, never both. Each usage row's
`costUsd` joins the dispatch collector's `<runs>/metrics/api-spend.jsonl`
receipts inside its own attempt window — (previous usage finish, this
finish] — so every dated, priced call lands in exactly one row and the
scoring rollup never counts a job-total once per attempt. A receipt
that cannot be priced or dated withholds the job's costs, and a
truncated spend tail withholds them all: unknown stays unknown. Every
row the sync emits also carries `taskType` when the fleet market
recorded a class for the job: jobs.jsonl stores no task type, so the
sync joins each job's newest `work_class` across the
`<runs>/metrics/work-market.jsonl` `route_decision` receipts — the same
latest-decision fold the router-outcome report applies — leaving it
absent for unclassified jobs, and first-write-wins keeps
already-journaled rows as recorded. The same rows also carry
`strategy` — the dispatch's recorded queue `tier` (`frontier`/`work`/
`mid`/`fast`, the resourcing strategy the launch chose) taken from the
row or the job's single observed tier and absent when the ledger
recorded none or tiers disagree — so the `byStrategy` leaderboard and
`recommend()`'s `agent|strategy` arm matching score real per-tier
session outcomes instead of one empty `default` bucket. A third
off-tick job,
`outside-pr-telemetry-sync`, folds the outside-PR outcome journal the
cloud scheduler writes hourly
(`<runs>/metrics/outside-pr-outcomes.jsonl`,
`src/core/metrics/outside-pr-lifecycle.ts`) into the same
`pr.opened`/`pr.merged`/`pr.reverted` kinds: each journaled merged outside
PR emits
a merge row under the pseudo-session `outside-pr:<repo>#<n>` with the
recorded agent attribution ('unknown' when none matched) and, when the
journal's declared "Agent used:" line recorded a consistent model
label, that declared model — author-declared evidence, never a
gh-verified claim — gh's merge stamp, the recorded diff size and
`deployedToProduction` under the same fleet-repo convention — gh's
merged list does not record the base ref, so a merge into a non-default
base would over-credit, the recorded limitation of this evidence class.
The journal's `areas` — surface labels the sync derives from gh's
recorded per-PR file paths through the same directory-prefix rule the
fleet's batch `area` label uses (`src/core/metrics/pr-areas.ts` for the
path derivation, `src/core/metrics/telemetry.ts` for the recorded-label
contract both channels share, so the vocabularies cannot drift) — ride
onto the rows as `areas`, and a label naming a user-facing surface stamps
`userFacing: true`, feeding `significance()`'s area and user-facing
terms on real community-merge evidence instead of the defaults; absent
or internal-only labels leave the fields unstamped — an unproven
surface is unknown, never claimed false, and gh's 100-file cap makes a
large diff's labels partial, the same bounded evidence every journaled
field carries.
A newest revert verdict of 'yes' adds a `pr.reverted` row stamped at
the journal's record time; 'no' and 'unknown' emit none. gh's recorded
`createdAt` is the open stamp on both row kinds: an outcome row whose
`createdAt` parses at or before `mergedAt`, and a closed-without-merge
row whose `createdAt` parses at or before `closedAt`, each emit a
`pr.opened` row under the same pseudo-session — an opened PR that never
converted is funnel-top evidence the merge-only rows cannot show —
while absent, unparseable or resolution-ordered stamps stay silent.
The journal's recorded `ci`
check-rollup verdict also stamps `ciPassedFirstTry`, but only its
adverse half: a 'failure' verdict — at least one recorded head check
ended failed, so the merge observably landed on red checks — sets
`false` on the merge and revert rows, the same reading the fleet
channel's merge-events fold gives any recorded check failure. Every
other verdict stays absent: 'success' shows each check's latest state
only, so a failed-then-rerun check reads identical to a first-try
pass and the journal records no retry evidence; 'pending' and 'none'
record no pass and no failure; null is evidence never captured.
At the first write of an outside `pr.merged` row, the same bounded
red-master incident fold used by the fleet sync can stamp
`followUpFixes` for the hub repository under either reviewed name.
It counts recorded, resolved incidents. Missing or unmatched evidence
leaves the field absent. Fixes recorded later do not backfill existing rows.
First-write-wins dedup on
`(kind, sessionId, repo#number)` and the same fail-closed
unreadable-journal rule apply. The `tool-telemetry-sync` off-tick job
produces the `tool.called` kind from the Verse session event logs:
`~/.ashlr/verse/sessions/<id>.events.jsonl` and their whole-turn
`.events.archive.jsonl` archives carry the adapters' `tool-use`/
`tool-result` pairs (turnId + toolUseId, `isError`, `at` stamps), and the
sync tail-reads the hottest logs (bounded files, bounded bytes per file),
emits one row per paired call — `ts` the attempt stamp, `ms` the measured
result-minus-use duration when both stamps parse, `ok` the recorded
verdict — with `agent`/`model` taken from the session record's engine and
model (`agent: 'unknown'` when the record cannot be read). Calls without a
paired result in the scanned window have unknown `ok` and emit nothing,
and tool arguments and outputs never leave the log — only the name,
verdict and duration are recorded. First-write-wins dedup on the emitted
content keeps the fold idempotent. `pr.rated` remains
manual or producer-less until its own ingest lands.
unreadable-journal rule apply. `pr.opened` remains unemitted (the jobs
ledger records no honest opened timestamp) and the `tool.called` kind
awaits its own ingest; `pr.rated` rows come from the caller-driven
`phm metrics rate` verb described below.
the journal's record time; 'no' and 'unknown' emit none, and
closed-without-merge rows produce no merge row. First-write-wins
dedup on `(kind, sessionId, repo#number)` and the same fail-closed
unreadable-journal rule apply. A fourth off-tick job,
`pr-opened-telemetry-sync` (`src/core/metrics/pr-opened.ts`), fills the
last producer-less PR kind from both recorded open-evidence channels:
the jobs ledger's publish/open receipts — the same `openedAt` evidence
`jobTimelines` derives for the loop-stage gaps, where a pull-URL row
whose phase is not a resolution and whose event is `publish` or whose
phase reads OPEN supplies the stamp, earliest per job — and the
outside-PR journal's gh `createdAt` on merged and closed rows alike.
Fleet candidates keep the unambiguous single-job claim rule and carry
only repo/number (diff, CI and deployment evidence is merge-frozen or
later); outside candidates use the `outside-pr:<repo>#<n>` pseudo-session
with the journal's recorded agent or 'unknown' and never a model. The
same first-write-wins dedup and fail-closed rule apply across both
channels in one pass. `pr.rated` and `tool.called` remain manual or
producer-less until their own ingest lands.

Consumers fold the same journal into work: `tool.called` rows feed the
`toolCalledBacklogItems` improvement-backlog fold
(`src/core/improve/tool-called-backlog.ts`), which emits an item when a
tool's in-window calls keep ending `ok:false` — at least ten calls, four
failures, half or more not succeeding, across two distinct UTC days,
with the same bars applied per agent so one agent's broken slice is not
diluted by a healthy majority. `decision` rows feed the
`decisionBacklogItems` fold (`src/core/improve/decision-backlog.ts`),
which emits an item when one `use` surface's in-window decisions keep
ending `unknown` — at least ten calls, four unknowns, half or more
undecidable, across two distinct UTC days — splitting the unknowns into
rows that carried no model answer (every attempt failed before a reply
arrived) and rows a model answered `unknown` (it could not pick from
the offered options), with the contract's retry tally, answering-model
counts and the answered calls' recorded confidence (mean and lowest,
over non-"unknown" rows only — the contract finishes every "unknown"
verdict at 0) quoted as recorded. `session.ended`/`usage` rows feed the
`sessionOutcomeBacklogItems` fold
(`src/core/improve/session-outcome-backlog.ts`), which emits an item when
one agent's in-window ended sessions keep ending `failure`/`abandoned` —
at least ten ended rows, four non-success, half or more without a
successful verdict, across two distinct UTC days — and joins each
non-success row's `usage` tallies (the recorded split or total, each
summed separately) only on the exact `(sessionId, ts)` attempt pair when
both sides are unique, so spend-on-outcome is quoted
only where the pairing is unambiguous and uncovered sessions read as
unknown, never zero. Journal health and contract-corrupt rows stay the
sibling `telemetryQualityBacklogItems` feed's items. The same journal's
field level feeds `telemetryFieldBacklogItems`
(`src/core/improve/telemetry-field-backlog.ts`): over the scored
population — deployed `pr.merged` rows deduplicated per
`owner/repo#number` exactly as `rollup()`'s shipped set applies them —
it tallies which consumed optional `PrRef` fields appear on at least
one scored merge and emits an item naming the consumed fields with
zero stamps. Every field is stamped conditionally on its own evidence
fold, so a kind being wired says nothing about whether its scored
fields arrive; `coverageDelta` was the standing example — no producer
anywhere stamped it and no coverage evidence source fed the journal, so
`quality()`'s coverage-gain term was dead scored schema and has been
retired; the field stays accepted optional telemetry an operator can
still record, consumed by nothing — `files` is the same unconsumed
standing minus the automatic producer. `files` is deliberately outside
the tracked set: producers stamp it but no scoring or fold reader
consumes the count.

## 3. PR scoring (lightweight, non-constraining)

Grading is an explicit caller-driven operation. The adapters support asynchronous,
sampled grading after merge; no grader runs automatically and no endpoint is
configured by this feature. Risk tolerance is high:

* **Significance (0–10), upside-weighted:** log size (no penalty cap) +
  boldness (risk 0.3/1/2 is a *bonus*) + user-facing (0.5/2.5) + critical
  area (security, auth, secrets, release, billing, core, infra: 1.5, else 0.5).
* **Quality (0–1):** starts at 0.75; +0.1 CI green first try;
  **only real regressions subtract** (−0.15 per follow-up fix,
  max −0.5); a revert sets it to 0. CI retries and review comments are normal
  iteration and are not penalized. When sampled ratings exist, quality =
  0.7 × quantitative + 0.3 × mean rating. `coverageDelta` stays an accepted
  optional `pr` field — recordable through `phm metrics record` — but carries
  no scored term: no coverage evidence source feeds the journal, so the
  +0.1 coverage-gain bonus was retired as dead scored schema rather than
  left waiting on a producer that cannot exist.

**Scale:** built for hundreds of PRs a day per person and thousands or more
per team. Scoring is O(1) per PR from metadata. Ratings use deterministic
hash sampling (`sampled(pr, rate)`, so every machine picks the same PRs) and a
bounded-concurrency async queue (`gradeBatch`). Failures are dropped.

**Pluggable raters** (`src/core/metrics/raters.ts`): `Rater { id, rate() }`.
Ships with `localModelRater(complete)` (any injected local endpoint) and a
`jevRater(ask)` adapter for Jev / TypeSafe AI ([JEV-INTEGRATION](../JEV-INTEGRATION.md)).
The caller injects the client and resolves credentials through Phantom
Secrets. Phantom ships no key and makes no network call here.

`phm metrics rate [--rate N] [--limit N]` is the shipped caller-driven
surface (`src/core/metrics/pr-rating.ts`): it reads the `pr.merged` rows
already in the journal, skips PRs carrying an `llm-judge` rating (a
`human` rating does not block — the blend averages every recorded
rating), gates the rest through the deterministic `sampled()` hash,
fetches each candidate's title and body with one bounded
`gh pr view --json title,body`, and grades the fetched set through
`gradeBatch` with `localModelRater` over the model router (auto route,
bulk task, low difficulty). gh misses, rater failures and `recordEvent`
refusals are counted and dropped, never fabricated; `--limit` caps gh
fetches — and therefore model calls — per run. Each accepted rating is
appended as a `pr.rated` row under the `pr-rating:<repo>#<n>`
pseudo-session with the rater's id as agent; `model` stays absent
because `gradeBatch` does not attribute a completion to a rating under
concurrency. The daemon's `pr-rating-sync` off-tick job
(`src/core/metrics/pr-rating-sync.ts`) runs the same producer on the
self-improvement cadence (`foundry.selfImprove`, every 20th resident
tick, under a 3-minute phase bound), so the family stays fed without
anyone running the verb; the verb remains the caller-driven surface
for on-demand batches.

## 4. Attribution and allocation

`rollup()` aggregates value, tokens, wall time and cost by every attribution
dimension the journal stamps on session rows — agent, model, strategy, task
type and repo (leaderboards sorted by value per 1M tokens), plus per-day
throughput. Sessions whose rows never recorded a dimension's label group
under `unknown` rather than being guessed onto one; `byTaskType` is the same
per-class cut `recommend()` scopes its UCB1 pick on, and `byRepo` is the
per-repository efficiency view — both read-only folds of evidence already
recorded, writing nothing new. When a shipped merge's `repo#number` also carries a recorded
`pr.opened` stamp, the rollup reports open→merge minutes — per PR on
`prs[]` as `openToMergeMinutes`, pooled p50 per arm as
`openToMergeP50Minutes`, and a rollup-level `openToMerge`
`{samples, p50Minutes, p90Minutes}` that stays `null` when no shipped PR
has both stamps; a missing or inverted pair stays unknown, never guessed,
and an opened PR that never merged is funnel evidence, not a session
attempt. A session's wall totals every `session.ended` event recorded
for it — the fleet producer emits one per finish, so a retried job's wall
covers each attempt, matching how tokens and cost already accumulate —
while `usage.wallMs` and `session.ended.wallMs` stay alternative measures
of the same period, so the rollup keeps the larger, never their sum. An
efficiency ratio is `null` when the group recorded no
denominator evidence — sessions that report no tokens have an unmeasured
value per token, not a zero one, the same unknown-stays-unknown rule
`valuePerUsd` follows for missing cost; leaderboards sort unmeasured arms
last. `recommend(taskType, arms)` is a UCB1 bandit: unseen arms are
`rollup()` aggregates value, tokens, wall time and cost by agent, model and
strategy (leaderboards sorted by value per 1M tokens), plus per-day
throughput. When a shipped merge's `repo#number` also carries a recorded
`pr.opened` stamp, the rollup reports open→merge minutes — per PR on
`prs[]`, pooled p50 per arm as `openToMergeP50Minutes`, and a rollup-level
`openToMerge` `{samples, p50Minutes, p90Minutes}` that stays `null` when
no shipped PR has both stamps; a missing or inverted pair stays unknown,
never guessed. `recommend(taskType, arms)` is a UCB1 bandit: unseen arms are
explored first, then the arm with the best normalized value per 1M tokens
plus its confidence bonus wins; an arm with sessions but unmeasured
efficiency scores on its exploration bonus alone and the reason says the
mean is unmeasured rather than quoting a fabricated zero. On fleet session rows `taskType` is the
market's recorded `work_class` (§2), so a class pick compares arms on
real per-class session evidence; `decision` rows carry their `use`
label under the `decide` pseudo-session instead. Phase 2 adds an LP
allocator that respects
subscription windows, local RAM/concurrency caps and budgets.

## 5. Dashboard

`phm metrics dashboard [--out file]` writes one self-contained HTML file (no
scripts, no network). It shows a hero number (value per 1M tokens), KPIs, value
per day, a quality trend, leaderboards by agent, strategy, model, task type
and repo, cost per day, and context/disk health from the steward. There is **one primary action**:
`phm steward disk --apply` when disk is over quota, otherwise
`phm improve propose`. Phase 2 moves this into the Verse UI.

## 6. Privacy

Local by default. Sharing (team sync or aggregate) is opt-in. Secret-shaped
values are refused, not redacted-and-stored. The accepted schema contains counts, ids, scores and an optional rating rubric;
arbitrary prompt or response fields are refused. Metrics-based improvement
proposals withhold agent identities and measurements from public PR text.

## 7. Roadmap

* Phase 2: auto-ingest from Phantom runs and `gh` (merged PRs and reverts
  from the jobs ledger ship today via `pr-telemetry-sync`, session
  lifecycle plus the honest token split-or-total and per-attempt api-spend cost
  via `session-telemetry-sync`,
  and outside-agent merges via `outside-pr-telemetry-sync`,
  per-tool call verdicts via `tool-telemetry-sync`, and PR opens via the
  two lifecycle syncs' publish-receipt and `createdAt` folds;
  `pr.rated`, CI first-pass detail and `gh` coverage
  remain),
  outside-agent merges via `outside-pr-telemetry-sync`, and PR opens via
  `pr-opened-telemetry-sync`; `tool.called`, CI first-pass detail and
  `gh` coverage remain),
  LLM-judge rubric job, DuckDB projection, Verse dashboard, team sharing.
  lifecycle plus the honest token split via `session-telemetry-sync`,
  and outside-agent merges via `outside-pr-telemetry-sync`;
  `pr.opened`, `tool.called`, CI first-pass detail and `gh` coverage
  remain), the caller-driven `phm metrics rate` grading surface for
  `pr.rated` (kept fed on the self-improvement cadence by the daemon's
  `pr-rating-sync` off-tick job),
  DuckDB projection, Verse dashboard, team sharing.
  The fleet half landed first: the daemon's `telemetry-sync` off-tick job
  (`src/core/metrics/telemetry-feed.ts`) folds the jobs-ledger tail into
  `session.*`/`usage`/`pr.*` events — merge, close, revert, empty-finish and
  member task outcomes become session endings, finish-row token splits
  become usage rows, and held merges/reverts become `pr.*` rows, deduplicated
  by `metrics/telemetry-feed.jsonl` markers so replays never double-count.
  `gh`-side ingest (CI detail, review findings, deployed-to-production
  proof) remains open; `deployedToProduction` stays unset until a ledger
  records it.
* Phase 3: LP allocator wired into dispatch; per-process A/B experiments.
