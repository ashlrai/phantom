# Local machine telemetry

Enable `telemetry.machine.enabled = true` in Phantom configuration, then run
`phm resources sample --json`. Collection is disabled by default. Disabled
telemetry performs no collection or fleet writes. Help and invalid arguments do
not sample. Unknown flags, bind addresses and URLs are rejected. The command
updates only `resources.machine` in `~/.ashlr-runs/fleet.json` and prints the
observation. It uses bounded local files and fixed nonprivileged OS commands,
without network, shell commands, listeners, sudo or provider credentials.

The existing dispatch resource read invokes the same adapter even when provider
readings come from cache. An external queue must deliberately adopt this adapter;
this source change does not install or activate another controller or service.

## Queue controls and verified roots

Current `dispatchd.status.v1` has aggregate running counts, not PID rows. Only
that exact schema gives `paused: null` the meaning not paused; a nonempty reason
means paused, and malformed/missing state is unknown. The legacy PID-array
`running`/`jobs` parser and its memguard forms remain available for descriptive
compatibility: pause/paused or `{paused:true}` pauses, normal/run/running/resume
or `{paused:false}` clears, and missing/unrecognized state is unknown. Counts
and legacy PID labels do not prove current process ownership.

The default TS reader independently verifies current-user launchers with a cheap
numeric/comm census and targeted ownership inspection. It binds exact protected
`.line`, `.base`, `.dispatched` and optional per-job `.root-owner/owner.json`
metadata to a canonical physical worktree, source-tagged process start and the
current boot. Prompt paths may use any owned regular file inside the existing
queue prompt namespace; prompt contents are never read. Protected metadata and
coverage are checked again before returning. Unknown, changed, duplicated or
incompletely inspected roots remain unknown, never a fabricated empty fleet.
An actually complete healthy empty inspection can report known empty. Retained
run-directory history is enumerated completely, up to 65,536 entries within the
same five-second budget; only dispatch markers occupy the bounded root list.
Malformed current markers and enumeration exhaustion remain unknown.

Dispatcher aggregate running counts also include worktree/cwd sessions and
launch grace; a retained `.dispatched` or `.rc` alone does not establish liveness.
The conservative reader requires the inspected launchers, protected dispatch
witnesses and fresh aggregate coverage to agree. Direct sessions or retained
markers that cannot be reconciled therefore leave attribution unknown; this
reader does not infer their PID ownership or alter controller records.

Process-start `ps-lstart` is an observational second-resolution identity, not a
cryptographic execution witness or launch permission. All root output is bounded
metadata: job ID, PID, start/boot references and an ownership-binding digest.
No raw arguments, home/worktree paths, prompts, environment or credentials leave
the reader. Linux boot identity uses the kernel boot ID; Darwin uses the existing
boot-session/machine identity semantics. A five-second reader budget aborts owned
OS probes and returns unknown on an async dependency timeout; no worker is killed.
This is not a guarantee that an uninterruptible kernel filesystem call can be
cancelled. Metadata command probes have independent 1.5-second/output bounds.

## Measurements and attribution

Host CPU percentages use per-core counter deltas from a prior observation,
without sleeping; the first sample has null percentages. Load averages are OS
1-, 5- and 15-minute values. Process CPU is an OS-reported average with 100% equal
to one core; it is not the host counter interval. A numeric start-bearing `ps`
snapshot must match each verified root start before attributing its PPID tree.
Descendants outside the original process group are included. Overlapping root
trees become unknown rather than double-counting descendants. Reparented or
other unattributed processes are not silently claimed.

`processAttribution` reports observed/attributed/unattributed process counts,
OS-average CPU and process RSS from that same numeric census. Process RSS can
count shared pages repeatedly and is not unique physical host RAM. Its
unattributed RSS is a process-census remainder, never host used RAM minus fleet
RSS. Unknown root coverage leaves attribution/remainders unknown while
independent host RAM, CPU and disk observations remain available. Darwin
per-process swap remains unknown.

