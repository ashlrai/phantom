# Multi-Mac compute pool

## Implemented SSH pool

The node router now has an opt-in SSH transport and a designated backup witness.
Use Macs on a network they already share and explicit SSH config aliases approved
for team devices. No DNS registration, paid service, discovery broadcast, provider
auth transfer or agent forwarding is added. See [Agent network](AGENT-NETWORK.md)
for complete setup and the runner contract.

Use the [fleet profile](FLEET-PROFILE.md) to compare and provision the Macs'
software and agent settings before enrollment. The profile does not enroll nodes.

The primary keeps queue input and publication custody. The backup durably records
every node-router transition as its replica and fencing witness. It accepts no
backup-origin admissions while the primary is live. Every primary admission must
reach this witness, so a disconnected primary stops admitting. After 15 minutes
without a primary heartbeat, the witness promotes the backup, increments its
fencing epoch and invalidates the old leader. A returning primary is demoted and
cannot reclaim leadership by sending a heartbeat. There is no independent election
from a copied queue. The witness clock is authoritative and clock regression fails
closed. Loss of the witness holds admission; two isolated machines cannot safely
provide both availability and exclusive admission without a shared authority.

Run `phm node watch --json` on both runner Macs. On the primary it sends heartbeats;
on the backup it checks for promotion. This is a foreground command, not an
installed service. Workers can also trigger the timeout check when they contact
the backup after primary transport fails. The primary's private mirror is evidence
only and is never loaded as admission authority. Do not reset either store to
recover an unavailable witness.

Secondary workers probe their own native Codex and Claude CLI sign-in status,
advertise only those lanes, pull fenced owner-scoped jobs and return result
references. Provider binaries are resolved without a `PATH` lookup: the first
executable regular file in the ordered allowlist `binaryCandidates` builds
(`resolveProviderBinary` in `src/core/drive/nodes/provider-binary.ts`) --
macOS package prefixes, user-level and Node-prefix bins, version-manager
shims, community-CLI install homes, then OS package locations: Linuxbrew's
prefix, the Nix and Guix profiles, per-user Snap and Flatpak exports, and
the system bins `/usr/bin`, `/bin`, `/snap/bin`. The later directories only
resolve when nothing earlier exists, so an existing installation keeps its
precedence. A lane is
advertised only when that exact path exits 0 for `login status` (Codex) or
`auth status --json` (Claude); output and auth files are never read. The probe
runs under `providerSessionEnv`, the allowlisted session env (identity,
locale, temp and CLI config dirs; inherited tokens never forwarded), so a CLI
whose sign-in lookup needs the account identity, like Claude's `USER`-dependent
auth check, is probed the way it will actually run. They check the host-local PAUSE and KILL
sentinels in the runs directory (`ASHLR_RUNS_DIR`, else `~/.ashlr-runs`) and stop the runner process group
when a lease cannot be renewed. Auth stays device-bound: never copy `~/.codex`,
`~/.claude` or any auth directory. Publication remains exclusively on the primary
through the existing `publish.sh` path. Backup promotion grants compute admission,
not publication authority.

`phm node list --json` and `phm node status --json` on a configured Mac show the
configured team scope, per-node lanes, load (`usage`, permille; `null` until a
heartbeat reports one, never a fabricated 0), heartbeat and
expiry timestamps, plus the active runner and fencing epoch. Expired nodes remain
visible. Unknown local sign-in never qualifies a provider lane.

This transport extends the existing DriveNodes queue adapter. It does not migrate
`ready.tsv`, install or modify dispatchd, or make the provisional node queue the
production driver queue. A host-owned runner must implement the documented worker
contract; existing dispatchd work must remain isolated until a shared claim adapter
is commissioned. The Agent Bus and A2A contracts remain coordination and context
surfaces, not a second admission authority. No message sending is introduced.
Child diagnostics and provider output are discarded. The reference runner below
adds private result artifacts and metadata-only outcome rows.

## Reference runner (Security review before installation)

