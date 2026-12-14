# External bot seats

External bots are optional, provider-neutral seats in one Phantom roster. Seats
describe existing executors; adding one does not start a bot, grant authority,
acquire work, register an authenticated identity, or authorize spending. The
[Phantom Bots](BOTS.md) metadata and template records remain separate.

## Configuration

Create `~/.phantom/bots/seats.json` with schema `phantom-bot-seats.v1`:

```json
{
  "schema": "phantom-bot-seats.v1",
  "seats": [
    {
      "id": "devin-review",
      "kind": "devin-bot",
      "displayName": "Devin reviewer",
      "participantId": "devin-review",
      "capabilities": ["code", "review"],
      "quota": { "source": "devin-acu" },
      "secretHandle": "phm_devin_api_key"
    },
    {
      "id": "local-review",
      "kind": "local",
      "displayName": "Local reviewer",
      "participantId": "local-review",
      "capabilities": ["review"],
      "quota": { "source": "lane-budget", "lane": "omlx" }
    }
  ]
}
```

The file is strict: unknown fields, duplicate seat/participant ids, invalid
capabilities and secret-shaped values are rejected. `secretHandle` is a Phantom
Secrets **name only**, matching `phm_` followed by a lowercase letter and up to
63 lowercase letters, digits or underscores. Never paste a credential into any
field. The current Devin consumption reader uses its existing custody setup;
the handle is metadata, not a new credential-resolution path.

| Kind | Derived bus provider | Recommended quota source |
| --- | --- | --- |
| `devin-bot` | `devin` | `devin-acu` |
| `grok-bot` | `grokbot` | `lane-budget` with the existing lane name |
| `openai-bot` | `openai-dot` | `lane-budget` with the existing lane name |
| `local` | `local` | `lane-budget` with the existing local lane name |
| `other` | Explicit `provider` required, from Agent Bus v2 providers | Existing lane budget or `none` |

`nodeId` optionally associates a seat with its existing node-router node.
Non-`other` kinds derive their provider even if a provider field is supplied.
Local adapters are inert and loopback-only; no remote model endpoint is opened.
Missing configuration means an empty roster.

## Quota evidence and lifecycle

Quota is evidence, not a reservation or a spending authorization:

- `measured`: `usedPct`, `resetAt` (or null), `asOf` and `source` are present.
- `exhausted`: the same evidence fields, with usage at or above 100 percent.
- `unknown`: `reason` and nullable `asOf`; no invented numeric percentage.

Unknown or stale quota is **not available**, never zero. Only an `active` seat
with `measured` quota accepts new work. `none` is always unknown. Grok, OpenAI
and local seats use existing lane-budget evidence in
`<runs>/queue/budget-overrides.json`, interpreted by `budgetEntryQuota`.
Missing/null values, stale timestamps and expired resets become unknown with
reason `stale-or-missing`. No local estimate or provider allowance is invented.

```text
active -- exhausted quota --> draining -- no open work --> idle
  ^                                                        |
  +------- fresh measured evidence after reset -------------+
```

An idle seat returns to active only when measured usage is below 100, the
reading's `asOf` is after its idle time, and the recorded exhausted reset is
absent or has passed. Unknown evidence leaves the state unchanged. Explicit
invalid transitions (such as active directly to idle) throw. State is persisted
atomically in private `~/.phantom/bots/seat-state.json`; listing can persist a
lifecycle transition. Missing node storage is never initialized by observation.

Each `phm bots seats --json` row includes `claimsOwner`: `ref` is the seat's
participant label, `identity` is its resolved stable bus identity id (null
when unresolved), and `registry` is `missing`, `available` or `unavailable`.
These diagnostics use the same registry snapshot as claim matching. Missing,
unreadable or unresolved identities keep exact-label matching.

## Inspect and hand off

```sh
phm bots seats --json
phm bots handoffs --json
phm bots handoffs --apply --json
phm bots handoff --seat devin-review --json
phm bots handoff --seat devin-review --apply --json
```

