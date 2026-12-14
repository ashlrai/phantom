# Local router metrics feed

```sh
phm metrics ingest --jobs ./jobs.jsonl --status ./status.json --json
```

The command reads two explicit local files and prints JSON to stdout. It never
contacts a provider, GitHub, a URL or a model, writes a store, discovers a home
directory, or dispatches work. `--json` is optional because output is always
JSON. Exit 0 means a valid report or help; exit 2 means bad arguments or refused
input. Input errors produce a controlled diagnostic on stderr, without raw
records or paths. No dependencies or credentials are added.

## Input schema version 1

This is a new, explicit interchange schema. It does not guess the shape of an
unrelated daemon `status.json` or import arbitrary queue logs. Producers must
export the following snapshots. Each UTF-8 JSONL record describes one job:

```json
{"schemaVersion":1,"id":"RQ-example","lane":"codex-cmp","tier":"frontier","outcome":"running","tokens":120,"startedAt":"2026-10-25T10:00:00.000Z"}
```

| Field | Contract |
| --- | --- |
| `schemaVersion` | Required, exactly `1` on every job row. |
| `id`, `lane`, `tier` | Required, 1 to 128 ASCII letters, digits, dots, underscores or hyphens; first character must be a letter or digit. Lane is the queue pool identifier. Tier labels are preserved, not mapped to engines. |
| `outcome` | Optional: `queued`, `running`, `merged`, `empty`, `failed` or `cancelled`. Absent, queued and running jobs are incomplete. |
| `tokens` | Optional nonnegative safe integer: cumulative total tokens consumed by this job, across attempts. An absent measurement is unknown. |
| `startedAt`, `mergedAt` | Optional canonical UTC ISO timestamps, including milliseconds and `Z`. Time to merge is measured from job start. |
| `pr` | Required for merged jobs: `owner/repository#number`, positive number without leading zeros. Case-insensitive identity. No URL is fetched. |
| `reverted` | Optional boolean, a recorded observation. Absence means revert status is unknown. |
| `impact` | Optional finite nonnegative number, at most `Number.MAX_SAFE_INTEGER`. A producer-supplied score in a common unit across lanes and tiers. No impact score is invented from lines changed. |
| `retries`, `recuts` | Optional nonnegative safe integers: recorded launch retries and consumed recut admissions for this job, cumulative across attempts like `tokens`. |
| `failureClass` | Optional bounded identifier (`[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}`): the job's recorded failure classification. |

`mergedAt`, `reverted` and `impact` require a merged outcome in the combined
snapshot. Each job ID occurs once in the JSONL snapshot. Each merged PR occurs
once across all jobs, preventing double reward. Blank lines are ignored.
Unknown fields are ignored and never copied to the output. Missing fields must
be omitted, not set to `null`. Empty jobs need an explicit `empty` outcome;
missing PR evidence is not proof that a job was empty.

Claude Code result records can supply `type: "result"` and `usage` alongside
the required job identity fields, or alongside `id` in a status entry:

```json
{"schemaVersion":1,"id":"RQ-claude","lane":"claude","tier":"work","outcome":"failed","type":"result","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":20,"cache_creation_input_tokens":3}}
```

The total is 38: input, output, cache read and cache creation tokens counted
once. All four counts must be nonnegative safe integers and their sum must be
safe. Missing, partial or invalid usage is unknown; explicit zeros are known.
Only final result usage is read; assistant-message usage is ignored. An explicit
`tokens` total takes precedence, allowing producers to supply an across-attempt
total. A status result with incomplete usage clears an earlier token measurement.
Truncated JSON still refuses the report. Output fields and ordering are unchanged.

The status file is an explicit overlay on those exact JSONL bytes:

```json
{
  "schemaVersion": 1,
  "jobsSha256": "<lowercase SHA-256 of the exact jobs.jsonl bytes>",
  "jobs": [
    {
      "id": "RQ-example",
      "outcome": "merged",
      "tokens": 800,
      "pr": "ashlrai/example#1",
      "mergedAt": "2026-10-25T12:00:00.000Z",
      "reverted": false,
      "impact": 4
    }
  ]
}
```

Status entries replace supplied measurement fields, never add token totals to
the job's previous total. Omitted fields retain their job value. An empty
`jobs` array is valid. Status IDs must be distinct and already present in the
JSONL file. Lane, tier, PR identity, a terminal outcome, and a recorded revert
cannot be contradicted by an overlay. Hash mismatch refuses a mixed snapshot;
publish a new matching pair after changing the JSONL bytes. These hashes bind
content, not producer identity or authenticity.

