# Owner thread

One ordered thread for the owner. Desktop, Telegram, email, iMessage and Slack
all land here. A leader reply goes back to the channel the owner used and to
the desktop thread. Where the channel keeps a thread reference — Slack's DM
thread, Telegram's inbound message id — the reply is posted as a reply to the
owner's message; a missing or foreign-shaped reference never blocks the send.
Ordinary owner-thread messages and replies are not broadcast
into agent group chats. The separately gated, explicit agent-chat share below is
an opt-in exception for selected text, not a mirror of this thread.

Claim key: `queue:RQ-COMMS-UNIFIED-1`. A claim coordinates work and grants no
execution authority. The leader inbox handoff is `createLeaderMailbox` in
`src/core/comms/leader-mailbox.ts`.

```sh
phm comms status --json
phm comms thread --json
phm comms thread --channel telegram --since 2h --json
phm comms thread --since 4h --before-at 2h --json
phm comms thread --direction inbound --json
phm comms thread --contains "deploy window" --json
phm comms thread --reply-to telegram-msg-1 --json
phm comms thread --awaiting --json
phm comms thread --undelivered --json
phm comms thread --watch --new-only
phm comms send-owner --text "Synthetic reply" --json
```

MCP tools: `ashlr_comms_thread` (read; optional `channel`, `direction`,
`since`, `beforeAt`, `contains`, `replyTo`, `awaiting` and `undelivered`
narrow the same
view),
`ashlr_comms_send_owner`
(append; KILL refuses it), `ashlr_comms_status` (read; the dedicated
`comms.owner-thread.status.v1` rollup `ashlr_comms` only embeds as its
`ownerThread` field, off the one shared adapter `fleet_comms_status`
re-exports), `ashlr_comms_owner_history` (read; the archived
pages `ashlr_comms_thread` cannot see — `before`/`limit` plus the same
view slice, off the one shared adapter `fleet_owner_history` re-exports),
`ashlr_comms_mason_thread` (read; the merged cross-channel thread
`phm mason thread` prints — Mason's requests deduplicated across every
channel with each item's reply state — narrowed by `since`/`before`/
`channel`/`direction`/`contains`/`job`, off the one shared adapter
`fleet_mason_thread` re-exports),
`ashlr_comms_leader_thread` (read; the merged Leader↔Mason conversation
`phm leader thread` prints — inbox, outbox and plan-log journals joined
oldest-first with each entry's sender side, channel and source —
narrowed by `since`/`before`/`limit`/`from`/`channel`/`contains`,
off the one shared adapter `fleet_leader_thread` re-exports),
`ashlr_comms_leader_replies` (read; the ranked "what the leader last
told Mason" digest `phm leader replies` prints — the newest-first
replies merged from the plan-log tail and MASON-OUTBOX plus the dated
plan-log entries with their stable `plan-` ids — narrowed by
`limit`/`contains`/`since`/`before`, off the one shared adapter
`fleet_leader_replies` re-exports),
`fleet_comms_thread` on the isolated fleet
server (the same read with `limit` plus the same nine filters),
`fleet_owner_history` there too (the archived pages `fleet_comms_thread`
cannot see, with `before`/`limit` plus the same view slice),
`fleet_mason_thread` (the same merged cross-channel read
`ashlr_comms_mason_thread` runs),
`fleet_leader_thread` (the same merged Leader conversation
`ashlr_comms_leader_thread` runs) and
`fleet_leader_replies` (the same ranked replies digest
`ashlr_comms_leader_replies` runs). `ashlr_comms`
includes the same adapter rollup as `phm comms status --json`, and
`fleet_comms_status` (the identical status read `ashlr_comms_status`
runs)/`fleet_comms_inbox` serve the status and pending-item
projections of this thread. `ashlr fleet comms-status` is the
fleet-CLI spelling of the same `readOwnerCommsStatus` rollup —
`--json` prints the `comms.owner-thread.status.v1` object
byte-identical to `phm comms status --json` and the default prints
the same `ownerCommsStatusLines` the comms spelling's owner-status
view shares.