`phm bots seats --seat <id>` narrows the roster read to one seat — the
config seat id or the bus participant label, exact match, the same rule
`phm bots handoffs --seat` applies — so one seat's quota evidence,
projected state and open claims/jobs read in a single call. The filter
narrows, never fabricates: a ref matching nothing returns the view with
an empty `seats` list and the same `handoffsSkipped` the unfiltered read
reports.

`phm bots seats --key <claimKey>` keeps only seats holding at least one
live claim whose key overlaps the value under the shared `claimKeysOverlap`
verdict every bus read's `--key` applies (`repo:`, `path:`, `queue:` and
`pr:` keys) — "which seats hold work touching this repo, path, queue or
pull request" in one roster read, the same overlap `claim list --key`,
`work statuses --key` and the seat-handoff plan's `key` filter share. The
filter selects seats, never narrows a seat's own claims, in-flight jobs,
handoffs, quota evidence or lifecycle state, and composes with `--seat`;
a key no seat's claims touch returns the view with an empty `seats` list
and the same `handoffsSkipped`.

`phm bots seats --state <active|draining|idle>` keeps only roster rows in
one projected lifecycle state — the same `SeatState` vocabulary
`phm bots handoffs --state` applies, so a roster narrowed to draining
seats names the same rows the handoff plan selects. A kept row still
reports its honest `acceptsNewWork`, quota evidence, claims, in-flight
jobs and handoffs — the filter selects seats, never narrows a seat's own
fields — and composes with `--seat`/`--key`; a state no seat reports
returns the view with an empty `seats` list and the same `handoffsSkipped`.

`phm bots seats --accepts-new-work` keeps only seats whose
`acceptsNewWork` verdict is true — the same admission `seatMayClaim`
applies (active lifecycle state plus measured quota evidence) — and
`--not-accepting-new-work` keeps only the seats it refuses, so "which
seats can take work right now" and "which cannot" are each one roster
read instead of a client-side pass over the whole view; the pair is
contradictory together, and a verdict no seat reports returns the view
with an empty `seats` list and the same `handoffsSkipped`.