Both files are bounded to 16 MiB and 100,000 job entries. Readers require
owner-controlled regular files and directories using the existing stable-file
reader. Symlink inputs, unsafe permissions, files changing during a read,
missing files, malformed/truncated JSON, invalid dates, numeric overflow and
contradictory merge evidence refuse the entire report. Replacement characters
(literal U+FFFD as well as invalid UTF-8 decoded to U+FFFD) are refused so the
digests identify the exact accepted bytes. URI and network-share syntax are
rejected. Filesystem paths on OS-mounted volumes follow the OS mount policy;
the command does not resolve or access network services itself.

## Rollup definitions

Output includes `overall`, sorted `lanes`, sorted `tiers`, and sorted
`laneTiers` groups. Sorting is ASCII deterministic. Source SHA-256 values are
included; no current timestamp, path, job ID or PR is copied into output.
Identical input bytes produce identical output bytes. Reordering records
changes source digests but not the rollup values.

Top-level fields: `schemaVersion`, `kind: "router-metrics"`, `readOnly: true`,
`sources`, `overall`, `lanes`, `tiers`, `laneTiers`, `priors`.

Completed jobs are merged, empty, failed or cancelled. Incomplete jobs remain
visible in `jobs` and `incompleteJobs`, but their partial tokens and outcomes
are excluded from every completed-job metric.

| Metric | Definition |
| --- | --- |
| `mergeRate` | Merged PR count / completed jobs. |
| `emptyJobRate` | Explicitly empty jobs / completed jobs. |
| `tokensPerMergedPR` | All completed-job tokens / merged PRs, including failed, cancelled, empty and reverted work. |
| `timeToMergeMs` | Mean of merged time minus job start, in milliseconds. |
| `revertRate` | Reverted PRs / merged PRs. Reverted merges still count as merges. |
| `mergedImpactPerToken` | Retained merged impact / all completed-job tokens. Reverted PRs contribute zero retained impact. |
| `retrySamples`, `knownRetries` | Completed jobs recording `retries`, and the sum of those counts — launch attempts beyond the first. `knownRetries` is a lower bound unless `retrySamples` covers every completed job. |
| `recutSamples`, `knownRecuts` | The same recorded-evidence pair for `recuts` — recut admissions the job consumed. |
| `failureClassSamples`, `failureClasses` | Completed jobs recording `failureClass`, and the ASCII-sorted tally of the recorded classes. `failureClasses` is `null` when no completed job recorded one. |

An empty denominator returns `null`. Zero known tokens returns `null` for
impact per token, never infinity. If any completed job lacks tokens, both
cost-based metrics are `null`. If any merged PR lacks either timestamp,
`timeToMergeMs` is `null`. If any merged PR lacks revert status, `revertRate`
and retained-impact efficiency are `null`. Every non-reverted merge needs an
impact score for efficiency to be known. A reverted merge's retained impact
is known zero even without a score. With positive known cost and no merges,
efficiency is known zero.

Counts expose coverage: `tokenSamples`, `timeToMergeSamples`, `revertSamples`,
`impactSamples`, `retrySamples`, `recutSamples` and `failureClassSamples`.
`knownTokens`, `knownRetries` and `knownRecuts` are only the known subtotals
and must not be treated as complete measurements when their sample counts
trail `completedJobs`. Rates are
fractions, not percentages. No pseudo-counts, confidence interval or
statistical significance claim is added.

## Router integration boundary

`priors` exposes the objective `mergedImpactPerToken` with completed, merged
and empty counts per lane and tier. The `priors` object carries `basis`,
`operationalSteering`, `objective`, `lanes` and `tiers` arrays. Each prior
element has `key`, `completedJobs`, `mergedPRs`, `emptyJobs` and
`mergedImpactPerToken`. `laneTiers` provides joint evidence when lane and tier
observations are correlated. Consumers can use these counts for bandit priors
and known efficiency as an LP objective coefficient, after their own evidence
admission and exploration policy. Null evidence is an unknown arm, not a
zero-reward arm. Compare scores only when impact units match.