The thread read takes `--channel <desktop|telegram|email|imessage|slack>`,
`--direction <inbound|outbound>` (only what the owner sent, or only what we
answered — the awaiting-reply mark only ever applies to inbound rows, so an
outbound slice reports none), `--since <15m|2h|1d|ISO|epoch-ms>` and
`--before-at <15m|2h|1d|ISO|epoch-ms>` (the same
grammar `phm messages --since` uses; `since` keeps messages at or after the
time, `before-at` keeps messages strictly before it — together they form the
`[since, before)` window every other comms and bus read applies. The ceiling
is `--before-at`, not `--before`, because `phm fleet owner-history` already
spends `--before` on its sequence cursor) and `--contains <text>` (a
case-insensitive substring over the stored message text, whitespace
collapsed, at most 512 characters — the same `--contains` rule every other
comms and bus read applies) and `--reply-to <key>` (one message's
idempotency key — the same key `send-owner --reply-to` cites — keeps the
exchange rooted at it: the message carrying that key plus every recorded
reply whose `replyTo` cites it, across every channel the reply fanned out
to; an outbound key matches only the message carrying it, and a key
nothing carries is an honest empty slice) and `--awaiting` (keep only the
live inbound messages the view's `awaitingReply` mark names — the live
slice of the whole-thread awaiting fold the status count and `phm comms
inbox` items report, sliced into the view itself, so "what inside the
live window is the owner still waiting on" is one filtered read composing
with every other dimension; it is inherently inbound-only and
live-window-only — a rotated inbound keeps its mark through the status
count, the inbox items and `send-owner --reply-to`, which resolves
archived keys — so an outbound slice or an archived-history page answers
it honestly empty) and
`--undelivered` (keep only the live outbound replies the
`undeliveredReplies` mark names — the same set `readOwnerUndeliveredReplies`
reports, sliced into the view itself, so "which replies still have not
landed on every channel" is one filtered read composing with every other
dimension; it is inherently outbound-only and live-window-only, disjoint
with `--awaiting`, and an archived-history page answers it honestly empty)
and `--mirror-pending` (keep only the live messages whose bus-mirror post
is still owed — the same set `readOwnerMirrorPending` itemizes and the
view's `mirrorPending` mark reports, sliced into the view itself, so "which
owner traffic the fleet's bus reads cannot see" is one filtered read
composing with every other dimension; it is inherently live-window-only —
a `pendingMirror` key whose message already rotated resolves `message:
null` and is dropped unposted by the next write — so an archived-history
page answers it honestly empty)
to
keep one channel's slice, one
direction's
lines, only messages inside the time window, only messages that carry the
text, only one reply exchange, only what still needs an answer, only the
replies still waiting on a channel, or only the messages still owed a bus
mirror. `contains` is the only text search the thread offers:
iMessage bodies are redacted on the bus mirror, so this private read is the
one place they can be found. The receipt join and the `awaitingReply` /
`undeliveredReplies` / `mirrorPending` marks follow the same slice, so a
filtered view never
reports marks for rows it hid; an unreadable thread still answers
`unavailable` with `awaitingReply: null`, `undeliveredReplies: null`,
`mirrorPending: null` and
`receiptsCoverage: null` whatever the filter. `matched` reports the filtered total before the
`--limit` cap and `omitted` the matched messages the cap left out —
`matched` minus the shown page, the same honest-truncation pair
`--matched` on the bus reads and `matched`/`omitted` on the work feed
apply — so a capped page
never passes a truncated slice off as the whole view; the human output and
the framed block print it as a `matched=<n> omitted=<n>` footer, and an
unreadable
thread reports `matched: null` and `omitted: null` — unknown stays unknown. When the
bounded delivery-receipts tail behind the receipt join and the
`undeliveredReplies` mark was truncated or held damaged rows, the view's
`receiptsCoverage` says so (`{ truncated, skipped }`) and the human output
adds a `note: delivery-receipts tail partial` line — a 'delivered'
receipt the window never saw can leave a mark or a receipt state resting
on partial evidence. The desktop
owner-thread API accepts the same
`channel`, `direction`, `since`, `beforeAt`, `contains`, `replyTo`,
`awaiting`, `undelivered` and `mirrorPending` (`true`/`false`) query
parameters.