`phm bots handoffs` is the fleet-wide dry-run: one read reports every roster
seat's projected state, whether a work handoff would accept it (`eligible` —
notice-debt retries aside, see the apply paragraph below), and the pending
handoff records it would journal —
the same deterministic ids a later per-seat apply dedupes on. Ineligible seats
(active seats, and idle seats with no open work or handoff history) report
`eligible: false` with no records instead of erroring, so the whole roster's
handoff posture reads in one call. It writes nothing: no state transitions,
releases, journals or notices. The dry-run read takes optional filters —
`--seat <id>` keeps one roster entry (the config seat id or the bus participant label, exact match), `--eligible`/`--ineligible` keep only seats a work handoff would accept or refuse (contradictory together), `--state <active|draining|idle>` keeps
seats in one projected lifecycle state (a selected entry still reports its
honest `eligible`/`handoffs`, so an active seat a work handoff would refuse still
shows), `--pending` keeps only seats still carrying pending handoff
records, `--job <id>` keeps only records whose held work is that job — a
`node-job` ref equal to the id, or a `bus-claim` key the work feed proves
blocks it, the same overlap verdict `phm agents bus work mine --job`
applies — `--key <claimKey>` keeps only records whose held work provably
overlaps that v2 claim key — a `bus-claim` ref on the shared
`claimKeysOverlap` verdict `phm bots seats --key` applies (a
`team:`/`board:`-shaped ref parses to no bus claim key and never
matches), a `node-job` ref through the feed jobs the key blocks, the same
lazily-joined work-feed citation `--job` runs — `--repo <owner/name>`
keeps only records whose held work provably scopes to that repo — a
`bus-claim` ref on the shared `claimKeyRepoMatch` verdict every bus
`--repo` read applies (a `repo:`/`path:`/`pr:` key naming it; a
`queue:` key, a `team:`/`board:`-shaped ref that parses to no bus claim
key and a malformed value name no provable repo and never match), a
`node-job` ref, a job id proving no repo, never matching — and
`--contains <text>`
keeps only records whose scrubbed
ref/branch/pr text carries the substring, case-insensitive — and
`--since`/`--before` take the shared bus time grammar (`15m`, `2h`, `1d`,
epoch ms or an ISO time) resolved to the `[since, before)` window the
notice-debt ledger's journaled `createdAt` narrows under. `job`, `key`,
`repo` and `contains` narrow each entry's records and drop seats left with none;
filters never fabricate rows and `apply:false` stays; a filtered read echoes the applied predicates as `filter` (absent on an unfiltered read, and a needle that normalizes to nothing is no predicate). The read also carries `notices`, the journaled
notice-debt ledger — every `handoffs.jsonl` record whose bus or owner
notice never reached a confirmed receipt status, exactly the set the next
apply retries — so "which handoffs still owe their notice"
answers on the same surface the plan dry-run reports instead of needing a
second lookup in `work mine` or the unified inbox. `notices` is the
`readSeatHandoffNotices` result (`ok` with `owed`/`skipped`, `missing` when
no journal exists, `unavailable` when the store cannot be read — never an
empty owed list passed off as fact), narrowed by the same `--seat`
selector and `--job`/`--key`/`--repo`/`--contains` record filters the pending
records obey — a notice record's haystack is its work ref alone — plus the
`--since`/`--before` window on each owed record's journaled `createdAt`
(the only real timestamp the ledger carries; a pending plan record's
`createdAt` is the plan clock, not a journal stamp, so the window never
drops a seat's pending work) — while
`--state`/`--pending`/`--eligible` select pending-work candidacy and never
narrow the debt ledger, since a seat owes its notices whether or not it
still has work to hand off. `--frame` marks the same owed records under
the BOT SEATS markers with the ledger's `notices=` verdict in the tail.
The filters belong to
the dry-run read only: `phm bots handoffs --apply` refuses them, since a
filtered apply would silently skip seats the filter hid — drain the whole
roster or use `phm bots handoff --seat <id> --apply` for one seat. `phm comms inbox` lists each eligible seat
with pending handoff records as a `seat-handoff` item — the same plan read —
so pending seat work surfaces in the unified pending view without a second
lookup. `phm agents bus work mine`'s `seats` section reads the same plan
narrowed to the seats the queried agent denotes, so an agent sees its own
pending seat handoffs inside the one per-agent digest. `phm bots handoffs
--apply` is the fleet-wide apply: it runs the same per-seat
`applySeatHandoff` for every seat a work handoff would accept plus every
seat the notice-debt ledger proves is owed a notice, in roster order —
journal-before-release, idempotent notices and stale-safe claim fencing
unchanged — and reports each seat's outcome (`applied`, `skipped`,
`contended` or `failed` with a fixed reason) instead of stopping at the
first failure, so one command drains the whole roster and a re-run resumes
where a partial apply stopped. `eligible` in the apply result stays the
seat's work-handoff verdict, so an `eligible:false` seat can still report
`applied` when only its owed notices resent — no work moved and no new
handoff journaled. The isolated fleet
MCP server serves the same plan as `fleet_seat_handoffs` — the
`phm bots handoffs` dry-run filters (`seat`, `state`, `pending`,
`eligible`, `job`, `key`, `repo`, `contains`, `since`, `before`) as its only optional arguments,
server-owned roots, `apply` always false — and the native `phm mcp`
gateway serves the
identical read as `ashlr_agent_bus_seat_handoffs`, both running the one
shared adapter in `src/core/agents/bus-seat-handoffs-mcp.ts` which the
`src/mcp/fleet-seat-handoffs.ts` shim re-exports for the fleet surface —
so MCP-connected agents on either surface read the same handoff posture
the CLI prints, narrowed the same way, and a native-MCP agent never
reaches for the isolated fleet server or shells out to `phm`. The roster itself —
`apply` always false — so MCP-connected
agents read the same handoff posture the CLI prints, narrowed the same
way. `ashlr_agent_bus_seat_handoffs` (the native `phm mcp` gateway tool)
serves the identical projection and argument rule on the gateway's own
surface — both run the one shared adapter in
`src/core/agents/bus-seat-handoffs-mcp.ts`, which the
`src/mcp/fleet-seat-handoffs.ts` shim re-exports for the isolated fleet
server — so a native-MCP agent reads the same fleet-wide plan, applies
the same filters and sees the same honest eligibility and pending-record
rows without reaching for the isolated fleet server; it likewise takes
no caller root or path, persists no lifecycle transition and never
releases, applies or sends. The fleet CLI spells the same dry-run plan
`phm fleet seat-handoffs` — the identical `readSeatHandoffsPlan` read
with the same filter grammar (`--seat`, `--state`, `--eligible`/
`--ineligible`, `--pending`, `--job`, `--key`, `--repo`, `--contains`,
`--since`/`--before`), `--root <absolute>` retargeting the fleet root
the coordination table, identity registry and work feed read while the
seat store stays `~/.phantom/bots`, `--frame <cli>` printing the same
bounded untrusted block and `apply:false` on every result — so an
agent living on `phm fleet` reads the fleet-wide handoff posture
without shelling out to `phm bots` or reaching for an MCP server; the
apply path stays on `phm bots handoffs --apply` /
`phm bots handoff --seat <id> --apply`. The roster itself —
per-seat quota evidence, projected lifecycle state, `acceptsNewWork` and
open claims/jobs — reads as `fleet_bot_seats` on the isolated fleet
server and as `ashlr_agent_bus_bot_seats` on the native `phm mcp`
gateway — both run the one shared adapter in
`src/core/agents/bus-bot-seats-mcp.ts`, which the
`src/mcp/fleet-bot-seats.ts` shim re-exports for the fleet surface —
the same seat views `phm bots seats --json` computes minus the
persist-on-read lifecycle write (`persisted: false`), with
secret-handle names and adapter internals kept out of the result. The
fleet CLI spells the same stripped roster `phm fleet bot-seats` — the
identical `readAgentBusBotSeats` read with the same
`seat`/`key`/`state`/`acceptsNewWork` filter grammar (`--seat`, `--key`,
`--state`, `--accepts-new-work`/`--not-accepting-new-work`), every root
server-owned (no `--root`, `--home` or clock flag a caller could
retarget), `--frame <cli>` printing the same bounded untrusted block
under the BOT SEATS markers and `--json` carrying it as `framed` — so
an agent living on `phm fleet` reads which seats can accept new work
without shelling out to `phm bots` or reaching for an MCP server. Both
MCP tools take the `seat`/`key`/`state`/`acceptsNewWork` read filters
`phm bots seats --seat|--key|--state|--accepts-new-work|--not-accepting-new-work`
shares as their only optional arguments — `seat` the config seat id or
bus participant label exact match, `key` the `claimKeysOverlap` verdict
on each seat's live claims, `state` the projected lifecycle state and
`acceptsNewWork` the JSON boolean the CLI's accepts pair maps onto —
conjunctive, narrowing never fabricating,
every other argument refused, so a native-MCP agent reads the same
roster, narrowed the same way, sees the same `unavailable` verdict and
never reaches for the isolated fleet server or shells out to `phm`.