`phm node run-once [--json]` implements `phm-node-worker/v1`: it reads one JSON
object from stdin and writes only `{"resultRef":"node-results:<jobId>"}` on
success. A refused or failed request returns a nonzero exit with a fixed stderr
message and no stdout; an argv usage refusal instead answers `--json` with the
standard `{schemaVersion, command, error}` envelope every node verb prints, so a
machine caller always gets one parseable object or none.
Input is limited to 16 KiB and five seconds; execution has a 60-second deadline
inside the worker's existing 30-minute ceiling. No executable is installed here.

The closed request contains `protocol`, the router's running `job` view
(`id`, `owner`, `state`, `requires`, `pack`, `secrets`) and its exact `claim`
(`nodeId`, `session`, `jobId`, `token`, `leaderToken`, `expiresAt`). Secret lists
must be empty. Job IDs must be a single filename component: an alphanumeric
character followed by at most 119 alphanumerics, dots, underscores or hyphens.
Unknown fields and packs are refused; requests cannot supply commands or prompts.
The worker adds an optional `providerBinaries` lane receipt (for example
`{"codex":"/usr/local/bin/codex"}`) naming the absolute binary its probe signed in
with, one entry per required provider lane. It is a witness, not a command: the
runner accepts only allowlisted candidate paths and refuses the request unless its
own resolver returns the same path.

A runner reply carrying `packError`, `codex: "error"`, or a nonzero exit is a
failed attempt: the worker releases the lease (the job returns to pending) and
never completes it. Its JSON records `held: "runner-error"`, a `reason`
(`pack-error`, `codex-error` or `runner-exit-nonzero`), the `pack` and the
consecutive `failures`. The slot pulls once more in the same session; a second
consecutive failure of the same pack is released with `--decline`, so another node
takes it, and a success resets the count.

When the `packs` probe answered with a non-empty list, that list is
authoritative: a pulled job whose `pack` it does not name is declined before
spawn (`unsupported-job`, with `--decline`) instead of spending a runner
attempt on a guaranteed `pack-error`. An empty or failed probe stays
ambiguous, so the runner itself still decides those jobs.

### `codex-file` scratch directory

`runCodexFilePack` (`src/core/drive/nodes/codex-pack.ts`) is the reference for the
host runner's `codex-file` pack. It creates `~/.ashlr-runs/node-work/<jobId>/`
as a new, empty mode-0700 directory, runs the resolved binary as
`codex exec --sandbox read-only --skip-git-repo-check -C <scratch> -` with the task
text on stdin only, and removes the directory afterwards. On success it keeps the
last 48 KiB of stdout and writes an immutable mode-0600
`~/.ashlr-runs/node-results/<jobId>.json` artifact
(`{schemaVersion:1, jobId, pack:"codex-file", completedAt, result:{codex, output}}`),
returning `node-results:<jobId>`; error replies write no artifact. It never uses the home directory as `-C`.
A pre-existing scratch directory, a missing binary or a receipt mismatch is
refused before spawn. Errors return `{"codex":"error","packError":"<code>"}` and
the runner must exit nonzero.

| Pack | Fixed action | Boundary |
| --- | --- | --- |
| `shell-check` | Node prints a constant health marker | Permission sandbox, no filesystem/child/worker/addon grants, empty environment, no shell, 10-second timeout and 1 KiB output cap |
| `omlx-chat` | Ask the configured local model to reply `OK` | Enabled local lane required; POST only to `http://127.0.0.1:8000/v1/chat/completions`, no redirects or credentials, 16 generated tokens and 16 KiB response cap |