`--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or `grok`) prints the
same rows as one bounded block marked `BEGIN/END UNTRUSTED OWNER THREAD` —
every line is channel-relayed text, data only and never execution
authority — with `--json` carrying it as `framed` beside the full view, the
same discipline every `agents bus` and `comms inbox` `--frame` read
applies. An empty thread frames its own `(empty)` line and an unreadable
one its unavailable state — never a bare marker pair or an unreadable
store passed off as empty — and the shared 32 KiB clip bound states the
cut. The archive
read takes the same flag: `phm fleet owner-history --frame <cli>` frames
the archived page under the same markers, its `archives:`/`skipped:`/
`matched:`/`omitted:` tail inside the block, and the live read's
`matched=`/`omitted=` footer
rides inside the
block beside the rows it counts. The rest of the owner conversation reads take it too:
`phm mason thread --frame <cli>` frames the merged owner thread,
`phm leader thread --frame <cli>` (and its `--legacy` chat) frames the
Leader's merged inbox/outbox/plan-log view, and `phm leader replies
--frame <cli>` frames the plan-log replies — each under the same markers
with the same `framed` JSON field.

`--watch` streams the same view as JSONL — one complete
`comms.owner-thread.v1` snapshot per interval (default 1000 ms;
`--interval-ms` 1000..60000, `--max-samples` 1..10000) — so an agent
waiting on the owner's next message never polls; every view filter and
`--limit` applies to each sample and `--frame` decorates every emitted
snapshot with the same bounded untrusted block the single read prints for
that view.
`--new-only` (requires `--watch`) emits the initial selection, then only
messages whose `m<seq>` id was absent from the previous sample's page —
additions to the visible page, never a delivery cursor; under it
`messages` is the newly-appeared subset while `matched` still reports
the whole filtered view and `omitted` every matched message the sample
did not show (`matched` minus the fresh rows, so `matched` always equals
shown plus omitted), the receipt join and the
awaiting/undelivered/mirrorPending
marks cover only the shown rows, and each sample adds `observation`
{bounded, selectionReduced, recovered}: bounded is always true — the
live window rotates to archives and `--limit` caps the page —
selectionReduced marks message ids the previous sample showed that this
one does not (rotation or a changed filter; messages leaving is the
normal lifecycle, not loss) and recovered marks a sample where the
previous one reported the thread unavailable and this one reads again.
An unreadable thread emits its own `unavailable` snapshot rather than an
invented conversation, a stream whose last sample was unavailable exits
1, snapshots can repeat messages and are process-local observation, not
durable delivery, and SIGINT/SIGTERM stop the stream;
`--new-only`, `--interval-ms` and `--max-samples` are refused without
`--watch`.

`phm fleet owner-thread` is the fleet-CLI spelling of the same live read —
the identical `readOwnerThread` projection, flag grammar, watch stream and
frame block, rendered by the one shared `ownerThreadViewLines` core helper
`phm comms thread` also prints, so an agent that lives on `ashlr fleet`
answers "what did the owner last say and what did we reply" in one read
without shelling out to `comms`; `phm fleet owner-history` stays the
archived-window page, `phm fleet send-owner` is the fleet-CLI spelling of
the same `sendOwnerReply` reply `phm comms send-owner` and
`ashlr_comms_send_owner` dispatch to, and an unreadable thread answers
`unavailable` with every count null, never an invented empty conversation.

`ashlr fleet mason-thread` is the fleet-CLI spelling of the merged
cross-channel read `phm mason thread` prints — the identical
`readMasonThread` projection, flag grammar (`--since`/`--before`/
`--channel`/`--direction`/`--contains`/`--job`/`--frame`/`--json`), human
lines and frame block, so the surfaces can never disagree: Mason's
requests deduplicated across every channel into one item per request,
each inbound item tagged with its reply state and its order-trace job
ids. Where `phm fleet owner-thread` reads only the live owner thread's
message window with per-channel delivery receipts, this read merges what
the owner sent on every channel with the shared MASON-INBOX entries, so
an agent confined to `ashlr fleet` answers "what did Mason ask for across
every channel and where does each stand" in one call; the owner runs
dir, the fleet bus root and the owner config stay server-owned
fixed-home roots, an unreadable source is named in `gaps` — never an
invented empty or complete thread — and the read writes nothing and
sends nothing.

The thread read joins the per-channel delivery receipts written at send time:
`receipts` maps each outbound message id to `{ channel: { state, reason? } }`
with `delivered`, `pending` or `failed`. A channel with no record is unknown —
never reported as delivered — and the human `phm comms thread` output appends
`[channel:state ...]` to outbound lines that have receipts. The receipt journal
is bounded, so older messages simply have no entry — and the view says when
that bound bit: `receiptsCoverage` reports `{ truncated, skipped }` for the
tail read behind the join, so a receipt the window never reached or a damaged
row never parsed leaves the join on partial evidence rather than passing a
bounded read off as the whole ledger.

Every recorded message also mirrors onto the local agent bus as a redacted
`owner-thread` envelope (`ot-<idempotency key>`; iMessage text never leaves the
private file). The mirror is fleet visibility, never the record: a bus store
that cannot take the post does not roll the thread write back — the send
evidence and the message commit first, because several channel transports
carry no idempotency and a retried send would reach the owner twice. A
transient post failure keeps the message's key in the thread's bounded
`pendingMirror` list and the next thread write retries it (`posted` and
`duplicate` clear the debt; `invalid`/`conflict` drop it, and a key whose
message already rotated to the archives is dropped — the archive keeps the
record). `phm comms status` reports the owed count as `pendingMirrors`
(`null` when the thread is unreadable — unknown stays unknown, never `0`).
`readOwnerMirrorPending` is the item-level form of the same list: every
recorded key resolved to its live message (channel, direction, recorded
time and scrubbed text) or `null` when the message already rotated — the
residue the next write drops unposted — so the entry count always equals
the `pendingMirrors` count and an unreadable thread reports `unavailable`,
never an empty debt list passed off as fact. The thread view carries the
same set as a mark: `mirrorPending` lists the owed live message ids
(`m<n>`), `null` when the thread is unreadable, the human `phm comms
thread` output appends `[mirror pending]` to those lines, and
`--mirror-pending` keeps only them — the itemized answer `phm comms
diagnose`'s `owner-mirror-debt` leg points at, so a blocked leg resolves
to the messages owing a post without leaving the thread read.
`phm comms inbox` lists each
entry as an `owner-mirror` item (kind `owner-mirror-pending`): a warn for
a live message — the `ot-<key>` envelope the fleet's bus reads cannot see
until the next write retries — and info for a rotated residue, deep-linking
`phm comms thread`, `phm comms status --json` and `phm agents bus status
--json`.

The same read reports which live inbound messages still have no recorded
reply: the view's `awaitingReply` lists their message ids (`m<n>`), or `null`
when the thread is unreadable — unknown stays unknown, never an empty list —
and the human `phm comms thread` output appends `[awaiting reply]` to those
inbound lines. The mark itself is whole-thread: `phm comms status` reports
the count as `awaitingReply` (`null` when unreadable) folded over the live
window plus every archive the bounded scan could read, so an unanswered
inbound that rotated out of the live cap can never hide behind rotation.
`readOwnerAwaitingReplies` returns the same set as items — archived awaiting
inbounds first, then live, already thread order — and `phm comms inbox`
lists each as an `owner-thread` item (kind `owner-message`) with
`phm comms thread` and `phm comms send-owner --reply-to <key>` deep links,
so the unified pending view and the Leader's comms brief see the same mark
this status reports. A reply citation recorded after rotation still clears
an archived mark — the fold reads citations from both windows — and
`send-owner --reply-to` resolves an archived inbound's idempotency key the
same way, so a rotated message stays answerable; with no `--reply-to` the
reply still targets the newest live inbound, falling back to the newest
archived inbound only when the live window holds none, and a scan that
could not prove every archive refuses rather than guessing at an older
message. How much of the archive set the fold could prove rides beside the
count as `archivesCoverage` (`{ archives, skipped }` — `skipped > 0`, or
`null` when the scan itself failed, makes `awaitingReply` a floor over the
live window and readable archives, never a fabricated total; `null` when
the thread is unreadable), the awaiting-items read carries the same field,
and the inbox source reports `degraded` on partial coverage so the proven
gaps still list without the fold passing as the whole thread's verdict. Its
`messages` count follows the same rule — the real total, or `null`,
never `0`, when the thread cannot be read. A message counts as answered once
any recorded outbound reply cites its idempotency key — including a reply
whose channel deliveries all failed, since delivery state stays with the
receipts — while proactive notices never clear the mark.

The delivery side of that mark is a separate read: `readOwnerUndeliveredReplies`
(and the additive `undeliveredReplies` count on `phm comms status`, `null` when
the thread is unreadable) lists every recorded reply — `replyTo` set, `fanout`
declared — with at least one destination the thread's sent-mark
(`deliveries[<reply-key>:<channel>]`) and the latest receipt journal row cannot
confirm delivered. A destination the evidence cannot confirm lists as `failed`,
`pending` or `unknown` — never delivered — with the scrubbed receipt reason
when one was recorded. Notices and hellos carry no `replyTo` and stay out.
Resending the same text under the reply's own idempotency key and the answered
inbound's key (`--reply-to <key> --idempotency-key <reply-key>`) reproduces the
reply identity whether the key was explicit or derived, and retries only the
unconfirmed destinations, so an item clears once every fanout destination is
confirmed. `phm comms inbox` lists each as an `owner-delivery` item (kind
`owner-reply-undelivered`) deep-linking `phm comms thread` and that resend;
when the receipt tail the fold reads is partial the source reports
`degraded` — the proven gaps still list, but a 'delivered' receipt outside
the window can leave an item decided on partial evidence. The thread read
itself carries the same set: `--undelivered` keeps only the
live replies the `undeliveredReplies` mark names, composing with every other
filter — the delivery-side counterpart to `--awaiting`, disjoint with it
(asking for both is an honest empty slice), and live-window only, so an
archived page answers it honestly empty. Both reads carry the same
`receiptsCoverage`: `readOwnerUndeliveredReplies` returns it beside `items`
and `phm comms status` reports it as `receiptsCoverage` (`null` when the
thread is unreadable), so a count or list folded from a truncated or
damaged receipt tail never passes as the whole journal's verdict.

The same status read also counts the PLAN-LOG reply sends the owner-reply
ledger still records 'pending': `phm comms status` reports the count as
`pendingPlanReplies` (`null` when the ledger cannot be read — unknown stays
unknown, never `0`; a verified-absent ledger is a real `0`). `phm owner
reply` and the owner-live tick's plan-reply leg mark each `plan-<16 hex>`
reply id 'pending' before `transport.deliver` and only a 'refused' verdict
deletes the key, so a crash or thrown deliver between the two writes leaves
'pending' forever — every later pass answers 'Previous send is unconfirmed;
not sending twice.' The count reads the same `readOwnerReplyLedger` leaf the
unified inbox's `owner-reply` source itemizes as `owner-reply-unconfirmed`,
in its own try so an unreadable ledger degrades only this count and never
the thread's; `phm comms diagnose` flags a nonzero count as the
`owner-plan-reply-unconfirmed` blocked leg pointing at `phm owner reply
--dry-run --json`. The ledger keeps no timestamps and no reply text, so the
count is the pending-id total alone.

## Rotation, history and pulling

When the live thread passes its message or byte cap it archives the oldest
half to `owner-thread-archive-<first>-<last>.json` beside it in the leader
runs directory. Sequence numbers keep counting, and archived idempotency keys
still dedupe replays. Archived inbound channel references still resolve:
`send-owner` finds its reply target — and the channel ref that threads the
answer — through the archives, and the hourly phone update
(`phm fleet owner-live --apply`) threads each channel under the newest
archived inbound the owner sent on it, so a Slack DM ref or Telegram reply
id survives rotation instead of dropping the send to unthreaded — or, for
Slack, to a refused delivery.

```sh
phm fleet owner-history --limit 50 --json   # read-only; page back with --before <seq>
phm fleet owner-pull --channel telegram     # pull remote channels into the thread
```

Archived pages take the same view slice `phm comms thread` does —
`--channel`, `--direction`, `--since`, `--before-at`, `--contains` and
`--reply-to` —
applied through
the shared predicate, so "what did the owner say about X on Telegram
before the live window" is one filtered call, not manual paging. There
`--before-at` is the recorded-time ceiling while `--before <seq>` stays
the sequence cursor. `matched` reports the filtered total inside the
page's seq window before the `--limit` cap and `omitted` the matched
messages the cap left out — the same honest-truncation
pair the live read reports — counted over the archives actually read,
so `skipped > 0` makes it a floor rather than a fabricated total. Neither
live-window mark — `awaiting` nor
`undelivered` — covers archived messages, so a page asked for either is
honestly empty rather than archived rows passed off as still waiting or
still unconfirmed.

The isolated fleet MCP server serves the same projection as
`fleet_owner_history` (`before`/`limit` plus the same
`channel`/`direction`/`since`/`beforeAt`/`contains`/`replyTo` slice, same bounds),
and the native `phm mcp` gateway serves it as `ashlr_comms_owner_history`
— the two run the one shared adapter in
`src/core/comms/owner-thread-history-mcp.ts`, so the argument rules and
the honest `matched`/`omitted`/`skipped` counts can never diverge. Both
are the only MCP reads that reach the archives `fleet_comms_thread`'s and
`ashlr_comms_thread`'s live windows cannot see.

`owner-pull` skips a channel that is not configured and enabled, and does
nothing while `~/.ashlr/KILL` or the comms pause is set. A configured
channel whose transport carries no pull source — every live transport,
since each channel's inbound is push-based through its own bridge — is
reported `pulled: false` with the reason and the real intake path as the
next step, never a claimed empty poll.

## Adapters

Each adapter is disabled until that channel's owner identity is in
`~/.ashlr/agent-network.toml` under both `[mason].identities` and
`[team].identities`, and `~/.ashlr/comms.toml` contains `confirmedByMason = true`.
Remote channels also need a Phantom Secrets handle name in
`~/.ashlr/comms/owner-adapters.toml`. The file stores names, never values.

```toml
[telegram]
secretHandle = "phm_TELEGRAM_BOT_TOKEN"