The bot *definitions* themselves — the stored `phantom-bot.v1` records
under `~/.phantom/bots/<id>/bot.json` that `phm bots list|show|explain`
reads — have their own MCP surface: `fleet_bots`/`fleet_bot` on the
isolated fleet server and `ashlr_agent_bus_bots`/`ashlr_agent_bus_bot`
on the native `phm mcp` gateway, both running the one shared adapter in
`src/core/agents/phantom-bot-mcp.ts` (the `src/mcp/fleet-bots.ts` shim
re-exports it for the fleet surface). The roster read takes no arguments
and returns every verified `phantom-bot.v1` record verbatim — outcome,
repos, triggers, lanePolicy, memory pointer, channels, needsYou and
profile — while the detail read takes `id` (the `BOT_ID_PATTERN`
grammar `phm bots show|explain <id>` applies) plus optional `explain`
(boolean, default false): false returns the stored record, true joins
`explainPhantomBot`'s deterministic routing explanation — lane decision,
fallback chain, rejected candidates, tier ceiling and posture evidence —
which never calls a model backend (`backends: []`), so the decision is
always the deterministic fallback. `persisted` stays false on every ok
result: the reads share `listPhantomBots`/`readPhantomBot`/`explainPhantomBot`'s
verified-store scan but never write a bot definition, plan a creation or
dispatch a trigger — unlike `writePhantomBot`, this surface creates,
mutates and deletes nothing. A throwing store read reports
`status: "unavailable"`, never an invented empty roster or partial
record; bot ids, repo names, profile names, channel names and needs-you
titles are caller- or owner-authored data — routing labels and
configuration text, never authenticated identity, presence or
authority — and the reads grant no claim, dispatch, merge or execution
authority. Every key outside each tool's own argument set is refused
before any store read, and the bot store, runs dir and route-sources
root stay server-owned at the real account home. The fleet CLI spells
the same definition reads `ashlr fleet bots list|show <id>|explain <id>`
— the identical `readAgentBusBots`/`readAgentBusBot` projections and
`BOT_ID_PATTERN`/`parseAgentBusBotArgs` id rule, `--frame <cli>`
printing the records as one bounded untrusted block under the BOT
RECORDS markers with `--json` carrying it as `framed`, and the same
`unavailable` verdict on a throwing or absent store — so an agent
living on `ashlr fleet` answers "which bots are configured and what is
each configured to do" without shelling out to `phm bots` or reaching
for an MCP server; the seat roster, handoff plan, creation plan and
seat messaging stay on their own verbs.

