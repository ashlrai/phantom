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
  tail, `pendingOutbound` from the Leader thread index, the email outbox, or
  the `imessage.teammate-tasks.v1` ledger's queued/sending rows plus the
  teammate responder's open reply receipts in `teammate-replies.json` and the
  leader replies the `imessage/leader-sent.jsonl` send ledger still owes a
  proven delivery — retried `failed` sends and never-claimed outbox replies,
  the same owed set the unified inbox's `leader-replies` source itemizes,
  counted only under a complete ledger fold and outbox coverage) and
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
- `channels reply-state <request-id>` (and its `phm work state` alias) is the
  one pre-reply state read: RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED
  computed from the bus inbox and claim records, never from message text. Its
  verdict line interpolates agent-authored owner, claim, PR, head, tests,
  artifact and dependency fields, so `--frame <cli>` (`claude`, `codex`,
  `devin`, `cursor` or `grok`) prints the same read as one bounded block marked
  untrusted under BEGIN/END UNTRUSTED CHANNEL REPLY STATE markers, with
  `--json` carrying it as `framed` beside the full `ReplyState`.

## Slack bridge subcommands

`phm channels slack` inspects and runs the agent-network Slack bridge; it is not
one of `INBOUND_CHANNELS` and shares none of the `add` paths.

- `slack status [--frame <cli>] [--json]` parses `~/.ashlr/agent-network.toml`
  and `~/.ashlr/comms.toml`, and reads the bounded `slack-bridge` journal under
  the runs dir. It reports `phm_` reference names only, never a token value.
  `--frame <cli>` prints the same read as one bounded block marked untrusted
  under BEGIN/END UNTRUSTED SLACK BRIDGE STATUS markers — mapping labels,
  journal metadata and work-item status fields are unauthenticated data —
  with `--json` carrying it as `framed` beside the full report.
- `slack map [--topic <t>] [--snapshot <file>] [--frame <cli>] [--json]` is a
  dry run: the topic/channel table, one topic's route, and the audience gates
  and send-policy verdict for an operator-supplied `{conversation, members}`
  snapshot. `--frame <cli>` prints the same read as one bounded block marked
  untrusted under BEGIN/END UNTRUSTED SLACK BRIDGE MAP markers — mapping
  labels and snapshot member fields are unauthenticated data — with `--json`
  carrying it as `framed` beside the full report.
- Neither verb opens a socket, calls a Slack API, reads or resolves a
  credential, or posts anything. Exit codes: 0 report, 1 input error, 2 usage.
- `slack probe [--json]` authenticates the exact configured workspace/user/bot using host-injected credential references. Reports observation time without tokens.
- `slack run --seconds <1-300> [--json]` opens a bounded Socket Mode session, appends receive events to the existing durable bus, and acknowledges only after persistence or deliberate policy refusal. Outbound delivery verifies current audience and human approval, persists intent before one post, and reconciles uncertain sends without automatic replay. Private iMessage/email bodies stay local.
- Offline `ready` is configuration readiness, not a live transport claim. Dot's signed HTTP peer-ingress adapter remains opt-in; it opens no listener.

## Verify

`test/channels.test.ts` — status shape, attribution, custody reporting, the
bad-input refusals, and that no output path contains a secret value.
`test/agent-network-slack.test.ts` — `[slack]` config parsing, inbound event
decisions, audience evaluation, outbound planning, backoff, the journal and
the CLI dry runs.