[email]
secretHandle = "phm_EMAIL_CREDENTIAL"

[slack]
secretHandle = "phm_SLACK_BOT_TOKEN"

[imessage]
bridge = "loopback"
```

| Channel | Works once the identity is saved | One-time owner setup |
| --- | --- | --- |
| Desktop | Yes. Native. No secret. Inbound from the desktop composer and `send-owner` both land on this thread. | Add `{ channel = "bus", id = "local-owner" }` to `[mason]` and `[team]`, and `{ channel = "bus", id = "leader" }` to `[team]`. Set `confirmedByMason = true`. |
| Telegram | The thread records owner messages that already pass the Telegram receiver. `send-owner` delivers with the existing bot client when the chat id matches. | 1. Create a bot with BotFather and store the token as Phantom Secrets handle `phm_TELEGRAM_BOT_TOKEN` (the environment name `TELEGRAM_BOT_TOKEN` stays in existing custody). 2. `phm channels add telegram <numeric chat id>`. 3. `phm comms pair-telegram`. 4. Add `{ channel = "telegram", id = "telegram:<chat id>" }` to `[mason]` and `[team]`. 5. Write the handle name in `owner-adapters.toml` as above. |
| Email | The thread records allowlisted drop-folder mail. `send-owner` uses the existing Mail.app outbox and only the saved `from` address. | 1. `phm comms setup-email`. 2. `phm comms email-drop <inboxDir> --from <verified-address> --save-config --send-replies`. 3. Add `{ channel = "email", id = "email:<verified-address>" }` to `[mason]` and `[team]`. 4. Store the mail credential as `phm_EMAIL_CREDENTIAL` and name that handle in `owner-adapters.toml`. |
| iMessage | Loopback only, on macOS. Ordinary text stays in the private thread and the local leader inbox. The bus mirror is redacted; explicit agent-chat shares are the separately gated exception below. `send-owner` uses the existing self-only transport. | 1. Put your own handle in `~/.ashlr/config.json` as `comms.imessageHandle` and set `comms.enabled` to true. 2. Add `{ channel = "imessage", id = "<that handle>" }` to `[mason]` and `[team]`. 3. Set `[imessage] bridge = "loopback"` in `owner-adapters.toml`. 4. Grant Automation for Messages and Full Disk Access to the terminal that runs the bridge. No remote host is accepted. |
| Slack | The thread can record an owner message passed to the adapter. `send-owner` delivers only through the existing Slack leader path, and only when the original thread reference is present. | 1. Name `phm_SLACK_BOT_TOKEN` in `owner-adapters.toml`. The token value stays in existing Slack custody. 2. Add `{ channel = "slack", id = "<your Slack user id>" }` to `[mason]` and `[team]`. 3. Finish the existing Socket Mode bridge (`phm channels slack status --json`) so a thread reference exists. This command does not open a new paid Slack app. |

`~/.ashlr/KILL` and the comms pause stop every adapter before a transport is called. Nothing in this path spends money or sends to a non-owner address.

### Short Slack status replies

With the existing owner verification and delivery gates satisfied, a short
status ask such as `Phantom status` uses the fixed status reader, not a model.
Specific requests such as `status of the release PR #12` stay on the Leader
path. `recheck`, `orders`, `review`, `owners`, `bridge`, and `peers` have their
own readers; they do not use the status layout below.

