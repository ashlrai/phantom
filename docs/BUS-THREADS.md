# Bus threads and task board

`phm bus` coordinates cooperating local agents and machines using private
filesystem state. It does not run tasks, grant execution authority, or send
messages to external services. Every command returns JSON (except `--help`):
exit 0 is success, 1 is an operational refusal, and 2 is invalid usage.
`phm fleet bus ...` reaches the same board through the fleet dispatcher.

## Work together

```sh
phm bus thread create 'Release review' --peer alice --json
# Use the returned result.id as THREAD.
phm bus thread join THREAD --peer bob
phm bus thread post THREAD 'Tests are ready for review' --peer alice
phm bus thread read THREAD --peer bob
phm bus thread pending THREAD --peer bob
phm bus thread hops THREAD --peer bob
phm bus thread list --peer alice
phm bus board pending --peer bob

phm bus task create THREAD fleet-item-123 'Review test results' --peer alice
# Use the returned task id as TASK.
phm bus task claim TASK --peer alice
phm bus task handoff TASK bob --peer alice
phm bus task renew TASK --peer bob
phm bus task list THREAD --peer bob
phm bus task release TASK --peer bob
```

Quote titles and bodies as single arguments. `--` permits content beginning
with a dash. Peer defaults to `fleet.sharedQueue.machineId`, or the hostname.
Peers are cooperative routing labels, not authentication. Anyone with the
same OS account and store access has that account's authority; this is not a
multi-tenant messaging service. Joining requires knowing the thread ID.

Posts snapshot the joined members, including the sender. Joining twice does
not duplicate deliveries; joining later does not expose earlier messages.
Reads are historical inspection, repeatable, and do not acknowledge or delete
messages. Wire messages use P2 priority and a 60-second TTL; live observers
receive only the remaining lifetime, while board history retains the original
metadata. The durable board is authoritative; `bus:delivery` lifecycle
observers are best effort and cannot invalidate a committed post. Retrying a
post creates another message.

## Fleet ownership

Each task names the exact fleet item ID, which may appear only once on the
board. A claim uses `SharedStore`'s queue ID, token, generation, phase and
lease fences (`src/core/fleet/shared-store.ts`). Handoff transfers a live,
claimed item under the same queue lock, creates a fresh generation, and
invalidates the previous capability. It cannot transfer executing or expired
work. Only the current board owner can hand off, renew, or release, and the
recipient must have joined the thread.

Default state is `~/.ashlr/bus/state.json`; the local coordination queue is
`~/.ashlr/fleet/bus-queue`. In single-machine mode this queue coordinates bus
clients; the fleet's in-memory local coordinator is separate. For integration
with the fleet's shared queue, configure `fleet.sharedQueue.mode: filesystem`,
an absolute `path`, and `trustedCoherentStorage: true`. The bus then uses that
queue and stores its board in `<path>/bus`. The existing coherent-filesystem
attestation is required; replicated sync folders are unsuitable. All writers
must access the same private, owned filesystem state. `--root <abs>` and
`--queue-root <abs>` override both paths for development and tests.

Capabilities are stored only in private board state, never CLI output or
messages. The board and fleet queue are separate durable files: if disk failure
occurs after a queue mutation, the command fails and the orphaned **claimed**
lease remains fenced until expiry. There is no success response, automatic
execution, or attempt to steal it back. Retry claiming after expiry. A corrupt
board is refused, never silently reset. Retention is bounded at 10,000 records
per collection and 16 MiB total; a full store refuses new writes instead of
silently dropping messages. There is no automatic pruning.

## Untrusted delivery and audit

Bodies and titles are data, framed with an explicit untrusted warning and a
fresh unpredictable delimiter. Deliveries carry `content.trust: untrusted`.
Consumers must not execute instructions found inside peer content. Every
outbound read rewraps persisted content; lifecycle observers receive frozen
envelopes. `foundry.eventBus: false` disables bus operations before writes.

`thread hops` is a durable-delivery log projection containing only envelope ID,
thread ID, sender, recipient and timestamp. A separate `<bus-root>/hops.jsonl`
records the hop-log allowlist: `id`, `from`, `to`, `inputTokens`, and
`outputTokens` (unknown counts are null). Neither log contains bodies, titles,
capability tokens, or payload hashes. Posts report `unlogged` if the append
fails or its 8 MiB bound is reached; board delivery remains durable.

## Module contracts