This checkout has no queue bandit/LP consumer. The predecessor
RQ-PACE-GROK-BURN at local commit `60975653` also exports advisory pacing only;
its protected routers do not consume pacing yet. Existing operational routers
are Tier-1 protected and existing learned routing requires authenticated
learning authority. Accordingly this feed declares `basis: local-observations`
and `operationalSteering: false`. It does not alter live lane or tier choice.

The remaining authorized router integration must apply existing eligibility,
budget and Grok pacing constraints before optimizing efficiency. In
particular, a high observed Grok score cannot lift a throttle or enlarge the
predecessor's `boxAgentTurnMultiplier` of `0.5` when throttled. Do not use these
local file hashes as learning authority, disable an admission gate, or treat
this command as evidence that the live router is connected.

## Verification

The fixtures in `test/fixtures/router-metrics/` include a status-completed job,
empty and failed jobs, incomplete jobs, a reverted merge and unknown costs.
`test/metrics-ingest.test.ts` checks exact arithmetic, coverage, ordering,
malformed evidence, duplicate credit, path refusal, UTF-8, read-only behavior
and CLI exits. Run tests with a temporary HOME as required by the repository.

### Merge leverage mix

`phm metrics leverage-mix --json` reports the last 24 hours of merged fleet
PRs from `~/.ashlr-runs/metrics/jobs.jsonl`. `phm metrics leverage [--hours N]`
does the same per-class-per-hour count. Both read the ledger's newest bounded
tail — the same 16 MiB window the other fleet readers use — so an oversized
append-only ledger still reports recent merges and sets
`sources.jobsTruncated: true` in the JSON (and a `(jobs ledger truncated)`
note in text output) instead of implying full coverage. `leverage-mix` (and
the dashboard's merge mix chart) enriches merges from the fleet's own
`<runs>/metrics/eval-prs.json` export by default — dispatchd refreshes it on
a short interval and its rows carry PR titles — while `phm metrics leverage` still
needs an explicit export. Add `--prs prs.json` to either command to override
the default with a GitHub export of your own, for example
`gh pr list --state merged --limit 1000 --json url,mergedAt,files,title > prs.json`.
Export each relevant repository and combine the arrays for a fleet-wide view.
Unmatched exports do not count as fleet merges.

The deterministic precedence is test-only paths, docs paths (including
tests), a conventional `docs:` subject when no paths exist, fleet evidence
(paths, or job id and PR title words including `rsi`/`bus`), fix words,
feature words (including `feat`), docs words when no paths exist, then
unknown. Job ids and PR titles are intent evidence of the same weight;
changed paths remain the stronger signal for the test-only and docs classes.
The product or fleet share sums feature, fleet and fix over all observed
merges, including unknowns in the denominator; it is a known minimum when
classifications are missing. Missing ledgers and empty windows return null
shares. The report reflects available ledger and export evidence, not proof
of complete coverage.

Both reports join the standing revert set (`owner/repo#n` keys resolved by
`src/core/improve/reverted.ts` — the same union `phm fleet outcomes`, the
reward feed and the eval report consume): a merge the set records as
reverted landed but did not hold, so it leaves every class, total and
share count and reports under `reverted` instead — the same verdict
outcome-learning resolves as `reverted`, never a held merge. Merges keyed
by `job:<id>` name no pull request and cannot join; they still count.
`reverted` is a measured count when the join ran, `null` when no revert
evidence was supplied or the ledger read was unavailable — unreported,
never a guessed zero. Text output notes the excluded count when it is
nonzero.

Both reports also join the standing red-master culprit set
(`owner/repo#n` keys resolved by `redMasterBreakageKeys` over
`<runs>/metrics/red-master.jsonl` — the same union the outcome fold's
`breakagePrKeys` and the router tune report's per-cohort `red_master`
block read): a merge the set records as a culprit landed and stayed
merged — a held merge that observably broke the default branch — so,
exactly like the tune fold keeps it inside merge rate, it stays inside
every class, total and share count and reports under `brokeMaster` as the
count of counted merges carrying that recorded breakage. `brokeMaster`
is advisory context beside the leverage share, never a discount, and is
`null` when no breakage evidence was supplied or the journal read was
unavailable — unreported, never a guessed zero. Text output notes the
counted-cause total when it is nonzero.

## Self-awareness loop and bets lane

`phm metrics loop` and `phm bets` (loop report, selection hints, bets share and
the kill-fast ledger) are documented in [BETS-LANE.md](BETS-LANE.md).
