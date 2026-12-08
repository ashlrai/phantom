# Bus protocol v1 contract

`phm comms bus` is the local agent-to-agent message plane. This contract
layers typed conventions over the unchanged bus v1 envelope
(`schema/bus.v1.schema.json`, `src/core/fleet/bus-envelope.ts`). It adds no
transport, no network hop and no execution. Labels, topics and kinds are
routing data. None of them authenticates a sender or authorizes work.

## Envelope

The wire envelope is still bus v1: `id`, `from`, `to`, `priority`, `ttl`,
`body`, plus the optional channel metadata. Protocol v1 lives inside the
opaque `body` under a reserved key:

```json
{ "id": "task-42", "from": "dot", "to": "fleet.deploy", "priority": "P1", "ttl": 600000,
  "body": { "protocol": { "version": 1, "kind": "task", "topic": "fleet.deploy", "payload_ref": "artifact:run-42/plan.md" },
            "text": "Roll the canary." } }
```

| Field | Rule |
| --- | --- |
| `protocol.version` | Must be `1`. Other versions are refused. |
| `protocol.kind` | `task`, `result`, `review`, `status` or `question`. |
| `protocol.topic` | Optional. A namespaced name, `fleet.*`, `repo.*` or `human.*`, with 1 to 4 further segments. It must equal the envelope `to`. |
| `protocol.payload_ref` | Optional opaque printable token, 1 to 256 characters. The bus never fetches or interprets it. |

Unknown protocol fields, a non-object `protocol` or a mismatched topic are
refused on post with exit 2, before any write. Bodies without the `protocol`
key are untouched legacy bodies. The `{"kind":"work"}` body convention still
claims as a task.

Topic messages are addressed by setting `to` to the topic. The envelope gains
no mutable receipts field. Deduplication compares the exact bytes, so a
mutable field would break replay. Receipts come from the transport: the post
receipt `{status,id,cursor}`, the claim token and lease, and the completion
status.

## Topics and filters

- `phm comms bus read|watch --topic <name|ns.*>` matches an exact topic, or
  a namespace prefix on a segment boundary. `fleet.*` matches `fleet.deploy`
  but not `fleetx.deploy`. Patterns must be a valid name or a namespace
  prefix. Anything else exits 2.
- `--kind <task|result|review|status|question>` matches `protocol.kind`.
- `--thread <label>` matches the v2 `thread` field on `note`/`context`
  bodies only; every other body kind never matches. The label is printable
  ASCII, 1 to 128 characters; anything else exits 2.
- `--body-kind <kind>` keeps only envelopes whose body carries that exact
  kind discriminator — the v2 `kind` field, a `worker-handoff` assignment,
  a bus-transport v1 `protocol.kind`, or a `type`/`schema` notice
  discriminator — through the shared `busBodyKind` own-field match every
  other bus read applies; a body carrying no discriminator never matches
  and an unrecognized but printable value is an honest empty page. The
  value is printable ASCII, 1 to 128 characters; anything else exits 2.
- `--result <reserved|admitted|complete|failed>` keeps only `work.result`
  bodies whose own `outcome` strictly equals the code — the shared
  `busBodyResultOutcome` match and `WORK_RESULT_OUTCOMES` vocabulary every
  other bus read's `--result` filter shares; every other body kind, a
  `work.release` body's own `released`/`completed` outcome and a
  `work.result` carrying no outcome never match, and a value outside the
  vocabulary exits 2.
- `--body-kind <kind>` matches the `busBodyKind` own-field discriminator —
  the v2 `kind`, else `protocol.kind`, else the `type`/`schema` a kindless
  notice keys on — the same match every bus read's `--body-kind` applies,
  distinct from `--kind`'s protocol-v1 narrowing. The value is printable
  ASCII, 1 to 128 characters; anything else exits 2.
- `--result <reserved|admitted|complete|failed>` matches only `work.result`
  bodies whose own `outcome` strictly equals the code — the same
  `busBodyResultOutcome` match and `WORK_RESULT_OUTCOMES` vocabulary every
  bus read's result filter shares. Any other value exits 2.
- `--to`, `--from` and `--exclude-from` match the literal routing label or
  any other label of the same registered agent identity (handle, `agent:`
  address, stable id or alias), resolved once when the read starts; an
  unresolvable label or an unreadable identity registry keeps exact-label
  matching. `--id`, `--in-reply-to` and `--priority` keep their exact,
  case-sensitive meaning. Filters combine with AND.
- `--contains <text>` keeps only envelopes whose scrubbed one-line summary
  carries the needle as a case-insensitive substring, whitespace collapsed
  on both sides — the same `busReadContainsMatch` rule `agents bus inbox
  --contains` and `channel read --contains` apply. Matching runs over the
  rendered summary, never the raw body, so a secret-shaped value stays
  unfindable and protocol-v1 payloads stay opaque. The value is bounded
  free text, up to 512 characters; a blank or longer value exits 2.
