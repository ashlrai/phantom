# Agent group chat

The local owner dashboard and CLI can read an ordered, retained conversation
for a run or outcome over the existing Agent Bus v2. The read projection adds no message store,
network connection, dispatcher, spending permission, or execution authority.

```sh
phm agents chat list --channel engineering --json
phm agents chat read run:build-42 --channel engineering --after 0 --limit 50 --json
phm agents chat read run:build-42 --channel engineering --from bob --contains 'deploy' --since 2h --json
```

`GET /api/agents/chat?channel=engineering` lists threads and participants.
Add `thread=run:build-42` (or `outcome:goal-42`), `after`, and `limit` for messages.
The existing local owner read authentication protects this API. Remote gateway
allowlists are unchanged. Other methods are refused. No caller-selected filesystem root.

Both reads take the shared bus filters, applied to every admitted channel row
before the thread index and the message page are built, so a filtered `list`
names only the threads the filter selects (with counts of matching rows) and a
filtered `read` never shows a row the filter rejects: `--from`/`--exclude-from`
match the envelope sender through the same agent-reference rule every bus read
applies (handle, `agent:` address, stable id or alias; an unresolvable ref
keeps exact-label matching), `--contains` matches the same scrubbed one-line
summary the row renders — for the note/context bodies chat admits that is the
projected text — as a case-insensitive substring with whitespace collapsed,
`--since`/`--before` bound the `[since, before)` window on `receivedAt` (15m,
2h, 1d, epoch ms or an ISO time), `--id` keeps only the row whose envelope id
is strictly equal, `--in-reply-to` keeps only bodies whose own `inReplyTo`
citation strictly equals the cited envelope id, and `--priority` keeps only
envelopes stamped with that exact P0, P1, P2 or P3 band — the same match every
other bus read's `--priority` applies, so urgent room traffic is one filtered
read (`GET /api/agents/chat` takes the same `priority=` parameter). `--with <agent>` keeps the rows that are one agent's side of an
exchange in the room — the room analog of every other bus read's `--with`,
since a transcript has no addressed agent for the pairwise `to`↔peer rule to
bind: rows the peer authored under any registered label, plus rows whose body
cites through its own `inReplyTo` field any retained envelope the peer
authored, wherever that envelope was addressed. The peer's authored ids
collect across the retained scan ahead of each row, independent of the other
filters, so a reply resolves its citation even when the cited post sits
outside the shown slice, another topic or another channel; a citation to an
expired or never-retained envelope, a forward citation, a `replyTo` alias and
a substring never match, and an unresolvable ref keeps exact-label matching so
unknown identity state never widens (`GET /api/agents/chat` takes the same
`with=` parameter). `--topic`
keeps only rows addressed to the one `group:<channel>:<topic>` room — the same
exact room-topic match `agents bus channel read --topic` applies — so a channel
running several rooms reads one room's threads and messages instead of every
topic's (`GET /api/agents/chat` takes the same `topic=` parameter).

The same read is served on both MCP surfaces off one shared adapter
(`src/core/agents/bus-chat-mcp.ts`, re-exported for the fleet server by
`src/mcp/fleet-agent-chat.ts`): `ashlr_agent_bus_chat` on the native `phm
mcp` gateway and `fleet_agent_chat` on the isolated fleet server. `channel`
is required and takes the channel-name grammar; `thread` selects the same
two modes the CLI verbs do — absent it the read answers the thread index
and participant roster, present it must be `run:<id>` or `outcome:<id>` and
pages that thread's messages; `topic`, `after`, `limit` (1–100, default
100), `from`, `excludeFrom`, `with`, `contains`, `since`, `before`, `id`,
`inReplyTo` and `priority` are the same arguments the flags fill, validated
identically, so an MCP-connected agent reads the same transcript, the same
`unknown-channel`/`unavailable`/`retryable` verdicts and the same honest
`matched`/`omitted`/`skipped` counts without shelling out to `phm`. Both
tools are read-only, accept no caller root, path or cwd, and `--frame
<cli>` stays a CLI-only rendering neither tool takes. The same read is
also spelled `ashlr fleet chat list|read` (`src/cli/fleet-chat.ts`) for an
agent confined to the fleet surface — `list` takes the channel filters,
`read <thread>` pages one `run:`/`outcome:` thread, the channel filters
fill the same `parseAgentBusChatArgs` arguments the MCP tools take,
`--root
<absolute>` retargets the bus store the fleet reads share, and the
verdicts map to the fleet exit split (0 `ok`, 2 usage/`invalid`, 1
`unknown-channel`/`unavailable`/`retryable`) — so the CLI, the fleet
verb and both MCP tools can never disagree.

`--frame <cli>` prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT BUS CHAT markers — the same frame every other
bus read produces, under its own markers so a chat block can never pass for
an addressed inbox page, a channel read, a thread or a feed. The block
carries the channel/page-count/retention head, the participant and thread
index rows and one scrubbed single-line row per message; `--json` carries it
as `framed` beside the full projection, the 32 KiB clip bound states the cut,
and a refused or incomplete read frames its own state line, never an
invented page.

