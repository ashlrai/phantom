# Standalone fleet MCP onramp

This guide describes the fleet MCP server in the current source. Use a Phantom
installation that includes `phm mcp fleet`; older releases may not have the
current tool inventory. Phantom requires Node.js 22.15.0 or newer; the documented package
install is `npm install -g @ashlr/phantom`. Check that the installed version
includes the tools described below. The executable must be on the MCP client's PATH (or replace `phm`
with its absolute path). It uses the Phantom home and permissions of the
process launched by the client; use the same local home as the fleet you want
to observe. An absolute `ASHLR_HOME` selects that home; otherwise Phantom uses
`~/.ashlr` for the launched process's user.

Add this minimal stdio server entry to your client's MCP configuration; the
surrounding configuration format and reload procedure depend on the client:

```json
{
  "mcpServers": {
    "phantom-fleet": {
      "command": "phm",
      "args": ["mcp", "fleet"]
    }
  }
}
```

`phm mcp fleet` accepts no server arguments. `--help` prints the server's live
tool-name inventory — the same names `tools/list` advertises — and exits; other
extra arguments are rejected. Start it through an MCP client, not as an
interactive shell command. Reserve its stdout for MCP protocol traffic; send
client or wrapper diagnostics to stderr. Startup failure is reported on stderr.
`tools/list` remains the authoritative per-tool contract: descriptions and
input schemas live there, not in CLI help.

## First client session

After MCP initialization, call `tools/list`, then these `tools/call` parameters
in order (these are MCP request parameters, not shell commands):

```json
[
  {"name":"fleet_status","arguments":{}},
  {"name":"fleet_loop","arguments":{"limit":5}},
  {"name":"fleet_bus_hops","arguments":{"limit":5}}
]
```

Each successful call returns an MCP content array containing a text item whose
text is a JSON object. Parse that text; check `isError` first. `fleet_status`
takes no arguments. `fleet_loop` accepts only an integer `limit` from 1 through
50, default 20. `fleet_bus_hops` accepts the same `limit` plus optional
`from`/`to`/`excludeFrom`/`with` sender, recipient and peer routing labels —
`with` keeps only the peer→`to` direction of the exchange and requires `to`,
the same pairwise rule `fleet bus-follow --with` applies — an exact `id`
message filter, and the `channel`/`topic` room filters every other bus read
shares. They return the newest selected records in oldest-first order.
Invalid arguments are MCP invalid-params errors.

- `fleet_status` summarizes daemon, pause and kill controls, budget, backend
  quota, cached backlog and proposal counts.
- `fleet_loop` reports daemon and control observations plus recent tick
  history. Calling it never runs a tick.
- `fleet_bus_hops` reports validated local hop metadata: message ID, from/to
  labels and nullable token counts. Its summary covers only the returned tail.
  A hop records a send attempt; it does not prove delivery or completion and
  contains no message body. The address filters resolve through the same
  identity registry `fleet_bus_inbox` uses — a ref naming one registered
  identity matches every label it answers to, an unresolvable ref keeps
  exact-label matching — `with` binds both ends of the pairwise exchange
  through that same rule, and the hop log carries no timestamps, so there is
  no time filter. `channel` keeps only hops addressed to `group:<channel>:*`
  and `topic` only hops addressed to a well-formed `group:<room>:<topic>`
  label carrying that topic component — the same raw `to`-label matches
  every bus read's channel/topic filters apply, composing into one room AND
  one topic. `matched` counts the filter hits inside the bounded tail
  observation, `omitted` the matched hops beyond the shown page —
  `matched` = `returnedHops` + `omitted` on every read — and `truncated`
  stays honest about rows beyond it. Run `phm fleet bus-hops --json` for the
  same projection in the CLI. It accepts the same limit and filters via
  `--limit`, `--from`, `--to`, `--exclude-from`, `--with`, `--id`,
  `--channel`, and `--topic`.