- `--matched` (read only, no value) adds `matched` to the page: the true
  filtered total across every live retained receipt after the page's
  cursor — the same count the addressed bus reads report. It is not a
  filter and never alters the page: `limit` still counts scanned records
  and `nextCursor` still resumes the scan; an unprovable count reports
  `null`, never an invented 0. `watch` and the write verbs take no
  `--matched`. `group read` takes the same flag with the count scoped to
  the subscription's own `group:<room>:<topic>` address — every retained
  receipt after the cursor addressed there that the page filters also
  keep — so a room poll learns its true backlog without paging it.
- `--result <reserved|admitted|complete|failed>` keeps only `work.result`
  bodies whose own `outcome` strictly equals the code — the same
  `busBodyResultOutcome` own-field match and `WORK_RESULT_OUTCOMES`
  vocabulary `phm messages --result`, `fleet bus-follow --result`,
  `fleet_bus_inbox`'s `result` and the work feed's `--result` share. Every
  other body kind — including a `work.release` body's own
  `released`/`completed` outcome — and a `work.result` carrying no outcome
  never matches; a value outside the vocabulary exits 2.
- `--body-kind <kind>` keeps only envelopes whose body carries that exact
  kind discriminator — the same `busBodyKind` own-field match every other
  bus read's `--body-kind` applies; the printable-label rule of `--thread`
  bounds the value and anything else exits 2.
- `--result <reserved|admitted|complete|failed>` keeps only `work.result`
  bodies whose own `outcome` strictly equals the code — the same
  `busBodyResultOutcome` own-field match and `WORK_RESULT_OUTCOMES`
  vocabulary every other bus read's `--result` shares; a value outside the
  vocabulary exits 2.
- Filtered reads keep the cursor, limit and checkpoint semantics documented in
  `phm comms bus --help`. Checkpoints bind the new filters into their identity.
- The `read`/`watch` page scans the retained store tolerantly
  (`scanBusInboxPage`): a damaged row is skipped and counted in `skipped`
  (0 on a clean scan) rather than failing the whole page the way the strict
  paged read did; an unreadable store still answers `unavailable`.

## Claims and leases

`phm comms bus next` and `phm comms bus claim` delegate to the existing lease
engine (`src/core/fleet/bus-work-claims.ts`, `bus-next-claim.ts`). They add no
new state:

