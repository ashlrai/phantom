# Work-order proposals

`normalizeWorkOrder` accepts a structured work-order proposal with `id`, `type`,
`repo` (owner/name), `task`, `acceptance`, and `replyChannel`. Types are `review`,
`analysis`, `second-opinion`, and `implementation`; reply channels are
`imessage`, `slack`, and `bus`. Secret-shaped task and acceptance text is refused.
`planWorkOrder` assigns reasoning work to `dot` and implementation to `fleet`.
Both functions are local, proposal-only, and perform no I/O.

This is not an operational bridge. Teammate iMessage bodies remain local and
Slack ingress remains untrusted; neither source grants execution or send
authority. Result capture, durable dispatch, reply delivery, and proactive
scheduling require a separately reviewed integration with the existing channel
and execution policies.

## Reply state

Before any fleet reply about a work item, read its state once:
`phm channels reply-state <request-id> --json` (schema
`phantom.channels.reply-state.v1`). The answer is exactly one of RECEIVED,
ASSIGNED (named owner plus a durable claim id), RUNNING (live claim evidence),
BLOCKED (the missing dependency) or VERIFIED (PR and head, or test result), with
an as-of time and its source. It comes from the bus inbox and claim records,
never from message text; with no record it says RECEIVED, no owner yet. The
settled inbox scan skips damaged retained rows and counts them in
`records.inboxSkipped` (absent when the store was unreadable), so a partial
read is never reported as complete coverage. A repeat
request in the same Slack thread resolves to the first request's id — the
same channel thread and the same two participant identities, each named
under any of its registered labels — so replies
stay in one thread per work item. Reply evidence correlates the same way:
a reply routed recipient -> sender counts when its `to` names the request's
sender and its `from` names the request's recipient under any label of
either registered identity — or, for a `group:<channel>:<topic>` address, a
member of that channel — the same identity-resolution rule the answered
handoff check applies; an unreadable registry keeps literal-label matching,
so unknown identity state never widens which replies count, and routing
labels still correlate rather than authenticate. The `text` field is what to post: `STATE (as of HH:MM UTC, source: <file or route>)` and one line of evidence. `phm work state <id> [--json]` and `ashlr fleet reply-state <id> [--json]` are the same read under plain CLI spellings — every spelling (`phm channels reply-state` included) dispatches through the one shared `runReplyStateCli` parse-and-render over the same `readReplyState` projection and `replyStateLines` human lines, so the surfaces can never disagree and an agent confined to `ashlr fleet` never shells out to `phm`. The fleet MCP `fleet_work_state` tool serves the identical projection to agents on the isolated fleet server, and the native `phm mcp` gateway serves it as `ashlr_comms_work_state` — one shared `readReplyState` adapter (`src/core/comms/work-state-mcp.ts`) behind every surface, so an MCP-connected agent never shells out to `phm` for the contracted pre-reply read. The two fleet CLI twins of the same `classifyWorkItem` verdict — `ashlr fleet work-status <id>` reading the live bus inbox, claim store and Slack journal, and `ashlr fleet work-state --evidence <file>` classifying a caller-supplied evidence file — take `--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or `grok`) to print the same verdict lines as one bounded block under their own BEGIN/END UNTRUSTED WORK ITEM STATUS / WORK ITEM STATE markers, with `--json` carrying it as `framed` beside the full result; the verdict fields stay agent- or file-authored data, never execution authority. `phm channels reply-state <id>` and `ashlr fleet reply-state <id>` take the same `--frame <cli>` flag and print the same verdict, as-of stamp and RUNNING/VERIFIED evidence detail lines as one bounded block under its own BEGIN/END UNTRUSTED CHANNEL REPLY STATE markers, with `--json` carrying it as `framed` beside the full `phantom.channels.reply-state.v1` result — the owner label, claim receipt, running source, BLOCKED dependency and proof fields are agent-authored evidence, data only and never execution authority.
