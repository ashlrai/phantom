/**
 * RQ-SWE3-COMMS-DEPTH-1: the unified comms inbox — one prioritized view over
 * every pending comms item, each carrying the deep-link command that acts on it.
 *
 *   readUnifiedInbox(opts) — aggregates seventy-seven local, read-only sources:
 *
 *   needs-you   NEEDS-MASON.md ledger lines still unresolved
 *               (`phm fleet needs`), classified by the same
 *               `classifyNeedsYou` verdict `phm needs-you` reports: only a
 *               hard-limit item (secrets, money, an outside send, destroyed
 *               data, a sign-in, or unclear wording) blocks Mason; an auto
 *               item is ordinary work the fleet clears with
 *               `phm needs-you resolve --auto`, so it lists non-blocking
 *               with that verb as its first act. Act:
 *               `phm fleet needs-resolve`.
 *   needs-you-delivery  recorded needs-you answers whose planner-inbox relay
 *               is not confirmed — the delivery side of needs-you, the same
 *               `readNeedsMasonReplyDeliveries` read `phm fleet needs`
 *               reports as `replyDeliveries`. A resolved item leaves every
 *               open-item list, so a failed or unrecorded append would be
 *               invisible here without this source; each pending receipt
 *               lists as a warn whose retry is resolving the same id again
 *               (the recorded reply is reused, never re-asked), and each
 *               receipt that failed validation lists as unreadable — its
 *               delivery state stays unknown, never delivered. Act:
 *               `phm fleet needs-resolve`, `phm fleet needs`.
 *   imessage    unanswered allowlisted teammate texts in teammates.jsonl
 *               (`phm fleet teammate-texts`), act: mark answered or claim the
 *               mirrored bus envelope `imessage-teammate-<rowid>`. The store
 *               read covers only the newest STORE_READ_BYTES tail, so a
 *               `windowed` read reports 'degraded' with the texts it did
 *               find — pending stays the observed floor, never a complete
 *               count passed off as fact. The same store's per-teammate
 *               reply-gap rollup (`teammateReplyGapFromInbox`, the verdict
 *               `phm comms status` reports as `replyGap`) adds one warn
 *               `teammate-reply-late` item per teammate whose oldest
 *               unanswered text crosses the shared late threshold — `ok`
 *               and unproven `unknown` rows never list, so the rollup can
 *               never invent an all-clear the bounded read cannot prove.
 *   teammate-tasks  unsettled Dot/Instinct teammate tasks in the
 *               `imessage.teammate-tasks.v1` ledger (`phm fleet
 *               imessage-tasks list`) — queued, sending, pending, replied
 *               and expired rows the drain still owes work on; cancelled
 *               and settled rows never list. A replied task's RESULT text
 *               stays under this source rather than listing twice, so one
 *               pending thing is one item. Act: `phm fleet
 *               imessage-tasks dispatch --apply`.
 *   imessage-patches  chunked PATCH transfers from the personal Codex dot
 *               that ended without a verified artifact — `expired` (still
 *               open past the six-hour TTL) or `rejected` (conflict,
 *               hash-mismatch, oversize, corrupt-state) receipts under
 *               `<imessageStateDir>/patches/`, through the same bounded
 *               newest-64 `readPatchReceipts` scan the findings bridge
 *               announces verified artifacts from. A verified receipt posts
 *               `imessage-patch-<id>` to `teammate.findings` and lists
 *               through the bus sources; every other outcome is
 *               announced-past by design, so without this source the
 *               dot's work product fails to arrive and no surface says
 *               so. Each lists once as a warn `patch-transfer-failed`
 *               naming the transfer id, hashed sender, reason and declared
 *               parts, `since` the completion time and `expiresAt` the end
 *               of the same seven-day freshness window the announce path
 *               applies — an older receipt is history, not pending work.
 *               `missing` is a verified-absent patches dir, `degraded` a
 *               partially readable receipt set or a full scan window that
 *               may hide older receipts — pending counts only the items
 *               found, never a fabricated total. Act: `phm fleet
 *               teammate-texts`, `phm comms inbox --source imessage-patches
 *               --json`.
 *   teammate-findings  what the teammate-findings mirror still owes the
 *               `teammate.findings` bus topic — `readFindingsBridgePending`
 *               joins the durable `findings-bridge.json` watermark against
 *               the same bounded teammate-inbox and patch-receipt reads the
 *               pass uses, filtered by the pass's own postable checks, so
 *               the owed set is exactly what the next pass would post. Each
 *               owed row lists once as an info `teammate-finding-owed` —
 *               the finding is queued for the automatic bridge, not
 *               failed — with `since` the recorded time and `expiresAt` the
 *               end of the seven-day freshness window after which the pass
 *               refuses the row forever; each owed verified-patch
 *               announcement lists as info `teammate-patch-owed` on the same
 *               window. A corrupt watermark — every pass reports
 *               'unavailable' until the file is repaired — lists one warn
 *               `teammate-findings-unreadable`, since no owed set can be
 *               proven. Degraded legs or tail-windowed reads report
 *               'degraded' — the proven items still list, never a partial
 *               owed set passed off as whole. Act: `phm imessage poll
 *               --apply --json`, `phm comms inbox --source
 *               teammate-findings --json`.
 *   owner-thread  live inbound owner-thread messages no recorded outbound
 *               reply cites (`phm comms thread`), the same awaiting-reply mark
 *               `comms status` counts, act: `phm comms send-owner --reply-to`.
 *   owner-delivery  recorded owner-thread replies whose fanout is not fully
 *               delivered — the delivery side of the awaiting-reply mark,
 *               which counts a reply answered even when every channel
 *               refused it (`readOwnerUndeliveredReplies`, the same read
 *               `comms status` counts as `undeliveredReplies`). A destination
 *               the thread's sent-mark or the latest receipt cannot confirm
 *               lists as failed, pending or unknown — never delivered — and
 *               resending the same text under the reply's own key and the
 *               answered inbound's key (`--reply-to`, `--idempotency-key`)
 *               retries only the unconfirmed destinations. The receipt
 *               journal read behind the fold is a bounded tail, so its
 *               `receiptsCoverage` rides along: on a truncated window or
 *               skipped damaged rows a listed destination's 'delivered'
 *               receipt may sit outside the window — the item set rests on
 *               partial evidence and the source reports 'degraded', never
 *               a complete verdict. Act:
 *               `phm comms thread`, `phm comms send-owner --reply-to`.
 *   owner-reply  PLAN-LOG reply sends the owner-reply ledger still records
 *               'pending' — `<runsDir>/leader/owner-reply.json`, the
 *               per-entry send state `phm owner reply` and the owner-live
 *               tick's plan-reply leg write under the `plan-<16 hex>`
 *               reply ids `planReplyId` derives from each PLAN-LOG
 *               heading (`readOwnerReplyLedger`, split into its own leaf
 *               for the Tier-1 closure like `owner-pair-pending`). The
 *               send marks 'pending' before `transport.deliver` and only a
 *               'refused' verdict deletes the key, so a crash or thrown
 *               deliver between the writes leaves 'pending' forever —
 *               every later pass answers 'Previous send is unconfirmed;
 *               not sending twice.' and the iMessage may or may not have
 *               reached Mason. Each pending key lists once as a warn
 *               `owner-reply-unconfirmed` naming the reply through the
 *               same bounded plan-log read the sender uses — a scrubbed
 *               snippet and entry time when the read still holds it, an
 *               honest unresolved note when it does not; the ledger keeps
 *               no timestamps, so `since` stays null and `expiresAt` is
 *               always null. Act: `phm owner reply --dry-run --json`,
 *               `phm fleet owner-live --json`.
 *   owner-mirror  owner-thread messages whose bus mirror still owes a post —
 *               the `pendingMirror` keys `readOwnerCommsStatus` counts as
 *               `pendingMirrors` and `phm comms diagnose` flags as the
 *               `owner-mirror-debt` blocked leg, itemized through the same
 *               `readOwnerMirrorPending` read so the count and the list can
 *               never disagree. Every recorded thread message mirrors onto
 *               the local bus as a redacted `ot-<key>` envelope — the copy
 *               fleet agents read — and a transient post failure keeps the
 *               key until the next thread write's `flushPendingMirrors`
 *               retries it, so until then the owner traffic is invisible to
 *               every bus-only read even though the thread records it fine.
 *               Each live message lists once as a warn `owner-mirror-pending`
 *               naming channel, direction and scrubbed text, `since` the
 *               recorded time, `expiresAt` null — the retry has no deadline;
 *               acts `phm comms thread`, `phm comms status --json`, `phm
 *               agents bus status --json`. A key whose message already
 *               rotated to the archives resolves no live message — the next
 *               write drops that debt unposted — so it lists once as info,
 *               never a warn for work that cannot run. An unreadable thread
 *               is 'unavailable' — the debt set is unknown, never an empty
 *               list passed off as fact. Act: `phm comms thread`, `phm comms
 *               status --json`, `phm agents bus status --json`.
 *   owner-pair  a live iMessage owner-pairing wait — the one pairing text
 *               `phm owner pair imessage` or the owner-live self-tick sent
 *               to Mason's own handles is still inside its YES window
 *               (`readOwnerPairPending`, the same `comms/owner-pair.json`
 *               `phm owner pair status` reads, minus the handles — only the
 *               sent count ever leaves the store). Only Mason can finish it:
 *               the first own handle answering YES binds, anything else
 *               binds nothing. An expired window is a closed wait, not
 *               pending work; a bound owner makes any leftover record inert
 *               residue; a verified-absent state file is 'missing' and a
 *               file that cannot be read or parsed 'unavailable' — never an
 *               empty wait passed off as fact. `since` is the send time and
 *               `expiresAt` the real YES-window deadline. Act:
 *               `phm owner pair status`, `phm owner pair imessage` (a
 *               waiting pair is checked first, so re-running it after the
 *               YES finishes the binding).
 *   owner-chat  owner agent-chat share receipts still `pending` in the
 *               private `<busRoot>/owner-chat-receipts` ledger — the
 *               `agent-chat.share` iMessage path's own record of an
 *               explicit owner share whose bus append outcome is unproven
 *               (`readOwnerChatReceipts`, the same ledger `agents bus
 *               chat`, `agents bus inbox` and `work mine`'s inbox section
 *               consult for `agent-chat-owner` envelopes). A pending row
 *               means the share's `appendBusInbox` verdict was never
 *               confirmed: while it stays pending, every bus read that
 *               meets its envelope reports `retryable`, and when the
 *               envelope never landed the owner's share is invisible to
 *               the whole fleet — until now no pending-work surface named
 *               either state. Each pending receipt lists once as a warn
 *               `owner-chat-pending` carrying its receipt id — which is
 *               the share envelope's own id, so `agents bus show <id>`
 *               proves whether the post landed — `since` the receipt
 *               time and `expiresAt` null: the ledger keeps no deadline,
 *               the row resolves on redelivery, recovery or a terminal
 *               policy verdict, never a guessed one. `accepted` and
 *               `rejected` rows are settled history, never pending work.
 *               The ledger stores ids, recipient identity ids, digests
 *               and stamps only — never share text — so items name the
 *               receipt id, the recipient count and the times, nothing
 *               else. A verified-absent ledger is 'missing'; one the
 *               strict schema read refuses is 'unavailable' — the pending
 *               set is unknown, never an empty list passed off as fact.
 *               Act: `phm agents bus show <id>`, `phm agents bus chat
 *               read`, `phm agents bus status --json`.
 *   channel-mirror  accepted channel-receiver receipts whose bus mirror
 *               still owes a post — the `mirror.pending` rows of the
 *               shared `<runsDir>/channel-receipts/receipts.json` every
 *               durable `createChannelReceiver` sink writes, read through
 *               `readChannelReceipts` under the identical row contract
 *               the store transaction enforces, so the list and the
 *               dedupe verdict can never disagree. Every accepted receipt
 *               mirrors its envelope onto the agent bus as the
 *               `mason`→`leaders` P0 interjection fleet agents read; a
 *               failed or timed-out post keeps `pending: true` until an
 *               exact-tuple duplicate inside the ten-minute dedupe
 *               window republishes it — after the window the receipt can
 *               never retry, and a legacy receipt without `envelopeDigest`
 *               can never prove the tuple at all — so until then (or
 *               forever) the message sits in MASON-INBOX.md but stays
 *               invisible to every bus-only read. Each pending receipt
 *               lists once as `channel-mirror-pending`, warn while an
 *               identical resend can still republish it — `since` the
 *               receipt time, `expiresAt` the real dedupe-window deadline
 *               — and info once no retry remains, never a warn for work
 *               that cannot run. The store keeps hashes, times and
 *               channel names only — never bodies or senders — so items
 *               name the channel and times, nothing else. A
 *               verified-absent receipts file is 'missing'; a file the
 *               transaction would refuse is 'unavailable' — the pending
 *               set is unknown, never an empty list passed off as fact.
 *               Act: `phm comms inbox read`, `phm agents bus status --json`.
 *   inbox-acks  MASON-INBOX.md entries still owed a channel ack — the
 *               `pending` rows of the same bounded read `phm fleet
 *               inbox-acks` serves (the 256 KiB inbox tail, the
 *               `queue/inbox-acks.jsonl` ledger and the MASON-OUTBOX/
 *               PLAN-LOG reply journals, shared through `readInboxAcks`
 *               so the two surfaces can never disagree): a recorded Mason
 *               message whose planner "Got it" ack has no ledger row and
 *               no answering leader reply. Until the next planner ack
 *               pass — or `phm fleet inbox-acks --flush` — Mason has no
 *               confirmation his message landed. Entries the ledger
 *               already settled (`acked`, `skipped`) or that no channel
 *               can carry (`no-channel`) are recorded decisions, never
 *               pending work, and never list. Warn, non-blocking — the
 *               act is agent-side. `since` is the entry's recorded
 *               timestamp, `expiresAt` null — an owed ack waits for the
 *               next pass, never a guessed deadline. Coverage is the same
 *               bounded tail `fleet inbox-acks` reads: an absent inbox is
 *               'missing' (verified: nothing recorded, nothing owed); an
 *               unreadable inbox or ack ledger 'unavailable' — pending is
 *               unknown, never an empty ack state passed off as fact; a
 *               partially readable reply journal 'degraded' — pending rows
 *               may include entries a leader reply already answered, so
 *               the set is an upper bound. Act: `phm fleet inbox-acks
 *               --flush`, `phm fleet inbox-acks`, `phm comms inbox read`.
 *   imessage-ack-sends  failed owner acknowledgement attempts from the
 *               bounded iMessage send journal. Warnings expire seven days
 *               after the recorded attempt. The source reports partial
 *               coverage when older bytes or malformed rows were skipped.
 *               Act: `phm imessage doctor`, `phm fleet imessage-acks`.
 *   drafts      outbound email drafts still pending approval
 *               (`phm drafts list --status pending`), act: show/approve/reject —
 *               plus pending Comms-agent reply drafts that have no cos mirror
 *               (every non-email transport, or an email mirror that failed to
 *               write; a mirrored copy already lists through the cos draft, so
 *               one pending reply is one item), act: `phm comms-agent drafts`.
 *   comms-mail  mail in the Comms agent's inbox (`<runsDir>/comms-agent/
 *               inbox.json`, the document `phm comms-agent run` triages)
 *               that no reply-draft record covers — kept mail still
 *               awaiting a pass, plus mail whose send the policy refused
 *               and mail no sender identity let the triage draft, the
 *               pending work `phm comms-agent status` counts as `inbox`
 *               depth but no item-level surface ever listed. A Comms
 *               draft — pending (the reply waits on the owner, already
 *               listed under `drafts`) or sent (the reply was delivered;
 *               archiving the row is the next pass's own bookkeeping) —
 *               covers its `messageId`, so one pending reply stays one
 *               item. `from` is a handle, so items carry the transport
 *               plus the scrubbed subject only — never `from`, body or
 *               labels; `since` is the feeder's optional `receivedAt`
 *               stamp when it parses as a date (the same stamp
 *               `phm comms-agent inbox --since`/`--before` windows on)
 *               and stays null when the message carries none or one that
 *               cannot be read as a time — unknown, never invented —
 *               while `expiresAt` stays null: pending mail carries no
 *               deadline. An unreadable or malformed inbox
 *               reports 'unavailable' — the pending set is unknown,
 *               never an empty inbox; an unreadable or partially readable
 *               drafts store (damaged rows skipped) degrades the read,
 *               coverage then unproven so every message lists rather than
 *               suppressing on a guess. Act:
 *               `phm comms-agent run`, `phm comms-agent drafts`.
 *   comms-agent the Comms role's standing-approvals send gate — the fixed
 *               owner file `phm comms-agent run`'s `executeSend` consults
 *               before every reply (`readOwnerApprovals`, the same read
 *               `commsStatus`'s `standingApprovals` verdict and
 *               `fleet_comms_agent_status` serve). A file present but not
 *               a trusted private owner file — malformed, a symlink, wrong
 *               mode, owner or file kind — makes `accepted` false and
 *               every send refuse, so pending replies pile up drafted
 *               while passes still complete; until now the only surface
 *               naming the cause was `phm comms-agent status`, a place an
 *               inbox reader had no reason to look. The verdict lists as
 *               one warn `comms-approvals` item naming the fixed reason
 *               code — never file contents, approval or owner handles —
 *               with `since`/`expiresAt` null: the file keeps no provable
 *               time and the gate waits for its repair, never a guessed
 *               deadline. A missing or ok file is the verified-open
 *               source: 'missing' grants nothing by design, so replies
 *               draft for the owner rather than send — the configured
 *               default, not a fault. A throwing read cannot prove the
 *               gate either way, so it degrades the source and lists the
 *               same kind one band down — the send path fails closed on
 *               an unreadable file exactly as on a refused one. Act:
 *               `phm comms-agent status`, `phm comms-agent drafts`.
 *   bus         live envelopes whose body the claim contract accepts
 *               (`isClaimableWork`: a `kind:'work'` body, or a protocol-v1
 *               transport `task` body) with no live claim row — an expired
 *               lease is free again and counts as unclaimed — act:
 *               `phm fleet bus-claim acquire`. A live
 *               coordination-table row on the envelope's `queue:<id>` key
 *               (resource, lane or board claims share the one table the
 *               message-id claim consults) also counts as held. The same
 *               section also lists open agent-bus v2 work-feed jobs (queued or
 *               rescheduled `work.post` announcements with at least one claim
 *               key not fully held), jobs the feed shows `blocked` or
 *               `failed`, jobs that declare no claim keys at all,
 *               `running`/`idle` announcements whose declared keys provably
 *               lost every live hold — stalled work only the announcer can
 *               move — and open jobs whose newest `work.result` reports a
 *               terminal `complete`/`failed` outcome newer than the last
 *               status move, which list as reported-outcome reconciliation
 *               citing the result receipt instead of claimable work — read
 *               through the same projection `phm agents bus work feed` serves —
 *               act: `phm agents bus claim acquire` — and, from the durable
 *               per-job work-status registry the same coordination table
 *               keeps (`agents bus work statuses`), the non-terminal rows
 *               whose `work.post` announcement has left the retained feed:
 *               the feed's own pending rules applied to the registry's last
 *               recorded status and claim keys — open rows with a free key
 *               claimable, all-held rows hidden, keyless rows unclaimable,
 *               provably unheld `running`/`idle` rows stalled, `blocked`/
 *               `failed` rows needing a decision — each `bus-status:` item
 *               titled by job id (the registry keeps no title, priority or
 *               deadline) with `phm agents bus work statuses --job` as its
 *               inspect act — and every live
 *               `worker-handoff` envelope (`isWorkerHandoffBody`, the exact
 *               contract `fleet handoff-receive`/`handoff-reply` accept), so a
 *               pending assignment surfaces here instead of only in
 *               `agents bus work mine` — act: `phm fleet handoff-receive`.
 *               Every envelope addressed to the transport dead-letter sink
 *               (`bus.dead-letter`, the router's delivery-failure report —
 *               docs/AGENT-BUS.md "Dead letters") lists too, as
 *               `bus-dead-letter`: the mail provably never arrived, so it is
 *               pending attention even though the conversations, messages
 *               and edges projections deliberately exclude it as "not agent
 *               mail" — act: `phm agents bus show`, `phm agents bus
 *               dead-letters`, `phm comms bus read --to bus.dead-letter`.
 *               Every live `forum.mention` envelope lists too, as
 *               `forum-mention`: the fleet forum's wake into the bus —
 *               the forum store keeps the post and its thread, so this
 *               envelope is the only bus-side trace that someone pulled
 *               the `to` addressee into a forum thread, and without the
 *               item a live mention is visible only inside the
 *               addressee's own inbox mail until the wake TTL lapses —
 *               the `forum` source's own `forum-mention` item then
 *               carries the durable post while this wake is suppressed
 *               there — act: `phm agents bus show`, `phm comms bus read
 *               --to <addressee>`.
 *               Every live P0/P1 envelope addressed to `all` lists too,
 *               as `bus-notice`: the fleet-ops broadcast band
 *               `node-bus-notices` already defines — the `meter-flat` /
 *               `waste-high` incidents and any future fleet alert —
 *               which no agent-addressed read can match (`all` is no
 *               agent's label or channel, and the mail projections
 *               exclude the fleet actor), so a P1 incident would
 *               otherwise be invisible here; P2 broadcast traffic (the
 *               `fleet-event` dispatch echo, `lane-released`) stays out
 *               as routine log volume, and feed-citing body kinds stay
 *               under the work-feed projection — act: `phm agents bus
 *               show`, `phm comms bus read --to all`.
 *               When the claims table itself
 *               cannot be read the section reports 'degraded' and still lists
 *               candidates rather than hiding possibly unclaimed work; a
 *               refused or unreadable feed degrades it the same way.
 *   mailbox     pending (unacked, unexpired) mail in the legacy `phm bus`
 *               mailbox store (`$ASHLR_HOME/bus-mailbox`, the records
 *               `phm bus inbox --to <label>` reads and `phm bus ack` clears)
 *               across EVERY recipient label — the fleet-wide read
 *               `BusMailbox.pendingAll` serves, where `work mine`'s mailbox
 *               section still needs the agent's labels ahead of time. The
 *               unified bus store never carried these records, so without
 *               this source leftover mail is invisible to the one pending
 *               view; each item keeps its own `to` label — the `--to`
 *               `phm bus inbox`/`ack` take — in the mailbox's own
 *               priority/acceptance/id drain order, with `since` the store
 *               acceptance time and `expiresAt` acceptance plus TTL. An
 *               absent store is 'missing' (verified empty); an unreadable
 *               one 'unavailable', never an empty list passed off as fact.
 *               Act: `phm bus inbox --to`, `phm bus ack`.
 *   context-replies  reply envelopes whose bus publication failed, durably
 *               spooled under `<busRoot>/context-replies` — the shared
 *               private directory `fleet context-deliver`, `fleet
 *               handoff-reply`, `fleet context-drain` and `fleet
 *               context-watch` use when `--spool-dir` is omitted, the same
 *               store `agents bus status`'s `contextReplies` section counts.
 *               Until now only those counts surfaced: a worker's exit report
 *               or a handoff reply that never landed had no item-level view,
 *               so a requester still waiting on it was invisible to this one
 *               pending list. Each deliverable record — strictly parsed,
 *               name-bound, still inside its reply TTL, the same set the
 *               drain would republish — lists one warn `context-reply` item
 *               naming the reply's route and a scrubbed body summary, with
 *               `since` the preparation stamp and `expiresAt` preparation
 *               plus the reply's own TTL — the real deadline delivery
 *               refuses 'expired' past; a P0 reply stays high like every
 *               other bus item. Expired records are residue no retry can
 *               deliver and corrupt files cannot be proven replies, so both
 *               stay counts, never items; a partial scan or a retention
 *               overflow degrades the source with `pending` a stated floor.
 *               An absent spool is 'missing' (no reply ever failed to
 *               publish); an unsafe or unreadable one 'unavailable', never
 *               an empty backlog passed off as fact. Acts:
 *               `phm fleet context-drain --json --apply`,
 *               `phm fleet context-drain --json` (the verb requires
 *               `--json`), `phm agents bus show <inReplyTo>`.
 *   board       pending work on the shared task board
 *               (`phm bus thread`/`task`/`board`, docs/BUS-THREADS.md)
 *               across EVERY peer — the fleet-wide read
 *               `BusBoard.pendingAll` serves, where `work mine`'s board
 *               section still needs the agent's labels and `phm bus board
 *               pending` one `--peer` at a time. Every unacknowledged
 *               delivery lists as board mail awaiting `thread ack` (`since`
 *               the recorded `createdAt`; the wire TTL bounds live
 *               observers only, so `expiresAt` stays null), and every task
 *               whose observed hold is not `held` lists — `open` claimable,
 *               `ambiguous` an expired claim record the claim path never
 *               auto-reclaims, `unknown` a hold the unreadable queue could
 *               not prove; tasks carry no timestamp, so `since`/`expiresAt`
 *               stay null. An absent board is 'missing' (verified empty —
 *               the read never creates the store a write would leave); an
 *               unreadable one 'unavailable'; an unreadable claim index or
 *               truncated item list degrades the source. Act:
 *               `phm bus thread pending|ack`, `phm bus task claim|list`,
 *               `phm bus board pending`.
 *   work-board  the coordination work board's (`fleet work-board`,
 *               `listWorkBoard` — the Nov12 `classifyWorkItem` projection
 *               `phm fleet work-board`, `fleet_work_board` and the cloud
 *               work-board route all serve) requests still needing a
 *               decision: every durable bus request envelope classified
 *               RECEIVED (no named owner or durable claim receipt yet),
 *               ASSIGNED (owned but its running evidence is stale or
 *               absent) or BLOCKED (a reply named what it waits on). Items
 *               the board shows RUNNING (fresh running evidence) or
 *               VERIFIED (proof of completion) are done or provably
 *               progressing and never list — this is the board's pending
 *               surface, not a second copy of the conversations or bus
 *               sources, which carry no ownership classification. An
 *               envelope the bus source already represents — claimable work,
 *               a worker handoff or a `work.post` feed announcement — stays
 *               under `bus`: one pending thing, one item. `since`
 *               is the request's recorded `receivedAt`; `expiresAt` stays
 *               null because a retained receipt has no deadline. An
 *               unreadable inbox scan is 'unavailable' with a null pending
 *               — never an empty board passed off as fact — and an
 *               unreadable claims or coordination table degrades the item
 *               evidence the same way the board itself reports it (owners
 *               stay unknown, never guessed). Items name the envelope id,
 *               channel, owner, claim receipt and missing-evidence list —
 *               never message bodies — and carry no provable job citation,
 *               so `--job` never matches. Severity is warn for RECEIVED and
 *               BLOCKED, info for ASSIGNED; all are agent coordination
 *               work, never Mason-blocking. Act: `phm fleet work-board
 *               --state <state>`, `phm fleet work-trace --id <id>`.
 *   conversations  agent-to-agent conversation threads still needing a
 *               person — the same `state:'waiting'` and `state:'blocked'`
 *               threads the one shared conversations projection computes,
 *               fleet-wide: a waiting thread names who must answer and how
 *               long it has waited — the unanswered ask or handoff itself,
 *               never the requester's own later posts, which no longer
 *               answer it — a blocked thread names who reported the
 *               block, who was told and how long it has stood. A thread
 *               whose pending request (or block report) is already a
 *               pending bus item (an
 *               unclaimed work envelope or a live worker-handoff) or whose
 *               `job:` thread the feed already lists stays under the bus
 *               source: one pending thing, one item. Act: `phm agents
 *               conversations`, `phm agents bus show`, `phm agents bus
 *               post --thread`.
 *   wakes       pending wake hints fleet-wide — the same `readAllWakes`
 *               projection `phm agents bus wakes --all` and `fleet_agent_wakes`
 *               serve, grouped by addressee so the bounded queue tail never
 *               floods the view with one item per hint. A wake is the bus's
 *               notification layer — "go read your inbox" — never pending
 *               work itself and never Mason-blocking, so items are warn and
 *               non-blocking; `since` is the newest hint's queue time and
 *               `expiresAt` stays null because a hint carries no deadline —
 *               it ages out of the bounded tail, unknown. Each addressee's
 *               `jobIds` are the jobs its hints provably cite (a claim-holder
 *               hint's `jobId` or a resolved referent's feed citation), so
 *               `--job` finds the hint under the same job it belongs to.
 *               Addressees group by resolved identity when the `to` label
 *               resolves through the registry and by the literal label
 *               otherwise, so unknown identity state never merges distinct
 *               addressees. An unreadable queue, registry, bus store or hold
 *               table is 'unavailable', never an empty page passed off as
 *               "no wakes". Act: `phm agents bus wakes`, `--all`.
 *   seats       bot seats whose projected handoff plan still has work to
 *               move — the same `planSeatHandoffs` read `phm bots handoffs`
 *               serves, so the inbox and that surface can never disagree —
 *               plus the seat handoff notices that never confirmed delivery,
 *               the same `readSeatHandoffNotices` ledger
 *               `applySeatHandoff` retries unconfirmed receipts from — on
 *               any seat, since notice debt is owed whether or not the seat
 *               is a work-handoff candidate. Only
 *               eligible seats (draining, or idle while still holding
 *               work or handoff history) with pending — not yet journaled —
 *               handoff records list under `seat-handoff`: a draining seat
 *               with nothing left to release is already on its way to idle,
 *               not pending work. A journaled record whose bus or owner
 *               notice stayed unconfirmed lists one warn `seat-notice` item
 *               per seat — `failed`, `halted`, `refused`, `unavailable`,
 *               `unknown` or never attempted — naming the owed channels and
 *               their last recorded statuses, because the next apply is what
 *               retries them and nothing else surfaces the
 *               debt. Seat handoffs are agent work, never Mason-blocking, so
 *               items are warn and non-blocking; `since` stays null on plan
 *               items because the plan's record timestamps are the read
 *               instant, not a real age, while a notice item takes `since`
 *               from the newest owed record's journaled `createdAt`.
 *               `expiresAt` stays null throughout — unknown, never
 *               invented. An empty roster with no notice debt is 'missing'
 *               (no seats configured); an unreadable roster, coordination
 *               table, node store, quota or notices read degrades the
 *               source with the proven side's items as a stated floor,
 *               both sides failing is 'unavailable', and a journal holding
 *               skipped rows degrades — never an empty plan or debt passed
 *               off as fact. Act: `phm bots handoff --seat`, `phm bots
 *               handoffs`.
 *   peer-dispatch  unpublished peer work results — the private
 *               `agentnet/work-dispatch.json` journal's `work.result`
 *               receipts whose latest recorded outcome was never confirmed
 *               sent to the proposing peer (`sent` trails `outcome`, or was
 *               never written — the same `sent !== outcome` rule
 *               `consumePeerWork`'s publish pass and the peer-bus admission
 *               check apply, so a peer cannot see a result the journal does
 *               not prove was published). The proposing peer waits on the
 *               bus for that result and no other surface lists the backlog —
 *               `peers dispatch` reports only the current feed page — so each
 *               receipt lists as a warn whose act is the
 *               `phm agentnet peers dispatch --apply` pass that publishes it.
 *               `since`/`expiresAt` stay null: the journal stamps receipt
 *               creation, not the last outcome move, so the pending age is
 *               unknown — never invented. `jobIds` carries the peer-announced
 *               job id, so `--job` finds the result under the same job it
 *               belongs to. An absent journal is 'missing' (dispatch never
 *               ran); an unreadable one 'unavailable', never an empty plan
 *               passed off as fact.
 *   peer-inbox  peer mail this host's live-enrolled callsigns are admitted
 *               to read — the same admission proofs `phm agentnet peers
 *               read` runs per session and the `peerInbox` section of
 *               `phm agents bus status` counts fleet-wide: a retained bus
 *               envelope counts when a live coordination-ledger row proves
 *               this host sent it to an enrolled callsign (id, target, send
 *               instant, 24h window and body digest all matching) or when
 *               the private dispatch journal proves this host published
 *               that work.result outcome to the addressed callsign. Until
 *               now the only surfaces were that bare count and the
 *               sessioned `peers read`, so admitted mail — a peer's
 *               question, review ask or task — was invisible to the one
 *               pending view. Each admitted envelope whose body the bus
 *               source does not already own (claimable work, a worker
 *               handoff or a `work.post`/`work.status`/`work.claim`/
 *               `work.release`/`wake` feed body — those pending things
 *               list under `bus`/`wakes`, one pending thing one item;
 *               `work.result` stays, since the feed reads it as job
 *               evidence and the peer-dispatch source lists only
 *               unpublished outcomes) lists as a warn `peer-message` naming the enrolled
 *               callsigns whose session admits it, the sender and a
 *               scrubbed body summary, with `since` the store receipt
 *               time and `expiresAt` the envelope's own TTL deadline;
 *               `jobIds` carries the body's own job citations. Act:
 *               `phm agentnet peers read --id`, `phm agents bus show`,
 *               `phm agentnet peers read`. An absent bindings file or bus
 *               store is 'missing' (no peer can hold admitted mail), an
 *               unreadable bindings, ledger, journal or bus store
 *               'unavailable' — an unreadable journal leaves work.result
 *               mail unprovable, so the total is unknown rather than a
 *               ledger-only undercount — and a bounded scan that could not
 *               cover every retained receipt degrades the source, pending
 *               a stated floor, never a complete count passed off as fact.
 *   session-handoff  open session-handoff checkpoints — the same
 *               `listSessionHandoffs` bounded journal scan
 *               `phm checkpoint handoff list`, `fleet_session_handoffs`,
 *               the bus-status probe's `sessionHandoffs` section and
 *               `work mine`'s `sessions` digest serve, so a checkpointed
 *               session waiting for a resume or failover pass lists beside
 *               seat handoffs and feed jobs instead of behind a third
 *               command. Each open journal lists one warn, non-blocking
 *               item — checkpointed work is agent work, never
 *               Mason-blocking — carrying the journal's job id as its
 *               `--job` citation, `since` the latest revision's recorded
 *               time and `expiresAt` the 24-hour resume bound
 *               `planSessionResume` refuses past; a pressure signal —
 *               rate-limit, quota-exhausted or a budget at its threshold,
 *               the same `handoffPressure` verdict `planSessionFailover`
 *               applies — marks the item for failover. Journals that fail
 *               validation or sit past the bounded scan could hide open
 *               checkpoints, so the read's `unreadable`/`truncated` flags
 *               degrade the source — pending stays a stated floor, never a
 *               complete count passed off as fact. An absent store is
 *               'missing' (no handoff was ever checkpointed); an
 *               uninspectable one 'unavailable'. Act:
 *               `phm checkpoint handoff show`, `phm checkpoint handoff list`.
 *   agent-sessions  resumable `agent-session.v1` sessions whose latest
 *               turn's queue job is BLOCKED — `rescheduling`, the one
 *               session status that is pending work: `phm sessions resume
 *               <id>` retries it. Until now the only surfaces were `phm
 *               sessions list|show`, which an agent had to already know to
 *               run, so a blocked turn accumulated invisibly beside the
 *               queue sources that see only the bare job, not the session
 *               wrapper that owns the retry. The read is
 *               `inspectAgentSessions` — the same fresh queue-observed
 *               fold `phm sessions list` applies, minus the log writes —
 *               so an externally replayed or finished turn never lists as
 *               pending; `running` turns are in flight and `idle`/
 *               `terminated` sessions owe nothing, so only `rescheduling`
 *               lists, one warn, non-blocking item per session — retrying
 *               blocked work is agent work, never Mason-blocking — with
 *               `since` the session log's last recorded time, `expiresAt`
 *               null (a blocked turn waits for resume, never a guessed
 *               deadline), the last turn's queue job id as its `--job`
 *               citation and acts `phm sessions resume <id>` /
 *               `phm sessions show <id>`. A session whose queue cannot be
 *               read keeps its last observed status and says so in the
 *               detail; session logs that fail to parse sit in the read's
 *               `errors` and any `queueError` could hide a rescheduling
 *               verdict, so either degrades the source — pending stays a
 *               stated floor, never a complete count passed off as fact.
 *               An absent store is 'missing' (no session was ever
 *               created); an untrustworthy one 'unavailable'. Act:
 *               `phm sessions resume`, `phm sessions show`.
 *   org-outbox  org.membership bus events the org plane still owes the bus —
 *               `<runsDir>/org/agents.json` ledger entries with
 *               `busDelivered:false`, the exact set `previewOrgOutbox`
 *               replays and `phm fleet org-sync --apply` posts (one event
 *               per distinct `(revision, role)` edit, stable id
 *               `org-<storeId>-<revision>-<roleId>`). Until the apply pass
 *               runs, the bus cannot see a staffing change the chart already
 *               recorded and `org-board` reports only a pending count, so
 *               each event lists as a warn whose acts are the org-sync apply
 *               and the org-board inspect. `since` is the ledger entry's
 *               recorded application time; `expiresAt` stays null — the
 *               event waits for the next sync pass, never a guessed deadline.
 *               The read applies `readAgentPlane`'s whole acceptance —
 *               absent store 'missing', any refusal 'unavailable' — and the
 *               store schema is mirrored locally for the Tier-1 closure, so
 *               this source and the org-sync/org-board reads can never
 *               disagree about whether the store is trustworthy.
 *   subagents   unsettled `subagent.v1` records — the held child plans
 *               `phm subagent spawn --apply` persists under
 *               `~/.ashlr/subagents/` awaiting the scoped-dispatch path
 *               their own `next_step` names. Until now the only surfaces
 *               were `phm subagent list --parent` and `phm subagent result
 *               <id>` — a parent had to be known before its children could
 *               be seen, so queued child work accumulated invisibly. Each
 *               `planned`/`held`/`running` record lists one warn,
 *               non-blocking item — spawning children is agent work, never
 *               Mason-blocking — with `since` the record's `created_at`,
 *               `expiresAt` null (a held record waits for dispatch wiring
 *               or a result record, never a guessed deadline), the record
 *               id as its item ref and acts `phm subagent result <id>` /
 *               `phm subagent list --parent <parent>`; `completed`,
 *               `failed` and `refused` records are settled decisions and
 *               never list. The record carries no task text and no provable
 *               job citation — `parent_id` is a session label, not a bus
 *               job — so items keep `jobIds` absent and `--job` never
 *               matches. The `subagent.v1` schema is mirrored locally for
 *               the Tier-1 closure (the same rule the org-outbox read
 *               follows); a record file that fails the mirror or sits past
 *               the bounded scan could hide a held plan, so `unreadable`/
 *               `truncated` degrade the source — pending stays a stated
 *               floor, never a complete count passed off as fact. An absent
 *               store is 'missing' (no child was ever planned); an
 *               uninspectable or non-private one 'unavailable'. Act:
 *               `phm subagent result`, `phm subagent list`.
 *   gmail       one item per inbox in the saved Gmail archive plan whose unread
 *               count is over its target (`phm fleet gmail-archive-plan`). A
 *               read of the saved plan only: no mail is read, moved or deleted.
 *   linkedin    unanswered LinkedIn messages saved as JSON files in the local
 *               drop folder `<runsDir>/comms/linkedin/inbox/` (see
 *               linkedin-drop.ts). Replies stay drafts (`phm drafts list
 *               --status pending`); nothing is sent from here.
 *   requests    live comms questions and approvals from the request queue
 *               (`~/.ashlr/comms/requests.jsonl`, the same store `phm comms
 *               status` counts): a sent one is the single outstanding slot
 *               Mason's numbered reply or button tap resolves, a pending
 *               one is queued behind it. Informational reports never await
 *               a reply and never list while live. `expiresAt` is the real
 *               TTL deadline `expireStaleRequests` applies — never
 *               invented. The store read covers only the newest
 *               STORE_READ_BYTES tail, so a `windowed` read reports
 *               'degraded' with the items it did find — pending stays the
 *               observed floor, never a complete count passed off as fact.
 *               The same source also lists `comms-request-undelivered`
 *               items: expired requests that provably never reached Mason —
 *               `status` 'expired' with no `sentAt` (only `markSent` and
 *               `markReportDelivered` stamp it, and both run only after the
 *               transport accepted the message), excluding `migration:`
 *               designed retirements, inside a seven-day freshness window
 *               on `expiredAt` — a request the transport rejected
 *               (`send failed N times`) or one that aged out still
 *               queued otherwise vanishes from every surface, since the
 *               live lists stop at 'pending'/'sent' and the improve
 *               backlog only catches the pattern once it recurs across
 *               days. `since` is the recorded `expiredAt`, `expiresAt` the
 *               end of the same freshness window, and severity follows the
 *               request type — a question or approval Mason never saw is
 *               worse than a missed report.
 *   email-outbox  `.reply.eml` artifacts the email send pass marked `stuck`
 *               in the reply outbox (`<runsDir>/queue/email-drop.json` →
 *               `outboxDir`, else the sibling of `inboxDir`) — interrupted
 *               send claims, oversized or unreadable files, malformed
 *               drafted rows. A stuck reply is a recorded delivery failure
 *               the owner is waiting on, so each lists as warn with the
 *               fixed reason and a `phm fleet email-outbox` deep link; a
 *               stuck artifact is never auto-resent. Entries carry no
 *               timestamp, so `since`/`expiresAt` stay null. Missing or
 *               invalid config, a missing outbox and an unreadable one keep
 *               their own source state — never an empty outbox passed off
 *               as fact.
 *   email-inbox  `*.eml` files still sitting in the email-drop inbox dir
 *               (`<runsDir>/queue/email-drop.json` → `inboxDir`) — inbound
 *               mail the drop pass has not recorded yet, the mirror of the
 *               email-outbox source on the receive side. A file leaves only
 *               when `runEmailDropOnce` moves it into `processedDir`, so a
 *               stalled cycle, a paused config or an unsafe folder leaves
 *               real pending comms invisible to every recorded-receipt
 *               source; each backlog lists as ONE warn item naming the real
 *               file count (filenames never leave the directory — they can
 *               carry addresses), `since` the newest entry's filesystem
 *               mtime — the last arrival on the pending set, never a parsed
 *               header — and `expiresAt` null. An other-writable inbox
 *               degrades the source state (the pass refuses the folder, so
 *               the files cannot move until permissions are fixed); a config
 *               with `enabled:false` only annotates the detail — polling is
 *               paused by owner choice while the files stay pending. Missing
 *               config or a missing inbox dir is 'missing'
 *               (verified empty — the pass treats it as an empty pass too);
 *               invalid config 'degraded'; a non-directory or unreadable
 *               inbox 'unavailable', never an empty listing passed off as
 *               fact. Act: `phm comms email-cycle`, `phm comms diagnose`.
 *   team-approvals  pending team approvals — access requests and
 *               consequential handoffs only an owner/admin can decide — from
 *               the team event log, the same `readTeamApprovals` section
 *               `phm approvals` and the desktop Approvals panel project,
 *               scoped to DEFAULT_TEAM like the bare command. The requested
 *               action is held until `phm team approve|deny` records the
 *               decision, so each lists as a blocking warn; the projection
 *               carries no timestamp, so `since`/`expiresAt` stay null. A
 *               throwing or refused read reports 'unavailable', never an
 *               empty approvals list passed off as fact.
 *   proposals  pending inbox proposals (`~/.ashlr/inbox`), the same
 *               `readPendingProposals` section — proposed outward actions
 *               that never auto-apply and wait on review. Info items
 *               deep-link `phm inbox show|approve|reject`; a partial capture
 *               can be rejected but never approved, so its acts drop
 *               `approve`. A truncated or incomplete read reports 'degraded'
 *               with the items it did find — never an empty list passed off
 *               as fact.
 *   slack      Slack requests whose local bus append failed — a
 *               pending-comms class no other source can see. The same
 *               `readSlackJournal` the `phm fleet slack-trace` and
 *               `phm channels slack status` projections read: a journaled
 *               `ingested` row with `bus: 'failed'` is an authenticated,
 *               validated Slack event whose bus append never landed (the
 *               exact condition the trace calls `bus-failed` — send
 *               receipts only bind replies for the other outcomes), so it
 *               has no bus envelope (the bus and conversations sources),
 *               no owner-thread record (`noteUnifiedOwner` runs only on
 *               durable ingest) and no claim — the journal is the only
 *               durable evidence. Posted, duplicate, legacy (`bus` absent)
 *               and ignored rows either have a durable envelope another
 *               source already lists or cannot be proven pending, so only
 *               failed appends list here. Rows carry ids and timestamps
 *               only — channel, thread and message ts, never text — with
 *               `since` the journal receive time and `expiresAt` null: the
 *               request is lost until re-ingested, never a guessed
 *               deadline. Repeated failed ingests of one message collapse
 *               to the newest row — one pending thing, one item. Source
 *               state is the journal read's own: `ok`, `missing` or
 *               `degraded`, never fabricated. Act: `phm fleet slack-trace`,
 *               `phm channels slack status`.
 *   slack-sends  outbound Slack sends still unconfirmed — send-store
 *               receipts the transport journaled as `attempted` and never
 *               proved. The same `readSlackSendReceipts` the
 *               `phm channels slack status` `uncertainSends` count and the
 *               `phm fleet slack-trace` reply binding read: an `attempted`
 *               receipt is a post whose outcome the transport could not
 *               prove, kept precisely so a later pass reconciles by
 *               history scan instead of risking a duplicate post — until
 *               that lands the recipient may never have seen the message,
 *               and every other surface reports only the count. Each
 *               unconfirmed send lists as a warn naming channel and thread
 *               ids only, never text; receipts keep no attempt timestamp,
 *               so `since`/`expiresAt` stay null — the send waits until
 *               reconciled, never a guessed deadline. Reconciliation is a
 *               bounded `phm channels slack run` pass, which re-drives the
 *               delivery and marks the receipt `sent` without reposting.
 *               `sent` receipts are proved deliveries and never list; a
 *               missing store is verified empty, a degraded one still lists
 *               the receipts it could read. Act: `phm channels slack
 *               status`, `phm fleet slack-trace`, `phm channels slack run`.
 *   slack-replies  Slack requests whose Leader reply the send-store
 *               binding cannot prove — the per-request verdicts `phm fleet
 *               slack-trace` reports, which until now no pending-work
 *               surface itemized: `slack` lists only bus-append failures,
 *               `slack-sends` only attempted outbound receipts,
 *               `leader-network` only the route journal's own intent
 *               flags and `channel-health` only an aggregate unanswered
 *               count, so an agent had to already know to run the trace
 *               verb and filter its rows to learn WHICH requests lack
 *               reply proof — and when `network-state.json` is missing or
 *               unreadable the leader-network source goes dark while the
 *               journal-plus-receipts binding still proves the verdicts.
 *               The same `readSlackRequestTrace` the trace verb serves
 *               joins the bounded journal and send-store reads through
 *               `bindSlackReplies`, so this source and that verb can
 *               never disagree: a journaled request carrying a reply
 *               identity (the `requestId` the journal writes only for a
 *               positive Leader route) whose exact reply key has no
 *               `sent` receipt lists as warn `slack-reply-unanswered`;
 *               one whose reply key is only `attempted` or whose stored
 *               evidence is inconsistent lists as warn
 *               `slack-reply-uncertain`. Rows without a reply identity —
 *               peer-path messages, legacy rows, requests never routed
 *               to the Leader — stay `unverified` in the trace and never
 *               list: they cannot be certified unanswered and the peer
 *               path owes no leader reply; `bus-failed` rows stay with
 *               the `slack` source and `answered` rows are proved
 *               deliveries. The route journal and this binding are
 *               independent evidence — a reply the send store later
 *               reconciles to `sent` reads answered here even while the
 *               route journal's `attempted` flag still stands. Items
 *               carry channel, thread and message ts only — never text —
 *               `since` the journal receive time and `expiresAt` null:
 *               the request waits for a proven reply or a reconcile,
 *               never a guessed deadline; repeated journal rows of one
 *               message collapse to the newest. Source state mirrors the
 *               trace's own reads — either store `degraded`, or an `ok`
 *               journal read whose bounded projection omitted valid
 *               stored rows, reports 'degraded' since pending is then a
 *               floor over the retained window; both stores `missing`
 *               reports 'missing'; a throwing seam reports 'unavailable'
 *               — never an empty list passed off as fact. Act: `phm fleet
 *               slack-trace`, `phm leader inbox`, `phm channels slack
 *               status`.
 *   slack-outbound  adverse outcomes in the Slack bridge's outbound
 *               observation journal — `<runs>/slack-bridge/outbound.jsonl`,
 *               the bounded append-only journal `recordSlackOutbound`
 *               writes one metadata-only row per `deliverSlackEnvelope`
 *               outcome and per claim-notice pass. Until now the only
 *               durable consumer was `phm improve`'s recurrence-gated
 *               backlog fold, so a refused or unproven send and a notice
 *               pass that keeps halting had no pending-work surface:
 *               `slack-sends` sees only send-store `attempted` receipts (a
 *               refusal that never reached the store leaves none) and the
 *               claim tick's health projection dies with the session.
 *               Each adverse class folds into one warn item per cell —
 *               delivery cells keyed by (status, reason, topic), pass
 *               cells by (status, reason) — over the trailing day only:
 *               'uncertain'/'refused' deliveries list as
 *               `slack-send-uncertain`/`slack-send-refused`, halted passes
 *               (board/ledger/bindings/prev-unavailable, error) as
 *               `slack-notice-halted` and completed passes with failed
 *               notices as `slack-notice-degraded`; 'sent'/'duplicate'
 *               deliveries, dry-run passes and clean completions are
 *               context, never items. Cells carry the outcome count, the
 *               distinct event count (re-driven sends collapse on the
 *               envelope id), the scrubbed reason and topic and the
 *               first/last seen ages; pass cells add summed
 *               planned/sent/failed/skipped tallies. `since` is the
 *               cell's newest adverse row, `expiresAt` null — an
 *               unproven send or halted pass waits for a reconcile,
 *               re-drive or healed store, never a guessed deadline.
 *               Source state is the read's own — `ok` reports 'healthy'
 *               unless `projectionOmitted` or damaged skipped rows make
 *               coverage a floor ('degraded'), 'missing' a verified-absent
 *               journal, 'degraded' the read's own partial state, a
 *               throwing seam 'unavailable' with pending null. Act: `phm
 *               channels slack status`, `phm channels slack run
 *               --seconds 60`, `phm fleet claim-notices --dry-run`.
 *   leader-delivery  Leader-thread messages whose Telegram delivery the
 *               drain can no longer finish — `failed` after its retries or
 *               `pending` past the 72 h offer window — from
 *               `readLeaderThreadUndelivered`, the read-only scan of the
 *               same thread log and delivery index `drainLeaderThread`
 *               drains (every listing path syncs memos first — a write —
 *               so the inbox reads the store directly). A stuck delivery
 *               means Mason may never have seen a memo, question, update or
 *               reply on his phone; until now only the comms cycle's
 *               one-line outcome for the newest memo and the Verse thread
 *               showed it. Each lists as a warn naming the message kind and
 *               state with a scrubbed text snippet, `since` the recorded
 *               post time and `expiresAt` null — a failed send waits for a
 *               decision, never a guessed deadline; fresh pending messages
 *               are the drain's own queue and never list. Source state is
 *               the read's own — `missing` a verified-absent thread,
 *               `degraded` a truncated log, `unavailable` an unreadable or
 *               malformed store — never an empty list passed off as fact.
 *               Act: `phm channels`, `phm comms cycle`, `phm comms send-owner`.
 *   leader-network  the leader network's durable route/digest state
 *               (`<runsDir>/leader/network-state.json`) through
 *               `readLeaderNetworkState` — the same bounded anchored read
 *               `readRouteReplyFacts` applies, never the locking
 *               `pending()` recovery pass. Verified owner requests fully
 *               ingested for the leader (inbox append and bus mirror
 *               proven, no delivered or attempted reply) list as warn
 *               `leader-request` items — the leader's own pending queue,
 *               invisible to the owner-thread source because network
 *               replies record to MASON-OUTBOX.md, never the thread store;
 *               a reply recorded whose delivery failed non-ambiguously
 *               stays in that queue (the network retries it) and the item
 *               says "awaiting retry", never "awaiting reply".
 *               A leader-bound route missing its inbox append or bus
 *               mirror — or any route whose bus publish never landed —
 *               lists as `leader-request-incomplete`: the request
 *               provably did not reach every store the leader reads. A
 *               reply or away-digest whose delivery attempt ended
 *               ambiguous (`attempted` without `delivered`/`sent`) lists
 *               as `leader-reply-unconfirmed`/`leader-digest-unconfirmed`:
 *               the network never retries an ambiguous attempt —
 *               "reconcile before retry" — so the owner may never have
 *               seen the answer and nothing else reported it. Items name
 *               channel, routing label, timestamps and job citations
 *               only — owner recipient ids and channel refs never leave
 *               the reader; request text is scrubbed like every other
 *               source. `missing` is a verified-absent store,
 *               `unavailable` any refusal — never an empty backlog passed
 *               off as fact. Act: `phm leader inbox`, `phm comms thread`.
 *   leader-replies  leader replies to Mason still owed a proven iMessage
 *               delivery — the send ledger `<imessageStateDir>/
 *               leader-sent.jsonl` `sendLeaderReplies` appends
 *               (`{at, hash, status}` per attempted reply; the hash is a
 *               content fingerprint, never text) read through
 *               `readLeaderRepliesLedger`, the same last-status-per-hash
 *               fold `readClaimed` applies so the projection can never
 *               disagree with what the next pass does. A hash whose last
 *               row is `failed` lists as warn `leader-reply-failed` — the
 *               send provably did not land and the next live `phm
 *               imessage replies` pass retries it; a hash whose last row
 *               is `pending` older than the one-hour in-flight bound
 *               lists as warn `leader-reply-orphaned` — the process died
 *               between the claim and the outcome append, `readClaimed`
 *               counts it as sent forever, and no pass ever retries it, so
 *               the reply is a dead letter until re-posted. Fresh pending
 *               rows may be in flight and never list; `sent`/`baseline`
 *               rows are resolved claims. Each item resolves its reply
 *               text through the same bounded `readOutboxEntries` read the
 *               sender uses — the ledger claims by text hash, so identical
 *               texts share one pending unit and the newest posting is the
 *               identifier — and shows a scrubbed snippet with its outbox
 *               stamp when the bounded read still holds it, saying "reply
 *               text not in the current outbox read" when it does not;
 *               `since` is the first recorded attempt (first pending row,
 *               else first failed row, else the last row — a truncated
 *               tail can only raise it, never invent it) and `expiresAt`
 *               stays null: a failed or orphaned send waits for a pass or
 *               a decision, never a guessed deadline. The same bounded
 *               outbox read also enumerates the replies no ledger row has
 *               ever claimed — the set the sender's `fresh` filter would
 *               attempt on its next live pass — which list as info
 *               `leader-reply-unclaimed` items carrying the newest
 *               posting's stamp: until now a reply recorded for Mason but
 *               not yet attempted left no trace anywhere, since dry-run
 *               and disabled passes write nothing and no journal records
 *               the wait. Unclaimed items list only under a complete
 *               ledger fold — a skipped or truncated-away row could be
 *               the claim that resolves one — and never under a missing
 *               ledger, where the first live pass baselines every fresh
 *               reply; a partial outbox read degrades the source and
 *               leaves `unclaimed` a proven floor. `missing` is a
 *               verified-absent ledger, `degraded` a tail-truncated read
 *               or one that skipped damaged rows (older or torn rows
 *               unseen — pending is a stated lower bound), `unavailable`
 *               an unreadable store — never an empty backlog passed off
 *               as fact. Act: `phm imessage replies`, `phm
 *               leader replies`, `phm comms send-owner`.
 *   coordination  the advisory coordination ledger's (`fleet.coordination.v1`,
 *               `~/.ashlr/fleet/coordination.jsonl`) whole pending surface
 *               through `readFleetCoordinationPending` — the same replay
 *               `readFleetBoard` runs, projected fleet-wide in one read:
 *               live ledger messages (`post` events, addressed to one
 *               coordination label or `all`, live until their TTL) list as
 *               `coordination-message` info items — coordination mail no
 *               bus, mailbox or board source can see, since the ledger is a
 *               separate store `phm fleet coordination inbox --agent` and
 *               `board` read; live assignment proposals (`assign` events,
 *               `executionAuthorized:false` — they propose work and never
 *               spawn anything) list as `coordination-assignment` info items;
 *               and durable RESULT intents whose receipt publish never
 *               landed — the `released-unposted` class `returnFleetClaim`
 *               reports once and nothing else surfaces, since the claim is
 *               already released and the intent is invisible on the board
 *               read until its expiry deletes it — list as warn
 *               `coordination-return-unposted` items naming claim id,
 *               returning agent and receipt expiry, with the owner-held
 *               lease-verified retry as the detail (lease material never
 *               leaves the store). Items carry coordination labels,
 *               timestamps and scrubbed body/task/receipt text only.
 *               `missing` is a verified-absent ledger, `unknown` any
 *               refusal — never an empty backlog passed off as fact.
 *               Act: `phm fleet coordination board`,
 *               `phm fleet coordination inbox --agent`.
 *   claim-drift  the claim-store drift verdict's (`fleet.claim-drift.v1`)
 *               disagreeing rows — live bus work claims against the live
 *               `queue:<id>` coordination leases they are dual-written to,
 *               through `readClaimStoreDrift`, the same read `phm fleet
 *               claim-drift` and the bus-status probe's `claimDrift`
 *               section serve. The verdict's counts were the only surface:
 *               `agents bus status` reports numbers, and an agent had to
 *               already know the verb to see WHICH claims disagree. A
 *               bus-only row is a live lease the coordination overlap
 *               check cannot see (a second acquire could double-grant), a
 *               coord-only row a `queue:<id>` lease the bus claims journal
 *               never recorded, and an owner-mismatch pair the same lease
 *               showing two different holders — each lists as a warn,
 *               agent work to reconcile before the lease lapses, never
 *               Mason-blocking. `since` is the claim coordinate's recorded
 *               receipt time (null when a coord row's sourceId tail cannot
 *               be parsed — unknown stays unknown) and `expiresAt` the
 *               lease deadline that ends the disagreement; items name the
 *               envelope id, owner labels, cursor and stamps only — no job
 *               citation is provable from a drift row, so `--job` never
 *               matches. UNKNOWN — a claim store that could not be read —
 *               reports 'unavailable' with a null pending, never an empty
 *               verdict passed off as fact; VERIFIED with both stores
 *               absent is 'missing' (verified-empty). Act:
 *               `phm fleet claim-drift --resolve` — the write path that
 *               heals each reported row and re-reads the verdict —
 *               `phm agents bus show`, `phm agents bus claim list --key`.
 *   send-gate   the outbound send gate every local bus write, claim and
 *               send passes through — the kill-switch sentinel and the
 *               comms soft-pause flag `localWriteGate`/`localBusHold`
 *               consult, read through the same `readKillSwitch` and
 *               `probePauseState` inspections `agents bus status`'s
 *               `sendGate` section serves, so the two surfaces can never
 *               disagree. Until now the gate was invisible here: pending
 *               items kept listing while every write verb refused, and an
 *               agent had to already know `agents bus status` to learn
 *               why nothing could drain. An engaged kill switch lists as
 *               `send-gate-kill`, a set pause flag as `send-gate-pause` —
 *               each naming the gate and its verdict, since claims, sends
 *               and bus writes refuse until it clears; an uninspectable
 *               or unsafe gate file lists the same kind one band lower,
 *               because the send path fails closed and refuses as if
 *               engaged while the probe honestly reports unknown rather
 *               than calling it a decision someone made. `since` is the
 *               pause flag's recorded start — the sentinel keeps no
 *               provable time, so kill items and unparseable flags stay
 *               null — and `expiresAt` stays null: a gate waits for its
 *               release, never a guessed deadline. Both gates clear is a
 *               verified-open source with a real zero; either probe's own
 *               unknown verdict degrades the source — unknown stays
 *               unknown, never an open gate passed off as fact. The reads
 *               are total by contract and each keeps its own try, matching
 *               the bus-status probe, so one throwing read cannot hide the
 *               other's verdict — a throw synthesizes the same 'unknown'
 *               verdict the fail-closed send path applies. Act: `phm agents bus status --json`, `phm fleet
 *               status`, `phm fleet resume` (the kill item's release —
 *               the pause flag clears through the owner 'resume' comms
 *               command or `setPause(false)`, which no CLI verb wraps).
 *   devin-consumption  the Devin lane's consumption-connection settlement
 *               marker (`<ashlrHome>/devin/consumption-connection.state`)
 *               through the same `devinConsumptionConnectionUnconfirmed`
 *               inspection the consumption cache and the launch path
 *               themselves apply, so the inbox and the lane can never
 *               disagree. Every `devin connect`/`disconnect` transition
 *               writes 'pending' before touching the Keychain and
 *               'settled' after; a crash between them leaves the durable
 *               marker pending — or unreadable or unsafe — and the lane
 *               fails closed: `launchDevinTask` refuses every new session
 *               ("the Devin connection change is not confirmed") and the
 *               organization consumption reads report 'unavailable'
 *               until a later connect re-settles it. Until now that
 *               fence was invisible here: Devin work kept listing while
 *               the lane refused every launch, and an agent had to
 *               already know the Devin panel to learn why. An
 *               unconfirmed marker lists once as a high
 *               `devin-consumption-unconfirmed` — the lane is provably
 *               down for launches, the same class `channel-blocked`
 *               ranks — `since`/`expiresAt` stay null: the marker keeps
 *               no provable time and the fence waits for its
 *               re-settlement, never a guessed deadline. A confirmed or
 *               absent marker is a verified-open source with a real
 *               zero; a throwing seam reports 'unavailable' with a null
 *               pending — unknown stays unknown, never an open lane
 *               passed off as fact. Act: `phm devin status --json`,
 *               `phm devin connect`.
 *   devin-tasks  the Devin lane's tracked tasks that want attention —
 *               the same `devinTaskAttentionItems` fold the Verse
 *               needs-you drawer's `devinNeedsYouItems` renders, over
 *               `readDevinTaskInventory`'s complete-or-unavailable
 *               observation of `<ashlrHome>/devin/tasks/`, so this
 *               source and that drawer can never disagree about which
 *               tasks wait. Until now a Devin session waiting on a
 *               reply, a failed launch inside its day-long window or a
 *               verified PR awaiting review listed only in the Verse
 *               drawer — `phm comms inbox`, the MCP read and every agent
 *               checking "what needs attention" saw none of them while
 *               `phm devin list` was the one place they surfaced. A
 *               `pr-open` task with a verified PR lists once as info
 *               `owner-lane-pr` review backlog (chat-launched or not —
 *               the fold's own rule), a `blocked` task with a session
 *               URL as warn `devin-task-waiting` and a `failed` task
 *               inside `DEVIN_ATTENTION_FAILED_WINDOW_MS` as warn
 *               `devin-task-failed` with `expiresAt` the window's own
 *               bound; every other chat-launched task's waiting/failed
 *               state stays inside its transcript, exactly the skip the
 *               drawer applies, and in-flight `queued`/`launching`/
 *               `running`/`expired`/terminal states never list — the
 *               fold judges the same newest-first
 *               `DEVIN_ATTENTION_TASK_LIMIT` set the drawer's rebuild
 *               reads. `since`/`expiresAt` are the fold's own ISO times
 *               (unparseable stays null, never a guessed clock) and the
 *               id keeps the drawer's `<source>:<kind>:<ref>` verbatim
 *               under the `devin-tasks:` namespace so an agent can
 *               correlate the inbox row with the drawer's item. The
 *               read is the strict inventory — a corrupt or inconsistent
 *               task file makes the complete pending set unknown, so it
 *               reports 'unavailable' with a null pending rather than a
 *               proven subset passed off as the whole; a verified-absent
 *               tasks directory is 'missing' with a real 0. Acts are CLI
 *               hints — `phm devin review <pr-url>` for review backlog,
 *               `phm devin message <task-id> "<reply>"` for a waiting
 *               session, `phm devin list/status` for a failed launch —
 *               the drawer's dismiss/triage POSTs stay Verse-route
 *               actions this read never performs.
 *   router-queue  READY jobs in the dispatch router queue
 *               (`<runsDir>/queue/router-queue.md`) that no recorded
 *               LAUNCH in `dispatch-events.log` proves ever started —
 *               the same `readStuckQueue` read `phm queue stuck` and the
 *               desktop Queue view serve. Until now the dispatch queue's
 *               stuck backlog had no inbox surface: work an agent could
 *               claim through every bus, board, feed and coordination
 *               read still sat READY forever while the unified view —
 *               the one place an agent looks for work — never named it.
 *               Each unlaunched READY row lists as a warn
 *               `router-queue-job` naming the job id — the same label
 *               `phm queue` verbs take — `since` the enqueue epoch or
 *               first dispatch-event time the wait is measured from
 *               (null when neither exists — age unknown stays unknown)
 *               and `expiresAt` null: a queued job waits for a lane,
 *               never a guessed deadline. When the events log cannot be
 *               read the source degrades — every READY row still lists
 *               but its launch state is unproven, and the detail says
 *               so — an absent queue file is 'missing' (verified-empty:
 *               no READY rows can exist) and an unreadable one
 *               'unavailable', never an empty queue passed off as fact.
 *               The job id is the item's own citation, so `--job` matches.
 *               Act: `phm queue stuck`, `phm fleet unfed --json`,
 *               `phm queue`.
 *   jobs-stuck  running jobs that are not really running — the same
 *               `readStuckJobs`/`jobs.stuck.v1` read `phm jobs stuck` and
 *               the `--stuck` pass of `phm fleet stray-stop` serve, over
 *               the dispatchd run markers (`queue/run/<job>.line` open,
 *               `.fin` absent): a GHOST — the recorded pid is gone while
 *               the marker still claims the lane's running slot — and
 *               STUCK — started over 90 minutes ago with the log silent
 *               for 30. Until now a dead or hung job held its lane's
 *               running count — every status, vitals and capacity read
 *               inflated — while no pending surface named it: the bus,
 *               feed, board, queue and channel sources all look at work
 *               not yet claimed or refused, never at markers that claim
 *               a run which is not happening. Each row lists as a warn
 *               `stuck-ghost`/`stuck-job` naming the job id — the same
 *               label `phm jobs stuck` prints — `since` the recorded
 *               start reconstructed at the report's whole-minute
 *               precision (null when the marker kept none — age unknown
 *               stays unknown) and `expiresAt` null: a lying marker
 *               waits for stray-stop or a finish, never a guessed
 *               deadline. The job id is the item's own citation, so
 *               `--job` matches. The marker directory unreadable is
 *               'unavailable' — the stuck set is unknown, never an
 *               empty list passed off as fact — unless `queue/run` is
 *               verified absent, which is 'missing' (no job can count
 *               as running, so nothing can be stuck). The stray-stop /
 *               self-tick remediation is the act, never this read.
 *               Act: `phm jobs stuck`, `phm fleet stray-stop --stuck
 *               --apply`.
 *   channel-health  owner-channel transport health — the slack and
 *               iMessage bridges through `readChannelHealth` (the same
 *               projection `phm fleet channel-health` and `phm channels`
 *               serve) and the Telegram poller through `telegramEnabled` +
 *               `readTelegramHealth` (the same read `phm comms health
 *               --json` serves). Until now a dead bridge or a stale poller
 *               was invisible here: `phm channels` could show a channel
 *               ready while its process was gone, and an agent had to
 *               already know which diagnostic to run to learn owner traffic
 *               was not flowing. A configured bridge that is BLOCKED lists
 *               as `channel-blocked` (high — the transport is provably
 *               down), DEGRADED as `channel-degraded` and UNKNOWN as
 *               `channel-unknown` (warn — evidence incomplete or a receipt
 *               overdue, never called a decision); a channel nobody
 *               configured (`BLOCKED` with `configured:false`, the
 *               overview's 'not-set-up' row) and a LIVE one never list —
 *               setup state is not pending work. The telegram leg lists
 *               only when `telegramEnabled` — the same gate the comms
 *               cycle's poll applies — as one `channel-degraded` item
 *               naming each failed check (a recorded poll error, no poll
 *               inside the 7-minute liveness window, no successful poll
 *               yet); an unreadable main config or a throwing poll read
 *               lists `channel-unknown` instead. `since`/`expiresAt` stay
 *               null throughout: health keeps no condition-start time and
 *               a degraded channel waits for repair, never a guessed
 *               deadline; no item names a job. Either leg's own failure
 *               degrades the source — a throwing bridge read proves
 *               nothing about slack/imessage while the telegram verdicts
 *               still list, and a throwing config or poll read is itself
 *               the `channel-unknown` evidence — so 'unavailable' and
 *               'missing' never apply: this is a live probe of running
 *               transports, not a store that can be absent. Act: `phm fleet channel-health`, `phm channels
 *               slack status`, `phm imessage doctor`, `phm comms health
 *               --json`, `phm comms cycle`, `phm channels`.
 *   channels  the `phm channels` overview's own failing/unknown verdicts
 *               (`readChannelsOverview`, the same `phantom.channels.v1`
 *               projection `GET /api/channels` serves) minus every channel
 *               the channel-health source already itemized — one pending
 *               thing is one item. A configured channel that cannot carry
 *               owner traffic (a Telegram credential that is missing, an
 *               email-drop config that is invalid or paused, a row whose
 *               whole health read failed) reports `failing`/`unknown` on
 *               `phm channels`; channel-health owns live transport
 *               verdicts, not that setup/readiness fold. Each uncovered
 *               failing row lists as high `channel-blocked`, each
 *               uncovered unknown row as warn `channel-unknown`;
 *               `connected` and `not-set-up` rows never list. `since`/
 *               `expiresAt` stay null. A throwing overview read reports
 *               'unavailable', never an empty channel list passed off as
 *               fact. Act: the row's channel diagnostic plus `phm channels`,
 *               `phm channels status --json`.
 *   queue-parked  PARKED-DEP rows in the dispatch ready queue
 *               (`<runsDir>/queue/ready.tsv`) — dependency-gated jobs the
 *               same `readFleetQueue` projection `phm fleet queue-parked`,
 *               `phm fleet parked` and the autopilot's `stale-parked-deps`
 *               gap serve, so this source and those surfaces can never
 *               disagree. Until now the parked dependency backlog had no
 *               inbox surface: the router-queue source lists only READY
 *               rows in `queue/router-queue.md`, so a job parked on
 *               `DEPENDENCY GATE` ids was invisible to the one view an
 *               agent checks for work. Each parked row lists once under
 *               its own state: gates still lacking a MERGED outcome in
 *               `metrics/jobs.jsonl` list as info `parked-dep-waiting`
 *               naming the unmet gate ids — queued work correctly
 *               waiting on named jobs — while a row whose gate ids ALL
 *               show MERGED yet was never unparked lists as warn
 *               `parked-dep-stale` — the auto-unpark pass should have
 *               freed it already, so it is stuck work, not a wait.
 *               `jobIds` carries the parked job's own id plus the gate
 *               ids its detail names, so `--job` finds the row under the
 *               parked job and under every job it waits on. Every OTHER
 *               parked reason — BYHAND, HOLD, MERGERATE, QUOTA and the
 *               rest of the free-form `PARKED-<reason>` vocabulary — had
 *               no inbox surface either: `phm fleet queue-parked` prints
 *               them as `parked REASON (lane): count [jobs]` groups, so
 *               each non-dependency reason+lane group now lists once as
 *               info `parked-group` carrying the group's true count, its
 *               lane and the projection's own eight-job cap named as a
 *               floor (`+N more` when the group is larger), with `jobIds`
 *               the listed ids so `--job` finds a listed member — parked
 *               under a non-dependency reason is a hold, never a proven
 *               gate wait or stale park, so it stays info rather than
 *               borrowing the dep kinds' verdicts. `since`/
 *               `expiresAt` stay null throughout: ready.tsv rows keep no
 *               park timestamp and a parked job waits for its gates, its
 *               reason's resolution or an unpark pass, never a guessed
 *               deadline; no item is Mason-blocking. A missing `ready.tsv`
 *               is 'missing' (verified-empty — no parked rows can exist),
 *               an unreadable or malformed one 'degraded' — the listed
 *               rows are a floor, never a complete set — and a throwing
 *               read 'unavailable', never an empty queue passed off as
 *               fact. Act: `phm fleet queue-parked`, `phm fleet parked`,
 *               `phm fleet autopilot --once`.
 *   queue-defects  ready.tsv rows dispatchd's own launch gate provably
 *               rejects — dead work that sits forever: the dispatcher's
 *               candidate pass counts each `bad`, keeps it in `rest`,
 *               never launches it and reports only the aggregate
 *               `invalid_queue_lines` tick metric. Until now the only
 *               item-level diagnostics were `phm fleet ready-bad` and
 *               `phm fleet queue-lint` — places an agent had to already
 *               know to look — while the queue-parked source lists only
 *               PARKED rows and the router-queue source only READY rows
 *               in `queue/router-queue.md`, so a malformed or
 *               market-invalid row was invisible to the one view an agent
 *               checks for work. The read ports dispatchd's verdict
 *               literally — the ok-check (five fields, a dispatchd job
 *               id, a known tier, a repo checkout under
 *               `~/Projects/ashlrai` with no `/`, a prompt realpath inside
 *               `queue/prompts/`) then `work_market.requirements` on the
 *               requirements cell, with the routed pass's router-queue.md
 *               `(attrs)` envelope resolution for spec-less rows — so
 *               this source and the dispatcher's `invalid_queue_lines`
 *               count can never disagree; `readFleetQueue`'s `malformed`
 *               is a different dialect verdict and is not reused. Each
 *               defect lists once as warn `queue-defect` naming the row's
 *               line, its claimed job id when the first cell is a
 *               dispatchd-valid non-status id (`jobIds` cites it so
 *               `--job` finds the row), the repo and tier cells and the
 *               first failing check — `since`/`expiresAt` stay null:
 *               ready.tsv rows keep no defect timestamp and dead work
 *               waits for a queue edit, never a guessed deadline; no item
 *               is Mason-blocking. A missing `ready.tsv` is 'missing'
 *               (verified-empty — no dead rows can exist), an over-bound
 *               or unreadable one 'degraded' — the listed rows are a
 *               floor, `pending` counts what was found — and a throwing
 *               read 'unavailable', never an empty queue passed off as
 *               fact. Act: `phm fleet ready-bad`, `phm fleet queue-lint`.
 *   stuck-fixes  guardian FIXUP-MAIN jobs whose published pull request
 *               never reached a terminal outcome — the same
 *               `findStuckFixes`/`readStuckFixes` fold `phm fleet
 *               stuck-fixes`, `phm fleet main-health`, the verse
 *               runs-history `stuck-fixes` route and the web-ui
 *               needs-you strip serve, over `<runsDir>/metrics/jobs.jsonl`,
 *               so this source and those surfaces can never disagree.
 *               Until now a fix PR sitting open past the 20-minute
 *               terminal-outcome bound had no item-level surface here:
 *               the jobs-stuck source reads run markers, the queue
 *               sources read ready/router rows, and every bus/feed/board
 *               read looks at work not yet claimed — while a guardian
 *               fix that published and then stalled was invisible to the
 *               one view an agent checks for work. Each stuck row lists
 *               once as a warn `stuck-fix` — 'high' once the PR has been
 *               stuck an hour, the same escalation the needs-you strip
 *               applies — naming the repo ('unknown repo' when no repo
 *               is on record), the PR url and the job id, `since` the
 *               recorded publish time and `expiresAt` null: a stuck fix
 *               waits for a merge or close decision, never a guessed
 *               deadline; the job id is the item's own citation, so
 *               `--job` matches. `phm fleet main-health`'s own rule
 *               applies — a verified-absent ledger means no fix PR was
 *               ever published, so 'missing' (verified-empty); a ledger
 *               that exists but cannot be folded, or a path that cannot
 *               be inspected, is 'unavailable' — the stuck set is
 *               unknown, never an empty list passed off as fact; the
 *               fold itself never throws and skips torn lines by
 *               contract. Act: `phm fleet stuck-fixes`, `phm fleet
 *               main-health`.
 *   stranded-work  finished work in kept worktrees that never became a
 *               pull request — the same `readStrandedWork`/
 *               `findStrandedWork` fold `phm fleet stranded` serves,
 *               over `<runsDir>/queue/status.json`'s kept list, the
 *               `metrics/jobs.jsonl` finish events, each job's
 *               `.publish` sidecar and the queue run markers, so this
 *               source and that surface can never disagree. Until now
 *               finished-but-unshipped work had no item-level surface
 *               here: the jobs-stuck source reads open run markers,
 *               the queue sources read ready/router rows, the
 *               stuck-fixes source reads published fix PRs, and every
 *               bus/feed/board read looks at work not yet claimed —
 *               while a job that finished with real changes and then
 *               stopped short of a PR (a publish abort, a safety-gate
 *               stop, an unexplained result) sat invisible in a kept
 *               worktree, its diff at risk of being reaped or
 *               forgotten. Each unrecovered stranded row lists once as
 *               a warn `stranded-worktree` naming the job id, `since`
 *               the recorded finish time (null when the ledger kept
 *               none — unknown stays unknown) and `expiresAt` null: a
 *               stranded job waits for a republish or re-run, never a
 *               guessed deadline; the job id is the item's own
 *               citation, so `--job` matches. Rows a later job already
 *               recovered — or a verify already proved on main — never
 *               list: their own next step says there is nothing to do.
 *               The kept-list rule `phm fleet stranded` itself reports
 *               applies — a verified-absent `queue/status.json` is
 *               'missing' (no kept worktree can be listed, so no
 *               finished work can be stranded), a kept list that
 *               exists but cannot be read, or a throwing read, is
 *               'unavailable' — the stranded set is unknown, never an
 *               empty list passed off as fact — and a known read with
 *               gaps (an unreadable metrics ledger leaves finish times
 *               and sizes unknown, so the listed rows are a floor) is
 *               'degraded'. Act: `phm fleet stranded`, `phm fleet
 *               republish`, `phm fleet kept-worktrees`.
 *   stranded-branches  finished jobs whose publish pushed
 *               `codex-bridge/<job>` and then aborted before a pull
 *               request opened — the same `readStrandedBranches` fold
 *               `phm jobs stranded` and the hourly digest's
 *               `strandedDigestLine` serve, over every
 *               `<runsDir>/*.publish` log (bounded, symlink-safe reads),
 *               so this source and those surfaces can never disagree.
 *               The stranded-work source above only sees kept worktrees:
 *               a job whose worktree was reaped — or that never had one —
 *               still has its pushed branch on record here, PR-less and
 *               invisible everywhere else. Each stranded row lists once
 *               as a warn `stranded-branch` naming the job id, repo,
 *               branch, abort reason, log age and changed-file count
 *               (each `unknown` when the log kept none) with the
 *               fold's own next step in the detail, `since` the publish
 *               log's recorded age and `expiresAt` null: a stranded
 *               branch waits for a recovery row or a manual PR, never a
 *               guessed deadline; the job id is the item's own
 *               citation, so `--job` matches. A job the stranded-work
 *               source already accounts for — listed as
 *               `stranded-worktree` or evaluated and suppressed as
 *               recovered/already-on-main — never lists twice; the
 *               branch read itself keeps no window, matching `phm jobs
 *               stranded`'s default, so a kept-worktree job stranded
 *               before that source's days window still surfaces here.
 *               `phm jobs stranded`'s own verdicts apply — a runs dir
 *               that cannot be listed is 'missing' (verified-absent:
 *               no publish log can exist), any other read failure
 *               'unavailable' — the stranded set is unknown, never an
 *               empty list passed off as fact — and a report whose own
 *               status is 'unknown' (some publish log unreadable, those
 *               jobs named in `unreadable`) is 'degraded' with `pending`
 *               the listed rows as a floor. Act: `phm jobs stranded`,
 *               `phm jobs stranded --requeue --apply`.
 *   dispatch-stuck  queued jobs dispatch keeps refusing or failing —
 *               the same `findStuckJobs`/`readDispatchStuckJobs` fold
 *               `phm fleet stuck` and the `fleet.stuck.v1` row of `phm
 *               fleet vitals` serve, over the tail of
 *               `dispatch-events.log` (`*_REFUSED`/`*_FAILED` lines naming
 *               a job, two or more since its last LAUNCH, still active
 *               inside the one-hour quiet window) plus the ready list's
 *               lane attribution, so this source and those surfaces can
 *               never disagree. Until now a job the dispatcher could
 *               never place — a lane refusing its size or repo every
 *               tick, a worktree cleanup that keeps failing — had no
 *               item-level surface here: the router-queue source lists
 *               only READY rows in `queue/router-queue.md`, the
 *               queue-parked source lists only PARKED rows, the
 *               jobs-stuck source reads run markers for jobs already
 *               launched, and every bus/feed/board read looks at work
 *               not yet claimed — while the refused job sat in the queue
 *               generating refusal events an agent had to already know to
 *               look for. Each stuck row lists once as a warn
 *               `dispatch-stuck` naming the job id — the same label
 *               `phm fleet stuck` prints — `since` the first recorded
 *               refusal or failure (the moment the stuck condition
 *               began) and `expiresAt` null: a refused job waits for a
 *               lane move or a queue edit, never a guessed deadline; the
 *               job id is the item's own citation, so `--job` matches.
 *               Lane-refusal causes deep-link `phm queue lane <id>
 *               <lane>` — the steer that moves the row — a worktree
 *               cleanup failure deep-links `phm fleet worktrees`, and an
 *               unrecognised cause deep-links `phm fleet
 *               dispatch-events` to read the raw lines, every item
 *               leading with `phm fleet stuck`. The event log is the
 *               only witness a job is being refused, so `phm fleet
 *               stuck`'s own rule applies — a missing or unreadable log
 *               leaves the stuck set unknown, 'unavailable' (pending
 *               null), never an empty list passed off as fact; a
 *               degraded ready read still lists every event-proven job
 *               but marks the source 'degraded' — lane attribution is a
 *               floor, never a complete set.
 *   apps-recovery  apps-watch supervision runs whose retained verdict is
 *               still an open incident — the same
 *               `readAppsRecoveryInvocations`/`appsRecoveryVerdict` fold
 *               `phm fleet apps-recovery-state`, `apps-recovery-check`,
 *               `apps-recovery-wait`, `apps-recovery-batch` and `phm fleet
 *               glance` serve, over the runs bus-inbox's retained
 *               `apps-watch.*` events, so this source and those surfaces
 *               can never disagree. Until now a failing or silent
 *               supervision run had no item-level surface here: the bus
 *               source lists only pending envelopes, and the glance is a
 *               status line an agent had to already know to run — while a
 *               watch cycling against dead apps or one that stopped
 *               reporting sat invisible in the one view an agent checks
 *               for work. A live invocation whose last observation failed
 *               lists as warn `apps-recovery-retrying` naming the apps
 *               still down, a live one silent past the 30-minute freshness
 *               bound as warn `apps-recovery-silent`, and a terminal
 *               `failed` outcome inside the same 24-hour window its bus
 *               announcement TTL carries as high `apps-recovery-failed` —
 *               `since` the invocation's latest retained event time and
 *               `expiresAt` null for live rows (an unhealthy or silent
 *               run waits for repair, never a guessed deadline) or the
 *               announcement window's end for a failed one. Completed and
 *               cancelled runs, healthy and unknown verdicts never list:
 *               a finished run is history its summary already announced,
 *               and an unproven verdict is unknown, never a fabricated
 *               incident. A history read that is not 'available' — an
 *               unreadable or invalid-cursor store — is 'unavailable'
 *               (pending null), a truncated scan or damaged retained rows
 *               the tolerant read skipped 'degraded' with the proven
 *               verdicts still listed as a floor. No item names a
 *               job and none is Mason-blocking. Act: `phm fleet
 *               apps-recovery-check --invocation <id> --max-age-ms
 *               1800000 --json`, `phm fleet apps-recovery-state --json`.
 *   forum       pending fleet-forum work — the durable half of the board a
 *               `forum.mention` wake only hints at. The forum store
 *               (`<ASHLR_HOME>/forum/forum.json`, `ASHLR_FORUM_ROOT`
 *               override — the same root `phm forum read|commitments` and
 *               the forum MCP tool serve) keeps posts forever while a
 *               mention wake's TTL is minutes, so an open commitment, an
 *               undecided proposal, an unanswered review-request or an
 *               unanswered body `@`-mention would
 *               otherwise be invisible here until someone ran a forum
 *               read. `pendingForumPosts` keeps only posts whose payload
 *               still owes the board an outcome — commitment
 *               `open`/`overdue` and proposal `open`; `done`/`reassigned`
 *               commitments and `accepted`/`declined` proposals are
 *               settled rows that never list — and
 *               `unansweredReviewRequests` keeps the review-requests no
 *               lifecycle field can settle: a request lists as warn
 *               `forum-review-request` only while no later same-thread
 *               post authored by its named reviewer answers it, so an
 *               answered request never lists and an unseen one stays
 *               until the reviewer engages. `unansweredForumMentions`
 *               keeps the durable ask the wake only hints at: a post of
 *               ANY kind whose body `@`-mentions an agent lists as warn
 *               `forum-mention` while at least one mentioned agent has
 *               not posted in the thread since — each target settles
 *               only through its own later post, a self-mention never
 *               lists (the service suppresses self-wakes), and an
 *               agent another emitted forum item already names for the
 *               post (a commitment's owner, a review-request's reviewer)
 *               or whose `forum.mention` bus wake is still live drops
 *               out, so one ask never lists twice. The remaining kinds
 *               with no lifecycle field and no live mention (notes,
 *               blockers, retros) are board
 *               content, not pending work. Each item deep-links the
 *               thread read plus the commitments rollup (or the proposal
 *               or review-request kind filter); a well-formed post id and
 *               agent-id owner also carry the `commitments --done` act,
 *               which the service authorizes to the post author, payload
 *               owner or forum owner — every other reader gets the read
 *               links only — a well-formed review-request also
 *               carries the `forum reply --author <reviewer>` act, the
 *               answer path that settles it, and a mention item carries
 *               one `forum reply --author <agent>` act per still-awaited
 *               agent (or the agent's `work mine` digest when no thread
 *               act can form). `since` is the post's
 *               recorded `createdAt` (null when unparseable — unknown
 *               stays unknown); `expiresAt` stays null: an open
 *               commitment's deadline passing changes its sweep status,
 *               it never stops being actionable, and a proposal,
 *               review-request or mention carries no deadline. Commitment
 *               `jobId`/`reassignedJobId` are real job citations for
 *               `--job`; forum channel ids are board sections, not bus
 *               channels, so items never set `channels` and `--channel`
 *               never matches them. All agent coordination, never
 *               Mason-blocking. Act: `phm forum commitments --done --id
 *               <id> --author <agent>`, `phm forum read --thread <id>`,
 *               `phm forum commitments`, `phm forum read --kind proposal`,
 *               `phm forum read --kind review-request`, `phm forum reply
 *               --author <reviewer> --channel <channel> --kind note
 *               --body "<review>" --thread <id>`.
 *   trail       expired stigmergy trail markers — the environment-claim
 *               store the `phm trail claim|beat|release|save|list|show|
 *               resume|sweep` verbs maintain under `<ashlr home>/stigmergy`
 *               (one `claims/<sha256(key)>.json` marker per claim key plus
 *               deterministic checkpoint slots). The bus, board, feed,
 *               coordination and forum reads can never see this store: an
 *               agent that claimed a repo, path, queue or PR key and
 *               stalled left a marker — and possibly a saved resumable
 *               checkpoint — that no pending-work surface listed, so the
 *               pickup `phm trail resume` exists for stayed invisible.
 *               `readTrailClaims` probes the claims dir before trusting a
 *               marker — a verified-absent dir is 'missing', a dir failing
 *               the private-storage gate or one that cannot be listed is
 *               'unavailable' — and only `expired` markers list, as info
 *               `trail-claim`: a live claim is held work, never pending,
 *               and markers coordinate the machine's environment without
 *               granting execution authority, so nothing here is
 *               Mason-blocking. `since` is the marker's `leaseUntil` —
 *               the instant the claim stopped being held and became
 *               pickup-able, never `createdAt` held time — `expiresAt`
 *               stays null (an expired marker waits for a claimant or
 *               `phm trail sweep`, never a guessed deadline), and the
 *               marker's own `jobId` is the item's `--job` citation.
 *               Damaged markers (`unreadable`) or a scan capped at
 *               TRAIL_MAX_CLAIMS (`truncated`) degrade the source —
 *               pending stays a stated floor, never a complete count.
 *               Act: `phm trail resume <key>`, `phm trail claim <key>
 *               --owner <agent>`, `phm trail list --json`.
 *   job-control  steering requests the dispatcher never acknowledged —
 *               the same `readJobControlLedger` fold `phm sessions
 *               thread` renders, over `<runsDir>/queue/job-control.jsonl`,
 *               the append-only `fleet.job.control.v1` ledger
 *               `requestJobControl` writes for `phm job
 *               pause|resume|stop|move`, POST
 *               /api/verse/fleet/runs/control and the desktop job detail.
 *               A request the synchronous paths cannot apply — pause,
 *               resume, a move of a live job, a stop of a queued job —
 *               records `requested` and waits for the dispatcher to act
 *               and append its `applied`/`refused` acknowledgement; the
 *               ledger's documented contract gives the last status per
 *               requestId winning. Until now a standing `requested` row
 *               had no aggregate surface: the session thread shows it per
 *               job ("The dispatcher has not applied it yet."), the
 *               self-improvement backlog only counts it once it recurs
 *               across jobs and days, and no pending-work read listed it —
 *               so an operator's pause, resume, move or queued-stop that
 *               nothing ever applied sat invisible in the one view an
 *               agent checks for work. Each folded row still standing at
 *               `requested` lists once as a warn `job-control-request`
 *               naming the job and its recorded action — `jobControlRecordLabel`'s
 *               own phrasing ("Pause requested", "Move to codex
 *               requested") — `since` the request row's `at` (null when it
 *               does not parse — unknown stays unknown) and `expiresAt`
 *               null: an unacknowledged request waits for the dispatcher
 *               contract or an operator re-steer, never a guessed
 *               deadline; the job id is the item's own citation, so
 *               `--job` matches. The ledger file is probed before the
 *               fold is trusted — a verified-absent `job-control.jsonl`
 *               is 'missing' (no steering request was ever recorded), a
 *               file that exists but cannot be read or a throwing fold is
 *               'unavailable' — the standing-request set is unknown,
 *               never an empty list passed off as fact — and the fold
 *               itself skips malformed lines by contract, the same rule
 *               every other ledger read here applies. The read never
 *               writes: re-requesting returns the standing row
 *               unchanged, so the act links inspect (`phm sessions
 *               thread`, `phm job show`) rather than re-issue. Act:
 *               `phm sessions thread <job>`, `phm job show <job>`.
 *   orders       Mason's timestamped inbox orders no job serves — the
 *               uncovered half of the `readOrderTrace` fold `phm fleet
 *               orders [--uncovered]` and `phm fleet order-state` share.
 *               Every MASON-INBOX entry `orderKey` can timestamp becomes
 *               an order, and a prompt file (`RQ-*.prompt`, or
 *               `queue/prompts/RQ-*.md`) whose body cites the order's
 *               `MM-DD HH:MM` key — channel-compatible when the prompt
 *               names one — is the only coverage the trace knows. An
 *               order with `jobs: []` is work Mason asked for that
 *               nothing picked up: it listed only under `phm fleet
 *               orders --uncovered`, a verb an agent had to already know
 *               to run, so a dropped order sat invisible in the one view
 *               agents check for work. Each uncovered order lists once
 *               as a warn `order-uncovered` — `since` the order's own
 *               `at` parsed as America/New_York wall time (null when it
 *               does not parse — unknown stays unknown) and `expiresAt`
 *               null: an unserved order waits for a planner or
 *               `phm fleet order-state`'s blocked verdict, never a
 *               guessed deadline. The trace never carries order text
 *               bodies, so titles name only the timestamp and channel —
 *               nothing Mason wrote leaves the store. Only the inbox and
 *               prompt legs decide coverage: a tail-truncated or failed
 *               inbox read, or a prompt scan that could not finish,
 *               degrades the source — pending stays a stated floor,
 *               never a complete count — a verified-absent MASON-INBOX
 *               is 'missing' (no order was ever recorded), a throwing
 *               trace read is 'unavailable' (the uncovered set unknown,
 *               never an empty list passed off as fact), and the
 *               `publishes`/`queue` legs — which classify covered
 *               orders' jobs — can never change the uncovered verdict.
 *               Act: `phm fleet orders --uncovered`, `phm fleet
 *               order-state`.
 *   claim-notices  Slack claim-transition notices the claim-notice pass
 *               still owes or can never deliver — the same
 *               `readClaimNoticeView` projection `ashlr_comms_claim_notices`,
 *               `phm fleet claim-notices`, the fleet-claim-notices API and
 *               the Verse fleet-claim-notices route serve, so the surfaces
 *               can never disagree. `runClaimNoticePass` diffs the live
 *               fleet board against its stored snapshot and posts each
 *               ASSIGNED / RELEASED / BLOCKED / VERIFIED delta into the
 *               Slack thread the claim is bound to; `planClaimThreadNotices`
 *               drops a notice whose claim has no binding rather than
 *               guessing it into a channel, and a planned notice stays
 *               pending until a pass ledgers it sent. Until now that
 *               pending/dropped state had no aggregate surface: `phm fleet
 *               claim-notices` is a verb an agent had to already know, the
 *               MCP/API reads answer the same view but nothing listed it as
 *               pending work, so a stuck pass or an unbound claim sat
 *               invisible in the one view an agent checks. Each live claim
 *               with no bound thread lists once as a warn `claim-unbound`
 *               — `since` the claim's `claimedAt` and `expiresAt` null:
 *               the drop lasts as long as the claim stays live and
 *               unbound, never a guessed deadline — and each notice the
 *               dry-run plan still owes lists once as an info
 *               `claim-notice-pending` naming the transition state and
 *               bound thread with the generated (already scrubbed) notice
 *               text as detail, `since`/`expiresAt` null since the plan
 *               exposes no per-notice clock — the pass's own interval
 *               decides when it sends. The view's section knowledge gates
 *               the source: a verified-absent runs root is 'missing', an
 *               unreadable sent ledger 'unavailable', a board or
 *               ledger/bindings/snapshot read that leaves either section
 *               unproven 'degraded' (the proven section's items still
 *               list, the pending count a stated floor), both sections
 *               unproven 'unavailable' — never an empty plan or unbound
 *               set passed off as fact — and a full view window (the
 *               pending page at its 20-row bound, or `unbound.total` past
 *               its shown rows) degrades the same way since the proven
 *               set may continue past the page. The board read is pinned
 *               `reap:false` so this read-only view never appends expiry
 *               records. Act: `phm fleet claim-notices`, `phm fleet
 *               claim-bind <claimId> --repo <repo> --thread <threadKey>`,
 *               `phm fleet coordination board`, `phm channels slack
 *               status`.
 *   fleet-live  the fleet decisions only Mason can clear — the same
 *               `needsYouFrom` fold the Verse fleet-live strip's Needs-you
 *               drawer serves, over `listRepoHolds` (the
 *               `fleet/quarantine.ts` hold store) and `readLedger`'s
 *               needs-you kinds (`FLEET_NEEDS_YOU_LEDGER_KINDS` over the
 *               same 30-day window the snapshot reads), so this source and
 *               that strip can never disagree. Until now the fold's items
 *               — an owner-hold only Mason clears, a repo quarantined
 *               after a red post-merge check, a fleet merge reverted in
 *               the last 24 h, an open owner-lane PR the fleet will never
 *               merge — had no pending-work surface outside the Verse
 *               drawer: `phm comms inbox`, the MCP read and every agent
 *               checking "what needs attention" saw none of them. Each
 *               fold item lists once under its own kind — `owner-hold`
 *               (high, blocking: only Mason's resume clears it and the
 *               repo is frozen meanwhile), `quarantine` (warn, self-expiring
 *               at the hold's `until`), `revert` (warn, `expiresAt` the
 *               fold's 24 h bound) and `owner-lane-pr` (info review
 *               backlog, `expiresAt` null) — `since`/`expiresAt` the
 *               item's own ISO times (unparseable `since` stays null,
 *               never a guessed clock) and the item's stable
 *               `<source>:<kind>:<ref>` id kept verbatim under the
 *               `fleet-live:` namespace so an agent can correlate the
 *               inbox row with the drawer's item. Resume itself is a
 *               Verse-route action (`POST /api/verse/fleet/live`
 *               `resume-repo`) no CLI verb wraps, so the read never
 *               writes and the act links inspect — this source's own
 *               filtered read. Either store unreadable or a broken ledger
 *               chain is 'unavailable' with pending null — the same
 *               all-or-nothing verdict the strip's `needsYouProblem`
 *               applies, since the complete pending set is then unknown,
 *               never a proven subset passed off as the whole — and a
 *               clean read of verified-empty stores is 'healthy' with a
 *               real 0.
 *   fleet-held  jobs and lanes that count as launched or staffed but are
 *               not actually running — the same `fleetNotRunning` fold
 *               `readFleetRunsDirState` carries as `notRunning`, which
 *               `phm fleet held`, the fleet API's runs view and the
 *               desktop share, so this source and those surfaces can
 *               never disagree. Until now the fold's rows had no
 *               item-level surface here: the jobs-stuck source reads run
 *               markers for jobs still claiming a lane slot, the
 *               stranded sources need a kept worktree or a pushed
 *               branch, and every bus/feed/board read looks at work not
 *               yet claimed — while a launch the launcher
 *               HELD/PAUSED/REFUSED/SKIPPED, a launch that went quiet
 *               past the 60-minute finish bound, a finish that never
 *               produced a publish record, or a lane sitting at target
 *               with nothing running and nothing queued waited on a
 *               `phm fleet held` run an agent had to already know to
 *               make. Each row lists once under its own kind — warn
 *               `held-launch`, warn `launched-no-finish`, warn
 *               `finished-no-publish`, info `idle-lane` — naming the
 *               job id or lane, the fold's own reason and its one
 *               unblock step in the detail, `since` the row's recorded
 *               start (null when unknown — never a guessed clock) and
 *               `expiresAt` null: each waits for its unblock step or a
 *               queue edit, never a guessed deadline. The three job
 *               kinds carry the job id as the item's own citation, so
 *               `--job` matches; an idle lane names no job and carries
 *               none. Item ids keep the fold's own kind in the ref
 *               (`fleet-held:<kind>:<job-or-lane>`) because one job can
 *               hold rows of two kinds at once — a stale
 *               finished-no-publish beside a fresh held relaunch.
 *               `phm fleet held`'s own verdicts apply through the state
 *               read: a runs dir that cannot be listed is 'missing'
 *               (verified-absent: no launch record can exist), a
 *               throwing read 'unavailable' — the not-running set is
 *               unknown, never an empty list passed off as fact — and a
 *               read whose status or metrics source is not 'healthy'
 *               'degraded' with `pending` the listed rows as a floor,
 *               since the lane roster and the finish/publish evidence
 *               feed only part of the fold (launch records are always
 *               scanned, and a degraded claimed/events/drop/switches
 *               source changes no row, only detail text). No item is
 *               Mason-blocking. Act: `phm fleet held`, plus `phm queue`
 *               for an idle lane, `phm job show <id>` for a silent
 *               launch and `phm fleet republish` for a missing publish.
 *   main-health the main-guardian status table's pending verdicts — the
 *               same `readFleetMainHealth` projection `phm fleet
 *               main-health`, the runs-history route and the Verse
 *               needs-you drawer share, so this source and those
 *               surfaces can never disagree. Until now a default branch
 *               the guardian found red with no live fix job (never
 *               tried, or retries exhausted into `retryHold`), a
 *               `MAIN_GUARDIAN_OFF` switch left on, and a status table
 *               gone stale waited on a `phm fleet main-health` run an
 *               agent had to already know to make — the drawer is a
 *               web surface, invisible to `phm comms inbox`, the MCP
 *               read and every CLI pending-work check. Each verdict
 *               lists once under its own kind — high `main-red` per red
 *               repo with `fixJobs` empty (the read already retires
 *               empty-finished attempts, so a listed row is a failure
 *               no live job is repairing; a red repo whose fix job is
 *               still open stays out — that job's own surfaces carry
 *               it), warn `main-guardian-off` for the switch file, warn
 *               `main-guardian-stale` for a status table past the
 *               30-minute bound or with no parseable stamp (emitted
 *               only when the guardian is not off — the switch explains
 *               the silence). `since` is the repo's `checkedAt` or the
 *               table's `statusAt` — the read's own recorded times, null
 *               when unparseable, never a guessed clock; `expiresAt`
 *               stays null: each waits for a fix, a switch flip or a
 *               guardian write, never a guessed deadline. No item is
 *               Mason-blocking and none cites a job — a listed red row
 *               has no live fix job by construction. Item ids keep the
 *               verdict in the ref (`main-health:red:<repo>`,
 *               `main-health:guardian-off`, `main-health:guardian-stale`)
 *               because one repo row and the two guardian verdicts are
 *               distinct pending facts. The read's own verdicts apply
 *               through the state: an unreadable status table with the
 *               off switch proven set reports 'degraded' listing just
 *               the off item — a floor, since the red set is then
 *               unknown — an unreadable table alone 'unavailable' with
 *               `pending` null (unknown stays unknown, never an empty
 *               list passed off as fact), and a clean read 'healthy'
 *               with a real count. Act: `phm fleet main-health`, plus
 *               `phm fleet main-red-age` for a red repo's age detail.
 *   autofix-incidents  Eng Ops incident files the autofix pass still
 *               owes an outcome on — the `INCIDENT-<key>.md` names
 *               `self_aware.py` writes under `<runsDir>/bus/core/` and
 *               `phm autofix` works each tick through its prefix fixer
 *               table, recording `{key,status,reason,ts}` outcomes to
 *               `ledger/incidents.jsonl`. Until now the only readers
 *               were the tick's own pass output — the agent had to
 *               already run `phm autofix` — and `phm improve
 *               discover`'s recurrence folds, which need repeated
 *               adverse evidence before they mint work, so an incident
 *               whose fixer keeps failing or whose refusal never
 *               closes retried silently every tick with no item-level
 *               surface. Each still-open incident lists once under its
 *               own kind — warn `autofix-incident-failed` when the
 *               latest recorded outcome is 'failed' (the fixer
 *               attempted and failed; the pass retries every tick) and
 *               warn `autofix-incident-open` when the latest outcome is
 *               a retryable 'refused' (autofix declines the incident
 *               every pass — 'no-action', 'refuse-*'), while info
 *               `autofix-incident-open` covers the rest: never
 *               attempted, or a release-stuck-draft 'fixed' past its
 *               re-nudge window (autofix re-checks it on its own
 *               throttle) — `since` the incident file's mtime,
 *               `expiresAt` null
 *               (each waits for a fixer outcome or an Eng Ops
 *               withdrawal, never a guessed deadline). Incidents whose
 *               prefix has no fixer never list — autofix's
 *               'refused'/'unknown-prefix' verdict is final by
 *               contract and the incident lane owns them. The open
 *               verdict applies `incidentOutcomeClosed`, the same
 *               predicate `runAutofix`'s skip check uses, over the
 *               whole ledger read — a persistently failing incident
 *               records its outcome once, so a bounded tail could
 *               lose the closing line and misclassify exactly the
 *               stuck rows this source exists to show. The scan stats
 *               names only — the incident markdown body is never
 *               opened, the writer's own invariant — and reads
 *               `incidents.jsonl` whole through `readStableRegularFile`
 *               under the ledger dir. A verified-absent `bus/core` dir
 *               is 'missing', an unsafe or unlistable one
 *               'unavailable' (the pending set unknown, never an empty
 *               list passed off as fact), a missing ledger a
 *               verified-empty outcome history — every incident then
 *               lists as never attempted — an unreadable or oversized
 *               one 'unavailable', and off-contract filenames or
 *               damaged ledger rows 'degraded' with the proven
 *               incidents as a floor. Act: `phm autofix --json`.
 *   cos-intake  chief-of-staff intake jobs still owed a worker pass, a
 *               finish or a replay — the unsettled `cos-*` rows of the
 *               shared job queue (`<runsDir>/queue/queue.v1.json`, the
 *               store `cosQueueStore`/`phm queue` read). Until now an ask
 *               queued by `phm fleet cos ask` or a channel receiver was
 *               invisible here until a draft existed. Each unsettled job
 *               lists once — warn `cos-intake-waiting` (READY and any other
 *               unsettled non-claimed status), info `cos-intake-held`
 *               (HOLD), warn `cos-intake-claimed` (a claim with no
 *               recorded finish: a pass may be in flight or may have
 *               died — never guessed), warn `cos-intake-blocked` (a failed
 *               attempt no covering replay descendant carries) — `since`
 *               the store's own recorded clock (null where it keeps none,
 *               e.g. a fresh READY), `expiresAt` null. Cos membership is
 *               proven as `pickCosJob` proves it: a `cos-intake` route in
 *               `acceptance` plus a `cos-<32 hex>` root reachable through
 *               `replayOf`; the `--job` citation is that root id. A
 *               verified-absent queue document is 'missing'; an unsafe,
 *               unreadable, oversized or non-`queue.v1` one 'unavailable';
 *               a malformed row or an unresolvable replay chain
 *               'degraded' with the proven jobs as a floor. No item is
 *               Mason-blocking. Act: `phm fleet cos status <id> --json`,
 *               then `phm fleet cos-work --json` or
 *               `phm queue replay --failed`.
 *   cos-delivery  chief-of-staff reply deliveries still owed a reconcile
 *               verdict — the `<runsDir>/cos/<id>.delivery.json` claims
 *               `deliverCosResult` writes on approval and
 *               `reconcileCosDelivery` settles by hand. Until now the
 *               only readers were `phm fleet cos status <id>`'s
 *               point-in-time lookup (the agent had to already know the
 *               id) and the desktop's capped newest-50 task list, while
 *               `reconcile.jsonl`'s backlog fold sees only PAST
 *               reconciles — so a reply whose send ended 'uncertain'
 *               (the transport threw; the reply may or may not have
 *               reached its channel) or whose 'sending' claim went
 *               stale past the ten-minute window (a crash mid-send)
 *               waited on a `phm fleet cos-reconcile` run nothing
 *               listed, and the still-open NEEDS-MASON approval line
 *               pointed at a re-approval the exclusive claim refuses.
 *               Each claim lists once under its own kind — warn
 *               `cos-delivery-uncertain` for the unproven outcome, warn
 *               `cos-delivery-orphaned` for the stale claim — `since`
 *               the delivery file's mtime, the read's own recorded
 *               time, `expiresAt` null: each waits for a reconcile
 *               verdict, never a guessed deadline. A 'sending' claim
 *               inside the window may still be in flight and never
 *               lists; 'sent' and 'declined' are settled and never
 *               list. The job id is the item's own `--job` citation.
 *               The scan applies the private-store gate every bounded
 *               record read here shares: a verified-absent `cos/` dir
 *               is 'missing', an unsafe or unlistable one
 *               'unavailable' — the pending set unknown, never an empty
 *               list passed off as fact — a delivery file that cannot
 *               be read or prove the writer's `{state}` contract, and
 *               a scan that hits its file or byte bound, report
 *               'degraded' with the proven claims as a floor. Act:
 *               `phm fleet cos status <id> --json`, then
 *               `phm fleet cos-reconcile <id> --delivered|--retry`.
 *   node-pool  drive.nodes jobs the router cannot place — the same
 *               `planRoutes` verdict `phm node plan`, `phm node status`
 *               and `phm node pull` share over the node registry
 *               (`readNodesRegistry`: `~/.ashlr/nodes/nodes.json`
 *               standalone, `node-pool/nodes.json` on a pool witness,
 *               `node-pool/primary-mirror.json` on a pool primary), so
 *               this source and those surfaces can never disagree.
 *               Until now a job enqueued on the node pool that no live
 *               node could take — no node in its owner scope, no node
 *               advertising a required cap, gh auth missing everywhere,
 *               every eligible node declining it, or a pending job
 *               carrying no owner scope at all (the router never assigns
 *               it and no node can pull it) — sat invisible here: the
 *               queue sources read the dispatchd ready queue and parked
 *               rows, the fleet-held fold reads runs-dir launch records,
 *               and every bus/feed/board read looks at bus work — while
 *               the stranded node job waited on a `phm node plan` run an
 *               agent had to already know to make. Each unrouted
 *               assignment lists once under its own kind — warn
 *               `node-pool-blocked` when every live node in the job's
 *               owner scope carries a cap, auth or decline fence (the
 *               fix is structural: join, rejoin with caps, sign in,
 *               re-enqueue), info `node-pool-waiting` when at least one
 *               in-scope node is fence-clean and only capacity blocks
 *               the job (the fix is the router's own wait-or-recover
 *               text), warn `node-pool-unscoped` for a pending job with
 *               no owner scope — with the router's own `fix` sentence as
 *               the detail (or the unscoped explanation), `since` the
 *               record's `enqueuedAt` (null when the job predates the
 *               field — unknown stays unknown) and `expiresAt` null: a
 *               stranded job waits for a node, a rejoin or a re-enqueue,
 *               never a guessed deadline. The job id is the item's own
 *               citation, so `--job` matches. The registry's own states
 *               apply: a verified-absent standalone store is 'missing',
 *               a worker role or corrupt store 'unavailable' (the
 *               pending set is unknown, never an empty list), and a pool
 *               mirror older than the view's freshness bound
 *               'unavailable' too — a stale snapshot cannot prove which
 *               jobs still wait. Act: `phm node plan`, `phm node status`.
 *   pins        packages staged under `~/.ashlr-runs/staged` awaiting
 *               Security review — the same `readStagedPins` section
 *               `phm approvals` and the desktop Approvals panel project.
 *               Until now a staged package — `phm caps generate
 *               --pin-stage` output the pin-stage tool has not pinned —
 *               waited at the Security gate with no inbox surface: the
 *               approvals sections listed team approvals, proposals and
 *               drafts but never the pin queue. Each staged entry lists
 *               once as a blocking warn `staged-pin` naming the directory
 *               and its file count — a floor when the projection's
 *               bounded walk truncated, said so in the detail — with
 *               `since` the entry's staged time and `expiresAt` null: the
 *               package is held until Security pins it, the same
 *               held-until-decided shape the other approvals items carry,
 *               and it waits for the pin review, never a guessed
 *               deadline. A missing staged root reads as an honest empty
 *               list; an unreadable one reports 'unavailable', never an
 *               empty queue passed off as fact. Act: `phm approvals` —
 *               the projection that owns the queue; the pin itself stays
 *               Security's.
 *   holds       Mason's explicit holds from `$ASHLR_HOME/holds.json` —
 *               the same `readHolds` section `phm approvals` projects:
 *               `{"holds":[{"id","title","detail?","since?",
 *               "resolvedAt?"}]}`, each listed until it carries
 *               `resolvedAt` or is removed. This is the owner's own
 *               hand-maintained hold list — advisory, not the
 *               mechanically enforced repo-hold store the fleet-held
 *               source reads (`~/.ashlr/authority/holds.json`) — so an
 *               agent that never opens `phm approvals` would work blind
 *               to what the owner said not to touch. Each open hold
 *               lists once as a warn `explicit-hold` naming its title,
 *               `since` the hold's own stamp when it parses as a time —
 *               unknown stays null — and `expiresAt` null: a hold stands
 *               until resolved, never a guessed deadline. A missing file
 *               is an honest empty list; an unreadable or malformed one
 *               reports 'unavailable'. Act: `phm approvals`.
 *   work-claims  the durable per-envelope work-claim journal's
 *               (`bus-work-claims/claims.json`, the same
 *               `inspectBusWorkClaims` read `agents bus work claims` and
 *               the `ashlr_agent_bus_work_claims` tool serve) unsettled
 *               expired rows — a claim acquired on a live bus envelope
 *               whose lease lapsed without `complete` or `release`, the
 *               managed run path settling every outcome itself, so a row
 *               in this state is a claim that died mid-flight: the
 *               envelope may still be live and re-claimable, but the
 *               claim-lifecycle view never says so. The `claim-drift`
 *               source compares only LIVE journal rows against the
 *               coordination table and the `bus` source lists the
 *               envelope as claimable work — neither answers "which
 *               claims expired without settling" after the lease is
 *               gone, so an agent auditing dropped work had to shell out
 *               to `work claims --state expired`. Each expired-unsettled
 *               row lists once as a warn `work-claim-expired` naming the
 *               envelope id, owner, cursor and stamps, `since` the lease
 *               deadline that lapsed and `expiresAt` null — the journal
 *               retains the row until the envelope's own TTL sweeps it,
 *               a bound the public view does not carry, so no guessed
 *               deadline. 'missing' is a verified-absent journal;
 *               'unavailable' an unreadable or invalid one, never an
 *               empty list passed off as fact. Act:
 *               `phm agents bus work claims --state expired`,
 *               `phm agents bus show`.
 *   bus-mirror  the dispatch→bus mirror's durable lag —
 *               `readBusMirrorLag` joins the feed's newest dispatch
 *               events against `<runsDir>/queue/bus-mirror.cursor` with
 *               the pass's own sort-and-skip rule, so this source and a
 *               live `mirrorDispatchToBus` pass can never disagree about
 *               which events are uncovered. The mirror only runs inside
 *               the verse server's bus API and its run state is
 *               in-process — a stopped server, a crashed loop or a host
 *               that never armed it leaves launches, publishes, lane
 *               holds, incidents and inbox arrivals silently absent from
 *               the bus with no surface saying so. Only *stale* pending
 *               events list: the pass ticks every 30 s, so a fresh
 *               uncovered tail is a pass mid-flight, not pending work —
 *               the item fires once the oldest uncovered event proves
 *               older than the read's stale bound. One warn
 *               `bus-mirror-lag` item names the stale count, the pending
 *               mirror work (a floor when the feed's omitted/windowed
 *               coverage hides older rows — said so in the detail), the
 *               cursor's state, when the debt began (`since` the oldest
 *               pending event's proven instant, null when none parses)
 *               and the newest pending event's kind and text; the pending
 *               events' `RQ-PHX-*` tokens are the item's job citations.
 *               `expiresAt` stays null — the debt stands until a pass
 *               clears it, never a guessed deadline. An unreadable cursor
 *               degrades the source outright; partial feed coverage
 *               (omitted or windowed rows) degrades it alongside a listed
 *               item, where the pending total is then a proven floor —
 *               while a throwing or unobserved feed read is
 *               'unavailable' and a feed with no complete events is
 *               'missing', never an empty backlog passed off as fact.
 *               Act: `phm agents bus status --json` — the bus health
 *               read; the mirror itself arms inside the verse server's
 *               bus API.
 *   orchestration  receipts in the leader orchestration journal that can
 *               never resolve — the `queue/specialists/orchestration.json`
 *               assignment journal `orchestrateFleet` appends on every
 *               `phm fleet orchestrate --apply` and the chief-of-staff
 *               peer-plan apply path, read through the same bounded,
 *               symlink-refusing `readLedgerFile` the improve lane's
 *               orchestration backlog applies, at the writer's own 1 MiB
 *               `readSpecialistFile` bound and under the writer's own
 *               `journalSchema`, so a file this read calls 'unavailable'
 *               is exactly the file that makes every apply run throw
 *               before planning. Until now the only readers were the
 *               fleet-orchestration-read MCP tool and the backlog's
 *               recurring-work cells: a send that died mid-flight (a
 *               'reserved' receipt — the apply loop persists the
 *               reservation BEFORE `sendPeerMessage` and no code path
 *               ever transitions it out, so every reserved receipt older
 *               than the send window is permanent), an assignment no
 *               finish observation ever released (an 'admitted' receipt
 *               past the module's own 168-hour outcome window), a
 *               journal at 80% of the schema's 2000-receipt cap, and a
 *               candidate file that fails the read or schema each pin a
 *               specialist busy forever or stop the whole coordination
 *               cycle — and none had a pending-work surface. Each stuck
 *               receipt lists once as a warn `orchestration-reserved` or
 *               `orchestration-stale` naming specialist, job and lane,
 *               `since` the recorded `assignedAt` (null when unparseable)
 *               and `expiresAt` null — the receipt waits for journal
 *               repair or a finish observation, never a guessed
 *               deadline; the job id is the item's own `--job`
 *               citation. Each near-cap journal lists once as warn
 *               `orchestration-capacity` and each unreadable one as warn
 *               `orchestration-invalid`, both `since`/`expiresAt` null.
 *               A 'reserved' receipt inside the one-hour send grace is
 *               not yet provably stuck — a live apply may hold it — so it
 *               stays unlisted rather than claimed dead. Both writer
 *               locations are read (the runs-dir specialists directory
 *               and the `~/.ashlr-runs` default), deduped by directory,
 *               receipts merged by their sha256 key; every candidate
 *               verified-absent is 'missing', any unreadable file
 *               degrades the source with the proven items as a floor,
 *               and no item is Mason-blocking. Act: `phm fleet
 *               orchestrate --json` — the advisory rerun that reports
 *               the same unresolved list.
 *   leader-office  open assignments in the Leader office store
 *               (`~/.ashlr/vision/leader/office.json`) — the RQ work
 *               `phm leader ask|assign` recorded that `phm leader status`
 *               reports as `priorities` and only the Leader pane and
 *               `phm leader org` showed until now: an agent checking the
 *               one pending view could not see work the office had
 *               assigned, proposed, blocked on a claim conflict or
 *               escalated to the owner (`readLeaderOfficePending`, the
 *               same `openAssignments` filter `leaderStatus` applies —
 *               every status but 'done' — so the surfaces can never
 *               disagree about what is still open). An `escalated` row is
 *               the office's hard-limit verdict — secrets, money, an
 *               outside send, owner-data destruction or wording it could
 *               not clear — so it lists as warn `leader-office-escalated`
 *               blocking on the owner, the same class the needs-you
 *               hard-limit items carry; `blocked` (the RQ's claim is held
 *               by another lane) and `proposed` (recorded but never put on
 *               the bus without a standing grant) list as warn
 *               `leader-office-open`, and `assigned`/`in_progress` as info —
 *               tracked work the router already admitted. `since` is the
 *               assignment's recorded `updatedAt` — null when it does not
 *               parse, never invented; `expiresAt` stays null: an
 *               assignment carries a `due` target date, not a deadline it
 *               expires on; `jobIds` cites the row's own `rq` — the work
 *               item id `--job` already matches. A verified-absent office
 *               file is 'missing' (no assignment can exist) and an
 *               unreadable or invalid one 'unavailable' — an open
 *               assignment it may hide stays unknown, never an empty
 *               office passed off as fact. Act: `phm leader status`,
 *               `phm leader assign`.
 *
 * Ordering is the same deterministic contract the Needs-you surfaces use
 * (decide/needs-you.ts): severity band first, then the pure priority
 * heuristic, then expiry, then newest. `options.filter` narrows the returned
 * items by stored source, severity, blocking, job citation or appearance
 * time while every
 * per-source report stays unfiltered. Never a model call, never throws, and
 * never mutates: a degraded store reports its source state and the remaining
 * sources still list. Bus work bodies are untrusted data — titles are scrubbed
 * and single-lined, never dispatched. Deep links are command text only;
 * claiming coordinates work and grants no execution authority.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { busWorkFeedHoldIndex, busWorkFeedJobIdsBlockedByKey, busWorkFeedJobIdsInRepo, busWorkFeedRepoKey, busWorkJobDivergedResult, BUS_FEED_OPEN_STATUSES, readBusWorkFeed, type BusWorkFeedJob, type BusWorkFeedReadResult } from '../agents/bus-work-feed-read.js';
import { busBodyFallbackSummary, busBodyForumMention, busBodyInReplyTo, busBodyJobIds, busBodySummary, readAllWakes,
  type AgentWakeRow, type AllWakesPage } from '../agents/bus-unified.js';
import { coordinationRowBlocks, listCoordination, COORDINATION_MAX_ROWS, COORDINATION_STATUS_MAX_ROWS, type WorkStatusView } from '../agents/claim-store.js';
import { readHolds, readPendingProposals, readStagedPins, readTeamApprovals, type HoldItem, type ProposalApprovalItem, type StagedPinItem, type TeamApprovalItem } from '../approvals/surface.js';
import { listDrafts, type Draft } from '../cos/drafts.js';
import { cosDir, isCosJobId, parseCosIntakeRoute, resolveCosRunsDir } from '../cos/intake.js';
import { isEnoent, QUEUE_JOB_ID_PATTERN, QUEUE_STATUSES } from '../queue/schema.js';
import { commsRunsRoot, listDrafts as listCommsAgentDrafts, readInbox as readCommsAgentInbox, type CommsDraft, type CommsDraftsRead, type InboxRead, readOwnerApprovals, type OwnerApprovals } from '../comms-agent/store.js';
import { compareRanked, needsYouPriorityHeuristic, type AttentionItem, type NeedsYouPriority, type RankedAttentionItem } from '../decide/needs-you.js';
import { NEEDS_YOU_PRIORITIES } from '../decide/registry.js';
import { busPathMissing, scanBusInbox, BUS_INBOX_ORDINARY_CAPACITY, BUS_INBOX_SNAPSHOT_VERSION, type BusInboxReceipt, type BusInboxScan } from '../fleet/bus-inbox.js';
import { BUS_HOPLOG_MAX_BYTES, readBusHoplogTail, type BusHoplogTail } from '../fleet/bus-hoplog.js';
import { createBusMailbox, type BusMailboxPendingMessage } from '../fleet/bus-mailbox.js';
import { BUS_BOARD_MAX_BYTES, BUS_BOARD_MAX_RECORDS, readBusBoardCapacity, readBusBoardPending, type BusBoardCapacityRead, type BusBoardPendingRead } from '../fleet/bus-board.js';
import { busBoardDeliveryText } from '../fleet/bus-delivery.js';
import { defaultContextReplySpoolDir, listContextReplySpool, SPOOL_MAX_RECORDS, type ContextReplySpoolListing } from '../fleet/context-reply-spool-read.js';
import { BUS_PROTOCOL_KEY, isClaimableWork, type BusPriority } from '../fleet/bus-envelope.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { busReplyCitations, handoffAnswerScope, isWorkerHandoffBody, workerHandoffAnswered, type BusReplyCitation, type HandoffAnswerScope } from '../fleet/handoff-body.js';
import { AGENT_REGISTRY_MAX_BYTES, AGENT_REGISTRY_MAX_CHANNELS, AGENT_REGISTRY_MAX_IDENTITIES, agentChannelNameSchema, readAgentRegistry, resolveAgent, type RegistryRead } from '../agents/bus-identity.js';
import { ownerChatRoot, ownerReceiptDir, readOwnerChatReceipts, type OwnerChatReceipt } from '../agents/chat-owner-receipts.js';
import { inspectBusWorkClaims, CLAIM_MAX_ROWS, type BusWorkClaimsInspection } from '../fleet/bus-work-claims.js';
import { readBusMirrorLag, type BusMirrorLagRead } from '../fleet/bus-mirror-dispatch.js';
import { readNeedsMason, type NeedsMasonItem, type NeedsMasonReadResult } from '../fleet/needs-mason-resolve.js';
import { readNeedsMasonReplyDeliveries, type NeedsMasonReplyDeliveryReport } from '../fleet/needs-mason-relay.js';
import { readPlanLogReplies } from '../fleet/mason-outbox.js';
import { readBoardNotifyAttemptsJournal, type BoardNotifyAttemptsRead } from '../fleet/work-board-notify.js';
import { loadConfigReadOnly, loadConfigReadOnlyStrict } from '../config.js';
import type { AshlrConfig } from '../types.js';
import { assertMetadata } from '../connectors/profile.js';
import { readEmailDropConfig, readEmailDropInbox } from './email-drop-config.js';
import { probeOutboxDir, readEmailOutbox, type EmailOutboxEntry, type EmailOutboxListing } from './email-outbox.js';
import { gmailArchivePlanLatestPath, readGmailArchivePlanLatest } from './gmail-archive-plan-latest.js';
import { readLinkedInDrop, type LinkedInMessage } from './linkedin-drop.js';
import { readOwnerAwaitingReplies, readOwnerMirrorPending, readOwnerUndeliveredReplies, type OwnerAwaitingReplies, type OwnerMirrorPendingRead, type OwnerUndeliveredReplies } from './owner-thread.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir } from './owner-channel.js';
import { readOwnerPairPending, type OwnerPairPendingRead } from './owner-pair-pending.js';
import { OWNER_REPLY_LEDGER_MAX_KEYS, readOwnerReplyLedger, type OwnerReplyLedgerRead } from './owner-reply-ledger.js';
import { readInboxAcks, type InboxAcksRead } from '../fleet/inbox-acks-read.js';
import { inboxEntryMs } from '../fleet/inbox-ack-match.js';
import { commsRequestAgeStartMs, commsRequestTtlMs, DEFAULT_REQUEST_TTL_HOURS, pendingSendFailures, readCommsRequests, type CommsRequest, type CommsRequestsRead } from './requests.js';
import { probePauseState, type PauseProbe } from './pause.js';
import { devinConsumptionConnectionUnconfirmed, readDevinTaskInventory, type DevinTaskInventory } from '../devin/store.js';
import { DEVIN_ATTENTION_TASK_LIMIT, devinTaskAttentionItems } from '../devin/task-attention.js';
import { readAgentConversations, plainAge, waitingRequest, type AgentConversations } from '../fleet/agent-conversations.js';
import { readSlackJournal, type SlackJournalRead, type SlackObservation } from '../agents/slack-journal.js';
import { readSlackOutboundJournal, type SlackOutboundRead, type SlackOutboundRow } from '../agents/slack-outbound.js';
import { readSlackSendReceipts, type SlackSendReceiptRead } from '../agents/slack-send-receipts.js';
import type { SentReceipt } from '../agents/slack-reply-binding.js';
import { readSlackRequestTrace, type SlackRequestTraceRead, type SlackTraceRow } from '../agents/slack-request-trace.js';
import { isSlackChannelId, isSlackTs } from '../agents/slack-network.js';
import { JOB_THREAD_PREFIX, parseSince } from '../fleet/agent-messages.js';
import { classifyNeedsYou } from '../needs-you/classify.js';
import { inspectSeatStoreSizes, planSeatHandoffs, readSeatHandoffNotices, seatHandoffFeedCitation, SEAT_FILE_MAX_BYTES,
  type SeatHandoffNoticeOwed, type SeatHandoffNoticesRead, type SeatHandoffsPlan, type SeatStoreFileSize, type SeatStoreSizes } from '../bots/seats.js';
import type { WorkDispatchJournal } from '../agentnet/work-dispatch-journal.js';
import { busBodyKind, parseClaimKey, workResultBodySchema } from '../agents/bus-v2-schema.js';
import { buildPeerInboxAdmission, peerInboxAdmittedCallsigns, peerInboxLiveCallsigns } from '../agents/peer-inbox-admission.js';
import { realHome } from '../real-home.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { z } from 'zod';
import { DEFAULT_TEAM } from '../teams/tools.js';
import { scrubSecrets } from '../util/scrub.js';
import { classifyTeammateIntent, readTeammateTexts, type TeammateText } from './imessage-teammate-inbox.js';
import { listTeammateTasks, TEAMMATE_TASK_LEDGER_MAX_TASKS } from './imessage-teammate-tasks.js';
import { PATCH_RECEIPT_SCAN_MAX, readPatchReceipts } from './imessage-patch-transfer.js';
import { readFindingsBridgePending, type FindingsBridgePendingRead } from './imessage-findings-bridge.js';
import { CHANNEL_BUS_TTL_MS } from '../fleet/channel-bus-publish.js';
import { readChannelReceipts, CHANNEL_RECEIPT_LIMIT, type ChannelReceiptsRead } from '../fleet/channel-dedupe-store.js';
import { CHANNEL_DEDUPE_WINDOW_MS } from '../fleet/channel-envelope.js';
import { readTeammateResponderReceipts, TEAMMATE_JOB_QUEUED_TTL_MS, TEAMMATE_RESPONDER_MAX_JOBS, TEAMMATE_RESPONDER_MAX_REPLIES, TEAMMATE_RESPONDER_OPEN_REPLY_STATES, type TeammateResponderRead } from './imessage-teammate-receipts.js';
import { teammateReplyGapFromInbox, type TeammateReplyGap } from './teammate-reply-gap.js';
import { imessageStateDir } from '../integrations/imessage.js';
import { readLeaderThreadUndelivered, type LeaderThreadUndeliveredRead } from '../vision/leader-thread.js';
import { readLeaderNetworkState, type LeaderNetworkStateRead } from '../agents/leader-network-read.js';
import { LEADER_REPLIES_LEDGER_FILE, readLeaderRepliesLedger, type LeaderRepliesLedgerRead } from './leader-replies-ledger.js';
import { replyTime } from '../fleet/mason-outbox.js';
import { readFleetCoordinationPending, readFleetBoard, type FleetCoordinationPending } from '../fleet/coordination.js';
import { CLAIM_NOTICE_VIEW_ROWS, readClaimNoticeView, type ClaimNoticeView } from '../fleet/claim-notice-view.js';
import { readClaimStoreDrift, type ClaimDriftRow, type ClaimStoreDrift } from '../fleet/claim-store-drift.js';
import { listSessionHandoffs, type SessionHandoffList } from '../agents/session-handoff.js';
import { inspectAgentSessions, type SessionInspection } from '../agents/session.js';
import { handoffPressure } from '../agents/session-handoff-schema.js';
import { ashlrHome } from '../cloud/store.js';
import { listWorkBoard, WORK_BOARD_MAX_LIMIT, type WorkBoardResult } from './work-board.js';
import type { WorkItemState } from './work-item-state.js';
import { readKillSwitch, type KillSwitchReadResult } from '../sandbox/policy.js';
import { readStuckQueue, type StuckJob } from '../queue/stuck.js';
import { readStuckJobs, type StuckJob as RunningStuckJob, type StuckJobsReport } from '../fleet/running-stuck.js';
import { readStuckFixes, type StuckFixRow } from '../fleet/stuck-fixes.js';
import { readStrandedWork, type StrandedItem } from '../fleet/stranded-work.js';
import { readStrandedBranches, type StrandedBranch } from '../fleet/stranded-branches.js';
import { readDispatchStuckJobs, type DispatchStuckRead } from '../fleet/dispatch-stuck.js';
import type { StuckJob as DispatchStuckJob } from '../fleet/stuck-jobs.js';
import { isDependencyParkedReason, readFleetQueue, type FleetQueueV1, type ParkedGroup, type ParkedMetDep, type ParkedUnmetDep } from '../fleet/runs-parked-queue.js';
import { readReadyDefects, readyDefectJobId, type ReadyDefectReason, type ReadyDefectsV1, type ReadyQueueDefect } from '../fleet/ready-defects.js';
import { readFleetRunsDirState, type FleetRunsDirState } from '../fleet/runs-dir-state.js';
import type { NotRunningRow } from '../fleet/fleet-held.js';
import { readFleetMainHealth, type FleetMainHealthV1 } from '../fleet/main-health.js';
import { readNodesRegistry, type NodesRegistry } from '../fleet/nodes-view.js';
import { jobBlockers, liveNodes, planRoutes, routable } from '../drive/nodes/router.js';
import { readChannelHealth } from '../fleet/channel-health.js';
import { readChannelsOverview } from '../fleet/channels-overview.js';
import type { ChannelsOverview } from '../fleet/channels-schema.js';
import { readTelegramHealth, telegramEnabled } from '../integrations/telegram.js';
import type { readAppsRecoveryInvocations } from '../fleet/apps-recovery-invocations.js';
import type { appsRecoveryVerdict } from '../fleet/apps-recovery-verdict.js';
import {
  incidentDir, incidentOutcomeClosed, incidentsLedgerPath, parseIncidentFilename,
  readIncidentStatusesDetailed, terminalIncident,
} from '../autofix/incidents.js';
import { DEFAULT_STUCK_MIN, type IncidentStatusLine } from '../autofix/types.js';
import { isAgentId } from '../fleet/forum/canon.js';
import { pendingForumPosts, unansweredForumMentions, unansweredReviewRequests, type ForumMentionAwaiting } from '../fleet/forum/pending.js';
import { inspectForumStore, readState as readForumState, type ForumStoreInspection } from '../fleet/forum/store.js';
import { FORUM_CHANNEL_IDS, FORUM_POST_MAX, FORUM_THREAD_MAX, type ForumPost } from '../fleet/forum/types.js';
import { readPeerLedger, type PeerLedgerReport } from '../agentnet/peer-ledger.js';
import { forumRoot } from '../fleet/forum/view.js';
import { readTrailClaims, type TrailClaimsRead, type TrailClaimView } from '../stigmergy.js';
import { readJobControlLedger } from '../fleet/job-control.js';
import { JOB_CONTROL_FILE, jobControlRecordLabel, type JobControlLedgerRow } from '../fleet/job-control-types.js';
import { parseOrderAt, readOrderTrace, type OrderTraceV1 } from '../fleet/order-trace.js';
import { planOrderMergeNotices, readOrderNoticeLedger, type OrderMergeNotice } from '../fleet/order-notice-plan.js';
import { journalSchema, orchestrationJournalPath, type OrchestrationJournal } from '../fleet/orchestration-journal.js';
import { readLedgerFile, readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import {
  IMESSAGE_ACK_SENDS_FILE, IMESSAGE_ACK_SENDS_FUTURE_SKEW_MS, IMESSAGE_ACK_SENDS_WINDOW_MS, parseImessageAckSendJournal,
} from './imessage-ack-evidence.js';
import { FLEET_NEEDS_YOU_LEDGER_KINDS, FLEET_NEEDS_YOU_LEDGER_WINDOW_MS, needsYouFrom } from '../fleet/fleet-needs-you.js';
import { listRepoHolds } from '../fleet/quarantine.js';
import { readLedger } from '../authority/ledger.js';
import type { LedgerReadResult } from '../authority/types.js';
import type { RepoHold } from '../fleet/fleet-types.js';
import type { NeedsYouItem } from '../verse/workbench-types.js';
import { readLeaderOfficePending, type LeaderOfficePendingRead } from '../agents/leader-office.js';

export const UNIFIED_INBOX_MAX_ITEMS = 200;
/** Longest `--contains` needle the unified view accepts; the title/detail text it matches is already bounded far shorter. */
export const UNIFIED_INBOX_CONTAINS_MAX = 512;
/** Longest `--id` value the unified view accepts — a `<source>:<ref>` item id is a bounded machine label, never free text. */
export const UNIFIED_INBOX_ID_MAX = 256;
/** The `--id` value rule: a non-empty printable label of at most UNIFIED_INBOX_ID_MAX chars — the same shape every bus read's `--id` takes, widened for the namespaced `<source>:<ref>` form. */
const UNIFIED_INBOX_ITEM_ID = /^[\x21-\x7e]+$/;
export const isUnifiedInboxItemId = (value: string): boolean =>
  value.length <= UNIFIED_INBOX_ID_MAX && UNIFIED_INBOX_ITEM_ID.test(value);
const TITLE_MAX = 160;
const DETAIL_MAX = 300;
const SUGGESTED_LEASE_MS = 600_000;
/** Read bound for one orchestration journal — the same 1 MiB
 * `readSpecialistFile` applies inside `orchestrateFleet`, so a
 * 'too-large' verdict here is exactly the verdict the apply loop's own
 * read reaches. */
const ORCHESTRATION_JOURNAL_MAX_BYTES = 1024 * 1024;
/** A 'reserved' receipt younger than this may be a send still inside the
 * apply window — `sendPeerMessage`'s own 30-second Slack bound sits far
 * inside the hour — so it stays unlisted rather than claimed stuck;
 * older is dead by construction since no transition out of 'reserved'
 * exists. */
const ORCHESTRATION_RESERVED_GRACE_MS = 3_600_000;
/** Age past which an 'admitted' receipt counts as stale: the
 * orchestration module's own 168-hour outcome window
 * (`buildOutcomeMetrics` `hours: 168` in orchestrate.ts) — far beyond
 * any legitimate job lifetime. Mirrors ORCHESTRATION_STALE_ADMITTED_MS
 * in improve/orchestration-backlog.ts, which the comms layer cannot
 * import without inverting the improve→comms dependency direction. */
const ORCHESTRATION_STALE_ADMITTED_MS = 7 * 24 * 60 * 60 * 1000;
/** Total receipts at which a journal lists the capacity item: 80% of
 * `journalSchema`'s `.max(2000)`, early enough to act before the apply
 * loop's 'Orchestration receipt capacity reached' throw. Mirrors
 * ORCHESTRATION_CAPACITY_WARN in improve/orchestration-backlog.ts. */
const ORCHESTRATION_CAPACITY_WARN = 1600;
/** Every bounded comms-store leg lists its approaching-capacity item at
 * 80% of the store's own write bound — the same early-warning share the
 * orchestration journal's capacity item applies. */
const STORE_CAPACITY_WARN_SHARE = 0.8;
/** The leader-reply send ledger's whole-file read bound —
 * `readPrivateFileCapped`'s cap inside `sendLeaderReplies`' `readClaimed`,
 * which throws 'ledger unreadable' once
 * `<imessageStateDir>/leader-sent.jsonl` passes it. Duplicated rather than
 * imported from the send module — the same convention
 * `leader-replies-ledger.ts` and `improve/leader-replies-backlog.ts` keep —
 * so the writer stays out of this read's import closure; if the writer's
 * bound moves, move this with it. */
const LEADER_REPLIES_LEDGER_MAX_BYTES = 1024 * 1024;

/** Every pending-work source the unified view can report, in display order. */
export const UNIFIED_INBOX_SOURCES = [
  'needs-you', 'needs-you-delivery', 'imessage', 'teammate-tasks', 'teammate-responder', 'imessage-patches', 'teammate-findings', 'owner-thread',
  'owner-delivery', 'owner-reply', 'owner-mirror', 'owner-pair', 'owner-chat', 'channel-mirror', 'inbox-acks', 'imessage-ack-sends', 'drafts', 'comms-mail', 'comms-agent', 'bus', 'mailbox', 'context-replies', 'board', 'work-board', 'board-notify', 'conversations', 'wakes', 'seats',
  'peer-dispatch', 'peer-inbox', 'session-handoff', 'agent-sessions', 'org-outbox', 'subagents', 'gmail', 'linkedin', 'requests', 'email-inbox', 'email-outbox', 'team-approvals', 'proposals', 'slack',
  'slack-sends', 'slack-replies', 'slack-outbound', 'leader-delivery', 'leader-network', 'leader-replies', 'coordination', 'claim-drift', 'claim-notices',
  'send-gate', 'devin-consumption', 'devin-tasks', 'router-queue', 'jobs-stuck', 'channel-health', 'channels', 'queue-parked', 'queue-defects',
  'stuck-fixes', 'stranded-work', 'stranded-branches', 'dispatch-stuck', 'apps-recovery', 'forum', 'trail',
  'job-control', 'orders', 'fleet-live', 'fleet-held', 'main-health', 'autofix-incidents', 'cos-intake', 'cos-delivery', 'node-pool', 'pins', 'holds', 'work-claims',
  'orchestration', 'bus-mirror', 'leader-office', 'store-capacity'
] as const;
export type UnifiedInboxSource = (typeof UNIFIED_INBOX_SOURCES)[number];
export const isUnifiedInboxSource = (value: string): value is UnifiedInboxSource =>
  (UNIFIED_INBOX_SOURCES as readonly string[]).includes(value);
export type UnifiedInboxSourceState = 'healthy' | 'missing' | 'degraded' | 'unavailable';
export type UnifiedInboxSeverity = 'info' | 'warn' | 'high';
const UNIFIED_INBOX_SEVERITIES: readonly UnifiedInboxSeverity[] = ['info', 'warn', 'high'];
export const isUnifiedInboxSeverity = (value: string): value is UnifiedInboxSeverity =>
  (UNIFIED_INBOX_SEVERITIES as readonly string[]).includes(value);
/** The attention-priority vocabulary every item's computed `priority` field draws from — the same `NEEDS_YOU_PRIORITIES` decide/needs-you ranks on, so a `priority` filter and the displayed order can never disagree. */
export const UNIFIED_INBOX_PRIORITIES = NEEDS_YOU_PRIORITIES;
export const isUnifiedInboxPriority = (value: string): value is NeedsYouPriority =>
  (UNIFIED_INBOX_PRIORITIES as readonly string[]).includes(value);
/** Every pending-item kind the unified view can report. Most kinds are 1:1
 * with their source; the `bus` source splits into
 * `bus-work`/`bus-handoff`/`bus-dead-letter`/`bus-notice`, the `board` source into
 * `board-delivery`/`board-task`, `work-board` into its three pending
 * states and `claim-drift` into its three row
 * classes, the `queue-parked` source into its dependency-gate
 * waiting/stale split plus one `parked-group` item per non-dependency
 * parked reason and lane, the `fleet-held` source into the fold's four
 * not-running classes, the `main-health` source into its red-main,
 * guardian-off and guardian-stale verdicts, the `cos-intake` source into its waiting/held/claimed/blocked split, the `cos-delivery` source into its uncertain-outcome and orphaned-claim split, the `autofix-incidents` source into its failed-outcome and still-open split, the `teammate-findings` source into its owed-row, owed-announcement and unreadable-watermark split, the `slack-outbound` source into its unconfirmed-send, refused-send, halted-pass and degraded-pass split, the `board-notify` source into its refused/unavailable/no-sender send and plan-drop split, and `forum-mention` is shared by two sources —
 * the `bus` source's live `forum.mention` wake and the `forum` source's
 * durable unanswered-mention post — and `work-claims` reports each expired unsettled journal row once as `work-claim-expired` — so `kind` is the finer classification
 * `--kind` filters on. */
export const UNIFIED_INBOX_KINDS = [
  'needs-you', 'needs-you-delivery', 'teammate-text', 'teammate-task', 'teammate-reply', 'teammate-work', 'teammate-reply-late', 'patch-transfer-failed', 'teammate-finding-owed', 'teammate-patch-owed', 'teammate-findings-unreadable', 'owner-message',
  'owner-reply-undelivered', 'owner-reply-unconfirmed', 'owner-mirror-pending', 'owner-pair-waiting', 'owner-chat-pending', 'channel-mirror-pending', 'inbox-ack', 'imessage-ack-send-failed', 'draft-approval', 'comms-mail', 'comms-approvals', 'bus-work', 'bus-handoff', 'bus-dead-letter', 'bus-notice', 'forum-mention', 'forum-commitment', 'forum-proposal', 'forum-review-request', 'mailbox-message', 'context-reply',
  'board-delivery', 'board-task', 'work-board-received', 'work-board-assigned', 'work-board-blocked',
  'board-notify-send-refused', 'board-notify-send-unavailable', 'board-notify-send-no-sender', 'board-notify-plan-dropped',
  'agent-thread', 'wake-hint', 'seat-handoff', 'seat-notice', 'peer-dispatch-result', 'peer-message', 'session-handoff', 'agent-session-rescheduling', 'org-membership', 'subagent-plan', 'gmail-over-target',
  'linkedin-message', 'comms-request', 'comms-request-undelivered', 'email-inbound', 'email-stuck', 'team-approval',
  'inbox-proposal', 'slack-request', 'slack-send-unconfirmed', 'slack-reply-unanswered', 'slack-reply-uncertain',
  'slack-send-uncertain', 'slack-send-refused', 'slack-notice-halted', 'slack-notice-degraded', 'leader-message-undelivered',
  'leader-request', 'leader-request-incomplete', 'leader-reply-unconfirmed', 'leader-digest-unconfirmed',
  'leader-reply-failed', 'leader-reply-orphaned', 'leader-reply-unclaimed',
  'coordination-message', 'coordination-assignment', 'coordination-return-unposted',
  'claim-drift-bus', 'claim-drift-coordination', 'claim-drift-owner',
  'claim-unbound', 'claim-notice-pending', 'claim-notice-delivery-unproven',
  'send-gate-kill', 'send-gate-pause', 'devin-consumption-unconfirmed', 'devin-task-waiting', 'devin-task-failed', 'router-queue-job',
  'stuck-ghost', 'stuck-job',
  'channel-blocked', 'channel-degraded', 'channel-unknown',
  'parked-dep-waiting', 'parked-dep-stale', 'parked-group', 'queue-defect', 'stuck-fix',
  'stranded-worktree', 'stranded-branch', 'dispatch-stuck',
  'apps-recovery-retrying', 'apps-recovery-silent', 'apps-recovery-failed',
  'trail-claim', 'job-control-request', 'order-uncovered', 'order-notice-pending',
  'owner-hold', 'quarantine', 'revert', 'owner-lane-pr',
  'held-launch', 'idle-lane', 'launched-no-finish', 'finished-no-publish',
  'main-red', 'main-guardian-off', 'main-guardian-stale',
  'autofix-incident-failed', 'autofix-incident-open',
  'cos-intake-waiting', 'cos-intake-held', 'cos-intake-claimed', 'cos-intake-blocked',
  'cos-delivery-uncertain', 'cos-delivery-orphaned',
  'node-pool-blocked', 'node-pool-waiting', 'node-pool-unscoped',
  'staged-pin', 'explicit-hold',
  'work-claim-expired',
  'bus-mirror-lag',
  'orchestration-reserved', 'orchestration-stale', 'orchestration-invalid', 'orchestration-capacity',
  'leader-office-escalated', 'leader-office-open',
  'store-capacity',
] as const;
export type UnifiedInboxKind = (typeof UNIFIED_INBOX_KINDS)[number];
export const isUnifiedInboxKind = (value: string): value is UnifiedInboxKind =>
  (UNIFIED_INBOX_KINDS as readonly string[]).includes(value);

export interface UnifiedInboxItem extends AttentionItem {
  /** Stable, namespaced: `<source>:<ref>` (e.g. `drafts:d-0123…`). */
  readonly id: string;
  readonly source: UnifiedInboxSource;
  readonly kind: UnifiedInboxKind;
  readonly severity: UnifiedInboxSeverity;
  readonly priority: NeedsYouPriority;
  readonly blocking: boolean;
  readonly title: string;
  readonly detail: string | null;
  /** ISO time the item appeared; null when the store keeps none. */
  readonly since: string | null;
  /** ISO time it stops being actionable (a bus TTL); null when none. */
  readonly expiresAt: string | null;
  /**
   * Every job id the item provably names, sorted — the citation set each
   * source's own `--job` rule keys on: a bus or mailbox envelope's
   * `busBodyJobIds` body citation, a feed job's own id, a board task's
   * `itemId` (a delivery carries the itemIds of the tasks on its thread,
   * the job-carrying-thread rule `BusBoard.pendingFor` applies), a
   * conversation thread's `jobs`, a work-status registry row's own job id, a teammate task's `jobId`, a seat handoff's
   * node-job refs plus the feed jobs each bus-claim ref's key provably
   * blocks, a peer-dispatch receipt's peer-announced `jobId`, a
   * session-handoff journal's job id, a router-queue row's own READY id, a
   * jobs-stuck marker's own job id, a queue-parked row's own job id plus
   * the gate ids it names, a queue-defect row's own job id when its first
   * cell is a dispatchd-valid non-status id, a stuck-fix row's own job id, a
   * stranded-work row's own job id, a stranded-branches row's own job
   * id, a trail marker's own jobId, a
   * job-control request's own job id, a dispatch-stuck row's own job id,
   * an orchestration receipt's own job id, a cos-delivery claim's own job id, a fleet-held job row's own job
   * id (its idle-lane rows name a lane,
   * never a job), a node-pool row's own drive.nodes job id, an agent
   * session's last-turn queue job id, or a leader-office assignment's `rq`.
   * Absent when the item names no job — unknown stays out of a
   * `--job` match rather than being guessed in.
   */
  readonly jobIds?: readonly string[];
  /** Sorted bus channel names from the recipient addresses this item projects.
   * Owner-thread channels and unproven addresses are not bus channel citations. */
  readonly channels?: readonly string[];
  /** Sorted bus topic names from the `group:<room>:<topic>` recipient addresses
   * this item projects — the same `groupAddressTopicOf` verdict every bus
   * `--topic` read applies, so a topic citation exists exactly where that
   * filter could match. Owner-thread channels and unproven addresses are not
   * bus topic citations. */
  readonly topics?: readonly string[];
  /** Deep-link commands that act on this item, most direct first. */
  readonly act: readonly string[];
}

export interface UnifiedInboxSourceReport {
  state: UnifiedInboxSourceState;
  /** Pending items the source found (before the global cap), never narrowed
   * by a view `filter`: it is the store-health report, so a filtered read
   * cannot hide a busy or degraded source behind an empty match set. Null
   * when `state` is 'unavailable' — an unreadable store's pending total is
   * unknown, never a fabricated 0; 'missing' is a verified-empty store, so
   * its real total is 0, and 'degraded' still counts the items found while
   * the state flags the partial read. */
  pending: number | null;
}

/**
 * Optional narrowing of the returned item list. Every dimension is a stored
 * item field — never a derived guess — and the dimensions AND together. An
 * empty or absent filter is an unfiltered read.
 */
export interface UnifiedInboxFilter {
  /** Keep only items this source contributed. */
  source?: UnifiedInboxSource;
  /** Keep only items of this kind — the item's own classification, finer
   * than `source` where one source emits several kinds (the `bus` source's
   * `bus-work`/`bus-handoff`/`bus-dead-letter` split, the `board` source's
   * `board-delivery`/`board-task` split). */
  kind?: UnifiedInboxKind;
  /** Keep only items at this severity band. */
  severity?: UnifiedInboxSeverity;
  /** Keep only items whose computed attention `priority` — the deterministic
   * `needsYouPriorityHeuristic` value every item's `priority` field carries
   * and the display order ranks on — strictly equals this `now`, `today`,
   * `this-week` or `whenever`. The same value the `[priority]` tag on each
   * row shows, so "only what needs attention now" is one filtered read;
   * distinct from a bus envelope's `P0..P3` band, which is source data the
   * item may or may not cite. */
  priority?: NeedsYouPriority;
  /** Keep only blocking items when true, only non-blocking when false. */
  blocking?: boolean;
  /** Keep only the item whose stable namespaced id (`<source>:<ref>`, the
   * id every row reports) strictly equals this value — the same exact-id
   * match every bus read's `--id` applies, so an agent holding a cited item
   * id re-resolves exactly that item across every source in one read rather
   * than guessing which source read to run. `--contains` never sees the id
   * (it searches title/detail only) and `--job` matches the citation set,
   * not the item id, so this is the one dimension that pinpoints a single
   * projected item. Callers bound the raw value to UNIFIED_INBOX_ID_MAX. */
  id?: string;
  /** Keep only items that provably name this job id — the same citation
   * rule every `--job` bus read shares, joined with the feed-id, board
   * `itemId`, conversation-thread, teammate-task, seat handoff
   * (node-job refs plus the feed jobs each bus-claim ref's key provably
   * blocks), peer-dispatch `jobId`, session-handoff journal and
   * agent-session turn citations each source already records in `jobIds`. */
  job?: string;
  /** Keep only items whose recorded `since` (ISO appearance time) parses to
   * at or after this epoch-ms cutoff — the same inclusive `>=` match every
   * bus read `--since` applies. An item whose store keeps no timestamp
   * (`since` null) or whose recorded time cannot be parsed never matches:
   * unknown stays out of the match rather than being counted as recent. */
  since?: number;
  /** Keep only items whose recorded `since` (ISO appearance time) parses to
   * strictly before this epoch-ms cutoff — the exclusive `<` upper bound
   * composing with `since` into one `[since, before)` window, the same rule
   * every bus read `--before` applies. An item exactly on the cutoff, whose
   * store keeps no timestamp (`since` null) or whose recorded time cannot be
   * parsed never matches: unknown stays out of the match rather than being
   * counted as old. */
  before?: number;
  /** Keep only items whose displayed text carries this search string — a
   * case-insensitive substring over the item's scrubbed `title` and `detail`,
   * whitespace collapsed on both sides the same way every other bus read's
   * `--contains` applies, so a phrase typed across the title/detail boundary
   * still finds its item and a match is always visible in the row it
   * selects. The `act` deep links are commands, never item content, and
   * stay out of the match; source/kind labels have their own dimensions.
   * Callers bound the raw value to UNIFIED_INBOX_CONTAINS_MAX. */
  contains?: string;
  /** Keep only items with a recorded bus group recipient in this channel —
   * the same channel-name grammar every bus read's `--channel` applies. An
   * item no group address names never matches: unknown stays out of the
   * match rather than being guessed in. */
  channel?: string;
  /** Keep only items with a recorded bus `group:<room>:<topic>` recipient
   * under this topic — the same `groupAddressTopicOf` verdict and
   * channel-name grammar every bus read's `--topic` applies, narrower than
   * `channel`'s room prefix. An item no well-formed group address names
   * never matches. */
  topic?: string;
  /** Keep only items that provably cite a job whose feed-declared claim
   * keys overlap this `repo:`/`path:`/`queue:`/`pr:` claim key — the same
   * `claimKeysOverlap` verdict `agents bus work feed --key`,
   * `agents bus claim list --key` and the seat-handoff plan's
   * bus-claim join apply, decided on the `jobIds` citation set every
   * source already records: an item naming a feed job the key provably
   * overlaps stays, an item naming no job, a job the feed no longer
   * projects, or a feed that could not be read stays out — unknown claim
   * scope never counts as a match. Callers validate the key through
   * `parseClaimKey` before it reaches the read. */
  key?: string;
  /** Keep only items that provably cite a feed job announced for this
   * `owner/name` repo — the same `job.repo` scope the work feed's `--repo`
   * filter and `busWorkFeedJobIdsInRepo` join apply, decided on the
   * `jobIds` citation set every source already records under the shared
   * `busWorkFeedRepoKey` normalization: an item naming a feed job the
   * repo announces stays, an item naming no job, a job the feed no
   * longer projects, or a feed that could not be read stays out —
   * unknown repo scope never counts as a match. Callers validate the
   * value through `busWorkFeedRepoKey` before it reaches the read. */
  repo?: string;
}

export interface UnifiedInbox {
  v: 1;
  generatedAt: string;
  sources: Record<UnifiedInboxSource, UnifiedInboxSourceReport>;
  /** Pending items across every source, before the display cap — the items
   * matching `filter` when one is applied. */
  total: number;
  /** Pending items left off `items` by UNIFIED_INBOX_MAX_ITEMS (matching
   * `filter` when one is applied). */
  omitted: number;
  /** The applied view filter; absent on an unfiltered read. */
  filter?: UnifiedInboxFilter;
  items: UnifiedInboxItem[];
}

/** The resolved email-drop inbox read: a unified source state plus the real pending-file count, the freshest arrival the directory listing proved, and the two conditions that explain a stuck backlog. */
export interface EmailInboxSourceRead {
  state: UnifiedInboxSourceState;
  /** `.eml` entries awaiting the drop pass — the real directory count. */
  pending: number;
  /** Newest entry mtime (ISO) — filesystem evidence of the last arrival on the pending set; null when no entry stat succeeded. */
  since: string | null;
  /** The inbox folder is other-writable: the pass refuses it, so these files cannot move until permissions are fixed. */
  unsafe: boolean;
  /** The saved config sets `enabled:false` — polling is paused by owner choice while files stay pending. */
  paused: boolean;
}

/** One reply artifact as the email-outbox source reports it: name, state and the fixed stuck reason — never a recipient, subject, body or path. */
export type EmailOutboxSourceEntry = Pick<EmailOutboxEntry, 'name' | 'state' | 'reason'>;

/** The resolved email-outbox read: a unified source state plus every artifact row, stuck included. */
export interface EmailOutboxSourceRead {
  state: UnifiedInboxSourceState;
  entries: readonly EmailOutboxSourceEntry[];
}

/** The resolved legacy-mailbox read: `BusMailbox.pendingAll`'s own result —
 * `matched` is the true pending total, null when the store cannot be read. */
export interface MailboxPendingRead {
  source: 'missing' | 'available' | 'unavailable';
  messages: readonly BusMailboxPendingMessage[];
  matched: number | null;
}

/** The resolved router-queue stuck read: `readStuckQueue`'s READY rows whose
 * current wait has no recorded launch mapped onto the unified source states — 'missing' a
 * verified-absent queue file (no READY rows can exist), 'unavailable' an
 * unreadable one, 'degraded' a missing dispatch-events log (every READY row
 * then lists with its launch state unproven — the read may over-report),
 * 'healthy' the full read. `jobs` stays empty whenever the state is not
 * 'healthy'/'degraded'. */
export interface RouterQueueStuckRead {
  state: UnifiedInboxSourceState;
  jobs: readonly StuckJob[];
}

/** The resolved jobs-stuck read: `readStuckJobs`'s ghost/stuck rows mapped
 * onto the unified source states — 'missing' a verified-absent run-marker
 * directory (`queue/run` itself missing: no job can count as running, so
 * nothing can be stuck), 'unavailable' any other read failure (the stuck
 * set is unknown, never an empty list), 'healthy' the full read. `jobs`
 * stays empty whenever the state is 'missing'/'unavailable'. */
export interface JobsStuckSourceRead {
  state: UnifiedInboxSourceState;
  jobs: readonly RunningStuckJob[];
}

/** The resolved queue-parked read: `readFleetQueue`'s parked rows mapped
 * onto the unified source states — 'missing' a verified-absent
 * `queue/ready.tsv` (no parked rows can exist), 'unavailable' any read
 * failure (the parked set is unknown, never an empty queue), 'degraded' a
 * partial read (listed rows are a floor), 'healthy' the full read.
 * `waiting`/`stale` stay empty whenever the state is 'missing'/
 * 'unavailable'. `groups` carries the parked groups whose reason is NOT a
 * dependency gate — the `DEP`/`DEPENDENCY` rows stay on `waiting`/`stale`
 * so no row lists twice — each the projection's own reason+lane rollup
 * with its true count and up to eight listed job ids. */
export interface QueueParkedRead {
  state: UnifiedInboxSourceState;
  waiting: readonly ParkedUnmetDep[];
  stale: readonly ParkedMetDep[];
  groups: readonly ParkedGroup[];
}

/** The resolved queue-defects read: `readReadyDefects`'s dead-row scan of
 * `queue/ready.tsv` mapped onto the unified source states — 'missing' a
 * verified-absent `ready.tsv` (no dead rows can exist), 'unavailable' any
 * read failure (the defect set is unknown, never an empty queue),
 * 'degraded' a partial or over-bound scan (listed rows are a floor),
 * 'healthy' the full scan. `defects`/`total` stay empty/null whenever the
 * state is 'missing'/'unavailable'; `total` is null on 'degraded' — the
 * true count is unknown, never a fabricated number. */
export interface QueueDefectsRead {
  state: UnifiedInboxSourceState;
  total: number | null;
  defects: readonly ReadyQueueDefect[];
}

/** The resolved stuck-fixes read: `readStuckFixes`'s ledger fold mapped onto
 * the unified source states — 'missing' a verified-absent
 * `metrics/jobs.jsonl` (no job rows can exist, so no fix PR can be on
 * record — `phm fleet main-health`'s own rule), 'unavailable' a ledger
 * that exists but cannot be folded or a path that cannot be inspected
 * (the stuck set is unknown, never an empty list), 'healthy' the full
 * read. `stuck` stays empty whenever the state is 'missing'/
 * 'unavailable'. */
export interface StuckFixesSourceRead {
  state: UnifiedInboxSourceState;
  stuck: readonly StuckFixRow[];
}

/** The resolved stranded-work read: `readStrandedWork`'s kept-worktree
 * fold mapped onto the unified source states — 'missing' a
 * verified-absent `queue/status.json` (no kept worktree can be listed,
 * so no finished work can be stranded), 'unavailable' a kept list that
 * exists but cannot be read or a throwing read (the stranded set is
 * unknown, never an empty list), 'degraded' a known read carrying gaps
 * (an unreadable metrics ledger leaves finish times and sizes unknown —
 * the listed rows are a floor), 'healthy' the full read. `items` stays
 * the projection's own stranded rows — recovered and already-on-main
 * rows included — so the item builder, not the seam, decides which rows
 * list as pending. */
export interface StrandedWorkSourceRead {
  state: UnifiedInboxSourceState;
  items: readonly StrandedItem[];
}

/** The resolved stranded-branches read: `readStrandedBranches`'s
 * publish-log fold mapped onto the unified source states — 'missing' a
 * verified-absent runs dir (no publish log can exist, so no pushed
 * branch can be stranded), 'unavailable' any other read failure (the
 * stranded set is unknown, never an empty list), 'degraded' the fold's
 * own 'unknown' status (some publish log could not be read — the listed
 * branches are a floor), 'healthy' the full read. `branches` stays the
 * projection's own stranded rows — recovered rows excluded by the fold
 * itself — so the item builder, not the seam, decides which rows list as
 * pending; it stays empty whenever the state is 'missing'/
 * 'unavailable'. */
export interface StrandedBranchesSourceRead {
  state: UnifiedInboxSourceState;
  branches: readonly StrandedBranch[];
}

/** The resolved dispatch-stuck read: `readDispatchStuckJobs`'s
 * `fleet.stuck.v1` rows mapped onto the unified source states —
 * 'unavailable' an event log that is missing or cannot be read (the
 * stuck set is unknown — `phm fleet stuck`'s own `count:null` rule —
 * never an empty list), 'degraded' a healthy log whose ready read is
 * partial (every event-proven job still lists; lane attribution is a
 * floor), 'healthy' the full read. `jobs` stays empty whenever the
 * state is 'unavailable'. */
export interface DispatchStuckSourceRead {
  state: UnifiedInboxSourceState;
  jobs: readonly DispatchStuckJob[];
}

/** The resolved apps-recovery read: `readAppsRecoveryInvocations`'s retained
 * apps-watch projection verbatim — `availability` 'unavailable' or
 * 'invalid-cursor' leaves the invocation set unknown ('unavailable',
 * pending null), 'available' with `truncated` or a nonzero `skipped`
 * damaged-row count a partial scan ('degraded', the proven verdicts a
 * floor), 'available' with neither the full read. */
export type AppsRecoverySourceRead = ReturnType<typeof readAppsRecoveryInvocations>;

/** The apps-recovery implementation, installed by `unified-inbox-apps-recovery.ts`
 * from the CLI, web and MCP entry points. This module stays free of a static
 * `fleet/apps-*` import so the Tier-1 authority closure never reaches the apps
 * code (test/tier1-apps-boundary.test.ts); a process that never installs it
 * reports the source 'unavailable', never an invented empty incident list. */
export interface AppsRecoverySource {
  read: (runsDir: string) => AppsRecoverySourceRead;
  verdict: typeof appsRecoveryVerdict;
}
let installedAppsRecovery: AppsRecoverySource | undefined;
export function installAppsRecoverySource(source: AppsRecoverySource): void { installedAppsRecovery = source; }

/** The resolved job-control read: `readJobControlLedger`'s folded request
 * rows mapped onto the unified source states — 'missing' a verified-absent
 * `queue/job-control.jsonl` (no steering request was ever recorded),
 * 'unavailable' a ledger that exists but cannot be read or a path that
 * cannot be inspected (the standing-request set is unknown, never an empty
 * list), 'healthy' the full read. `rows` is the fold's whole per-requestId
 * set — every status — so the item builder, not the seam, decides which
 * rows list as pending; it stays empty whenever the state is
 * 'missing'/'unavailable'. */
export interface JobControlSourceRead {
  state: UnifiedInboxSourceState;
  rows: readonly JobControlLedgerRow[];
}

/** One candidate orchestration journal as the read resolved it:
 * 'missing' a verified-absent `orchestration.json` (orchestration never
 * ran at that writer location), 'healthy' the file passed the bounded
 * read and the writer's own `journalSchema`, 'unavailable' a file that
 * exists but fails either — the same verdict `orchestrateFleet`'s
 * `readSpecialistFile` + `journalSchema.parse` reaches, so a journal
 * this read calls 'unavailable' provably makes every apply run throw
 * before planning. `receipts` is the validated set — empty unless
 * healthy; the item builder, not the seam, decides which receipts list
 * as pending. */
export interface OrchestrationJournalRead {
  /** Candidate label — which writer location this journal serves ('runs-dir' | 'default'). */
  readonly label: string;
  /** The specialists directory the journal lives under. */
  readonly dir: string;
  readonly state: 'missing' | 'healthy' | 'unavailable';
  readonly receipts: readonly OrchestrationJournal['receipts'][number][];
}

/** The resolved orchestration-journal read: every candidate specialists
 * directory's `orchestration.json` in writer precedence order — the
 * runs-dir location `phm fleet orchestrate` resolves and the
 * `~/.ashlr-runs` default `specialistRosterDirectory()` (the CoS
 * peer-plan path and the MCP read) shares. The item builder merges the
 * per-file reads — receipts dedupe by their sha256 key across files —
 * and folds the per-file states into the source state. */
export interface OrchestrationSourceRead {
  readonly journals: readonly OrchestrationJournalRead[];
}

/** The resolved fleet-live read: the `needsYouFrom` fold's items over
 * `listRepoHolds` + `readLedger` — 'unavailable' when either store cannot
 * be read or the ledger chain is broken (the complete pending set is
 * unknown, the same all-or-nothing verdict the Verse strip's
 * `needsYouProblem` applies), 'healthy' the full fold — its items may
 * legitimately be empty when both stores verify empty. `items` stays
 * empty whenever the state is 'unavailable'. */
export interface FleetLiveSourceRead {
  state: UnifiedInboxSourceState;
  items: readonly NeedsYouItem[];
}

/** The resolved fleet-held read: `readFleetRunsDirState`'s `notRunning`
 * fold mapped onto the unified source states — 'missing' a
 * verified-absent runs dir (no launch record can exist, so the
 * not-running set is verified-empty), 'unavailable' a throwing read
 * (the set is unknown, never an empty list), 'degraded' a read whose
 * status or metrics source is not 'healthy' — the lane roster and the
 * finish/publish evidence feed only part of the fold, so the listed
 * rows are a floor — 'healthy' the full read. `rows` stays the fold's
 * own `NotRunningRow` set so the item builder, not the seam, decides
 * which rows list as pending; it stays empty whenever the state is
 * 'missing'/'unavailable'. */
export interface FleetHeldSourceRead {
  state: UnifiedInboxSourceState;
  rows: readonly NotRunningRow[];
}

/** The resolved main-health read: `readFleetMainHealth`'s own
 * `fleet.main-health.v1` projection — the identical status-table parse,
 * off-switch stat and jobs-ledger empty-attempt fold `phm fleet
 * main-health`, the runs-history route and the Verse needs-you drawer
 * share. `source` 'unavailable' means the status table itself could not
 * be read: the red/stale verdicts are then unknown (never an empty list
 * passed off as fact), while `guardianOff` is still proven — the switch
 * stat is independent — so the item builder alone decides what a
 * partially-known read may list. */
export type MainHealthSourceRead = FleetMainHealthV1;
/** One Eng Ops incident file still owed an autofix outcome — an
 * `INCIDENT-<key>.md` under `<runsDir>/bus/core/` whose latest recorded
 * `{key,status,reason,ts}` ledger outcome does not close it under
 * `incidentOutcomeClosed`, the same predicate `runAutofix`'s skip check
 * applies. Incidents whose prefix selects no fixer never reach this
 * list — autofix's 'refused'/'unknown-prefix' verdict is final by
 * contract. */
export interface AutofixIncidentPending {
  /** The incident key parsed from the filename (the writer's
   * `^[a-z0-9._-]{1,96}$` shape) — the item's ref. */
  readonly key: string;
  /** The fixer id the prefix table selects ('release-stuck-draft',
   * 'launchd-crashloop', 'stuck-lane', 'outside-load', 'autorun-hold'). */
  readonly fixer: string;
  /** Basename of the incident file (`INCIDENT-<key>.md`). */
  readonly file: string;
  /** The incident file's mtime in ms — when Eng Ops last wrote it. A
   * file whose stat fails never reaches this list (the scan counts it
   * skipped), so a listed row always carries a real stamp. */
  readonly mtimeMs: number;
  /** The latest recorded outcome for the key — any status, 'failed'
   * included, since `terminalIncident`'s non-failed fold is what the
   * closed check reads; null when the ledger holds no row for the key
   * (never attempted). */
  readonly last: IncidentStatusLine | null;
  /** Recorded outcome rows for the key across the whole ledger. */
  readonly outcomes: number;
}

/** The resolved autofix-incidents read: the `bus/core` incident-file
 * scan folded against the whole `ledger/incidents.jsonl` outcome
 * history, mapped onto the unified source states — 'missing' a
 * verified-absent `bus/core` dir (no incident file can exist),
 * 'unavailable' an unsafe or unlistable dir, an unreadable or
 * oversized ledger, or a ledger dir that cannot be inspected (no
 * incident's open state is then proven — pending stays null, never an
 * empty list passed off as fact), 'degraded' a scan that skipped
 * off-contract files or damaged ledger rows (the listed incidents are
 * a floor), 'healthy' the full read. `incidents` holds only the
 * proven-open rows — fixer-owned prefixes whose latest outcome does
 * not close them — and stays empty whenever the state is 'missing'/
 * 'unavailable'. `skipped` counts the files and ledger rows the scan
 * could not use. */
export interface AutofixIncidentsSourceRead {
  state: UnifiedInboxSourceState;
  incidents: readonly AutofixIncidentPending[];
  skipped: number;
}


/** One drive.nodes job the router cannot place, already classified by the
 * read — the item builder maps rows onto kinds, never re-derives the
 * verdict. `kind` is the router's own placement outcome folded for the
 * inbox: 'blocked' every live node in the owner scope carries a cap, auth
 * or decline fence (or no live node is in scope at all), 'waiting' at
 * least one in-scope node is fence-clean and only capacity blocks the
 * job, 'unscoped' a routable job with no owner scope — planRoutes never
 * assigns those, so no node can ever pull them. `fix` is the router's
 * own fix sentence for an unrouted job, null on unscoped rows (no route
 * exists to explain). `enqueuedAt` is the record's witness-clock enqueue
 * time in epoch ms, null when the job predates the field — unknown stays
 * unknown, never a guessed clock. */
export interface NodePoolJobRow {
  jobId: string;
  kind: 'blocked' | 'waiting' | 'unscoped';
  fix: string | null;
  enqueuedAt: number | null;
}

/** The resolved node-pool read: the drive.nodes registry's unrouted and
 * unscoped pending jobs mapped onto the unified source states — 'missing'
 * a verified-absent standalone registry (`~/.ashlr/nodes/nodes.json`:
 * no node store exists, so no job can be queued), 'unavailable' a worker
 * role (the authoritative state lives on the pool primary/backup this
 * host cannot read), a corrupt or unreadable store, or a pool mirror
 * older than the view's freshness bound (a stale snapshot cannot prove
 * which jobs still wait — the pending set is unknown, never an empty
 * list), 'healthy' the full read. `rows` stays empty whenever the state
 * is 'missing'/'unavailable'. */
export interface NodePoolSourceRead {
  state: UnifiedInboxSourceState;
  rows: readonly NodePoolJobRow[];
}

/** The resolved shared-board read: `BusBoard.pendingAll`'s fleet-wide digest
 * when the store could be read — 'missing' is a verified-empty board (no
 * `state.json` ever written), 'unavailable' an unreadable one, never an
 * empty list passed off as fact. */
export type BoardPendingRead = BusBoardPendingRead;

/** One org.membership bus event the org-plane ledger recorded but `phm fleet org-sync --apply` has not yet confirmed posted — the same stable envelope id the apply pass would post. */
export interface OrgOutboxEvent {
  /** Stable bus envelope id (`org-<storeId>-<revision>-<roleId>`) the apply pass dedupes on. */
  readonly id: string;
  /** Ledger revision the event belongs to (contiguous, 1-based). */
  readonly revision: number;
  readonly roleId: string;
  /** The proposing actor recorded on the ledger entry. */
  readonly actor: string;
  /** The role's bus-facing tier and status — `edit.after?.status ?? 'retired'`, the same rule `envelopes` applies. */
  readonly tier: string;
  readonly status: string;
  /** ISO time the ledger entry was applied. */
  readonly at: string;
}

/** The resolved org-plane outbox read: 'missing' is a verified-absent store, 'unavailable' any refusal `readAgentPlane` would raise — never an empty backlog passed off as fact. */
export interface OrgOutboxRead {
  status: 'missing' | 'unavailable' | 'ok';
  events: readonly OrgOutboxEvent[];
}

/** One bus envelope the peer-inbox admission proofs accept for at least one
 * live-enrolled callsign — the itemization detail behind the `peerInbox`
 * count `phm agents bus status` reports. Fields are the stored envelope's
 * own untrusted values plus the sorted callsigns whose `peers read` session
 * admits it; bodies stay opaque here and are summarized only at item build. */
export interface PeerInboxPending {
  /** The original envelope's wire id — `peers read --id` and `agents bus show` take it. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** The envelope's own P0..P3 band, carried for severity mapping. */
  readonly priority: string;
  /** Store receipt time (epoch ms) — the same stamp `peers read` reports. */
  readonly receivedAt: number;
  /** The envelope's own TTL in ms — `receivedAt + ttl` is its real expiry. */
  readonly ttl: number;
  readonly body: unknown;
  /** Live-enrolled callsigns this envelope is admitted for, sorted. */
  readonly admittedFor: readonly string[];
}

/** The resolved peer-inbox read: 'missing' a verified-empty peer plane or
 * bus store (no enrolled callsign can hold admitted mail), 'available' the
 * full admitted set, 'unavailable' any input the admission proofs cannot
 * read — an unreadable journal leaves work.result mail unprovable, so the
 * total is unknown rather than a ledger-only undercount. `truncated` marks
 * a bus scan that could not cover every retained receipt — the tolerated
 * scan's skipped damaged rows leave the admitted set a floor, never a
 * complete list passed off as fact. */
export interface PeerInboxRead {
  state: 'missing' | 'available' | 'unavailable';
  messages: readonly PeerInboxPending[];
  truncated: boolean;
}

/** The resolved forum read: 'missing' a verified-absent `forum.json` (the
 * board was never written — a real zero), 'available' the classified
 * pending posts, 'unavailable' any root-resolution or store-read failure —
 * the pending set is then unknown, never an empty board passed off as
 * fact. `posts` carries the `pendingForumPosts` lifecycle cut;
 * `reviewRequests` carries `unansweredReviewRequests`' separate cut —
 * review-requests have no lifecycle field, so they list only while no
 * later same-thread post by the named reviewer settles them;
 * `mentions` carries `unansweredForumMentions`' cut — every post of any
 * kind whose body still `@`-mentions an agent that has not posted in
 * the thread since, paired with the agent ids still owed a reply.
 * `skipped` sums all three cuts' unclassifiable rows (an unreadable
 * payload, an unrecognised lifecycle value, an id or reviewer no act
 * command or wake could carry), so partial coverage reports 'degraded'
 * with the proven items as a floor, never a complete count. */
export interface ForumPendingRead {
  state: 'missing' | 'available' | 'unavailable';
  posts: readonly ForumPost[];
  reviewRequests: readonly ForumPost[];
  mentions: readonly ForumMentionAwaiting[];
  skipped: number;
}
/** One chief-of-staff intake job still owed a worker pass, a finish or a
 * replay — an unsettled `cos-*` row of `<runsDir>/queue/queue.v1.json`. */
export interface CosIntakePending {
  /** The queue job's own id: the root `cos-<32 hex>`, or `<root>.replay.<uuid>`. */
  readonly id: string;
  /** The root `cos-<32 hex>` id every cos verb keys on — the `--job` citation. */
  readonly rootId: string;
  /** The queue status verbatim (READY, CLAIMED, BLOCKED, HOLD, …). */
  readonly status: string;
  /** The intake channel the route recorded — never a sender id. */
  readonly channel: string | null;
  readonly claimOwner: string | null;
  readonly claimedAt: string | null;
  readonly finishedAt: string | null;
  readonly blockedReason: string | null;
  readonly replayOf: string | null;
  /** ISO of the store's own recorded clock for this state; null where it keeps none. */
  readonly since: string | null;
  /** Deps not yet DONE. */
  readonly unfinishedDeps: number;
}

/** The resolved cos-intake read: 'missing' a verified-absent queue document,
 * 'unavailable' an unsafe, unreadable, oversized or off-contract one (the
 * pending set unknown), 'degraded' a read with skipped rows (the listed jobs
 * are a floor), 'healthy' the full read. */
export interface CosIntakePendingRead {
  state: UnifiedInboxSourceState;
  items: readonly CosIntakePending[];
  /** Rows the read could not use — a malformed job or a cos-routed job whose
   * replay chain never reaches a `cos-` root. */
  skipped: number;
}

/** One chief-of-staff delivery claim still owed a reconcile verdict — a
 * `<cos-id>.delivery.json` under the runs dir's `cos/` folder whose last
 * recorded state is 'uncertain' (the send's outcome was never written) or
 * 'sending' past the reconcile staleness bound (the exclusive claim was
 * taken and no outcome ever landed). 'sent' and 'declined' claims are
 * settled and a 'sending' claim inside the bound may still be in flight —
 * neither ever reaches this list. */
export interface CosDeliveryPending {
  /** The `cos-<32 hex>` job id — the delivery claim's identity and the
   * item's `--job` citation. */
  readonly id: string;
  /** 'uncertain': send outcome unproven. 'sending': stale exclusive claim. */
  readonly state: 'uncertain' | 'sending';
  /** ISO of the delivery file's mtime — when this state was last written. */
  readonly since: string;
}

/** The resolved cos-delivery read: the `<runsDir>/cos/` delivery-claim scan
 * mapped onto the unified source states — 'missing' a verified-absent
 * `cos/` dir (no delivery claim can exist), 'unavailable' an unsafe or
 * unlistable one (the pending set is unknown, never an empty list),
 * 'degraded' a scan with skipped off-contract files or a bound hit (the
 * listed claims are a floor), 'healthy' the full read. `items` holds only
 * the claims the scan proved pending — in-flight and settled claims never
 * reach it — and stays empty whenever the state is 'missing'/
 * 'unavailable'. */
export interface CosDeliveryPendingRead {
  state: UnifiedInboxSourceState;
  items: readonly CosDeliveryPending[];
  /** Delivery files the bounded scan could not use — unreadable,
   * non-regular, off-contract or carrying a state outside the writer's
   * closed vocabulary; any nonzero count degrades the read because a
   * skipped file may hide a pending claim. */
  skipped: number;
  /** The scan hit its file or byte bound — the pending set is a stated
   * floor, never a fabricated total. */
  truncated: boolean;
}


export interface UnifiedInboxOptions {
  /** Shared runs context (`~/.ashlr-runs`): needs-you, teammate text/task and draft stores. */
  runsDir?: string;
  /** Private bus store root (`~/.ashlr/fleet` by default). */
  busRoot?: string;
  now?: () => number;
  /** Trusted test seams; defaults read the real stores. */
  readNeeds?: (options: { runsDir?: string }) => NeedsMasonReadResult;
  /** Reply-delivery seam; default reads the same receipts `phm fleet needs` reports. */
  readNeedsDeliveries?: typeof readNeedsMasonReplyDeliveries;
  readTexts?: typeof readTeammateTexts;
  /** Teammate reply-gap seam; default reads the same `teammateReplyGapFromInbox`
   * projection `phm comms status`'s `replyGap` and both comms-status MCP tools serve. */
  readReplyGap?: typeof teammateReplyGapFromInbox;
  /** Teammate-task ledger seam; default reads `<imessageStateDir>/teammate-tasks.json` like `phm fleet imessage-tasks list`. */
  readTeammateTasks?: (options: { runsDir?: string }) => TeammateTaskLedgerRead;
  /** Patch-receipt seam; default reads `<imessageStateDir>/patches/*.receipt.json` through the same bounded newest-64 scan the findings bridge's artifact announcements use. */
  readPatchReceipts?: typeof readPatchReceipts;
  /** Findings-bridge seam; default reads `findings-bridge.json`'s watermark against the same bounded teammate-inbox and patch-receipt reads the pass uses — the owed set `bridgeTeammateFindings` has not yet posted to `teammate.findings`. */
  readFindingsBridge?: typeof readFindingsBridgePending;
  /** Teammate-responder receipts seam; default reads `<imessageStateDir>/teammate-replies.json` — the same store `runTeammateResponder` validates and rewrites each pass. */
  readTeammateResponder?: (options: { runsDir?: string }) => TeammateResponderRead;
  listPendingDrafts?: typeof listDrafts;
  /** Comms-agent draft store seam; default reads `<runsDir>/comms-agent/drafts.jsonl`. */
  listCommsDrafts?: (runsDir: string) => Promise<CommsDraftsRead>;
  /** Comms-agent inbox seam; default reads `<runsDir>/comms-agent/inbox.json`
   * through `readInbox` — the same document `phm comms-agent run` triages. */
  readCommsInbox?: (runsDir: string) => Promise<InboxRead>;
  /** Comms-agent standing-approvals seam; default reads the fixed owner file
   * through `readOwnerApprovals` — the same read `commsStatus`'s
   * `standingApprovals` verdict and every `executeSend` approval check serve. */
  readCommsApprovals?: () => Promise<OwnerApprovals>;
  scanBus?: typeof scanBusInbox;
  /** Legacy `phm bus` mailbox seam; default reads `pendingAll` under the fleet root's parent. */
  readMailbox?: (options: { busRoot?: string; now?: () => number }) => MailboxPendingRead;
  /** Context-reply spool seam; default reads `listContextReplySpool` over `defaultContextReplySpoolDir(busRoot)` — the same shared spool `agents bus status`'s `contextReplies` section counts and `context-drain`/`context-deliver --retry`/`context-watch` act on when `--spool-dir` is omitted. */
  readContextReplies?: (options: { busRoot?: string; now?: () => number }) => ContextReplySpoolListing;
  /** Shared task board seam; default reads `BusBoard.pendingAll` through the shared `readBusBoardPending` under the same `busBoardStoragePaths` derivation `phm bus board`, `work mine` and `agents bus status` share. */
  readBoard?: (options: { busRoot?: string; now?: () => number }) => BoardPendingRead;
  /** Coordination work-board seam; default reads `listWorkBoard` — the same `classifyWorkItem` projection `phm fleet work-board`, `fleet_work_board` and the cloud work-board route serve — under the same bus root the board's own readers derive. */
  readWorkBoard?: typeof listWorkBoard;
  /** Board-notify seam; default reads the notifier's attempts.jsonl tail through `readBoardNotifyAttemptsJournal`, the same rows `phm improve`'s backlog fold reads. */
  readBoardNotifyAttempts?: typeof readBoardNotifyAttemptsJournal;
  /** Work-claim journal seam; default reads `inspectBusWorkClaims` — the `bus` source's taken-check and the `work-claims` source's expired-unsettled rows share it. */
  readClaims?: (root?: string) => BusWorkClaimsInspection;
  readCoordination?: typeof listCoordination;
  readFeed?: typeof readBusWorkFeed;
  readGmailPlans?: typeof readGmailArchivePlanLatest;
  readLinkedIn?: typeof readLinkedInDrop;
  readOwnerAwaiting?: (options: { runsDir: string }) => OwnerAwaitingReplies;
  /** Undelivered-reply seam; default reads the same owner thread plus its delivery receipts. */
  readOwnerUndelivered?: (options: { runsDir: string }) => OwnerUndeliveredReplies;
  /** PLAN-LOG reply-ledger seam; default reads `<runsDir>/leader/owner-reply.json`
   * through `readOwnerReplyLedger` — the same state file `phm owner reply` and
   * the owner-live tick's plan-reply leg mark 'pending'/'sent' under. */
  readOwnerReply?: (options: { runsDir: string }) => OwnerReplyLedgerRead;
  /** Bus-mirror seam; default reads the same owner thread's `pendingMirror`
   * list `readOwnerCommsStatus` counts as `pendingMirrors` — each recorded
   * key resolved to its live message through `readOwnerMirrorPending`. */
  readOwnerMirror?: (options: { runsDir: string }) => OwnerMirrorPendingRead;
  /** Owner-pair seam; default reads `<fixedOwnerConfigDir()>/comms/owner-pair.json`
   * through `readOwnerPairPending` — the same state file `phm owner pair status`
   * and the owner-live self-tick consult, minus the handles (only the sent count
   * ever leaves the store). */
  readOwnerPair?: (options: { configDir: string }) => OwnerPairPendingRead;
  /** Channel-receipt seam; default reads `<runsDir>/channel-receipts/receipts.json`
   * through `readChannelReceipts` — the same row contract the dedupe
   * transaction enforces, minus the lock. */
  readChannelReceipts?: (options: { runsDir: string }) => ChannelReceiptsRead;
  /** Peer-ledger seam; default reads `readPeerLedger` — the same
   * `agentnet/coordination.json` admission ledger `sendPeerMessage` debits
   * and refuses 'peer-store-full' at capacity, under `options.busRoot` when
   * set and the real-home fleet root otherwise (a `busRoot` override
   * relocates the ledger read exactly as it does the dispatch journal's). */
  readPeerLedger?: (options: { busRoot?: string; now?: () => number }) => PeerLedgerReport;
  /** Forum-store seam; default inspects `forum.json` under `forumRoot()`
   * through `inspectForumStore` — the same bounded file probe
   * `agents bus status`'s forum section runs, minus the state read. */
  readForumStore?: () => ForumStoreInspection;
  /** Bus hoplog seam; default reads `readBusHoplogTail` over
   * `<busRoot>/bus/hops.jsonl` — the same path `agents bus status`'s
   * hoplog probe and the send path's `hoplogFile` resolve for writes
   * (or `busHoplogPath()` when no bus root is set), so the store-capacity
   * leg and the status probe can never disagree about the log. */
  readBusHops?: (options: { busRoot?: string }) => BusHoplogTail;
  /** Shared task board capacity seam; default reads `readBusBoardCapacity`
   * — the same `busBoardStoragePaths` derivation, `BusBoard.inspect()`
   * state read and write-wall bounds (`BUS_BOARD_MAX_BYTES` serialized
   * bytes, `BUS_BOARD_MAX_RECORDS` per collection) `agents bus status`'s
   * board probe and `phm bus board` writes enforce, so the store-capacity
   * leg and every sibling board read can never disagree about the store. */
  readBusBoardCapacity?: (options: { busRoot?: string }) => BusBoardCapacityRead;
  /** Agent-identity-registry seam; default reads `readAgentRegistry` — the
   * same `<busRoot>/agent-identities/registry.json` store `agents bus id`,
   * `agents bus channel` membership and every routing-label resolution
   * consult, so the store-capacity leg and the registry's own reads can
   * never disagree about the store. */
  readAgentRegistry?: (options: { root?: string }) => RegistryRead;
  /** Leader-reply ledger size seam; default stats
   * `<imessageStateDir(runsDir)>/leader-sent.jsonl` — the same append-only
   * journal `readLeaderReplies` folds and `sendLeaderReplies`' `readClaimed`
   * bounds at `LEADER_REPLIES_LEDGER_MAX_BYTES`, so the store-capacity leg
   * and the sender's own dedupe read can never disagree about the store. */
  readLeaderRepliesLedgerSize?: (options: { runsDir?: string }) => LeaderRepliesLedgerSizeRead;
  /** Owner-chat seam; default reads `<busRoot>/owner-chat-receipts/receipts.json`
   * through `readOwnerChatReceipts` — the same ledger `agents bus chat`,
   * `agents bus inbox` and `work mine`'s inbox section consult for
   * `agent-chat-owner` envelopes. */
  readOwnerChat?: (options: { busRoot?: string }) => OwnerChatSourceRead;
  /** Inbox-ack seam; default reads the same bounded MASON-INBOX tail, ack
   * ledger and reply journals `phm fleet inbox-acks` serves through
   * `readInboxAcks`. */
  readInboxAcks?: (options: { runsDir?: string; limit?: number }) => Promise<InboxAcksRead>;
  /** Bounded read of the post-attempt owner acknowledgement journal. */
  readImessageAckSendTail?: typeof readLedgerTail;
  readConversations?: typeof readAgentConversations;
  /** Wake-hint seam; default reads `readAllWakes` fleet-wide under the same
   * bus root and runs dir `agents bus wakes --all`/`fleet_agent_wakes` use. */
  readWakes?: (options: { root?: string; runsRoot?: string; now?: () => number }) => AllWakesPage;
  readSeatHandoffs?: typeof planSeatHandoffs;
  /** Seat-notice-debt seam; default reads `readSeatHandoffNotices` — the same
   * `handoffs.jsonl`/`handoff-notices.json` pair `applySeatHandoff` retries
   * unconfirmed receipts from — folded into the `seats` source beside the plan. */
  readSeatNotices?: typeof readSeatHandoffNotices;
  /** Seat-store size seam; default stats the four `~/.phantom/bots` files
   * through `inspectSeatStoreSizes` — the same `SEAT_FILE_MAX_BYTES` bound
   * `safe()`/`inspectSeatFile` enforce on every seat read and write, so the
   * store-capacity leg and the seat surfaces can never disagree about the
   * store. */
  readSeatStoreSizes?: () => SeatStoreSizes;
  /** Peer-dispatch journal seam; default reads `agentnet/work-dispatch.json` under the bus root like `phm agentnet peers dispatch`. */
  readPeerDispatch?: (options: { busRoot?: string }) => WorkDispatchJournal;
  /** Peer-dispatch capacity seam; default stats `agentnet/work-dispatch.json`
   * under the bus root and folds the same gated journal read the
   * peer-dispatch source runs, so the store-capacity leg and
   * `phm agentnet peers dispatch` can never disagree about the store. */
  readPeerDispatchCapacity?: (options: { busRoot?: string }) => PeerDispatchCapacityRead;
  /** Peer-inbox seam; default applies `readPeerInbox`'s admission proofs fleet-wide — the same bindings, coordination-ledger, dispatch-journal and bus-store reads `phm agentnet peers read` and the `peerInbox` section of `phm agents bus status` resolve. */
  readPeerInbox?: (options: { busRoot?: string; bindings?: string; now?: () => number }) => PeerInboxRead;
  /** Peer bindings path override — the same `PeerBusOptions.bindings`/`agentnetBindings` resolution the peer verbs and the bus-status probe apply (`<realHome>/.ashlr/agentnet/bindings.json`); a `busRoot` override never relocates it. */
  agentnetBindings?: string;
  /** Session-handoff seam; default reads `<runsDir>/handffs` through `listSessionHandoffs` — the same bounded journal scan `phm checkpoint handoff list`, `fleet_session_handoffs`, the bus-status probe and `work mine`'s sessions section serve. */
  readSessionHandoffs?: (options: { runsDir?: string }) => SessionHandoffList;
  /** Org-plane outbox seam; default reads `<runsDir>/org/agents.json` like `phm fleet org-sync`/`org-board`. */
  readOrgOutbox?: (options: { runsDir?: string }) => OrgOutboxRead;
  /** Subagent-store seam; default reads `subagent.v1` record files under `subagentStoreDir` through the schema mirror below — the same records `phm subagent list`/`result` serve. */
  readSubagents?: (options: { dir?: string }) => SubagentStoreRead;
  /** Directory override for the default subagent-store read; default `~/.ashlr/subagents`, the path `phm subagent` resolves under the real home. */
  subagentStoreDir?: string;
  /** Agent-session census seam; default reads `inspectAgentSessions` — the
   * same fresh queue-observed fold `phm sessions list` applies, minus the
   * log writes — under `agentSessionsDir`. */
  readAgentSessions?: (options: { dir?: string }) => Promise<SessionInspection>;
  /** Directory override for the default agent-session read; default
   * `<ASHLR_HOME>/agent-sessions`, the path `phm sessions` resolves under
   * the real home. */
  agentSessionsDir?: string;
  readRequests?: typeof readCommsRequests;
  /** Test seam: the request TTL `expiresAt` uses; default resolves cfg.comms.requestTtlHours like dispatch. */
  requestTtlMs?: number;
  readEmailInbox?: (options: { runsDir?: string }) => Promise<EmailInboxSourceRead>;
  readEmailOutbox?: (options: { runsDir?: string }) => Promise<EmailOutboxSourceRead>;
  /** Team-approvals seam; default reads the DEFAULT_TEAM event log like `phm approvals`. */
  readTeamApprovals?: typeof readTeamApprovals;
  /** Pending-proposals seam; default reads the inbox store like `phm approvals`. */
  readInboxProposals?: typeof readPendingProposals;
  /** Staged-pin seam; default reads `~/.ashlr-runs/staged` through the same `readStagedPins` section `phm approvals` and the desktop Approvals panel project. */
  readStagedPins?: typeof readStagedPins;
  /** Explicit-holds seam; default reads `$ASHLR_HOME/holds.json` through the same `readHolds` section `phm approvals` projects. */
  readHolds?: typeof readHolds;
  /** Bus-mirror lag seam; default reads `<runsDir>/dispatch-events.log`
   * through `readFleetBusFeed` at the mirror's widest page and joins it
   * against `<runsDir>/queue/bus-mirror.cursor` through `readBusMirrorLag`
   * — the same feed page and cursor file `mirrorDispatchToBus` consumes,
   * so this source and a live pass can never disagree about which events
   * are uncovered. */
  readBusMirrorLag?: typeof readBusMirrorLag;
  /** Slack journal seam; default reads the same bounded journal `phm fleet slack-trace` and `phm channels slack status` project. */
  readSlackJournal?: typeof readSlackJournal;
  /** Slack send-store seam; default reads the same receipts `phm channels slack status` counts as `uncertainSends` and `phm fleet slack-trace` binds replies from. */
  readSlackSends?: typeof readSlackSendReceipts;
  /** Slack request-trace seam; default reads the same per-request reply binding `phm fleet slack-trace` serves — the bounded journal joined against the send store. */
  readSlackReplies?: typeof readSlackRequestTrace;
  /** Slack outbound-journal seam; default reads the same bounded observation journal `phm improve`'s slack-outbound backlog fold reads — every `deliverSlackEnvelope` outcome and claim-notice pass the run loop journals. */
  readSlackOutbound?: typeof readSlackOutboundJournal;
  /** Leader-thread delivery seam; default reads the same thread log and delivery index `drainLeaderThread` drains — the read-only scan, never the memo-syncing list paths. */
  readLeaderUndelivered?: typeof readLeaderThreadUndelivered;
  /** Leader-network seam; default reads `<runsDir>/leader/network-state.json` through the same bounded anchored read `readRouteReplyFacts` applies — never the locking `pending()` recovery pass. */
  readLeaderNetwork?: (options: { runsDir?: string }) => LeaderNetworkStateRead;
  /** Leader-reply ledger seam; default reads `<imessageStateDir>/leader-sent.jsonl` through the same last-status-per-hash fold `readClaimed` applies and resolves reply text through the bounded outbox read the sender uses. */
  readLeaderReplies?: (options: { runsDir?: string; now?: () => number }) => Promise<LeaderRepliesLedgerRead>;
  /** Coordination-ledger seam; default reads the advisory `fleet.coordination.v1` ledger through `readFleetCoordinationPending` — the same replay `readFleetBoard` runs, never its reaping mutation path. */
  readFleetCoordination?: typeof readFleetCoordinationPending;
  /** Claim-drift seam; default reads the same `fleet.claim-drift.v1` verdict `phm fleet claim-drift` and the bus-status probe's `claimDrift` section serve. */
  readClaimDrift?: typeof readClaimStoreDrift;
  /** Claim-notices seam; default reads the same `readClaimNoticeView` projection `ashlr_comms_claim_notices`, `phm fleet claim-notices` and the fleet-claim-notices API serve — its board leg pinned `reap:false` so this read-only view never appends expiry records. */
  readClaimNotices?: (options: { runsRoot?: string; now?: () => number }) => Promise<ClaimNoticeView>;
  /** Kill-switch seam; default reads the sentinel through `readKillSwitch` — the same inspection `agents bus status`'s sendGate section serves. */
  readKillSwitch?: typeof readKillSwitch;
  /** Comms-pause seam; default reads `probePauseState` — the same inspection the sendGate pause verdict serves. */
  probePause?: typeof probePauseState;
  /** Devin consumption-connection seam; default reads `devinConsumptionConnectionUnconfirmed` — the same inspection the consumption cache and the launch refusal apply. */
  readDevinConsumptionUnconfirmed?: () => boolean;
  /** Devin task-store seam; default reads `readDevinTaskInventory` — the same complete-or-unavailable observation the tracker's accounting read applies, so a partial task set never passes as the whole attention fold. */
  readDevinTasks?: () => DevinTaskInventory;
  /** Router-queue seam; default reads `<runsDir>/queue/router-queue.md` and
   * `dispatch-events.log` through `readStuckQueue` — the same bounded read
   * `phm queue stuck` and the desktop Queue view serve. */
  readRouterQueue?: (options: { runsDir?: string; now?: () => number }) => Promise<RouterQueueStuckRead>;
  /** Jobs-stuck seam; default reads `<runsDir>/queue/run` markers through
   * `readStuckJobs` — the same bounded read `phm jobs stuck` and the
   * `--stuck` pass of `phm fleet stray-stop` serve. */
  readJobsStuck?: (options: { runsDir?: string; now?: () => number }) => Promise<JobsStuckSourceRead>;
  /** Queue-parked seam; default reads `<runsDir>/queue/ready.tsv` plus
   * `metrics/jobs.jsonl` through `readFleetQueue` with `depDetail` — the
   * same bounded read `phm fleet queue-parked` and the autopilot's
   * `stale-parked-deps` gap serve. */
  readQueueParked?: (options: { runsDir?: string; now?: () => number }) => Promise<QueueParkedRead>;
  /** Queue-defects seam; default reads `<runsDir>/queue/ready.tsv` (plus a
   * lazy `queue/router-queue.md` envelope read) through `readReadyDefects`
   * — the dispatchd-faithful dead-row verdict `phm fleet ready-bad` and
   * `phm fleet queue-lint` diagnose. */
  readQueueDefects?: (options: { runsDir?: string; now?: () => number }) => Promise<QueueDefectsRead>;
  /** Stuck-fixes seam; default reads `<runsDir>/metrics/jobs.jsonl` through
   * `readStuckFixes` — the same fold `phm fleet stuck-fixes`, `phm fleet
   * main-health`, the verse runs-history route and the web-ui needs-you
   * strip serve. */
  readStuckFixes?: (options: { runsDir?: string; now?: () => number }) => Promise<StuckFixesSourceRead>;
  /** Stranded-work seam; default reads kept worktrees through
   * `readStrandedWork` — the same fold `phm fleet stranded` serves, over
   * `<runsDir>/queue/status.json`, `metrics/jobs.jsonl`, the `.publish`
   * sidecars and the queue run markers. */
  readStrandedWork?: (options: { runsDir?: string; now?: () => number }) => Promise<StrandedWorkSourceRead>;
  /** Stranded-branches seam; default scans `<runsDir>/*.publish` through
   * `readStrandedBranches` — the same fold `phm jobs stranded` and the
   * hourly digest's `strandedDigestLine` serve, covering pushed-then-
   * aborted branches whether or not a kept worktree still exists. */
  readStrandedBranches?: (options: { runsDir?: string; now?: () => number }) => Promise<StrandedBranchesSourceRead>;
  /** Dispatch-stuck seam; default reads the `dispatch-events.log` tail,
   * `queue/ready.tsv` and `queue/router-queue.md` through
   * `readDispatchStuckJobs` — the same bounded read `phm fleet stuck`
   * and the `fleet.stuck.v1` row of `phm fleet vitals` serve. */
  readDispatchStuck?: (options: { runsDir?: string; now?: () => number }) => Promise<DispatchStuckSourceRead>;
  /** Apps-recovery seam; default reads `<runsDir>/bus-inbox` through
   * the installed `readAppsRecoveryInvocations` — the same retained apps-watch projection
   * `phm fleet apps-recovery-state`, `apps-recovery-check`,
   * `apps-recovery-wait`, `apps-recovery-batch` and `phm fleet glance`
   * serve. */
  readAppsRecovery?: (options: { runsDir?: string; now?: () => number }) => AppsRecoverySourceRead;
  /** Forum seam; default resolves `forumRoot()` — `ASHLR_FORUM_ROOT` or
   * `<ASHLR_HOME>/forum`, the same root `phm forum` and the forum MCP tool
   * serve — reads `forum.json` through `readState`, keeps only
   * provably-pending posts via `pendingForumPosts`, unanswered
   * review-requests via `unansweredReviewRequests` and unanswered body
   * `@`-mentions via `unansweredForumMentions`. */
  readForumPending?: (options: { now?: () => number }) => Promise<ForumPendingRead>;
  /** Trail seam; default reads `trailDir()` — `$ASHLR_HOME/stigmergy` or
   * `~/.ashlr/stigmergy`, the same root `phm trail` resolves — through
   * `readTrailClaims`, the state-classified marker scan `phm trail list`
   * shares. */
  readTrail?: (options: { dir?: string; now?: number }) => TrailClaimsRead;
  /** Trail-store directory override for the default read; default
   * `trailDir()`'s `<ashlr home>/stigmergy`. */
  trailDir?: string;
  /** Job-control seam; default reads `<runsDir>/queue/job-control.jsonl`
   * through `readJobControlLedger` — the same fold `phm sessions thread`
   * renders, so the two surfaces can never disagree. */
  readJobControl?: (options: { runsDir?: string; now?: () => number }) => Promise<JobControlSourceRead>;
  /** Order-trace seam; default reads `readOrderTrace` — the same
   * MASON-INBOX-orders × prompt-citation fold `phm fleet orders` and
   * `phm fleet order-state` share, so the uncovered verdict can never
   * disagree with those surfaces. */
  readOrders?: typeof readOrderTrace;
  /** Fleet-live seam; default reads `listRepoHolds` plus `readLedger`'s
   * needs-you kinds and folds both through `needsYouFrom` — the same fold
   * and stores the Verse fleet-live strip's Needs-you drawer serves, so
   * the surfaces can never disagree. */
  readFleetLive?: (options: { now?: () => number }) => Promise<FleetLiveSourceRead>;
  /** Fleet-held seam; default reads `<runsDir>` through
   * `readFleetRunsDirState` — the same `fleetNotRunning` fold `phm fleet
   * held`, the fleet API's runs view and the desktop share, so the
   * surfaces can never disagree. */
  readFleetHeld?: (options: { runsDir?: string; now?: () => number }) => Promise<FleetHeldSourceRead>;
  /** Main-health seam; default reads `readFleetMainHealth` on the shared
   * runs dir — the same status-table parse, off-switch stat and
   * jobs-ledger fold `phm fleet main-health`, the runs-history route and
   * the Verse needs-you drawer share, so the surfaces can never
   * disagree. */
  readMainHealth?: (options: { runsDir?: string; now?: () => number }) => Promise<MainHealthSourceRead>;
  /** Autofix-incidents seam; default scans `<runsDir>/bus/core/` and
   * `ledger/incidents.jsonl` through `readAutofixIncidentsSource` — the
   * same incident files and outcome ledger `phm autofix` works each
   * tick, folded by the same `incidentOutcomeClosed` predicate its
   * skip check applies, so this source and the pass can never disagree
   * on which incidents are still open. */
  readAutofixIncidents?: (options: { runsDir?: string; now?: () => number }) => AutofixIncidentsSourceRead;
  /** Node-pool seam; default reads the drive.nodes registry through
   * `readNodesRegistry` and routes it through `planRoutes` — the same
   * placement verdict `phm node plan`, `phm node status` and `phm node
   * pull` share, so the surfaces can never disagree. */
  readNodePool?: (options: { now?: () => number }) => NodePoolSourceRead | Promise<NodePoolSourceRead>;
  /** Channel-health seam; default reads `readChannelHealth` — the same
   * slack/imessage bridge projection `phm fleet channel-health` and
   * `phm channels` serve. */
  readChannelHealth?: typeof readChannelHealth;
  /** Config seam for the telegram leg; default `loadConfigReadOnlyStrict` —
   * a malformed config reports the telegram channel unknown, never a
   * guessed default. */
  readChannelConfig?: () => AshlrConfig;
  /** Telegram poll-health seam; default `readTelegramHealth` — the same
   * read `phm comms health --json` serves. */
  readTelegramPoll?: typeof readTelegramHealth;
  /** Channels-overview seam; default `readChannelsOverview` — the same
   * `phantom.channels.v1` projection `phm channels` serves. */
  readChannelsOverview?: () => Promise<ChannelsOverview>;
  /** Cos-intake seam; default reads `<runsDir>/queue/queue.v1.json` through
   * `readCosIntakeSource` — the rows `cosQueueStore`/`pickCosJob` prove cos
   * membership on. */
  readCosIntakes?: (options: { runsDir?: string; now?: () => number }) => CosIntakePendingRead;
  /** Cos-delivery seam; default scans `<runsDir>/cos/*.delivery.json`
   * through `readCosDeliverySource` — the same claim files
   * `deliverCosResult`/`reconcileCosDelivery` write and settle, so this
   * source and `phm fleet cos status` can never disagree on a claim's
   * state. */
  readCosDeliveries?: (options: { runsDir?: string; now?: () => number }) => CosDeliveryPendingRead;
  /** Orchestration-journal seam; default reads both writer locations'
   * `queue/specialists/orchestration.json` through `readLedgerFile` at
   * `readSpecialistFile`'s own 1 MiB bound and the writer's `journalSchema`
   * — the same verdict `orchestrateFleet` reaches, so the two surfaces
   * can never disagree. */
  readOrchestration?: (options: { runsDir?: string; now?: () => number }) => Promise<OrchestrationSourceRead>;
  /** Leader-office seam; default reads `<homedir()>/.ashlr/vision/leader/office.json`
   * through `readLeaderOfficePending` — the same open-assignment set
   * `phm leader status` reports as `priorities`, so the surfaces can never
   * disagree about what is still open. */
  readLeaderOffice?: () => LeaderOfficePendingRead;
  /** Optional narrowing of the returned item list by stored source, severity,
   * blocking, job citation, appearance time or display text. `total`/`omitted`/`items` then
   * describe the matched view and the applied filter echoes on the report;
   * `sources` stays unfiltered. */
  filter?: UnifiedInboxFilter;
}

const cap = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const oneLine = (text: string, max: number): string => cap(scrubSecrets(text).replace(/\s+/g, ' ').trim(), max);
const iso = (ms: number): string => new Date(ms).toISOString();
/** The per-source `pending` value: the items the source found, or null when
 * the store could not be read at all — an 'unavailable' source's true pending
 * total is unknown, never a fabricated 0 ('missing' is a verified-empty
 * store, so its real total is 0; 'degraded' counts what it found). */
const pendingCount = (state: UnifiedInboxSourceState, count: number): number | null =>
  state === 'unavailable' ? null : count;
/** `jobIds` only when the citation set is non-empty — absent means the item names no job, never a guess. */
const jobIdsField = (ids: Iterable<string>): { jobIds?: readonly string[] } => {
  const sorted = [...new Set(ids)].sort();
  return sorted.length === 0 ? {} : { jobIds: sorted };
};
const busAddressChannels = (address: string | undefined): string[] => {
  if (address === undefined || !address.startsWith('group:')) return [];
  const rest = address.slice('group:'.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return [];
  const name = rest.slice(0, sep);
  return agentChannelNameSchema.safeParse(name).success ? [name] : [];
};
const channelsField = (names: Iterable<string>): { channels?: readonly string[] } => {
  const sorted = [...new Set(names)].sort();
  return sorted.length === 0 ? {} : { channels: sorted };
};
/**
 * The topic component of one recorded recipient address under the same
 * `groupAddressTopicOf` verdict every bus `--topic` read applies: a
 * well-formed `group:<room>:<topic>` label cites its topic, and a bare
 * `group:<room>`, a deeper label, an agent address or a malformed room or
 * topic cites nothing — so a `topic` filter can never match an address the
 * bus reads would not match either.
 */
const busAddressTopics = (address: string | undefined): string[] => {
  const topic = address === undefined ? null : groupAddressTopicOf(address);
  return topic === null ? [] : [topic];
};
const topicsField = (names: Iterable<string>): { topics?: readonly string[] } => {
  const sorted = [...new Set(names)].sort();
  return sorted.length === 0 ? {} : { topics: sorted };
};

function needsYouItems(read: NonNullable<UnifiedInboxOptions['readNeeds']>, runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: NeedsMasonReadResult;
  try { result = read({ runsDir }); } catch { result = { status: 'unavailable', items: [] }; }
  const state: UnifiedInboxSourceState = result.status === 'available' ? 'healthy' : result.status;
  const items = result.items.map((item: NeedsMasonItem): Omit<UnifiedInboxItem, 'priority'> => {
    // The same verdict `phm needs-you` reports: only a hard-limit item waits
    // on Mason. An auto item is ordinary work the fleet resolves itself, so
    // it lists non-blocking with `resolve --auto` as its first act — pending
    // work, never a Mason block. `classifyNeedsYou` is pure and never throws.
    const verdict = classifyNeedsYou({ text: item.text });
    const hard = verdict.class === 'hard_limit';
    return {
      id: `needs-you:${item.id}`,
      source: 'needs-you',
      kind: 'needs-you',
      severity: 'warn',
      blocking: hard,
      title: oneLine(item.text, TITLE_MAX),
      detail: oneLine(`${verdict.class === 'hard_limit' ? 'hard limit' : 'auto'} — ${verdict.reason}`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: hard
        ? [`phm fleet needs-resolve ${item.id} --reply "<reply>"`]
        : ['phm needs-you resolve --auto', `phm fleet needs-resolve ${item.id} --reply "<reply>"`],
    };
  });
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * Recorded needs-you answers whose planner-inbox relay is not confirmed — the
 * delivery side of needs-you, from the same `readNeedsMasonReplyDeliveries`
 * read `phm fleet needs` reports as `replyDeliveries`, so the two surfaces
 * can never disagree. A resolved item leaves every open-item list, so a
 * failed or unrecorded append would be invisible without this source. Each
 * pending receipt lists as a warn: "not confirmed", never "undelivered", since
 * an append that succeeded but whose receipt write failed reads the same. The
 * retry act resolves the same id again — the recorded reply is reused, never
 * re-asked. A receipt that failed validation lists as unreadable with its
 * delivery state honestly unknown; there is no per-item fix, so it keeps the
 * `phm fleet needs` inspect link only. Receipts carry no timestamp, so
 * `since`/`expiresAt` stay null. Retrying is agent work; nothing here blocks
 * Mason. An unreadable store reports 'unavailable', never an empty list
 * passed off as fact.
 */
function needsYouDeliveryItems(read: NonNullable<UnifiedInboxOptions['readNeedsDeliveries']>, runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: NeedsMasonReplyDeliveryReport;
  try { result = read({ runsDir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = [
    ...result.pending.map((entry): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `needs-you-delivery:${entry.itemId}`,
      source: 'needs-you-delivery',
      kind: 'needs-you-delivery',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Needs-you answer ${entry.itemId} not confirmed in the planner inbox`, TITLE_MAX),
      detail: oneLine(`via ${entry.source}` +
        (entry.text === null ? ' · ledger text unknown' : ` · "${oneLine(entry.text, 140)}"`), DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: [`phm fleet needs-resolve ${entry.itemId}`, 'phm fleet needs'],
    })),
    ...result.unsafe.map((itemId): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `needs-you-delivery:${itemId}`,
      source: 'needs-you-delivery',
      kind: 'needs-you-delivery',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Needs-you delivery receipt ${itemId} unreadable`, TITLE_MAX),
      detail: oneLine('receipt failed validation; delivery state unknown — inspect the needs-mason-delivery directory', DETAIL_MAX),
      since: null,
      expiresAt: null,
      act: ['phm fleet needs'],
    })),
  ];
  return { report: { state: 'healthy', pending: items.length }, items };
}

/** A reply-gap teammate label folded into a stable item-id slug (`Teammate` → `teammate`); an unlabeled or symbol-only label falls back to `teammate` rather than inventing a name. */
const replyGapSlug = (teammate: string): string =>
  teammate.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'teammate';

function teammateItems(read: typeof readTeammateTexts,
  replyGap: NonNullable<UnifiedInboxOptions['readReplyGap']>,
  runsDir: string | undefined, now: () => number,
  coveredResultRowids: ReadonlySet<number> = new Set()): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: ReturnType<typeof readTeammateTexts>;
  try { result = read({ runsDir, now }); } catch { result = { sourceState: 'degraded', texts: [] }; }
  // A replied teammate task's RESULT text is that task's pending item, not a
  // second one — the task source owns it until the drain settles both.
  const texts = coveredResultRowids.size === 0 ? result.texts : result.texts.filter(text => !coveredResultRowids.has(text.rowid));
  const items = texts.map((text: TeammateText): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `imessage:teammate-${text.rowid}`,
    source: 'imessage',
    kind: 'teammate-text',
    // A finding asking for a decision or an action ranks above ordinary replies.
    severity: classifyTeammateIntent(text.text) === 'leader' ? 'warn' : 'info',
    blocking: false,
    title: oneLine(text.text, TITLE_MAX),
    detail: `${text.senderId} · waiting ${text.ageMinutes}m`,
    since: text.at,
    expiresAt: null,
    act: [`phm fleet teammate-texts --answered ${text.rowid}`,
      `phm fleet bus-claim acquire --id imessage-teammate-${text.rowid} --owner <label> --lease-ms ${SUGGESTED_LEASE_MS}`],
  }));
  // The per-teammate reply-gap rollup — the same `teammateReplyGapFromInbox`
  // verdict `phm comms status` reports as `replyGap` and both comms-status MCP
  // tools embed — names the accumulated "replies are late" state the per-text
  // items only imply through their wait times. Only a proven `late` row lists:
  // `ok` rows are already covered by their own unanswered-text items and an
  // `unknown` row means the bounded store read could not prove coverage, which
  // the source's own degraded state already carries — never an invented
  // all-clear. The rollup read is additive: a throwing or unproven read drops
  // only these items, never the text items' own proven state.
  const nowMs = now();
  let gaps: TeammateReplyGap[] | null = null;
  try { gaps = replyGap(nowMs, runsDir); } catch { gaps = null; }
  for (const gap of gaps ?? []) {
    if (gap.state !== 'late' || gap.unansweredCount === 0) continue;
    const oldestMs = Math.max(0, gap.oldestUnansweredMs);
    items.push({
      id: `imessage:reply-gap-${replyGapSlug(gap.teammate)}`,
      source: 'imessage',
      kind: 'teammate-reply-late',
      severity: 'warn',
      blocking: false,
      title: oneLine(`${gap.teammate}: ${gap.unansweredCount} unanswered, oldest ${plainAge(oldestMs)}`, TITLE_MAX),
      detail: oneLine(`replies late · ${gap.unansweredCount} unanswered teammate text${gap.unansweredCount === 1 ? '' : 's'} · oldest waiting ${plainAge(oldestMs)}`, DETAIL_MAX) || null,
      since: oldestMs > 0 ? iso(nowMs - oldestMs) : null,
      expiresAt: null,
      act: ['phm fleet teammate-latency', 'phm fleet teammate-texts'],
    });
  }
  // A tail-windowed store leaves older unanswered texts unobserved, so the
  // pending count is a proven floor, never a complete total — the same rule
  // the requests source applies to its own bounded read. `sourceState`
  // itself stays 'healthy' for the worker/overdue circuit breakers, which
  // need the newest rows the window always holds; only this report degrades.
  const state = result.sourceState === 'healthy' && result.windowed === true ? 'degraded' : result.sourceState;
  return { report: { state, pending: items.length }, items };
}

type TeammateTaskView = ReturnType<typeof listTeammateTasks>['tasks'][number];

/** The resolved teammate-task ledger read: a unified source state plus the `phm fleet imessage-tasks list` view rows (scope, format and result text already stripped). */
export interface TeammateTaskLedgerRead {
  state: UnifiedInboxSourceState;
  tasks: readonly TeammateTaskView[];
}

/**
 * The same read `phm fleet imessage-tasks list` serves, resolved at the shared
 * runs dir. An absent ledger is 'missing' — `load()` returns a verified-empty
 * store for it, so existence is checked first; a ledger that exists but fails
 * the strict store schema or cannot be read is 'unavailable', never an empty
 * list passed off as fact.
 */
function readTeammateTaskLedger(options: { runsDir?: string } = {}): TeammateTaskLedgerRead {
  if (!existsSync(join(imessageStateDir(options.runsDir), 'teammate-tasks.json'))) return { state: 'missing', tasks: [] };
  try {
    const report = listTeammateTasks({ runsDir: options.runsDir });
    return { state: 'healthy', tasks: report.tasks };
  } catch { return { state: 'unavailable', tasks: [] }; }
}

/** Task states whose deadline is still the peer's live obligation; replied and expired rows are settle bookkeeping with no deadline of their own. */
const TEAMMATE_TASK_OPEN: ReadonlySet<string> = new Set(['queued', 'sending', 'pending']);

/**
 * Unsettled, non-cancelled Dot/Instinct teammate tasks — the same
 * `imessage.teammate-tasks.v1` ledger `phm fleet imessage-tasks list` serves.
 * A queued, sending or pending row is work in flight (reserved, send
 * ambiguous, or awaiting the peer's RESULT); a replied or expired row the
 * drain has not settled still owes metrics, the answered marker and the
 * queue finish, so its queue claim stays held — all pending, all agent work,
 * never Mason-blocking. `sending`, `replied`, `expired` and any open row past
 * its real deadline list as warn; routine in-flight rows are info. `since` is
 * the state's own real timestamp (created, attempted, result or deadline —
 * never invented); `expiresAt` is the task deadline while it is still the
 * peer's obligation, null once replied or expired. A replied task's RESULT
 * text rowid is returned in `coveredResultRowids` so the imessage source does
 * not list the same pending thing twice. Scope, format, RESULT text and the
 * correlation token never reach an item.
 */
function teammateTaskItems(read: NonNullable<UnifiedInboxOptions['readTeammateTasks']>,
  runsDir: string | undefined, now: () => number,
): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[]; coveredResultRowids: ReadonlySet<number> } {
  let result: TeammateTaskLedgerRead;
  try { result = read({ runsDir }); } catch { result = { state: 'unavailable', tasks: [] }; }
  if (result.state === 'missing' || result.state === 'unavailable') {
    return { report: { state: result.state, pending: pendingCount(result.state, 0) }, items: [], coveredResultRowids: new Set() };
  }
  const nowMs = now();
  const coveredResultRowids = new Set<number>();
  const items = result.tasks.filter(task => task.settled !== true && task.state !== 'cancelled').map((task): Omit<UnifiedInboxItem, 'priority'> => {
    const deadlineMs = Date.parse(task.deadline);
    const timed = Number.isFinite(deadlineMs);
    const open = TEAMMATE_TASK_OPEN.has(task.state);
    const overdue = open && timed && deadlineMs <= nowMs;
    if (task.result) coveredResultRowids.add(task.result.rowid);
    const phrase = task.state === 'queued' ? 'reserved, awaiting dispatch'
      : task.state === 'sending' ? 'send in flight, awaiting reconcile'
      : task.state === 'pending' ? 'awaiting peer result'
      : task.state === 'replied' ? `peer reported ${task.result?.status ?? 'a result'}, settle owed · peer-reported, unverified`
      : 'deadline elapsed, settle owed';
    const sinceMs = task.state === 'replied' ? task.result?.at
      : task.state === 'expired' ? deadlineMs
      : task.attemptedAt ?? task.createdAt;
    return {
      id: `teammate-tasks:${task.jobId}`,
      source: 'teammate-tasks',
      kind: 'teammate-task',
      severity: task.state === 'sending' || task.state === 'replied' || task.state === 'expired' || overdue ? 'warn' : 'info',
      blocking: false,
      title: oneLine(`teammate ${task.peer} ${task.kind} ${task.jobId}`, TITLE_MAX),
      detail: oneLine(`${task.repo} · ${phrase}` +
        (open && timed ? deadlineMs > nowMs ? ` · due in ${plainAge(deadlineMs - nowMs)}` : ` · overdue ${plainAge(nowMs - deadlineMs)}` : ''), DETAIL_MAX) || null,
      since: typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? iso(sinceMs) : null,
      expiresAt: open && timed ? iso(deadlineMs) : null,
      jobIds: [task.jobId],
      act: ['phm fleet imessage-tasks dispatch --apply', `phm fleet imessage-tasks list --job ${task.jobId}`],
    };
  });
  return { report: { state: result.state, pending: items.length }, items, coveredResultRowids };
}

/** Work receipts whose queue append never confirmed 'queued' — a 'queued' row is ready.tsv's own pending work, already visible to the queue reads. */
const TEAMMATE_RESPONDER_OPEN_JOBS: ReadonlySet<string> = new Set(['prepared', 'appending']);

/**
 * Unsettled teammate-responder receipts — the same `teammate-replies.json`
 * store `runTeammateResponder` validates and rewrites each pass, read through
 * the leaf receipts module so this source and the responder can never
 * disagree about what a valid store is. A reply row still claimed, drafted
 * or sending is an attempt the responder has not settled: 'sending' lists
 * warn because the send outcome stays unconfirmed until chat.db reconcile
 * proves it, while claimed/drafted list info as ordinary in-flight work —
 * the unanswered text itself already lists under `imessage`, so these items
 * carry the attempt state and never a second copy of the text. A job row
 * still 'prepared' or 'appending' is a teammate work request whose RQ-DOT
 * queue append never confirmed — 'prepared' provably never reached
 * ready.tsv, 'appending' leaves the append outcome unknown (the responder's
 * own recovery raises on an absent line, so a stale one can wedge every
 * later pass) — warn for the ambiguous append, info for the pre-append
 * receipt, `jobIds` carrying the RQ-DOT id so `--job` matches. `since` is
 * the state's own real timestamp (the send attempt for 'sending', the
 * claim open otherwise, the request time for jobs — never invented);
 * `expiresAt` stays null: a receipt waits for the next responder pass or a
 * decision, never a guessed deadline. The drafted reply body and the send
 * receipt never reach an item.
 */
function teammateResponderItems(read: NonNullable<UnifiedInboxOptions['readTeammateResponder']>,
  runsDir: string | undefined, now: () => number,
): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: TeammateResponderRead;
  try { result = read({ runsDir }); } catch { result = { state: 'unavailable', replies: [], jobs: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const nowMs = now();
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const row of result.replies) {
    if (!TEAMMATE_RESPONDER_OPEN_REPLY_STATES.has(row.state)) continue;
    const sinceMs = row.state === 'sending' ? row.attemptedAt ?? row.at : row.at;
    const phrase = row.state === 'claimed'
      ? `reply claimed${row.claimUntil <= nowMs ? ', claim lease ended' : ''}, awaiting draft`
      : row.state === 'drafted'
        ? 'reply drafted, awaiting send'
        : 'send in flight, outcome unconfirmed';
    const reentries = row.sendAttempts !== undefined && row.sendAttempts > 0
      ? ` · ${row.sendAttempts} stale send attempt${row.sendAttempts === 1 ? '' : 's'} re-queued` : '';
    items.push({
      id: `teammate-responder:reply-${row.rowid}`,
      source: 'teammate-responder',
      kind: 'teammate-reply',
      severity: row.state === 'sending' ? 'warn' : 'info',
      // A stuck send is agent work; nothing here blocks Mason.
      blocking: false,
      title: oneLine(`teammate reply ${row.state} · text ${row.rowid}`, TITLE_MAX),
      detail: oneLine(`${row.senderId} · ${phrase}${reentries} · waiting ${plainAge(nowMs - sinceMs)}`, DETAIL_MAX) || null,
      since: Number.isFinite(sinceMs) ? iso(sinceMs) : null,
      expiresAt: null,
      act: ['phm fleet teammate-texts', 'phm fleet teammate-latency'],
    });
  }
  for (const job of result.jobs) {
    if (!TEAMMATE_RESPONDER_OPEN_JOBS.has(job.state)) continue;
    items.push({
      id: `teammate-responder:job-${job.id}`,
      source: 'teammate-responder',
      kind: 'teammate-work',
      severity: job.state === 'appending' ? 'warn' : 'info',
      blocking: false,
      title: oneLine(`teammate work ${job.id} ${job.state}`, TITLE_MAX),
      detail: oneLine(`${job.repo} · ${job.lane} · ${job.state === 'prepared'
        ? 'prompt recorded, queue append never ran'
        : 'queue append outcome unknown — the row may already be queued'} · requested ${plainAge(nowMs - job.at)} ago`, DETAIL_MAX) || null,
      since: Number.isFinite(job.at) ? iso(job.at) : null,
      expiresAt: null,
      jobIds: [job.id],
      act: ['phm queue list', `phm queue dupcheck ${job.id}`],
    });
  }
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * Chunked iMessage patch transfers that ended without a verified artifact —
 * the `expired`/`rejected` receipts `readPatchReceipts` serves, the same
 * bounded newest-64 scan the findings bridge announces verified artifacts
 * from. A verified receipt posts `imessage-patch-<id>` to
 * `teammate.findings` and lists through the bus sources; every other
 * outcome is marked announced-past by design and reaches no bus surface —
 * the dot's work product failed to arrive (stalled past the six-hour TTL,
 * or rejected on conflict, hash-mismatch, oversize or corrupt state) and
 * nothing else reports it. Each lists once as a warn
 * `patch-transfer-failed` while the receipt is still inside the same
 * seven-day freshness window the announce path applies — an older receipt
 * is history, not pending work — with `since` the completion time and
 * `expiresAt` its window end. The read's own `missing`/`degraded` states
 * pass through, and a full scan window means older receipts may sit
 * unobserved, so the source reports 'degraded' rather than pass a partial
 * receipt set off as complete. `pending` counts the listed items — never
 * a fabricated total.
 */
function patchTransferItems(read: NonNullable<UnifiedInboxOptions['readPatchReceipts']>,
  runsDir: string | undefined, now: () => number,
): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: ReturnType<typeof readPatchReceipts>;
  try { result = read({ runsDir }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const nowMs = now();
  const items = result.receipts.flatMap((receipt): Omit<UnifiedInboxItem, 'priority'>[] => {
    if (receipt.outcome === 'verified') return [];
    const completedMs = Date.parse(receipt.completedAt);
    const expiresMs = completedMs + CHANNEL_BUS_TTL_MS;
    if (!Number.isFinite(completedMs) || expiresMs <= nowMs) return [];
    return [{
      id: `imessage-patches:${receipt.id}`,
      source: 'imessage-patches',
      kind: 'patch-transfer-failed',
      // A teammate's work product provably failed to arrive — agent work
      // to notice and re-request, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`iMessage patch transfer ${receipt.id} ${receipt.outcome}`, TITLE_MAX),
      detail: oneLine(
        `${receipt.senderId} · ` +
        (receipt.outcome === 'expired' ? 'expired before completion' : `rejected${receipt.reason ? ` (${receipt.reason})` : ''}`) +
        (receipt.parts !== undefined ? ` · declared ${receipt.parts} part(s)` : '') +
        (receipt.sha256 !== undefined ? ` · sha256 ${receipt.sha256.slice(0, 16)}` : '') +
        ` · completed ${receipt.completedAt}`, DETAIL_MAX) || null,
      since: receipt.completedAt,
      expiresAt: iso(expiresMs),
      act: ['phm fleet teammate-texts', 'phm comms inbox --source imessage-patches --json'],
    }];
  });
  const state: UnifiedInboxSourceState = result.state === 'degraded' || result.receipts.length >= PATCH_RECEIPT_SCAN_MAX
    ? 'degraded' : 'healthy';
  return { report: { state, pending: items.length }, items };
}

/**
 * What the teammate-findings mirror still owes the `teammate.findings` bus
 * topic — `readFindingsBridgePending` joins the durable
 * `findings-bridge.json` watermark against the same bounded teammate-inbox
 * and patch-receipt reads the pass itself uses, filtered by the pass's own
 * postable checks, so the owed set is exactly what the next pass would
 * post. Each owed row lists once as an info `teammate-finding-owed` — the
 * finding is queued for the automatic bridge, not failed — with `since`
 * the recorded time and `expiresAt` the end of the same seven-day
 * freshness window after which the pass refuses the row forever; each owed
 * verified-patch announcement lists as info `teammate-patch-owed` on the
 * same window. A corrupt watermark — every pass reports 'unavailable'
 * until the file is repaired — lists one warn
 * `teammate-findings-unreadable`, since no owed set can be proven. The
 * read's own degraded signals ride through: a degraded or tail-windowed
 * inbox read, a degraded or full-window receipt scan, or the bridge's own
 * coverage gap means the owed set may be incomplete, so the source reports
 * 'degraded' — the proven items still list, never a partial owed set
 * passed off as whole. Verified-absent teammate and patch stores report
 * 'missing'; a throwing read reports 'unavailable' with a null pending —
 * never an empty owed set passed off as fact.
 */
function teammateFindingsItems(read: NonNullable<UnifiedInboxOptions['readFindingsBridge']>,
  runsDir: string | undefined, now: () => number,
): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: FindingsBridgePendingRead;
  try { result = read({ runsDir, now }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.state === 'corrupt') {
    return {
      report: { state: 'degraded', pending: 1 },
      items: [{
        id: 'teammate-findings:bridge-watermark',
        source: 'teammate-findings',
        kind: 'teammate-findings-unreadable',
        // The mirror is broken, not merely busy — agent work to repair,
        // never Mason-blocking.
        severity: 'warn',
        blocking: false,
        title: 'Findings bridge watermark unreadable',
        detail: oneLine(`findings-bridge.json fails the bridge's own validation — every pass reports unavailable and teammate findings cannot reach the bus until the file is repaired or removed`, DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm imessage poll --apply --json', 'phm comms inbox --source teammate-findings --json'],
      }],
    };
  }
  // Verified-absent teammate and patch stores mean nothing was ever
  // recorded — the mirror has no pending work to owe.
  if (result.inboxState === 'missing' && result.receiptsState === 'missing') {
    return { report: { state: 'missing', pending: 0 }, items: [] };
  }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = result.owed.map((row): Omit<UnifiedInboxItem, 'priority'> => {
    const recordedMs = Date.parse(row.at);
    return {
      id: `teammate-findings:teammate-${row.rowid}`,
      source: 'teammate-findings',
      kind: 'teammate-finding-owed',
      // Queued for the automatic bridge — pending work, not a failure.
      severity: 'info',
      blocking: false,
      title: oneLine(row.text, TITLE_MAX),
      detail: oneLine(`${row.senderId} · posts to teammate.findings as imessage-teammate-${row.rowid}`, DETAIL_MAX) || null,
      since: row.at,
      expiresAt: Number.isFinite(recordedMs) ? iso(recordedMs + CHANNEL_BUS_TTL_MS) : null,
      act: ['phm imessage poll --apply --json', 'phm comms inbox --source teammate-findings --json'],
    };
  });
  for (const patch of result.owedPatches) {
    const completedMs = Date.parse(patch.completedAt);
    items.push({
      id: `teammate-findings:patch-${patch.id}`,
      source: 'teammate-findings',
      kind: 'teammate-patch-owed',
      severity: 'info',
      blocking: false,
      title: oneLine(`iMessage patch ${patch.id} verified — bus announcement owed`, TITLE_MAX),
      detail: oneLine(`${patch.senderId} · verified · ` +
        (patch.parts !== undefined ? `${patch.parts} part(s) · ` : '') +
        (patch.sha256 !== undefined ? `sha256 ${patch.sha256.slice(0, 16)} · ` : '') +
        `posts to teammate.findings as imessage-patch-${patch.id}`, DETAIL_MAX) || null,
      since: patch.completedAt,
      expiresAt: Number.isFinite(completedMs) ? iso(completedMs + CHANNEL_BUS_TTL_MS) : null,
      act: ['phm imessage poll --apply --json', 'phm comms inbox --source teammate-findings --json'],
    });
  }
  const degraded = result.inboxState === 'degraded' || result.receiptsState === 'degraded' ||
    result.receiptsFull || result.coverageGap === true;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * Inbound owner-thread messages no recorded outbound reply cites — the
 * same awaiting-reply mark `readOwnerThread`/`readOwnerCommsStatus` report,
 * here as items, folded over the live window and every archive the bounded
 * scan could read so an unanswered inbound that rotated out of the live cap
 * still lists. The owner is waiting on the leader, so each lists as a warn
 * with the thread read and a `send-owner --reply-to` deep link keyed by the
 * inbound's idempotency key — a key that now resolves through the archives
 * too. An unreadable thread reports 'unavailable'; it never passes an empty
 * list off as fact. The items are folded from the bounded archive scan,
 * whose `archivesCoverage` the read carries: on a truncated archive set or
 * a failed scan an unanswered inbound or a reply citation may sit in an
 * archive the fold never saw, so the set is decided on partial evidence and
 * the source reports 'degraded' — the proven gaps still list, the state
 * just never passes the fold off as the whole thread's verdict.
 */
function ownerThreadItems(read: NonNullable<UnifiedInboxOptions['readOwnerAwaiting']>, runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: OwnerAwaitingReplies;
  try { result = read({ runsDir: dir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  // Missing coverage is unproven coverage — degraded, never a silent healthy.
  const partialCoverage = !result.archivesCoverage || result.archivesCoverage.skipped > 0;
  const items = result.items.map((reply): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `owner-thread:${reply.id}`,
    source: 'owner-thread',
    kind: 'owner-message',
    severity: 'warn',
    blocking: false,
    title: oneLine(reply.text, TITLE_MAX) || `owner message ${reply.id}`,
    detail: cap(`via ${reply.channel} · awaiting recorded reply`, DETAIL_MAX),
    since: reply.at,
    expiresAt: null,
    act: ['phm comms thread', `phm comms send-owner --text "<reply>" --reply-to ${reply.idempotencyKey}`],
  }));
  return { report: { state: partialCoverage ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** Same shape guard `send-owner --reply-to` applies to inbound idempotency keys before one reaches a command line. */
const OWNER_REPLY_KEY = /^[A-Za-z0-9._:-]{8,80}$/;

/**
 * Recorded owner-thread replies whose fanout is not fully delivered — the
 * delivery side of the awaiting-reply mark, which counts an inbound answered
 * once a reply is recorded even when every channel refused it. Each lists as
 * a warn with the per-destination states the receipt journal proves —
 * failed, pending or unknown, never delivered — the scrubbed failure reason
 * when one was recorded, and a `phm comms thread` / `send-owner --reply-to`
 * deep link: resending the same text under the reply's own idempotency key
 * and the answered inbound's key reproduces the reply identity in every case
 * — an explicit key or a derived `reply-<digest>` one — and retries only the
 * unconfirmed destinations. An unreadable thread reports 'unavailable'; it
 * never passes an empty list off as fact. `since` is the reply's recorded
 * time — the receipt journal keeps no attempt timestamp, so a later retry's
 * age stays unknown; `expiresAt` stays null. The items are folded from the
 * bounded delivery-receipts tail, whose `receiptsCoverage` the read
 * carries: on a truncated window or skipped damaged rows a listed
 * destination's 'delivered' receipt may sit outside the window, so the set
 * is decided on partial evidence and the source reports 'degraded' — the
 * proven gaps still list, the state just never passes the fold off as the
 * whole journal's verdict.
 */
function ownerDeliveryItems(read: NonNullable<UnifiedInboxOptions['readOwnerUndelivered']>, runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: OwnerUndeliveredReplies;
  try { result = read({ runsDir: dir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const partialCoverage = result.receiptsCoverage.truncated || result.receiptsCoverage.skipped > 0;
  const items = result.items.map((reply): Omit<UnifiedInboxItem, 'priority'> => {
    const act = ['phm comms thread'];
    // The resend must reuse the recorded text, the reply's own key and the
    // answered inbound's key or the reply identity refuses or forks; keys
    // that fail the send-owner shape guard keep the inspect link rather than
    // a command that cannot run.
    if (OWNER_REPLY_KEY.test(reply.replyTo) && OWNER_REPLY_KEY.test(reply.idempotencyKey)) {
      act.push(`phm comms send-owner --reply-to ${reply.replyTo} --idempotency-key ${reply.idempotencyKey} --text "<same reply text>"`);
    }
    return {
      id: `owner-delivery:${reply.id}`,
      source: 'owner-delivery',
      kind: 'owner-reply-undelivered',
      severity: 'warn',
      // Resending is agent work; nothing here blocks Mason.
      blocking: false,
      title: oneLine(`Leader reply undelivered on ${reply.destinations.map(d => d.channel).join(', ')}`, TITLE_MAX) || `leader reply ${reply.id}`,
      detail: oneLine(
        reply.destinations.map(d => d.reason === null ? `${d.channel}: ${d.state}` : `${d.channel}: ${d.state} (${d.reason})`).join(' · ') +
        ` · "${oneLine(reply.text, 120)}"`,
        DETAIL_MAX) || null,
      since: reply.at,
      expiresAt: null,
      act,
    };
  });
  return { report: { state: partialCoverage ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** The PLAN-LOG path the plan-reply send resolves when no `--plan-log` flag
 * overrides it: `comms.leaderPlanLogPath` config first, then
 * `<runsDir>/leader/PLAN-LOG.md` — the same fallback `sendOwnerPlanReply`
 * applies. An unreadable config keeps the runs-dir default. */
function ownerPlanLogPath(runsDir: string): string {
  try {
    const configured = loadConfigReadOnly().comms?.leaderPlanLogPath;
    if (typeof configured === 'string' && configured !== '') return configured;
  } catch { /* an unreadable config keeps the runs-dir default */ }
  return join(runsDir, 'leader', 'PLAN-LOG.md');
}

/** How many trailing PLAN-LOG entries the pending-id resolution scans — far
 * beyond any realistic pending count; the read itself is tail-bounded, so a
 * larger window never widens the I/O. */
const OWNER_REPLY_PLAN_LOG_ENTRIES = 200;

/**
 * PLAN-LOG reply sends the owner-reply ledger still records 'pending' —
 * `<runsDir>/leader/owner-reply.json`, the per-entry send state `phm owner
 * reply` and the owner-live tick's plan-reply leg write under the
 * `plan-<16 hex>` reply ids `planReplyId` derives from each PLAN-LOG
 * heading. The send marks 'pending' before `transport.deliver` and only a
 * 'refused' verdict deletes the key — a crash or thrown deliver between the
 * two writes leaves 'pending' forever, and every later pass answers
 * 'Previous send is unconfirmed; not sending twice.' for that entry: the
 * iMessage may or may not have reached Mason and until now no pending-work
 * surface named the stuck send. Each pending key lists once as a warn
 * `owner-reply-unconfirmed` — agent work to reconcile the unproven send,
 * never Mason-blocking — naming the reply through the same bounded
 * plan-log read the sender uses (`readPlanLogReplies` against the resolved
 * `comms.leaderPlanLogPath`/runs-dir path): a scrubbed snippet and the
 * entry's recorded time when the read still holds it, an honest unresolved
 * note when it does not. The ledger itself keeps no timestamps, so `since`
 * stays null — the send attempt's time is unknown — and `expiresAt` is
 * always null: nothing expires the debt, only a reconciled resend or a
 * deliberate state edit resolves it. Acts are the inspect reads — `phm
 * owner reply --dry-run --json` shows the current entry and the blocked
 * verdict, `phm fleet owner-live --json` the hourly leg's report. A
 * verified-absent ledger is 'missing' (no send was ever recorded), a file
 * that cannot be read, parsed or validated 'unavailable' — a pending send
 * it may hide stays unknown, never an empty ledger passed off as fact.
 */
async function ownerReplyItems(
  read: NonNullable<UnifiedInboxOptions['readOwnerReply']>,
  runsDir: string | undefined,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: OwnerReplyLedgerRead;
  try { result = read({ runsDir: dir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') {
    return { report: { state: result.status, pending: result.status === 'missing' ? 0 : null }, items: [] };
  }
  // Resolve each pending id back to its PLAN-LOG entry through the same
  // bounded read the sender uses — best-effort: a rotated-out or moved log
  // leaves the id unresolved, never a guessed text.
  const log = await readPlanLogReplies({ file: ownerPlanLogPath(dir), fileOrder: true, limit: OWNER_REPLY_PLAN_LOG_ENTRIES });
  const byId = new Map(log.entries.filter(entry => entry.id !== undefined).map(entry => [entry.id!, entry]));
  const items = result.pending.map((id): Omit<UnifiedInboxItem, 'priority'> => {
    const entry = byId.get(id);
    const snippet = entry === undefined ? '' : oneLine(entry.text, 120);
    return {
      id: `owner-reply:${id}`,
      source: 'owner-reply',
      kind: 'owner-reply-unconfirmed',
      severity: 'warn',
      // Reconciling an unproven owner send is agent work; nothing here
      // blocks Mason or other work.
      blocking: false,
      title: 'iMessage PLAN-LOG reply unconfirmed',
      detail: oneLine(
        `plan reply ${id}` +
        (entry === undefined
          ? ' · reply text not in the current plan-log read'
          : ` · "${snippet}" · entry ${entry.at !== '' ? entry.at : 'unknown'}`) +
        ' · send outcome never recorded — the iMessage may or may not have reached Mason; reconcile before resend',
        DETAIL_MAX) || null,
      // The ledger keeps no send timestamp, so the attempt's time is unknown.
      since: null,
      expiresAt: null,
      act: ['phm owner reply --dry-run --json', 'phm fleet owner-live --json'],
    };
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}


/**
 * Owner-thread messages whose bus mirror still owes a post — the
 * `pendingMirror` keys `readOwnerCommsStatus` counts as `pendingMirrors`
 * and `phm comms diagnose` flags as the `owner-mirror-debt` blocked leg,
 * itemized through the same `readOwnerMirrorPending` read so the count
 * and the list can never disagree. Every recorded thread message mirrors
 * onto the local bus as a redacted `ot-<key>` envelope — the copy fleet
 * agents read — and a transient post failure (a full, contended or
 * unreadable bus store) keeps the key until the next thread write's
 * `flushPendingMirrors` retries it, so until then the owner traffic is
 * invisible to every bus-only read (`work mine`, the feed, conversations)
 * even though the thread itself records it fine. Each live message lists
 * once as a warn `owner-mirror-pending` naming its channel, direction and
 * scrubbed text with `since` the recorded time — the retry has no deadline
 * of its own, so `expiresAt` stays null; the acts are the inspect reads
 * (`phm comms thread`, `phm comms status` for the count, `phm agents bus
 * status` for the store the post failed against) since the next thread
 * write retries on its own. A key whose message already rotated to the
 * archives resolves no live message: the next write drops that debt
 * unposted — the bus never saw it — so it lists once as info, never a
 * warn for work that cannot run. An unreadable thread reports
 * 'unavailable' — the debt set is unknown, never an empty list passed off
 * as fact.
 */
function ownerMirrorItems(read: NonNullable<UnifiedInboxOptions['readOwnerMirror']>,
  runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: OwnerMirrorPendingRead;
  try { result = read({ runsDir: dir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = result.entries.map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const message = entry.message;
    if (message === null) {
      return {
        id: `owner-mirror:${entry.idempotencyKey}`,
        source: 'owner-mirror',
        kind: 'owner-mirror-pending',
        severity: 'info',
        blocking: false,
        title: 'Rotated owner-thread message still owes a bus mirror',
        detail: oneLine('the message already rotated to the archives before its bus mirror posted — the next thread write drops the debt unposted, so the bus never saw it', DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm comms status --json', 'phm comms thread'],
      };
    }
    const inbound = message.direction === 'inbound';
    return {
      id: `owner-mirror:${message.id}`,
      source: 'owner-mirror',
      kind: 'owner-mirror-pending',
      // The bus copy the fleet reads is missing until the next write — a
      // visibility gap agents can act on, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`${inbound ? 'Owner' : 'Leader'} ${message.channel} ${inbound ? 'message' : 'reply'} awaiting bus mirror`, TITLE_MAX)
        || `owner-thread ${message.id}`,
      detail: oneLine(`"${oneLine(message.text, 120)}" · the ot-${entry.idempotencyKey} bus envelope never posted — the next owner-thread write retries it`, DETAIL_MAX) || null,
      since: message.at,
      expiresAt: null,
      act: ['phm comms thread', 'phm comms status --json', 'phm agents bus status --json'],
    };
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/** Epoch-ms → ISO only inside the range `Date` can represent; anything else
 * stays null — an unparseable store time is unknown, never a fabricated one. */
const isoMs = (ms: number): string | null =>
  Number.isFinite(ms) && Math.abs(ms) <= 8_640_000_000_000_000 ? iso(ms) : null;

/**
 * Accepted channel-receiver receipts whose bus mirror still owes a post —
 * the `mirror.pending` rows of the shared `<runsDir>/channel-receipts/
 * receipts.json` every durable `createChannelReceiver` sink writes,
 * itemized through `readChannelReceipts` — the same row contract the
 * dedupe transaction enforces, minus the lock, so the list and the
 * receive verdict can never disagree. Every accepted receipt mirrors its
 * envelope onto the agent bus as the `mason`→`leaders` P0 interjection
 * fleet agents read; a failed or timed-out post keeps `pending: true`
 * until an exact-tuple duplicate inside the dedupe window republishes
 * it. Each pending receipt lists once as `channel-mirror-pending`: warn
 * while an identical resend can still republish it — `since` the receipt
 * time, `expiresAt` the real dedupe-window deadline — and info once no
 * retry remains (the window closed, or a legacy receipt carries no
 * `envelopeDigest` to prove the tuple), never a warn for work that
 * cannot run. The store keeps hashes, times and channel names only —
 * never bodies or senders — so items name the channel and times, nothing
 * else. A verified-absent receipts file is 'missing'; a file the
 * transaction would refuse is 'unavailable' — the pending set is
 * unknown, never an empty list passed off as fact.
 */
function channelMirrorItems(read: NonNullable<UnifiedInboxOptions['readChannelReceipts']>,
  runsDir: string | undefined, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: ChannelReceiptsRead;
  try { result = read({ runsDir: dir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') {
    return { report: { state: result.status, pending: result.status === 'missing' ? 0 : null }, items: [] };
  }
  const nowMs = now();
  const items = result.receipts.flatMap(({ receipt }): Omit<UnifiedInboxItem, 'priority'>[] => {
    const mirror = receipt.mirror;
    if (mirror?.pending !== true) return [];
    const channel = mirror.channel;
    const label = channel.charAt(0).toUpperCase() + channel.slice(1);
    const retryable = mirror.envelopeDigest !== undefined && nowMs - receipt.at < CHANNEL_DEDUPE_WINDOW_MS;
    const detail = retryable
      ? `the accepted ${channel} receipt's bus interjection never confirmed posted — the message is durable in MASON-INBOX.md but invisible to bus-only reads; an identical resend before the dedupe window closes republishes it`
      : `the accepted ${channel} receipt's bus interjection can never post — ${mirror.envelopeDigest === undefined
          ? 'the receipt predates the envelope-digest binding, so no resend can prove the exact tuple'
          : 'the dedupe window closed before the mirror posted'}; the bus never saw this message`;
    return [{
      id: `channel-mirror:${receipt.key}`,
      source: 'channel-mirror',
      kind: 'channel-mirror-pending',
      // The bus copy fleet agents read is missing until an identical resend
      // lands — a visibility gap while the retry remains, a record of loss
      // once it cannot run, never Mason-blocking.
      severity: retryable ? 'warn' : 'info',
      blocking: false,
      title: retryable ? `${label} message awaiting bus mirror` : `${label} message's bus mirror can no longer post`,
      detail: oneLine(detail, DETAIL_MAX) || null,
      since: isoMs(receipt.at),
      expiresAt: retryable ? isoMs(receipt.at + CHANNEL_DEDUPE_WINDOW_MS) : null,
      act: ['phm comms inbox read', 'phm agents bus status --json'],
    }];
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * A live iMessage owner-pairing wait — the one pairing text
 * `phm owner pair imessage` or the owner-live self-tick sent to Mason's own
 * handles is still inside its YES window. Until now the wait was invisible
 * here: `phm owner pair status` and `phm fleet owner-live` were the only
 * surfaces, so a pairing Mason never answered looked like nothing pending.
 * Only Mason can finish it — the first own handle answering YES binds and
 * anything else binds nothing — so it lists as a warn `owner-pair-waiting`
 * item carrying the sent-handle count (never the handles), `since` the send
 * time and `expiresAt` the real YES-window deadline the record keeps. An
 * expired window is a closed wait, not pending work; a bound owner makes any
 * leftover record inert residue the next pair check clears; a verified-
 * absent state file is 'missing' and a file that cannot be read or parsed
 * 'unavailable' — a pending YES wait it may hide stays unknown, never an
 * empty wait passed off as fact.
 */
function ownerPairItems(read: NonNullable<UnifiedInboxOptions['readOwnerPair']>, configDir: string,
  now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: OwnerPairPendingRead;
  try { result = read({ configDir }); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') {
    return { report: { state: result.status, pending: result.status === 'missing' ? 0 : null }, items: [] };
  }
  const pending = result.pending;
  const live = pending !== null && pending.expiresAt > now();
  if (pending === null || result.paired || !live) {
    return { report: { state: 'healthy', pending: 0 }, items: [] };
  }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [{
    id: 'owner-pair:pending',
    source: 'owner-pair',
    kind: 'owner-pair-waiting',
    severity: 'warn',
    // Answering YES is Mason's own step; nothing here blocks other work.
    blocking: false,
    title: 'iMessage owner pairing waiting for YES',
    detail: oneLine(`the pairing text went to ${pending.sent} own handle(s) — the first handle that answers YES binds; anything else binds nothing`, DETAIL_MAX) || null,
    since: isoMs(pending.startedAt),
    expiresAt: isoMs(pending.expiresAt),
    act: ['phm owner pair status --json', 'phm owner pair imessage'],
  }];
  return { report: { state: 'healthy', pending: items.length }, items };
}

/** The owner-chat receipts read: 'missing' is a verified-absent ledger,
 * 'available' carries every retained row, 'unavailable' means the pending
 * set is unknown — never an empty list passed off as fact. */
export type OwnerChatSourceRead =
  | { status: 'missing' }
  | { status: 'available'; receipts: OwnerChatReceipt[] }
  | { status: 'unavailable' };

/** The default owner-chat read: the same existence probe `agents bus
 * status`'s `ownerChat` section applies — either path absent is a
 * verified-missing ledger, a present file goes through the strict
 * `readOwnerChatReceipts` schema read whose failure is 'unavailable'. */
function readOwnerChatReceiptsSource(options: { busRoot?: string }): OwnerChatSourceRead {
  const root = ownerChatRoot(options.busRoot);
  const dir = ownerReceiptDir(root);
  if (busPathMissing(dir) || busPathMissing(join(dir, 'receipts.json'))) return { status: 'missing' };
  try { return { status: 'available', receipts: readOwnerChatReceipts(root) }; }
  catch { return { status: 'unavailable' }; }
}

/**
 * Owner agent-chat share receipts still `pending` — the private ledger the
 * verified-iMessage `agent-chat.share` path writes one row per explicit
 * owner share into before it posts the share's bus envelope. A `pending`
 * row means the `appendBusInbox` verdict was never confirmed: while it
 * stays pending, every bus read that meets the share's envelope —
 * `agents bus inbox`, `agents bus chat`, `work mine`'s inbox section —
 * reports `retryable`, and when the envelope never landed the owner's
 * share is invisible to the whole fleet. Until now no pending-work
 * surface named either state: `agents bus status` counts total receipts
 * but never breaks out the pending subset, and the chat read's bare
 * `retryable` verdict does not say which receipt caused it. Each pending
 * receipt lists once as a warn `owner-chat-pending` naming its receipt
 * id — the share envelope's own id, so `agents bus show <id>` proves
 * whether the post landed — the recipient count (identity ids, never
 * handles or text) and `since` the receipt time; `expiresAt` stays null
 * because the ledger keeps no deadline — the row resolves on redelivery,
 * recovery or a terminal policy verdict. `accepted` and `rejected` rows
 * are settled history, never pending work. The ledger stores ids,
 * recipient identity ids, digests and stamps only — never share text —
 * so items carry nothing else. A verified-absent ledger is 'missing'; one
 * the strict schema read refuses is 'unavailable' — the pending set is
 * unknown, never an empty list passed off as fact.
 */
function ownerChatItems(read: NonNullable<UnifiedInboxOptions['readOwnerChat']>,
  busRoot: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: OwnerChatSourceRead;
  try { result = read({ busRoot }); } catch { result = { status: 'unavailable' }; }
  if (result.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.status === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = result.receipts.flatMap((receipt): Omit<UnifiedInboxItem, 'priority'>[] => {
    if (receipt.state !== 'pending') return [];
    const recipients = Array.isArray(receipt.recipients) ? receipt.recipients.length : 0;
    return [{
      id: `owner-chat:${receipt.id}`,
      source: 'owner-chat',
      kind: 'owner-chat-pending',
      // The share's bus delivery is unproven and matching bus reads
      // degrade to retryable — a visibility gap agents can act on,
      // never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Owner agent-chat share ${receipt.id} awaiting bus confirmation`, TITLE_MAX)
        || 'Owner agent-chat share awaiting bus confirmation',
      detail: oneLine(`share receipt still 'pending' for ${recipients} recipient(s) — its bus append outcome is unproven and matching inbox/chat reads report retryable until it resolves; agents bus show ${receipt.id} proves whether the envelope landed — if it did not, only the owner re-sending the share delivers it`, DETAIL_MAX) || null,
      since: isoMs(receipt.receivedAt),
      expiresAt: null,
      act: [`phm agents bus show ${receipt.id}`, 'phm agents bus chat read', 'phm agents bus status --json'],
    }];
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * MASON-INBOX.md entries still owed a channel ack — the `pending` rows of
 * the same bounded read `phm fleet inbox-acks` serves. Until the next
 * planner ack pass — or `phm fleet inbox-acks --flush` — Mason has no
 * confirmation his recorded message landed, so the wait is real pending
 * work: warn, non-blocking, `since` the entry's recorded timestamp and
 * `expiresAt` null because an owed ack has no deadline — it waits for the
 * next pass, never a guessed one. Entries the ledger already settled or
 * that no channel can carry are recorded decisions, never pending work.
 * An absent inbox is 'missing' (verified: nothing recorded, nothing owed);
 * an unreadable inbox or ack ledger 'unavailable' — pending is unknown,
 * never an empty ack state passed off as fact; a partially readable reply
 * journal 'degraded' — pending rows may include entries a leader reply
 * already answered, so the listed set is an upper bound.
 */
async function inboxAckItems(
  read: NonNullable<UnifiedInboxOptions['readInboxAcks']>,
  runsDir: string | undefined,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: InboxAcksRead;
  try { result = await read({ runsDir: dir }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState =
    result.inbox === 'missing' ? 'missing'
    : result.inbox === 'unavailable' || result.ledger === 'unavailable' ? 'unavailable'
    : result.replies === 'degraded' ? 'degraded'
    : 'healthy';
  if (state === 'unavailable') return { report: { state, pending: null }, items: [] };
  const items = result.entries.filter(row => row.state === 'pending').map((row): Omit<UnifiedInboxItem, 'priority'> => {
    const ms = inboxEntryMs(row.raw);
    const preview = oneLine(row.text, 200);
    return {
      id: `inbox-acks:${row.entryId}`,
      source: 'inbox-acks',
      kind: 'inbox-ack',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Inbox ack pending on ${row.channel ?? 'unlabelled source'} — ${row.entryId.slice(0, 12)}`, TITLE_MAX),
      detail: oneLine(`${preview} — ${row.reason ?? 'ack not recorded'}`, DETAIL_MAX),
      since: isoMs(ms),
      expiresAt: null,
      act: ['phm fleet inbox-acks --flush', 'phm fleet inbox-acks', 'phm comms inbox read'],
    };
  });
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

const IMESSAGE_ACK_SENDS_INBOX_TAIL_BYTES = 2 * 1024 * 1024;

async function imessageAckSendItems(
  read: typeof readLedgerTail,
  runsDir: string | undefined,
  nowMs: number,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let tail: LedgerTailRead;
  try {
    tail = await read(join(imessageStateDir(runsDir), IMESSAGE_ACK_SENDS_FILE), IMESSAGE_ACK_SENDS_INBOX_TAIL_BYTES);
  } catch {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  if (tail.state !== 'read') {
    const state = tail.state === 'missing' ? 'missing' : 'unavailable';
    return { report: { state, pending: pendingCount(state, 0) }, items: [] };
  }
  const { rows, invalidRows } = parseImessageAckSendJournal(tail.text);
  const sent = rows.reduce((count, row) => count + Number(row.send === 'sent'), 0);
  const windowStart = nowMs - IMESSAGE_ACK_SENDS_WINDOW_MS;
  const windowEnd = nowMs + IMESSAGE_ACK_SENDS_FUTURE_SKEW_MS;
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const row of rows) {
    if (row.send !== 'failed' || row.atMs < windowStart || row.atMs > windowEnd) continue;
    const key = createHash('sha256').update(`${row.atMs}:${row.rowid}:${row.receipt}`).digest('hex').slice(0, 24);
    const since = iso(row.atMs);
    items.push({
      id: `imessage-ack-sends:${key}`,
      source: 'imessage-ack-sends',
      kind: 'imessage-ack-send-failed',
      severity: 'warn',
      blocking: false,
      title: 'iMessage owner ack send failed',
      detail: `Send failed at ${since} · Transport reported 'sent' for ${sent} attempts in the retained journal`,
      since,
      expiresAt: iso(row.atMs + IMESSAGE_ACK_SENDS_WINDOW_MS),
      act: ['phm imessage doctor --json', 'phm fleet imessage-acks --json', 'phm comms status'],
    });
  }
  const state = tail.truncated || invalidRows > 0 ? 'degraded' : 'healthy';
  return { report: { state, pending: items.length }, items };
}

async function draftItems(
  list: typeof listDrafts,
  listComms: (runsDir: string) => Promise<CommsDraftsRead>,
  runsDir: string | undefined,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  // An absent store reads as an empty list; only a read failure is 'unavailable'.
  // The cos read keeps every status: an approved or rejected copy of a
  // comms-agent email draft still means the owner decided it, so it must
  // suppress the comms-agent record below.
  let drafts: Draft[] = [];
  let state: UnifiedInboxSourceState = 'healthy';
  try { drafts = await list({ runsDir }); } catch { state = 'unavailable'; }
  const pendingCos = drafts.filter(draft => draft.status === 'pending');
  const mirrored = new Set(
    drafts.map(draft => draft.source)
      .filter(source => source.startsWith('comms-agent:'))
      .map(source => source.slice('comms-agent:'.length)),
  );
  const commsDir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let commsDrafts: CommsDraft[] = [];
  let commsFailed = false;
  let commsSkipped = 0;
  try {
    const read = await listComms(commsDir);
    commsDrafts = read.drafts;
    commsSkipped = read.skipped;
  } catch { commsFailed = true; }
  const items = [
    ...pendingCos.map((draft): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `drafts:${draft.id}`,
      source: 'drafts',
      kind: 'draft-approval',
      severity: 'info',
      // The outbound send is held until the owner decides.
      blocking: true,
      title: oneLine(`Approve outbound email to ${draft.to}`, TITLE_MAX),
      detail: cap(`${draft.subject || '(no subject)'} · digest ${draft.digest.slice(0, 12)}`, DETAIL_MAX),
      since: draft.createdAt,
      expiresAt: null,
      act: [`phm drafts show ${draft.id}`, `phm drafts approve ${draft.id}`, `phm drafts reject ${draft.id}`],
    })),
    // Comms-agent reply drafts that never reached the cos store (every
    // non-email transport, or an email mirror that failed to write) still
    // wait on the owner, so they list here too — one pending reply, one item.
    // The recipient stays out of the item: it can be a handle.
    ...commsDrafts
      .filter(draft => draft.status === 'pending' && !mirrored.has(draft.id))
      .map((draft): Omit<UnifiedInboxItem, 'priority'> => ({
        id: `drafts:${draft.id}`,
        source: 'drafts',
        kind: 'draft-approval',
        severity: 'info',
        blocking: true,
        title: oneLine(`Comms reply draft via ${draft.transport}`, TITLE_MAX),
        detail: oneLine(draft.subject || '(no subject)', DETAIL_MAX),
        since: Number.isNaN(Date.parse(draft.createdAt)) ? null : draft.createdAt,
        expiresAt: null,
        act: ['phm comms-agent drafts'],
      })),
  ];
  // A skipped damaged row degrades the read the same way a thrown one does:
  // the pending set and the cos-mirror suppression both cover verified
  // records only, so partial coverage never passes as complete.
  const merged: UnifiedInboxSourceState = state === 'unavailable' ? 'unavailable' : (commsFailed || commsSkipped > 0) ? 'degraded' : 'healthy';
  return { report: { state: merged, pending: pendingCount(merged, items.length) }, items };
}

/**
 * Comms-agent inbound mail no reply-draft record covers — the kept half of
 * `<runsDir>/comms-agent/inbox.json` (`phm comms-agent run`'s triage input)
 * still awaiting a pass. Mail whose Comms draft exists — pending, already
 * listed under `drafts`, or sent, already answered — suppresses its row so
 * one pending reply stays one item; a refused send leaves no draft, so that
 * mail lists here — the pending work `phm comms-agent status` counts as
 * `inbox` depth but no item-level surface ever showed. `from` is a handle,
 * so items carry the transport plus the scrubbed subject only; `since` is
 * the feeder's optional `receivedAt` stamp when it parses as a date — the
 * same value `phm comms-agent inbox --since`/`--before` and this read's own
 * time filters window on — and stays null when the message carries no
 * stamp or one that cannot be read as a time: unknown, never invented, so
 * an unstamped store still lists but proves no window membership. An
 * unreadable
 * or malformed inbox is 'unavailable' — the pending set is unknown, never
 * an empty inbox; an unreadable or partially readable drafts store
 * (damaged rows skipped) degrades the read, coverage then unproven so
 * every message lists rather than suppressing on a guess.
 */
async function commsMailItems(
  readInboxFn: (runsDir: string) => Promise<InboxRead>,
  listComms: (runsDir: string) => Promise<CommsDraftsRead>,
  runsDir: string | undefined,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const runs = commsRunsRoot(runsDir);
  let inbox: InboxRead;
  try { inbox = await readInboxFn(runs); } catch {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  let drafts: CommsDraft[] = [];
  let draftsFailed = false;
  let draftsSkipped = 0;
  try {
    const read = await listComms(runs);
    drafts = read.drafts;
    draftsSkipped = read.skipped;
  } catch { draftsFailed = true; }
  const covered = new Set(drafts.map(draft => draft.messageId));
  const items = inbox.messages
    .filter(message => !covered.has(message.id))
    .map((message): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `comms-mail:${message.id}`,
      source: 'comms-mail',
      kind: 'comms-mail',
      severity: 'info',
      blocking: false,
      title: oneLine(`Comms mail via ${message.transport}`, TITLE_MAX),
      detail: oneLine(message.subject || '(no subject)', DETAIL_MAX) || null,
      since: message.receivedAt !== undefined && !Number.isNaN(Date.parse(message.receivedAt))
        ? message.receivedAt : null,
      expiresAt: null,
      act: ['phm comms-agent run', 'phm comms-agent drafts'],
    }));
  // A skipped damaged draft row degrades the read like a thrown one: the
  // message-to-draft coverage map is built from verified records only, so
  // partial coverage never suppresses or lists on a guess.
  const state: UnifiedInboxSourceState = draftsFailed || draftsSkipped > 0 ? 'degraded' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The Comms role's standing-approvals send gate — the fixed owner file
 * `phm comms-agent run`'s `executeSend` consults before every reply
 * (`readOwnerApprovals`, the same read `commsStatus`'s `standingApprovals`
 * verdict and `fleet_comms_agent_status` serve). A file present but not a
 * trusted private owner file — malformed, a symlink, wrong mode, owner or
 * file kind — makes `accepted` false and every send refuse, so pending
 * replies pile up drafted while passes still complete; until now the only
 * surface naming the cause was `phm comms-agent status`, a place an inbox
 * reader had no reason to look. The verdict lists as one warn
 * `comms-approvals` item naming the fixed reason code — never file
 * contents, approval or owner handles — with `since`/`expiresAt` null: the
 * file keeps no provable time and the gate waits for its repair, never a
 * guessed deadline. A missing or ok file is the verified-open source with
 * a real zero — 'missing' grants nothing by design, so every reply drafts
 * for the owner rather than sending, the configured default, not a fault.
 * A throwing read cannot prove the gate either way: it degrades the
 * source and lists the same kind one band down, because the send path
 * fails closed on an unreadable file exactly as it does on a refused one.
 */
async function commsApprovalsItems(
  read: () => Promise<OwnerApprovals>,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let approvals: OwnerApprovals;
  try { approvals = await read(); }
  catch {
    return {
      report: { state: 'degraded', pending: 1 },
      items: [{
        id: 'comms-agent:standing-approvals',
        source: 'comms-agent',
        kind: 'comms-approvals',
        severity: 'warn',
        blocking: false,
        title: 'Comms standing-approvals file unreadable — sends may be refused',
        detail: oneLine('the owner standing-approvals file could not be inspected — comms-agent sends fail closed on an unreadable file exactly as on a refused one', DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm comms-agent status', 'phm comms-agent drafts'],
      }],
    };
  }
  if (approvals.accepted) return { report: { state: 'healthy', pending: 0 }, items: [] };
  return {
    report: { state: 'healthy', pending: 1 },
    items: [{
      id: 'comms-agent:standing-approvals',
      source: 'comms-agent',
      kind: 'comms-approvals',
      severity: 'warn',
      blocking: false,
      title: `Comms sends refused — standing-approvals file ${approvals.reason}`,
      detail: oneLine(`the owner standing-approvals file (~/.ashlr/comms-agent/standing-approvals.json) is present but not a trusted private owner file (${approvals.reason}) — every comms-agent send refuses until it is repaired; pending replies stay drafted`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: ['phm comms-agent status', 'phm comms-agent drafts'],
    }],
  };
}


/**
 * Live envelopes whose body the bus-next claim contract accepts — the work
 * loop's contract (`isClaimableWork`): a `kind:'work'` body, or a protocol-v1
 * transport `task` body. A `kind:'work'` body carrying a non-task `protocol`
 * is not claimable (the protocol branch decides), so it stays off the list.
 */
function isWorkReceipt(receipt: BusInboxReceipt): boolean {
  return isClaimableWork(receipt.envelope.body);
}

/**
 * One-line title for a bare protocol-v1 transport body — the claimable shape
 * that carries no `kind:'work'` and no `text`: `protocol <kind> <topic>:
 * <payload_ref>`, the same read the bus inbox frames compose. Typed bodies
 * (a `kind` string is present) return null so the caller keeps its
 * `work <from> → <to>` fallback; fields are read defensively because stored
 * envelopes are untrusted data.
 */
function protocolBodyTitle(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const kind = record['kind'];
  if (typeof kind === 'string' && kind.trim() !== '') return null;
  const proto = record[BUS_PROTOCOL_KEY];
  if (proto === null || typeof proto !== 'object' || Array.isArray(proto)) return null;
  const p = proto as Record<string, unknown>;
  const pk = p['kind'];
  if (typeof pk !== 'string' || pk.trim() === '') return null;
  const field = (key: string): string | null => {
    const value = p[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const head = ['protocol', pk.trim(), field('topic')].filter((part): part is string => part !== null).join(' ');
  const ref = field('payload_ref');
  return ref === null ? head : `${head}: ${ref}`;
}

/** Announcement metadata for a v2 work job, read off its live `work.post` receipt. */
interface BusFeedPost {
  priority: BusPriority;
  receivedAt: number;
  expiresAt: number;
}

/** The newest `work.status` envelope the scan saw for a job: its wire id (the `agents bus show` handle) and its scrubbed reason. */
interface BusFeedStatus {
  id: string;
  detail: string | null;
}

/** Feed statuses that need a decision rather than a worker: blocked waits on something, failed broke. */
const BUS_FEED_STUCK_STATUSES: ReadonlySet<string> = new Set(['blocked', 'failed']);
/** Display clip for a status report's own detail inside an item detail line. */
const STATUS_DETAIL_MAX = 160;

/**
 * Open and stuck v2 work-feed jobs, from the same read-only projection
 * `phm agents bus work feed` serves. A job counts as pending while it is
 * queued or rescheduled, declares at least one claim key, and — when the
 * coordination table is readable — at least one of those keys has no live hold.
 * A job the feed shows `blocked` or `failed` counts as pending too: it cannot
 * be claimed, it needs a decision, so it lists with the newest status report's
 * own detail and a `bus show` deep link instead of a claim act. An open job
 * that declares no claim keys at all counts the same way — `work claim`
 * refuses it `no-claim-keys`, so it is unclaimable work needing a re-announce
 * or a terminal status, not a worker; it lists with the announcement's own
 * `bus show` handle and no claim act. A `running`/`idle` job that declares
 * claim keys counts as pending only under complete hold coverage with no
 * shown live hold on any of them — the status says progress while
 * coordination proves nobody holds the scope, so the announcement is stalled
 * and only its announcer can move it; truncated, unavailable or absent hold
 * coverage can never prove that, so unproven stalls stay hidden. An open job
 * whose newest `work.result` reports a terminal outcome (`complete`/`failed`)
 * newer than the last status move is the same kind of pending reconciliation:
 * the reported dispatch already answered but the announcer never posted the
 * status, so it lists as a warn item citing the result receipt — no claim
 * act, since a claimant would redo reported-done work — while `reserved`/
 * `admitted` reports and results the last status already reflects stay
 * claimable exactly as before. Unknown
 * holds list open candidates under 'degraded' rather than hiding them. A refused feed
 * lists one high item naming the retained receipt the projection blamed —
 * every announced job is hidden and every work verb refuses until that
 * receipt's TTL ends, so the refusal itself is pending work; `expiresAt` is
 * the blamed receipt's own deadline. A retryable or unreadable feed degrades
 * the section; it never invents jobs.
 */
function busFeedJobItems(options: UnifiedInboxOptions, now: number,
  posts: ReadonlyMap<string, BusFeedPost>,
  statuses: ReadonlyMap<string, BusFeedStatus>): { state: 'ok' | 'degraded' | 'unavailable'; items: Omit<UnifiedInboxItem, 'priority'>[]; jobIds: ReadonlySet<string>; keyJobs?: ReadonlySet<string>; repoJobs?: ReadonlySet<string> } {
  const jobIds = new Set<string>();
  let feed: BusWorkFeedReadResult;
  try { feed = (options.readFeed ?? readBusWorkFeed)({ root: options.busRoot, claims: true, now: () => now }); }
  catch { return { state: 'unavailable', items: [], jobIds }; }
  if (feed.status === 'unavailable') return { state: 'unavailable', items: [], jobIds };
  if (feed.status === 'refused') {
    const receipt = feed.receipt;
    const expiry = receipt === undefined ? NaN : receipt.receivedAt + receipt.ttl;
    // ECMAScript's Date range ends at ±8.64e15 ms; an out-of-range expiry
    // stays null — unknown, never an invalid timestamp.
    const expiresAt = Number.isSafeInteger(expiry) && expiry <= 8_640_000_000_000_000 ? iso(expiry) : null;
    return { state: 'degraded', items: [{
      id: 'bus-feed-refused',
      source: 'bus',
      kind: 'bus-work',
      severity: 'high',
      blocking: false,
      title: `work feed refused: ${feed.reason}`,
      detail: cap('every announced job is hidden and work verbs refuse until the receipt expires' +
        (receipt === undefined ? '' : ` · receipt ${receipt.id}`), DETAIL_MAX),
      since: receipt === undefined ? null : iso(receipt.receivedAt),
      expiresAt,
      act: [
        ...(receipt === undefined ? [] : [`phm agents bus show ${receipt.id}`]),
        'phm agents bus work feed',
      ],
    }], jobIds };
  }
  if (feed.status !== 'ok') return { state: 'degraded', items: [], jobIds };
  for (const job of feed.jobs) jobIds.add(job.id);
  // A --key read needs the feed's declared claim scope once: the job ids
  // whose claimKeys overlap the query, so every source's jobIds citation
  // resolves to the same verdict `claim list --key` joins on. Absent on an
  // unfiltered read — no key was asked, so no overlap set is computed.
  const key = options.filter?.key;
  const keyJobs = key === undefined ? undefined : new Set(busWorkFeedJobIdsBlockedByKey(feed.jobs, key));
  // A --repo read needs the feed's announced repo scope once: the job ids
  // the repo filter provably scopes to under the shared busWorkFeedRepoKey
  // normalization, so every source's jobIds citation resolves to the same
  // verdict `work feed --repo` joins on. A value outside the slug grammar
  // (reachable only by bypassing the CLI/MCP/query validation) scopes to
  // nothing — an honest empty match, never a widened view.
  const repo = options.filter?.repo;
  const repoKey = repo === undefined ? undefined : busWorkFeedRepoKey(repo);
  const repoJobs = repo === undefined ? undefined
    : repoKey === undefined ? new Set<string>() : busWorkFeedJobIdsInRepo(feed.jobs, repoKey);

  const { coverage, heldByJob: heldKeys } = busWorkFeedHoldIndex(feed.claims);
  const holdsKnown = coverage === 'complete';

  // ` · result <outcome>[ (reason)] reported by <from>` — the newest
  // work.result evidence a feed job carries in inbox detail; '' when none
  // is retained. Evidence only: it never moved the job's status.
  const resultNote = (job: BusWorkFeedJob): string => {
    const result = job.result;
    if (result === undefined) return '';
    return ` · result ${result.outcome}` +
      (result.reason === undefined ? '' : ` (${oneLine(result.reason, 64)})`) +
      ` reported by ${oneLine(result.from, 96)}`;
  };

  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const job of feed.jobs) {
    const post = posts.get(job.id);
    // A stuck job cannot be claimed — it needs a decision — so it lists with
    // the status report that moved it here instead of a claim act. Claim keys
    // are irrelevant to that read, so empty ones still surface.
    if (BUS_FEED_STUCK_STATUSES.has(job.status)) {
      const report = statuses.get(job.id);
      items.push({
        id: `bus-feed:${job.id}`,
        source: 'bus',
        kind: 'bus-work',
        severity: job.status === 'failed' || post?.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(job.title, TITLE_MAX) || `bus work ${job.id}`,
        detail: cap(`owner ${job.owner} · ${job.provider} · ${job.repo} · ${job.status}` +
          (report?.detail ? ` — ${report.detail}` : '') + resultNote(job), DETAIL_MAX),
        since: iso(job.updatedAt),
        expiresAt: post ? iso(post.expiresAt) : null,
        jobIds: [job.id],
        ...channelsField(busAddressChannels(job.to)),
        ...topicsField(busAddressTopics(job.to)),
        act: [
          ...(report === undefined ? [] : [`phm agents bus show ${report.id}`]),
          `phm agents bus work feed --job ${job.id} --claims`,
        ],
      });
      continue;
    }
    // A running/idle announcement whose declared keys all lost their live
    // holds is stalled work: the status reports progress but complete hold
    // coverage proves nobody holds the job's scope, and only the announcer
    // can move it — a worker cannot claim a non-open status. A live dispatch
    // report is work coverage too: 'reserved'/'admitted' mean the peer
    // pipeline still owns the job's outcome, so the job hides like a held
    // one would. A terminal report ('complete'/'failed') is different — the
    // worker answered and only the announcer can move the status, so the
    // item cites the result receipt instead of reading as abandoned. Jobs
    // with no declared keys have no claim scope to prove unheld, and
    // incomplete coverage can never prove "no hold", so both stay hidden
    // rather than listed as fact.
    if ((job.status === 'running' || job.status === 'idle') && job.claimKeys.length > 0 && holdsKnown) {
      const held = heldKeys.get(job.id);
      if (held === undefined || held.size === 0) {
        const jobResult = job.result;
        if (jobResult !== undefined && (jobResult.outcome === 'reserved' || jobResult.outcome === 'admitted')) continue;
        const report = statuses.get(job.id);
        const terminalResult = jobResult !== undefined && (jobResult.outcome === 'complete' || jobResult.outcome === 'failed')
          ? jobResult : undefined;
        items.push({
          id: `bus-feed:${job.id}`,
          source: 'bus',
          kind: 'bus-work',
          severity: post?.priority === 'P0' ? 'high' : 'warn',
          blocking: false,
          title: oneLine(job.title, TITLE_MAX) || `bus work ${job.id}`,
          detail: cap(`owner ${job.owner} · ${job.provider} · ${job.repo} · ${job.status}` +
            (report?.detail ? ` — ${report.detail}` : (job.detail === undefined ? '' : ` — ${oneLine(job.detail, 140)}`)) +
            ' · no live claim on its declared keys; ' +
            (terminalResult === undefined
              ? 'only the announcer can move it'
              : `work.result ${terminalResult.outcome} reported by ${oneLine(terminalResult.from, 96)}` +
                (terminalResult.reason === undefined ? '' : ` (${oneLine(terminalResult.reason, 64)})`) +
                ' — only the announcer can move it'), DETAIL_MAX),
          since: iso(job.updatedAt),
          expiresAt: post ? iso(post.expiresAt) : null,
          jobIds: [job.id],
          ...channelsField(busAddressChannels(job.to)),
          ...topicsField(busAddressTopics(job.to)),
          act: [
            ...(jobResult === undefined ? [] : [`phm agents bus show ${jobResult.id}`]),
            ...(report === undefined ? [] : [`phm agents bus show ${report.id}`]),
            `phm agents bus work feed --job ${job.id} --claims`,
          ],
        });
      }
      continue;
    }
    // An open job that declares no claim keys can never be claimed —
    // `work claim` refuses it `no-claim-keys` — so like a stuck job it needs
    // a decision (re-announce with keys or move it terminal), not a worker.
    // It lists with the announcement's own post handle and no claim act.
    if (BUS_FEED_OPEN_STATUSES.has(job.status) && job.claimKeys.length === 0) {
      items.push({
        id: `bus-feed:${job.id}`,
        source: 'bus',
        kind: 'bus-work',
        severity: post?.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(job.title, TITLE_MAX) || `bus work ${job.id}`,
        detail: cap(`owner ${job.owner} · ${job.provider} · ${job.repo} · ${job.status}` +
          (job.detail === undefined ? '' : ` — ${oneLine(job.detail, 140)}`) +
          resultNote(job) +
          ' · declares no claim keys; nothing can claim it', DETAIL_MAX),
        since: iso(post?.receivedAt ?? job.updatedAt),
        expiresAt: post ? iso(post.expiresAt) : null,
        jobIds: [job.id],
        ...channelsField(busAddressChannels(job.to)),
        ...topicsField(busAddressTopics(job.to)),
        act: [`phm agents bus show ${job.postId}`, `phm agents bus work feed --job ${job.id} --claims`],
      });
      continue;
    }
    if (!BUS_FEED_OPEN_STATUSES.has(job.status) || job.claimKeys.length === 0) continue;
    const held = heldKeys.get(job.id);
    const freeKeys = holdsKnown ? job.claimKeys.filter(key => !held?.has(key)) : job.claimKeys;
    if (freeKeys.length === 0) continue;
    // An open job whose newest work.result reports a terminal outcome newer
    // than the last status move is reported-done work still reading open:
    // the dispatch already answered and only the announcer can post the
    // work.status that reconciles it, so it lists as reconciliation — citing
    // the result receipt — instead of as fresh claimable work a claimant
    // would redo. `reserved`/`admitted` reports and results the last status
    // already reflects stay claimable exactly as before.
    const diverged = busWorkJobDivergedResult(job);
    if (diverged !== undefined) {
      items.push({
        id: `bus-feed:${job.id}`,
        source: 'bus',
        kind: 'bus-work',
        severity: post?.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(job.title, TITLE_MAX) || `bus work ${job.id}`,
        detail: cap(`owner ${job.owner} · ${job.provider} · ${job.repo} · ${job.status}` +
          (job.detail === undefined ? '' : ` — ${oneLine(job.detail, 140)}`) +
          ` · work.result ${diverged.outcome}` +
          (diverged.reason === undefined ? '' : ` (${oneLine(diverged.reason, 64)})`) +
          ` reported by ${oneLine(diverged.from, 96)} — newer than the last status; ` +
          'only the announcer can reconcile it', DETAIL_MAX),
        since: iso(diverged.receivedAt),
        expiresAt: post ? iso(post.expiresAt) : null,
        jobIds: [job.id],
        ...channelsField(busAddressChannels(job.to)),
        ...topicsField(busAddressTopics(job.to)),
        act: [
          `phm agents bus show ${diverged.id}`,
          `phm agents bus work feed --job ${job.id} --claims`,
        ],
      });
      continue;
    }
    const claimKey = freeKeys.find(key => key.startsWith('queue:')) ?? freeKeys[0]!;
    // The feed job carries the announcement's own title; the receipt scan only
    // adds priority and expiry the projection does not keep.
    const title = oneLine(job.title, TITLE_MAX);
    const heldCount = held?.size ?? 0;
    items.push({
      id: `bus-feed:${job.id}`,
      source: 'bus',
      kind: 'bus-work',
      severity: post?.priority === 'P0' ? 'high' : post?.priority === 'P1' ? 'warn' : 'info',
      blocking: false,
      title: title || `bus work ${job.id}`,
      detail: cap(`owner ${job.owner} · ${job.provider} · ${job.repo} · ${job.status}` +
        (job.detail === undefined ? '' : ` — ${oneLine(job.detail, 140)}`) +
        (holdsKnown ? ` · ${heldCount}/${job.claimKeys.length} claim keys held` : ' · claim holds unknown') +
        resultNote(job), DETAIL_MAX),
      since: iso(post?.receivedAt ?? job.updatedAt),
      expiresAt: post ? iso(post.expiresAt) : null,
      jobIds: [job.id],
      ...channelsField(busAddressChannels(job.to)),
      ...topicsField(busAddressTopics(job.to)),
      act: [
        `phm agents bus claim acquire --key ${claimKey} --owner <label> --lease-ms ${SUGGESTED_LEASE_MS}`,
        'phm agents bus work feed --claims',
      ],
    });
  }
  return { state: holdsKnown ? 'ok' : 'degraded', items, jobIds,
    ...(keyJobs === undefined ? {} : { keyJobs }),
    ...(repoJobs === undefined ? {} : { repoJobs }) };
}

/** Pending bus items a waiting conversation thread must not repeat: the envelope ids behind `bus:`/`bus-handoff:` items and the job ids behind `bus-feed:`/`bus-status:` items. */
interface BusItemCoverage {
  readonly envelopes: ReadonlySet<string>;
  readonly feedJobs: ReadonlySet<string>;
  /** Envelope ids of live `work.post` announcements — feed traffic the bus
   * source represents as jobs, so a coordination board reading the same
   * envelope does not list it a second time. */
  readonly posts: ReadonlySet<string>;
  /** Live `forum.mention` wakes by forum post id → the addressee each wake
   * names. The forum source's mention items suppress an awaited agent
   * while their wake is still live: the bus source already lists that
   * ask as `bus-mention:<envelope>` until the wake TTL lapses, and only
   * then does the durable post's own item take over — one pending view,
   * never the same ask listed twice. */
  readonly mentionWakes: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The transport dead-letter sink (docs/AGENT-BUS.md "Dead letters"): the
 * router files delivery-failure reports under this address. Kept a literal —
 * the shared constant lives in bus-transport-file, whose import would pull
 * the transport router into this read projection's closure (the same call
 * fleet-edges makes). */
const BUS_DEAD_LETTER_ADDRESS = 'bus.dead-letter';

/** Body kinds the work-feed projection already owns — the same set
 * `PEER_INBOX_FEED_KINDS` names plus `work.result`, which the feed reads
 * as job evidence even though it never lists the reply itself. A broadcast
 * envelope carrying one is job traffic (a `work.post` is already the feed's
 * own job item), never a fleet notice, so it stays under that projection. */
const BUS_NOTICE_FEED_KINDS: ReadonlySet<string> = new Set(
  ['work.post', 'work.status', 'work.result', 'work.claim', 'work.release', 'wake']);

/** A forum thread/post id is `t`/`p` plus hex, but a `forum.mention` body is
 * untrusted bus data — the act command only ever carries a token-shaped id,
 * never whitespace or shell metacharacters a stored body could smuggle. */
const FORUM_ACT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The delivery-failure summary a dead-letter letter carries under
 * `body.payload.deadLetter` (the sink's wire shape in bus-transport-file),
 * read defensively: stored envelopes are untrusted data, so every field is
 * optional and a missing one stays absent rather than guessed. */
interface DeadLetterFacts {
  readonly id: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly kind: string | null;
  readonly reason: string | null;
  readonly attempts: number | null;
  readonly correlationId: string | null;
  readonly payloadDropped: boolean;
}

function deadLetterFacts(body: unknown): DeadLetterFacts | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const outer = body as Record<string, unknown>;
  const payload = outer.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const letter = (payload as Record<string, unknown>).deadLetter;
  if (letter === null || typeof letter !== 'object' || Array.isArray(letter)) return null;
  const record = letter as Record<string, unknown>;
  const text = (key: string): string | null => {
    const value = record[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const correlation = outer.correlation_id;
  const attempts = record.attempts;
  return {
    id: text('id'), from: text('from'), to: text('to'), kind: text('kind'), reason: text('reason'),
    attempts: Array.isArray(attempts) ? attempts.length : null,
    correlationId: typeof correlation === 'string' && correlation.trim() !== '' ? correlation.trim() : null,
    payloadDropped: (payload as Record<string, unknown>).payloadDropped === true,
  };
}

function busItems(options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[]; covered: BusItemCoverage; keyJobs?: ReadonlySet<string>; repoJobs?: ReadonlySet<string> } {
  const covered: { envelopes: Set<string>; feedJobs: Set<string>; posts: Set<string>; mentionWakes: Map<string, Set<string>> } = { envelopes: new Set(), feedJobs: new Set(), posts: new Set(), mentionWakes: new Map() };
  const now = (options.now ?? Date.now)();
  // One tolerant snapshot scan is the whole retained-store read: every live
  // receipt in cursor order, a damaged row skipped and counted in `skipped`
  // rather than failing the whole bus source the way the strict paged read —
  // gated by `inspectBusInbox`, itself a strict load — did. One bad row must
  // not hide every pending item that provably arrived. `missing` and
  // `unavailable` keep the same verified-empty/unknown reports the inspect
  // gate gave; the frozen instant drives both the scan's TTL liveness and
  // the per-row remaining-ttl rewrite below, so the read describes one
  // snapshot.
  let scan: BusInboxScan;
  try { scan = (options.scanBus ?? scanBusInbox)({ root: options.busRoot, now: () => now }); }
  catch { scan = { source: 'unavailable', rows: [], skipped: 0, highWater: null }; }
  // A verified-missing envelope store scans to an empty row set, so the
  // section still runs: the durable status registry under the same root can
  // hold pending rows the feed can no longer show, and only a fully empty
  // result reports 'missing' below. An unreadable store keeps the
  // unavailable report — no item is proven while the primary store cannot
  // be read.
  if (scan.source === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [], covered };

  const claims = (options.readClaims ?? inspectBusWorkClaims)(options.busRoot);
  const coordination = (options.readCoordination ?? listCoordination)(options.busRoot, now);
  // A message-id claim lands in the same coordination table under
  // `queue:<envelope id>`, so a live row there — resource, lane or board —
  // means the canonical acquire would conflict: the work is held, not free.
  const coordinationHolds = coordination.source === 'available'
    ? coordination.claims.filter(row => row.live) : [];
  const taken = (receipt: BusInboxReceipt): boolean =>
    claims.claims.some(row =>
      row.id === receipt.envelope.id && row.cursor === receipt.cursor && row.receivedAt === receipt.receivedAt &&
      (row.completedAt !== null || row.leaseUntil > now)) ||
    coordinationHolds.some(row => coordinationRowBlocks(row, `queue:${receipt.envelope.id}`));

  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  const feedPosts = new Map<string, BusFeedPost>();
  const feedStatuses = new Map<string, BusFeedStatus>();
  // Live reply citations collected across the same scan, and the handoff items
  // deferred until the walk ends so an answered assignment never lists.
  const replyCites: BusReplyCitation[] = [];
  const pendingHandoffs: { id: string; from: string; to: string; item: Omit<UnifiedInboxItem, 'priority'> }[] = [];
  let state: UnifiedInboxSourceState = claims.source === 'unavailable' || coordination.source === 'unavailable' ? 'degraded' : 'healthy';
  for (const row of scan.rows) {
    // The paged read rewrote ttl to what remains; the tolerant scan keeps the
    // stored value, so the same remaining-ttl rule is applied per row.
    const elapsed = Math.max(0, now - row.receivedAt);
    const receipt: BusInboxReceipt = { cursor: row.cursor, receivedAt: row.receivedAt,
      envelope: { ...row.envelope, ttl: row.envelope.ttl - elapsed } };
    const { envelope } = receipt;
    const body = envelope.body;
    // Every live envelope's reply citations feed the answered-handoff check
    // below — a handoff's answer is routed back to its assigner, so it is
    // collected here regardless of the item's own kind.
    replyCites.push(...busReplyCitations(envelope));
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      if (record.kind === 'work.post' && typeof record.jobId === 'string' && !feedPosts.has(record.jobId)) {
        feedPosts.set(record.jobId, {
          priority: envelope.priority,
          receivedAt: receipt.receivedAt,
          // The reader decrements ttl to what remains; expiry is a real deadline.
          expiresAt: now + envelope.ttl,
        });
        // The feed represents this announcement as a job item, so the
        // coordination board must not list the same envelope again.
        covered.posts.add(envelope.id);
      }
      // Cursor order is append order, so the last status seen per job is the
      // one the feed projection credits — the same rule it applies. The
      // detail is untrusted body text: scrubbed and clipped here, never raw.
      if (record.kind === 'work.status' && typeof record.jobId === 'string') {
        const detail = record.detail;
        feedStatuses.set(record.jobId, {
          id: envelope.id,
          detail: typeof detail === 'string' && detail.trim() !== '' ? oneLine(detail, STATUS_DETAIL_MAX) : null,
        });
      }
    }
    // A dead letter is the router's delivery-failure report, not claimable
    // work, a handoff or feed traffic: the original envelope exhausted every
    // live transport (or had no route, or its TTL lapsed) and the sink
    // recorded it under the reserved address. The mail provably never
    // arrived, so it is pending attention here even though the
    // conversations/messages/edges projections exclude it as "not agent
    // mail". A failed delivery always wants a look, so the severity floor
    // is warn; an original P0 stays high like every other bus item.
    if (envelope.to === BUS_DEAD_LETTER_ADDRESS) {
      const facts = deadLetterFacts(body);
      const parties = facts !== null && (facts.from !== null || facts.to !== null)
        ? `${facts.from ?? 'unknown'} → ${facts.to ?? 'unknown'}` : 'delivery failure';
      const detailParts = [
        facts?.reason != null ? `reason ${facts.reason}` : null,
        facts?.attempts != null ? `${facts.attempts} attempt${facts.attempts === 1 ? '' : 's'}` : null,
        facts?.kind != null ? `kind ${facts.kind}` : null,
        facts?.id != null ? `original ${facts.id}` : null,
        facts?.correlationId != null ? `correlation ${facts.correlationId}` : null,
        facts?.payloadDropped ? 'original payload dropped' : null,
        `cursor ${receipt.cursor}`,
      ].filter((part): part is string => part !== null);
      items.push({
        id: `bus-dead-letter:${envelope.id}`,
        source: 'bus',
        kind: 'bus-dead-letter',
        severity: envelope.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(`dead letter${facts?.reason != null ? ` ${facts.reason}` : ''}: ${parties}`, TITLE_MAX),
        // oneLine, not cap: the facts are untrusted body text — scrubbed
        // like every other stored-body string this view shows.
        detail: oneLine(detailParts.join(' · '), DETAIL_MAX) || null,
        since: iso(receipt.receivedAt),
        expiresAt: iso(now + envelope.ttl),
        // Match the recorded original recipient, not the dead-letter sink.
        ...channelsField(busAddressChannels(facts?.to ?? undefined)),
        ...topicsField(busAddressTopics(facts?.to ?? undefined)),
        act: [
          `phm agents bus show ${envelope.id}`,
          'phm agents bus dead-letters',
          `phm comms bus read --to ${BUS_DEAD_LETTER_ADDRESS}`,
        ],
      });
      continue;
    }
    // A forum mention is the fleet forum's wake into the bus: the forum
    // store keeps the post and its thread, this envelope is the only
    // trace the bus carries that someone pulled the `to` addressee into
    // a forum thread. It is neither claimable work nor feed traffic, so
    // without this branch a live mention is visible only inside the
    // addressee's own inbox mail — and only until the wake TTL lapses —
    // while finding it otherwise takes a forum read this view cannot
    // run. Listing it here keeps the one pending view honest about
    // mentions that would otherwise need the forum store to discover.
    // Agent coordination, never Mason-blocking.
    const forumMention = busBodyForumMention(envelope.body);
    if (forumMention !== null) {
      const { postId, threadId, channelId } = forumMention;
      const detail = oneLine([
        threadId === null ? null : `thread ${threadId}`,
        postId === null ? null : `post ${postId}`,
        channelId === null ? null : `channel ${channelId}`,
        `from ${envelope.from}`,
        `cursor ${receipt.cursor}`,
      ].filter((part): part is string => part !== null).join(' · '), DETAIL_MAX);
      covered.envelopes.add(envelope.id);
      // The forum source's durable mention item suppresses this addressee
      // while the wake is live — see BusItemCoverage.mentionWakes.
      if (postId !== null) {
        const wakes = covered.mentionWakes.get(postId) ?? new Set<string>();
        wakes.add(envelope.to);
        covered.mentionWakes.set(postId, wakes);
      }
      items.push({
        id: `bus-mention:${envelope.id}`,
        source: 'bus',
        kind: 'forum-mention',
        severity: envelope.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(`forum mention for ${envelope.to}: ${busBodySummary(envelope.body) ?? 'forum thread'}`, TITLE_MAX),
        detail: detail || null,
        since: iso(receipt.receivedAt),
        expiresAt: iso(now + envelope.ttl),
        ...jobIdsField(busBodyJobIds(envelope.body)),
        ...channelsField(busAddressChannels(envelope.to)),
        ...topicsField(busAddressTopics(envelope.to)),
        act: [
          ...(threadId !== null && FORUM_ACT_ID.test(threadId) ? [`phm forum read --thread ${threadId}`] : []),
          `phm agents bus show ${envelope.id}`,
          `phm comms bus read --to ${envelope.to}`,
        ],
      });
      continue;
    }
    // A live worker-handoff is a pending assignment, not claimable work:
    // receiving it runs `fleet handoff-receive`/`handoff-reply`, which check
    // no claims. It is deferred until the walk ends so an assignment the
    // addressee already answered drops out rather than listing as pending.
    // The title matches the shared bus composer (`handoff task <id>: <prompt>`).
    if (isWorkerHandoffBody(envelope.body)) {
      pendingHandoffs.push({
        id: envelope.id, from: envelope.from, to: envelope.to,
        item: {
          id: `bus-handoff:${envelope.id}`,
          source: 'bus',
          kind: 'bus-handoff',
          severity: envelope.priority === 'P0' ? 'high' : envelope.priority === 'P1' ? 'warn' : 'info',
          blocking: false,
          title: oneLine(`handoff task ${envelope.body.taskId}: ${envelope.body.prompt}`, TITLE_MAX),
          detail: cap(`from ${envelope.from} to ${envelope.to} · ${envelope.priority} · cursor ${receipt.cursor}`, DETAIL_MAX),
          since: iso(receipt.receivedAt),
          expiresAt: iso(now + envelope.ttl),
          ...jobIdsField(busBodyJobIds(envelope.body)),
          ...channelsField(busAddressChannels(envelope.to)),
          ...topicsField(busAddressTopics(envelope.to)),
          act: [
            `phm fleet handoff-receive --id ${envelope.id} --to ${envelope.to} --snapshot <abs-json> -- <program> [args...]`,
            `phm agents bus show ${envelope.id}`,
          ],
        },
      });
      continue;
    }
    if (isWorkReceipt(receipt)) {
      if (!taken(receipt)) {
        const text = body !== null && typeof body === 'object' && !Array.isArray(body) && typeof body.text === 'string'
          ? body.text : '';
        items.push({
          id: `bus:${envelope.id}`,
          source: 'bus',
          kind: 'bus-work',
          severity: envelope.priority === 'P0' ? 'high' : envelope.priority === 'P1' ? 'warn' : 'info',
          blocking: false,
          // `kind:'work'` bodies title from their text; bare protocol `task`
          // bodies have no text, so their kind/topic/ref names the item.
          title: oneLine(text || protocolBodyTitle(body) || `work ${envelope.from} → ${envelope.to}`, TITLE_MAX),
          detail: cap(`from ${envelope.from} to ${envelope.to} · ${envelope.priority} · cursor ${receipt.cursor}`, DETAIL_MAX),
          since: iso(receipt.receivedAt),
          // The reader decrements ttl to what remains; expiry is a real deadline.
          expiresAt: iso(now + envelope.ttl),
          ...jobIdsField(busBodyJobIds(body)),
          ...channelsField(busAddressChannels(envelope.to)),
          ...topicsField(busAddressTopics(envelope.to)),
          act: [`phm fleet bus-claim acquire --id ${envelope.id} --owner <label> --lease-ms ${SUGGESTED_LEASE_MS}`],
        });
      }
      continue;
    }
    // Fleet broadcast notices: a live P0/P1 envelope addressed to `all` is
    // the alert band `node-bus-notices` already defines for every node —
    // the fleet-ops notices (`meter-flat`, `waste-high`, and any future
    // broadcast) `from:'fleet'` posts fleet-wide. No agent-addressed read
    // can match it (`all` is no agent's label or channel, and `agentToAgent`
    // excludes the fleet actor from mail projections), so without this
    // branch a P1 incident like a flat provider meter is invisible to the
    // one pending view. P2 broadcast traffic — the `fleet-event` dispatch
    // echo, `lane-released` — stays out: routine log volume under a
    // week-long TTL, not pending attention. Feed-citing body kinds stay
    // under the work-feed projection too: a broadcast `work.post` is
    // already the feed's own job item.
    if (envelope.to === 'all' && (envelope.priority === 'P0' || envelope.priority === 'P1') &&
        !BUS_NOTICE_FEED_KINDS.has(busBodyKind(body) ?? '')) {
      covered.envelopes.add(envelope.id);
      const kind = busBodyKind(body);
      const summary = oneLine(busBodySummary(body) ?? busBodyFallbackSummary(body), TITLE_MAX);
      items.push({
        id: `bus-notice:${envelope.id}`,
        source: 'bus',
        kind: 'bus-notice',
        // A broadcast P0 is an incident for everyone — high like the
        // dead-letter floor; P1 stays warn.
        severity: envelope.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: summary === '' ? `notice to all from ${envelope.from}` : summary,
        detail: oneLine(`from ${envelope.from} to all · ${envelope.priority}${kind === null ? '' : ` · kind ${kind}`} · cursor ${receipt.cursor}`, DETAIL_MAX) || null,
        since: iso(receipt.receivedAt),
        // The reader decrements ttl to what remains; expiry is a real deadline.
        expiresAt: iso(now + envelope.ttl),
        ...jobIdsField(busBodyJobIds(body)),
        act: [
          `phm agents bus show ${envelope.id}`,
          'phm comms bus read --to all',
        ],
      });
    }
  }
  // Damaged retained rows the tolerant scan skipped degrade the read: the
  // items listed are real but coverage is partial — the same rule the
  // conversations and wakes sources apply.
  if (scan.skipped > 0 && state === 'healthy') state = 'degraded';
  // A handoff the addressee already answered is not pending work: a live reply
  // routed recipient -> sender and citing the handoff id is the same durable
  // evidence the conversation projection credits when it marks the thread
  // answered, so this view and `agents conversations` agree — under any label
  // of either identity, or from a member of the addressed channel. Only live
  // envelopes were scanned, matching that projection's own window. The
  // identity registry binds the label resolution only when a handoff could
  // drop; an unreadable registry keeps literal-label matching.
  let answerScope: HandoffAnswerScope | undefined;
  if (pendingHandoffs.length > 0) {
    const registryRead = readAgentRegistry({ root: options.busRoot });
    answerScope = registryRead.status === 'ok' ? handoffAnswerScope(registryRead.registry) : undefined;
  }
  for (const pending of pendingHandoffs) {
    if (!workerHandoffAnswered(pending, replyCites, answerScope)) items.push(pending.item);
  }
  const feed = busFeedJobItems(options, now, feedPosts, feedStatuses);
  items.push(...feed.items);
  if (feed.state === 'unavailable') state = 'unavailable';
  else if (feed.state === 'degraded' && state === 'healthy') state = 'degraded';
  // The durable status registry covers what the retained feed can no longer
  // show; its listed jobs join feedJobs so a `job:` thread does not repeat
  // the same pending work a second time.
  const registry = busStatusRegistryItems(coordination, feed.jobIds);
  items.push(...registry.items);
  for (const jobId of registry.jobIds) covered.feedJobs.add(jobId);
  for (const item of items) {
    if (item.id.startsWith('bus-feed:')) covered.feedJobs.add(item.id.slice('bus-feed:'.length));
    else if (item.id.startsWith('bus-handoff:')) covered.envelopes.add(item.id.slice('bus-handoff:'.length));
    else if (item.id.startsWith('bus:')) covered.envelopes.add(item.id.slice('bus:'.length));
  }
  // With the envelope store verified absent, 'missing' is still the honest
  // report — but only when nothing at all was found: a degraded or
  // unavailable sibling store keeps its own verdict instead.
  if (scan.source === 'missing' && items.length === 0 && state === 'healthy') state = 'missing';
  return { report: { state, pending: pendingCount(state, items.length) }, items, covered,
    ...(feed.keyJobs === undefined ? {} : { keyJobs: feed.keyJobs }),
    ...(feed.repoJobs === undefined ? {} : { repoJobs: feed.repoJobs }) };
}

/**
 * Non-terminal jobs the durable work-status registry still reports after
 * their `work.post` announcement left the retained feed. The feed projects
 * only live receipts, while `setWorkStatus` keeps one row per job — the last
 * accepted `work.status` — until the coordination table evicts it under
 * store pressure, so a job whose announcement expired or was skipped as
 * damaged while its status stayed open, stalled or broken would otherwise
 * be invisible to the one pending view: `agents bus status` reports only a
 * row count and `agents bus work statuses` is a manual read. A row whose
 * job the feed still shows stays under `bus-feed:` — the live projection is
 * authoritative — and a terminal row needs nothing. What lists applies the
 * feed's own pending rules to the registry's claim keys against the same
 * live coordination holds: an open `queued`/`rescheduled` row with a
 * provably free key is claimable work (`claim acquire --key` needs no feed
 * job), one whose keys are all held is in progress and hidden, and one
 * declaring no keys is unclaimable work needing a decision; a
 * `running`/`idle` row lists only when no declared key keeps a live hold —
 * the same stall the feed reports, which only the announcer can move —
 * while `blocked`/`failed` list as work needing a decision. The registry
 * keeps no title, priority, recipient or deadline, so items title by job
 * id, take severity from the status alone and carry `expiresAt: null` —
 * the row's only bound is store-pressure eviction, never a clock. Hold
 * coverage is always complete here: statuses exist only when the
 * coordination read is 'available', which lists every claim row, and an
 * unreadable or absent table yields no rows at all.
 */
function busStatusRegistryItems(
  coordination: ReturnType<typeof listCoordination>,
  feedJobIds: ReadonlySet<string>,
): { items: Omit<UnifiedInboxItem, 'priority'>[]; jobIds: ReadonlySet<string> } {
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  const jobIds = new Set<string>();
  if (coordination.source !== 'available') return { items, jobIds };
  const liveClaims = coordination.claims.filter(row => row.live);
  // Shared claim keys across jobs resolve once — the overlap verdict cannot
  // differ per job.
  const heldCache = new Map<string, boolean>();
  const held = (key: string): boolean => {
    const cached = heldCache.get(key);
    if (cached !== undefined) return cached;
    const verdict = liveClaims.some(row => coordinationRowBlocks(row, key));
    heldCache.set(key, verdict);
    return verdict;
  };
  // The store upserts one row per job id; a damaged duplicate keeps the
  // newest stamp so the same job can never list twice.
  const latest = new Map<string, WorkStatusView>();
  for (const row of coordination.statuses) {
    const prev = latest.get(row.jobId);
    if (prev === undefined || row.updatedAt >= prev.updatedAt) latest.set(row.jobId, row);
  }
  // The store's status field is a loose string — statusOk already proved it
  // a WORK_STATUSES member — so the feed's union-typed open set reads here
  // through its string view of the same members.
  const openStatuses: ReadonlySet<string> = BUS_FEED_OPEN_STATUSES;
  for (const row of latest.values()) {
    if (feedJobIds.has(row.jobId)) continue;
    const status = row.status;
    if (status === 'done' || status === 'terminated') continue;
    const keys = row.claimKeys;
    const base = `owner ${row.owner} · ${row.provider} · ${row.repo} · ${status}` +
      ' · not in the live work feed';
    const push = (severity: UnifiedInboxSeverity, note: string, act: readonly string[]) => {
      const id = `bus-status:${row.jobId}`;
      items.push({
        // The store's job-id bound (256) can overflow the item-id bound, so
        // an over-long id falls back to the same digest namespacing the
        // outbox and wake items use — the jobIds field still carries the
        // real job id for `--job` matching and thread suppression.
        id: id.length <= UNIFIED_INBOX_ID_MAX ? id
          : `bus-status:${createHash('sha256').update(row.jobId).digest('hex').slice(0, 24)}`,
        source: 'bus',
        kind: 'bus-work',
        severity,
        blocking: false,
        title: oneLine(`bus work ${row.jobId}`, TITLE_MAX),
        detail: cap(`${base}${note}`, DETAIL_MAX),
        since: iso(row.updatedAt),
        expiresAt: null,
        jobIds: [row.jobId],
        act,
      });
      jobIds.add(row.jobId);
    };
    const statusesAct = [`phm agents bus work statuses --job ${row.jobId}`];
    // The feed's stuck rule: blocked waits on something, failed broke —
    // neither can be claimed, both need a decision.
    if (BUS_FEED_STUCK_STATUSES.has(status)) {
      push(status === 'failed' ? 'high' : 'warn', '', statusesAct);
      continue;
    }
    const freeKeys = keys.filter(key => !held(key));
    const heldCount = keys.length - freeKeys.length;
    if (openStatuses.has(status)) {
      // The feed's no-claim-keys rule: `work claim` refuses it, so it is
      // unclaimable work needing a re-announce or a terminal status.
      if (keys.length === 0) {
        push('warn', ' · declares no claim keys; nothing can claim it', statusesAct);
        continue;
      }
      // Every declared key held means the job is in progress — the feed
      // hides the same case rather than listing held work as pending.
      if (freeKeys.length === 0) continue;
      const claimKey = freeKeys.find(key => key.startsWith('queue:')) ?? freeKeys[0]!;
      push('info', ` · ${heldCount}/${keys.length} claim keys held`, [
        `phm agents bus claim acquire --key ${claimKey} --owner <label> --lease-ms ${SUGGESTED_LEASE_MS}`,
        ...statusesAct,
      ]);
      continue;
    }
    // running/idle: the feed's stall rule needs a claim scope to prove
    // unheld — a job declaring no keys has none, so like the feed it stays
    // hidden rather than listed as fact.
    if ((status === 'running' || status === 'idle') && keys.length > 0 && heldCount === 0) {
      push('warn', ' · no live claim on its declared keys; only the announcer can move it', statusesAct);
    }
  }
  return { items, jobIds };
}

/** Pending mail rows one mailbox read returns — the store's own message ceiling, so every pending row lists. */
const MAILBOX_INBOX_MAX = 5000;
/** ECMAScript's Date range ends at ±8.64e15 ms; an out-of-range store timestamp stays null — unknown, never an invalid date. */
const MAX_DATE_MS = 8_640_000_000_000_000;
const isoOrNull = (ms: number): string | null =>
  Number.isSafeInteger(ms) && Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : null;

/**
 * The default mailbox read: `BusMailbox.pendingAll` under the fleet root's
 * parent — the same home derivation `agents bus status` and `work mine`'s
 * mailbox section apply, so a custom `busRoot` probes the matching scratch
 * store and an unset one falls back to `ashlrHome()`.
 */
function readMailboxPending(options: { busRoot?: string; now?: () => number }): MailboxPendingRead {
  const home = options.busRoot === undefined ? undefined : dirname(options.busRoot);
  return createBusMailbox(home, options.now ?? Date.now).pendingAll(MAILBOX_INBOX_MAX);
}

/**
 * The shared context-reply spool under the bus root — `defaultContextReplySpoolDir`
 * is the same derivation `agents bus status`, `context-drain`,
 * `context-deliver` and `context-watch` apply when `--spool-dir` is omitted,
 * so a custom `busRoot` probes the matching scratch spool and an unset one
 * falls back to `$ASHLR_HOME/fleet` exactly like the verbs do.
 */
function readContextRepliesSource(options: { busRoot?: string; now?: () => number }): ContextReplySpoolListing {
  return listContextReplySpool(defaultContextReplySpoolDir(options.busRoot), { now: options.now });
}

/**
 * Pending (unacked, unexpired) mail in the legacy `phm bus` mailbox store
 * across EVERY recipient label — the fleet-wide read `pendingAll` serves,
 * where `work mine`'s mailbox section still needs the agent's labels ahead
 * of time. The unified bus store never carried these records, so without
 * this source leftover mail is invisible to the one pending view. Each item
 * keeps its own `to` label — the `--to` `phm bus inbox`/`ack` take — in the
 * mailbox's own priority/acceptance/id drain order, with `since` the store
 * acceptance time and `expiresAt` acceptance plus TTL, the same stamps
 * `work mine` reports. Titles reuse the shared bus body composer (known
 * kinds summarize, unknown bodies render as clipped scrubbed JSON), so a
 * secret-shaped body never reaches the item raw. An absent store is
 * 'missing' (verified empty); an unreadable one or a throwing read is
 * 'unavailable', never an empty list passed off as fact; `matched` beyond
 * the shown rows degrades the source rather than under-counting `pending`.
 * Mail awaiting an ack is coordination backlog, never Mason-blocking.
 */
function mailboxItems(read: NonNullable<UnifiedInboxOptions['readMailbox']>, options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: MailboxPendingRead;
  try { result = read({ busRoot: options.busRoot, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.source === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.source === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.messages.map((message): Omit<UnifiedInboxItem, 'priority'> => {
    const { envelope } = message;
    const summary = oneLine(busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body), TITLE_MAX);
    return {
      id: `mailbox:${envelope.id}`,
      source: 'mailbox',
      kind: 'mailbox-message',
      severity: envelope.priority === 'P0' ? 'high' : envelope.priority === 'P1' ? 'warn' : 'info',
      blocking: false,
      title: summary === '' ? `mail from ${envelope.from} to ${envelope.to}` : summary,
      detail: oneLine(`from ${envelope.from} to ${envelope.to} · ${envelope.priority}`, DETAIL_MAX) || null,
      since: isoOrNull(message.acceptedAt),
      expiresAt: isoOrNull(message.acceptedAt + envelope.ttl),
      ...jobIdsField(busBodyJobIds(envelope.body)),
      ...channelsField(busAddressChannels(envelope.to)),
      ...topicsField(busAddressTopics(envelope.to)),
      act: [`phm bus inbox --to ${envelope.to}`, `phm bus ack ${envelope.id} --to ${envelope.to}`],
    };
  });
  const truncated = result.matched !== null && result.matched > result.messages.length;
  return { report: { state: truncated ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * Spooled context replies whose bus publication failed — the durable records
 * `fleet context-deliver`, `fleet handoff-reply`, `fleet context-drain` and
 * `fleet context-watch` keep under the shared private `context-replies`
 * directory until a retry republishes them. Until now the only surface was
 * the counts-only `contextReplies` section of `agents bus status`: a worker's
 * exit report — or a handoff reply — that never landed had no item-level
 * view, so an agent scanning this one pending list could not see that a
 * requester still waits on it. Each deliverable record — strictly parsed,
 * name-bound, still inside its reply TTL, the same set the drain would
 * republish — lists one warn item naming the reply's route and a scrubbed
 * body summary, `since` the preparation stamp and `expiresAt` preparation
 * plus the reply's own TTL — the real deadline `deliverSpooledContextReply`
 * refuses 'expired' past. Expired records are residue no retry can deliver
 * and corrupt files cannot be proven replies, so both stay counts, never
 * items; a partial scan or a retention overflow degrades the source with
 * `pending` a stated floor. An absent spool is 'missing' (no reply ever
 * failed to publish); an unsafe or unreadable one 'unavailable', never an
 * empty backlog passed off as fact. A failed delivery always wants a look,
 * so the severity floor is warn; an original P0 stays high like every other
 * bus item. Republished replies are agent coordination, never Mason-blocking.
 */
function contextReplyItems(read: NonNullable<UnifiedInboxOptions['readContextReplies']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let listing: ContextReplySpoolListing;
  try { listing = read({ busRoot: options.busRoot, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (listing.status === 'unsafe' || listing.status === 'unavailable') {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  if (listing.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = listing.entries.map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const { reply, preparedAt } = entry.record;
    const inReplyTo = busBodyInReplyTo(reply.body);
    const summary = busBodySummary(reply.body);
    const expiry = preparedAt + reply.ttl;
    // ECMAScript's Date range ends at ±8.64e15 ms; an out-of-range expiry
    // stays null — unknown, never an invalid timestamp.
    const expiresAt = Number.isSafeInteger(expiry) && expiry <= 8_640_000_000_000_000 ? iso(expiry) : null;
    return {
      id: `context-replies:${reply.id}`,
      source: 'context-replies',
      kind: 'context-reply',
      severity: reply.priority === 'P0' ? 'high' : 'warn',
      blocking: false,
      title: oneLine(summary === null
        ? `context reply ${reply.from} → ${reply.to}`
        : `context reply ${reply.from} → ${reply.to}: ${summary}`, TITLE_MAX),
      detail: oneLine([
        `record ${entry.name}`,
        inReplyTo === undefined ? null : `answers ${inReplyTo}`,
        `prepared ${iso(preparedAt)}`,
      ].filter((part): part is string => part !== null).join(' · '), DETAIL_MAX) || null,
      since: iso(preparedAt),
      expiresAt,
      ...jobIdsField(busBodyJobIds(reply.body)),
      ...channelsField(busAddressChannels(reply.to)),
      ...topicsField(busAddressTopics(reply.to)),
      act: [
        'phm fleet context-drain --json --apply',
        'phm fleet context-drain --json',
        ...(inReplyTo !== undefined && isUnifiedInboxItemId(inReplyTo) ? [`phm agents bus show ${inReplyTo}`] : []),
      ],
    };
  });
  const degraded = listing.truncated === true || (listing.corrupt ?? 0) > 0;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** Same identifier grammar `BusBoard` validates every stored peer, thread, task, delivery and fleet-item id against; re-checked before one reaches a command line. */
const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/**
 * Pending work on the shared task board (`phm bus thread`/`task`/`board`,
 * docs/BUS-THREADS.md) across EVERY peer — the fleet-wide read
 * `BusBoard.pendingAll` serves, where `work mine`'s board section still
 * needs the agent's labels ahead of time and `phm bus board pending` one
 * `--peer` at a time. Two pending classes list: every unacknowledged
 * delivery (board mail awaiting `thread ack` — the wire TTL bounds live
 * observers only, so `expiresAt` stays null and `since` is the delivery's
 * recorded `createdAt`) and every task whose observed hold is not `held` —
 * `open` is claimable work, `ambiguous` an expired claim record the claim
 * path never auto-reclaims, `unknown` a hold the unreadable queue could not
 * prove; `held` is in-flight work, not pending. Tasks carry no timestamp,
 * so `since`/`expiresAt` stay null — unknown, never invented. An absent
 * board is 'missing' (verified empty); an unreadable one 'unavailable'; an
 * unreadable claim index or a truncated item list degrades the source
 * rather than under-counting `pending`. Every item is agent work — claiming
 * coordinates, never grants authority — so none blocks Mason.
 */
function boardItems(read: NonNullable<UnifiedInboxOptions['readBoard']>, options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: BoardPendingRead;
  try { result = read({ busRoot: options.busRoot, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.source === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.source === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const { pending } = result;
  // The board's own `--job` citation: a thread stays in scope when it carries
  // a task whose `itemId` equals the job — the fleet item and bus job share
  // the id namespace — and that thread's deliveries ride along. The map keys
  // on `pending.tasks.items`, the same capped set the task items come from
  // (held tasks included, so thread membership never depends on hold state);
  // a truncated list already degrades the source, and a delivery whose
  // citing task fell beyond the cap keeps no `jobIds` — unproven, never
  // guessed.
  const threadJobs = new Map<string, Set<string>>();
  for (const task of pending.tasks.items) {
    const set = threadJobs.get(task.threadId) ?? new Set<string>();
    set.add(task.itemId);
    threadJobs.set(task.threadId, set);
  }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const delivery of pending.deliveries.items) {
    const text = oneLine(busBoardDeliveryText(delivery), TITLE_MAX);
    const act = BOARD_ID.test(delivery.threadId) && BOARD_ID.test(delivery.id) && BOARD_ID.test(delivery.recipient)
      ? [`phm bus thread pending ${delivery.threadId} --peer ${delivery.recipient}`,
        `phm bus thread ack ${delivery.threadId} ${delivery.id} --peer ${delivery.recipient}`]
      : ['phm bus board pending --peer <label>'];
    const created = Date.parse(delivery.createdAt);
    items.push({
      id: `board:delivery:${delivery.id}`,
      source: 'board',
      kind: 'board-delivery',
      // Board posts are P2 wire mail awaiting receipt — agent work, info like the mailbox's own P2 rows.
      severity: 'info',
      blocking: false,
      title: text === '' ? `board post ${delivery.sender} → ${delivery.recipient}` : text,
      detail: oneLine(`thread ${delivery.threadId} · ${delivery.sender} → ${delivery.recipient} · awaiting receipt`, DETAIL_MAX) || null,
      since: Number.isFinite(created) ? delivery.createdAt : null,
      expiresAt: null,
      ...jobIdsField(threadJobs.get(delivery.threadId) ?? []),
      act,
    });
  }
  for (const task of pending.tasks.items) {
    // A live queue claim means the work is in flight, not pending.
    if (task.hold === 'held') continue;
    const idsOk = BOARD_ID.test(task.id) && BOARD_ID.test(task.threadId);
    const hold = task.hold === 'open' ? 'unclaimed'
      : task.hold === 'ambiguous' ? 'ambiguous hold — expired claim the claim path never reclaims'
      : 'hold unknown — shared queue unreadable';
    const act = !idsOk ? ['phm bus board pending --peer <label>']
      : task.hold === 'ambiguous'
        ? [`phm bus task list ${task.threadId} --peer <label>`, 'phm bus board pending --peer <label>']
        : [`phm bus task claim ${task.id} --peer <label>`, `phm bus task list ${task.threadId} --peer <label>`];
    items.push({
      id: `board:task:${task.id}`,
      source: 'board',
      kind: 'board-task',
      severity: task.hold === 'open' ? 'info' : 'warn',
      blocking: false,
      title: oneLine(task.content.text, TITLE_MAX) || `board task ${task.id}`,
      detail: oneLine(`thread ${task.threadId} · fleet item ${task.itemId} · ${hold}` +
        (task.claimed ? ' · claim record on file' : ''), DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      jobIds: [task.itemId],
      act,
    });
  }
  const degraded = pending.claims === 'unreadable' || pending.deliveries.truncated || pending.tasks.truncated;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** The work-board states that still need a coordination decision: RECEIVED
 * (no named owner or durable claim receipt yet), ASSIGNED (owned but its
 * running evidence is stale or absent) and BLOCKED (a reply named what it
 * waits on). RUNNING carries fresh running evidence and VERIFIED proof of
 * completion — done or provably progressing, never pending. */
const WORK_BOARD_PENDING_STATES: ReadonlySet<WorkItemState> = new Set(['RECEIVED', 'ASSIGNED', 'BLOCKED']);

/**
 * The coordination work board's (`fleet work-board`) requests still needing a
 * decision — the same `listWorkBoard`/`classifyWorkItem` projection `phm fleet
 * work-board`, `fleet_work_board` and the cloud work-board route serve, so the
 * inbox and those surfaces can never disagree on an item's state, owner,
 * claim receipt or missing evidence. The board classifies every durable bus
 * request envelope; only the states above list, so a request that is done
 * (VERIFIED) or provably progressing (RUNNING) never counts as pending here
 * even though the conversations and bus sources may still carry its raw
 * envelope — this source adds the ownership/verification classification those
 * projections do not compute. `since` is the request's recorded `receivedAt`;
 * a retained receipt has no deadline, so `expiresAt` stays null. The board
 * carries no message bodies by design, so items name the envelope id, channel,
 * owner, claim receipt, missing-evidence list and (for BLOCKED) the named
 * dependency — and no provable job citation, so `--job` never matches. An
 * unreadable inbox scan is 'unavailable' with a null pending, never an empty
 * board passed off as fact; an unreadable claims or coordination table leaves
 * owners unknown the same way the board reports it, so the source degrades
 * rather than let partial evidence pass as complete. An envelope the bus
 * source already represents — a claimable work item, a worker handoff or a
 * `work.post` feed announcement — stays under `bus`: one pending thing, one
 * item. What lists here is what only the board computes — a non-work request
 * no owner or claim receipt has picked up, an assignment whose running
 * evidence went stale, or a reply naming what it waits on.
 */
function workBoardItems(read: NonNullable<UnifiedInboxOptions['readWorkBoard']>,
  options: UnifiedInboxOptions, covered: BusItemCoverage): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const root = options.busRoot ?? join(ashlrHome(), 'fleet');
  let result: WorkBoardResult;
  try { result = read({ root, now: (options.now ?? Date.now)(), limit: WORK_BOARD_MAX_LIMIT }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.inbox !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const item of result.items) {
    if (!WORK_BOARD_PENDING_STATES.has(item.state)) continue;
    if (covered.envelopes.has(item.id) || covered.posts.has(item.id)) continue;
    const kind = item.state === 'RECEIVED' ? 'work-board-received'
      : item.state === 'ASSIGNED' ? 'work-board-assigned' : 'work-board-blocked';
    const missing = item.missing.length === 0 ? 'no missing evidence' : `missing ${item.missing.join(', ')}`;
    const owner = item.owner ?? 'unowned';
    const channel = item.channelRef ?? item.channel;
    const detail = item.state === 'BLOCKED'
      ? oneLine(`blocked · waiting on ${item.result?.kind === 'blocked' ? item.result.dependency : 'unknown'} · owner ${owner} · ${channel} · ${missing}`, DETAIL_MAX)
      : item.state === 'ASSIGNED'
        ? oneLine(`assigned · owner ${owner} · claim ${item.claimReceipt ?? 'unknown'} · ${channel} · ${missing}`, DETAIL_MAX)
        : oneLine(`unclaimed request · owner ${owner} · ${channel} · ${missing}`, DETAIL_MAX);
    items.push({
      id: `work-board:${item.id}`,
      source: 'work-board',
      kind,
      severity: item.state === 'ASSIGNED' ? 'info' : 'warn',
      blocking: false,
      title: oneLine(`Work board · ${item.state} · ${item.id}`, TITLE_MAX) || `Work board · ${item.state}`,
      detail: detail || null,
      since: item.receivedAt,
      expiresAt: null,
      ...channelsField(busAddressChannels(item.to)),
      ...topicsField(busAddressTopics(item.to)),
      act: [`phm fleet work-board --state ${item.state}`, `phm fleet work-trace --id ${item.id}`],
    });
  }
  const degraded = result.truncated || result.claims === 'unavailable' || result.coordination === 'unavailable'
    || (result.skipped !== undefined && result.skipped > 0);
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: pendingCount(degraded ? 'degraded' : 'healthy', items.length) }, items };
}

/**
 * Work-board notifier attempt journal: every plan drop and non-delivered
 * send `phm fleet board-notify` appends to
 * `<runsDir>/work-board-notify/attempts.jsonl`, read through
 * `readBoardNotifyAttemptsJournal` (the tail `phm improve`'s board-notify
 * backlog fold also reads). sent.jsonl owns durable receipts, so a
 * refused/unavailable/no-sender send or a dropped ASSIGNED/BLOCKED/VERIFIED
 * notice left no current-state trace on any pending-work surface. Each
 * adverse cell over the trailing day - send outcomes by (channel, outcome,
 * reason), plan drops by their evidence signal - lists as one warn,
 * non-blocking item (agent work, never Mason-blocking). 'already notified'
 * drops are the sent ledger's dedupe working as designed and never list.
 * Items carry no job/channel/topic citations (the journal's channel is a
 * source-channel label, itemId a bus envelope id); `expiresAt` is null - a
 * failed notice stays pending until a pass delivers it or it ages out.
 * Source state is the read's own: a cut tail, omitted projection or
 * damaged rows make coverage a floor ('degraded'); a throwing seam is
 * 'unavailable' with pending null.
 */
const BOARD_NOTIFY_WINDOW_MS = 24 * 3_600_000;
const BOARD_NOTIFY_FUTURE_SKEW_MS = 60_000;
const BOARD_NOTIFY_FIELD_MAX = 80;
/** The planner's fixed drop vocabulary (same mapping improve/board-notify-backlog.ts applies; comms cannot import improve). */
const BOARD_NOTIFY_PLAN_SIGNALS: Readonly<Record<string, { signal: string; title: string }>> = {
  'ASSIGNED dropped: no named owner': { signal: 'assigned-no-owner', title: 'Board ASSIGNED notice missing owner' },
  'ASSIGNED dropped: no durable claim receipt': { signal: 'assigned-no-claim', title: 'Board ASSIGNED notice missing claim receipt' },
  'BLOCKED dropped: no dependency named': { signal: 'blocked-no-dependency', title: 'Board BLOCKED notice missing dependency' },
  'VERIFIED dropped: no PR, head or test artifact': { signal: 'verified-no-artifact', title: 'Board VERIFIED notice missing evidence' },
};
const BOARD_NOTIFY_SEND: Readonly<Record<string, { kind: UnifiedInboxKind; title: string }>> = {
  refused: { kind: 'board-notify-send-refused', title: 'Board notices refused' },
  unavailable: { kind: 'board-notify-send-unavailable', title: 'Board notices unavailable' },
  'no-sender': { kind: 'board-notify-send-no-sender', title: 'No board-notify sender' },
};

const boardNotifyClean = (value: string, max: number): string | null => {
  const cleaned = scrubSecrets(value).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned.slice(0, max);
};

interface BoardNotifyCell {
  kind: UnifiedInboxKind;
  /** Stable identity (never counts or timestamps) - hashed into the item id. */
  key: string;
  title: string;
  /** Detail label: `outcome <o> · channel <c>` for sends, `signal <s>` for plan drops. */
  label: string;
  noun: string;
  reason: string;
  rows: number;
  /** Distinct work-item ids - a retried notice for one item is one event. */
  events: Set<string>;
  firstMs: number;
  lastMs: number;
}

async function boardNotifyItems(read: NonNullable<UnifiedInboxOptions['readBoardNotifyAttempts']>,
  options: UnifiedInboxOptions, now: () => number): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let journal: BoardNotifyAttemptsRead;
  try {
    journal = await read({ ...(options.runsDir !== undefined ? { runsDir: options.runsDir } : {}), limit: 4096 });
  } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = journal.state === 'ok'
    ? (journal.truncated === true || journal.projectionOmitted === true || (journal.skipped ?? 0) > 0 ? 'degraded' : 'healthy')
    : journal.state === 'missing' ? 'missing' : 'degraded';
  const nowMs = now();
  const cells = new Map<string, BoardNotifyCell>();
  for (const entry of journal.entries) {
    const atMs = Date.parse(entry.at);
    if (!Number.isFinite(atMs) || atMs < nowMs - BOARD_NOTIFY_WINDOW_MS || atMs > nowMs + BOARD_NOTIFY_FUTURE_SKEW_MS) continue;
    const reason = boardNotifyClean(entry.reason, BOARD_NOTIFY_FIELD_MAX) ?? 'unrecorded';
    let key: string; let make: () => Omit<BoardNotifyCell, 'rows' | 'events' | 'firstMs' | 'lastMs'>;
    if (entry.stage === 'send') {
      const send = BOARD_NOTIFY_SEND[entry.outcome];
      if (send === undefined) continue;
      const channel = boardNotifyClean(entry.channel, 60) ?? 'unknown';
      key = `send|${channel.toLowerCase()}|${entry.outcome}|${reason.toLowerCase()}`;
      make = () => ({ kind: send.kind, key, title: `${send.title} on ${channel}`, label: `outcome ${entry.outcome} · channel ${channel}`, noun: 'send outcome', reason });
    } else {
      // The sent ledger's dedupe drop is deliberate, never adverse evidence.
      if (entry.reason.endsWith('dropped: already notified')) continue;
      const known = BOARD_NOTIFY_PLAN_SIGNALS[entry.reason];
      const signal = known?.signal ?? 'other';
      key = `plan|${signal}|${known === undefined ? reason.toLowerCase() : signal}`;
      make = () => ({ kind: 'board-notify-plan-dropped', key, title: known?.title ?? `Board notice dropped: ${reason}`, label: `signal ${signal}`, noun: 'plan drop', reason });
    }
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { ...make(), rows: 0, events: new Set(), firstMs: atMs, lastMs: atMs };
      cells.set(key, cell);
    }
    cell.rows += 1;
    cell.events.add(entry.itemId);
    cell.firstMs = Math.min(cell.firstMs, atMs);
    cell.lastMs = Math.max(cell.lastMs, atMs);
  }
  const items = [...cells.values()]
    .sort((a, b) => b.lastMs - a.lastMs || b.rows - a.rows || a.key.localeCompare(b.key))
    .map((cell): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `board-notify:${cell.kind}:${createHash('sha256').update(cell.key).digest('hex').slice(0, 24)}`,
      source: 'board-notify',
      kind: cell.kind,
      severity: 'warn',
      blocking: false,
      title: oneLine(cell.title, TITLE_MAX) || 'Board notice attention',
      detail: oneLine(
        `${cell.rows} ${cell.noun}${cell.rows === 1 ? '' : 's'} across ${cell.events.size} distinct item${cell.events.size === 1 ? '' : 's'}` +
        ` · ${cell.label} · reason ${cell.reason}` +
        ` · last ${plainAge(nowMs - cell.lastMs)} ago · first ${plainAge(nowMs - cell.firstMs)} ago`,
        DETAIL_MAX) || null,
      since: new Date(cell.lastMs).toISOString(),
      expiresAt: null,
      act: ['phm fleet board-notify --dry-run --json', 'phm fleet board-notify --json'],
    }));
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/** The `--thread` label rule `agents bus post` enforces: printable ASCII, 1-128 chars. */
const THREAD_LABEL = /^[\x21-\x7e]{1,128}$/;

/**
 * Agent-to-agent conversation threads still needing a person — the same
 * `state:'waiting'` and `state:'blocked'` threads the one shared
 * conversations projection computes, read unfiltered and narrowed here so
 * thread state, subjects and ages can never disagree with that surface. A
 * waiting thread names who must answer and how long it has waited; a blocked
 * thread names who reported the block, who was told and how long it has
 * stood — a reported block nothing has answered is pending work like an
 * unanswered ask. A thread whose latest message is already a pending bus
 * item — an unclaimed work envelope or a live worker-handoff — or whose
 * `job:` thread the feed already lists stays under the bus source: one
 * pending thing, one item. The source state follows the projection honestly:
 * 'missing' is a verified-empty store, 'unavailable' an unreadable one
 * (never an empty list passed off as fact), and damaged rows the tolerant
 * scan skipped degrade the read rather than let partial coverage pass as
 * complete. `since` is the state change's start; the retained envelope TTL
 * is not part of the projection, so `expiresAt` stays null — unknown, never
 * invented.
 */
function conversationItems(read: NonNullable<UnifiedInboxOptions['readConversations']>,
  options: UnifiedInboxOptions, now: () => number,
  covered: BusItemCoverage): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: AgentConversations;
  try { result = read({}, { root: options.busRoot, now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.source === 'unavailable' || result.conversations === null) {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  if (result.source === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const thread of result.conversations) {
    // Answered and done threads are history, not pending work.
    if (thread.state !== 'waiting' && thread.state !== 'blocked') continue;
    const last = thread.messages[thread.messages.length - 1];
    if (last === undefined) continue;
    // The pending item a waiting thread still waits on is its unanswered
    // ask or handoff — the request member — never the requester's own later
    // posts, which no longer answer it; a blocked thread's pending item is
    // its latest message, the block report itself.
    const request = thread.waiting !== null ? waitingRequest(thread) : undefined;
    const focus = request ?? last;
    if (covered.envelopes.has(focus.id)) continue;
    if (thread.id.startsWith(JOB_THREAD_PREFIX) && covered.feedJobs.has(thread.id.slice(JOB_THREAD_PREFIX.length))) continue;
    const act = ['phm agents conversations', `phm agents bus show ${focus.id}`];
    // The reply template only prints when the conversation key is itself a
    // label `agents bus post --thread` accepts; a key beyond the label bound
    // keeps the inspect acts rather than a command that cannot run.
    if (THREAD_LABEL.test(thread.id)) {
      act.push(`phm agents bus post --to <sender-label> --text "<reply>" --thread ${thread.id}`);
    }
    const title = oneLine(focus.subject, TITLE_MAX) || `agent thread ${thread.id}`;
    const count = `${thread.messageCount} message${thread.messageCount === 1 ? '' : 's'}`;
    const channels = thread.messages.flatMap(message => busAddressChannels(message.to));
    const topics = thread.messages.flatMap(message => busAddressTopics(message.to));
    if (thread.state === 'waiting' && thread.waiting !== null) {
      items.push({
        id: `conversations:${thread.id}`,
        source: 'conversations',
        kind: 'agent-thread',
        // A handoff waiting on a recipient is delegated work nobody picked up;
        // an ask is ordinary coordination. Neither blocks Mason, so never `blocking`.
        severity: request?.kind === 'handoff' ? 'warn' : 'info',
        blocking: false,
        title,
        detail: cap(`from ${focus.from} · waiting on ${thread.waiting.on} · ${count} · waiting ${plainAge(thread.waiting.ms)}`, DETAIL_MAX),
        since: thread.waiting.since,
        expiresAt: null,
        ...jobIdsField(thread.jobs),
        ...channelsField(channels),
        ...topicsField(topics),
        act,
      });
    } else if (thread.state === 'blocked') {
      items.push({
        id: `conversations:${thread.id}`,
        source: 'conversations',
        kind: 'agent-thread',
        // Unblocking a reported block is agent work, never Mason-blocking —
        // warn like a handoff wait, non-blocking like every thread item.
        severity: 'warn',
        blocking: false,
        title,
        detail: cap(`from ${last.from} · to ${last.to} · ${thread.stateText} for ${plainAge(now() - Date.parse(thread.lastAt))} · ${count}`, DETAIL_MAX),
        since: thread.lastAt,
        expiresAt: null,
        ...jobIdsField(thread.jobs),
        ...channelsField(channels),
        ...topicsField(topics),
        act,
      });
    }
  }
  return { report: { state: result.skipped > 0 ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** Referent descriptions named inside one wake item's detail line before the overflow count takes over. */
const WAKE_DETAIL_REFS = 3;

/**
 * Pending wake hints fleet-wide — the same `readAllWakes` projection
 * `phm agents bus wakes --all` and `fleet_agent_wakes` serve, grouped by
 * addressee so the bounded queue tail never floods the view with one item
 * per hint. A wake is the bus's notification layer — "go read your inbox" —
 * never pending work itself and never Mason-blocking, so items are warn and
 * non-blocking; `since` is the newest hint's queue time (last activity, the
 * same rule conversation threads use) and `expiresAt` stays null because a
 * hint carries no deadline — it ages out of the bounded tail, unknown.
 * Each addressee's `jobIds` are the jobs its hints provably cite — a
 * claim-holder hint's `jobId` or a resolved referent's feed citation —
 * absent when none name a job. The addressee groups by resolved identity
 * when the `to` label resolves through the registry (one agent's hints
 * under any spelling merge) and by the literal label otherwise, so unknown
 * identity state never merges distinct addressees. An unreadable queue,
 * registry, bus store or hold table reports 'unavailable', never an empty
 * page passed off as "no wakes". A bounded-tail read that cut older hints,
 * capped matched rows beyond the shown slice or skipped damaged queue rows
 * reports 'degraded' — the same `matched`/`truncated`/`skipped` honesty
 * `agents bus wakes --all` and `fleet_agent_wakes` surface — while still
 * listing the addressee groups it proved, never a healthy under-count
 * passed off as the whole queue.
 */
function wakeItems(read: NonNullable<UnifiedInboxOptions['readWakes']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let page: AllWakesPage;
  try { page = read({ root: options.busRoot, runsRoot: options.runsDir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (page.status !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const registryRead = readAgentRegistry({ root: options.busRoot });
  const registry = registryRead.status === 'ok' ? registryRead.registry : undefined;
  interface WakeGroup { key: string; label: string; rows: AgentWakeRow[] }
  const groups = new Map<string, WakeGroup>();
  for (const wake of page.wakes) {
    const identity = registry === undefined ? undefined : resolveAgent(registry, wake.to);
    const key = identity === undefined ? `label:${wake.to}` : `id:${identity.id}`;
    const group = groups.get(key) ?? { key, label: identity?.handle ?? wake.to, rows: [] };
    group.rows.push(wake);
    groups.set(key, group);
  }
  const items = [...groups.values()].map((group): Omit<UnifiedInboxItem, 'priority'> => {
    const newestFirst = [...group.rows].sort((a, b) => b.at - a.at);
    const newest = newestFirst[0]!;
    const count = group.rows.length;
    const jobIds = new Set<string>();
    const refs: string[] = [];
    for (const wake of newestFirst.slice(0, WAKE_DETAIL_REFS)) {
      const holder = wake.claimHolder;
      const message = wake.message;
      if (holder !== undefined && holder !== 'unresolved' && holder !== 'unknown') {
        jobIds.add(holder.jobId);
        refs.push(`job ${holder.jobId} ${holder.status}`);
      } else if (message?.status === 'resolved') {
        if (message.job !== undefined) jobIds.add(message.job.jobId);
        refs.push(`"${oneLine(message.summary, 80)}"`);
      } else {
        refs.push(`hint ${wake.id}`);
      }
    }
    const overflow = count > WAKE_DETAIL_REFS ? ` +${count - WAKE_DETAIL_REFS} more` : '';
    const detail = refs.length === 0 ? null : oneLine(`${refs.join(' · ')}${overflow}`, DETAIL_MAX);
    return {
      id: `wakes:${createHash('sha256').update(group.key).digest('hex').slice(0, 16)}`,
      source: 'wakes',
      kind: 'wake-hint',
      severity: 'warn',
      blocking: false,
      title: oneLine(`${count} pending wake hint${count === 1 ? '' : 's'} for ${group.label}`, TITLE_MAX),
      detail,
      since: iso(newest.at),
      expiresAt: null,
      ...jobIdsField(jobIds),
      ...channelsField(group.rows.flatMap(wake => busAddressChannels(wake.to))),
      ...topicsField(group.rows.flatMap(wake => busAddressTopics(wake.to))),
      act: [`phm agents bus wakes ${group.label}`, 'phm agents bus wakes --all'],
    };
  });
  items.sort((a, b) => (b.since ?? '').localeCompare(a.since ?? ''));
  const truncated = page.truncated || page.matched > page.wakes.length || (page.skipped ?? 0) > 0;
  return { report: { state: truncated ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** Work refs named inside one seat item's detail line before the overflow count takes over. */
const SEAT_DETAIL_REFS = 4;

/**
 * Bot seats whose projected handoff plan still has work to move — the same
 * `planSeatHandoffs` read `phm bots handoffs` serves, so this source and that
 * surface can never disagree — plus the seat handoff notices that never
 * confirmed delivery, the same `readSeatHandoffNotices` ledger
 * `applySeatHandoff` retries unconfirmed receipts from — on any seat, since
 * notice debt is owed whether or not the seat is a work-handoff candidate.
 * Only eligible seats
 * with pending (not yet journaled) handoff records list under
 * `seat-handoff`: a draining seat with nothing left to release is already on
 * its way to idle, not pending work, and an ineligible seat's held work is
 * not a handoff candidate. A journaled record whose bus or owner notice
 * stayed unconfirmed — `failed`, `halted`, `refused`, `unavailable`,
 * `unknown` or never attempted — lists one warn `seat-notice` item per seat
 * naming the owed channels and their last recorded statuses, because the
 * next apply is what retries them and nothing else surfaces the
 * debt. Seat handoffs are agent work, never Mason-blocking, so items are
 * warn and non-blocking; plan items keep `since` null because the plan
 * stamps records at the read instant, not a real age, while a notice item
 * takes `since` from the newest owed record's journaled `createdAt` —
 * `expiresAt` stays null throughout, unknown never invented. An empty
 * roster with no notice debt is 'missing' (no seats configured); a throwing
 * or refused read on either side degrades the source with the proven
 * side's items as a stated floor, both failing is 'unavailable', and a
 * journal holding skipped rows degrades — never an empty plan or debt
 * passed off as fact.
 */
async function seatItems(read: NonNullable<UnifiedInboxOptions['readSeatHandoffs']>,
  readNotices: NonNullable<UnifiedInboxOptions['readSeatNotices']>,
  now: () => number, options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let plan: SeatHandoffsPlan | null = null;
  try { plan = await read({ now }); } catch { /* the plan side stays unproven */ }
  let notices: SeatHandoffNoticesRead | null = null;
  try { notices = await readNotices({ now }); } catch { /* the notices side stays unproven */ }
  // A `bus-claim` ref is a coordination claim key; it cites the announced
  // feed jobs its key provably blocks — the same overlap verdict
  // `claim list --jobs` applies: claim-key refs decide on key text alone
  // while `team:`/`board:` refs resolve through the live coordination rows
  // sharing the key so team targets count too. The citation
  // is the shared `seatHandoffFeedCitation` lazy join `phm bots handoffs`
  // and `work mine`'s seats section run too — the feed read fires once, on
  // the first bus-claim handoff a listed seat carries, through the same
  // `readFeed` seam the bus source uses under this read's clock, and a feed
  // that cannot complete leaves those citations absent rather than failing
  // the seats source — an item with no provable job relation simply carries
  // no `jobIds`, the same "unproven stays out" rule every source follows.
  const blockedJobIds = seatHandoffFeedCitation({ root: options.busRoot, now, readFeed: options.readFeed });
  const planItems = (plan?.seats ?? [])
    .filter(seat => seat.eligible && seat.handoffs.length > 0)
    .map((seat): Omit<UnifiedInboxItem, 'priority'> => {
      const count = seat.handoffs.length;
      const refs = seat.handoffs.slice(0, SEAT_DETAIL_REFS)
        .map(handoff => `${handoff.work.kind} ${handoff.work.ref}`).join(', ');
      const overflow = count > SEAT_DETAIL_REFS ? ` +${count - SEAT_DETAIL_REFS} more` : '';
      // A `node-job` ref is the queue job id the seat must drain; a
      // `bus-claim` ref is a coordination claim key citing every announced
      // feed job it provably blocks.
      const jobIds = seat.handoffs.flatMap(handoff => handoff.work.kind === 'node-job'
        ? [handoff.work.ref] : blockedJobIds(handoff.work.ref));
      return {
        id: `seats:${seat.seatId}`,
        source: 'seats',
        kind: 'seat-handoff',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Seat ${seat.seatId} (${seat.state}): ${count} pending handoff${count === 1 ? '' : 's'}`, TITLE_MAX),
        detail: oneLine(`${seat.state} · ${refs}${overflow}`, DETAIL_MAX),
        since: null,
        expiresAt: null,
        ...jobIdsField(jobIds),
        act: [
          `phm bots handoff --seat ${seat.seatId}`,
          `phm bots handoff --seat ${seat.seatId} --apply`,
          'phm bots handoffs',
        ],
      };
    });
  // Notice debt groups per seat like the plan items do: one item names every
  // journaled record still owed a confirmed notice, with the per-channel
  // owed counts and last recorded statuses so `failed` reads differently
  // from a channel never attempted. `since` is the newest owed record's
  // journaled creation stamp — the debt's real age, unlike the plan's
  // read-instant stamps.
  const noticeItems: Omit<UnifiedInboxItem, 'priority'>[] = [];
  if (notices?.status === 'ok' && notices.owed.length > 0) {
    const bySeat = new Map<string, SeatHandoffNoticeOwed[]>();
    for (const record of notices.owed) {
      const list = bySeat.get(record.seatId) ?? [];
      list.push(record);
      bySeat.set(record.seatId, list);
    }
    for (const seatId of [...bySeat.keys()].sort()) {
      const records = bySeat.get(seatId)!;
      const owedTotal = records.reduce((n, record) => n + record.owed.length, 0);
      const channelPart = (channel: 'bus' | 'owner'): string | null => {
        const owed = records.filter(record => record.owed.includes(channel));
        if (owed.length === 0) return null;
        const statuses = [...new Set(owed.map(record => record[channel] ?? 'untried'))];
        return `${channel} ×${owed.length} (${statuses.join('/')})`;
      };
      const channels = [channelPart('bus'), channelPart('owner')].filter((part): part is string => part !== null).join(' · ');
      const refs = records.slice(0, SEAT_DETAIL_REFS)
        .map(record => `${record.work.kind} ${record.work.ref}`).join(', ');
      const overflow = records.length > SEAT_DETAIL_REFS ? ` +${records.length - SEAT_DETAIL_REFS} more` : '';
      const stamps = records.flatMap(record => {
        if (record.createdAt === null) return [];
        const ms = Date.parse(record.createdAt);
        return Number.isFinite(ms) ? [ms] : [];
      });
      const jobIds = records.flatMap(record => record.work.kind === 'node-job'
        ? [record.work.ref] : blockedJobIds(record.work.ref));
      noticeItems.push({
        id: `seats:notice:${seatId}`,
        source: 'seats',
        kind: 'seat-notice',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Seat ${seatId}: ${owedTotal} unconfirmed handoff notice${owedTotal === 1 ? '' : 's'}`, TITLE_MAX),
        detail: oneLine(`${channels} · ${refs}${overflow}`, DETAIL_MAX) || null,
        since: stamps.length === 0 ? null : iso(Math.max(...stamps)),
        expiresAt: null,
        ...jobIdsField(jobIds),
        act: [
          `phm bots handoff --seat ${seatId} --apply`,
          'phm bots handoffs --apply',
          'phm bots handoffs',
        ],
      });
    }
  }
  const items = [...planItems, ...noticeItems];
  const planProven = plan !== null;
  const noticesProven = notices !== null && notices.status !== 'unavailable';
  if (!planProven && !noticesProven) return { report: { state: 'unavailable', pending: null }, items: [] };
  if (!planProven || !noticesProven) return { report: { state: 'degraded', pending: items.length }, items };
  const noticesOk = notices !== null && notices.status === 'ok' ? notices : null;
  const noticesEmpty = notices !== null && (notices.status === 'missing' ||
    (noticesOk !== null && noticesOk.owed.length === 0));
  if (plan !== null && plan.seats.length === 0 && noticesEmpty) return { report: { state: 'missing', pending: 0 }, items: [] };
  const degraded = noticesOk !== null && noticesOk.skipped > 0;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * The peer work-dispatch journal schema, restated locally: the canonical
 * reader (`src/core/agentnet/work-dispatch-journal.ts`) sits outside the
 * Tier-1 authority import closure and this file cannot import it without
 * growing that closure, so the v1 shape is mirrored here against the shared
 * `workResultBodySchema` — a bus-v2 contract change still moves both reads —
 * with `version` literal 1, so a v2 journal reports 'unavailable' in both
 * places. Field constraints match the canonical schema exactly.
 */
const peerDispatchCallsign = z.string().regex(/^[a-z][a-z0-9-]{0,31}(?![\s\S])/).refine(v => scrubSecrets(v) === v);
const peerDispatchReceiptSchema = workResultBodySchema.extend({
  peer: peerDispatchCallsign, consumer: peerDispatchCallsign,
  digest: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().nonnegative(),
  queueDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sent: workResultBodySchema.shape.outcome.optional(),
}).strict();
/** The journal's two write walls, restated locally for the same closure
 * reason as the schema mirror: `consumePeerWork` throws 'dispatch-full'
 * once `journal.receipts.length` reaches `PEER_DISPATCH_MAX_RECEIPTS` —
 * the same `.max()` the canonical `workDispatchJournalSchema` enforces —
 * and `readPeerJson`'s bounded stable read refuses a file past
 * `PEER_DISPATCH_MAX_BYTES`, so every dispatch call answers
 * 'dispatch-unavailable-or-gated' before the schema ever parses. */
const PEER_DISPATCH_MAX_RECEIPTS = 512;
const PEER_DISPATCH_MAX_BYTES = 512 * 1024;
const peerDispatchJournalSchema = z.object({ version: z.literal(1),
  receipts: z.array(peerDispatchReceiptSchema).max(PEER_DISPATCH_MAX_RECEIPTS) }).strict();

/**
 * The journal's bus root: `agentnetPaths().busRoot` is
 * `join(realHome(), '.ashlr', 'fleet')` — the root `consumePeerWork` writes
 * `work-dispatch.json` under — restated here for the same closure reason as
 * the schema above. A missing real home throws, which the caller reports as
 * 'unavailable' rather than guessing a path.
 */
function peerDispatchBusRoot(busRoot: string | undefined): string {
  if (busRoot !== undefined) return busRoot;
  const home = realHome();
  if (!home) throw new Error('peer-home-unavailable');
  return join(home, '.ashlr', 'fleet');
}

/**
 * Read `<busRoot>/agentnet/work-dispatch.json` with the same private-file
 * gate `readPeerJson` applies — regular file, single link, mode 0600, owned
 * by this uid, bounded stable read anchored at the bus root — then the same
 * v1 schema parse, so this source and `phm agentnet peers dispatch` agree on
 * what the journal says. Missing means dispatch never ran; anything else
 * unreadable or invalid is 'unavailable', never an empty backlog passed off
 * as fact.
 */
function readPeerDispatchJournal(options: { busRoot?: string }): WorkDispatchJournal {
  const busRoot = peerDispatchBusRoot(options.busRoot);
  const file = join(busRoot, 'agentnet', 'work-dispatch.json');
  if (!existsSync(file)) return { status: 'missing', receipts: [] };
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 ||
        (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) ||
        (process.getuid !== undefined && stat.uid !== process.getuid())) {
      throw new Error('peer-storage-unavailable');
    }
    const read = readStableRegularFile(file, {
      anchorPath: busRoot, maxFileBytes: 512 * 1024, remainingBytes: 512 * 1024,
    });
    if (!read.ok) throw new Error('peer-storage-unavailable');
    return { status: 'available',
      receipts: peerDispatchJournalSchema.parse(JSON.parse(read.text)).receipts };
  } catch { return { status: 'unavailable', receipts: [] }; }
}

/** The peer work-dispatch journal's capacity read for the store-capacity
 * leg: 'missing' a verified-absent `work-dispatch.json` (dispatch never
 * ran), 'available' the receipt count and on-disk byte size — `receipts`
 * null when the file already passes the read bound, which proves the
 * journal unreadable so the count is unmeasurable until it is truncated —
 * 'unavailable' a path the same custody gate `readPeerDispatchJournal`
 * applies refuses for a non-capacity reason. `bytes` is the same
 * `stat.size` `readStableRegularFile`'s byte-limit check measures, kept
 * even past the bound so the leg proves the wall rather than only
 * tripping it — the same rule the leader-reply ledger and bot-seat size
 * reads keep. */
export type PeerDispatchCapacityRead =
  | { source: 'missing' }
  | { source: 'available'; receipts: number | null; bytes: number }
  | { source: 'unavailable' };

/** Default peer-dispatch capacity seam: `lstatSync` over
 * `<busRoot>/agentnet/work-dispatch.json` for the byte measure plus the
 * same gated `readPeerDispatchJournal` read the peer-dispatch source
 * runs for the receipt count, so this leg and `phm agentnet peers
 * dispatch` can never disagree about the store. A file failing the
 * journal read's custody gate reports 'unavailable'; one past the byte
 * bound reports 'available' with `receipts` null — the wall itself is
 * the proven fact. */
function readPeerDispatchCapacitySource(options: { busRoot?: string }): PeerDispatchCapacityRead {
  const busRoot = peerDispatchBusRoot(options.busRoot);
  const file = join(busRoot, 'agentnet', 'work-dispatch.json');
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); }
  catch (error) {
    return { source: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
  if (!stat.isFile() || stat.nlink !== 1 ||
      (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) ||
      (process.getuid !== undefined && stat.uid !== process.getuid())) {
    return { source: 'unavailable' };
  }
  const bytes = stat.size;
  const journal = readPeerDispatchJournal({ busRoot });
  if (journal.status === 'unavailable') {
    return bytes > PEER_DISPATCH_MAX_BYTES
      ? { source: 'available', receipts: null, bytes }
      : { source: 'unavailable' };
  }
  if (journal.status === 'missing') return { source: 'missing' };
  return { source: 'available', receipts: journal.receipts.length, bytes };
}

/**
 * Peer work results the journal recorded but never confirmed published —
 * receipts whose `sent` trails `outcome` (or was never written). The peer
 * admission check refuses a `work.result` envelope the journal does not
 * prove this host published with that exact outcome, so each lagging
 * receipt is a result the proposing peer is still waiting on and no other
 * surface lists: the dispatch feed page shows only the current proposals.
 * Publishing is agent work — `phm agentnet peers dispatch --apply` runs the
 * same publish pass `consumePeerWork` caps at eight receipts a run — so
 * items are warn and non-blocking. `since` stays null because the journal
 * stamps receipt creation, not the last outcome move, so the pending age is
 * unknown; `expiresAt` stays null for the same reason — the result waits
 * until the next apply pass, never a guessed deadline. The receipt's
 * peer-announced `jobId` is the job citation `--job` matches on. An absent
 * journal is 'missing' (dispatch never ran); an unreadable one
 * 'unavailable', never an empty backlog passed off as fact.
 */
function peerDispatchItems(read: NonNullable<UnifiedInboxOptions['readPeerDispatch']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let journal: WorkDispatchJournal;
  try { journal = read({ busRoot: options.busRoot }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (journal.status === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (journal.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  // `consumePeerWork` derives queueId and receiptId from one key, so a real
  // journal never repeats a receipt id; a hand-edited one could, and one
  // pending thing must stay one item.
  const seen = new Set<string>();
  const items = journal.receipts
    .filter(receipt => receipt.sent !== receipt.outcome && !seen.has(receipt.receiptId) && seen.add(receipt.receiptId))
    .map((receipt): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `peer-dispatch:${receipt.receiptId}`,
      source: 'peer-dispatch',
      kind: 'peer-dispatch-result',
      severity: 'warn',
      blocking: false,
      title: oneLine(`peer ${receipt.peer} awaits ${receipt.outcome} result for ${receipt.jobId}`, TITLE_MAX),
      detail: oneLine(`consumer ${receipt.consumer} · queue ${receipt.queueId} · receipt ${receipt.receiptId}` +
        ` · last sent ${receipt.sent ?? 'none'}` +
        (receipt.reason === undefined ? '' : ` · reason ${receipt.reason}`), DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      ...jobIdsField([receipt.jobId]),
      act: ['phm agentnet peers dispatch --apply'],
    }));
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * The peer-inbox plane's private-file gate — `readPeerJson`'s exact custody
 * rule restated locally for the same Tier-1 closure reason the dispatch
 * journal schema above is mirrored: no symlinks, hardlinks, public or
 * foreign-owned files and no unbounded reads, anchored at the store the
 * file belongs to. Errors never include contents.
 */
function readPeerPlaneJson(path: string, anchorPath: string): unknown {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 ||
      (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) ||
      (process.getuid !== undefined && stat.uid !== process.getuid())) {
    throw new Error('peer-storage-unavailable');
  }
  const read = readStableRegularFile(path, {
    anchorPath, maxFileBytes: 512 * 1024, remainingBytes: 512 * 1024,
  });
  if (!read.ok) throw new Error('peer-storage-unavailable');
  return JSON.parse(read.text);
}

/**
 * The peer bindings and coordination-ledger schemas, restated locally field
 * for field against `slack-identities.ts`'s `bindingSchema`/`readPeerBindings`
 * and `peer-bus.ts`'s `rowSchema` — the same mirror discipline the dispatch
 * journal above keeps, so this source and `phm agentnet peers read` /
 * `agents bus status`'s `peerInbox` section agree on what the stores say. A
 * schema change on the agentnet side must move this mirror too.
 */
const peerInboxLabel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}(?![\s\S])/).refine(v => scrubSecrets(v) === v);
const peerInboxReference = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/#-]+(?![\s\S])/).refine(v => scrubSecrets(v) === v);
const peerInboxId = z.string().regex(/^peer-[a-f0-9-]{36}(?![\s\S])/);
const peerInboxBindingSchema = z.object({
  callsign: peerDispatchCallsign, lane: peerInboxLabel, sessionId: peerInboxLabel,
  sessionHash: z.string().regex(/^[a-f0-9]{64}(?![\s\S])/), expiresAt: z.number().int().nonnegative(),
  teamId: z.string().regex(/^T[A-Z0-9]{2,32}(?![\s\S])/),
  userId: z.string().regex(/^[UW][A-Z0-9]{2,32}(?![\s\S])/),
  botId: z.string().regex(/^B[A-Z0-9]{2,32}(?![\s\S])/),
  topic: peerInboxLabel,
}).strict();
const peerInboxBindingsSchema = z.object({ version: z.literal(1),
  peers: z.array(peerInboxBindingSchema).max(128) }).strict();
const peerInboxRowSchema = z.object({ id: peerInboxId, fromAgent: peerDispatchCallsign,
  target: peerInboxReference, origin: peerInboxId,
  digest: z.string().regex(/^[a-f0-9]{64}(?![\s\S])/), hopCount: z.number().int().min(1).max(8),
  threadId: peerInboxReference, at: z.number().int().nonnegative() }).strict();
const peerInboxLedgerSchema = z.array(peerInboxRowSchema).max(1024);
type PeerInboxLedgerRow = z.infer<typeof peerInboxRowSchema>;

/** `workDispatchResultBody` restated: the exact body the journal proves this host published for one receipt. */
function peerInboxResultBody(row: z.infer<typeof peerDispatchReceiptSchema>): unknown {
  return workResultBodySchema.parse({
    kind: row.kind, jobId: row.jobId, claimKey: row.claimKey, queueId: row.queueId,
    receiptId: row.receiptId, outcome: row.outcome, ...(row.reason ? { reason: row.reason } : {}),
  });
}

/** The bindings path the peer verbs resolve — `agentnetPaths().bindings` under `realHome()` or the caller's override; a `busRoot` override never relocates it. Undefined when no real home exists. */
function peerInboxBindingsPath(override: string | undefined): string | undefined {
  if (override !== undefined) return override;
  const home = realHome();
  return home === null ? undefined : join(home, '.ashlr', 'agentnet', 'bindings.json');
}

/**
 * The fleet-wide admitted peer-mail read — `probePeerInbox`'s count applied
 * per envelope instead of summed, so the unified inbox can itemize what
 * `phm agentnet peers read` would return for this host's live-enrolled
 * callsigns. Same inputs, same proofs, same states: the bindings file's
 * live callsigns, the coordination ledger's admission rows and the dispatch
 * journal's published work.result receipts, scanned through the same
 * tolerant `scanBusInbox` live-receipt read `probePeerInbox` and every
 * sibling bus view share — a damaged retained row is skipped and counted
 * rather than failing the whole read. A `work.*`/`wake` body is admitted too but the bus and
 * wakes sources already own those pending things, so the read returns every
 * admitted envelope and the item builder drops the covered kinds — one
 * pending thing one item. Never throws: any unreadable input reports
 * 'unavailable', never an empty backlog passed off as fact.
 */
function readPeerInboxSource(options: { busRoot?: string; bindings?: string; now?: () => number }): PeerInboxRead {
  const unavailable: PeerInboxRead = { state: 'unavailable', messages: [], truncated: false };
  try {
    const busRoot = peerDispatchBusRoot(options.busRoot);
    const bindingsPath = peerInboxBindingsPath(options.bindings);
    if (bindingsPath === undefined) return unavailable;
    const now = options.now ?? Date.now;
    const nowMs = now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable;
    let enrolled: 'missing' | 'available';
    try { lstatSync(bindingsPath); enrolled = 'available'; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') enrolled = 'missing';
      else return unavailable;
    }
    let callsigns: Set<string>;
    if (enrolled === 'available') {
      try {
        const parsed = peerInboxBindingsSchema.parse(readPeerPlaneJson(bindingsPath, dirname(bindingsPath)));
        // The same uniqueness rule `readPeerBindings` enforces — a conflicting
        // file refuses every peer verb, so it proves no admission here either.
        for (const key of ['callsign', 'userId', 'botId', 'sessionHash'] as const) {
          if (new Set(parsed.peers.map(peer => peer[key])).size !== parsed.peers.length) {
            throw new Error('peer-binding-conflict');
          }
        }
        callsigns = peerInboxLiveCallsigns(parsed.peers, nowMs);
      } catch { return unavailable; }
    } else callsigns = new Set();
    // No live-enrolled callsign can hold admitted mail: an empty set is
    // proven without touching the bus store, ledger or journal.
    if (callsigns.size === 0) {
      return { state: enrolled === 'missing' ? 'missing' : 'available', messages: [], truncated: false };
    }
    // The tolerant whole-store scan every sibling bus view shares — the same
    // `scanBusInbox` `probePeerInbox` counts with and `busItems` lists from:
    // one damaged retained row is skipped and counted in `skipped` rather
    // than failing the whole peer-inbox read the way the strict paged read —
    // gated by `inspectBusInbox`, itself a strict load — did, so admitted
    // mail that provably arrived still lists while `truncated` marks the
    // result a floor. A damaged file header, unsafe path or invalid clock
    // still answers unavailable. The frozen instant drives the scan's TTL
    // liveness and the ledger window alike, so the read describes one
    // snapshot.
    const scan = scanBusInbox({ root: busRoot, now: () => nowMs });
    if (scan.source === 'missing') return { state: 'missing', messages: [], truncated: false };
    if (scan.source !== 'available') return unavailable;
    const ledgerFile = join(busRoot, 'agentnet', 'coordination.json');
    let ledgerRows: PeerInboxLedgerRow[] = [];
    if (existsSync(ledgerFile)) {
      try { ledgerRows = peerInboxLedgerSchema.parse(readPeerPlaneJson(ledgerFile, busRoot)); }
      catch { return unavailable; }
    }
    const journal = readPeerDispatchJournal({ busRoot });
    // work.result replies admit only on journal proof; an unreadable journal
    // leaves that half of the read unprovable, so the total is unknown.
    if (journal.status === 'unavailable') return unavailable;
    // The shared peer-inbox admission rule `readPeerInbox` and
    // `probePeerInbox` apply — this surface keeps its own mirrored store
    // reads for the Tier-1 closure but the matching itself lives in
    // `peer-inbox-admission`, so the three reads can never disagree on
    // what counts as admitted.
    const admission = buildPeerInboxAdmission({
      callsigns, ledgerRows, nowMs,
      dispatched: new Map(journal.receipts.map(receipt => [receipt.receiptId, receipt])),
    });
    const resultBodyJson = (receipt: z.infer<typeof peerDispatchReceiptSchema>) =>
      JSON.stringify(peerInboxResultBody(receipt));
    const admitted = new Map<string, PeerInboxPending>();
    for (const row of scan.rows) {
      const original = row.envelope;
      const admittedFor = peerInboxAdmittedCallsigns(original, row.receivedAt, admission, resultBodyJson);
      if (admittedFor.length === 0) continue;
      const prior = admitted.get(original.id);
      const merged = new Set(prior?.admittedFor ?? []);
      for (const callsign of admittedFor) merged.add(callsign);
      admitted.set(original.id, {
        id: original.id, from: original.from, to: original.to, priority: original.priority,
        receivedAt: row.receivedAt, ttl: original.ttl, body: original.body,
        admittedFor: [...merged].sort(),
      });
    }
    // Skipped damaged rows leave the admitted list a floor, the same report
    // `probePeerInbox` gives its count — `peerInboxItems` degrades on it.
    return { state: 'available', messages: [...admitted.values()], truncated: scan.skipped > 0 };
  } catch { return unavailable; }
}

/** Body kinds the bus/work-feed projection already owns — an admitted peer
 * envelope carrying one of these is the same pending thing a `bus`/`wakes`
 * item already lists, so it stays under that source. `work.result` is
 * deliberately absent: the feed reads results as job evidence but never
 * lists the reply itself, and the peer-dispatch source covers only
 * unpublished outcomes — a published result the peer has not read is
 * admitted mail with no other surface. */
const PEER_INBOX_FEED_KINDS: ReadonlySet<string> = new Set(
  ['work.post', 'work.status', 'work.claim', 'work.release', 'wake']);

/**
 * Admitted peer mail the bus source does not already own — `peer.message`
 * bodies (a peer's task, review, handoff, query or social note), published
 * `work.result` replies the peer has not read, and any other admitted shape
 * no feed projection covers. Each lists as a warn
 * `peer-message` — agent coordination awaiting a sessioned `peers read`,
 * never Mason-blocking — naming the enrolled callsigns whose session
 * admits it (the actionable half of the read: which `PHM_AGENTNET_*`
 * session has this pending), a scrubbed body summary as title and the
 * envelope's real receipt/TTL times; a stored P0 band maps to high like
 * every other source's priority carry. `jobIds` keeps only the body's own
 * provable citations. Act: `peers read --id` (the admission-correct
 * filtered read), `agents bus show` (works without a session) and bare
 * `peers read`. The source states are the read's own — 'missing' a
 * verified-absent bindings file, bus store or peer plane, 'unavailable'
 * any input the proofs cannot read — and a truncated bounded scan degrades
 * it with pending a stated floor.
 */
function peerInboxItems(read: NonNullable<UnifiedInboxOptions['readPeerInbox']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: PeerInboxRead;
  try { result = read({ busRoot: options.busRoot, bindings: options.agentnetBindings, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.messages
    .filter(message => !isClaimableWork(message.body) && !isWorkerHandoffBody(message.body) &&
      !PEER_INBOX_FEED_KINDS.has(busBodyKind(message.body) ?? ''))
    .map((message): Omit<UnifiedInboxItem, 'priority'> => {
      const expiry = message.receivedAt + message.ttl;
      // ECMAScript's Date range ends at ±8.64e15 ms; an out-of-range expiry
      // stays null — unknown, never an invalid timestamp.
      const expiresAt = Number.isSafeInteger(expiry) && expiry <= 8_640_000_000_000_000 ? iso(expiry) : null;
      return {
        id: `peer-inbox:${message.id}`,
        source: 'peer-inbox',
        kind: 'peer-message',
        severity: message.priority === 'P0' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(busBodySummary(message.body) ?? `peer mail ${message.from} → ${message.to}`, TITLE_MAX),
        detail: oneLine(`admitted for ${message.admittedFor.join(', ')}`, DETAIL_MAX) || null,
        since: iso(message.receivedAt),
        expiresAt,
        ...jobIdsField(busBodyJobIds(message.body)),
        ...channelsField(busAddressChannels(message.to)),
        ...topicsField(busAddressTopics(message.to)),
        act: [
          `phm agentnet peers read --id ${message.id}`,
          `phm agents bus show ${message.id}`,
          'phm agentnet peers read',
        ],
      };
    });
  return { report: { state: result.truncated ? 'degraded' : 'healthy', pending: items.length }, items };
}

/** The resume bound `planSessionResume` enforces — a checkpoint older than
 * 24h refuses resume and failover, so `expiresAt` reports that real deadline. */
const SESSION_HANDOFF_RESUME_WINDOW_MS = 24 * 3_600_000;

/**
 * Open session-handoff checkpoints — jobs that yielded mid-run and wait for
 * a resume or failover pass. The same `listSessionHandoffs` bounded journal
 * scan `phm checkpoint handoff list`, `fleet_session_handoffs`, the
 * bus-status probe's `sessionHandoffs` section and `work mine`'s `sessions`
 * digest serve, so this source and those surfaces can never disagree about
 * which checkpoints are open. Checkpointed work is agent work, never
 * Mason-blocking, so items are warn and non-blocking; `since` is the latest
 * revision's recorded time and `expiresAt` the 24-hour resume bound — both
 * real journal facts, never invented. A pressure signal — rate-limit,
 * quota-exhausted or a budget at its threshold, the same `handoffPressure`
 * verdict `planSessionFailover` applies — marks the item for failover in
 * its title. The journal's job id is the `--job` citation; the detail
 * carries the resume facts an agent needs — lane, model, minimum tier,
 * repo, attempt and revision — scrubbed and single-lined like every other
 * item. The read's own `unreadable`/`truncated` flags degrade the source:
 * journals that fail validation or sit past the bounded scan could hide
 * open checkpoints, so pending stays a stated floor. An absent store is
 * 'missing' (no handoff was ever checkpointed); an uninspectable one
 * 'unavailable', never an empty list passed off as fact.
 */
function sessionHandoffItems(read: NonNullable<UnifiedInboxOptions['readSessionHandoffs']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let list: SessionHandoffList;
  try { list = read({ runsDir: options.runsDir }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (list.status === 'unavailable' || list.handoffs === null) {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  if (list.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const items = list.handoffs
    .filter(entry => entry.state === 'open')
    .map((entry): Omit<UnifiedInboxItem, 'priority'> => {
      const atMs = Date.parse(entry.at);
      return {
        id: `session-handoff:${entry.job}`,
        source: 'session-handoff',
        kind: 'session-handoff',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Session handoff ${entry.job}: ${entry.signal.kind}${handoffPressure(entry.signal) ? ' (failover)' : ''}`, TITLE_MAX),
        detail: oneLine(`${entry.lane} · ${entry.model} · min tier ${entry.minTier} · ${entry.repo}` +
          ` · attempt ${entry.attempt} rev ${entry.revision} · needs ${entry.needs.join(', ') || 'none'}` +
          ` · head ${entry.head.slice(0, 12)}`, DETAIL_MAX) || null,
        since: entry.at,
        expiresAt: Number.isFinite(atMs) ? new Date(atMs + SESSION_HANDOFF_RESUME_WINDOW_MS).toISOString() : null,
        ...jobIdsField([entry.job]),
        act: [
          `phm checkpoint handoff show ${dir} ${entry.job}`,
          `phm checkpoint handoff list ${dir} --state open`,
        ],
      };
    });
  const degraded = list.truncated || (list.unreadable?.length ?? 0) > 0;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * The org-plane store schema, restated locally: the canonical modules
 * (`src/core/org/agent-plane-schema.ts`, `agent-plane-reader.ts`,
 * `agent-plane-outbox.ts`) sit outside the Tier-1 authority import closure
 * and this file cannot import them without growing that closure, so the
 * `org.agents.v1` shape — role, proposal, edit and ledger rows plus the
 * chart invariants `validateChart` enforces and the revision contiguity
 * `readAgentPlane` requires — is mirrored here field for field, the same
 * way the peer-dispatch journal mirrors its own schema above. A schema or
 * validation change on the org side must move this mirror too; until then
 * both reads agree on what the store says.
 */
const orgPlaneId = z.string().regex(/^[a-z][a-z0-9-]{0,63}(?![\s\S])/);
const orgPlaneCount = z.number().int().nonnegative().safe();
const orgPlaneNeed = z.string().regex(/^[a-z][a-z0-9._-]{0,63}(?![\s\S])/)
  .refine(value => !/(^|[._-])(secrets?|credentials?|payments?|billing|2fa|mfa|auth|passwords?)([._-]|$)/.test(value), 'Restricted capability scope');
const orgPlaneRoleSchema = z.object({
  id: orgPlaneId, title: z.string().trim().min(1).max(120), charter: z.string().trim().min(1).max(2000),
  tier: z.enum(['LEADER', 'ORCHESTRATOR', 'WORKER_SESSION']), reportsTo: orgPlaneId.nullable(),
  status: z.enum(['active', 'retired']), scope: z.enum(['engineering', 'research', 'janitor', 'comms-draft']),
  needs: z.array(orgPlaneNeed).max(32),
  laneAffinities: z.array(orgPlaneId).max(32),
  budget: z.object({ tokens: orgPlaneCount.max(1_000_000_000), sessions: orgPlaneCount.max(1000), maxCostClass: z.enum(['local', 'included', 'metered']) }).strict(),
  sizing: z.object({ batchDepth: orgPlaneCount.min(10).max(1000), fanOut: orgPlaneCount.max(32) }).strict(),
  sessionId: z.string().regex(/^[a-z][a-z0-9_-]{0,127}(?![\s\S])/).nullable(),
}).strict();
const orgPlaneProposalSchema = z.object({
  actor: orgPlaneId, reason: z.string().trim().min(1).max(1000), expectedRevision: orgPlaneCount,
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('upsert'), role: orgPlaneRoleSchema }).strict(),
    z.object({ kind: z.literal('retire'), id: orgPlaneId }).strict(),
    z.object({ kind: z.literal('revoke'), revision: orgPlaneCount.min(1) }).strict(),
  ]),
}).strict();
const orgPlaneEditSchema = z.object({ before: orgPlaneRoleSchema.nullable(), after: orgPlaneRoleSchema.nullable() }).strict();
const orgPlaneSchema = z.object({
  schema: z.literal('org.agents.v1'), storeId: z.string().uuid(), revision: orgPlaneCount,
  agents: z.array(orgPlaneRoleSchema).max(256),
  ledger: z.array(z.object({
    revision: orgPlaneCount.min(1), at: z.string().datetime(), proposal: orgPlaneProposalSchema,
    applied: z.boolean(), edits: z.array(orgPlaneEditSchema).max(256), busDelivered: z.boolean(),
  }).strict()).max(2000),
}).strict();
type OrgPlaneRole = z.infer<typeof orgPlaneRoleSchema>;
type OrgPlane = z.infer<typeof orgPlaneSchema>;

/** `validateChart`, mirrored: the same reporting-tier, budget-ceiling, cost-class and session-staffing invariants `readAgentPlane` enforces before any outbox read trusts the store. */
function orgPlaneValidateChart(agents: OrgPlaneRole[]): void {
  const roles = new Map(agents.map(role => [role.id, role]));
  if (roles.size !== agents.length || roles.has('board')) throw new Error('Duplicate or reserved role id.');
  const leaders = agents.filter(role => role.tier === 'LEADER');
  if (leaders.length !== 1 || leaders[0]!.id !== 'leader' || leaders[0]!.status !== 'active' || leaders[0]!.reportsTo !== null) throw new Error('One active leader is required.');
  for (const role of agents) {
    if (role.sessionId !== null && role.tier !== 'WORKER_SESSION') throw new Error('Only workers bind sessions.');
    if (role.tier === 'LEADER' || role.status === 'retired') continue;
    const parent = roles.get(role.reportsTo ?? '');
    if (!parent || parent.status !== 'active' || parent.tier !== (role.tier === 'ORCHESTRATOR' ? 'LEADER' : 'ORCHESTRATOR')) throw new Error('Invalid reporting tier or inactive parent.');
    const siblings = agents.filter(other => other.status === 'active' && other.reportsTo === parent.id);
    if (siblings.reduce((sum, child) => sum + child.budget.tokens, 0) > parent.budget.tokens || siblings.reduce((sum, child) => sum + child.budget.sessions, 0) > parent.budget.sessions) throw new Error('Child budgets exceed parent planning ceiling.');
    if (['local', 'included', 'metered'].indexOf(role.budget.maxCostClass) > ['local', 'included', 'metered'].indexOf(parent.budget.maxCostClass)) throw new Error('Child cost class exceeds parent.');
  }
  const sessions = agents.filter(role => role.status === 'active' && role.sessionId !== null).map(role => role.sessionId);
  if (new Set(sessions).size !== sessions.length) throw new Error('Session is already staffed.');
}

/** Storage cap for `org/agents.json`, as in the source PR (`ORG_STORE_MAX_BYTES`). */
const ORG_STORE_MAX_BYTES = 4 * 1024 * 1024;

/** The runs root the org store lives under: `options.runsDir`, then `ASHLR_RUNS_DIR`, then `~/.ashlr-runs` — the same resolution every other runsDir source here applies, matching `orgRunsRoot`'s own env/home fallback. */
function orgOutboxRunsDir(runsDir: string | undefined): string {
  return runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
}

/**
 * Read `<runsDir>/org/agents.json` and return the org.membership events its
 * ledger still owes the bus — `busDelivered:false` entries, one event per
 * distinct `(revision, role)` edit pair, exactly the set `previewOrgOutbox`
 * would replay. The read applies `readAgentPlane`'s whole acceptance —
 * absent store is 'missing', symlink/non-file/oversize/unstable/secret-shaped/
 * schema-invalid/chart-invalid/non-contiguous-ledger is 'unavailable' — so
 * this source and `phm fleet org-sync`/`org-board` can never disagree about
 * whether the store is trustworthy. An undelivered edit with neither a
 * before nor an after role is one `envelopes` cannot form, which the apply
 * pass would crash on; it reports 'unavailable' here too rather than
 * listing a partial backlog the real pass refuses.
 */
function readOrgPlaneOutbox(options: { runsDir?: string }): OrgOutboxRead {
  const anchor = resolve(orgOutboxRunsDir(options.runsDir));
  const file = join(anchor, 'org', 'agents.json');
  let stat;
  try { stat = lstatSync(file); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing', events: [] }
      : { status: 'unavailable', events: [] };
  }
  try {
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > ORG_STORE_MAX_BYTES) {
      throw new Error('org-store-refused');
    }
    const read = readStableRegularFile(file, {
      anchorPath: anchor, maxFileBytes: ORG_STORE_MAX_BYTES, remainingBytes: ORG_STORE_MAX_BYTES,
    });
    if (!read.ok) throw new Error('org-store-refused');
    const raw: unknown = JSON.parse(read.text);
    // `metadata(planeSchema, raw)`: the secret-shape gate runs on the raw
    // JSON text before the schema parse, exactly like the canonical read.
    assertMetadata(JSON.stringify(raw) ?? '');
    const plane: OrgPlane = orgPlaneSchema.parse(raw);
    orgPlaneValidateChart(plane.agents);
    if (plane.revision !== plane.ledger.length ||
        plane.ledger.some((entry, index) => entry.revision !== index + 1)) {
      throw new Error('org-ledger-refused');
    }
    const events: OrgOutboxEvent[] = [];
    const seen = new Set<string>();
    for (const entry of plane.ledger.filter(row => !row.busDelivered)) {
      for (const edit of entry.edits) {
        const role = edit.after ?? edit.before;
        if (role === null) throw new Error('org-event-refused');
        const id = `org-${plane.storeId}-${entry.revision}-${role.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        events.push({
          id, revision: entry.revision, roleId: role.id,
          actor: entry.proposal.actor, tier: role.tier,
          status: edit.after?.status ?? 'retired', at: entry.at,
        });
      }
    }
    return { status: 'ok', events };
  } catch { return { status: 'unavailable', events: [] }; }
}

/**
 * Org-membership bus events the org plane recorded but `phm fleet org-sync
 * --apply` has not yet confirmed posted. `org.membership` envelopes are how
 * the org chart's staffing changes reach the bus — planning metadata that
 * grants no execution authority — and until the apply pass replays them no
 * other surface lists them: `org-board` shows only a `pendingBusEvents`
 * count, and the bus itself cannot see an event it never received. Each
 * undelivered ledger edit is one pending delivery; items are warn and
 * non-blocking because the apply pass is ordinary agent work, and `since`
 * carries the ledger entry's recorded application time. `expiresAt` stays
 * null — the event waits until the next org-sync pass, never a guessed
 * deadline. The store keeps actor callsigns, role ids and revisions only —
 * never role charters, proposals' free-text reasons or member data — so
 * titles and details stay inside that vocabulary.
 */
function orgOutboxItems(read: NonNullable<UnifiedInboxOptions['readOrgOutbox']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: OrgOutboxRead;
  try { result = read({ runsDir: options.runsDir }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.status === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.events.map((event): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `org-outbox:${event.id}`,
    source: 'org-outbox',
    kind: 'org-membership',
    severity: 'warn',
    blocking: false,
    title: oneLine(`org role ${event.roleId} (${event.tier} ${event.status}) awaits bus delivery`, TITLE_MAX),
    detail: oneLine(`rev ${event.revision} · proposed by ${event.actor} · event ${event.id}`, DETAIL_MAX) || null,
    since: event.at,
    expiresAt: null,
    act: ['phm fleet org-sync --apply', 'phm fleet org-board'],
  }));
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * The `subagent.v1` record schema, restated locally: the canonical module
 * (`src/core/subagent/spawn.ts`) sits outside the Tier-1 authority import
 * closure and this file cannot import it without growing that closure, so
 * the record shape — every field `subagentRecordSchema` validates, strict —
 * is mirrored here field for field, the same way the org-plane schema is
 * mirrored above. A schema or validation change on the subagent side must
 * move this mirror too; until then both reads agree on what the store says.
 */
const subagentRecordMirrorSchema = z.object({
  schema: z.literal('subagent.v1'),
  id: z.string().regex(/^sa-[a-f0-9]{16}$/),
  parent_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  depth: z.number().int().positive(),
  tier: z.enum(['frontier', 'work', 'mid', 'fast']),
  lane: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).nullable(),
  model: z.string().nullable(),
  tools_allowed: z.array(z.enum(['read', 'search', 'edit', 'test', 'shell', 'web'])),
  write_scope: z.array(z.string()),
  max_tokens: z.number().int().positive(),
  max_cost_class: z.enum(['local', 'included', 'metered']),
  state: z.enum(['planned', 'held', 'refused', 'running', 'completed', 'failed']),
  result_ref: z.string().nullable(),
  created_at: z.string().datetime(),
  reason_codes: z.array(z.string()),
  task_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type SubagentStoreRecord = z.infer<typeof subagentRecordMirrorSchema>;

/** The resolved subagent-store read: 'missing' a verified-absent directory
 * (no record can exist), 'unavailable' a store that cannot be inspected or
 * fails the private-storage gate (the record set is unknown, never an empty
 * list), 'available' the full bounded scan. `truncated` marks a scan that
 * stopped at its file or byte bound — `records` is then a floor, never a
 * complete list passed off as fact. `unreadable` counts `sa-*.json` files
 * that exist but fail the mirror (torn or hostile writes could hide a held
 * plan). */
export interface SubagentStoreRead {
  state: 'missing' | 'available' | 'unavailable';
  records: SubagentStoreRecord[];
  truncated: boolean;
  unreadable: number;
}

/** Bounds mirroring the canonical reader's own caps: at most 500 record
 * files, each at most 1 MiB (`readBounded`'s limit in spawn.ts), with an
 * 8 MiB cumulative budget so a hostile store cannot make the inbox read
 * unbounded data. */
const SUBAGENT_STORE_MAX_FILES = 500;
const SUBAGENT_RECORD_MAX_BYTES = 1024 * 1024;
const SUBAGENT_STORE_MAX_BYTES = 8 * 1024 * 1024;
const SUBAGENT_FILE = /^sa-[a-f0-9]{16}\.json$/;

/** `~/.ashlr/subagents` under the real home — the same resolution
 * `store(options)` applies in `src/core/subagent/spawn.ts` with its default
 * `home`. */
function subagentStoreDir(dir: string | undefined): string {
  return dir ?? join(homedir(), '.ashlr/subagents');
}

/**
 * Read the subagent record store the way `readSubagentRecords` does —
 * `sa-<16 hex>.json` files only (any other name is definitionally not a
 * record, the same null the canonical per-id read returns), each through
 * `readStableRegularFile` under the store directory as anchor so symlink,
 * non-private and unstable files never reach the parser — but reporting
 * the honest store state the canonical reader's empty-list contract
 * cannot: absent directory 'missing', unsafe or unlistable directory
 * 'unavailable', per-file failures counted in `unreadable` and bound hits
 * in `truncated`. Records come back oldest first by `created_at`, the same
 * order `readSubagentRecords` sorts.
 */
export function readSubagentStoreSource(options: { dir?: string }): SubagentStoreRead {
  const empty = { records: [] as SubagentStoreRecord[], truncated: false, unreadable: 0 };
  const dir = subagentStoreDir(options.dir);
  let stat;
  try { stat = lstatSync(dir); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'missing', ...empty }
      : { state: 'unavailable', ...empty };
  }
  // The private-storage gate `readStableRegularFile` applies to the anchor:
  // a symlinked, non-directory, other-writable or foreign-owned store fails
  // it, so its records are untrusted — 'unavailable', never a partial list.
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
      (process.platform !== 'win32' && (stat.mode & 0o022) !== 0) ||
      (process.getuid !== undefined && stat.uid !== process.getuid())) {
    return { state: 'unavailable', ...empty };
  }
  let names: string[];
  try { names = readdirSync(dir); }
  catch { return { state: 'unavailable', ...empty }; }
  const records: SubagentStoreRecord[] = [];
  let unreadable = 0;
  let truncated = false;
  let bytes = 0;
  for (const name of names.filter(n => SUBAGENT_FILE.test(n)).sort()) {
    if (records.length + unreadable >= SUBAGENT_STORE_MAX_FILES ||
        bytes + SUBAGENT_RECORD_MAX_BYTES > SUBAGENT_STORE_MAX_BYTES) {
      truncated = true;
      break;
    }
    const read = readStableRegularFile(join(dir, name), {
      anchorPath: dir, maxFileBytes: SUBAGENT_RECORD_MAX_BYTES,
      remainingBytes: SUBAGENT_STORE_MAX_BYTES - bytes,
    });
    if (!read.ok) {
      // 'byte-limit' means the cumulative budget ran out mid-store — more
      // records may exist beyond it, so the scan is a floor, not a gap.
      if (read.reason === 'byte-limit') { truncated = true; break; }
      unreadable += 1;
      continue;
    }
    bytes += read.bytesRead;
    try {
      const parsed = subagentRecordMirrorSchema.parse(JSON.parse(read.text));
      // The canonical reader binds the record id to its filename; a record
      // filed under another id's name is not that record.
      if (parsed.id !== name.slice(0, -'.json'.length)) { unreadable += 1; continue; }
      records.push(parsed);
    } catch { unreadable += 1; }
  }
  records.sort((a, b) => a.created_at.localeCompare(b.created_at));
  return { state: 'available', records, truncated, unreadable };
}

/** Record states that still owe the factory work: `planned`/`held` await
 * the scoped-dispatch path, `running` awaits its result record.
 * `completed`/`failed` are settled outcomes and `refused` a settled
 * refusal — none is pending work. */
export const SUBAGENT_UNSETTLED_STATES: ReadonlySet<string> = new Set(['planned', 'held', 'running']);

/**
 * Unsettled subagent records — the held child plans `phm subagent spawn
 * --apply` persists and nothing else lists fleet-wide. `phm subagent list`
 * needs a parent id up front and `phm subagent result` one record id, so a
 * parent had to be known before its queued children could be seen; this
 * source is the fleet-wide read of the same store. Each unsettled record
 * lists one warn, non-blocking item — child spawning is agent coordination,
 * never Mason-blocking — with `since` the record's `created_at` and
 * `expiresAt` null: a held record waits for the dispatch path its
 * `next_step` names or a `recordSubagentResult` settle, never a guessed
 * deadline. The record keeps only a task digest, never task text, and
 * `parent_id` is a session label rather than a provable bus job citation,
 * so items carry no `jobIds` and `--job` never matches. An absent store is
 * 'missing' (no child was ever planned), an uninspectable or non-private
 * one 'unavailable' with a null pending — the record set is unknown, never
 * an empty store passed off as fact — and `unreadable`/`truncated` degrade
 * the source so pending stays a stated floor.
 */
function subagentItems(read: NonNullable<UnifiedInboxOptions['readSubagents']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: SubagentStoreRead;
  try { result = read({ dir: options.subagentStoreDir }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.records
    .filter(record => SUBAGENT_UNSETTLED_STATES.has(record.state))
    .map((record): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `subagents:${record.id}`,
      source: 'subagents',
      kind: 'subagent-plan',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Subagent ${record.id}: ${record.state}`, TITLE_MAX),
      detail: oneLine(`parent ${record.parent_id} · depth ${record.depth} · tier ${record.tier}` +
        ` · lane ${record.lane ?? 'unrouted'}${record.model === null ? '' : ` · ${record.model}`}` +
        ` · scope ${record.write_scope.join(' ') || 'none'}` +
        ` · ${record.reason_codes.join(', ') || 'no reasons'}`, DETAIL_MAX) || null,
      since: record.created_at,
      expiresAt: null,
      act: [`phm subagent result ${record.id}`, `phm subagent list --parent ${record.parent_id}`],
    }));
  const degraded = result.truncated || result.unreadable > 0;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * Resumable agent sessions whose latest turn is BLOCKED — `rescheduling`,
 * the one `agent-session.v1` status that is pending work. The read is
 * `inspectAgentSessions`: each log folds against its queue's CURRENT state
 * in memory — the same observation `syncLocked` performs minus the appends
 * and locks — so a turn an external `phm queue replay` already adopted, or
 * one whose job has since ended, never lists as pending; `running` turns
 * are in flight and `idle`/`terminated` sessions owe nothing. One warn,
 * non-blocking item per rescheduling session — retrying blocked work is
 * agent work, never Mason-blocking — with `since` the log's last recorded
 * time, `expiresAt` null (a blocked turn waits for `phm sessions resume`,
 * never a guessed deadline), the last turn's queue job id as the `--job`
 * citation and acts `phm sessions resume <id>` / `phm sessions show <id>`.
 * A session whose queue cannot be read keeps its last observed status and
 * the detail says so; session logs that fail to parse land in the read's
 * `errors` and any `queueError` could hide a rescheduling verdict, so
 * either degrades the source — pending stays a stated floor, never a
 * complete count passed off as fact. An absent store is 'missing' (no
 * session was ever created); an untrustworthy one 'unavailable'.
 */
async function agentSessionItems(read: NonNullable<UnifiedInboxOptions['readAgentSessions']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let result: SessionInspection;
  try { result = await read({ dir: options.agentSessionsDir }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.sessions
    .filter(session => session.status === 'rescheduling')
    .map((session): Omit<UnifiedInboxItem, 'priority'> => {
      const last = session.turns.at(-1);
      return {
        id: `agent-sessions:${session.id}`,
        source: 'agent-sessions',
        kind: 'agent-session-rescheduling',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Agent session ${session.id}: rescheduling`, TITLE_MAX),
        detail: oneLine(`${session.agent.id} v${session.agent.version} · env ${session.environmentId}` +
          `${last ? ` · turn ${last.turn} job ${last.jobId} ${last.queueStatus}` : ''}` +
          `${session.queueError === undefined ? '' : ' · queue unreadable — last observed state'}` +
          `${session.skippedLines === 0 ? '' : ` · ${session.skippedLines} skipped log lines`}`, DETAIL_MAX) || null,
        since: session.updatedAt,
        expiresAt: null,
        ...jobIdsField(last === undefined ? [] : [last.jobId]),
        act: [`phm sessions resume ${session.id}`, `phm sessions show ${session.id}`],
      };
    });
  const degraded = result.errors.length > 0 || result.sessions.some(session => session.queueError !== undefined);
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

function gmailItems(read: typeof readGmailArchivePlanLatest, runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let latest: ReturnType<typeof readGmailArchivePlanLatest> = null;
  try { latest = read(dir); } catch { latest = null; }
  if (latest === null) {
    // A reader that returns null for a file that exists means unreadable or invalid, not absent.
    return { report: { state: existsSync(gmailArchivePlanLatestPath(dir)) ? 'degraded' : 'missing', pending: 0 }, items: [] };
  }
  const items = latest.plans.filter(plan => plan.unread > plan.target).map((plan): Omit<UnifiedInboxItem, 'priority'> => {
    const senders = plan.topSenders.map(s => `${s.sender} (${s.count})`).join(', ');
    return {
      id: `gmail:${plan.inbox}`,
      source: 'gmail',
      kind: 'gmail-over-target',
      severity: plan.target > 0 && plan.unread >= 2 * plan.target ? 'high' : 'warn',
      blocking: false,
      title: oneLine(`${plan.inbox}: ${plan.unread} unread, target ${plan.target}`, TITLE_MAX),
      detail: oneLine(`archive plan proposes ${plan.archiveCount}; top senders: ${senders || 'none'}`, DETAIL_MAX),
      since: plan.at,
      expiresAt: null,
      act: ['phm fleet gmail-archive-plan'],
    };
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

function linkedInItems(read: typeof readLinkedInDrop, runsDir: string | undefined, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: ReturnType<typeof readLinkedInDrop>;
  try { result = read({ runsDir, now }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const items = result.messages.map((m: LinkedInMessage): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `linkedin:${m.id}`,
    source: 'linkedin',
    kind: 'linkedin-message',
    severity: 'info',
    blocking: false,
    title: oneLine(`LinkedIn from ${m.from}: ${m.text}`, TITLE_MAX),
    detail: m.threadUrl ? cap(m.threadUrl, DETAIL_MAX) : null,
    since: m.at,
    expiresAt: null,
    // Replies stay drafts until Mason confirms; nothing is sent from here.
    act: ['phm drafts list --status pending'],
  }));
  return { report: { state: result.sourceState, pending: items.length }, items };
}

/** The request TTL dispatch will apply, resolved read-only: cfg.comms.requestTtlHours with the same 48h fallback `expireStaleRequests` gets. */
function requestTtlMs(): number {
  try { return commsRequestTtlMs(loadConfigReadOnly()); }
  catch { return DEFAULT_REQUEST_TTL_HOURS * 3_600_000; }
}

/**
 * Freshness bound for expired requests that provably never reached Mason:
 * the same seven-day evidence window the improve backlog's comms-requests
 * fold anchors on (`COMMS_REQUESTS_WINDOW_MS`). An older expiry is history —
 * a digest or question from weeks ago is stale news, not pending work — so
 * it stops listing rather than passing a dead request off as live attention.
 */
const REQUEST_UNDELIVERED_WINDOW_MS = 7 * 24 * 3_600_000;
/** Future-skew allowance on a recorded `expiredAt`, the same tolerance the sibling folds keep. */
const REQUEST_UNDELIVERED_SKEW_MS = 60_000;

/**
 * Expired requests Mason provably never received, as inbox items. The
 * delivery proof is the row's own `sentAt`: only `markSent` and
 * `markReportDelivered` stamp it and both run strictly after the transport
 * accepted the message, so an `expired` row without one was still `pending`
 * when it died — a request `noteSendFailure` retired after repeated transport
 * rejections (`send failed N times`) or a question/approval `expireStaleRequests`
 * aged out while queued. `migration:` expiredReasons are designed one-time
 * retirements — the same designed-traffic exclusion the improve backlog
 * feed applies — and an expired row WITH `sentAt` was delivered and merely
 * went unanswered, normal lifecycle that never lists. `expiredAt` must parse
 * and land inside the freshness window: the writer always stamps it, so an
 * unparseable one is a malformed row skipped like every other off-contract
 * field, and an expiry older than the window is history. Severity follows
 * the request type — a question or approval Mason never saw outranks a
 * missed report — and nothing here is Mason-blocking: the request is
 * terminal, so the item is awareness work, not a held slot. `since` is the
 * recorded `expiredAt` and `expiresAt` the window's end — the same honest
 * deadline `apps-recovery-failed` reports — never a guessed one.
 */
function requestUndeliveredItems(requests: readonly CommsRequest[], nowMs: number): Omit<UnifiedInboxItem, 'priority'>[] {
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const r of requests) {
    if (r === null || typeof r !== 'object' || r.status !== 'expired' ||
        typeof r.id !== 'string' || r.id === '' ||
        typeof r.sentAt === 'string' ||
        (typeof r.expiredReason === 'string' && r.expiredReason.startsWith('migration:')) ||
        typeof r.expiredAt !== 'string') continue;
    const expiredMs = Date.parse(r.expiredAt);
    if (!Number.isFinite(expiredMs) ||
        expiredMs > nowMs + REQUEST_UNDELIVERED_SKEW_MS ||
        nowMs - expiredMs > REQUEST_UNDELIVERED_WINDOW_MS) continue;
    const type = typeof r.type === 'string' && r.type.length > 0 ? r.type : 'request';
    const kind = typeof r.kind === 'string' && r.kind !== '' ? r.kind : 'request';
    const reason = typeof r.expiredReason === 'string' && r.expiredReason.trim() !== ''
      ? oneLine(r.expiredReason, 120)
      : 'expired while queued — never reached the send slot';
    const text = typeof r.text === 'string' ? r.text : '';
    items.push({
      id: `requests:${r.id}`,
      source: 'requests',
      kind: 'comms-request-undelivered',
      severity: type === 'question' || type === 'approval' ? 'high' : 'warn',
      blocking: false,
      title: oneLine(`Expired before delivery · ${text}`, TITLE_MAX) || `Comms ${type} ${r.id.slice(0, 8)}`,
      detail: cap(`${type} · ${kind} · ${reason} · never delivered`, DETAIL_MAX) || null,
      since: iso(expiredMs),
      expiresAt: iso(expiredMs + REQUEST_UNDELIVERED_WINDOW_MS),
      act: [
        `phm comms requests --status expired --id ${r.id} --json`,
        'phm comms requests --status expired --json',
        'phm comms status',
      ],
    });
  }
  return items;
}

/** Same shape guard `inbox show` applies to proposal ids before one reaches a command line. */
const PROPOSAL_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

/**
 * Comms questions and approvals still owed an answer — the live request queue
 * behind `phm comms status`. A `sent` question/approval is the single
 * outstanding slot Mason's numbered reply or button tap resolves, so it
 * lists as a blocking warn; a `pending` one is queued behind the slot or the
 * question cooldown and lists as info. Informational `report` requests never
 * await a reply and never list while live, matching the dispatch split —
 * but an `expired` row with no `sentAt` provably never reached Mason, so
 * `requestUndeliveredItems` lists those as `comms-request-undelivered`
 * inside the freshness window. `since` and
 * `expiresAt` come from the same age-start and TTL rule
 * `expireStaleRequests` applies, so a request about to age out ranks as the
 * deadline it really is. The store read covers only the newest
 * STORE_READ_BYTES tail: a `windowed` read leaves older records
 * unobserved, and a read that skipped damaged rows leaves records
 * unobserved inside the window, so the source reports 'degraded' — the
 * items found are real and list while `pending` stays the observed floor,
 * never a complete count passed off as fact (the same rule the proposals
 * and slack sources apply to truncated coverage). An unreadable store
 * reports 'unavailable'; a missing one 'missing' — never an empty queue
 * passed off as fact.
 */
function requestItems(read: typeof readCommsRequests, now: () => number, ttlOverride?: number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: CommsRequestsRead;
  try { result = read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.status === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const state: UnifiedInboxSourceState =
    result.windowed === true || (result.skipped ?? 0) > 0 ? 'degraded' : 'healthy';
  const nowMs = now();
  // A malformed store row must never take the whole inbox down.
  const candidates = result.requests.filter(r =>
    r !== null && typeof r === 'object' &&
    (r.type === 'question' || r.type === 'approval') && (r.status === 'pending' || r.status === 'sent'));
  const undelivered = requestUndeliveredItems(result.requests, nowMs);
  if (candidates.length === 0 && undelivered.length === 0) {
    return { report: { state, pending: pendingCount(state, 0) }, items: [] };
  }
  const ttlMs = ttlOverride ?? requestTtlMs();
  const items = candidates.map((r): Omit<UnifiedInboxItem, 'priority'> => {
    const sent = r.status === 'sent';
    const start = commsRequestAgeStartMs(r);
    const timed = Number.isFinite(start);
    const sendFailures = pendingSendFailures(r);
    const act = ['phm comms status'];
    const proposalId = r.meta?.['proposalId'];
    if (typeof proposalId === 'string' && PROPOSAL_ID.test(proposalId)) act.push(`phm inbox show ${proposalId}`);
    return {
      id: `requests:${r.id}`,
      source: 'requests',
      kind: 'comms-request',
      severity: sent ? 'warn' : 'info',
      // Until Mason answers or it expires, a sent request holds the question slot.
      blocking: sent,
      title: oneLine(r.text, TITLE_MAX) || `comms ${r.type} ${r.id.slice(0, 8)}`,
      // A pending request the transport keeps rejecting is not merely queued:
      // `noteSendFailure` counts each rejection and expires it at the dispatch
      // budget, so the live count lists beside 'queued' — a 'sent' row's count
      // is resolved history and never shows (pendingSendFailures gates on
      // status 'pending').
      detail: cap(`${r.type} · ${r.kind} · ${sent ? 'awaiting reply' : 'queued'}` +
        (sendFailures > 0 ? ` · send failed ${sendFailures} ${sendFailures === 1 ? 'time' : 'times'}` : '') +
        (r.options.length > 0 ? ` · ${r.options.length} option${r.options.length === 1 ? '' : 's'}` : '') +
        (timed ? ` · waiting ${plainAge(nowMs - start)}` : ''), DETAIL_MAX),
      since: timed ? new Date(start).toISOString() : null,
      expiresAt: timed ? new Date(start + ttlMs).toISOString() : null,
      act,
    };
  });
  return { report: { state, pending: pendingCount(state, items.length + undelivered.length) },
    items: [...items, ...undelivered] };
}

/**
 * Pending team approvals — access requests and consequential handoffs only
 * an owner/admin can decide — from the same `readTeamApprovals` section
 * `phm approvals` and the desktop Approvals panel project, scoped to
 * DEFAULT_TEAM like the bare command. The requested action is held until
 * `phm team approve|deny` records the decision, so each lists as a blocking
 * warn with the projection's own approve command first and the matching deny
 * command second. The item carries no timestamp, so `since`/`expiresAt` stay
 * null — unknown, never invented. A throwing or refused read reports
 * 'unavailable', never an empty approvals list passed off as fact.
 */
function teamApprovalItems(read: NonNullable<UnifiedInboxOptions['readTeamApprovals']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let section: ReturnType<typeof readTeamApprovals>;
  try { section = read(DEFAULT_TEAM); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (section.state !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = section.items.map((approval: TeamApprovalItem): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `team-approvals:${approval.id}`,
    source: 'team-approvals',
    kind: 'team-approval',
    severity: 'warn',
    // The access request or handoff stays held until an owner/admin decides.
    blocking: true,
    title: oneLine(approval.summary, TITLE_MAX) || `team approval ${approval.id}`,
    detail: oneLine(`from ${approval.requestedBy}${approval.note ? ` · "${approval.note}"` : ''}`, DETAIL_MAX) || null,
    since: null,
    expiresAt: null,
    act: [approval.command, `phm team deny ${approval.id} --team ${DEFAULT_TEAM}`, 'phm approvals'],
  }));
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * Pending inbox proposals — proposed outward actions that never auto-apply —
 * from the same `readPendingProposals` section `phm approvals` and the
 * desktop Approvals panel project. Each lists as info: a review backlog, not
 * an urgent decision. `phm inbox show` reviews first, then approve and
 * reject; a partial capture can be denied but never approved, so its acts
 * drop `approve`. A proposal id that fails the inbox-show shape guard keeps
 * only the bare `phm inbox` list link rather than a command that cannot
 * run. `since` is the proposal's real createdAt — null when it does not
 * parse, never invented; `expiresAt` stays null. An 'ok' read whose coverage
 * was truncated, or an 'unavailable' read that still returned items, reports
 * 'degraded': the items found are real and list while the missing remainder
 * is honestly unknown — never an empty list passed off as fact.
 */
function proposalItems(read: NonNullable<UnifiedInboxOptions['readInboxProposals']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let section: ReturnType<typeof readPendingProposals>;
  try { section = read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const items = section.items.map((proposal: ProposalApprovalItem): Omit<UnifiedInboxItem, 'priority'> => {
    const idOk = PROPOSAL_ID.test(proposal.id);
    const act = idOk
      ? [`phm inbox show ${proposal.id}`,
        ...(proposal.partial ? [] : [`phm inbox approve ${proposal.id}`]),
        `phm inbox reject ${proposal.id}`]
      : ['phm inbox'];
    const created = typeof proposal.createdAt === 'string' ? Date.parse(proposal.createdAt) : Number.NaN;
    return {
      id: `proposals:${proposal.id}`,
      source: 'proposals',
      kind: 'inbox-proposal',
      severity: 'info',
      blocking: false,
      title: oneLine(proposal.title, TITLE_MAX) || `inbox proposal ${proposal.id}`,
      detail: oneLine(`${proposal.kind} proposal${proposal.partial ? ' · partial capture' : ''}` +
        (proposal.detail === null ? '' : ` — ${proposal.detail}`), DETAIL_MAX) || null,
      since: Number.isFinite(created) ? proposal.createdAt : null,
      expiresAt: null,
      act,
    };
  });
  const state: UnifiedInboxSourceState = section.state !== 'ok'
    ? (items.length > 0 ? 'degraded' : 'unavailable')
    : section.truncated ? 'degraded' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * Packages staged under `~/.ashlr-runs/staged` awaiting Security review —
 * the same `readStagedPins` section `phm approvals` and the desktop
 * Approvals panel project. Each staged entry lists once as a blocking
 * warn `staged-pin`: the package is held at the Security gate until the
 * pin review lands — the same held-until-decided shape the team-approvals
 * and drafts items carry. `since` is the entry's real staged time (the
 * projection's mtime ISO), null when it cannot be read as a time —
 * unknown stays unknown, never invented; `expiresAt` stays null: a staged
 * package waits for the pin review, never a guessed deadline. The file
 * count is the projection's own bounded walk — a floor when it
 * truncated, said so in the detail. A missing staged root reads as an
 * honest empty list; an unreadable one reports 'unavailable', never an
 * empty queue passed off as fact. Act: `phm approvals` — the projection
 * that owns the queue; the pin itself stays Security's.
 */
function stagedPinItems(read: NonNullable<UnifiedInboxOptions['readStagedPins']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let section: ReturnType<typeof readStagedPins>;
  try { section = read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (section.state !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = section.items.map((pin: StagedPinItem): Omit<UnifiedInboxItem, 'priority'> => {
    const staged = typeof pin.stagedAt === 'string' ? Date.parse(pin.stagedAt) : Number.NaN;
    return {
      id: `pins:${pin.name}`,
      source: 'pins',
      kind: 'staged-pin',
      severity: 'warn',
      // The staged package is held at the Security gate until pinned.
      blocking: true,
      title: oneLine(`Staged pin ${pin.name}`, TITLE_MAX),
      detail: oneLine(`${pin.filesTouched}${pin.truncated ? '+' : ''} files under ~/.ashlr-runs/staged — awaiting Security pin`, DETAIL_MAX) || null,
      since: Number.isFinite(staged) ? pin.stagedAt : null,
      expiresAt: null,
      act: ['phm approvals'],
    };
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * Mason's explicit holds — `$ASHLR_HOME/holds.json`, the same `readHolds`
 * section `phm approvals` projects: `{"holds":[{"id","title","detail?",
 * "since?","resolvedAt?"}]}`, each listed until it carries `resolvedAt`
 * or is removed. This is the owner's own hand-maintained hold list —
 * advisory, not the mechanically enforced repo-hold store the
 * fleet-held source reads (`~/.ashlr/authority/holds.json`) — so an agent
 * that never opens `phm approvals` would work blind to what the owner
 * said not to touch. Each open hold lists once as a warn
 * `explicit-hold` naming its title; `since` is the hold's own stamp when
 * it parses as a time — unknown stays null — and `expiresAt` null: a
 * hold stands until resolved, never a guessed deadline. A missing file
 * is an honest empty list; an unreadable or malformed one reports
 * 'unavailable', never an empty hold list passed off as fact. Act:
 * `phm approvals`.
 */
function holdItems(read: NonNullable<UnifiedInboxOptions['readHolds']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let section: ReturnType<typeof readHolds>;
  try { section = read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (section.state !== 'ok') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = section.items.map((hold: HoldItem): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `holds:${hold.id}`,
    source: 'holds',
    kind: 'explicit-hold',
    severity: 'warn',
    // A standing owner constraint — awareness, not a pending decision.
    blocking: false,
    title: oneLine(`On hold: ${hold.title}`, TITLE_MAX) || `Hold ${hold.id}`,
    detail: hold.detail === null ? null : oneLine(hold.detail, DETAIL_MAX) || null,
    since: hold.since !== null && Number.isFinite(Date.parse(hold.since)) ? hold.since : null,
    expiresAt: null,
    act: ['phm approvals'],
  }));
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * Slack requests whose local bus append failed — a pending-comms class
 * no other source can see. `readSlackJournal` is the same bounded journal
 * read `phm fleet slack-trace` and `phm channels slack status` project, so
 * this source can never disagree with them: the trace's `bus-failed` outcome
 * is exactly an `ingested` row whose `bus` field is `'failed'` — send
 * receipts only bind reply evidence for the other outcomes, which this
 * source never lists. Such a row is an authenticated, validated Slack event
 * whose bus append never landed: there is no bus envelope for the bus or
 * conversations sources to list, no owner-thread record (`noteUnifiedOwner`
 * runs only on durable ingest) and no claim — the journal is the only
 * durable evidence, so each row lists as a warn with the per-request trace
 * and bridge-status deep links. Posted, duplicate, legacy (`bus` absent)
 * and ignored rows either have a durable envelope another source already
 * covers or cannot be proven pending. Rows carry ids and timestamps only
 * (channel, thread and message ts — the same fields the trace requires
 * before it will emit a row), never text; `since` is the journal receive
 * time and `expiresAt` stays null — the request is lost until re-ingested,
 * never a guessed deadline. Repeated failed ingests of the same Slack
 * message (an outage retrying) collapse to the newest row — one pending
 * thing, one item. Source state is the journal read's own (`ok`, `missing`,
 * `degraded`), never fabricated; an `ok` read whose bounded projection
 * omitted valid stored rows (`projectionOmitted`) also reports 'degraded' —
 * the pending count is then a floor over the retained window, not the whole
 * journal. A throwing read reports 'unavailable', never an empty list
 * passed off as fact.
 */
function slackItems(read: NonNullable<UnifiedInboxOptions['readSlackJournal']>,
  options: UnifiedInboxOptions, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let journal: SlackJournalRead;
  try {
    journal = read({ ...(options.runsDir !== undefined ? { runsDir: options.runsDir } : {}), limit: 4096 });
  } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = journal.state === 'ok'
    ? (journal.projectionOmitted === true ? 'degraded' : 'healthy')
    : journal.state === 'missing' ? 'missing' : 'degraded';
  const nowMs = now();
  const latest = new Map<string, SlackObservation>();
  for (const entry of journal.entries) {
    // The same row filter traceSlackRequests applies before it will emit a
    // row: ingested events carrying all three Slack ids, then the failed
    // bus outcome the trace reports as 'bus-failed'.
    if (entry.decision !== 'ingested' || entry.bus !== 'failed') continue;
    if (!entry.channelId || !entry.messageTs || !entry.threadTs) continue;
    const key = `${entry.channelId}:${entry.messageTs}`;
    const prev = latest.get(key);
    if (prev === undefined || entry.at > prev.at) latest.set(key, entry);
  }
  const items = [...latest.values()].map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const atMs = Date.parse(entry.at);
    const timed = Number.isFinite(atMs);
    return {
      id: `slack:${entry.channelId}:${entry.messageTs}`,
      source: 'slack',
      kind: 'slack-request',
      // A received request that never reached any agent surface is a
      // recorded delivery failure — agent work to investigate, never
      // Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: 'Slack request failed bus ingress',
      detail: oneLine(`channel ${entry.channelId} · thread ${entry.threadTs} · message ${entry.messageTs}` +
        (timed ? ` · waiting ${plainAge(nowMs - atMs)}` : ''), DETAIL_MAX) || null,
      since: timed ? new Date(atMs).toISOString() : null,
      expiresAt: null,
      // The journal already shape-checks these ids on read; re-check before
      // embedding them in a command so a seam or future row shape can never
      // widen the act into something unsafe — fall back to the bare reads.
      act: isSlackChannelId(entry.channelId) && isSlackTs(entry.threadTs) && isSlackTs(entry.messageTs)
        ? [
          `phm fleet slack-trace --channel ${entry.channelId} --thread ${entry.threadTs} --message ${entry.messageTs} --json`,
          'phm channels slack status --json',
        ]
        : ['phm fleet slack-trace --json', 'phm channels slack status --json'],
    };
  });
  return { report: { state, pending: items.length }, items };
}

/**
 * Outbound Slack sends still unconfirmed — send-store receipts the transport
 * journaled as `attempted` and never proved. `readSlackSendReceipts` is the
 * same bounded send-store read `phm channels slack status` counts as
 * `uncertainSends` and `phm fleet slack-trace` binds reply evidence from, so
 * this source can never disagree with them: an `attempted` receipt is a post
 * whose outcome the transport could not prove — the intent row is kept
 * precisely so a later pass reconciles by history scan instead of risking a
 * duplicate post, and until that reconciliation lands the recipient may
 * never have seen the message. Every other surface reports only the count;
 * each unconfirmed send lists here as a warn with its channel/thread
 * coordinates — ids only, never text. Receipts keep no attempt timestamp
 * (the store records delivery intent and an expiry bound, not when the send
 * was first tried), so `since`/`expiresAt` stay null: the send waits until
 * reconciled, never a guessed deadline. Reconciliation is agent work — a
 * bounded `phm channels slack run` pass re-drives the delivery, which scans
 * channel history for the recorded client id and marks the receipt `sent`
 * without reposting — so items stay non-blocking. `sent` receipts are proved
 * deliveries and never list; identical unkeyed seam rows collapse to one
 * item. Source state is the read's own (`ok`, `missing`, `degraded`), never
 * fabricated; a throwing read reports 'unavailable', never an empty list
 * passed off as fact.
 */
function slackSendItems(read: NonNullable<UnifiedInboxOptions['readSlackSends']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let sends: SlackSendReceiptRead;
  try { sends = read({}); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = sends.state === 'ok' ? 'healthy'
    : sends.state === 'missing' ? 'missing' : 'degraded';
  // The reader always sets the store key; a seam row without one still lists
  // under a content hash so indistinguishable unkeyed evidence collapses.
  const attempted = new Map<string, { itemId: string; receipt: SentReceipt }>();
  for (const receipt of sends.receipts) {
    if (receipt.state !== 'attempted') continue;
    const itemId = receipt.key ?? createHash('sha256')
      .update(JSON.stringify([receipt.channel, receipt.thread ?? null, receipt.state])).digest('hex');
    if (!attempted.has(itemId)) attempted.set(itemId, { itemId, receipt });
  }
  const items = [...attempted.values()].map(({ itemId, receipt }): Omit<UnifiedInboxItem, 'priority'> => {
    // The reader shape-checks channel and thread on the way in; re-check
    // before embedding them in a command so a seam or future row shape can
    // never widen the act into something unsafe — fall back to the bare reads.
    const channelOk = isSlackChannelId(receipt.channel);
    const threadOk = receipt.thread !== undefined && isSlackTs(receipt.thread);
    return {
      id: `slack-sends:${itemId}`,
      source: 'slack-sends',
      kind: 'slack-send-unconfirmed',
      // An outbound send whose delivery is unproven may be a reply the
      // recipient never saw — agent work to reconcile, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: 'Slack send unconfirmed',
      detail: oneLine(`channel ${receipt.channel}` + (threadOk ? ` · thread ${receipt.thread}` : ''), DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: [
        'phm channels slack status --json',
        channelOk
          ? `phm fleet slack-trace --channel ${receipt.channel}${threadOk ? ` --thread ${receipt.thread}` : ''} --json`
          : 'phm fleet slack-trace --json',
        'phm channels slack run --seconds 60 --json',
      ],
    };
  });
  return { report: { state, pending: items.length }, items };
}

/**
 * Slack requests whose Leader reply the send-store binding cannot prove —
 * the per-request verdicts `phm fleet slack-trace` reports, which until now
 * no pending-work surface itemized. `slack` lists only bus-append failures,
 * `slack-sends` only attempted outbound receipts, `leader-network` only the
 * route journal's own intent flags and `channel-health` only an aggregate
 * unanswered count, so an agent had to already know to run the trace verb
 * and filter its rows to learn WHICH requests lack reply proof — and when
 * `network-state.json` is missing or unreadable the leader-network source
 * goes dark while the journal-plus-receipts binding still proves the
 * verdicts. The same `readSlackRequestTrace` the trace verb serves joins
 * the bounded journal and send-store reads through `bindSlackReplies`, so
 * this source and that verb can never disagree: a journaled request that
 * carries a reply identity (the `requestId` the journal writes only for a
 * positive Leader route) whose exact reply key has no `sent` receipt lists
 * as warn `slack-reply-unanswered`; one whose reply key is only
 * `attempted` or whose stored evidence is inconsistent lists as warn
 * `slack-reply-uncertain`. Rows without a reply identity — peer-path
 * messages, legacy rows, requests never routed to the Leader — stay
 * `unverified` in the trace and never list: they cannot be certified
 * unanswered and the peer path owes no leader reply; `bus-failed` rows
 * stay with the `slack` source and `answered` rows are proved deliveries.
 * The route journal and this binding are independent evidence — a reply
 * the send store later reconciles to `sent` reads answered here even
 * while the route journal's `attempted` flag still stands. Items carry
 * channel, thread and message ts only — never text — `since` the journal
 * receive time and `expiresAt` null: the request waits for a proven reply
 * or a reconcile, never a guessed deadline; repeated journal rows of one
 * message collapse to the newest. Source state mirrors the trace's own
 * reads — either store `degraded`, or an `ok` journal read whose bounded
 * projection omitted valid stored rows, reports 'degraded' since pending
 * is then a floor over the retained window; both stores `missing` reports
 * 'missing'; a throwing seam reports 'unavailable' — never an empty list
 * passed off as fact. Act: `phm fleet slack-trace`, `phm leader inbox`,
 * `phm channels slack status`.
 */
function slackReplyItems(read: NonNullable<UnifiedInboxOptions['readSlackReplies']>,
  options: UnifiedInboxOptions, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const nowMs = now();
  let trace: SlackRequestTraceRead;
  try {
    trace = read({
      ...(options.runsDir !== undefined ? { runsDir: options.runsDir } : {}),
      now: () => new Date(nowMs),
    });
  } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState =
    trace.sources.journal === 'degraded' || trace.sources.sends === 'degraded' || trace.journalProjectionOmitted === true ? 'degraded'
    : trace.sources.journal === 'missing' && trace.sources.sends === 'missing' ? 'missing'
    : 'healthy';
  // Collapse every row of one message to its newest verdict first — the
  // trace can emit repeated rows for a re-observed message, and only the
  // latest binding state is current — then keep the verdicts this source
  // owns: 'unanswered' — no stored send for the reply key — and
  // 'uncertain' carrying a proven reply identity — an attempted send or
  // inconsistent stored evidence. 'bus-failed' stays with the slack
  // source, 'answered' is proved, and 'uncertain' rows marked 'unverified'
  // have no reply identity to certify against.
  const latest = new Map<string, SlackTraceRow>();
  for (const row of trace.rows) {
    const key = `${row.channelId}:${row.messageTs}`;
    const prev = latest.get(key);
    if (prev === undefined || row.at > prev.at) latest.set(key, row);
  }
  const open = [...latest.values()].filter((row) =>
    row.outcome === 'unanswered' || (row.outcome === 'uncertain' && row.evidence !== 'unverified'));
  const items = open.map((row): Omit<UnifiedInboxItem, 'priority'> => {
    const unanswered = row.outcome === 'unanswered';
    const atMs = Date.parse(row.at);
    const timed = Number.isFinite(atMs);
    // The reader shape-checks these ids on the way in; re-check before
    // embedding them in a command so a seam or future row shape can never
    // widen the act into something unsafe — fall back to the bare reads.
    const scoped = isSlackChannelId(row.channelId) && isSlackTs(row.threadTs) && isSlackTs(row.messageTs);
    return {
      id: `slack-replies:${row.channelId}:${row.messageTs}`,
      source: 'slack-replies',
      kind: unanswered ? 'slack-reply-unanswered' : 'slack-reply-uncertain',
      // A leader-routed request with no proven reply — or reply evidence
      // that cannot prove one — is agent work to answer or reconcile,
      // never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: unanswered ? 'Slack request unanswered' : 'Slack reply uncertain',
      detail: oneLine(
        `leader-routed · channel ${row.channelId} · thread ${row.threadTs} · message ${row.messageTs}` +
        (unanswered ? ' · no sent reply receipt' : ' · reply delivery unproven — attempted send or inconsistent evidence') +
        (timed ? ` · waiting ${plainAge(nowMs - atMs)}` : ''),
        DETAIL_MAX) || null,
      since: timed ? new Date(atMs).toISOString() : null,
      expiresAt: null,
      act: [
        ...(scoped
          ? [`phm fleet slack-trace --channel ${row.channelId} --thread ${row.threadTs} --message ${row.messageTs} --json`]
          : ['phm fleet slack-trace --json']),
        'phm leader inbox --json',
        'phm channels slack status --json',
      ],
    };
  });
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * Adverse outcomes the Slack bridge's outbound observation journal recorded
 * in the trailing day — `<runs>/slack-bridge/outbound.jsonl`, the same
 * bounded append-only journal `recordSlackOutbound` writes one metadata-only
 * row per `deliverSlackEnvelope` outcome ({at, kind:'delivery', status:
 * 'sent'|'duplicate'|'uncertain'|'refused', reason?, topic?, envelopeId?})
 * and per claim-notice pass the run tick executed ({at, kind:'notice-pass',
 * status, reason?, planned?, sent?, failed?, skipped?}). Until now the only
 * durable consumer was `phm improve`'s recurrence-gated backlog fold — a
 * send the transport refused or could not prove, and a notice pass that
 * keeps halting on an unreadable board or ledger, had NO pending-work
 * surface: `slack` lists inbound bus-append failures, `slack-sends` only
 * send-store `attempted` receipts (a refusal that never reached the store
 * leaves none), `slack-replies` only per-request reply verdicts, and the
 * claim tick's health projection dies with the session. Each adverse class
 * folds into one warn item per cell — delivery cells keyed by
 * (status, reason, topic), pass cells by (status, reason) — carrying the
 * outcome count, the distinct event count (a re-driven send re-journals
 * under the same envelope id, so retries collapse like the improve fold's
 * event identity), the recorded reason and topic as bounded scrubbed text
 * and the first/last seen ages; pass cells add the summed planned/sent/
 * failed/skipped tallies. Proved outcomes — 'sent'/'duplicate' deliveries,
 * 'dry-run' passes and 'completed' passes with failed = 0 — are context,
 * never items, matching the backlog fold's healthy-row rule (the
 * classification mirrors `slackOutboundRowKind` in
 * improve/slack-outbound-backlog.ts, which the comms layer cannot import
 * without inverting the improve→comms dependency direction). Only the
 * trailing SLACK_OUTBOUND_WINDOW_MS lists: the journal's ~192 KiB retention
 * already bounds history, older adverse rows are resolved-or-recurring
 * evidence the improve fold owns as pattern backlog, and a condition still
 * failing keeps landing fresh rows so it never ages out while it persists.
 * Rows past a 60 s future-skew allowance are ignored like every sibling
 * fold. `since` is the cell's newest adverse row — when the item was last
 * confirmed pending — `expiresAt` null: an unproven or refused send and a
 * halted pass wait for a reconcile, a re-drive or a healed store, never a
 * guessed deadline; items stay non-blocking agent work. Item ids hash the
 * cell identity (never counts or timestamps) so a refresh re-derives the
 * same ids. The journal `topic` is the envelope's bus `to` label — an
 * agent, group or topic address the config map binds, not a provable bus
 * topic or channel citation — so items carry no `jobIds`/`channels`/
 * `topics` fields, only the scrubbed label in `detail`. Source state is
 * the read's own: `ok` reports 'healthy' unless `projectionOmitted` or a
 * nonzero `skipped` damaged-row count makes coverage a floor ('degraded'),
 * 'missing' a verified-absent journal, 'degraded' the read's own partial
 * state, and a throwing seam 'unavailable' with pending null — never an
 * empty list passed off as fact. Act: `phm channels slack status`,
 * `phm channels slack run --seconds 60` (the bounded pass that re-drives
 * deliveries and reconciles uncertain sends by history scan) and
 * `phm fleet claim-notices --dry-run` for pass cells.
 */
const SLACK_OUTBOUND_WINDOW_MS = 24 * 3_600_000;
const SLACK_OUTBOUND_FUTURE_SKEW_MS = 60_000;
const SLACK_OUTBOUND_CELL_KIND = {
  'delivery-uncertain': 'slack-send-uncertain',
  'delivery-refused': 'slack-send-refused',
  'notice-pass-halted': 'slack-notice-halted',
  'notice-pass-degraded': 'slack-notice-degraded',
} as const;
type SlackOutboundCellKind = keyof typeof SLACK_OUTBOUND_CELL_KIND;
const SLACK_OUTBOUND_CELL_TITLE: Record<SlackOutboundCellKind, string> = {
  'delivery-uncertain': 'Slack send outcome unconfirmed',
  'delivery-refused': 'Slack sends refused',
  'notice-pass-halted': 'Slack claim-notice pass halted',
  'notice-pass-degraded': 'Slack claim-notice pass degraded',
};
/** Pass statuses that mean the pass never ran its plan — halts and throws. */
const SLACK_OUTBOUND_HALTED_PASS: ReadonlySet<string> = new Set([
  'board-unavailable', 'ledger-unavailable', 'bindings-unavailable', 'prev-unavailable', 'error',
]);
/** Quoted reason/topic text: scrubbed, flattened, capped — the same bounds the improve fold applies. */
const SLACK_OUTBOUND_REASON_MAX = 80;
const SLACK_OUTBOUND_TOPIC_MAX = 60;

const slackOutboundClean = (value: string | undefined, max: number): string | null => {
  if (value === undefined) return null;
  const cleaned = scrubSecrets(value).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned.slice(0, max);
};

/**
 * Classify one validated journal row into its adverse cell kind, or null
 * for context rows (proved deliveries and clean passes) — the same verdict
 * `slackOutboundRowKind` in improve/slack-outbound-backlog.ts applies,
 * restated here because comms cannot import improve.
 */
function slackOutboundRowKind(entry: SlackOutboundRow): SlackOutboundCellKind | null {
  if (entry.kind === 'delivery') {
    if (entry.status === 'uncertain') return 'delivery-uncertain';
    if (entry.status === 'refused') return 'delivery-refused';
    return null;
  }
  if (SLACK_OUTBOUND_HALTED_PASS.has(entry.status)) return 'notice-pass-halted';
  if (entry.status === 'completed' && (entry.failed ?? 0) > 0) return 'notice-pass-degraded';
  return null;
}

interface SlackOutboundCell {
  kind: SlackOutboundCellKind;
  /** Journal row status — 'uncertain'/'refused' or the pass status. */
  status: string;
  reasonKey: string;
  reasonText: string | null;
  /** Sanitized bus label for delivery cells; null on pass cells. */
  topic: string | null;
  rows: number;
  events: Set<string>;
  planned: number | null;
  sent: number | null;
  failed: number | null;
  skipped: number | null;
  firstMs: number;
  lastMs: number;
}

function slackOutboundItems(read: NonNullable<UnifiedInboxOptions['readSlackOutbound']>,
  options: UnifiedInboxOptions, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let journal: SlackOutboundRead;
  try {
    journal = read({ ...(options.runsDir !== undefined ? { runsDir: options.runsDir } : {}), limit: 4096 });
  } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = journal.state === 'ok'
    ? (journal.projectionOmitted === true || (journal.skipped ?? 0) > 0 ? 'degraded' : 'healthy')
    : journal.state === 'missing' ? 'missing' : 'degraded';
  const nowMs = now();
  const cells = new Map<string, SlackOutboundCell>();
  for (const entry of journal.entries) {
    const atMs = Date.parse(entry.at);
    if (!Number.isFinite(atMs)) continue;
    if (atMs < nowMs - SLACK_OUTBOUND_WINDOW_MS || atMs > nowMs + SLACK_OUTBOUND_FUTURE_SKEW_MS) continue;
    const kind = slackOutboundRowKind(entry);
    if (kind === null) continue;
    const reasonText = slackOutboundClean(entry.reason, SLACK_OUTBOUND_REASON_MAX);
    const reasonKey = (reasonText ?? 'unrecorded').toLowerCase();
    const topic = entry.kind === 'delivery'
      ? (slackOutboundClean(entry.topic, SLACK_OUTBOUND_TOPIC_MAX) ?? 'unknown')
      : null;
    const key = `${kind} ${entry.status} ${reasonKey} ${topic ?? ''}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = {
        kind, status: entry.status, reasonKey, reasonText, topic,
        rows: 0, events: new Set(),
        planned: null, sent: null, failed: null, skipped: null,
        firstMs: atMs, lastMs: atMs,
      };
      cells.set(key, cell);
    }
    cell.rows += 1;
    // A re-driven send re-journals under the same envelope id — collapse
    // retries to one event like the improve fold; id-less rows and every
    // pass row are their own event.
    cell.events.add(entry.kind === 'delivery' ? `delivery|${entry.envelopeId ?? entry.at}` : `notice-pass|${entry.at}`);
    cell.firstMs = Math.min(cell.firstMs, atMs);
    cell.lastMs = Math.max(cell.lastMs, atMs);
    if (entry.kind === 'notice-pass') {
      const add = (slot: 'planned' | 'sent' | 'failed' | 'skipped', value: number | undefined): void => {
        if (value === undefined) return;
        cell[slot] = (cell[slot] ?? 0) + value;
      };
      add('planned', entry.planned);
      add('sent', entry.sent);
      add('failed', entry.failed);
      add('skipped', entry.skipped);
    }
  }
  const ordered = [...cells.entries()].sort((a, b) =>
    b[1].lastMs - a[1].lastMs || b[1].rows - a[1].rows || a[0].localeCompare(b[0]));
  const items = ordered.map(([key, cell]): Omit<UnifiedInboxItem, 'priority'> => {
    const inboxKind = SLACK_OUTBOUND_CELL_KIND[cell.kind];
    const isPass = cell.kind === 'notice-pass-halted' || cell.kind === 'notice-pass-degraded';
    const tallies = isPass
      ? (['planned', 'sent', 'failed', 'skipped'] as const)
        .filter((slot) => cell[slot] !== null)
        .map((slot) => `${slot} ${cell[slot]}`).join(' · ')
      : '';
    const detail = isPass
      ? oneLine(
        `${cell.rows} claim-notice pass${cell.rows === 1 ? '' : 'es'} · ${cell.status}` +
        ` · reason ${cell.reasonText ?? 'unrecorded'}` +
        (tallies === '' ? '' : ` · ${tallies}`) +
        ` · last ${plainAge(nowMs - cell.lastMs)} ago · first ${plainAge(nowMs - cell.firstMs)} ago`,
        DETAIL_MAX) || null
      : oneLine(
        `${cell.rows} ${cell.status} outcome${cell.rows === 1 ? '' : 's'} across ${cell.events.size} distinct send${cell.events.size === 1 ? '' : 's'}` +
        ` · topic ${cell.topic ?? 'unknown'} · reason ${cell.reasonText ?? 'unrecorded'}` +
        ` · last ${plainAge(nowMs - cell.lastMs)} ago · first ${plainAge(nowMs - cell.firstMs)} ago`,
        DETAIL_MAX) || null;
    return {
      id: `slack-outbound:${inboxKind}:${createHash('sha256').update(key).digest('hex').slice(0, 24)}`,
      source: 'slack-outbound',
      kind: inboxKind,
      // An unproven or refused send, or a notice pass that cannot run its
      // plan, is agent work to reconcile, re-drive or heal — never
      // Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: SLACK_OUTBOUND_CELL_TITLE[cell.kind],
      detail,
      since: new Date(cell.lastMs).toISOString(),
      expiresAt: null,
      act: isPass
        ? ['phm fleet claim-notices --dry-run --json', 'phm channels slack status --json']
        : ['phm channels slack status --json', 'phm channels slack run --seconds 60 --json', 'phm fleet slack-trace --json'],
    };
  });
  return { report: { state, pending: items.length }, items };
}

/**
 * Leader-thread messages whose Telegram delivery the drain can no longer
 * finish — `failed` after its retries, or `pending` past the 72 h offer
 * window — from `readLeaderThreadUndelivered`, the read-only scan of the
 * same thread log and delivery index `drainLeaderThread` drains (every
 * listing path syncs memos first — a write — so the inbox reads the store
 * directly). A stuck delivery means Mason may never have seen a memo,
 * question, update or reply on his phone, and until now the only surfaces
 * were the comms cycle's one-line outcome for the newest memo and the Verse
 * thread — `phm comms inbox`, the API and `fleet_comms_inbox` had no way to
 * list the backlog. Each lists as a warn naming the message kind and state
 * with a text snippet — the stored text is already scrubbed and `oneLine`
 * re-scrubs — `since` the message's recorded post time and `expiresAt` null:
 * a failed send waits for a decision, never a guessed deadline. Items are
 * agent work — reposting the content through a proven channel or letting the
 * next memo carry it — never Mason-blocking. `missing` is a verified-absent
 * thread; `degraded`/`unavailable` pass the read's own state through, never
 * an empty list passed off as fact; a throwing seam reports 'unavailable'.
 */
function leaderDeliveryItems(read: NonNullable<UnifiedInboxOptions['readLeaderUndelivered']>, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: LeaderThreadUndeliveredRead;
  try { result = read({ now: () => now() }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = result.status === 'ok' ? 'healthy' : result.status;
  const items = result.items.map((entry): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `leader-delivery:${entry.id}`,
    source: 'leader-delivery',
    kind: 'leader-message-undelivered',
    // A Leader message Mason never got on Telegram is agent work to surface
    // another way — warn, never blocking.
    severity: 'warn',
    blocking: false,
    title: oneLine(`Leader ${entry.kind} Telegram delivery ${entry.telegram === 'failed' ? 'failed' : 'stalled'}`, TITLE_MAX),
    detail: oneLine(
      `${entry.channel} · Telegram ${entry.telegram === 'failed'
        ? `failed after ${entry.attempts} send attempt${entry.attempts === 1 ? '' : 's'}`
        : 'pending past the 72 h drain window — the comms drain no longer offers it'}` +
      ` · "${oneLine(entry.text, 120)}"`,
      DETAIL_MAX) || null,
    since: entry.at,
    expiresAt: null,
    act: [
      'phm channels --json',
      'phm comms cycle',
      'phm comms send-owner --text "<same message text>"',
    ],
  }));
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The leader network's durable route/digest state — `<runsDir>/leader/
 * network-state.json` — read through `readLeaderNetworkState`, the same
 * bounded anchored read `readRouteReplyFacts` applies, never the locking
 * `pending()` recovery pass. Until now the only surface was
 * `hasPendingLeaderNetwork`'s boolean inside the comms wake: an agent could
 * not tell WHAT the leader owes, and three recorded states had no read at
 * all. Each verified owner request fully ingested for the leader (inbox and
 * bus legs proven, no delivered or attempted reply) lists as a warn
 * `leader-request` — the leader's own pending queue, which the owner-thread
 * awaiting mark cannot see because network replies record to
 * MASON-OUTBOX.md, never the thread store; a reply recorded whose delivery
 * failed non-ambiguously stays in that same pending queue (the network
 * retries it), so the item's detail says "awaiting retry", never
 * "awaiting reply". A leader-bound route missing its
 * inbox append or bus mirror — or any route whose bus publish never landed —
 * lists as `leader-request-incomplete`: the request provably did not reach
 * every store the leader reads, and a non-slack inbox leg is never retried.
 * A reply whose delivery attempt ended ambiguous (`attempted` without
 * `delivered`) lists as `leader-reply-unconfirmed`: `pending()` and `reply()`
 * both exclude it forever — "reconcile before retry" — so the owner may
 * never have seen the answer and nothing else reports it. A digest in the
 * same state lists as `leader-digest-unconfirmed`. Items name channel,
 * routing label, timestamps and job citations only — owner recipient ids
 * and channel refs never leave the reader; request text is scrubbed by
 * `oneLine` like every other source. `missing` is a verified-absent store,
 * `unavailable` any refusal — never an empty backlog passed off as fact.
 */
function leaderNetworkItems(read: NonNullable<UnifiedInboxOptions['readLeaderNetwork']>,
  runsDir: string | undefined): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: LeaderNetworkStateRead;
  try { result = read({ runsDir: dir }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.status !== 'ok') {
    return { report: { state: result.status === 'missing' ? 'missing' : 'unavailable',
      pending: result.status === 'missing' ? 0 : null }, items: [] };
  }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const request of result.requests) {
    const via = `via ${request.channel}`;
    const jobIds = jobIdsField(request.jobIds);
    if (request.reply !== null && request.reply.attempted && !request.reply.delivered) {
      items.push({
        id: `leader-network:reply-${request.requestId}`,
        source: 'leader-network',
        kind: 'leader-reply-unconfirmed',
        // The reply may never have reached the owner and the network never
        // retries an ambiguous attempt — agent work to reconcile, never
        // Mason-blocking.
        severity: 'warn',
        blocking: false,
        title: oneLine(`Leader reply delivery unconfirmed ${via}`, TITLE_MAX),
        detail: oneLine(`reply recorded ${iso(request.reply.at)} · delivery outcome unknown — reconcile before retry`, DETAIL_MAX) || null,
        since: iso(request.reply.at),
        expiresAt: null,
        ...jobIds,
        act: ['phm leader inbox --json', 'phm comms thread'],
      });
      continue;
    }
    if (request.to === 'leader' && request.inbox && request.bus &&
        !(request.reply?.delivered ?? false) && !(request.reply?.attempted ?? false)) {
      // `pending()` still offers this route: either no reply was recorded,
      // or one was recorded whose delivery failed non-ambiguously — the
      // network retries that on the next reply pass, so it is pending
      // leader work either way, never an ambiguous send.
      const replyAt = request.reply?.at;
      items.push({
        id: `leader-network:request-${request.requestId}`,
        source: 'leader-network',
        kind: 'leader-request',
        // A verified owner request the leader has not finished answering —
        // the owner is waiting, same warn band the owner-thread source
        // applies.
        severity: 'warn',
        blocking: false,
        title: oneLine(request.text ?? '', TITLE_MAX) || `Leader request ${via} awaiting reply`,
        detail: oneLine(
          `leader network · ${via} · ` +
          (replyAt === undefined ? 'awaiting reply' : `reply recorded ${iso(replyAt)} · delivery incomplete — awaiting retry`) +
          ` · received ${iso(request.receivedAt)}`,
          DETAIL_MAX) || null,
        since: iso(request.receivedAt),
        expiresAt: null,
        ...jobIds,
        act: ['phm leader inbox --json', 'phm comms thread'],
      });
      continue;
    }
    const missingLegs = request.to === 'leader'
      ? [request.inbox ? null : 'inbox append', request.bus ? null : 'bus mirror'].filter((leg): leg is string => leg !== null)
      : request.bus ? [] : ['bus publish'];
    if (missingLegs.length === 0) continue;
    items.push({
      id: `leader-network:incomplete-${request.requestId}`,
      source: 'leader-network',
      kind: 'leader-request-incomplete',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Leader request delivery incomplete ${via}`, TITLE_MAX),
      detail: oneLine(
        `leader network · ${via}` +
        (request.to === 'leader' ? '' : ` · to ${request.to}`) +
        ` · unproven: ${missingLegs.join(', ')} · received ${iso(request.receivedAt)}`,
        DETAIL_MAX) || null,
      since: iso(request.receivedAt),
      expiresAt: null,
      ...jobIds,
      act: ['phm leader inbox --json', 'phm comms thread'],
    });
  }
  for (const digest of result.digests) {
    if (!digest.attempted || digest.sent) continue;
    items.push({
      id: `leader-network:digest-${digest.key}`,
      source: 'leader-network',
      kind: 'leader-digest-unconfirmed',
      // An away-digest whose delivery attempt ended ambiguous is never
      // retried — the owner may never have seen it; agent work, never
      // Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Leader away-digest delivery unconfirmed via ${digest.channel}`, TITLE_MAX),
      detail: oneLine(
        `leader network · via ${digest.channel}` +
        (digest.day === null ? '' : ` · day ${digest.day}`) +
        ` · recorded ${iso(digest.at)} · delivery outcome unknown — reconcile before retry`,
        DETAIL_MAX) || null,
      since: iso(digest.at),
      expiresAt: null,
      act: ['phm leader inbox --json'],
    });
  }
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * Leader replies to Mason still owed a proven iMessage delivery — the send
 * ledger `<imessageStateDir>/leader-sent.jsonl` `sendLeaderReplies` appends,
 * read through `readLeaderRepliesLedger`'s last-status-per-hash fold (the
 * same fold `readClaimed` applies, so the projection can never disagree with
 * what the next pass does). A `failed` last row lists as warn
 * `leader-reply-failed` — the send provably did not land and the next live
 * `phm imessage replies` pass retries it; a stale `pending` last row lists
 * as warn `leader-reply-orphaned` — the process died between claim and
 * outcome, `readClaimed` counts it as sent forever, and no pass ever retries
 * it. Fresh pending rows may be in flight and never list; `sent`/`baseline`
 * are resolved. Each item names the reply through the bounded outbox read
 * the sender uses — a scrubbed snippet and outbox stamp when the read still
 * holds the text, an honest "not in the current outbox read" when it does
 * not — `since` the first recorded attempt, `expiresAt` null. The same
 * outbox read enumerates the replies no ledger row has ever claimed — the
 * set the sender's `fresh` filter would attempt on its next live pass —
 * which list as info `leader-reply-unclaimed` items: until now a reply
 * recorded for Mason but not yet attempted left no trace anywhere, since
 * dry-run and disabled passes write nothing and no journal records the
 * wait. The reader emits `unclaimed` only under a complete ledger fold —
 * a skipped or truncated-away row could be the claim that resolves one —
 * and never under a missing ledger, where the first live pass baselines
 * every fresh reply; `unclaimedCoverage` 'partial' (a degraded journal, a
 * windowed tail or a failed read) degrades the source and leaves the set a
 * proven floor. Agent work — a pass retry or a deliberate re-post — never
 * Mason-blocking. `missing` is a verified-absent ledger, `degraded` a
 * truncated read or one with skipped damaged rows whose pending is a
 * stated lower bound, `unavailable`/a throwing seam — never an empty list
 * passed off as fact.
 */
async function leaderReplyItems(
  read: NonNullable<UnifiedInboxOptions['readLeaderReplies']>,
  options: UnifiedInboxOptions, now: () => number,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let result: LeaderRepliesLedgerRead;
  try { result = await read({ runsDir: options.runsDir, now: () => now() }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing' || result.state === 'unavailable') {
    return { report: { state: result.state, pending: pendingCount(result.state, 0) }, items: [] };
  }
  const items = result.items.map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const orphaned = entry.state === 'orphaned';
    const snippet = entry.reply ? oneLine(entry.reply.text, 120) : '';
    const where = entry.reply
      ? `${entry.reply.at !== '' ? ` · outbox ${entry.reply.at}` : ''}`
      : ' · reply text not in the current outbox read';
    return {
      id: `leader-replies:${entry.hash}`,
      source: 'leader-replies',
      kind: orphaned ? 'leader-reply-orphaned' : 'leader-reply-failed',
      // A leader reply Mason never provably received on iMessage is agent
      // work to retry or re-post — warn, never blocking.
      severity: 'warn',
      blocking: false,
      title: orphaned ? 'iMessage leader reply unconfirmed' : 'iMessage leader reply failed',
      detail: oneLine(
        (snippet !== '' ? `"${snippet}"` : 'reply text unresolved') + where +
        (orphaned
          ? ` · claimed ${entry.claimedAt ?? 'at an unrecorded time'} · no outcome ever recorded — the dedupe read counts it as sent, so no pass retries it`
          : ` · failed after ${entry.failedAttempts} recorded send attempt${entry.failedAttempts === 1 ? '' : 's'} · awaiting the next live replies pass`),
        DETAIL_MAX) || null,
      since: entry.since,
      expiresAt: null,
      act: orphaned
        ? ['phm imessage replies --json', 'phm leader replies --json', 'phm comms send-owner --text "<same reply text>"']
        : ['phm imessage replies --json', 'phm leader replies --json'],
    };
  });
  // Replies recorded for Mason that no live send pass has claimed yet —
  // info, never warn: the wait is the pipeline's own cadence, not a
  // failure, and the next pass delivers them. `since` is the newest
  // posting's own stamp through the same wall-time reader every outbox
  // projection uses; an entry whose heading recorded no time stays null —
  // unknown, never guessed.
  // `unclaimedCoverage` 'none' means no unclaimed projection ran — items a
  // seam still carries under it are contradictions, never listed.
  const unclaimedItems = (result.unclaimedCoverage === 'none' ? [] : result.unclaimed).map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const snippet = oneLine(entry.text, 120);
    return {
      id: `leader-replies:unclaimed:${entry.hash}`,
      source: 'leader-replies',
      kind: 'leader-reply-unclaimed',
      severity: 'info',
      blocking: false,
      title: 'iMessage leader reply awaiting first send',
      detail: oneLine(
        (snippet !== '' ? `"${snippet}"` : 'reply text unresolved') +
        (entry.at !== '' ? ` · outbox ${entry.at}` : ' · outbox time unknown') +
        ' · no send attempt recorded — the next live replies pass texts it',
        DETAIL_MAX) || null,
      since: isoOrNull(replyTime(entry.at)),
      expiresAt: null,
      act: ['phm imessage replies --json', 'phm leader replies --json'],
    };
  });
  // A seam or ledger read that counted skipped damaged rows, or an outbox
  // read whose coverage came back partial, degrades the source even when
  // it still labels itself 'healthy' — partial coverage never passes as a
  // complete read, and `unclaimed` is then a proven floor.
  const state: UnifiedInboxSourceState = result.state === 'healthy' && result.skipped === 0 && result.unclaimedCoverage !== 'partial'
    ? 'healthy' : 'degraded';
  const all = [...items, ...unclaimedItems];
  return { report: { state, pending: pendingCount(state, all.length) }, items: all };
}

/**
 * The advisory coordination ledger's (`fleet.coordination.v1`) whole pending
 * surface — a store no other source reads: bus, mailbox and board cover the
 * agent bus and shared board, while coordination mail, assignments and
 * return intents live only in `~/.ashlr/fleet/coordination.jsonl`, reachable
 * today solely through `phm fleet coordination inbox|board|returns` and the
 * fleet_coordination_* MCP tools. `readFleetCoordinationPending` replays the
 * ledger exactly like `readFleetBoard` but projects all three pending
 * classes atomically and never takes the reaping mutation path, so the read
 * cannot append an expiry row. Live messages list as info
 * `coordination-message` — the body is the mail content, `since`/`expiresAt`
 * the record's own stamps, and the act is the addressed agent's inbox (or
 * the board for `all` broadcasts, which every agent inbox carries). Live
 * assignment proposals list as info `coordination-assignment` — advisory
 * offers (`executionAuthorized:false`) that never spawn work, so they never
 * block; the assignee's inbox is the act. Unpublished RESULT intents — a
 * claim concluded `intended` whose receipt `postFleetMessage` never landed,
 * the `released-unposted` class `returnFleetClaim` reports once — list as
 * warn `coordination-return-unposted`: the claim is already released, so no
 * board, claims or returns read names it, and the intent dies silently at
 * expiry unless the owner-held lease retries `phm fleet coordination
 * return`. The item names claim id, returning agent, receipt stamps and a
 * scrubbed receipt snippet; lease material never enters the projection.
 * `missing` is a verified-absent ledger, `unknown`/a throwing read
 * `unavailable` — never an empty backlog passed off as fact.
 */
function coordinationItems(read: NonNullable<UnifiedInboxOptions['readFleetCoordination']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let pending: FleetCoordinationPending;
  try { pending = read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (pending.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (pending.state !== 'known') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const message of pending.messages) {
    items.push({
      id: `coordination:message-${message.id}`,
      source: 'coordination',
      kind: 'coordination-message',
      severity: 'info',
      blocking: false,
      title: oneLine(message.body, TITLE_MAX) || `Coordination mail to ${message.to}`,
      detail: oneLine(`from ${message.from} · to ${message.to}`, DETAIL_MAX) || null,
      since: iso(message.at),
      expiresAt: iso(message.expiresAt),
      act: message.to === 'all'
        ? ['phm fleet coordination board --json']
        : [`phm fleet coordination inbox --agent ${message.to} --json`],
    });
  }
  for (const proposal of pending.proposals) {
    items.push({
      id: `coordination:assignment-${proposal.id}`,
      source: 'coordination',
      kind: 'coordination-assignment',
      severity: 'info',
      blocking: false,
      title: oneLine(proposal.task, TITLE_MAX) || `Coordination assignment ${proposal.id}`,
      detail: oneLine(`advisory — no execution authority · ${proposal.repo} · to ${proposal.to}`, DETAIL_MAX) || null,
      since: iso(proposal.at),
      expiresAt: iso(proposal.expiresAt),
      act: [`phm fleet coordination inbox --agent ${proposal.to} --json`],
    });
  }
  for (const ret of pending.returns) {
    items.push({
      id: `coordination:return-${ret.id}`,
      source: 'coordination',
      kind: 'coordination-return-unposted',
      // A recorded RESULT receipt whose publish never landed — agent work to
      // reconcile before the intent expires, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Unposted coordination RESULT · claim ${ret.id}`, TITLE_MAX),
      detail: oneLine(
        `returning agent ${ret.agent} · recorded ${iso(ret.at)} · receipt publish never landed — ` +
        `the claim owner retries \`phm fleet coordination return ${ret.id} --agent ${ret.agent} --lease <lease>\``,
        DETAIL_MAX) || null,
      since: iso(ret.at),
      expiresAt: iso(ret.message.expiresAt),
      act: ['phm fleet coordination board --json'],
    });
  }
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * The claim-store drift verdict's (`fleet.claim-drift.v1`) disagreeing rows —
 * the one claim-correctness surface no other source reads: `agents bus
 * status` reports only the verdict's counts and the bus/mailbox/board
 * sources each consult ONE of the two claim stores, so a live lease the
 * other store never recorded — or a pair whose owners disagree — is
 * invisible to every pending view until the lease lapses. `mutateBusWorkClaim` writes the bus
 * claims table and the coordination table one after the other, so a crash
 * or settle failure between the writes leaves them disagreeing: a bus-only
 * row is a lease the coordination overlap check cannot see (a second
 * acquire could double-grant), a coord-only row a `queue:<id>` lease the
 * bus claims journal never recorded, and an owner-mismatch pair the same
 * lease showing two different holders. `readClaimStoreDrift` compares only
 * live rows and never throws; UNKNOWN — a store that could not be read —
 * reports 'unavailable' with a null pending, never an empty verdict passed
 * off as fact (the row arrays are empty by construction whenever a side is
 * unreadable), and VERIFIED with both stores absent is 'missing'
 * (verified-empty). Each row lists as a warn — agent work to reconcile
 * before the lease expires, never Mason-blocking — `since` the claim
 * coordinate's recorded receipt time (null when a coord row's sourceId
 * tail cannot be parsed — unknown stays unknown) and `expiresAt` the
 * lease deadline that ends the disagreement. The first act is
 * `phm fleet claim-drift --resolve` — the write path that heals each
 * reported row through the same owner-authorized store primitives and
 * re-reads the verdict — while the remaining acts keep the evidence reads
 * (`agents bus show`, `agents bus claim list`). Items name the envelope
 * id, owner labels, cursor and stamps only — claim keys beyond
 * `queue:<id>` and fencing material never leave the read, and no job
 * citation is provable from a drift row, so `--job` never matches.
 */
function claimDriftItems(read: NonNullable<UnifiedInboxOptions['readClaimDrift']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let drift: ClaimStoreDrift;
  try { drift = read({ root: options.busRoot, now: (options.now ?? Date.now)() }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (drift.state === 'UNKNOWN') return { report: { state: 'unavailable', pending: null }, items: [] };
  // The drift read reports an unparseable coord sourceId tail as the epoch;
  // that is "unknown", not a 1970 appearance time.
  const EPOCH_ISO = '1970-01-01T00:00:00.000Z';
  const sinceOf = (row: ClaimDriftRow): string | null => row.receivedAt === EPOCH_ISO ? null : row.receivedAt;
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const row of drift.busOnly) {
    items.push({
      id: `claim-drift:bus:${row.id}:${row.cursor}:${row.receivedAt}`,
      source: 'claim-drift',
      kind: 'claim-drift-bus',
      // A live lease only the bus claims table recorded — the coordination
      // overlap check cannot see it, so a second acquire could double-grant;
      // agent work to reconcile before the lease lapses, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Claim drift · bus-only lease on ${row.id}`, TITLE_MAX),
      detail: oneLine(`bus claims table holds a live lease coordination does not · owner ${row.owner} · cursor ${row.cursor} · lease until ${row.leaseUntil}`, DETAIL_MAX) || null,
      since: sinceOf(row),
      expiresAt: row.leaseUntil,
      act: ['phm fleet claim-drift --resolve', `phm agents bus show ${row.id}`],
    });
  }
  for (const row of drift.coordOnly) {
    items.push({
      id: `claim-drift:coord:${row.id}:${row.cursor}:${row.receivedAt}`,
      source: 'claim-drift',
      kind: 'claim-drift-coordination',
      // A live `queue:<id>` lease only the coordination table recorded — the
      // bus claims journal never saw the acquire; agent work, never
      // Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Claim drift · coordination-only lease on ${row.id}`, TITLE_MAX),
      detail: oneLine(`coordination table holds a live queue:${row.id} lease the bus claims table does not · owner ${row.owner} · lease until ${row.leaseUntil}`, DETAIL_MAX) || null,
      since: sinceOf(row),
      expiresAt: row.leaseUntil,
      act: ['phm fleet claim-drift --resolve', `phm agents bus claim list --key queue:${row.id}`],
    });
  }
  for (const row of drift.ownerMismatch) {
    items.push({
      id: `claim-drift:owner:${row.id}:${row.cursor}:${row.receivedAt}`,
      source: 'claim-drift',
      kind: 'claim-drift-owner',
      // The same live lease shows two different holders depending which
      // store an agent consults — agent work to reconcile, never
      // Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Claim drift · owner mismatch on ${row.id}`, TITLE_MAX),
      detail: oneLine(`bus owner ${row.busOwner ?? row.owner} vs coordination owner ${row.coordOwner ?? 'unknown'} · lease until ${row.leaseUntil}`, DETAIL_MAX) || null,
      since: sinceOf(row),
      expiresAt: row.leaseUntil,
      act: ['phm fleet claim-drift --resolve', `phm agents bus show ${row.id}`, `phm agents bus claim list --key queue:${row.id}`],
    });
  }
  // VERIFIED with both claim stores absent is a verified-empty pair — the
  // same 'missing' state every other never-used store reports.
  const state: UnifiedInboxSourceState =
    drift.state === 'VERIFIED' && drift.bus === 'missing' && drift.coordination === 'missing' ? 'missing' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The durable per-envelope work-claim journal's expired-unsettled rows —
 * the claim-lifecycle state no other pending view enumerates: `claim-drift`
 * compares only LIVE journal rows against the coordination table, the `bus`
 * source lists the envelope itself as claimable work and `work claims
 * --state expired` is a verb an agent had to already know, so a claim that
 * was acquired, never completed or released, and whose lease lapsed while
 * its envelope stayed live was invisible in the one pending view — the
 * managed run path (`bus-claimed-run`) settles every outcome itself, so a
 * row in this state is a claim that died mid-flight and the envelope may
 * be waiting for a claimant that never comes back. `inspectBusWorkClaims`
 * is the same read-only projection `agents bus work claims` and
 * `ashlr_agent_bus_work_claims` serve: a missing journal is 'missing'
 * (verified-empty), an unreadable or invalid one 'unavailable' — never an
 * empty list passed off as fact — and a throwing seam read the same. Each
 * row with `completedAt` unset and `leaseUntil` at or before the read
 * clock lists once as a warn `work-claim-expired` naming the envelope id,
 * owner, cursor and stamps — `since` the lease deadline that lapsed
 * (unknown stays null) and `expiresAt` null, since the journal retains
 * the row until the envelope's own TTL sweeps it, a bound the public
 * view does not carry. The view exposes no lease internals or fencing
 * material, no job citation is provable from a journal row, so `--job`
 * never matches.
 */
function workClaimItems(
  read: NonNullable<UnifiedInboxOptions['readClaims']>,
  options: UnifiedInboxOptions,
): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let inspection: BusWorkClaimsInspection;
  try { inspection = read(options.busRoot); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (inspection.source === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (inspection.source === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const nowMs = (options.now ?? Date.now)();
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const row of inspection.claims) {
    if (row.completedAt !== null || row.leaseUntil > nowMs) continue;
    items.push({
      id: `work-claims:expired:${row.id}:${row.cursor}:${row.receivedAt}`,
      source: 'work-claims',
      kind: 'work-claim-expired',
      // A claim that lapsed unsettled is work dropped mid-flight — the
      // envelope may still be live and re-claimable, but nobody has picked
      // it back up; agent work to reconcile, never Mason-blocking.
      severity: 'warn',
      blocking: false,
      title: oneLine(`Work claim expired unsettled · ${row.id}`, TITLE_MAX),
      detail: oneLine(`claim by ${row.owner} lapsed without complete or release · cursor ${row.cursor} · lease ended ${isoOrNull(row.leaseUntil) ?? 'unknown'} · received ${isoOrNull(row.receivedAt) ?? 'unknown'}`, DETAIL_MAX) || null,
      since: isoOrNull(row.leaseUntil),
      expiresAt: null,
      act: ['phm agents bus work claims --state expired --json', `phm agents bus show ${row.id}`],
    });
  }
  return { report: { state: 'healthy', pending: pendingCount('healthy', items.length) }, items };
}


/** Default claim-notices read: the same `readClaimNoticeView` projection
 * `ashlr_comms_claim_notices`, `phm fleet claim-notices` and the
 * fleet-claim-notices API serve. Its board leg is pinned `reap:false` —
 * `readFleetBoard`'s default appends expiry records to the coordination
 * ledger, and this inbox read must never write; the returned board is
 * identical either way since expired claims leave the live list regardless. */
const readClaimNoticesDefault = (o: { runsRoot?: string; now?: () => number }) => readClaimNoticeView({
  ...(o.runsRoot !== undefined ? { runsRoot: o.runsRoot } : {}),
  ...(o.now !== undefined ? { now: o.now } : {}),
  readBoard: () => readFleetBoard({ now: (o.now ?? Date.now)(), reap: false }),
});

/**
 * Slack claim-transition notices the claim-notice pass still owes or can
 * never deliver — the same `readClaimNoticeView` projection the MCP tool,
 * `phm fleet claim-notices`, the fleet-claim-notices API and the Verse
 * route serve, so the surfaces can never disagree. Each live claim with
 * no bound thread lists once as a warn `claim-unbound` — `runClaimNoticePass`
 * drops every notice planned for it rather than guessing a channel, so its
 * transitions stay invisible in Slack until someone binds a thread;
 * `since` is the claim's `claimedAt` and `expiresAt` stays null because the
 * view does not carry the claim's own lease expiry — the drop lasts as
 * long as the claim stays live and unbound, never a guessed deadline. Each
 * notice the dry-run plan still owes lists once as an info
 * `claim-notice-pending` — a planned delivery stays pending until a pass
 * ledgers it sent — naming the transition state and bound thread with the
 * generated (already scrubbed) notice text as detail; `since`/`expiresAt`
 * stay null since the plan exposes no per-notice clock — the pass's own
 * interval decides when it sends. A sent-ledger row whose Slack delivery the
 * view cannot prove also lists: the pass ledgers a notice sent the moment it
 * appends the durable bus note, fences that dedupe key forever and never
 * retries — so a `no-slack-receipt` row (the send store read healthy yet
 * holds no matching sent receipt) is a warn `claim-notice-delivery-unproven`,
 * and an `unknown` row (missing or ambiguous binding, unparseable thread key,
 * or unproven send-store evidence) an info one, each `since` the ledger time
 * and `expiresAt` null because no clock retries it. Only rows ledgered within
 * `CHANNEL_BUS_TTL_MS` qualify: a sent receipt lives the envelope ttl past
 * its drain attempt and a drain cannot precede the ledger append, so inside
 * that window a missing receipt is proven absence rather than receipt
 * pruning. The view's section knowledge gates the source: a verified-absent
 * runs root is 'missing', an unreadable sent ledger 'unavailable', a board or
 * ledger/bindings/snapshot read that leaves either section unproven
 * 'degraded' — the proven section's items still list and the pending count
 * is a stated floor — both sections unproven 'unavailable' unless proven
 * delivery rows still list, which degrades the same way, a degraded
 * send-store read degrades the source since every delivery verdict is then
 * a floor, and a full view window (the pending page at its row bound,
 * `unbound.total` past its shown rows, or `sent.total` past its shown rows
 * while unproven deliveries list) degrades the same way since the proven
 * set may continue past the page.
 */
async function claimNoticeItems(
  read: NonNullable<UnifiedInboxOptions['readClaimNotices']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let view: ClaimNoticeView;
  try {
    view = await read({
      ...(options.runsDir !== undefined ? { runsRoot: options.runsDir } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  } catch {
    return { report: { state: 'unavailable', pending: null }, items: [] };
  }
  if (view.source === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (view.source === 'unreadable') return { report: { state: 'unavailable', pending: null }, items: [] };

  const nowMs = (options.now ?? Date.now)();
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  if (view.unbound.state === 'known') {
    for (const row of view.unbound.rows) {
      const rawId = `claim-notices:unbound:${row.repo}:${row.claimId}`;
      const id = rawId.length <= 200 && /^[\x21-\x7e]+$/.test(rawId) ? rawId
        : `claim-notices:unbound:${createHash('sha256').update(`${row.repo}\n${row.claimId}`, 'utf8').digest('hex').slice(0, 24)}`;
      // The bind act embeds the ids in a shell command, so it is offered
      // only when both match the board's own claim/repo grammars — a
      // view-truncated or otherwise odd label never reaches the command.
      const bindable = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.claimId)
        && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(row.repo);
      items.push({
        id,
        source: 'claim-notices',
        kind: 'claim-unbound',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Claim ${row.claimId} has no bound Slack thread`, TITLE_MAX),
        detail: oneLine(`repo ${row.repo} · held by ${row.agent} · claimed ${Number.isFinite(row.claimedAt) ? `${plainAge(Math.max(0, nowMs - row.claimedAt))} ago` : 'at an unknown time'} — every claim notice for it is dropped until a thread is bound`, DETAIL_MAX) || null,
        since: Number.isFinite(row.claimedAt) ? new Date(row.claimedAt).toISOString() : null,
        expiresAt: null,
        act: [
          'phm fleet claim-notices --dry-run --json',
          ...(bindable ? [`phm fleet claim-bind ${row.claimId} --repo ${row.repo} --thread <threadKey>`] : []),
          'phm fleet coordination board --json',
        ],
      });
    }
  }
  if (view.pendingObservation.state === 'known') {
    for (const row of view.pending) {
      // The notice text ends with a generated `; as of <stamp>` suffix —
      // strip it so the id stays stable while the same notice stays
      // pending across regenerations.
      const stableText = row.text.replace(/; as of \S+$/, '');
      const digest = createHash('sha256').update([row.state, row.threadKey, stableText].join('\n'), 'utf8').digest('hex').slice(0, 24);
      items.push({
        id: `claim-notices:pending:${digest}`,
        source: 'claim-notices',
        kind: 'claim-notice-pending',
        severity: 'info',
        blocking: false,
        title: oneLine(`Slack claim notice pending · ${row.state}`, TITLE_MAX),
        detail: oneLine(`to ${row.threadKey} · ${row.text}`, DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm fleet claim-notices --json', 'phm channels slack status --json'],
      });
    }
  }

  // Sent-ledger rows whose Slack delivery is unproven. The sent ledger fences
  // each dedupe key forever — an unproven row never retries on its own — so
  // each one is pending work, not history. Rows older than the envelope ttl
  // are skipped: their sent receipt may have legitimately pruned, so a
  // missing receipt there proves nothing.
  let unprovenDeliveries = 0;
  for (const row of view.sent.recent) {
    if (row.delivery === 'slack-sent' || !Number.isFinite(row.at)) continue;
    if (nowMs - row.at > CHANNEL_BUS_TTL_MS) continue;
    unprovenDeliveries += 1;
    const rawId = `claim-notices:delivery:${row.claimId}:${row.state}:${row.repo ?? ''}:${row.at}`;
    const id = rawId.length <= 200 && /^[\x21-\x7e]+$/.test(rawId) ? rawId
      : `claim-notices:delivery:${createHash('sha256').update(`${row.claimId}\n${row.state}\n${row.repo ?? ''}\n${row.at}`, 'utf8').digest('hex').slice(0, 24)}`;
    items.push({
      id,
      source: 'claim-notices',
      kind: 'claim-notice-delivery-unproven',
      severity: row.delivery === 'no-slack-receipt' ? 'warn' : 'info',
      blocking: false,
      title: oneLine(row.delivery === 'no-slack-receipt'
        ? `Claim notice ${row.state} has no Slack delivery receipt`
        : `Claim notice ${row.state} delivery unverifiable`, TITLE_MAX),
      detail: oneLine(`claim ${row.claimId}${row.repo !== undefined ? ` · repo ${row.repo}` : ''} · ledgered ${plainAge(Math.max(0, nowMs - row.at))} ago · ${row.delivery === 'no-slack-receipt'
        ? 'the send store is healthy but holds no matching sent receipt — the bus note may still be queued or the send failed, and the sent ledger will not retry it'
        : 'the binding or send-store evidence is incomplete, so Slack delivery can be neither proven nor ruled out'}`, DETAIL_MAX) || null,
      since: new Date(row.at).toISOString(),
      expiresAt: null,
      act: ['phm fleet claim-notices --json', 'phm channels slack status --json', 'phm channels slack run --seconds 60 --json'],
    });
  }

  const pendingKnown = view.pendingObservation.state === 'known';
  const unboundKnown = view.unbound.state === 'known';
  const truncated = view.pending.length >= CLAIM_NOTICE_VIEW_ROWS
    || (unboundKnown && view.unbound.total > view.unbound.rows.length)
    || (unprovenDeliveries > 0 && view.sent.total > view.sent.recent.length);
  const sendStoreDegraded = view.delivery.sendStore === 'degraded';
  const state: UnifiedInboxSourceState =
    pendingKnown && unboundKnown ? (truncated || sendStoreDegraded ? 'degraded' : 'healthy')
    : pendingKnown || unboundKnown || unprovenDeliveries > 0 ? 'degraded'
    : 'unavailable';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The outbound send gate every local bus write, claim and send passes
 * through — `localWriteGate`/`localBusHold`'s two inspections: the
 * kill-switch sentinel (`readKillSwitch`) and the comms soft-pause flag
 * (`probePauseState`), the same reads `agents bus status`'s `sendGate`
 * section serves, so the two surfaces can never disagree. Until now the
 * gate was invisible here: pending items kept listing while every write
 * verb refused, and an agent had to already know `agents bus status` to
 * learn why nothing could drain. An engaged kill switch lists as
 * `send-gate-kill`, a set pause flag as `send-gate-pause` — each naming
 * the gate and its verdict; an uninspectable or unsafe gate file lists
 * the same kind one severity band lower, because the send path fails
 * closed and refuses as if engaged while the probe honestly reports
 * unknown rather than calling it a decision someone made. `since` is the
 * pause flag's recorded start — the sentinel keeps no provable time, so
 * kill items and unparseable flags stay null — and `expiresAt` stays
 * null: a gate waits for its release, never a guessed deadline. Both
 * gates clear is a verified-open source with a real zero; either probe's
 * own unknown verdict degrades the source — unknown stays unknown, never
 * an open gate passed off as fact. The reads are total by contract and
 * each keeps its own try, matching the bus-status probe, so one throwing
 * read cannot hide the other's verdict — a throw synthesizes the same
 * 'unknown' verdict the fail-closed send path applies.
 */
function sendGateItems(readKill: NonNullable<UnifiedInboxOptions['readKillSwitch']>,
  probePause: NonNullable<UnifiedInboxOptions['probePause']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let kill: KillSwitchReadResult;
  try { kill = readKill(); }
  catch { kill = { state: 'unknown', sourceState: 'degraded', reason: 'uninspectable', path: '', errorCode: null }; }
  let pause: PauseProbe;
  try { pause = probePause(); }
  catch { pause = { state: 'unknown', since: null, reason: 'could not be checked' }; }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  if (kill.state !== 'inactive') {
    const engaged = kill.state === 'active';
    items.push({
      id: 'send-gate:kill',
      source: 'send-gate',
      kind: 'send-gate-kill',
      // A positively engaged sentinel halts every claim and send — the
      // same fleet-wide blockage the refused work feed ranks high; an
      // unproven one still refuses but cannot be called a decision.
      severity: engaged ? 'high' : 'warn',
      blocking: false,
      title: engaged ? 'Kill switch engaged — bus writes held' : 'Kill switch state unknown — writes refused',
      detail: oneLine(engaged
        ? 'the kill-switch sentinel is present — claims, sends and every local bus write refuse until it is released'
        : `the sentinel could not be inspected (${kill.reason}) — the send gate fails closed and refuses writes as if engaged`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: engaged
        ? ['phm fleet resume', 'phm agents bus status --json', 'phm fleet status']
        : ['phm agents bus status --json', 'phm fleet status'],
    });
  }
  if (pause.state !== 'clear') {
    const paused = pause.state === 'paused';
    const sinceMs = paused && pause.since !== null && Number.isFinite(pause.since) ? pause.since : null;
    items.push({
      id: 'send-gate:pause',
      source: 'send-gate',
      kind: 'send-gate-pause',
      severity: paused ? 'high' : 'warn',
      blocking: false,
      title: paused ? 'Comms pause set — bus writes held' : 'Comms pause state unknown — writes refused',
      detail: oneLine(paused
        ? `the comms pause flag is set${sinceMs === null ? '' : ` since ${iso(sinceMs)}`} — claims, sends and every local bus write refuse until it clears`
        : `pause.json could not be inspected (${pause.reason ?? 'unknown'}) — the send gate fails closed and refuses writes as if paused`, DETAIL_MAX) || null,
      since: sinceMs === null ? null : iso(sinceMs),
      expiresAt: null,
      act: ['phm agents bus status --json', 'phm fleet status'],
    });
  }
  const state: UnifiedInboxSourceState =
    kill.state === 'unknown' || pause.state === 'unknown' ? 'degraded' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The Devin lane's consumption-connection settlement marker — the same
 * `devinConsumptionConnectionUnconfirmed` read the consumption cache and
 * `launchDevinTask`'s refusal apply, so the inbox and the lane can never
 * disagree. Every connect/disconnect transition leaves 'pending' on disk
 * before the Keychain moves and 'settled' after; a crash between them —
 * or an unreadable or unsafe marker — keeps every new Devin session
 * refused ("the Devin connection change is not confirmed") and every
 * organization consumption read 'unavailable' until a later connect
 * re-settles it. Until now that fence had no aggregate surface: Devin
 * work kept listing while the lane refused every launch, and an agent
 * had to already know the Devin panel to learn why. An unconfirmed
 * verdict lists once as a high `devin-consumption-unconfirmed` — the
 * lane is provably down for launches, the same class `channel-blocked`
 * ranks — `since`/`expiresAt` stay null: the marker keeps no provable
 * time and the fence waits for its re-settlement, never a guessed
 * deadline. A confirmed or absent marker is a verified-open source with
 * a real zero; a throwing seam reports 'unavailable' with a null
 * pending — unknown stays unknown, never an open lane passed off as
 * fact. The verdict is a single total boolean by contract; the try only
 * guards an injected seam, matching the send-gate reads' own discipline.
 */
function devinConsumptionItems(read: () => boolean): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let unconfirmed: boolean;
  try { unconfirmed = read(); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (!unconfirmed) return { report: { state: 'healthy', pending: 0 }, items: [] };
  return {
    report: { state: 'healthy', pending: 1 },
    items: [{
      id: 'devin-consumption:unconfirmed',
      source: 'devin-consumption',
      kind: 'devin-consumption-unconfirmed',
      severity: 'high',
      blocking: false,
      title: 'Devin consumption connection unconfirmed — launches refused',
      detail: oneLine('the consumption-connection marker is pending, unreadable or unsafe — Devin session launches and organization consumption reads fail closed until `phm devin connect` re-settles it', DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: ['phm devin status --json', 'phm devin connect'],
    }],
  };
}

/**
 * The Devin lane's tracked tasks that want attention — the same
 * `devinTaskAttentionItems` fold the Verse needs-you drawer's
 * `devinNeedsYouItems` renders, over `readDevinTaskInventory`'s
 * complete-or-unavailable observation, so this source and that drawer
 * can never disagree about which tasks wait. Until now a Devin session
 * waiting on a reply, a failed launch inside its day-long window or a
 * verified PR awaiting review listed only in the Verse drawer:
 * `phm comms inbox`, the MCP read and every agent checking "what needs
 * attention" saw none of them while `phm devin list` was the one place
 * they surfaced. A `pr-open` task with a verified PR lists once as info
 * `owner-lane-pr` review backlog, a `blocked` task with a session URL as
 * warn `devin-task-waiting` and a `failed` task inside
 * `DEVIN_ATTENTION_FAILED_WINDOW_MS` as warn `devin-task-failed` with
 * `expiresAt` the window's own bound; every other chat-launched task's
 * waiting/failed state stays inside its transcript — the fold's own skip
 * — and in-flight or terminal states never list. The fold judges the
 * same newest-first `DEVIN_ATTENTION_TASK_LIMIT` set the drawer's
 * rebuild reads. `since`/`expiresAt` are the fold's own ISO times
 * (unparseable stays null, never a guessed clock) and the id keeps the
 * drawer's `<source>:<kind>:<ref>` verbatim under the `devin-tasks:`
 * namespace so an agent can correlate the inbox row with the drawer's
 * item. The strict inventory means a corrupt or inconsistent task file
 * makes the complete pending set unknown — 'unavailable' with a null
 * pending, never a proven subset passed off as the whole — and a
 * verified-absent tasks directory is 'missing' with a real 0. Acts are
 * CLI hints; the drawer's dismiss/triage POSTs stay Verse-route actions
 * this read never performs.
 */
function devinTaskItems(read: () => DevinTaskInventory, now: () => number): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let inventory: DevinTaskInventory;
  try { inventory = read(); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (inventory.sourceState === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (inventory.sourceState === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const nowMs = now();
  const items = devinTaskAttentionItems(inventory.tasks.slice(0, DEVIN_ATTENTION_TASK_LIMIT), new Date(nowMs))
    .map((attention): Omit<UnifiedInboxItem, 'priority'> => {
      const sinceMs = Date.parse(attention.since);
      const expiresMs = attention.expiresAt === null ? Number.NaN : Date.parse(attention.expiresAt);
      const base = {
        id: `devin-tasks:${attention.itemId}`,
        source: 'devin-tasks' as const,
        severity: attention.severity,
        blocking: false,
        title: oneLine(attention.title, TITLE_MAX),
        detail: attention.detail === null ? null : oneLine(attention.detail, DETAIL_MAX) || null,
        since: Number.isFinite(sinceMs) && sinceMs >= 0 && sinceMs <= 8_640_000_000_000_000 ? iso(sinceMs) : null,
        expiresAt: Number.isFinite(expiresMs) && expiresMs >= 0 && expiresMs <= 8_640_000_000_000_000 ? iso(expiresMs) : null,
      };
      if (attention.verdict === 'pr-review') {
        return { ...base, kind: 'owner-lane-pr' as const,
          act: [`phm devin review ${attention.prUrl}`, 'phm devin list --json'] };
      }
      if (attention.verdict === 'waiting') {
        return { ...base, kind: 'devin-task-waiting' as const,
          act: [`phm devin message ${attention.task.id} "<reply>"`, 'phm devin list --json'] };
      }
      return { ...base, kind: 'devin-task-failed' as const,
        act: ['phm devin list --json', 'phm devin status --json'] };
    });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/** Compact wait label for a queue job's recorded age: `42s`, `18m`, `5h12m`, `3d4h`. */
const queueWaitLabel = (ageS: number): string => {
  if (ageS < 90) return `${ageS}s`;
  const minutes = Math.floor(ageS / 60);
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 ? `${hours}h` : `${hours}h${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days}d` : `${days}d${hours % 24}h`;
};

/**
 * READY jobs in the dispatch router queue (`<runsDir>/queue/router-queue.md`)
 * whose current wait no recorded LAUNCH in `dispatch-events.log` proves
 * started — a re-queued row lists too, with unknown age unless its own
 * `enq=` stamp postdates the last launch — the
 * same `readStuckQueue` read `phm queue stuck` and the desktop Queue view
 * serve, so this source and those surfaces can never disagree. Until now the
 * dispatch queue's stuck backlog had no inbox surface: work sitting READY
 * while every bus, board, feed and coordination read shows nothing was
 * invisible to the one view an agent checks for work. Each unlaunched READY
 * row lists as a warn `router-queue-job` — agent coordination work, never
 * Mason-blocking — naming the job id (the same label `phm queue` verbs
 * take), `since` the enqueue epoch or first dispatch-event time the wait is
 * measured from and `expiresAt` null: a queued job waits for a lane, never
 * a guessed deadline. `age_s` is whole seconds, so `since` reconstructs the
 * recorded start within a second of rounding; `age: 'unknown'` — neither an
 * enqueue epoch nor a dispatch event bounds this wait — leaves `since` null
 * rather than guessing. The job id is the item's own citation, so `--job` matches. A
 * missing events log degrades the source — every READY row still lists but
 * its launch state is unproven and the detail says so; a missing queue file
 * is 'missing' (verified-empty) and an unreadable one 'unavailable', never
 * an empty queue passed off as fact.
 */
async function routerQueueItems(read: NonNullable<UnifiedInboxOptions['readRouterQueue']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: RouterQueueStuckRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const nowMs = (options.now ?? Date.now)();
  const degraded = result.state === 'degraded';
  const items = result.jobs.map((job): Omit<UnifiedInboxItem, 'priority'> => {
    const ageMs = typeof job.age_s === 'number' && Number.isSafeInteger(job.age_s) && job.age_s >= 0
      ? job.age_s * 1000 : null;
    return {
      id: `router-queue:${job.id}`,
      source: 'router-queue',
      kind: 'router-queue-job',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Router job ${job.id} has no recorded launch`, TITLE_MAX),
      detail: oneLine(`READY in queue/router-queue.md · ${ageMs === null ? 'wait age unknown' : `waiting ${queueWaitLabel(job.age_s!)}`}${degraded ? ' · launch evidence unavailable — may already have launched' : ''}`, DETAIL_MAX) || null,
      since: ageMs === null ? null : iso(nowMs - ageMs),
      expiresAt: null,
      jobIds: [job.id],
      act: ['phm queue stuck', 'phm fleet unfed --json', 'phm queue'],
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real router-queue read: `readStuckQueue` on the shared runs dir. An
 * absent `queue/router-queue.md` is 'missing' — verified-empty, no READY rows
 * can exist — while any other read failure is 'unavailable', never an empty
 * queue passed off as fact. A missing `dispatch-events.log` is not a throw:
 * the read reports `eventsAvailable: false` and the source degrades, since
 * every listed job's launch state is then unproven. */
async function readRouterQueueSource(options: { runsDir?: string; now?: () => number }): Promise<RouterQueueStuckRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    const { jobs, eventsAvailable } = await readStuckQueue(dir, options.now?.() ?? Date.now());
    return { state: eventsAvailable ? 'healthy' : 'degraded', jobs };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', jobs: [] };
  }
}

/**
 * Running jobs that are not really running — dispatchd run markers
 * (`queue/run/<job>.line` open, `.fin` absent) whose recorded pid is gone
 * (GHOST) or whose log has been silent past the stuck bound (STUCK) — the
 * same `readStuckJobs`/`jobs.stuck.v1` read `phm jobs stuck` and the
 * `--stuck` pass of `phm fleet stray-stop` serve, so this source and those
 * surfaces can never disagree. Until now a dead or hung job held its
 * lane's running count — every status, vitals and capacity read inflated —
 * while no pending surface named it: the bus, feed, board, queue and
 * channel sources all look at work not yet claimed or refused, never at
 * markers that claim a run which is not happening. Each row lists as a
 * warn `stuck-ghost`/`stuck-job` naming the job id (the same label
 * `phm jobs stuck` prints), `since` the recorded start reconstructed at
 * the report's whole-minute precision (`age_min` floors to minutes, so
 * the reconstructed start can sit up to a minute late; `age_min` null —
 * the marker kept no start — leaves `since` null rather than guessing)
 * and `expiresAt` null: a lying marker waits for stray-stop or a finish,
 * never a guessed deadline. The job id is the item's own citation, so
 * `--job` matches. The read itself never writes: closing a ghost marker
 * or stopping a stuck job is `phm fleet stray-stop --stuck --apply`'s
 * job, which the self-tick also runs.
 */
async function jobsStuckItems(read: NonNullable<UnifiedInboxOptions['readJobsStuck']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: JobsStuckSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const nowMs = (options.now ?? Date.now)();
  const items = result.jobs.map((job): Omit<UnifiedInboxItem, 'priority'> => {
    const ageMin = typeof job.age_min === 'number' && Number.isFinite(job.age_min) && job.age_min >= 0
      ? job.age_min : null;
    const ghost = job.kind === 'ghost';
    return {
      id: `jobs-stuck:${job.job}`,
      source: 'jobs-stuck',
      kind: ghost ? 'stuck-ghost' : 'stuck-job',
      severity: 'warn',
      blocking: false,
      title: oneLine(ghost
        ? `Job ${job.job} counted running but its process is gone`
        : `Job ${job.job} running with a silent log`, TITLE_MAX),
      detail: oneLine(`lane ${job.lane} · ${ageMin === null ? 'age unknown' : `age ${queueWaitLabel(ageMin * 60)}`} · last log ${job.last_log_at ?? 'none'} · ${job.why}`, DETAIL_MAX) || null,
      since: ageMin === null ? null : iso(nowMs - ageMin * 60_000),
      expiresAt: null,
      jobIds: [job.job],
      act: ['phm jobs stuck', 'phm fleet stray-stop --stuck --apply'],
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real jobs-stuck read: `readStuckJobs` on the shared runs dir. The
 * read itself never throws — an unlistable marker directory comes back
 * `known:false`, which this maps by probing `queue/run`: verified absent
 * is 'missing' (no job can count as running, so nothing can be stuck),
 * anything else is 'unavailable' — the stuck set is unknown, never an
 * empty list passed off as fact. */
async function readJobsStuckSource(options: { runsDir?: string; now?: () => number }): Promise<JobsStuckSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const report: StuckJobsReport = await readStuckJobs({ runsDir: dir, now: options.now });
  if (report.known) return { state: 'healthy', jobs: report.stuck };
  try {
    lstatSync(join(dir, 'queue', 'run'));
    return { state: 'unavailable', jobs: [] };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', jobs: [] };
  }
}

/**
 * PARKED rows in the dispatch ready queue — the same `readFleetQueue`
 * `depDetail` projection `phm fleet queue-parked`, `phm fleet parked` and
 * the autopilot's `stale-parked-deps` gap serve, so this source and those
 * surfaces can never disagree. Each dependency-gated row lists once under
 * its own state: gates still lacking a MERGED outcome list as info
 * `parked-dep-waiting` (queued work correctly waiting on named jobs), a
 * row whose gates ALL merged yet was never unparked lists as warn
 * `parked-dep-stale` (stuck work — the auto-unpark pass should have freed
 * it). `jobIds` carries the parked job's own id plus the gate ids the
 * detail names, so `--job` finds the row under the parked job and under
 * every job it waits on. Every non-dependency parked reason+lane group
 * lists once as info `parked-group` — the same rollup those reads print —
 * with `jobIds` the group's own listed job ids. `since`/`expiresAt` stay
 * null throughout: ready.tsv rows keep no park timestamp and a parked job
 * waits for its gates or an unpark pass, never a guessed deadline; no item
 * is Mason-blocking.
 */
async function queueParkedItems(read: NonNullable<UnifiedInboxOptions['readQueueParked']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: QueueParkedRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const degraded = result.state === 'degraded'
    ? ' · ready.tsv read degraded — the parked set may be incomplete' : '';
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [
    ...result.waiting.map((row): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `queue-parked:${row.job}`,
      source: 'queue-parked',
      kind: 'parked-dep-waiting',
      severity: 'info',
      blocking: false,
      title: oneLine(`Job ${row.job} parked on unmet dependency gates`, TITLE_MAX),
      detail: oneLine(`lane ${row.lane ?? 'unknown'} · waiting on gates ${row.unmet.join(', ')} — no MERGED outcome recorded${degraded}`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      ...jobIdsField([row.job, ...row.unmet]),
      act: ['phm fleet queue-parked', 'phm fleet autopilot --once'],
    })),
    ...result.stale.map((row): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `queue-parked:${row.job}`,
      source: 'queue-parked',
      kind: 'parked-dep-stale',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Job ${row.job} parked past merged dependency gates`, TITLE_MAX),
      detail: oneLine(`lane ${row.lane ?? 'unknown'} · all gates MERGED (${row.gates.join(', ')}) yet the row was never unparked — a stale-park signal${degraded}`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      ...jobIdsField([row.job, ...row.gates]),
      act: ['phm fleet queue-parked', 'phm fleet autopilot --once'],
    })),
    // Every other parked reason lists once per reason+lane group — the same
    // rollup `phm fleet queue-parked`'s `parked REASON (lane): count [jobs]`
    // lines print — so a BYHAND/HOLD/MERGERATE backlog is visible here too,
    // not only the dependency-gated rows above. `count` is the group's true
    // total while `jobs` is the projection's own eight-id cap, so the detail
    // names the overflow rather than passing the listed ids off as the set.
    ...result.groups.map((group): Omit<UnifiedInboxItem, 'priority'> => ({
      id: `queue-parked:${group.reason}:${group.lane ?? 'unknown'}`,
      source: 'queue-parked',
      kind: 'parked-group',
      severity: 'info',
      blocking: false,
      title: oneLine(`${group.count} job${group.count === 1 ? '' : 's'} parked ${group.reason}`, TITLE_MAX),
      detail: oneLine(`lane ${group.lane ?? 'unknown'} · jobs ${group.jobs.join(', ')}${group.count > group.jobs.length ? ` · +${group.count - group.jobs.length} more` : ''} — parked under a non-dependency reason, never a gate wait or stale park${degraded}`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      ...jobIdsField(group.jobs),
      act: ['phm fleet queue-parked', 'phm fleet parked'],
    })),
  ];
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real queue-parked read: `readFleetQueue` with `depDetail` on the
 * shared runs dir — the same bounded read `phm fleet queue-parked` and the
 * autopilot's `stale-parked-deps` gap serve. The projection never throws
 * on an absent or unreadable store: `sources.ready` carries the verdict —
 * 'missing' a verified-absent `ready.tsv` (no parked rows can exist),
 * 'degraded' a partial read (the listed rows are a floor) — and any throw
 * is 'unavailable', never an empty queue passed off as fact. */
async function readQueueParkedSource(options: { runsDir?: string; now?: () => number }): Promise<QueueParkedRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    const view: FleetQueueV1 = await readFleetQueue({ runsDir: dir, depDetail: true, now: options.now });
    const ready = view.sources.ready;
    const state: UnifiedInboxSourceState = ready === 'missing' ? 'missing'
      : ready === 'degraded' ? 'degraded' : 'healthy';
    return { state, waiting: view.unmetDeps ?? [], stale: view.metDeps ?? [],
      groups: view.groups.filter((group) => !isDependencyParkedReason(group.reason)) };
  } catch {
    return { state: 'unavailable', waiting: [], stale: [], groups: [] };
  }
}

/** The human reason each `ReadyDefectReason` names — the first check
 * dispatchd's gate failed, in the order the read evaluates them. */
const QUEUE_DEFECT_REASONS: Record<ReadyDefectReason, string> = {
  'too-few-fields': 'fewer than five fields',
  'bad-job-id': 'job id fails the dispatch id rule',
  'unknown-tier': 'tier is not frontier, work, mid or fast',
  'repo-path': 'repo cell contains a path separator',
  'repo-missing': 'repo checkout missing under ~/Projects/ashlrai',
  'prompt-missing': 'prompt missing or outside queue/prompts',
  'invalid-requirements': 'invalid market requirements',
};

/**
 * Dead rows in the dispatch ready queue — the same dispatchd-faithful
 * verdict `readReadyDefects` ports, so this source and the dispatcher's
 * `invalid_queue_lines` count can never disagree. Each rejected row
 * lists once as warn `queue-defect` — dead work is stuck supply, never
 * Mason-blocking — naming the row's line, its claimed job id when the
 * first cell is a dispatchd-valid non-status id, the repo and tier cells
 * and the first failing check. The item id is the line number: defect
 * rows have no other stable identity (a malformed row's claimed id may
 * be absent or duplicated), and the line is unique within the scanned
 * file. `jobIds` cites the row's own job id only when one is provable,
 * so `--job` finds it; `since`/`expiresAt` stay null — ready.tsv rows
 * keep no defect timestamp and dead work waits for a queue edit, never
 * a guessed deadline.
 */
async function queueDefectItems(read: NonNullable<UnifiedInboxOptions['readQueueDefects']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: QueueDefectsRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const degraded = result.state === 'degraded'
    ? ' · ready.tsv scan incomplete — the defect set may be larger' : '';
  const items = result.defects.map((defect): Omit<UnifiedInboxItem, 'priority'> => {
    const jobId = readyDefectJobId(defect);
    return {
      id: `queue-defects:${defect.line}`,
      source: 'queue-defects',
      kind: 'queue-defect',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Ready queue row ${defect.id ?? `line ${defect.line}`} can never launch: ${QUEUE_DEFECT_REASONS[defect.reason]}`, TITLE_MAX),
      detail: oneLine(`line ${defect.line} of queue/ready.tsv · repo ${defect.repo ?? 'unknown'} · tier ${defect.tier ?? 'unknown'} — dispatchd counts it invalid_queue_lines every tick and never launches it${degraded}`, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      ...jobIdsField(jobId === null ? [] : [jobId]),
      act: ['phm fleet ready-bad', 'phm fleet queue-lint'],
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, result.total ?? items.length) }, items };
}

/** The real queue-defects read: `readReadyDefects` on the shared runs dir —
 * the dispatchd-faithful dead-row scan `phm fleet ready-bad` and
 * `phm fleet queue-lint` diagnose. The read itself never throws on an
 * absent or unreadable store: `state` carries the verdict — 'missing' a
 * verified-absent `ready.tsv` (no dead rows can exist), 'degraded' a
 * partial or over-bound scan (the listed rows are a floor, `total` null)
 * — and any throw is 'unavailable', never an empty queue passed off as
 * fact. */
async function readQueueDefectsSource(options: { runsDir?: string; now?: () => number }): Promise<QueueDefectsRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    const view: ReadyDefectsV1 = await readReadyDefects({ runsDir: dir, now: options.now });
    return { state: view.state, total: view.total, defects: view.defects };
  } catch {
    return { state: 'unavailable', total: null, defects: [] };
  }
}

/** A fix PR stuck this long lists 'high' — the same hour mark the web-ui
 * needs-you strip's urgent band applies to the same rows. */
const STUCK_FIX_HIGH_MINUTES = 60;

/**
 * Guardian FIXUP-MAIN jobs whose published pull request never reached a
 * terminal outcome — the same `findStuckFixes`/`readStuckFixes` fold `phm
 * fleet stuck-fixes`, `phm fleet main-health`, the verse runs-history
 * `stuck-fixes` route and the web-ui needs-you strip serve, over
 * `<runsDir>/metrics/jobs.jsonl`, so this source and those surfaces can
 * never disagree. Until now a fix PR sitting open past the 20-minute
 * terminal-outcome bound had no item-level surface here: the jobs-stuck
 * source reads run markers, the queue sources read ready/router rows, and
 * every bus/feed/board read looks at work not yet claimed — while a
 * guardian fix that published and then stalled was invisible to the one
 * view an agent checks for work. Each stuck row lists once as a
 * `stuck-fix` — warn, 'high' once the PR has been stuck an hour, the
 * same escalation the needs-you strip applies — naming the repo
 * ('unknown repo' when no repo is on record), the PR url and the job
 * id, `since`
 * the recorded publish time and `expiresAt` null: a stuck fix waits for
 * a merge or close decision, never a guessed deadline. The job id is the
 * item's own citation, so `--job` matches. `phm fleet main-health`'s own
 * rule applies — a verified-absent ledger means no fix PR was ever
 * published, so 'missing' (verified-empty); a ledger that exists but
 * cannot be folded is 'unavailable' — the stuck set is unknown, never an
 * empty list passed off as fact.
 */
async function stuckFixItems(read: NonNullable<UnifiedInboxOptions['readStuckFixes']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: StuckFixesSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = result.stuck.map((fix): Omit<UnifiedInboxItem, 'priority'> => ({
    id: `stuck-fixes:${fix.job}`,
    source: 'stuck-fixes',
    kind: 'stuck-fix',
    severity: fix.ageMinutes >= STUCK_FIX_HIGH_MINUTES ? 'high' : 'warn',
    blocking: false,
    title: oneLine(`${fix.repo ?? 'unknown repo'} fix PR stuck ${fix.ageMinutes} min`, TITLE_MAX),
    detail: oneLine(`job ${fix.job} · ${fix.prUrl} · no MERGED/CLOSED outcome recorded`, DETAIL_MAX) || null,
    since: fix.publishedAt,
    expiresAt: null,
    jobIds: [fix.job],
    act: ['phm fleet stuck-fixes', 'phm fleet main-health'],
  }));
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real stuck-fixes read: `readStuckFixes` on the shared runs dir. The
 * fold itself never throws — an unreadable ledger comes back `known:false`
 * — so existence is probed first, the same convention `jobs-stuck` and
 * `phm fleet main-health` apply: a verified-absent `metrics/jobs.jsonl`
 * means no fix PR was ever published ('missing', verified-empty), while a
 * ledger that exists but cannot be folded is 'unavailable' — the stuck
 * set is unknown, never an empty list passed off as fact. */
async function readStuckFixesSource(options: { runsDir?: string; now?: () => number }): Promise<StuckFixesSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    lstatSync(join(dir, 'metrics', 'jobs.jsonl'));
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', stuck: [] };
  }
  const report = await readStuckFixes({ runsDir: dir, now: options.now });
  return report.known ? { state: 'healthy', stuck: report.stuck } : { state: 'unavailable', stuck: [] };
}

/**
 * Finished work in kept worktrees that never became a pull request — the
 * same `readStrandedWork`/`findStrandedWork` fold `phm fleet stranded`
 * serves, over `<runsDir>/queue/status.json`'s kept list, the
 * `metrics/jobs.jsonl` finish events, each job's `.publish` sidecar and
 * the queue run markers, so this source and that surface can never
 * disagree. Until now finished-but-unshipped work had no item-level
 * surface here: the jobs-stuck source reads open run markers, the queue
 * sources read ready/router rows, the stuck-fixes source reads published
 * fix PRs, and every bus/feed/board read looks at work not yet claimed —
 * while a job that finished with real changes and then stopped short of
 * a PR (a publish abort, a safety-gate stop, an unexplained result) sat
 * invisible in a kept worktree, its diff at risk of being reaped or
 * forgotten. Each unrecovered stranded row lists once as a warn
 * `stranded-worktree` naming the job id, `since` the recorded finish
 * time (null when the ledger kept none — unknown stays unknown) and
 * `expiresAt` null: a stranded job waits for a republish or re-run,
 * never a guessed deadline; the job id is the item's own citation, so
 * `--job` matches. Rows a later job already recovered — or a verify
 * already proved on main — never list: their own next step says there
 * is nothing to do. The kept-list rule `phm fleet stranded` itself
 * reports applies — a verified-absent `queue/status.json` is 'missing'
 * (no kept worktree can be listed, so no finished work can be
 * stranded), a kept list that exists but cannot be read or a throwing
 * read is 'unavailable' — the stranded set is unknown, never an empty
 * list passed off as fact — and a known read with gaps (an unreadable
 * metrics ledger leaves finish times and sizes unknown, so the listed
 * rows are a floor) is 'degraded'.
 */
async function strandedWorkItems(read: NonNullable<UnifiedInboxOptions['readStrandedWork']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[]; coveredJobs: ReadonlySet<string> }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: StrandedWorkSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [], coveredJobs: new Set() }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [], coveredJobs: new Set() };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [], coveredJobs: new Set() };
  // Every job the kept-worktree fold evaluated — emitted rows and the
  // recovered/already-on-main rows it suppressed alike — is a job this
  // source already has a verdict on, so the stranded-branches source
  // below never lists the same job's pushed branch a second time.
  const coveredJobs = new Set(result.items.map(item => item.job));
  const items = result.items
    .filter((item) => item.recovered_by === null && item.verify !== 'already_on_main')
    .map((item): Omit<UnifiedInboxItem, 'priority'> => {
      const cause = item.cause.replaceAll('_', ' ');
      const size = item.diff_files === null ? 'size unknown'
        : `${item.diff_files} files, ${item.diff_lines === null ? 'lines unknown' : `${item.diff_lines} lines`}`;
      return {
        id: `stranded-work:${item.job}`,
        source: 'stranded-work',
        kind: 'stranded-worktree',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Job ${item.job} finished with changes but no pull request`, TITLE_MAX),
        detail: oneLine(`${item.repo} · ${item.lane} lane · ${cause} · ${size} — ${item.next_step}`, DETAIL_MAX) || null,
        since: item.finished_at,
        expiresAt: null,
        jobIds: [item.job],
        act: item.cause === 'abort_after_push'
          ? ['phm fleet stranded', 'phm fleet republish', 'phm fleet kept-worktrees']
          : ['phm fleet stranded', 'phm fleet kept-worktrees'],
      };
    });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items, coveredJobs };
}

/** The real stranded-work read: `readStrandedWork` on the shared runs
 * dir, its kept-worktree fold mapped onto the unified source states —
 * the same existence probe `jobs-stuck`/`stuck-fixes` apply: a
 * verified-absent `queue/status.json` means no kept worktree can be
 * listed, so no finished work can be stranded ('missing',
 * verified-empty); a status file that exists but whose kept list cannot
 * be read is 'unavailable' — the stranded set is unknown, never an
 * empty list passed off as fact; and a known read carrying gaps — an
 * unreadable metrics ledger leaves finish times and sizes unknown — is
 * 'degraded', the listed rows a floor. The read itself never throws on
 * missing files; a throwing read is 'unavailable' all the same. */
async function readStrandedWorkSource(options: { runsDir?: string; now?: () => number }): Promise<StrandedWorkSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    lstatSync(join(dir, 'queue', 'status.json'));
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', items: [] };
  }
  try {
    const report = await readStrandedWork({ runsDir: dir, now: options.now?.() });
    if (!report.known) return { state: 'unavailable', items: [] };
    return { state: report.gaps.length > 0 ? 'degraded' : 'healthy', items: report.items };
  } catch {
    return { state: 'unavailable', items: [] };
  }
}

/**
 * Finished jobs whose publish pushed `codex-bridge/<job>` and then aborted
 * before a pull request opened — the same `readStrandedBranches` fold `phm
 * jobs stranded` and the hourly digest's `strandedDigestLine` serve, over
 * every `<runsDir>/*.publish` log, so this source and those surfaces can
 * never disagree. The stranded-work source only sees kept worktrees: a job
 * whose worktree was reaped — or that never had one — still has its pushed
 * branch on record here, PR-less and invisible to every other pending-work
 * read. Each stranded row lists once as a warn `stranded-branch` naming
 * the job id, repo ('repo unknown' when the log kept no pull-request
 * hint), branch, abort reason ('unknown' when the log gave none), the
 * log's age and changed-file count (each 'unknown' when unrecorded) with
 * the fold's own next step in the detail — `since` the publish log's
 * recorded age (`ageHours` is the log mtime's age at the report's
 * 0.1-hour precision, so `since` can sit minutes off the true write;
 * `ageHours` null leaves `since` null rather than guessing) and
 * `expiresAt` null: a stranded branch waits for a recovery row or a
 * manual PR, never a guessed deadline; the job id is the item's own
 * citation, so `--job` matches. A job the stranded-work source already
 * accounts for — listed as `stranded-worktree` or evaluated and
 * suppressed as recovered/already-on-main — never lists twice: `coveredJobs`
 * is that source's whole evaluated set, so a kept-worktree verdict always
 * wins over the branch-level one. The branch read keeps no window,
 * matching `phm jobs stranded`'s default — a kept-worktree job stranded
 * before stranded-work's days window still surfaces here. `phm jobs
 * stranded`'s own verdicts apply — a runs dir that cannot be listed is
 * 'missing' (verified-absent: no publish log can exist), any other read
 * failure 'unavailable' — the stranded set is unknown, never an empty
 * list passed off as fact — and a report whose own status is 'unknown'
 * (some publish log unreadable, those jobs named in `unreadable`) is
 * 'degraded' with `pending` the listed rows as a floor.
 */
async function strandedBranchesItems(read: NonNullable<UnifiedInboxOptions['readStrandedBranches']>,
  options: UnifiedInboxOptions, coveredJobs: ReadonlySet<string>): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: StrandedBranchesSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const nowMs = (options.now ?? Date.now)();
  const degraded = result.state === 'degraded'
    ? ' · a publish log could not be read — the stranded set may be incomplete' : '';
  const items = result.branches
    .filter(branch => !coveredJobs.has(branch.job))
    .map((branch): Omit<UnifiedInboxItem, 'priority'> => {
      const age = branch.ageHours === null ? 'age unknown' : `${branch.ageHours}h old`;
      const files = branch.filesChanged === null ? 'files changed unknown' : `${branch.filesChanged} files changed`;
      const reason = branch.reason === 'unknown' ? 'abort reason unknown' : `aborted: ${branch.reason}`;
      return {
        id: `stranded-branches:${branch.job}`,
        source: 'stranded-branches',
        kind: 'stranded-branch',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Job ${branch.job} pushed ${branch.branch} but opened no PR`, TITLE_MAX),
        detail: oneLine(`${branch.repo ?? 'repo unknown'} · ${reason} · ${age} · ${files} — ${branch.next}${degraded}`, DETAIL_MAX) || null,
        since: branch.ageHours === null ? null : iso(nowMs - branch.ageHours * 3_600_000),
        expiresAt: null,
        jobIds: [branch.job],
        act: ['phm jobs stranded', 'phm jobs stranded --requeue --apply'],
      };
    });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real stranded-branches read: `readStrandedBranches` on the shared
 * runs dir — the same bounded publish-log scan `phm jobs stranded` and the
 * hourly digest serve. The fold never throws on missing files but does
 * throw when the runs dir itself cannot be listed: verified-absent is
 * 'missing' (no publish log can exist, so nothing can be stranded), any
 * other failure 'unavailable' — the stranded set is unknown, never an
 * empty list passed off as fact; the fold's own 'unknown' status — some
 * publish log unreadable — maps to 'degraded', the listed branches a
 * floor. */
async function readStrandedBranchesSource(options: { runsDir?: string; now?: () => number }): Promise<StrandedBranchesSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    const report = await readStrandedBranches(dir, { now: options.now?.() });
    return { state: report.status === 'unknown' ? 'degraded' : 'healthy', branches: report.branches };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', branches: [] };
  }
}

/** Deep links per dispatch-stuck cause: a lane refusal is fixed by moving
 * the row (`phm queue lane`), a worktree cleanup failure by inspecting the
 * worktrees, and an unrecognised cause by reading the raw event lines —
 * every item still leads with the `phm fleet stuck` diagnostic. */
const dispatchStuckActs = (job: DispatchStuckJob): readonly string[] => {
  if (job.cause === 'lane_refused_size' || job.cause === 'lane_refused_repo') {
    return ['phm fleet stuck', `phm queue lane ${job.job} <lane>`, 'phm queue'];
  }
  if (job.cause === 'worktree_cleanup_failed') return ['phm fleet stuck', 'phm fleet worktrees', 'phm queue'];
  return ['phm fleet stuck', 'phm fleet dispatch-events', 'phm queue'];
};

/**
 * Queued jobs dispatch keeps refusing or failing — the same
 * `findStuckJobs`/`readDispatchStuckJobs` fold `phm fleet stuck` and the
 * `fleet.stuck.v1` row of `phm fleet vitals` serve, over the tail of
 * `dispatch-events.log` plus the ready list's lane attribution, so this
 * source and those surfaces can never disagree. Until now a job the
 * dispatcher could never place — a lane refusing its size or repo every
 * tick, a worktree cleanup that keeps failing — had no item-level surface
 * here: the router-queue source lists only READY rows in
 * `queue/router-queue.md`, the queue-parked source lists only PARKED
 * rows, the jobs-stuck source reads run markers for jobs already
 * launched, and every bus/feed/board read looks at work not yet claimed —
 * while the refused job sat in the queue generating refusal events an
 * agent had to already know to look for. Each stuck row lists once as a
 * warn `dispatch-stuck` naming the job id — the same label `phm fleet
 * stuck` prints — `since` the first recorded refusal or failure (the
 * moment the stuck condition began) and `expiresAt` null: a refused job
 * waits for a lane move or a queue edit, never a guessed deadline; the
 * job id is the item's own citation, so `--job` matches. A degraded
 * ready read still lists every event-proven job — the events log, not
 * the ready list, proves the stuck set — but marks the source 'degraded'
 * and says so in the detail: lane attribution is a floor, never a
 * complete set.
 */
async function dispatchStuckItems(read: NonNullable<UnifiedInboxOptions['readDispatchStuck']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: DispatchStuckSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const degraded = result.state === 'degraded'
    ? ' · ready.tsv read degraded — lane may be misattributed' : '';
  const items = result.jobs.map((job): Omit<UnifiedInboxItem, 'priority'> => {
    const refused = job.kind.endsWith('_REFUSED');
    return {
      id: `dispatch-stuck:${job.job}`,
      source: 'dispatch-stuck',
      kind: 'dispatch-stuck',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Job ${job.job} cannot launch — dispatch keeps ${refused ? 'refusing' : 'failing'} it`, TITLE_MAX),
      detail: oneLine(`lane ${job.lane ?? 'unknown'} · waiting ${queueWaitLabel(job.ageSeconds)} · ${job.events} events · ${job.kind}${job.reason ? ` ${job.reason}` : ''} · ${job.action}${degraded}`, DETAIL_MAX) || null,
      since: job.firstSeen,
      expiresAt: null,
      jobIds: [job.job],
      act: dispatchStuckActs(job),
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real dispatch-stuck read: `readDispatchStuckJobs` on the shared
 * runs dir — the same bounded read `phm fleet stuck` and the
 * `fleet.stuck.v1` row of `phm fleet vitals` serve. `phm fleet stuck`'s
 * own health rule applies — the event log is the only witness a job is
 * being refused, so a missing or unreadable log leaves the stuck set
 * unknown ('unavailable', pending null), never an empty list passed off
 * as fact; a degraded ready read keeps every event-proven job but marks
 * the source 'degraded' — lane attribution is a floor. */
async function readDispatchStuckSource(options: { runsDir?: string; now?: () => number }): Promise<DispatchStuckSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    const report: DispatchStuckRead = await readDispatchStuckJobs({ runsDir: dir }, options.now?.() ?? Date.now());
    if (report.sources.events !== 'healthy') return { state: 'unavailable', jobs: [] };
    return { state: report.sources.ready === 'degraded' ? 'degraded' : 'healthy', jobs: report.jobs };
  } catch {
    return { state: 'unavailable', jobs: [] };
  }
}

/**
 * Jobs and lanes that count as launched or staffed but are not actually
 * running — the same `fleetNotRunning` fold `readFleetRunsDirState`
 * carries as `notRunning`, which `phm fleet held`, the fleet API's runs
 * view and the desktop share, so this source and those surfaces can
 * never disagree. Each row lists once under its own kind — warn
 * `held-launch` for a `<job>.launch` verdict that is not `launched`,
 * warn `launched-no-finish` for a launch quiet past the 60-minute
 * finish bound, warn `finished-no-publish` for a finish with no publish
 * record inside the fold's grace/window, info `idle-lane` for a lane at
 * launch target with nothing running and nothing queued — naming the
 * job id or lane, the fold's own reason and its one unblock step in
 * the detail. `since` is the row's recorded start, null when the fold
 * kept none (unknown stays unknown — an unparseable stamp degrades to
 * null, never a guessed clock); `expiresAt` stays null throughout: a
 * held launch, a silent job, a missing publish and an idle lane each
 * wait for their unblock step or a queue edit, never a guessed
 * deadline; no item is Mason-blocking. The three job kinds carry the
 * job id as the item's own citation, so `--job` matches; an idle lane
 * names a lane, never a job, and cites none. Item ids keep the fold's
 * kind in the ref (`fleet-held:<kind>:<job-or-lane>`) because one job
 * can hold rows of two kinds at once — a stale finished-no-publish
 * beside a fresh held relaunch — so the kind is part of the stable
 * identity, not decoration. A degraded read still lists every row the
 * fold proved but marks the source 'degraded' and says so in the
 * detail: the lane roster and the finish/publish evidence feed only
 * part of the fold, so the listed rows are a floor, never a complete
 * set.
 */
async function fleetHeldItems(read: NonNullable<UnifiedInboxOptions['readFleetHeld']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: FleetHeldSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const degraded = result.state === 'degraded'
    ? ' · status or metrics read degraded — the not-running set may be incomplete' : '';
  const items = result.rows.map((row): Omit<UnifiedInboxItem, 'priority'> => {
    const name = row.job_or_lane;
    const since = row.since !== null && !Number.isNaN(Date.parse(row.since)) ? row.since : null;
    const detail = oneLine(`${row.reason} — next: ${row.unblock}${degraded}`, DETAIL_MAX) || null;
    if (row.kind === 'idle_lane') {
      return {
        id: `fleet-held:idle-lane:${name}`, source: 'fleet-held', kind: 'idle-lane',
        severity: 'info', blocking: false,
        title: oneLine(`Lane ${name} has nothing running or queued`, TITLE_MAX),
        detail, since, expiresAt: null,
        act: ['phm fleet held', 'phm queue'],
      };
    }
    const job = { jobIds: [name] };
    if (row.kind === 'held_launch') {
      return {
        id: `fleet-held:held-launch:${name}`, source: 'fleet-held', kind: 'held-launch',
        severity: 'warn', blocking: false,
        title: oneLine(`Job ${name} held at launch`, TITLE_MAX),
        detail, since, expiresAt: null, ...job,
        act: ['phm fleet held'],
      };
    }
    if (row.kind === 'launched_no_finish') {
      return {
        id: `fleet-held:launched-no-finish:${name}`, source: 'fleet-held', kind: 'launched-no-finish',
        severity: 'warn', blocking: false,
        title: oneLine(`Job ${name} launched but never finished`, TITLE_MAX),
        detail, since, expiresAt: null, ...job,
        act: ['phm fleet held', `phm job show ${name}`],
      };
    }
    return {
      id: `fleet-held:finished-no-publish:${name}`, source: 'fleet-held', kind: 'finished-no-publish',
      severity: 'warn', blocking: false,
      title: oneLine(`Job ${name} finished but nothing published`, TITLE_MAX),
      detail, since, expiresAt: null, ...job,
      act: ['phm fleet held', 'phm fleet republish'],
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real fleet-held read: `readFleetRunsDirState` on the shared runs
 * dir — the same bounded projection `phm fleet held`, the fleet API's
 * runs view and the desktop serve. The state read never throws on
 * missing files; each source fails independently. A runs dir that
 * cannot be listed reports 'missing' (verified-absent: no launch record
 * can exist, so the not-running set is verified-empty); any other
 * failure is 'unavailable' — the set is unknown, never an empty list
 * passed off as fact. The fold draws on three witnesses — the launch
 * records (always scanned), the `queue/status.json` lane roster and the
 * `metrics/jobs.jsonl` tail — so a read whose status or metrics source
 * is not 'healthy' leaves part of the set unproven: 'degraded', the
 * listed rows a floor. A degraded claimed/events/drop/switches/
 * claudeLane source changes no row — only detail text — so it stays
 * 'healthy'. */
async function readFleetHeldSource(options: { runsDir?: string; now?: () => number }): Promise<FleetHeldSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let state: FleetRunsDirState;
  try { state = await readFleetRunsDirState({ runsDir: dir, now: options.now }); }
  catch { return { state: 'unavailable', rows: [] }; }
  if (state.sourceState === 'missing') return { state: 'missing', rows: [] };
  const partial = state.sources.status !== 'healthy' || state.sources.metrics !== 'healthy';
  return { state: partial ? 'degraded' : 'healthy', rows: state.notRunning ?? [] };
}

/** The guardian-off verdict as an inbox item — shared by the healthy read
 * (switch set, status table readable) and the degraded read (switch set,
 * status table unreadable, `suffix` says so). `since` stays null: the
 * switch file's set time is not recorded anywhere the read can prove, so
 * the item's age is unknown rather than guessed. */
function mainGuardianOffItem(suffix: string): Omit<UnifiedInboxItem, 'priority'> {
  return {
    id: 'main-health:guardian-off',
    source: 'main-health',
    kind: 'main-guardian-off',
    severity: 'warn',
    blocking: false,
    title: oneLine('Main guardian switched off (MAIN_GUARDIAN_OFF)', TITLE_MAX),
    detail: oneLine(`queue/MAIN_GUARDIAN_OFF is present — red default branches are not being fixed${suffix}`, DETAIL_MAX) || null,
    since: null,
    expiresAt: null,
    act: ['phm fleet main-health'],
  };
}

/** The stale-status verdict as an inbox item — `statusAt` is the table's
 * own last-write stamp, so it is also the item's `since` (null when the
 * stamp never parsed — the "no status file" case the drawer names). */
function mainGuardianStaleItem(statusAt: string | null): Omit<UnifiedInboxItem, 'priority'> {
  const since = statusAt !== null && !Number.isNaN(Date.parse(statusAt)) ? statusAt : null;
  return {
    id: 'main-health:guardian-stale',
    source: 'main-health',
    kind: 'main-guardian-stale',
    severity: 'warn',
    blocking: false,
    title: oneLine(statusAt === null
      ? 'Main guardian status has no parseable stamp'
      : 'Main guardian status is stale', TITLE_MAX),
    detail: oneLine(`The status table's last write is ${statusAt ?? 'unknown'} — past the 30-minute bound red mains may be going unseen`, DETAIL_MAX) || null,
    since,
    expiresAt: null,
    act: ['phm fleet main-health'],
  };
}

/**
 * The main-health source: `readFleetMainHealth`'s verdicts mapped onto
 * the unified source states — the same rows the `phm fleet main-health`
 * table, the runs-history route and the Verse needs-you drawer print, so
 * an agent checking "what needs attention" finally sees a red default
 * branch no fix job is repairing, a switched-off guardian or a stale
 * status table without already knowing the fleet command to run. A red
 * repo lists only while `fixJobs` is empty — the read already retires
 * empty-finished attempts into `emptyAttempts`/`retryHold`, so a listed
 * row is a failure no live job is repairing and a red repo whose fix is
 * still open stays out (that job's own surfaces carry it); `retryHold`
 * rows title as exhausted retries since further automatic attempts are
 * held. The guardian verdicts mirror the drawer's own fold: off lists
 * once, and stale lists only when the guardian is not off — the switch
 * explains the silence. `since` is each row's own recorded time
 * (`checkedAt`, `statusAt`), null when unparseable — never a guessed
 * clock — and `expiresAt` stays null: each waits for a fix, a switch
 * flip or a guardian write. The read's state maps through: an
 * unreadable status table with the off switch proven set is 'degraded'
 * listing just the off item — `pending` counts that one proven row as a
 * floor while the red set stays unknown — an unreadable table alone is
 * 'unavailable' with pending null, and a clean read is 'healthy' with
 * the real count.
 */
async function mainHealthItems(read: NonNullable<UnifiedInboxOptions['readMainHealth']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: MainHealthSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.source === 'unavailable') {
    if (!result.guardianOff) return { report: { state: 'unavailable', pending: null }, items: [] };
    return { report: { state: 'degraded', pending: 1 }, items: [mainGuardianOffItem(' · status table unreadable')] };
  }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const repo of result.repos) {
    if (repo.state !== 'red' || repo.fixJobs.length > 0) continue;
    const since = repo.checkedAt !== null && !Number.isNaN(Date.parse(repo.checkedAt)) ? repo.checkedAt : null;
    const detail = [
      repo.failingCheck ?? 'unknown check',
      `sha ${repo.sha === null ? 'unknown' : repo.sha.slice(0, 7)}`,
      `checked ${repo.checkedAt ?? 'unknown'}`,
      ...(repo.nightlyRed === null ? [] : [`nightly ${repo.nightlyRed}`]),
      ...(repo.retryHold ? [`${repo.emptyAttempts} empty fix attempts — retries held`] : []),
    ].join(' · ');
    items.push({
      id: `main-health:red:${repo.repo}`,
      source: 'main-health',
      kind: 'main-red',
      severity: 'high',
      blocking: false,
      title: oneLine(repo.retryHold
        ? `${repo.repo} ${repo.branch} is red — fix retries exhausted`
        : `${repo.repo} ${repo.branch} is red — no fix job`, TITLE_MAX),
      detail: oneLine(detail, DETAIL_MAX) || null,
      since,
      expiresAt: null,
      act: ['phm fleet main-health', 'phm fleet main-red-age'],
    });
  }
  if (result.guardianOff) items.push(mainGuardianOffItem(''));
  else if (result.stale) items.push(mainGuardianStaleItem(result.statusAt));
  return { report: { state: 'healthy', pending: pendingCount('healthy', items.length) }, items };
}

/** The freshness bound a pool-primary mirror snapshot must stay inside
 * for this read to trust it — the same 120-second `MIRROR_FRESH_MS`
 * nodes-view applies before it treats `primary-mirror.json` evidence as
 * current: older than this, the snapshot cannot prove which jobs still
 * wait, so the read reports 'unavailable' rather than listing stale
 * pending work as if it were live. */
const NODE_POOL_MIRROR_FRESH_MS = 120_000;

/** `enqueuedAt` as an ISO `since`, or null when the record's stamp is
 * absent or outside the safe Date range — unknown stays unknown, never a
 * guessed clock. */
function nodePoolSince(enqueuedAt: number | null): string | null {
  return enqueuedAt !== null && Number.isSafeInteger(enqueuedAt) && enqueuedAt >= 0 &&
    enqueuedAt <= 8_640_000_000_000_000 ? iso(enqueuedAt) : null;
}

/**
 * The node-pool source: the drive.nodes registry's unrouted and unscoped
 * pending jobs mapped onto the unified source states — the same
 * `planRoutes` verdict `phm node plan`, `phm node status` and `phm node
 * pull` share, so this source and those surfaces can never disagree.
 * Each row lists once under its own kind — warn `node-pool-blocked`
 * naming the structural fix the router printed (join, rejoin with caps,
 * sign in, re-enqueue), info `node-pool-waiting` for a job only
 * capacity blocks (the router's own wait-or-recover text), warn
 * `node-pool-unscoped` for a pending job with no owner scope. `since`
 * is the record's `enqueuedAt`, null when the job predates the field;
 * `expiresAt` stays null throughout — a stranded job waits for a node,
 * a rejoin or a re-enqueue, never a guessed deadline; no item is
 * Mason-blocking. The job id is the item's own citation, so `--job`
 * matches, and item ids keep the class in the ref
 * (`node-pool:blocked:<job>`, `node-pool:waiting:<job>`,
 * `node-pool:unscoped:<job>`). A throwing or unverifiable read reports
 * 'unavailable' — the pending set is unknown, never an empty list
 * passed off as fact.
 */
async function nodePoolItems(read: NonNullable<UnifiedInboxOptions['readNodePool']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let result: NodePoolSourceRead;
  try { result = await read({ now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const degraded = result.state === 'degraded'
    ? ' · registry read degraded — the unrouted set may be incomplete' : '';
  const items = result.rows.map((row): Omit<UnifiedInboxItem, 'priority'> => {
    const since = nodePoolSince(row.enqueuedAt);
    const job = { jobIds: [row.jobId] };
    if (row.kind === 'unscoped') {
      return {
        id: `node-pool:unscoped:${row.jobId}`, source: 'node-pool', kind: 'node-pool-unscoped',
        severity: 'warn', blocking: false,
        title: oneLine(`Node-pool job ${row.jobId} has no owner scope`, TITLE_MAX),
        detail: oneLine(`pending with no owner scope — the router never assigns it and no node can pull it; re-enqueue it with --owner${degraded}`, DETAIL_MAX) || null,
        since, expiresAt: null, ...job,
        act: ['phm node plan', 'phm node status'],
      };
    }
    if (row.kind === 'waiting') {
      return {
        id: `node-pool:waiting:${row.jobId}`, source: 'node-pool', kind: 'node-pool-waiting',
        severity: 'info', blocking: false,
        title: oneLine(`Node-pool job ${row.jobId} is waiting for capacity`, TITLE_MAX),
        detail: oneLine(`${row.fix ?? 'no live node has a free slot for it'}${degraded}`, DETAIL_MAX) || null,
        since, expiresAt: null, ...job,
        act: ['phm node plan', 'phm node status'],
      };
    }
    return {
      id: `node-pool:blocked:${row.jobId}`, source: 'node-pool', kind: 'node-pool-blocked',
      severity: 'warn', blocking: false,
      title: oneLine(`Node-pool job ${row.jobId} has no node that can take it`, TITLE_MAX),
      detail: oneLine(`${row.fix ?? 'no live node can take it'}${degraded}`, DETAIL_MAX) || null,
      since, expiresAt: null, ...job,
      act: ['phm node plan', 'phm node status'],
    };
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/**
 * The real node-pool read: `readNodesRegistry` for the drive.nodes
 * snapshot, then `planRoutes` — the same placement verdict `phm node
 * plan`, `phm node status` and `phm node pull` apply, so this source and
 * those surfaces can never disagree. The registry's own states map
 * through: a verified-absent standalone store is 'missing' (no node
 * store exists, so no job can be queued), a worker role — whose
 * authoritative state lives on the pool primary/backup this host cannot
 * read — a corrupt or unreadable store, and a pool mirror older than
 * NODE_POOL_MIRROR_FRESH_MS are 'unavailable' (the pending set is
 * unknown, never an empty list). Unrouted assignments classify by the
 * same fences the router applies: a job with no live node in its owner
 * scope, or whose every in-scope node carries a `jobBlockers` entry, is
 * 'blocked'; a job with at least one fence-clean in-scope node is only
 * capacity-blocked and lists 'waiting'. Routable jobs with no owner
 * scope never reach planRoutes — the router skips them by design — so
 * they list 'unscoped' from the state rows directly. Never throws.
 */
function readNodePoolSource(options: { now?: () => number } = {}): NodePoolSourceRead {
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return { state: 'unavailable', rows: [] };
  let registry: NodesRegistry;
  try { registry = readNodesRegistry(); }
  catch { return { state: 'unavailable', rows: [] }; }
  if (registry.source === 'none') return { state: 'missing', rows: [] };
  // 'elsewhere' is a pool worker: the authoritative jobs live on the
  // primary/backup this host cannot read, so the pending set is unknown
  // here — never an empty list passed off as fact.
  if (registry.source === 'elsewhere' || registry.state === null) {
    return { state: 'unavailable', rows: [] };
  }
  const state = registry.state;
  // A pool mirror is evidence, not authority: only a snapshot inside the
  // view's freshness bound can prove which jobs still wait.
  if (registry.source === 'pool-mirror' &&
      (state.observedAt > nowMs || nowMs - state.observedAt > NODE_POOL_MIRROR_FRESH_MS)) {
    return { state: 'unavailable', rows: [] };
  }
  const plan = planRoutes(state, nowMs);
  const live = liveNodes(state, nowMs);
  const jobsById = new Map(state.jobs.map(job => [job.id, job]));
  const rows: NodePoolJobRow[] = [];
  for (const assignment of plan) {
    if (assignment.nodeId !== null) continue;
    const job = jobsById.get(assignment.jobId);
    if (job === undefined || job.owner === undefined) continue;
    const inScope = live.filter(node => node.owners?.includes(job.owner!) === true);
    const fenceClean = inScope.some(node => jobBlockers(node, job).length === 0);
    rows.push({
      jobId: job.id,
      kind: inScope.length === 0 || !fenceClean ? 'blocked' : 'waiting',
      fix: assignment.fix ?? null,
      enqueuedAt: job.enqueuedAt ?? null,
    });
  }
  for (const job of state.jobs) {
    if (!routable(job, nowMs) || job.owner !== undefined) continue;
    rows.push({ jobId: job.id, kind: 'unscoped', fix: null, enqueuedAt: job.enqueuedAt ?? null });
  }
  return { state: 'healthy', rows };
}

/** The freshness bound a live invocation's verdict is judged against — the
 * same 30-minute `maxAgeMs` `phm fleet apps-recovery-check` callers and the
 * operator glance pass by convention: older than this with no terminal
 * outcome, the run is 'stale' (silent), never 'healthy'. */
const APPS_RECOVERY_MAX_AGE_MS = 30 * 60_000;
/** A terminal-'failed' verdict lists only inside the same 24-hour window the
 * apps-watch/apps-recovery-bus announcement envelopes carry as their TTL —
 * the failure stays a pending incident while its announcement would still be
 * live on the bus, then ages out of the view like the envelope itself. */
const APPS_RECOVERY_FAILED_WINDOW_MS = 24 * 3_600_000;

/** The app names an incident line carries — the same rule
 * `appsRecoveryIncident` applies: apps whose retained observation is not
 * provably running, falling back to the observed list, first three names
 * plus a "+N" tail, 'apps' when the store kept none. */
function appsRecoveryIncidentApps(row: AppsRecoverySourceRead['invocations'][number]): string {
  const down = row.retainedObservedState?.filter(item => item.observedRunning !== true).map(item => item.app);
  const names = down !== undefined && down.length > 0 ? down : row.observedApps ?? [];
  return names.length === 0 ? 'apps'
    : names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '');
}

/**
 * Apps-watch supervision runs whose retained verdict is still an open
 * incident — the same `readAppsRecoveryInvocations`/`appsRecoveryVerdict`
 * fold `phm fleet apps-recovery-state`, `apps-recovery-check`,
 * `apps-recovery-wait`, `apps-recovery-batch` and `phm fleet glance` serve,
 * over `<runsDir>/bus-inbox`'s retained `apps-watch.*` events, so this
 * source and those surfaces can never disagree. Until now a failing or
 * silent supervision run had no item-level surface here: the bus source
 * lists only pending envelopes, and the glance is a status line an agent
 * had to already know to run — while a watch cycling against dead apps or
 * one that stopped reporting sat invisible in the one view an agent checks
 * for work. A live invocation (`terminalOutcome` null) whose verdict is
 * 'unhealthy' lists as warn `apps-recovery-retrying` naming the apps still
 * down, one 'stale' — silent past the freshness bound — as warn
 * `apps-recovery-silent`; a 'terminal' verdict lists only on
 * `terminalOutcome === 'failed'` inside the announcement window as high
 * `apps-recovery-failed` — 'completed'/'cancelled' runs are finished
 * history their summary already announced, and 'healthy'/'unknown'
 * verdicts never fabricate an incident. `since` is the invocation's latest
 * retained event time (null when none parses — unknown stays unknown);
 * `expiresAt` is null for live rows — an unhealthy or silent run waits for
 * repair, never a guessed deadline — or the announcement window's end for
 * a failed one. The verdict is computed with the same `maxAgeMs` the
 * check CLI and glance use; a truncated projection or one whose scan
 * skipped damaged retained rows already answers 'unknown' for every live
 * row, so only proven verdicts list. The invocation id is embedded in
 * each act so one copy-paste probes exactly this run. No item names a
 * job and none is Mason-blocking.
 */
function appsRecoveryItems(read: NonNullable<UnifiedInboxOptions['readAppsRecovery']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const nowMs = (options.now ?? Date.now)();
  const verdictOf = installedAppsRecovery?.verdict;
  if (verdictOf === undefined) return { report: { state: 'unavailable', pending: null }, items: [] };
  let projection: AppsRecoverySourceRead;
  try { projection = read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const state: UnifiedInboxSourceState = projection.availability !== 'available' ? 'unavailable'
    : projection.truncated || (projection.skipped ?? 0) > 0 ? 'degraded' : 'healthy';
  if (state === 'unavailable') return { report: { state, pending: null }, items: [] };
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const row of projection.invocations) {
    const verdict = verdictOf(projection, row.invocationId, APPS_RECOVERY_MAX_AGE_MS, nowMs);
    const since = Number.isFinite(row.latestTime) ? iso(row.latestTime) : null;
    const acts = [
      `phm fleet apps-recovery-check --invocation ${row.invocationId} --max-age-ms ${APPS_RECOVERY_MAX_AGE_MS} --json`,
      'phm fleet apps-recovery-state --json',
    ];
    if (verdict.verdict === 'unhealthy') {
      items.push({
        id: `apps-recovery:${row.invocationId}`,
        source: 'apps-recovery',
        kind: 'apps-recovery-retrying',
        severity: 'warn',
        blocking: false,
        title: oneLine(`App recovery retrying: ${appsRecoveryIncidentApps(row)}`, TITLE_MAX),
        detail: oneLine(`${row.consecutiveFailures} consecutive failed cycles · ${row.totalFailedCycles} total · invocation ${row.invocationId}`, DETAIL_MAX) || null,
        since,
        expiresAt: null,
        act: acts,
      });
    } else if (verdict.verdict === 'stale') {
      const silentMin = verdict.ageMs === null ? null : Math.floor(verdict.ageMs / 60_000);
      items.push({
        id: `apps-recovery:${row.invocationId}`,
        source: 'apps-recovery',
        kind: 'apps-recovery-silent',
        severity: 'warn',
        blocking: false,
        title: oneLine(silentMin === null ? 'App recovery silent' : `App recovery silent for ${silentMin} min`, TITLE_MAX),
        detail: oneLine(`no retained event inside the freshness window · invocation ${row.invocationId}`, DETAIL_MAX) || null,
        since,
        expiresAt: null,
        act: acts,
      });
    } else if (verdict.verdict === 'terminal' && verdict.terminalOutcome === 'failed' &&
      (!Number.isFinite(row.latestTime) || nowMs - row.latestTime <= APPS_RECOVERY_FAILED_WINDOW_MS)) {
      items.push({
        id: `apps-recovery:${row.invocationId}`,
        source: 'apps-recovery',
        kind: 'apps-recovery-failed',
        severity: 'high',
        blocking: false,
        title: oneLine(`App recovery failed: ${appsRecoveryIncidentApps(row)}`, TITLE_MAX),
        detail: oneLine(`terminal outcome failed · ${row.totalFailedCycles} failed cycles · invocation ${row.invocationId}`, DETAIL_MAX) || null,
        since,
        expiresAt: Number.isFinite(row.latestTime) ? iso(row.latestTime + APPS_RECOVERY_FAILED_WINDOW_MS) : null,
        act: acts,
      });
    }
  }
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/** The real apps-recovery read: `readAppsRecoveryInvocations` on the shared
 * runs dir — the same bounded retained-history scan `phm fleet
 * apps-recovery-state` serves. The projection never throws on a missing
 * store (an absent bus-inbox reads 'available' with no events); a throwing
 * seam is 'unavailable', never an empty incident list passed off as fact. */
function readAppsRecoverySource(options: { runsDir?: string; now?: () => number }): AppsRecoverySourceRead {
  if (installedAppsRecovery === undefined) throw new Error('apps-recovery source not installed');
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  return installedAppsRecovery.read(dir);
}
/** Incident-file scan bound — `bus/core` holds a handful of live
 * `INCIDENT-*` files (Eng Ops files one per open detector condition), so
 * this cap only trips on a foreign or damaged store. */
const AUTOFIX_INCIDENT_MAX_FILES = 1024;
/** The incidents-ledger read bound. Autofix outcome rows dedup on repeat
 * results (`runAutofix` records a status line only when it differs from
 * the key's previous one), so a persistently stuck incident's last row
 * can be arbitrarily old — the open fold needs the WHOLE history to find
 * each key's latest non-failed outcome, and a cut tail could lose the
 * closing line and misclassify exactly the stuck rows this source exists
 * to show. 32 MiB is far past any plausible append-only ledger; beyond it
 * the read is 'unavailable', never a partial fold passed off as the
 * outcome history. */
const AUTOFIX_INCIDENTS_LEDGER_MAX_BYTES = 32 * 1024 * 1024;

/** The private-store gate every bounded record read here shares (the
 * same check `readCosDeliverySource` applies): a symlinked,
 * non-directory, other-writable or foreign-owned store fails it, so its
 * contents are untrusted — 'unavailable', never a partial list. */
const autofixStoreDirSafe = (stat: { isSymbolicLink(): boolean; isDirectory(): boolean; mode: number; uid: number }): boolean =>
  !stat.isSymbolicLink() && stat.isDirectory() &&
  (process.platform === 'win32' || (stat.mode & 0o022) === 0) &&
  (process.getuid === undefined || stat.uid === process.getuid());

/**
 * The real autofix-incidents read: a bounded, read-only scan of the
 * runs dir's `bus/core/` for `INCIDENT-<key>.md` files — the same names
 * `self_aware.py` files and `runAutofix` works each tick — folded against
 * the whole `ledger/incidents.jsonl` outcome history through
 * `readIncidentStatusesDetailed`/`terminalIncident`/`incidentOutcomeClosed`,
 * the exact predicate the pass's skip check applies, so this source and
 * `phm autofix` can never disagree on which incidents are still open.
 * Only fixer-owned prefixes reach the fold — `parseIncidentFilename`'s
 * unknown-prefix rejection is recognized and excluded (autofix's
 * 'refused'/'unknown-prefix' verdict is final by contract; the incident
 * lane owns those keys). The scan stats names only — the incident
 * markdown body is never opened, the writer's own invariant — and reads
 * the ledger whole through `readStableRegularFile` under the ledger dir
 * so a damaged row counts as skipped coverage, never a guessed outcome.
 * A verified-absent `bus/core` dir is 'missing' (no incident file was
 * ever filed); an unsafe or unlistable dir, an uninspectable ledger dir,
 * or an unreadable/oversized ledger 'unavailable' — no incident's open
 * state is then proven, so pending stays null rather than an empty list
 * passed off as fact; a missing ledger is a verified-empty outcome
 * history (every incident then lists as never attempted); off-contract
 * filenames, unstat-able files and damaged ledger rows report 'degraded'
 * with the proven incidents as a floor. The read never writes and takes
 * no lock.
 */
function readAutofixIncidentsSource(options: { runsDir?: string; now?: () => number }): AutofixIncidentsSourceRead {
  const empty = { incidents: [] as AutofixIncidentPending[], skipped: 0 };
  const runsDir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const dir = incidentDir(runsDir);
  let dirStat;
  try { dirStat = lstatSync(dir); }
  catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', ...empty };
  }
  if (!autofixStoreDirSafe(dirStat)) return { state: 'unavailable', ...empty };
  let names: string[];
  try { names = readdirSync(dir); }
  catch { return { state: 'unavailable', ...empty }; }

  // The outcome history: a missing ledger dir or file is a verified-empty
  // history — every incident is then never-attempted and lists open. An
  // uninspectable dir or an unreadable/oversized file leaves every open
  // verdict unproven, so the whole read is 'unavailable'.
  const ledgerDir = join(runsDir, 'ledger');
  let statusLines: IncidentStatusLine[] = [];
  let ledgerSkipped = 0;
  let ledgerStat;
  try { ledgerStat = lstatSync(ledgerDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return { state: 'unavailable', ...empty };
  }
  if (ledgerStat !== undefined) {
    if (!autofixStoreDirSafe(ledgerStat)) return { state: 'unavailable', ...empty };
    // A missing ledger file is a verified-empty outcome history; any
    // other lstat failure leaves every open verdict unproven.
    let fileStat;
    try { fileStat = lstatSync(incidentsLedgerPath(runsDir)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return { state: 'unavailable', ...empty };
      fileStat = undefined;
    }
    if (fileStat !== undefined) {
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) return { state: 'unavailable', ...empty };
      const read = readStableRegularFile(incidentsLedgerPath(runsDir), {
        anchorPath: ledgerDir,
        maxFileBytes: AUTOFIX_INCIDENTS_LEDGER_MAX_BYTES,
        remainingBytes: AUTOFIX_INCIDENTS_LEDGER_MAX_BYTES,
      });
      if (!read.ok) return { state: 'unavailable', ...empty };
      const folded = readIncidentStatusesDetailed(read.text);
      statusLines = folded.lines;
      ledgerSkipped = folded.skipped;
    }
  }

  const byKey = new Map<string, IncidentStatusLine[]>();
  for (const line of statusLines) {
    const rows = byKey.get(line.key);
    if (rows === undefined) byKey.set(line.key, [line]);
    else rows.push(line);
  }

  const nowMs = (options.now ?? Date.now)();
  const stuckMs = DEFAULT_STUCK_MIN * 60_000;
  const incidents: AutofixIncidentPending[] = [];
  let skipped = ledgerSkipped;
  let truncated = false;
  let seen = 0;
  for (const name of names.filter(n => n.startsWith('INCIDENT-')).sort()) {
    const parsed = parseIncidentFilename(name);
    // A malformed INCIDENT-* name is off-contract coverage; an
    // unknown-prefix key is recognized but owns no fixer — autofix's
    // 'refused'/'unknown-prefix' verdict is final and the incident lane
    // owns it, so neither counts as a skipped file.
    if (parsed === null) { skipped += 1; continue; }
    if (!('fixer' in parsed)) continue;
    if (seen >= AUTOFIX_INCIDENT_MAX_FILES) { truncated = true; break; }
    seen += 1;
    let fileStat;
    try { fileStat = lstatSync(join(dir, name)); }
    catch { skipped += 1; continue; }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) { skipped += 1; continue; }
    const rows = byKey.get(parsed.key) ?? [];
    const terminal = terminalIncident(rows, parsed.key);
    if (terminal !== null && incidentOutcomeClosed(terminal, nowMs, stuckMs, parsed.fixer)) continue;
    incidents.push({
      key: parsed.key,
      fixer: parsed.fixer,
      file: name,
      mtimeMs: fileStat.mtimeMs,
      last: rows.length === 0 ? null : rows[rows.length - 1]!,
      outcomes: rows.length,
    });
  }
  return { state: skipped > 0 || truncated ? 'degraded' : 'healthy', incidents, skipped };
}

/**
 * Eng Ops incident files the autofix pass still owes an outcome on —
 * `<runsDir>/bus/core/INCIDENT-<key>.md` names folded against the whole
 * `ledger/incidents.jsonl` outcome history through `readAutofixIncidentsSource`,
 * so this source and `phm autofix`'s own skip check can never disagree on
 * which incidents are open. Until now an incident whose fixer kept
 * failing — or whose refusal never reached a closing reason — retried
 * silently every tick: the pass prints only its current-run lines, and
 * `phm improve discover` needs repeated adverse evidence before it mints
 * work, so the stuck set had no item-level surface. Each open incident
 * lists once: warn `autofix-incident-failed` when the latest recorded
 * outcome is 'failed', warn `autofix-incident-open` when it is a
 * retryable 'refused' (autofix declines the incident every pass), info
 * `autofix-incident-open` when none exists or a release-stuck-draft
 * 'fixed' has aged past its re-nudge window. `since` is the incident
 * file's mtime — when Eng Ops last wrote it — `expiresAt` null: each
 * waits for a fixer outcome or an Eng Ops withdrawal, never a guessed
 * deadline. No item names a job and none is Mason-blocking; the act is
 * the pass's own dry-run report.
 */
function autofixIncidentItems(read: NonNullable<UnifiedInboxOptions['readAutofixIncidents']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: AutofixIncidentsSourceRead;
  try { result = read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const incident of result.incidents) {
    const last = incident.last;
    const failed = last?.status === 'failed';
    const retryableRefusal = !failed && last?.status === 'refused';
    const outcome = last === null ? 'no recorded outcome'
      : `last ${last.status}/${last.reason} at ${last.ts}`;
    items.push({
      id: `autofix-incidents:${incident.key}`,
      source: 'autofix-incidents',
      kind: failed ? 'autofix-incident-failed' : 'autofix-incident-open',
      severity: failed || retryableRefusal ? 'warn' : 'info',
      blocking: false,
      title: oneLine(`${failed ? 'Autofix fix failing' : 'Autofix incident open'}: ${incident.key}`, TITLE_MAX),
      detail: oneLine(`fixer ${incident.fixer} · ${outcome} · ${incident.outcomes} recorded outcome${incident.outcomes === 1 ? '' : 's'}`, DETAIL_MAX) || null,
      since: iso(incident.mtimeMs),
      expiresAt: null,
      act: ['phm autofix --json'],
    });
  }
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}


/** Display label and deep links per channel-health leg; telegram's diagnostic is the comms-health read — `phm fleet comms-health` on the fleet surface, `phm comms health` on the comms spelling — not `phm fleet channel-health`, which proves the Slack/iMessage bridge receipts. */
const channelHealthPresentation = (channel: string): { label: string; acts: readonly string[] } =>
  channel === 'slack'
    ? { label: 'Slack', acts: ['phm fleet channel-health', 'phm channels slack status', 'phm channels'] }
    : channel === 'imessage'
      ? { label: 'iMessage', acts: ['phm fleet channel-health', 'phm imessage doctor', 'phm channels'] }
      : { label: 'Telegram', acts: ['phm fleet comms-health --json', 'phm comms cycle', 'phm channels'] };

/**
 * Owner-channel transport health — the slack and iMessage bridges through
 * `readChannelHealth` (the same projection `phm fleet channel-health` and
 * `phm channels` serve) and the Telegram poller through `telegramEnabled` +
 * `readTelegramHealth` (the same read `phm comms health --json` serves), so
 * this source and those surfaces can never disagree. Until now a dead
 * bridge or a stale poller was invisible here: `phm channels` could show a
 * channel ready while its process was gone, and an agent had to already
 * know which diagnostic to run to learn owner traffic was not flowing. A
 * configured bridge that is BLOCKED lists as `channel-blocked` (high — the
 * transport is provably down), DEGRADED as `channel-degraded` and UNKNOWN as
 * `channel-unknown` (warn — evidence incomplete or a receipt overdue,
 * never called a decision); a channel nobody configured (`BLOCKED` with
 * `configured:false`, the overview's 'not-set-up' row) and a LIVE one never
 * list — setup state is not pending work. The telegram leg lists only when
 * `telegramEnabled` — the same gate the comms cycle's poll applies — as one
 * `channel-degraded` item naming each failed check (a recorded poll error,
 * no poll inside the 7-minute liveness window, no successful poll yet); an
 * unreadable main config or a throwing poll read lists `channel-unknown`
 * instead. `since`/`expiresAt` stay null throughout: health keeps no
 * condition-start time and a degraded channel waits for repair, never a
 * guessed deadline; no item names a job. Either leg's own failure degrades
 * the source — a throwing bridge read proves nothing about
 * slack/imessage while the telegram verdicts still list, and a throwing
 * config or poll read is itself the `channel-unknown` evidence — so
 * 'unavailable' and 'missing' never apply: this is a live probe of running
 * transports, not a store that can be absent.
 */
async function channelHealthItems(options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[]; covered: ReadonlySet<string> }> {
  const nowMs = (options.now ?? Date.now)();
  const runsDir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  const covered = new Set<string>();
  let bridgesFailed = false;
  try {
    const report = await (options.readChannelHealth ?? readChannelHealth)({ now: () => new Date(nowMs), runsDir });
    for (const health of report.channels) {
      // LIVE is verified flow; BLOCKED with configured:false is the
      // overview's 'not-set-up' row — a channel nobody enabled is not
      // pending work. Every other verdict lists, including UNKNOWN with
      // configured:false (the config itself could not be read).
      if (health.state === 'LIVE' || (health.state === 'BLOCKED' && !health.configured)) continue;
      covered.add(health.channel);
      const { label, acts } = channelHealthPresentation(health.channel);
      const kind: UnifiedInboxKind = health.state === 'BLOCKED' ? 'channel-blocked'
        : health.state === 'DEGRADED' ? 'channel-degraded' : 'channel-unknown';
      const reasons = health.missing.map((m) => m.trim()).filter((m) => m !== '');
      // A DEGRADED verdict can arrive with an empty reason list when the
      // only trigger is an inbound unanswered past the reply grace — say
      // so rather than reporting an empty detail.
      if (health.state === 'DEGRADED' && reasons.length === 0) {
        reasons.push(health.unansweredCount > 0
          ? `${health.unansweredCount} inbound request${health.unansweredCount === 1 ? '' : 's'} unanswered past the reply grace`
          : 'a receipt is overdue or a send failed');
      }
      if (health.unansweredCount > 0 && !reasons.some((r) => r.includes('unanswered'))) {
        reasons.push(`${health.unansweredCount} inbound request${health.unansweredCount === 1 ? '' : 's'} unanswered`);
      }
      items.push({
        id: `channel-health:${health.channel}`,
        source: 'channel-health',
        kind,
        severity: health.state === 'BLOCKED' ? 'high' : 'warn',
        blocking: false,
        title: oneLine(`${label} channel ${health.state === 'UNKNOWN' ? 'state unknown' : health.state.toLowerCase()}`, TITLE_MAX),
        detail: oneLine(reasons.join('; ') || 'channel state could not be verified', DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: acts,
      });
    }
  } catch { bridgesFailed = true; }

  let telegramUnknown: string | null = null;
  let cfg: AshlrConfig | null = null;
  try { cfg = (options.readChannelConfig ?? loadConfigReadOnlyStrict)(); }
  catch { telegramUnknown = 'the main config could not be read — the poller health cannot be verified'; }
  // telegramEnabled gates on the same predicate the comms cycle's poll
  // applies; it stays inside its own try so a malformed config shape or a
  // credential-read failure degrades this leg instead of throwing.
  let telegramActive = false;
  if (cfg !== null && telegramUnknown === null) {
    try { telegramActive = telegramEnabled(cfg); }
    catch { telegramUnknown = 'the telegram configuration could not be verified'; }
  }
  if (telegramActive) {
    let poll: ReturnType<typeof readTelegramHealth> | null = null;
    try { poll = (options.readTelegramPoll ?? readTelegramHealth)(cfg!); }
    catch { telegramUnknown = 'the poller health read failed — its state is unknown'; }
    if (poll !== null) {
      const issues: string[] = [];
      const pollError = typeof poll.error === 'string' && poll.error !== '' ? poll.error : null;
      if (pollError !== null) issues.push(`last recorded poll failed (${pollError})`);
      const lastPoll = typeof poll.lastPoll === 'string' ? poll.lastPoll : null;
      if (poll.pollerAlive !== true) {
        issues.push(lastPoll === null
          ? 'no poll recorded — the comms cycle has never run'
          : `no poll within the last 7 minutes (last poll ${lastPoll})`);
      }
      if (typeof poll.lastSuccess !== 'string') issues.push('no successful poll recorded');
      if (issues.length > 0) {
        covered.add('telegram');
        const { acts } = channelHealthPresentation('telegram');
        items.push({
          id: 'channel-health:telegram',
          source: 'channel-health',
          kind: 'channel-degraded',
          severity: 'warn',
          blocking: false,
          title: 'Telegram channel degraded',
          detail: oneLine(issues.join('; '), DETAIL_MAX) || null,
          since: null,
          expiresAt: null,
          act: acts,
        });
      }
    }
  }
  if (telegramUnknown !== null) {
    covered.add('telegram');
    const { acts } = channelHealthPresentation('telegram');
    items.push({
      id: 'channel-health:telegram',
      source: 'channel-health',
      kind: 'channel-unknown',
      severity: 'warn',
      blocking: false,
      title: 'Telegram channel state unknown',
      detail: oneLine(telegramUnknown, DETAIL_MAX) || null,
      since: null,
      expiresAt: null,
      act: acts,
    });
  }

  // 'unavailable'/'missing' never apply: every leg resolves to a verdict —
  // a throwing read is itself the degraded/unknown evidence — so a partial
  // failure reports 'degraded' and the surviving verdicts still count.
  const state: UnifiedInboxSourceState = bridgesFailed || telegramUnknown !== null ? 'degraded' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items, covered };
}

/**
 * The `phm channels` overview's failing/unknown verdicts the channel-health
 * source does not already itemize (`covered` is the channel ids it listed this
 * read, so one pending thing is one item). `failing` lists as high
 * `channel-blocked`, `unknown` as warn `channel-unknown`; `connected` and
 * `not-set-up` never list. The overview's `reason`/`next` are already
 * redacted; `oneLine` re-scrubs. `since`/`expiresAt` stay null. A throwing
 * read is 'unavailable' — the verdict set is unknown, never an empty list.
 */
async function channelOverviewItems(
  read: NonNullable<UnifiedInboxOptions['readChannelsOverview']>,
  covered: ReadonlySet<string>,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let overview: ChannelsOverview;
  try { overview = await read(); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const items = overview.channels
    .filter((row) => (row.state === 'failing' || row.state === 'unknown') && !covered.has(row.channel))
    .map((row): Omit<UnifiedInboxItem, 'priority'> => {
      const failing = row.state === 'failing';
      const known = row.channel === 'slack' || row.channel === 'imessage' || row.channel === 'telegram';
      const diagnostic = known ? channelHealthPresentation(row.channel).acts[1]! : null;
      return {
        id: `channels:${row.channel}`,
        source: 'channels',
        kind: failing ? 'channel-blocked' : 'channel-unknown',
        severity: failing ? 'high' : 'warn',
        blocking: false,
        title: oneLine(`${row.label} channel ${failing ? 'failing' : 'state unknown'}`, TITLE_MAX),
        detail: oneLine([row.reason, row.next].filter((part): part is string => typeof part === 'string' && part !== '').join(' — '), DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: [...(diagnostic === null ? [] : [diagnostic]), 'phm channels status --json', 'phm channels'],
      };
    });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * The same drop inbox `runEmailDropOnce` scans, resolved at the shared runs
 * dir: saved email-drop config → `inboxDir` → `readEmailDropInbox`. A missing
 * config or inbox dir is 'missing' (the pass treats an absent inbox as an
 * empty pass too); a config that exists but cannot be used is 'degraded'; a
 * non-directory or unreadable inbox is 'unavailable' — a broken drop folder
 * never reports a healthy empty inbox. An other-writable inbox degrades the
 * state because the pass refuses the whole folder, so the pending files
 * cannot move until permissions are fixed; a paused config (`enabled:false`)
 * leaves the state alone — the listing itself is healthy — and only the item
 * detail says why the backlog sits.
 */
async function readEmailInboxSource(runsDir: string): Promise<EmailInboxSourceRead> {
  const none = (state: UnifiedInboxSourceState): EmailInboxSourceRead =>
    ({ state, pending: 0, since: null, unsafe: false, paused: false });
  let saved: Awaited<ReturnType<typeof readEmailDropConfig>>;
  try { saved = await readEmailDropConfig(runsDir); } catch { return none('unavailable'); }
  if (saved.state === 'missing') return none('missing');
  if (saved.state !== 'ok' || saved.config === undefined) return none('degraded');
  let scan: ReturnType<typeof readEmailDropInbox>;
  try { scan = readEmailDropInbox(saved.config.inboxDir); } catch { return none('unavailable'); }
  if (scan.state === 'missing') return none('missing');
  if (scan.state !== 'ok') return none('unavailable');
  return {
    state: scan.unsafe ? 'degraded' : 'healthy',
    pending: scan.pending,
    since: scan.newestAtMs === null ? null : new Date(scan.newestAtMs).toISOString(),
    unsafe: scan.unsafe,
    paused: saved.config.enabled === false,
  };
}

/**
 * `*.eml` files still sitting in the email-drop inbox — inbound mail the drop
 * pass has not recorded into MASON-INBOX.md, the bus or the owner thread yet.
 * Every recorded-receipt source is blind to them: a stalled `phm comms cycle`,
 * a paused config or an unsafe folder leaves real pending comms invisible, so
 * the whole backlog lists as ONE warn item — filenames never leave the
 * directory (they can carry addresses), the title carries only the real file
 * count, `since` is the newest entry's filesystem mtime (the last arrival on
 * the pending set, never a parsed Date header) and `expiresAt` stays null.
 * Non-`.eml` files and a missing inbox are not pending mail and never list.
 */
async function emailInboxItems(read: NonNullable<UnifiedInboxOptions['readEmailInbox']>,
  runsDir: string | undefined): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: EmailInboxSourceRead;
  try { result = await read({ runsDir: dir }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const items: Omit<UnifiedInboxItem, 'priority'>[] = result.pending > 0 ? [{
    // One runs dir carries one email-drop config, so its hash names the backlog slot without echoing the path.
    id: `email-inbox:${createHash('sha256').update(dir).digest('hex').slice(0, 16)}`,
    source: 'email-inbox',
    kind: 'email-inbound',
    severity: 'warn',
    blocking: false,
    title: oneLine(`${result.pending} inbound email file${result.pending === 1 ? '' : 's'} awaiting ingestion`, TITLE_MAX),
    detail: [
      ...(result.unsafe ? ['the inbox folder is writable by other users — the drop pass refuses it until permissions are fixed'] : []),
      ...(result.paused ? ['the saved email-drop config has enabled:false — polling is paused'] : []),
    ].join('; ') || null,
    since: result.since,
    expiresAt: null,
    act: ['phm comms email-cycle', 'phm comms diagnose --json'],
  }] : [];
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/**
 * The same read `phm fleet email-outbox` serves, resolved at the shared runs
 * dir: saved email-drop config → outbox dir (`outboxDir`, else the sibling of
 * `inboxDir`, the rule every consumer applies) → availability probe →
 * `readEmailOutbox`. A missing config or outbox is 'missing'; a config that
 * exists but cannot be used is 'degraded' (the gmail plan-file rule); a probe
 * or listing failure is 'unavailable' — a broken drop folder never reports a
 * healthy empty outbox. Rows are stripped to name/state/reason so recipients,
 * subjects, bodies and paths cannot reach the inbox even by accident.
 */
async function readEmailOutboxSource(runsDir: string): Promise<EmailOutboxSourceRead> {
  const none = (state: UnifiedInboxSourceState): EmailOutboxSourceRead => ({ state, entries: [] });
  let saved: Awaited<ReturnType<typeof readEmailDropConfig>>;
  try { saved = await readEmailDropConfig(runsDir); } catch { return none('unavailable'); }
  if (saved.state === 'missing') return none('missing');
  if (saved.state !== 'ok' || saved.config === undefined) return none('degraded');
  const outboxDir = saved.config.outboxDir ?? join(saved.config.inboxDir, '..', 'outbox');
  let availability: ReturnType<typeof probeOutboxDir>;
  try { availability = probeOutboxDir(outboxDir); } catch { return none('unavailable'); }
  if (availability === 'missing') return none('missing');
  if (availability !== 'ok') return none('unavailable');
  let listing: EmailOutboxListing;
  try { listing = readEmailOutbox(outboxDir); } catch { return none('unavailable'); }
  return {
    state: 'healthy',
    entries: listing.entries.map((entry): EmailOutboxSourceEntry => entry.reason === undefined
      ? { name: entry.name, state: entry.state }
      : { name: entry.name, state: entry.state, reason: entry.reason }),
  };
}

/**
 * `.reply.eml` artifacts the email send pass marked `stuck` — interrupted
 * send claims, oversized or unreadable files, malformed drafted rows. A stuck
 * reply is a recorded delivery failure the owner may be waiting on, and today
 * only `phm fleet email-outbox` and `phm comms diagnose` surface it, so each
 * lists as a warn with the fixed reason and a deep link. A stuck artifact is
 * never auto-resent, so items are non-blocking; entries carry no timestamp,
 * so `since`/`expiresAt` stay null — unknown, never invented. Queued, sent
 * and drafted rows are the send pass's own concern and never list here.
 */
async function emailOutboxItems(read: NonNullable<UnifiedInboxOptions['readEmailOutbox']>,
  runsDir: string | undefined): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: EmailOutboxSourceRead;
  try { result = await read({ runsDir: dir }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const items = result.entries.filter(entry => entry.state === 'stuck').map((entry): Omit<UnifiedInboxItem, 'priority'> => ({
    // Artifact names are filenames and can carry secret-shaped text; the id stays opaque.
    id: `email-outbox:${createHash('sha256').update(entry.name).digest('hex').slice(0, 16)}`,
    source: 'email-outbox',
    kind: 'email-stuck',
    severity: 'warn',
    blocking: false,
    title: oneLine(`Stuck email reply ${entry.name}`, TITLE_MAX),
    detail: oneLine(`reason ${entry.reason ?? 'unknown'}`, DETAIL_MAX),
    since: null,
    expiresAt: null,
    act: ['phm fleet email-outbox', 'phm comms diagnose --json'],
  }));
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** One pending forum post as an inbox item. Every stored field is
 * re-checked before it reaches a title, detail or act command — the forum
 * store validates only the document shell, so a post is data, never a
 * trusted shape. */
function forumPendingItem(post: ForumPost): Omit<UnifiedInboxItem, 'priority'> {
  const payload = post.payload;
  const postId = typeof post.id === 'string' && FORUM_ACT_ID.test(post.id) ? post.id : null;
  const threadId = typeof post.threadId === 'string' && FORUM_ACT_ID.test(post.threadId) ? post.threadId : null;
  const created = typeof post.createdAt === 'string' ? Date.parse(post.createdAt) : Number.NaN;
  const channel = (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId) ? ` · ${post.channelId}` : '';
  if (payload.kind === 'commitment') {
    const overdue = payload.status === 'overdue';
    const owner = typeof payload.owner === 'string' ? payload.owner : '';
    const deadline = typeof payload.deadline === 'string' ? payload.deadline : '';
    const summary = typeof payload.summary === 'string' ? payload.summary : '';
    const jobIds = [payload.jobId, payload.reassignedJobId]
      .filter((id): id is string => typeof id === 'string' && id !== '');
    return {
      id: `forum:${post.id}`,
      source: 'forum',
      kind: 'forum-commitment',
      // Open is a committed obligation not yet due; overdue is work owed now.
      severity: overdue ? 'warn' : 'info',
      blocking: false,
      title: oneLine(summary, TITLE_MAX) || `forum commitment ${post.id}`,
      detail: oneLine(`commitment · @${owner !== '' ? owner : 'unknown'} · due ${deadline !== '' ? deadline : 'unknown'} · ${overdue ? 'overdue' : 'open'}` +
        channel +
        (jobIds.length > 0 ? ` · job ${jobIds[jobIds.length - 1]}` : ''), DETAIL_MAX) || null,
      since: Number.isFinite(created) ? post.createdAt : null,
      expiresAt: null,
      ...jobIdsField(jobIds),
      act: [
        // The service authorizes --done to the post author, the payload
        // owner or the forum owner; every other reader gets the read links.
        ...(postId !== null && isAgentId(owner) ? [`phm forum commitments --done --id ${postId} --author ${owner}`] : []),
        ...(threadId !== null ? [`phm forum read --thread ${threadId}`] : []),
        'phm forum commitments',
      ],
    };
  }
  // `pendingForumPosts` emits only commitment and open-proposal posts, so
  // the proposal branch is the sole remaining pending kind; the kind check
  // keeps a seam-injected post of any other kind from crashing the read.
  const title = payload.kind === 'proposal' && typeof payload.title === 'string' ? payload.title : '';
  return {
    id: `forum:${post.id}`,
    source: 'forum',
    kind: 'forum-proposal',
    severity: 'info',
    blocking: false,
    title: oneLine(title, TITLE_MAX) || `forum proposal ${post.id}`,
    detail: oneLine(`proposal · decision open` + channel, DETAIL_MAX) || null,
    since: Number.isFinite(created) ? post.createdAt : null,
    expiresAt: null,
    act: [
      ...(threadId !== null ? [`phm forum read --thread ${threadId}`] : []),
      'phm forum read --kind proposal',
    ],
  };
}

/** One unanswered review-request post as an inbox item — the durable ask
 * `unansweredReviewRequests` kept because no later same-thread post by
 * the named reviewer settled it. The post is work owed by the reviewer,
 * so it carries warn severity like an overdue commitment; it has no
 * deadline and no job citation, so `expiresAt`/`jobIds` stay absent —
 * the request lists until the reviewer engages the thread, never on a
 * guessed expiry. A well-formed reviewer, thread and channel also carry
 * the reply act: any later reviewer-authored post in the thread settles
 * the request, so `phm forum reply --author <reviewer>` is the answer
 * path the item names. */
function forumReviewRequestItem(post: ForumPost): Omit<UnifiedInboxItem, 'priority'> {
  const payload = post.payload;
  const postId = typeof post.id === 'string' && FORUM_ACT_ID.test(post.id) ? post.id : null;
  const threadId = typeof post.threadId === 'string' && FORUM_ACT_ID.test(post.threadId) ? post.threadId : null;
  const created = typeof post.createdAt === 'string' ? Date.parse(post.createdAt) : Number.NaN;
  const channel = (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId) ? ` · ${post.channelId}` : '';
  const reviewer = payload.kind === 'review-request' && typeof payload.reviewer === 'string' ? payload.reviewer : '';
  const subject = payload.kind === 'review-request' && typeof payload.subject === 'string' ? payload.subject : '';
  return {
    id: `forum:${post.id}`,
    source: 'forum',
    kind: 'forum-review-request',
    severity: 'warn',
    blocking: false,
    title: oneLine(subject, TITLE_MAX) || `forum review request ${post.id}`,
    detail: oneLine(`review request · @${reviewer !== '' ? reviewer : 'unknown'} · awaiting reply` + channel, DETAIL_MAX) || null,
    since: Number.isFinite(created) ? post.createdAt : null,
    expiresAt: null,
    act: [
      ...(threadId !== null ? [`phm forum read --thread ${threadId}`] : []),
      'phm forum read --kind review-request',
      ...(postId !== null && threadId !== null && reviewer !== '' && isAgentId(reviewer) &&
        (FORUM_CHANNEL_IDS as readonly string[]).includes(post.channelId)
        ? [`phm forum reply --author ${reviewer} --channel ${post.channelId} --kind note --body "<review>" --thread ${threadId}`]
        : []),
    ],
  };
}

/** The agent ids a pending or review-request forum item already names for
 * its post — a commitment's payload `owner`, a review-request's payload
 * `reviewer` — so a body-mention row on the same post lists only the
 * mentioned agents no other kind covers: the fleet-wide form of the
 * per-agent scan-priority dedup `agents bus work mine` applies (its
 * pending, review-request and mention scans emit a post under the most
 * specific kind covering that agent). A proposal needs no entry — its
 * covered agent is the post author, and the mention cut already excludes
 * the author as the self-mention the service never wakes. */
function forumCoveredAgents(result: ForumPendingRead): Map<string, Set<string>> {
  const covered = new Map<string, Set<string>>();
  const add = (post: ForumPost, agent: unknown): void => {
    if (typeof post?.id !== 'string' || typeof agent !== 'string' || !isAgentId(agent)) return;
    const set = covered.get(post.id) ?? new Set<string>();
    set.add(agent);
    covered.set(post.id, set);
  };
  for (const post of result.posts) {
    const payload = post?.payload;
    if (payload !== null && typeof payload === 'object' && payload.kind === 'commitment') add(post, payload.owner);
  }
  for (const post of result.reviewRequests) {
    const payload = post?.payload;
    if (payload !== null && typeof payload === 'object' && payload.kind === 'review-request') add(post, payload.reviewer);
  }
  return covered;
}

/** One unanswered body-mention row as an inbox item — the durable ask
 * `unansweredForumMentions` kept because at least one agent its body
 * `@`-mentions has not posted in the thread since. The post is work owed
 * by each still-awaited agent, so it carries warn severity like an
 * unanswered review-request; a mention carries no lifecycle field, no
 * deadline and no job citation, so `expiresAt`/`jobIds` stay absent. Two
 * exclusions keep one pending view honest: an awaited agent another
 * emitted forum item already names for the post (the commitment owner or
 * review-request reviewer) drops out — their ask lists under the more
 * specific kind — and an awaited agent whose `forum.mention` bus wake is
 * still live drops out too, because the bus source already lists that
 * ask as `bus-mention:<envelope>` until the wake TTL lapses; the bus
 * item hands off to this durable one, never both at once. When every
 * awaited agent is covered or awake the row emits nothing. A
 * well-formed thread, channel and agent id also carry the reply act per
 * awaited agent — the same answer path the review-request item names,
 * generalized to every agent still owed a reply; without them the
 * per-agent `work mine` digest is the fallback deep link. */
function forumMentionItem(
  row: ForumMentionAwaiting,
  liveWakes: ReadonlyMap<string, ReadonlySet<string>>,
  covered: ReadonlyMap<string, ReadonlySet<string>>,
): Omit<UnifiedInboxItem, 'priority'> | null {
  // Seam-injected rows are untrusted like every other stored field: a row
  // that is not an object, or whose awaited set is not a list, emits
  // nothing rather than crashing the read.
  const raw: unknown = row;
  const post = (raw as { post?: unknown } | null)?.post;
  if (post === null || typeof post !== 'object' || Array.isArray(post)) return null;
  const forumPost = post as ForumPost;
  const postId = typeof forumPost.id === 'string' && FORUM_ACT_ID.test(forumPost.id) ? forumPost.id : null;
  const threadId = typeof forumPost.threadId === 'string' && FORUM_ACT_ID.test(forumPost.threadId) ? forumPost.threadId : null;
  const created = typeof forumPost.createdAt === 'string' ? Date.parse(forumPost.createdAt) : Number.NaN;
  const channelOk = typeof forumPost.channelId === 'string' && (FORUM_CHANNEL_IDS as readonly string[]).includes(forumPost.channelId);
  const channel = channelOk ? ` · ${forumPost.channelId}` : '';
  const live = postId === null ? undefined : liveWakes.get(postId);
  const named = postId === null ? undefined : covered.get(postId);
  const awaitingRaw = (raw as { awaiting?: unknown } | null)?.awaiting;
  // The cut already excludes the author as the self-mention the service
  // never wakes; re-checking here keeps a seam-injected row honest too.
  const awaiting = [...new Set((Array.isArray(awaitingRaw) ? awaitingRaw : [])
    .filter((agent): agent is string => typeof agent === 'string' && isAgentId(agent) && agent !== forumPost.authorId))]
    .filter(agent => live?.has(agent) !== true && named?.has(agent) !== true);
  if (awaiting.length === 0) return null;
  const body = typeof forumPost.body === 'string' ? forumPost.body : '';
  return {
    // `forum-mention:` parallels the bus source's `bus-mention:` wake item:
    // same ask, durable post vs live envelope — and never collides with the
    // `forum:<post>` id a more specific kind already emitted for this post.
    id: `forum-mention:${forumPost.id}`,
    source: 'forum',
    kind: 'forum-mention',
    severity: 'warn',
    blocking: false,
    title: oneLine(body, TITLE_MAX) || `forum mention ${forumPost.id}`,
    detail: oneLine(`mention · awaiting ${awaiting.map(agent => `@${agent}`).join(' ')}` + channel, DETAIL_MAX) || null,
    since: Number.isFinite(created) ? forumPost.createdAt : null,
    expiresAt: null,
    act: [
      ...(threadId !== null ? [`phm forum read --thread ${threadId}`] : []),
      ...awaiting.map(agent => threadId !== null && channelOk
        ? `phm forum reply --author ${agent} --channel ${forumPost.channelId} --kind note --body "<reply>" --thread ${threadId}`
        : `phm agents bus work mine ${agent}`),
    ],
  };
}

/**
 * Pending fleet-forum work — the durable half of the board a
 * `forum.mention` wake only hints at. The forum store keeps posts forever
 * while a mention wake's TTL is minutes, so an open commitment, an
 * undecided proposal, an unanswered review-request or an unanswered body
 * `@`-mention would otherwise be invisible here until someone ran a
 * forum read. `pendingForumPosts`
 * already kept only posts whose payload still owes the board an outcome
 * and `unansweredReviewRequests` the review-requests no later same-thread
 * reviewer post has settled; `unansweredForumMentions` keeps the posts of
 * any kind whose body still `@`-mentions an agent that has not posted in
 * the thread since. A read that skipped stored rows it could
 * not classify reports 'degraded' — the proven items list as a floor,
 * never a complete count passed off as fact — while a missing store is a
 * verified-empty board and an unreadable one 'unavailable'. An
 * 'unavailable' read that still returned posts degrades the same way
 * the proposals source does: found items are real and list.
 */
async function forumItems(
  read: NonNullable<UnifiedInboxOptions['readForumPending']>,
  now: () => number,
  liveMentionWakes: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let result: ForumPendingRead;
  try { result = await read({ now }); } catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const seen = new Set<string>();
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  for (const post of result.posts) {
    const item = forumPendingItem(post);
    if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  for (const post of result.reviewRequests) {
    const item = forumReviewRequestItem(post);
    if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  const covered = forumCoveredAgents(result);
  for (const row of result.mentions ?? []) {
    const item = forumMentionItem(row, liveMentionWakes, covered);
    if (item !== null && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
  }
  const state: UnifiedInboxSourceState = result.state === 'available'
    ? (result.skipped > 0 ? 'degraded' : 'healthy')
    : result.state === 'missing' ? 'missing'
    : (items.length > 0 ? 'degraded' : 'unavailable');
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/** Default forum seam: `forumRoot()` — `ASHLR_FORUM_ROOT` (absolute only;
 * a relative override is a server misconfiguration, 'unavailable', never
 * a guessed root) or `<ASHLR_HOME>/forum`, the same root `phm forum` and
 * the forum MCP tool serve — then `forum.json` through `readState`, the
 * same tolerant document read every forum surface shares. */
async function readForumPendingSource(options: { now?: () => number } = {}): Promise<ForumPendingRead> {
  let root: string;
  try { root = forumRoot(); } catch { return { state: 'unavailable', posts: [], reviewRequests: [], mentions: [], skipped: 0 }; }
  const nowMs = (options.now ?? Date.now)();
  const loaded = await readForumState(root, new Date(nowMs).toISOString());
  if (!loaded.ok) return { state: 'unavailable', posts: [], reviewRequests: [], mentions: [], skipped: 0 };
  if (!loaded.stored) return { state: 'missing', posts: [], reviewRequests: [], mentions: [], skipped: 0 };
  const cut = pendingForumPosts(loaded.state);
  const requests = unansweredReviewRequests(loaded.state);
  const mentions = unansweredForumMentions(loaded.state, cut);
  return { state: 'available', posts: cut.posts, reviewRequests: requests.posts, mentions: mentions.mentions, skipped: cut.skipped + requests.skipped + mentions.skipped };
}

/** Date's representable ceiling in epoch ms — a marker timestamp beyond it
 * cannot ISO-format, so `since` reports null (unknown stays unknown) rather
 * than throwing inside the never-throws read. */
const TRAIL_TIME_MAX_MS = 8_640_000_000_000_000;

/**
 * One expired trail marker as an inbox item — the stalled-work pickup the
 * stigmergy trail exists for: `phm trail resume` returns the marker's saved
 * checkpoint so the next agent continues instead of restarting. Only
 * `expired` markers reach this builder — `trailItems` filters — because a
 * live claim is held work, never pending. Info severity, non-blocking:
 * markers coordinate the machine's environment and grant no execution
 * authority, so nothing here blocks Mason or any agent. `since` is
 * `leaseUntil` — the instant the claim stopped being held and became
 * pickup-able — never `createdAt`, which would count held time as pending
 * time; `expiresAt` stays null: an expired marker waits for a claimant or
 * `phm trail sweep`, never a guessed deadline. The marker's own `jobId`
 * field is the item's `--job` citation — agent-supplied like a forum
 * commitment's, real only as far as the claimant wrote it. The item id is
 * the claim key's SHA-256 — the same digest `claims/<hash>.json` filenames
 * carry — because a `path:` claim key can exceed the item-id bound; the
 * full key still leads the title and every act command.
 */
function trailClaimItem(claim: TrailClaimView, nowMs: number): Omit<UnifiedInboxItem, 'priority'> {
  const facts = [
    `held by ${claim.owner}`,
    `expired ${plainAge(Math.max(0, nowMs - claim.leaseUntil))} ago`,
    `last heartbeat ${plainAge(claim.heartbeatAgeMs)} ago`,
  ];
  if (claim.jobId !== undefined) facts.push(`job ${claim.jobId}`);
  if (claim.checkpoint !== undefined) facts.push('checkpoint saved');
  if (claim.worktree !== undefined) facts.push(`worktree ${claim.worktree}`);
  if (claim.note !== undefined) facts.push(`note ${claim.note}`);
  return {
    id: `trail:${createHash('sha256').update(claim.claimKey, 'utf8').digest('hex')}`,
    source: 'trail',
    kind: 'trail-claim',
    severity: 'info',
    blocking: false,
    title: oneLine(`Trail claim expired · ${claim.claimKey}`, TITLE_MAX),
    detail: oneLine(facts.join(' · '), DETAIL_MAX) || null,
    since: claim.leaseUntil <= TRAIL_TIME_MAX_MS ? iso(claim.leaseUntil) : null,
    expiresAt: null,
    ...jobIdsField(claim.jobId === undefined ? [] : [claim.jobId]),
    act: [
      `phm trail resume ${claim.claimKey}`,
      `phm trail claim ${claim.claimKey} --owner <agent>`,
      'phm trail list --json',
    ],
  };
}

/**
 * Expired stigmergy trail markers — the stalled-work pickup surface for
 * the environment-claim store `phm trail` verbs write under
 * `<ashlr home>/stigmergy`. Until now the only way to see them was
 * `phm trail list`: an agent that claimed a path, repo, queue or PR key
 * and stalled left a marker — and possibly a saved resumable checkpoint —
 * that no bus, board, feed, coordination or forum read could see, so the
 * pickup stayed invisible exactly when another agent needed it. The read
 * is the same `readTrailClaims` scan `phm trail list` shares, so the two
 * surfaces can never disagree; each expired marker lists once as an info
 * `trail-claim` and live markers never list. `unreadable` damaged markers
 * or a scan capped at TRAIL_MAX_CLAIMS degrade the source — pending stays
 * a stated floor — a verified-absent claims dir is 'missing' and any
 * store that cannot prove its marker set 'unavailable', never an empty
 * list passed off as fact.
 */
function trailItems(read: NonNullable<UnifiedInboxOptions['readTrail']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const nowMs = (options.now ?? Date.now)();
  let result: TrailClaimsRead;
  try { result = read({ dir: options.trailDir, now: nowMs }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = result.claims
    .filter(claim => claim.status === 'expired')
    .map(claim => trailClaimItem(claim, nowMs));
  const degraded = result.unreadable > 0 || result.truncated;
  return { report: { state: degraded ? 'degraded' : 'healthy', pending: items.length }, items };
}

/**
 * Steering requests the dispatcher never acknowledged — the same
 * `readJobControlLedger` fold `phm sessions thread` renders, over
 * `<runsDir>/queue/job-control.jsonl`, the append-only
 * `fleet.job.control.v1` ledger `requestJobControl` writes for `phm job
 * pause|resume|stop|move`, POST /api/verse/fleet/runs/control and the
 * desktop job detail, so this source and that surface can never
 * disagree. A request the synchronous paths cannot apply — pause,
 * resume, a move of a live job, a stop of a queued job — records
 * `requested` and waits for the dispatcher to act and append its
 * `applied`/`refused` acknowledgement; the ledger's documented contract
 * gives the last status per requestId winning. Until now a standing
 * `requested` row had no aggregate surface: the session thread shows it
 * per job ("The dispatcher has not applied it yet."), the
 * self-improvement backlog only counts it once it recurs across jobs and
 * days, and no pending-work read listed it — so an operator's pause,
 * resume, move or queued-stop that nothing ever applied sat invisible in
 * the one view an agent checks for work. Each folded row still standing
 * at `requested` lists once as a warn `job-control-request` naming the
 * job and its recorded action — `jobControlRecordLabel`'s own phrasing —
 * `since` the request row's `at` (null when it does not parse — unknown
 * stays unknown) and `expiresAt` null: an unacknowledged request waits
 * for the dispatcher contract or an operator re-steer, never a guessed
 * deadline; the job id is the item's own citation, so `--job` matches.
 * The ledger file is probed before the fold is trusted — a
 * verified-absent `job-control.jsonl` is 'missing' (no steering request
 * was ever recorded), a file that exists but cannot be read or a
 * throwing fold is 'unavailable' — the standing-request set is unknown,
 * never an empty list passed off as fact — and the fold itself skips
 * malformed lines by contract, the same rule every other ledger read
 * here applies. The read never writes: re-requesting returns the
 * standing row unchanged, so the act links inspect (`phm sessions
 * thread`, `phm job show`) rather than re-issue.
 */
async function jobControlItems(read: NonNullable<UnifiedInboxOptions['readJobControl']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: JobControlSourceRead;
  try { result = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = result.rows
    .filter((row) => row.status === 'requested')
    .map((row): Omit<UnifiedInboxItem, 'priority'> => {
      const atMs = Date.parse(row.at);
      return {
        id: `job-control:${row.requestId}`,
        source: 'job-control',
        kind: 'job-control-request',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Job ${row.job}: ${jobControlRecordLabel(row)} — never acknowledged`, TITLE_MAX),
        detail: oneLine(`requested via ${row.by ?? 'unknown surface'} — no applied/refused acknowledgement recorded`, DETAIL_MAX) || null,
        since: Number.isFinite(atMs) && atMs >= 0 && atMs <= 8_640_000_000_000_000 ? iso(atMs) : null,
        expiresAt: null,
        jobIds: [row.job],
        act: [`phm sessions thread ${row.job}`, `phm job show ${row.job}`],
      };
    });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real job-control read: `readJobControlLedger` on the shared runs
 * dir — the same fold `phm sessions thread` renders, so the two surfaces
 * can never disagree. The ledger path is probed first, the same
 * existence convention `jobs-stuck`/`stuck-fixes`/`stranded-work` apply:
 * a verified-absent `queue/job-control.jsonl` means no steering request
 * was ever recorded ('missing', verified-empty); a file that exists but
 * cannot be read — oversized, non-regular, unreadable — or a throwing
 * fold is 'unavailable', the standing-request set unknown, never an
 * empty list passed off as fact. The fold itself never throws on
 * malformed lines; it skips them by contract. */
async function readJobControlSource(options: { runsDir?: string; now?: () => number }): Promise<JobControlSourceRead> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  try {
    lstatSync(join(dir, JOB_CONTROL_FILE));
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', rows: [] };
  }
  try {
    return { state: 'healthy', rows: await readJobControlLedger({ runsDir: dir }) };
  } catch {
    return { state: 'unavailable', rows: [] };
  }
}

/**
 * One uncovered Mason order as an inbox item. The trace order carries no
 * text body — `readOrderTrace` never reads one into the fold — so the
 * title names only the timestamp and channel and the detail adds the
 * order's other attributions (a `alsoChannels` sibling surface — a
 * `requestId` is secret-shaped, so `oneLine`'s scrub would redact it and
 * a redacted citation is no citation; it still feeds the item id), each
 * already store-safe labels. `since` is `order.at` parsed as the
 * America/New_York wall time `orderKey` validated — null when it does
 * not parse, unknown stays unknown — and
 * `expiresAt` stays null: an unserved order waits for a planner or an
 * operator, never a guessed deadline. The item names no job by
 * definition (`jobs` is empty), so no `jobIds`/`channels`/`topics`
 * citation is set — an uncovered order has nothing to cite. The id
 * hashes the order's full identity (`at`, `source`, `requestId`,
 * `alsoChannels`) because `at` holds a space the item-id alphabet
 * excludes; two same-minute same-channel orders still hash apart on
 * `requestId`/`alsoChannels`, and a true duplicate is the same order.
 */
function uncoveredOrderItem(order: OrderTraceV1['orders'][number]): Omit<UnifiedInboxItem, 'priority'> {
  const atMs = parseOrderAt(order.at);
  const facts: string[] = [];
  if (order.alsoChannels !== undefined && order.alsoChannels.length > 0) {
    facts.push(`also via ${order.alsoChannels.join(', ')}`);
  }
  return {
    id: `orders:${createHash('sha256')
      .update(`${order.at}|${order.source}|${order.requestId ?? ''}|${(order.alsoChannels ?? []).join(',')}`, 'utf8')
      .digest('hex').slice(0, 16)}`,
    source: 'orders',
    kind: 'order-uncovered',
    severity: 'warn',
    blocking: false,
    title: oneLine(`Mason order ${order.at} (${order.source}) has no serving job`, TITLE_MAX),
    detail: oneLine(facts.join(' · '), DETAIL_MAX) || null,
    since: atMs !== null && Number.isFinite(atMs) ? iso(atMs) : null,
    expiresAt: null,
    act: ['phm fleet orders --uncovered', 'phm fleet order-state'],
  };
}

/**
 * Mason's timestamped inbox orders no job serves — the uncovered half of
 * the `readOrderTrace` fold `phm fleet orders [--uncovered]` reports and
 * `phm fleet order-state` classifies, so this source and those surfaces
 * can never disagree on which orders are dropped. Until now an order
 * with `jobs: []` listed only under a verb an agent had to already know
 * to run: work Mason asked for that no prompt ever cited sat invisible
 * in the one view agents check for work. Each order the trace leaves
 * with an empty `jobs` array lists once as a warn `order-uncovered`;
 * covered orders never list here — their classification belongs to
 * `phm fleet order-state`. Only the inbox and prompt legs decide
 * coverage: `sources.inbox` 'missing' is a verified-absent MASON-INBOX
 * (no order was ever recorded) and reports 'missing' with pending 0; a
 * tail-truncated or failed inbox read, or a prompt scan that could not
 * list or finish reading every in-window prompt, degrades the source —
 * an unseen older entry could add uncovered orders and an unseen prompt
 * could have cited one this read calls uncovered, so pending stays a
 * stated floor, never a complete count. The `publishes`/`queue` legs
 * classify covered orders' jobs and cannot change `jobs.length`, so
 * they never degrade this source. A throwing trace read is
 * 'unavailable' — the uncovered set unknown, never an empty list passed
 * off as fact.
 *
 * The same read also lists each order merge notice still owed a channel
 * as a warn `order-notice-pending`: `planOrderMergeNotices` (the pure
 * planner `phm fleet order-notices` runs) emits exactly the notices whose
 * dedupe key the `queue/order-notices.jsonl` ledger has not terminally
 * recorded, joined against the `readOrderNoticeLedger` sent/skipped set —
 * so a merged order whose completion notice never reached its channel is
 * pending work here instead of invisible until the next self-tick retry.
 * `since` stays null (the ledger keeps only terminal outcomes) and the
 * notice's job id is the `--job` citation. Blocked (held-lane) notices
 * need the lane-targets read and stay with the fleet-held/queue-parked
 * sources that already surface the held lane itself. An unreadable ledger
 * degrades the source — the pending set stays a stated floor, never an
 * empty list passed off as fact.
 */
async function orderItems(read: NonNullable<UnifiedInboxOptions['readOrders']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const dir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let trace: OrderTraceV1;
  try { trace = await read({ runsDir: dir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (trace.sources.inbox === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  const items = trace.orders
    .filter((order) => order.jobs.length === 0)
    .map(uncoveredOrderItem);
  // Order merge notices the order-notices step still owes a channel:
  // `planOrderMergeNotices` emits exactly the notices whose dedupe key the
  // `queue/order-notices.jsonl` ledger has not terminally recorded, so each
  // is a completion delivery the owner has not provably received. The
  // ledger read is the same store `phm fleet order-notices` consults; an
  // unreadable ledger leaves the pending set a floor, never an empty list
  // passed off as fact. Blocked (held-lane) notices need the lane-targets
  // read and stay with the fleet-held/queue-parked sources that already
  // surface the held lane itself.
  let sent: ReadonlySet<string>;
  let ledgerOk = true;
  try { sent = readOrderNoticeLedger(dir); } catch { sent = new Set<string>(); ledgerOk = false; }
  const pendingNotices = planOrderMergeNotices(trace, sent);
  for (const notice of pendingNotices) items.push(orderNoticePendingItem(notice));
  const degraded = trace.sources.inbox === 'degraded' || trace.sources.prompts === 'degraded' || !ledgerOk;
  const state: UnifiedInboxSourceState = degraded ? 'degraded' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * One order merge notice the order-notices step still owes a channel —
 * `planOrderMergeNotices` emits exactly the notices whose dedupe key the
 * `order-notices.jsonl` ledger has not terminally recorded (`sent` or
 * `skipped`), so each returned notice is a completion delivery the owner
 * has not provably received. `since` stays null: the ledger records only
 * terminal outcomes, so a pending notice carries no recorded appearance
 * time — unknown stays unknown. The notice's own job id is the item's
 * `--job` citation; its channel is an owner-facing notify route, not a bus
 * group recipient, so it never joins `channels`.
 */
function orderNoticePendingItem(notice: OrderMergeNotice): Omit<UnifiedInboxItem, 'priority'> {
  return {
    id: `orders:notice-${createHash('sha256').update(notice.key).digest('hex').slice(0, 16)}`,
    source: 'orders',
    kind: 'order-notice-pending',
    severity: 'warn',
    blocking: false,
    title: oneLine(`Order notice pending delivery — ${notice.channel}`, TITLE_MAX),
    detail: oneLine(notice.text, DETAIL_MAX) || null,
    since: null,
    expiresAt: null,
    jobIds: [notice.jobId],
    act: ['phm fleet order-notices --json', 'phm fleet order-state'],
  };
}


/**
 * Orchestration-journal receipts that can never resolve — the
 * `queue/specialists/orchestration.json` assignment journal
 * `orchestrateFleet` (src/core/fleet/orchestrate.ts) appends on every
 * `phm fleet orchestrate --apply` and the chief-of-staff peer-plan apply
 * path. The apply loop persists a 'reserved' receipt BEFORE calling
 * `sendPeerMessage` so a crash cannot duplicate a send — but no code
 * path ever transitions 'reserved' out, and the (job, lane, queuedAt)
 * key dedup means the same assignment is never retried: every reserved
 * receipt older than the send window is a send that died mid-flight,
 * permanently pinning its specialist in the non-complete busy set (and
 * in roster.currentJob when the crash landed after the roster write)
 * while every later apply run lists it under 'unresolved', forcing
 * attention verdicts and ok:false. An 'admitted' receipt completes only
 * when a later apply run sees a matching finish outcome inside the
 * snapshot's bounded outcomes window, so one older than the module's
 * own 168-hour window is stale beyond any legitimate job lifetime — the
 * same permanent busy pin. A journal at 80% of the schema's 2000-receipt
 * cap is days from the apply loop's 'Orchestration receipt capacity
 * reached' throw, and a candidate file that fails the bounded read or
 * `journalSchema` makes every apply run throw before planning — the
 * same verdict `orchestrateFleet`'s own `readSpecialistFile` +
 * `journalSchema.parse` reaches, since this read applies the same 1 MiB
 * bound and schema. Until now the only readers were the
 * fleet-orchestration-read MCP tool (display) and the improve lane's
 * orchestration backlog (recurring-work cells): the stuck receipts had
 * no pending-work surface, so `phm comms inbox`, the MCP read and every
 * agent checking what needs attention saw none of them.
 *
 * Each stuck receipt lists once as a warn `orchestration-reserved` or
 * `orchestration-stale` naming specialist, job and lane — `since` the
 * recorded `assignedAt` (null when unparseable — unknown stays unknown),
 * `expiresAt` null since the receipt waits for journal repair or a
 * finish observation, never a guessed deadline — and the receipt's own
 * job id is the item's `--job` citation. A 'reserved' receipt inside
 * the one-hour send grace is not yet provably stuck — a live apply may
 * still hold it — so it stays unlisted rather than claimed dead. Each
 * near-cap journal lists once as warn `orchestration-capacity` and each
 * unreadable one as warn `orchestration-invalid`, `since`/`expiresAt`
 * null. Both writer locations are read — the runs-dir specialists
 * directory `phm fleet orchestrate` resolves and the `~/.ashlr-runs`
 * default `specialistRosterDirectory()` the CoS peer-plan path and MCP
 * read share — deduped by directory, receipts merged by their sha256
 * key. Every candidate verified-absent is 'missing' (orchestration
 * never ran); any unreadable file degrades the source with the proven
 * items as a floor — the receipt sets inside failed files stay unknown,
 * never an empty list passed off as fact — and a throwing seam is
 * 'unavailable'. No item is Mason-blocking: the repair is agent work.
 * Act: `phm fleet orchestrate --json` — the advisory rerun that reports
 * the same unresolved list.
 */
async function orchestrationItems(
  read: NonNullable<UnifiedInboxOptions['readOrchestration']>,
  options: UnifiedInboxOptions,
): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  const runsDir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let result: OrchestrationSourceRead;
  try { result = await read({ runsDir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  const journals = result.journals ?? [];
  if (journals.length === 0) return { report: { state: 'unavailable', pending: null }, items: [] };
  const nowMs = (options.now ?? Date.now)();

  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  const receipts = new Map<string, OrchestrationJournal['receipts'][number]>();
  const seenDirs = new Set<string>();
  let sawHealthy = false;
  let sawUnavailable = false;
  for (const journal of journals) {
    // One file reached through two candidate labels lists once.
    if (seenDirs.has(journal.dir)) continue;
    seenDirs.add(journal.dir);
    if (journal.state === 'unavailable') {
      sawUnavailable = true;
      items.push({
        id: `orchestration:invalid:${journal.label}`,
        source: 'orchestration',
        kind: 'orchestration-invalid',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Orchestration journal unreadable or off-schema — every apply run throws (${journal.label})`, TITLE_MAX),
        detail: oneLine(`${orchestrationJournalPath(journal.dir)} exists but fails the bounded read or journalSchema — the receipts inside are unknown and every orchestrateFleet apply run throws before planning`, DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm fleet orchestrate --json', 'phm comms inbox --source orchestration --json'],
      });
      continue;
    }
    if (journal.state !== 'healthy') continue;
    sawHealthy = true;
    for (const receipt of journal.receipts) {
      if (!receipts.has(receipt.key)) receipts.set(receipt.key, receipt);
    }
    if (journal.receipts.length >= ORCHESTRATION_CAPACITY_WARN) {
      items.push({
        id: `orchestration:capacity:${journal.label}`,
        source: 'orchestration',
        kind: 'orchestration-capacity',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Orchestration journal at ${journal.receipts.length}/2000 receipts — apply runs nearing hard cap`, TITLE_MAX),
        detail: oneLine(`${orchestrationJournalPath(journal.dir)} — orchestrateFleet throws 'Orchestration receipt capacity reached' at 2000 and complete receipts are never pruned`, DETAIL_MAX) || null,
        since: null,
        expiresAt: null,
        act: ['phm fleet orchestrate --json', 'phm comms inbox --source orchestration --json'],
      });
    }
  }
  for (const receipt of receipts.values()) {
    const assignedMs = Date.parse(receipt.assignedAt);
    const since = Number.isFinite(assignedMs) && assignedMs >= 0 && assignedMs <= 8_640_000_000_000_000 ? iso(assignedMs) : null;
    const act = ['phm fleet orchestrate --json', 'phm comms inbox --source orchestration --json'];
    if (receipt.status === 'reserved') {
      // Inside the send grace a live apply may still hold the reservation —
      // only an older one is provably stuck.
      if (Number.isFinite(assignedMs) && nowMs - assignedMs < ORCHESTRATION_RESERVED_GRACE_MS) continue;
      items.push({
        id: `orchestration:reserved:${receipt.key}`,
        source: 'orchestration',
        kind: 'orchestration-reserved',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Orchestration send stuck reserved: ${receipt.specialist} → ${receipt.job}`, TITLE_MAX),
        detail: oneLine(`lane ${receipt.lane} — sendPeerMessage never confirmed; the specialist stays pinned busy and every apply run lists it unresolved`, DETAIL_MAX) || null,
        since,
        expiresAt: null,
        ...jobIdsField([receipt.job]),
        act,
      });
      continue;
    }
    if (receipt.status === 'admitted' && Number.isFinite(assignedMs)
      && nowMs - assignedMs > ORCHESTRATION_STALE_ADMITTED_MS) {
      items.push({
        id: `orchestration:stale:${receipt.key}`,
        source: 'orchestration',
        kind: 'orchestration-stale',
        severity: 'warn',
        blocking: false,
        title: oneLine(`Orchestration assignment stale admitted: ${receipt.specialist} → ${receipt.job}`, TITLE_MAX),
        detail: oneLine(`lane ${receipt.lane} — admitted over 7 days ago with no finish observation inside the outcome window; the specialist stays pinned busy`, DETAIL_MAX) || null,
        since,
        expiresAt: null,
        ...jobIdsField([receipt.job]),
        act,
      });
    }
  }
  const state: UnifiedInboxSourceState = sawUnavailable ? 'degraded' : sawHealthy ? 'healthy' : 'missing';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/** The real orchestration read: both writer locations the journal can
 * live under — the runs-dir specialists directory `phm fleet
 * orchestrate` resolves (the explicit runsDir, ASHLR_RUNS_DIR, default
 * `~/.ashlr-runs`) and the `~/.ashlr-runs` default
 * `specialistRosterDirectory()` the CoS peer-plan path and the MCP read
 * share — deduped by directory so one file never lists twice. Each file
 * goes through `readLedgerFile`'s bounded, symlink-refusing read at
 * `readSpecialistFile`'s own 1 MiB bound, then the writer's
 * `journalSchema` — the same verdict `orchestrateFleet` reaches, so an
 * 'unavailable' journal here is exactly the file that makes every apply
 * run throw. Read-only: nothing is written and no lock is taken. */
async function readOrchestrationSource(options: { runsDir?: string; now?: () => number }): Promise<OrchestrationSourceRead> {
  const runsDir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const candidates = [
    { label: 'runs-dir', dir: join(runsDir, 'queue', 'specialists') },
    { label: 'default', dir: join(homedir(), '.ashlr-runs', 'queue', 'specialists') },
  ];
  const seen = new Set<string>();
  const journals: OrchestrationJournalRead[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.dir)) continue;
    seen.add(candidate.dir);
    const read = await readLedgerFile(orchestrationJournalPath(candidate.dir), ORCHESTRATION_JOURNAL_MAX_BYTES);
    if (read.state === 'missing') {
      journals.push({ ...candidate, state: 'missing', receipts: [] });
      continue;
    }
    if (read.state !== 'read') {
      journals.push({ ...candidate, state: 'unavailable', receipts: [] });
      continue;
    }
    try {
      const journal = journalSchema.parse(JSON.parse(read.text));
      journals.push({ ...candidate, state: 'healthy', receipts: journal.receipts });
    } catch {
      journals.push({ ...candidate, state: 'unavailable', receipts: [] });
    }
  }
  return { journals };
}

/** Default forum-store seam: `forumRoot()` — `ASHLR_FORUM_ROOT` (absolute
 * only; a relative override is a server misconfiguration) or
 * `<ASHLR_HOME>/forum` — then the same bounded `inspectForumStore` file
 * probe `agents bus status`'s forum section runs. A root that cannot
 * resolve or a probe that throws reports 'unavailable', never a guessed
 * store. */
function readForumStoreDefault(): ForumStoreInspection {
  try { return inspectForumStore(forumRoot()); }
  catch {
    return { source: 'unavailable', posts: null, threads: null, channels: null, wakes: null };
  }
}

/** Default bus-hoplog seam: `readBusHoplogTail` over
 * `<busRoot>/bus/hops.jsonl` — the same path `agents bus status`'s hoplog
 * probe resolves for writes when a root is set (`busHoplogPath()` covers
 * the unset case itself), so this leg and the status probe read one log. */
function readBusHoplogTailSource(options: { busRoot?: string }): BusHoplogTail {
  return readBusHoplogTail(1,
    options.busRoot === undefined ? undefined : join(options.busRoot, 'bus', 'hops.jsonl'));
}

/** The leader-reply ledger's size read for the store-capacity leg:
 * 'missing' a verified-absent `leader-sent.jsonl` (no reply was ever
 * recorded), 'available' the file's on-disk byte size — the same
 * `stat.size` `readPrivateFileCapped` reports and `readClaimed`'s
 * `truncated` verdict derives from — 'unavailable' a path that cannot be
 * stat'ed as a regular non-link file. */
export type LeaderRepliesLedgerSizeRead =
  | { source: 'missing' }
  | { source: 'available'; bytes: number }
  | { source: 'unavailable' };

/** Default leader-reply ledger size seam: `lstatSync` over
 * `<imessageStateDir(runsDir)>/leader-sent.jsonl` — the same file
 * `readLeaderReplies` folds and `sendLeaderReplies`' `readClaimed` bounds,
 * so this leg and the sender's own dedupe read can never disagree about
 * the store. A symlink or non-regular file reports 'unavailable' — the
 * strict reader refuses it the same way. */
function readLeaderRepliesLedgerSizeSource(options: { runsDir?: string }): LeaderRepliesLedgerSizeRead {
  try {
    const stat = lstatSync(join(imessageStateDir(options.runsDir), LEADER_REPLIES_LEDGER_FILE));
    if (!stat.isFile() || stat.isSymbolicLink()) return { source: 'unavailable' };
    return { source: 'available', bytes: stat.size };
  } catch (error) {
    return { source: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

/**
 * Bounded comms-store capacity — the write walls every bus and channel verb
 * hits and no other surface itemizes. Sixteen durable stores refuse, throw or
 * evict once they fill, and until now an agent polling this inbox saw a
 * healthy feed right up until `agents bus send`/`post` answered 'full',
 * every claim acquire failed, channel receives could not commit a dedupe
 * receipt, peer sends refused 'peer-store-full', peer work conversions
 * refused 'dispatch-full', context replies had
 * nowhere to spool, the forum stopped accepting posts, the hop audit
 * stopped recording, the statuses registry began evicting the oldest job
 * statuses, the shared task board stopped taking threads, deliveries
 * and task claims, PLAN-LOG reply sends answered 'Reply state is
 * full', identity or channel registration answered 'full', leader
 * replies to Mason stopped sending outright, teammate work requests
 * threw 'Teammate work receipts full', new teammate texts starved
 * silently behind a saturated reply ledger, the teammate task
 * ledger stopped accepting tasks, and a bot-seat file past its bound
 * made every seat read and write throw 'Unsafe seat file.':
 *
 * - the bus inbox snapshot (`bus-inbox/messages.json`): `appendBusInbox`
 *   prunes TTL-expired rows, serializes the live set and answers 'full'
 *   past `BUS_INBOX_ORDINARY_CAPACITY` for ordinary posts (1 MiB for
 *   `reservedHeadroom` posts). The live-set byte size is reconstructed
 *   exactly — the next write's `{version, highWater, rows}` shape minus the
 *   new row — so a live set already at the bound proves every ordinary post
 *   refuses while the retained file may look roomier (expired rows are
 *   excluded from this measure, never counted as free space);
 * - the coordination claims table (`coordination/claims.json`): `persist`
 *   keeps only live claims, so the live count IS the row count the next
 *   mutation writes — one more live claim past `COORDINATION_MAX_ROWS`
 *   answers 'full'; the table's 512KB serialized bound applies too but no
 *   read exposes it, so it is named in detail, never measured. The same
 *   file's statuses registry carries its own `COORDINATION_STATUS_MAX_ROWS`
 *   bound: `boundStatuses` keeps the newest `updatedAt` rows and silently
 *   drops the oldest once a `work.status` post naming a new jobId pushes
 *   the table over, so `agents bus work statuses` degrades to a
 *   newest-first floor — never a refusal — while `work feed` still derives
 *   each job's status from retained receipts; the byte share live claims
 *   leave can evict statuses earlier and is named, not measured;
 * - the bus work-claim journal (`bus-work-claims/claims.json`): rows past
 *   their receipt TTL sweep before the capacity check, so the retained
 *   count — rows whose `(id, cursor, receivedAt)` receipt is still live in
 *   the same tolerant scan — is the exact survivor count when the inbox
 *   scan reads; `CLAIM_MAX_ROWS` retained rows proves the next acquire on a
 *   new envelope answers 'full' (existing-row mutations still fit), while
 *   an unavailable scan leaves only the stored count, which warns without
 *   proving;
 * - the shared context-reply spool (`context-replies/`): record files past
 *   `SPOOL_MAX_RECORDS` make every `savePendingContextReply` for a new
 *   reply id answer 'full' — failed reply publications then have nowhere
 *   durable to wait; the 8 MiB total-bytes bound applies too, unmeasured;
 * - the peer admission ledger (`agentnet/coordination.json`): `liveRows`
 *   past the ledger's own capacity proves every `sendPeerMessage` refuses
 *   'peer-store-full' (each send debits at least one target row) until rows
 *   age out of the 24h window;
 * - the peer work-dispatch journal (`agentnet/work-dispatch.json`):
 *   `consumePeerWork` throws 'dispatch-full' once `journal.receipts`
 *   reaches the 512-receipt bound `workDispatchJournalSchema` also
 *   enforces — receipts never prune, so the first `work.post` proposal
 *   mapping to a new queueId aborts the whole apply pass
 *   'dispatch-unavailable-or-gated' while publishes of
 *   already-journaled receipts still run and dry runs never reach the
 *   check; the same file must also fit `readPeerJson`'s 512 KiB bound —
 *   past it the gated read refuses before the schema parse, so every
 *   `peers dispatch` call (dry run included) answers
 *   'dispatch-unavailable-or-gated', and 512 large receipts can pass it
 *   before the count bound — `bytes` is the same on-disk `stat.size`
 *   both bound checks measure, kept even past the bound so the wall is
 *   proven rather than only tripped, and `receipts` is the parsed
 *   array's length, null when the byte wall already proves the journal
 *   unreadable;
 * - the channel dedupe receipts (`<runsDir>/channel-receipts/receipts.json`):
 *   receipts never prune — at `CHANNEL_RECEIPT_LIMIT` the next commit
 *   throws and every inbound channel receive fails its dedupe commit; the
 *   2 MiB serialized bound can trip first and is named, not measured;
 * - the fleet forum (`forum.json`): posts and threads are never pruned —
 *   `FORUM_POST_MAX` posts makes every new post and reply answer 'full'
 *   permanently, `FORUM_THREAD_MAX` threads refuses only new threads while
 *   replies to existing ones still land;
 * - the bus hop log (`bus/hops.jsonl`): `appendBusHop` answers false once
 *   the log reaches `BUS_HOPLOG_MAX_BYTES` and the file never prunes, so
 *   every wake-enabled send keeps landing while recording
 *   `hoplog: 'failed'` — the audit tail `agents bus hops`, `fleet
 *   bus-hops` and `agents bus status`'s hoplog probe read goes
 *   permanently blind until the file is cleaned up by hand;
 * - the shared task board (`<boardRoot>/state.json`): `transaction`'s write
 *   throws 'Bus storage is full' once the committed `JSON.stringify(state)`
 *   passes `BUS_BOARD_MAX_BYTES` (16 MiB) or any of the `threads`/`tasks`/
 *   `deliveries`/`receipts` collections passes `BUS_BOARD_MAX_RECORDS`
 *   (10,000 rows), and `claimWriteCapacity` refuses task claims even earlier
 *   at `MAX_BYTES - WRITE_RESERVE_BYTES` — the board keeps serving reads
 *   while every `phm bus board`/`bus thread`/`bus task` write and fleet
 *   claim answers full, so pending board mail stays visible right up until
 *   coordination itself stops. `inspect()`'s lock-free validated read is the
 *   same state read `agents bus status`'s board probe runs, so this leg and
 *   the status probe can never disagree about the store;
 * - the PLAN-LOG reply ledger (`<runsDir>/leader/owner-reply.json`):
 *   `sendOwnerPlanReply` answers 'Reply state is full' once the ledger
 *   holds `OWNER_REPLY_LEDGER_MAX_KEYS` (10,000) reply-id keys and the
 *   file never prunes — 'sent' dedupe keys accumulate forever — so at the
 *   bound every new plan- reply id stays blocked until the file is
 *   cleaned up by hand, while an already-'sent' id still answers
 *   'duplicate' and a 'pending' id still blocks its resend;
 * - the agent identity registry (`<busRoot>/agent-identities/registry.json`):
 *   `registerAgentIdentity` answers 'full' "Identity limit reached." for a
 *   new handle once the registry holds `AGENT_REGISTRY_MAX_IDENTITIES`
 *   (256) identities — updates to registered identities still land —
 *   `createAgentChannel` answers 'full' "Channel limit reached." past
 *   `AGENT_REGISTRY_MAX_CHANNELS` (64) channels while joins and leaves on
 *   existing channels still land, and every mutation whose result
 *   serializes past `AGENT_REGISTRY_MAX_BYTES` (256 KiB) answers 'full'
 *   "Agent identity registry is full." — the registry never prunes, so
 *   identities, channels, aliases and runtimes only accumulate (the
 *   per-record caps — `CHANNEL_MAX_MEMBERS` members per channel,
 *   `AGENT_MAX_ALIASES` aliases per identity — refuse joins and new
 *   aliases on those records alone and are named here, not itemized);
 * - the leader-reply send ledger (`<imessageStateDir>/leader-sent.jsonl`):
 *   `sendLeaderReplies`' `readClaimed` reads the FIRST
 *   `LEADER_REPLIES_LEDGER_MAX_BYTES` via `readPrivateFileCapped` and
 *   throws 'ledger unreadable' once the append-only journal passes it —
 *   the pass returns state 'error' and NO leader reply to Mason is ever
 *   attempted again, with no rotation and no other surface naming the
 *   wall. `bytes` is the same on-disk size the writer's bound check
 *   measures;
 * - the teammate responder receipts (`<imessageStateDir>/teammate-replies.json`):
 *   one store carries both bounds — `jobs[]` past
 *   `TEAMMATE_RESPONDER_MAX_JOBS` (512) makes `queueTeammateWork` throw
 *   'Teammate work receipts full' for every new teammate work request
 *   (it filters 'queued' receipts older than
 *   `TEAMMATE_JOB_QUEUED_TTL_MS` first, so the eligible count — never
 *   the stored count — is the wall the writer checks), and `replies[]`
 *   at `TEAMMATE_RESPONDER_MAX_REPLIES` (256) starves every new
 *   teammate text silently once no settled receipt is evictable —
 *   `reclaimSettled()` drops only 'sent'/'suppressed' rows whose
 *   message closed in the unanswered-texts read, so the wedge proves
 *   only when that read is clean and the live count (unsettled plus
 *   settled-but-still-open rows) reaches the bound; a degraded texts
 *   read leaves the wedge unproven and the leg warns. The 1 MiB
 *   serialized bound can refuse earlier and is named, not measured —
 *   the read surfaces parsed rows, not bytes;
 * - the teammate task ledger (`<imessageStateDir>/teammate-tasks.json`):
 *   `storeSchema`'s `TEAMMATE_TASK_LEDGER_MAX_TASKS` (1,024) bound —
 *   `load()` parses the whole store on every operation, so the next
 *   task past the bound makes `save()` throw and every ledger read and
 *   enqueue fails until rows are removed by hand; settled and cancelled
 *   rows still occupy the bound (the ledger never prunes). The 4 MiB
 *   serialized bound can refuse earlier and is named, not measured —
 *   the read surfaces the projected view rows, whose count is the
 *   stored count;
 * - the bot-seat store (`<home>/.phantom/bots/`): all four seat files —
 *   `seats.json`, `seat-state.json`, `handoffs.jsonl` and
 *   `handoff-notices.json` — share the `SEAT_FILE_MAX_BYTES` (4 MiB)
 *   bound `safe()`/`inspectSeatFile` enforce on every seat read and
 *   write, so a file past it makes the operation throw 'Unsafe seat
 *   file.' and `inspectSeatStore` report the file's count null —
 *   `planSeatHandoffs`, `listSeats`, `readSeatHandoffNotices` and
 *   `applySeatHandoff` all fail until the file is truncated by hand,
 *   and nothing prunes any of them. `bytes` is the same on-disk
 *   `stat.size` the bound check measures, kept even past the bound so
 *   the leg proves the wall rather than only tripping it — a file
 *   `safe()` would refuse for another reason (non-regular, a symlink)
 *   reports 'unavailable' and is the seat surfaces' verdict, not a
 *   capacity one;
 *
 * Each leg reads through the same seams its sibling source uses, so this
 * source and `agents bus status`, `work mine`, the forum/read surfaces and
 * the dedupe transaction can never disagree about a store's state. A leg
 * whose store is verified absent counts absent; one whose read fails
 * degrades the source with the proven items as a floor — never an empty
 * capacity report passed off as fact; every leg failed is 'unavailable'.
 * Items are warn approaching the bound and high once the store's own
 * verdict proves the bound is armed — a write refusal for the refusing
 * stores, a silent eviction for the statuses registry — state snapshots,
 * so `since` and `expiresAt` stay null (the pressure has no recorded
 * start and lifts only when the store drains or a bound changes, never a
 * guessed clock). No item is Mason-blocking: capacity relief is agent or
 * operator work.
 */
function storeCapacityItems(options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  const now = (options.now ?? Date.now)();
  const at = () => now;
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  let absent = 0, failed = 0;
  const push = (leg: string, severity: 'warn' | 'high', title: string, detail: string, act: string[]) => {
    items.push({
      id: `store-capacity:${leg}`, source: 'store-capacity', kind: 'store-capacity',
      severity, blocking: false,
      title: oneLine(title, TITLE_MAX), detail: oneLine(detail, DETAIL_MAX) || null,
      since: null, expiresAt: null, act,
    });
  };
  const warnFloor = (cap: number): number => Math.floor(cap * STORE_CAPACITY_WARN_SHARE);

  // One tolerant snapshot scan serves both the bus-inbox byte measure and
  // the work-claim journal's retained-row join — the same read `busItems`
  // runs, frozen at the same instant.
  let scan: BusInboxScan;
  try { scan = (options.scanBus ?? scanBusInbox)({ root: options.busRoot, now: at }); }
  catch { scan = { source: 'unavailable', rows: [], skipped: 0, highWater: null }; }

  // Bus inbox: the post-prune live set's serialized size is a proven lower
  // bound on the next append's snapshot — at the ordinary bound every
  // ordinary post answers 'full' (headroom posts keep the full ceiling).
  if (scan.source === 'unavailable') failed += 1;
  else if (scan.source === 'missing') absent += 1;
  else {
    // skipped rows make the strict writer fail 'unavailable' before it ever
    // reaches the capacity check, so the 'full' bound only holds on a clean
    // store — a damaged row is the bus source's degraded-read verdict, not
    // a capacity one.
    if (scan.highWater !== null && scan.skipped === 0) {
      const liveBytes = Buffer.byteLength(JSON.stringify({
        version: BUS_INBOX_SNAPSHOT_VERSION, highWater: scan.highWater + 1, rows: scan.rows,
      }));
      if (liveBytes >= BUS_INBOX_ORDINARY_CAPACITY) {
        push('bus-inbox', 'high', 'Agent bus inbox refuses ordinary posts',
          `the live receipt set already serializes to ${liveBytes} bytes — appendBusInbox answers 'full' for ordinary posts past ${BUS_INBOX_ORDINARY_CAPACITY} bytes (reserved-headroom posts keep the 1 MiB ceiling); expired rows are excluded from this measure, so the retained file can look roomier while writes still refuse`,
          ['phm agents bus status --json', 'phm comms inbox --source store-capacity --json']);
      } else if (liveBytes >= warnFloor(BUS_INBOX_ORDINARY_CAPACITY)) {
        push('bus-inbox', 'warn', 'Agent bus inbox nearing post capacity',
          `the live receipt set serializes to ${liveBytes} of ${BUS_INBOX_ORDINARY_CAPACITY} ordinary-post bytes — appendBusInbox answers 'full' past the bound; expired rows are already excluded, so this is the size the next write actually keeps`,
          ['phm agents bus status --json', 'phm comms inbox --source store-capacity --json']);
      }
    }
  }

  // Coordination claims: persist() keeps only live rows, so the live count
  // is the exact claim count the next mutation writes.
  let coordination: ReturnType<typeof listCoordination>;
  try { coordination = (options.readCoordination ?? listCoordination)(options.busRoot, now); }
  catch { coordination = { source: 'unavailable', claims: [], statuses: [] }; }
  if (coordination.source === 'unavailable') failed += 1;
  else if (coordination.source === 'missing') absent += 1;
  else {
    const liveClaims = coordination.claims.reduce((count, row) => count + (row.live ? 1 : 0), 0);
    if (liveClaims >= COORDINATION_MAX_ROWS) {
      push('coordination', 'high', 'Coordination claims at capacity — acquires answer full',
        `${liveClaims} live claims reach the ${COORDINATION_MAX_ROWS}-row bound — every acquireCoordination that adds a live claim answers 'full' until leases lapse; the table's 512KB serialized bound can refuse earlier and is not measured here`,
        ['phm agents bus status --json', 'phm agents bus claim list --json']);
    } else if (liveClaims >= warnFloor(COORDINATION_MAX_ROWS)) {
      push('coordination', 'warn', 'Coordination claim table nearing capacity',
        `${liveClaims} live claims of ${COORDINATION_MAX_ROWS} — persist() writes only live rows, so the next acquire answers 'full' once the count reaches the bound; the 512KB serialized bound applies too`,
        ['phm agents bus status --json', 'phm agents bus claim list --json']);
    }
    // The same store's statuses registry carries its own row bound —
    // `statuses.length` is the exact count the next persist keeps before
    // `boundStatuses` trims (no liveness filter ever drops a status row), so
    // at the cap the next `work.status` post naming a new jobId provably
    // evicts the oldest `updatedAt` row. Unlike the claims leg nothing
    // refuses: the read surface silently narrows to a newest-first floor.
    const statusRows = coordination.statuses.length;
    if (statusRows >= COORDINATION_STATUS_MAX_ROWS) {
      push('coordination-statuses', 'high', 'Coordination status registry full — oldest job statuses evict',
        `${statusRows} status rows reach the ${COORDINATION_STATUS_MAX_ROWS}-row registry bound — the next accepted work.status post naming a new jobId pushes the table over and boundStatuses() keeps only the newest updatedAt rows, silently dropping the oldest, so agents bus work statuses loses those jobs' status rows while work feed still derives each job's status from retained receipts; the byte share live claims leave can evict statuses earlier and is not measured here`,
        ['phm agents bus work statuses --json', 'phm comms inbox --source store-capacity --json']);
    } else if (statusRows >= warnFloor(COORDINATION_STATUS_MAX_ROWS)) {
      push('coordination-statuses', 'warn', 'Coordination status registry nearing capacity',
        `${statusRows} status rows of ${COORDINATION_STATUS_MAX_ROWS} — boundStatuses() evicts the oldest updatedAt rows once a work.status post for a new jobId crosses the bound, so the work statuses read becomes a newest-first floor rather than complete per-job history; the byte share live claims leave applies too`,
        ['phm agents bus work statuses --json', 'phm comms inbox --source store-capacity --json']);
    }
  }

  // Bus work-claim journal: retained rows are those whose receipt is still
  // live — the claim row's stored ttl equals the envelope's, so the same
  // TTL predicate the mutation sweep applies lands on the same scan rows.
  let claims: BusWorkClaimsInspection;
  try { claims = (options.readClaims ?? inspectBusWorkClaims)(options.busRoot); }
  catch { claims = { source: 'unavailable', claims: [] }; }
  if (claims.source === 'unavailable') failed += 1;
  else if (claims.source === 'missing') absent += 1;
  else {
    const stored = claims.claims.length;
    const retained = scan.source === 'available'
      ? claims.claims.filter(row => scan.rows.some(receipt =>
          receipt.envelope.id === row.id && receipt.cursor === row.cursor && receipt.receivedAt === row.receivedAt)).length
      : null;
    const measured = retained ?? stored;
    if (retained !== null && retained >= CLAIM_MAX_ROWS) {
      push('work-claims', 'high', 'Work-claim journal at capacity — new acquires answer full',
        `${retained} retained claim rows reach the ${CLAIM_MAX_ROWS}-row bound — the next acquire on a new envelope answers 'full' (mutations on existing rows still fit); a 512KB serialized bound can refuse earlier`,
        ['phm agents bus work claims --json', 'phm agents bus status --json']);
    } else if (measured >= warnFloor(CLAIM_MAX_ROWS)) {
      push('work-claims', 'warn', 'Work-claim journal holding many rows',
        retained === null
          ? `${stored} stored claim rows of ${CLAIM_MAX_ROWS} — rows past their receipt TTL sweep on the next mutation, so the retained-after-sweep count is unproven while the inbox scan cannot be read`
          : `${retained} retained claim rows of ${CLAIM_MAX_ROWS} (dead rows already excluded) — the next acquire on a new envelope answers 'full' at the bound; a 512KB serialized bound applies too`,
        ['phm agents bus work claims --json', 'phm agents bus status --json']);
    }
  }

  // Context-reply spool: record files of every verdict (pending, expired,
  // corrupt) occupy the same save-path count bound.
  let spool: ContextReplySpoolListing;
  try { spool = (options.readContextReplies ?? readContextRepliesSource)({ busRoot: options.busRoot, now: at }); }
  catch {
    spool = { status: 'unavailable', scanned: null, pending: null, expired: null, corrupt: null, truncated: null, entries: [] };
  }
  if (spool.status === 'ok') {
    const records = (spool.pending ?? 0) + (spool.expired ?? 0) + (spool.corrupt ?? 0);
    const countsKnown = spool.pending !== null && spool.expired !== null && spool.corrupt !== null;
    if (countsKnown && records >= SPOOL_MAX_RECORDS) {
      push('context-replies', 'high', 'Context-reply spool full — new replies cannot spool',
        `${records} record files reach the ${SPOOL_MAX_RECORDS}-record bound — every savePendingContextReply for a new reply id answers 'full', so failed reply publications have nowhere durable to wait; an 8 MiB total-bytes bound can refuse earlier`,
        ['phm fleet context-drain --json', 'phm agents bus status --json']);
    } else if (countsKnown && records >= warnFloor(SPOOL_MAX_RECORDS)) {
      push('context-replies', 'warn', 'Context-reply spool nearing capacity',
        `${records} record files of ${SPOOL_MAX_RECORDS} — savePendingContextReply answers 'full' for new reply ids past the bound; an 8 MiB total-bytes bound applies too`,
        ['phm fleet context-drain --json', 'phm agents bus status --json']);
    }
  } else if (spool.status === 'missing') absent += 1;
  else failed += 1;

  // Peer admission ledger: liveRows is the same 24h-window count
  // sendPeerMessage's 'peer-store-full' check debits against.
  let ledger: PeerLedgerReport | null = null;
  try { ledger = (options.readPeerLedger ?? readPeerLedger)({ busRoot: options.busRoot, now: at }); }
  catch { ledger = null; }
  if (ledger === null || ledger.status === 'unavailable') failed += 1;
  else if (ledger.status === 'empty') absent += 1;
  else {
    const cap = ledger.capacity;
    if (ledger.liveRows >= cap) {
      push('peer-ledger', 'high', 'Peer admission ledger full — sends refuse peer-store-full',
        `${ledger.liveRows} live rows reach the ${cap}-row bound — every sendPeerMessage debits at least one target row, so all peer sends refuse until rows age out of the 24h window`,
        ['phm agentnet peers read --json', 'phm agents bus status --json']);
    } else if (ledger.liveRows >= warnFloor(cap)) {
      push('peer-ledger', 'warn', 'Peer admission ledger nearing capacity',
        `${ledger.liveRows} live rows of ${cap} — sendPeerMessage answers 'peer-store-full' once live rows plus the send's targets pass the bound; rows age out after 24h`,
        ['phm agentnet peers read --json', 'phm agents bus status --json']);
    }
  }

  // Peer work-dispatch journal (<busRoot>/agentnet/work-dispatch.json):
  // consumePeerWork throws 'dispatch-full' once journal.receipts reaches
  // the 512-receipt bound workDispatchJournalSchema also enforces —
  // receipts never prune, so the first work.post proposal mapping to a
  // new queueId aborts the whole apply pass
  // 'dispatch-unavailable-or-gated' while publishes of
  // already-journaled receipts still run and dry runs never reach the
  // check. The same file must also fit readPeerJson's 512 KiB bound —
  // past it the gated read refuses before the schema parse, so every
  // peers dispatch call (dry run included) answers
  // 'dispatch-unavailable-or-gated', and 512 large receipts can pass it
  // before the count bound. `receipts` is the parsed array's length —
  // null when the byte wall already proves the journal unreadable —
  // and `bytes` the same on-disk stat.size both bound checks measure;
  // 'missing' a verified-absent journal (dispatch never ran) and
  // 'unavailable' a file the custody gate or schema refuses for a
  // non-capacity reason.
  let peerDispatchCap: PeerDispatchCapacityRead;
  try { peerDispatchCap = (options.readPeerDispatchCapacity ?? readPeerDispatchCapacitySource)({ busRoot: options.busRoot }); }
  catch { peerDispatchCap = { source: 'unavailable' }; }
  if (peerDispatchCap.source === 'unavailable') failed += 1;
  else if (peerDispatchCap.source === 'missing') absent += 1;
  else {
    const receipts = peerDispatchCap.receipts;
    const bytes = peerDispatchCap.bytes;
    if (bytes > PEER_DISPATCH_MAX_BYTES) {
      push('peer-dispatch-file', 'high', 'Peer dispatch journal past its read bound — dispatch refuses',
        `${bytes} bytes pass the ${PEER_DISPATCH_MAX_BYTES}-byte readPeerJson bound — the gated journal read refuses before the schema parses, so every phm agentnet peers dispatch call answers 'dispatch-unavailable-or-gated' (dry runs included) and the journal never rotates; the receipt count is unmeasurable until the file is truncated`,
        ['phm agentnet peers dispatch --json', 'phm comms inbox --source store-capacity --json']);
    } else if (bytes >= warnFloor(PEER_DISPATCH_MAX_BYTES)) {
      push('peer-dispatch-file', 'warn', 'Peer dispatch journal nearing its read bound',
        `${bytes} of ${PEER_DISPATCH_MAX_BYTES} journal bytes — readPeerJson refuses the file past the bound and every peers dispatch call then answers 'dispatch-unavailable-or-gated'; the journal never prunes`,
        ['phm agentnet peers dispatch --json', 'phm comms inbox --source store-capacity --json']);
    }
    if (receipts !== null && receipts >= PEER_DISPATCH_MAX_RECEIPTS) {
      push('peer-dispatch', 'high', 'Peer dispatch journal full — new work conversions refuse',
        `${receipts} receipts reach the ${PEER_DISPATCH_MAX_RECEIPTS}-receipt bound — consumePeerWork throws 'dispatch-full' on the first work.post proposal mapping to a new queueId and the whole apply pass answers 'dispatch-unavailable-or-gated' (publishes of already-journaled receipts still run and dry runs never reach the check); receipts never prune`,
        ['phm agentnet peers dispatch --json', 'phm comms inbox --source store-capacity --json']);
    } else if (receipts !== null && receipts >= warnFloor(PEER_DISPATCH_MAX_RECEIPTS)) {
      push('peer-dispatch', 'warn', 'Peer dispatch journal nearing capacity',
        `${receipts} receipts of ${PEER_DISPATCH_MAX_RECEIPTS} — consumePeerWork throws 'dispatch-full' for the next new work.post conversion at the bound and the journal never prunes; the ${PEER_DISPATCH_MAX_BYTES}-byte read bound can refuse earlier`,
        ['phm agentnet peers dispatch --json', 'phm comms inbox --source store-capacity --json']);
    }
  }

  // Channel dedupe receipts: append-only — the commit throws past the row
  // bound and every inbound channel receive then fails.
  const runsDir = options.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let receipts: ChannelReceiptsRead;
  try { receipts = (options.readChannelReceipts ?? ((o: { runsDir: string }) => readChannelReceipts(o.runsDir)))({ runsDir }); }
  catch { receipts = { status: 'unavailable' }; }
  if (receipts.status === 'unavailable') failed += 1;
  else if (receipts.status === 'missing') absent += 1;
  else {
    const count = receipts.receipts.length;
    if (count >= CHANNEL_RECEIPT_LIMIT) {
      push('channel-receipts', 'high', 'Channel dedupe receipts at capacity — receives fail',
        `${count} receipts reach the ${CHANNEL_RECEIPT_LIMIT}-row bound — the next commit of a new receipt throws and every new inbound channel receive fails its dedupe commit (replays of known hashes still fit); receipts never prune and the 2 MiB serialized bound can trip first`,
        ['phm channels --json', 'phm comms inbox --source channel-mirror --json']);
    } else if (count >= warnFloor(CHANNEL_RECEIPT_LIMIT)) {
      push('channel-receipts', 'warn', 'Channel dedupe receipts nearing capacity',
        `${count} receipts of ${CHANNEL_RECEIPT_LIMIT} — the commit throws past the bound and every new inbound channel receive then fails its dedupe commit; receipts never prune and the 2 MiB serialized bound applies too`,
        ['phm channels --json', 'phm comms inbox --source channel-mirror --json']);
    }
  }

  // Fleet forum: posts and threads are never pruned — the post bound
  // refuses every new post and reply, the thread bound only new threads.
  let forum: ForumStoreInspection;
  try { forum = (options.readForumStore ?? readForumStoreDefault)(); }
  catch { forum = { source: 'unavailable', posts: null, threads: null, channels: null, wakes: null }; }
  if (forum.source === 'unavailable') failed += 1;
  else if (forum.source === 'missing') absent += 1;
  else {
    if (forum.posts !== null && forum.posts >= FORUM_POST_MAX) {
      push('forum-posts', 'high', 'Forum store full — new posts answer full',
        `${forum.posts} posts reach the ${FORUM_POST_MAX}-post bound — every forumPost and reply refuses 'full' permanently; posts are never pruned, so only a store change or manual cleanup reopens it`,
        ['phm forum read --json', 'phm agents bus status --json']);
    } else if (forum.posts !== null && forum.posts >= warnFloor(FORUM_POST_MAX)) {
      push('forum-posts', 'warn', 'Forum store nearing post capacity',
        `${forum.posts} posts of ${FORUM_POST_MAX} — forumPost answers 'full' past the bound; posts are never pruned`,
        ['phm forum read --json', 'phm agents bus status --json']);
    }
    if (forum.threads !== null && forum.threads >= FORUM_THREAD_MAX) {
      push('forum-threads', 'warn', 'Forum store at thread capacity — new threads refuse full',
        `${forum.threads} threads reach the ${FORUM_THREAD_MAX}-thread bound — new threads answer 'full' while replies to existing threads still land; threads are never pruned`,
        ['phm forum read --json', 'phm agents bus status --json']);
    } else if (forum.threads !== null && forum.threads >= warnFloor(FORUM_THREAD_MAX)) {
      push('forum-threads', 'warn', 'Forum store nearing thread capacity',
        `${forum.threads} threads of ${FORUM_THREAD_MAX} — new threads answer 'full' at the bound while replies still land; threads are never pruned`,
        ['phm forum read --json', 'phm agents bus status --json']);
    }
  }

  // Bus hop log: appendBusHop refuses once the log reaches
  // BUS_HOPLOG_MAX_BYTES and hops.jsonl never prunes — every wake-enabled
  // send keeps landing while recording hoplog:'failed', so the audit tail
  // `agents bus hops`/`fleet bus-hops`/the status hoplog probe read goes
  // permanently blind until the file is cleaned up by hand. `logBytes` is
  // the same on-disk size the status probe reports; an 'unreadable' log is
  // a failed leg like every sibling store, 'missing' a verified-absent one.
  let hoplog: BusHoplogTail;
  try { hoplog = (options.readBusHops ?? readBusHoplogTailSource)({ busRoot: options.busRoot }); }
  catch { hoplog = { state: 'unreadable', logBytes: null, hops: null, skippedRows: null, truncated: null }; }
  if (hoplog.state === 'unreadable') failed += 1;
  else if (hoplog.state === 'missing') absent += 1;
  else if (hoplog.logBytes !== null) {
    if (hoplog.logBytes >= BUS_HOPLOG_MAX_BYTES) {
      push('bus-hops', 'high', 'Bus hop log full — sends record hoplog failed',
        `${hoplog.logBytes} bytes reach the ${BUS_HOPLOG_MAX_BYTES}-byte bound — hops.jsonl never prunes, so appendBusHop answers false for every new hop and each wake-enabled send keeps landing while recording hoplog:'failed'; the audit tail stops growing until the file is cleaned up by hand`,
        ['phm agents bus hops --json', 'phm agents bus status --json']);
    } else if (hoplog.logBytes >= warnFloor(BUS_HOPLOG_MAX_BYTES)) {
      push('bus-hops', 'warn', 'Bus hop log nearing capacity',
        `${hoplog.logBytes} of ${BUS_HOPLOG_MAX_BYTES} hoplog bytes — appendBusHop answers false past the bound and hops.jsonl never prunes, so the audit tail has no recovery short of manual cleanup`,
        ['phm agents bus hops --json', 'phm agents bus status --json']);
    }
  }

  // Shared task board: transaction's write throws 'Bus storage is full' once
  // the committed state serializes past BUS_BOARD_MAX_BYTES or any of the
  // threads/tasks/deliveries/receipts collections passes BUS_BOARD_MAX_RECORDS,
  // and claimWriteCapacity refuses task claims even earlier at
  // MAX_BYTES - WRITE_RESERVE_BYTES — the board keeps serving reads while
  // every `phm bus board`/`bus thread`/`bus task` write and fleet claim
  // answers full, so pending board mail stays visible right up until
  // coordination itself stops. `bytes` is the same
  // Buffer.byteLength(JSON.stringify(state)) measure the write check applies
  // and the counts are inspect()'s validated rows, so this leg and the
  // status board probe read one store; an 'unavailable' board is a failed
  // leg like every sibling store, 'missing' a verified-absent one.
  let boardCap: BusBoardCapacityRead;
  try { boardCap = (options.readBusBoardCapacity ?? readBusBoardCapacity)({ busRoot: options.busRoot }); }
  catch { boardCap = { source: 'unavailable' }; }
  if (boardCap.source === 'unavailable') failed += 1;
  else if (boardCap.source === 'missing') absent += 1;
  else {
    const collections: readonly (readonly [string, number])[] = [
      ['threads', boardCap.threads], ['tasks', boardCap.tasks],
      ['deliveries', boardCap.deliveries], ['receipts', boardCap.receipts],
    ];
    const [topName, topCount] = collections.reduce((a, b) => (b[1] > a[1] ? b : a));
    const byteBound = `serialized state ${boardCap.bytes} of ${BUS_BOARD_MAX_BYTES} bytes`;
    const recordBound = `largest collection ${topName} ${topCount} of ${BUS_BOARD_MAX_RECORDS} rows`;
    if (boardCap.bytes >= BUS_BOARD_MAX_BYTES || topCount >= BUS_BOARD_MAX_RECORDS) {
      push('bus-board', 'high', 'Shared task board at capacity — board writes answer full',
        `${byteBound} and ${recordBound} — transaction throws 'Bus storage is full' past either bound and claimWriteCapacity refuses task claims at MAX_BYTES - WRITE_RESERVE_BYTES, so every phm bus board/bus thread/bus task write and fleet claim answers full while reads keep serving; the store never prunes`,
        ['phm bus board capacity --json', 'phm bus board pending --all', 'phm agents bus status --json']);
    } else if (boardCap.bytes >= warnFloor(BUS_BOARD_MAX_BYTES) || topCount >= warnFloor(BUS_BOARD_MAX_RECORDS)) {
      push('bus-board', 'warn', 'Shared task board nearing capacity',
        `${byteBound} and ${recordBound} — transaction throws 'Bus storage is full' past either bound, so board writes and fleet task claims start refusing as the store fills; the store never prunes`,
        ['phm bus board capacity --json', 'phm bus board pending --all', 'phm agents bus status --json']);
    }
  }

  // Owner-reply ledger: sendOwnerPlanReply refuses 'Reply state is full'
  // once the ledger holds OWNER_REPLY_LEDGER_MAX_KEYS reply-id keys and
  // owner-reply.json never prunes — 'sent' dedupe keys accumulate forever —
  // so at the bound every new plan- reply id answers blocked until the file
  // is cleaned up by hand (a 'sent' id still answers 'duplicate' and a
  // 'pending' id still blocks its resend, both ahead of the bound check).
  // `keys` is the same Object.keys count the send path's bound check reads;
  // 'missing' is a verified-absent ledger — no send ever recorded — and
  // 'unavailable' a file that cannot be read, parsed or validated.
  let ownerReply: OwnerReplyLedgerRead;
  try { ownerReply = (options.readOwnerReply ?? ((o: { runsDir: string }) => readOwnerReplyLedger(o.runsDir)))({ runsDir }); }
  catch { ownerReply = { status: 'unavailable' }; }
  if (ownerReply.status === 'unavailable') failed += 1;
  else if (ownerReply.status === 'missing') absent += 1;
  else {
    if (ownerReply.keys >= OWNER_REPLY_LEDGER_MAX_KEYS) {
      push('owner-reply', 'high', 'Owner-reply ledger full — new PLAN-LOG replies refuse',
        `${ownerReply.keys} ledger keys reach the ${OWNER_REPLY_LEDGER_MAX_KEYS}-key bound — sendOwnerPlanReply answers 'Reply state is full' for every new plan- reply id and owner-reply.json never prunes ('sent' dedupe keys accumulate), so plan replies stay blocked until the file is cleaned up by hand`,
        ['phm owner reply --dry-run --json', 'phm comms inbox --source store-capacity --json']);
    } else if (ownerReply.keys >= warnFloor(OWNER_REPLY_LEDGER_MAX_KEYS)) {
      push('owner-reply', 'warn', 'Owner-reply ledger nearing capacity',
        `${ownerReply.keys} ledger keys of ${OWNER_REPLY_LEDGER_MAX_KEYS} — sendOwnerPlanReply answers 'Reply state is full' for new plan- reply ids past the bound and the ledger never prunes, so 'sent' dedupe keys fill it permanently`,
        ['phm owner reply --dry-run --json', 'phm comms inbox --source store-capacity --json']);
    }
  }

  // Agent identity registry: registerAgentIdentity refuses 'full' "Identity
  // limit reached." for a new handle once the registry holds
  // AGENT_REGISTRY_MAX_IDENTITIES identities (updates to registered
  // identities still land), createAgentChannel refuses 'full' "Channel
  // limit reached." past AGENT_REGISTRY_MAX_CHANNELS channels, and every
  // mutation whose result serializes past AGENT_REGISTRY_MAX_BYTES answers
  // 'full' "Agent identity registry is full." — the registry never prunes,
  // so identities, channels, aliases and runtimes only accumulate.
  // Per-record caps (CHANNEL_MAX_MEMBERS members per channel,
  // AGENT_MAX_ALIASES aliases per identity) refuse joins and new aliases on
  // those records alone; this leg itemizes the store-level bounds they
  // feed. `identities`/`channels` are the parsed arrays' lengths and
  // `bytes` the same Buffer.byteLength(JSON.stringify(registry)) measure
  // the write path's bound check applies to the zod-canonical
  // serialization; 'missing' is a verified-absent registry — no identity
  // ever registered — and 'unavailable' a file that cannot be read,
  // parsed or validated.
  let agentRegistry: RegistryRead;
  try { agentRegistry = (options.readAgentRegistry ?? readAgentRegistry)({ root: options.busRoot }); }
  catch { agentRegistry = { status: 'unavailable', reason: 'unreadable' }; }
  if (agentRegistry.status === 'unavailable') failed += 1;
  else if (agentRegistry.source === 'missing') absent += 1;
  else {
    const registry = agentRegistry.registry;
    const identities = registry.identities.length;
    const channels = registry.channels.length;
    const bytes = Buffer.byteLength(JSON.stringify(registry));
    if (identities >= AGENT_REGISTRY_MAX_IDENTITIES) {
      push('agent-identities', 'high', 'Agent identity registry full — new identities refuse',
        `${identities} identities reach the ${AGENT_REGISTRY_MAX_IDENTITIES}-identity bound — registerAgentIdentity answers 'full' "Identity limit reached." for every new handle while updates to registered identities still land; the registry never prunes`,
        ['phm agents bus id list --json', 'phm comms inbox --source store-capacity --json']);
    } else if (identities >= warnFloor(AGENT_REGISTRY_MAX_IDENTITIES)) {
      push('agent-identities', 'warn', 'Agent identity registry nearing capacity',
        `${identities} identities of ${AGENT_REGISTRY_MAX_IDENTITIES} — registerAgentIdentity answers 'full' for new handles at the bound while updates to registered identities still land; the registry never prunes`,
        ['phm agents bus id list --json', 'phm comms inbox --source store-capacity --json']);
    }
    if (channels >= AGENT_REGISTRY_MAX_CHANNELS) {
      push('agent-channels', 'high', 'Agent channel registry full — new channels refuse',
        `${channels} channels reach the ${AGENT_REGISTRY_MAX_CHANNELS}-channel bound — createAgentChannel answers 'full' "Channel limit reached." for every new channel while joins and leaves on existing channels still land; the registry never prunes`,
        ['phm agents bus channel list --json', 'phm comms inbox --source store-capacity --json']);
    } else if (channels >= warnFloor(AGENT_REGISTRY_MAX_CHANNELS)) {
      push('agent-channels', 'warn', 'Agent channel registry nearing capacity',
        `${channels} channels of ${AGENT_REGISTRY_MAX_CHANNELS} — createAgentChannel answers 'full' for new channels at the bound while joins and leaves on existing channels still land; the registry never prunes`,
        ['phm agents bus channel list --json', 'phm comms inbox --source store-capacity --json']);
    }
    if (bytes >= AGENT_REGISTRY_MAX_BYTES) {
      push('agent-registry', 'high', 'Agent identity registry at byte capacity — growing mutations refuse',
        `the registry serializes to ${bytes} bytes, at the ${AGENT_REGISTRY_MAX_BYTES}-byte bound — every mutation whose result serializes larger answers 'full' "Agent identity registry is full." while one that shrinks or leaves it unchanged still writes; the registry never prunes`,
        ['phm agents bus id list --json', 'phm agents bus channel list --json']);
    } else if (bytes >= warnFloor(AGENT_REGISTRY_MAX_BYTES)) {
      push('agent-registry', 'warn', 'Agent identity registry nearing byte capacity',
        `the registry serializes to ${bytes} of ${AGENT_REGISTRY_MAX_BYTES} bytes — mutate() answers 'full' "Agent identity registry is full." once a mutation's result passes the bound; the registry never prunes`,
        ['phm agents bus id list --json', 'phm agents bus channel list --json']);
    }
  }

  // Leader-reply send ledger: the append-only {at, hash, status} journal
  // `sendLeaderReplies` appends on every live pass — 'pending' before the
  // transport call, then 'sent'/'failed' — whose `readClaimed` dedupe read
  // takes the FIRST LEADER_REPLIES_LEDGER_MAX_BYTES via
  // readPrivateFileCapped and throws 'ledger unreadable' once the file
  // passes it (`truncated` is `stat.size > maxBytes`, so the wall is a
  // strictly-larger file). The pass then returns state 'error' before any
  // append and no leader reply to Mason is ever attempted again; the
  // journal never rotates, so only a manual truncate or rotate reopens
  // it — and until now no surface itemized the wall (the leader-replies
  // source only degrades on the same oversize tail read). `bytes` is the
  // same on-disk size the writer's bound check measures; 'missing' is a
  // verified-absent ledger — no reply was ever recorded — and
  // 'unavailable' a path that cannot be stat'ed as a regular file.
  let leaderReplies: LeaderRepliesLedgerSizeRead;
  try { leaderReplies = (options.readLeaderRepliesLedgerSize ?? readLeaderRepliesLedgerSizeSource)({ runsDir }); }
  catch { leaderReplies = { source: 'unavailable' }; }
  if (leaderReplies.source === 'unavailable') failed += 1;
  else if (leaderReplies.source === 'missing') absent += 1;
  else if (leaderReplies.bytes > LEADER_REPLIES_LEDGER_MAX_BYTES) {
    push('leader-replies', 'high', 'Leader-reply ledger full — reply sends fail closed',
      `${leaderReplies.bytes} bytes pass the ${LEADER_REPLIES_LEDGER_MAX_BYTES}-byte read bound — readClaimed throws 'ledger unreadable', every phm imessage replies pass returns state 'error' and no leader reply to Mason is attempted again; the append-only journal never rotates, so only a manual truncate or rotate reopens it`,
      ['phm imessage replies --json', 'phm comms inbox --source store-capacity --json']);
  } else if (leaderReplies.bytes >= warnFloor(LEADER_REPLIES_LEDGER_MAX_BYTES)) {
    push('leader-replies', 'warn', 'Leader-reply ledger nearing capacity',
      `${leaderReplies.bytes} of ${LEADER_REPLIES_LEDGER_MAX_BYTES} ledger bytes — readClaimed fails closed once the append-only journal passes the bound and every leader reply send then answers state 'error' until the file is rotated by hand`,
      ['phm imessage replies --json', 'phm comms inbox --source store-capacity --json']);
  }

  // Teammate responder receipts (<imessageStateDir>/teammate-replies.json):
  // one store, two itemized bounds. `jobs[]` counts the same eligible set
  // queueTeammateWork checks — 'queued' receipts older than
  // TEAMMATE_JOB_QUEUED_TTL_MS are filtered before the bound, so stale
  // queued rows never reach the wall. `replies[]` is different: the wall
  // is a silent starvation, not a throw — reclaimSettled() frees room only
  // from 'sent'/'suppressed' rows whose message closed in the
  // unanswered-texts read, so the store wedges only when every retained
  // row is unsettled or still open. That proof needs the same texts read
  // the responder runs; a degraded read leaves the wedge unproven and
  // the leg warns, matching the work-claims leg's unproven-scan rule.
  let responder: TeammateResponderRead;
  try { responder = (options.readTeammateResponder ?? readTeammateResponderReceipts)({ runsDir }); }
  catch { responder = { state: 'unavailable', replies: [], jobs: [] }; }
  if (responder.state === 'unavailable') failed += 1;
  else if (responder.state === 'missing') absent += 1;
  else {
    const eligibleJobs = responder.jobs.filter(job =>
      job.state !== 'queued' || now - job.at < TEAMMATE_JOB_QUEUED_TTL_MS).length;
    if (eligibleJobs >= TEAMMATE_RESPONDER_MAX_JOBS) {
      push('teammate-jobs', 'high', 'Teammate work receipts full — new work requests refuse',
        `${eligibleJobs} eligible work receipts reach the ${TEAMMATE_RESPONDER_MAX_JOBS}-job bound — queueTeammateWork throws 'Teammate work receipts full' for every new teammate work request ('queued' receipts older than ${Math.round(TEAMMATE_JOB_QUEUED_TTL_MS / 86_400_000)} day are filtered first, so this is the same eligible set the writer checks); a 1 MiB serialized bound can refuse earlier`,
        ['phm queue list', 'phm comms inbox --source store-capacity --json']);
    } else if (eligibleJobs >= warnFloor(TEAMMATE_RESPONDER_MAX_JOBS)) {
      push('teammate-jobs', 'warn', 'Teammate work receipts nearing capacity',
        `${eligibleJobs} eligible work receipts of ${TEAMMATE_RESPONDER_MAX_JOBS} — queueTeammateWork throws 'Teammate work receipts full' for new teammate work requests at the bound; 'queued' receipts older than a day are filtered before the check and a 1 MiB serialized bound applies too`,
        ['phm queue list', 'phm comms inbox --source store-capacity --json']);
    }
    const replyRows = responder.replies.length;
    if (replyRows >= TEAMMATE_RESPONDER_MAX_REPLIES) {
      let texts: ReturnType<typeof readTeammateTexts>;
      try { texts = (options.readTexts ?? readTeammateTexts)({ runsDir, now: at }); }
      catch { texts = { sourceState: 'degraded', texts: [] }; }
      const open = new Set(texts.texts.map(text => text.rowid));
      const evictable = responder.replies.filter(row =>
        (row.state === 'sent' || row.state === 'suppressed') && !open.has(row.rowid)).length;
      const live = replyRows - evictable;
      if (texts.sourceState !== 'degraded' && live >= TEAMMATE_RESPONDER_MAX_REPLIES) {
        push('teammate-replies', 'high', 'Teammate reply receipts full — new replies starve',
          `${live} live reply receipts reach the ${TEAMMATE_RESPONDER_MAX_REPLIES}-row bound with none evictable — reclaimSettled() drops only settled rows whose message closed, so every new teammate text waits pending forever: a silent outage that never throws, while settled receipts whose messages stay open still count`,
          ['phm fleet teammate-texts', 'phm imessage doctor --json', 'phm comms inbox --source store-capacity --json']);
      } else {
        push('teammate-replies', 'warn', 'Teammate reply receipts at capacity — eviction status unproven or keeping up',
          texts.sourceState === 'degraded'
            ? `${replyRows} reply receipts reach the ${TEAMMATE_RESPONDER_MAX_REPLIES}-row bound but the unanswered-texts read is degraded, so whether any settled row is evictable — and the store truly wedges — is unproven; the responder itself returns early on the same degraded read`
            : `${replyRows} reply receipts reach the ${TEAMMATE_RESPONDER_MAX_REPLIES}-row bound but ${evictable} settled rows stay evictable — reclaimSettled() frees room each pass, so replies continue while the store stays saturated`,
          ['phm fleet teammate-texts', 'phm imessage doctor --json', 'phm comms inbox --source store-capacity --json']);
      }
    } else if (replyRows >= warnFloor(TEAMMATE_RESPONDER_MAX_REPLIES)) {
      push('teammate-replies', 'warn', 'Teammate reply receipts nearing capacity',
        `${replyRows} reply receipts of ${TEAMMATE_RESPONDER_MAX_REPLIES} — reclaimSettled() evicts settled rows whose message closed to make room, but once the live count reaches the bound every new teammate text waits pending; a 1 MiB serialized bound can refuse earlier`,
        ['phm fleet teammate-texts', 'phm imessage doctor --json', 'phm comms inbox --source store-capacity --json']);
    }
  }

  // Teammate task ledger (<imessageStateDir>/teammate-tasks.json):
  // storeSchema's TEAMMATE_TASK_LEDGER_MAX_TASKS bound — load() parses the
  // whole store on every operation, so the next task past the bound makes
  // save() throw and every ledger read and enqueue fails until rows are
  // removed by hand; settled and cancelled rows still occupy the bound
  // (the ledger never prunes). `tasks.length` is the stored count — the
  // read's view maps one row per stored task. The 4 MiB serialized bound
  // can refuse earlier and is named, not measured.
  let taskLedger: TeammateTaskLedgerRead;
  try { taskLedger = (options.readTeammateTasks ?? readTeammateTaskLedger)({ runsDir }); }
  catch { taskLedger = { state: 'unavailable', tasks: [] }; }
  if (taskLedger.state === 'unavailable') failed += 1;
  else if (taskLedger.state === 'missing') absent += 1;
  else {
    const tasks = taskLedger.tasks.length;
    if (tasks >= TEAMMATE_TASK_LEDGER_MAX_TASKS) {
      push('teammate-tasks', 'high', 'Teammate task ledger full — new tasks refuse',
        `${tasks} tasks reach the ${TEAMMATE_TASK_LEDGER_MAX_TASKS}-row bound — the next enqueue's save() fails the store schema and every ledger operation stops until rows are removed by hand; settled and cancelled rows still occupy the bound and a 4 MiB serialized bound can refuse earlier`,
        ['phm fleet imessage-tasks list --json', 'phm comms inbox --source store-capacity --json']);
    } else if (tasks >= warnFloor(TEAMMATE_TASK_LEDGER_MAX_TASKS)) {
      push('teammate-tasks', 'warn', 'Teammate task ledger nearing capacity',
        `${tasks} tasks of ${TEAMMATE_TASK_LEDGER_MAX_TASKS} — save() fails the store schema for the next task at the bound and the ledger never prunes; a 4 MiB serialized bound applies too`,
        ['phm fleet imessage-tasks list --json', 'phm comms inbox --source store-capacity --json']);
    }
  }

  // Bot-seat store (<home>/.phantom/bots): all four files share the
  // SEAT_FILE_MAX_BYTES bound safe()/inspectSeatFile enforce — a file past
  // it makes every seat read and write touching it throw 'Unsafe seat
  // file.' and inspectSeatStore report the file's count null, so the plan,
  // roster, notice-debt and apply surfaces all fail until the file is
  // truncated by hand. `bytes` is the same on-disk stat.size the bound
  // check measures — kept even past the bound, which is what lets this leg
  // prove the wall rather than only trip it. A file safe() would refuse
  // for another reason (non-regular, a symlink, an unstat-able path)
  // reports 'unavailable' for that file alone: its unsafe state is the
  // seat surfaces' verdict, not a capacity one, so it is skipped here —
  // unless NOTHING in the store is measurable, which leaves the leg's
  // capacity state unproven and degrades the source like a failed read.
  let seatStore: SeatStoreSizes;
  try { seatStore = (options.readSeatStoreSizes ?? inspectSeatStoreSizes)(); }
  catch {
    seatStore = { source: 'unavailable',
      seats: { source: 'unavailable' }, states: { source: 'unavailable' },
      handoffs: { source: 'unavailable' }, notices: { source: 'unavailable' } };
  }
  if (seatStore.source === 'unavailable') failed += 1;
  else if (seatStore.source === 'missing') absent += 1;
  else {
    const seatFiles: readonly { leg: string; name: string; view: SeatStoreFileSize;
      consequence: string }[] = [
      { leg: 'seat-roster', name: 'seats.json', view: seatStore.seats,
        consequence: 'the roster read fails, so listSeats, planSeatHandoffs and every seat surface report the store unavailable' },
      { leg: 'seat-state', name: 'seat-state.json', view: seatStore.states,
        consequence: 'the state read fails, so seat lifecycle state and every seat surface reading it report unavailable' },
      { leg: 'seat-handoffs', name: 'handoffs.jsonl', view: seatStore.handoffs,
        consequence: 'the handoff journal read fails, so planSeatHandoffs, readSeatHandoffNotices and applySeatHandoff cannot plan, retry or journal seat handoffs' },
      { leg: 'seat-notices', name: 'handoff-notices.json', view: seatStore.notices,
        consequence: 'the notice-receipts read fails, so applySeatHandoff cannot index or rewrite its dedupe receipts' },
    ];
    let measured = 0, unmeasurable = 0;
    for (const file of seatFiles) {
      if (file.view.source === 'available') {
        measured += 1;
        const bytes = file.view.bytes;
        const act = ['phm bots seats', 'phm bots handoffs', 'phm agents bus status --json'];
        if (bytes > SEAT_FILE_MAX_BYTES) {
          push(file.leg, 'high', `Bot seat ${file.name} full — seat operations refuse`,
            `${bytes} bytes pass the ${SEAT_FILE_MAX_BYTES}-byte bound safe() enforces on every seat file — ${file.consequence}; inspectSeatStore reports the file unsafe and the store unavailable until it is truncated by hand, and nothing prunes it`,
            act);
        } else if (bytes >= warnFloor(SEAT_FILE_MAX_BYTES)) {
          push(file.leg, 'warn', `Bot seat ${file.name} nearing capacity`,
            `${bytes} of ${SEAT_FILE_MAX_BYTES} bytes — safe() throws 'Unsafe seat file.' once the file passes the bound and ${file.consequence}; nothing prunes the file`,
            act);
        }
      } else if (file.view.source === 'unavailable') unmeasurable += 1;
    }
    if (measured === 0 && unmeasurable > 0) failed += 1;
  }

  const state: UnifiedInboxSourceState = failed === 16 ? 'unavailable' : failed > 0 ? 'degraded' : absent === 16 ? 'missing' : 'healthy';
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/**
 * The fleet decisions only Mason can clear — the same `needsYouFrom` fold
 * the Verse fleet-live strip's Needs-you drawer serves, over
 * `listRepoHolds` and `readLedger`'s needs-you kinds, so this source and
 * that strip can never disagree. Until now the fold's items — an
 * owner-hold only Mason clears, a repo quarantined after a red
 * post-merge check, a fleet merge reverted in the last 24 h, an open
 * owner-lane PR the fleet will never merge — had no pending-work surface
 * outside the Verse drawer: `phm comms inbox`, the MCP read and every
 * agent checking "what needs attention" saw none of them. Each fold item
 * lists once under its own kind — `owner-hold` (high, blocking: only
 * Mason's resume clears it and the repo is frozen meanwhile),
 * `quarantine` (warn, self-expiring at the hold's `until`), `revert`
 * (warn, `expiresAt` the fold's 24 h bound) and `owner-lane-pr` (info
 * review backlog, `expiresAt` null) — `since`/`expiresAt` the item's own
 * ISO times (unparseable stays null, never a guessed clock) and the
 * item's stable `<source>:<kind>:<ref>` id kept verbatim under the
 * `fleet-live:` namespace so an agent can correlate the inbox row with
 * the drawer's item. Resume itself is a Verse-route action
 * (`POST /api/verse/fleet/live` `resume-repo`) no CLI verb wraps, so the
 * read never writes and the act links inspect — this source's own
 * filtered read. Either store unreadable or a broken ledger chain is
 * 'unavailable' with pending null — the same all-or-nothing verdict the
 * strip's `needsYouProblem` applies, since the complete pending set is
 * then unknown, never a proven subset passed off as the whole — and a
 * clean read of verified-empty stores is 'healthy' with a real 0.
 */
async function fleetLiveItems(read: NonNullable<UnifiedInboxOptions['readFleetLive']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let result: FleetLiveSourceRead;
  try { result = await read({ now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (result.state === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const items = result.items.flatMap((item): Omit<UnifiedInboxItem, 'priority'>[] => {
    const kind = item.kind === 'owner-hold' || item.kind === 'quarantine' || item.kind === 'revert' || item.kind === 'owner-lane-pr'
      ? item.kind : null;
    if (kind === null) return [];
    const sinceMs = Date.parse(item.since);
    const expiresMs = item.expiresAt === null ? Number.NaN : Date.parse(item.expiresAt);
    return [{
      id: `fleet-live:${item.id}`,
      source: 'fleet-live',
      kind,
      severity: item.severity,
      blocking: kind === 'owner-hold',
      title: oneLine(item.title, TITLE_MAX),
      detail: item.detail === null ? null : oneLine(item.detail, DETAIL_MAX) || null,
      since: Number.isFinite(sinceMs) && sinceMs >= 0 && sinceMs <= 8_640_000_000_000_000 ? iso(sinceMs) : null,
      expiresAt: Number.isFinite(expiresMs) && expiresMs >= 0 && expiresMs <= 8_640_000_000_000_000 ? iso(expiresMs) : null,
      act: ['phm comms inbox --source fleet-live --json'],
    }];
  });
  return { report: { state: result.state, pending: pendingCount(result.state, items.length) }, items };
}

/** The real fleet-live read: `listRepoHolds` + `readLedger`'s needs-you
 * kinds folded by `needsYouFrom` — the identical stores, window and fold
 * the Verse fleet-live strip's Needs-you drawer serves. Either store
 * unreadable or a broken ledger chain is 'unavailable' — the same
 * all-or-nothing verdict `needsYouProblem` applies — never a proven
 * subset passed off as the whole pending set; a clean read of
 * verified-empty stores folds to zero items under 'healthy'. */
async function readFleetLiveSource(options: { now?: () => number }): Promise<FleetLiveSourceRead> {
  const nowMs = (options.now ?? Date.now)();
  let holds: RepoHold[];
  let read: LedgerReadResult;
  try {
    holds = listRepoHolds({ nowMs });
    read = await readLedger({
      sinceAt: iso(nowMs - FLEET_NEEDS_YOU_LEDGER_WINDOW_MS),
      kinds: FLEET_NEEDS_YOU_LEDGER_KINDS,
    });
  } catch {
    return { state: 'unavailable', items: [] };
  }
  if (read.chain === 'broken') return { state: 'unavailable', items: [] };
  return { state: 'healthy', items: needsYouFrom(holds, read.entries, nowMs) };
}
/**
 * The dispatch→bus mirror's durable lag — `readBusMirrorLag` joins the
 * feed's newest dispatch events against `<runsDir>/queue/bus-mirror.cursor`
 * with the pass's own sort-and-skip rule, so this source and a live
 * `mirrorDispatchToBus` pass can never disagree about which events are
 * uncovered. The mirror only runs inside the verse server's bus API and
 * its run state is in-process — until now a stopped server, a crashed
 * loop or a host that never armed it left launches, publishes, lane
 * holds, incidents and inbox arrivals silently absent from the bus with
 * no surface saying so. Only *stale* pending events list: the pass ticks
 * every 30 s, so a fresh uncovered tail is a pass mid-flight, not pending
 * work — the item fires once the oldest uncovered event proves older than
 * the read's stale bound. One warn `bus-mirror-lag` item names the stale
 * count, the pending mirror work, the cursor's state, when the debt began
 * (`since` the oldest pending event's proven instant — null when none
 * parses, unknown stays unknown) and the newest pending event's kind and
 * text; the pending events' `RQ-PHX-*` tokens are the item's job
 * citations, so `--job` reaches the row. `expiresAt` stays null — the
 * debt stands until a pass clears it, never a guessed deadline. An
 * unreadable cursor degrades the source outright; partial feed coverage
 * (omitted or windowed rows) degrades it alongside a listed item, where
 * the pending total is then a proven floor — while a throwing or
 * unobserved feed read is 'unavailable' and a feed with no complete
 * events is 'missing', never an empty backlog passed off as fact. Act:
 * `phm agents bus status --json` — the bus health read;
 * the mirror itself arms inside the verse server's bus API.
 */
async function busMirrorItems(read: NonNullable<UnifiedInboxOptions['readBusMirrorLag']>,
  options: UnifiedInboxOptions): Promise<{ report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] }> {
  let lag: BusMirrorLagRead;
  try { lag = await read({ runsDir: options.runsDir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (lag.status === 'missing') return { report: { state: 'missing', pending: 0 }, items: [] };
  if (lag.status === 'unavailable') return { report: { state: 'unavailable', pending: null }, items: [] };
  const partial = lag.cursor === 'unreadable' || (lag.omitted ?? 0) > 0 || lag.windowed === true;
  const items: Omit<UnifiedInboxItem, 'priority'>[] = [];
  if (lag.stale > 0) {
    const cursorText = lag.cursor === 'present' ? `cursor at ${lag.cursorAt ?? 'recorded'}`
      : lag.cursor === 'unreadable' ? 'cursor unreadable — position unproven' : 'no cursor recorded';
    const newest = lag.newest === null ? 'none' : `${lag.newest.kind} "${oneLine(lag.newest.text, 80)}"`;
    const coverage = [
      (lag.omitted ?? 0) > 0 ? `${lag.omitted} parsed events beyond the shown page` : null,
      lag.windowed === true ? 'events file windowed — older events unobserved' : null,
    ].filter((part): part is string => part !== null).join(' · ');
    items.push({
      id: 'bus-mirror:lag',
      source: 'bus-mirror',
      kind: 'bus-mirror-lag',
      severity: 'warn',
      blocking: false,
      title: oneLine(`Dispatch mirror stalled: ${lag.stale} fleet event${lag.stale === 1 ? '' : 's'} awaiting mirroring`, TITLE_MAX),
      detail: oneLine(
        `${cursorText} · ${lag.pending} pending mirror work, ${lag.stale} stale · oldest ${lag.pendingSince ?? 'unproven'} · newest ${newest}${coverage === '' ? '' : ` · ${coverage}`}`,
        DETAIL_MAX) || null,
      since: lag.pendingSince,
      expiresAt: null,
      ...jobIdsField(lag.jobs),
      act: ['phm agents bus status --json', 'phm comms inbox --source bus-mirror --json'],
    });
  }
  const state: UnifiedInboxSourceState = lag.cursor === 'unreadable' || (items.length > 0 && partial) ? 'degraded' : 'healthy';
  return { report: { state, pending: items.length }, items };
}

/** The cos-intake queue document: `queue.v1.json` in the runs dir's `queue/`
 * folder — the file `cosQueueStore` points `QueueStore` at. One JSON object
 * `{schema:'queue.v1', jobs:[…]}`: a partial read can never prove the
 * pending set, so it reads whole under the byte bound or the source is
 * 'unavailable'. */
const COS_INTAKE_QUEUE_FILE = 'queue.v1.json';
const COS_INTAKE_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** `MAX_REPLAY_HOPS` in src/core/cos/worker.ts, restated for the Tier-1
 * closure: a longer or cyclic replay chain never proves a cos root. */
const COS_INTAKE_MAX_REPLAY_HOPS = 8;
const COS_INTAKE_SETTLED = new Set(['DONE', 'RETIRED', 'DROPPED']);
/** Descendant statuses that do NOT carry a BLOCKED ancestor's work forward. */
const COS_INTAKE_NONCOVERING = new Set(['BLOCKED', 'DROPPED', 'RETIRED']);

interface CosIntakeRow {
  id: string;
  status: string;
  cos: boolean;
  channel: string | null;
  claimOwner: string | null;
  claimedAt: string | null;
  finishedAt: string | null;
  blockedReason: string | null;
  replayOf: string | null;
  replayedAt: string | null;
  deps: readonly string[];
}

const cosIntakeText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
const cosIntakeIso = (value: unknown): string | null =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const cosIntakeRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** One job row mapped onto the fields this source proves, or null when it
 * cannot be a queue job (counted `skipped` by the caller). */
function parseCosIntakeRow(raw: unknown): CosIntakeRow | null {
  const job = cosIntakeRecord(raw);
  if (job === null) return null;
  const id = cosIntakeText(job['id'], 256);
  const status = cosIntakeText(job['status'], 64);
  const acceptance = typeof job['acceptance'] === 'string' ? job['acceptance'] : null;
  if (id === null || !QUEUE_JOB_ID_PATTERN.test(id) ||
      status === null || !(QUEUE_STATUSES as readonly string[]).includes(status) ||
      acceptance === null) return null;
  if (!Array.isArray(job['deps']) || job['deps'].some(dep => typeof dep !== 'string') ||
      !Array.isArray(job['claims'])) return null;
  if (job['replayOf'] !== undefined && typeof job['replayOf'] !== 'string') return null;
  if (job['blockedReason'] !== undefined && typeof job['blockedReason'] !== 'string') return null;
  const claims = job['claims'] as unknown[];
  const claim = cosIntakeRecord(claims[claims.length - 1]);
  const route = parseCosIntakeRoute(acceptance);
  return {
    id, status,
    cos: route !== null,
    channel: route?.origin.channel ?? null,
    claimOwner: claim === null ? null : cosIntakeText(claim['owner'], 256),
    claimedAt: claim === null ? null : cosIntakeIso(claim['claimedAt']),
    finishedAt: claim === null ? null : cosIntakeIso(claim['finishedAt']),
    blockedReason: cosIntakeText(job['blockedReason'], 512),
    replayOf: cosIntakeText(job['replayOf'], 512),
    replayedAt: cosIntakeIso(job['replayedAt']),
    deps: job['deps'] as string[],
  };
}

/** `cosRootId` (src/core/cos/worker.ts) restated for the Tier-1 closure: the
 * `cos-<32 hex>` id behind a job — its own, or the first along `replayOf`. */
function cosIntakeRootId(row: CosIntakeRow, byId: ReadonlyMap<string, CosIntakeRow>): string | undefined {
  const seen = new Set<string>();
  let current: CosIntakeRow | undefined = row;
  for (let hop = 0; current !== undefined && hop <= COS_INTAKE_MAX_REPLAY_HOPS; hop += 1) {
    if (isCosJobId(current.id)) return current.id;
    if (seen.has(current.id) || current.replayOf === null) return undefined;
    seen.add(current.id);
    current = byId.get(current.replayOf);
  }
  return undefined;
}

/**
 * The real cos-intake read: a bounded, read-only read of the runs dir's
 * `queue/queue.v1.json`, filtered to the cos jobs `pickCosJob`'s proof
 * admits (a `cos-intake` route plus a `cos-` root through `replayOf`) whose
 * status never settled. A BLOCKED row a covering descendant already carries
 * (any later cos job reaching it via `replayOf` in a status other than
 * BLOCKED/DROPPED/RETIRED) never lists. `since` is only ever the store's own
 * clock: the newest claim's claimedAt for CLAIMED, finishedAt then replayedAt
 * for BLOCKED, replayedAt otherwise; null where the store keeps none.
 * Absent document: 'missing'; unsafe, unreadable, oversized or off-contract:
 * 'unavailable'; skipped rows: 'degraded'. Never writes, takes no lock.
 */
function readCosIntakeSource(options: { runsDir?: string; now?: () => number }): CosIntakePendingRead {
  const empty = { items: [] as CosIntakePending[], skipped: 0 };
  const dir = join(resolveCosRunsDir(options.runsDir), 'queue');
  const file = join(dir, COS_INTAKE_QUEUE_FILE);
  try { lstatSync(dir); lstatSync(file); }
  catch (error) { return { state: isEnoent(error) ? 'missing' : 'unavailable', ...empty }; }
  const read = readStableRegularFile(file, {
    anchorPath: dir, maxFileBytes: COS_INTAKE_MAX_FILE_BYTES,
    remainingBytes: COS_INTAKE_MAX_FILE_BYTES,
  });
  if (!read.ok) return { state: 'unavailable', ...empty };
  let doc: unknown;
  try { doc = JSON.parse(read.text); }
  catch { return { state: 'unavailable', ...empty }; }
  const record = cosIntakeRecord(doc);
  if (record === null || record['schema'] !== 'queue.v1' || !Array.isArray(record['jobs'])) {
    return { state: 'unavailable', ...empty };
  }
  const rows: CosIntakeRow[] = [];
  let skipped = 0;
  for (const raw of record['jobs'] as unknown[]) {
    const row = parseCosIntakeRow(raw);
    if (row === null) { skipped += 1; continue; }
    rows.push(row);
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  const done = new Set(rows.filter(row => row.status === 'DONE').map(row => row.id));
  const covered = new Set<string>();
  for (const row of rows) {
    if (!row.cos || COS_INTAKE_NONCOVERING.has(row.status)) continue;
    const seen = new Set<string>([row.id]);
    let parent = row.replayOf;
    for (let hop = 0; parent !== null && hop < COS_INTAKE_MAX_REPLAY_HOPS; hop += 1) {
      if (seen.has(parent)) break;
      seen.add(parent);
      covered.add(parent);
      parent = byId.get(parent)?.replayOf ?? null;
    }
  }
  const items: CosIntakePending[] = [];
  for (const row of rows) {
    if (!row.cos || COS_INTAKE_SETTLED.has(row.status)) continue;
    if (row.status === 'BLOCKED' && covered.has(row.id)) continue;
    const rootId = cosIntakeRootId(row, byId);
    if (rootId === undefined) { skipped += 1; continue; }
    const since = row.status === 'CLAIMED' ? row.claimedAt
      : row.status === 'BLOCKED' ? (row.finishedAt ?? row.replayedAt)
      : row.replayedAt;
    items.push({
      id: row.id, rootId, status: row.status, channel: row.channel,
      claimOwner: row.claimOwner, claimedAt: row.claimedAt, finishedAt: row.finishedAt,
      blockedReason: row.blockedReason, replayOf: row.replayOf, since,
      unfinishedDeps: row.deps.filter(dep => !done.has(dep)).length,
    });
  }
  return { state: skipped > 0 ? 'degraded' : 'healthy', items, skipped };
}

/**
 * Chief-of-staff intake jobs still owed a worker pass, a finish or a replay,
 * read through `readCosIntakeSource`. Each job lists once: warn
 * `cos-intake-waiting` (READY and other unsettled non-claimed statuses), info
 * `cos-intake-held` (HOLD), warn `cos-intake-claimed` (no recorded finish; a
 * pass may be in flight or dead — never guessed), warn `cos-intake-blocked`.
 * `expiresAt` null; no item is Mason-blocking.
 */
function cosIntakeItems(read: NonNullable<UnifiedInboxOptions['readCosIntakes']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: CosIntakePendingRead;
  try { result = read({ runsDir: options.runsDir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing' || result.state === 'unavailable') {
    return { report: { state: result.state, pending: pendingCount(result.state, 0) }, items: [] };
  }
  const items = result.items.map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const replayNote = entry.replayOf === null ? '' : ` · replay of ${entry.replayOf}`;
    const via = entry.channel === null ? '' : ` via ${entry.channel}`;
    const deps = entry.unfinishedDeps > 0
      ? ` · ${entry.unfinishedDeps} dep${entry.unfinishedDeps === 1 ? '' : 's'} unfinished` : '';
    const base = { id: `cos-intake:${entry.id}`, source: 'cos-intake' as const, blocking: false,
      since: entry.since, expiresAt: null, ...jobIdsField([entry.rootId, entry.id]) };
    const status = [`phm fleet cos status ${entry.rootId} --json`];
    if (entry.status === 'BLOCKED') {
      return {
        ...base, kind: 'cos-intake-blocked', severity: 'warn',
        title: 'Chief-of-staff job blocked',
        detail: oneLine(`job ${entry.id}${via}${replayNote} · BLOCKED - last pass failed` +
          (entry.blockedReason === null ? '' : ` (${entry.blockedReason})`) +
          (entry.finishedAt === null ? '' : ` · finished ${entry.finishedAt}`) +
          ' - replay with phm queue replay --failed', DETAIL_MAX) || null,
        act: [...status, `phm queue replay --failed --query ${entry.rootId}`],
      };
    }
    if (entry.status === 'CLAIMED') {
      return {
        ...base, kind: 'cos-intake-claimed', severity: 'warn',
        title: 'Chief-of-staff job claimed, unfinished',
        detail: oneLine(`job ${entry.id}${via}${replayNote} · CLAIMED` +
          (entry.claimOwner === null ? '' : ` by ${entry.claimOwner}`) +
          (entry.claimedAt === null ? '' : ` at ${entry.claimedAt}`) +
          ' - no finish recorded; a pass may be in flight or may have died', DETAIL_MAX) || null,
        act: [...status, 'phm fleet cos-work --json'],
      };
    }
    if (entry.status === 'HOLD') {
      return {
        ...base, kind: 'cos-intake-held', severity: 'info',
        title: 'Chief-of-staff job held',
        detail: oneLine(`job ${entry.id}${via}${replayNote} · HOLD - an operator paused the job; it stays owed until released`, DETAIL_MAX) || null,
        act: [...status, 'phm queue list --json'],
      };
    }
    return {
      ...base, kind: 'cos-intake-waiting', severity: 'warn',
      title: entry.status === 'READY' ? 'Chief-of-staff ask awaiting worker' : `Chief-of-staff job ${entry.status.toLowerCase()}`,
      detail: oneLine(`job ${entry.id}${via}${deps}${replayNote} · ${entry.status} - awaiting a cos-work pass`, DETAIL_MAX) || null,
      act: [...status, entry.status === 'READY' ? 'phm fleet cos-work --json' : 'phm queue list --json'],
    };
  });
  const state = result.state === 'healthy' && result.skipped > 0 ? 'degraded' : result.state;
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}

/** The cos-delivery claim file contract: `<cos-id>.delivery.json` inside
 * the runs dir's `cos/` folder — the file `cosDeliveryPath` in
 * src/core/cos/intake.ts hands `deliverCosResult`'s exclusive claim and
 * `reconcileCosDelivery`'s verdicts (a 'retry' verdict renames it to
 * `<id>.delivery.<ms>.reconciled.json`, a name this pattern never
 * matches, so a retired claim cannot list). The id half is the writer's
 * own `isCosJobId` shape, re-checked per file so the `--job` citation
 * stays proven, never assumed. */
const COS_DELIVERY_FILE = /^cos-[a-f0-9]{32}\.delivery\.json$/;
/** A delivery claim is one `{state}` object — anything larger is not the
 * writer's file. */
const COS_DELIVERY_FILE_MAX_BYTES = 4 * 1024;
/** The scan bounds, the same order the subagent record scan applies —
 * the cos dir holds a handful of live claims plus retired
 * `.reconciled.json` files, so these caps only ever trip on a foreign or
 * damaged store. */
const COS_DELIVERY_MAX_FILES = 512;
const COS_DELIVERY_MAX_BYTES = 4 * 1024 * 1024;
/** The staleness bound `reconcileCosDelivery` applies to a 'sending'
 * claim (`STALE_SENDING_MS` in src/core/cos/reconcile.ts — duplicated,
 * not imported: reconcile.ts sits outside this file's Tier-1 import
 * closure, the same reason cos-reconcile-backlog.ts duplicates the
 * writer's vocabularies). A 'sending' claim younger than this may still
 * be in flight and never lists; past it the claim is exactly what
 * `phm fleet cos-reconcile` accepts. */
const COS_DELIVERY_STALE_SENDING_MS = 10 * 60 * 1000;
/** The writer's closed state vocabulary (`CosDelivery` in
 * src/core/cos/intake.ts), duplicated for the same closure reason. */
const COS_DELIVERY_STATES = new Set(['sending', 'sent', 'uncertain', 'declined']);

/**
 * The real cos-delivery read: a bounded, read-only scan of the runs
 * dir's `cos/` folder for `<cos-id>.delivery.json` claims — the same
 * files `deliverCosResult` claims exclusively on approval and
 * `reconcileCosDelivery` settles by hand, so this source and
 * `phm fleet cos status <id>` can never disagree on a claim's state.
 * Each file reads through `readStableRegularFile` under the store dir
 * as anchor — the same private-storage gate the subagent record scan
 * applies — and counts only under the writer's contract: a parseable
 * `{state}` inside the closed vocabulary. 'sent'/'declined' claims are
 * settled and a 'sending' claim inside the staleness bound may still be
 * in flight — neither lists; 'uncertain' always lists and 'sending'
 * lists only once it is old enough for `phm fleet cos-reconcile` to
 * accept it. A verified-absent `cos/` dir is 'missing' (no delivery
 * claim was ever recorded); an unsafe or unlistable dir 'unavailable' —
 * the pending set unknown, never an empty list passed off as fact; a
 * file that cannot be read or prove the contract, and a scan that hits
 * its file or byte bound, report 'degraded' with the proven claims as a
 * floor. The read never writes and takes no lock.
 */
function readCosDeliverySource(options: { runsDir?: string; now?: () => number }): CosDeliveryPendingRead {
  const empty = { items: [] as CosDeliveryPending[], skipped: 0, truncated: false };
  const dir = cosDir(options.runsDir);
  let stat;
  try { stat = lstatSync(dir); }
  catch (error) {
    return { state: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable', ...empty };
  }
  // The private-storage gate `readStableRegularFile` applies to the anchor:
  // a symlinked, non-directory, other-writable or foreign-owned store fails
  // it, so its claims are untrusted — 'unavailable', never a partial list.
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
      (process.platform !== 'win32' && (stat.mode & 0o022) !== 0) ||
      (process.getuid !== undefined && stat.uid !== process.getuid())) {
    return { state: 'unavailable', ...empty };
  }
  let names: string[];
  try { names = readdirSync(dir); }
  catch { return { state: 'unavailable', ...empty }; }
  const nowMs = (options.now ?? Date.now)();
  const items: CosDeliveryPending[] = [];
  let skipped = 0;
  let truncated = false;
  let bytes = 0;
  let seen = 0;
  for (const name of names.filter(n => COS_DELIVERY_FILE.test(n)).sort()) {
    if (seen >= COS_DELIVERY_MAX_FILES || bytes + COS_DELIVERY_FILE_MAX_BYTES > COS_DELIVERY_MAX_BYTES) {
      truncated = true;
      break;
    }
    seen += 1;
    const read = readStableRegularFile(join(dir, name), {
      anchorPath: dir, maxFileBytes: COS_DELIVERY_FILE_MAX_BYTES,
      remainingBytes: COS_DELIVERY_MAX_BYTES - bytes,
    });
    if (!read.ok) {
      // 'byte-limit' means the cumulative budget ran out mid-store — more
      // claims may exist beyond it, so the scan is a floor, not a gap.
      if (read.reason === 'byte-limit') { truncated = true; break; }
      skipped += 1;
      continue;
    }
    bytes += read.bytesRead;
    let state: string | null = null;
    try {
      const parsed: unknown = JSON.parse(read.text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const value = (parsed as Record<string, unknown>)['state'];
        if (typeof value === 'string' && COS_DELIVERY_STATES.has(value)) state = value;
      }
    } catch { /* falls through to skipped */ }
    if (state === null || !Number.isFinite(read.mtimeMs) || read.mtimeMs < 0) { skipped += 1; continue; }
    if (state === 'sent' || state === 'declined') continue;
    if (state === 'sending' && nowMs - read.mtimeMs <= COS_DELIVERY_STALE_SENDING_MS) continue;
    const id = name.slice(0, -'.delivery.json'.length);
    // The filename pattern already implies the writer's id shape; the
    // explicit check keeps the `--job` citation proven even if the two
    // regexes ever drift apart.
    if (!isCosJobId(id)) { skipped += 1; continue; }
    items.push({ id, state: state as 'uncertain' | 'sending', since: new Date(read.mtimeMs).toISOString() });
  }
  return { state: skipped > 0 || truncated ? 'degraded' : 'healthy', items, skipped, truncated };
}

/**
 * Chief-of-staff reply deliveries still owed a reconcile verdict — the
 * `<runsDir>/cos/<id>.delivery.json` claims `deliverCosResult` writes on
 * approval and `reconcileCosDelivery` settles by hand, read through
 * `readCosDeliverySource`'s bounded private-store scan. Until now the
 * only readers were `phm fleet cos status <id>`'s point-in-time lookup —
 * the agent had to already know the id — and the desktop's capped
 * newest-50 task list, while `reconcile.jsonl`'s backlog fold sees only
 * PAST reconciles: a reply whose send ended 'uncertain' (the transport
 * threw; the reply may or may not have reached its channel) or whose
 * 'sending' claim went stale past the ten-minute window (a crash
 * mid-send) waited on a `phm fleet cos-reconcile` run nothing listed,
 * and the still-open NEEDS-MASON approval line pointed at a re-approval
 * the exclusive claim refuses. Each claim lists once — warn
 * `cos-delivery-uncertain` for the unproven outcome, warn
 * `cos-delivery-orphaned` for the stale claim — `since` the delivery
 * file's mtime, the read's own recorded time, `expiresAt` null: each
 * waits for a reconcile verdict, never a guessed deadline. The job id
 * is the item's own `--job` citation. No item is Mason-blocking — the
 * reconcile verdict is operator bookkeeping (`phm fleet cos status`
 * inspects first, then `--delivered` or `--retry` records what was
 * found; neither sends anything).
 */
function cosDeliveryItems(read: NonNullable<UnifiedInboxOptions['readCosDeliveries']>,
  options: UnifiedInboxOptions): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: CosDeliveryPendingRead;
  try { result = read({ runsDir: options.runsDir, now: options.now }); }
  catch { return { report: { state: 'unavailable', pending: null }, items: [] }; }
  if (result.state === 'missing' || result.state === 'unavailable') {
    return { report: { state: result.state, pending: pendingCount(result.state, 0) }, items: [] };
  }
  const items = result.items.map((entry): Omit<UnifiedInboxItem, 'priority'> => {
    const orphaned = entry.state === 'sending';
    return {
      id: `cos-delivery:${entry.id}`,
      source: 'cos-delivery',
      kind: orphaned ? 'cos-delivery-orphaned' : 'cos-delivery-uncertain',
      severity: 'warn',
      blocking: false,
      title: orphaned
        ? 'Chief-of-staff reply send claim orphaned'
        : 'Chief-of-staff reply delivery uncertain',
      detail: oneLine(orphaned
        ? `exclusive 'sending' claim recorded ${entry.since} with no outcome — stale past the reconcile window, so the send crashed or hung mid-claim`
        : `send outcome never recorded ('uncertain' since ${entry.since}) — the reply may or may not have reached its channel`,
        DETAIL_MAX) || null,
      since: entry.since,
      expiresAt: null,
      jobIds: [entry.id],
      act: [
        `phm fleet cos status ${entry.id} --json`,
        `phm fleet cos-reconcile ${entry.id} --delivered`,
        `phm fleet cos-reconcile ${entry.id} --retry`,
      ],
    };
  });
  // A seam read that counted skipped damaged files or hit its bound
  // degrades the source even when it labels itself 'healthy' — partial
  // coverage never passes as a complete read.
  const state = result.state === 'healthy' && (result.skipped > 0 || result.truncated) ? 'degraded' : result.state;
  return { report: { state, pending: pendingCount(state, items.length) }, items };
}


/**
 * Open Leader-office assignments — the RQ work the digital co-founder recorded
 * in `~/.ashlr/vision/leader/office.json` that `phm leader status` reports as
 * `priorities` and only the Leader pane and `phm leader org` showed until
 * now: an agent checking the one pending view could not see work the office
 * had assigned, proposed, blocked on a claim conflict or escalated to the
 * owner. The read is `readLeaderOfficePending` — the same `openAssignments`
 * filter `leaderStatus` applies (every status but 'done'), so the surfaces
 * can never disagree about what is still open. An `escalated` row is the
 * office's hard-limit verdict — secrets, money, an outside send, owner-data
 * destruction or wording it could not clear — so it lists as warn
 * `leader-office-escalated` blocking on the owner, the same class the
 * needs-you hard-limit items carry; `blocked` (the RQ's claim is held by
 * another lane) and `proposed` (recorded but never put on the bus without a
 * standing grant) list as warn `leader-office-open`, and `assigned`/
 * `in_progress` as info — tracked work the router already admitted. `since`
 * is the assignment's recorded `updatedAt` — null when it does not parse,
 * never invented; `expiresAt` stays null: an assignment carries a `due`
 * target date, not a deadline it expires on; `jobIds` cites the row's own
 * `rq` — the work item id `--job` already matches. A verified-absent office
 * file is 'missing' (no assignment can exist) and an unreadable or invalid
 * one 'unavailable' — an open assignment it may hide stays unknown, never an
 * empty office passed off as fact. The store rows are the office's own
 * scrubbed writes; title and detail still pass through `oneLine` like every
 * other untrusted body. Deep links: `phm leader status`, `phm leader assign`.
 */
function leaderOfficeItems(read: NonNullable<UnifiedInboxOptions['readLeaderOffice']>): { report: UnifiedInboxSourceReport; items: Omit<UnifiedInboxItem, 'priority'>[] } {
  let result: LeaderOfficePendingRead;
  try { result = read(); } catch { result = { status: 'unavailable' }; }
  if (result.status !== 'ok') {
    return { report: { state: result.status, pending: result.status === 'missing' ? 0 : null }, items: [] };
  }
  const items = result.assignments.map((assignment, index): Omit<UnifiedInboxItem, 'priority'> => {
    const escalated = assignment.status === 'escalated';
    const rq = typeof assignment.rq === 'string' && assignment.rq !== '' ? assignment.rq : null;
    const label = rq ?? `row-${index + 1}`;
    const owner = typeof assignment.owner === 'string' && assignment.owner !== '' ? assignment.owner : null;
    const lane = typeof assignment.lane === 'string' && assignment.lane.length > 0 ? assignment.lane : null;
    const dueText = typeof assignment.due === 'string' && assignment.due !== '' ? `due ${assignment.due}` : null;
    const summary = typeof assignment.summary === 'string' ? assignment.summary : '';
    const since = typeof assignment.updatedAt === 'string' && Number.isFinite(Date.parse(assignment.updatedAt)) ? assignment.updatedAt : null;
    const meta = [owner === null ? null : `owner ${owner}`, lane === null ? null : `lane ${lane}`, dueText]
      .filter((part): part is string => part !== null).join(' · ');
    const detail = escalated
      ? oneLine(`needs the owner — ${summary === '' ? 'a hard-limit escalation' : summary}${dueText === null ? '' : ` · ${dueText}`}`, DETAIL_MAX)
      : oneLine(`${meta === '' ? '' : `${meta} — `}${summary}`, DETAIL_MAX);
    return {
      id: `leader-office:${label}`,
      source: 'leader-office',
      kind: escalated ? 'leader-office-escalated' : 'leader-office-open',
      severity: escalated || assignment.status === 'blocked' || assignment.status === 'proposed' ? 'warn' : 'info',
      // An escalation is the office's needs-you verdict — only the owner
      // decides it; every other open row is tracked work that blocks nothing.
      blocking: escalated,
      title: oneLine(escalated ? `Leader escalation ${label}` : `Leader assignment ${label} (${assignment.status})`, TITLE_MAX),
      detail: detail === '' ? null : detail,
      since,
      expiresAt: null,
      ...jobIdsField(rq === null ? [] : [rq]),
      act: escalated
        ? ['phm leader status --json']
        : ['phm leader status --json',
          ...(rq === null || owner === null ? [] : [`phm leader assign --rq ${rq} --owner ${owner} --summary "<work summary>" --status <status> --json`])],
    };
  });
  return { report: { state: 'healthy', pending: items.length }, items };
}

/**
 * One read-only pass over every pending comms source. Never throws; a failed
 * source reports its state and the rest still list.
 */
export async function readUnifiedInbox(options: UnifiedInboxOptions = {}): Promise<UnifiedInbox> {
  const now = options.now ?? Date.now;
  const needs = needsYouItems(options.readNeeds ?? readNeedsMason, options.runsDir);
  const needsDelivery = needsYouDeliveryItems(options.readNeedsDeliveries ?? readNeedsMasonReplyDeliveries, options.runsDir);
  const teammateTasks = teammateTaskItems(options.readTeammateTasks ?? readTeammateTaskLedger, options.runsDir, now);
  const teammates = teammateItems(options.readTexts ?? readTeammateTexts,
    options.readReplyGap ?? teammateReplyGapFromInbox, options.runsDir, now, teammateTasks.coveredResultRowids);
  const patchTransfers = patchTransferItems(options.readPatchReceipts ?? readPatchReceipts, options.runsDir, now);
  const teammateFindings = teammateFindingsItems(options.readFindingsBridge ?? readFindingsBridgePending, options.runsDir, now);
  const teammateResponder = teammateResponderItems(options.readTeammateResponder ?? readTeammateResponderReceipts, options.runsDir, now);
  const ownerThread = ownerThreadItems(options.readOwnerAwaiting ?? readOwnerAwaitingReplies, options.runsDir);
  const ownerDelivery = ownerDeliveryItems(options.readOwnerUndelivered ?? readOwnerUndeliveredReplies, options.runsDir);
  const ownerReply = await ownerReplyItems(options.readOwnerReply ?? ((o) => readOwnerReplyLedger(o.runsDir)), options.runsDir);
  const ownerMirror = ownerMirrorItems(options.readOwnerMirror ?? readOwnerMirrorPending, options.runsDir);
  const ownerPair = ownerPairItems(options.readOwnerPair ?? ((o) => readOwnerPairPending(o.configDir)),
    fixedOwnerConfigDir(), now);
  const ownerChat = ownerChatItems(options.readOwnerChat ?? readOwnerChatReceiptsSource, options.busRoot);
  const channelMirror = channelMirrorItems(options.readChannelReceipts ?? ((o) => readChannelReceipts(o.runsDir)),
    options.runsDir, now);
  const inboxAcks = await inboxAckItems(options.readInboxAcks ?? readInboxAcks, options.runsDir);
  const imessageAckSends = await imessageAckSendItems(options.readImessageAckSendTail ?? readLedgerTail, options.runsDir, now());
  const drafts = await draftItems(options.listPendingDrafts ?? listDrafts, options.listCommsDrafts ?? listCommsAgentDrafts, options.runsDir);
  const commsMail = await commsMailItems(options.readCommsInbox ?? readCommsAgentInbox, options.listCommsDrafts ?? listCommsAgentDrafts, options.runsDir);
  const commsApprovals = await commsApprovalsItems(options.readCommsApprovals ?? readOwnerApprovals);
  const bus = busItems(options);
  const mailbox = mailboxItems(options.readMailbox ?? readMailboxPending, options);
  const contextReplies = contextReplyItems(options.readContextReplies ?? readContextRepliesSource, options);
  const board = boardItems(options.readBoard ?? readBusBoardPending, options);
  const workBoard = workBoardItems(options.readWorkBoard ?? listWorkBoard, options, bus.covered);
  const boardNotify = await boardNotifyItems(options.readBoardNotifyAttempts ?? readBoardNotifyAttemptsJournal, options, now);
  const conversations = conversationItems(options.readConversations ?? readAgentConversations, options, now, bus.covered);
  const wakes = wakeItems(options.readWakes ?? ((o) => readAllWakes(undefined, { root: o.root, runsRoot: o.runsRoot, now: o.now })), options);
  const seats = await seatItems(options.readSeatHandoffs ?? planSeatHandoffs,
    options.readSeatNotices ?? readSeatHandoffNotices, now, options);
  const peerDispatch = peerDispatchItems(options.readPeerDispatch ?? readPeerDispatchJournal, options);
  const peerInbox = peerInboxItems(options.readPeerInbox ?? readPeerInboxSource, options);
  const sessionHandoffs = sessionHandoffItems(options.readSessionHandoffs ?? ((o) => listSessionHandoffs(
    o.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs'), { state: 'open' })), options);
  const orgOutbox = orgOutboxItems(options.readOrgOutbox ?? readOrgPlaneOutbox, options);
  const subagents = subagentItems(options.readSubagents ?? readSubagentStoreSource, options);
  const agentSessions = await agentSessionItems(options.readAgentSessions ?? inspectAgentSessions, options);
  const gmail = gmailItems(options.readGmailPlans ?? readGmailArchivePlanLatest, options.runsDir);
  const linkedin = linkedInItems(options.readLinkedIn ?? readLinkedInDrop, options.runsDir, now);
  const requests = requestItems(options.readRequests ?? readCommsRequests, now, options.requestTtlMs);
  const emailInbox = await emailInboxItems(
    options.readEmailInbox ?? (async (opts: { runsDir?: string }) => readEmailInboxSource(opts.runsDir ?? join(homedir(), '.ashlr-runs'))),
    options.runsDir);
  const emailOutbox = await emailOutboxItems(
    options.readEmailOutbox ?? (async (opts: { runsDir?: string }) => readEmailOutboxSource(opts.runsDir ?? join(homedir(), '.ashlr-runs'))),
    options.runsDir);
  const teamApprovals = teamApprovalItems(options.readTeamApprovals ?? readTeamApprovals);
  const proposals = proposalItems(options.readInboxProposals ?? readPendingProposals);
  const slack = slackItems(options.readSlackJournal ?? readSlackJournal, options, now);
  const slackSends = slackSendItems(options.readSlackSends ?? readSlackSendReceipts);
  const slackReplies = slackReplyItems(options.readSlackReplies ?? readSlackRequestTrace, options, now);
  const slackOutbound = slackOutboundItems(options.readSlackOutbound ?? readSlackOutboundJournal, options, now);
  const leaderDelivery = leaderDeliveryItems(options.readLeaderUndelivered ?? readLeaderThreadUndelivered, now);
  const leaderNetwork = leaderNetworkItems(options.readLeaderNetwork ?? readLeaderNetworkState, options.runsDir);
  const leaderReplies = await leaderReplyItems(options.readLeaderReplies ?? readLeaderRepliesLedger, options, now);
  const coordination = coordinationItems(options.readFleetCoordination ?? readFleetCoordinationPending);
  const claimDrift = claimDriftItems(options.readClaimDrift ?? readClaimStoreDrift, options);
  const workClaims = workClaimItems(options.readClaims ?? inspectBusWorkClaims, options);
  const claimNotices = await claimNoticeItems(options.readClaimNotices ?? readClaimNoticesDefault, options);
  const sendGate = sendGateItems(options.readKillSwitch ?? readKillSwitch, options.probePause ?? probePauseState);
  const devinConsumption = devinConsumptionItems(options.readDevinConsumptionUnconfirmed ?? devinConsumptionConnectionUnconfirmed);
  const devinTasks = devinTaskItems(options.readDevinTasks ?? readDevinTaskInventory, now);
  const routerQueue = await routerQueueItems(options.readRouterQueue ?? readRouterQueueSource, options);
  const jobsStuck = await jobsStuckItems(options.readJobsStuck ?? readJobsStuckSource, options);
  const channelHealth = await channelHealthItems(options);
  const channels = await channelOverviewItems(
    options.readChannelsOverview ?? (() => readChannelsOverview()), channelHealth.covered);
  const queueParked = await queueParkedItems(options.readQueueParked ?? readQueueParkedSource, options);
  const queueDefects = await queueDefectItems(options.readQueueDefects ?? readQueueDefectsSource, options);
  const stuckFixes = await stuckFixItems(options.readStuckFixes ?? readStuckFixesSource, options);
  const strandedWork = await strandedWorkItems(options.readStrandedWork ?? readStrandedWorkSource, options);
  const strandedBranches = await strandedBranchesItems(options.readStrandedBranches ?? readStrandedBranchesSource, options, strandedWork.coveredJobs);
  const dispatchStuck = await dispatchStuckItems(options.readDispatchStuck ?? readDispatchStuckSource, options);
  const appsRecovery = appsRecoveryItems(options.readAppsRecovery ?? readAppsRecoverySource, options);
  const forum = await forumItems(options.readForumPending ?? readForumPendingSource, now, bus.covered.mentionWakes);
  const trail = trailItems(options.readTrail ?? readTrailClaims, options);
  const jobControl = await jobControlItems(options.readJobControl ?? readJobControlSource, options);
  const orders = await orderItems(options.readOrders ?? readOrderTrace, options);
  const fleetLive = await fleetLiveItems(options.readFleetLive ?? readFleetLiveSource, options);
  const fleetHeld = await fleetHeldItems(options.readFleetHeld ?? readFleetHeldSource, options);
  const mainHealth = await mainHealthItems(options.readMainHealth ?? readFleetMainHealth, options);
  const autofixIncidents = autofixIncidentItems(options.readAutofixIncidents ?? readAutofixIncidentsSource, options);
  const cosIntakes = cosIntakeItems(options.readCosIntakes ?? readCosIntakeSource, options);
  const cosDeliveries = cosDeliveryItems(options.readCosDeliveries ?? readCosDeliverySource, options);
  const nodePool = await nodePoolItems(options.readNodePool ?? readNodePoolSource, options);
  const pins = stagedPinItems(options.readStagedPins ?? readStagedPins);
  const holds = holdItems(options.readHolds ?? readHolds);
  const busMirror = await busMirrorItems(options.readBusMirrorLag ?? readBusMirrorLag, options);
  const orchestration = await orchestrationItems(options.readOrchestration ?? readOrchestrationSource, options);
  const leaderOffice = leaderOfficeItems(options.readLeaderOffice ?? readLeaderOfficePending);
  const storeCapacity = storeCapacityItems(options);

  const sources: UnifiedInbox['sources'] = {
    'needs-you': needs.report,
    'needs-you-delivery': needsDelivery.report,
    imessage: teammates.report,
    'teammate-tasks': teammateTasks.report,
    'imessage-patches': patchTransfers.report,
    'teammate-findings': teammateFindings.report,
    'teammate-responder': teammateResponder.report,
    'owner-thread': ownerThread.report,
    'owner-delivery': ownerDelivery.report,
    'owner-reply': ownerReply.report,
    'owner-mirror': ownerMirror.report,
    'owner-pair': ownerPair.report,
    'owner-chat': ownerChat.report,
    'channel-mirror': channelMirror.report,
    'inbox-acks': inboxAcks.report,
    'imessage-ack-sends': imessageAckSends.report,
    drafts: drafts.report,
    'comms-mail': commsMail.report,
    'comms-agent': commsApprovals.report,
    bus: bus.report,
    mailbox: mailbox.report,
    'context-replies': contextReplies.report,
    board: board.report,
    'work-board': workBoard.report,
    'board-notify': boardNotify.report,
    conversations: conversations.report,
    wakes: wakes.report,
    seats: seats.report,
    'peer-dispatch': peerDispatch.report,
    'peer-inbox': peerInbox.report,
    'session-handoff': sessionHandoffs.report,
    'agent-sessions': agentSessions.report,
    'org-outbox': orgOutbox.report,
    subagents: subagents.report,
    gmail: gmail.report,
    linkedin: linkedin.report,
    requests: requests.report,
    'email-inbox': emailInbox.report,
    'email-outbox': emailOutbox.report,
    'team-approvals': teamApprovals.report,
    proposals: proposals.report,
    slack: slack.report,
    'slack-sends': slackSends.report,
    'slack-replies': slackReplies.report,
    'slack-outbound': slackOutbound.report,
    'leader-delivery': leaderDelivery.report,
    'leader-network': leaderNetwork.report,
    'leader-replies': leaderReplies.report,
    coordination: coordination.report,
    'claim-drift': claimDrift.report,
    'claim-notices': claimNotices.report,
    'send-gate': sendGate.report,
    'devin-consumption': devinConsumption.report,
    'devin-tasks': devinTasks.report,
    'router-queue': routerQueue.report,
    'jobs-stuck': jobsStuck.report,
    'channel-health': channelHealth.report,
    channels: channels.report,
    'queue-parked': queueParked.report,
    'queue-defects': queueDefects.report,
    'stuck-fixes': stuckFixes.report,
    'stranded-work': strandedWork.report,
    'stranded-branches': strandedBranches.report,
    'dispatch-stuck': dispatchStuck.report,
    'apps-recovery': appsRecovery.report,
    forum: forum.report,
    trail: trail.report,
    'job-control': jobControl.report,
    orders: orders.report,
    'fleet-live': fleetLive.report,
    'fleet-held': fleetHeld.report,
    'main-health': mainHealth.report,
    'autofix-incidents': autofixIncidents.report,
    'cos-intake': cosIntakes.report,
    'cos-delivery': cosDeliveries.report,
    'node-pool': nodePool.report,
    pins: pins.report,
    holds: holds.report,
    'work-claims': workClaims.report,
    'bus-mirror': busMirror.report,
    orchestration: orchestration.report,
    'leader-office': leaderOffice.report,
    'store-capacity': storeCapacity.report,
  };
  const pending: Omit<UnifiedInboxItem, 'priority'>[] = [...needs.items, ...needsDelivery.items, ...teammates.items, ...teammateTasks.items, ...teammateResponder.items, ...patchTransfers.items, ...teammateFindings.items, ...ownerThread.items, ...ownerDelivery.items, ...ownerReply.items, ...ownerMirror.items, ...ownerPair.items, ...ownerChat.items, ...channelMirror.items, ...inboxAcks.items, ...imessageAckSends.items, ...drafts.items, ...commsMail.items, ...commsApprovals.items, ...bus.items, ...mailbox.items, ...contextReplies.items, ...board.items, ...workBoard.items, ...boardNotify.items, ...conversations.items, ...wakes.items, ...seats.items, ...peerDispatch.items, ...peerInbox.items, ...sessionHandoffs.items, ...agentSessions.items, ...orgOutbox.items, ...subagents.items, ...gmail.items, ...linkedin.items, ...requests.items, ...emailInbox.items, ...emailOutbox.items, ...teamApprovals.items, ...proposals.items, ...slack.items, ...slackSends.items, ...slackReplies.items, ...slackOutbound.items, ...leaderDelivery.items, ...leaderNetwork.items, ...leaderReplies.items, ...coordination.items, ...claimDrift.items, ...claimNotices.items, ...sendGate.items, ...devinConsumption.items, ...devinTasks.items, ...routerQueue.items, ...jobsStuck.items, ...channelHealth.items, ...channels.items, ...queueParked.items, ...queueDefects.items, ...stuckFixes.items, ...strandedWork.items, ...strandedBranches.items, ...dispatchStuck.items, ...appsRecovery.items, ...forum.items, ...trail.items, ...jobControl.items, ...orders.items, ...fleetLive.items, ...fleetHeld.items, ...mainHealth.items, ...autofixIncidents.items, ...cosIntakes.items, ...cosDeliveries.items, ...nodePool.items, ...pins.items, ...holds.items, ...workClaims.items, ...busMirror.items, ...orchestration.items, ...leaderOffice.items, ...storeCapacity.items];
  const nowMs = now();
  const ranked: RankedAttentionItem<UnifiedInboxItem>[] = pending.map((partial) => {
    const item: UnifiedInboxItem = { ...partial, priority: needsYouPriorityHeuristic(partial, nowMs) };
    return { item, priority: item.priority, path: 'fallback', confidence: 1 };
  });
  ranked.sort(compareRanked);
  const requested = options.filter;
  const filter = requested !== undefined &&
    (requested.source !== undefined || requested.kind !== undefined ||
      requested.severity !== undefined || requested.priority !== undefined ||
      requested.blocking !== undefined || requested.id !== undefined ||
      requested.job !== undefined ||
      requested.since !== undefined || requested.before !== undefined ||
      requested.contains !== undefined || requested.channel !== undefined ||
      requested.topic !== undefined || requested.key !== undefined ||
      requested.repo !== undefined)
    ? requested : undefined;
  // --contains is a case-insensitive substring over the item's scrubbed
  // title/detail — the text the row actually shows, so a match is always
  // visible in the row it selects. Whitespace collapses the same way the
  // rendered fields' does; a needle that normalizes to nothing imposes no
  // text constraint, the same empty-needle rule `phm messages --contains`
  // applies.
  const containsNeedle = filter?.contains === undefined ? undefined
    : filter.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const matched = filter === undefined ? ranked : ranked.filter(({ item }) =>
    (filter.source === undefined || item.source === filter.source) &&
    (filter.kind === undefined || item.kind === filter.kind) &&
    (filter.severity === undefined || item.severity === filter.severity) &&
    // A priority filter keeps only items whose computed attention priority
    // strictly equals the value — the same field the [priority] tag and the
    // rank order use, so the filter and the display can never disagree.
    (filter.priority === undefined || item.priority === filter.priority) &&
    (filter.blocking === undefined || item.blocking === filter.blocking) &&
    // An id filter keeps only the item whose stable <source>:<ref> id strictly
    // equals the value — the same exact-id match every bus read's --id
    // applies; an item can never partially match its own id.
    (filter.id === undefined || item.id === filter.id) &&
    // A job filter keeps only items whose own citation set names the job —
    // an item with no provable job relation stays out of the match.
    (filter.job === undefined || item.jobIds?.includes(filter.job) === true) &&
    // A key filter keeps only items citing a feed job whose declared claim
    // keys overlap the query — the keyJobs set the bus source computed once
    // from the same feed read; an item with no job citation, a job the feed
    // does not project, or a feed that could not be read never matches.
    (filter.key === undefined || item.jobIds?.some(jobId => bus.keyJobs?.has(jobId)) === true) &&
    // A repo filter keeps only items citing a feed job announced for that
    // repo — the repoJobs set the bus source computed once from the same
    // feed read under the shared busWorkFeedRepoKey normalization; an item
    // with no job citation, a job the feed does not project, or a feed
    // that could not be read never matches.
    (filter.repo === undefined || item.jobIds?.some(jobId => bus.repoJobs?.has(jobId)) === true) &&
    (filter.channel === undefined || item.channels?.includes(filter.channel) === true) &&
    // A topic filter keeps only items whose recorded `group:<room>:<topic>`
    // recipient cites that topic — the same groupAddressTopicOf verdict every
    // bus --topic read applies; an item no well-formed group address names
    // stays out of the match.
    (filter.topic === undefined || item.topics?.includes(filter.topic) === true) &&
    // A since filter keeps only items whose recorded appearance time reaches
    // the cutoff — an undated or unparseable item cannot prove it appeared
    // then and stays out of the match rather than being counted as new.
    (filter.since === undefined ||
      (item.since !== null && Date.parse(item.since) >= filter.since)) &&
    // A before filter keeps only items whose recorded appearance time is
    // strictly before the cutoff — the exclusive upper bound pairing with
    // since's inclusive lower bound into one [since, before) window; an
    // item exactly on the cutoff or unable to prove its time stays out.
    (filter.before === undefined ||
      (item.since !== null && Date.parse(item.since) < filter.before)) &&
    (containsNeedle === undefined || containsNeedle === '' ||
      `${item.title} ${item.detail ?? ''}`.toLowerCase().replace(/\s+/g, ' ').includes(containsNeedle)));
  const total = matched.length;
  return {
    v: 1,
    generatedAt: iso(nowMs),
    sources,
    total,
    omitted: Math.max(0, total - UNIFIED_INBOX_MAX_ITEMS),
    ...(filter === undefined ? {} : { filter }),
    items: matched.slice(0, UNIFIED_INBOX_MAX_ITEMS).map(({ item }) => item),
  };
}

/** Human one-line description of an applied view filter, e.g. `source=bus severity=warn blocking job=RQ-1 since=2026-11-07T11:45:00.000Z`. */
function describeUnifiedFilter(filter: UnifiedInboxFilter): string {
  return [
    ...(filter.source === undefined ? [] : [`source=${filter.source}`]),
    ...(filter.kind === undefined ? [] : [`kind=${filter.kind}`]),
    ...(filter.severity === undefined ? [] : [`severity=${filter.severity}`]),
    ...(filter.priority === undefined ? [] : [`priority=${filter.priority}`]),
    ...(filter.blocking === undefined ? [] : [filter.blocking ? 'blocking' : 'blocking=false']),
    ...(filter.id === undefined ? [] : [`id=${filter.id}`]),
    ...(filter.job === undefined ? [] : [`job=${filter.job}`]),
    ...(filter.key === undefined ? [] : [`key=${filter.key}`]),
    ...(filter.repo === undefined ? [] : [`repo=${filter.repo}`]),
    ...(filter.since === undefined ? [] : [`since=${new Date(filter.since).toISOString()}`]),
    ...(filter.before === undefined ? [] : [`before=${new Date(filter.before).toISOString()}`]),
    ...(filter.contains === undefined ? [] : [`contains=${filter.contains}`]),
    ...(filter.channel === undefined ? [] : [`channel=${filter.channel}`]),
    ...(filter.topic === undefined ? [] : [`topic=${filter.topic}`]),
  ].join(' ');
}

/** The human view's lines: priority-ordered items, their deep links, degraded-source notes and the counts summary — the one rendering `phm comms inbox` and `ashlr fleet comms-inbox` share so the surfaces can never disagree. */
export function unifiedViewLines(report: UnifiedInbox): string[] {
  const lines: string[] = [];
  const degraded = Object.entries(report.sources).filter(([, s]) => s.state === 'degraded' || s.state === 'unavailable');
  for (const item of report.items) {
    lines.push(`[${item.priority}] ${item.source}  ${item.title}`);
    if (item.detail) lines.push(`         ${item.detail}`);
    for (const act of item.act) lines.push(`         → ${act}`);
  }
  for (const [name, s] of degraded) lines.push(`note: ${name} source ${s.state}`);
  const counts = Object.entries(report.sources).map(([name, s]) => `${name} ${s.pending === null ? 'unknown' : s.pending}`).join(' · ');
  const filter = report.filter;
  const match = filter === undefined ? '' : ` matching ${describeUnifiedFilter(filter)}`;
  // Per-source counts are the unfiltered store reports; under a filter they
  // are labelled so a narrowed total is never read against them directly.
  const scope = filter === undefined ? '' : 'unfiltered: ';
  lines.push(report.total === 0
    ? filter === undefined ? 'Nothing pending.' : `Nothing pending${match}.`
    : `${report.total} pending${match} (${scope}${counts})${report.omitted > 0 ? ` · ${report.omitted} omitted` : ''}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Unified-inbox tool read — the argument contract and bounded page read the
// MCP surfaces share: `fleet_comms_inbox` on the isolated fleet server and
// `ashlr_comms_inbox` on the native gateway (`src/mcp/fleet-comms-inbox.ts`
// re-exports these under the fleet tool's names). The same value rules `phm
// comms inbox`'s flags apply, so every surface validates identically.
// ---------------------------------------------------------------------------

/** The job-id rule every bus read surface shares: a printable label, 1-128 chars. */
const INBOX_TOOL_JOB_ID = /^[\x21-\x7e]{1,128}$/;
const INBOX_TOOL_KEYS = new Set(['limit', 'source', 'kind', 'severity', 'priority', 'blocking', 'id', 'job', 'since', 'before', 'contains', 'channel', 'topic', 'key', 'repo']);

export interface UnifiedInboxToolArgs {
  limit: number;
  /** Optional view narrowing — the same dimensions `phm comms inbox` filters expose. */
  filter?: UnifiedInboxFilter;
}
export interface UnifiedInboxToolDeps {
  runsDir?: string;
  read?: (options: UnifiedInboxOptions) => Promise<UnifiedInbox>;
}

export function parseUnifiedInboxToolArgs(args: Record<string, unknown>): UnifiedInboxToolArgs | null {
  if (Object.keys(args).some(key => !INBOX_TOOL_KEYS.has(key))) return null;
  const limit = args.limit === undefined && !('limit' in args) ? 50 : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > UNIFIED_INBOX_MAX_ITEMS) return null;

  const filter: UnifiedInboxFilter = {};
  if (args.source !== undefined) {
    if (typeof args.source !== 'string' || !isUnifiedInboxSource(args.source)) return null;
    filter.source = args.source;
  }
  if (args.kind !== undefined) {
    if (typeof args.kind !== 'string' || !isUnifiedInboxKind(args.kind)) return null;
    filter.kind = args.kind;
  }
  if (args.severity !== undefined) {
    if (typeof args.severity !== 'string' || !isUnifiedInboxSeverity(args.severity)) return null;
    filter.severity = args.severity;
  }
  if (args.priority !== undefined) {
    if (typeof args.priority !== 'string' || !isUnifiedInboxPriority(args.priority)) return null;
    filter.priority = args.priority;
  }
  if (args.blocking !== undefined) {
    if (typeof args.blocking !== 'boolean') return null;
    filter.blocking = args.blocking;
  }
  if (args.id !== undefined) {
    // The exact-id rule every bus read's --id applies, widened for the
    // namespaced <source>:<ref> item id under the shared isUnifiedInboxItemId rule.
    if (typeof args.id !== 'string' || !isUnifiedInboxItemId(args.id)) return null;
    filter.id = args.id;
  }
  if (args.job !== undefined) {
    if (typeof args.job !== 'string' || !INBOX_TOOL_JOB_ID.test(args.job)) return null;
    filter.job = args.job;
  }
  if (args.since !== undefined) {
    if (typeof args.since !== 'string') return null;
    const since = parseSince(args.since);
    if (since === null || !Number.isSafeInteger(since) || since < 0) return null;
    filter.since = since;
  }
  if (args.before !== undefined) {
    if (typeof args.before !== 'string') return null;
    const before = parseSince(args.before);
    if (before === null || !Number.isSafeInteger(before) || before < 0) return null;
    filter.before = before;
  }
  if (args.contains !== undefined) {
    if (typeof args.contains !== 'string' || args.contains.trim() === '' || args.contains.length > UNIFIED_INBOX_CONTAINS_MAX) return null;
    filter.contains = args.contains;
  }
  if (args.channel !== undefined) {
    if (typeof args.channel !== 'string' || !agentChannelNameSchema.safeParse(args.channel).success) return null;
    filter.channel = args.channel;
  }
  if (args.topic !== undefined) {
    // The topic component shares the channel-name grammar every bus --topic
    // read validates under — a malformed value refuses the whole call.
    if (typeof args.topic !== 'string' || !agentChannelNameSchema.safeParse(args.topic).success) return null;
    filter.topic = args.topic;
  }
  if (args.key !== undefined) {
    // The same claim-key grammar every bus read's --key validates under —
    // a malformed key refuses the whole call rather than matching nothing.
    if (typeof args.key !== 'string' || parseClaimKey(args.key) === undefined) return null;
    filter.key = args.key;
  }
  if (args.repo !== undefined) {
    // The same owner/name slug grammar every bus read's --repo validates
    // under — busWorkFeedRepoKey owns the rule, so a malformed value
    // refuses the whole call rather than matching nothing.
    if (typeof args.repo !== 'string' || busWorkFeedRepoKey(args.repo) === undefined) return null;
    filter.repo = args.repo;
  }
  return { limit, ...(Object.keys(filter).length === 0 ? {} : { filter }) };
}

/** Read the same ranked, private inbox as the local HTTP endpoint. */
export async function readUnifiedInboxTool(args: UnifiedInboxToolArgs, deps: UnifiedInboxToolDeps = {}) {
  const schema = 'comms.unified-inbox.v1' as const;
  try {
    const inbox = await (deps.read ?? readUnifiedInbox)({
      runsDir: deps.runsDir ?? fixedOwnerRunsDir(),
      ...(args.filter === undefined ? {} : { filter: args.filter }),
    });
    const items = inbox.items.slice(0, args.limit);
    return { schema, generatedAt: inbox.generatedAt, sources: inbox.sources, total: inbox.total,
      omitted: Math.max(0, inbox.total - items.length), items,
      ...(inbox.filter === undefined ? {} : { filter: inbox.filter }) };
  } catch {
    return { schema, unavailable: true as const, items: [] };
  }
}