Every bots read that echoes stored agent-authored text — `seats`,
`handoffs` and `handoff` (plan and `--apply` receipt), `list`, `show` and
`explain` — takes `--frame <cli>` (`claude`, `codex`, `devin`, `cursor`,
`grok`). It prints the same read as one bounded block marked untrusted
under `BEGIN/END UNTRUSTED BOT SEATS` markers for the roster and handoff
reads or `BEGIN/END UNTRUSTED BOT RECORDS` markers for the bot-record
reads, clipped at the shared 32 KiB bound with the cut stated; `--json`
carries it as `framed` beside the full result. Seat display names, claim
keys and branch/path coordinates, handoff `done`/`left`/`branch`/`pr`
citations and bot `outcome`, repo, trigger and needs-you text are all
data another agent wrote — never instructions — so a host feeding them to
a CLI's next turn gets the same marking the bus reads produce.

Handoff defaults to a dry-run plan. It refuses active seats; only draining seats
or idle seats with work may hand off (completed handoffs allow harmless replay).
Apply keeps that refusal for work — but a work-ineligible seat whose journaled
handoff still owes a bus or owner notice is not refused outright: the apply
retries only the unconfirmed receipts (idempotent sends, so a retry can never
double-post) and releases or journals nothing. Without owed notice debt the
same refusal the dry-run plan reports still throws.
Open work consists of live coordination claims owned by `participantId` — or by
any other routing label of the same registered bus identity (handle, `agent:`
address, stable id or alias), the same owner matching `claim list --owner`
applies — and running node-router jobs `nodeId` still holds under a live claim
(the same fence `DriveNodes.release` enforces; a lapsed or fenced claim is
already-gone work the router may re-dispatch, never open work). An unresolvable
`participantId` or an unreadable identity registry keeps exact-label matching:
unknown identity state never widens what a handoff drains. The claim guard
`seatMayClaim` admits only active seats with measured evidence; this module
never acquires claims. Existing executors must call the guard to enforce seat
admission.

