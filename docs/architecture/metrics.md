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
and ignore corrupt lines; logs larger than 64 MiB require rotation before reading. JSONL keeps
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
| `usage` | `inputTokens, outputTokens, cachedTokens?, costUsd?, wallMs?` |
| `tool.called` | `tool, ok, ms?` |
| `decision` | `choice` (one of the caller's options, or `unknown`), `options` (how many), `confidence` 0..1, `ms`, `attempts`; written by `decide` / `phm decide`, never the question or context |
| `pr.opened / pr.merged / pr.reverted` | `pr: {repo, number, additions, deletions, files, areas[], userFacing, risk, ciPassedFirstTry, reviewFindings, followUpFixes, coverageDelta, deployedToProduction}` |
| `pr.rated` | `pr, rater: human/llm-judge, rating 1..5, rubric?` |

Record with `phm metrics record '<json>'` (or `recordEvent()` in-process).

The fleet's own jobs ledger feeds the journal automatically:
`src/core/metrics/jobs-telemetry-sync.ts` folds the tail of
`metrics/jobs.jsonl` into events — `usage` and `session.ended` from finish
rows (a `usage` event only when the row carries both `tokens_in` and
`tokens_out`; `session.ended` only with a wall clock), `pr.opened` from
publish and OPEN outcome receipts carrying a GitHub pull URL, and
`pr.merged` from MERGED outcome receipts. It runs as the daemon's
`telemetry-sync` off-tick job on the self-improvement cadence and on
demand via `phm metrics sync`. Attribution is the ledger's own: the job id
is the session, the lane is the agent, the launch nearest before the event
names the model, and a job's single observed PR repository labels its
session events. The producer never sets `deployedToProduction` — merge
evidence without deployment proof earns no shipment credit — and dedups
by event fingerprint against the journal, so a sliding ledger tail or a
rotated jobs file cannot append a second copy of the same observation.

## 3. PR scoring (lightweight, non-constraining)

Grading is an explicit caller-driven operation. The adapters support asynchronous,
sampled grading after merge; no grader runs automatically and no endpoint is
configured by this feature. Risk tolerance is high:

* **Significance (0–10), upside-weighted:** log size (no penalty cap) +
  boldness (risk 0.3/1/2 is a *bonus*) + user-facing (0.5/2.5) + critical
  area (security, auth, secrets, release, billing, core, infra: 1.5, else 0.5).
* **Quality (0–1):** starts at 0.75; +0.1 CI green first try; up to +0.1 for
  coverage gains; **only real regressions subtract** (−0.15 per follow-up fix,
  max −0.5); a revert sets it to 0. CI retries and review comments are normal
  iteration and are not penalized. When sampled ratings exist, quality =
  0.7 × quantitative + 0.3 × mean rating.

**Scale:** built for hundreds of PRs a day per person and thousands or more
per team. Scoring is O(1) per PR from metadata. Ratings use deterministic
hash sampling (`sampled(pr, rate)`, so every machine picks the same PRs) and a
bounded-concurrency async queue (`gradeBatch`). Failures are dropped.

**Pluggable raters** (`src/core/metrics/raters.ts`): `Rater { id, rate() }`.
Ships with `localModelRater(complete)` (any injected local endpoint) and a
`jevRater(ask)` adapter for Jev / TypeSafe AI ([JEV-INTEGRATION](../JEV-INTEGRATION.md)).
The caller injects the client and resolves credentials through Phantom
Secrets. Phantom ships no key and makes no network call here.

## 4. Attribution and allocation

`rollup()` aggregates value, tokens, wall time and cost by agent, model and
strategy (leaderboards sorted by value per 1M tokens), plus per-day
throughput. `recommend(taskType, arms)` is a UCB1 bandit: unseen arms are
explored first, then the arm with the best normalized value per 1M tokens
plus its confidence bonus wins. Phase 2 adds an LP allocator that respects
subscription windows, local RAM/concurrency caps and budgets.

## 5. Dashboard

`phm metrics dashboard [--out file]` writes one self-contained HTML file (no
scripts, no network). It shows a hero number (value per 1M tokens), KPIs, value
per day, a quality trend, leaderboards by agent, strategy and model, cost per
day, and context/disk health from the steward. There is **one primary action**:
`phm steward disk --apply` when disk is over quota, otherwise
`phm improve propose`. Phase 2 moves this into the Verse UI.

## 6. Privacy

Local by default. Sharing (team sync or aggregate) is opt-in. Secret-shaped
values are refused, not redacted-and-stored. The accepted schema contains counts, ids, scores and an optional rating rubric;
arbitrary prompt or response fields are refused. Metrics-based improvement
proposals withhold agent identities and measurements from public PR text.

## 7. Roadmap

* Phase 2: auto-ingest from Phantom runs and `gh` (merged PRs, CI, reverts),
  LLM-judge rubric job, DuckDB projection, Verse dashboard, team sharing.
* Phase 3: LP allocator wired into dispatch; per-process A/B experiments.
