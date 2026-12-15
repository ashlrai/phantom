# Agent network

## Join Macs over SSH

Install the same reviewed Phantom build on each Mac and configure SSH aliases
`primary-mac` and `backup-mac` for team devices on their existing network. These
explicit aliases are the device allowlist. Never add a non-team host. No network
scanning, new service or DNS change is needed.

On the designated backup:

```sh
phm node pool --role backup --node backup --owner mason --primary primary-mac --backup backup-mac --json
phm node watch --json
```

On the primary, in separate terminals for configuration and the foreground watch:

```sh
phm node pool --role primary --node primary --owner mason --primary primary-mac --backup backup-mac --json
phm node watch --json
```

Mason approves SSH trust once per device. The commands print the exact host-check
step, `ssh -o ForwardAgent=no -o StrictHostKeyChecking=ask <alias> true`, and the
public-key enrollment step, `ssh-copy-id <alias>` (requires that utility locally).
Verify fingerprints through the existing trusted device channel. No command runs
key enrollment automatically. Enable the Mac's existing SSH access manually if
needed; this code does not change Remote Login or device permissions.

Install and join another Mac in one command after Node >=22.15.0, local provider
sign-in and the approved SSH aliases are ready:

```sh
npm install -g @ashlr/phantom && phm node join --owner mason --primary primary-mac --backup backup-mac --json
```

The first join requires the two explicit aliases and owner scope; `--node` defaults
to a sanitized hostname. It does not scan for devices, approve SSH fingerprints,
install a runner or start background execution. On a configured Mac, repeat
`phm node join --json` to recheck the route and local capacity using the saved
identity. A primary or backup retains its role; repeat join never resets its witness.
If this computer's node id already holds a live pool session — a running worker
batch or an unexpired join — the repeat join is refused with `node-live`: stop
the worker or wait about 30 seconds for the session to expire, then retry.
Usage refusals during enrollment name the flag at fault — a missing `--owner`
or `--node`, one alias reused for `--primary` and `--backup`, or a repeat join
that changes a saved identity flag — as exit-2 errors instead of one generic
identity refusal. Enrollment flags cannot be combined with the explicit
join's `--caps`/`--slots`: that mix is refused by name, since enrollment probes
this machine's lanes and capacity itself.
When the pool cannot be reached at all, join prints per-host approval steps
instead: the host-check and `ssh-copy-id` commands to run on this computer, and
a reminder that each pool Mac needs Phantom installed with `phm` on its SSH PATH.

See every computer in one place, from the backup or primary:

```sh
phm nodes
phm nodes --can-take claude --json
```

`phm nodes` prints one row per known computer: reachable or not, whether Phantom
is running there, free memory, CPU headroom, lanes, free slots, running jobs,
the open work its live sessions could claim and the fenced work waiting behind
cap, auth or decline fences (`fenced N (kinds) needs caps` — the same
vocabulary `phm node status` and an empty `phm node pull` report, so `open 0`
beside a fenced count names a fenced queue, not an empty one) and
a plain-words state such as `ready for work` or `offline since 10:42`. A node
that advertised a `phm-<version>` build differing from this machine's running
build also earns a `phm <version> <behind|ahead>` tag — the same drift verdict
`phm node status` annotates and `phm node self-update` plans a rejoin for — and
`--json` carries `phmVersion`/`drift` on the row; a matching, unreported or
unmeasurable build adds nothing. Every row also names an advertised cap
that looks like a misspelling of a known lane (`cap suggestions
claudee->claude`) — the same pure vocabulary check the join reply's
`capSuggestions` runs; it reads only the advertised names, so unlike the
self-only checks below it is exact for peer rows too. This computer's row
also re-checks its
advertised agent-CLI binaries (`unverified caps <cap>`) and, when it
advertises local-model caps, the loopback oMLX endpoint (`omlx endpoint
down` — the same probe `phm node lanes` runs, so advertised caps with
nothing listening never read as ready); a peer's caps and endpoint are
checked on that computer by `phm nodes doctor`, never against this machine. A computer whose host has completed node jobs
in the trailing 24 hours also carries `latency` — the sample count, median
milliseconds and window — the same measurement the placement ranking uses; a
host with no measured completion omits it, never a fabricated zero.
`--can-take <lane>` lists only the computers that can take a job for that lane
now and recommends one: ready remote computers first, ranked by the same
measured-throughput score the node router applies — free slots per median
completed-job millisecond, unmeasured computers priced at the ready set's
mean — then free slots, then name. When no computer has a measurement the
order is the old one: most free slots first, then name. A queue lane name such as `codex-personal` resolves
to the provider caps its jobs need, the same mapping `phm nodes plan` and the
claim bridge use; lanes that only run on this host or on an API key keep the
direct advertised-cap match. If none qualifies, it falls back to this computer only
when ready. JSON adds `placement` with `lane`, `node` (null when none is ready),
`target` (`remote`, `local`, `none`), `reason` (`remote-ready`, `local-only`,
`local-fallback`, `no-ready-node`) and a plain explanation. Unknown reachability
or slots, stale mirrors and expired lane advertisements cannot qualify a node —
with one exception the router itself makes: on this computer's standalone
registry, a live node that joined without `--slots` and has not yet reported a
measured beat advertises no bound (`slots=unbounded` in `phm node status`),
and the router's slot check treats that as eligible, so the row carries
`slotsUnbounded` and still qualifies while its free-slot count stays `unknown`.
A pool record without slots is unmeasured evidence, not unbounded routing, and
never qualifies this way. A computer whose live sessions all have stale
heartbeats never qualifies either: claim renewals keep the session — and its
claims — alive without beating, so the router offers it no new work. Its row
still reads `running` (the session is real) but its state says `heartbeat
stale`, `--json` carries `heartbeatStale`, `phm nodes plan` suggests it no
slots, `phm nodes offload` skips it and `phm nodes doctor` reports the gap
instead of `ready for jobs`; `phm node status` on that computer names the
beat that restores routing.
`--can-take gh` applies the router's own login fence: a computer advertising
the `gh` cap counts only while a live session reports `gh auth ok` — a missing
or unverified login can never take gh work, so it is not listed.
The typed `chooseNodeForLane` API also accepts `{ localOnly: true }` to keep
explicitly local work here. This is advice; it does not reserve or launch work.
`phm nodes --discover` also lists Tailscale computers that have not joined, each
marked "not joined" with its one join command (`phm node join`, run on that
computer); `--json` adds `discovered` with the same rows, and every row carries
`joined` and `joinCommand`. The desktop Computers pane draws not-joined computers
grey and joined ones in color from the same JSON.
It is read only: it reads `tailscale status` — the CLI on PATH, or the copy
bundled in the macOS app and the usual install locations, so a standard
Tailscale.app install counts without a PATH entry — and the node list already
on this computer, and changes nothing. A fact it cannot confirm (Tailscale
missing, the node list on another computer) is `unknown` with the reason. The
desktop Computers pane shows the same rows as cards. Every `phm nodes` verb keeps the `phm node` error discipline under `--json`: a failure prints `{"schemaVersion":1,"command","error":{"code","message","fix"}}` on stdout, naming the refused argument, while text mode keeps the usage block on stderr. The read-only reports — the computers view, `plan`, `doctor` and `pool` — also carry `readOnly: true` on every `--json` reply, usage failures included, the same marker the sibling fleet read reports set; `offload` and `dispatch` can act, so they stay unmarked.