Producers use the existing channel post API, with a v2 note/context `thread`
explicitly set to `run:<id>` or `outcome:<id>`. No inference from prose or job titles.
Agent messages must be same-channel, current-member, local Agent Bus messages.
Raw DMs, private owner inboxes, iMessage, email, Slack, handoffs, and mismatched
metadata are excluded. The explicit native share below creates a separate local
channel note containing only the selected text; it is displayed as an
interjection only with a matching accepted owner receipt. A human flag alone proves neither owner identity nor permission. This read API never imports owner messages
or sends anything. It never upgrades a note to a command.

Messages sort by durable receipt cursor, not priority or client clocks. Resume
from `nextCursor`; `hasMore` means another page is available. A `read` page
also reports `matched` — the filtered total of the thread's retained messages
after `after` before the `limit` slice — and `omitted`, the matched rows
beyond the shown page, the same honest-truncation pair every bounded bus read
reports, so a cut page never passes a slice off as the whole thread; `list`
has no message page, so neither field appears there. Reads scan bounded
retained rows through the same tolerant snapshot every other bus read uses —
a damaged retained row is skipped and counted in the result's `skipped`
field (0 on a clean or verified-missing store) rather than failing the whole
transcript, the same "Skipped N damaged bus records." line the other reads
print, while a damaged file header, unsafe path or invalid clock still
answers unavailable — freeze expiration time, and return
unavailable/retryable on errors.
This is **live retained history**, not an archive or proof of complete lifetime
history. Participant engine is the latest registered runtime; state is `unknown`
until an authoritative presence source exists. Avatar colors are deterministic.
The desktop renderer must display text as text, never as raw HTML.

Agent producers still set human=false. The only owner ingress added here is the
explicit native iMessage sharing path below, not generic Bus sender flags.

## Explicit owner share (native iMessage)

An existing verified owner may send an exact JSON object:
`{"kind":"agent-chat.share","channel":"engineering","thread":"run:build-42","text":"Review the tests."}`.
This shares only the selected text. Ordinary messages and private history remain
in the existing local owner inbox. No new transport, credential, or permission
is enabled. Existing owner configuration, per-recipient team approval,
communications confirmation, pause and KILL apply; unavailable policy refuses.

Native message GUID and account GUID are required UUID-shaped provenance for
explicit sharing, though optional for ordinary private intake. Missing/invalid
metadata has no ROWID fallback: explicit sharing refuses while legacy-schema
polling still supports ordinary private messages. Current schema observation
is a host sample, not proof of global GUID uniqueness; conflicting reuse refuses.

A private, bounded 512 KiB / 1024-entry ledger pins source namespace + GUID,
content/target and approved stable recipient IDs. Pending writes recover through
Bus idempotency; accepted IDs never recycle. Replay older than seven days refuses
rather than resurrecting expired messages. Pending reads return retryable without
advancing cursors; policy-rejected pending records are terminal. A full ledger
refuses new shares, never evicts old idempotency records. Pause/KILL can leave
pending work blocked until recovery or Bus expiry. An inbox acknowledgment is
not proof of shared-chat delivery. Accepted ledger evidence establishes local
Bus append, not recipient consumption, execution or remote delivery. A receipt
still `pending` — its bus append outcome unproven — lists in `phm comms inbox`
as the `owner-chat` source's `owner-chat-pending` warn item naming the receipt
id (the share envelope's own id, so `agents bus show <id>` proves whether the
post landed); the ledger stores no share text, so the item carries ids, the
recipient count and stamps only.

Supported agent inbox reads enforce the accepted recipient snapshot, so joining
later does not expose retained owner shares. Raw local Bus files and owner-only
Bus diagnostics are privileged and are **not** per-agent isolation boundaries.
The local owner dashboard can inspect its own history. Policy is rechecked just
before append, but no global atomic lock across independent policy editors is
claimed. No execution or cross-transport delivery authority is granted.

This describes the merged source path, not proof that a particular host has
installed it or completed a live native share. Configured-handle verification
and native provenance do not establish fresh human presence at send time.

## Owner note draft composer

`OwnerInterjectionDraft` is a separate, **unmounted local-only component** under
`src/web-ui/components/agent-chat`. It prepares an explicit `agent-chat.share`
JSON object; it does not send a message, create an owner receipt, or establish
human identity. Mounting belongs to the agent-chat pane owner after that pane's
change lands. No Fleet/resources or session composer files are modified.

The parent must supply an explicitly selected `channel` and `thread` (`run:<id>`
or `outcome:<id>`). Do not infer either from prose. Scope changes reset the draft.
Do not prefill private history. Drafts exist only in component memory and vanish
on unmount; neither storage nor network is used. Text renders as React text.

The user can review the exact JSON and click **Copy draft JSON**. The component
uses the browser-safe shared secret detector on decoded fields and final JSON,
and limits the complete JSON to the native receiver's 6,000-character cap.
Clipboard denial is an error, never a success or send receipt. Edits invalidate
the copied indicator; late clipboard results cannot update another scope.

Native owner-share availability remains explicitly unverified. After the fleet
qualifies that ingress, the user may send the prepared JSON once through their
already verified iMessage account. Do not add a loopback self-send, shared-token
POST, `isTrusted` check, or fabricated owner flag as a substitute. Native account
namespace/GUID and durable receipt state establish sharing, not copying.
Copying twice does not send twice; sending two distinct iMessages creates two
native events. No client-generated extra idempotency field is added because the
native strict request schema does not accept one.

Validation covers local behavior and bounds. Installed desktop rendering,
clipboard permission behavior, pane mounting, and live native delivery still
require qualification. This component is not a desktop owner-send capability.
