<!-- Keep under ~120 lines when the file is complete. Source: origin/master files. -->

# Channel guide

Every external message — Mason on Telegram, a CLI inbox post, a mobile
interjection, the desktop composer, the Phantom page, or a drop-folder
email — lands in one shared inbox, gets deduplicated, carries its source,
and receives a same-channel acknowledgement.

## Where messages land

- `~/.ashlr-runs/leader/MASON-INBOX.md` — the durable receipt store
  ([`appendInboxEntry`](../src/core/fleet/mason-inbox.ts)).
- The durable agent bus (readable via `phm comms bus read`) — mirrors
  accepted receipts through [`publishChannelEnvelope`](../src/core/fleet/channel-bus-publish.ts).
- Both paths are driven by the shared [`createChannelReceiver`](../src/core/fleet/channel-envelope.ts), so a duplicate never writes a second entry.

## Channels

`INBOUND_CHANNELS` lists **email · telegram · mobile · desktop · page · cli**
and each channel has display labels in
[`fleet-channels-model.ts`](../src/web-ui/routes/verse/fleet-channels/fleet-channels-model.ts).

### Telegram

Private chat to the configured bot ([`telegram-inbox-bridge.ts`](../src/core/comms/telegram-inbox-bridge.ts)).
Verified as Mason when `comms.telegram.chatId` in the config matches the event's
`senderUserId` (canonical ID: `telegram:<id>`). Explicitly enroll that private owner
with `phm comms pair-telegram` on the local host, or send `/pair <code>` from the
configured account using the existing private operator secret. A later identity
is refused; setup never overwrites an existing pairing record.
Plain language is enough: "how's the fleet?" returns the short glance, and any
other sentence is an order in `MASON-INBOX.md`. Setup is the existing bot token
and chat id ([operator glance](OPERATOR-GLANCE.md)).

### CLI

`phm comms inbox post --file <file|->`
([`comms-inbox.ts`](../src/cli/comms-inbox.ts)).  Verified as Mason when the
CLI operator's sender ID is in the allowlist (canonical ID: `local-operator`).

### Email

Run `phm comms setup-email` for local drop paths and the Mail.app rule / trusted
forwarder recipe. Save only Mason's independently verified addresses with
`phm comms email-drop <inboxDir> --from <verified-address> --save-config`.
The saved `~/.ashlr-runs/queue/email-drop.json` enables email in the existing
`phm comms cycle`; `phm comms email-cycle` runs that same email pass directly.
Set `enabled: false` to pause both ingestion and reply sending (omitting it
preserves enabled behavior for existing saved configs). Unknown senders remain
in the processed archive, without inbox steering or replies. Message-ID dedupe
prevents a second inbox entry or bus publication.

Drop-folder delivery via [`email-drop-bridge.ts`](../src/core/comms/email-drop-bridge.ts):
an external mail path saves raw RFC 822 files (`*.eml`) into an inbox directory;
Phantom parses, checks the allow-listed From address, writes the body, and drops a
`.reply.eml` into the outbound folder.  Sending those replies is opt-in on
macOS: `phm comms email-drop … --save-config --send-replies` stores
`sendReplies: true`, after which each `phm comms cycle` pass drains the outbox
through Mail.app — claimed atomically, sent exactly once, never retried from a
crashed claim.  Replies go only to the config's allow-listed `from` senders;
`ashlr fleet email-outbox [--send] [--json]` shows what is queued, sent or
stuck, and `ashlr fleet email-diagnosis [--json]` answers the dedicated
email-leg question — why local replies are not flowing — through the same
`diagnoseEmailDrop` collector `phm comms diagnose`'s email-drop leg runs.
Mail.app cannot set `In-Reply-To`, so replies start a fresh thread.
Pairing and exact-domain DKIM are mandatory. When `PHANTOM_OPERATOR_SECRET` (or `~/.ashlr/comms/operator-secret`) is set, mail
also needs a DKIM pass for the sender's domain and that secret once; later mail
from the paired address stays plain language. See [operator glance](OPERATOR-GLANCE.md).

### Desktop

Sent from the desktop composer; source string is `"Phantom desktop"`
([`mason-inbox.ts`](../src/core/fleet/mason-inbox.ts) default source).  No
separate verification gate — the source is the channel label.  Each compose
carries a client-minted `requestId` (the same grammar as the fleet inbox
route): a resent compose — a retry after a lost response or a double submit —
reuses the id and lands once across the network route, the bus inbox and the
owner thread, while the same id under changed text is refused as a conflict,
never a silent second message.

### Mobile

The remote phone gateway sends through the mobile channel
([`channelKey`](../src/web-ui/routes/verse/fleet-channels/fleet-channels-model.ts)
matches `mobile` / `remote` / `phone`); the gateway pins `"Phantom mobile"`
as the source for phone-originated writes.  Not a separately-verified sender.

### Phantom page

Messages sent through the Phantom page are captured under the `page` channel
label in the Channels pane (`"page"` / `"7790"` source match).  No separate
verification — the page source is the channel label.

## Dedupe · attribution · acknowledgment

- **Dedupe window** — 10 minutes (first receipt, across restarts);
  [`CHANNEL_DEDUPE_WINDOW_MS`](../src/core/fleet/channel-envelope.ts).
- **Duplicate acknowledgement** — `"Already received by Phantom; no duplicate interjection added. Receipt: <key>"`
  (see [`formatChannelAck`](../src/core/fleet/channel-ack-text.ts)).
- **Attribution** — the `source` field in every inbox entry (e.g. `"telegram"`,
  `"Phantom mobile"`); the default source falls back to `"Phantom desktop"` when
  a channel omits one ([`mason-inbox.ts`](../src/core/fleet/mason-inbox.ts)).
- **Ack timeout** — 2 000 ms per [`CHANNEL_ACK_TIMEOUT_MS`](../src/core/fleet/channel-envelope.ts);
  the transport is best-effort and never unwrites a durable receipt.

## Is each channel working?