`phm nodes dispatch <job-id> --node <name> [--dry-run] [--json]` hands one
queued job to another computer. The job must be one `phm nodes plan` assigns
to that computer; the `queue/nodes-dispatch.off` file or `ORCH_OFF` in the
runs directory refuses first, this computer's own jobs stay with the local
launcher, and an unreachable computer, a missing lane CLI or a signed-out
lane never starts. No remote runner is connected yet, so a dispatch that
passes the plan checks answers `dry-run` with the steps it would run and
starts nothing; `--dry-run` asks for that plan even when a runner is
connected. Exit 0 for dry-run or started, 1 for refused, 2 for bad usage.

Then run one bounded worker batch:

```sh
phm node join --json
phm node worker --runner /absolute/path/to/reviewed-node-runner --json
phm node list --json
phm node status --json
```

Join probes `codex login status` and `claude auth status --json` locally, retaining
only exit status. Sign in with each CLI's normal device flow on that Mac. Never
copy auth directories. Each worker batch rejoins with fresh lane observations and
launches up to its RAM slot ceiling concurrently under one node session. It waits
for every started slot to finish, then leaves; it does not refill the batch or
install a permanent supervisor. Repeat worker invocations from the host's existing
supervisor for continuous work. The node ID cannot have two live sessions.
The primary and backup can also run workers using their configured node IDs.

## RAM, pressure and device roles

The MacBook Air (16 GiB) and MacBook Pro (8 GiB) use independent per-node provider
lanes in the same owner-scoped queue. Their RAM budgets are complementary, not
combined into a larger model. No measured benefit establishes distributed or
sharded inference, so join does not enable it. iPad Pro and phone remain mobile
control surfaces only; do not install workers or advertise them as compute nodes.

Reserve the larger of 4 GiB or 30% of RAM. The advertised `codex-file` budget
is 1 GiB per slot, capped at 64 — four slots on an 8 GiB Mac, eleven on a 16
GiB Mac. A claimed job's pack re-checks admission with its own budget, and a
pack without a measured estimate keeps the conservative 4 GiB floor. These are
conservative admission ceilings, not measured throughput or promises that a
particular workload fits.

Admission holds when kernel memory pressure is not normal — macOS memorystatus
warning or critical, or Linux PSI `some avg10` of 10 or more — when free disk
is below 20 GB or unmeasured, or when required telemetry is unavailable; raw
free-memory percentage and swap in use do not hold admission by themselves.
Workers recheck capacity before
pulling and immediately before starting the runner, then during execution; pressure
stops the runner process groups. The disk sample covers the home filesystem;
the runner's existing DISKGUARD must also cover checkout and artifact volumes.
Retry after resources recover. Existing DISKGUARD, PAUSE, KILL, lease fencing and
runner sandbox requirements still apply.

## Share configuration through Phantom

Use the same reviewed repository revision on each Mac for project `.mcp.json` and
skill files. Keep credential-free connector and MCP definitions in Phantom's
`~/.phantom/connectors/profile.toml`; use vault binding names, never credential
values. See [connector profiles](CONNECTORS.md) and the
[node-pool example](../examples/node-pool/README.md). Install the same reviewed
metadata on each Mac using its own local credential custody and provider sign-in.
Join does not copy or synchronize arbitrary home directories, client settings,
connector profiles or skills. Changes to shared metadata need the same reviewed
revision on each node. Never copy Cursor credentials, `~/.codex`, `~/.claude` or
auth directories, and do not use client credential import as a join step.

## Queue and worker contract

Enqueue on the active primary using the existing node queue commands:

```sh
phm node enqueue --job example-1 --requires codex --pack reviewed-pack-1 --json
phm node plan --json
```

Configured pools inject their single owner scope. A request for a different owner
is refused. Unconfigured node commands retain their local-store behavior. Provider
lane caps must be `codex` or `claude`. The worker refuses jobs with secret requests
or unsupported caps. Secret resolution and credential injection are deliberately
outside this change; any such integration needs its separate security review.

