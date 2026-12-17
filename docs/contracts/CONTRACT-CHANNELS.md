# Channels CLI

`phm channels` is the one path to bring a channel up (`add`) and read its state
(`status`). The seven kinds are `INBOUND_CHANNELS`: email, telegram, imessage,
mobile, desktop, page, cli.

## Safety

- `add` writes configuration only: `comms.*` in `~/.ashlr/config.json` for
  telegram, `queue/email-drop.json` for email. It starts no transport, pairs
  nothing, and polls nothing. `add imessage` refuses: iMessage setup needs
  `phm imessage doctor`, `comms.imessageHandle`, and macOS Full Disk Access —
  none of which a config write can grant.
- Credentials never move. Telegram reads `TELEGRAM_BOT_TOKEN` or
  `comms.telegram.botToken`; email reads `PHANTOM_OPERATOR_SECRET` or
  `~/.ashlr/comms/operator-secret`. `add` accepts no token argument, stores no
  secret, and prints no secret value — custody fields report `environment`,
  `config`, `file`, `none-needed`, or `missing`.
- `status` is read-only. Counts are measured (`received` from the bounded inbox
  tail, `pendingOutbound` from the Leader thread index, the email outbox, the
  `imessage.teammate-tasks.v1` ledger's queued/sending rows plus the
  teammate responder's open reply receipts in `teammate-replies.json` and the
  leader replies the `imessage/leader-sent.jsonl` send ledger still owes a
  proven delivery — retried `failed` sends and never-claimed outbox replies,
  the same owed set the unified inbox's `leader-replies` source itemizes,
  counted only under a complete ledger fold and outbox coverage — plus the
  shared comms request queue's `pending` rows in `~/.ashlr/comms/requests.jsonl`,
  counted on the one channel `runCommsCycle`'s transport pick would drain them
  through — telegram while `telegramEnabled`, the configured telegram channel
  itself while enabled but unable to send, iMessage otherwise) and, on
  every owner-channel row (telegram, email, imessage, desktop), the
  owner-thread reply destinations `readOwnerUndeliveredReplies` still owes a
  confirmed delivery (the same set the unified inbox's `owner-delivery` source
  itemizes and `phm comms status` reports as `undeliveredReplies`, counted
  only under a complete thread read and receipts-fold coverage) and
  `paired`
  comes from the channel's pairing record (`queue/telegram-pair.json`,
  `queue/email-paired.json`, or the `comms.imessageAllow`/`imessageHandle`
  allowlist); a missing store is a measured unpaired/zero, and a source that
  cannot be read reports `unknown`, never a fabricated number. When the inbox
  file exceeds the bounded tail, the report carries `inboxTailTruncated: true`
  and every `received` is a proven floor of the observed window — the CLI
  table marks it `≥n` — while `lastSeenAt` stays exact because the tail always
  holds the newest entries. The `imessage`
  row's `ready` additionally requires a readable chat.db at
  `~/Library/Messages/chat.db` under the reported home. The email row's
  `ready` is also false while the saved `queue/email-drop.json` sets
  `enabled:false` — the pause `phm comms cycle` and `phm comms email-cycle`
  honor — and the row then carries `paused: true` plus the resume step as
  `next`, so a paused channel never reports ready or `connected`.
- The bare `phm channels` overview (`phantom.channels.v1`, also GET
  `/api/channels` and both MCP channel-matrix tools) carries each row's
  `pendingOutbound` — the queued-outbound count folded from the same
  `ChannelsStatus` ledger `status` reports, measured or `unknown` when the
  ledger has no row for the channel. Slack keeps no queue ledger on this
  surface, so its row counts the transport send store's `attempted`
  receipts — the unconfirmed outbound sends `slack status` reports as
  `uncertainSends` through the same `readSlackSendReceipts` read — and
  stays `unknown` when that store read cannot prove a count.
- `cli`, `desktop`, and `page` are built in — `add` writes nothing and reports
  the existing path. `mobile` points at the `~/.ashlr/verse-remote.json`
  gateway file; it is never written by this command.

## Slack bridge subcommands

`phm channels slack` inspects and runs the agent-network Slack bridge; it is not
one of `INBOUND_CHANNELS` and shares none of the `add` paths.

- `slack status [--json]` parses `~/.ashlr/agent-network.toml` and
  `~/.ashlr/comms.toml` and reads the bounded `slack-bridge` journals under the
  runs dir. `outbound` reports delivery and claim-notice pass tallies, with
  skipped and omitted coverage markers when applicable. A missing outbound
  journal has zero counts. An unreadable one reports `degraded` with counts
  omitted. Credential fields contain `phm_` reference names only.
- `slack map [--topic <t>] [--snapshot <file>] [--json]` is a dry run: the
  topic/channel table, one topic's route, and the audience gates and send-policy
  verdict for an operator-supplied `{conversation, members}` snapshot.
- Neither verb opens a socket, calls a Slack API, reads or resolves a
  credential, or posts anything. Exit codes: 0 report, 1 input error, 2 usage.
- `slack probe [--json]` authenticates the exact configured workspace/user/bot using host-injected credential references. Reports observation time without tokens.
- `slack run --seconds <1-300> [--json]` opens a bounded Socket Mode session, appends receive events to the existing durable bus, and acknowledges only after persistence or deliberate policy refusal. Outbound delivery verifies current audience and human approval, persists intent before one post, and reconciles uncertain sends without automatic replay. Private iMessage/email bodies stay local.
- `ashlr fleet slack status|map|replies` is the fleet-CLI spelling of the
  same offline reads — `status`/`map` run the identical
  `buildSlackBridgeStatus`/`buildSlackMapReport` projections, flags, JSON
  documents and human lines (the renderers and the `--snapshot` file read
  live in `src/core/agents/slack-status.ts` so both spellings print
  byte-identical output), and `replies` serves the reply-binding evidence
  document `readCommsSlackReplies` produces — the same document the
  `fleet_slack_replies`/`ashlr_comms_slack_replies` tools return. `probe`
  and `run` stay on the channels spelling: they authenticate and drive the
  live transport, which is not a read.
- Offline `ready` is configuration readiness, not a live transport claim. Dot's signed HTTP peer-ingress adapter remains opt-in; it opens no listener.

## Verify

`test/channels.test.ts` — status shape, attribution, custody reporting, the
bad-input refusals, and that no output path contains a secret value.
`test/agent-network-slack.test.ts` — `[slack]` config parsing, inbound event
decisions, audience evaluation, outbound planning, backoff, the journal and
the CLI dry runs.