`phm channels` prints one row per channel you reach the Leader on: email,
Telegram, iMessage, mobile, the desktop app, the Phantom page, the terminal
and Slack. Each row says `connected`, `not set up`, `failing` or
`unknown: <reason>`, when the channel last carried a message in and out, how
many messages arrived in the last 24 h, how many sends are still queued for
the channel's outbound path (`pending` — the same count `phm channels status`
reports per channel; Slack keeps no queue ledger, so its row instead counts
the send store's unconfirmed `attempted` sends — the same count `phm channels
slack status` reports as `uncertainSends` — and reads `unknown` only when
that store cannot prove a count), how many senders are verified, the
channel's address (masked to its last four characters) and, when it is not
connected, the one next step. Failing channels come first.

```sh
phm channels          # the table
phm channels --json   # schema phantom.channels.v1, same as GET /api/channels
```

The same `phantom.channels.v1` matrix is served to MCP-connected agents as
`ashlr_comms_channels` on the native `phm mcp` gateway and as
`fleet_channels_overview` on the isolated fleet server — one shared
`readChannelsOverview` read, no arguments, masked addresses and
unknown-stays-unknown honesty intact.

The deeper per-bridge proof behind `phm fleet channel-health` — the
`readChannelHealth` report with each bridge's `LIVE`/`DEGRADED`/`BLOCKED`/
`UNKNOWN` state, request-coverage proof, answered and durable-ingress
tallies and missing-reason names — is served to MCP-connected agents as
`ashlr_comms_channel_health` on the native `phm mcp` gateway and as
`fleet_channel_health` on the isolated fleet server, both running the one
shared adapter in `src/core/comms/channel-health-mcp.ts` the
`src/mcp/fleet-channel-health.ts` shim re-exports for the fleet surface —
so an agent on either surface reads the same sanitized, five-second-bounded
health the CLI prints, and a native-MCP agent never reaches for the
isolated fleet server or shells out to `phm` for it.

The desktop app's **Channels** pane (⌘K → "Open pane: Channels") draws the
same JSON as one card per channel — including the `Pending out` count, the
`pendingOutbound` field `--json` carries. A value no source can prove reads
`unknown`, never a guessed zero; last outbound is the newest proven send —
the channel's own reply records merged with the owner-thread delivery
receipts `phm comms thread` joins — and stays `unknown` only where no
receipt source exists (mobile, the Phantom page, the terminal). The
receipt journal is a bounded tail like the inbox's: when it is larger than
the retained window or holds a damaged row, a channel the fold does not
name may still have a newer proven outbound the read never saw, so the row
then carries `lastOutboundReceiptsPartial: true` in `--json` (the table
prints a `note: delivery-receipts tail partial` line) — the shown time is
the newest proven send, not a verified latest, and channels with no
owner-channel receipts never carry the flag. A
`~/.ashlr/config.json` that
exists but cannot be read makes the facts it feeds — Telegram's setup state
and the iMessage verified-sender count — read `unknown` as well, never a
guessed "not set up" or 0; the iMessage count itself is the size of the
`comms.imessageAllow`/`imessageHandle` allowlist, not just the handle. The
24 h counts read the same bounded tail of `MASON-INBOX.md` as
`phm comms inbox read`: when the file is larger than that tail the retained
window may not reach back the whole day, and the row then carries
`messages24hFloor: true` in `--json` (the table and pane mark the count
`≥n`) — a proven floor, never a complete total passed off as fact. When the
oldest retained entry already predates the window the count stays exact and
the flag stays absent; Slack and iMessage count their own relay stores and
are never floored by the inbox tail. Their bounded inbound projections can
still omit observations of their own — a Slack journal or iMessage ack read
that dropped rows the retained window cannot prove outside the 24 h span
marks the row `messages24hFloor: true` the same way, while a retained
observation that already predates the window keeps the count exact.

## Setup and status from the CLI

`phm channels` is the one path: `add` writes a channel's config and nothing
else — no transport, no pairing, and no credential. Tokens and secrets stay in
their existing custody (`TELEGRAM_BOT_TOKEN`, `PHANTOM_OPERATOR_SECRET`, or the
private files above) and are never accepted on the command line or printed.

```sh
phm channels add telegram 123456789          # your numeric chat id; token stays in TELEGRAM_BOT_TOKEN
phm channels add email /path/to/mail-in --from you@example.com
phm channels status --json
```

`phm comms setup-telegram` still discovers the chat id. `status` reports each
channel's `configured`/`credential`/`paired` state plus `received`,
`pendingOutbound`, and `lastSeenAt` — measured numbers, or `"unknown"` when a
source cannot be read. Inbox `at` stamps are America/New_York wall times
(`YYYY-MM-DD HH:MM`) the inbox writer records; every read parses them as
Eastern on any host zone, so a non-Eastern host never shifts the 24 h
counts, `lastSeenAt` or the floor verdict by its own UTC offset. `received` counts the bounded inbox tail; when the
inbox file is larger than that tail the report carries
`inboxTailTruncated: true` and every `received` is a proven floor of the
observed window (the table marks it `≥n`), while `lastSeenAt` stays exact —
the tail always holds the newest entries. Pairing stores follow the same rule: a missing
`queue/telegram-pair.json` or `queue/email-paired.json` is a measured
unpaired/zero, while an unreadable or malformed record reports `"unknown"` —
never a guessed "not paired". `cli`, `desktop`, and `page` need no setup and
always report ready; `mobile` needs the `~/.ashlr/verse-remote.json` gateway
file ([REMOTE-PHONE.md](REMOTE-PHONE.md)). An email drop config saved with
`enabled:false` keeps the row `configured` but reports `ready:false` (and
`paused` in `--json`) — the same pause `phm comms cycle` honors — so the
overview reads `failing` with the resume step, never `connected`. The
email row's `pendingOutbound` counts the `.eml` artifacts still sitting in
the outbox — reply `.eml` acks and `.result.eml` COS deliveries alike —
resolved the same way every consumer resolves it: the configured
`outboxDir`, else the `outbox` sibling of `inboxDir` (`phm channels add
email` leaves `outboxDir` unset by default, so the sibling is the common
case). The `imessage` row reads
`comms.enabled`/`comms.imessageHandle` for `configured`, the
`imessageAllow`/`imessageHandle` allowlist for `paired`, a chat.db probe for
`ready`, and the `imessage.teammate-tasks.v1` ledger (queued + sending only)
plus the teammate responder's open reply receipts (`claimed`/`drafted`/
`sending` in `teammate-replies.json` — the same open set the unified inbox's
`teammate-responder` source itemizes) plus the leader replies
`imessage/leader-sent.jsonl` still owes a proven delivery — retried `failed`
sends and never-claimed outbox replies, the same owed set the unified inbox's
`leader-replies` source itemizes, counted only under a complete ledger fold
and outbox coverage — for `pendingOutbound` — `phm imessage
doctor` is its next step when not
ready. One more outbound leg rides whichever channel the comms cycle would
drain it on: the shared comms request queue's `pending` rows in
`~/.ashlr/comms/requests.jsonl` (the same queue `phm comms status` reports and
`runCommsCycle` sends through — telegram while `telegramEnabled`, the
configured telegram channel itself while enabled but unable to send, iMessage
otherwise; `sent` rows await a reply so they are inbound work, not outbound
queue). A windowed tail, dropped damaged rows or an unreadable store reports
`"unknown"` on that channel only, and a verified-missing store adds a real
zero. Every owner-channel row (telegram, email, imessage and desktop) also
counts the owner thread's recorded reply destinations still owed a confirmed
delivery, the same set the unified inbox's `owner-delivery` items name and
`phm comms status` reports as `undeliveredReplies`: `failed`, `pending` and
unproven attempts all count, and an unreadable thread or a truncated or
damaged receipts tail reports `unknown` rather than a count decided on
partial evidence. `phm channels add imessage` refuses: iMessage setup needs macOS Full
Disk Access and handle detection a config write cannot grant.

The same `ChannelsStatus` rollup is served to MCP-connected agents as
`ashlr_comms_channels_status` on the native `phm mcp` gateway and as
`fleet_channels_status` on the isolated fleet server — one shared
`buildChannelsStatus` read through `src/core/comms/channels-status-mcp.ts`,
no arguments, `unknown` stays `unknown`. Each row's `credential` enum
serves as `credentialLocation` — the only key form both surfaces'
wire scrubbers pass identically — and `next`/`lastSeenAt` are
home/IP-sanitized with any remaining absolute-path token reduced to
its basename, so a path or address never leaves. The fleet CLI serves
the same object: `ashlr fleet channels-status [--json]` prints the
identical `ChannelsStatus` projection and the same human lines through
the shared `channelsStatusLines` renderer — an agent confined to
`ashlr fleet` needs no `phm channels` shell-out, and every store root
stays server-owned with no `--root`/`--runs-dir` retarget.

## Where to watch it

- **Desktop console** — the Channels pane (one card per channel), the
  Channel activity pane (inbox traffic per channel) and the Inbox pane.
- **CLI** — `phm channels [--json]` shows every channel's state;
  `phm channels status [--json]` rolls the seven inbox kinds up;
  `phm comms bus read` shows every accepted bus envelope;
  `phm comms inbox read` reads the inbox file directly.
- **API** — the `GET /api/verse/fleet/runs/inbox` route exposes the inbox in JSON.

## One owner thread

`phm comms status --json`, `phm comms thread --json` and `phm comms send-owner --text "<reply>" --json` are the single owner thread across desktop, Telegram, email, iMessage and Slack; `phm fleet owner-thread` is the fleet-CLI spelling of the same live `readOwnerThread` read (`phm fleet owner-history` pages the archived window) and `phm fleet send-owner` the fleet-CLI spelling of the same `sendOwnerReply` reply, so an agent on `ashlr fleet` needs no `comms` shell-out to see what the owner last said, what we replied and to answer. Inbound messages from the configured owner land in one ordered thread. A reply goes back to that channel and to the desktop thread, and nowhere else. Adapters stay disabled until configured. Secret fields are Phantom Secrets handle names. KILL and the comms pause halt every adapter. See [Owner thread](OWNER-THREAD.md).

## Send each update to the right channel

`phm notify rules` shows which channel each kind of update goes to, and
`phm notify rules set <type> <channel>` changes one. The Rules card in the
desktop Channels pane shows and edits the same rows through
`GET`/`POST /api/notify/rules` (`phantom.notify.rules.v1`).

| Update | Default channel | When |
| --- | --- | --- |
| `decision` (decisions and approvals) | iMessage | Now; reply YES or NO |
| `incident` | iMessage | Now |
| `texts-digest` (a digest whose `source` is `texts`) | iMessage | Once a day |
| `digest` (email and LinkedIn digests) | Email | When the digest is ready |
| `shipped` | Email | Next digest |
| `fyi` | Desktop app | Now |

Every update is also shown in the desktop app. Rules live in
`~/.ashlr/comms/notify-rules.json`; with no file, or one that cannot be used,
the defaults above apply and the view says why.

`phm notify route <update.json> --json` classifies one update and prints its
delivery plan (`phantom.notify.plan.v1`). It never sends: the owner-thread
adapters do. The update is a JSON object with optional `id`, `type`, `source`,
`text`, `status` and `to`. A named `type` wins (`approval`, `merged` and
`status` are older names for `decision`, `shipped` and `fyi`); without one the
text decides. An unrecognized type is `unknown` and goes to the desktop app
only. `status` keeps RECEIVED, ASSIGNED, RUNNING, BLOCKED or VERIFIED exactly;
any other word is `unknown`. Every step carries the one `owner` thread id, so a
reply on any channel lands in the same thread. A `to` outside the `[mason]` and
`[team]` identities in `~/.ashlr/agent-network.toml` makes every step a
`draft`, never a `send`.

The isolated fleet MCP server (`phm mcp fleet`) serves the same two reads as
`fleet_notify_rules` (the `phantom.notify.rules.v1` view) and
`fleet_notify_route` (the `phantom.notify.plan.v1` plan for one inline update
object plus an optional availability scenario), so an MCP-connected agent can
answer "which channel does this update go to" without shelling out. Both are
read-only: the plan never sends and `phm notify rules set` stays a human CLI
write. The fleet CLI spells the same two reads `phm fleet notify-rules
[--json]` and `phm fleet notify-route <update.json> [--available
<channel>] [--unavailable <channel>] [--json]` — the identical
`readCommsNotifyRules`/`readCommsNotifyRoute` projections the MCP tools and
`ashlr_comms_notify_rules`/`ashlr_comms_notify_route` serve, with the update
read from the same bounded JSON file `phm notify route` takes and the same
human lines — so an agent confined to `ashlr fleet` needs no `phm notify`
shell-out either.

## Preview an update route

`phm notify route approval` prints a JSON plan by default. Add `--text` for
plain words. `--dry-run` is always on: this command never sends, queues,
records a reply, reads credentials, or changes the shared owner thread.

| Update type | Preferred channel | Fallback | When |
| --- | --- | --- | --- |
| `decision` | iMessage | Desktop | Now; reply YES or NO |
| `approval` | iMessage | Desktop | Now; reply YES or NO |
| `digest` | Email | Desktop | Now, for an already prepared digest |
| `incident` | iMessage | Desktop | Now |
| `merged` | Email | Desktop | Next digest |
| `status` | Desktop | Email | Now on desktop; next digest if using email |

The typed table and planner live in [`owner-channel.ts`](../src/core/comms/owner-channel.ts).
Every plan names the existing `owner` thread. No second inbox or outbox is created.
Availability is a supplied scenario, not a live probe: omitted channels stay
`unknown`, including `wouldSendNow` for an immediate route with unknown health.
Use `--unavailable imessage --available desktop` to preview an iMessage outage.
These flags may repeat for different channels; contradictory or duplicate entries
are refused. If both channels are unavailable, the channel is `null`, delivery is
`blocked`, and `wouldSendNow` is false. Batched updates also report false.

Decision and approval plans specify a one-word `YES` or `NO` reply and reference
the existing `ownerAllowed` check, which accepts only the exact configured owner ID.
The existing `acceptOwnerInbound` receiver enforces that check before recording
messages. Availability flags never verify an identity or authorize sending.
This preview does not wire one-word replies into approval execution or schedule
digests. Actual adapters still enforce owner verification, KILL, pause and send policy.

## Unified inbox

`phm comms inbox [--source <name>] [--kind <name>] [--severity <info|warn|high>] [--priority <now|today|this-week|whenever>] [--blocking|--non-blocking] [--id <item-id>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--channel <name>] [--topic <name>] [--limit <1..200>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json]`
([`unified-inbox.ts`](../src/core/comms/unified-inbox.ts)) is the read-only
roll-up of everything still pending, ranked the way Needs-you ranks: severity
band, then priority, then expiry, then newest. It aggregates local sources
— unresolved `NEEDS-MASON.md` items classified by the same
`classifyNeedsYou` verdict `phm needs-you` reports (only a hard-limit item —
secrets, money, an outside send, destroyed data, a sign-in, or unclear
wording — blocks Mason; an auto item is ordinary work the fleet clears with
`phm needs-you resolve --auto`, so it lists non-blocking), needs-you answers
whose planner-inbox
relay is not confirmed — the same `readNeedsMasonReplyDeliveries` receipts
`phm fleet needs` reports as `replyDeliveries`, so the two surfaces can never
disagree; each pending receipt lists as a warn whose retry resolves the same
id again (the recorded reply is reused, never re-asked) and each receipt that
failed validation lists as unreadable with its delivery state unknown —
unanswered allowlisted teammate texts — each still listing on its own —
plus one warn `teammate-reply-late` rollup per teammate whose oldest
unanswered text crosses the shared five-minute late threshold, the same
`teammateReplyGapFromInbox` verdict `phm comms status` reports as
`replyGap` (the human status read prints each proven-late row's
unanswered backlog and names an unproven `unknown` coverage rather than
a silent all-clear), both comms-status MCP tools embed and `phm comms
diagnose` flags as the `teammate-reply-gap` blocked leg with the
proven-late count as `replyGapLate` (`ok` and unproven `unknown` rows
never list, so the rollup never invents an all-clear the bounded read
cannot prove),
unsettled Dot/Instinct teammate
tasks (the same `imessage.teammate-tasks.v1` ledger `phm fleet
imessage-tasks list` serves: queued, sending, pending, replied and expired
rows the drain still owes work on — cancelled and settled rows never list,
a replied task's RESULT text stays under this source rather than listing
twice, `expiresAt` is the task's real deadline while it is still the peer's
obligation and null once replied or expired, and each item deep-links
`phm fleet imessage-tasks dispatch --apply` and `list --job`),
chunked PATCH transfers from the personal Codex dot that ended without a
verified artifact — `expired` (still open past the six-hour TTL) or
`rejected` (conflict, hash-mismatch, oversize, corrupt-state) receipts
under `<imessageStateDir>/patches/`, read through the same bounded
newest-64 `readPatchReceipts` scan the findings bridge announces verified
artifacts from. A verified receipt posts `imessage-patch-<id>` to
`teammate.findings` and lists through the bus sources; every other outcome
is announced-past by design, so without this source the dot's work product
fails to arrive and no surface says so. Each lists once as a warn
`patch-transfer-failed` naming the transfer id, hashed sender, reason and
declared parts, `since` the completion time and `expiresAt` the end of the
same seven-day freshness window the announce path applies — an older
receipt is history, not pending work; a verified-absent patches dir is
`missing`, a partially readable receipt set or a full scan window `degraded`
— pending counts only the items found, never a fabricated total. Deep
links `phm fleet teammate-texts` and `phm comms inbox --source
imessage-patches --json`,
what the teammate-findings mirror still owes the `teammate.findings` bus
topic — `readFindingsBridgePending` joins the durable
`findings-bridge.json` watermark against the same bounded teammate-inbox
(`readTeammateTexts` with answered rows included) and patch-receipt
(`readPatchReceipts`, newest-64) reads the pass itself uses, filtered by
the pass's own postable checks, so the owed set is exactly what the next
pass would post. Each owed row lists once as an info
`teammate-finding-owed` — the finding is queued for the automatic bridge,
not failed — with `since` the recorded time and `expiresAt` the end of the
same seven-day freshness window after which the pass refuses the row
forever; each owed verified-patch announcement lists as info
`teammate-patch-owed` on the same window. A corrupt watermark — every
pass reports `unavailable` until the file is repaired or removed — lists
one warn `teammate-findings-unreadable`, since no owed set can be proven;
a degraded or tail-windowed leg, a full receipt scan window or the
bridge's own coverage gap reports the source `degraded` — the proven
items still list, never a partial owed set passed off as whole — and
verified-absent teammate and patch stores report `missing`. Deep links
`phm imessage poll --apply --json` (drains the bridge) and `phm comms
inbox --source teammate-findings --json`,
unsettled teammate-responder receipts (the same `teammate-replies.json`
store `runTeammateResponder` validates and rewrites each pass: reply rows
still claimed, drafted or sending list their attempt state beside the
unanswered text — `sending` warns since the send outcome stays unconfirmed
until chat.db reconcile proves it — and work receipts still `prepared` or
`appending` list an RQ-DOT request whose queue append never confirmed,
`appending` warning because the responder's own recovery can wedge every
later pass on an absent line while `prepared` lists info; job items cite
the RQ-DOT id for `--job` and deep-link `phm queue list`/`dupcheck`, and
sent, suppressed and queued rows never list — a queued row is ready.tsv's
own pending work),
owner-thread inbound messages — live or already rotated into the
archives — no recorded outbound reply cites (the same whole-thread
awaiting-reply mark `phm comms status` counts, each item deep-linking
`phm comms thread` and `phm comms send-owner --reply-to`, which resolves
archived keys too; the bounded archive scan's coverage rides on the read,
so a truncated archive set or a failed scan reports the source `degraded`
— the proven gaps still list, never a partial fold passed off as the
whole thread's verdict), recorded owner
replies whose channel fanout is not fully delivered — the delivery side of the
same mark, which counts a reply answered even when every channel refused it
(each `owner-delivery` item names the unconfirmed destinations as failed,
pending or unknown and deep-links the resend that retries only them),
PLAN-LOG reply sends the owner-reply ledger still records `pending` —
`<runsDir>/leader/owner-reply.json`, the per-entry send state `phm owner
reply` and the owner-live tick's plan-reply leg write under the
`plan-<16 hex>` reply ids derived from each PLAN-LOG heading. The send
marks `pending` before `transport.deliver` and only a `refused` verdict
deletes the key, so a crash or thrown deliver between the writes leaves
`pending` forever — every later pass answers "Previous send is
unconfirmed; not sending twice." and the iMessage may or may not have
reached Mason. Each pending key lists once as a warn
`owner-reply-unconfirmed` naming the reply through the same bounded
plan-log read the sender uses — a scrubbed snippet and entry time when
the read still holds it, an honest unresolved note when it does not; the
ledger keeps no timestamps, so `since` stays null and `expiresAt` is
always null. Deep links `phm owner reply --dry-run --json` (the current
entry and the blocked verdict) and `phm fleet owner-live --json` (the
hourly leg's report); a verified-absent ledger is `missing` and a file
that cannot be read, parsed or validated `unavailable` — never an empty
ledger passed off as fact,
a live iMessage owner-pairing wait — the one pairing text `phm owner pair
imessage` or the owner-live self-tick sent to the owner's own handles still
inside its YES window (`readOwnerPairPending`, the same
`comms/owner-pair.json` `phm owner pair status` reads, minus the handles —
only the sent count ever leaves the store; the first own handle answering
YES binds and anything else binds nothing, so the wait is the owner's own
step and lists as warn `owner-pair-waiting` with `since` the send time and
`expiresAt` the real deadline the record keeps; an expired window is a
closed wait, a bound owner makes any leftover record inert residue, a
verified-absent state file is `missing` and a file that cannot be read or
parsed `unavailable` — never an empty wait passed off as fact; deep links
`phm owner pair status --json` and `phm owner pair imessage`, which checks
a waiting pair first so re-running it after the YES finishes the binding —
the status read is also served to MCP-connected agents as
`ashlr_comms_owner_pair` on the native gateway and `fleet_owner_pair` on
the isolated fleet server, and to fleet-CLI agents as
`ashlr fleet owner-pair` — the same `readOwnerPairStatus` projection with
the bound handle still masked to its last two characters;
the pairing commands read the same file through `readPairState`, which
reports a damaged file `unavailable` — `pair`, `unpair` and the self-tick
refuse rather than reset an unseen pending wait or auto-invite guard, and
`pair status` answers `unknown`),
owner agent-chat share receipts still `pending` in the private
`<busRoot>/owner-chat-receipts` ledger — the `agent-chat.share` iMessage
path's own record of an explicit owner share whose bus append outcome is
unproven (`readOwnerChatReceipts`, the same ledger `agents bus chat`,
`agents bus inbox` and `work mine`'s inbox section consult for
`agent-chat-owner` envelopes). A pending row means the share's
`appendBusInbox` verdict was never confirmed: while it stays pending,
every bus read that meets its envelope reports `retryable`, and when the
envelope never landed the owner's share is invisible to the whole fleet —
until now no pending-work surface named either state. Each pending
receipt lists once as a warn `owner-chat-pending` carrying its receipt
id — which is the share envelope's own id, so `agents bus show <id>`
proves whether the post landed — `since` the receipt time and
`expiresAt` null: the ledger keeps no deadline, the row resolves on
redelivery, recovery or a terminal policy verdict, never a guessed one.
`accepted` and `rejected` rows are settled history, never pending work.
The ledger stores ids, recipient identity ids, digests and stamps only —
never share text — so items name the receipt id, the recipient count and
the times, nothing else. A verified-absent ledger is `missing`; one the
strict schema read refuses is `unavailable` — the pending set is unknown,
never an empty list passed off as fact. Deep links `phm agents bus show
<id>`, `phm agents bus chat read` and `phm agents bus status --json`,
owner-thread messages whose bus mirror still owes a post — the
`pendingMirror` keys `readOwnerCommsStatus` counts as `pendingMirrors`
and `phm comms diagnose` flags as the `owner-mirror-debt` blocked leg,
itemized through the same `readOwnerMirrorPending` read so the count and
the list can never disagree. Every recorded thread message mirrors onto
the local bus as a redacted `ot-<key>` envelope — the copy fleet agents
read — and a transient post failure (a full, contended or unreadable bus
store) keeps the key until the next thread write's `flushPendingMirrors`
retries it, so until then the owner traffic is invisible to every
bus-only read even though the thread records it fine. Each live message
lists once as a warn `owner-mirror-pending` naming its channel,
direction and scrubbed text, `since` the recorded time and `expiresAt`
null — the retry has no deadline of its own; deep links `phm comms
thread`, `phm comms status --json` (the count) and `phm agents bus
status --json` (the store the post failed against). A key whose message
already rotated to the archives resolves no live message — the next
write drops that debt unposted, so the bus never saw it — and lists once
as info, never a warn for work that cannot run. An unreadable thread is
`unavailable` — the debt set is unknown, never an empty list passed off
as fact,
accepted channel-receiver receipts whose bus mirror still owes a post —
the `mirror.pending` rows of the shared
`<runsDir>/channel-receipts/receipts.json` every durable
`createChannelReceiver` sink writes, read through `readChannelReceipts`
under the identical row contract the store transaction enforces, so the
list and the dedupe verdict can never disagree. Every accepted receipt
mirrors its envelope onto the agent bus as the `mason`→`leaders` P0
interjection fleet agents read; a failed or timed-out post keeps
`pending: true` until an exact-tuple duplicate inside the ten-minute
dedupe window republishes it — after the window the receipt can never
retry, and a legacy receipt without `envelopeDigest` can never prove the
tuple at all — so until then (or forever) the message sits in
MASON-INBOX.md but stays invisible to every bus-only read. Each pending
receipt lists once as `channel-mirror-pending`, warn while an identical
resend can still republish it — `since` the receipt time, `expiresAt`
the real dedupe-window deadline — and info once no retry remains, never
a warn for work that cannot run. The store keeps hashes, times and
channel names only — never bodies or senders — so items name the channel
and times, nothing else. A verified-absent receipts file is `missing`; a
file the transaction would refuse is `unavailable` — the pending set is
unknown, never an empty list passed off as fact. Deep links `phm comms
inbox read` (the durable inbox entry) and `phm agents bus status --json`
(the store the post failed against),
MASON-INBOX.md entries still owed a channel ack — the `pending` rows of
the same bounded read `phm fleet inbox-acks` serves (the 256 KiB inbox
tail, the `queue/inbox-acks.jsonl` ledger and the MASON-OUTBOX/PLAN-LOG
reply journals, shared through `readInboxAcks` so the two surfaces can
never disagree): a recorded Mason message whose planner "Got it" ack has
no ledger row and no answering leader reply. Until the next planner ack
pass — or `phm fleet inbox-acks --flush` — Mason has no confirmation his
message landed; entries the ledger already settled (`acked`, `skipped`)
or that no channel can carry (`no-channel`) are recorded decisions, never
pending work, and never list. Warn, non-blocking, `since` the entry's
recorded timestamp and `expiresAt` null — an owed ack waits for the next
pass, never a guessed deadline. Coverage is the same bounded tail
`fleet inbox-acks` reads: an absent inbox is `missing` (verified: nothing
recorded, nothing owed); an unreadable inbox or ack ledger `unavailable`
— pending is unknown, never an empty ack state passed off as fact; a
partially readable reply journal `degraded` — pending rows may include
entries a leader reply already answered, so the set is an upper bound; a
reply journal whose own tail bound cut older replies degrades the same
way, with `repliesWindowed` keeping the windowed-vs-unreadable
distinction. The shared read states its own window: `matched` counts the
tail entries before `--limit`, `omitted` the ones beyond the shown page,
`tailTruncated` whether the 256 KiB tail bound cut older inbox history and
`repliesWindowed` whether a reply journal's tail bound cut older replies —
each null when its store is unreadable, never an invented count.
Deep links `phm fleet inbox-acks --flush`, `phm fleet inbox-acks` and
`phm comms inbox read`,
outbound drafts awaiting approval — `phm drafts` items plus pending
Comms-agent reply drafts that have no cos mirror (every non-email transport,
or an email mirror that failed to write; a mirrored copy lists through its
`phm drafts` item while pending and still suppresses the Comms record once
decided, so one pending reply is one item, and items never carry the
recipient, which can be a handle) — mail in the Comms agent's own inbox
(`<runsDir>/comms-agent/inbox.json`, the document `phm comms-agent run`
triages) that no reply-draft record covers: kept mail still awaiting a
pass, mail whose send the policy refused (a refused send leaves no draft,
so it lists here — the pending work `phm comms-agent status` counts as
`inbox` depth but no item-level surface ever showed), each item naming
the transport and the scrubbed subject only — never `from`, which is a
handle, body or labels; a Comms draft — pending (already listed under
`drafts`) or sent (the reply was delivered; archiving the row is the next
pass's bookkeeping) — covers its `messageId`, so one pending reply stays
one item. `since` is the feeder's optional `receivedAt` stamp when it
parses as a date — the same stamp `phm comms-agent inbox --since`/
`--before` and this read's own time filters window on — and stays null
when the message carries none or one that cannot be read as a time;
`expiresAt` stays null either way — pending mail carries no deadline —
and an unreadable or malformed inbox is `unavailable` — the pending set
is unknown, never an empty inbox — and an unreadable or partially readable
drafts store (damaged rows skipped) degrades the read, coverage then
unproven so every message lists rather than suppressing on a guess; deep
links `phm comms-agent run` and
`phm comms-agent drafts` — live bus envelopes whose body the claim
contract accepts (`isClaimableWork`: a `kind:"work"` body or a protocol-v1
transport `task` body) with no
live claim (a live coordination-table row on the envelope's `queue:<id>` key
counts as held, since the message-id claim consults that same table),
live `worker-handoff` envelopes (`isWorkerHandoffBody`, the exact contract
`fleet handoff-receive`/`handoff-reply` accept — a pending assignment lists
until its TTL ends or the addressee answers it, claims are evidence only,
never a gate; an assignment the recipient already answered drops out once a
live reply routed recipient -> sender cites the handoff id through
`inReplyTo`/`replyTo` — resolved through the identity registry, so any
label of the two identities (or a member of the addressed channel) counts,
with an unreadable registry keeping literal-label matching —
the same durable evidence `agents conversations`
credits when it marks the thread answered), every envelope addressed to
the transport dead-letter sink (`bus.dead-letter` — the router's
delivery-failure report, docs/AGENT-BUS.md "Dead letters"): the original
envelope exhausted every live transport, had no route or outlived its
TTL, so the mail provably never arrived and lists as pending attention —
warn at minimum, high when the original was P0 — even though the
conversations, messages and edges projections deliberately exclude it as
"not agent mail"; the item names the failure reason, attempt count,
original parties/kind/id and correlation id when the letter kept them
(`payloadDropped` says when the original body was too large to keep),
with `agents bus show <letter-id>` and `comms bus read --to
bus.dead-letter` acts), every live `forum.mention` envelope the fleet
forum posts into the bus (the forum store keeps the post and its thread;
this envelope is the only bus-side trace that someone pulled the `to`
addressee into a forum thread — without the item a live mention is
visible only inside the addressee's own inbox mail until the wake TTL
lapses, and finding it otherwise takes a forum read this view cannot
run; each warn item names the addressee, the forum channel, a scrubbed
body summary carrying the mention excerpt, the thread/post/channel ids
and cursor as detail, `since` the receipt time and `expiresAt` the
envelope's own TTL deadline, deep-linking `phm forum read --thread <id>`
when the body carries a well-formed thread id, plus `phm agents bus show`
and `phm comms bus read --to <addressee>`; agent coordination, never
Mason-blocking), every live P0/P1 envelope addressed to `all` — the
fleet-ops broadcast band `node-bus-notices` already defines for every
node, so the `meter-flat`/`waste-high` incidents and any future fleet
alert list as warn `bus-notice` items (high on P0) even though no
agent-addressed read can match `all` and the mail projections exclude
the fleet actor; P2 broadcast traffic — the `fleet-event` dispatch echo,
`lane-released` — stays out as routine log volume, and feed-citing body
kinds stay under the work-feed projection; each item titles from the
shared scrubbed body summary with `phm agents bus show` and `phm comms
bus read --to all` acts) — and
open agent-bus v2 work-feed jobs (queued or rescheduled
`work.post` announcements with at least one claim key not fully held, plus
jobs the feed shows `blocked` or `failed` — stuck work needs a decision — or
open announcements that declare no claim keys, which `work claim` refuses
`no-claim-keys`; those list with `bus show` / `work feed --job` links and the
status detail when one exists instead of a claim act — and `running`/`idle`
announcements whose declared keys provably lost every live hold, which are
stalled work only the announcer can move; those list only under complete
hold coverage, since truncated, unavailable or absent coverage can never
prove "no hold". A retained `work.result` citing the job refines that read:
an in-flight report (`reserved`/`admitted`) means the peer dispatch pipeline
still owns the outcome, so the job hides like a held one would, while a
terminal report (`complete`/`failed`) means the worker answered and only the
announcer can move the status — the item then cites the result receipt
(`agents bus show <id>`) and says the report was made instead of reading as
abandoned. The same divergence applies to an open (`queued`/`rescheduled`)
job whose newest `work.result` reports a terminal outcome NEWER than the
last status move: the reported dispatch already answered but the announcer
never posted the status, so the job lists as a warn reconciliation item
citing the result receipt — no claim act, since a claimant would redo
reported-done work — while a result the last status already reflects, an
in-flight report, or a job already `done`/`failed`/`terminated` stays
claimable or hidden exactly as before; feed-job items of every kind also
carry the newest result's
outcome in their detail — read
through the same projection as `phm agents bus work feed`), plus a refused
work feed itself — one high item naming the retained receipt the projection
blamed (`agents bus show <id>` / `work feed` links, `expiresAt` that
receipt's TTL deadline; a refusal that names no receipt keeps unknown
times), since the refusal hides every announced job and refuses the work
verbs until the receipt expires. The retained bus store itself is read
through the same tolerant `scanBusInbox` snapshot every sibling bus view
uses: a damaged retained row is skipped and counted, degrading the source
so pending stays a stated floor over the items found rather than failing
every bus item `unavailable` the way the strict paged read did, while a
damaged file header, unsafe path or invalid clock still reports
`unavailable` and an absent store `missing` — plus pending mail in the
legacy `phm bus`
mailbox store (`$ASHLR_HOME/bus-mailbox`, the records `phm bus inbox --to
<label>` reads and `phm bus ack` clears — a separate store the unified bus
never carried, so leftover mail would otherwise be invisible to this one
pending view; every pending unacked, unexpired message across EVERY
recipient label lists through `BusMailbox.pendingAll` in the mailbox's own
priority/acceptance/id drain order, each item keeping its own `to` label —
the `--to` `phm bus inbox`/`ack` take — with `since` the store acceptance
time and `expiresAt` acceptance plus TTL; titles reuse the shared bus body
composer so a secret-shaped body never reaches the item raw, an absent store
is `missing` while an unreadable one is `unavailable`, never an empty list
passed off as fact) — plus reply envelopes whose bus publication failed and
that `fleet context-deliver`/`fleet handoff-reply` durably spooled under
`<busRoot>/context-replies` until a retry republishes them (the same shared
private spool `agents bus status`'s counts-only `contextReplies` section
reports and `phm fleet context-drain --json`, `context-deliver --retry` and
`context-watch` act on when `--spool-dir` is omitted; until now that
counts-only section was the only surface, so a worker's exit report or
handoff reply that never landed had no item-level view — each deliverable
record, read through `listContextReplySpool`'s strict parse, deterministic
name binding and TTL gate — the same set the drain would republish — lists
one warn `context-reply` item naming the reply's route and a scrubbed body
summary, `since` the preparation stamp and `expiresAt` preparation plus the
reply's own TTL, the real deadline the retry refuses 'expired' past; an
original P0 stays high like every other bus item; expired records are
residue no retry can deliver and corrupt files cannot be proven replies, so
both stay counts, never items; a partial scan or retention overflow
degrades the source with `pending` a stated floor; an absent spool is
`missing` — no reply ever failed to publish — an unsafe or unreadable one
`unavailable`, never an empty backlog passed off as fact; acts
`phm fleet context-drain --json --apply`, `phm fleet context-drain --json` and
`phm agents bus show <in-reply-to>` when the body cites one; agent
coordination, never Mason-blocking) — plus pending work on the shared task board across
EVERY peer (`phm bus thread`/`task`/`board`,
[docs/BUS-THREADS.md](BUS-THREADS.md)): the fleet-wide
`BusBoard.pendingAll` digest — the same locked snapshot and queue read
`pendingFor` serves per label set, where `work mine`'s board section still
needs the agent's labels ahead of time and `phm bus board pending` reads
one `--peer`'s view or, with `--all`, this same fleet-wide digest — lists
every unacknowledged delivery (board mail
awaiting `thread ack`; the wire TTL bounds live observers only, so `since`
is the delivery's recorded `createdAt` and `expiresAt` stays null) and
every task whose observed hold is not `held` — `open` is claimable work,
`ambiguous` an expired claim record the claim path never reclaims,
`unknown` a hold the unreadable queue could not prove, and `held` is
in-flight work that never lists; tasks store no timestamp, so their
`since`/`expiresAt` stay null — each item deep-links `phm bus thread
pending`/`ack` for a delivery and `phm bus task claim`/`list` or `phm bus
board pending` for a task, an absent board is `missing`, an unreadable
board, config or queue is `unavailable`, and unreadable claims or a
truncated item list is `degraded`, never an empty list passed off as fact —
plus the coordination work board's pending requests (`phm fleet work-board`,
the `listWorkBoard`/`classifyWorkItem` projection `fleet_work_board` and the
cloud work-board route also serve): every durable bus request envelope the
board classifies RECEIVED (no named owner or durable claim receipt yet),
ASSIGNED (owned but its running evidence stale or absent) or BLOCKED (a
reply named what it waits on) lists with its state as the kind —
`work-board-received`/`work-board-assigned`/`work-board-blocked` — while
RUNNING (fresh running evidence) and VERIFIED (proof of completion) never
list, since done or provably progressing work is not pending. An envelope
the bus source already represents — claimable work, a worker handoff or a
`work.post` feed announcement — stays under `bus`, one pending thing one
item, so what lists here is only what the board's ownership classification
adds. `since` is the request's recorded `receivedAt`; `expiresAt` stays
null (a retained receipt has no deadline). Items name the envelope id,
channel, owner, claim receipt and missing-evidence list — never message
bodies — and carry no provable job citation, so `--job` never matches;
severity is warn for RECEIVED and BLOCKED, info for ASSIGNED, all
non-blocking agent coordination. An unreadable inbox scan is `unavailable`
with a null pending — never an empty board passed off as fact — and
unreadable claims or coordination evidence, a truncated board, or inbox
rows the settled scan had to skip past damage, is `degraded`. Act: `phm
fleet work-board --state <state>`, `phm fleet
work-trace --id <id>` — plus the work-board notifier's attempt journal
(the same bounded tail `phm improve`'s board-notify backlog fold reads,
`<runs>/work-board-notify/attempts.jsonl`: one row per plan drop and per
non-delivered send result each board-notify pass appends;
sent.jsonl owns durable receipts, so until now a refused, unavailable or
no-sender send, or a postable ASSIGNED/BLOCKED/VERIFIED transition the
planner dropped for missing evidence, left no current-state trace on any
pending-work surface). Each adverse cell over the trailing day folds into
one warn item: send outcomes keyed by (channel, outcome, reason) as
`board-notify-send-refused`/`board-notify-send-unavailable`/
`board-notify-send-no-sender`, plan drops keyed by their evidence signal as
`board-notify-plan-dropped`; 'already notified' dedupe drops are the sent
ledger working as designed and never list. Cells carry the row count, the
distinct item count (a retried notice for one item is one event), the
scrubbed channel, outcome, signal and reason and first/last seen ages;
`since` is the cell's newest row and `expiresAt` is null, and items carry no
job/channel/topic fields since the journal's channel is a source-channel
label and itemId a bus envelope id. Source state is the read's own: `ok` is
`healthy` unless a truncated tail, an omitted projection or damaged skipped
rows make coverage a floor (`degraded`), a verified-absent journal is
`missing`, a throwing seam `unavailable` with pending null. Items deep-link the board-notify
dry-run plan and the latest pass report (both `--json`) — plus agent
conversation threads still needing a person — the same `waiting` and
`blocked` threads the one shared conversations projection computes,
fleet-wide: a waiting item names who must answer, how long it has waited
and deep-links `phm agents conversations`, `phm agents bus show` and a
`phm agents bus post --thread`/`--reply-to` reply template; a blocked item names who
reported the block, who was told and how long it has stood, with the same
deep links. A thread whose latest message is already a pending bus item or
whose `job:` thread the feed already lists stays under the bus source, one
pending thing one item — plus pending wake hints fleet-wide (the same
`readAllWakes` projection `phm agents bus wakes --all` and
`fleet_agent_wakes` serve, grouped by addressee so the bounded queue tail
never floods the view: each warn item names the addressee, its hint count,
the newest hint time and up to three cited referents with the jobs they
provably name, deep-linking `phm agents bus wakes <label>` and `--all`; a
wake is only a pointer to read the inbox, never pending work itself, so
items stay warn and non-blocking and `expiresAt` stays null — a hint ages
out of the bounded tail with no deadline; a queue-tail read that cut older
hints, capped matched rows beyond the shown slice or skipped damaged queue
rows reports `degraded`,
the same `matched`/`truncated`/`skipped` honesty the wakes reads surface, while an
unreadable queue, registry or bus store is `unavailable`, never an empty
page passed off as "no wakes") — plus bot seats whose projected handoff plan still has work to
move (the same `planSeatHandoffs` read `phm bots handoffs` serves; only
eligible seats with pending, not yet journaled, handoff records list under
`seat-handoff`, each item deep-linking `phm bots handoff --seat` and `phm
bots handoffs`) plus the seat handoff notices that never confirmed delivery
(the same `readSeatHandoffNotices` ledger `applySeatHandoff` retries
unconfirmed receipts from: a journaled record whose bus or owner notice
stayed `failed`, `halted`, `refused`, `unavailable`, `unknown` or never
attempted lists one warn `seat-notice` item per seat naming the owed
channels and their last recorded statuses, `since` the newest owed record's
journaled creation stamp — the next apply is what retries them,
and until now nothing surfaced the debt. The acts are the apply verbs:
`phm bots handoff --seat <id> --apply`, `phm bots handoffs --apply`; an
absent journal is `missing` beside an empty roster, an unreadable journal
or receipts file degrades the source with the proven side's items as a
stated floor, both sides failing is `unavailable`, and journal rows that
cannot name a record count as skipped so pending stays honest) — plus
unpublished peer work-dispatch results (the private
`agentnet/work-dispatch.json` journal's `work.result` receipts whose latest
recorded outcome was never confirmed sent to the proposing peer — the same
`sent !== outcome` rule `phm agentnet peers dispatch`'s publish pass and the
peer-bus admission check apply, so a peer cannot see a result the journal
does not prove this host published; the dispatch feed page reports only the
current proposals, so this backlog had no surface until now — each warn item
names the peer, outcome, consumer and receipt with `since`/`expiresAt` null
because the journal stamps receipt creation, not the last outcome move, and
deep-links `phm agentnet peers dispatch --apply`; an absent journal is
`missing`, an unreadable one `unavailable`, never an empty backlog passed off
as fact) — plus peer mail this host's live-enrolled callsigns are admitted
to read (the same admission proofs `phm agentnet peers read` runs per session
and the `peerInbox` section of `phm agents bus status` counts fleet-wide —
one shared rule in `src/core/agents/peer-inbox-admission.ts`, each surface
keeping its own store reads: a
retained bus envelope counts when a live coordination-ledger row proves this
host sent it to an enrolled callsign — id, target, send instant, 24h window
and body digest all matching — or when the private dispatch journal proves
this host published that work.result outcome to the addressed callsign; until
now the only surfaces were that bare count and the sessioned `peers read`,
so admitted mail — a peer's question, review ask or task — was invisible to
this one pending view. Each admitted envelope whose body the bus source does
not already own — claimable work, a worker handoff or a
`work.post`/`work.status`/`work.claim`/`work.release`/`wake` feed body, which
list under `bus`/`wakes` instead, one pending thing one item (a published
`work.result` reply stays, since the feed reads it as job evidence and the
peer-dispatch source lists only unpublished outcomes) —
lists as a warn `peer-message` naming the enrolled callsigns whose session
admits it, a scrubbed body summary, `since` the store receipt time and
`expiresAt` the envelope's own TTL deadline, with
`phm agentnet peers read --id`, `phm agents bus show` and bare
`phm agentnet peers read` acts; an absent bindings file or bus store is
`missing`, an unreadable bindings, ledger, journal or bus store
`unavailable` — an unreadable journal leaves work.result mail unprovable, so
the total is unknown rather than a ledger-only undercount — and the bus
store is read through the same tolerant `scanBusInbox` snapshot every
sibling bus view uses: a damaged retained row is skipped and counted,
degrading the source so pending stays a stated floor over the admitted
items found rather than failing the whole source `unavailable` the way the
strict paged read did, while a damaged file header, unsafe path or invalid
clock still reports `unavailable`) — plus
open session-handoff checkpoints (the same
`listSessionHandoffs` bounded journal scan `phm checkpoint handoff
list`, `fleet_session_handoffs`, `ashlr fleet session-handoffs
list|show`, the bus-status probe and `work mine`'s
`sessions` section serve, so a checkpointed session waiting for a
resume or failover pass lists beside seat handoffs and feed jobs
instead of behind a third command; each open journal lists one warn,
non-blocking item — checkpointed work is agent work, never
Mason-blocking — with `since` the latest revision's recorded time,
`expiresAt` the 24-hour resume bound `planSessionResume` refuses past,
the journal's job id as its `--job` citation and the lane, model,
minimum tier, repo, attempt, revision, needs and head as its scrubbed
detail; a pressure signal — rate-limit, quota-exhausted or a budget at
its threshold, the same `handoffPressure` verdict `planSessionFailover`
applies — marks the item for failover, journals that fail validation or
sit past the bounded scan degrade the source so pending stays a stated
floor, an absent store is `missing` and an uninspectable one
`unavailable`; items deep-link `phm checkpoint handoff show <runs-dir>
<job>` and `phm checkpoint handoff list <runs-dir> --state open` — the
fleet-confined spelling of the same two reads is `ashlr fleet
session-handoffs show <job>` and `ashlr fleet session-handoffs list
--state open`, which keep the runs root server-owned) — plus
org-membership bus events the org plane still owes the bus
(`<runsDir>/org/agents.json` ledger entries with `busDelivered:false` — the
exact set `previewOrgOutbox` replays and `phm fleet org-sync --apply` posts,
one event per distinct `(revision, role)` edit under the stable id
`org-<storeId>-<revision>-<roleId>`; until the apply pass runs the bus cannot
see a staffing change the chart already recorded and `phm fleet org-board`
reports only a pending count, so each warn item names the role, tier,
status, proposing actor and ledger revision, carries `since` the entry's
recorded application time and `expiresAt` null — the event waits for the
next sync pass, never a guessed deadline — and deep-links `phm fleet
org-sync --apply` and `phm fleet org-board`; the read applies the same
`readAgentPlane` acceptance the org-sync/org-board reads do — private-file
gate, `org.agents.v1` schema mirrored locally for the Tier-1 closure,
chart invariants, secret-shape refusal and ledger contiguity — so an absent
store is `missing` and any refusal `unavailable`, never an empty backlog
passed off as fact) — plus
unsettled `subagent.v1` records (`~/.ashlr/subagents/*.json`, the held
child plans `phm subagent spawn --apply` persists awaiting the
scoped-dispatch path their own `next_step` names — until now visible only
through `phm subagent list --parent` and `phm subagent result <id>`,
which both need an id known up front, so queued child work accumulated
invisibly; each `planned`/`held`/`running` record lists one warn,
non-blocking `subagent-plan` item — spawning children is agent work, never
Mason-blocking — with `since` the record's `created_at`, `expiresAt` null
because a held record waits for dispatch wiring or a result record, never
a guessed deadline, detail carrying parent, depth, tier, lane/model, write
scope and reason codes, and acts `phm subagent result <id>` /
`phm subagent list --parent <parent>`; `completed`/`failed`/`refused`
records are settled and never list, the record keeps only a task digest
and `parent_id` is a session label rather than a provable job citation, so
items carry no `jobIds` and `--job` never matches; the `subagent.v1`
schema is mirrored locally for the Tier-1 closure like the org-plane
read, and a record file that fails the mirror or sits past the bounded
scan could hide a held plan, so `unreadable`/`truncated` degrade the
source — pending stays a stated floor, never a complete count passed off
as fact; an absent store is `missing` and an uninspectable or
non-private one `unavailable`) — plus
resumable `agent-session.v1` sessions (`<ASHLR_HOME>/agent-sessions/*.jsonl`,
the `phm sessions` store) whose latest turn's queue job is BLOCKED —
`rescheduling`, the one session status that is pending work; until now the
only surfaces were `phm sessions list|show`, which an agent had to already
know to run, so a blocked turn waiting on `phm sessions resume <id>`
accumulated invisibly beside the queue sources that see only the bare job,
not the session wrapper that owns the retry. The read is
`inspectAgentSessions` — each log folded against its queue's CURRENT state
in memory, the same observation `phm sessions list` applies minus the log
writes — so an externally replayed or finished turn never lists as
pending; each rescheduling session lists one warn, non-blocking
`agent-session-rescheduling` item with `since` the log's last recorded
time, `expiresAt` null (a blocked turn waits for resume, never a guessed
deadline), the last turn's queue job id as its `--job` citation and acts
`phm sessions resume <id>` / `phm sessions show <id>`; `running` turns
are in flight and `idle`/`terminated` sessions owe nothing. A session
whose queue cannot be read keeps its last observed status and the detail
says so, and unreadable session logs or any `queueError` degrade the
source — pending stays a stated floor, never a complete count passed off
as fact; an absent store is `missing` and an untrustworthy one
`unavailable`) — plus
Gmail archive-plan overages, LinkedIn messages saved as
JSON files under `<runsDir>/comms/linkedin/inbox/` (answered when a file of the
same id exists in `.../linkedin/answered/`; replies stay drafts) and live
comms questions/approvals from the request queue (`~/.ashlr/comms/requests.jsonl`,
the same store `phm comms status` counts and `phm comms requests` reads in
full — the fleet spelling `ashlr fleet comms-requests` runs the same
`runCommsRequestsCli` read — answered, expired and report rows included — a sent one is the single
outstanding slot Mason's numbered reply or button tap resolves and lists as a
blocking warn, a pending one is queued behind it — and a pending request the
transport keeps rejecting is expired after a bounded send-failure budget
(`send failed N times`) rather than holding the report batch or the question
slot for the whole TTL, its live `sendFailures` count listing beside `queued`
on the inbox item and as a `send failed N times — still pending` line on
`phm comms requests` so a rejection-in-progress never reads as merely queued,
an expired row that provably never reached Mason
listing as undelivered work inside a seven-day freshness window; informational
reports never await a reply and never list, and `expiresAt` is the real TTL
deadline `expireStaleRequests` applies; the store read is a bounded newest tail, so a
file past the read cap reports `degraded` with the items and pending floor it
did find — `phm comms status`, `phm comms diagnose`, `ashlr_comms`, the
Telegram status line and the visibility snapshot all mark the same windowed
coverage) — plus `*.eml` files still sitting in the
email-drop inbox dir (the same saved `queue/email-drop.json` config →
`inboxDir` → `readEmailDropInbox` the drop pass scans: inbound mail no
recorded-receipt source can see until `runEmailDropOnce` moves it into
`processedDir`, so a stalled cycle, a paused config or an unsafe folder
leaves real pending comms invisible; the whole backlog lists as ONE warn
item naming only the real file count — filenames never leave the directory —
with `since` the newest entry's filesystem mtime and `expiresAt` null, an
other-writable inbox degrading the source state while `enabled:false` only
annotates the detail, missing config or a missing inbox dir reporting
`missing`, invalid config `degraded` and a non-directory or unreadable inbox
`unavailable`; items deep-link `phm comms email-cycle` and `phm comms
diagnose --json`) — plus `.reply.eml` artifacts the email send
pass marked `stuck` in the reply outbox (the same read `phm fleet
email-outbox` serves: saved email-drop config → `outboxDir`, else the sibling
of `inboxDir` → `readEmailOutbox`; interrupted send claims, oversized or
unreadable files and malformed drafted rows each list as a warn with the
fixed reason — a stuck reply is never auto-resent, so items carry no
timestamp and deep-link `phm fleet email-outbox` and `phm comms diagnose
--json`; missing or invalid config, a missing outbox and an unreadable one
keep their own source state) — plus pending team approvals (access requests
and consequential handoffs only an owner/admin can decide, the same
`readTeamApprovals` section `phm approvals` and the desktop Approvals panel
project for the default team; each lists as a blocking warn deep-linking
`phm team approve|deny` and `phm approvals`) and pending inbox proposals
(the same `readPendingProposals` section — proposed actions that never
auto-apply; info items deep-link `phm inbox show|approve|reject`, a partial
capture drops `approve`, and a truncated or incomplete read reports
`degraded` with the items it did find) — and Slack requests whose local bus
append failed (the same `readSlackJournal` the `phm fleet slack-trace` and
`phm channels slack status` projections read: a journaled `ingested` row
with `bus: 'failed'` is an authenticated, validated Slack event whose bus
append never landed — the exact condition the trace calls `bus-failed`,
since send receipts only bind replies for the other outcomes — and it has
no bus envelope, no owner-thread record and no claim, so the journal is
the only durable evidence; posted, duplicate, legacy and ignored rows
either have a durable envelope another source already lists or cannot be
proven pending, so only failed appends list — each a warn naming channel,
thread and message ts only, never text, with `since` the journal receive
time, `expiresAt` null since the request is lost until re-ingested,
repeated failed ingests of one message collapsing to the newest row, deep
links `phm fleet slack-trace --channel … --thread … --message …` and `phm
channels slack status`, and source state the journal read's own — `ok`,
`missing` or `degraded`, never fabricated; an `ok` read whose bounded
projection omitted valid stored rows (`projectionOmitted`) also reports
`degraded`, since the pending count is then a floor over the retained
window, not the whole journal) — and outbound Slack sends
still unconfirmed (the same `readSlackSendReceipts` the `phm channels
slack status` `uncertainSends` count and the `phm fleet slack-trace` reply
binding read: a send-store receipt journaled `attempted` is a post whose
outcome the transport could not prove, kept so a later pass reconciles by
history scan instead of risking a duplicate post — until then the
recipient may never have seen the message, and every other surface reports
only the count, so each unconfirmed send lists as a warn naming channel
and thread ids only, never text; receipts keep no attempt timestamp, so
`since`/`expiresAt` stay null — the send waits until reconciled, never a
guessed deadline; `sent` receipts are proved deliveries and never list,
repeated keys collapsing to one item, deep links `phm channels slack
status`, `phm fleet slack-trace --channel … [--thread …]` and `phm
channels slack run --seconds 60` — the bounded pass that re-drives the
delivery and marks the receipt `sent` without reposting — with source
state the send-store read's own, never fabricated) — and Slack requests
whose Leader reply the send-store binding cannot prove (the same
`readSlackRequestTrace` the `phm fleet slack-trace` verb serves, joining
the bounded journal and send-store reads through `bindSlackReplies`, so
the inbox and the verb can never disagree: a journaled request carrying a
reply identity — the `requestId` the journal writes only for a positive
Leader route — whose exact reply key has no `sent` receipt lists as a warn
`slack-reply-unanswered`; one whose reply key is only `attempted` or
whose stored evidence is inconsistent lists as a warn
`slack-reply-uncertain` — the per-request verdicts until now only the
trace verb exposed, invisible whenever `network-state.json` is missing or
unreadable while the journal-plus-receipts binding still proves them;
rows without a reply identity — peer-path messages, legacy rows, requests
never routed to the Leader — stay `unverified` and never list, `bus-failed`
rows stay with the `slack` source and `answered` rows are proved
deliveries; the route journal and this binding are independent evidence,
so a reply the send store later reconciles to `sent` reads answered even
while the route journal's `attempted` flag still stands; items name
channel, thread and message ts only, never text, `since` the journal
receive time and `expiresAt` null — the request waits for a proven reply
or a reconcile, never a guessed deadline; repeated journal rows of one
message collapse to the newest, deep links `phm fleet slack-trace
--channel … --thread … --message …`, `phm leader inbox` and `phm channels
slack status`, and source state mirrors the trace's own reads — either
store `degraded`, or an `ok` journal read whose bounded projection omitted
valid stored rows, reports `degraded` since pending is then a floor over
the retained window; both stores `missing` reports `missing`; a throwing
read reports `unavailable` — never an empty list passed off as fact) —
and adverse outcomes in the Slack bridge's outbound observation journal
(the same bounded `readSlackOutboundJournal` `phm improve`'s
slack-outbound backlog fold reads — `<runs>/slack-bridge/outbound.jsonl`,
one metadata-only row per `deliverSlackEnvelope` outcome and per
claim-notice pass the run tick executed; until now that journal had no
pending-work surface at all: `slack` lists inbound bus-append failures,
`slack-sends` only send-store `attempted` receipts — a refusal that never
reached the store leaves none — `slack-replies` only per-request reply
verdicts, and the claim tick's health projection dies with the session,
so each adverse class folds into one warn item per cell over the trailing
day — `uncertain`/`refused` deliveries as `slack-send-uncertain`/
`slack-send-refused` keyed by (status, reason, topic), halted passes —
board/ledger/bindings/prev-unavailable or a thrown pass — as
`slack-notice-halted` and completed passes that recorded failed notices
as `slack-notice-degraded`; `sent`/`duplicate` deliveries, dry-run passes
and clean completions are context, never items; cells carry the outcome
count, the distinct event count — a re-driven send re-journals under the
same envelope id so retries collapse — the scrubbed reason and topic and
the first/last seen ages, pass cells adding the summed
planned/sent/failed/skipped tallies, `since` the cell's newest adverse
row and `expiresAt` null — an unproven send or halted pass waits for a
reconcile, re-drive or healed store, never a guessed deadline; older
adverse rows are resolved-or-recurring evidence the improve fold owns as
pattern backlog, and a condition still failing keeps landing fresh rows
so it never ages out while it persists; the journal `topic` is the
envelope's bus `to` label, not a provable topic or channel citation, so
items carry no job/channel/topic fields — only the scrubbed label in
`detail`; source state is the read's own — `ok` reports `healthy` unless
`projectionOmitted` or damaged skipped rows make coverage a floor
(`degraded`), `missing` a verified-absent journal, `degraded` the read's
own partial state, a throwing seam `unavailable` with pending null;
deep links `phm channels slack status`, `phm channels slack run
--seconds 60` and `phm fleet claim-notices --dry-run` for pass cells) —
and Leader-thread
messages whose Telegram delivery the drain can no longer finish (the same
`readLeaderThreadUndelivered` read-only scan of the thread log and delivery
index `drainLeaderThread` drains — every listing path syncs memos first, a
write, so the inbox reads the store directly: a memo, question, update or
reply `failed` after its retries or `pending` past the 72 h offer window
means Mason may never have seen it on his phone, a class until now visible
only as the comms cycle's one-line outcome for the newest memo and in the
Verse thread; each lists as a warn naming the message kind and state with a
scrubbed text snippet, `since` the recorded post time and `expiresAt` null —
a failed send waits for a decision, never a guessed deadline; fresh pending
messages are the drain's own queue and never list, `sent` and never-queued
messages are proved or out of scope; source state is the read's own —
`missing` a verified-absent thread, `degraded` a truncated log,
`unavailable` an unreadable or malformed store — never an empty list passed
off as fact; deep links `phm channels`, `phm comms cycle` and `phm comms
send-owner`) — and the leader network's durable route and digest state
(the same bounded anchored read `readRouteReplyFacts` applies to
`<runsDir>/leader/network-state.json`, never the locking `pending()`
recovery pass: a verified owner request fully ingested for the leader —
inbox append and bus mirror proven, no delivered or attempted reply —
lists as a warn `leader-request`, the leader's own pending queue the
owner-thread source cannot see because network replies record to
MASON-OUTBOX.md, never the thread store — a reply recorded whose delivery
failed non-ambiguously stays in that queue (the network retries it) and
the item says "awaiting retry", never "awaiting reply"; a leader-bound route missing its
inbox append or bus mirror, or any route whose bus publish never landed,
lists as `leader-request-incomplete` — the request provably did not reach
every store the leader reads; a reply or away-digest whose delivery
attempt ended ambiguous (`attempted` without `delivered`/`sent`) lists as
`leader-reply-unconfirmed`/`leader-digest-unconfirmed` — the network
never retries an ambiguous attempt, so the owner may never have seen the
answer; items name channel, routing label, timestamps and job citations
only — owner recipient ids and channel refs never leave the reader, and
request text is scrubbed like every other source; source state is the
read's own — `missing` a verified-absent store, `unavailable` any
refusal — never an empty backlog passed off as fact; deep links `phm
leader inbox` and `phm comms thread`) — and leader replies to Mason
still owed a proven iMessage delivery (the send ledger
`<imessageStateDir>/leader-sent.jsonl` `sendLeaderReplies` appends —
`{at, hash, status}` per attempted reply, the hash a content
fingerprint, never text — read through the same
last-status-per-hash fold `readClaimed` applies: a hash whose last row
is `failed` lists as warn `leader-reply-failed`, the send provably did
not land and the next live `phm imessage replies` pass retries it; a
hash whose last row is `pending` older than the one-hour in-flight
bound lists as warn `leader-reply-orphaned` — the process died between
claim and outcome, `readClaimed` counts it as sent forever, and no
pass ever retries it; fresh pending rows may be in flight and never
list, `sent`/`baseline` rows are resolved claims; each item resolves
its reply text through the same bounded `readOutboxEntries` read the
sender uses — the ledger claims by text hash, so identical texts share
one pending unit — showing a scrubbed snippet with its outbox stamp
when the read still holds it and saying "reply text not in the current
outbox read" when it does not, `since` the first recorded attempt and
`expiresAt` null; the same outbox read also enumerates the replies no
ledger row has ever claimed — the set the sender's `fresh` filter
would attempt on its next live pass — which list as info
`leader-reply-unclaimed` items carrying the newest posting's stamp,
since a reply recorded for Mason but not yet attempted leaves no trace
anywhere while dry-run and disabled passes write nothing; unclaimed
items list only under a complete ledger fold — a skipped or
truncated-away row could be the claim that resolves one — and never
under a missing ledger, where the first live pass baselines every
fresh reply, and a partial outbox read degrades the source leaving
`unclaimed` a proven floor; source state is the read's own — `missing`
a verified-absent ledger, `degraded` a tail-truncated read or one that
skipped damaged ledger rows (both leave pending a stated lower bound),
`unavailable` an unreadable store — never an empty backlog passed off
as fact; deep links `phm imessage replies`,
`phm leader replies` and `phm comms send-owner`) — and the advisory coordination
ledger's whole pending surface (the `fleet.coordination.v1` ledger at
`~/.ashlr/fleet/coordination.jsonl`, through `readFleetCoordinationPending`
— the same replay `readFleetBoard` runs, projected fleet-wide in one read
and never its reaping mutation path: live ledger messages — `post` events
addressed to one coordination label or `all`, live until their TTL — list
as info `coordination-message` items carrying the scrubbed body as title,
the routing labels as detail and the record's own `since`/`expiresAt`,
deep-linking the addressed agent's `inbox` (the board for `all`
broadcasts); live assignment proposals — `assign` events with
`executionAuthorized:false`, advisory offers that never spawn work — list
as info `coordination-assignment` items naming task, repo and assignee;
and durable RESULT intents whose receipt publish never landed — a claim
concluded `intended` whose `postFleetMessage` never ran, the
`released-unposted` class `returnFleetClaim` reports once — list as warn
`coordination-return-unposted` items naming claim id, returning agent and
the receipt's expiry, since the released claim leaves the intent
invisible to every board, claims and returns read until expiry deletes
it; the owner-held lease-verified `return` retry is the detail, and lease
material never leaves the store; `missing` is a verified-absent ledger,
`unknown` any refusal — never an empty backlog passed off as fact; deep
links `phm fleet coordination board` and `phm fleet coordination inbox
--agent`) — and the claim-store drift verdict's disagreeing rows (the
`fleet.claim-drift.v1` read `phm fleet claim-drift` serves — the same
comparison `agents bus status` reports as counts only: live bus work
claims against the live `queue:<id>` coordination leases they are
dual-written to, joined on the `<id>:<cursor>:<receivedAt>` coordinate —
a bus-only row the coordination overlap check cannot see, a
coordination-only row the bus claims journal never recorded, and an
owner-mismatch pair where the same lease shows two holders each list as
warn `claim-drift-bus`/`claim-drift-coordination`/`claim-drift-owner`
items naming envelope id, owner labels, cursor and lease deadline,
`since` the claim coordinate's receipt time and `expiresAt` the lease
expiry that ends the disagreement; `UNKNOWN` — a claim store that could
not be read — reports `unavailable` with a null pending, never an empty
verdict passed off as fact, and VERIFIED with both stores absent is
`missing`; deep links `phm fleet claim-drift --resolve` — the write path
that heals each reported row and re-reads the verdict — `phm agents bus
show`, `phm agents bus claim list --key`) — and the Slack claim-transition
notices the claim-notice pass still owes or can never deliver (the same
`readClaimNoticeView` projection `ashlr_comms_claim_notices`, `phm fleet
claim-notices`, the fleet-claim-notices API and the Verse
fleet-claim-notices route serve, so the surfaces can never disagree:
`runClaimNoticePass` diffs the live fleet board against its stored
snapshot and posts each ASSIGNED / RELEASED / BLOCKED / VERIFIED delta
into the Slack thread the claim is bound to, `planClaimThreadNotices`
drops a notice whose claim has no binding rather than guessing it into
a channel, and a planned notice stays pending until a pass ledgers it
sent; until now that pending/dropped state had no aggregate surface —
`phm fleet claim-notices` is a verb an agent had to already know and
the MCP/API reads answer the same view, but nothing listed it as
pending work, so a stuck pass or an unbound claim sat invisible in the
one view an agent checks; each live claim with no bound thread lists
once as warn `claim-unbound` — `since` the claim's `claimedAt`,
`expiresAt` null since the drop lasts as long as the claim stays live
and unbound, never a guessed deadline — and each notice the dry-run
plan still owes lists once as info `claim-notice-pending` naming the
transition state and bound thread with the generated (already scrubbed)
notice text as detail, `since`/`expiresAt` null since the plan exposes
no per-notice clock — the pass's own interval decides when it sends; a
verified-absent runs root is `missing`, an unreadable sent ledger
`unavailable`, a board or ledger/bindings/snapshot read that leaves
either section unproven `degraded` — the proven section's items still
list and the pending count is a stated floor — both sections unproven
`unavailable` — never an empty plan or unbound set passed off as fact —
and a full view window degrades the same way since the proven set may
continue past the page; deep links `phm fleet claim-notices`, `phm
fleet claim-bind`, `phm fleet coordination board`, `phm channels slack
status`) — and the outbound send gate's held
verdicts (the kill-switch sentinel and comms soft-pause flag
`localWriteGate`/`localBusHold` consult, read through the same
`readKillSwitch` and `probePauseState` inspections `agents bus status`'s
`sendGate` section serves, so the two surfaces can never disagree:
pending items kept listing while every write verb refused, and an agent
had to already know `agents bus status` to learn why nothing could
drain; an engaged kill switch lists as high `send-gate-kill`, a set
pause flag as high `send-gate-pause` — claims, sends and every local
bus write refuse until it clears — while an uninspectable or unsafe
gate file lists the same kind at warn, since the send path fails closed
and refuses as if engaged but the probe honestly reports unknown rather
than calling it a decision someone made; `since` is the pause flag's
recorded start — the sentinel keeps no provable time, so kill items and
unparseable flags stay null — `expiresAt` stays null since a gate waits
for its release, never a guessed deadline; both gates clear is a
verified-open source with a real zero, and either probe's own unknown
verdict degrades the source — unknown stays unknown, never an open gate
passed off as fact; deep links `phm agents bus status --json`, `phm
fleet status`, `phm fleet resume`) — and the Devin lane's
consumption-connection settlement marker (the same
`devinConsumptionConnectionUnconfirmed` inspection the consumption cache
and `launchDevinTask`'s refusal apply, so the inbox and the lane can
never disagree: every `devin connect`/`disconnect` transition writes
'pending' before touching the Keychain and 'settled' after, and a crash
between them leaves the durable marker pending — or unreadable or
unsafe — while the lane fails closed, refusing every new Devin session
and reporting organization consumption reads 'unavailable' until a
later connect re-settles it; until now that fence was invisible here —
Devin work kept listing while the lane refused every launch, and an
agent had to already know the Devin panel to learn why; an unconfirmed
marker lists once as high `devin-consumption-unconfirmed` — the lane is
provably down for launches, the same class `channel-blocked` ranks —
`since`/`expiresAt` stay null since the marker keeps no provable time
and the fence waits for its re-settlement, never a guessed deadline; a
confirmed or absent marker is a verified-open source with a real zero,
and a throwing seam reports `unavailable` with a null pending — unknown
stays unknown, never an open lane passed off as fact; deep links
`phm devin status --json`, `phm devin connect`) — and the Devin lane's
tracked tasks that want attention (the same `devinTaskAttentionItems`
fold the Verse needs-you drawer's `devinNeedsYouItems` renders, over
`readDevinTaskInventory`'s complete-or-unavailable observation of the
task store, so the inbox and the drawer can never disagree about which
tasks wait: until now a session waiting on a reply, a failed launch
inside its day-long window or a verified PR awaiting review listed only
in the drawer while `phm devin list` was the one place agents saw them;
a `pr-open` task with a verified PR lists once as info `owner-lane-pr`
review backlog, a `blocked` task with a session URL as warn
`devin-task-waiting` and a `failed` task inside the window as warn
`devin-task-failed` with `expiresAt` the window's own bound, chat-owned
waiting/failed states and in-flight or terminal tasks never list, the id
keeps the drawer's item id verbatim under the `devin-tasks:` namespace,
an unavailable or inconsistent store reports `unavailable` with a null
pending rather than a proven subset, and a verified-absent directory is
`missing` with a real zero; deep links `phm devin review <pr-url>`,
`phm devin message <task-id> "<reply>"`, `phm devin list`, `phm devin
status`) — and READY jobs in
the dispatch
router queue whose current wait no recorded launch proves started (the same
`readStuckQueue` read `phm queue stuck` and the desktop Queue view
serve, so the surfaces can never disagree: work sitting READY in
`queue/router-queue.md` while every bus, board, feed and coordination
read shows nothing was invisible to the one view an agent checks for
work; each unlaunched READY row lists as warn `router-queue-job`
naming the job id — the same label `phm queue` verbs take — `since`
the enqueue epoch or first dispatch-event time the wait is measured
from and `expiresAt` null, since a queued job waits for a lane, never
a guessed deadline; a missing `dispatch-events.log` degrades the
source — every READY row still lists but its launch state is
unproven, and the detail says so — an absent queue file is `missing`
(verified-empty: no READY rows can exist) and an unreadable one
`unavailable`, never an empty queue passed off as fact; deep links
`phm queue stuck`, `phm fleet unfed --json`, `phm queue`) — and running
jobs that are not really running (the same `readStuckJobs`/`jobs.stuck.v1`
read `phm jobs stuck` and the `--stuck` pass of `phm fleet stray-stop`
serve, over the dispatchd run markers — `queue/run/<job>.line` open,
`.fin` absent — so the surfaces can never disagree: until now a dead or
hung job held its lane's running count — every status, vitals and
capacity read inflated — while no pending surface named it, since the
bus, feed, board, queue and channel sources all look at work not yet
claimed or refused, never at markers that claim a run which is not
happening; a GHOST — the recorded pid is gone while the marker still
claims the lane's running slot — lists as warn `stuck-ghost` and STUCK —
started over 90 minutes ago with the log silent for 30 — as warn
`stuck-job`, each naming the job id `phm jobs stuck` prints, `since` the
recorded start reconstructed at the report's whole-minute precision
(null when the marker kept none — age unknown stays unknown) and
`expiresAt` null, since a lying marker waits for stray-stop or a finish,
never a guessed deadline; an unlistable marker directory is `unavailable`
— the stuck set is unknown, never an empty list passed off as fact —
unless `queue/run` is verified absent, which is `missing` (no job can
count as running, so nothing can be stuck); the read never writes —
closing a ghost marker or stopping a stuck job is `phm fleet stray-stop
--stuck --apply`'s job, which the self-tick also runs; deep links `phm
jobs stuck`, `phm fleet stray-stop --stuck --apply`) — and owner-channel
transport health (the slack and iMessage bridges through `readChannelHealth`
— the same projection `phm fleet channel-health` and `phm channels` serve —
plus the Telegram poller through `telegramEnabled` + `readTelegramHealth`,
the same read `phm comms health --json` and `phm fleet comms-health --json`
serve, so the surfaces can never
disagree: until now a dead bridge or a stale poller was invisible here —
`phm channels` could show a channel ready while its process was gone, and an
agent had to already know which diagnostic to run to learn owner traffic
was not flowing; a configured bridge that is BLOCKED lists as high
`channel-blocked`, DEGRADED as warn `channel-degraded` and UNKNOWN as warn
`channel-unknown` — evidence incomplete or a receipt overdue, never called
a decision — while a channel nobody configured (`BLOCKED` with
`configured:false`, the overview's `not-set-up` row) and a LIVE one never
list, since setup state is not pending work; the telegram leg lists only
when `telegramEnabled` — the same gate the comms cycle's poll applies — as
one `channel-degraded` item naming each failed check (a recorded poll
error, no poll inside the 7-minute liveness window, no successful poll
yet), and an unreadable main config or a throwing poll read lists
`channel-unknown` instead; `since`/`expiresAt` stay null throughout —
health keeps no condition-start time and a degraded channel waits for
repair, never a guessed deadline — and either leg's own failure degrades
the source, since a throwing read is itself the degraded/unknown evidence
and `unavailable`/`missing` never apply to a live probe that always
resolves; deep links `phm fleet channel-health`, `phm channels slack
status`, `phm imessage doctor`, `phm fleet comms-health --json`, `phm comms
cycle`, `phm channels`) — and the `phm channels` overview's own
failing/unknown verdicts the channel-health source does not already itemize
(the same `readChannelsOverview` projection `phm channels` and
`GET /api/channels` serve: a configured channel that cannot carry owner
traffic — a missing Telegram credential, an invalid or paused email-drop
config, a row whose health read failed — lists once as high `channel-blocked`
or warn `channel-unknown`; `connected` and `not-set-up` rows never list, a
channel channel-health already itemized never lists twice, and a throwing
overview read reports `unavailable`; deep links `phm channels status --json`,
`phm channels`) — and PARKED rows in the dispatch ready queue
(the same `readFleetQueue` `depDetail` projection `phm fleet
queue-parked`, `phm fleet parked` and the autopilot's `stale-parked-deps`
gap serve, over `<runsDir>/queue/ready.tsv` plus `metrics/jobs.jsonl`, so
the surfaces can never disagree: until now the parked dependency backlog
had no inbox surface — the router-queue source lists only READY rows in
`queue/router-queue.md`, so a job parked on `DEPENDENCY GATE` ids was
invisible to the one view an agent checks for work; each dependency-gated
row lists once under its own state — gates still lacking a MERGED outcome
list as info `parked-dep-waiting` naming the unmet gate ids, queued work
correctly waiting on named jobs, while a row whose gate ids ALL show
MERGED yet was never unparked lists as warn `parked-dep-stale`, since the
auto-unpark pass should have freed it already so it is stuck work, not a
wait — `jobIds` carries the parked job's own id plus the gate ids its
detail names, so `--job` finds the row under the parked job and under
every job it waits on; every OTHER parked reason — BYHAND, HOLD,
MERGERATE, QUOTA and the rest of the free-form `PARKED-<reason>`
vocabulary — had no inbox surface either, so each non-dependency
reason+lane group now lists once as info `parked-group`, the same
`parked REASON (lane): count [jobs]` rollup those reads print, carrying
the group's true count, its lane and the projection's own eight-job cap
named as a floor (`+N more` when larger) with `jobIds` the listed ids —
a non-dependency park is a hold, never a proven gate wait or stale park,
so it stays info rather than borrowing the dep kinds' verdicts;
`since`/`expiresAt` stay null throughout — ready.tsv rows keep no park
timestamp and a parked job waits for its gates, its reason's resolution
or an unpark pass, never a guessed deadline — and no item is
Mason-blocking; a missing `ready.tsv`
is `missing` (verified-empty: no parked rows can exist), an unreadable or
malformed one `degraded` — the listed rows are a floor, never a complete
set — and a throwing read `unavailable`, never an empty queue passed off
as fact; deep links `phm fleet queue-parked`, `phm fleet parked`, `phm
fleet autopilot --once`) — and ready.tsv rows dispatchd's own launch
gate provably rejects (the same dispatchd-faithful verdict
`readReadyDefects` ports from `contrib/mac/dispatchd.py`'s candidate
pass — the ok-check's five-field, job-id, tier, repo-checkout and
prompt-under-`queue/prompts` gates plus the
`work_market.requirements` verdict on the row's requirements cell, or
on the spec its `queue/router-queue.md` `(attrs)` envelope replaces it
with — so this source and the dispatcher's `invalid_queue_lines` tick
count can never disagree: until now a malformed or market-invalid ready
row was dead work the dispatcher re-counted every tick and never
launched, visible only as a metric and two fleet commands an agent had
to already know to run, since the queue-parked source owns PARKED rows,
the router-queue source lists only router-queue.md's READY rows, and
`readFleetQueue`'s `malformed` count has no filesystem verdict and a
different id/tier dialect; each rejected row lists once as warn
`queue-defect` naming the row's line number — the one stable identity
a malformed row has — its claimed job id when the first cell is a
dispatchd-valid non-status id, the repo and tier cells as written and
the first failing check in plain words; `jobIds` cites that id only
when provable, so `--job` finds the row under its own job and never
under a guessed one; `since`/`expiresAt` stay null — ready.tsv rows
keep no defect timestamp and dead work waits for a queue edit, never a
guessed deadline; parked rows are held work the queue-parked source
owns, never defects; a missing `ready.tsv` is `missing`
(verified-empty: no dead rows can exist), an over-bound or unreadable
one `degraded` — the listed rows are a floor, `total` staying null —
and a throwing read `unavailable`, never an empty queue passed off as
fact; no item is Mason-blocking; deep links `phm fleet ready-bad` and
`phm fleet queue-lint`) — and FIXUP-MAIN jobs whose published fix PRs
never reached a terminal outcome (the same `readStuckFixes` fold of
`<runsDir>/metrics/jobs.jsonl` `phm fleet stuck-fixes` and the needs-you
strip serve, so the surfaces can never disagree: until now a guardian
fix that published its PR and then went quiet had no item-level inbox
surface — the ledger already knew the job id, repo, PR url and publish
time, but only the fleet command, the runs-history route and the strip
could see it; each stuck fix lists once — `stuck-fix` at warn, escalated
to high at the one-hour mark the strip calls urgent — naming the repo,
the minutes the PR has been silent and deep-linking the PR url in the
detail, `since` the recorded publish time and `expiresAt` null, since a
fix PR waits on its merge outcome, never a guessed deadline; `jobIds`
carries the FIXUP-MAIN job's own id so `--job` finds it; a missing
`jobs.jsonl` is `missing` (verified-empty: no fix job can be on record),
an unreadable or ledger-unknown read `unavailable` — the stuck set is
unknown, never an empty list passed off as fact — and a torn ledger line
is skipped, never fatal; no item is Mason-blocking; deep links `phm
fleet stuck-fixes`, `phm fleet main-health`) — and finished work in
kept worktrees that never became a pull request (the same
`readStrandedWork`/`findStrandedWork` fold `phm fleet stranded` serves,
over `queue/status.json`'s kept list, the `metrics/jobs.jsonl` finish
events, each job's `.publish` sidecar and the queue run markers, so the
surfaces can never disagree: until now a job that finished with real
changes and then stopped short of a PR — a publish abort, a
safety-gate stop, an unexplained result — had no item-level inbox
surface: the jobs-stuck source reads open run markers, the queue
sources read ready/router rows, the stuck-fixes source reads published
fix PRs, and every bus/feed/board read looks at work not yet claimed,
while the finished diff sat invisible in a kept worktree at risk of
being reaped or forgotten; each unrecovered stranded row lists once as
warn `stranded-worktree` naming the job id, repo, lane, cause and diff
size with the projection's own next step in the detail — `since` the
recorded finish time (null when the ledger kept none — unknown stays
unknown) and `expiresAt` null, since stranded work waits for a
republish or re-run, never a guessed deadline; `jobIds` carries the
job's own id so `--job` finds it; rows a later job already recovered —
or a verify already proved on main — never list, their own next step
saying there is nothing to do; a verified-absent `queue/status.json` is
`missing` (no kept worktree can be listed, so no finished work can be
stranded), a kept list that exists but cannot be read or a throwing
read `unavailable` — the stranded set is unknown, never an empty list
passed off as fact — and a known read with gaps (an unreadable metrics
ledger leaves finish times and sizes unknown, so the listed rows are a
floor) `degraded`; no item is Mason-blocking; deep links `phm fleet
stranded`, `phm fleet republish` (the pushed-branch recovery
`abort after push` rows name), `phm fleet kept-worktrees`) — and
finished jobs whose publish pushed `codex-bridge/<job>` and then
aborted before a pull request opened, whether or not a kept worktree
still exists (the same `readStrandedBranches` fold `phm jobs stranded`
and the hourly digest's `strandedDigestLine` serve, over every
`<runsDir>/*.publish` log, so the surfaces can never disagree: the
stranded-work source only sees kept worktrees, so until now a job whose
worktree was reaped — or that never had one — had its pushed branch
stranded invisibly, PR-less on the fork with no item-level inbox
surface; each stranded row lists once as warn `stranded-branch` naming
the job id, repo, branch, abort reason, log age and changed-file count
— each `unknown` when the log kept none, never fabricated — with the
fold's own next step in the detail, `since` the publish log's recorded
age (null when unknown) and `expiresAt` null, since a stranded branch
waits for a recovery row or a manual PR, never a guessed deadline;
`jobIds` carries the job's own id so `--job` finds it; a job the
stranded-work source already accounts for — listed as
`stranded-worktree` or evaluated and suppressed as recovered or
already-on-main — never lists twice, the kept-worktree verdict always
winning, and the branch read keeps no window, matching `phm jobs
stranded`'s default, so a kept-worktree job stranded before that
source's days window still surfaces here; a runs dir that cannot be
listed is `missing` (verified-absent: no publish log can exist), any
other read failure `unavailable` — the stranded set is unknown, never
an empty list passed off as fact — and a report whose own status is
`unknown` (some publish log unreadable) `degraded` with `pending` the
listed rows as a floor; no item is Mason-blocking; deep links `phm jobs
stranded`, `phm jobs stranded --requeue --apply`) — and queued
jobs dispatch keeps refusing or failing (the same
`findStuckJobs`/`readDispatchStuckJobs` fold of the `dispatch-events.log`
tail and the ready list's lane attribution `phm fleet stuck` and the
`fleet.stuck.v1` row of `phm fleet vitals` serve, so the surfaces can
never disagree: until now a job the dispatcher could never place — a
lane refusing its size or repo every tick, a worktree cleanup that
keeps failing — had no item-level inbox surface, since the
router-queue source lists only READY rows in `queue/router-queue.md`,
the queue-parked source lists only PARKED rows, the jobs-stuck source
reads run markers for jobs already launched, and every bus/feed/board
read looks at work not yet claimed, while the refused job sat in the
queue generating refusal events an agent had to already know to look
for; each stuck row lists once as warn `dispatch-stuck` naming the job
id `phm fleet stuck` prints — `since` the first recorded refusal or
failure, the moment the stuck condition began, and `expiresAt` null,
since a refused job waits for a lane move or a queue edit, never a
guessed deadline; `jobIds` carries the job's own id so `--job` finds
it; lane-refusal causes deep-link `phm queue lane <id> <lane>` — the
steer that moves the row — a worktree cleanup failure deep-links `phm
fleet worktrees`, and an unrecognised cause deep-links `phm fleet
dispatch-events` to read the raw lines, every item leading with `phm
fleet stuck`; the event log is the only witness a job is being
refused, so `phm fleet stuck`'s own rule applies — a missing or
unreadable log leaves the stuck set unknown, `unavailable` (pending
null), never an empty list passed off as fact, while a degraded ready
read still lists every event-proven job but marks the source
`degraded` — lane attribution is a floor, never a complete set; no
item is Mason-blocking; deep links `phm fleet stuck`, `phm queue
lane`, `phm queue`, `phm fleet worktrees`, `phm fleet
dispatch-events`) — and apps-watch supervision runs whose retained
verdict is still an open incident (the same
`readAppsRecoveryInvocations`/`appsRecoveryVerdict` fold `phm fleet
apps-recovery-state`, `apps-recovery-check`, `apps-recovery-wait`,
`apps-recovery-batch` and `phm fleet glance` serve, over the runs
bus-inbox's retained `apps-watch.*` events, so the surfaces can never
disagree: until now a failing or silent supervision run had no
item-level inbox surface — the bus source lists only pending
envelopes, and the glance is a status line an agent had to already
know to run — while a watch cycling against dead apps or one that
stopped reporting sat invisible in the one view an agent checks for
work; a live invocation whose last observation failed lists as warn
`apps-recovery-retrying` naming the apps still down, a live one
silent past the 30-minute freshness bound as warn
`apps-recovery-silent`, and a terminal `failed` outcome inside the
same 24-hour window its bus announcement TTL carries as high
`apps-recovery-failed` — `since` the invocation's latest retained
event time and `expiresAt` null for live rows (an unhealthy or
silent run waits for repair, never a guessed deadline) or the
announcement window's end for a failed one; completed and cancelled
runs, healthy and unknown verdicts never list — a finished run is
history its summary already announced, and an unproven verdict is
unknown, never a fabricated incident; a history read that is not
`available` — an unreadable or invalid-cursor store — is
`unavailable` (pending null), a truncated scan or damaged retained
rows the tolerant read skipped `degraded` with the proven verdicts
still listed as a floor; no item names a job and
none is Mason-blocking; deep links `phm fleet
apps-recovery-check --invocation <id> --max-age-ms 1800000 --json`,
`phm fleet apps-recovery-state --json`) — and pending fleet-forum work
(the same `forum.json` store `phm forum read|commitments` and the forum
MCP tool serve, resolved through `forumRoot()` — `ASHLR_FORUM_ROOT` or
`<ASHLR_HOME>/forum` — and read through the store's own `readState`, so
the surfaces can never disagree: the forum keeps posts forever while a
`forum.mention` wake's TTL is minutes, so until now an open commitment,
undecided proposal, unanswered review-request or unanswered body
`@`-mention was invisible here once its wake lapsed and needed a forum
read this view cannot otherwise run;
`pendingForumPosts` keeps only posts whose payload still owes the board
an outcome — commitment `open` lists as info `forum-commitment` (a
committed obligation not yet due) and `overdue` as warn (work owed
now), proposal `open` as info `forum-proposal` — while
`done`/`reassigned` commitments and `accepted`/`declined` proposals
are settled rows that never list;
`unansweredReviewRequests` covers the kind no lifecycle field can
settle — a review-request naming its `reviewer` lists as warn
`forum-review-request` only while no later same-thread post authored
by that reviewer answers it (the same awaiting-your-reply rule
`agents bus work mine`'s forum section applies, fleet-wide), so an
answered request never lists and an unseen one stays until the
reviewer engages — and `unansweredForumMentions` covers the durable
ask every kind can carry in prose: a post of any kind whose body
`@`-mentions an agent lists as warn `forum-mention` while at least
one mentioned agent has not posted in the thread since (targets
re-derived through `parseMentions`, never the stored `mentions`
field; each agent settles only through its own later post, a
self-mention never lists, and an agent another emitted forum item
already names for the post — a commitment's owner or a
review-request's reviewer — drops out so one ask never lists twice,
as does an agent whose `forum.mention` bus wake is still live: the
bus source's own `forum-mention` item carries it until the wake TTL
lapses, then this durable item takes over) — and the remaining kinds
with no lifecycle field and no live mention (notes, blockers, retros)
are board content, not pending work; each
item titles from the scrubbed commitment summary, proposal title,
review-request subject or mention body excerpt and details the owner,
reviewer or awaited agents, deadline, status and board channel —
never more of the post body than the excerpt — `since` the post's recorded
`createdAt` (null when unparseable — unknown stays unknown) and
`expiresAt` null, since an open commitment's deadline passing changes
its sweep status, it never stops being actionable, and a proposal,
review-request or mention carries no deadline; a well-formed post id and
agent-id owner also carry the `phm forum commitments --done --id <id>
--author <agent>` act, which the service authorizes to the post author,
payload owner or forum owner — every other reader gets the read links
only — deep-linking `phm forum read --thread <id>` plus `phm forum
commitments` (or `phm forum read --kind proposal`/`--kind
review-request` for those kinds), a well-formed review-request
also carries `phm forum reply --author <reviewer> --channel <channel>
--kind note --body "<review>" --thread <id>`, the reviewer-authored
post that settles it, and a mention item carries one `phm forum reply
--author <agent>` act per still-awaited agent (or that agent's
`phm agents bus work mine <agent>` digest when no thread act can
form); commitment `jobId`/`reassignedJobId` are real
job citations for `--job` (review-requests and mentions carry none and never
match), while forum channel ids are board sections, not bus channels,
so `channels` stays unset and `--channel` never matches; a stored
post whose lifecycle field cannot be classified — or a
review-request or mention row whose thread, channel, timestamp or
addressed agent cannot
be read — is counted skipped, so partial coverage reports `degraded`
with the proven items as a floor — never a complete count passed off
as fact —
a verified-absent `forum.json` is `missing` (a real zero: the board
was never written) and an unreadable store or unresolvable root
`unavailable`, never an empty board passed off as fact; no item is
Mason-blocking) — and expired stigmergy trail markers (the same
`<ASHLR_HOME>/stigmergy` claims store `phm trail list|show|resume|
claim|sweep` serves, read through `readTrailClaims` — the
state-classified marker scan the trail verbs share — so the surfaces
can never disagree: an agent that claimed a repo, path, queue or PR
key and stalled left a marker — and possibly a saved resumable
checkpoint — that no bus, board, feed, coordination or forum read
could see, so the pickup `phm trail resume` exists for stayed
invisible until now; the claims dir is probed before a marker is
trusted — a verified-absent dir is `missing` (no marker can exist
without it), a dir failing the private-storage gate or one that
cannot be listed is `unavailable` — and only `expired` markers list
as info `trail-claim`, a live claim being held work, never pending;
`since` is the marker's `leaseUntil` — the instant the claim stopped
being held and became pickup-able, never `createdAt` held time —
`expiresAt` stays null since an expired marker waits for a claimant
or `phm trail sweep`, never a guessed deadline, and the marker's own
`jobId` is the item's `--job` citation; damaged markers (`unreadable`)
or a scan capped at the marker bound (`truncated`) degrade the source
with pending a stated floor, never a complete count; info,
non-blocking — markers coordinate the machine's environment and
grant no execution authority, so nothing here is Mason-blocking —
each item deep-linking `phm trail resume <key>` (the marker plus its
saved checkpoint), `phm trail claim <key> --owner <agent>` (the
takeover once the stale marker is confirmed) and `phm trail list
--json`) — and steering requests the dispatcher never acknowledged
(the same `<runsDir>/queue/job-control.jsonl` fold `phm sessions
thread` renders, read through `readJobControlLedger` — the
`fleet.job.control.v1` ledger `requestJobControl` writes for `phm job
pause|resume|stop|move`, the verse fleet control route and the desktop
job detail, so the surfaces can never disagree: a request the
synchronous paths cannot apply records `requested` and waits for the
dispatcher to append its `applied`/`refused` acknowledgement, and until
now a standing `requested` row had no aggregate surface — the session
thread shows it per job, the self-improvement backlog only counts it
once it recurs across jobs and days, and no pending-work read listed
it, so an operator's pause, resume, move or queued stop that nothing
ever applied sat invisible; the ledger file is probed before the fold
is trusted — a verified-absent `job-control.jsonl` is `missing` (no
steering request was ever recorded), a file that exists but cannot be
read or a throwing fold `unavailable` — the standing-request set
unknown, never an empty list passed off as fact — and the fold itself
skips malformed lines by contract, so each folded row still standing
at `requested` lists once as warn `job-control-request`, never
Mason-blocking, `since` the request row's `at` (null when it does not
parse — unknown stays unknown), `expiresAt` null since an
unacknowledged request waits for the dispatcher contract or an
operator re-steer, never a guessed deadline, and the request's own job
id the item's `--job` citation; each item deep-linking `phm sessions
thread <job>` (the job's full control ledger) and `phm job show <job>`
— inspect only, since re-requesting returns the standing row
unchanged, so nothing here mutates) — and Mason's timestamped inbox orders no job serves (the same `readOrderTrace` fold `phm fleet orders [--uncovered]` and `phm fleet order-state` share, so the surfaces can never disagree: every MASON-INBOX entry `orderKey` can timestamp becomes an order, and a prompt file whose body cites the order's `MM-DD HH:MM` key — channel-compatible when it names one — is the only coverage the trace knows, so an order whose `jobs` array is empty is work the owner asked for that nothing picked up; until now it listed only under `phm fleet orders --uncovered`, a verb an agent had to already know to run; the trace never carries order text bodies, so items name only the timestamp and channel; only the inbox and prompt legs decide coverage — a tail-truncated or failed inbox read or an unfinished prompt scan degrades the source with pending a stated floor, never a complete count — a verified-absent MASON-INBOX is `missing` (no order was ever recorded), a throwing trace read `unavailable` — the uncovered set unknown, never an empty list passed off as fact — and the `publishes`/`queue` legs classify covered orders' jobs and can never change the uncovered verdict; the fleet decisions only
unchanged, so nothing here mutates) — and the fleet decisions only
Mason can clear (the same `needsYouFrom` fold the Verse fleet-live
strip's Needs-you drawer serves —
[`fleet-needs-you.ts`](../src/core/fleet/fleet-needs-you.ts) — over
`listRepoHolds` and `readLedger`'s needs-you kinds
(`FLEET_NEEDS_YOU_LEDGER_KINDS`) over the same 30-day window the
snapshot reads, so this source and that strip can never disagree:
an owner-hold only Mason's resume clears with the repo frozen
meanwhile — high, blocking — a repo quarantined after a red
post-merge check — warn, self-expiring at the hold's `until` — a
fleet merge reverted in the last 24 h — warn, `expiresAt` the fold's
bound — and an open owner-lane PR the fleet will never merge — info
review backlog, `expiresAt` null; until now the fold's items had no
pending-work surface outside the Verse drawer, so `phm comms inbox`,
the MCP read and every agent checking what needs attention saw none
of them; each item's stable `<source>:<kind>:<ref>` id kept verbatim
under the `fleet-live:` namespace so an agent can correlate the inbox
row with the drawer's item; resume is a Verse-route action
(`POST /api/verse/fleet/live` `resume-repo`) no CLI verb wraps, so
the read never writes and each item deep-links this source's own
filtered read; either store unreadable or a broken ledger chain is
`unavailable` with pending null — the same all-or-nothing verdict the
strip's `needsYouProblem` applies, the complete pending set unknown
rather than a proven subset passed off as the whole — and a clean
read of verified-empty stores is `healthy` with a real 0) — and jobs and
lanes the fleet counts as launched or staffed but that are not actually
running (the same `fleetNotRunning` fold `readFleetRunsDirState` carries
as `notRunning` — the read `phm fleet held`, the fleet API's runs view and
the desktop share, so this source and those surfaces can never disagree;
until now the fold's rows had no item-level surface here: the jobs-stuck
source reads run markers for jobs still claiming a lane slot, the
stranded sources need a kept worktree or a pushed branch, and every
bus/feed/board read looks at work not yet claimed — while a launch the
launcher HELD/PAUSED/REFUSED/SKIPPED, a launch that went quiet past the
60-minute finish bound, a finish that never produced a publish record, or
a lane sitting at target with nothing running and nothing queued waited
on a `phm fleet held` run an agent had to already know to make. Each row
lists once under its own kind — warn `held-launch`, warn
`launched-no-finish`, warn `finished-no-publish`, info `idle-lane` —
naming the job id or lane, the fold's own reason and its one unblock
step in the detail, `since` the row's recorded start (null when unknown —
never a guessed clock) and `expiresAt` null: each waits for its unblock
step or a queue edit, never a guessed deadline; the three job kinds carry
the job id as the item's own `--job` citation while an idle lane names a
lane, never a job, and cites none; item ids keep the fold's kind in the
ref (`fleet-held:<kind>:<job-or-lane>`) because one job can hold rows of
two kinds at once. `phm fleet held`'s own verdicts apply through the
state read: a runs dir that cannot be listed is `missing`
(verified-absent: no launch record can exist), a throwing read
`unavailable` — the not-running set unknown, never an empty list passed
off as fact — and a read whose status or metrics source is not `healthy`
`degraded` with `pending` the listed rows as a floor, since the lane
roster and the finish/publish evidence feed only part of the fold
(launch records are always scanned, and a degraded
claimed/events/drop/switches/claudeLane source changes no row, only
detail text); no item is Mason-blocking) — and the main-guardian's
pending verdicts (the same `readFleetMainHealth` projection `phm fleet
main-health`, the runs-history route and the Verse needs-you drawer
share — [`main-health.ts`](../src/core/fleet/main-health.ts) — so this
source and those surfaces can never disagree: until now a default
branch the guardian found red with no live fix job — never tried, or
retries exhausted into `retryHold` — a `MAIN_GUARDIAN_OFF` switch left
on and a status table gone stale waited on a `phm fleet main-health`
run an agent had to already know to make, the drawer being a web
surface invisible to `phm comms inbox`, the MCP read and every CLI
pending-work check; each verdict lists once under its own kind — high
`main-red` per red repo whose `fixJobs` the read proves empty (the
read already retires empty-finished attempts, so a listed row is a
failure no live job is repairing; a red repo whose fix job is still
open stays out — that job's own surfaces carry it), warn
`main-guardian-off` for the switch file and warn `main-guardian-stale`
for a status table past the 30-minute bound or with no parseable stamp,
emitted only when the guardian is not off — the switch explains the
silence; `since` is the repo's `checkedAt` or the table's `statusAt`,
the read's own recorded times, null when unparseable — never a guessed
clock — and `expiresAt` null: chief-of-staff intake jobs still owed a worker pass, a finish or a replay (the unsettled `cos-*` rows of the shared job queue `<runsDir>/queue/queue.v1.json`, the store `phm queue` reads; cos membership is proven as `pickCosJob` proves it - a `cos-intake` route in `acceptance` plus a `cos-<32 hex>` root through `replayOf`. Each job lists once under its own kind - warn `cos-intake-waiting` (READY and other unsettled non-claimed statuses), info `cos-intake-held` (HOLD), warn `cos-intake-claimed` (a claim with no recorded finish; a pass may be in flight or may have died - never guessed), warn `cos-intake-blocked` (a failed attempt no covering replay descendant carries) - `since` the store's own recorded clock, null where it keeps none, `expiresAt` null, no item Mason-blocking, the `--job` citation the root id. A verified-absent queue document is `missing`; an unsafe, unreadable, oversized or non-`queue.v1` one `unavailable`; a malformed row or unresolvable replay chain `degraded` with the proven jobs as a floor. Act: `phm fleet cos status <id> --json`, `phm fleet cos-work`, `phm queue replay --failed`, `phm comms inbox --source cos-intake`) - and chief-of-staff reply deliveries still owed a reconcile verdict (the `<runsDir>/cos/<id>.delivery.json` claims `deliverCosResult` writes on approval and `reconcileCosDelivery` settles by hand — until now the only readers were `phm fleet cos status <id>`'s point-in-time lookup, which needed the id already, and the desktop's capped newest-50 task list, while `reconcile.jsonl`'s backlog fold sees only past reconciles: a reply whose send ended 'uncertain' — the transport threw, so the reply may or may not have reached its channel — or whose 'sending' claim went stale past the ten-minute window — a crash mid-send — waited on a `phm fleet cos-reconcile` run nothing listed, and the still-open NEEDS-MASON approval line pointed at a re-approval the exclusive claim refuses. Each claim lists once under its own kind — warn `cos-delivery-uncertain` for the unproven outcome, warn `cos-delivery-orphaned` for the stale claim — `since` the delivery file's mtime, the read's own recorded time, `expiresAt` null: each waits for a reconcile verdict, never a guessed deadline; a 'sending' claim inside the window may still be in flight and never lists, 'sent' and 'declined' are settled and never list, the job id is the item's own `--job` citation, and no item is Mason-blocking — the reconcile verdict is operator bookkeeping that sends nothing. The scan applies the private-store gate every bounded record read shares: a verified-absent `cos/` dir is `missing`, an unsafe or unlistable one `unavailable` — the pending set unknown, never an empty list passed off as fact — and a delivery file that cannot be read or prove the writer's `{state}` contract, or a scan that hits its file or byte bound, reports `degraded` with the proven claims as a floor) — and each waits for a fix, a switch flip or a
guardian write, never a guessed deadline; no item is Mason-blocking and
none cites a job — a listed red row has no live fix job by construction;
item ids keep the verdict in the ref (`main-health:red:<repo>`,
`main-health:guardian-off`, `main-health:guardian-stale`); the read's
verdicts apply through the state — an unreadable status table with the
off switch proven set `degraded` listing just the off item as a floor
while the red set stays unknown, an unreadable table alone
`unavailable` with pending null — unknown stays unknown, never an empty
list passed off as fact — and a clean read `healthy` with the real
count) — and the Eng Ops incident files the autofix pass still owes an outcome on (the same `bus/core/INCIDENT-<key>.md` names `self_aware.py` files and `phm autofix` works drive.nodes jobs the router cannot place (the same
`planRoutes` verdict `phm node plan`, `phm node status` and `phm node
pull` share over the node registry `readNodesRegistry` serves —
`nodes/nodes.json` standalone, `node-pool/nodes.json` on a pool witness,
`node-pool/primary-mirror.json` on a pool primary — so this source and
those surfaces can never disagree: until now a pending job no live node
in its owner scope could take — no node in scope at all, every
in-scope node carrying a cap, auth or decline fence, or only capacity
left — and a routable job with no owner scope, which the router never
assigns and no node can pull, waited on a `phm node plan` run an agent
had to already know to make, the queue sources reading the dispatchd
ready queue and parked rows and the fleet-held fold reading runs-dir
launch records while the stranded node job sat invisible; each unrouted
assignment lists once under its own kind — warn `node-pool-blocked`
when no live in-scope node is fence-clean (none in scope, or every one
fenced), info `node-pool-waiting` when at least one in-scope node is
fence-clean and only capacity blocks the job, warn `node-pool-unscoped`
for a routable job carrying no owner scope — with the router's own
`fix` sentence as the detail (the unscoped explanation on unscoped
rows), `since` the record's `enqueuedAt` (null when the job predates
the field — unknown stays unknown) and `expiresAt` null: a stranded
job waits for a node, a rejoin or a re-enqueue, never a guessed
deadline; the job id is the item's own `--job` citation and item ids
keep the class in the ref (`node-pool:blocked:<job>`,
`node-pool:waiting:<job>`, `node-pool:unscoped:<job>`); the registry's
own states apply — a verified-absent standalone store `missing`, a
worker role, a corrupt or unreadable store and a pool mirror older
than the view's freshness bound `unavailable` (the pending set
unknown, never an empty list passed off as fact), a clean read
`healthy` with the real count; no item is Mason-blocking) — and
packages staged under `~/.ashlr-runs/staged` awaiting Security pin
review (the same `readStagedPins` section `phm approvals` and the
desktop Approvals panel project: until now a staged package — `phm
caps generate --pin-stage` output the pin-stage tool has not pinned —
waited at the Security gate with no inbox surface, the approvals
sections listing team approvals, proposals and drafts but never the
pin queue; each staged entry lists once as a blocking warn
`staged-pin` naming the directory and its file count — a floor when
the projection's bounded walk truncated, said so in the detail —
`since` the entry's staged time, `expiresAt` null since the package
is held until Security pins it, a missing staged root an honest empty
list and an unreadable one `unavailable`; the pin itself stays
Security's) — and Mason's explicit holds from
`$ASHLR_HOME/holds.json` (the same `readHolds` section `phm approvals`
projects: `{"holds":[{"id","title","detail?","since?","resolvedAt?"}]}`,
each listed until it carries `resolvedAt` or is removed — the owner's
own hand-maintained hold list, advisory rather than the mechanically
enforced repo-hold store the fleet-held source reads
(`~/.ashlr/authority/holds.json`), so an agent that never opens `phm
approvals` would work blind to what the owner said not to touch; each
open hold lists once as a warn `explicit-hold` naming its title,
`since` the hold's own stamp when it parses as a time — unknown stays
null — `expiresAt` null since a hold stands until resolved, a missing
file an honest empty list and an unreadable or malformed one
`unavailable`) — and receipts in the leader orchestration journal that
can never resolve (the same `queue/specialists/orchestration.json`
assignment journal `orchestrateFleet` appends on every `phm fleet
orchestrate --apply` and the chief-of-staff peer-plan apply path —
[`orchestration-journal.ts`](../src/core/fleet/orchestration-journal.ts)
— read through the same bounded, symlink-refusing `readLedgerFile` the
improve lane's orchestration backlog applies, at the writer's own 1 MiB
`readSpecialistFile` bound and under the writer's own `journalSchema`,
so a file this source calls unreadable is exactly the file that makes
every apply run throw before planning: the apply loop persists a
`reserved` receipt BEFORE `sendPeerMessage` so a crash cannot duplicate
a send, but no code path ever transitions `reserved` out and the
(job, lane, queuedAt) key dedup never retries the assignment — every
reserved receipt older than the one-hour send grace is a send that died
mid-flight, permanently pinning its specialist in the non-complete busy
set and roster `currentJob` while every later apply run lists it under
`unresolved`; an `admitted` receipt completes only when a later apply
run sees a matching finish outcome inside the snapshot's bounded
outcomes window, so one older than the module's own 168-hour window is
stale beyond any legitimate job lifetime — the same permanent busy
pin; a journal at 80% of the schema's 2000-receipt cap is days from the
apply loop's `Orchestration receipt capacity reached` throw; and a
candidate file that fails the read or schema stops the whole
coordination cycle — until now the only readers were the
fleet-orchestration-read MCP tool and the backlog's recurring-work
cells, so the stuck receipts had no pending-work surface; each stuck
receipt lists once as a warn `orchestration-reserved` or
`orchestration-stale` naming specialist, job and lane, `since` the
recorded `assignedAt` (null when unparseable) and `expiresAt` null —
the receipt waits for journal repair or a finish observation, never a
guessed deadline — and the receipt's own job id the item's `--job`
citation; each near-cap journal lists once as warn
`orchestration-capacity` and each unreadable one as warn
`orchestration-invalid`, both `since`/`expiresAt` null; a `reserved`
receipt inside the send grace is not yet provably stuck — a live apply
may still hold it — so it stays unlisted; both writer locations are
read (the runs-dir specialists directory and the `~/.ashlr-runs`
default), deduped by directory, receipts merged by their sha256 key;
every candidate verified-absent is `missing`, any unreadable file
`degraded` with the proven items as a floor — the receipt sets inside
failed files stay unknown, never an empty list passed off as fact —
and no item is Mason-blocking) — and Mason's timestamped inbox orders no job serves (the same `readOrderTrace` fold `phm fleet orders [--uncovered]` and `phm fleet order-state` share, so the surfaces can never disagree: every MASON-INBOX entry `orderKey` can timestamp becomes an order, and a prompt file whose body cites the order's `MM-DD HH:MM` key — channel-compatible when it names one — is the only coverage the trace knows, so an order whose `jobs` array is empty is work the owner asked for that nothing picked up; until now it listed only under `phm fleet orders --uncovered`, a verb an agent had to already know to run; the trace never carries order text bodies, so items name only the timestamp and channel; only the inbox and prompt legs decide coverage — a tail-truncated or failed inbox read or an unfinished prompt scan degrades the source with pending a stated floor, never a complete count — a verified-absent MASON-INBOX is `missing` (no order was ever recorded), a throwing trace read `unavailable` — the uncovered set unknown, never an empty list passed off as fact — and the `publishes`/`queue` legs classify covered orders' jobs and can never change the uncovered verdict; each lists once as warn `order-uncovered`, non-blocking — an unserved order is fleet work, never Mason-blocking — `since` the order's own `at` parsed as America/New_York wall time (null when it does not parse — unknown stays unknown), `expiresAt` null since an unserved order waits for a planner or an operator, never a guessed deadline; each item deep-linking `phm fleet orders --uncovered` and `phm fleet order-state`) — and the Eng Ops incident files the autofix pass still owes an outcome on (the same `bus/core/INCIDENT-<key>.md` names `self_aware.py` files and `phm autofix` works each tick through its prefix fixer table, folded against the whole `ledger/incidents.jsonl` outcome history — [`incidents.ts`](../src/core/autofix/incidents.ts) — through the same `incidentOutcomeClosed` predicate the pass's skip check applies, so this source and the tick can never disagree on which incidents are open; until now an incident whose fixer kept failing, or whose refusal never reached a closing reason, retried silently every tick — the pass prints only its current-run lines and `phm improve discover` needs repeated adverse evidence before it mints work, so the stuck set had no item-level surface. Each open incident lists once under its own kind — warn `autofix-incident-failed` when the latest recorded outcome is 'failed', warn `autofix-incident-open` when it is a retryable 'refused' the pass declines every tick, info `autofix-incident-open` when no outcome is recorded or a release-stuck-draft 'fixed' has aged past its re-nudge window; `since` is the incident file's mtime, `expiresAt` null — each waits for a fixer outcome or an Eng Ops withdrawal, never a guessed deadline; incidents whose prefix owns no fixer never list — autofix's 'refused'/'unknown-prefix' verdict is final by contract and the incident lane owns them; the scan stats names only — the incident markdown body is never opened, the writer's own invariant — and reads the ledger whole so a persistently failing incident's old closing line cannot be lost to a bounded tail; a verified-absent `bus/core` dir is `missing`, an unsafe or unlistable one or an unreadable/oversized ledger `unavailable` with pending null, a missing ledger a verified-empty outcome history — every incident then lists as never attempted — and off-contract filenames or damaged ledger rows `degraded` with the proven incidents as a floor; no item names a job and none is Mason-blocking) — and the durable per-envelope work-claim journal's expired-unsettled rows (the same `inspectBusWorkClaims` read `agents bus work claims` and `ashlr_agent_bus_work_claims` serve: a claim acquired on a live bus envelope whose lease lapsed without `complete` or `release` — the managed run path settling every outcome itself, so the row is a claim that died mid-flight while the envelope may still be live and re-claimable; the claim-drift source compares only live journal rows and the bus source lists the envelope as claimable work, so neither answered "which claims expired without settling"; each expired-unsettled row lists once as a warn `work-claim-expired` naming envelope id, owner, cursor and stamps, `since` the lease deadline that lapsed, `expiresAt` null since the journal retains the row until the envelope's own TTL sweeps it — a bound the public view does not carry, so no guessed deadline; `missing` a verified-absent journal, `unavailable` an unreadable or invalid one — never an empty list passed off as fact; deep links `phm agents bus work claims --state expired`, `phm agents bus show`) — and the dispatch→bus mirror's durable lag (the same `readBusMirrorLag` join of `<runsDir>/dispatch-events.log`'s newest events against `<runsDir>/queue/bus-mirror.cursor` the `mirrorDispatchToBus` pass itself applies, so this source and a live pass can never disagree about which events are uncovered: the mirror only runs inside the verse server's bus API and its run state is in-process, so a stopped server, a crashed loop or a host that never armed it left launches, publishes, lane holds, incidents and inbox arrivals silently absent from the bus with no surface saying so; only stale pending events list, because the pass ticks every 30 s and a fresh uncovered tail is a pass mid-flight, not pending work; once the oldest uncovered event proves older than the read's stale bound, one warn `bus-mirror-lag` item names the stale count, the pending mirror work, the cursor's state, when the debt began (`since` the oldest pending event's proven instant) and the newest pending event, the pending events' `RQ-PHX-*` tokens its `--job` citations, `expiresAt` null since the debt stands until a pass clears it; an unreadable cursor degrades the source outright and partial feed coverage degrades it alongside a listed item, a throwing or unobserved feed read is `unavailable` and a feed with no complete events `missing`) — and each
and no item is Mason-blocking) — and each
unchanged, so nothing here mutates) — and Mason's timestamped inbox
orders no job serves (the same `readOrderTrace` fold `phm fleet
orders [--uncovered]` and `phm fleet order-state` share, so the
surfaces can never disagree: every MASON-INBOX entry `orderKey` can
timestamp becomes an order, and a prompt file whose body cites the
order's `MM-DD HH:MM` key — channel-compatible when it names one — is
the only coverage the trace knows, so an order whose `jobs` array is
empty is work the owner asked for that nothing picked up; until now it
listed only under `phm fleet orders --uncovered`, a verb an agent had
to already know to run; the trace never carries order text bodies, so
items name only the timestamp and channel; only the inbox and prompt
legs decide coverage — a tail-truncated or failed inbox read or an
unfinished prompt scan degrades the source with pending a stated
floor, never a complete count — a verified-absent MASON-INBOX is
`missing` (no order was ever recorded), a throwing trace read
`unavailable` — the uncovered set unknown, never an empty list passed
off as fact — and the `publishes`/`queue` legs classify covered
orders' jobs and can never change the uncovered verdict; each lists
once as warn `order-uncovered`, non-blocking — an unserved order is
fleet work, never Mason-blocking — `since` the order's own `at` parsed
as America/New_York wall time (null when it does not parse — unknown
stays unknown), `expiresAt` null since an unserved order waits for a
planner or an operator, never a guessed deadline; each item
deep-linking `phm fleet orders --uncovered` and `phm fleet
order-state`; the same trace read also emits each order merge
notice the `queue/order-notices.jsonl` ledger has not terminally
recorded once as warn `order-notice-pending`, non-blocking — the
same `planOrderMergeNotices`/`readOrderNoticeLedger` fold `phm
fleet order-notices` runs, so a merged order whose completion
notice never reached its channel is pending work rather than
invisible until the next self-tick retry — `since` null since the
ledger keeps only terminal outcomes, the notice's job id its
`--job` citation, deep-linking `phm fleet order-notices --json`,
an unreadable ledger degrading the source to a stated floor)
— and open Leader-office assignments (the RQ work
`phm leader ask|assign` recorded in `~/.ashlr/vision/leader/office.json`,
read through `readLeaderOfficePending` — the same `openAssignments` filter
`phm leader status` applies to its `priorities`, every status but `done`,
so the surfaces can never disagree about what is still open: until now an
agent checking the one pending view could not see work the office had
assigned, proposed, blocked on a claim conflict or escalated to the owner —
only `phm leader status`, the Leader pane and `phm leader org` showed it;
an `escalated` row is the office's hard-limit verdict — secrets, money, an
outside send, owner-data destruction or wording it could not clear — so it
lists as warn `leader-office-escalated` blocking on the owner, the same
class the needs-you hard-limit items carry, while `blocked` and `proposed`
list as warn `leader-office-open` and `assigned`/`in_progress` as info —
tracked work the router already admitted; `since` is the assignment's
recorded `updatedAt` — null when it does not parse, never invented —
`expiresAt` stays null since an assignment carries a `due` target date,
not a deadline it expires on, and `jobIds` cites the row's own `rq`, the
work item id `--job` already matches; a verified-absent office file is
`missing` (no assignment can exist) and an unreadable or invalid one
`unavailable` — an open assignment it may hide stays unknown, never an
empty office passed off as fact; deep links `phm leader status`, `phm
leader assign`) — and the bounded comms stores' capacity walls (sixteen
durable stores refuse, throw or evict once they fill, and until now an
agent polling this inbox saw a healthy feed right up until `agents bus
send`/`post` answered 'full', every claim acquire failed, channel
receives could not commit a dedupe receipt, peer sends refused
'peer-store-full', peer work conversions refused 'dispatch-full',
context replies had nowhere to spool, the forum
stopped accepting posts, the hop audit stopped recording, the
statuses registry began evicting the oldest job statuses, the
shared task board refused every write, PLAN-LOG reply sends
answered 'Reply state is full', identity or channel registration
answered 'full', leader replies to Mason stopped sending
outright, teammate work requests threw 'Teammate work receipts
full', new teammate texts starved silently behind a saturated
reply ledger and the teammate task ledger stopped accepting
tasks, and a bot-seat file past its bound made every seat
operation throw 'Unsafe seat file.'; each leg
reads through the same seam its
sibling source uses — the bus inbox snapshot's post-prune live set
reconstructs the next append's serialized size byte-exactly (expired
rows are excluded, never counted as free space, and a skipped row
means the strict writer fails 'unavailable' before capacity, so the
'full' bound only proves on a clean store), the coordination claims
table's live count is the exact row count `persist` writes since dead
claims drop first — and the same file's statuses registry reports its
own `COORDINATION_STATUS_MAX_ROWS` count, where `boundStatuses` keeps
the newest `updatedAt` rows and silently evicts the oldest once a
`work.status` post naming a new jobId crosses the bound, so `agents
bus work statuses` narrows to a newest-first floor while `work feed`
still derives each job's status from retained receipts (eviction,
never a refusal — the read surface degrades), the bus work-claim
journal's retained rows join
each claim to its still-live inbox receipt — the claim's stored ttl
equals the envelope's, so the mutation sweep lands on the same scan —
and an unreadable scan leaves only the stored count, which warns
without proving; the context-reply spool's record files, the peer
admission ledger's `liveRows` against its own capacity, the peer
work-dispatch journal's never-pruned receipts — `consumePeerWork`
throws 'dispatch-full' once they reach the 512 bound the journal
schema also enforces, so the first `work.post` proposal mapping to
a new queueId aborts the whole apply pass while publishes of
already-journaled receipts still run, and the same file must fit
`readPeerJson`'s 512 KiB bound, past which every dispatch call —
dry run included — answers 'dispatch-unavailable-or-gated' (the leg
measures the same on-disk `stat.size` and parsed receipt count the
writer's checks read, kept even past the byte bound so the wall is
proven rather than only tripped) — the channel
dedupe receipts that never prune, the forum's never-pruned posts
and threads and the bus hop log's `BUS_HOPLOG_MAX_BYTES` bound —
`appendBusHop` answers false past it while `hops.jsonl` never prunes,
so sends keep landing but record `hoplog: 'failed'` and the audit
tail `agents bus hops`, `fleet bus-hops` and the status hoplog probe
read goes permanently blind — and the shared task board's
`state.json` (`BUS_BOARD_MAX_BYTES` serialized and
`BUS_BOARD_MAX_RECORDS` per collection across threads, tasks,
deliveries and receipts) — `transaction` throws 'Bus storage is
full' past either bound while reads keep serving, so every `phm bus
board`/`bus thread`/`bus task` write and fleet claim answers full
until the board drains, and the PLAN-LOG reply ledger's
`owner-reply.json` — `sendOwnerPlanReply` answers 'Reply state is
full' once the ledger holds `OWNER_REPLY_LEDGER_MAX_KEYS` (10,000)
reply-id keys and the file never prunes, so 'sent' dedupe keys fill
it permanently and every new plan- reply id stays blocked until the
file is cleaned up by hand (an already-'sent' id still answers
'duplicate' and a 'pending' id still blocks its resend), and the
agent identity registry's `agent-identities/registry.json` —
`registerAgentIdentity` answers 'full' "Identity limit reached." for
a new handle once the registry holds `AGENT_REGISTRY_MAX_IDENTITIES`
(256) identities while updates to registered identities still land,
`createAgentChannel` answers 'full' "Channel limit reached." past
`AGENT_REGISTRY_MAX_CHANNELS` (64) channels while joins and leaves on
existing channels still land, and every mutation whose result
serializes past `AGENT_REGISTRY_MAX_BYTES` (256 KiB) answers 'full'
"Agent identity registry is full." — the registry never prunes, so
identities, channels, aliases and runtimes only accumulate (the
per-record caps — `CHANNEL_MAX_MEMBERS` members per channel,
`AGENT_MAX_ALIASES` aliases per identity — refuse joins and new
aliases on those records alone), and the leader-reply send ledger's
`<imessageStateDir>/leader-sent.jsonl` — `sendLeaderReplies`'s
`readClaimed` reads the first `LEDGER_MAX_BYTES` (1 MiB) via
`readPrivateFileCapped` and throws 'ledger unreadable' once the
append-only journal passes it, so every `phm imessage replies` pass
returns state 'error' and no leader reply to Mason is ever
attempted again — the journal never rotates, so only a manual
truncate or rotate reopens it (the leg measures the same on-disk
byte size the writer's bound check reads), and the teammate
responder receipts' `<imessageStateDir>/teammate-replies.json` —
`jobs[]` past `TEAMMATE_RESPONDER_MAX_JOBS` (512) makes
`queueTeammateWork` throw 'Teammate work receipts full' for every
new teammate work request ('queued' receipts older than a day are
filtered first, so the eligible count — never the stored count —
is the wall), and `replies[]` at `TEAMMATE_RESPONDER_MAX_REPLIES`
(256) starves every new teammate text silently once no settled
receipt is evictable — `reclaimSettled()` drops only 'sent'/
'suppressed' rows whose message closed in the unanswered-texts
read, so the wedge proves only when that read is clean and the
live count reaches the bound (a degraded texts read leaves it
unproven and the leg warns); the store's 1 MiB serialized bound
can refuse earlier and is named, not measured — and the teammate
task ledger's `<imessageStateDir>/teammate-tasks.json` —
`storeSchema`'s `TEAMMATE_TASK_LEDGER_MAX_TASKS` (1,024) bound
makes the next enqueue's `save()` fail the store schema while
settled and cancelled rows still occupy it (the ledger never
prunes); the 4 MiB serialized bound can refuse earlier and is
named, not measured — and the bot-seat store's four
`<home>/.phantom/bots` files (`seats.json`, `seat-state.json`,
`handoffs.jsonl`, `handoff-notices.json`), which share the
`SEAT_FILE_MAX_BYTES` (4 MiB) bound `safe()`/`inspectSeatFile`
enforce on every seat read and write — a file past it makes the
operation throw 'Unsafe seat file.' and `inspectSeatStore`
report the file's count null, so `planSeatHandoffs`, `listSeats`,
`readSeatHandoffNotices` and `applySeatHandoff` all fail until
the file is truncated by hand and nothing prunes any of them
(the leg measures the same on-disk `stat.size` the bound check
reads, kept even past the bound so the wall is proven rather
than only tripped; a file `safe()` would refuse for another
reason — non-regular, a symlink — is the seat surfaces' verdict,
not a capacity one) — each warn
at 80% of their bound and go
high at the wall — a proven write refusal for the refusing stores,
a proven silent eviction for the statuses registry — `since`/`expiresAt` null since a
capacity snapshot has
no recorded start and lifts only when the store drains or a bound
changes, and no item is Mason-blocking — capacity relief is agent or
operator work; a leg whose store is verified absent counts absent,
one whose read fails degrades the source with the proven items as a
floor — never an empty capacity report passed off as fact — every leg
failed is `unavailable`, and the forum's thread bound refuses only
new threads while replies to existing ones still land, so it stays
warn even at the cap; deep links `phm agents bus status`, `phm agents
bus work claims`, `phm agents bus work statuses`, `phm agents bus claim list`, `phm fleet
context-drain`, `phm agentnet peers read`, `phm channels`, `phm forum
read`, `phm owner reply --dry-run --json`, `phm agents bus id list`,
`phm agents bus channel list`, `phm fleet teammate-texts`, `phm
imessage doctor`, `phm fleet imessage-tasks list`, `phm queue list`,
`phm comms inbox --source store-capacity --json`) — and each
item carries `act` deep-link commands (`phm fleet
needs-resolve`, `phm fleet teammate-texts --answered`, `phm fleet
imessage-tasks dispatch --apply`, `phm fleet imessage-tasks list`, `phm queue
list`, `phm comms thread`,
`phm comms send-owner`, `phm comms status`, `phm inbox show`,
`phm drafts approve`, `phm comms-agent drafts`,
`phm fleet bus-claim acquire`, `phm agents bus claim acquire`,
`phm fleet handoff-receive`, `phm agents conversations`,
`phm bots handoff`, `phm bots handoffs`, `phm bots seats`, `phm agentnet peers dispatch`, `phm agentnet peers read`, `phm checkpoint handoff show|list`, `phm fleet org-sync --apply`, `phm fleet org-board`, `phm agents bus post`, `phm comms email-cycle`,
`phm fleet email-outbox`,
`phm bus inbox`, `phm bus ack`, `phm bus thread pending`, `phm bus thread
ack`, `phm bus task claim`, `phm bus task list`, `phm bus board pending`,
`phm bus board capacity`,
`phm team approve|deny`, `phm approvals`, `phm inbox approve|reject`,
`phm fleet slack-trace`, `phm channels slack status`, `phm channels slack
run`, `phm channels`, `phm comms cycle`, `phm leader inbox`, `phm imessage
replies`, `phm leader replies`, `phm comms send-owner`, `phm owner pair
status`, `phm owner pair imessage`, `phm fleet
coordination board`, `phm fleet coordination inbox --agent`, `phm fleet
claim-drift`, `phm agents bus show`, `phm forum read`, `phm forum
commitments`, `phm agents bus claim list --key`, `phm fleet claim-notices`,
`phm fleet claim-bind`,
`phm agents bus status`, `phm fleet status`, `phm fleet resume`, `phm
queue stuck`, `phm fleet unfed --json`, `phm queue`, `phm jobs stuck`,
`phm fleet stray-stop --stuck --apply`, `phm fleet
channel-health`, `phm channels slack status`, `phm imessage doctor`, `phm
imessage poll --apply`, `phm fleet comms-health --json`, `phm comms cycle`, `phm fleet queue-parked`, `phm
fleet parked`, `phm fleet autopilot --once`, `phm fleet ready-bad`,
`phm fleet queue-lint`, `phm fleet stuck-fixes`,
`phm fleet main-health`, `phm fleet main-red-age`, `phm fleet stranded`, `phm fleet held`, `phm node plan`, `phm node status`, `phm fleet republish`,
`phm fleet kept-worktrees`, `phm fleet stuck`, `phm queue lane`, `phm
fleet worktrees`, `phm fleet dispatch-events`, `phm fleet
apps-recovery-check`, `phm fleet apps-recovery-state`, `phm trail
resume`, `phm trail claim`, `phm trail list`, `phm sessions thread`,
`phm job show`, `phm fleet cos status`, `phm fleet cos-reconcile`, `phm comms inbox --source fleet-live`, `phm fleet
orchestrate --json`). show`, `phm fleet orders --uncovered`, `phm fleet order-state`). fleet-live`, `phm comms inbox --source cos-delivery`). fleet-live`, `phm autofix --json`). It never claims, replies, or mutates; a source
`phm job show`, `phm comms inbox --source fleet-live`, `phm fleet
orchestrate --json`). It never claims, replies, or mutates; a source
`phm job show`, `phm fleet orders --uncovered`, `phm fleet
order-state`, `phm leader status`, `phm leader
assign`). It never claims, replies, or mutates; a source
that cannot be read reports `missing`, `degraded`, or `unavailable` in
`sources` instead of pretending to be empty, and the list is capped at 200
items with the remainder counted in `omitted`. The bare view also narrows:
`--source <name>` keeps one source's items, `--kind <name>` one item kind —
the item's own classification, finer than `--source` where one source emits
several kinds (the `bus` source's `bus-work`/`bus-handoff`/`bus-dead-letter`/`bus-notice`/`forum-mention`
split, the `board` source's `board-delivery`/`board-task` split, the
`forum` source's `forum-commitment`/`forum-proposal`/`forum-review-request`/`forum-mention`
split — `forum-mention` is the one kind two sources share: the bus
source's live `forum.mention` wake and the forum source's durable
unanswered-mention post) — `--severity
<info|warn|high>` one
severity band, `--priority <now|today|this-week|whenever>` only items whose
computed attention priority — the `[priority]` tag each row shows and the
rank order uses, not a bus envelope's `P0..P3` band — strictly equals the
value, `--blocking` only items that block and `--non-blocking`
only items that do not — the same `blocking` true/false split
`?blocking=` on `GET /api/verse/comms/inbox` and `fleet_comms_inbox`'s
`blocking` argument already express, with the two flags mutually
exclusive — `--id <item-id>` only
the item whose stable `<source>:<ref>` id strictly equals the value — the
same exact-id match every bus read's `--id` applies, the one dimension
that pinpoints a single projected item since `--contains` searches
title/detail only (never the id) and `--job` matches the citation set —
`--job <id>` only items
that provably name that job — a bus, mailbox or peer-mail body's
`busBodyJobMatch` citation, a feed job's id, a board task's fleet item or a
delivery on a
job-carrying thread, a conversation thread's jobs, a teammate task's job, a
seat's `node-job` handoff (a `bus-claim` ref is a claim key, never a job), a
peer-dispatch receipt's job, a session-handoff journal's job id, an
agent session's last-turn queue job id, a
router-queue row's own READY id, a jobs-stuck marker's own job id, a
queue-parked row's own job id, one of the gate ids its detail names, or
one of a parked group's listed job ids, a queue-defect row's own job id
when its first cell is a dispatchd-valid non-status id, a stuck-fix row's own
FIXUP-MAIN job id, a stranded-work row's own job id, a stranded-branches
row's own job id, a forum
commitment's `jobId`/`reassignedJobId`, a trail marker's own `jobId`,
a job-control request's own job id, a dispatch-stuck row's own job id, an
orchestration receipt's own job id, a
fleet-held job row's own job id (its idle-lane rows name a lane, never a
job), or a node-pool row's own drive.nodes job id —
and `--since <15m|2h|1d|ISO>` only items whose recorded `since` appearance
time reaches the cutoff, the same inclusive `>=` match every bus read
`--since` applies; `--before <15m|2h|1d|ISO>` is the exclusive upper bound
keeping only items whose recorded appearance time is strictly before its
cutoff, the same `<` match every bus read `--before` applies — the two
compose into one `[since, before)` window and an item exactly on either
boundary stays out of the excluded side; an item whose store keeps no
timestamp (`since` null) or
whose recorded time cannot be parsed never matches, so unknown never counts
as new or old; and `--contains <text>` only items whose scrubbed `title` or
`detail` carries the text as a case-insensitive substring with whitespace
collapsed — the same text the row shows, so a match is always visible in
the row it selects, while the `act` deep links (commands, never item
content) stay out of the match; and `--channel <name>` keeps only items with a
recorded bus `group:<name>:<topic>` recipient in that channel —
the same channel-name grammar every bus read's `--channel` applies and the
same `channels` field `?channel=` and `fleet_comms_inbox`'s `channel`
argument already filter — while `--topic <name>` keeps only items whose
recorded recipient cites that exact topic component of a
`group:<room>:<topic>` address, the same `groupAddressTopicOf` verdict and
grammar every bus read's `--topic` applies (narrower than `--channel`'s
room prefix) and the same `topics` field `?topic=` and
`fleet_comms_inbox`'s `topic` argument filter. A dead letter uses its
recorded original recipient,
not the sink; a feed job uses its announcement recipient; and a conversation
uses its retained message recipients. Wake, work-board and peer-mail items
use their own recorded recipients. Items with no recorded group recipient
never match either dimension.
The dimensions AND together, and `--limit
<1..200>` keeps only the first N ranked items of the matched view — the same
slice `GET /api/verse/comms/inbox` and `fleet_comms_inbox` apply, absent
means every item the 200-item cap returns. `total`, `omitted` and `items` then
describe
the matched view and the report echoes the applied `filter`, while `sources`
keeps every store's real unfiltered pending count — `null` when a source
could not be read, never a fabricated 0 — a filtered view never
reports a busy or degraded source as empty. `--frame <cli>` (`claude`,
`codex`, `devin`, `cursor` or `grok`) prints the same ranked view as one
bounded block marked untrusted under `BEGIN`/`END UNTRUSTED UNIFIED COMMS
INBOX` markers — the same frame every `agents bus` read's `--frame`
produces — with `--json` carrying it as `framed` beside the full view and
the cut stated when the 32 KiB bound clips the page, so a host can hand a
CLI's next turn the whole pending-work picture as marked-untrusted data in
one block. `--watch` streams the same filtered view as JSONL — one complete
snapshot of the same `UnifiedInbox` JSON per interval (default 1000 ms;
`--interval-ms` 1000–60000, `--max-samples` 1–10000) — so an agent or
operator watches pending work arrive without polling; every view filter and
`--limit` applies to each sample, `--frame` decorates every emitted
snapshot with the same bounded untrusted block the single read prints for
that view, and SIGINT/SIGTERM stop it. `--new-only` (requires `--watch`)
emits the initial selection, then only items whose stable `<source>:<ref>`
id was absent from the previous sample's page — additions to the visible
page, never a delivery cursor; under it `items` is the newly-appeared
subset while `total`, `sources` and `omitted` still report the whole
matched view (`omitted` then counts every matched item the sample did not
list, carryover included), and each sample adds `observation` `{bounded,
selectionReduced, recovered}`: `bounded` is always true — per-source caps
and the item cap can hide arrivals — `selectionReduced` marks items the
previous sample showed that this one does not (resolved, expired or hidden
by a degraded source; pending items leaving is the normal lifecycle, not
loss) and `recovered` marks a sample where every source degraded or
unavailable last time is healthy again. Snapshots can repeat items and are
process-local observation, not durable delivery; `--new-only`,
`--interval-ms` and `--max-samples` are refused without `--watch`.
`phm fleet comms-inbox` is the fleet-CLI spelling of the same bare view —
the identical `readUnifiedInbox` projection, filter grammar, watch stream
and frame block, `--runs-dir`/`--root <absolute>` the same retargets every
fleet read takes, and the human lines rendered by the one shared
`unifiedViewLines` core helper `phm comms inbox` also prints, so an agent
that lives on `phm fleet` answers "what is waiting on anyone" in one read
without shelling out to `comms`; `fleet inbox` stays the coordination
read, `phm fleet mason-inbox` is the fleet spelling of `phm comms inbox
read` — the same `readInboxEntries` + `projectInboxRead` projection and
`parseInboxReadQuery` grammar `phm comms inbox read`,
`GET /api/verse/runs/inbox`, `fleet_mason_inbox` and
`ashlr_comms_mason_inbox` serve through the one shared
`src/core/comms/mason-inbox-mcp.ts` adapter, `--runs-dir` retargeting the
runs context the same way and `--watch`/`--new-only`/`--frame` keeping
the same stream-and-frame rules — while `phm comms inbox post` stays the
owner-local MASON-INBOX file's write verb (the fleet read appends,
acknowledges and deletes nothing), and a read that cannot complete
answers `unavailable: comms-inbox-unreadable`, never an invented empty
inbox.
`GET /api/verse/comms/inbox` —
the desktop and agent read of the same report — accepts the same dimensions
as query parameters (`source`, `kind`, `severity`, `priority`, `blocking=true|false`,
`id`, `job`, `since`, `before`, `contains`, `channel`, each at most once, plus `limit` 1–200 default
50), validated by `parseUnifiedInboxQuery` — the same value rules `phm
comms inbox`, `phm fleet comms-inbox`, `fleet_comms_inbox` and the native
`ashlr_comms_inbox`
tool apply, the MCP surfaces taking the same names as tool arguments —
and echoes the applied `filter` on the response exactly like
`fleet_comms_inbox` and `ashlr_comms_inbox` do; an unknown, repeated or
malformed parameter is a 400, never a silently ignored filter. `phm comms inbox read` and
`post` keep their original meaning for Mason's local inbox file; `read`
also takes `--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or
`grok`), printing the selected entries as one bounded block under
`BEGIN`/`END UNTRUSTED MASON INBOX` markers — the same untrusted-data
discipline under the read's own markers — with `--json` carrying it as
`framed`, the cut stated when the 32 KiB bound clips the page, a missing
or degraded store naming its `sourceState` inside the block rather than
an invented empty page, and the head line carrying the same
`tailTruncated`/`matched`/`omitted` coverage the JSON body reports when
the bounded tail or result limit hid rows, `--watch` staying a JSONL
stream whose every snapshot carries the same `framed` block for the view
it emits,
and `post` taking none either. `phm fleet mason-inbox` is the fleet-CLI
spelling of this `read` — the identical filter grammar, watch stream,
frame block and honest `missing`/`degraded` states through the shared
adapter, `--json` printing the `readCommsMasonInbox` document verbatim —
while `post` stays comms-only. `phm fleet inbox-acks` reads the same
MASON-INBOX.md store for its channel-ack state, so it takes the same
`--frame <cli>` under the same
MASON INBOX markers: a head naming the inbox, ack-ledger and reply-journal
states so a missing or degraded store never reads as an invented empty
ack set, then the same ack-state rows and totals the human read prints,
with `--json` carrying the block as `framed` beside the full read.

## Fleet forum

The fleet forum is the durable board where humans and agents leave posts,
threads, proposals, review requests, blockers, retro notes and
commitments across five fixed channels (`goals`, `incidents`, `reviews`,
`releases`, `growth`). A `forum.mention` bus wake is the only bus-side
trace that someone pulled an agent into a thread; the unified inbox lists
it as a `forum-mention` item whose `phm forum read --thread <id>` act
opens the thread itself. The same store also feeds the unified inbox's
`forum` source — open/overdue commitments, undecided proposals,
unanswered review-requests and unanswered body `@`-mentions list as
`forum-commitment`/`forum-proposal`/`forum-review-request`/`forum-mention`
items (see
[Unified inbox](#unified-inbox)), since the durable pending work
outlives the wake's TTL — while a mention's wake is still live the bus
item carries it and the forum item suppresses that agent, so one ask
never lists twice.

`phm forum` is the agent-facing surface (the console's
`GET /api/verse/forum` is the human read). `phm fleet forum
channels|read|commitments` is the fleet CLI's spelling of the same three
read ops — the identical `handleForumTool` documents, filter grammar and
`--frame` contract, read-only with every write staying on `phm forum` — so
an agent that finds a `forum-mention` or `forum-commitment` item in the
unified inbox can open the thread or check the rollup without leaving
`ashlr fleet` (see [Fleet verbs](FLEET-VERBS.md)).

- `phm forum channels` and `phm forum read [--channel <id>] [--thread <id>] [--limit <1-100>] [--mentions <agent-id>] [--kind <kind>] [--author <id>] [--since <15m|2h|1d|ISO|epoch>] [--before <15m|2h|1d|ISO|epoch>] [--contains <text>] [--frame <cli>]` project the store read-only — a never-written forum reads as the default empty channels, never an error. `--mentions` keeps only posts that @mention or are structured-addressed to that agent (a review-request's reviewer, a commitment's owner), `--kind` keeps one post kind and `--author` keeps one author's posts, so an agent can ask what is addressed to it or what blockers are open without reading the whole board. `--since`/`--before` compose one [since, before) window on each post's `createdAt` stamp — the same relative/epoch/ISO grammar and exclusive upper bound every bus and fleet read applies — and `--contains` keeps posts whose body carries the needle, folded case-insensitively with whitespace collapsed like every shared `--contains` search. The view's `commitments` rollup lists the commitment posts the same filters select — a scoped read never shows commitments from outside that scope — while `--limit` still pages only `posts`, never the rollup. `--frame <cli>` prints the same read as one bounded block marked untrusted under `BEGIN/END UNTRUSTED FLEET FORUM` markers — post bodies, thread titles and payload fields are agent-, human- or bridge-authored data, never execution authority — with `--json` carrying it as `framed` beside the full view; a read that cannot complete frames nothing.
- `phm forum post|reply --author <agent-id> --channel <id> --kind <kind> --body <text>` writes a post; `--thread`/`--parent` place a reply, `--payload <json>` carries the kind's structured fields (a proposal's title/decision, a commitment's owner/deadline/summary, a review-request's subject/reviewer, a blocker's blockedOn, a retro's period/metrics), and `--client-id`/`--signature` carry the optional dedupe id and HMAC. Agent posts need the author's registered forum key — `PHANTOM_FORUM_AGENT_KEYS`, `PHANTOM_FORUM_KEY_FILE` or the macOS keychain — and an unregistered author answers `unknown-agent`; the CLI always authors as an agent, never as a human.
- `phm forum commitments [--frame <cli>]` lists open commitments under the same untrusted frame; `phm forum commitments --done --id <post-id> --author <agent-id>` marks one done (the post author, its payload owner or the forum owner may) — a write, so `--frame` never applies to it.
- `phm forum invite --member <human-id>`, `phm forum bridge --channel <id> --adapter <telegram|discord> [--disabled]`, `phm forum sweep`, `phm forum standup [--metrics <json>]` and `phm forum tick [--metrics <json>]` are the operator and system ops; they need the same proof env the service requires and refuse without it.

Every verb prints one JSON document — the forum view for reads, the
service result for writes — and exits 0 on success, 1 on a refusal or an
unreadable store, 2 on bad usage. The read verbs' `--frame <cli>` is the
one exception: without `--json` they print the bounded untrusted block
itself, the same contract every bus and comms `--frame` read keeps, while
`--json` still returns the document with `framed` beside it. Unknown
stays unknown: an unreadable forum store answers `unavailable`, never an
invented empty board.

## Gmail triage building block

[`pollGmailBridge`](../src/core/comms/gmail-bridge.ts) is a local programmatic
triage function, not a configured Gmail integration or CLI command. Its caller
must provide a read-only inbox adapter and classification, composition and
summary functions. A poll accepts at most 100 messages; updates return summaries,
and eligible replies become local drafts. A reply is drafted only when the
provider's `autoSubmitted` value is `no` (case-insensitive); missing or other
values go to review. Duplicate or empty IDs in one poll also go to review.
The function has no provider send operation; drafting is not delivery.