The runner must be an absolute, owned executable with safe ancestors, checked by
the existing Drive executable validator. It is invoked as `<runner> run`, receives
one JSON object on stdin with `protocol: "phm-node-worker/v1"`, the existing node
`job` view and its `claim`, plus an optional `providerBinaries` receipt naming the
absolute provider binary the worker's probe signed in with (see
[node runner](NODES.md#reference-runner-security-review-before-installation)), and
must return exactly one bounded JSON object:

```json
{"resultRef":"branch:example-1"}
```

The result reference must satisfy the existing node identifier grammar. The runner
owns pack resolution, sandboxed execution on the requested locally signed-in lane,
and artifact storage accessible to the primary. Its stdout is limited to 4096
bytes and stderr is discarded. A successful process without a valid result
reference is not completion. A reply with `packError` or `codex: "error"`, or a
nonzero exit, releases the lease for retry; two consecutive failures of one pack
decline it for the session. The worker forwards only the reference, never raw
provider transcripts. The runner must not publish, resolve copied credentials or
perform unfenced external effects. It must pass the claim token to any effect sink
that accepts effects; a preflight lease check alone cannot fence external effects.
No runner executable is installed by this change.
The [reference runner](NODES.md#reference-runner-security-review-before-installation)
provides `phm node run-once` for the fixed `shell-check` and `omlx-chat` packs;
its operator-owned wrapper requires Security review before installation.

Workers target a three-second renewal and pressure-check interval; bounded
synchronous telemetry probes and SSH operations can delay a check. They hold on local `~/.ashlr-runs/PAUSE` or `KILL`,
and kill the runner process group on lease loss, transport failure, stop sentinel
resource pressure or a 30-minute deadline. Missing control files mean open; unreadable files hold.
Lease loss may leave a job running until its claim expires; no failed run is
reported as completed. Only the primary's existing `publish.sh` path can publish.

## Backup, promotion and split-brain protection

The backup is a single durable witness for all admissions. The primary synchronously
records each node-router transition there over SSH. Its own private mirror cannot
be used to admit work. A primary unable to reach the witness fails closed. After
15 minutes without a primary heartbeat, backup promotion increments the shared
fencing epoch and clears the old leader. Old completions and renewals fail. The
returning primary stays demoted. No automatic failback or offline self-renewal is
provided. The backup witness is the deliberate availability boundary; do not copy,
reset or restore older witness state while work can execute.

```sh
phm node watch --once --json
phm node status --json
```

`watch --once` records one heartbeat or evaluates one promotion check; without it,
watch repeats every five seconds. `node pool`, `join`, `watch`, `worker`, `list` and
`status` all support `--json`, including errors. The fixed SSH endpoint is
`phm node rpc --json`; it accepts bounded JSON on stdin and never shell commands.
Primary and backup roles are configured locally, not taken from a remote caller.
SSH authenticates approved devices under the owner's local account. There is no
new public API, port, HTTP token, provider-auth transfer, outbound messaging or
log path. State lives privately under `$ASHLR_HOME/node-pool` (default
`~/.ashlr/node-pool`). Existing local node-router state remains separate.

The [node layout](NODES.md) describes custody and deployment limits. Agent Bus
claims, `/api/verse/agent-bus`, the desktop Durable bus tab and A2A schemas keep
providing coordination. Their local claims do not become multi-host execution
leases. The already shipped node router is reused for execution fencing instead.

## Company desktop view

For lane discovery, add a `lanes` array to a `fleet.profile.v1` document at
`$ASHLR_HOME/fleet-profile.json` (default `~/.ashlr/fleet-profile.json`).
See [the example profile](../examples/fleet-profile.json). The local
`phm fleet profile --json` report explains whether a declaration is ready,
unauthorized, missing its resource, or missing a matching executor. It leaves
the remote setup matrix unchanged.

A declaration must explicitly set `authorized: true`, reference a known
resource, and match a slot with `executor_ready: true` and nonzero capacity.
For a renamed lane or a `custom:<id>` resource from `custom-resources.v1`, the
executor must advertise the matching `resource_id` in its slot. Metered custom
resources also require their own `metered_opt_in`. The fleet map adds ready lanes
and continues to report observed jobs and dispatcher state. No profile means no
prepopulated lane roster. A declaration cannot install an executor, change its
capacity, or grant dispatch or billing authority.

The optional `nodes` array declares the host profiles shown by `phm fleet
nodes` and the desktop. A declaration can describe a host that is still
offline; only the live registry marks a host ready. Without configured
profiles, only observed hosts are listed.

Open **Company overview** from the Fleet hub, choose **Company** in the pane
menu, or open `/verse/?pane=company`. The read-only view combines the recorded
mission/leader verdict, READY queue depth and departures per hour, live and
recent sessions, PR merges, lane quota windows, enrolled nodes
and their heartbeats, and observed agent/channel assignments. Job buttons open
the existing worker log; PR links open the recorded GitHub pull request.

The view reuses the shared queries for `/api/fleet/sessions`, `/api/fleet/lanes`,
`/api/nodes`, `/api/queue/stats?window=3600`, `/api/verse/fleet/runs`,
`/api/verse/fleet/runs/mission`, `/api/verse/fleet/comms-status`,
`/api/verse/fleet/work-board?limit=20`, and `/api/verse/agent-bus/status`.
Panels refresh every 15 seconds only while visible. Each has its own loading,
empty, retry and stale-reading state; recordings older than two minutes are
marked stale. Finished includes failed jobs in the source's trailing hour;
truncated session counts are lower bounds, and missing evidence stays unknown.
Quota `used_frac` is derived from observed remaining percent; reset-pending
readings are unknown rather than fresh quota.

The Company view uses a lane roster; it does not display specialist callsigns
or per-agent memory freshness. Its chief-of-staff brief panel remains pending;
the existing mission is shown separately. Specialist assignments are available
separately in the Channels pane's Leader orchestration journal (see
[fleet coordination](FLEET-COORDINATION.md)). Channel assignments show
recorded owners and channel references, not proven Slack membership or current
reachability. Unread counts and channel-creation proposals stay unknown because
the existing JSON endpoints do not expose them. Unexpired bus messages are
labelled separately. Company adds no backend route, writes, sends, or grants.

## Slack bridge

The Slack bridge joins explicitly mapped team channels and direct conversations to the existing Agent Bus over
Socket Mode, so no public inbound URL is ever opened. Bus topics map to Slack
channels and bus threads map to Slack threads through `[[slack.map]]` entries
in `~/.ashlr/agent-network.toml`; the file holds Slack ids and Phantom Secrets
`phm_` reference names only, never a token value.

```toml
[team]
identities = [
  { channel = "slack", id = "U0TEAMHUMAN" },   # allowlisted team members
  { channel = "slack", id = "B0TEMAGENT" },    # allowlisted team agents (bot ids)
]

[slack]
team_id = "T0WORKSPACE"          # every event and member must bind to this workspace
own_user_id = "U0BRIDGEBOT"      # the bridge bot's ids: its echoes are dropped (loop guard)
own_bot_id = "B0BRIDGEBOT"
bot_token_ref = "phm_SLACK_AGENTNET_BOT_TOKEN"   # reference names, not values
app_token_ref = "phm_SLACK_AGENTNET_APP_TOKEN"

[[slack.map]]
topic = "leaders"                # bus topic <-> Slack channel, both directions
channel = "C0AGENTNET"
```

Inbound: only `message` and `app_mention` events in a mapped channel from an
allowlisted team member or team agent become bus messages (`channel` = `slack`,
full channel metadata, `body.kind` = `note`). Everything else is ignored and
journaled by id and reason code alone; message text is never logged for ignored
traffic. Bridge-authored echoes are dropped by the loop guard before the
allowlist is consulted.

Outbound: a bus message addressed to a mapped topic posts to
the bound channel only when the channel audience is provably team-only. The
poster checks `conversations.info` (`is_shared`, `is_ext_shared`,
`is_pending_ext_shared`, `context_team_id`) and every page of
`conversations.members` (each member's workspace `team_id`, guest,
deleted and bot flags). Slack Connect, shared channels, guests, unknown
bots and any member who is not an allowlisted team identity refuse; anything
that cannot be proved stays a draft. Explicitly mapped DMs require the same authenticated membership proof. A durable intent precedes one post; uncertain outcomes are reconciled by client message ID through history, never blindly resent. Rate limits stop the bounded pass. Sends still unconfirmed surface as `slack-sends` items in `phm comms inbox` — the same send-store receipts `phm channels slack status` counts as `uncertainSends` — until a later pass proves or leaves them uncertain.

Every delivery outcome — `sent`, `duplicate`, `uncertain` or `refused`, including refusals that never reach the send store — is journaled metadata-only (ids, timestamps, status and reason codes, the bus topic; never text or tokens) to `<runs>/slack-bridge/outbound.jsonl` beside the inbound `journal.jsonl`, and each claim-notice pass the `run` tick executes lands there as well. The self-improvement backlog folds recurring adverse cells — unproved or refused sends per topic and reason, halted or degraded notice passes — into work; healthy outcomes count as context only.

```sh
phm channels slack status --json
phm channels slack map --json
phm channels slack map --topic leaders --json
phm channels slack map --topic leaders --snapshot ./slack-audience.json --json
```

`ashlr fleet slack status|map|replies` serves the same offline reads on the
fleet CLI — the identical `buildSlackBridgeStatus`/`buildSlackMapReport`
projections, flags, JSON documents and human lines through the shared core
renderers, so an agent confined to `ashlr fleet` answers "is the bridge
configured and mapped, which topic routes where, would the audience gates
admit a post, and which ingested requests still lack a same-thread sent
receipt" without shelling out to `phm channels`. `replies` is the
reply-binding evidence document the `fleet_slack_replies`/
`ashlr_comms_slack_replies` tools serve; `phm channels slack probe|run`
stay on the channels spelling — they authenticate and drive the live
transport, which is not a read.

Ask `Phantom status` in the mapped Slack conversation. Each threaded reply
carries a plain state line: RECEIVED, ASSIGNED (owner and claim), RUNNING,
BLOCKED (dependency), or VERIFIED (PR and head). Missing evidence says unknown.
`phm channels slack status --json` exposes the same typed `work` projection:
receipt IDs, states, owner/claim, dependency, PR/head and `asOf` from the live
`queue/status.json` last tick. Missing or future fleet time is null, rendered
as unknown; it is never replaced with the reply clock. Work states use the
existing work-board rules (RUNNING means a live work lease). A sent reply proves
delivery, not verified work. Replies without an exact receipt match say UNKNOWN.
Owner ingress and same-thread delivery are joined in `replies`; duplicate owner
delivery does not add another request. Reads are bounded; `work.truncated` marks
a partial list. The status line is a plain-text Slack attachment below the reply.

`status` reports the config parse, bridge and workspace ids, `phm_` reference
names (never values), journal counts and the next step. The journal read is a
bounded newest-first projection: when valid stored rows fall past it the
report carries `journal.projectionOmitted`, the `ingested`/`ignored` and
`replies` counts cover only the retained window, and the all-ignored `next`
step is not claimed over a partial window. Damaged stored rows — lines that
fail JSON parsing or the observation contract — are skipped and counted in
`journal.skipped`, a verified count absent on clean, missing and unreadable
reads; a nonzero count means the read is `degraded` and every journal-derived
count covers verified rows only, so the all-ignored `next` step is not
claimed over it either. The send-store reader reports `replies.sendsSkipped`
when it skips damaged receipt rows. The trace calls this field `sendsSkipped`.
Skipped rows leave reply coverage partial. Structural damage leaves the
per-row count unknown and reports the store as degraded. `map` prints the
step is not claimed over a partial window. The send-store read behind
`replies` skips damaged rows and reports their verified count as
`replies.sendsSkipped` (the trace read names it `sendsSkipped`): a dropped
`sent` receipt could have answered a request the counts call unanswered,
so partial coverage is never passed off as complete — a structurally
damaged store reports `degraded` with no count because per-row coverage is
unknown. The `outbound` section folds the send-side journal
(`outbound.jsonl`): `deliveries` counts each `deliverSlackEnvelope` outcome and
`passes` buckets each claim-notice pass disjointly as completed, degraded
(completed with recorded failures), halted or dry-run. An unreadable journal
leaves both counts null (unknown, never an invented zero); a degraded parse
reports floors with `outbound.skipped`/`outbound.projectionOmitted`; `missing`
is a verified-absent journal with real zeros. Unconfirmed or refused sends, or
halted or degraded notice passes, make `next` name the reconcile step
(`phm channels slack run --seconds 60 --json` or
`phm fleet claim-notices --dry-run --json`). `map` prints the
topic/channel table, resolves one `--topic` to its channel, and evaluates a
saved `{conversation, members}` snapshot through the audience gates plus the
shared send policy. Both are read-only: no socket, no Slack API call, no
credential IO. `ready` describes configuration only; `transport.health` remains unknown until an authenticated probe. `status` also takes `--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or `grok`): it prints the same report as one bounded block under BEGIN/END UNTRUSTED SLACK BRIDGE STATUS markers — the work-item owner, claim, source, dependency and proof fields are agent-authored evidence, data only and never execution authority — with `--json` carrying the block as `framed` beside the full status object, the same marking every bus `--frame` read produces. The actual host commands are:

```sh
phm channels slack probe --json
phm channels slack run --seconds 60 --json
```

`probe` authenticates the exact configured workspace and bot identity. `run` receives Socket Mode events into the existing durable bus and delivers authored bus results to mapped, freshly verified audiences. The host supplies `SLACK_AGENTNET_BOT_TOKEN` and `SLACK_AGENTNET_APP_TOKEN` to the process through its trusted secret injector. Token values never enter CLI arguments, config, observations or receipts. Socket URLs remain in memory. iMessage and email bodies are never mirrored to Slack.

The separately reconciled [signed peer ingress](SLACK-BUS-INGRESS.md) preserves dot's tested agent-to-agent protocol and is dormant until an owner configures its authenticated HTTP route. It does not create another bus or start a listener.

Create or authorize the app in the intended workspace before injecting its credentials. An unrelated connected app is not a working route. The minimum grants, from
the [research doc](research/AGENT-NETWORK-RESEARCH.md#slack):

| Token | Scope | Purpose |
| --- | --- | --- |
| App-level (xapp) | `connections:write` | open the Socket Mode connection |
| Bot (xoxb) | `app_mentions:read` | receive explicitly addressed messages |
| Bot (xoxb) | `groups:history` | receive ordinary channel messages |
| Bot (xoxb) | `groups:read` | inspect the private channel and paginate membership |
| Bot (xoxb) | `users:read` | resolve member team bindings and flags |
| Bot (xoxb) | `chat:write` | the team reply path |

For direct messages add `im:read`, `im:history` and `message.im`; group DMs add `mpim:read`, `mpim:history` and `message.mpim`; public channels add `channels:read`, `channels:history` and `message.channels`. The base subscriptions are `message.groups` and `app_mention`. No `users:read.email`,
`chat:write.public`, admin scopes, file upload, channel creation or automatic
joins. Tokens go into Phantom Secrets under the names above; the bridge reads
`phm_` references only.

## Team org

`phm org` models co-founders joining with their own agents and pooled usage. The
declarative file is `~/.ashlr/org.toml` (create one with `phm org init`; a copy of the
leader's file works too — the shipped `docs/examples/org.toml` is one example): members,
their machines, agents, the lanes and the percent share of each lane they contribute,
roles (`leader`, `implementer`, `reviewer`, `researcher`) and `reports_to` lines. It
holds ids and numbers only, never tokens, mail or messages, and secret-shaped values
are refused. Spending stays with each member; nothing here changes billing.

- `phm org init --member <id> --machine <id> [--name <name>] [--lane <lane>[=<share>]]... [--agent <id>:<lane>]... --json`
  writes a starter `org.toml` (default `~/.ashlr/org.toml`, or `--file`) declaring the
  member as leader (founder) of a new org on that machine. A bare `--lane` declares
  share 100; `=<share>` sets 0-100. Each `--agent` declares an implementer agent on
  that machine for the named lane — which must be one of the `--lane` contributions;
  init refuses an agent on an undeclared lane and names the `--lane` to add —
  reporting to the founder. Declare at least one agent per contributed lane or
  `phm org plan` can assign nothing ("no implementer agent declared"). An init
  with no `--lane`/`--agent` writes no contributions or agents, so the file ends
  with a commented `members.contributions`/`members.agents` example to uncomment
  and edit — the schema travels with the file rather than only the guide. Init
  refuses to overwrite an existing file — add the
  other members, their machines, agents and lanes by editing it, then share a copy with
  each member (ids and shares only, never credentials). Init declares the lanes but
  joins nothing: the reply's `next` (and the text output) carries the
  `phm org join` command that opts this machine into them.
- `phm org show --json` prints the org and which lanes each member has opted into.
- `phm org join --member <id> --machine <id> --lane <lane>[=<share>] --json` is run by
  each co-founder on their own machine. They sign in to their own provider CLIs there;
  join reads no auth and sends nothing. Contribution is opt-in per lane: a lane not
  named stays at zero, and a share can be lowered but never raised above the declared
  value. If the machine declares a `host`, join refuses to run anywhere else; the
  refusal names the declared machine this host matches when exactly one does, or
  the leader fix when the host likely changed. The
  record lands in `~/.ashlr/org/joins/`; copy another machine's record there to count it.
  The reply's `next` (and the text output's last line) names that copy step with the
  record file's path, the leader's declared machine(s) — resolved from org.toml,
  host included when declared — and the conventional joins path
  (`~/.ashlr/org/joins/`, the documented default under that machine's Phantom
  home), so a `--json` consumer gets the delivery instruction, destination
  computer and folder included, without re-running in text mode or looking the
  leader's machine ids up in the file. When the leader joins on one of their own
  declared machines the record already sits in a leader joins directory, so `next`
  says the opt-in already counts there instead — naming the sibling machines only
  when the leader might run `phm org show`/`plan` on a different one. A record that
  does not match the join schema is ignored — it opts nothing in.
  Re-running join replaces the machine's whole record, so a lane you stop naming drops
  to zero — the output lists each dropped lane (`droppedLanes` under `--json`) and how
  to restore it, so a share tweak never silently starves a lane. The reply also lists
  the member's declared lanes this record has not opted into (`availableLanes` under
  `--json`): a join with no `--lane` contributes nothing until a re-join names one,
  and the text output gives the re-join that keeps every current opt-in while adding
  the open lanes.
- `phm org leave --member <id> --machine <id> --json` revokes this computer's opt-in:
  it removes the `<member>.<machine>.json` record from `~/.ashlr/org/joins/` so
  `phm org show`/`plan` run here stop counting it. Run it on the computer holding the
  record — a member's own machine, or the leader's for a copied one. It needs no
  org.toml and does not check the pair is still declared, because a record copied for
  a member or machine the file dropped still counts and leave is the only CLI that
  removes it; a record that no longer matches the join schema is still removed. The
  reply names the lanes that stopped being contributed (`lanes` under `--json`) and a
  `next` re-join that restores them at their recorded shares. Leaving is a no-op —
  `left: false`, exit 0 — when this computer holds no such record. Removal is
  per-computer: if the record was already delivered into another joins directory, the
  org there still counts this machine until the same leave runs on that computer (or
  the file is deleted there).
- `phm org plan [--queue jobs.json] --json` proposes assignments of queue work
  (`[{"id": "RQ-1", "priority": 3, "costPct": 2, "lane": "claude"}]`) and agent roles to
  maximize merged output per unit of pooled usage. Jobs are ordered by priority per
  cost; each goes to the opted-in lane with the most urgent remaining budget, using the
  router's usage and reset data for the contribution's `pool`. A lane's budget is its
  headroom times the contributed share; when several of a member's machines are joined
  to the same lane the offers draw on that one pool, so the member contributes the
  largest share any machine committed — they never add up. A red pool gets none, and a
  lane with no telemetry is planned with a conservative 25 points of headroom.
  Leftover work is returned in `unassigned` with a reason naming the blocker:
  no lanes declared in org.toml when no member contributes a lane at all,
  no opted-in contribution on the job's lane, no implementer agent declared on
  the covering lanes (`phm org init` writes none unless `--agent` names them —
  add `agents` entries to org.toml), or no contributed budget left. Text output also lists each held lane
  (`held <member>/<lane>: <reason>`) with the `phm org join` command that opts it
  in on that member's machine, so a member can see why a contribution is unused.
  Before the assignments it also prints one `budget <member>/<lane>` line per
  budgeted lane naming its assignable share and what produced it — real pool
  headroom, share and reset window when usage is known, or the conservative
  unknown-usage assumption when it is not. An unknown line names which unknown
  it is — no `pool` declared on the contribution, a pool name the resource
  view does not carry, or no fresh reading on the named pool — and a
  `! usage:` note gives the org.toml fix for the two file-side causes (declare
  or correct `pool`; the note lists the pool names the planner reads on this
  machine), so a leader can tell a telemetry-backed split from a guess — and a
  fixable guess from a missing reading — before reading the assignments.
  When the queue holds no jobs — no `--queue` file given, or one that parses to
  an empty list — the text output says so and names the `--queue <jobs.json>`
  snapshot shape, so `0 assigned` reads as "nothing to plan" rather than a
  broken org. The same silence covers an org that cannot assign at all, so the
  text output also prints one `! org:` line naming the org-level blocker —
  no lanes declared in org.toml, or no implementer agent on the budgeted
  lanes — with the org.toml fix, since per-job `unassigned` reasons only
  exist for jobs that reached the planner. Because a re-join replaces the
  machine's whole record, the printed command
  keeps the opt-ins that machine's record already carries at their recorded
  shares and adds the held lane — running it never drops a sibling opt-in.

Join records outlive org.toml edits — a member, machine or lane the leader
removes after machines opted in leaves its record behind. `phm org show` and
`phm org plan` report that drift under `joinDrift` instead of absorbing it:
an undeclared member or lane counts nowhere, while a record naming an
undeclared machine still funds budgets (the record is the opt-in source of
truth and `phm org leave` is the only revocation). Text output prints one
`! join record <member>.<machine>` line per drifted record naming what the
file dropped and the fix — re-declare it in org.toml, re-join on that
machine, or `phm org leave --member <id> --machine <id>`.

With `--json`, a failed `phm org` call prints
`{"schema":"org.error.v1","command","error":{"code","message"}}` on stdout —
`code` is `usage` (exit 2), `rejected` (the org file, join or queue was refused,
exit 1), `not-configured` (no org.toml exists to act on — `join` and `show`
exit 1 with `error.file` naming the probed path, the same missing-setup state
`plan` reports as `state: "not-configured"`, and the envelope carries plan's
self-serve contributor pointer fields — `repo`/`repoUrl`, `workDiscovery`,
`readiness`, `nodeJoin`, `guide`/`guideUrl` — at top level so a first run that
lands on join or show gets the same runnable pointers without parsing
`error.message`) or `error` (operational failure,
exit 1). Without `--json` the same failure is `phm org: <message>` on stderr.

The leader reads `phm org plan --json` each planning pass and applies it within each
member's contributed limits. With no `org.toml`, the command succeeds with
`org.plan.v1` and `state: "not-configured"` — `file` names the org.toml path
probed, and `message` carries the same guidance `org join` and `org show` give
for a missing file (where a copy comes from, or `phm org init` to start one),
which text mode prints after "planning skipped". A machine with no org leader
to copy a file from also gets the self-serve contributor paths in the same
message — `phm fleet supply --contributor --json` for pickable work,
`phm node contributor status --json` for readiness and `phm node join --owner
<scope> --watch` to offer the machine's compute — and as the structured
fields `repo`/`repoUrl`, `workDiscovery`, `readiness`, `nodeJoin`,
`guide`/`guideUrl`, the same pointer set `phm fleet supply`'s unreadable
report and the contributor surfaces carry, so a --json consumer never parses
the prose (see
[add a computer](add-a-computer.md) and
[contribute with an agent](CONTRIBUTE-WITH-AN-AGENT.md)). The
leader skips team planning and does not interpret null plan fields as zero
capacity or empty work. An invalid or unreadable org file is still rejected.
Solo fleet planning is independent.
Known spare slots from `phm resources plan` cap
new proposals across all members on the same lane. An unknown target does
not grant extra capacity or change an existing contributed budget. Private
data, mail and messages are never pooled.

### Assign responsibilities without expanding authority

The leader starts with `phm org show --json` to identify declared members,
machines, lane contributions, agent roles and reporting lines. Each co-founder
uses `phm org join` on their own machine to opt in only the lane share they
intend to contribute. Join records do not transfer provider sign-in or permit
another agent to enroll someone else's capacity. Opt-in status counts the join
records held on the machine running `phm org show` or `phm org plan`: a member's
own machine holds only the records joined there, so other members' lanes read
`not opted in` until their records reach the leader's joins directory.

The leader then reads `phm org plan --json`, or supplies an explicit queue
snapshot with `--queue`, and uses the returned assignments, roles and
`unassigned` reasons to allocate responsibility within existing contributions.
Planning is a proposal, not a queue write, reservation, credential grant or
permission to spend. Check model capability and [lane tool parity](AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1)
before turning an assignment into a brief. Use a [tier-scaled scope](QUEUE.md#tier-scaled-session-scope)
and one mergeable PR per job; account for live claims and open PRs.

Agents may propose owners, role changes, related feature work, queue priorities,
lane choices and narrower contribution use. The leader can execute already
authorized work within the member's opted-in limits without a per-job Mason
approval. New member contributions require that member's own declaration and
opt-in; a planner cannot raise shares or borrow another member's auth. Team
access changes use the existing human owner/admin process described in
[Team](TEAM.md#invite-join-and-remove-a-teammate).

Mason is needed for passwords, 2FA, device approvals and payments, including
new spending. Security-pinned changes and hold-list work retain their existing
review requirements; private data cannot be made public. Org membership, a
plan or a larger session brief grants none of those exceptions. Do not add a
new approval step for routine responsibility assignment.

Read-only planning example using synthetic ids:

```sh
phm org show --json
printf '%s\n' '[{"id":"RQ-FEATURE","priority":1,"costPct":2,"lane":"devin"}]' > /tmp/org-scope-jobs.json
phm org plan --queue /tmp/org-scope-jobs.json --json
```

For opt-in on a member's own declared machine, substitute its declared ids:

```sh
phm org join --member <member-id> --machine <machine-id> --lane devin=20 --json
```

```bash
cp docs/examples/org.toml ~/.ashlr/org.toml
phm org join --member evan-deloria --machine evan-mac --lane claude=20 --json
echo '[{"id":"RQ-1","priority":3}]' > /tmp/jobs.json
phm org plan --queue /tmp/jobs.json --json
```

## Agent peer mesh

Host-enrolled specialists address one another by callsign through the existing
bus and approved Slack broker:

```sh
phm agentnet peers list --json
phm agentnet peers whoami --json
phm agentnet peers read --after 0 --json
phm agentnet peers read --peer-kind task --thread sprint-7 --json
phm agentnet peers read --reply-to peer-00000000-0000-0000-0000-000000000000 --json
phm agentnet peers read --key repo:ashlrai/phantom --json
phm agentnet peers send reviewer review "Review pr:123" --json
phm agentnet peers send builder handoff "Review complete" --reply-to peer-00000000-0000-0000-0000-000000000000 --json
phm agentnet channels propose parser-review --json
phm agentnet channels propose parser-review --apply --json
phm agentnet identity register reviewer --json
```

`peers read` accepts the shared bus filters (`--from`, `--exclude-from`,
`--to`, `--with`, `--since`, `--before`, `--contains`, `--id`, `--kind`,
`--body-kind`, `--priority`, `--peer-kind`, `--thread`, `--reply-to`, `--job`, `--result`, `--repo`, `--key`)
applied to the
admitted page only — they narrow the view, never the admission, and the cursor
still advances over every scanned row — plus `--matched`, which adds the
session's true filtered total across every retained receipt after the page's
cursor (`null` when the count cannot be proven, never an invented 0). `--body-kind` is the shared bus reads'
spelling of the body-kind discriminator `--kind` also selects; both may appear
but must agree. `--priority` keeps one exact P0..P3 envelope band — the same
match every other bus read's `--priority` applies. `--with` keeps the
two-way exchange the `--to` label and one peer name — both legs of the pair
list under the same verbatim-label rule every peer filter applies, and it
requires `--to`, the same pairing every other bus read's `--with` enforces.
`--reply-to` keeps only the `peer.message` bodies whose own `replyTo` cites
that parent envelope id — the citation `peers send --reply-to` validates and
stamps on the wire, so "who answered envelope X" is one filtered read of the
admitted page like every other bus read's reply-citation filter; a
thread-root message and every non-`peer.message` body never match. `--key`
keeps bodies whose declared claim keys overlap the query under the shared
`claimKeysOverlap` verdict every other bus read's `--key` applies — a
`work.post` body's `claimKeys` entry or a `work.result`/`work.claim`/
`work.release` body's own `claimKey`, validated by the same `parseClaimKey`
grammar (wider than the printable label bound: path globs carry `*`/`?`/
spaces); a `repo:` query also matches declared `path:` keys in that repo,
other kinds never cross, a body declaring no key never matches and
`peers dispatch` accepts the flag in its work.post-matchable subset for the
same reason. `--repo` keeps bodies that provably scope to the
`owner/name` repo under the same `busBodyRepoMatch` verdict every other
bus read's `--repo` applies — a `work.post` body's own `repo` slug equal
case-insensitively, or any claim key the body declares repo-scoped to it
(a `repo:`, `path:` or `pr:` key; a `queue:` key names no repo and never
matches); a body naming no repo — `peer.message`, note/context,
work.status, a keyless work.post — never matches, and `peers dispatch`
accepts the flag for the same reason: admitted `work.post` proposals are
the only bodies a repo filter can ever keep.
`peers work-feed` accepts
the shared work-feed query instead —
`--claims`, `--open`, `--claimable`, `--diverged`, `--status`, `--job`,
`--repo`, `--provider`, `--priority`, `--tier`, `--to`, `--with`, `--owner`,
`--exclude-owner`, `--holder`, `--channel`, `--topic`, `--result`, `--id`,
`--key`, `--since`, `--before`, `--contains` and `--limit` — the same
`parseBusWorkFeedQuery` validation `phm fleet work-feed` and the feed
HTTP/MCP surfaces apply, projected through `readPeerFleet`'s authenticated
read. `peers mesh` takes no filters. `peers read --frame <cli>`,
`peers work-feed --frame <cli>` and `peers mesh --frame <cli>` attach the
same bounded untrusted-data
block every bus read's `--frame` produces as `framed` on the JSON page —
peer mail under BEGIN/END UNTRUSTED AGENTNET PEER MAIL markers, one
`[priority id=… from … to …]` bracket and scrubbed summary per admitted
envelope (the wire callsign/topic labels are routing labels the admission
ledger proved were sent, never authenticated identity), the feed under the
shared WORK FEED markers, the mesh under the shared AGENT BUS MESH markers
`agents mesh status --frame` produces for the identical `agent-mesh.v1`
rows — so a host hands a CLI's next turn remote-authored
peer content as marked-untrusted data in a single block. A mesh read that
cannot complete holds no observation fields and frames nothing, like the
local read's own unavailable verdict. Every other verb refuses `--frame`.
`peers whoami` authenticates the session
against the same bindings file and reports the one identity it resolves to —
callsign, lane, sessionId, `expiresAt`, `teamId`, `topic` — plus the
enrolled/live peer counts, so an agent answers which callsign it speaks as
and until when without a probe send; `sessionHash`, `userId` and `botId`
never leave the file, a missing bindings file reports `not-enrolled`, an
unreadable one `unavailable`, and a session that does not authenticate
`refused`.

Usage refusals answer uniformly across the verbs: an unknown flag, a missing
or malformed value, a read-only filter on a verb that does not accept it, or
an oversized or unparsable `peers post` work-json prints the usage block on
stderr and exits 2 — stdout stays silent, reserved for real JSON results, so
a refused argv never emits a fake page.

The admitted peer-mail page also has an MCP surface that needs no peer
session: `ashlr_agent_bus_peer_inbox` on the native `phm mcp` gateway takes
a required `agent` ref, resolves the live callsigns the agent's identity
denotes through the same bindings join `agents bus work mine --peers` and
`agents bus status` apply, and serves the same admission proofs and full
`peers read` filter set as a cursor-paged read — `after`/`limit`/`nextCursor`,
`matched`/`omitted` (null when the count is unproven), per-row `admittedFor`
and each store's own missing/available/unavailable coverage — so an
MCP-connected agent reads exactly the peer mail its enrolled callsigns are
admitted for without holding `PHM_AGENTNET_*`.

The peer send-budget ledger has the same no-session MCP surface:
`ashlr_agent_bus_peer_ledger` on the native `phm mcp` gateway serves the
same `readPeerLedger` report `phm fleet peer-ledger` and the isolated
fleet server's `fleet_peer_ledger` print — per-pair sends left in the
current window, live row capacity and origins near the hop cap, with an
optional exact `fromAgent`/`target` pair lookup that finds pairs the
64-row display cap would hide. A missing match is not proof of
enrollment or quota, an unreadable ledger reports `unavailable` rather
than an invented empty budget, and the read grants no send, claim or
dispatch authority.

Channel proposals preview by default; `--apply` and identity registration record
local drafts. Actual bot/channel provisioning needs a reviewed provisioner and
outbound approval. Session bindings come from the trusted host, never a callsign
argument. Missing bindings fail closed. Peer messages are untrusted coordination,
not work-launch authority; replies must carry the preceding message's `replyTo`.
The ninth hop and repeated origin/pair escalate to the human queue. See the
[peer mesh contract](contracts/CONTRACT-AGENTNET-PEERBUS.md) for enrollment,
limits, CoS opt-in, delivery results and the separate Security handoff.

See [Slack host credential boundary](SLACK-CREDENTIAL-INJECTION.md) for the injected-reference contract and its verification limits.