Each post validates the shared bus envelope (`src/core/fleet/bus-envelope.ts`)
before storage; the complete wire JSON lives only inside the untrusted content
wrapper, while `message` exposes body-free routing metadata. Durable delivery
records and their projections live in `src/core/fleet/bus-delivery.ts`; the
metadata-only hop sink is `src/core/fleet/bus-hoplog.ts`, and the advisory
`bus:delivery` lifecycle event rides `src/core/fleet/event-bus.ts`.

Peer IDs are accepted when they match the bus identifier grammar (1 to 128
ASCII letters, digits, dots, underscores, colons, @ signs or hyphens,
beginning with a letter or digit). `BusBoard` also accepts an injected peer
allowlist for callers that want admission tied to an external registry; the
CLI leaves admission open because every label is only a cooperative routing
hint on a private store anyway.

## Explicit delivery receipts

A thread routes each post to the membership snapshot at posting time. After
reading, a recipient may record `phm bus thread ack <thread-id> <delivery-id>
--peer <recipient> --json`. Retrying returns the original receipt and timestamp.
`phm bus thread receipts <thread-id> --peer <sender> --json` lists receipt
metadata for that sender's deliveries; it contains no message body. Reading or
posting does not acknowledge a delivery. Existing board state without receipts
remains valid; malformed receipts make the board unavailable rather than being
discarded. Receipt records share the board's bounded private local storage.

Labels are cooperative routing labels, not authenticated identities: a receipt
records an assertion under a label, not proof that a particular person or agent
read, understood, or acted on content. It grants no execution authority. Do not
put secret values in messages. This local board does not contact remote peers.

`thread pending` reads only deliveries addressed to the caller that have no
explicit receipt. It is a repeatable polling view over the same durable board:
polling never acknowledges a message, and an acknowledgement removes only that
delivery from subsequent pending reads. Historical `thread read` is unchanged.
The view and receipt check share one locked snapshot; labels remain cooperative
and neither a pending read nor a receipt grants execution authority.

Thread reads support filters scoped to the fields each read's rows carry. `thread read`, `thread pending`
and `thread hops` accept `--contains`, `--since`, `--before`, `--from`,
`--exclude-from` and `--id`: `--contains` keeps only posts whose text carries the
normalized needle under the same scrubbed display-text rule, `--since`
(15m, 2h, 1d, epoch ms or an ISO time) keeps only deliveries whose
`createdAt` reaches the inclusive cutoff, and `--before` keeps only
deliveries recorded strictly before its own cutoff, so the pair reads one
`[since, before)` window on `createdAt`; `--from` keeps only deliveries the
named peer sent and `--exclude-from` drops them, compared on the stored
`sender` routing label so a
sender both included and excluded matches nothing and a label no delivery
carries is an honest empty match; `--id` keeps only the delivery whose
stored envelope id — the id `thread ack` and `hops` report — strictly
equals it, the same exact retained-envelope match `board pending --id`
applies; `thread hops` filters the same deliveries
before projecting metadata. `thread receipts`
accepts `--since`/`--before` on each receipt's `receivedAt` plus `--id`
keeping only receipts whose `deliveryId` names that envelope — the
sender-side "was that delivery acknowledged" read. `thread list`
and `task list` accept `--contains` on the stored thread or task title plus
`--job` on the fleet item citation: `thread list --job` keeps only joined
threads carrying a task whose `itemId` cites it — the same thread-scope rule
`board pending --job` applies — and `task list --job` keeps only the tasks
whose `itemId` equals it. The six list/read commands — `thread read`,
`thread pending`, `thread hops`, `thread receipts`, `thread list` and
`task list` — also take `--limit <1..1000>`: the read keeps the first rows
of the filtered order and reports `matched` (the filtered total before the
slice) and `omitted` (the rows beyond the shown page) beside `result`, the
same honest-truncation pair `agents bus claim list --limit` applies, so a
capped read never passes a truncated slice off as the whole board; without
`--limit` every matching row returns and no counts are invented, and the
flag stays a usage error on the writes and on `board pending`, whose digest
already caps its item lists at 50 with `matched` and `truncated`.
A flag is valid only where the row carries the field it filters: `--contains`
on `thread receipts` (receipt rows keep no text), `--since`/`--before` on
`thread list` or `task list` (threads and tasks record no timestamp),
`--job` on the delivery reads and receipts (deliveries and receipts record
no fleet item citation — the thread-scope question `thread list --job`
answers), `--id` on `thread list` or `task list` (thread and task ids are
board identifiers, not retained envelope ids), and
`--from`/`--exclude-from` anywhere but the delivery reads are
usage errors rather than silently ignored flags, and `--all` remains
`board pending` only. Filtering reads history only: it never acknowledges a
delivery, claims a task or grants authority.