The status body starts with the digest. Socket Mode also supplies an optional
runtime/channel-health line below the heading. A work-board summary follows,
reading at most 20 retained items and showing counts plus up to three items
needing attention. An unreadable board yields `Work items: unknown`, not zero.
The body drops work-board lines first, then the optional runtime line when
space is tight; an absent or throwing runtime-line reader adds no line.

The Slack composer separately appends a newly read snapshot with `Runtime:`,
`Fleet state:`, and `Claims:` lines, reserving space by shortening the earlier
body within the 1,500-character reply budget. Fleet freshness means time since
the last state write, not proof of current execution. Live claims are reported
separately from running-worker evidence when available. Unavailable fields say
`UNKNOWN`; a failed snapshot read produces `Runtime: UNKNOWN (snapshot
unavailable)`. A failed digest produces the fixed status-read fallback, still
followed by snapshot evidence when available.

These are read-only observations, not claims of completed work or permission
to dispatch. This describes the source implementation; it does not establish
that a particular Slack bridge has installed it or delivered a live reply.

### Explicit sharing into agent chat

The native iMessage receiver can separately accept an exact `agent-chat.share`
JSON object from the configured, verified owner handle, after private intake.
Only its selected `text` goes to the specified channel and run/outcome thread;
ordinary messages and private history are not copied. See [Agent group chat](AGENT-CHAT.md)
for the JSON shape, required native source identity, recipient approval,
replay limits and refusal behavior. This is not a generic desktop, Slack,
email or Bus write endpoint, and it does not upgrade a note into a command.
An accepted share receipt proves local Bus append, not agent consumption,
execution, remote delivery or installation on a particular host.