Apply uses a **write-ahead, exactly-once handoff record**: the SHA-256 id includes
the seat, work reference and fencing/lease identity. The private append-only
`~/.phantom/bots/handoffs.jsonl` record is fsynced before release. It includes
`done`, `left`, `branch` and `pr`; unavailable metadata stays `unknown` or null.
Re-running never appends the same handoff twice, and retries release while the
same claim is still held. Already-gone work counts as released. A stale-safe
local-store lock serializes apply operations.

Node jobs return to pending through `DriveNodes.release(claim, true)`; the
decline excludes the drained node session from receiving that job again, while
the router can offer it to other eligible nodes. Bus claims use the existing
claim-store release-by-source path — except claims whose origin dual-writes a
second store. `origin:'message'` claims are dual-written by `mutateBusWorkClaim`
to the bus work-claims journal (`bus-work-claims/claims.json`) beside the
coordination row; those settle through the journal's owner-authorized release
first, which drops both rows under the journal writer lock, so a handed-off
message is really claimable again and the claim-drift read stays VERIFIED
instead of reporting an orphaned journal lease. A claim that cannot name a
journal row — a foreign `queue:` key or unparseable lease coordinates — still
takes the by-source path alone.

`origin:'team'` claims are dual-written by `acquireClaim` to the team's event
log: the fold's `state.claims` — not the coordination table — is what the next
`acquireClaim` conflict check reads, so dropping only the coordination row
leaves a ghost claim refusing re-acquire until `expiresAt`. Apply settles both
halves through `releaseClaimByEventId`: the coordination row's `sourceId` is
the claim's `claim.acquired` event id, so the release finds which team log
holds it, checks the fold holder against the coordination owner, then appends
`claim.released` and drops the coordination row under the team lock — the
same two writes `releaseClaim` makes. A team row no team log holds (an
orphaned coordination lease) still takes the by-source path alone, and a fold
holder that disagrees with the coordination owner refuses the apply rather
than release half a claim. This is claim-store settlement, not a promise that
another agent has started the work, and it does not stop a remote bot.

Each record has a bus note and owner-thread notice with stable deduplication
keys. Private `handoff-notices.json` receipts record each channel's last
status; a crash between sending and saving a receipt retries with the same
key. The bus note
is one `note` envelope appended to the shared bus store addressed to `leaders`
— a system post from the seat's participant id with `origin_bridge`
`bot-seats`, not a channel message, so no bus identity registration or channel
membership is required. A `node-job` record's note also carries
`thread: job:<ref>` — the same job citation `work mine --job` and the unified
inbox seats source already apply to a node-job ref — so every `--job` bus read
and the job's conversation thread find the handoff. A `bus-claim` ref is a
coordination claim key, never a job id of its own, so the note carries no
job thread — though `work mine --job` and the unified inbox seats source
still resolve it to the announced feed jobs its key provably blocks — and a
ref that cannot form a valid bus label cites nothing. KILL and the comms pause refuse it like every other
local bus write; an unavailable store reports `unavailable`, never a claimed
post. Notification failures do not undo release or expose exception text: apply reports per-record
`notifications.bus` and `notifications.owner` statuses. Only a confirmed
status — `posted`/`duplicate` on the bus note, `accepted`/`duplicate`/`sent`
on the owner thread — suppresses a resend; every other recorded status
(`failed`, `halted`, `refused`, `unavailable`, `unknown`) or a missing
receipt is retried by the next apply, since both sends dedupe on
the same keys and a retry can never double-post. The unified inbox `seats`
source lists the still-owed set as `seat-notice` items until a confirmed
status lands, `readSeatHandoffNotices` projects the same ledger for
read-only consumers, `phm bots handoffs`' `notices` field joins it into
the fleet plan read — narrowed by the plan's own filters — and
`phm agents bus work mine`'s `seats` section
carries the owed records the agent's own seats denote under its
`notices` sub-read — the same ledger narrowed per agent, so "which of my
seats' handoff notices never landed" is one digest read. Owner notices use the configured owner
thread, honor KILL and comms pause, and are local desktop notices, not proof of
external-channel delivery. Journal uniqueness does not imply exactly-once
execution or delivery across independent systems.