These are health-check packs. Node's permission model is not a general hostile-code
or network sandbox; the shell pack executes only compiled-in code. The chat pack
has no tools and never executes or persists model text. Extending either action
requires review of the execution boundary. There is no cloud fallback.
The oMLX model directory must match the selected catalog repository's basename;
oMLX accepts directory names even when a model has an API alias. See the
[upstream model naming contract](https://github.com/jundot/omlx#per-model-settings).

The runner binds the claim to the configured node and owner, renews with the
witness before work, every three seconds, and before recording a result. Loss of
the lease or a stop sentinel aborts the action. The worker still owns capacity
checks and process-group termination. Only the worker's fenced `complete`
transition establishes queue completion; a local artifact alone proves no completion.

Results are immutable mode-0600 files at
`~/.ashlr-runs/node-results/<jobId>.json`, with claim tokens and output byte counts.
The directories must be owned, real and mode 0700. The reference resolves on the
executing node; collection by the primary uses its existing trusted SSH access,
not automatic replication. `~/.ashlr-runs/metrics/jobs.jsonl` receives `finish`
rows with `succeeded`, `failed` or `fenced` outcomes, never transcripts or error
details. Invalid requests write nothing. SIGKILL cannot emit a final row.
An orphan artifact after a crash or failed completion is evidence to reconcile
against the witness; retries never overwrite it. Use a new job ID after reconciliation.

After Security reviews the worker execution path, an operator can provision a
mode-0755 regular, owned wrapper with safe parents (no symlinks), checked by
`checkDriveExecutable`. Replace both absolute paths with reviewed installations:

```sh
#!/bin/sh
[ "$#" -eq 1 ] && [ "$1" = run ] || exit 2
unset NODE_OPTIONS NODE_PATH
exec /absolute/path/to/node /absolute/path/to/phantom/dist/cli/index.js node run-once
```

Then use `phm node worker --runner /absolute/path/to/reviewed-node-runner --json`.
Do not install this worktree over live fleet machinery. No Security pin, runner
installation, production execution or primary artifact collection is claimed here.

## Small Mac enrollment and admission

After installing the reviewed Phantom build, enroll each additional Mac with
`phm node join --owner mason --primary primary-mac --backup backup-mac --json`.
The node ID defaults to a sanitized hostname. Subsequent `phm node join --json`
uses the saved identity and preserves primary/backup roles. SSH trust and each
provider's local sign-in remain prerequisites; join does not discover devices or
install a runner. The reply also reports `installedClis` -- community agent CLIs
whose binaries are installed on the joining machine, found by file presence
only -- and, when the probe finds any, `capsHint`: the comma-separated `--caps`
value that keeps every probed lane (local-model caps included, since the
pool-side join takes `--caps` verbatim) and adds the installed CLIs. A join
that detects no codex/claude sign-in or local model lane names the CLIs in its
`note` with the explicit join that advertises them:
`phm node join --node <id> --caps <cap[,cap]> --slots <n> --json`; a join that
did advertise lanes carries the same explicit re-join in its `note` only when
installed CLIs remain unadvertised, so the command is never printed twice.

Admission is one per-node function (`src/core/drive/nodes/admission.ts`)
that the worker, `phm node join`, the router and `phm nodes` share. It admits
a new job only when every whole-host gate holds, measured across all
processes on the computer, not only Phantom's: free memory share, normal
kernel pressure, used swap, swap-out rate, free disk and one-minute load per
core. Limits scale with RAM:

| RAM | Slots | Free memory | Swap ceiling | Load per core |
| --- | --- | --- | --- | --- |
| up to 12 GiB (8 GB Mac) | 1 | 20% | 4 GiB | 1.5 |
| up to 24 GiB (16 GB Mac) | 3 | 20% | 6 GiB | 1.5 |
| up to 48 GiB | 8 | 15% | 12 GiB | 2 |
| larger | RAM ceiling (64 at 128 GiB) | 15% | 48 GiB | 2 |

Every tier needs 20 GiB of free disk and under 100 swap-outs per minute.
Override any limit per node in `~/.ashlr/fleet-profile.json`
(`maxCliAgents`, `memoryFloorPercent`, `maxSwapGb`, and optional
`minFreeDiskGb`, `maxLoadPerCore`, `maxSwapoutsPerMin`); an override never
lifts slots past the RAM ceiling: the larger of 4 GiB or 30% of RAM is
reserved and each `codex-file` slot budgets 1 GiB, capped at 64. A refusal
reads in plain words, for example `muse: swap 8.5 GB used (ceiling 4 GB),
refusing`, in the join reply, the worker result and the `phm nodes` row. The
router skips a node whose beat telemetry is over a gate and offers its work
to the next least-loaded node. Unknown pack RAM estimates remain 4 GiB: an
unmeasured pack needs one 4 GiB slot to fit, while advertised slots stay in
the shared codex-file lease currency. Unknown memory, swap or disk telemetry
holds admission; runtime pressure stops the worker.
On macOS the kernel reading is vm_stat/sysctl; on Linux it is /proc/meminfo
(MemAvailable and used swap) plus /proc/pressure/memory PSI `some avg10`, where
under 10 is normal and 10 or more holds admission as memory pressure. On Windows
it is one inbox PowerShell CIM snapshot: `Available MBytes` over physical RAM,
used pagefile as swap, and `% Committed Bytes In Use` bands (under 80 normal,
80–90 warning, 90+ critical). A platform with no reader reports
`memory-unmeasured` and stays held.
A worker launches one bounded batch
of up to its RAM slot ceiling concurrently under one session, waits for every
started slot, then leaves. When the first slot learns something that holds for
the whole batch (an empty pull, a host hold, no free host slot, or an
unreachable pool), the remaining slots reuse that answer instead of repeating
the SSH round trips, and the cycle's line collapses identical outcomes into one
entry with a `count` (plus `skipped`). A cycle that claims no job records an
idle streak under `node-pool/worker-backoff.json`; the next cycle waits 15 s,
30 s, 60 s and so on, up to 5 minutes, before it joins, and the cycle's line
reports `backoffMs` and `idleCycles`. One productive cycle resets the streak. A
worker whose stdout is a terminal records the streak but never waits. No
permanent supervisor is installed. Disk telemetry
covers the home filesystem; the runner's existing DISKGUARD must also cover
checkout and artifact volumes. Pressure checks target three seconds, subject to
bounded synchronous telemetry and SSH delays. These checks add to DISKGUARD.
Use independent per-node lanes; no sharded-inference speedup has been measured.
iPad Pro and phone are mobile control surfaces, not compute nodes.

Worker identities on the same OS account share that physical host budget through
atomic slot leases, even with different `ASHLR_HOME` directories. The registry is
`~/.ashlr-runs/node-host-slots/<hardware-digest>/<boot-uuid>/`, using the OS account
home rather than the process `HOME`. The hardware digest and boot UUID come from
the macOS IOPlatformUUID and boot-session readers or, on Linux, the machine-id
(`/etc/machine-id`, falling back to the D-Bus copy) and kernel boot_id, or on
Windows the MachineGuid registry value and a SHA-256-derived boot UUID from
`LastBootUpTime` ticks -- each under separate digest domains so the platforms
never alias one machine record. New directories are 0700 and lease files 0600;
symlinks, ambiguous identity, malformed state and unsafe permissions hold admission.
The lowest free slot is leased before pull and released only after runner close.
Exhaustion reports `slots: 0, held: host-slots-exhausted`; unmeasured registry state
reports `host-slots-unmeasured`. `phm node status --json` includes local `capacity`.
Heartbeats send the same slot count in `--slots` and in the capacity sample: this
session's running jobs plus the host's free slots. Host-slot and CPU holds send
zero slots without a sample, so the pool shows that host's capacity as unknown.
Reservations are never stolen on timeout or worker PID death: a detached runner
may still be alive. After a crash, drain/stop all workers and runners before any
manual registry cleanup; a reboot selects a fresh boot directory automatically.
All sibling workers must run the coordinated build. Different OS accounts need
a separately commissioned shared registry; per-account budgets must not be added.

The optional trusted per-pack resource hint is `memory-bound` or `cpu-bound`.
`codex-file` and `shell-check` ignore load average. `omlx-chat` requires measured
CPU parallelism and load, with room for one additional runnable task. Missing CPU
telemetry reports `cpu-unmeasured`; insufficient headroom reports `cpu-pressure`.
The worker checks the actual claimed pack before spawn and throughout execution.

Share reviewed project MCP and skill files with the same checkout revision, and
credential-free Phantom connector profiles with local vault bindings. There is no
automatic profile sync or Cursor credential copy. The
[agent-network guide](AGENT-NETWORK.md) and
[example](../examples/node-pool/README.md) describe the boundaries.

## Earlier hosting decision

The historical decision below describes the original single-Mac deployment and
hosted-box options. Its hardware inventory and recommendation predate the opt-in
multi-Mac pool above; its auth, publication, cost and host-control boundaries remain
applicable to hosted-box pilots.

### Drive node options

This is a decision document for where `phm drive` capacity should run. The
supervisor and queue come from the queued driver change sets: `phm queue`
(DRIVER-1) owns the `queue.v1` store at `~/.ashlr-runs/queue/queue.v1.json`,
and `phm drive` (DRIVER-2) runs serial ticks that reap finished workers,
publish successful jobs through `publish.sh`, and admit READY jobs into
pools within their floors, ceilings and a global ceiling. Neither change set
is merged yet; this document uses their documented contracts and decides the
node layout they should target. It does not re-decide those contracts. For
the system they plug into, see [Architecture](ARCHITECTURE.md).

A "node" here is wherever a claimed job actually executes. Three things stay
fixed regardless of this decision:

- **The Mac keeps queue and publish custody.** `queue.v1` relies on
  local-filesystem atomic rename and an exclusive lock file, `publish.sh`
  runs under `phantom exec` on the trusted host, and dispatchd remains the
  fallback scheduler until an authorized cutover. Do not mount the queue
  directory over a network filesystem, and do not hand publication to a
  worker node.
- **Auth stays device-bound.** Provider CLI sessions live on the machine
  where a human signed them in. `~/.codex`, `~/.claude` and every other auth
  directory are never copied between machines; the driver bridge contract
  already excludes access to `~/.codex` auth.
- **PAUSE and KILL are host-local sentinels.** Every node that runs workers
  needs its own copies; a node without the sentinels is a node that cannot
  be stopped from here.

The Mac is the only local hardware. The existing Grok Bot box is a hosted,
vendor-operated Linux machine shared by all of Mason's Grok Bot agents.
It is remote capacity, with a different trust boundary from the Mac.
Existing subscriptions do not establish spare capacity or permission to spend.

## At a glance

| Node | Security boundary | Cost | Capacity | Latency | Worst failure mode |
| --- | --- | --- | --- | --- | --- |
| Grok Bot box, headless | Hosted shared Linux; vendor and co-agent credential exposure | No new spend authorized; existing plan limits apply | One shared machine; headroom unverified | Remote dispatch plus process spawn | Shared-host compromise or outage |
| Cursor cloud agents | Vendor compute; untrusted PR back | Included pool, then API rates | Elastic burst | Minutes per task | Silent spend past intent |
| Devin and Codex cloud pools | Vendor compute behind existing lanes and gates | Devin ACUs; Codex plan limits | Elastic within plan caps | Minutes; async PR delivery | Budget holds; PR never opens |
| Small paid VM | Live auth on rented hardware | About $5 to $15 per month | Small fixed box | Always-on, remote | Credential surface on rented disk |

## Option A: the Grok Bot box as a headless node

The existing hosted shared Linux box provided with Grok Bot is a possible
remote worker, subject to qualification before any pilot.

- **Security boundary.** The vendor operates the host, and all of Mason's
  Grok Bot agents share that machine. Codex and Claude CLI sessions signed
  in there are usable by every agent on the box. Device-bound sign-in does
  not isolate one agent from another or remove vendor access. Mason must
  approve that exposure before signing in through each CLI's native flow.
  Never copy auth directories from the Mac. A fresh `~/.ashlr` home,
  worktrees and environment stripping are required hygiene, not proof of
  credential isolation from other agents or the host operator. The box
  needs its own PAUSE and KILL sentinels and a tested remote stop path.
- **Cost.** No new spending is authorized. Reuse is conditional on verified
  existing plan coverage, included usage and compute limits, with on-demand
  billing disabled. Remaining allowance, CPU, RAM and concurrent usage by
  other agents are unverified; hold admission until checked. Signing in on
  another host does not establish an additional account allowance. See the
  [Grok Bot companion's billing boundary](GROK-BOT-COMPANION.md#allowance-resets-and-billing).
- **Capacity.** One shared machine, contending with every agent on it.
  There is no measured throughput increase or qualified worker ceiling.
  Current engineer rules keep heavy builds and full suites on the Mac
  pools. This decision does not change those rules. Mason must explicitly
  approve any later routing change after capacity and isolation evidence;
  a pilot here is limited to approved lightweight work.
- **Latency.** Dispatch and result delivery cross a remote network boundary.
  Process spawn on the box is only part of the latency; transport and repo
  access must be measured. Existing authenticated access is a prerequisite,
  not an assumption that the box shares the Mac's LAN or credentials.
- **Failure modes.** Provider or network outage, shared-agent resource
  contention, host restart, disk exhaustion and cross-agent credential use.
  Lost transport leaves claims for reconciliation on the Mac; it must not
  trigger duplicate dispatch. Expired subscription sessions hold launches
  until Mason restores sign-in. Provider maintenance and host custody are
  outside the Mac's control.

## Option B: Cursor cloud agents as burst capacity

Cursor's hosted cloud agents, used as overflow when local pools saturate.

- **Security boundary.** A separate trust domain, same shape as the existing
  cloud lanes. Task text and repository access move to the vendor's
  infrastructure; the agent works from GitHub and returns a branch or pull
  request. That delivery is untrusted input until the standing merge gates
  and Needs-you triage evaluate it; a cloud PR is a proposal, never a merge.
  No local credential, token or auth directory crosses to the vendor.
- **Cost.** Usage-based, not free. Cloud agents exist on the Premium tier
  ($30 per month) and above, and bill at the selected model's API rate:
  draws on the plan's included usage pool first, then on-demand prepaid
  credit. A spend limit is configured at first use. Third-party models bill
  separately at API list price. Burst is cheap to start if the plan is
  already paid for; the marginal cost of real work is real API spend.
- **Capacity.** Elastic and the widest burst of any option: many agents in
  parallel, each in its own environment, bounded by the spend limit and plan
  rather than by local hardware.
- **Latency.** Minutes per task for environment provisioning and clone.
  Wrong for latency-sensitive serial dispatch; right for absorbing a sudden
  queue spike.
- **Failure modes.** The included pool or spend limit running out mid-burst
  quietly changes the marginal cost of the next job. Sessions time out. A
  session that never opens a PR leaves an expired task, not a delivery.
  There is no mid-session readback comparable to a local worker's
  transcript, so the delivery contract is the only evidence channel.
  Provider outage or model changes are outside local control.

## Option C: Devin and Codex cloud sessions as remote pools

The lanes Phantom already operates, modeled as driver pools with their own
floors and ceilings.

- **Security boundary.** Already answered, which is this option's strongest
  property. Devin runs on a `cog_` key held in the macOS Keychain behind an
  ACU ledger, and Devin PRs merge only at a stage that names Devin with
  judges from two different model families ([DEVIN.md](DEVIN.md)). Codex
  cloud tasks run under the account's own product limits and likewise
  deliver through pull requests. Every delivery lands behind the standing
  gates; nothing in this option changes the merge boundary. Devin's training
  opt-out and per-repository GitHub integration are the two decisions that
  matter before private code goes to it.
- **Cost.** Metered on both sides. Devin bills in ACUs against the
  configured ledger (default estimate $2.25 per ACU, per-session cap 10,
  per-day 30, reserve 10; the ledger is a local estimate, not a provider
  balance). Codex cloud draws on the ChatGPT plan's own included limits.
  Neither is free burst.
- **Capacity.** Elastic within plan caps. Devin's defaults cap concurrency
  at 2 sessions, fleet launches at 1 at a time and 3 a day; Codex follows
  its account limits. Giving each lane its own pool ceiling lets the driver
  mix local and remote work without one starving the other.
- **Latency.** Minutes to provision, asynchronous delivery by pull request.
  Remote pools suit parallel backlog work; they are the wrong shape for the
  serial supervisor tick itself, which stays local.
- **Failure modes.** Budget gates refuse launches (paused, reserve, per-day
  or concurrency caps). A lost create response holds the session's whole
  ACU cap until settlement evidence arrives (the uncertain-create rule in
  [DEVIN.md](DEVIN.md)). A refused key, a missing GitHub integration or a
  session blocked on a human all leave tracked, named failure states. A PR
  that never opens leaves an expired task (12 hours for Devin), not a
  delivery. These modes are already implemented and tested in the lanes,
  which is more than any new remote path can claim.

## Option D: a small paid VM

A rented always-on Linux box running workers headlessly. Cost is listed
here; nothing is provisioned.

- **Cost.** A Hetzner-class shared-vCPU VM (2 vCPU, 4 GB RAM, 40 GB disk)
  lists at about 4.5 euros per month before tax; a build-comfortable 8 GB
  class runs about 9 euros to 15 dollars per month depending on provider.
  Recurring spend is owner-reserved under AGENTS.md, so this option needs
  Mason's explicit approval before anything is created.
- **Security boundary.** Like option A, this is provider-hosted hardware.
  A separately administered VM could reduce co-agent sharing, but that
  isolation would need verification. The same device-bound rule
  applies, so Mason would sign in natively on the VM, which puts live Codex
  and Claude session material on hardware inside a provider's physical and
  hypervisor control. Add SSH attack surface, disk persistence on rented
  storage, an ongoing patching burden, and a real gap in today's auth model:
  Devin's key lives in the macOS Keychain only, and `phantom exec` needs
  Phantom Secrets installed and initialized on the VM. Neither hosted
  option inherits the Mac's physical custody; relative capacity is unverified.
- **Capacity.** Small and fixed. 4 GB is tight for typecheck-and-test-class
  heavy steps, so the memory-admission model would queue most parallel work;
  resizing upward costs more. Roughly one modest worker's worth of steady
  capacity.
- **Latency.** Remote like the Grok Bot box: every dispatch crosses the
  network. The queue stays on the Mac; a partition pauses admission and
  requires reconciliation before retry. Moving queue custody is outside
  this decision.
- **Failure modes.** Provider outage or billing suspension; SSH
  misconfiguration or lockout; unpatched vulnerabilities; OOM on heavy
  steps; snapshot and image drift; credentials persisting on rented disk;
  and the quiet one, a forgotten VM that keeps billing.

## Recommendation

Keep the Mac as the local execution, heavy-build and full-suite host, with
sole queue and publish custody. Prefer qualifying the existing Grok Bot box
(option A) for approved lightweight remote work before buying another VM.
This is conditional reuse, not permission to sign in or launch workers:
the hosted shared credential boundary and plan coverage must first be
accepted by Mason. Option A avoids a new VM bill if existing coverage is
verified; it has no owned-hardware security advantage over option D, and
sharing it with all Bot agents adds exposure. A separate VM might offer
better isolation, but its extra bill is not approved. Defer option D.

Keep Devin and Codex cloud sessions within their existing gated budgets
(option C), and Cursor manual-only (option B, no adapter exists). No new
spending, on-demand billing, tokens or paid resources are authorized by
this decision. If qualification fails, keep execution on the Mac and within
already authorized remote lanes; do not purchase replacement capacity.

## What Mason must do

1. Before any box pilot, verify existing plan coverage and limits with
   on-demand billing disabled, and decide whether every agent on the hosted
   shared Linux box may access the proposed CLI sessions. Only after Mason
   approves that exposure may he sign in to Codex and Claude there himself,
   through each CLI's own login flow. Never copy `~/.codex`, `~/.claude` or
   any other auth directory from the Mac or anywhere else.
2. Install Node 22.15 or later and Phantom on the box (published package or
   source checkout) and let it create a fresh `~/.ashlr` home; do not clone
   the Mac's `~/.ashlr`.
3. Sign in `gh` on the box under his own GitHub account so workers can fetch
   and push their branches.
4. Qualify an authenticated channel to the Mac's bridge using existing
   authorized access, such as SSH if already available; create no new
   tokens. The `phm-drive/v1` bridge is a local subprocess contract, not a
   remote transport. The Mac remains the sole `queue.v1` claim and custody
   authority; the box must not create an independent production queue.
   Do not share `~/.ashlr-runs/queue/` over a network filesystem. Without a
   qualified channel, hold the box pilot.
5. Give the box its own memory-admission state directory and its own PAUSE
   and KILL sentinels; confirm PAUSE prevents launches and KILL stops an
   active synthetic worker through the remote control path before trusting it.
6. Rehearse before cutover: `phm drive --once --dry-run` on the box against
   synthetic queue state, then an approved lightweight one-pool pilot.
   Keep heavy builds and full suites on the Mac pools. The pilot and
   dispatchd must share the Mac's atomic claim authority; otherwise stop
   or isolate dispatchd from pilot jobs before admission. Keep dispatchd
   available for rollback after pilot claims are reconciled.
7. Keep Devin's ACU budget and any future Codex cloud pool ceilings where
   they are today; set a Cursor spend limit before treating cloud agents as
   burst, and do not build the paid VM without a separate decision.