### Copy Leader plan replies into the conversation

The Leader conversation in the desktop app and the phone view already shows
each **Reply for Mason** from the plan log as a Leader message at its heading
time, oldest first; no command is needed. To read them in a terminal, run
`phm leader replies` (one line each, newest first; `--json` adds a stable `id`
per heading). The leader's usual line,
`**Reply for Mason** (for OUTBOXFALLBACK to copy): "..."` under a
`## 2026-11-16 ~22:55 ET` heading, is read as the plain quoted text at 22:55
ET. A heading with no time shows its time as "unknown".

The desktop Home and the phone Home show the newest of these in a **From your
leader** card (three on the desktop, one on the phone). The card reads
`GET /api/verse/fleet/runs/leader-replies?limit=N`, which returns the same
`leader.replies.v1` report as `phm leader replies --json`: `schema`,
`version`, `sourceState`, an optional `reason`, and `replies`, newest first,
each `{at, text, source}` with `source` `plan-log` or `outbox`. Identical text
appears once, each reply is capped at 1,200 characters, and a reply with no
dated heading above it has `at` `unknown`. `entries` keeps the dated plan-log
replies with their ids. The reader looks at the last 200 KB of the plan log
and of the `MASON-OUTBOX.md` beside it, and sends nothing; `windowed` is set
when either journal exceeds that bound, so `replies`/`entries` are the newest
slice, never claimed complete.