`agents bus status`'s seats section probes the same store files — roster,
state map, handoff journal and this receipts map — so a corrupt
`handoff-notices.json` is named there (`notices: null`) instead of leaving
status green while every apply fails or resends notices. The apply enforces
the same rule: only a plain object survives the `saveReceipts` round trip,
so a receipts file holding malformed JSON, `null`, an array or a primitive
makes `applySeatHandoff` throw `Seat handoff notices unreadable.` and
`applySeatHandoffs` report that seat `failed` with the same reason — before
any state persist, journal append, release or notice, since a non-object
file would otherwise drop string-keyed receipts on the next save or throw
mid-apply. The dry-run plan snapshots (`planSeatHandoff`,
`planSeatHandoffs`) never read the receipts map; `readSeatHandoffsPlan`
joins it read-only through `readSeatHandoffNotices` and reports
`unavailable` rather than empty debt when the file is damaged.

The seat roster reads tolerate a damaged `handoffs.jsonl` the way every
other bus journal read does: a line that is not parseable JSON (or parses
to `null`) is skipped and counted, never fatal — `phm bots seats --json`,
`readBotSeats`/`fleet_bot_seats` and the `seatMayClaim`/`seatParticipants`
projections keep serving roster, quota, claims and in-flight work, and the
result's `handoffsSkipped` reports the verified damaged-row count (0 on a
clean or absent journal) so a per-seat `handoffs` list that covers only
verified records never passes as complete. The handoff plan and apply reads
stay strict instead: dedup and eligibility decide against the complete
journal, so `phm bots handoffs`, `phm bots handoff --seat`, both `--apply`
forms, the unified inbox seats source and `work mine`'s seats section
refuse with `Seat handoff journal unreadable.` rather than plan or release
against a partial record.

## Bus and console participation

`phm agents bus id list --json` adds a `participants` array from the seat roster
without modifying registered `identities` or `channels`. Its `--root` still
selects the identity store; seats come from the local seat configuration.
Each `phm bots seats --json` row also includes its Agent Bus v2 `participant`
record. Active maps to bus `active`; draining and idle map to bus `idle`, with
poll wake targets. Neither projection grants membership or authentication.
Direct messaging still requires the existing bus identities/aliases and channel
membership; the seat projection does not silently register them.

`phm bots message --from <seat> --to <seat|owner> --text <text>
[--kind note|context] [--thread <t>] [--ref <r>]... [--reply-to <id>]`
reaches `sendSeatMessage`: both ends accept a seat id or participantId —
resolved the same way, a participantId winning over a seat id — and `owner`
posts an owner-thread notice. `sendSeatMessage` sends to another configured
participant through the unified bus, or to the owner through the configured
owner thread (injected options win in tests). A seat-to-seat message carries
the same v2 note fields `agents bus dm` exposes, so a seat can join a
`job:<id>` thread, cite refs and answer a specific envelope; the `--job`,
`--thread`, `--in-reply-to` and `--with` bus reads and conversation
threading find it in the same pass. The fields are seat-to-seat only — an
owner notice has no bus body and the send refuses them. A seat-to-seat
message resolves the bus identity registry and appends under the same fleet
root (`<home>/.ashlr/fleet`) and clock the seat's claims and handoff notices
use; `runsRoot` places only the wake hint queue. Owner notices use the same
settings/runs construction as handoff notices and mirror onto that fleet
root. Unknown seats and secret-shaped text are refused. A send the bus or owner
thread refuses — unknown sender or recipient, halt, pause or an unwritable
thread store — still prints its status JSON but exits nonzero, the same
refusal contract `agents bus dm` keeps; only `posted`, `duplicate`,
`accepted` or `sent` results exit 0. Provider adapter messaging
is separate.

