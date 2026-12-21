# Fleet HTTP API

The machine-readable contract for this surface is [docs/api/fleet-openapi.json](https://github.com/ashlrai/phantom/blob/master/docs/api/fleet-openapi.json) (OpenAPI 3.1).
`test/fleet-openapi-coverage.test.ts` keeps it aligned with the remote gateway's reviewed route policy.

Phantom's fleet coordinates and observes local agent work, queues, controls,
and the Leader. These loopback endpoints expose projections used by the desktop
and phone. On the Mac, run records and the leader inbox normally live in
`~/.ashlr-runs/`; supported readers accept `ASHLR_RUNS_DIR` as an override.
Other projections read Phantom state under `~/.ashlr/`.
The API is designed not to serve secrets: projections scrub or refuse sensitive
content and job detail reads only an explicit allowlist of files. Missing or
degraded sources are reported as such rather than assumed healthy.

Start `phm verse --no-open`; it prints separate read and mutation tokens. See
[Verse setup](VERSE.md#start-it) for startup and token handling. GETs
require read authority: a browser read session or the read token in the
`X-Ashlr-Token` header. POST and DELETE require dispatch enabled, the separate
mutation token in `X-Ashlr-Token`, and `Content-Type: application/json` (also
for DELETE). A read cookie or read token cannot authorize mutations. The
examples use plainly fake placeholders: replace `<read-token>` or
`<mutation-token>` privately. Examples with writes change state; choose the
operation deliberately. The phone gateway has its own session and route policy;
these examples target the local server.

Every row gives a complete curl example. `none` means no query parameters are
used by that route. For paths assembled from a prefix and an ID, replace the
ID segment with an ID returned by a read; braces are notation, not part of the URL. The example IDs are placeholders. Inline response shapes
have no separately named response type; the link points to the handler or the
named nested type. Relative source links refer to the source checkout.

## Runs and job detail

| Method | Path | Query | Response type / source | Handler | Curl example |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/verse/fleet` (`CONTROL_PREFIX` + `/fleet`) | none | [FleetSnapshot](../src/core/verse/fleet-types.ts) | [source](../src/core/verse/control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet'` |
| GET | `/api/verse/fleet/history` | days, tz | [FleetHistoryResponse](../src/core/verse/fleet-history-types.ts) | [source](../src/core/verse/fleet-history.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/history?days=30&tz=0'` |
| GET | `/api/verse/fleet/grok-ultra` | none | [GrokUltraRunway](../src/core/fleet/grok-ultra-types.ts) | [source](../src/core/verse/grok-ultra-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/grok-ultra'` |
| GET | `/api/verse/fleet/runs` | none | [FleetRunsV1](../src/core/verse/fleet-runs-types.ts) | [source](../src/core/verse/fleet-runs-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/runs'` |
| GET | `/api/verse/fleet/usage/producers` | since | [UsageProducersReport](../src/core/fleet/usage-producers.ts) (`fleet.usage-producers.v1`) | [source](../src/core/verse/fleet-usage-producers-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/usage/producers?since=6h'` |
| GET | `/api/verse/fleet/runs/glance` | none | [OperatorGlance](../src/core/fleet/operator-glance.ts) | [source](../src/core/verse/fleet-runs-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/runs/glance'` |
| GET | `/api/verse/fleet/runs/inbox` | limit, source, contains, priority, after, before, id | [FleetInboxReadV1 or null](../src/core/verse/fleet-inbox-read.ts) | [source](../src/core/verse/fleet-runs-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/runs/inbox'` |
| POST | `/api/verse/fleet/runs/inbox` | none | [inline {ok, at} (201)](../src/core/verse/fleet-runs-api.ts) | [source](../src/core/verse/fleet-runs-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"text":"Please review the queue","source":"operator"}' 'http://127.0.0.1:7777/api/verse/fleet/runs/inbox'` |
| GET | `/api/fleet/job` | id (required) | [FleetJobDetailV1](../src/core/fleet/runs-job-detail.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job?id=example-job'` |
| GET | `/api/fleet/job/activity` | id (required) | [FleetJobActivityV1](../src/core/fleet/runs-job-activity.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job/activity?id=example-job'` |
| GET | `/api/fleet/job/text` | id, kind (required) | [FleetJobTextV1](../src/core/fleet/runs-job-texts.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job/text?id=example-job&kind=notes'` |
| GET | `/api/fleet/job/changes` | id (required) | [FleetJobChangesV1](../src/core/fleet/runs-job-changes.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job/changes?id=example-job'` |
| GET | `/api/fleet/job/cost` | id (required) | [FleetJobCostV1](../src/core/fleet/runs-job-cost.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job/cost?id=example-job'` |
| GET | `/api/fleet/job/window` | id (required), lines (1..200, default 40), after (tail cursor) | [FleetJobWindowV1](../src/core/fleet/job-window.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/job/window?id=example-job&lines=40'` |
| GET | `/api/fleet/empties` | hours (default 24) | [EmptiesWhyReport](../src/core/fleet/empties-why.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/empties?hours=24'` |
| GET | `/api/fleet/stranded` | days (default 3, up to 90), verify (1 compares pushed branches with the local main branch) | [StrandedWorkReport](../src/core/fleet/stranded-work.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/stranded?days=3'` |
| GET | `/api/fleet` | none | [FleetStatus](../src/core/fleet/status.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet'` |
| GET | `/api/fleet/lanes` | none | [FleetLaneSnapshot](../src/core/fleet/lane-console.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/lanes'` |
| GET | `/api/fleet/message-graph` | since (10m, 2h, 1d, epoch ms or ISO; default 15m), before (10m, 2h, 1d, epoch ms or ISO; exclusive upper bound), plus the `phm messages` filters agent, with, kind, priority, job, thread, channel, topic, contains, from, excludeFrom, inReplyTo, id, bodyKind, to, result, key, repo | [FleetMessageGraph](../src/core/fleet/message-graph.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/message-graph?since=1h'` |
| GET | `/api/fleet/map/messages` | since (10m, 2h, 1d, epoch ms or ISO; default 15m), before (10m, 2h, 1d, epoch ms or ISO; exclusive upper bound), limit (1 to 100; default 20), plus the `phm messages` filters agent, with, kind, priority, job, thread, channel, topic, contains, from, excludeFrom, inReplyTo, id, bodyKind, to, result, key, repo | [MapMessages](../src/core/fleet/map-messages.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/map/messages?limit=10'` |
| GET | `/api/fleet/activity` | hours, limit | [AgentActivityReport](../src/core/fleet/agent-activity.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/activity?hours=6'` |
| GET | `/api/fleet/verified-completion` | hours (claim window, default 24, max 168) | [VerifiedCompletionReport](../src/core/fleet/agent-activity.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/verified-completion'` |
| GET | `/api/fleet/sessions` | none | [FleetSessionsV1](../src/core/fleet/runs-sessions.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/fleet/sessions'` |
| POST | `/api/fleet/pause` | none | [inline {ok, action, service, activation, fleet, mutation?}](../src/core/web/api.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{}' 'http://127.0.0.1:7777/api/fleet/pause'` |
| POST | `/api/fleet/resume` | none | [inline {ok, action, service, activation, fleet, mutation?}](../src/core/web/api.ts) | [source](../src/core/web/api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{}' 'http://127.0.0.1:7777/api/fleet/resume'` |

The Pulse strip and `phm fleet pulse --lanes --json` share
`GET /api/verse/fleet/runs/pulse/lanes`. Each fleet-wide running or capacity
total requires that measurement for every reported lane. An empty lane list
or a missing measurement yields `null` for that total. Per-lane measurements
and independent ledger metrics remain available.

## Fleet control

| Method | Path | Query | Response type / source | Handler | Curl example |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/verse/fleet/control` | none | [FleetControlStateV1](../src/core/fleet/fleet-control-types.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/control'` |
| POST | `/api/verse/fleet/control` | none | [FleetControlActionResultV1](../src/core/fleet/fleet-control-types.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"action":"pause"}' 'http://127.0.0.1:7777/api/verse/fleet/control'` |
| GET | `/api/verse/fleet/control/queue` (VERSE_FLEET_CONTROL_QUEUE_PATH) | none | [FleetControlQueueV1](../src/core/fleet/fleet-control-types.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/control/queue'` |
| GET | `/api/verse/fleet/control/lanes` | none | [LaneTargetsV1](../src/core/fleet/runs-lane-targets.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/control/lanes'` |
| POST | `/api/verse/fleet/control/lanes` | none | [LaneTargetsV1](../src/core/fleet/runs-lane-targets.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"lane":"codex-personal","target":1}' 'http://127.0.0.1:7777/api/verse/fleet/control/lanes'` |
| GET | `/api/verse/fleet/control/switches` | none | [RunsSwitchesV1](../src/core/fleet/runs-switches.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/control/switches'` |
| POST | `/api/verse/fleet/control/switches` | none | [RunsSwitchesV1](../src/core/fleet/runs-switches.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"id":"PAUSE","on":true}' 'http://127.0.0.1:7777/api/verse/fleet/control/switches'` |
| GET | `/api/verse/fleet/control/runs/` (VERSE_FLEET_CONTROL_RUNS_PREFIX) + {runId} + /log | none | [FleetRunLogV1](../src/core/fleet/fleet-control-types.ts) | [source](../src/core/verse/fleet-control-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/control/runs/example-run/log'` |

## Orchestration journal

`GET /api/verse/fleet/control/orchestration` returns the read-only specialist
assignment journal: `schemaVersion: 1`, `authority: none`, source (`ok` or
`missing`), total, truncation, counts, unresolved reservations and the newest
25 receipts. It accepts no query parameters (400 for any query); other methods
return 405. Read failure or the five-second deadline returns 503. See
[fleet coordination](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-COORDINATION.md#leader-orchestration)
and the [handler](../src/core/verse/fleet-orchestration-api.ts). An admitted
receipt proves coordination, not job execution.

## Live fleet

| Method | Path | Query | Response type / source | Handler | Curl example |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/verse/fleet/live` | none | [FleetLiveSnapshotV1](../src/core/fleet/fleet-types.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live'` |
| POST | `/api/verse/fleet/live` | none | [FleetLiveActionResult](../src/core/verse/fleet-live-api.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"action":"pause-repo","repo":"ashlrai/example","reason":"Review"}' 'http://127.0.0.1:7777/api/verse/fleet/live'` |
| GET | `/api/verse/fleet/live/bus` | limit, kind | [FleetBusFeedV1](../src/core/fleet/bus-feed.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live/bus'` |
| GET | `/api/verse/fleet/live/queue` | limit | [FleetQueueV1](../src/core/fleet/runs-parked-queue.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live/queue'` |
| GET | `/api/verse/fleet/live/drop-jobs` | none | [inline {v, items: DropJobListItem[]}](../src/core/fleet/drop-job-writer.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live/drop-jobs'` |
| POST | `/api/verse/fleet/live/drop-jobs` | none | [inline {v, status, file, bytes, at} (201)](../src/core/fleet/drop-job-writer.ts) | [source](../src/core/verse/fleet-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"id":"EXAMPLE01","lane":"claude","tier":"work","body":"Summarize the merge backlog."}' 'http://127.0.0.1:7777/api/verse/fleet/live/drop-jobs'` |
| GET | `/api/verse/fleet/live/feedback` | none | [ExecutionFeedbackRead](../src/core/verse/execution-feedback-api-types.ts) | [source](../src/core/verse/execution-feedback-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live/feedback'` |
| GET | `/api/verse/fleet/live/feedback/cases/` (EXECUTION_FEEDBACK_CASE_PATH) + {caseId} | none | [ExecutionFeedbackCaseRead](../src/core/verse/execution-feedback-api-types.ts) | [source](../src/core/verse/execution-feedback-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/live/feedback/cases/example-case'` |
| GET | `/api/verse/fleet/graph/live` | agent (optional) | [FleetGraphLiveResponseV1](../src/core/verse/fleet-graph-live-api.ts) | [source](../src/core/verse/fleet-graph-live-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/fleet/graph/live'` |
| GET | `/api/verse/github/fleet-backlog` (VERSE_GITHUB_FLEET_BACKLOG_ROUTE) | repo (required) | [MergeBacklogReadV1](../src/core/fleet/merge-backlog-read.ts) | [source](../src/core/verse/github-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/github/fleet-backlog?repo=owner/example'` |

`GET /api/verse/github/fleet-backlog?repo=<owner/name>` returns one enrolled repo's open-PR merge backlog — items shaped `{number, title, headRef, updatedAt, mergeStateStatus, isDraft, job, classification, suggestedAction}` plus per-merge-state and per-action counts — cached for 60 s per repo. `suggestedAction` is `merge`, `recut`, `refresh`, `wait` or `none` from the merge-backlog planner; a `503` with `source: "gh-failed"` means gh could not answer and `items` is empty.

## Ops

| Method | Path | Query | Response type / source | Handler | Curl example |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/verse/ops/board` (VERSE_OPS_BOARD_PATH) | team | [OpsBoardV1](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/board'` |
| GET | `/api/verse/ops/fleet` (VERSE_OPS_FLEET_PATH) | none | [OpsFleetV1](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/fleet'` |
| GET | `/api/verse/ops/releases` (VERSE_OPS_RELEASES_PATH) | none | [OpsReleasesV1](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/releases'` |
| GET | `/api/verse/ops/leaders` (VERSE_OPS_LEADERS_PATH) | team | [OpsLeadersV1](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/leaders'` |
| POST | `/api/verse/ops/leaders/messages` (VERSE_OPS_LEADERS_MESSAGES_PATH) | none | [inline {ok} (201)](../src/core/verse/ops-api.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"text":"Please review the queue"}' 'http://127.0.0.1:7777/api/verse/ops/leaders/messages'` |
| GET | `/api/verse/ops/leader-journal` | none | [LeaderJournalV1](../src/core/fleet/leader-journal.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/leader-journal'` |
| GET | `/api/verse/ops/reset-releases` (VERSE_OPS_RESET_RELEASES_PATH) | none | [inline {v, generatedAt, loop, releases}](../src/core/fleet/usage-reset-release.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/reset-releases'` |
| GET | `/api/verse/ops/self-update` (VERSE_OPS_SELF_UPDATE_PATH) | none | [OpsSelfUpdateV1](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/ops/self-update'` |
| POST | `/api/verse/ops/self-update` (VERSE_OPS_SELF_UPDATE_PATH) | none | [OpsSelfUpdateActionResult](../src/core/verse/ops-types.ts) | [source](../src/core/verse/ops-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"action":"fetch"}' 'http://127.0.0.1:7777/api/verse/ops/self-update'` |

## Leader

The Leader board computes conflict deltas and trends from distinct
observations ordered by timestamp. A recorded observation must precede the
current tick to contribute, so clock rollbacks and same-tick retries cannot
skew the trend. With fewer than two observations the trend is unknown.
A measured retry replaces the sample at the same instant, and samples later
than the current report time are excluded.

The Leader board and Fleet lane console share merge attribution. When a merge
receipt lacks a lane and attribution falls back to the job's ledger history,
events with an observation or merge timestamp after report time are excluded.

| Method | Path | Query | Response type / source | Handler | Curl example |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/verse/leader` | none | [LeaderStateV1](../src/core/vision/leader-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader'` |
| POST | `/api/verse/leader` | none | [inline action-dependent result](../src/core/verse/leader-api.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"action":"dismiss","itemId":"leader:leader-question:example"}' 'http://127.0.0.1:7777/api/verse/leader'` |
| GET | `/api/verse/leader/resources` | none | [ResourceLedgerV1](../src/core/fleet/runs-resource-ledger.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/resources'` |
| GET | `/api/verse/leader/resources/usage-history` | pool | [UsageHistoryV1](../src/core/fleet/usage-history.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/resources/usage-history?pool=claude'` |
| GET | `/api/verse/leader/thread` (THREAD_PATH) | limit, before | [inline {messages: LeaderThreadMessage[]}](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/thread'` |
| POST | `/api/verse/leader/thread` (THREAD_PATH) | none | [AppendMasonMessageResult](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"text":"Please review the queue"}' 'http://127.0.0.1:7777/api/verse/leader/thread'` |
| GET | `/api/verse/leader/directives` (DIRECTIVES_PATH) | none | [inline {directives, retired}: OperatorDirective[]](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/directives'` |
| POST | `/api/verse/leader/directives` (DIRECTIVES_PATH) | none | [inline {directive, duplicate}: OperatorDirective](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"text":"Prioritize reliability","kind":"guidance"}' 'http://127.0.0.1:7777/api/verse/leader/directives'` |
| DELETE | `/api/verse/leader/directives/` (DIRECTIVE_PATH_RE) + {id} | none | [inline {directive}: OperatorDirective](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X DELETE -H 'Content-Type: application/json' -d '{}' 'http://127.0.0.1:7777/api/verse/leader/directives/example-id'` |
| GET | `/api/verse/leader/memos/` (MEMO_PATH_RE) + {id} | none | [LeaderMemo](../src/core/vision/leader-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/memos/example-id'` |
| GET | `/api/verse/leader/questions/` (QUESTION_PATH_RE or ANSWER_PATH_RE) + {questionId} | none | [inline {question: LeaderQuestionProjection, typedQuestionsSupported}](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <read-token>' 'http://127.0.0.1:7777/api/verse/leader/questions/example-question'` |
| POST | `/api/verse/leader/questions/` (QUESTION_PATH_RE or ANSWER_PATH_RE) + {questionId} + /answer | none | [AnswerLeaderQuestionResult or SubmitLeaderQuestionResult](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{"text":"Proceed"}' 'http://127.0.0.1:7777/api/verse/leader/questions/example-question/answer'` |
| POST | `/api/verse/leader/actions/` (APPROVE_PATH_RE) + {actionId} + /approve | none | [ApproveLeaderActionResult](../src/core/vision/leader-thread-types.ts) | [source](../src/core/verse/leader-api.ts) | `curl -sS -H 'X-Ashlr-Token: <mutation-token>' -X POST -H 'Content-Type: application/json' -d '{}' 'http://127.0.0.1:7777/api/verse/leader/actions/example-action/approve'` |

The Leader board's conflict delta compares the current count with the latest
earlier observation. The trend compares it with the oldest retained observation.
History is ordered by timestamp and keeps one sample per tick. A successful
retry replaces that tick's sample, and future-dated samples are excluded after a
clock rollback. With no earlier observation, the delta and trend stay unknown.

Usage history charts readings that name the current quota reset and were
observed from the window start up to, but excluding, that reset. Pace and
runway need at least two distinct observation times from that window. When
multiple readings share an observation time, the first reading supplies the
chart point and the evidence for reset detection and runway.
The history row limit keeps the newest observations across pools by their
observation timestamps, including when a pool reports a reading late.
Reset detection and current window selection skip readings outside their own
named quota window. If every reading falls outside its window, the latest
reported reset is shown with an empty chart and unknown pace. A
rollover compares the new reading with the last eligible reading even if a
sample naming the expired window arrived in between.

The Leader resource ledger keeps the Claude dispatcher quota when its recorded
capture time is later than the usable native weekly reading, no later than
report time, and any recorded weekly reset is still in the future. Native usage
wins ties and takes precedence over dispatcher values with unknown capture
times or a reset at or before report time. The controller tick is independent
of quota capture.

For Codex Personal, a weekly dispatcher quota with a reset at or before report
time yields to a dated session reading whose weekly window has not reset.
When both readings have no elapsed reset, the ledger compares their capture
times and keeps the dispatcher reading on a tie. Expired session readings do
not replace dispatcher data. The ledger preserves the dispatcher hold and
records both quota readings when it selects the session reading.

The resource ledger reports recovered quota or a corresponding hold conflict
only when the earlier dispatcher exhaustion reading predates its own reset.
A dispatcher reading captured at or after that reset stays visible as source
evidence, and a fresh provider reading can still establish current headroom.

Computed route constants: `VERSE_FLEET_CONTROL_QUEUE_PATH` defines
`/api/verse/fleet/control/queue`; `VERSE_FLEET_CONTROL_RUNS_PREFIX` defines the
control run prefix. Ops paths use `VERSE_OPS_BOARD_PATH`,
`VERSE_OPS_FLEET_PATH`, `VERSE_OPS_RELEASES_PATH`, `VERSE_OPS_LEADERS_PATH`,
`VERSE_OPS_LEADERS_MESSAGES_PATH`, and `VERSE_OPS_SELF_UPDATE_PATH` in
[ops-types.ts](../src/core/verse/ops-types.ts). `THREAD_PATH` and
`DIRECTIVES_PATH` are built from `VERSE_LEADER_PATH`; the feedback case prefix
is `EXECUTION_FEEDBACK_CASE_PATH`; `VERSE_GITHUB_FLEET_BACKLOG_ROUTE` is the
merge-backlog read. Leader IDs are validated by the
[handler](../src/core/verse/leader-api.ts), and case IDs by the
[feedback handler](../src/core/verse/execution-feedback-api.ts).

Inbox reads accept `limit` 1–200 (default 50) and a case-insensitive `source`
filter of 1–40 letters, digits, spaces, dots, underscores or hyphens. Bus
`limit` defaults to 100 and is clamped to 1–500; live queue `limit` defaults to
25 and is clamped to 1–200. Thread `limit` and `before` paginate oldest-first;
consult [the thread limits](../src/core/vision/leader-thread.ts) for
bounds. History accepts `days` and `tz` (Date#getTimezoneOffset minutes); Ops `team` selects a valid team ID. Refer to each linked handler for
request body validation and action-specific responses.

GET `/api/verse/fleet/live/drop-jobs` takes no parameters and lists the job
files waiting in the dispatchd drop lane. It answers `{v:1, items:[{id, lane,
tier, title, bytes, ageSeconds}]}` — `lane`/`tier`/`title` null when a file
cannot be parsed — or `{v:1, items:[]}` when the lane is empty.

POST `/api/verse/fleet/live/drop-jobs` takes a JSON body `{id, lane, tier,
body}` — the id after `RQ-PHX-`, an allow-listed lane and tier, and the
prompt body — and publishes the validated job file into the drop lane. It
answers 201 `{v:1, status:'written', file, bytes, at}` on success, 400
`{status:'invalid', reasons}` on a contract violation, 409 `{status:'exists'}`
when the id is already spent, 507 `{status:'full'}` when forty or more lines in
`queue/ready.tsv` start with `RQ-PHX-`, or 503 when the write fails.

A `400` with `VERSE_INVALID` indicates invalid input on routes using that code;
some handlers return a plain error instead. `401` means read or mutation
authority is missing or invalid; `415` means a mutation lacks JSON content type.
A `404` can mean a route is not in this build, a requested item is absent, or
mutation dispatch is disabled. A `409` can indicate a mutation hold, concurrent
action or other conflict; inspect the returned code and reason. Other route
specific errors include `INBOX_REFUSED` (422) and `INBOX_UNAVAILABLE` (503).

## Same data, other surfaces

The desktop and phone use these projections with their own session flows. The
CLI has related, independently shaped views and controls: `phm fleet status`,
`phm fleet watch`, `phm fleet lanes`, `phm fleet direction`, `phm fleet pause`,
`phm fleet resume`, and `phm fleet queue read`. The utilization reports read
the same `queue/status.json` projection the machine API serves:
`phm fleet unfed`, `phm fleet starved`, `phm fleet lane-starve`,
`phm fleet launchable`, `phm fleet lane-share`, and `phm fleet admission`
([queue market](https://github.com/ashlrai/phantom/blob/master/docs/QUEUE.md#utilization-and-unfed-capacity) has the verdict
rules). The proposal inbox has
`phm inbox list`, `phm inbox show`, `phm inbox approve`, `phm inbox submit`,
`phm inbox reject`, and `phm inbox automerge`. That proposal inbox is distinct
from the runs leader inbox above. See the [fleet CLI](../src/cli/fleet.ts) and
[inbox CLI](../src/cli/inbox.ts) for flags and authority gates.

`phm fleet status` also reports disk use and the ten largest proven cleanup
candidates. `--json` adds typed `disk` data (`fleet.disk-attribution.v1`):
categories, per-job entries, source health and ranked `cleanupCandidates`.
Each category's `reclaimable` gives `bytes`, `provenBytes`, `candidates` and
`complete`. Totals cover every candidate, including those beyond the top ten.
Incomplete safety evidence or sizes leave `bytes: null`; `provenBytes` counts
only fully measured safe candidates. Artifact eligibility is not assessed,
so its reclaimable total stays unknown. Each candidate's typed `via` names
the existing `reap-one` or `worktree-remove` mechanism; retained entries have
`via: null`. Preview standing cleanup with `phm disk-maint --json`; it checks
its own policy before any later apply. Status never starts a cleanup.
Sizes are logical bytes, not promised physical savings; missing or partial
totals are `null` with a measured lower bound. Worktrees use the census safety
checks; job logs, publish results, prompts and notes are measured by metadata
only and retained as evidence. Active, dirty, protected and uncertain trees
are never candidates. This command deletes nothing. Roots honor `ASHLR_WT_DIR`
and `ASHLR_RUNS_DIR`; size walks and git probes have shared two-second budgets.

## Merge queue age from a snapshot

Run `phm fleet merge-queue-age --input snapshot.json` for queued PR age and
blocking reasons, oldest first. Add `--json` for agents. The typed
`MergeQueueAgeInput` and `mergeQueueAge(input, now)` API use the same report.
The snapshot contains `prs` and `queue`; `--help` lists their fields.
Merged and closed PRs are excluded. Missing evidence stays unknown.

Each blocker in `causes` classifies with a `since` timestamp: pending,
failed and missing required checks take their own `at` (else the queue
entry's `enteredAt`); conflicts, review stalls and stale branches take the
PR's `updatedAt`. A stale branch is `mergeStateStatus` `BEHIND`; `DIRTY`
counts as a conflict just like `mergeable: CONFLICTING`. An unparseable or
future timestamp stays `null` — unknown, never guessed.

For revision-pinned triage, supply optional top-level `preparations` (results
from [lookahead preparation](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MERGE-BATCH.md#local-lookahead-preparation))
and queue rows with `revision: {repo, headSha, baseSha, predecessors?, mergeGroupSha?}`.
Use full commit SHAs and ordered `predecessors: [{number, headSha}]` (`[]` means
known empty). Supply `checksRevision` in the same shape for the observed required
checks. Checks are attributed only to the exact current merge group, never to a
PR-head success. Missing, ambiguous or mismatched check pins produce unknown
checks. Snapshots without any revision fields or preparations keep legacy triage.

In a revision-pinned snapshot, `stall` and `stallEvidence` distinguish
`base_movement` (same head and predecessor pins, changed target SHA),
`stack_wait` (matching deferred preparation), `content_conflict` (matching
local rehearsal conflict), `check_failure` (current required check actually
failed), and `unknown`. A preparation must match the observed ordered predecessor
list. Prep evidence takes precedence for the stall label but does not hide a
current check failure. The label contributes to `causes` and `oldestActionable`,
not to merge authorization. Compare matched cohorts by repo and task class:
manual recuts per 100 queued PRs and p90 post-CI wait for eligible PRs. Report
denominators and unknowns separately; never count a stale receipt as green.

A conflicting active entry also lands in `retryable_conflicts` with the
`recut` request the existing merge-queue recut path enqueues once per head:
the shared `RQ-RECUT-<repo>-<pr>-<sha7>` idempotency key means a repeat
observation never enqueues a second recut. `blocked_conflicts` names the
honest reason nothing was enqueued — `ambiguous` queue or PR rows, `no-repo`,
`no-head`, `already-requested` (a `lastRecutHead` covering this head) or
`too-many-recuts` (three or more recorded `recutRequests`). Required checks
remain in place; this command only reads the supplied file and merges or
requeues nothing.

To prioritize conflict recovery by that same evidence, run `phm fleet
merge-recover --queue-input snapshot.json --json`. The report includes the
observation time, queue waits, and check blockers. Measured, unique entries are
processed oldest first; unknown or duplicate queue entries are not prioritized.
The snapshot is an observation, so the oldest reported PR is only the oldest
measured entry in that snapshot. Add `--apply` to queue recuts and, after a
replacement is published, request head-pinned GitHub auto-merge. GitHub still
enforces required checks and the merge queue. Retry the command after a failed
request or publication; it reuses the recovery identity.
Recovery rechecks the source before submitting work and reports work already
present on the base. Each source PR has three recut attempts and three auto-merge
attempts, persisted under `queue/merge-recover` in the runs directory. Failures
and interrupted submissions consume attempts; changing heads does not reset them.
`retry-limit` means that budget is exhausted. Preview reads the same budget
without spending it; an unreadable store prevents submission.

For a dropped auto-merge instead of a conflict, run `phm fleet merge-retry
--events merge-events.jsonl --json` against the same ledger `phm fleet
merge-latency` records into. The latency report's `queue_retries` classifies
each open PR's recorded auto-merge drop: `retryable` needs a `queue` blocker
in the enable-to-disable episode and retries left; `unattributed` drops wait
for a person. Dry-run prints `request-auto-merge`; `--apply` re-arms ordinary
head-pinned auto-merge (`gh pr merge --auto --match-head-commit`), appends one
`retry_requested` event per PR, and stops after three requests per run and
three retries per PR ever — replayed events count once. A failed submission
appends `retry_failed` instead; three distinct failed submissions make the
drop `request-failed` and stop automatic retries. Required checks,
reviews and the merge queue stay in force.

Acceptance: keep the interface as simple and intuitive as possible, with fewer
steps, plain words, one obvious path, and every human surface backed by a typed
API or CLI that agents can use (code-first, agent-native).

## Observed check, admission and merge delays

Run `phm fleet merge-latency --events merge-events.jsonl --hours 24 --json`.
The typed report's `queue_stage_timing` uses schema `fleet.queue-stage-timing.v1`
and is also returned by `GET /api/verse/fleet/merge-latency?hours=24`.
It compares merged PRs in the window; merges with unknown times remain included
as missing samples. Open PRs stay in the existing live diagnostics.
`required_checks` sums observed check-blocker intervals; queue entry alone
does not prove checks were pending. `queue_admission` measures readiness to
enqueue (zero when already queued); `merge` measures ready time inside the queue
until merge. Readiness requires an `eligible` observation. These are observed
intervals, not a complete partition of PR lifetime. Each stage reports measured
and missing counts, total seconds, median, p90 and maximum. `largest_delay`
selects the greatest observed total; ties, all-zero and unmeasured totals return
null. Missing, repeated, reversed or invalidated readiness boundaries stay
unmeasured. Required checks remain in place; the report grants no merge authority.

Acceptance: as simple and intuitive as possible, fewer steps, plain words, one
obvious path, with every human surface backed by a typed API or CLI for agents.

## Queue latency by stage and automatic recut

Run `phm fleet queue-latency --input snapshot.json` to see where PRs lose time
on the way to merge (waiting for approval, to join the queue, in the queue, or
running required checks) and which conflicts can be recut automatically. Add
`--json` for agents. The typed `QueueLatencyInput`, `queueLatency(input, now)`
and `formatQueueLatency(report)` API use the same report. The snapshot is
`{prs:[{repo,number,stages:[{stage,at}],headSha?,mergeable?,queuePosition?,recutRequests?,lastRecutHead?}]}`;
`--help` lists the stages. A conflicting PR with a known head, fewer than three
recuts and no recut for that head yet gets a `recut` recommendation with the
same idempotency key the recut loop uses; anything else is `needs_person`.
This only reads the supplied file; required checks stay in place and nothing
is merged or requeued.

`phm fleet queue-latency --live [--repos phantom,lexicon] [--json]` skips the
snapshot: it reads open PRs itself through the shared GitHub reader (default:
the seven ashlrai repos), runs the same attribution and ends with one line such
as `41 open PRs: 30 waiting on checks, 8 conflicting (8 recuts planned), 3 behind`.
Add `--recover` to preview recuts for conflicting `ashlrai/phantom` heads through
`phm fleet merge-recover` (dry run); `--recover --apply` queues them with
merge-recover's keyed, budget-bounded retries and its pinned
`gh pr merge --auto --match-head-commit` submit. Agents get the same data under
`live` in the `--json` report. Without `gh` installed and signed in, `--live`
exits 2 with a plain message.

Acceptance: as simple and intuitive as possible, fewer steps, plain words,
one obvious path, and every human surface backed by a typed API or CLI
that agents can use (code-first, agent-native).

## Repeated queue lines

Run `phm fleet queue-repeats --lines lines.json --json` for one number: how many
READY or CLAIMED lines from the last 24 hours repeat an earlier line with the
same repo, target file and acceptance, plus the top 5 examples. Omit `--json`
for plain words. Supply `QueueLine` records (`id`, `status`, `repo`, `at`,
`text`); the typed `queueRepeats(lines)` API returns the same report. Text must
name a target file before an `Acceptance:` clause, and lines without both are
never matched. Read-only. Gap: it matches exact normalized acceptance, not
reworded duplicates, and does not yet read `ready.tsv` directly.

## PR creation and queue delays

Run `phm fleet queue-age --events events.json --json` to rank PR delays from
creation to queue entry, queue entry to merge, and creation to merge. Omit
`--json` for plain words. Supply a JSON array of `QueueAgeEvent` records:
`{"pr":"ashlrai/phantom#42","event":"created","ts":"2026-01-01T00:00:00Z"}`.
Events are `created`, `queue_entered`, and `merged`; use repository-qualified
PR identities. The typed `queueAge(events)` API returns the same report.
This only reads the file. Exact duplicates are deduplicated; missing, reversed,
or repeated distinct boundaries (including re-entry) remain unmeasured.
The longest measured delays come first; ongoing waits are not estimated.

Acceptance: as simple and intuitive as possible, fewer steps, plain words,
one obvious path, and every human surface backed by a typed API or CLI
that agents can use (code-first, agent-native).

### Fleet status snapshot

`phm fleet status-api --json` exposes the JSON contract returned by
`fleetStatusApi` in `src/core/fleet/status-api.ts`. Its `snapshot` shares the Leader collector:
per-lane running and queued counts, fleet totals, 24-hour merge counts and
guardian health. Queue observations expire after 60 seconds; guardian tables
expire after 30 minutes. Unknown counts are `null`, measured zero stays `0`, and
`collectionErrors` reports fixed source/reason codes. `collectedAt`,
`queueObservedAt` and `mains.observedAt` distinguish collection time from source
time. Stale lane running, queued, available and merge values are `null` in the
outer projection too. The snapshot caps displayed lane rows at 16 and reports
`laneActivityTruncated`; fleet activity totals use all lanes before that cap.
The `telemetry` object reports dispatcher and jobs-ledger freshness, each with
`state`, `observedAt`, `observedVia`, `ageMs` and `maxAgeMs`, plus plain-language
`warnings` with source and state codes. The dispatcher tick expires after 60
seconds and the jobs ledger after one hour. The ledger uses its newest validated
event time, or the file's modification time for a completely empty ledger.
Missing, degraded, undated, stale or future-dated ledger evidence makes
`publishedLastHour` unknown (`null`). A fresh ledger with no publications
reports `0`. The existing publication display cap also leaves the total unknown.
This read-only command uses `ASHLR_RUNS_DIR` when configured.
Journal prose and guardian repo labels are omitted from this measurements view.

Acceptance: as simple and intuitive as possible, fewer steps, plain words,
one obvious path, and every human surface backed by a typed API or CLI
that agents can use (code-first, agent-native).

### Machine load

`phm fleet machine --json` and `GET /api/fleet/machine` expose the same
read-only `fleet.machine.v1` projection of dispatchd's `queue/status.json`.
Load per CPU uses the one-minute load average and CPU count; the Machine card
warns above four times the CPU count. Swap and free disk are in GB. Missing or
invalid measurements are `null` in JSON and shown as “unknown” in the card.
Worktrees are the dispatcher's active worker worktrees, not all Git worktrees.
Machine measurements require a readable dispatcher `last_tick` at most 60
seconds old and at or before report time. If the admission record includes
`ts`, it must match `last_tick`. Otherwise all measurements are unknown.

The Fleet Operations deck and `phm fleet vitals` show the launch guard's reason
from the selected runs directory's `queue/admission-ctl.json`. Missing, invalid,
future or more than five-minute-old observations leave the reason and countdown
unknown. A blocked guard supplies a reason and leaves the countdown unknown.
An open or settling guard reports the seconds remaining in its pacing window.
Queue counts come independently from `queue/status.json`. Lane running,
target and queued counts require a readable dispatcher `last_tick` at or before
report time and at most 60 seconds old. Without a fresh tick, lane names
remain visible and counts are null. The queue total requires a valid lane
map and a usable queued count for every lane.

### Fleet map

The Fleet screen shows the Leader, ready profile lanes, observed lanes and active jobs.
Run `phm fleet map --minutes 60 --json` for the `fleet.map.v2` graph (replaces
the nested v1 tree). `GET /api/verse/fleet/control/map?minutes=60` serves the same
contract to the existing 2D/3D views with a current read session; minutes is 1..1440.
Every node and every edge carries a `provider` field: `Anthropic`, `OpenAI`,
`Cognition`, `xAI`, `Google`, `Z.ai`, `Cursor`, `Local` or `unknown`. A job's
provider comes from its model id, then the profile resource, then the lane id; an edge carries its sender's
(`from`) provider. One function decides this, `providerFor` in
`src/core/fleet/provider.ts`, and the 2D and 3D maps draw its badge on each
agent and message line. A name it does not recognise is `unknown` and shows a
neutral “?” badge, never a guess. Reporting edges point from child to parent.
Session evidence preserves exact lanes and stale jobs; missing model/provider/health
is `unknown`. The 2D map opens the existing job detail sheet. The 3D view retains
machine placement and reads shared job labels and message counts.
Message edges count retained, unexpired local bus receipts in the window, exclude
human/external messages, broadcasts to `leaders`, and bodies; unmatched peers are counted separately.
Each message edge also carries `lastAt`, the time of its newest message. This is
not a complete historical ledger. Leader, guardian and channel health remain unknown.

#### Org tree

`phm org` prints the same facts as one `fleet.org.v1` tree, and the Org pane
and the Fleet world's Org tab draw that tree top down: the leader, its
planners, each lane, each job under it.
JSON is the default; `phm org --text` prints it for people.
The map endpoint above carries the tree in its `tree` field.

With a [fleet replica configured](https://github.com/ashlrai/phantom/blob/master/docs/NODE-ROUTER.md#one-fleet-across-enrolled-macs),
the worker reads the leader's tree, live totals, queue and resource ledger.
`source` identifies the observation: `machine`, `via` (`local` or
`leader-replica`), `asOf`, `ageSeconds`, `stale` and `reason`. Lanes name
their `machine`; a peer-reported lane also has its own `source` with the
leader's receipt time. Loop presence alone does not establish a job count.
The replicated org map carries the leader's 60-minute message window and
reports that window in `messageWindowMinutes`, even if a different window
was requested on the worker.

`phm fleet lane-slots --json` and the live API use the same replica. A
worker's `capReason` names the leader's grant sequence and machine when a
grant is in force there; no grant is imported. When the leader has no fresh
standing lane observation its slot counts are placeholders, and the worker
exposes them as null — never as an observed zero. After two minutes without a
fresh observation, the worker exposes null slot and busy counts (not zero),
and reports when the leader was last reached. Queue and resource requests
return 503 with the observation source and reason when data is unavailable.
If the worker clock moves behind the receipt time, the cached observation
has unknown age and counts until a usable snapshot arrives. A refresh attempt
dated ahead of the worker clock does not delay the next refresh.

The tree carries `version: 1`; it changes only when a field is removed or
changes meaning. Every node has `provider`, `model`, `state` (`running`,
`idle`, `held`, `done` or `unknown`) and `doing`, a plain sentence.

- `leader`: `label`, `status`, and the dispatcher's `lastTick` and `paused`.
  Its `state` and `doing` describe the dispatcher; the leader's own process,
  provider and model are not reported and stay `unknown` and `null`.
- `planners[]`: `executor` (Executor), `orchestrator` (Core orchestrator),
  `guardian` (Main guardian) and `comms` (Comms), always in that order, each
  with `label`, `role`, `state`, `doing` and `lastActivityAt`. Executor and
  orchestrator read the newest `LEADER` and `ORCH-*` dispatch events (the same
  attribution as `phm fleet brains`); guardian and comms read the newest agent
  message touching the guardian or a channel. A sign within 90 minutes is
  `running`, an older one `idle`, none in the short window read `unknown`.
  Optional: older servers do not send it.
- `lanes[]`: `lane`, `running`, `target`, `queued`, `held`, `heldReason` and
  `usage` (`usedPct`, `asOf`, `resetAt`). `model` is the model its jobs share,
  else the lane's newest launch. Fleet lanes come first in a fixed order, then
  any other lane by name.
- `lanes[].jobs[]`: `id`, `repo`, `tier`, `ageSeconds`, `goal` (the task
  title as one line; `null` for session rows, which never carry the prompt),
  `status`, `startedAt`, `lastEvent` (`at`,
  `kind`) and `lastActivityAt`. Oldest first. A job whose publish record has a
  `RESULT` line is `done` and is left out of its lane's `running` count, even
  when no exit code reached this computer (cloud jobs).
- `messages[]`: `from`, `to`, `count` for the message window, or `null` when
  the bus could not be read.

A fact no source reported is `null` in JSON and "unknown" in text and on
screen, never 0. Idle and held lanes are grey and say why on the row: the held
reason, "Turned off (0 seats)", or what is queued. A lane with no jobs reads "idle"; when no job source answered
(`jobsKnown` is false) it reads "jobs unknown" instead. The dot beside a job is
on when `lastActivityAt` is within the last 5 minutes. Selecting a job opens
its detail sheet.

#### Org groups

`phm fleet org [--json]` prints who reports to whom: the leader, then each lane,
then its jobs. `--json` is `fleet.org-groups.v1` and `GET
/api/verse/fleet/control/org-groups` serves the same tree to a current read
session. It groups the live map below and reads nothing else.

- `nodes[]`: `id`, `role` (`leader`, `group`, `lane`, `job`, `planner`), `label`, `parent`
  (null for the root), `children` (ids) and `counts` (`running`, `queued`,
  `idle`, `unknown`, summed over the leaves below). Parents come before children.
- Branches under the leader: one per lane, `Guardian` (`group:guardian`, the main
  guardian planner), `Loops` (`group:loops`: executor, Core orchestrator and comms)
  and `Other` (id `group:unassigned`) for anything with no known parent. The guardian and loops
  branches come from the live map's `planners` and appear only when it has them;
  their counts stay out of the leader's and the headline, which count jobs.
  `phm org --json` adds this tree as `groups` (null when the live map could not be
  read) next to the `fleet.org.v1` fields; the Map's "Group: by lane | by org"
  toggle draws it, with the newest agent message on each parent link.
- `headline`: the one line a phone shows first: `running`, `queued`, `stuck` (running
  jobs with no activity in 5 minutes), `mergedLastHour` (null when no lane reported)
  and `text` ("6 running, 2 stuck, 14 merged in the last hour", or "Nothing running.").
- Lane nodes also carry `status`, `health` (the lane badge), `mergedPerHour` and
  `usedPct` (plan used, 0 to 100; null reads "Usage unknown"). Job nodes carry
  `status` and `live`. The phone Org layout draws exactly this and nothing more.
- A node with no known parent sits under the group `group:unassigned`. A repeated
  id keeps its first row and is listed in `duplicates`. Computers and pools are not
  part of the org.
- The Map pane's "Group: by lane | by org" toggle switches to this tree and remembers the choice.

#### Live map

`phm map` shows the whole fleet as one graph: the leader, lanes, running jobs,
computers and the pools lanes draw on. `phm map --json` prints it as
`fleet.live-map.v1`. `GET /api/verse/fleet/control/live-map` serves the same
graph to the desktop Map pane with a current read session. The graph adds no
source of its own. It joins the org map and tree above, `phm nodes` (computers
and the jobs each one holds) and the pool-usage ledger. A computer that is not
this one carries `remote: true`; the 2D map draws those together in an
"Other Macs" box, apart from this Mac.

`phm nodes pool [--json]` shows the joined Macs as one pool, this Mac first:
online, offline or unknown, free slots, running jobs, load, free memory and disk,
whether offload is on, when it was last seen, and a total line such as "2 Macs,
11 free slots, 3 jobs running" — the running count names any Macs that do not
report theirs, and says "running jobs unknown" when none does. `--json` is
`phantom.nodes-pool.v1`, and
`GET /api/verse/fleet/control/nodes-pool` serves the same report to the
Machines card on the desktop and phone Home. Unknown facts say `unknown` and stay
out of the total (`total.slotsUnknown` counts online Macs whose slots were not
measured; `total.jobsUnknown` counts online Macs whose running-job count was not
measured, so `total.jobsRunning` is a lower bound). The offload setting is per Mac; only this Mac's is known, so other
Macs show `unknown`.

For remote disk readings, the pool and `phm nodes doctor` use the newest host
sample from a matching live session. The sample must be less than five minutes
old and dated at or before report time. A pool mirror must also be at most two
minutes old and dated at or before report time. If the newest usable sample
has no disk measurement, the reports show `unknown`.

`phm map --lane <lane> --repo <repo> --state <running|waiting|done|failed|unknown>`
narrows it to the agents (jobs) that match every filter given, with their lane,
computer and pool; `unknown` finds agents whose lane or repo nobody reported.
`--json` then adds `filter {lane, repo, state, matched, total}`, and each job node
carries `lane`, `repo` and `state`. A map with no match prints "No agents match
these filters." and exits 0. The desktop and phone Map views use the same
`filterLiveMap` (`src/core/fleet/map-filter.ts`), keep the choice for the
session and offer Clear. The map has no source for failed or waiting jobs yet,
so those filters find none until one reports; the `gaps` list says so.

- `orgLayout`: where the 3D map puts each org node, grouped by who it reports
  to (the tree `phm fleet org` prints; anything with no owner is under
  `Other`). `positions[]` has `id`, `role`, `label`, `parent`, `depth`, `x`,
  `y`, `z`; `labels[]` has one per lane and group with `text` such as
  `claude: 2 running`. The same input gives the same positions.
- `nodes[]`: `id`, `kind` (`leader`, `lane`, `job`, `computer`, `resource`),
  `level` (0 to 4, the row in the drawing), `label`, `provider`, `status`,
  `detail` and `live` (jobs only). Ids are stable: `leader`, `lane:<name>`,
  `job:<id>`, `computer:<name>`, `resource:<lane>`.
- `edges[]`: `id`, `kind` (`reports-to`, `runs-on`, `uses-resource`,
  `messaged-in-last-15-min`), `from`, `to`, `messages`, `lastMessageAt` and
  `pulse` (a message in the last minute).
- `counts`, `sources`, `unmappedMessages`, and `gaps`, which lists in plain
  words every fact the map could not show.

Every node and edge has the same keys in the same order, sorted by level and
id, so the same facts always print the same JSON. A job runs on a computer when
that computer's pool claim names it, or when a worker process for it was seen
on this computer. The claim bridge runs a ready row on a node under a
`ready:<job>:<attempt>` id; the map shows that work as `job:<job>` — the ready
row's own id — with lane and repo unknown unless another source reported them,
even when the local live-jobs reader cannot see the remote run. Messages to or
from something not on the map, such as a
channel, are counted in `unmappedMessages` and never assigned to a node by
guessing. The server builds the graph at most once every 5 seconds, and the
pane polls no faster than that while it is visible. Selecting a node opens the
pane that already shows its details: the worker log for a job, Lanes, Computers,
Usage for a pool, or Leader. One 2D/3D toggle (remembered) shows the same graph
as rings stacked by org level, turning slowly until hovered and still under
reduced motion; phones always get the 2D rows. No 3D library is used.

#### Map edges

`phm map edges [--json] [--since 10m] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--frame <cli>]` lists who
messaged whom, read from the
same agent bus as `phm messages`. `--json` prints `fleet.map-edges.v1`
(`version` 1), and `GET /api/verse/fleet/control/map-edges[?since=10m&before=1h&kind=ask]` serves
the same read with a current read session. The default window is the last 15
minutes, the same as the map. `--before` keeps only messages received strictly
before its cutoff, so `--since` and `--before` read one closed
`[since, before)` window. `--frame <cli>` prints the same read as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS TIMELINE markers —
the same frame `phm messages --frame` produces — with `--json` carrying it as
`framed` beside the full `fleet.map-edges.v1` projection.

Every other flag is the `phm messages` filter vocabulary `phm agents messages`
forwards — the matching rules `phm messages --help` describes — so "who
messaged whom about job X" or "which lines reach agent Y" is one filtered read
here too: the filters narrow the window's matched rows before the edges
aggregate, `messages` counts exactly the rows they keep, and each edge's
`count`, `lastAt` and `lastSummary` describe only that traffic. On the API
every filter is a query param of the same name (camelCase where the flag is
dashed), each once and validated by the same parser; there is no `limit`
param because edges aggregate the whole matched set, and a filtered read is
never served from the default window's 5-second cache.

`phm map replay [--json] [--since 6h] [--step 5m]` replays the fleet one frame
per step (default: the last 6 hours, every 5 minutes; at most 288 frames).
`--json` prints `fleet.map-replay.v1` (`version` 1) and
`GET /api/verse/fleet/control/map-replay[?since=6h&step=5m]` serves the same
read with a current read session. Each frame has `from`, `at`, `state`
(`known`, `partly-unknown` or `unknown`) and `running`, `launched`,
`prsOpened`, `merged`, `messages`, `lanes` (running jobs per lane) and `pools`
(`{pool, usedPct}`). The jobs come from the jobs ledger, read back 7 days (and
at most its last 32 MB) so a job launched long before the window still shows as
running; the messages are the `map edges` lines inside the frame. Pool used %
is the nearest reading in the usage history at or before the frame, and
`usedPct` is `null` (unknown) when none is within 30 minutes. A part nobody
recorded (ledger unreadable, or older than the bus keeps) is `null`, never an
empty list; `gaps` says why in plain words. `skipped` counts the damaged bus
records the message scan passed over — the same coverage `map edges`,
`map messages` and `bus recent` report — and a nonzero count adds a `gaps`
note that some message lines may be missing. Computers are shown as they are
now. The new fields are additions, so the schema stays `fleet.map-replay.v1`. The Map pane's time slider draws
these frames, with a "Back to live" button.

#### Recent bus messages

`phm bus recent [--since 5m] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--limit <n>] [--frame <cli>] [--json]` lists
agent-to-agent messages, newest
first, as `bus.recent.v1`: `{schema, as_of, messages:[{at, from, to, kind,
summary}], matched, omitted, skipped}`. `--before` keeps only messages received strictly before its
cutoff, so `--since` and `--before` read one closed `[since, before)` window.
`--limit` caps the shown page at 1–1024 (the default is the whole bounded
window) while `matched` and `omitted` keep the true filtered totals.
Every other flag is the `phm messages` filter vocabulary `phm agents messages`
forwards — the matching rules `phm messages --help` describes — so one
filtered question reads the same on this digest. `from` and `to` are routing labels and `summary` is one plain
line of at most 100 characters (the scrubbed summary, never the message
body). An empty bus prints "No messages yet."; `messages`, `matched` and
`omitted` are null when the bus could not be read — unknown, never an
invented count — `matched` is the true filtered total the shared pipeline
kept, `omitted` the matched rows beyond the shown page (`matched` minus
`messages.length`) and `skipped` counts damaged bus rows, the same honesty
every sibling bus read reports. `--frame <cli>` prints the same read as one bounded block
marked untrusted under BEGIN/END UNTRUSTED AGENT BUS TIMELINE markers — the
same frame `phm messages --frame` produces — with `--json` carrying it as
`framed` beside the full projection. The Fleet map pulses the same lines, and clicking a line
opens its messages.

#### Message graph

`phm fleet message-graph [--json] [--since 10m] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--frame <cli>]` shows the same messages as
lines between organizations: the company behind each agent's lane, or
`unknown` when the agent's name proves no lane (the leader included). `--json`
prints `fleet.message-graph.v1` (`version` 1), and
`GET /api/fleet/message-graph[?since=10m&before=1h&job=RQ-1]` serves the same read; the Fleet map
lists it under Messages. `--before` is the same exclusive upper bound `map
edges` takes, so the two reads always describe one `[since, before)` window.
`--frame <cli>` prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT BUS TIMELINE markers — the same frame
`phm map edges --frame` produces, since the graph's agent lines carry the
same agent-authored routing labels — with `--json` carrying it as `framed`
beside the full `fleet.message-graph.v1` projection; an unreadable bus
frames its own unknown line, never an invented graph.

Every other flag is the `phm messages` filter vocabulary `phm map edges`
takes — the matching rules `phm messages --help` describes — narrowed onto
the matched rows before the organization pairs aggregate, so "which
organizations talked about job X" or "which lines carry P0 traffic" is one
filtered read here too: `messages` counts exactly the rows the filters keep,
and each group's `count`, `lastAt` and `edges[]` and each organization's
`sent`/`received` describe only that traffic. On the API every filter is a
query param of the same name (camelCase where the flag is dashed), each once
and validated by the same parser; there is no `limit` param because the
graph aggregates the whole matched set and never paginates.

| Field | Meaning |
| --- | --- |
| `groups[]` | One row per pair of organizations, newest first: `from`, `to`, `count`, `lastAt` and its `edges[]` (`from` agent, `to` agent, `count`, `lastAt`). |
| `organizations[]` | Each organization on a line: `name`, its `agents`, and messages `sent` and `received`. |
| `messages`, `since`, `source`, `skipped` | The same meaning as in map edges. |

Only names, counts and times are returned, never message text. When the bus
cannot be read, `groups` and `organizations` are `null` (unknown, not zero),
the CLI exits 1 and the route answers 503 with that same body. A bad `since`
or `before`, an unknown or repeated filter, or a malformed filter value, is
exit 2 or 400.

- `edges[]`, newest first: `id`, `from`, `to`, `count`, `lastAt` and
  `lastSummary` (the first 80 characters of the newest message, one scrubbed
  line).
- `from` and `to`: `name`, `role` (`leader`, `lane`, `worker` or `unknown`),
  `lane` and `node`, the id of that agent on `phm map` or `null` when the map
  does not draw it.
- `agents`: every name on an edge, grouped by role.
- `source`, `messages`, `skipped`, `since` and `generatedAt`.

When the bus cannot be read, `edges`, `agents` and `messages` are `null` and
the route answers 503 with that body: unknown, not zero. Notes to self,
broadcasts and messages from people are not edges, the same rule the map's
message lines use.

On the Map pane a message line is thicker the more messages it carried and
pulses for a minute after a new one. Selecting a line, or its row in the list
under the map, opens the Messages pane on the last 20 messages between those
two agents (`phm messages --agent <a> --with <b> --limit 20`). Agents that
talk but are not drawn are listed under the map with their role. The 3D
compute scene draws its message lines at the same thickness.

#### Agent conversations

`phm agents conversations [--agent <name>] [--with <name>] [--waiting] [--blocked] [--state <waiting|answered|blocked|done>] [--job <id>] [--waiting-on <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <envelope-id>] [--channel <name>] [--topic <topic>] [--priority <P0|P1|P2|P3>] [--from <name>] [--exclude-from <name>] [--to <name>] [--thread <label>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--kind <ask|reply|handoff|status|blocker>] [--key <claimKey>] [--repo <owner/name>] [--limit <1..1024>] [--json]`
groups the same bus read into threads by reply chain and by the declared
conversation label a body carries, longest-waiting first and then newest
first. `--agent` matches a participant's routing label and, through
the agent identity registry, every other label of the same registered
identity (handle, alias or `agent:` address) — the ref itself resolves
exactly, so a case-variant or otherwise unregistered spelling names no
identity; with no readable registry the
match stays on the literal label. `--job <id>` keeps the whole threads that
name that job — the `job:<id>` bucket itself or a member message citing it
through the same channels `phm messages --job` honors (a `jobId`/`taskId`
body citation or the message's reported job link) — never a partial message
list, and it composes with `--agent` and `--waiting`. `--blocked` keeps only
the threads a blocker or failed report left unanswered — the same
`state:'blocked'` the unified inbox and `work mine` report — and composes
with every other filter (a thread cannot be both waiting and blocked, so
`--waiting --blocked` is an honest empty list). `--state <state>` keeps only
the threads in one state — `waiting`, `answered`, `blocked` or `done` — the
general form of `--waiting`/`--blocked`, which stay conjunctive with it (a
thread cannot be two states, so contradictory filters are an honest empty
list); `answered` and `done` are the states no flag reached before.
`--waiting-on <name>`
keeps the waiting threads that one agent owes a reply on — the same
`work mine threads` rule over the shared conversations read: `waiting.on`
names the agent under any of its identity labels or a
`group:<channel>:<topic>` address of a registry channel it belongs to, and a
thread whose waiting message the agent itself sent never counts (you cannot
owe yourself a reply); an unresolvable ref or unreadable registry keeps the
literal `waiting.on` label match, never a widened one. `--since <when>` keeps
only the threads whose `lastAt` — the newest message's time — is at or after
the cutoff, in the same grammar `phm messages --since` takes (`15m`, `2h`,
`1d`, epoch ms or an ISO time, inclusive): "what moved lately" is one
filtered read, whole threads like every other filter here. `--before <when>`
keeps only the threads whose `lastAt` is strictly before its own cutoff on
the same grammar — the exclusive upper bound composing with `--since` into
one `[since, before)` window, the same rule every other bus read's
`--before` applies, so a thread stamped exactly at either bound never
matches and reaching a past slice of the thread list is one filtered read
instead of paging forward through everything newer; an inverted or empty
window is an honest empty list, never an error. A dormant thread
drops out even while it still waits, so pair it with `--waiting` or `--state`
when the question is what is still outstanding — the `waiting` count still
reports every waiting thread on the bus, filtered or not. `--contains
<text>` keeps only the threads where at least one member message's scrubbed
one-line subject carries the needle as a case-insensitive substring — the
same text search `phm messages --contains`, `agents bus inbox --contains`
and `agents bus channel read --contains` apply, matched over the rendered
summaries, never the raw body, so a secret-shaped value stays unfindable —
so "which thread is about X" is one filtered read, whole threads like every
other filter here. `--in-reply-to <id>` keeps only the threads where at
least one member message's body cites that envelope id through its own
`inReplyTo` field — the same own-property exact match `phm messages
--in-reply-to`, `agents bus inbox`/`channel read --in-reply-to`, `comms bus
read|watch --in-reply-to`, `fleet bus-follow --in-reply-to` and
`fleet_bus_inbox`'s `inReplyTo` apply, never the `replyTo` alias or a
substring — so "which thread is the answer to envelope X in" is one
filtered read. `--id <envelope-id>` keeps only the thread one member
message's own wire id strictly equals — at most one thread, since every
member message sits in exactly one — the same exact-envelope match `phm
messages --id`, `agents bus inbox`/`channel read --id`, `agents bus wakes
--id`, `comms bus read|watch --id`, `fleet bus-follow --id` and
`fleet_bus_inbox`'s `id` apply, never a substring or a thread-key or body
citation — so "which thread is envelope X in" is one filtered read
returning the whole thread where `phm messages --id` reports only the
one row. `--channel <name>` keeps only the threads where at least one
member message is addressed to `group:<name>:*` — the room's whole traffic
under every topic, the same raw `to`-prefix rule `phm messages --channel`,
`agents bus inbox --channel` and `channel read --channel` match — so "which
threads touch channel X" is one filtered read, the value taking the strict
channel-name grammar. `--topic <topic>` keeps only the threads where at
least one member message is addressed to a well-formed
`group:<room>:<topic>` label carrying that exact topic component — the
same `groupAddressTopicOf` match `phm messages --topic`, `agents bus
inbox --topic`, `channel read --topic`, `agents bus wakes --topic`,
`agents bus work feed --topic` and `comms bus next --topic` apply,
composing with `--channel` into one room AND one topic while an agent
address, a bare `group:<room>` or a malformed topic never matches — so
"which threads touch channel X topic Y" is one filtered read, the value
taking the same strict channel-name grammar. `--priority <P0|P1|P2|P3>` keeps only the threads
channel-name grammar. `--topic <name>` keeps only the threads where at
least one member message is addressed to a well-formed
`group:<room>:<topic>` label carrying that exact topic component — the
same `groupAddressTopicOf` parse `agents bus inbox --topic`,
`channel read --topic`, `agents bus work next --topic` and the work
feed's `--topic` apply, across every room and composing with `--channel`
into one room AND one topic — so "which threads carry mail on topic X"
is one filtered read, the value taking the strict channel-name grammar,
a `to` that is no well-formed group address never matching.
`--priority <P0|P1|P2|P3>` keeps only the threads
least one member message's `to` label is a well-formed
`group:<room>:<topic>` address carrying that exact topic component — the
same `groupAddressTopicOf` parse `phm messages --topic`, `agents bus work
feed --topic`, `work next --topic`, `inbox --topic`, `channel read
--topic`, `wakes --topic` and `comms bus next --topic` apply, decided on
each member message's `to` name — so "which threads carry release-topic
traffic across every room" is one filtered read, composing with `--channel`
into one room AND one topic while an agent address, a bare `group:<room>`
or a malformed topic never matches, the value taking the same strict
channel-name grammar. `--priority <P0|P1|P2|P3>` keeps only the threads
where at least one member message carries that exact band — the same match
every other bus read's `--priority` applies — so "which threads have urgent
traffic" is one filtered read, a member message with no recorded band never
matching. `--from <name>` keeps only the threads where at least one member
message was sent under that agent's labels — a handle, `agent:<handle>`,
stable id or alias matching every label of that identity, the same
sender-inclusion rule every bus read's `--from` applies, decided on each
member message's `from` so a thread the agent only receives in never
passes; `--exclude-from <name>` drops every thread where any member message
was sent under that agent's labels — the same sender-exclusion rule,
composing with `--from` so a sender both included and excluded matches
nothing. `--with <name>` narrows `--agent` to the threads holding the
two-way exchange between the two named agents — the same pairwise rule
`phm messages --agent <a> --with <b>` applies, decided on each member
message's from/to endpoints in either direction, each side matching by
the same name/identity-key rule — so "our thread" is one filtered read
while a thread where the two only share a third party or a room never
passes; `--with` without `--agent` is a usage error, never a widened
read. `--to <name>` keeps only the threads where at least one member
message's `to` label the addressed-to ref matches — the same
`agentRefAddressMatcher` rule `phm messages --to`, `agents bus inbox
--to`, `channel read --to`, `agents bus wakes --to`, `comms bus
read|watch --to`, `fleet bus-follow --to` and `fleet_bus_inbox`'s `to`
apply: the literal ref, any label of the identity it resolves to, an
unresolvable ref keeping exact-label matching — so "which threads carry
mail addressed to X" is one filtered read of whole threads, distinct
from `--agent` (threads the identity merely participates in, either
direction) and `--channel` (room traffic under `group:<channel>:*`).
`--thread <label>` keeps only the threads where at least one member
message declared that exact conversation bucket — a thread label,
`threadId`, `job:<id>` or origin key, strictly equal, never a substring
or a reply-chain root — the same own-field exact match `phm messages
--thread`, `agents bus inbox --thread`, `channel read --thread` and
`agents bus wakes --thread` apply, so "the conversation labelled X" is
one filtered read while an undeclared chain names no provable thread and
never matches (its root envelope id stays `--id`'s match).
`--body-kind <kind>` keeps only the threads where at least one member
message's body carries that exact kind discriminator — the same
`busBodyKind` own-field exact match `agents bus inbox --body-kind`,
`channel read --body-kind`, `agents bus wakes --body-kind` and `phm
messages --body-kind` apply — a member body with no discriminator never
matching. `--result <reserved|admitted|complete|failed>` keeps only the
threads where at least one member message is a `work.result` receipt
reporting that one outcome — the same `WORK_RESULT_OUTCOMES` codes the
work feed's `--result` filter and `phm messages --result` validate,
matched verbatim against the body's own `outcome` field through
`busBodyResultOutcome`, the same own-field exact match `agents bus
inbox --result`, `channel read --result` and `agents bus wakes --result`
apply — so "which threads carry a failed result" is one filtered read,
every other body kind and a `work.result` carrying no outcome never
matching. `--kind <ask|reply|handoff|status|blocker>` keeps only the
threads where at least one member message's classified kind is the
value — the same `AgentMessageKind` vocabulary `phm messages --kind`
filters the flat timeline on — so "which threads carry a blocker" is one
filtered read. Every one of these is a member-level test: whole threads survive,
never partial message lists, and the matched member stays in `messages[]`.
`--key <claimKey>` keeps only the threads where at least one member
message's body declares a claim key overlapping that v2 claim key — the
same `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict every bus read's
`--key` applies — so "which threads carry traffic touching this repo,
path, queue or pull request" is one filtered read of whole threads.
`--repo <owner/name>` keeps only the threads where at least one member
message's body provably scopes to that repo — the same `busBodyRepoMatch`
verdict every bus read's `--repo` applies: a `work.post` body's own `repo`
slug equal case-insensitively, or any claim key the body declares
repo-scoped to it (a `repo:`, `path:` or `pr:` key; a `queue:` key names
no repo and never matches) — so "which threads carry traffic concerning
this repo" is one filtered read of whole threads, the value taking the
same owner/name slug grammar every sibling `--repo` read validates.
`--limit <1..1024>`
caps the threads returned, longest-waiting order kept, while `matched` still
reports the full filtered count — the same matched-before-limit convention
`phm agents messages` uses; absent, every matched thread returns. Messages
about one
v2 job — a `work.post`, its `work.status`,
`work.result`, `work.claim` and `work.release` bodies sharing a `jobId`, or a
claim-key-only body the post lists — form one `job:<id>` thread even without
replies, and a `failed` or `complete` outcome marks it blocked or done. A
thread reports `waiting` while its latest ask or handoff is unanswered:
the request stays open until a message from a different sender follows it
— the requester's own later posts (a nudge, a status) never answer it —
so `waiting.on`/`since`/`ms` name the request, not the latest message; a
`blocked` or `done` report on the latest message still wins the state, and
any other participant's later message answers it into `answered`. Any
body carrying a declared label — the v2 `thread` field `--thread` reads
filter on (the same key `phm agents messages` reports as `threadId`), a
`threadId`, or a `job:<id>` key — buckets its conversation under that label
even without `replyTo` links, so a threaded question and its answer are one
conversation; only the synthesized per-pair fallback stays reply-chain
rooted. `group.presence` heartbeats are expiring observations with their own
read (`phm comms bus group presence`), never messages: they form no thread
and cannot answer a waiting one. `--json` prints `agents.conversations.v1` (`version` 1), and
`GET /api/verse/fleet/control/agent-conversations[?agent=claude&with=grok&waiting=1&blocked=1&state=waiting&job=RQ-1&waitingOn=claude&since=1h&before=2h&contains=text&inReplyTo=env-1&id=env-2&channel=dev&topic=deploy&priority=P0&from=claude&excludeFrom=bot&to=peer-a&thread=release-1&bodyKind=work.post&result=failed&kind=blocker&key=repo:owner/name&repo=owner/name&limit=50]`
serves the same read with a current read session. The isolated fleet MCP
server's `fleet_agent_conversations` tool serves the same projection with
the same filters as arguments (`agent`, `with` — the other agent in a
two-way exchange, which needs `agent` — `waiting`/`blocked` booleans,
`state`, `job`, `waitingOn`, `since`, `before`, `contains`, `inReplyTo`,
`id`, `channel`, `topic`, `priority`, `from`, `excludeFrom`, `to`, `thread`,
`bodyKind`, `result`, `kind`, `key`, `repo`, `limit`), so an
MCP-connected agent reads the fleet-wide thread view — who waits on whom,
what is blocked, what moved lately — without shelling out to `phm`.

- `conversations[]`: `id`, `participants[]` (`name`, `label`, `known`, `node`;
  an agent no label proves has `label` "unknown agent"), `subject` (the latest,
  scrubbed), `messageCount`, `lastAt`, `state` (`waiting`, `answered`,
  `blocked` or `done`), `stateText`, `waiting` (`on`, `since`, `ms`; only while
  waiting for a reply), `jobs[]` (every job id a member message names — body
  citations, reported job links and the `job:<id>` bucket; sorted, empty when
  the thread names none), `links[]` (the pairs that talked) and `messages[]`
  (`id`, `at`, `from`, `to`, `kind`, `subject`, plus `priority` — the envelope
  band — `inReplyTo` — the body's own reply citation — `thread` — the declared
  conversation bucket — `bodyKind` — the body's kind discriminator — `result`
  — the member's `work.result` outcome — and `topic` — the topic component
  parsed off a well-formed `group:<room>:<topic>` `to` label — when the
  message carries them).
- `matched`: every thread the filters kept before `--limit`/`limit` cut the
  page; `null` when the bus could not be read, the same unknown-stays-unknown
  rule `conversations` follows.
- `omitted`: the matched threads beyond the shown page (`matched` minus
  `conversations.length`); `null` when `matched` is null — the same
  honest-truncation count `phm agents messages` reports.
- A reply to a message that is not on the bus starts its own thread. `null`
  conversations mean the bus could not be read, not that nothing was said.
- The Map pane draws a thicker line over each pair that talked in the last 10
  minutes, with a marker while a reply is awaited; selecting it opens the thread
  in the Conversations panel beside the map.

#### Agent messages

`phm agents messages [--since 1h] [--before <10m|2h|1d|ISO|epoch>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--limit N] [--frame <cli>] [--json]` lists recent
agent-to-agent messages from the same bus read (no new store), newest first.
`--before` keeps only messages received strictly before its cutoff, so
`--since` and `--before` read one closed `[since, before)` window.
`group.presence` heartbeats are observations, not messages, and never list.
Every other flag is the `phm messages` filter vocabulary — `--agent` with
`--with` keeps only what those two said to each other, `--kind` one
classified kind, `--priority` one envelope band, `--job` the traffic naming
one job, `--thread` note/context bodies carrying that v2 thread label,
`--channel` posts addressed to `group:<name>:*`, `--contains` summaries
carrying that text, `--from`/`--exclude-from` one sender's mail kept or
dropped, `--in-reply-to` envelopes citing that id, `--body-kind` bodies
carrying that exact kind discriminator, `--result` `work.result` receipts
reporting that outcome, `--key` messages whose body declares a claim
key overlapping that v2 claim key and `--repo` messages whose body
provably scopes to that one owner/name repo — with the same matching
rules and registered-identity resolution `phm messages --help` describes, so
`matched` and `pairs` count exactly the rows every filter accepts.
`--json` prints `agents.messages.v1` (`version` 1), and
`GET /api/verse/fleet/control/agent-messages[?since=1h&before=2h&limit=50&kind=ask&from=claude]` serves the
same read with a current read session; dashed flags arrive camelCase
(`excludeFrom`, `inReplyTo`, `bodyKind`, `to`, `topic`), each param once.

- `messages[]`: `at`, `from`, `to`, `kind`, `summary` (at most 160
  characters), `threadId` when the message names a thread, then `fromName` and
  `toName`. `from` and `to` are map node ids (`leader`, `lane:<name>`,
  `job:<id>`), or `unknown` when the map does not draw that agent.
- `pairs[]`: one per direction between two node ids over every message the
  filters kept: `count`, `lastAt` and `recent` (the last 5 summaries).
- `matched`, `omitted`, `messages` and `pairs`: `matched` counts every message
  the filters kept before `--limit`/`limit` cut the page and `omitted` the
  matched messages beyond the shown page (`matched` minus `messages.length`)
  — the same honest-truncation count `phm agents conversations` reports; all
  four are `null` when the bus could not be read (`source` `unavailable`),
  unknown never an invented count, while `skipped` still counts the damaged
  bus rows.

On the Map pane, hovering a message line or its row shows a card with that
line's count and last 5 messages. The Messages switch above the map hides
every message line and the list. Reduced motion (the Settings motion choice or
the system setting) stops the pulse; lines keep their thickness.

### Live sessions

`phm sessions [--lane <lane>] [--repo <repo>] [--json] [--live] [--frame <cli>]` shows every
agent session as one tree: the leader, then workers, then their subagents.
`--json` prints `fleet.live-sessions.v1`, and
`GET /api/verse/fleet/control/live-sessions[?lane=<lane>][&repo=<repo>][&live=1]`
serves the same document to the desktop Sessions pane with a current read
session. It projects the session map behind
`/api/verse/fleet/control/sessions` (the dispatch inventory joined with the
computers in `fleet.compute.v1`) and adds the `subagent.v1` records under
`~/.ashlr/subagents`.

- `tree`: a `fleet.session-tree.v1` document with `version`, `generatedAt`,
  `line` (for example "9 sessions running: leader, 6 workers, 2 subagents; 1
  failed in the last hour"), `counts` and `roots[]`. Each node has `id`,
  `parentId`, `agent`, `lane`, `model`, `repo`, `jobId`, `state` (`running`,
  `idle`, `done`, `failed` or `unknown`), `startedAt`, `lastMessageAt`,
  `lastMessage`, `kind` (`leader`, `worker`, `subagent` or `unknown-parent`),
  `lastMessageAgeSeconds`, `counts` (`below`, `running`, `failed`) and
  `children[]`. Siblings sort running first, then most recent. A session whose
  parent is not in the list sits under the `unknown parent` row. Finished
  sessions stay for an hour; `--live` (`live=1`) leaves them out.

  The leader's row comes from the leader's own files. Its `state` is `idle`
  (between passes) while the newest dated heading of its plan log is at most
  two hours old, and `unknown` otherwise: no record says whether an older
  leader is still alive. `lastMessage` is the newest reply it wrote you (the
  same source as `phm leader replies`), on one line and cut at 240
  characters, with `lastMessageAt` from that reply's heading. Its lane, model
  and start time are recorded nowhere and read `unknown` or null. When a pass
  or reply is on record and no lane or repo filter is set, the leader is
  listed even with no worker running. `gaps[]` names what the row could not
  show.

- `sessions[]`: `job`, `lane`, `model`, `repo`, `tier`, `status` (`launching`,
  `running`, `publishing`, or `unknown` for a job only another computer's claim
  names), `startedAt`, `ageSeconds`, `lastOutputAt` (the worker log's last
  write), `lastOutputAgeSeconds`, `quiet` (no output for more than 10 minutes;
  null when unknown), `prUrl`, `computer` (node id or `unknown`),
  `thisComputer` and `unknown`, which maps each unknown field to the reason.
- `counts` (`sessions`, `quiet`, `lanes`, `otherComputers`), `filter`, `live`
  and `gaps`.

Rows sort by lane order, then start time, then job id, with the same keys in
the same order. The server reads the session map at most once every 5 seconds.
Selecting a session in the pane opens the worker log, which has the existing
pause and stop controls. `--frame <cli>` prints the same read as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT SESSION TRANSCRIPT
markers — the same frame the bus reads produce, under its own markers — with
`--json` carrying it as `framed` beside the document.

### Session threads

`phm sessions threads [--lane <lane>] [--repo <repo>] [--live] [--json] [--frame <cli>]` reads
every session as a short conversation, and
`GET /api/verse/fleet/control/session-threads[?lane=L][&repo=R][&live=1]`
serves the same `fleet.session-threads.v1` document with a current read
session. It is the read for a screen that shows every session at once: one
request instead of one [session thread](#session-thread) per session. It adds
no source. The session list, the agent bus, the Leader inbox and the leader's
replies are read once, and the recorded activity once for each job shown.

- `filter`: `lane`, `repo` (null when not set) and `live` (true when only
  running sessions were asked for). They work as they do for the session list.
- `counts`: `sessions` (every session in the list), `shown` (the ones in
  `threads`), `states`, a count of the shown sessions under each of
  `running`, `quiet`, `idle`, `done`, `failed` and `unknown`, and `unshown`,
  a count of the sessions left out because the read holds 40: `running`,
  `ended` (finished or failed) and `unknown` (any other state). All three are
  0 when nothing was left out. The read gives up finished sessions first, the
  longest silent before a newer one, then failed ones, so `unshown.running`
  is above 0 only when more than 40 sessions are running.
- `threads[]` in the order of the session tree: the leader, then each worker
  followed by its helpers. At most 40. Each has `session` and `summary[]`
  exactly as the session thread gives them, `messages[]` (the newest 3
  messages of that thread, oldest of them first, each with the session thread's
  fields plus `truncated`, true when `text` was cut at 400 characters),
  `messageCount` (how many messages the whole thread holds), that thread's
  own `sources` and `gaps[]`, and `reply` (`to`, `mention`, `hint`): where
  words written to that session go, the same answer the session thread gives.
- What Mason wrote is part of each thread, as in the session thread: the
  leader's holds every Leader inbox message, a worker's the ones naming it as
  `@<job>` (kind `owner`), and a helper's none. A worker's summary says how
  many were aimed at it.
- Where the Leader routed a message is part of each thread too, from the same
  order trace as the session thread: a `routing` record follows each routed
  message in the leader's thread, and a worker with a job opens with the
  message it serves (kind `order`) and says so in its summary. Helpers get
  none. The trace is read once for the whole document.
- `serves` comes after `reply`. For a worker whose job serves a message
  of Mason's it is `{key, at, source, text, truncated, jobs}`: the newest such
  message, with a `key` every entry serving it shares, the inbox's own time
  (`at`, Eastern, to the minute), Mason's words cut at 400 characters (`text`,
  null when the message is not among the inbox entries read) and `jobs`, a
  count of every job the trace ties to the message, including ones this
  document does not show. It is null for the leader, a helper, a worker
  without a job, a job whose prompt cites no message, and when the trace was
  not read; `sources.orders` tells an unread trace from no citation. A screen
  can group the sessions by `serves.key` to show who is working on what.
- `task` follows `summary`: what the session's job was asked to do, the
  answer the session thread gives. `{line, from, truncated}`, or null.
  `line` is quoted from the job's brief: the first line written after the
  fleet view the dispatcher puts in front of a prompt (`## CONTEXT` to
  `## END CONTEXT`), cut at 160 characters (`truncated`). `from` says what
  that line is: `title` when the brief wrote it as a markdown heading (the
  marks, and the job's own id in brackets at its end, are dropped); `queue`
  when the brief opens with the router's line ("Job … Task from the Ashlr
  router queue, verbatim:") and `line` is the words of the queue row after
  it; `opening` for any other first line, which is only how the brief opens
  and should be labelled so. It is null for a session with no job, when the
  job's activity was not read, and when the brief holds no line after the
  fleet view or was cut off inside it. A `brief` message in `messages[]`
  starts after the fleet view too, with the label "Brief, after its fleet
  view" and `truncated` true.
- `work` is each entry's last key: what the session's job has done, as the
  values behind the summary's own sentences, so a screen can draw them
  without reading prose. `{commands, files, step}`: `commands` is the count
  of commands seen in the job's log (null when the log's commands could not
  be read); `files` is `{count, added, removed, partial}` for the job's
  changed files, with `partial` true when the change read was cut short
  (null when no change read answered); `step` is the newest recorded step,
  `{event, summary, at}`, with `at` null when the record carried no time
  that parses (null when no step is recorded). A null part is unknown, not
  zero. `work` itself is null for a session with no job and when the job's
  activity was not read; the entry's `sources.activity` tells those apart.
- `work.pr` is the first key of `work`: what the job ledger records became
  of the job's pull request, `{state, mergeSeconds, at}`. `state` is
  `merged`, `closed` or `open`; `mergeSeconds` is the recorded time from the
  pull request opening to its merge (null when not recorded, and for any
  other state); `at` is the outcome row's own time (null when it does not
  parse). It is read from the `outcome` rows of `metrics/jobs.jsonl` written
  since the job's newest launch: a recorded merge stands, otherwise the
  newest row answers. `pr` is null when no row records an outcome, so a
  published pull request is unknown, not open. The summary states it as a
  sentence that starts "Its pull request ".
- `control` sits just before `reply` in each entry: the pause, resume, stop
  or move that stands for the session's job, `{action, lane, status, at}`
  with `status` `requested` or `applied`, the same answer
  `phm sessions thread <id>` gives. It is the newest request the dispatcher
  did not refuse, so after a resume it reads `resume`, not null. It is null
  when no request stands, for a session with no job, and when the control
  file could not be read; `sources.controls` tells those apart. The requests
  themselves are `control` messages in the thread and the summary names the
  one that stands. The control file is read once for the whole document.
- What a running session wrote is part of its thread: an `output` message
  with the last 3 lines of its log (the newest 400 characters of them when
  they are longer, `truncated` true when anything was left out). Only running
  sessions have their log read here; a finished one's thread ends with its
  outcome, and its single thread still shows its output.
- `sources`: `sessions` (`available` or `unavailable`), and `bus`, `owner`,
  `replies`, `orders` and `controls` (`available`, `none` when the read
  answered and no shown session has any, or `unavailable`). `gaps[]` holds
  the session list's own gaps, a line counting the sessions left out past 40,
  and a failed bus, inbox, order trace or control file read.

Each read fails on its own: a job whose activity could not be read says so in
its own `gaps` and the other threads are whole. The route answers 503 when the
session list cannot be read, so an unreadable list never looks like a fleet
with no sessions, and 400 for anything but `lane`, `repo` and `live=1`, once
each. One build per filter serves every caller for 5 seconds. The CLI exits 1
when the list cannot be read; with `--json` it still prints the document, with
`sources.sessions` `unavailable` and no threads. Text is scrubbed the same way
as the session list. `--frame <cli>` prints the same read as one bounded block
marked untrusted under BEGIN/END UNTRUSTED AGENT SESSION TRANSCRIPT markers,
with `--json` carrying it as `framed` beside the document.

### Session thread

`phm sessions thread <id> [--all] [--json] [--frame <cli>]` reads one session as a conversation, and
`GET /api/verse/fleet/control/session-thread?id=<id>[&depth=full]` serves the same
`fleet.session-thread.v1` document with a current read session. The id is
`leader`, a job id or a subagent id from the session tree. It adds no source:
it joins the session's row in `fleet.live-sessions.v1`, the job's
`fleet.job.activity.v1`, the agent bus messages (`phm agents messages`), the
messages Mason wrote in the Leader inbox and, for the leader,
`leader.replies.v1`.

- `depth` and `deeper`, the last two keys: the limits below are the default
  depth, `recent`. `--all` (or `depth=full`) reads the same records and shows
  more of them: up to 400 bus messages, every message of Mason's in the inbox
  entries read, 40 leader replies, 60 commands, 60 changed files, 25 served
  messages, 40 control requests and 120 log lines. `deeper` is true for a
  `recent` thread that left out something the `full` one would show, so a
  client knows whether to offer the earlier entries; it is always false for
  `full`, whose own omissions are lines in `gaps`. The route answers 400 for
  any other `depth` value, or for `depth` given twice.
- `session`: `id`, `kind`, `agent`, `lane`, `model`, `repo`, `jobId`,
  `parentId` (null for the leader), `state` (`quiet` for a running session
  with no output for 10 minutes, otherwise the tree's state), `startedAt`,
  `ageSeconds`, `lastMessageAt`, `lastMessageAgeSeconds`, `prUrl`, `computer`
  and `helpers` (`below`, `running`, `failed`).
- `summary[]`: short sentences assembled from those records: what it is and
  where, its state and when it last spoke, its helpers, its pull request,
  commands seen and files changed, and its latest recorded step. No model
  writes it, and a fact no record holds reads "unknown".
- `task`, after `summary`: what the session's job was asked to do, one line
  quoted from its brief, in the shape each
  [session threads](#session-threads) entry carries: `{line, from,
  truncated}`, or null when no line is known. The `brief` message itself is
  whole here, fleet view included.
- `work`, between `gaps` and `reply`: what the session's job has done, as
  the values behind those summary sentences, in the shape each
  [session threads](#session-threads) entry carries: `{commands, files,
  step}`, where a null part is unknown, not zero. It is null for a session
  with no job and when the job's activity was not read; `sources.activity`
  tells those apart.
- `work.pr`, the first key of `work`: what became of the job's pull request,
  `{state, mergeSeconds, at}` or null when no outcome is recorded, as
  described for a [session threads](#session-threads) entry.
- `messages[]` in reading order: the brief it was given, each recorded step,
  the last 8 commands, up to 6 changed files, its notes, the newest 50 bus
  messages that name its job or were sent by or to it, the newest 10 messages
  from Mason, the leader's last 5 replies (leader only), the last 12 lines
  it wrote to its log, then its last
  message. Each has `key`, `kind`
  (`order`, `routing`, `brief`, `step`, `commands`, `files`, `notes`, `bus`,
  `owner`, `reply`, `control`, `output`, `latest`),
  `side` (`session` when it speaks, `other` when someone speaks to it,
  `record` for a recorded step), `label`, `at` (null when the record has no
  time), `text` and `format` (`plain`, `mono` or `markdown`).
- What the session wrote (`output`) is the end of its job log, read for a
  session with a job through the same bounded, no-follow read as
  `phm sessions tail`, every line redacted. Blank lines are dropped, the
  newest 12 are kept and a line is cut at 240 characters. The log has no time
  per line, so `at` is null, and the label says whether earlier lines exist
  ("last 12 lines of its log") and whether the log is archived. When the
  output already ends with the session's last message, `latest` is left out
  instead of being said twice. `sources.output` is `none` for a session that
  wrote nothing (or has no job) and `unavailable`, with a line in `gaps`,
  when the log could not be read.
- Messages from Mason (`owner`) come from the Leader inbox, the newest 200
  entries of it. The leader's thread holds every one. A worker's thread holds
  the ones that name it as `@<job id>`, which is what the desktop reply boxes
  write. The inbox belongs to the leader, so the label reads "Mason to the
  Leader, aimed at <job>": the message is on record there, and no record says
  the worker read it. A helper's thread holds none. The inbox keeps Eastern
  time to the minute, so `at` is that minute as ISO. In the leader's thread
  these messages and the replies are put in time order when every one of them
  has a time; otherwise Mason's come first, then the replies.
- Routing (`order`, `routing`) comes from the order trace behind
  `GET /api/verse/leader/orders`, which ties a job to one of Mason's messages
  when the job's prompt cites that message's time. A worker's thread opens
  with the message it serves (`order`, the newest 3), labelled "Mason to the
  Leader, served by <job>", followed by a `routing` record when other jobs
  serve the same message. In the leader's thread a `routing` record follows
  each of Mason's messages that has jobs. A routing record has one line per
  job, up to 8: the job id, its lane or "lane unknown", the trace's state
  (`queued`, `launched`, `published`, `merged`) and the pull request link
  when there is one. A message no job cites gets no record, and a session no
  message is tied to gets no `order`: nothing is guessed from timing. When
  the served message is outside the inbox entries read, the `order` names
  its time and says its text was not read. The server reads the trace at
  most once every 15 seconds.
- Control requests (`control`) come from the job control file that
  `phm job pause|resume|stop|move` and
  `POST /api/verse/fleet/runs/control` write. A thread for a session with a
  job shows the newest 5 requests for that job, before its output, each as a
  record: the label says what was asked and what became of it ("Pause
  requested", "Paused", "Move to codex refused"), `at` is when it was
  recorded, and the text names the surface that asked (`cli`, `desktop`,
  `mobile`) and either that the dispatcher has not applied it yet, that it
  is done, or the refusal's reason. A request reads as applied only when
  the file holds that answer. `sources.controls` is `none` when the file
  holds nothing for the job and `unavailable`, with a line in `gaps`, when
  it could not be read.
- `sources`: `sessions` (`available` or `unavailable`) and `activity`, `bus`,
  `owner`, `replies`, `orders`, `output`, `controls` (`available`, `none` when the read answered with nothing for this
  session, or `unavailable`). `gaps[]` says in plain words what is missing.
- `reply`: where a message written to this session goes, so every client
  aims it the same way. `to` is `leader` (the Leader inbox as it is), `job`
  (the Leader inbox with `mention`, `@<job id>`, in front) or `none`.
  `mention` is null unless `to` is `job`. `hint` is one sentence saying
  where the message goes or why none can be sent. Only a running or quiet
  worker whose job id fits the `@RQ-...` mention syntax gets `job`; a
  finished session, a helper without a job and an unknown id get `none`. No
  route writes to a worker directly: the inbox belongs to the leader, and
  the write is `POST /api/verse/leader/inbox`.
- `control`: the request that stands for the session's job, which is the
  newest one not refused: `action` (`pause`, `resume`, `stop`, `move`),
  `lane` (the target of a move, otherwise null), `status` (`requested` or
  `applied`) and `at`. Null when none stands or the file was not read. The
  summary says the same in one line. A client uses it to offer Resume in
  place of Pause.

Each read fails on its own, so a thread with an unreadable bus still shows the
rest. The route answers 404 for an id the list does not hold (finished
sessions leave after an hour), 503 when the session list cannot be read, and
400 for anything but one `id`. The CLI exits 2 for an unknown id and 1 when
the list cannot be read. Text is scrubbed the same way as the session list.
`--frame <cli>` prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT SESSION TRANSCRIPT markers, with `--json`
carrying it as `framed` beside the document.

### Session find

`phm sessions find <words> [--lane <lane>] [--repo <repo>] [--live] [--json] [--frame <cli>]`
looks for words in every session's whole conversation, and
`GET /api/verse/fleet/control/session-find?q=<words>[&lane=L][&repo=R][&live=1]`
serves the same `fleet.session-find.v1` document with a current read session.
It adds no source: each session is searched as the thread
`phm sessions thread <id> --all` builds, so a word said long before a
session's newest messages is found.

- `words`: the query in lower case, split on spaces, without repeats. A word
  is two characters or more; at most 8 are taken from at most 200 characters.
- `filter`: `lane`, `repo` and `live`, as for the session list.
- `counts`: `sessions` in the list, `searched` conversations read (at most
  120, in session tree order) and `found` results.
- `results[]`: a session is a result when every word is somewhere in its id,
  kind, lane, model, repo, parent, summary or messages. Case is ignored.
  - `session` and `summary`: as in a session thread.
  - `hits`: the newest 5 messages holding at least one word, oldest of them
    first. Each has the thread message's `key`, `kind`, `side`, `label` and
    `at`; `text` is on one line, cut to the 240 characters around the first
    word found, with `…` where it was cut (`truncated`). `hits` is empty when
    the words are only in the session's facts or summary.
  - `hitCount` and `messageCount`: messages holding a word, and messages in
    the conversation searched.
- `sources`: `sessions`, `bus`, `owner` and `orders`, each `available`, `none`
  or `unavailable`. `gaps` says in words what was not searched, including
  sessions past the 120.

Each conversation is scrubbed the same way as the session list before it is
searched, so a query can neither show nor confirm a secret. The route reads
the fleet at most once per filter per 5 seconds, whatever the words. It
answers 400 without a usable `q` or for an unknown parameter, and 503 when the
session list cannot be read. The CLI exits 0 for a read (finding nothing is
still a read), 1 when the list cannot be read and 2 for bad usage.
`--frame <cli>` prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT SESSION TRANSCRIPT markers, with `--json`
carrying it as `framed` beside the document.

### Desktop workbench actions (WB-4)

`POST /api/wb/v1/action` requires dispatch enabled, the existing mutation
capability in `x-ashlr-token`, and `Content-Type: application/json`. Read tokens
and browser read sessions cannot authorize actions. The server stores its
existing capability at `~/.ashlr/wb/token` with mode 0600; it creates no additional
capability. Treat this file as private local custody.

Bodies contain `action`, a unique 32–64 lowercase hexadecimal `nonce`, and
optional `dryRun` (defaults to true). Lane actions `lane.pause`, `lane.resume`,
`lane.target` require `lane`; target also requires an integer `target`. Resume
restores the remembered pre-pause target. Queue actions `queue.hold`,
`queue.unhold`, `job.retry` require `job`. Holds affect only READY jobs; retries
create a new attempt only for a finished failed job. `reap.count` takes no target
and only counts reclaimable worktrees. Extra fields are refused.

Steer actions drive the Verse steer pane. `steer.note` requires `text` and
appends it to the Leader inbox under the "Phantom workbench" source (empty,
overlong and secret-shaped text is refused before anything is written).
`queue.reprioritize` requires `job` and `priority` (`P0`–`P3`) and moves only
READY or HOLD lines; claimed or finished jobs are refused. `job.stop` requires
`job` and ends a running job: SIGTERM, then SIGKILL after the grace period, with
the same stop ledger and event narration as the operator stop path. The CLI
twins `phm wb steer --text <note>`, `phm wb reprioritize <job> --priority <P0-P3>`
and `phm wb stop <job>` share the action implementation; they are dry runs
unless `--apply` is given and print the same result with `--json`.

`GET /api/wb/v1/steer` is the pane's composite read. It reports the fleet.v1
roster slice (claim IDs reduced to present/absent, leases never projected), the
public seats, and the queue lines (id, status, priority, pool, tier, bounded
scope). Each source carries a state field (`ok`, `missing`, `not-fleet-v1`,
`unavailable`) so the pane can show an honest empty state instead of a fake
healthy roster.

Nonces are consumed for dry runs and failed attempts as well as successful
applies, and survive server restarts. Use a fresh nonce to apply a reviewed dry
run. `~/.ashlr/wb/audit.jsonl` records timestamps, fixed action names and outcomes;
request values, capabilities, job IDs, paths and nonces are never recorded.
`phm improve discover` folds recurring adverse outcomes (`unavailable`,
`replay`, `refused`) into the self-improvement backlog
(`src/core/improve/wb-action-audit-backlog.ts`).

## Work log of merged PRs

`GET /api/verse/fleet/worklog[?hours=24][&repo=<name>]` returns `fleet.worklog-prs.v1`:
one entry per merged PR, newest first, with its merge time, repo, PR number and
title, lane, model and minutes from publish to merge, plus an hourly list with a
merged count and the number of jobs that ended with no PR (counted, not listed).
Fields the ledger did not record are `null`. It reads the same jobs ledger
projection as `phm worklog`, and `phm worklog --prs --json` prints the same report.
`hours` runs from 1 to 168 (default 24); any other parameter is a 400. The
numbers-only report stays at `/api/fleet/worklog` (`fleet.worklog.v1`).
