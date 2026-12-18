# Add a computer in 60 seconds

On the computer to add, install Node.js 22.15.0 or newer, then install Phantom:

```sh
npm install -g @ashlr/phantom
```

`phm node join` enforces that floor itself: on an older runtime — or a
non-stable spelling of one — it refuses before joining and prints the
install fix, the same verdict `phm doctor` reports, instead of letting the
node fail later during beats.

Join with the owner scope used by the jobs you want to run; the node ID
defaults to this computer's hostname, so the shortest join is:

Before you join, `phm node readiness --json` gives one machine-readable snapshot
of this computer's grants, pool CLI versions, free capacity and concrete
blockers, and `--write` saves the same advisory report to
`~/.ashlr/node/readiness.json` for handoff or later inspection. It never joins a
node, changes authority, or guesses around missing evidence.

```sh
phm node join --owner acme --caps build,gh --json
```

Replace `acme` with your own owner scope, and pass `--node <id>` before
`--owner` if you want a different node ID than the hostname. Choose
capabilities for this computer's role (see below). When this store already
knows other owner scopes the join reply names them under `knownScopes` (and
in a plain-words line) — jobs under them will not route to this node, so a
mistyped scope is worth catching here. Save the `nodeId` and
`session` numbers from the output; use them in the commands below (shown as
`<nodeId>` and `1`). The output's `next` field prints the keep-alive
`beat --watch` command — the only beat form that keeps this session live —
and adds `--probe-auth` when `gh` was advertised, so GitHub jobs can actually
route to this node once `gh auth login` has run here. Its `guide` field
names this walkthrough (`docs/add-a-computer.md`), the same pointer text
mode prints, and `guideUrl` carries that path's fetchable URL on the public
repository — the same `guide`/`guideUrl` pairing `phm fleet supply
--contributor --json` uses — so a scripted `--json` join lands back on this
page even on a machine with no clone (`npm install -g` creates none, where
the repo-relative path alone cannot resolve).

To join and stay live in one step, add `--watch` to the join itself:
`phm node join --owner acme --caps build,gh --watch` prints the join answer —
its keep-alive line notes the watch is already beating at the `--every`
interval, and the `--json` reply names that running watch under `watch`
(`everySeconds`), so a scripted join does not read `next` as a step still
owed — then holds the new session with the same beat watch described
below (`--every <seconds>` works too). It is refused on a pool-configured Mac —
there `phm node worker` holds the live sessions instead.

To keep the exercise fully separate from real Phantom state, point
`ASHLR_HOME` at a scratch directory first (`export ASHLR_HOME=$(mktemp -d)`);
every command then uses that home, and symlinks in the path are fine.

## Pick a role

