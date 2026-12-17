# Node router

Any computer can join Phantom as a node. The box coordinator is just one more
node: it joins, advertises what it can do, and pulls work like the rest. The
router decides which node gets each job, and a lease makes sure a job never
runs on two nodes.

## What the router does

- **Caps.** A node advertises capabilities (`--caps build,gh`). A job lists what
  it needs (`--requires build`). Only nodes with every required cap are eligible.
- **Live usage.** Each node reports load with every heartbeat (`--usage 0-1000`,
  permille). The router sends the job to the least-loaded eligible live node,
  counting jobs the node already holds, and breaks ties by node ID. The same
  state always produces the same plan. Running claims count against a slot for
  every owner, and only while the claim's session is the node's live session.
  A standalone plan tallies that load without building the pool's host
  capacity view. A node that has not reported load reads
  `usage:null` in `--json` and `usage=unknown` in text — never a fabricated 0.
  Placement is unchanged: an unreported node still counts as no observed load.
  A standalone beat that passes no `--usage` self-reports the derived load —
  the session's live claims over the slot budget the same beat measured,
  the pool worker's own formula — so `beat --watch` and paced beats feed the
  load ranking real utilization instead of reading unknown on every pass. The
  derivation needs this pass's fresh capacity measurement (a pinned
  `--capacity` or a failed probe leaves the flag off) and a claims read off
  this machine's own node registry; any gap — pool-configured Mac, unreadable
  store, unknown session — omits `--usage` rather than guessing, and an
  explicit `--usage` always wins.
- **Owner scope.** Every job carries an owner. A node declares the owners it
  belongs to (`--owner acme`) and only ever sees, routes or pulls jobs of those
  owners. Another owner's jobs, packs, secret names and nodes never appear in
  its output. A job without an owner is never routed.
  `phm node plan --owner <scope[,scope]>` shows only those owners'
  assignments — the same comma-separated scope list `join`, `status` and
  `list` take. It uses the same queue order and shared slot and host
  reservations as `pull`, including earlier jobs from other owners, so a
  scoped preview can leave a job waiting or send it to another node while
  those other jobs stay out of the output.
- **Leases and fencing.** Pulling a job takes a lease (30 seconds by default)
  and a fencing token that only ever increases. Renew before it expires. If a
  node stalls, the lease lapses and another node can pull the job with a higher
  token; the old holder's renew and complete are then refused. Two nodes racing
  for one job get exactly one claim. Pass the token to every external effect so
  a paused node cannot act after losing the job. Only a claim its session can
  still act on consumes capacity: a lapsed claim is re-routable, and a claim
  fenced by a rejoin, departure, or loss of its leader epoch frees the node's
  slot and host budget at once even though the job itself stays fenced until
  the claim expires. A lapsed leader lease whose recorded session still lives
  is pending renewal and still consumes capacity. Pull can route a fenced job
  again when its claim expires.
  A leader change fences the previous token immediately. Both pull and direct
  leader assignment wait for the job's claim to expire before reassigning it.
- **Handing a claim back.** A node that pulls a job it will not run releases
  the claim at once with `phm node release`, so the job returns to pending
  instead of showing as running until the lease lapses. A pool worker
  (`phm node worker`) does the same through the pool's `release` operation; a
  primary too old to know `release` lets the claim expire instead. A temporary
  refusal (the node is stopping, short on capacity or lost the lease) stays
  retryable — omit `--decline`. Only a permanent one (the job needs a lane or
  cap the node lacks, carries secrets the node cannot resolve, or has an
  invalid task) passes `--decline`, and that session is not offered the job
  again. A manual holder that simply stops renewing still lets the lease lapse;
  `release` is the fast path, not a requirement.
- **Local auth only.** Jobs needing `gh` go only to nodes whose own join or
  heartbeat reports a working GitHub CLI login. A standalone join that
  advertises `gh` records the `gh auth status --json hosts` check it already
  runs for the reply; `phm node beat --probe-auth` re-runs the same check on
  this machine. Phantom never copies, stores or sends a token. Jobs carry
  secret **names** (`DEPLOY_KEY`), which each node resolves from its own
  custody; values are rejected at enqueue.

## Copy-paste example

```sh
# On each computer (the box coordinator included):
phm node join --node box --owner acme --caps build,gh --json   # prints a session number
phm node beat --node box --session 1 --usage 120 --probe-auth --json

# Anyone in the owner scope queues work:
phm node enqueue --job fix-123 --owner acme --requires gh --pack pack-fix-123 --secrets DEPLOY_KEY --json

# See where it would go, then pull on the node that should run it:
phm node plan --owner acme
phm node pull --node box --session 1 --json

# While working, keep the claim alive — `renew --watch` repeats renew for you;
# when done, complete (values come from the pull output):
phm node renew --job fix-123 --node box --session 1 --token 5 --leader-token 3 --watch
phm node complete --job fix-123 --node box --session 1 --token 5 --leader-token 3 --result done
# Cannot run it after all? Hand the claim back with the same lease flags —
# add --decline when this session can never run it (missing secret, no pack):
phm node release --job fix-123 --node box --session 1 --token 5 --leader-token 3
# The owner reads the outcome back any time; it answers pending, running
# (with the claiming node), or completed with the accepted result text:
phm node result --job fix-123 --owner acme
# What this owner scope can see:
phm node status --owner acme
```

