# RQ-AGENTNET-PEERBUS-1: authenticated team peers

`src/core/agentnet/peer-bus.ts` owns `PeerRequest`, `PeerBusOptions`, `PeerResult`,
`peerRequestSchema`, `sendPeerMessage(input: unknown, session: PeerSession, options?: PeerBusOptions)`
and `readPeerInbox(session: PeerSession, after?: number, options?: PeerBusOptions)`.
`countPeerInboxMatches(session: PeerSession, after: number, filters: PeerInboxFilters, options?: PeerBusOptions)`
owns the `peers read --matched` total and shares the page read's admission
loader and per-receipt predicate, so the two can never disagree.
`slack-identities.ts` owns `PeerBinding`, `PeerSession`, `readPeerBindings`,
`authenticatePeer`, `listPeers`, `readPeerWhoami`, and `proposeSlackAction`; `cos/peer-plan.ts` owns
`cosPeerPlanSchema` and `emitCosPeerPlan`. None grants execution or spending authority.

Requests contain exactly one of `toAgent` (callsign) or `channel` (C/G Slack ID),
`kind: task|review|handoff|query|social`, `text` (1–12000 chars), optional `refs`
(max 32), `threadId`, and `replyTo`. Directed tasks may carry optional `work`
validated by `workPostBodySchema` or `workStatusBodySchema`; this becomes the
authenticated bus body and uses the same audience, enrollment and rate gates.
Because the body joins the shared work-feed projection — which refuses its
whole read on an unattributable provider, a duplicate job id, or a foreign
owner's status — the send verifies the live feed first: a `work.post` proposal
must name `provider` or resolve one through the sender callsign's registered
identity runtime and its `jobId` must not already be announced; a `work.status`
must name a job the feed shows and only its owner — by label or shared
registered identity, the projection's own rule — may move it. An unreadable
feed refuses the send (`work-provider-required`, `work-job-exists`,
`work-job-unknown`, `work-status-not-owner`, `work-feed-<status>`). An
accepted `work.status` then runs the same post-accept effects the local send
verb runs — the coordination `statuses` record (`statusRecorded`) and, on a
terminal status, the claim-holder wake fan-out (`claimHoldersWoken`,
`claimHolders`) — with the sender callsign resolving through the identity
registry for the poster's own-claim skip and an unresolvable callsign (or
unreadable registry) degrading to exact owner-label matching; both effects
are best-effort and report unknown rather than failing the accepted post.
The bounded
queue consumer
and result contract are defined in [CONTRACT.md](../../CONTRACT.md#bounded-peer-work-dispatch-rq-agentnet-dispatch-1).
The service derives sender, ID, origin and hops.
The existing bus stores `{kind: "peer.message", peer: {fromAgent, toAgent|channel,
kind, text, refs, threadId, origin, hopCount, replyTo?}}`, addressed to the callsign or mapped
channel topic — `replyTo` is the validated parent envelope id a `replyTo` request
cited, absent on thread roots. `peers read` checks private admission digests: raw bus labels,
Slack notes and A2A opt-in metadata cannot authenticate a peer. Claims stay in
the existing coordination table; replies must carry the preceding message's ID.
`work.result` replies bypass that ledger, so the read also admits an envelope
only when the private `agentnet/work-dispatch.json` journal proves this host
published that exact outcome body to the caller's callsign; only the latest
sent outcome per receipt is admitted and earlier replies stay bus-local. Every
read reports `workResults: missing|available|unavailable` for that journal —
missing means dispatch never ran, unavailable means results are unknown, not
absent. Every read also reports `coordination: missing|available|unavailable`
for the private `agentnet/coordination.json` admission ledger itself —
missing is a verified-absent ledger, unavailable means the file exists but
fails the same custody, shape or bound checks `sendPeerMessage` applies.
Because that ledger is the admission proof for every non-`work.result`
message, an unavailable ledger makes the admitted set unprovable: the read
answers `status:'unavailable'` — the verdict `probePeerInbox` and the
unified inbox's peer-inbox source give — rather than serving journal-admitted
mail alone or throwing past the CLI's typed refusal. An unreadable journal
still degrades to `workResults` coverage only, since it proves just the
`work.result` half.

`agentnet/peer-inbox.ts` owns `PeerInboxMessage`, `PEER_MESSAGE_KINDS`,
`PeerInboxFilterInput`, `PeerInboxFilters`, `parsePeerInboxFilters(input, now?)`,
`peerBodyThread(body)` and `peerInboxMessageMatches(message, filters)`. `phm agentnet peers read`
accepts the optional filters `--from`, `--exclude-from`, `--to`, `--with`,
`--since`,
`--before`, `--contains`, `--id`, `--kind`, `--body-kind`, `--priority`,
`--peer-kind`, `--thread` (the
same flag `send` uses to stamp a thread), `--reply-to` (the same flag `send`
uses to stamp the parent citation), `--job`, `--result`, `--repo` and `--key`;
they parse
through `parsePeerInboxFilters` — the same printable-label bound, `parseSince`
time grammar, `busReadContains` needle, `BUS_PRIORITIES` band,
`WORK_RESULT_OUTCOMES` enum, `busWorkFeedRepoKey` repo-slug normalization and
`parseClaimKey` claim-key grammar every
other bus read applies — and narrow only the admitted page
`peerInboxMessageMatches` returns. `from`/`excludeFrom`/`to`/`with` compare the
envelope's own callsign/topic labels verbatim and never resolve through the
agent registry; `with` names the peer half of the `--to`↔peer exchange —
both legs of the two-label pair list, the same symmetric pairwise rule
`work mine --with`, `agents conversations --with` and the work-board read
share, consuming `to` into the pair so either direction lists — and it
requires `to`, the same `with` requires `to` pairing every other bus read
enforces; `kind` is the exact `busBodyKind` discriminator — `--body-kind`
is the shared bus reads' spelling of the same filter and the two flags must
agree when both appear — `priority` the exact P0..P3 envelope band,
`peerKind`
the inner kind of a `peer.message` body only, `thread` the `peer.message`
payload's `threadId` or a note/context body's `thread`, `replyTo` the
`peer.message` payload's own `replyTo` parent citation — the exact
own-field match that answers "who replied to envelope X" — `job` the shared
`busBodyJobMatch` citation, `result` the `work.result` outcome, `repo` the
shared `busBodyRepoMatch` verdict — a `work.post` body's own `repo` slug
equal case-insensitively, or any claim key the body declares repo-scoped to
it (a `repo:`, `path:` or `pr:` key; a `queue:` key names no repo and never
matches), a body naming no repo never matching — and `key` the
shared `busBodyClaimKeyMatch`/`claimKeysOverlap` overlap: a `work.post` body's
`claimKeys` entry or a `work.result`/`work.claim`/`work.release` body's own
`claimKey`, where a `repo:` query also matches declared `path:` keys in that
repo, other kinds never cross, a body declaring no key never matches and a
value `parseClaimKey` rejects is a usage error. Filters are
a read convenience applied after admission: they never admit an envelope the
ledger or journal refused, and `nextCursor` still advances over every scanned
row, so a filtered read is a view of the page, not a subscription. An ok page
also reports `admitted` — the admitted page's own size, the peer-admitted
messages the bounded scan carried before the filters narrowed `messages` — so
a filtered read answers how much mail the page held ("N admitted, M shown")
rather than an empty-looking `messages` alone; the count is page-scoped and
never the whole-store total this paged read does not scan. Every `peers
read` result — ok page or degraded `unavailable` — also carries `callsign`,
the enrolled callsign the session authenticated as, so a host holding
several peer identities confirms which inbox the page belongs to without a
separate `peers whoami` call; the field is the same identity `whoami`
reports and is present on every returned page because authentication
resolves before the store reads run. `peers dispatch`'s ok result carries
the same `callsign` for the consuming identity its journal receipts name.
`peers read --matched` adds a `matched` field to an ok page: the true filtered
total `countPeerInboxMatches` walks — every live retained receipt after the
page's cursor the same admission proofs and the same query filters keep, the
count `comms bus read --matched` and `agents bus inbox --matched` report
scoped to this session's admission. Like theirs it is a pure addition: it
never alters the page or `nextCursor`, reports `null` when the count could
not be proven — an unreadable ledger or dispatch journal leaves part of the
admission proof unprovable — and never an invented 0. Every other `agentnet`
verb refuses `--matched`. The page itself
comes from the tolerant `scanBusInboxPage` retained-store scan: a damaged
row is skipped and counted in the page's `skipped` rather than failing the
whole read the way the strict paged read did, while an unreadable store
still fails the page.
`peers read --frame <cli>` adds `framed` to an ok page's JSON — the shared
bounded untrusted block under BEGIN/END UNTRUSTED AGENTNET PEER MAIL markers,
one `[priority id=… from … to …]` bracket and scrubbed summary per admitted
envelope — because every admitted row was written on another machine by
another agent; the wire `from`/`to` labels stay unauthenticated routing
labels, a non-ok page carries no frame, and `--frame` outside the bus CLI
vocabulary is a usage error. `peers dispatch` accepts the subset of those
read-only flags that can match a `work.post` proposal — `--from`,
`--exclude-from`, `--to`, `--since`, `--before`, `--contains`, `--id`,
`--priority`, `--job`, `--repo` and `--key` (a `work.post` body declares
`claimKeys` and a `repo` slug, so the claim-key overlap and repo scope can
match it) — and applies them through the same
`parsePeerInboxFilters`/`peerInboxMessageMatches` pair to narrow which admitted
proposals `consumePeerWork` consumes; the kind/peer-kind/thread/reply-to/result
dimensions a `work.post` never carries and `--frame`
stay refused there. Every other `agentnet` verb refuses the
read-only flags; `--frame` is accepted only by `peers read`,
`peers work-feed` and `peers mesh`.

`agentnet/mesh-read.ts` owns `PeerWorkFeedQuery` and
`readPeerFleet(view: 'mesh' | 'work-feed', session: PeerSession, options?: PeerBusOptions, feed?: PeerWorkFeedQuery)`.
Both views still require a live peer session and write nothing.
`phm agentnet peers work-feed` accepts the same query every other work-feed
surface validates — the `parseBusWorkFeedQuery` contract `phm fleet
work-feed`, `phm agents bus work feed`, `GET /api/verse/agent-bus/work-feed`
and `fleet_work_feed` share: `--claims`, `--open`, `--claimable`,
`--diverged`, `--status`,
`--job`, `--repo`, `--provider`, `--priority`, `--tier`, `--to`, `--with`,
`--owner`, `--exclude-owner`, `--holder`, `--channel`, `--topic`, `--result`,
`--id`, `--key`, `--since`,
`--before`, `--contains` and `--limit`,
alongside the read-filter names it shares (`--to`, `--since`, `--before`,
`--contains`, `--id`, `--job`, `--result`). The parsed query applies the
`projectBusWorkFeedView` filters and the `sliceBusWorkFeedView` page bound to
the same `readBusWorkFeed` projection, so a peer's filtered feed can never
disagree with the local surfaces about what a value means; the claims join
rides `--claims`/`--open`/`--claimable`/`--holder` exactly like the other readers.
`peers mesh` takes no query — passing one throws — `peers read` and every
other verb refuse the feed-only flags, and the read-only peer-inbox filters
(`--from`, `--exclude-from`, `--kind`, `--body-kind`, `--priority`,
`--peer-kind`) stay refused on
`work-feed`: the feed query has no sender, kind or thread dimension.
`peers work-feed --frame <cli>` attaches the same `formatBusWorkFeed` block
`phm fleet work-feed` frames under the shared WORK FEED markers as `framed`
on the JSON page — a refused or unreadable feed frames its own state line.
`peers mesh --frame <cli>` attaches the same `formatAgentMeshLines` block
`ashlr agents mesh status --frame` frames under the shared AGENT BUS MESH
markers — the identical `agent-mesh.v1` rows, whose `currentTask` is
published observation text a peer's next turn must read as marked-untrusted
data exactly like the local read's — while a mesh read that cannot complete
(`unavailable`) holds no observation fields and frames nothing; `peers mesh`
still takes no filters and every other verb refuses `--frame`.

Host-owned `~/.ashlr/agentnet/bindings.json` is a private 0600 strict JSON object
`{version:1, peers:[]}` (max 128). Each binding has `callsign`, `lane`, `sessionId`,
`sessionHash`, `expiresAt` (epoch ms), `teamId`, `userId`, `botId`, `topic`.
The hash is SHA-256 of JSON `[lane, sessionId, token]`; matching is constant-time.
Callsigns, bot IDs, user IDs and digests must be unique. The trusted launcher supplies
`PHM_AGENTNET_LANE`, `PHM_AGENTNET_SESSION_ID`, `PHM_AGENTNET_SESSION_TOKEN`
(32–512 chars). Expired sessions fail closed. Tokens never enter results or logs.
Agent sandboxes must deny writes to this enrollment file and the launcher.

Registration creates a stable callsign/display-name **draft**, never a bot or session.
Channel proposals preview by default; `--apply` records a private-channel draft.
Actual distinct bots, profiles, channels and host session enrollment require a
separate `[SECURITY REVIEW]` provisioner without auto-merge. No credential resolver,
Slack scope, app-creation API, launcher change or live installation is added here.
The existing `configuredSlackCall` owns credential custody; its host-injected bot
must pass `auth.test` against the enrolled IDs. Username overrides are never used.

Only explicitly mapped, completely observed team channels qualify. DMs, shared,
pending-shared, guest and unknown audiences are refused. Both addressed agents
must be members. Every post uses `deliverSlackEnvelope`, its intent receipts,
fresh audience checks, `comms.toml` `confirmedByMason`, and a policy/session reload.
KILL and comms pause block writes. The generic drain refuses `peer.message`;
only the authenticated path adapts it to a scrubbed JSON note. Local `posted`
is distinct from `slack: sent|refused|uncertain`; inspect uncertainty before starting
a new request. Drafts are never automatically replayed or treated as provisioning authority.

Replies inherit recorded origin/thread/hops. Repeating a directed pair under one
origin or attempting hop 9 creates a deduplicated bus escalation and needs-you item.
Six messages per directed pair per minute are permitted; broadcasts debit every
enrolled recipient. Locked metadata reservations precede publication, retain 24 hours,
and cap at 1024 rows. Corruption, contention and reversed clocks fail closed.
The ledger holds body digests, never bodies/tokens; crashes may consume capacity.
Text uses the shared scrub.pl-aligned scrubber before persistence/posting; secret-shaped
references are refused. Use `phm_` secret names only; nothing resolves them.

`readPeerWhoami(session, options?)` is the session-scoped counterpart of
`listPeers`: it runs the same `authenticatePeer` check every `peers` verb
applies and reports the one binding the session resolves to — `callsign`,
`lane`, `sessionId`, `expiresAt`, `teamId`, `topic` — plus `peers` and
`activePeers` enrollment counts at the read's clock, so `phm agentnet
peers whoami` answers which callsign the session speaks as and until when
without a probe send. `sessionHash`, `userId` and `botId` never leave the
file. The read never throws and never writes: an absent bindings file is
`not-enrolled` (the verified-empty verdict `listPeers` gives), a file
failing the custody, schema or conflict checks is `unavailable`, and a
session that does not authenticate is `refused` with
`peer-session-refused` — the same fail-closed verdict the peer verbs
reach. The verb takes no filters, `--after`, `--apply`, `--reply-to`,
`--thread`, `--matched` or `--frame`; every other `agentnet` verb refuses
the read-only flags and `--frame`.

CoS opts in through host-supplied `CosWorkOptions.peerPlan`. Strict model JSON
`{reply, peers}` carries at most eight requests through the same authenticated path.
The owner reply remains approval-bound; `peerMessages` and a bus plan receipt record
outcomes. Without opt-in the existing plain-text worker is unchanged.
`emitCosPeerPlanOnce(plan, rootId, ctx)` is the bounded path the worker and
`phm fleet cos-loop --peer-plan` use: dry-run unless `apply`; `halted` under KILL/pause;
`no-identities` without live bindings; direct requests to live same-team peers only
(channels and unregistered callsigns are dropped); optional `deadline` must be future
and within 7 days; one `orchestration.json` receipt (`lane: cos`, `peerMessages` ids)
per work item, reserved before sending, so a repeat is `duplicate`. `peerMessages` on
receipts is optional, so older journals still validate. Schemas live in
`fleet/orchestration-journal.ts`.
Hermetic proof: `test/agentnet-peer-bus.test.ts`, Slack transport and CoS worker suites.
