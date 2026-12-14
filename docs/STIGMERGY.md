# Stigmergic coordination

Agents on one machine coordinate through the environment, not through
messages. Phantom leaves *markers* — small private JSON files under
`<ashlr home>/stigmergy/` — that any agent can read: which work items are
claimed, who holds them, when the holder last reported progress, and where
the resumable state lives. A stalled agent's marker expires and evaporates;
another agent claims the key, reads the saved checkpoint and continues the
work. Markers coordinate; they grant no execution authority, merge
permission, or publish rights.

Every claim also takes a row in the shared coordination table — the same
`<ashlr home>/fleet/coordination/claims.json` store `phm agents bus claim`,
team leases and board holds write through — before its marker publishes, so
overlap between a trail claim and any bus-side claim is decided in one
place. The marker stays the rich local view (heartbeat, public note,
worktree, checkpoint slot); the row carries the fencing token and the
cross-store exclusion.

```sh
phm trail list --json
```

## Layout

```text
~/.ashlr/stigmergy/            # or $ASHLR_HOME/stigmergy (mode 0700)
  claims/<sha256(key)>.json    # one marker per claim key (0600)
  checkpoints/<sha256(key)>.json   # saved resumable state for the key (0600)
```

File names are the SHA-256 of the claim key, so every agent computes the
same path for the same work item. The checkpoint slot is deterministic too:
a released or expired claim's saved state survives the marker and attaches
to the next claimant automatically.

## Claim keys

Markers use the [Agent Bus v2](AGENT-BUS.md) claim grammar:

```text
repo:<owner/name>   path:<owner/name>:<glob>   queue:<queue id>   pr:<owner/name>#<n>
```

Overlap follows the bus rule: a `repo:` claim covers every `path:` claim in
that repo, path globs overlap when some path matches both, and `queue:`/`pr:`
keys match themselves only. Exclusion is enforced in two places on purpose:
live markers conflict trail-vs-trail, and the coordination row — written
under the same claim grammar — conflicts trail-vs-everything-else, so a
`repo:` trail claim and a `path:` bus claim on the same repo can never both
be live.

## Marker record

```json
{
  "version": 1,
  "claimKey": "repo:example/project",
  "owner": "job-123",
  "jobId": "job-123",
  "tokenHash": "<sha256 of the claim token>",
  "leaseMs": 600000,
  "leaseUntil": 1762640400000,
  "heartbeatAt": 1762640100000,
  "note": "parser done; 3 tests red",
  "worktree": "/abs/path/to/worktree",
  "createdAt": 1762640100000,
  "updatedAt": 1762640100000
}
```

`version`, `claimKey`, `owner`, `tokenHash`, `leaseMs`, `leaseUntil`,
`heartbeatAt`, `createdAt` and `updatedAt` are required; `jobId`, `note` and
`worktree` are optional. Markers are validated strictly — unknown fields,
malformed values and secret-shaped text are refused rather than repaired.
The claim token is shown once at claim time; the file carries only its
SHA-256 hash, and public views never include either. Mutation (beat,
release, save) requires the token, compared against the hash in constant
time.

## Lifecycle

```sh
phm trail claim repo:example/project --owner job-123 --job job-123 \
  --lease-ms 900000 --note "starting" --worktree /abs/worktree --json
phm trail beat repo:example/project --token <hex> --note "3 tests red"
phm trail save repo:example/project --token <hex> --checkpoint handoff.json --worktree /abs/worktree
phm trail release repo:example/project --token <hex> --outcome released
```

- `claim` takes its coordination row first, then creates the marker
  atomically — at most one claimant wins the name. A live overlapping
  marker yields `status: "conflict"` (exit 3) with `source: "trail"` and
  the holder's public view: key, owner, lease end, heartbeat age, note and
  worktree; a live overlapping coordination row — a bus claim, team lease
  or board hold — yields `source: "coordination"` with the row's owner,
  blocking key and lease end. Lease bounds match the bus contract
  (1 ms–1 h; default 10 min).
- `beat` is the progress heartbeat: it renews the coordination row, then
  refreshes `heartbeatAt`, extends the lease, and updates the public
  `note`. The row caps the lease at the acquired length — a beat asking for
  more is refused `invalid-lease`. Beating an expired claim is refused
  (exit 4, `expired`) — the agent must re-claim and accept that a takeover
  may already have happened. A marker whose row is already gone — a claim
  taken before rows existed — keeps marker-only beats.
- `save` writes an authored [agent checkpoint](AGENT-CHECKPOINT.md) into the
  claim's deterministic slot. With `--worktree` it appends the current HEAD
  and porcelain status as evidence; without it the validated handoff is
  stored as authored. Only the live holder may save, and only while the
  shared row — when one exists — is still live: a coordinated claim whose
  row has lapsed is dead bus-side and is refused `expired` rather than
  checkpointing work nobody may resume.
- `release` settles the coordination row, then removes the marker
  (`released` or `completed`). The checkpoint slot deliberately survives:
  it is the resumable partial state the next agent picks up. A missing
  marker can still settle an orphaned row; a marker whose row answers to a
  different token is stale trail-side authority — only the marker goes,
  the foreign row is never touched.