macOS RAM free is free plus speculative pages from `vm_stat`, with OS free-memory
fallback. Linux uses `MemAvailable` from `/proc/meminfo`; used RAM is total minus
available RAM. Disk free is reported for each local mounted volume. All memory,
swap and disk counters use bytes. Darwin pressure uses kernel pressure level,
`memory_pressure -Q` free percentage and `vm_stat` pageouts. Unprivileged
`powermetrics` may report GPU/ANE residency; denial or timeout yields null.
Linux optionally reads the primary DRM device's GPU busy counter; unsupported
accelerators remain null. Metric commands run concurrently with 100 ms bounds;
root verification has its separate bound. Actual total latency must be measured
under the dispatch host's workload before adoption.

The additive `osSensors` snapshot uses the [platform sensor contract](CROSS-PLATFORM.md#os-sensor-contract)
for compressed physical memory, thermal observations and native pressure
signals. It shares existing macOS probes and has its own two-second deadline
for additional providers. Linux reports PSI; Windows reports CIM commit pressure
and pagefile usage, while Unix load average remains unsupported. Existing
pressure, attribution and admission fields retain their meanings. Older stored
samples may omit `osSensors`; consumers must preserve that unknown state.

## Advisory math and persistence

`advisoryHeadroom` preserves the historical calculation
`floor(freeBytes * 0.75 / estimatedJobRssBytes)`. The estimate is the larger of
1 GiB (or the configured positive estimate) and the largest measured job RSS.
Unknown roots, swap growth, paused/unknown guard, missing process measurements
or critical pressure yield zero advisory slots. `headroom` is null. This is not
a new 25% automatic reserve, launch permission, resource cap or admission policy;
existing kernel guards, routing, quotas and slot caps remain unchanged.

Swap growth uses a recent same-platform baseline: first, reversed-clock,
cross-platform or older-than-five-minute baselines are unknown, growing swap is
positive and shrinking swap clamps to zero. Persisted numeric baselines support
successive one-shot invocations. Consumers must check `sampledAtMs`; history or
a failed write is never proof of current capacity.

Fleet writers share `fleet.json.machine.lock` using the existing owner/identity
lock. Contention or unsafe state preserves the prior file. The adapter re-reads
valid latest fleet state after probes, preserves unrelated fields, writes an
exclusive temporary and atomically replaces the file only after its race check.
Malformed, symlinked, hardlinked, unowned or group/world-writable state is not
replaced. This cannot serialize a legacy writer that ignores the shared lock.

## Unified fleet compute map

In Verse or desktop, choose **Fleet world → Compute & agents**, **Company → Fleet map**,
or **Add pane → Fleet → Fleet compute**.
The same agent selection and detail pane work in 2D and 3D. Orbit, tilt and zoom
use CSS perspective; no rendering dependency or fixture graph is loaded.

`GET /api/verse/fleet/control/compute` returns `fleet.compute.v1` from
`src/core/fleet/compute-view.ts`. It is read-only and accepts no query parameters.
Each source reports `loaded`, `invalid` or `unavailable`. Reads are regular-file,
no-follow and capped at 2 MiB. Node inventory comes from `$ASHLR_HOME/nodes/nodes.json`
and the node pool's `primary-mirror.json` / `nodes.json` witness; the freshest
heartbeat wins per node (ties use the state observation time). Inventories are
capped at 512 nodes per source and 512 claims per node, with `truncated` reported.
An explicit node-pool config binds the local machine to an enrolled node. Otherwise
it is labelled as an independent local host, without guessing a primary/Muse alias.

Node liveness follows the heartbeat cadence, not a record's 30 s claim TTL. An
idle worker beats about every 62 s (one run plus the launchd loop's 15 s sleep),
so a node is `ready` within max(90 s, 3 × cadence), `stale` until max(300 s,
twice that), then `offline`. A `heartbeat_s` or `cadence_s` in
`node-pool/config.json` overrides the 62 s default. Claims still need an unexpired
record.

Worker homes are discovered as well. These are sibling `$ASHLR_HOME-*`
directories with a `node-pool/config.json` (for example `~/.ashlr-mbp1`), plus
any absolute paths in `ASHLR_NODE_POOL_HOMES`. Their pool files merge into the
inventory on the same freshest-heartbeat rule. A worker configured there whose
record is absent is listed as `unknown`.

The additive `machines` array groups nodes per Mac:
- workers configured on this computer belong to this Mac;
- `<host>-w<N>` belongs to `<host>` when that host is a pool node;
- any other node is its own Mac.

Lane `quotaOk` is the dispatcher's own verdict when present. Otherwise, for the
promo lanes, it comes from a fresh pools-balance gate. Every other lane stays
null and the UI shows nothing for it.

Worker beats now include optional `--host-stats <JSON>`: a closed numeric schema
of sample time, uptime, CPU counters, load averages, RAM and free disk. Older nodes
stay visible with unknown host metrics. These observations never influence admission.
The local host uses Node OS counters, statfs and one bounded memory probe
(`memory_pressure -Q` on macOS, `/proc/meminfo` on Linux); there are no network
probes. RAM used here means physical total minus memory the OS reports as available
to new work — the macOS reclaimable-inclusive free percentage or Linux MemAvailable,
falling back to OS free pages when the probe is unreadable — rather than
working-set attribution.
Pressure and memguard state are available only from a fresh existing machine sample.

Quota verdicts, admission fields and the 24-hour publish count require a readable
dispatcher tick at or before report time and at most 60 seconds old. For other
ticks these fields are `null`. `dispatcherAt` keeps the readable observation time,
and lane hard caps show the last reported configuration. When an embedded admission
record supplies `ts`, it must match `last_tick`. Older records without `ts` use the
enclosing tick for freshness and leave `admission.observedAt` unknown.

Node pool capacity. Each node also carries its advertised `caps` (null when none were
reported). The payload adds `hosts` and `pool`, a rollup from `src/core/fleet/compute-hosts.ts`
that groups workers per physical Mac (mbp-w1 + mbp-w2) and sums advertised slots of
live (ready) workers per host and fleet-wide next to the slots the host's RAM alone would
allow, so oversubscription is visible. Node records carry no hostname, so grouping uses
evidence two Macs cannot share: identical RAM total, identical core count and a boot time
(sample time minus uptime) within 10 seconds. Nodes with no host-stats are not placed on
any host; they are counted as `unplacedNodes`. A sum with any live worker's slots
unreported is `null` (rendered unknown), never zero. A live worker advertising zero slots
is shown as held; the held reason (memory-pressure, disk-pressure, ...) is not stored in
the node record, so the view says "reason not recorded" instead of guessing. Both fields are
optional: older servers omit them and the map says the rollup is unavailable.

Per-core sparklines retain up to 32 observations in the view. The first sample,
reboots, reordered counters and gaps over 90 seconds cannot establish utilization.
Stale/future readings never drive the heat overlay. Load heat is relative to the
2 × CPU loadgate policy; measured node slots are shown separately. These are
independent bounds, not a combined promise of launch headroom.

Sessions and lane quota reuse `/api/fleet/sessions` and `/api/fleet/lanes`.
Claims establish remote placement; process-confirmed local workers establish local
placement. Ambiguous claims and queued/parked jobs remain unassigned. Selecting an
agent reuses the scrubbed job detail/activity readers for branch, PR, files, commands
and outcome. Missing quota_ok, pressure, owner and merge evidence stays unknown.
Polling stops when the pane or document is hidden; failed reads label retained data.

Upgrade the primary/reader CLI before workers: an older primary rejects the new
beat flag. Unsupported load averages (including Windows) are null, never the
platform's synthetic zero values. Remote pressure remains unknown until a source
publishes it; the new beat deliberately carries only inexpensive OS counters.
If telemetry collection fails or exceeds its payload budget, the worker omits it
and continues its ordinary fenced heartbeat; observations never add an execution gate.