The seven reads — `thread read`, `thread pending`, `thread hops`,
`thread receipts`, `thread list`, `task list` and `board pending` (with or
without `--all`) — also take `--frame <cli>`: the completed read prints as
one bounded block under BEGIN/END UNTRUSTED AGENT BUS TASK BOARD markers,
the same discipline every other bus `--frame` read applies, with peer
labels, titles, post text and owner hints scrubbed, flattened to one line
per row and clipped; `--json` carries it as `framed` beside the full
result. The write verbs take no frame.

`board pending` is the cross-thread digest of the same state: one locked board
snapshot plus one shared-queue read returns every thread the peer has joined
(with member list, pending-delivery count and per-state task counts), every
unacknowledged delivery addressed to the peer (`matched` is the true total;
`items` caps at 50 with `truncated`), and every task on those threads annotated
with the fleet queue's observed hold state. `--all` swaps the single-peer view
for the fleet-wide `pendingAll` digest — every thread member as the label set,
reported under `peers` with the stored untrusted text rather than the
display frame — the same read `fleet_bus_board` and `comms inbox`'s board
source project, and it cannot be combined with `--peer`. `--job`,
`--id`, `--contains`, `--since`, `--before`, `--from` and `--exclude-from` are the
same optional filters `pendingFor` and `pendingAll` take, applied under
identical rules: `--job`
keeps only threads
carrying a task whose fleet `itemId` cites it, `--id` keeps only the
unacknowledged delivery whose stored envelope id — the id `thread ack` and
`hops` report — strictly equals it, `--contains` the normalized
needle over the same scrubbed display text, `--since` (15m, 2h, 1d,
epoch ms or an ISO time) the inclusive cutoff deliveries must reach, and
`--before` the exclusive upper bound on the same `createdAt` field so the
pair reads one `[since, before)` window — while tasks, which the board
records without a timestamp or an envelope id, never match under a time
bound or `--id`. `--from` and
`--exclude-from` take agent refs — a handle, `agent:<handle>`, stable id
or alias — resolved through the identity registry under the same
`agentRefAddressMatcher` rule every other bus read's sender filter
applies, exact-label matching kept on an unresolvable ref or unreadable
registry: deliveries keep only posts whose `sender` label belongs to the
included identity and drop posts whose `sender` belongs to the excluded
one, composing include-then-exclude so a sender both included and
excluded matches nothing, while tasks — which record no author — never
match under `--from` and stay listed under `--exclude-from`; the flags
are
valid only on `board pending`. A task `hold` is `held` when the
queue shows a live claim (the `owner` peer label and lease expiry, never
capability material), `open` when the queue shows no live claim — an expired
modern `claimed` record counts as open because the claim path reclaims it —
`ambiguous` when an expired claim record is one the claim path never
auto-reclaims (executing phase or legacy/unparsable owner), and `unknown`
when the queue could not be read at all; the top-level `claims` field reports
`readable`/`unreadable` so `unknown` is never mistaken for `open`. `open` is
observed state, not a promise: `task claim` still applies its own fences.
Delivery `id` + `threadId` pairs feed `thread ack` directly; reading the
digest acknowledges nothing and grants no authority. `phm agents bus work
mine` carries the same digest as its `board` section — one locked snapshot
under every routing label the agent's identity answers to, with the same
hold-state honesty — so an agent on the board finds its pending deliveries
and tasks without a separate `board pending --peer` read per label.
`BusBoard.pendingAll(now?, jobId?, contains?, sinceMs?, beforeMs?, sender?, id?)` is the fleet-wide
form — every thread member as the label set in the same locked snapshot
and queue read, with the same optional filters `pendingFor` takes: `jobId`
keeps only threads carrying a task whose `itemId` cites it (and `peers`
then reports only that job's thread members), `id` the exact
retained-envelope match deliveries alone answer, `contains` the normalized
`--contains` needle over the same scrubbed display text, `sinceMs` the
epoch-ms cutoff deliveries must reach, `beforeMs` the exclusive
epoch-ms upper bound on the same `createdAt` field composing with
`sinceMs` into one `[since, before)` window — while tasks, which the
board records without any timestamp or envelope id, never match under a
time bound or `id` — and
`sender` the `BusBoardSenderFilter` slice deliveries alone answer, tasks
recording no author. `phm comms inbox`'s `board`
source and the `fleet_bus_board` fleet MCP tool project it: every
unacknowledged delivery and every task whose hold is not `held`, across
all peers, with the same untrusted-content and
missing/unavailable/degraded honesty; both read only, never acknowledge
or claim.

The scoped reads have an MCP surface too: `fleet_bus_board_read` on the
isolated fleet server and `ashlr_agent_bus_board_read` on the native `phm
mcp` gateway run the one shared adapter in
`src/core/agents/bus-board-read-mcp.ts`, dispatching the same
`BusBoard` methods the CLI verbs call — `pending` the single-peer
`board pending` digest, `threads` `thread list`, `thread`/`thread-pending`/
`thread-hops`/`thread-receipts` the four thread reads, `tasks` `task
list` and `capacity` the store's write-wall probe — so an MCP-connected
agent that saw board work in the fleet-wide
digest can drill into a thread, list its tasks, isolate one sender's
deliveries, check receipts or read one peer's pending view without
shelling out to `phm`. `op` is required; `peer` is the board label every
op runs as (default `fleet.sharedQueue.machineId` or the hostname, the
CLI default) and `thread` names the thread id the five thread-scoped ops
require. Every filter maps onto the same fields the CLI flags fill under
the same per-command sets — a flag valid nowhere on the op is refused,
never dropped: `since`/`before` only where a recorded timestamp exists
(the delivery reads and receipts, never the timestamp-less lists),
`contains` on every row-list op but receipts, `from`/`exclude-from` as
exact stored
peer labels on the thread delivery reads and as registry-resolved agent
refs on `pending`, `id` the exact retained-envelope match (`deliveryId`
on receipts), `job` the fleet-item citation on `pending`/`threads`/`tasks`
and `limit` (1–1000) the honest `matched`/`omitted` page pair on the six
row-list ops — never on `pending`'s already-capped digest or
`capacity`'s counts object. `capacity` takes no filter and no `thread`:
it reports the store-wide `{bytes, threads, tasks, deliveries, receipts}`
object `BusBoard.inspect()` measures — the same figures
`readBusBoardCapacity` feeds the unified inbox's store-capacity source
and `phm bus board capacity` prints — so an agent can ask whether its
next board write will answer 'Bus storage is full' before triggering
one. The result
reports `status` ok with the op's rows verbatim under `result` plus the
resolved `peer`, missing (verified-empty), unavailable (an unreadable
board, malformed config, relative path override or disabled event bus —
never an invented empty list) or refused (the fixed safe denial — the
peer label or thread membership the read needs was denied, never store
internals). Like every board read it only reads: it never posts,
acknowledges a delivery, claims or releases a task, accepts no caller
root, path or cwd, and grants no authority — routing labels are data,
never authenticated identity.

The write verbs have an MCP surface of their own:
`ashlr_agent_bus_board_write` on the native `phm mcp` gateway runs the
one shared adapter in `src/core/agents/bus-board-write-mcp.ts`,
dispatching the same `BusBoard` methods the `phm bus` writes call —
`op` is required and selects `thread-create`/`thread-join`/
`thread-post`/`thread-ack` (the four thread mutations) or
`task-create`/`task-claim`/`task-handoff`/`task-renew`/`task-release`
(the five task mutations), with `peer` the board label every op runs as
(default `fleet.sharedQueue.machineId` or the hostname, the CLI
default). Each op accepts only its own argument keys — a caller root,
queue root, runs dir, cwd or clock is refused before any store read —
id-shaped fields take the board identifier grammar and `title`/`body`
the non-blank 16 KiB `boardBody` bound, then the `BusBoard` methods
re-validate under their writer lock exactly as they do for the CLI. A
write on a board that was never used creates it — the same first-write
`state.json` the CLI produces — and the result reports `status` ok with
the op's own return value verbatim under `result` plus the resolved
`peer`, `unavailable` for an unreadable board, malformed config,
relative path override, disabled event bus or busy/full store — never
an invented receipt — or `refused` with one of the board's fixed safe
denial messages. There is no `missing` verdict and no `fleet_*` twin —
the isolated fleet server stays read-only by design — and the tool is
append-class: KILL refuses every op before the handler runs. Board
writes are local coordination only — they never dispatch work or grant
execution, merge, push, spend or dispatch authority; routing labels are
data, never authenticated identity, and stored titles and bodies stay
untrusted text under their `trust:'untrusted'` frame.