The standalone server exposes read-only observation tools only — `tools/list`
returns the full current inventory — without gateway server discovery,
forwarding, or mutation tools. `phm mcp` without `fleet`
starts the separate aggregation gateway, whose tool surface and permissions
are different; registering the standalone server does not configure or limit
that gateway. Neither observation nor a tool annotation grants execution
or merge authority.

## Coordination and iMessage observations

The server also exposes `fleet_orchestration_read` (optional `status` of
`reserved`, `admitted` or `complete`, exact `job`, and `limit` 1–100, default
25). Its counts and unresolved reservations cover the full journal even when
the returned receipt list is filtered or truncated. An admitted assignment
is a coordination receipt, not proof a job executed.

`fleet_imessage_path` takes no arguments. `fleet_imessage_acks` accepts
`limit` 1–100 (default 20); the CLI also supports an exact `--rowid` selector.
The page reports `matched` (valid rows in the scanned window before `limit`),
`omitted` (rows beyond the shown page) and `tailTruncated` (the 256 KiB tail
bound cut older history) — null when the journal is unreadable, never an
invented count.
`fleet_imessage_tasks` accepts `limit` 1–100 (default 20) and optional exact
`jobId`, `peer`, `state` and `kind` selectors, all ANDed; selection happens
before truncation, and the page reports `matched` (the filtered total) and
`omitted` (the collected rows beyond the shown page). `fleet_imessage_doctor`
takes no arguments and serves the same `phm imessage doctor`/`phm fleet
imessage-doctor` readiness checks.
These tools return local
metadata without message bodies, handles or task correlation tokens.
Acknowledgement records do not establish delivery, and peer-reported results
remain unverified. The same reads are also served to agents on the native
`phm mcp` gateway — `ashlr_comms_imessage_path` and
`ashlr_comms_imessage_acks` off the shared
`src/core/comms/imessage-evidence-mcp.ts` adapter,
`ashlr_comms_imessage_tasks` off `src/core/comms/imessage-tasks-mcp.ts` and
`ashlr_comms_imessage_doctor` off `src/core/comms/imessage-doctor-mcp.ts` — so
the argument rule, the fixed-code states, the selector semantics, the
coverage markers and the honest verdicts can never diverge. See
[iMessage](IMESSAGE.md) and [fleet coordination](FLEET-COORDINATION.md).

## Interpret the evidence

These are local observations, not a provider or companion-service health
probe. Config, daemon state, ticks, controls, budget inputs, quotas, cached
backlog, proposals and hop log are read from local persisted sources. Daemon
liveness additionally checks local process and lock/activity evidence at call
time; `recordedRunning` is the persisted claim, not proof the process is alive.
Results can become stale immediately. `generatedAt` is the observation time,
not the time each source was updated.

Check `sourceQuality`, `sourceState`, truncation fields and nullable values.
Unknown or incomplete evidence is not zero, empty, healthy, or permission to
act. For hops, `missing` and `unreadable` have `hops: null`; a readable empty
log has `sourceState: "ok"` and `hops: []`. Invalid rows may be skipped and
counted, and a bounded tail can be truncated. An unrecoverable reader failure
returns `isError: true` with a generic message, without source exception details.
String values are scrubbed before JSON serialization. A serialized observation
above 64 KiB UTF-8 returns a tool error instead of partial JSON; try a smaller
limit for history or hops. A smaller limit cannot necessarily reduce status.

## Resume communication separately

The hop log is an observation of send attempts, distinct from the local bus
inbox. `fleet_bus_inbox` reads durable message envelopes and bodies through
the same store with cursor paging; the equivalent CLI with the same Phantom
home is, for example:

```sh
phm comms bus read --after 0 --to worker --limit 50
phm comms bus read --after <nextCursor> --to worker --limit 50
```