`phm node join` may omit `--node`: the node id then defaults to this
computer's sanitized hostname — the same default a pool join applies — so
`phm node join --owner <scope>` is the shortest first join. It may also omit
`--caps`: a bare join then advertises the lanes this machine's own sign-ins
support, probed exactly the way a pool worker probes them — `codex` and
`claude` only when their CLI login checks exit 0 on this computer, `gh` only
when `gh auth status` passes — reported as `autoCaps` in `--json` and named in
text mode; an empty probe reports `autoCaps: []` and says so, since the node
then advertises no sign-in lanes. An explicit `--caps` list is the complete
manual advertisement and skips that lane probe (the local-model and
`phm-<version>` caps still merge in); a `--caps` that names no capability is
refused (`bad-caps`) — omit the flag to auto-detect or name at least one
capability. Whenever the advertised caps include `gh` — detected or
explicit — the reply also reports this machine's gh login state as `ghAuth`
in `--json` and records the same verdict on the node (the
`gh auth status --json hosts` check `beat --probe-auth` runs, paid once at join), so an `ok` routes gh
jobs from the start while `missing` or `unknown` keeps them off until `gh
auth login` runs here and a `--probe-auth` beat reports ok; text mode warns
when it is not `ok`. The same bare-join probe reports a gh verdict that kept
the lane out of the advertisement under `ghSignIn` (`missing`, `absent` or
`unknown` — `absent` means no gh binary resolved on PATH or at the checked
install paths, so the fix names installing gh before `gh auth login`),
with the `gh auth login` + rejoin fix — an installed-but-logged-out or
missing gh never reads as "no sign-in detected". The reply also reports
`ghLogin` in `--json` — `gh auth login` itself — beside `ghAuth` or
`ghSignIn` when the join's gh check read `missing` or `unknown`, the same
action half `providerLogin` gives provider lanes: `absent` needs the
install first (it folds to `ghAuth` `unknown` yet still withholds the
command), `ok` needs none, and a check that never ran claims none, so a
scripted join fixes the auth lane without re-deriving the command or a
second status read. A provider CLI the same probe found installed
whose sign-in check did not pass — or whose binary is absent entirely, when
the advertisement does not already claim it (a claimed provider's missing
binary stays with `unverifiedCaps`) — is named under `providerSignIn` in
`--json` — `signed-out` when the CLI's own status check refuses, `unknown`
when the check could not complete, `absent` when no allowlisted binary
exists — so an installed-but-logged-out or never-installed `codex` or
`claude` never reads as "no sign-ins detected" either (`gh` is never listed
there; its verdicts are `ghAuth` and `ghSignIn`). Beside the verdicts the
reply also reports `providerLogin` in `--json` — the same per-provider login
command contributor status reports, keyed only for the verdicts a login
answers (`signed-out` and `unknown`; `absent` needs the install first, and
`ok` needs none), so a scripted join fixes a broken sign-in without
re-deriving the command (`claude`'s is `claude auth login`, not the
`claude login` a guess would try) or making a second status read for it. An
explicit `--caps` that names a
provider lane — `codex`, `claude` or a provider pack cap such as
`pack:codex-file`, which runs that provider's CLI — pays the same
per-provider sign-in check once at join and reports the same map; a `--caps`
naming no provider lane pays nothing. The
same bare join reports `installedClis` in `--json` — the community agent CLI
binaries present on this computer (`aider`, `gemini`, `copilot`, `goose`,
`droid` and the other measured harnesses), found by file presence at
allowlisted install paths only: no CLI is executed, no sign-in is checked
and no credential is read. The names are `--caps` candidates, not advertised
lanes; when the probe finds any, the reply also reports `capsHint` — the
comma-separated `--caps` value (the detected sign-in lanes plus the installed
CLIs, sorted) the text reply's re-join command uses, so a `--json` consumer
can re-join without recomputing it. The same bare join reports `localLaneInit` — the `phm node lanes
--init` command — when this machine could serve local-model lanes but has no
`local-lanes.json` yet: local-model caps are the compute path no sign-in
probe or `--caps` name reaches, so the first-run reply points at the one
command that enables them (absent once the file exists — enabled, disabled
or malformed — and on platforms oMLX cannot run on). With the file present
the join reply reports the lane's outcome under `localLanes`: `invalid` for
a malformed file, `advertised` (model, slots, caps and the oMLX endpoint
verdict — `down` means the caps cannot serve jobs until `omlx serve` runs,
or until the `omlx` CLI is installed and `omlx serve` runs when the same
read's `cli` verdict proves the binary absent; `cli` rides the reply only
on `down`, the one verdict whose fix it refines) when the plan merges caps,
and `held` with the plan's reason when an enabled
config backs off. The mirror check runs on an explicit `--caps`: every advertised cap
that names a known agent CLI (`codex`, `claude` or a community harness) — or
a provider-suffixed pack cap such as `pack:codex-file`, which runs that
provider's CLI — is
looked up at the same allowlisted install paths — file presence only — and
the reply names the ones it cannot find under `unverifiedCaps`, since jobs
requiring them would route here and could not run; a miss warns, it never
refuses the join. Every advertised `pack:*` cap — which claims an automated
runner for that pack, a claim only the pool's `phm node worker` `packs`
probe earns — is reported under `packCaps`, since this reply only prints on
the standalone registry where no node has that runner: jobs requiring the
cap still route (caps are the operator's open-namespace claim) but arrive
for a manual pull/complete — an embedded-task pack like `codex-file`
finishes by hand, a runner-contract pack releases instead. Every join reply
also reports `lanes` — the advertised caps
minus the `phm-<version>` build stamp, the same lane list `phm node status`
shows — so `lanes: []` reads as "no work lanes" without re-deriving the
version-cap filter, and text mode then closes by saying only jobs with no
`--requires` can route to the node. A job with no live node prints a `phm node join --owner` fix that names the
caps it needs — minus the join-managed caps join re-derives: `phm-<version>`
markers everywhere, and on the standalone registry the `omlx` lane caps the
join's lane plan owns (a pool join's `--caps` is verbatim, so pool fixes keep
them) — and, on the standalone registry, ends in `--watch` so the suggested join also
keeps the session live (a pool store's fix stays the plain join — `join
--watch` is refused there) — unless a node in the scope holds a live session
whose heartbeat went stale and could take the job once it beats, when the fix
is the `phm node beat --watch` that restores routing instead, since a join
there fails `node-live` while the session lives; or the scope's session has
expired outright, when the fix is that dead record's own rejoin —
`phm node join --node <id>` carrying every owner scope, the record's caps
merged with the job's `--requires` minus the same join-managed caps, and its
`--slots` bound — since the bare
first join would run but silently drop the profile the record last
advertised. That first-join fix also names the other owner scopes the store
knows — node profiles and queued jobs, minus the job's own owner — as
`This store knows: <scopes>`: the scope may be a mistyped `--owner`, and
naming the known scopes is the same correction plan's empty-queue note,
status/list's empty scope, join's `knownScopes` and the absent
result/withdraw hint already print. It is advice, never a refusal — a
deliberate new scope still joins exactly as typed.

To send real work instead of an empty claim, embed the task text in the job:

```sh
phm node enqueue --job review-1 --owner acme --requires codex,pack:codex-file \
  --pack codex-file --task-part "Review this diff: ..." --task-sha256 sha256:<hex> --json
```

`--task-part` repeats for long text — the parts join in order, each at most
4000 characters and 16 KiB joined — and `--task-sha256` is `sha256:` plus the
lowercase hex sha256 of the exact joined text; `phm node task-digest` prints
it for the same `--task-part` values on every platform (any sha256 tool —
`sha256sum`, `shasum -a 256`, `Get-FileHash` — produces the same hex), and
`--task-file <path>` (or `-` for stdin) digests a whole task file or piped
text under the same rules when the `--task-sha256` form is wanted anyway. An
embedded task requires
`--pack codex-file`, `--pack codex-file` requires the embedded task (the pack's
only input is the task text), and the two flags together or neither — enqueue
refuses the pair split either way. The claiming
node's `pull` prints the task text; the `codex-file` pack runs it through
`codex exec` in a fresh scratch directory, so `codex,pack:codex-file` in
`--requires` routes only to nodes with codex signed in and the pack
advertised. A manual runner can also read the printed task, do the work and
`complete --result` with its own result text — the pack is what an automated
runner executes, not a requirement on the result.

`pack:*` entries in `--requires` are runner advertisements: a pool worker
earns `pack:<name>` from its runner's `packs` probe, and a standalone node
earns one only by passing `--caps pack:<name>` at join. On the standalone
registry the node works the printed task by hand, so `--requires` can name
just the lane caps the job needs — `pack:codex-file` remains the job's pack
label either way.

When the task text already lives in a file, `--task-file <path>` (or `-` to
read stdin) is the whole-text spelling of the same pair — the digest and part
split are computed for you, and it cannot be combined with
`--task-part`/`--task-sha256`:

```sh
phm node enqueue --job review-1 --owner acme --requires codex,pack:codex-file \
  --pack codex-file --task-file task.md --json
```

`phm node result --job <id> --owner <scope>` is the read-only way back to a
job's outcome: `pending`, `running` (naming the node whose live claim can act
and that claim's lease expiry — the moment it frees for re-dispatch if the
node stops renewing — or `no live claim` once the claim lapsed or was fenced,
the same words `status` prints), `completed` with the accepted `--result`
text, executor and completion time, or `absent` for an unknown id or another
owner's job. A
`pending` job also names its wait age — `pending (enqueued 5 min ago)` —
measured against the read's own clock against the job's stored enqueue time;
a job enqueued under a minute ago, before the field existed, or with a
timestamp the clock cannot order stays bare rather than reporting a made-up
age. And a `pending` job — or a `running` one whose claim lapsed — that no
live node can take yet also carries the same `fix` `plan` and `status` print
(the join, rejoin or sign-in step that unblocks it); a job a node can take
stays bare.
It never mutates state — `withdraw` stays the only fence, and a producer
withdrawal reads back as `completed` with `producerWithdrawn` set, not as
node work.

A text `pull` (no `--json`) prints the same claim for a person: the job's
owner, requirements, pack and secret names, the embedded task text when the
job carries one, the lease token pair and expiry, and paste-ready `renew`,
`complete` and `release` commands — the last names `--decline` for a job this
node can never run. The claim's lease slides 30 seconds from the last renew,
so pull names `renew --watch` beside the one-shot renew when the job carries
work, and a `--json` pull's `next` is that keep-alive — the plain renew for a
connectivity ping that finishes inside the window. A job with neither task text nor a pack is the bare
enqueue's connectivity ping: the pull says there is no work to run, and
completing it with any result text is the whole exercise. A job that names a
pack but carries no task text — every non-`codex-file` pack, since only
`codex-file` jobs embed instructions — gets its own note: the pull says the
pack's work is defined by the runner contract outside the job record, so a
node that cannot run that pack releases it instead of hunting for a prompt
that was never sent. A job carrying secret names is told they are names only:
values never transit the registry, each node resolves them from its own
custody or releases `--decline`.

`phm node plan` prints one `job -> node` line per routable job, or `nobody`
with the fix when no live node can take it — unrouted jobs sharing one fix
print comma-joined on a single line, since the fix names the scope's missing
node or caps, never the job. With `--owner`, the preview shows
only that owner's routes. It accounts for earlier queued jobs from every
owner when allocating shared slots, just like `pull` and `status`.
An empty route set is not the
same as an empty queue, so the text answer reads the scope once more: with no
jobs queued it names the `phm node enqueue` command — and names the owner
scopes the store does know first when the requested `--owner` is not one of
them (a mistyped scope) or when `plan` runs bare on a store that knows any,
so the correction is visible instead of an invitation to enqueue into a scope
no node serves; a scope that owns a node but has no jobs keeps the plain
enqueue line, while a scope no joined node belongs to leads with the
`phm node join` command — work enqueued under it would sit pending until a
computer joins — and a bare `plan` with exactly one known scope prints it as
the enqueue target instead of `<scope>`. Otherwise the note counts the scope's
jobs by state (`pending`, `running`, `completed`) — claimed or finished work
is not routable, and the note says so instead of implying the queue is empty.
A producer-withdrawn job stores `completed` with `producerWithdrawn` set, so
the tally names it `withdrawn` beside `completed` rather than inflating
"completed" with work that never ran — the same projection `status`,
`result` and `withdraw` already give it.
`--json` carries the same empty-route reading structured as `empty`, present
only when `routes` is empty: `jobs` counts the scope's queued work of every
state and `states` tallies it by state when any exist (`pending`, `running`,
`completed`, plus `withdrawn` when a producer withdrawal is among them) —
claimed or finished work is not routable, so the tally is what makes the
empty route set honest; an empty queue reports `jobs: 0` with the
`phm node enqueue` command text prints and, only when no node serves the
requested scope, the `phm node join` command the note leads with (the
standalone `--watch` spelling, bare on a pool witness); a snapshot that
cannot be read reports `{unreadable: true}` — unknown stays unknown, never
a guessed empty queue.
`--json` carries the same scope correction structured, on the empty and the
populated route set alike: routes alone cannot tell a mistyped `--owner`
from an empty queue — every requested scope absent reads `{routes:[]}`
identically — so an explicit `--owner` the store does not fully know
attaches `knownScopes`, every owner scope the store does know, when every
requested scope is absent, or `unknownScopes` `{missing, known}` naming the
requested scopes a mixed list could not serve beside every scope it does —
the same fields `join`, `status`, `list`, `result` and `withdraw` attach for
the identical verdict. A bare `plan`, which scopes every owner itself, or a
fully-known `--owner` attaches neither, and text mode prints the same
does-not-know line after the routes — or after the empty note when that
note counted jobs rather than naming the store's scopes itself.
A routed job that declares secret names carries a parenthetical naming them
and the manual pull it needs: every shipped automated runner — the pool
worker, the reference runner and the light recipe — refuses a job that
carries secrets, so the job completes only through a manual `phm node pull`
on its routed node, whose operator resolves each name from that machine's own
custody. Routing still assigns the job — the pull is the point — but the
annotation keeps it from reading as work the node's automation will pick up.
`--json` carries the same fact structured: each assigned route reports the
job's secret NAMES under `secrets` (never values — the same names
`status --json`'s `jobs[].secrets` exposes), present only on a routed route —
an unrouted job's blocker, not its secrets, is what stops it — so a
plan→pull consumer sees the manual-pull requirement without parsing text.
A routed route also names the claim command itself: `--json` carries `pull`
on each assigned route — the `phm node pull --node <id> --session <n>` that
claims the node's next job, present exactly when the routed node's live
session can take it on the standalone registry (the same unscoped
`planRoutes` read `phm node pull` and the status `pull` field run; a pool
witness's jobs claim through the pool worker, so the field stays absent
there), absent on an unrouted route or a node whose live session cannot be
proven — and text mode prints the same command as a ` — pull:` clause once
per node, since it is node-scoped rather than job-scoped. The `enqueue`
reply's `route` carries the same `pull` field under the same rule: the first
enqueue names who takes the job and the command that claims it, so a
single-job scope can pull straight from the enqueue answer instead of
round-tripping `phm node plan` first.

The other verbs print plain-words outcomes too: `join` answers in a sentence
naming the node, session, owner scopes and caps, states the 30-second session
expiry, prints the keep-alive `beat --watch` command (or, with `--watch` on the
join itself, already holds the new session live — standalone only, refused on a
pool-configured Mac) and says the registry is
local to this machine — only jobs enqueued on this computer reach the node
(`"registry":"local"` in `--json`, `guide` names the first-run walkthrough,
docs/add-a-computer.md, with `guideUrl` carrying that path's fetchable URL on
the public repo — the same `guide`/`guideUrl` pairing the contributor supply
report uses, so a `--json` join on a machine with no clone still resolves the
doc — and `contributorFleet` names the planned public
enrollment — `phm node contributor`, broker `not-deployed`, `workDiscovery`
the read-only `phm fleet supply --contributor --json` that lists the
pickable starter work, `readiness` the read-only
`phm node contributor status --json` that reports this machine's
contributor-readiness verdicts, `nodeJoin` the works-today compute join
`phm node join --owner <scope> --watch` every other contributor `--json`
surface carries, and `guide`/`guideUrl` the contribution-flow
walkthrough's repo-relative path and fetchable URL — the same fields the
plan and every verb answer carry, so the join reply resolves the walkthrough
without a second command —
with the same plain-words line naming both commands, so an outside machine's
shared-work question gets the honest answer instead of the SSH pool's
computers-you-control pointer alone);
a re-join that replaces an expired profile
narrower than the last one names the owner scopes, caps and `--slots` bound it
drops — `dropped` in `--json` plus a `restore` rejoin command that keeps this
join's profile and adds them back, or a plain-words note and the same command
in text — so a forgotten flag cannot silently shrink what the node advertises
(the join-managed `phm-<version>` marker and the plan-owned `omlx` lane caps
never count — join re-derives both every time); a standalone join also
names the other owner scopes the store already knows — `knownScopes` in
`--json` (the scopes this node joined excluded) and a plain-words line — so a
mistyped `--owner` surfaces at join, while the correction is still cheap,
instead of on a later `status` of the empty scope; `beat` answers one line —
`Heartbeat recorded for <node>` with `(leader)` while the node holds the
leader lease, `; auth <state>` when the beat carried `--probe-auth` or
`--auth`, and, only when it says something, the admission state the heartbeat
just applied — `this node is held (<reason>)` for a measured capacity hold or
`this node advertises zero job slots` for a zero bound — plus, only when work
is waiting, `; <n> open job(s) fit this node — phm node pull`, the same `open`
count an empty `pull` reports (routable jobs in the node's owner scopes with
no cap, auth or decline fence; a pool witness's jobs claim through the pool
worker, so a pooled beat carries no count) — so the `beat --watch`
keep-alive stays readable yet still tells an alive-but-held node apart from a
fed one and names when fed work is waiting; `status`/`list` name
the node holding each running claim (`claimed by`, or `no live claim` once the
claim lapsed or was fenced), show each node's slot bound (`slots=N` — the
effective admission bound while the session lives, a measured hold reporting
0, and the durable advertised `--slots` a rejoin restores once it expires, so
a dead node's stale measurement never reads as its capacity; `slots=unbounded`
when no bound was ever reported — an absent bound is legacy routing, not a
measured zero) and, while its session lives, its last measured hold as
`held=<reason>` — a dead session measures nothing, so an expired node's
stale sample never reads as a current hold the way its stale slot bound
never reads as its capacity — show each node's open-work count as
`open=N` — the same eligibility count `beat`'s `open` and an empty `pull`
report (routable jobs in the intersection of the node's owner scopes and the
read's `--owner` scope carrying no cap, auth or decline fence, whether the
router sent them elsewhere or they wait on a free slot; a pool witness's jobs
claim through the pool worker, so the field stays absent there rather than
reading as an all-clear), and its fenced complement as `fenced=N` with the
fence kinds and the caps a `--caps` rejoin could advertise (`fenced=N (caps)
needs beta`) — the scoped routable jobs this node cannot take because of a
cap, auth or decline fence, the same breakdown an empty `pull`'s `fenced`
block reports and the reason `open=0` can mean a fenced queue rather than an
empty one (absent on a pool witness, matching `open`) — so status answers
"is work waiting for this node"
without a separate plan or a speculative pull, name the `phm node join … --watch`
command that restores each expired node's last advertised profile and keeps it
live — unioned with the `capsNeeded` the same row's `fenced` block reports, so
the one rejoin brings the session and the fenced work back together rather
than leaving a second leave-then-rejoin for the caps alone (the same hint a
session-expired error prints; the join-managed
`phm-<version>` build marker and the plan-owned `omlx` lane caps are left out
because join re-derives them), mark a
session-live node whose heartbeat aged past the router's freshness window as
`live (heartbeat stale)` — claim renewals keep the session live without
beating, so the router offers it no new work — and name the
`phm node beat --node <id> --session <n> --watch` that restores routing (on a
`gh`-advertising node the command also carries `--probe-auth`, the same flag
join's keep-alive adds so the login verdict re-checks with the heartbeat —
the same `heartbeatStale` verdict an empty `pull` prints), show each live node's
session as `session=<n>` — the number `beat`, `pull`, `renew`, `release`,
`complete` and `leave` accept, present only while the session lives so an
expired record never hands out a dead one, and carried per node in `--json` —
which also carries each node's runnable fix as `recovery` (the `join --watch`
rejoin or `beat --watch` restore the text annotations name, absent while the
node routes), `leave` (the `phm node leave` that retires the record) and `pull`
(the `phm node pull` that claims the job the router assigns the node — present
exactly when that command returns work, the same read contributor status's
`localNodes` `pull` field and `phm node pull` itself run; text mode names the
same command as a ` — pull:` clause on the node line under the identical
live-session, standalone and plan-assigned gates), the
same per-node commands contributor status's `localNodes` reports — and, on a
live node
advertising `gh` whose recorded login verdict is `missing` or `unknown`, name
the `phm node beat --node <id> --session <n> --probe-auth` that re-reports it
(`missing` says `gh auth login` runs first — the same fix join's reply, plan's
auth fix and `phm nodes doctor` print; an expired node's rejoin re-probes
through join itself, so only live nodes carry the clause), annotate each node whose advertised
`phm-<version>` cap is not this build (`phm=behind`, `phm=ahead`,
`phm=unreported`, or `phm=unknown` when this machine's own version cannot be
determined and no `--target` applies — beats never re-stamp caps, so a node
that outlived an upgrade reads as behind) and point at `phm node self-update --owner <scope>`
when any node drifted, mark producer withdrawals, name each job's required caps,
pack and secret NAMES on its line (`requires=`, `pack=`, `secrets=` — names only,
never values, and only the fields the job carries, so a bare connectivity-ping
job keeps its one-word state) so a queue survey answers what a job demands
without claiming it, name each routable job's assignment the way `phm node plan`
prints it (`-> <node>` when a live node takes it, the fix when none can) — and in
`--json` carry that same verdict on the job itself as `route` (`{nodeId}` for an
assigned node, `{nodeId: null, fix}` for one no live node can take, absent on a
completed or unrouted-this-read job, so a consumer never joins `jobs[]` to
`routes[]`), name a
pending job's wait age (`enqueued 5 min ago`, against the read's own `asOf`
clock — a fresh job, a pre-field job or an unorderable timestamp stays bare),
annotate a
secrets job still awaiting a taker (`pending`, or `running` on a claim no live
session can act on) with the same manual-pull note `plan` prints — a claimed
or finished job needs none — and an
empty scope says so with the join command; an explicit `--owner` the store
does not know gets the same mistyped-scope correction `--json` carries
structured beside the view — `knownScopes` on the empty view (the other
scopes the store knows, minus the requested ones — the field join, `result`
and `withdraw` already use for the identical correction) and `unknownScopes`
(`{missing, known}` — the requested scopes a populated view could not serve,
the mixed `--owner` list case), so an agent consumer reads the verdict off
the envelope instead of parsing the scope line; each node's `lanes` lists its
advertised capability lanes — every cap but the `phm-<version>` build stamp,
the same set `phm nodes` reports — so a community harness reads as a lane,
never `[]`; `enqueue` says when the job id already
exists — and when the stored job's spec differs from the request it names the
job's state, owner and each differing field (`owner`, `requires`, `pack`,
`secrets`, `task`, shown as names and digest prefixes, never task text), because
job ids are single-use: the record is never removed, so even a completed or
withdrawn job keeps its id reserved and the only fix for different work is a new
id. A fresh enqueue also runs the join's cap-spelling check on `--requires`:
a name that near-misses a known lane (`gkemini` for `gemini`) is reported
under `capSuggestions` in `--json` and named in text — jobs route on exact
cap names, so the queued job waits for a node advertising the misspelling,
and if the corrected name was meant the remedy is a new job id since the
stored requires cannot change. The same advice-only clause rides every route
fix that would bake the requires into a suggested `--caps` — the first-join,
expired-record and caps-rejoin fixes `plan`, `status`, `list`, `result` and
the enqueue route reply print (an empty `pull` points at `plan`, which shows
it) — so the hint survives the one-shot enqueue reply instead of letting the
suggested rejoin teach the misspelling as an advertised lane;
`withdraw` names `held` (a live claim still owns it — retry after it lapses),
`completed` and `absent`; `renew` prints the lease expiry as a time;
`complete` and `leave` name what happened — `complete` also names the `pull`
that asks for the next job on the still-live session (its `next` field in
`--json`) — a refused `leave` names the
live session and its command, a successful `leave` names the running jobs
its session still held under `fenced` — they stay fenced until each lease
expires, then route again — and, on the standalone registry, the advertised
profile the departure carried away under `departed` (owners, caps and the
`--slots` bound, minus the join-managed caps join re-derives — the
`phm-<version>` marker and the `omlx` lane caps) with the
`restore` re-join that advertises it again — leave removes the record, so a
later join has no prior for the dropped-profile report to diff against and
this is the only warning a narrower re-join gets — and `release` says the
job is pending again —
with `--decline`, that this session is barred from being offered it.

A `beat` answers `Beat <node>; leader` or `Beat <node>; follower`, appending
`; gh auth <ok|missing|unknown>` when auth was reported — the same line
`beat --watch` repeats on every pass.

Add `--json` to any verb for deterministic output:
`{"schemaVersion":1,"command":"pull",...}` on success, or
`{"schemaVersion":1,"command":"pull","error":{"code","message","fix"}}` on failure.
The commands that only read carry `readOnly: true` on both envelopes, the
same marker the sibling fleet lane reports use, so a consumer tells a report
from an actionable reply without a verb table. That is the standalone fleet
verbs that only read the registry — `status`, `list`, `plan` and `result` —
the `phm nodes` computers view family (`phm nodes`, `pool`, `plan` and
`doctor`, including `doctor`'s unknown-computer refusal), `measure`,
`task-digest`, `self-update`, `route` and the contributor plan and `status`
reads (a refusal aimed at `status` or the bare plan keeps the marker;
`join` and `leave` stay actionable). The mutating verbs — `join`, `beat`,
`pull`, `renew`, `release`, `complete`, `leave`, `enqueue`, `withdraw`,
`nodes dispatch`, `nodes offload on|off` and `contributor join|leave` —
omit it. `node lanes` draws the boundary its `light` sibling draws: a bare
`lanes` only reads the config, probes the endpoint and cross-checks node
records, so it carries `readOnly: true`, while `lanes --init` writes
`local-lanes.json` and omits it. `capacity` draws the same boundary on
`--out`, its only write: a bare measurement — and even a usage refusal whose
argv names no `--out` — is marked, while an invocation that spells `--out`,
malformed or not, stays unmarked.
One refusal still carries reply fields beside `error`: a `join --json` whose
arguments parse but whose join is then refused — the runtime floor, bad caps,
an unreachable store — includes the same `guide`/`guideUrl`/`contributorFleet`
first-run pointers a successful join reply carries, exactly when the
walkthrough and the works-today paths matter most. A refusal that lands after
the join's machine probes already ran — a `node-live` re-join or a store
failure, not the pre-probe runtime floor or bad caps — also carries the same
advertisement fields the success reports (`autoCaps`, `capsHint`,
`installedClis`, the provider/gh sign-in verdicts and their login fixes), so
the leave-and-rejoin the fix names is as informed as the join that was
refused; a malformed argv and every other verb's failure keep the plain
`{error}` shape.
Every `phm node` verb keeps that envelope — the fleet verbs, `pool`, `watch`,
`worker`, `self-update`, `capacity`, `route`, `lanes`, `bridge`, and unknown
verbs or bad arguments at the dispatcher. `error.code` names the refusal
(`usage` or a verb-specific code such as `missing-flag`, `session-expired` or
`lease-lost`); exit 2 is bad usage, exit 1 a lost session/lease or operational
failure, and pool or store failures never echo remote or secret detail. A Mac
with no `node-pool/config.json` gets `code:"error"` naming the missing
configuration — and whether a standalone registry is present — with the
configure-a-pool-or-use-standalone-verbs fix.
The stdin/stdout protocols keep their own shapes: `run-once` replies and
`rpc` requests, and `light`'s `muse.light.v1` report. That report still
follows the shared conventions where they apply: `status` and a bare
`restock` — the invocations that write nothing — carry `readOnly: true`,
and every refusal prints `error` as the same `{code,message,fix}` object.
Exit codes: 0 ok, 1 lease or session lost or store unavailable, 2 bad usage.

`phm node beat --capacity '<json>'` carries one self-measured host sample —
`{"hostId","ramBytes","slots","held","sampledAtMs"}` — which the router uses for
slot-aware admission and host grouping. A beat measures this machine and attaches
that sample — plus a host-stats sample — by itself unless you pass the flags, so
`--capacity` pins an explicit sample rather than being required. To pin one, do
not hand-write it: `phm node measure`
prints the exact object to paste (`--capacity "$(phm node measure)"`), measured
on this machine under the same rules the pool worker applies — the same
measurement the beat already runs for itself — so manual and
worker samples cannot drift apart. `--capacity` also accepts the
`phm node measure --json` report — the same sample under its `capacity` key —
so the parseable spelling of the documented paste works unchanged. The memory
reading is measured on this machine — macOS kernel telemetry, Linux /proc, or a
Windows CIM snapshot — and a platform with no reader reports
`memory-unmeasured`. `held` is `null` or `memory-unmeasured`,
`memory-pressure`, `disk-unmeasured` or `disk-pressure`, and a held node reports
`"slots":0`. A heartbeat or claim renewal from a router with a shorter TTL does
not pull a live lease deadline forward. A node held for a reason the sample
cannot express (`cpu-*`,
`host-slots-*`) makes `measure` exit 1; on that beat omit `--capacity` and pass
`--slots 0`, as the worker does, so the node holds admission rather than
reading wrongly ready. A `--capacity`
value that is not one JSON object in that shape is refused as `bad-capacity`
(exit 2) before the beat is recorded; its fix prints the `measure` command.
Within a session, a delayed beat with an older sample leaves the newer capacity
and its slot budget in place while refreshing the heartbeat. A stored sample
dated in the future can be replaced by a subsequent beat so a clock correction
can restore capacity reporting. A standalone `--slots` report still updates
the slot bound — for that beat only. A `--slots` passed at `join` (or `rejoin`)
is the durable bound instead: a measured beat that carries no `--slots` of its
own never lifts it, so the advertised bound stays at or under it — the lesser
of the bound and the measured offer — until a rejoin replaces the profile.
`join --slots 0` therefore keeps holding admission rather than silently
reopening at the machine's measured count, and `join --slots 2` keeps a node
from offering more than two concurrent claims however roomy the sample reads.
When one beat carries both `--capacity` and `--slots`, the explicit `--slots`
is the advertised bound and wins over an accepted sample's measured `slots` —
the sample still stores its host evidence — except that a fresh sample reporting
a hold still advertises zero. A sample too old or future-dated to store leaves
a bound already in place, and applies the explicit `--slots` only when the node
has not advertised one yet.
An empty value is the exception: `--capacity "$(phm node measure)"` on a beat
whose `measure` exited 1 arrives as `--capacity ""`. An empty value pins no
sample, so the beat measures fresh exactly as if the flag were omitted (the
same contract the optional list flags follow) — the paste pattern is safe to
keep in a loop, and `beat --watch` drops the empty flag before each pass for
the same reason.

A standalone session expires 30 seconds after its last beat, so
`phm node beat --watch [--every <seconds>]` keeps one alive in the foreground:
each pass is the ordinary `beat` through the same dispatch (a pooled Mac still
delegates to the primary), re-measuring the `--capacity` sample and host stats
on this machine unless the caller passed those flags explicitly, and deriving
`--usage` the same way a paced beat does — this session's live claims over the
freshly measured slot budget, omitted whenever the caller pinned `--usage` or
the pass cannot measure or read claims. A pass whose
measurement reports a hold the sample cannot express (`cpu-*`, `host-slots-*`)
omits `--capacity` but still advertises `--slots 0` — the same zero bound the
pool worker sends — so the node holds admission instead of keeping its last
reported slots; a caller-supplied `--slots` wins, and a measurement that fails
stays unknown rather than held. Each pass that measures a hold also announces
it once — on entry, on a reason change, when it clears, and when measurement
stops — so the watch's own output says why the node takes no work, including
a hold the sample cannot name (under `--json` the same transitions print as
`watch.event` `capacity-held`, `capacity-cleared` or `capacity-unknown`
lines); a caller-supplied `--capacity` is never second-guessed. The beat line
still repeats a hold the sample can store on every pass. The interval
defaults to 10 seconds and must be between 1 and 25 seconds, inside the
30-second expiry window the node session shares with the leader lease while
this node holds it. A heartbeat from the current leader renews that lease
without changing the fencing token. Ctrl-C or SIGTERM stops the loop and
prints a confirmation; a beat that
exits non-zero for any reason other than a lapsed session stops it at once
with that beat's error. On the standalone registry a `session-expired` pass is
the one failure the watch repairs itself: it asks the registry to rejoin the
node — adopting the session a newer join already holds, or replacing the
expired record under the node's last advertised profile refreshed exactly like
`join` (version cap and local lanes re-probed) plus its last reported `gh`
auth verdict — a beater that never runs `--probe-auth` keeps its login
standing instead of falling back to unreported — then sleeps one interval and
beats on the new session, announcing the recovery once. A node whose record is
gone (`leave`d, or never joined) answers no session and the watch stops with
the beat's `session-expired` error; the same goes for a rejoin that hands back
the session the beat already used, which means the failure was not the
session. Pool watches are unchanged: their sessions live on the primary's
witness, so a lapsed pool session still ends the watch with the beat's error.
The watch flags are consumed by the dispatcher and never reach the
beat parser, so older stores and pool primaries see only the usual beat
arguments. Every beat's `--json` reply reports the session's new `expiresAt`
(epoch ms) — the deadline its next beat must land before — so a beater that is
not running the watch loop can pace itself instead of meeting `session-expired`,
and each paced beat still carries the measured capacity and host stats a watch
pass sends, plus the same derived `--usage` when this pass measured a slot
budget and the standalone registry reads this session's live claims.
The reply also carries the node's just-applied admission state — `slots` (the
advertised bound, absent when none was ever reported) and `held` (the last
measured capacity hold, absent while none is reported) — so a `--watch` pass or
an agent polling beats can tell a fed node from an alive-but-held one without a
separate `status`. On the standalone registry the reply can also carry `open`,
the count of routable jobs in the node's owner scopes that fit its caps, auth
and decline fences — the same `open` an empty `phm node pull` reports, so a
keep-alive pass learns work is waiting without a separate `plan` — and `fenced`,
open's complement in the same `{ jobs, caps, auth, declined, capsNeeded,
capsLanePlan?, capsVersion? }` shape an empty `pull` reports (`capsNeeded`/`capsLanePlan`/`capsVersion`
omitted only while non-empty), so a fenced
queue reads apart from an empty one; both stay absent while zero and never
appear on a pool witness, whose jobs claim through the pool worker rather than
`phm node pull`.

`phm node join --watch [--every <seconds>]` is the one-command first run on
the standalone registry: it performs the ordinary join — same flags, same
session answer, `--probe-auth` on the beats when `gh` was advertised — then
holds the new session with exactly the beat watch above, re-measuring capacity
and host stats each pass, including its session-expired self-recovery. The
watch flags are stripped before the join parser,
so the fleet flag table is unchanged; `--json` prints the join envelope once,
then one beat envelope per pass. On a pool-configured Mac it is refused with a
usage error: a pool join releases its probe session on purpose and
`phm node worker` holds the live sessions, so there is nothing for the watch
to keep alive.

`phm node renew --watch [--every <seconds>]` is the claim-side counterpart: a
pull's lease expires 30 seconds after the last renew, so a job that takes
minutes loses its claim mid-run unless something keeps renewing. While a pulled
job is being worked, the watch repeats the ordinary `renew` — the same job,
node, session, token and leader token from the pull output — on the same
interval bounds, through the same dispatch (a pooled member still delegates to
the primary). Each renew re-arms not only the 30-second claim lease but this
node's session — and the leader lease too when this node holds it — so the
watch alone keeps the whole chain alive through real work; no parallel beat
watch is needed. (A leader lease that merely lapsed is revived by its own
session's next beat or renew rather than re-elected, so the 10-second watch
cadence cannot rotate the fencing token out from under a live claim.) The
watch flags never reach the renew parser either. A refused
renew — a lost lease or dead session — stops the watch at once with that error;
Ctrl-C stops it cleanly and the claim then expires on its own, after which the
job can be pulled again. Without `--watch`, a manual holder renews by hand
before the lease lapses.

The renew watch keeps the claim, this node's session and the leader lease
alive, but it is not a heartbeat: about five minutes after the last
`phm node beat` the router stops offering the node new jobs even though its
session and claim stay live — an empty `pull` then reports `heartbeatStale`
and names the beat that restores it (text prints the command; `--json`
carries it as `next`, `--probe-auth` included on a `gh`-advertising node).
A node that should keep taking work
runs `phm node beat --watch` alongside `renew --watch` (or `join --watch`,
which already beats); the renew watch alone is for working one claim at a
time. `phm node plan`, `status` and `result` name the same recovery: when a
queued job has no routing-live node but a live-session one could take it
once it beats, their fix prints `phm node beat --node <id> --session <n>
--watch` rather than a join that would fail `node-live`.
slot-aware admission and host grouping. Do not hand-write it: `phm node measure`
prints the exact object to paste (`--capacity "$(phm node measure)"`), measured
on this machine under the same rules the pool worker applies, so manual and
worker samples cannot drift apart. `held` is `null` or `memory-unmeasured`,
`memory-pressure`, `disk-unmeasured` or `disk-pressure`, and a held node reports
`"slots":0`. A node held for a reason the sample cannot express (`cpu-*`,
`host-slots-*`) makes `measure` exit 1; omit `--capacity` on that beat, as the
worker does, so the node reads unknown rather than wrongly ready.

## When something is refused

Every error ends with a fix. A job with no taker is shown by `phm node plan`
with the reason: no live node in that owner (join one), no node advertising the
caps (the fix names the in-scope node missing the fewest and prints its
profile-preserving rejoin with the missing caps added — join-managed caps
aside: `phm-<version>` markers never ride `--caps`, and on the standalone
registry the plan-owned `omlx` lane caps stay out too because join
re-derives them, while a pool join's verbatim `--caps` keeps them — the slot
bound it
carries is the durable `--slots` the join declared, never the effective
count a measured hold or beat-level `--slots` moved — the same command
`status`/`list` annotate on the pending job, `--watch` included on the
standalone path), no measured free slot, or no node with a local `gh` login
(`gh auth login`,
then the `--probe-auth` beat the fix prints with the blocked node's id and
session — `phm node beat` needs both, so the plan names them rather than
leaving a bare `--probe-auth` that fails as missing-flag). When nodes in the
scope block for different reasons the plan prefers the runnable fix: a node
stopped at the `gh` auth fence was never measured for room, so the auth fix is
printed ahead of a capacity wait that only the already-eligible nodes could
satisfy, and ahead of a caps rejoin when another node already advertises
every required cap. The caps sentence is printed only when no live in-scope
node advertises them all; a node that already had the caps and released the
job unrun keeps the all-declined fix. The auth fix follows what those nodes
reported: `gh auth login` plus the runnable `--probe-auth` beat when gh is
installed but signed out or was never probed, and installing the GitHub CLI
first when the probe reported that gh is missing. The caps rejoin prefers a
node that would not still refuse on `gh` auth after the rejoin. When the job
itself requires `gh`, the caps rejoin and first-join fixes also name the
login follow-up — `gh auth login` on that machine, then the `--probe-auth`
beat on the standalone registry (a pool worker's own beats report the login) —
because the advertised cap alone cannot supply it and the join's one auth
probe can still read missing. A required local-model cap gets the parallel
caveat on the standalone registry: the fix leaves it out of `--caps` — join
re-derives the lane plan's current set, so `--caps omlx-*` would pin a tier
the plan may not produce — and names `phm node lanes` as what decides
whether the rejoin serves it; the pool fixes keep the cap because a pool
join's `--caps` is verbatim. A capacity block names what actually refuses the job: a
measured-full host says it has no free job slots; a measured hold names the
hold the node's last capacity sample reported (memory or disk pressure,
unmeasured) — the same last-measured verdict its beat replies, an empty
pull and `phm nodes` carry, which a watch re-measures every pass; a node whose advertised bound is
zero while nothing runs on it says it advertises zero job slots and splits
the remedy by what the zero is: a `--slots 0` the join declared is durable
profile state measured beats re-apply every pass, so the fix names the
leave-and-rejoin that raises it (a beat `--slots` holds only until the
next measured beat); a zero the beats advertised — the keep-alive's
`--slots 0` for a hold the sample cannot express, a manual `beat --slots 0`,
or a measured zero-slot sample — is per-beat evidence the next measurement
re-derives, so the fix points at a fresh capacity measurement reporting
free slots again —
never "wait for work to finish", since no running work can free a slot that
was never opened; and capacity the router cannot see — a missing, stale,
future-dated or conflicting sample, or an unattributed live claim — reads
"free slots are unknown, not zero" and points at `phm node beat --watch` or
`--capacity "$(phm node measure)"`, never "no free job slots". A `session-expired` error — from `beat`,
`pull` or a claim verb (`renew`, `complete`, `release`) — means the node's
session lapsed: its `fix` prints the rejoin command,
carrying the node's last advertised owner scopes, caps and slots while the
registry still holds the record (placeholders when it does not — the
`--owner` placeholder then names the scopes the store does know, when any).
When the store holds no record for the id at all — it never joined, or it
left and `leave` removed the record — the message says so instead of claiming
the session expired, and the fix leads `Join with:` rather than `Rejoin with:`;
the printed command is the same. A `--node` that differs from a recorded id
only by letter case — ids are case-sensitive while the default id, the
hostname, is not — is the exception: the message names the spelling the store
holds, and the fix retries the verb under it with its live session, or prints
the profile-preserving rejoin under that id when the variant's session is
dead — never a join that would fragment the node under the mistyped spelling. For `beat`
and `pull`, if the node already rejoined under a newer session the fix names
that session and the exact `leave` command instead, so an operator who lost
track of the number can resume without re-joining again; a claim verb's fix
instead ends at re-pull — the claim's tokens died with the old session — and
names the live session when one exists. A `node-live` error from a standalone `join`
names the live session the same way and prints the leave-then-rejoin recovery —
the rejoin unions the refused join's owners, caps and slot bound with the live
record's, so nothing the node already served is silently dropped; a pool `join` reports `node-live` when
this computer's node id already holds a live session (a running worker or an
unexpired join) and its fix points at `phm node status --json`. `leave` under
a stale session answers `"left":false` with
`liveSession` and a ready `next` command; use the current session number.
`pull` answers `{"pulled":false}` only while the session is live, so "no job"
never masks a dead session. The same answer carries this node's own admission
facts when it has them — `slots` (the advertised bound, absent when unbounded),
`held` (the last measured capacity hold), `open` (routable jobs in this
node's owner scopes that pass its capability fences but routed to other nodes
or wait on a free slot), `fenced` (routable jobs in those scopes this node's
fences exclude: `jobs` counts them once, `caps`/`auth`/`declined` count the
jobs each fence kind rejects — a job can sit under several — and `capsNeeded`
names the sorted union of required caps those jobs carry that a `--caps`
rejoin could advertise, never a join-managed cap — `phm-<version>` build
marker or `omlx` lane cap; `capsLanePlan`, emitted only when non-empty,
names that `omlx` lane-cap half so a fence whose `capsNeeded` is empty still
says which caps a `phm node lanes` re-derivation would serve; `capsVersion`,
emitted only when non-empty, names the `phm-<version>` build half so the
same fence still says which build the node must run) and
`heldClaims`
(the jobs this session already
holds — claims still actionable under the leader epoch, so a claim fenced by
a leader change never lists even while its own lease lives, since renew,
complete and release refuse it: each entry names the job id and its lease
expiry, never the fencing
tokens, which were delivered once at pull) — so an idle node can tell an
empty queue from held capacity, work that went elsewhere, work it is still
running, or work waiting on a lane, login or decline it does not have; text
mode says so in plain words and leads with "No new job"
when claims are held. In a
configured pool, `held` comes from the same shared host capacity view as
placement. A fresh hold reported by a sibling worker on that host applies to
the requesting node too. An expired capacity sample supplies no hold reason,
even after a heartbeat without a new sample. A
`lease-lost` error means stop work on that job
and pull again. A flag value outside its documented range — `--usage` above
1000 permille or `--slots` above 64 on `join` or `beat` — is refused as usage
(exit 2, `bad-usage` or `bad-slots`) naming the flag and its range, before the
beat or join is recorded; a `--slots` or `--usage` value of the wrong shape
gets the same code and range message, since the stated bound is the whole
contract a first error must teach. A flag value of the wrong shape is refused
the same way, naming the flag: ids that cannot name a node, owner, job or pack are
`bad-node`, `bad-owner`, `bad-job` or `bad-pack`; cap lists with an invalid cap
are `bad-caps` or `bad-requires`; a comma list carrying an empty entry — a
stray, leading, trailing or doubled comma — is refused the same way on every
list flag (`--owner`, `--caps`, `--requires`, `--secrets`) rather than silently
dropped; a `--secrets` name outside
`SCREAMING_SNAKE_CASE` is `bad-secrets`; an embedded task whose digest is
not `sha256:<64 lowercase hex>` or does not match the text is
`bad-task-sha256`, while text the pack cannot carry is `bad-task`; and a
`complete --result` over 64 KiB (65,536 UTF-8 bytes) is `bad-result`. These
are usage errors (exit 2) before anything is recorded — never an
operational failure about the registry. A verb missing its required `--owner` names what
the store already knows — the scopes present, or the `phm node join --owner
<scope>` that creates the first on an empty store (with `--watch` on the
standalone registry, so that first join keeps the session live) — instead of
a bare "add --owner" dead end. The read verbs (`status`, `list`, `result`)
resolve an absent `--owner` to the store's one known scope instead of
refusing: a store that knows exactly one owner scope has no ambiguity to
guard, so the single-machine contributor's every status, list and result
reads that scope without re-typing what join printed — the scoped view
filters to it exactly as an explicit flag would. Several known scopes stay
ambiguous and keep the refusal, and the write verbs (`join`, `enqueue`,
`withdraw`) always require the flag — a defaulted scope could file work
under the wrong owner's queue.

## Version drift

A node advertises its build as a `phm-<version>` capability when it joins — a
pool worker sends it explicitly and a standalone `phm node join` adds it
automatically (a cap, so a primary on an older build still accepts the join, and
the node's own build replaces any stale `phm-*` cap copied into `--caps`).
`phm node self-update --owner <scope> --json` compares every node against this
machine's version (or `--target x.y.z`) and prints a plan. It is plan only: it
never updates or restarts a node. A node showing `unreported` predates this or
has not rejoined; a node showing `unknown` reported a build but no comparable
target exists (this machine's version is unreadable and no `--target` was
given), so drift is unmeasured rather than assumed current. A scope with no
reporting nodes reads drift as unmeasured too — never "no drift" — and the plan
names the `phm node join` that creates the first node. Update primary and
backup first, then workers; on a standalone registry (no node pool) the plan
instead names this machine's install and the `phm node join` rejoin each
drifted node needs — every node there joined from this host.

## One fleet across enrolled Macs

The fleet leader serves a read-only `fleet.replica.v1` snapshot on the existing
authenticated Node RPC over SSH. No listener, copied grant or shared provider
login is needed. With an approved, host-key-pinned SSH alias to the fleet
leader, run on a worker:

```sh
phm node replica sync --leader leader-mac --json
phm node replica status --json
```

`status` names the saved leader, the snapshot's source and freshness, and the
last sync error. On a computer with no leader configured every field is null
and `reason` says so — naming `sync --leader` as the fix, or reporting that
this computer is the pool primary serving the snapshot rather than reading a
replica.

The alias overrides the pool's primary alias; omit it on pool workers whose
primary also runs the fleet leader. A leader without a node-pool config must
have a readable Leader board before it serves snapshots. The authenticated
worker sends a bounded observation of its lane loops and node-worker claims,
not command lines, credentials or grant data.

`phm node worker` and `phm node beat --watch` refresh observations in the
background, at most once every 30 seconds per machine. Fleet CLI and API
reads also refresh if no sync was attempted in the last 30 seconds, even
without a pool worker, and wait at most five seconds for the refresh.
A failed snapshot exchange does not affect heartbeat,
claim or fencing behavior. The worker keeps the last good observation for
two minutes, then reports unavailable with its last successful timestamp
instead of counting unknown capacity as zero. Check `lastError` in status
for the most recent sync failure. A `sync` on a computer with no configured
leader — no `--leader` flag, no saved alias and no pool primary — exits 1
with `error.code` `no-leader` and a `fix` naming both ways to supply one;
`status` still answers with the all-null view.

## Live pool awareness

Configured multi-Mac pools consume the capacity slice of `fleet.awareness.v1`
inside their existing fenced `plan` and `pull` transactions. Workers report capacity (`ramBytes`, `slots`,
`held`), host identity and a sample timestamp on each three-second heartbeat.
After two intervals, missing, future or stale samples are unknown and admit no
new work. A heartbeat without a capacity sample cannot refresh old capacity.
A live worker that reports `--slots 0` without a new sample invalidates its
previous positive budget. The router retains its host identity and treats the
shared budget as unknown while that worker lacks a usable sample, even when
its siblings have fresh positive samples. A fresh measured hold on the same
host still establishes zero capacity.
Within a session, capacity uses the newest sample timestamp at or before
witness time. A delayed or future-dated sample leaves the previous capacity
and slot limit in place while the heartbeat still renews the session.
Equal timestamps use the last accepted heartbeat. A valid sample can replace
a future-dated sample stored by an older router.
Upgrade the witness and workers together; older workers stay unknown in a pool.
Standalone legacy queues retain their existing compatibility policy.

Workers reporting the same host share the minimum fresh slot budget. Active
claims and planned assignments consume it once; a fresh pressure hold blocks
that host. The pool plans jobs in queue order. When a job can run on several
hosts, it prefers hosts with room beyond the demand from later jobs that can
run on only one host at the start of the plan. Multiple workers on one host
count as one option. If every eligible host has that demand, the job still
gets placed. Within either group, placement ranks remaining slots divided by
the median accepted claim-to-completion duration over 24 hours. A sample
requires the execution host recorded at claim time because worker IDs can
move between hosts. A completion contributes only to that recorded host.
Older completions without a recorded execution host contribute no host
latency sample.
A producer withdrawal is a fence,
not an execution, and adds no sample. Missing latency uses the mean of positive
measured medians from distinct hosts that can take the job at that point in the
plan, counting each host once (equal weights when none exist). Offline, held,
full, stale and ineligible hosts keep their historical latency in the fleet
view and do not set that weight. Unknown duration is never
reported as zero. Equal pool scores prefer the worker with lower load,
including active claims and planned assignments, then the lower node ID. Owner, capability, local-auth and
fencing checks still apply.

Completions use the host recorded at claim time. A legacy completion without
a recorded host contributes latency only while the registry still has the
claiming node's original session. A rejoin under the same node ID with a new
session cannot attach that duration to the replacement host.

The ready queue bridge ranks a row's candidate hosts by the same score —
free host slots per median execution millisecond, an unmeasured host priced
at the mean of the measured medians across that row's eligible hosts that
had room at plan start — reading the per-host medians the scoped status
view reports as `hostLatency`. A router view without the field keeps the
pre-latency order: most free host slots, then node id. `phm nodes
--can-take`, `phm nodes plan` and `phm nodes offload` apply the same
measured-throughput ranking to their computer picks from each machine's
`latency`, the same fold attributed to the machine whose records carry the
host id; with no measured median anywhere they keep ranking by free slots,
then name.

`phm node status --json` exposes scoped capacity samples. `phm fleet status-api
--json` and the existing Fleet compute API add lane occupancy, targets, floors
and queued counts from dispatcher status. Lane `available` counts slots against
the launch target — the configured target tightened by the controller's
`effective_target` load-shed ceiling (`effectiveTarget`, null when unpublished)
— and is bounded by the shared remaining fleet slots when the same tick
reports valid admission `cap` and `running` counts. Each lane shares this
ceiling, so adding lane availability can overstate fleet capacity. Without
usable fleet counts, availability describes lane-local headroom. An embedded
admission record with a malformed verdict or conflicting `admit` and `decision`
fields supplies neither a shared cap nor a stop verdict. A fresh dispatcher pause,
explicit admission stop, or full fleet cap sets every lane's `available` to zero in
both the top-level status and its embedded Fleet awareness view. A stale or
future tick leaves availability unknown even when it records a pause. Four local reads run concurrently,
each capped at 2 MiB and 250 ms, with phase status; no SSH probes or writes.
Fleet awareness also reports zero available slots for a fresh explicit lane
hold when running or target counts are missing. The missing counts stay null.
Lane availability expires after two 30-second dispatcher intervals.

This connects the existing node-pool dispatch path. The `ready.tsv` to node
claim bridge is described in [Ready queue bridge](#ready-queue-bridge); this
projection does not enqueue production jobs twice or install any fleet scripts.

## Ready queue bridge

`phm node bridge --json` is a dry run. It lists every `ready.tsv` row, says if
the row would go to a node, and gives a reason code for each row that stays
local. `phm node bridge --apply --json` runs one claim and reconcile pass. When
`~/.ashlr/node-bridge.json` (or `$ASHLR_HOME/node-bridge.json`) holds `{"enabled": true, "owner": "<scope>"}`, the
resident daemon runs the same pass as a single-flight `node-bridge`
background job. The tick records the handoff and continues without waiting.
The job spawns
`src/core/drive/nodes/ready-bridge-child.ts` by path and does not import it,
so the bridge stays out of the daemon's Tier-1 import closure. At its 30 s
deadline (or on daemon shutdown) it sends SIGTERM, then SIGKILL after 2 s
if the child has not exited. The tick does not wait for this cleanup, and
the next pass cannot start until the previous child closes. Direct live
ticks wait at most for the deadline, with no abort grace. Optional settings are `maxPerPass`
(default 4) and `pendingTtlMs` (default 300000).

The bridge counts fresh measured slots once per physical host and enforces
each worker's advertised limit on its own assignments. A worker capped at
zero can share a host with siblings that still have room for work. Measured
workers contribute capacity and receive assignments only while their heartbeat
is within two heartbeat intervals. A stale worker's active claims still
consume host slots until the claims lapse. A fresh heartbeat with a stale
capacity sample still leaves the host's capacity unknown. Legacy nodes without
a capacity sample use their advertised slots as the host bound and follow the
standalone router's heartbeat limit.

The bridge uses the claim that dispatchd already honors, so the pinned
dispatcher needs no change:

1. It holds `queue/dispatchd.tick.lock` without waiting (a running tick wins
   and the pass reports `held: dispatcher-tick-busy`), then `queue/ready.lock`.
   Apply passes keep both locks through reconciliation and router publication;
   a second pass cannot reconcile a staged manifest before its enqueue finishes.
2. Under those locks, it reads the router view and ready rows, checks that no
   `.batched`, `.dispatched`, `.reaping` or `.line` marker and no worktree exists, and writes
   `queue/batches/RQ-BATCH-NODE-<hash>.json` (schema `phantom.node-bridge.v1`)
   bound to the current owner and router-store scope.
   Then it creates `queue/run/<job>.batched` with `O_EXCL` and removes the row
   from `ready.tsv`. dispatchd skips a leased row (`SKIP_BATCHED`). Its
   `LEASE_ORPHANED` sweep keeps a lease whose `RQ-BATCH-` owner has a manifest.
   Restock and the batcher skip leased rows.
3. It enqueues router job `ready:<job>:<attempt>` with the lane cap, the pack
   cap and any `needs` before releasing the locks. It never adds secret values.
4. Each later pass calls `phm node withdraw` for running jobs and for pending
   jobs older than `pendingTtlMs`. Withdraw leaves a live claim alone. It
   finishes a pending or lapsed job with a fresh fencing token, so the old
   holder's `renew` and `complete` fail and no node can pull the job again. Only
   after re-reading the manifest and router view under both locks does the row
   go back to `ready.tsv` and the lease get released. An accepted completion
   keeps its lease and manifest as a tombstone, so the row is never relaunched.

Reconciliation holds a manifest owned by another owner as `hold-owner-mismatch`,
or one with a missing or changed router-store scope as `hold-router-mismatch`;
both preserve the row, lease and manifest without withdrawing or requeueing.

A ready row with a `needs` value other than an array of strings, or a
`data_class` that is not a string own key of `DATA_CLASSES`, stays local with
`needs_invalid` or `data_class_invalid`, respectively. A row whose status or
lane cell carries the dispatcher's `PARKED-` hold marker (either ready.tsv
dialect) stays local with `parked_row`, whatever its requirements spec says —
held work is never offloaded.

A malformed row leaves a later usable copy of the same job eligible for
offload. The first parseable row still determines eligibility for its job ID,
and an earlier parked row blocks later copies. Apply leases the selected row
and recovery restores it when only malformed copies remain.

A five-column row without a requirements spec inherits one from the matching
`(attrs)` envelope in `queue/router-queue.md`, resolved like dispatchd's
`work_market.from_envelope`: the envelope's `preferred_lane`/`lane`/`pool`,
`needs`, `data_class`, `exclusive` and tier or cost bounds replace the lane
cell's defaults, so declared constraints reach the offload decision instead of
the raw lane cell standing in for them — the lane cell is never consulted
once an envelope matches. A spec-less row whose envelope is malformed, or
whose lane cell is not a lane id with no matching envelope, stays local with
`invalid_requirements`; with no matching envelope the lane cell stands.

The bridge does nothing and reports `inert` with one of these reason codes:
`bridge-owner-unset`, `bridge-disabled` (when `--apply` is used without
config), `bridge-config-invalid`, `pool-config-invalid`, `stopped` (`KILL`,
`PAUSE` or `queue/NODE_BRIDGE_OFF`), `queue-absent`, `dispatcher-absent`,
`dispatcher-lease-unsupported` (the installed `~/.ashlr-runs/bin/dispatchd.py`
lacks the lease protocol), `router-unavailable`, `not-pool-primary` or
`owner-not-pool-scope`. The CLI prints a `fix:` line (and a `fix` field with
`--json`) naming the remediation for each code. An apply pass that claims
nothing also reports `held` — `dispatcher-tick-busy`, `ready-lock-busy`,
`lock-timeout`, `lock-helper-unavailable`, `aborted`, `deadline` or
`router-unavailable` — and the same `fix:` line / `fix` field names what
clears it (every held code is transient or environmental; re-running the
pass is always safe). On a pool primary the bridge
goes through the witness (`callPool`). A demoted primary never claims.

Every completed pass — the daemon's off-tick job and each manual run —
also appends one `phantom.node-bridge-pass.v1` row to
`metrics/node-bridge.jsonl` under the runs dir (`$ASHLR_RUNS_DIR` when
absolute, else `~/.ashlr-runs`), written by `recordNodeBridgePass` in
`src/core/drive/nodes/bridge-pass-journal.ts`. The row folds the report
into counts plus bounded per-code tallies of row-refusal reasons and
lease reconcile actions, so the `nodeBridgeBacklogItems` feed in
`src/core/improve/node-bridge-backlog.ts` can turn recurring inert,
held, refusal or lease-hold evidence into improvement-backlog items.
Because the daemon launches the pass on every resident maintenance
tick while `node-bridge.json` exists and every completed pass records
a row, the same feed also reports a configured bridge whose journal
has gone silent past the staleness bound while `daemon.json` proves a
live daemon — passes that stopped launching or stopped being recorded.
The write is best-effort — it never blocks or fails a pass — and the
file compacts itself near 2 MiB, keeping the newest rows.

A row stays local with one of these reasons: `invalid_row`,
`invalid_requirements`, `parked_row`, `data_class_invalid`, `needs_invalid`,
`duplicate_row`, `host_bound_job` (`RQ-FIX-MAIN-`,
`RQ-REL-`, `RQ-DESK-`, `RQ-BATCH-`), `local_claim_present`, `exclusive`,
`local_execution_required` (`codex-local`, `omlx`), `lane_not_remote` (`devin`,
`claude-api`), `data_class_exceeded` (above `internal`, the clearance
work_market gives remote built-ins), `requirement_unverifiable` (`min_tier`,
`max_tier` or `max_cost_class`, which no node reports), `need_not_routable`,
`no_live_node`, `lane_mismatch`, `pack_inert`, `node_pack_unsupported`,
`caps_missing`, `auth_missing` (the row needs `gh` and no capable node reports
working GitHub auth), `slots_unknown` (every eligible node lacks a measured
node or shared host slot budget), `pass_limit` or `no_free_slot`. Free slots are a node's
`slots` minus its running claims and the reservations in the router's placement
plan. The router supplies aggregate counts across owner scopes, including
other owners' workers on the same host. Job and node details stay owner-scoped.
`routingLive` is false when the heartbeat is missing, future, or at least five
minutes old, even if the session lease is still valid. Older views that omit
`routingLive` use session liveness. A waiting router job with no assignment, for example because it needs
local GitHub auth, uses no slot. Older router views without a placement plan
use capability and auth matching to estimate reservations. Nodes with a capacity
sample share one physical host's slots. The bridge uses the lowest advertised or
measured bound across the host, then subtracts its running claims. A fresh host
pressure hold makes every sibling's host budget zero. Samples older than two
heartbeat intervals or dated after the planning time leave the shared budget
unknown unless a fresh hold already establishes zero. Each node's reported free slots are capped by its
host's remaining slots after router reservations. These per-node figures can
refer to the same slots on a shared host. A node without a sample is its own host.

### Capabilities come from a local probe

A worker advertises `codex` or `claude` only when `resolveProviderBinary`
finds the binary in its absolute allowlist (no `PATH` lookup) and the
binary's sign-in check exits 0. See [node runner](NODES.md#reference-runner-security-review-before-installation).
A node without the binary never advertises the lane, so the router never
offers it a job that needs the lane.

Pack caps come from the runner too. At join the worker runs
`<runner> packs`. The runner must exit 0 within 5 s and print
`{"protocol":"phm-node-worker/v1","packs":[...]}`. The worker then advertises
`pack:<name>` for each valid name, up to 16. The reference runner answers
through `phm node run-once packs`. A runner that does not support `packs`, or
that times out or prints anything else, advertises no pack caps. Rows then
report `node_pack_unsupported` instead of being offered. Pack caps are never
read from config.

### Which ready rows map onto remote packs

The runner (`~/.ashlr-runs/bin/node-runner`, `phm-node-worker/v1`) supports
`shell-check`, `omlx-ping` and `codex-file`. `codex-file` is codex exec in a
read-only sandbox.

| Ready row | Remote pack | Status |
| --- | --- | --- |
| Read-only review or research (`RQ-REVIEW-`, `RQ-RESEARCH-`, `RQ-AUDIT-` on a codex lane) | `codex-file` | Routable to nodes that advertise `pack:codex-file` |
| Code-writing rows (all other kinds) | `codex-worktree` | Designed, inert (`pack_inert`) |
| Local-model, exclusive, host-bound or classified above `internal` | none | Always local |

The planned `codex-worktree` pack would make a fresh worktree on the node from
the row's repository at its base commit. It would run codex with the
worktree-write sandbox and no network except the provider, and return only a
bundle reference fenced by the claim token. Publishing would stay with the
primary's publisher. Until that pack is reviewed and a node advertises
`pack:codex-worktree`, `NODE_BRIDGE_WORKTREE_PACK_ENABLED` stays false and
code-writing rows stay local.

The read-only planners resolve a queued job's market lane through the same
`remoteLaneCap` map: `phm nodes plan`, `phm nodes offload` and the fleet
resource plan's machine eligibility count a `codex-personal` job against
`codex`-capable computers and a `claude-*` job against `claude` ones, while a
lane that only runs on this host or on an API key (`codex-local`, `omlx`,
`claude-api`, `devin`, …) never counts a remote node — this computer alone can
take it when it advertises a serving cap. `phm nodes plan` and
`phm nodes offload` also mirror the bridge's row refusals the queue view can
see: a host-bound row (`RQ-FIX-MAIN-`, `RQ-REL-`, `RQ-DESK-`, `RQ-BATCH-`) and
every code-writing row while `NODE_BRIDGE_WORKTREE_PACK_ENABLED` is false are
planned only for this computer, and a read-only row counts a remote computer
only when it advertises the row's `pack:<cap>-file` cap — a lane computer
without the pack is named as the gap, not counted as a taker. Both planners
also leave out a ready row whose job already runs on a computer — a live
claim in the node view, matched on the embedded `ready:<job>:<attempt>`
router id the claim bridge assigns — because placed work is not queued
supply: `phm nodes offload` names it in `stays` as already running, and
`phm nodes plan` neither assigns it again nor counts it unassigned, saying
in `reasons` how many rows it skipped. `unassigned_reasons` groups the
waiting rows by lane *and* reason, so one lane's host-bound, code-writing
and read-only rows each report the count and plain reason that actually
applies to them — `jobs` never counts rows a different `why` explains.
`phm nodes offload`'s `stays` name which "no computer took it" case a
waiting row hit: serving computers' slots are full, computers advertise
the lane's cap but none is ready with a free slot, or no other computer
advertises the cap at all — the last names the `phm node join --caps`
fix for adding one.

## Measured capacity and (node, provider, model) routing

Nodes have no per-node lane configuration. Each node measures itself and reports
how many more agent sessions of each harness it can start now:

```bash
phm node capacity --out ~/.ashlr-runs/metrics/node-capacity.json --json
```

The `--out` write is atomic (mode 0600) and creates missing parent
directories, so the documented path works on a fresh install.

The document (`phantom.node-capacity.v1`) carries `node`, `measured_at`, `cpu`,
`mem_free`, `swap`, `per_harness_footprint`, `agents_runnable_now` and `basis`.
`node` defaults to this host's sanitized hostname — the same id a bare
`phm node join` assigns and the beat sample's `hostId` carries, `.local`
suffix included, so a route plan names the node the registry knows; pass
`--node <id>` to name another. A hostname that cannot form a node id is
refused with that `--node` fix rather than writing a document `phm node route`
would reject.
`--out` writes that bare document; `--json` prints it inside the standard
command envelope (`schemaVersion` and `command` ahead of the document's own
fields), so stdout saved to a file still parses as a capacity document —
`phm node route --capacity` accepts either spelling.
A harness session is the vendor CLI plus every child it spawns (MCP servers,
tool runners), measured with `ps`, or with `pgrep` where `ps` is denied —
`footprint` per process on macOS (`pgrep+footprint`), `/proc/<pid>/status`
VmRSS per process on Linux (`pgrep+proc`; resident memory counts shared pages
in every mapper, so a tree total can exceed its physical footprint —
conservative for admission, never under-counted). A harness-rooted process
spawned beneath a web browser is a browser
helper, not a session — the Claude for Chrome native-messaging host shares the
versioned `claude` binary's kernel name — so a `ps` parent chain through a
browser excludes it; the `pgrep` fallbacks cannot prove ancestry and keep it
counted. macOS reads `vm_stat`, `memory_pressure` and `sysctl`; Linux reads
`/proc/meminfo` (MemAvailable and swap), `/proc/pressure/memory` PSI `some
avg10` — the same bands host admission applies — and `/proc/vmstat` `pswpout`.
Windows has no reader for load average, memory pressure or swap, and
`os.loadavg()`'s `[0,0,0]` stub there is not a measurement: `cpu.load_*`,
`cpu.run_queue_per_core`, `mem_free.pressure_level` and the swap fields stay
null. A platform or file with no reader reports unknown, never normal. Memory
headroom is the memory above memguard's raise line (30% free).
`mem_free.free_bytes` and `mem_free.free_percent` carry one measurement — the
allocatable share (`memory_pressure` on macOS, MemAvailable on Linux) — in
bytes and percent; the document derives bytes from the resolved percent
rather than pairing it with `vm_stat`'s unallocated-page count, which reads
near zero on a healthy Mac.
CPU headroom is 85% of cores minus busy cores. Measured zero CPU headroom
blocks placements even when CPU cost per session is unknown or recorded as zero.
When a harness has incomplete per-process CPU readings, its fallback cost
divides measured host busy cores by the number of live sessions of that same
harness. This bounds the harness's mean CPU cost without assuming that other
harnesses share the load equally.
The runnable count and route planner use CPU headroom and per-session cost
without rounding either to a fixed number of decimal places.
The runnable count and placement planner allow for arithmetic roundoff at
exact CPU fits, so 0.30 cores of headroom can fit three 0.10-core sessions.
Zero CPU or memory headroom reduces reported runnable counts to zero in fleet
totals, even when a capacity document advertises positive counts. Unmeasured
harness counts remain null.
Kernel pressure above normal or swap growth stop placements and reduce
measured runnable counts to zero in fleet totals. Both reads honor direct
measurements and recorded limiter labels. The capacity sample computes and
reports the swapout rate without rounding before applying the growth threshold.
A decrease in the cumulative swap-out counter makes both swap rates and the
growth verdict unknown for that interval. The current sample can supply the
baseline for the next interval.
Without a known stop, a node needs
measured normal pressure and measured memory headroom to accept placements
or contribute runnable counts to fleet totals. Missing memory evidence
produces `node-unmeasured` in the placement plan. A cloud
CLI therefore costs a node only its own measured footprint. A whole-host
backoff only happens when one of those gates is hit. A harness never seen on
the node reports `null` (unknown), never a guess. The previous document supplies swap growth and footprints
learned in the last 7 days.
Routing and fleet runnable totals enforce the seven-day limit at report time,
even when the enclosing capacity snapshot is still fresh. A learned footprint
needs a readable learning timestamp at or before the snapshot that carries it.
Resampling preserves that timestamp and discards learned footprints with
missing or impossible timestamps. Expired or invalid learned evidence cannot
supply a local or borrowed cost, and a runnable count based on it becomes unknown.
A baseline must be strictly older than the current sample to carry its
footprints forward, even if the original learning timestamp predates both.
A measured host-wide stop can still establish zero for a reported count.
Each live session of a harness needs a positive memory reading to refresh its
footprint. A session-tree total below 1 MiB cannot hold a vendor CLI plus its
children — it is a process caught mid-exec, not a session cost — so it is
ignored the same way. A zero RSS total or an implausibly small one leaves that
harness on its eligible learned footprint, or leaves its footprint and runnable
count unknown if no usable measurement exists and no host-wide stop applies.
Other harnesses keep their own measurements, and a capacity file carrying an
implausibly small footprint is not a valid document.
A sample also needs sign of work before it can set a session cost: when every
live session of a harness is a lone process with no children and no measured
CPU, the CLIs were parked at prompts rather than running jobs, so their RSS is
the idle baseline — far below what a working session costs once it spawns
tools and servers. Publishing it would report thousands of runnable sessions,
so the footprint is not refreshed and the harness keeps its learned footprint
or stays unknown, with the reason in `basis.notes`. A session whose CPU reading
is unavailable cannot prove idleness and still publishes its measured cost.

`phm node route` scores each job's feasible placements by learned lane merge
rate per token and per minute, using one or more capacity documents, a
cost/latency file (`[{provider, model, harness, tokensPerJob, minutesPerJob}]`)
and lane outcomes (`{provider: {attempts, merged}}`). Capacity documents can
also arrive as a drop folder: `--capacity-dir <dir>` reads every `*.json` file
in an explicitly named local directory, where a fleet sync lands each node's
`capacity --out` — the flag repeats and mixes with `--capacity`, and every
`*.json` there must be a `phantom.node-capacity.v1` document or the read fails
naming the file. The planner rejects directories with more than 4,096 entries
and accepts at most 256 documents across all directory inputs. It prints a plan only; it
never launches work. Providers passed with `--exhausted` are never routed.
Among placements within 1e-12 of the highest normalized score, the planner
prefers the one that needs fewer bytes of new model weights. For equal loads,
it keeps provider and model order, then prefers the node with fewer jobs
assigned by the current plan. A remaining tie uses node ID order.
When a placement reserves memory to load a local model, later placements on
that node reuse the reservation only for the same provider, model and harness.
Capacity files must record CPU and memory headroom, kernel pressure, and
swap growth using the snapshot schema's types. Use `null` for an unknown
reading. Missing or malformed values in these fields make the file invalid;
the command returns an input error before planning.
Input can contain several snapshots for one node ID. Routing and fleet-wide
runnable totals use the newest plausible timestamp per node, so copying a
snapshot cannot increase capacity and a newer hold takes precedence. A
timestamp more than 60 seconds ahead of report time cannot supersede another
observation. A node with only unusable timestamps reports stale capacity.
Conflicting inputs at the same newest plausible timestamp leave that node's
capacity unknown.
Fleet-wide runnable totals include a node's per-harness count only when the
node also reports usable memory headroom and its own current footprint for
that harness. A measured stop, such as swap growth or zero headroom, still
reduces a reported count to zero. `phm node route` reports those totals in
its own output — `fleet_runnable` in the `phantom.node-route.v1` JSON
envelope and a `fleet runnable now:` line in text, one `harness=count` or
`harness=unknown` entry per adapter — describing capacity right now,
independent of the jobs being planned.
Learned footprints used for totals or placement must come from observations
at or before both the containing snapshot and report time.
For a node without its own harness footprint, routing can borrow measurements
from other nodes whose latest snapshots pass the same freshness check.
A borrowed footprint uses the largest observed memory and CPU costs for the
harness independently. CPU cost stays `null` when no donor measured it.
A node with its own memory footprint but an unknown CPU cost keeps its
memory measurement and uses the largest eligible peer CPU cost, if available.
The placement's `footprint` field identifies the source of the memory cost.
A fresh snapshot can still supply a measured footprint when the node is held
or its memory evidence is incomplete. If no eligible measurement exists, the router reports
`footprint-unmeasured` for that candidate.

An unplaced job's `rejected` counts name why: `provider-not-in-job` and
`model-not-in-job` count cost rows the job's own provider/model lists excluded,
`node-capacity-conflict` marks conflicting current inputs for one node, and
`no-costs`/`no-nodes` mean the inputs held no usable cost rows or node
documents, and the remaining keys (`node-stale`, `node-pressure`, `memory`,
`cpu`, `provider-not-on-node`, ...) count per-node or per-candidate failures.

The outcomes file is optional to maintain by hand: `--outcomes-ledger` derives
the same `{provider: {attempts, merged}}` tallies from
`<runs-dir>/metrics/jobs.jsonl` (default `ASHLR_RUNS_DIR`, then
`~/.ashlr-runs`; `--runs-dir` requires the flag). A job counts as an attempt
only when its merge verdict is known — MERGED or CLOSED — so in-flight and
aborted work never deflates a lane's rate. A standing terminal no-op
excludes the job even if a PR verdict is present. A later launch clears
the no-op, allowing a known verdict to contribute again. A merge recorded as reverted
counts as an attempt but not as a held merge; an absent ledger means no
recorded outcomes, while an unreadable one refuses the route. Explicit `--outcomes`
entries with positive integer attempts and a merge count from zero through
the attempt count win per provider. Empty or invalid entries fall back to the
provider's ledger tally. The JSON plan reports ledger state, truncation, the
authority join's `authority_state` and provider count under `outcomes_ledger`;
text names `authority=<state>` beside the ledger line and adds an authority
coverage note whenever the join is not fully `read`, since merge rates may
then count unrecorded reverts as held.

A lane with no recorded attempts or invalid outcome counts ranks with the
neutral 0.5 prior. Its placement reports `mergeRate`, `mergesPerMTok` and
`mergesPerHour` as `null` in JSON and `unknown` in text. With at least one
recorded attempt, these fields show smoothed estimates, including when all
recorded attempts failed to merge.

## Contributor fleet (planned)

`phm node contributor [join|status|leave] [--json]` is the planned surface for
enrolling outside machines in a public, open compute fleet — the enrollment
contract in
[the open-fleet strategy](strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md).
No public broker is deployed, so the command is a plan, not a service:

- bare `phm node contributor` prints the plan — broker status (`not-deployed`),
  the revocable-grant enrollment contract, the public-only data boundary,
  contributor custody rules, the three tiers (guest, verified-community,
  enrolled-team) and the verbs once the broker ships. `--json` emits the same
  plan as one object with `dryRun:true` and `executable:false`.
- `join` cannot enroll today: it exits 1 with `unavailable` and names the
  contribution paths that work now.
- `status` and `leave` answer truthfully — `enrolled:false` and
  `left:false`/`no-contributor-session` — so scripts never mistake the stub
  for a live enrollment. Both also report `localNodes`: this machine's own
  records in the local standalone registry (`~/.ashlr/nodes`, the compute
  path that works today) — each joined node's owners, advertised
  lanes, session state and the admission truth `phm node status` carries:
  `routingLive` applies the router's heartbeat-freshness rule (a session kept
  alive only by claim renewals reads live but routes nothing), `openJobs`
  counts the routable unfenced jobs in the node's scopes — the same `open`
  `beat` and `pull` report — `running` counts the jobs whose claims the node
  still holds live, the same actionable-claim count `phm node status` reports
  as `routerSlots.running`, so work in flight reads apart from the `openJobs`
  still waiting — `fenced` carries the fenced complement beside `openJobs`
  (the same `{ jobs, caps, auth, declined, capsNeeded, capsLanePlan?, capsVersion? }`
  breakdown an empty `pull` reports, present only when at least one job waits
  behind a cap,
  auth or decline fence, so `openJobs: 0` beside it names a fenced queue
  while `openJobs: 0` without it reads an empty queue) — and `usage`,
  `slots`, `slotsBound`, `held` and `auth` appear
  only when a join or beat recorded them, so an unmeasured node stays unknown
  rather than reading as an all-clear. `usage` is the live load the node last
  self-reported on a heartbeat, in permille (0-1000) — the same `usage`
  `phm node status`/`list` report and the router's placement load seeds with
  beside the claim load `running` counts, so a node advertising heavy
  background load reads why it wins less work even with `openJobs` waiting.
  `slots` is the effective admission
  bound (the join `--slots` capped by the latest capacity sample, so a
  measured hold reports 0) while `slotsBound` is the durable `--slots` the
  join or last rejoin advertised — the same pair `NodeView` carries, so a
  consumer can tell a hold-zeroed node from one that advertised zero and
  read the bound a rejoin restores. `unverifiedCaps` carries the same live
  file-presence verdict `phm node status` prints as `unverified-caps=` —
  advertised agent-CLI lanes with no binary at the checked install paths —
  so a node advertising `aider` it does not have reads as unverified here
  too; the field is absent when the probe finds no misses. `signedOutLanes`
  carries the sign-in half of the same honesty check: advertised lanes
  (`codex`, `claude`, or a provider pack cap like `pack:codex-file`) whose
  provider's current sign-in probe reads `signed-out` — the provider CLI's
  own refusal — so a node that joined while codex was signed in and has
  since signed out names the lanes jobs requiring them still route to but
  the provider can no longer serve. The caps stay advertised — the fix is
  the provider's own login (`codex login`, `claude auth login`), not a
  re-join — and the field is absent when every provider lane's sign-in
  reads `ok`, `unknown` or was never probed: a check that could not
  complete is never a verdict. `capSuggestions` carries the same
  spelling check the join reply's `capSuggestions` runs — a map from each
  advertised cap that near-misses a known lane spelling to the likely one
  (`claudee` -> `claude`) — re-derived on every read from the advertised
  names alone (no machine probe), so a `--caps` typo keeps flagging on the
  standing surfaces the way `unverifiedCaps`/`signedOutLanes` keep flagging
  their checks: `phm node status`/`list` print it as `cap-suggest=`, `phm
  nodes` as a `cap suggestions` row tag (peers included — the check needs
  no probe), `phm nodes doctor` as a non-blocking caveat, and this field on
  `localNodes` rows here. The field is absent when nothing suggests — exact
  known spellings, `phm-<version>` stamps, short prefixes, custom names and
  ambiguous near-ties never appear — and it is advice, never a gap: a job
  requiring the corrected name will not route to the node, and the fix is a
  re-join `--caps` naming it. `phmVersion` carries the `phm-<version>`
  build the node advertised at join — the cap `lanes` filters out as
  observation metadata — and `drift` reads that frozen cap against the
  running build the `phm` verdict reports: present only for a confirmed
  different build (`behind`/`ahead`), the same join-time drift `phm node
  status` annotates `phm=<status>` and `phm node self-update` plans a
  rejoin for, which the `phm` verdict's own `drift` cannot see because
  that compares the running build to the checkout or published release,
  never the join-time cap. A node with no version cap or no comparable
  running target attaches neither field — absence of data is not drift.
  `recovery` names
  the command that restores a node's routing when its record needs one — the
  profile-restoring `join --watch` rejoin for an expired session, unioned with
  the `capsNeeded` the row's own `fenced` block reports so the one command also
  picks the fenced work back up (the same rejoin `phm node status`/`list`
  prints), the
  keep-alive `beat --watch` for a live session whose heartbeat went stale —
  the same fixes `phm node status` prints, and absent on a routing-live node.
  `pull` names the claim command on a node the router's own plan assigns work
  to on this read — `phm node pull --node <nodeId> --session <session>`, the
  command that returns the routed job rather than an empty answer — present
  only then, the claim counterpart to `recovery`'s restore and `leave`'s
  retire, and absent on a live node the plan passes over.
  `localLaneState` carries the local-model lane staleness verdict `phm node
  lanes` prints per node: caps are join-time state, so a node that advertised
  omlx lanes keeps them after `local-lanes.json` changed, was removed or the
  plan backed off — the record still claims compute the current plan no
  longer produces. Present only for the actionable verdicts — `differs` (the
  plan produces a different local-cap set) and `stale` (the plan produces
  none while the node still advertises) — so a node whose advertised local
  caps match the plan, carry none on either side, or whose session is expired
  attaches nothing: an expired session's `recovery` re-join refreshes caps
  regardless. `current`, a passing `transient` memory-pressure/telemetry hold
  and a probe that could not run all stay absent — unknown is never a guessed
  stale lane. `localLaneEndpoint` carries the liveness half of the same
  honesty check: caps are join-time state but the oMLX endpoint is machine
  state, so a node that advertised local-model caps keeps them after
  `omlx serve` stops (or was never started) — including under a `transient`
  hold that correctly keeps the advertised set and a plan that still
  matches — while jobs requiring those caps route to it and fail at run
  time. Present only as `down`, the proven verdict (the loopback
  `/v1/models` read refused — nothing listening): `up` serves, `unknown`
  is a check that could not complete and an unprobed read marks nothing,
  so an absent field reads "no proven-down endpoint", never a guessed
  verdict either way. Session-live nodes advertising a local-model cap are
  the only rows checked — the same live-session skip `localLaneState`
  applies — and the probe is the same `probeOmlxEndpoint` GET `phm node
  lanes`, the join reply and the `localLanes.endpoint` field pay, run once
  per status and reused from the lane reply when the plan advertised so
  one read never pays it twice. The field is `[]`
  when the machine holds none and `null` when the registry cannot be
  reported — a pool-configured Mac keeps its nodes on the primary's witness,
  and a corrupt or unreadable store stays unknown rather than claiming "no
  nodes". `status` also reports `nodePool`: `true` only when this machine is
  configured into the team node pool (`node-pool/config.json` under the
  Phantom home — the same `hasNodePool` check `phm node` delegates on), so a
  `localNodes: null` beside it reads as the known pool state — this store is
  not the authority — rather than the unreadable-store unknown an absent
  field keeps. The field is absent on every non-pool machine (the
  configuration check is definitive, so absence is a verified negative) and
  when the pool module cannot load; text mode adds a clause naming the pool
  path and swaps the footer's standalone `join --watch` offer — refused on a
  pool Mac — for the pool verbs (`phm node join --json`, `phm node worker`).
  `status` also reports `installedClis`: the community agent CLIs
  installed on this machine that `phm node join --caps` could advertise —
  the same file-presence list the join reply names — so a contributor
  previews what compute the machine could offer before the mutating join.
  File presence only: installed is never signed in, and the list is `[]`
  when no community CLI resolves at the checked install paths. Beside a
  non-empty `installedClis`, `status` also reports `capsHint`: the
  `--caps` value that keeps this machine's current advertisement while
  adding those CLIs — the joined nodes' advertised lanes minus the
  plan-owned local-model caps the join re-derives, or the lanes a bare
  join auto-detects when the registry proves no joined node, unioned
  with `installedClis` and sorted — the same field name and meaning the
  join reply's `capsHint` carries, so a `--caps` paste cannot silently
  drop a lane the way naming only the CLIs would. The field is absent
  when no community CLI is installed or the registry cannot be reported
  (`localNodes` null — the keep-set stays unknown, never guessed). `status` also
  reports `runtime`: this machine's Node.js verdict — `{version, supported}`
  where `supported` is the same stable `>=22.15.0` floor package.json's
  engines declares and `phm node join` refuses below, so an all-green
  readiness read on an older runtime still names the upgrade before the
  first mutating step (`npm ci`, the test suites and the join itself all
  assume the floor). Unlike the spawn probes it needs no check at all —
  `process.version` is the running runtime — so the field is always present
  on `status` and never `unknown`, and join and leave never read it.
  `status` also reports `phm`: this build's own version and its drift
  against the phantom checkout's declared package.json version —
  `{running, checkout, drift}` where `running` is the build's version
  verbatim (null when it cannot name itself), `checkout` is the resolved
  checkout's declared version (null outside a checkout, on an unreadable
  or versionless package.json, or when the checkout probe could not
  report) and `drift` is the same `current`/`behind`/`ahead`/`unreported`/
  `unknown` vocabulary `phm node self-update` reports — `unreported` when
  this build names no version, `unknown` when no comparable checkout
  target exists or either spelling fails the release pattern, never a
  fabricated `current`. When no checkout version exists to compare —
  exactly the first-run shape of a global `npm install -g
  @ashlr/phantom` on a machine that has not cloned — the verdict pays one
  bounded registry read and adds `published` (the latest @ashlr/phantom
  release on registry.npmjs.org, the same packument `phm update` reads;
  null when it cannot resolve one) and `publishedDrift` (this build's
  `current`/`behind`/`ahead`/`unreported`/`unknown` against it), so a
  stale global install still gets its freshness verdict; a resolved
  checkout version never pays the read and both fields stay absent. The
  read exists because an outside contributor
  installs `@ashlr/phantom` once while the docs they follow track master:
  a stale global install passes every other probe and still lacks
  commands the docs name, so `behind` — on either drift leg — names the
  reinstall fix in text mode (`npm run dev` inside the clone when a
  checkout exists, `npm install -g @ashlr/phantom` when only the
  published release could be compared). `status` also
  reports `git`: this machine's git verdict — the one tool every contribution
  path shares, since the documented flow starts at `git clone` and the
  pull-request path needs branch, commit and push, yet the sign-in and CLI
  probes can all pass on a machine with no git. `ok` means `git --version`
  ran clean (or an installed binary resolved at an allowlisted path when
  PATH found none), `missing` means no git binary resolved anywhere checked
  — install git before any code path works — and `unknown` means the check
  itself could not complete, never a verdict either way. This probe spawns
  on `status` only. `status` also
  reports `gitIdentity`: this machine's git author-identity verdict —
  whether `git config --get` resolves `user.name` and `user.email` to
  non-empty values across whatever scopes apply, the identity `git commit`
  needs that clone, branch and push never check. Every other probe can pass
  on a machine whose first commit dies at "Author identity unknown" (where
  git's auto-detect cannot guess) or authors an auto-detected `user@host`
  ident GitHub cannot attribute to the contributor's account. `ok` means
  both keys resolved non-empty — explicit identity, correctly attributed
  commits; `missing` means git completed both reads with either unset or
  empty — an empty `user.name ""` shadows the global value and git still
  refuses the commit — and the fix is `git config --global user.name` and
  `git config --global user.email` once, or the `GIT_AUTHOR_*`/
  `GIT_COMMITTER_*` env pairs; `unknown` means the check could not
  complete — no git binary resolved, a spawn failure or a config read git
  itself rejected — never a verdict either way. Only presence decides the
  verdict: the name and email values never leave the probe. This probe too
  spawns on `status` only; `join` and `leave` never touch it. `status` also
  reports `gitSigning`: this machine's commit-signing verdict — whether
  the first `git commit` can produce the signature `commit.gpgsign`
  demands, the second first-commit prerequisite the identity read does
  not cover. Every other probe can pass on a machine whose effective
  `commit.gpgsign=true` — common on security-conscious setups — points at
  a signing program or key that is not there, and the commit then dies
  inside gpg or ssh-keygen after clone, branch, install and every presence
  probe passed (the same defect class this repository's own safe-git
  wrappers disable `commit.gpgsign` against). `git config --bool --get
  commit.gpgsign` gates the read: unset or false needs no signature, so
  `ok`; when true, `gpg.format` picks the stack — openpgp (the unset
  default) and x509 resolve `gpg.<format>.program` (with `gpg.program`
  the openpgp legacy synonym) and prove it with `--version`, openpgp then
  lists secret keys (`--batch --with-colons --list-secret-keys`, scoped
  to `user.signingkey` when set — a `sec` line proves a usable key, gpg's
  exit 2 proves the configured pattern matched none), while x509's gpgsm
  keyring stays unprobed so a running program reports `unknown` rather
  than a guessed pass; ssh resolves `gpg.ssh.program` (a custom program
  stays `unknown`) then `user.signingkey` — a `key::`/raw spec or an
  unset key with `gpg.ssh.defaultKeyCommand` set stays `unknown` since
  the agent-held or command-produced key cannot be listed, unset with
  neither is the provable `missing`, and an absolute path value is proven
  by `ssh-keygen -l -f`, the same spawn proving the tool and reading the
  key. `ok` means signing is not required or was proven to work;
  `missing` means a needed piece is provably absent — the configured
  program does not resolve, the keyring holds no usable secret key, ssh
  signing has neither `user.signingkey` nor `gpg.ssh.defaultKeyCommand`,
  or the signingkey path does not exist — and the fix is repairing
  `user.signingkey`/`gpg.format` or the key itself, or
  `git config --global commit.gpgsign false`, since Phantom pull
  requests do not require signed commits; `unknown` means the check could
  not complete or cannot prove either way — never a verdict either way.
  Program spawns fall back to the allowlisted install paths on ENOENT
  exactly like the git reads, since a PATH-stripped agent session does
  not mean the program is absent; the signingkey value is only ever a
  spawn argument and never reaches the report, the same discipline
  `gitIdentity` keeps for the identity values. This probe too spawns on
  `status` only; `join` and `leave` never touch it. `status` also
  reports `npm`: this machine's package-manager verdict — whether
  `npm --version` runs, the check every post-clone step shares since `npm
  ci`/`npm run install:worktree` install the checkout's dependencies and
  `npm run dev`, `npm test`, `npm run build` and the documented `npx tsx`
  spelling all need it. `runtime` proves only the Node.js floor: a Node
  install without npm — a distro `nodejs` package, a stripped container
  image, a broken global prefix — passes it and still dead-ends at the
  first `npm ci`. `ok` means `npm --version` ran clean (or an installed
  shim resolved at an allowlisted path when PATH found none — on Windows
  the `npm.cmd`/`npm.exe` spellings too, since spawnSync does not consult
  PATHEXT and the bare name spawns through the shell there), `missing`
  means no npm resolved anywhere checked — install npm with Node.js
  before any mutating step — and `unknown` means the check itself could
  not complete, never a verdict either way. npx ships inside npm, so the
  one verdict covers both. This probe too spawns on `status` only; `join`
  and `leave` never touch it. `status` also reports `pnpm`: this
  machine's pnpm verdict — whether `pnpm --version` runs, the check the
  documented parallel-worktree install shares since `npm run
  install:worktree` shells out to `pnpm install --frozen-lockfile`
  against a shared store and `scripts/worktree-install.mjs` refuses
  outright — "Install pnpm 10.28.2 before preparing worktree dependencies"
  — when no pnpm resolves. `npm ci` needs no pnpm, so the verdict is
  advisory: `ok` means `pnpm --version` ran clean (or an installed shim
  resolved at an allowlisted path when PATH found none — on Windows the
  `pnpm.cmd`/`pnpm.exe` spellings too, since spawnSync does not consult
  PATHEXT and the bare name spawns through the shell there), `missing`
  means no pnpm resolved anywhere checked — install pnpm 10.28.2 before
  `npm run install:worktree`, not `npm ci` — and `unknown` means the
  check itself could not complete, never a verdict either way. The same
  spawn's stdout also feeds `pnpmVersion` — `{version, pinned,
  supported}` emitted only beside a `pnpm` `ok` whose output parsed —
  where `supported` mirrors `install:worktree`'s own exact
  `pnpm --version` compare against the pin: a parsed release that is
  not the pin (an older 10.x, a 9.x, a wrapper's extra output) reads
  `supported:false` and text names the `npm install -g pnpm@10.28.2`
  fix, since `pnpm: 'ok'` alone would read as ready for a path that
  refuses it. Both stay advisory: the pinned-version check remains
  `install:worktree`'s own and neither verdict gates `nextStep`.
  This probe too spawns on `status` only; `join` and `leave` never touch
  it. `status` also reports `npmRegistry`: this
  machine's npm-registry route verdict — whether the configured registry
  answers `npm ping`, the route `npm ci`, `npm install -g` and every
  `npx`/`npm exec` fetch share. Every other status probe is local —
  binary presence, config reads, file stats — and the one network read
  that does exist, `ghFork`'s `gh api` pair, runs only on a working gh
  sign-in and hits api.github.com, a host a contributor can do without:
  `npm ci` is the documented flow's first step that talks to the npm
  registry, and a machine behind a captive portal, a DNS failure, a proxy
  that refuses the registry or an SSL-inspection middlebox passes every
  tool check and still dies there — or at `npm install -g
  @ashlr/phantom`, the install path a contributor with no clone takes
  first. The ping runs with no `--registry` override, so project and
  user `.npmrc`, `npm_config_registry` and npm's proxy/cert config
  resolve the same endpoint the install would — a registry mirror reads
  the verdict the install would get, and the registry URL itself never
  leaves the probe. `ok` means `npm ping` completed against that
  endpoint; `unreachable` means npm ran the ping to a completed
  network- or TLS-class failure — the errno codes (`ENOTFOUND`,
  `ECONNREFUSED`, `ETIMEDOUT`, the certificate-verification family)
  `npm ci` fails on identically; `unknown` means the check could not
  complete a verdict — no npm binary resolved, a spawn failure or
  killed/timed-out probe, an HTTP-status answer (the registry or a
  middlebox responded, so the route is unproven either way — a 404 on
  `/-/ping` says nothing about whether packument and tarball fetches
  work), or an unparseable reply — never a verdict either way. This
  probe too spawns on `status` only; `join` and `leave` never touch it.
  `status` also reports `githubGit`: this machine's github.com git-route
  verdict — whether an unauthenticated `GET
  <repo>.git/info/refs?service=git-upload-pack`, the exact front-door
  request every https `git clone`, `git fetch`/`git pull` and `git push`
  issues first, comes back 2xx carrying the smart-HTTP service
  advertisement — the `# service=git-upload-pack` pkt-line git itself
  parses. github.com:443 is the host the documented flow's first
  mutating step — the clone — and every fetch/push round-trip share, a
  different host the api.github.com verdict does not cover (a network
  can route the two independently: proxies and DNS filters routinely
  allow one and refuse the other), and every other verdict passes
  without it: git proves the binary runs, the checkout proves a tree
  exists, `forkRemote` and `pushAuth` prove a push target and credential
  — none proves the host the clone and the fetch/push round-trips reach
  answers at all, so a machine behind a portal, DNS failure, proxy
  refusal or SSL-inspection middlebox passes every tool check and still
  dies at `git clone` (or at `git push`/`git fetch` inside an existing
  checkout). `ok` means the body opened with the protocol-mandated
  service announcement — only the advertisement head is read, so a
  metered link never pays the full ref listing; `unreachable` means the
  fetch failed on a completed network- or TLS-class error — the errno
  family (`ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`, the
  certificate-verification set an SSL-inspection middlebox trips,
  undici's connect-timeout spelling) `git clone` dies on identically;
  `unknown` means the check could not complete a verdict — the probe's
  own 10 s timeout, a non-2xx answer or a body without the
  advertisement (something answered, but not provably the git endpoint
  — the route unproven either way, the same verdict an HTTP-status
  answer earns `npmRegistry`), a non-errno fetch failure or a throwing
  probe — never a verdict either way. The verdict covers the documented
  https route only: an ssh remote speaks github.com:22, a different
  route this check does not measure. The request is unauthenticated
  and only the verdict is reported; no credential leaves the probe.
  This probe too fetches on `status` only; `join` and `leave` never
  touch it.
  `status` also reports `githubApi`: this machine's api.github.com route
  verdict — whether an unauthenticated `GET /rate_limit` comes back
  carrying GitHub's `X-GitHub-Request-Id`, the edge's own stamp on every
  API answer. api.github.com is the host `phm fleet supply
  --contributor`'s anonymous issue/PR reads and every `gh api` call —
  `ghAuth`'s own verification, `ghFork`'s fork read, `gh pr create` —
  share, and no other verdict reaches it: the githubGit verdict's
  github.com route (clone, fetch, push) covers a different host a
  network can route independently, the npm-registry verdict covers
  registry.npmjs.org,
  and `ghFork`'s api read runs only behind a working gh sign-in — so a
  contributor without gh, or a signed-in gh whose api read failed into
  `unknown`, had no signal naming the host the supply scan needs
  regardless of gh. `ok` means the response carried the stamp at any
  HTTP status — a 403 rate-limit or 404 still proves the route the real
  reads share works; `unreachable` means the fetch failed on a completed
  network- or TLS-class error — the errno family (`ENOTFOUND`,
  `ECONNREFUSED`, `ETIMEDOUT`, the certificate-verification set an
  SSL-inspection middlebox trips, undici's connect-timeout spelling)
  the supply scan's fetch and `gh api` die on identically; `unknown`
  means the check could not complete a verdict — the probe's own 10 s
  timeout, a response without the stamp (something answered, but not
  provably GitHub — the route unproven either way, the same verdict an
  HTTP-status answer earns `npmRegistry`), a non-errno fetch failure or
  a throwing probe — never a verdict either way. The request is
  unauthenticated and only the verdict is reported; no credential or
  handle leaves the probe. This probe too fetches on `status` only;
  `join` and `leave` never touch it.
  `status` also
  reports `ghAuth`: this machine's GitHub CLI verdict — the same
  `gh auth status --json hosts` check `phm node join` prints as `ghAuth`,
  widened with the absence state `providerSignIn` already reports. `ok`
  means `gh repo fork`, `gh pr create` and the supply scan's authenticated
  fallback are ready, `missing` means gh proved no usable login — no
  configured account, or every failed check a dead credential
  (`gh auth login` is the one-time fix) — `absent` means no gh binary
  resolved on PATH or at the checked install paths — install gh, then
  `gh auth login` — and `unknown` means the check itself could not
  complete — a resolved gh whose probe failed, a killed or timed-out read,
  or a per-account failure that proves nothing about the sign-in such as
  an unreachable api.github.com — never a verdict either way.
  The probe spawns on `status` only; `join` and `leave` never touch it.
  `status` also reports `ghFork` — only when `ghAuth` reads `ok`, since
  `gh api` can answer nothing under any other gh verdict: whether the
  signed-in GitHub account already holds the fork of `ashlrai/phantom`
  that the documented `gh repo fork ashlrai/phantom --clone=false` step
  creates, the artifact `git remote add fork`, `git push fork` and
  `gh pr create` all need. Every other probe can pass on an account that
  never ran the fork step — git, git-identity, gh sign-in, provider
  sign-ins, runtime, the checkout and its deps all verify tools and
  trees, not the tracker-side precondition the pull-request path ends at
  — so the fork gets its own read: `gh api user` resolves the signed-in
  login (which never leaves the probe — only the verdict is reported, so
  no handle reaches the output) and `gh api repos/<login>/phantom`
  answers through the repo document. `present` means the document proves
  `fork:true` with `parent` the canonical repository — case-insensitive,
  since GitHub repository names are; `absent` means the check completed
  with no usable fork visible to this sign-in — gh's 404 on the
  documented fork name, or a repo by that name that is not that fork (a
  private fork a narrower token cannot see lands here too, and the flow
  needs repo scope regardless); `unknown` means the check could not
  complete — an unparseable or refused api read, a fork whose parent
  cannot be proven — never a verdict either way. On every gh verdict
  other than `ok` the field stays absent rather than claiming a check
  that never ran. This probe too spawns on `status` only; `join` and
  `leave` never touch it. `status` also reports `providerSignIn`: this machine's
  codex/claude sign-in verdicts — the same exit-code-only probe a bare
  `phm node join` runs to auto-advertise provider lanes, projected per
  provider. Where the join reply's `providerSignIn` lists only the providers
  needing a fix — `signed-out`, `unknown`, and `absent` for a provider the
  advertisement does not claim (a claimed provider's missing binary stays
  with `unverifiedCaps`) — status's map covers every probed provider: `ok` means the
  CLI signed in and a bare join advertises its lane, `signed-out` is the
  CLI's own refusal (`codex login` / `claude auth login` is the fix),
  `unknown` means the check could not complete — never a verdict — and
  `absent` means no allowlisted binary exists, so there is no lane to
  advertise. This probe too spawns on `status` only. `status` also reports
  `checkout`: whether the working directory the command ran from sits inside
  a phantom clone — `{present, root}` where `root` names the resolved
  checkout (an absolute path on this machine) or stays null when the
  ancestor walk found none. It is the same `phantomCheckoutRoot` walk
  `phm fleet supply --contributor` anchors its checkout-local sources
  (ROADMAP.md, TODO comments) to, so the verdict answers "would those
  sources resolve from here" exactly — present inside a clone or worktree,
  absent from the home directory or a foreign repository, where text mode
  names the `git clone` fix since every "works today" code path runs inside
  the clone. A present verdict also carries `deps`, the checkout's
  dependency-install state — the last prerequisite the documented flow
  needs before `npm test`, `npm run dev`, `npx tsx` or
  `node scripts/verify-changed.mjs` can run, and the one every other probe can
  pass without: a fresh clone has git, gh, npm, sign-ins and a checkout
  verdict yet still dead-ends at the first test run until `npm ci`
  completes. `installed` means a recognized install marker sits inside the
  checkout's `node_modules` — npm's `.package-lock.json`, pnpm's
  `.modules.yaml` or yarn's `.yarn-integrity`, the markers `npm ci` and
  `npm run install:worktree` leave — and the package manager's lockfile at
  the checkout root (`package-lock.json`, `pnpm-lock.yaml` or
  `yarn.lock`) is not newer than that marker, `stale` means the lockfile
  postdates the marker — a `git pull` or rebase onto `origin/master` moved
  the manifest past what `node_modules` holds, the state where every other
  probe stays green and `npm test` still dies on packages the lockfile
  moved past — `missing` means no `node_modules`
  exists at the checkout root at all, and `unknown` means `node_modules`
  exists but no recognized marker proves an install finished — a partial
  or foreign install the check cannot vouch for, never a guessed verdict.
  An absent or unreadable lockfile cannot prove staleness, so it degrades
  to `installed`, never a guessed `stale`.
  `deps` is absent on an absent checkout (nothing to install into) and
  when the producing probe never computed it. The whole field is `null`
  when the probe cannot report — unknown stays unknown — and join and
  leave never run it. `status` also reports `disk`: free space on the
  filesystem holding this machine's home directory — `{freeBytes,
  verdict}` where `freeBytes` is the statfs reading verbatim (null when
  the measurement could not run — the same statfs-of-home reader `phm
  node capacity` and `phm nodes doctor` pay) and `verdict` is `ok` at or
  above the 20 GB floor the node pool's capacity admission holds jobs
  under (`capacity.ts`'s `disk-pressure` bound), `low` below it and
  `unknown` when unmeasured — a negative or non-finite reading degrades
  to unknown rather than echoing a number that is not a measurement.
  Every other probe can pass on a nearly-full disk — git, gh, sign-ins,
  runtime, the checkout and its deps all verify tools and trees, not the
  room the clone, `node_modules`, npm's cache and test artifacts need —
  so an all-green status on a disk under the floor still dead-ends at
  `npm ci` or a clone with ENOSPC, and a joined node would hold
  `disk-pressure` on its next capacity sample anyway; `low` names the
  free-space fix in text. The field is always present on `status` and
  join and leave never run the probe. `status` also reports `memory`:
  the platform memory-headroom reading — `{freePercent, pressureLevel,
  verdict}` where `freePercent` is the allocatable share the OS reports
  (macOS unallocated-plus-speculative, Linux MemAvailable, Windows
  AvailableMBytes — the same `readPlatformHostHeadroom` reader `phm node
  capacity`'s memory leg pays), `pressureLevel` the held level verbatim
  and `verdict` is `ok` at pressure level 1, `pressure` at the held
  levels 2 and 4 and `unknown` when telemetry cannot be read — a
  platform with no reader included, and a reading that fails validation
  degrades to unknown rather than echoing a number that is not a
  measurement. The floor is the pool's own `assessHostHeadroom` check —
  the same admission `assessNodeCapacity` pays before advertising slots —
  so `pressure` names exactly what a joined node would hold
  `memory-pressure` under on its next capacity sample. Every other probe
  can pass on a thrashing machine — git, gh, sign-ins, runtime, the
  checkout and its deps all verify tools and trees, not headroom — so an
  all-green status under memory pressure still dead-ends at `npm ci`, a
  test run or `verify-changed.mjs` with slow or killed processes;
  `pressure` names the close-apps fix in text. The field is always
  present on `status` and join and leave never run the probe. `status`
  also reports `nextStep`:
  the single highest-priority missing prerequisite the same verdicts
  imply, in the order the documented fork pull-request path hits them —
  the runtime floor, git, npm, the github.com route, the checkout's presence, repo access and source tree,
  the npm-registry route, the checkout's deps, the api.github.com route, gh sign-in,
  the gh credential's repo scope, the fork, the upstream remote, the fork remote, push auth, git identity, commit signing, origin sync, memory, disk and phm drift — checkout drift first, then
  the published-release fallback when no checkout target exists — as one
  fix string, or `null`
  when no reported verdict names a blocker. Only a positive `missing`,
  `absent`, `low`, `unreachable`, `pressure` or `behind` verdict blocks; an `unknown` or unreported
  field never produces a step, since a check that could not run is not a
  defect to fix, and text mode prints it as a `Next:` clause only when a
  blocker exists. It is a status-only derivation — join and leave never
  compute it, so the field stays absent on those replies. Every verb's
  `localLanes`: this machine's local-model lane verdict — the sign-in-free
  compute path `local-lanes.json` opts into, projected from the same probe
  `phm node lanes` runs, so a contributor with no provider sign-in still
  sees whether the machine could serve local models. `advertised` means the
  plan produces omlx caps (`model`, `slots` and `caps` named, plus
  `endpoint` — the same loopback check join pays, so `down` means no
  `omlx serve` is listening and the caps cannot serve jobs yet — and `cli`,
  the oMLX binary verdict the proven-down fix reads: `missing` upgrades it
  to install-then-serve); `held`
  means the file enables lanes but the plan backs off, carrying the plan's
  own reason; `available` means no config exists on a supported machine
  and `init` names `phm node lanes --init`, the one command that writes the
  starter; `disabled` means a present file sets `enabled:false`; `invalid`
  means the file does not parse (`error` and `fix` name the repair);
  `unsupported` means the platform cannot run oMLX; and `unknown` means
  the plan produced no verdict — the field is `null` when the probe itself
  cannot run, never a guessed state. The read is a local file plus
  `os.totalmem`; it touches the network only when the plan advertises
  caps, and `join`/`leave` never run it. Every verb's
  `--json` answer carries `plan`
  than reading as an all-clear. A node advertising no work lanes says so in
  text — only jobs with no `--requires` can route to it, the same verdict
  `join`'s reply gives. The field is `[]` when the machine holds
  store stays unknown rather than claiming "no nodes". `leave` adds one
  clause status does not: the contributor fleet and the standalone registry
  are separate enrollments, so when local nodes exist its text names them as
  nodes this leave does not touch, with the `phm node leave --node <id>
  --session <n>` that retires one — "stop contributing" never silently
  leaves a live local node behind. Every verb's `--json`
  (`phm node contributor --json`), the command whose `today` list names the
  contribution paths that work now, `workDiscovery`
  (`phm fleet supply --contributor --json`), the read-only command that lists
  the open starter issues an outside contributor can pick up, `readiness`
  (`phm node contributor status --json`), the read-only command that reports
  this machine's contributor-readiness verdicts and `nextStep`, `nodeJoin`
  (`phm node join --owner <scope> --watch`), the works-today compute
  enrollment — this machine joins the standalone node registry it creates
  itself and keeps the session live; single-host, credentials never pooled,
  the team pool staying by invitation — and
  `guide`/`guideUrl` — the contribution-flow walkthrough's repo-relative path
  (docs/CONTRIBUTE-WITH-AN-AGENT.md) and its fetchable URL on the default
  branch, the same `guide`/`guideUrl` pairing the `phm node join` reply and
  the contributor supply report carry, so a `--json` consumer resolves the
  walkthrough without knowing which `today` entry it is — and the supply
  report itself answers with the same `readiness` and `nodeJoin` pointers
  (its JSON fields and its text footer name both commands), so the
  work-discovery surface a contributor lands on names the readiness read
  and the works-today compute join beside the work list. The plan's own
  `--json` output carries `workDiscovery`, `readiness`, `nodeJoin` and `guide`/`guideUrl` too — the bare plan is the first
  surface a contributor lands on (`phm node join`'s `contributorFleet.command`
  names it), and its text mode already prints the same doc path through the
  `today` list — so "where is the
  work", "is my machine ready", "how does it offer compute" and "which doc
  walks the flow" are runnable
  fields on every
  contributor surface, not only inside a
  doc path's description. A scripted first run never dead-ends on "not
  deployed".

What works today for an outside machine: a zero-setup first change
([first verified change](../examples/first-verified-change/README.md) — Node
and Git only, no account), code through a fork pull request
([contribute with an agent](CONTRIBUTE-WITH-AN-AGENT.md) — its
`phm fleet supply --contributor` lists the open starter work to pick from),
this machine as a local node ([add a computer](add-a-computer.md)), a measured
local model on a small Mac ([OMLX](OMLX-SMALL-MACS.md)), the multi-Mac team
pool by invitation ([NODES](NODES.md)), and the
[community feedback loop](COMMUNITY.md) — reports labelled `agent-ready`,
`good first issue` or `help wanted` are the pickable work
`phm fleet supply --contributor` lists. None of those pool credentials or
share a queue across trust boundaries.

## Limits

State is a private local directory (`~/.ashlr/nodes`, or `$ASHLR_HOME/nodes`)
shared by processes on one host; see [the store notes](../src/core/drive/nodes/README.md)
for the single-host guarantee and failover rules. The path may be spelled
through symlinks — a scratch `$ASHLR_HOME` under macOS `$TMPDIR` resolves
`/var` to `/private/var` — and the store canonicalizes it before the
private-directory checks; the resolved directory must still be owned and
private (0700). Fencing guarantees one
accepted completion, not exactly-once external effects, so effect sinks must
reject stale tokens. Owner scope filters what nodes and operators read through
these commands; it is not an access-control boundary against someone who can
read the state directory itself.