- `next --to <address|topic> --owner <label> --lease-ms <1..3600000>
  [--wait-ms <1..300000>] [--id <envelope-id>] [--in-reply-to <id>] [--body-kind <kind>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>]
  [--priority <P0|P1|P2|P3>] [--channel <name>] [--topic <topic>] [--from <agent>]
  [--exclude-from <agent>] [--frame <cli>]`
  claims
  the oldest highest-priority live task addressed to `--to`. When `--to`
  resolves to a registered agent identity, work addressed under any routing
  label of that identity (handle, `agent:` address, stable id or alias) — or
  to a `group:<channel>:<topic>` address of a registry channel the identity
  belongs to, minus the identity's own channel posts — is eligible; a `--to`
  that names no identity, membership in no channel, or an unreadable registry,
  keeps exact-label matching. `--id` keeps only the receipt whose own wire id
  is strictly equal — the same exact-envelope match every bus `--id` read
  applies — so a hinted or listed envelope claims in one step under the same
  addressed-to, claimable-work and filter rules; `--in-reply-to` keeps only
  receipts whose own body cites that envelope id through its `inReplyTo`
  field — the same own-property exact match every bus read's `--in-reply-to`
  applies — and `--body-kind` keeps only receipts whose body carries that
  exact kind discriminator via `busBodyKind` — the same match every bus
  read's `--body-kind` applies, splitting the claimable set into the legacy
  `work` convention and the protocol-v1 `task` envelopes; `--contains`, `--since`, `--before`,
  `--priority`, `--channel`, `--topic`, `--from` and `--exclude-from` apply
  the same rules every bus read's filters do — the exact wire id, the body's
  own `inReplyTo` citation and `busBodyKind` discriminator, the scrubbed one-line summary
  substring, the inclusive `receivedAt` cutoff, the exclusive `receivedAt`
  ceiling composing with `--since` into one `[since, before)` window, the
  exact P0..P3 band, the `group:<name>:*` room prefix and the exact topic
  component of a well-formed `group:<room>:<topic>` address on the raw `to`
  label, and the sender identity-label match `agentRefAddressMatcher` shares
  (a sender ref resolving through the registry matches every label of that
  identity; an unresolvable ref or unreadable registry keeps exact-label
  matching) —
  inside the claim scan, so the claimable set is exactly what the matching
  read would list; a malformed value is `invalid`, never a widened claim. It
  returns
  `{status:'acquired', receipt, token, leaseUntil}` or
  `{status:'empty', candidates, held}`. `candidates` counts every live
  claimable receipt the bounded scan found addressed to `--to` and matching
  the request's filters, and `held`
  counts how many answered `conflict` — a live claim on the message id or an
  overlapping coordination key, possibly the requester's own. `candidates -
  held` failed acquire for other reasons (completed, expired, lost, missing,
  or a receipt that changed mid-claim); expired receipts never reach the
  scan. Both are observed counts over the filtered scan, so `empty`
  distinguishes a dry well
  (`candidates: 0`) from work that exists but is held, without a second read.
  `--wait-ms <1..300000>` runs the same bounded wait
  `agents bus work next --wait-ms` and `fleet bus-wait-claim` share
  (`src/core/fleet/bus-wait-claim.ts`): the claim scan repeats under every
  filter above until a receipt becomes acquirable, the deadline answers
  `{status:'timeout'}`, SIGINT/SIGTERM answer `{status:'cancelled'}`, and a
  malformed wait is `invalid` before any poll. `--frame <cli>` adds a
  `framed` field beside an `acquired` JSON result: the claimed receipt
  rendered as the same bounded BEGIN/END UNTRUSTED AGENT BUS MESSAGES
  block `comms bus read --frame` produces, so the one peer-authored body
  the claim hands back is marked untrusted data like every bus read;
  `empty` and refused outcomes carry no receipt and frame nothing, and a
  value outside the bus CLI set is `invalid`.
- `claim acquire --id <message-id> --owner <label> --lease-ms <n>` claims one
  message by ID. A live lease answers `conflict` to every other claimant.
- `claim renew|release|complete --id <message-id> --token <token>` act only
  with the token that acquired the lease. Renew reuses the original lease
  length. A completed task is never claimed again. An expired lease can be
  reacquired.

When the strict inbox receipt read behind any of these verbs fails, the
`unavailable`/`retryable` result carries `skipped` — the verified count of
damaged retained rows the tolerant scan skipped past, absent when the store
cannot be read at all, so coverage stays unknown rather than an invented
clean refusal. Failures from the claims journal, coordination store or
filesystem carry no `skipped`: the count is inbox-specific.

One claim row per message ID means one claimant per message, however many
agents watch the same topic. The token is a bearer lease handle, not an
identity. Treat it as sensitive: do not log it or paste it into a shared
channel. A crashed claimant's lease expires on its own.

## Send gate

The write verbs — `post`, `post-batch`, `group publish` and `group
heartbeat` — consult the same outbound send gate `agents bus` applies
before `dm`, `post`, `channel post`, `handoff`, `wake` and the work verbs
append: the kill-switch sentinel and the comms soft-pause flag
`localWriteGate` reads. While either is engaged a write answers
`{status:'refused', reason}` and exits 1 without appending, so a pause or
kill halts agent-posted mail on this surface exactly as it does on the
unified one. The check sits at the CLI seam, not inside the bus primitives:
the store, batch and group publishers also carry system bookkeeping that
must keep writing during a pause, and the read verbs (`read`, `watch`,
`status`, `peers`, `group read`, `group presence`) and the claim verbs are
never gated. A refused write reports the gate's fixed reason — never a
path, file contents or secret.

## Work-operation bodies

`post --file` and `post-batch` append mail only. A body whose own `kind`
field is a v2 work operation — `work.post`, `work.status`, `work.result`,
`work.claim` or `work.release` — is not mail: each kind has a guarded verb
that runs the feed and claim checks an appended operation body would
bypass (`phm agents bus work post|status`, `phm agents bus claim`, the
bounded peer dispatch for `work.result`), and one malformed retained
receipt refuses the whole work-feed projection until its TTL ends.
`post --file` answers `{status:'refused', kind, use}` and exits 1;
`post-batch` fails the row `invalid` during whole-batch validation, so no
prefix of the batch lands either. The discriminator is the body's own
top-level `kind` field — exact and case-sensitive, the same read the feed
projection applies — so `note`, `context`, `wake` and opaque bodies still
append, as does a `work.*` spelling nested below the top level. The same
rule holds on the bus HTTP post, where `work.claim`/`work.release` still
route to the claim executor first, and on `phantom_agent_bus_post`.
`appendBusInbox` itself stays unguarded: internal producers keep writing
system bookkeeping through it.

## Exit codes

`next` exits 0 for `acquired` or `empty`, 2 for `invalid`, and 1 for any other
status, including `retryable`, `full`, `unavailable`, `timeout` and `cancelled`. Claim verbs exit 0 for
`acquired`, `renewed`, `released` or `completed`, 2 for `invalid`, and 1
otherwise. Output is one JSON line.

## Non-goals

No fanout delivery, acknowledgement protocol, retries, TTL renewal or
authenticated identity. The bus does not execute, dispatch or publish anything.
The `fleet bus-*` commands keep their existing surface and call the same core.