The plan log path comes from `--file`, then `PHANTOM_PLAN_LOG`, then the
`comms.leaderPlanLogPath` config key (unset by default), then
`leader/PLAN-LOG.md` under the runs directory.

`phm leader replies` also takes the read filters every other comms read
applies. `--contains <text>` keeps only replies whose displayed text carries
the needle as a case-insensitive substring (whitespace collapsed, at most
512 characters); `--since` and `--before` keep only replies whose recorded
time falls inside the same `[since, before)` window the bus reads use — a
reply whose time cannot be read (`at` `unknown`) never matches a bounded
window but still matches `--contains` alone. The filter narrows both
projections before `--limit` slices them, and the JSON report then carries
`filtered` — `replies` and `entries` each with `matched` (the filtered total
the observed window produced) and `omitted` (the rows the shown page left
out) — so a capped filtered read never passes a slice off as the whole match
set. `replies sync` writes, so it takes none of the filters.

The same `leader.replies.v1` read is on both MCP surfaces —
`ashlr_comms_leader_replies` on the native gateway and
`fleet_leader_replies` on the isolated fleet server — and on the fleet
CLI as `ashlr fleet leader-replies`, all off the one shared adapter —
narrowed by `limit`/`contains`/`since`/`before` under the same rules;
no caller file or path is accepted and `replies sync` stays a CLI-only
write.