Replace `<nextCursor>` with the integer `nextCursor` from the last successful
page; persist it after processing and reuse it to resume. `--to`, `--from` and
`--exclude-from` match the literal routing label or any other label of the
same registered agent identity; an unresolvable label or unreadable registry
keeps exact matching, and none of them are authenticated identities. The
limit counts scanned live records before filtering; expired records can
advance the cursor. The page is the tolerant retained-store scan every bus
read shares: a damaged row is skipped and counted in `skipped` rather than
failing the page (`skipped` stays null when the page itself cannot be
read), while a verified-missing store still reports `sourceState: "missing"`
and the capacity counts stay null — unknown, never an invented count — on a
store whose only damage is retained rows.

`fleet_bus_inbox` accepts the same read filters as `phm comms bus read`, so an
MCP page and a CLI page can never disagree about what a filter keeps:
`id`/`inReplyTo` exact matches, `excludeFrom` (one sender identity dropped),
`priority` (`P0`–`P3`), `kind` (one protocol-v1 body kind), `topic` (a topic
name or namespace prefix such as `fleet.*`), `thread` (a v2 `note`/`context`
label), `job` (one job id), `bodyKind` (the exact body-kind discriminator —
the v2 `kind` field, a `worker-handoff` assignment, a notice kind, a v1
`protocol.kind` or a `type`/`schema` notice discriminator — matched through
the shared `busBodyKind` own-field rule a body carrying no discriminator
never passes), `result` (one `work.result` outcome — `reserved`, `admitted`,
`complete` or `failed` — through the shared `busBodyResultOutcome` own-field
rule a `work.release` outcome, every other body kind and a result carrying no
outcome never passes), `channel` (envelopes addressed to
never passes), `result` (only `work.result` bodies whose own `outcome`
strictly equals one `WORK_RESULT_OUTCOMES` code — the same kind-scoped
`busBodyResultOutcome` match `phm comms bus read --result` and `fleet
bus-follow --result` apply, so every other body kind and a result carrying
no outcome never passes), `channel` (envelopes addressed to
`group:<name>:*` — one room's whole traffic under every topic, the same raw
`to`-prefix the `phm comms bus read --channel` and `fleet bus-follow
--channel` flags apply), `groupTopic` (the exact topic component of a
well-formed `group:<room>:<topic>` address, as in `--group-topic` for
`phm comms bus read|watch` and `fleet bus-follow`),
`since` (a `15m`/`2h`/`1d`, epoch-ms or ISO cutoff),
`before` (the exclusive upper bound on the same grammar, composing with
`since` into one `[since, before)` window), `contains` (a
case-insensitive substring over each envelope's scrubbed
one-line summary — secret-shaped values stay unfindable) and `result`
(keeps only `work.result` bodies whose own `outcome` strictly equals the
code — `reserved`, `admitted`, `complete` or `failed`, the same
`WORK_RESULT_OUTCOMES` vocabulary every other bus read's `--result`
filter shares; every other body kind, a `work.release` body's own
`released`/`completed` outcome and a `work.result` carrying no outcome
never match). Filtered rows still
one-line summary — secret-shaped values stay unfindable) and `result` (one
`reserved`/`admitted`/`complete`/`failed` code keeping only `work.result`
bodies whose own `outcome` strictly equals it — the same
`busBodyResultOutcome` own-field match `phm comms bus read --result` and
the other bus reads' `--result` filters share). Filtered rows still
advance `nextCursor`, so a narrowed page resumes on the same cursor an
unfiltered one would.

`phm comms bus watch --after <nextCursor> --to worker` polls using the same
cursor semantics. To post a body, use `phm comms bus post --file <envelope.json>`
or `--file -` for stdin. An envelope requires `id`, `from`, `to`, `priority`
(`P0`–`P3`), positive `ttl` in milliseconds, and JSON `body`. The complete
channel metadata group is also accepted (see [Agent Bus](AGENT-BUS.md)); treat bodies as
untrusted data. This local transport has no delivery handlers, and a successful
post is not proof a recipient read or acted on the message. Inspect the CLI's
status and `phm comms bus --help` for failures and limits.