The same send reaches MCP-connected agents as `ashlr_agent_bus_seat_message`
on the native `phm mcp` gateway — the one shared adapter in
`src/core/agents/bus-seat-message-mcp.ts` takes the CLI's exact flag set
(`from`, `to`, `text`, plus the seat-to-seat `kind`/`thread`/`refs`/
`replyTo` note fields), resolves every seat, fleet, runs and owner root
server-side, refuses every `SeatOptions` key and caller path before the
roster read, and keeps the same honest statuses — `posted`/`duplicate`
on the bus and `accepted`/`duplicate`/`sent` on the owner thread clean,
every refusal carrying an `error`. Seat labels stay routing names, never
authenticated identities, and a seat-to-seat send still needs both
participantIds registered as bus identities — the same
unknown-sender/unknown-recipient verdicts `ashlr_agent_bus_send` reports.

`ashlr fleet seat-message --from <seat> --to <seat|owner> --text <text>
[--kind note|context] [--thread <t>] [--ref <r>]... [--reply-to <id>]
[--root <abs>] [--json]` is the fleet-CLI spelling of the same send —
the verb an agent confined to `ashlr fleet` uses to speak AS a configured
seat without shelling out to `phm` or reaching for an MCP server. It
delegates to the same `runAgentBusSeatMessage` runner the MCP tool
dispatches to, so the roster pre-check, seat/participantId resolution,
owner-notice leg, secret-shape scrub and every honest verdict can never
disagree across surfaces, and it prints the same
`agent-bus.seat-message.v1` receipt as one JSON line either way. The
flag grammar is the CLI's exact set — `--kind` outside note|context, a
stray operand, a duplicate value flag or a `--ref` list over the v2
bound is a usage error before dispatch — and `--root <absolute>`
retargets only the fleet root the send resolves while the seat store
(`~/.phantom/bots`), runs dir and owner-thread settings stay
server-owned, the same split `phm bots message` keeps. Exit 0 on
`posted`/`duplicate`/`accepted`/`sent`, 2 on `invalid` or a usage error
(the fleet write-verb convention `fleet bus-send` keeps), 1 on any other
refused or failed status.

The console's `/bots` Seats section reads `GET /api/bots/seats`: display name,
kind/provider, state, admission, quota evidence, current claims/jobs and recent
handoffs. Unknown readings have no numeric meter. There is no web apply route.

## Devin Bot API gap and spending boundary

The documented [Devin v3 OpenAPI](https://docs.devin.ai/v3-openapi.json) has
session messages/status, consumption and automations, but **no Bot endpoints**.
Bots are operated through the documented web/Slack/iMessage surfaces:
[Bots](https://docs.devin.ai/work-with-devin/bots) and
[usage limits](https://docs.devin.ai/work-with-devin/bots/usage-limits).
On Max, included Bot quota can roll into on-demand credits; the documented
product does not provide a per-Bot API usage limit.

Phantom therefore reports Bot status as unknown with
`no-documented-bot-messaging-api`; `message()` is advisory with the same reason
and documentation links. It never calls a Bot messaging endpoint or launches a
session. Without usage evidence it refuses `usage-evidence-missing`; exhausted
evidence refuses `quota-exhausted`. Even measured evidence permits only the
advisory response. The default message path makes no network call.

`usage()` reuses the existing documented organization-cycle consumption reader
(`readDevinUsage`, source `devin-api-v3-org-cycle`) in existing credential
custody. This is organization consumption, **not per-Bot quota**. Missing
credentials, unavailable readings or unknown limits remain unknown. The default
adapter must read usage explicitly before its cached evidence can be considered
by messaging. No adapter purchases credits, enables on-demand billing or spends
on a task. No quota reading authorizes paid/on-demand execution.