- `list` prints every marker the filters keep, live first then expired,
  freshest heartbeat first, plus a count of unreadable markers. It takes
  the same filter vocabulary every bus claim/work read does:
  `--status live|expired`, `--job <id>` (the marker's `jobId` citation — a
  marker naming none never matches), `--key <claimKey>` (claim-key overlap
  under the bus rule), `--repo <owner/name>` (repo/path/pr markers in that
  repo; `queue:` keys name no provable repo and never match),
  `--owner`/`--exclude-owner <label>` (identity-label resolution — a ref
  that resolves through the agent registry matches every label of that
  identity; an unresolvable ref or unreadable registry keeps exact-label
  matching), `--contains <text>` (the rendered text fields — claimKey,
  owner, status, jobId, note, worktree, checkpoint), `--since`/`--before`
  (the `[since, before)` window on `leaseUntil`, taking `15m`, `2h`, `1d`,
  epoch ms or an ISO time) and `--limit <n>` (a page of the store's own
  order reporting `matched`/`omitted`). The result reports the store's own
  honesty: `state` is `missing` (a verified-absent claims dir — a proven
  empty set), `available` (the classified views) or `unavailable` (a
  store that cannot be proven — exit 1, never an invented empty list),
  with `unreadable` counting damaged markers and `truncated` marking a
  scan that hit the store bound.
- `show` prints one marker's public view (`unknown-claim` when absent).
- `resume` prints the marker and the full saved checkpoint — the pickup
  path for stalled work. It succeeds on expired markers: expiry is the
  signal that the holder stalled, not that the state vanished.
- `sweep` evaporates expired and unreadable markers and removes orphaned
  checkpoint slots older than seven days (`--checkpoint-days` to tune).
  A live claim's checkpoint is never swept.

Exit codes: `0` ok, `2` usage or validation error, `3` claim conflict, `4`
mutation refused (`unknown-claim`, `bad-token`, `expired`, `lost-race`,
`invalid-lease`, `unavailable`), `1` unexpected failure. Every verb accepts
`--json`.

The three reads — `list`, `show` and `resume` — also take
`--frame <cli>` (`claude`, `codex`, `devin`, `cursor` or `grok`). The flag
prints the same read as one bounded block bracketed by `BEGIN`/`END
UNTRUSTED STIGMERGY TRAIL` markers, the same untrusted-data discipline
every agent-bus read applies when a host feeds output to a CLI's next
turn: marker notes, owner labels, worktree and checkpoint paths, and the
saved checkpoint's goal/done/next/evidence text are agent-authored data —
`resume`'s `next` items are literally the steps a predecessor wrote for
whoever picks the work up — never execution authority. With `--json` the
block rides beside the full read as `framed`; the write verbs take no
frame.

## Reading the environment

A fresh agent joining a machine runs `phm trail list` and sees the world as
it is: live work with fresh heartbeats, stale work whose `heartbeatAgeMs`
has outgrown its lease, and expired markers awaiting pickup. The same reads
are served to MCP-connected agents as `ashlr_agent_bus_trail` on the native
`phm mcp` gateway — `op` `list`, `show` or `resume` mirroring the three CLI
verbs, `list` taking the same filter set (`status`, `job`, `key`, `repo`,
`owner`, `excludeOwner`, `contains`, `since`, `before`, `limit`) the CLI
flags apply, with `resume` returning the parsed checkpoint — and to agents
living on the fleet CLI as `phm fleet trail`, the identical
`listTrailClaimsFiltered` read under the same filter grammar (`--status`,
`--job`, `--key`, `--repo`, `--owner`, `--exclude-owner`, `--contains`,
`--since`, `--before`, `--limit`) plus `--root <absolute>` retargeting only
the identity registry the owner filters resolve through while the marker
store stays host-enrolled, `--frame <cli>` and `--json`; the same
claim/beat/release lifecycle is spelled on the fleet CLI as
`phm fleet trail-write <claim|beat|release>` — the identical
`claimTrail`/`beatTrail`/`releaseTrail` cores and the same
`agent-bus.trail-write.v1` receipt `ashlr_agent_bus_trail_write` returns,
with `save`/`sweep` and the `show`/`resume` single-marker reads staying on
`phm trail` — so an
agent that only speaks MCP or only lives on `phm fleet` sees the same
marker views, the same missing/available/unavailable
store honesty and the same `unreadable`/`truncated` coverage qualifiers
without shelling out. `resume` on an
expired key returns the last saved goal, done/next lists and evidence —
including the worktree path and its recorded Git state — so the agent
inspects the tree and continues instead of restarting. Expired markers
also surface in the unified comms inbox (`phm comms inbox`, the
`trail` source, kind `trail-claim`) alongside every other pending-work
item, so an agent scanning one roll-up sees stalled claims awaiting
pickup without knowing this store exists; live markers never list there —
held work is not pending work. Claims are advisory
between cooperating agents, exactly as in the bus contract: nothing here
blocks a merge, a publish, or a force of will.

## Corruption and races

Markers are published create-exclusively; a corrupt or unparseable marker
is treated as evaporated — acquisition removes it, `list` counts it under
`unreadable`, and `sweep` counts it under `removedClaims`. Mutation writes are atomic (temp file +
rename) and confirmed by re-reading the stored hash; a holder that loses a
microsecond race to a takeover sees `lost-race` rather than silently
overwriting the winner's marker. The claim takes its coordination row
before the marker publishes: a marker failure releases the row, and a crash
between the two leaves a bounded orphan row — each attempt carries a unique
`trail:<uuid>` source id, so a retry conflicts safely until the orphan
lapses rather than silently replacing a live row. Beat and release consult
the table first and refuse `unavailable` when it cannot be reached, rather
than letting the two stores diverge; `save` reads it best-effort — a
missing or unreadable table leaves the marker as the authority, as it does
for marker-only beats and releases on pre-change claims. Everything lives
in a private 0700 directory owned by the current user; markers are mode
0600.