Roles are expressed as capabilities, not a `--role` flag. A bare join — no
`--caps` — auto-detects the lanes this computer's own sign-ins support: it
probes the `codex` and `claude` CLIs' login status and the `gh` login exactly
the way a pool worker does (exit codes only; no credential is read or sent),
then advertises those lanes plus any local-model caps. The join reply names
the detected set under `autoCaps` in `--json` and in a plain-words line in
text mode; a probe that finds no sign-ins reports `autoCaps: []` and says so,
since the node then advertises no sign-in lanes. A provider CLI that is
installed but not signed in — or not installed at all — never reaches
`autoCaps`, so the reply names it under `providerSignIn` in `--json`
(`signed-out` when the CLI's own status check refuses, `unknown` when the
check could not complete, `absent` when no allowlisted binary exists — the
install gap, whose fix names the provider's login command for after the
install) and in a plain-words line with the lane's login command — the most
common first-run gap is a CLI installed but never logged in. The `--json`
reply also carries `providerLogin` beside the verdicts — the same per-provider
login command `phm node contributor status --json` reports, keyed only for
the verdicts a login answers (`signed-out` and `unknown`; `absent` needs the
install first and `ok` needs none), so a scripted join fixes the sign-in
without re-deriving the command or making a second status read. One
exception keeps the reply to one fact per line: an absent provider the
advertised caps already claim (a `claude` or `pack:claude-file` cap) stays
with `unverifiedCaps`, which names that missing binary. `gh` is not a
provider lane, so it never appears under `providerSignIn`: its skipped
verdict is named separately under `ghSignIn` below. Sign in to a provider CLI
or `gh` and join again, or pass `--caps` to choose the advertisement
yourself — an explicit list replaces the sign-in detection
(local-model and version caps still merge in), and a `--caps` that names no
capability is refused: omit the flag to auto-detect or name at least one.
One check still runs on an explicit list: when it names a provider lane —
`codex`, `claude` or a provider pack cap such as `pack:codex-file`, which
executes that provider's CLI — the join pays the same per-provider sign-in
probe once and reports a failed, unverifiable or unclaimed-absent check
under `providerSignIn` exactly as a bare join does, since the cap would
otherwise advertise a lane whose CLI cannot serve; an absent provider the
list itself claims stays with `unverifiedCaps` instead. A `--caps` naming
no provider lane pays nothing.
The bare join also reports `installedClis` in `--json` (and names them in
text mode): the community agent CLIs whose binaries are installed on this
computer — `aider`, `gemini`, `copilot`, `goose`, `droid` and the other
measured harnesses — found by file presence at the usual install locations
only. No CLI is executed, no sign-in is checked and no credential is read,
so the list is `--caps` candidates, not advertised lanes: pass the names to
keep (plus the sign-in lanes, since `--caps` replaces the whole set) to
advertise them — the text reply prints that re-join as a ready `phm node
join` command naming this node, its owners, the caps and `--watch`, and the
`--json` reply carries the same caps value under `capsHint`: the
comma-separated union of the detected sign-in lanes and the installed CLIs,
sorted, so a script need not recompute it before re-joining. An
explicit `--caps` that names an agent CLI — `codex`,
`claude` or a community harness such as `aider` or `gemini` — or a
provider-suffixed pack cap such as `pack:codex-file` (the pack runs that
provider's CLI) is checked for the CLI's binary at the usual install
locations (file presence only; nothing is executed and no sign-in is
checked). The reply names any cap it cannot find under `unverifiedCaps` in
`--json` and in a plain-words line in text
mode: jobs requiring those caps will route here and cannot run until the CLI
is installed, so install it or rejoin without the cap. A `--caps` name that
near-misses a known lane spelling — `gkemini` for `gemini`, `claud` for
`claude` — is reported under `capSuggestions` in `--json` as a map from the
typed name to the likely one, and named in text with the leave+rejoin that
advertises the corrected caps: a job requiring the corrected name will not
route to a node still advertising the misspelling. Capability names are
open, so the join stands as typed — the suggestion is advice for a likely
typo, never a refusal, and exact known spellings, `phm-<version>` stamps,
short prefixes and custom names never appear. The same vocabulary check
re-runs on every standing read so the one-shot warning cannot be the only
flag: `phm node status` and `phm node list` annotate the node's line
`cap-suggest=<typed>-><suggested>` for live and expired records alike — an
expired node's profile-restoring rejoin carries the same caps — `phm nodes`
tags each affected row `cap suggestions <typed>-><suggested>` including
peers (the check reads only the advertised names, so it needs no machine
probe), `phm nodes doctor` adds a non-blocking caveat per affected computer
(never a gap — `ready` does not wait on a spelling guess), and `phm node
contributor status` carries the map as `capSuggestions` on each `localNodes`
row plus a `cap-suggest=` text clause. A `phm-<version>` stamp in
`--caps` is join-managed — the node always advertises the build it runs — so
a requested spelling the advertisement does not carry is reported under
`replacedVersionCaps` in `--json` and named in text, the same adjusted-input
honesty as the fields above; a stamp matching the running build, or any
request when the build's version cannot be named, earns no field. An
`omlx-*` cap in `--caps` is lane-plan-managed the same way — the join
advertises the plan's own local-model set, never a tier the plan did not
pick — so a requested local cap the plan does not produce is reported under
`replacedLocalModelCaps` in `--json` and named in text with the `phm node
lanes` pointer; a requested spelling the plan does produce survives through
the union, and a plan that cannot run leaves the request untouched. Any
advertised `pack:*` cap — which claims an automated runner only the pool's
`phm node worker` has — is reported under `packCaps` in `--json` and named
in text with its manual-work consequence. `phm node status` and
`phm node list` re-run the same file-presence check on every read and tag the
node's line `unverified-caps=<cap>` for any advertised agent CLI still missing
a binary — a cap installed (or removed) after the join reads correctly, and
the `--json` view stays the plain caps list. The same two verbs re-run each
advertised provider lane's sign-in check on every read — the exit-code-only
status command the join's `providerSignIn` probe runs, paid only for the
providers the advertised caps name — and tag the node's line
`signed-out-caps=<cap>` for any cap whose provider CLI now reports signed
out, naming that provider's login command (`codex login`, `claude auth
login`): caps are frozen at join and no beat re-probes them, so a codex or
claude lane advertised while signed in would otherwise keep reading ready
while its jobs fail at run time. The fix is the provider's own login on this
machine — the advertised caps serve again the moment it signs in, no
re-join — and a check that could not complete (`unknown`) or found no binary
(`absent`, the `unverified-caps=` case) never marks; the `--json` view stays
the plain caps list there too. `phm nodes` applies the same
check to this computer's row (`unverified caps <cap>`), including under
`--can-take`; a peer's caps are checked on that computer by `phm nodes doctor`,
never against this machine's filesystem. `phm node status` and
`phm node list` also re-run the
loopback oMLX endpoint probe whenever a live node advertises a local-model
cap — caps are join-time state and `omlx serve` can stop (or never have
started) long after the join, so a node whose plan still matches can still
claim compute nothing can serve — and tag the node's line
`local lanes cannot serve …` naming the refused caps and the endpoint's
own fix when the probe proves nothing is listening — `omlx serve`, or the
`omlx` CLI install first when the same read proves the binary absent;
`up`, `unknown` and an
unrun probe attach nothing, an expired node is skipped (its rejoin
refreshes caps anyway), and `phm nodes` carries the same verdict as an
`omlx endpoint down` tag on this computer's row only — a peer's endpoint
is loopback on that machine, which `phm nodes doctor` owns. The same two
verbs also tag a node whose caps carry only the `phm-<version>`
build stamp — or none — with `no work lanes: only jobs with no --requires
route here`: the stamp is a real requirement a job can name, but it is not a
lane, so a bare join on a machine with no provider sign-in reads as serving
nothing until `--caps` or a sign-in advertises one. The `--json` view's
`lanes` field already reports the advertised caps minus the stamp.
`phm node status` and `phm node list` also re-run the join's
installed-agent-CLI probe on every read and tag the node's line
`installed-clis=<cap>` for any community CLI this machine has installed
that the node's advertised caps do not cover — the inverse of
`unverified-caps=`: caps are frozen at join in both directions, so a CLI
installed after the join leaves capacity unadvertised while `phm nodes
doctor` and `phm node contributor status` already name it. The clause
carries the fix the same way its siblings do — the leave+rejoin a live
node takes, or the `join --watch` an expired node's hint prints, with the
missing names folded into `--caps` beside the whole advertised profile —
and the `--json` view stays the plain caps list. A pool witness's member
nodes are skipped: their caps are set by their own machines, so this
machine's installed CLIs say nothing about them.
Capability names are open, not a fixed list: a job's `--requires` is matched
against the caps a node advertises, so name the agent CLIs this computer can
run — `codex`, `claude`, `aider`, `gemini`, `copilot`, `goose`, `droid` and the
other measured harnesses — and a job that requires one routes here.
`phm node capacity` measures this machine per harness and reports how many
agent sessions each can start right now (unmeasured stays unknown); the
document names this computer by the same sanitized hostname the join used.
A hostname that cannot form a node id is refused: pass `--node <id>`.
Either way, advertise only
what this computer
can actually do: jobs select nodes that advertise all their required
capabilities and share their owner scope. For `gh` jobs, sign in locally
with `gh auth login`. Whenever the join advertises `gh` — detected or
passed explicitly — the join records this machine's login check on the
node and the reply names it under `ghAuth` (`ok`, `missing` or `unknown`,
the same `gh auth status --json hosts` check `--probe-auth` runs, paid once
at join): an
`ok` routes GitHub jobs from the start, while anything but `ok` means gh
jobs cannot route here until `gh auth login` runs and a `--probe-auth`
beat reports ok — text mode says so at join instead of letting the first
unrouted plan discover it, and the keep-alive beat's `--probe-auth`
refreshes the verdict. When a bare join's gh check does not pass, the lane
is simply not advertised — the reply names that skipped verdict under
`ghSignIn` (`missing`, `absent` or `unknown` — `absent` means no gh binary
resolved, so the fix names installing gh first) with the same
`gh auth login` + rejoin fix, so an installed-but-logged-out or missing gh
never reads as "no sign-in detected". The `--json` reply also carries
`ghLogin` — `gh auth login` itself — beside `ghAuth` or `ghSignIn` when
the join's gh check read `missing` or `unknown`: the same action-half
field `providerLogin` gives provider lanes, emitted only for the verdicts
a login answers (`absent` folds to `ghAuth` `unknown` but still withholds
the command since the install comes first, `ok` needs none, and a check
that never ran claims none), so a scripted join fixes the auth lane
without re-deriving the command or a second status read.
An explicit `--caps` join runs no sign-in probe, so `ghSignIn` never appears
there — `ghAuth` still reports when the advertised caps include `gh`.
The reply also reports `lanes` in `--json` — the advertised caps minus the
`phm-<version>` build stamp, the same lane list `phm node status` shows — so
`lanes: []` means the node took no work lanes at all and only jobs with no
`--requires` can route to it; text mode says so as the reply's last line.
The reply also reports `disk` in `--json` — this machine's home filesystem
free-space verdict (`freeBytes`, `verdict` `ok`, `low` or `unknown`), the
same statfs `phm node contributor status` and `phm nodes doctor` run: below
the 20 GB floor a joined node would hold `disk-pressure` on its next
capacity sample, so a `low` verdict names the free-space fix in text mode
instead of letting the first held beat discover it.
It also reports `memory` — the platform memory-headroom verdict
(`freePercent`, `pressureLevel`, `verdict` `ok`, `pressure` or `unknown`),
the same allocatable-share reading `phm node contributor status`
and `phm node capacity` publish, projected through the node pool's own
`assessHostHeadroom` floor: above the pressure levels a joined node's
capacity sample would hold `memory-pressure` under, so a `pressure`
verdict names the close-apps fix in text mode instead of letting the
first held beat discover it.
It also reports `capacity` — the compute offer the disk and memory
readings feed (`ramBytes`, `slots`, `held`), the same pre-lease
`assessNodeCapacity` read `phm node contributor status` publishes under
`capacity`: `slots` is how many job slots this machine could offer before
any lease or `--slots` bound applies (the lease-adjusted figure
`phm node measure` reports is runtime state a fresh join has not minted),
and a non-null `held` names why the offer is zero (`memory-pressure`,
`disk-pressure`, an unmeasured read, and so on) rather than reading as a
silent zero. The assessment reuses the reply's own disk and memory
readings, so it costs no extra probe; an unreadable figure leaves the
field out of `--json` and prints no text line — never a guessed number.
Text mode names the offer or the hold in plain words, so the reply says
what this machine can contribute at the moment it joins.

A computer serving a local model through oMLX needs no `--caps` entry: opt in
with `local-lanes.json` in the Phantom home — `~/.ashlr/local-lanes.json`, or
`$ASHLR_HOME/local-lanes.json` when `ASHLR_HOME` is set (the scratch-home
setup above reads the latter). `phm node lanes --init` writes the starter
`{"schemaVersion":1,"enabled":true}` for you and prints the plan it produces;
write the file by hand instead if you want to pin `model` or `maxSlots`. Check
the plan any time with `phm node lanes`; when the lane is held its reason
names the exact file to write. When the plan advertises caps the command also
probes the oMLX endpoint on `127.0.0.1:8000` and reports `endpoint` — `up`,
`down` or `unknown`: `down` means nothing is listening, so the advertised caps
cannot serve jobs until `omlx serve` runs — or until the `omlx` CLI is
installed and `omlx serve` runs when the same read's `cli` verdict proves
the binary absent (`--json` carries `cli` beside `endpoint` only on `down`,
the one verdict whose fix it refines). `phm node
join` advertises the resulting `omlx` caps automatically — the same merge a
pool join or worker performs, and the plan's set outright: an `omlx-*`
spelling in `--caps` cannot pin a tier the plan did not pick — the join
replaces it with the plan's caps and reports the dropped names under
`replacedLocalModelCaps` (above). Before the file exists, a bare join names the
enable command itself — `localLaneInit` under `--json`, a plain-words line in
text mode — since local-model lanes are the compute path no sign-in probe or
`--caps` entry can name; the hint appears only when `--init` is the actual
fix (no file yet, on a platform oMLX can run on). Once the file exists the
join reply keeps accounting for the lane under `localLanes` (`--json`): a
malformed file is `state:"invalid"` with its parse error instead of being
skipped silently; an enabled file whose plan advertises caps is
`state:"advertised"` naming the picked `model`, `slots` and the merged `caps`,
plus `endpoint` — the same `up`/`down`/`unknown` probe `phm node lanes` runs,
so advertised caps with nothing listening read `down` at join rather than as
verified capacity — and `cli`, the `omlx` binary verdict (`installed`,
`missing` or `unknown`) paid only on `down`, which upgrades the named fix
to install-then-serve when the CLI itself is absent; and an enabled file
whose plan backs off (memory pressure,
no fitting model, non-Mac) is `state:"held"` carrying the plan's reason.
`phm node lanes` prints the same parse error and held reasons, and `--init`
never overwrites an existing file. It also reports this machine's joined
nodes whose advertised local caps no longer match the plan — caps are set at
join time, so enabling `local-lanes.json` after joining (or disabling it
after) needs a `phm node leave` + `phm node join` refresh, which the command
names as copy-paste commands — and, when the plan produces caps but no live
node record exists (a first run, or nodes that all expired), the `phm node
join` that would carry them. Under `--json` the per-node mismatches are the
`nodes` array (each entry's `leave`/`join` pair is the refresh) and the
coverage joins are `joins`. See
[OMLX-SMALL-MACS.md](OMLX-SMALL-MACS.md).

## Verify and stay live

Replace `<nodeId>` with the `nodeId` join returned and `1` with its `session`:

```sh
phm node beat --node <nodeId> --session 1 --probe-auth --json
phm node status --owner acme --json
```

If the join reply is gone, `phm node status` still reports the live `session`
per node (text `session=<n>`, `--json` `session`) — the same number these
commands take; an expired node omits it.

Each beat measures this computer's capacity and host stats itself, so a paced
beat reports them with nothing extra to pass — `--capacity` and `--host-stats`
are overrides for pinning a specific sample (`--capacity "$(phm node measure)"`
prints the same measurement the beat already runs). When the measured hold is
one the sample cannot express, the beat advertises `--slots 0` itself — the same
zero bound the worker sends — so the node holds admission rather than reading
unbounded. If you explicitly report a held beat without a valid capacity sample,
omit `--capacity` and pass `--slots 0`. Memory headroom is measured on macOS, Linux and Windows (one inbox
PowerShell CIM snapshot per read); on a platform with no reader the sample
reports `memory-unmeasured`, so the router keeps work away from that node until
one exists. The manual `--capacity "$(phm node measure)"` paste stays safe on a
held machine too: `phm node measure` exits 1 with empty stdout when the hold
has no sample form, the empty value pins no sample, and the beat then measures
fresh — reporting the hold (or `--slots 0`) exactly as if the flag were
omitted. See the [node router guide](NODE-ROUTER.md).

Check that `<nodeId>` appears live with the intended caps and, for GitHub jobs,
that its auth is `ok` — `phm nodes` prints the verdict on the computer's row
(`gh auth ok|missing|unknown`) and `phm nodes doctor` names a missing login as
a fix line. The doctor judges each computer against the lanes it advertised:
a community node is not told to install lanes it never claimed, an installed
CLI with no Phantom sign-in check (a community harness, `devin`, `gemini`)
reads ready on its advertised cap with the unverified sign-in kept as a
caveat, and `caveat:` lines name ready or signed-out lanes left unadvertised.
On this computer the probe also re-checks the loopback oMLX endpoint whenever
the row advertises a local-model cap: install and sign-in can both pass while
`omlx serve` is stopped, so a proven-down read (`down` — nothing listening)
is a fix line naming `omlx serve` — upgraded to the `omlx` CLI install
first when the lane probe already proved the binary absent, the same
wording every other surface prints — while `up`, `unknown` and an unrun
probe mark nothing; a peer's endpoint is loopback on that machine and is
never probed from here. For the local-model lane, installed means the
`omlx` CLI
itself — at the shared CLI install paths or the commissioning venv
`~/.local/share/ashlr/omlx-venv` — since only it runs `omlx serve` behind
the advertised caps; an ollama or llama-server install does not count.
On this computer the probe also lists any community agent CLI it finds
installed even when the node never advertised the cap — real capacity a
re-join naming it in `--caps` could claim; once joined it prints as a
`caveat:` line, never a gap.
A store this computer's `phm node` verbs must read — the standalone
`nodes.json`, a backup's witness store, or an invalid pool config — makes
them refuse, so the doctor prints the repair as this computer's fix line and
keeps `ready` false; a pool primary whose display mirror alone is unreadable
still reaches the witness over SSH and is judged on its lanes as usual.
A computer that never joined the pool gets the enrollment command as its one
fix line instead of per-check unknowns. This computer before its first join —
or after `phm node leave` removed its record — is the same: it has advertised
nothing, so the doctor prints only the `phm node join` line and no per-lane
install demands, while the lane rows still show what the local probe found. A join does not start a worker or recurring heartbeat,
so keep one running in the foreground:

```sh
phm node beat --node <nodeId> --session 1 --probe-auth --watch
```

`--watch` repeats the ordinary beat every 10 seconds (or `--every <seconds>`,
between 1 and 25) and re-measures capacity and host stats on this computer each pass,
so do not also pass `--capacity` or `--host-stats` — an explicit flag wins and
would freeze a stale sample. When a pass measures a capacity hold the watch
says so once — on entry, on a reason change, and when it clears — so a node
that takes no work explains itself, including a hold the beat sample cannot
name, instead of only repeating the heartbeat. Each pass also self-reports `--usage` as this
session's live claims over the measured slot budget (the pool worker's
formula), so routing sees this computer's real load; pass `--usage` yourself to
pin a different self-report, and a pass that cannot measure or read claims
omits the flag rather than guessing. Keep any other flags (`--probe-auth`,
`--usage`, `--json`) on the same command; they apply to every beat. Press Ctrl-C to stop;
the session then expires on its own within 30 seconds. If the session lapses —
laptop sleep is the usual cause — the watch rejoins it automatically: it adopts
the live session when one exists, or re-joins under this node's last advertised
owner scopes and caps (refreshed like `join`, so the version and local-lane
caps stay current) and keeps beating on the new session number. A node that
was `leave`d is never resurrected, and any other beat failure still stops the
watch and prints the beat's error.

If you stopped the watch or it ended another way and the session has lapsed,
join again and use the new session number — `beat`,
`pull` and the claim verbs (`renew`, `complete`, `release`) all answer
`session-expired` once it lapses, and the error's `fix`
prints the rejoin command with this node's last advertised owner and caps —
or, when the store holds no record for that node id (it never joined, or it
left), says so and prints a first `join` instead — unless the id differs from
a recorded one only by letter case (node ids are case-sensitive; the default
id, your hostname, is not), in which case the error names that spelling and
the fix retries under it or rejoins under it when its session is dead
(`phm nodes` and `phm node status` print the same per-node hints ending in `--watch`, so
the suggested rejoins also keep the sessions live). For `beat` and `pull`, if
the node already rejoined under a newer session the fix names that session and
the exact `leave` command instead, so you can resume without hunting for the
number; a claim verb names the live session for the re-pull instead, since its
tokens died with the old one. A re-join replaces the node's whole advertised
profile rather than merging into it, so the reply names what it drops:
`dropped` in `--json` lists the owner scopes, caps and `--slots` bound the
last join carried that this one does not, plus a `restore` command that
re-joins keeping both; text mode prints the same note and command. Pass every
flag you still want advertised. Omit `--probe-auth` if this node does not need
GitHub authentication.

## See it take a job

The same registry is the queue: a job enqueued on this computer under the
same owner scope is routed to a live node that advertises the job's
capabilities. A join into a scope that already holds such work names it in
the reply: `routedJobs` under `--json` counts the jobs the router assigns to
the new node — the same read `pull` makes, so the number is what successive
pulls hand out — and text mode prints the count with the `phm node pull`
command that takes the next one. Jobs in an owner the node did not join, or
whose required caps it does not advertise, never count; an empty scope
leaves the field absent. The complement rides the same reply as `fenced` —
the scoped jobs this advertisement cannot take, in the `{ jobs, caps, auth,
declined, capsNeeded, capsLanePlan?, capsVersion? }` shape an empty `pull` reports — so a
join into a scope already holding work the caps do not cover names the fence
kinds and the caps a `--caps` re-join could advertise, with the leave-then-rejoin
command that adds them, instead of reading like an empty queue. When nothing
routes to the new node — an empty scope, or work its caps fence out — the
reply carries `tryJob` instead: `owner` plus the same enqueue → plan → pull
loop with this join's scope and session already filled in, so proving the
node takes work needs no doc fetch. `routedJobs` and `tryJob` never appear
together — real work already names its pull. The enqueue keeps a `<jobId>`
placeholder because job ids are single-use and yours to choose; `owner`
names the first joined scope, and any joined scope works for the bare job.
Run the whole loop here — enqueue, plan, pull:

```sh
phm node enqueue --job hello-1 --owner acme --json
phm node plan --owner acme
phm node pull --node <nodeId> --session 1
```

`plan` shows `hello-1 -> <nodeId>` — or `nobody` with the reason and fix
when no node can take it — and `pull` (without `--json`) prints the claimed
job, its lease tokens and the paste-ready `renew`, `complete` and `release`
commands. Run the printed `complete` command with your result text before
the 30-second claim lapses; for work that takes longer, `phm node renew`
with the same lease flags under `--watch` keeps the claim — and this node's
session — alive on its own, though it is not a heartbeat: about five minutes
after the last beat the router stops offering the node new jobs until
`phm node beat` runs again, so keep `beat --watch` running alongside when the
node should keep taking work (see
[NODE-ROUTER.md](NODE-ROUTER.md)). A `complete` reply names the `pull` that
asks for the next job on the same live session — run it to keep the loop
going while work remains. If `plan` routed the job to a different
node, pull on that node instead. A `pull` that finds nothing new says why:
`No job for this node` when the queue has nothing this node can take —
including scoped jobs its caps, `gh` auth or a session decline fence out,
which the line counts and names (the caps a `--caps` rejoin could add
included) — or
`No new job ... this node already holds job <id>` while earlier claims are
still live — the node is busy, not idle, so keep working the held leases
(`renew`, `complete` or `release` with the printed lease flags) rather than
waiting for more work. Read the outcome back with:

```sh
phm node result --job hello-1 --owner acme --json
phm node status --owner acme --json
```

Job ids are single-use: a repeat `enqueue` under an existing id changes
nothing, and its `--json` reply names the stored job's state and which spec
fields differ — pick a new id for different work.

To retire a job you no longer want — enqueued under the wrong owner, with
requirements no node you control can meet, or simply abandoned — fence it
with `withdraw`, which takes the same `--job`/`--owner` pair `enqueue` did:

```sh
phm node withdraw --job hello-1 --owner acme
```

A pending job, or one whose claim already lapsed, turns terminal at once and
can never run. A job a node still holds answers `held` and names the
claiming node and its lease expiry; run the same command again once the
claim lapses or the job completes — a completed job then reads back
`completed`, a lapsed one withdraws. The `held` reply's `next` field prints
that same retry command so a scripted `--json` producer drives the retry
off the reply instead of rebuilding it. Withdrawal ends the job like
completion does — the id stays reserved under the single-use rule, so
different work still needs a new id — and an unknown id or another owner's
job answers `absent`, naming the other owner scopes the store knows when it
knows any (a mistyped `--owner` is the usual cause).

`--requires` narrows which nodes may take the job: a comma-separated list of
capabilities the claiming node must advertise, so a job that needs `codex`
never lands on a node that only runs `aider`. An unmatched requirement is
reported, not hidden — `plan` (and the enqueue reply) prints `nobody` with the
missing caps and the rejoin that advertises them. A `--requires` name that
near-misses a known lane spelling — `gkemini` for `gemini` — earns the same
`capSuggestions` map the join reply carries, naming the likely spelling in
`--json` and in text: jobs route on exact cap names, so the queued job waits
for a node advertising the misspelling, and since job ids are single-use the
correction is a new `enqueue` under a new id with the fixed `--requires` —
the suggestion is advice for a likely typo, never a refusal, and exact known
spellings, `phm-<version>` stamps, short prefixes and custom names never
appear:

```sh
phm node enqueue --job codex-only-1 --owner acme --requires codex --json
phm node plan --owner acme
```

A bare `enqueue` is a connectivity ping: the job carries no instructions.
To hand the node real work, embed the task text — the prompt `pull` prints
under `Task:` for the operator (or their agent) to run. `--task-part` carries
the text (repeat the flag, in order, for long prompts; 16 KiB joined at
most) and `--task-sha256` proves it arrived intact: `sha256:` plus the
lowercase hex digest of the exact joined text. `phm node task-digest` prints
that digest for the same `--task-part` values on every platform — no shell
hashing tool needed — and any sha256 tool (`sha256sum`, `shasum -a 256`,
`Get-FileHash`, Node's own crypto) produces the same hex. An embedded task
requires `--pack codex-file`, and `codex-file` requires the embedded task —
enqueue refuses the pair split either way:

```sh
TASK='Reply with exactly: phantom-node-ok'
phm node enqueue --job demo-1 --owner acme --pack codex-file --task-part "$TASK" --task-sha256 "$(phm node task-digest --task-part "$TASK")" --json
phm node pull --node <nodeId> --session 1
```

Every command above runs on this computer: the standalone registry is local,
so producer and node are the same machine and a job enqueued elsewhere never
reaches this node. To share one queue across computers you control — or to
join a team's pool — set up the SSH pool: [NODES.md](NODES.md) covers the
design and [AGENT-NETWORK.md](AGENT-NETWORK.md) the join commands. For shared
*public* work — jobs any outside machine could take — the path is the
planned contributor fleet below (`phm node contributor`), not the pool.

## Send a job with real work

The `hello-1` job above carries no task — a pull hands the node an empty claim
and the operator decides what "done" means. To send work the node should
actually do, embed the task text in the job. On this standalone registry the
node works the printed task itself and answers with `complete --result`, so
`--requires` names only the lane capabilities the work needs — do not add
`pack:*` entries: a `pack:<name>` capability advertises an automated runner,
which only the SSH pool's `phm node worker` has (see
[NODE-ROUTER.md](NODE-ROUTER.md#capabilities-come-from-a-local-probe)). If a
`--caps` join advertises `pack:*` names anyway, the reply reports them under
`packCaps` in `--json` and names the consequence in text — the join stands
(capability names are open), but pack jobs then arrive for a hand-run
pull/complete rather than an automated runner.

```sh
TASK='Summarize README.md in one sentence.'
DIGEST=$(printf %s "$TASK" | shasum -a 256 | cut -d' ' -f1)  # sha256sum on Linux
phm node enqueue --job readme-1 --owner acme --pack codex-file \
  --task-part "$TASK" --task-sha256 "sha256:$DIGEST" --json
phm node plan --owner acme
phm node pull --node <nodeId> --session 1
```

`--task-part` repeats for long text — the parts join in order, each at most
4000 characters and 16 KiB joined — and `--task-sha256` is `sha256:` plus the
lowercase hex sha256 of the exact joined text; the store refuses a mismatch.
An embedded task requires `--pack codex-file`, and the two flags together or
neither. When the task text already lives in a file, `--task-file <path>`
(or `-` to read stdin) is the whole-text spelling of the same pair — enqueue
computes the digest and part split itself, and it cannot be combined with
`--task-part`/`--task-sha256`. `pull` prints the task text with the lease
commands; do the work and run the printed `complete` command with your
result text before the 30-second claim lapses — `phm node renew --watch`
keeps a longer job's lease alive.

## Read the same fleet as the leader

On an enrolled worker, use the existing approved SSH alias for your fleet
leader (replace `leader-mac` with that alias):

```sh
phm node replica sync --leader leader-mac --json
phm org --text
phm fleet lane-slots --json
```

Look for the leader's machine and observation time, and for "Governed by
leader grant #…" in the lane slots. This is a read-only view, not authority to
run the leader's lanes locally. See [One fleet across enrolled Macs](NODE-ROUTER.md#one-fleet-across-enrolled-macs) for automatic refresh and the offline behavior.

## Run a job on it

A live node takes jobs enqueued in its owner scope. This computer's standalone
registry is local, so `enqueue`, `plan`, `pull`, `renew` and `complete` all run
on this machine against the same state — a pool member's jobs instead arrive
from the pool primary (see [NODES.md](NODES.md)). Keep the `beat --watch`
above running in another terminal: `pull` and `renew` need the live session,
which expires 30 seconds after the last beat.

Queue one job and see where it routes:

```sh
phm node enqueue --job hello-1 --owner acme --json
phm node plan --owner acme
```

`plan` names the node each pending job routes to, or prints the fix when no
live node can take it. Then claim the job on this node — run `pull` without
`--json` to see the claim, the lease tokens and expiry, and the exact
`renew`/`complete` commands carrying this job's real numbers:

```sh
phm node pull --node <nodeId> --session 1
phm node renew --job hello-1 --node <nodeId> --session 1 --token <token> --leader-token <leaderToken> --watch
phm node complete --job hello-1 --node <nodeId> --session 1 --token <token> --leader-token <leaderToken> --result "done"
phm node result --job hello-1 --owner acme
```

Use the current session number (it changes on rejoin) and the token numbers
`pull` printed. A claim lapses 30 seconds after the last renew, so
`renew --watch` repeats it every 10 seconds (or `--every <seconds>`, at most
25) while the job runs; Ctrl-C stops the watch and the claim then expires on
its own, after which the job can be pulled again. `--result` is the text
`phm node result` reads back. A job's `--requires` caps must be ones the node
advertised at join — enqueue without it and any live node in the scope can
take the job. A job that needs secrets declares their NAMES with
`--secrets NAME[,NAME]` — SCREAMING_SNAKE_CASE names such as `DEPLOY_KEY`,
never values; each node resolves them from its own custody, so no credential
ever travels with the work.

## The open contributor fleet (planned)

`phm node contributor` is the planned enrollment surface for the public,
open compute fleet: outside machines would join a public-only scope under
a short-lived, revocable grant — public jobs only, no credentials pooled,
no merge ability. No broker is deployed yet, so the command prints the
plan (`--json` emits it as one object), `join` exits 1 naming the paths
that work today — this document's local node, a fork pull request and the
team pool by invitation — and `status`/`leave` answer truthfully
(`enrolled:false`, `left:false`) so scripts never mistake the stub for a
live enrollment. Both report this machine's local-registry nodes; `leave`'s
text names them as nodes it does not touch, with the exact `phm node leave`
command that retires each — the contributor fleet and this local enrollment
are separate.
`status` also reports this machine's readiness for those
paths: `runtime` (the Node.js verdict — `supported:false` names the stable
22.15.0+ floor upgrade before `npm ci`, the test suites or `phm node join`
assume it), `phm` (this build's version and its drift against the
checkout's declared package.json version — `behind` names the
reinstall-or-`npm run dev` fix in text, so a stale global install does not
pass silently; when no checkout version exists to compare — a global
install outside a clone — the verdict adds `published`, the latest
@ashlr/phantom release on registry.npmjs.org, and `publishedDrift`, this
build's drift against it, so the same stale-install read still answers),
`localNodes` (one entry per node record this machine's registry holds —
live or expired, sorted by node id; each carries `nodeId`, `owners`,
`lanes` (the advertised caps minus the `phm-<version>` build marker),
`session`, `sessionLive` (the session is within its TTL), `routingLive`
(the heartbeat is fresh enough for the router to send work), `openJobs`
(routable jobs waiting for the node) and `running` (its live claims), and
— present only when the read has something to say — `fenced` (the fenced
complement of `openJobs` — the same `{ jobs, caps, auth, declined,
capsNeeded, capsLanePlan?, capsVersion? }` breakdown an empty `pull` reports, present only
when at least one job waits behind a cap, auth or decline fence, so
`openJobs: 0` beside it names a fenced queue while `openJobs: 0` without it
reads an
empty queue), `usage` (the live
load the node last self-reported on a heartbeat, in permille 0-1000 — the
same `usage` `phm node status`/`list` report and the router's placement
load seeds with, present only when a beat recorded one so an absent field
reads "never self-reported", never a guessed 0), `slots` (the
effective advertised slot count — the join `--slots` capped by the latest
capacity sample, so a measured hold reports 0) and `slotsBound` (the
durable `--slots` the join or last rejoin advertised, which measured
beats never write — the bound a rejoin restores, present only when the
record carries one), `held` (the capacity hold reason, e.g.
`disk-pressure`), `auth` (the gh-auth verdict the last join or beat
reported), `phmVersion` (the build the node advertised at join) with
`drift` (`behind`/`ahead` against the running build, attached only on a
confirmed different build), `unverifiedCaps` (advertised caps with no
agent binary at an allowlisted install path), `signedOutLanes`
(provider lanes whose provider CLI now reads `signed-out`),
`localLaneState` (`differs`/`stale` when the advertised local-model caps
no longer match the current lane plan), `localLaneEndpoint` (`down` when
the loopback oMLX probe proves nothing is listening while a session-live
node still advertises local-model caps — the plan can stay current and a
transient hold correctly keeps the caps, so this liveness leg is the one
`localLaneState` cannot see; `up`, `unknown` and an unprobed read attach
nothing) and `recovery` (the command that
restores routing — the profile-restoring rejoin for an expired session,
`beat --watch` for a stale heartbeat — absent on a routing-live node) and
`leave` (the command that retires the record — `phm node leave --node
<nodeId> --session <session>`, present on every row since every record can
be left — the retire counterpart to `recovery`'s restore) and `pull` (the
command that claims the node's next routed job — `phm node pull --node
<nodeId> --session <session>`, present only on a node the router's plan
assigns work to on this read, so it names the claim that returns a job
rather than one that would answer empty — the claim counterpart between
`recovery`'s restore and `leave`'s retire)),
`nodePool` (`true` only when this machine is configured into the team
node pool — the same `node-pool/config.json` check `phm node` delegates
on — so a `localNodes: null` beside it reads as the known pool state,
nodes living on the primary's witness, rather than the unreadable-store
unknown an absent field keeps; absent on every non-pool machine, and text
mode then names the pool compute path in place of the standalone
`join --watch` offer that is refused there), `localNodesStore` (the store's
own failure reason — `corrupt`, `unsafe`, `capacity`, `invalid` or
`unreadable` — present only when the real registry read threw on a
non-pool machine, so the one `localNodes: null` that is a broken
`~/.ashlr/nodes` store every `phm node` verb refuses on is named rather
than reading as the pool witness's known null or a healthy read; absent on
a never-joined machine, a pool Mac and a healthy store, and text mode then
prints the reason and the repair the fleet verbs name), `installedClis`, `capsHint` (the `--caps` value that keeps this machine's
current advertisement while adding the `installedClis` — the joined
nodes' advertised lanes minus the plan-owned local-model caps the join
re-derives, or the lanes a bare join auto-detects when the registry
proves no joined node, unioned with `installedClis` and sorted; emitted
only beside a non-empty `installedClis` and a reportable registry, so an
absent field means no community CLI is installed or the keep-set could
not be named), `autoCapsHint` (the `--caps` fallback for the
unreportable-registry case `capsHint` stays absent on — the lanes a
bare join auto-detects, which never read the registry, unioned with
`installedClis` and sorted; emitted only beside an absent `capsHint`
and a non-empty `installedClis`, so a `--caps` paste still keeps the
auto-detected lanes while "plus any lanes to keep" covers the joined
lanes that stay unknown)), `localLanes`/`localLaneInit` (the
local-model lane state — the sign-in-free compute path a bare join
merges omlx caps from: `localLaneInit` names `phm node lanes --init`
on a supported machine with no local-lanes.json yet, and
`localLanes` accounts for a configured file in the join reply's own
vocabulary — `state:"invalid"` the parse error and its `phm node
lanes` fix, `state:"advertised"` the picked `model`, `slots`, `caps`
and the same loopback oMLX `endpoint` verdict (`up`/`down`/`unknown`,
`down` meaning the advertised caps cannot serve jobs until `omlx
serve` runs — or until the `omlx` CLI is installed and `omlx serve`
runs when the reply's `cli` verdict, paid only on `down`, proves the
binary absent), `state:"held"` the plan's backoff reason; advisory like
`pnpm`, never a `nextStep` blocker), `git` (the git verdict every path
needs first — `missing` names the install fix in text), `gitVersion`
(the `git --version` release the same probe reads, emitted only beside
a `git` `ok` whose output parsed — `{version, supportsSwitch}` where
`supportsSwitch` says whether the release meets the documented `git
switch` floor of 2.23; `false` means the flow's `git switch -c`
spelling fails on this install and `git checkout -b` — the doc's
named equivalent — is the branch command to use, informational and
never a blocker), `gitIdentity` (the
git author-identity verdict the first `git commit` needs — `missing`
names the `git config --global user.name`/`user.email` fix in text),
`gitSigning` (the commit-signing verdict the same first `git commit`
needs when `commit.gpgsign` requires a signature — the effective config
can demand gpg or ssh-keygen signing on a machine whose program or key
is absent, and the commit then dies at signing after every presence
probe passed; `ok` means signing is not required or was proven to work,
`missing` names the `user.signingkey`/`gpg.format` fix or
`git config --global commit.gpgsign false` in text — Phantom pull
requests do not require signed commits — and `unknown` is a check that
could not complete, covering the x509 keyring the probe does not read
and agent-held ssh keys it cannot list), `npm` (the package-manager verdict every post-clone step needs — `npm
ci`, `npm run dev`, `npx tsx`, the test suites — `runtime` proves the
Node.js floor but a Node install without npm still passes it, so
`missing` names the install fix in text), `pnpm` (the package-manager
verdict the documented parallel-worktree install needs — `npm run
install:worktree` shells out to `pnpm install --frozen-lockfile` and
refuses "Install pnpm 10.28.2" when no pnpm resolves, while `npm ci`
needs none, so the verdict is advisory and never gates `nextStep` —
`ok`/`missing`/`unknown`, `missing` names the pnpm 10.28.2 install fix
in text), `pnpmVersion` (the `pnpm --version` release the same probe
reads, emitted only beside a `pnpm` `ok` whose output parsed —
`{version, pinned, supported}` where `supported` says whether the
release passes `npm run install:worktree`'s exact pin compare; `false`
means pnpm is installed but not the pinned release and text names the
`npm install -g pnpm@10.28.2` fix, informational and never a blocker),
`npmRegistry` (the configured
registry's route verdict — whether `npm ping` completes against the
endpoint `.npmrc`/`npm_config_registry` resolve, the route `npm ci`,
`npm install -g` and `npx` fetch through — `ok`, `unreachable` or
`unknown`; `unreachable` names the network, proxy,
SSL-inspection and registry-override fix in text), `githubGit` (the
github.com git-route verdict — whether an unauthenticated `GET
<repo>.git/info/refs?service=git-upload-pack`, the front door `git
clone`, `git fetch`/`git pull` and an https `git push` share, returns
git's smart-HTTP service advertisement — `ok`, `unreachable` or
`unknown`; `unreachable` names the network, proxy, SSL-inspection and
DNS fix in text), `githubApi` (the
api.github.com route verdict — whether an unauthenticated
`GET /rate_limit` comes back carrying GitHub's `X-GitHub-Request-Id`,
the host `phm fleet supply --contributor`'s anonymous issue/PR reads
and every `gh api`/`gh pr create` call share — `ok`, `unreachable` or
`unknown`; `unreachable` names the network, proxy, SSL-inspection and
DNS fix in text), `ghAuth` (the
GitHub CLI verdict — `ok`, `missing`, `unknown` or `absent`, the join's
sign-in states plus "no gh binary installed", each naming its fix in
text), `ghScopes` (the gh
credential's repo-scope verdict — whether the credential gh resolves
for github.com carries the `repo`/`public_repo` scope `gh repo fork`
and `gh pr create` need, the authorization half `ghAuth`'s "the token
validates" cannot see — `ok`, `missing` or `unknown`, reported only
when `ghAuth` reads `ok`; the measured credential is the `active`
entry `gh auth status --json hosts` reports, so a GH_TOKEN/
GITHUB_TOKEN environment token that shadows the stored login is the
one read, `missing` names the env-token shadow and the re-login fix
and `unknown` is the fine-grained-token shape whose permissions stay
unproven), `ghFork` (whether the gh-signed-in account already holds the fork
`gh repo fork ashlrai/phantom --clone=false` creates — the artifact
`git remote add fork`, `git push fork` and `gh pr create` need —
`present`, `absent` or `unknown`, reported only when `ghAuth` reads `ok`
since `gh api` cannot answer under any other gh verdict; `absent` names
the fork command in text), `ghLogin` (the gh sign-in command —
`gh auth login` — emitted only for the `missing`/`unknown` `ghAuth`
verdicts a login answers, `absent` waits on the gh install and `ok`
needs none; the same action field the join reply's `ghLogin` carries,
the gh counterpart of `providerLogin` for the credential the fork
pull-request path needs), `providerSignIn`
(the codex/claude sign-in verdicts a bare `phm node join` advertises lanes
from — `ok`, `signed-out`, `unknown` or `absent` per provider) and
`providerLogin` (the same login command keyed per provider, emitted only
for the `signed-out`/`unknown` verdicts a login answers — `ok` needs none
and `absent` needs the install first — so a `--json` consumer fixes the
verdict without re-deriving the command, and absent when no reported
provider needs one) and
`checkout` (whether the working directory sits inside a phantom clone,
plus that checkout's dependency state — and, when the working directory
sits outside one, `foundElsewhere` names a phantom clone discovered at a
conventional location such as `~/phantom`, `~/Projects/phantom` or a
`phantom` sibling of the directory status ran from — preferring a tree
that carries `.git` over a bare extraction when both match, so the fix is
`cd` into the clone that already exists rather than a second `git clone`),
`gitRepo` (whether git can run
repository commands inside that checkout — `ok`, `unsafe`, `no-repo`,
`blocked` or `unknown`, emitted only beside a present checkout since
there is no repository to probe otherwise; `unsafe` is the "detected
dubious ownership" refusal container and multi-user filesystems raise
and names the scoped `git config --global --add safe.directory <path>`
fix in text, `no-repo` a checkout tree with no `.git`), `tree`
(whether the checkout's working tree carries the `src/`, `test/`,
`scripts/`, `docs/`, `site/` and `queue/` directories plus the root
files the documented commands cannot run without —
`package.json`, `package-lock.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `tsconfig.json`,
`vitest.config.ts`, `vitest.config.mock-compat.ts`,
`vitest.config.web.ts`, `vite.config.web.ts`,
`eslint.config.js` and `.mcp.json` —
the layer
`checkout.deps` sits above, since a sparse or partial clone installs
dependencies fine but still dead-ends at `npm ci`, `npm run dev`/`npx
tsx`, `npm test`, `npm run test:web`, `npm run build:web` and `node
scripts/verify-changed.mjs` — `complete`,
`sparse`, `partial` or `unknown`, emitted only beside a present
checkout whose `gitRepo` reads `ok`; `sparse` means a required
entry is absent and `git sparse-checkout list` proves
sparse-checkout active, naming the `git sparse-checkout disable` fix
in text, `partial` means one is absent and sparse-checkout does not
explain it — a tarball, copied directory or deleted files — naming
the re-clone fix, `unknown` the presence question could not be
answered), `upstreamRemote`
(whether the checkout's `origin` remote fetches the canonical
repository — the fetch half of the remote pair `forkRemote`'s push half
complements, and the one remote `git fetch`/`git pull` and
`verify-changed.mjs`'s `origin/master` diff base all read — `ok`,
`missing` or `unknown`, emitted only beside a present checkout whose
`gitRepo` reads `ok`; `missing` covers a fork-first clone — GitHub's
default — the sibling repositories' taught fork-`origin` layout, a
canonical remote under another name and a remote-less checkout alike and
names the `git remote -v`-guided fix in text — `git remote rename origin
fork && git remote add origin https://github.com/ashlrai/phantom.git`
when `origin` is your fork, `git remote rename <that-remote> origin` when
another remote already fetches ashlrai/phantom, `git remote set-url origin
https://github.com/ashlrai/phantom.git` when `origin` fetches an unrelated
repo or `git remote add origin https://github.com/ashlrai/phantom.git`
with no remotes), `forkRemote`
(whether a configured remote in that checkout pushes to a GitHub fork
of ashlrai/phantom — the local half of the artifact `ghFork` proves
tracker-side, and the remote `git push fork` names — `ok`, `missing` or
`unknown`, emitted only beside a present checkout whose `gitRepo` reads
`ok` since every other state has no repository git will operate in;
`missing` covers upstream-only remotes, unrelated remotes and a
remote-less checkout alike and names the doc's `git remote add fork
https://github.com/<you>/phantom.git` fix in text), `pushAuth`
(whether git can authenticate a push to that fork remote — the access
proof `forkRemote`'s url shape cannot give, since `git push fork` dies
on "could not read Username" for an https remote with no credential or
"Permission denied (publickey)" for an ssh remote with no authorized
key — `ok`, `missing` or `unknown`, emitted only beside a `forkRemote`
`ok` since every other state has no fork push target to authenticate;
`ok` is the transport's own check answering — `git credential fill`
returning a stored github.com password for https, a bounded BatchMode
`ssh -T git@github.com` reporting a successful authentication for ssh —
and `missing` names both documented fixes in text: `gh auth setup-git`
for https, an ssh-agent or deploy key for ssh), `originSync`
(whether the checkout's `origin/master` tracking ref matches the master
head `git ls-remote origin refs/heads/master` advertises — the freshness
half of the fetch side every remote verdict can pass stale, since
`verify-changed.mjs` anchors its merge-base diff, its authority-drift
"current master" rerun and its `git archive origin/master`
materialization on that one local ref and the "rebase onto
`origin/master`" advice reads it too — `current`, `stale` or `unknown`,
emitted only beside a present checkout whose `gitRepo` reads `ok`;
`stale` covers an absent tracking ref — a clone that never fetched
master — and a mismatch alike and names the `git fetch origin` fix in
text) and `disk` (free
space on the
home filesystem — `{freeBytes, verdict}` with `ok`/`low`/`unknown`
against the 20 GB floor the node pool holds jobs under, so a nearly-full
disk names the free-space fix before `npm ci` or a clone hits ENOSPC),
`memory` (the platform memory-headroom verdict — `{freePercent,
pressureLevel, verdict}` projected through the node pool's own
`assessHostHeadroom` floor, so `ok`/`pressure`/`unknown` against the
pressure levels a joined node's capacity sample would hold
`memory-pressure` under, so a thrashing machine names the close-apps fix
before `npm ci` or a test run dies), `capacity` (the compute
offer — `{slots, ramBytes, held}` from the node pool's own
`assessNodeCapacity` admission read over this machine's RAM and the same
memory and disk readings above, the pre-lease offer a join starts from —
`held` `null` when slots are on offer, an admission hold code when they
are not; advisory like `gitVersion`, never a `nextStep` blocker) and
`nextStep` (the single highest-priority missing prerequisite those
verdicts imply, in the order the fork pull-request path hits them — a fix
string, or `null` when no reported verdict names a blocker) and
`blockers` (the full ordered list behind `nextStep` — every reported
verdict that blocks the documented path, each as `{verdict, fix}` where
`verdict` names the readiness field that produced it, so an agent fixes
the whole prerequisite set in one pass; an empty array when nothing
blocks).
The bare plan itself —
the command `phm node join` names under `contributorFleet` — carries
`workDiscovery` (`phm fleet supply --contributor --json`),
`readiness` (`phm node contributor status --json`, the read-only command that
reports this machine's contributor-readiness verdicts and `nextStep`),
`nodeJoin` (`phm node join --owner <scope> --watch`, the works-today compute
enrollment — this machine joins the standalone node registry it creates
itself and keeps the session live; single-host, credentials never pooled,
the team pool staying by invitation) and
`guide`/`guideUrl` (the contribution-flow walkthrough's repo-relative path and
its fetchable URL — the same pairing `phm node join`'s reply and the supply
report carry) in `--json`, prints the work, readiness and compute pointers in
text and
names the
guide doc through the `today` list, so the first surface already answers where
the pickable work is listed, whether this machine is ready to contribute, how
it offers compute and
which doc walks the flow; every verb's
`--json` answer carries them too.
The [node router guide](NODE-ROUTER.md) has the contract.

## Run one job

Registration only proves the node exists. To watch the router hand work to
it, enqueue a harmless job and pull it. Jobs and nodes live in this
computer's private router state, so the smoke job is visible only to nodes
joined here:

```sh
phm node enqueue --job smoke-1 --owner acme --json
phm node plan --owner acme
phm node pull --node <nodeId> --session 1 --json
```

`plan` prints `smoke-1 -> <nodeId>` while the node is live and eligible. `pull`
returns the job and a `claim` carrying `token` and `leaderToken`; copy both
into `complete` (and `renew`, for real work — the lease lives 30 seconds, so
renew before it lapses or the job can be pulled again):

```sh
phm node complete --job smoke-1 --node <nodeId> --session 1 --token <token> --leader-token <leaderToken> --result done --json
phm node status --owner acme --json
```

`status` then reports `smoke-1` as `completed`. A job can require
capabilities (`--requires gh` also needs a `--probe-auth` heartbeat reporting
`ok`) and carries secret names, never values; a job no live node can take
stays pending and `plan` prints the fix. See the
[node router guide](NODE-ROUTER.md) for routing, leases and fencing.

## Leave

```sh
phm node leave --node <nodeId> --session 1 --json
```

Use the current session number and check for `"left":true`. An expired or
replaced session cannot leave a newer one; a refused leave answers
`"left":false` with `liveSession` naming the session that is live and a `next`
command that leaves it. When the node has no live session but its last record
expired, the reply names that session as `expiredSession` with the `next` leave
command that clears it — leave matches the record without a liveness check —
while a node that never joined or already left answers `"left":false` with
`"noRecord":true`, the same no-record distinction `beat` and `pull` print.

A successful leave also forgets the node's advertised profile — leave removes
the record, so a later join has nothing to diff against and a narrower
re-join would drop owner scopes, caps and the `--slots` bound silently. The
reply names what departed under `departed` (owners, caps and the slot bound,
minus the join-managed caps join re-derives — the `phm-<version>` marker and
the `omlx` lane caps) with `restore`, the re-join
that advertises the same profile again — run it, or pass your own
`--owner`/`--caps`/`--slots` to change the advertisement on purpose.

The current router uses a private local state directory shared by processes on
one host; joining does not connect separate computers over a network. The
`join` reply says the same — `"registry":"local"` in `--json` and a plain-words
line in text — so a first-time node never mistakes this for a shared fleet.
It also names the planned public enrollment under `contributorFleet` in
`--json` (`phm node contributor`, broker `not-deployed`, `workDiscovery` the
read-only `phm fleet supply --contributor --json` that lists the pickable
starter work, `readiness` the read-only `phm node contributor status --json`
that reports this machine's contributor-readiness verdicts, `nodeJoin` the
works-today compute join `phm node join --owner <scope> --watch` every other
contributor `--json` surface carries, and
`guide`/`guideUrl` the contribution-flow walkthrough's
repo-relative path and fetchable URL — the same fields the plan and every
verb answer carry) and in a
plain-words line naming those commands — the honest answer for a machine that
wants shared work beyond the SSH pool's computers-you-control scope (see
[The open contributor fleet](#the-open-contributor-fleet-planned) above). A
`join --json` refused after its arguments parse — an unsupported
runtime, a bad `--caps`, an unreadable store — carries the same
`guide`/`guideUrl`/`contributorFleet` fields on its error envelope, so a
first-run refusal still names this walkthrough and the works-today paths
instead of ending at the fix line.
See the [node router guide](NODE-ROUTER.md) for routing, leases, and this
limit.