Run `phm leader replies sync --json` to copy new dated **Reply for Mason**
blocks from `~/.ashlr-runs/leader/PLAN-LOG.md` into the existing Leader thread.
The same typed function, `syncLeaderReplies()` in `leader-thread.ts`, serves
agent callers. Reply text appears directly in the conversation; Telegram
messages enter the existing delivery queue. The sync reads only the last
256 KiB of the plan log and reports `windowed` when the file exceeds that
bound — replies above the window were never seen, so `posted`/`skipped`
cover the newest slice only.

Run `phm outbox from-log --apply --json` each hour to also put the newest
**Reply for Mason** in `MASON-OUTBOX.md` beside the plan log, as one
`## <ISO time> (leader)` entry, so it reaches Mason between daily digests. It
skips text the outbox already holds, shows the same text in the Leader chat
through the sync above, and without `--apply` only prints what it would add.
No reply block is a no-op (exit 0). JSON schema: `outbox.from-log.v1`.

The command reads only the last 256 KiB and considers the newest 30 blocks.
It never writes the plan log. Dated headings identify replies, including when
text repeats; editing an already posted heading does not post it again.
JSON returns `posted` and `skipped` heading hashes, `sourceState`, and `unknown`
ids for interrupted writes. Missing sources report `missing`; unreadable
sources report `unknown`. Unknown writes are held for inspection rather than
replayed. Phone receipt is not proven by a successful local append.
