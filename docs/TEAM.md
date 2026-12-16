# ashlr — Team Guide (2-person fleet)

This guide covers running ashlr as a two-person team. Each teammate runs an
independent fleet on their own machine. Shared visibility is provided by
ashlr-pulse: both teammates point at the same pulse instance and see each
other's fleet activity attributed by owner.

## Local team at a glance

Run `phm team view --team <id>` for member roles, recent presence, claims,
open handoffs and pending approvals. The view also explains shared context
and a three-line setup checklist (human owner/admin, linked repo, agent) that
ends in one `Next:` command. `--json` returns the raw team state plus the same
checklist as `setup` (`complete`, `humans`, `agents`, `steps`, `next`).

| Role | Responsibility |
| --- | --- |
| `owner` | First human to explicitly join; can decide consequential-action approvals |
| `admin` | Human granted that role by an owner/admin; can decide approvals |
| `member` | Human collaborator; cannot decide approvals |
| `agent` | Agent collaborator with registered capabilities; cannot decide approvals |

For an empty team, run `phm team join --team <id>`. Joining uses the local
human identity; `--as` cannot choose an owner or grant admin rights. If agents
arrive first, the first human still needs to join. Once a human owner/admin is
present, register an agent through `phm_team_register` with the same team id
and its capabilities. An inactive member remains a member: presence only
means an event was seen within five minutes.

Agents add shared context through `phm_team_context_add` with a title, text,
source and scope, then retrieve a compact cited pack with
`phm_team_context_get`. Use the same team id and an explicit owner scope
(`personal`, `company`, or `client:<name>`); narrow by project/person as needed.
Retrieve relevant context before claiming work or accepting a handoff. Keep
credentials out of messages and context; use Phantom Secrets references.

This protocol is local to `$ASHLR_HOME/teams/<team>` (normally
`~/.ashlr/teams/<team>`). Matching team ids on separate machines do not sync
membership, context or approvals; `phm team export` / `phm team import` is the
manual file hand-off that carries the log between them until the Phase-2 sync
service ships. Pulse below shares activity metrics; see
[the teams architecture](architecture/teams.md) for the protocol and sync roadmap.

---

## Start here: role, context and next action

The setup below connects independent machines to Pulse. The shipped
`phm team` protocol is a separate **local-only** coordination log; using the
same team name on two machines does not sync members, messages or claims.
Ask the team owner which machine/log and team ID are authoritative before
joining an empty team. Pulse identity does not grant team or repository access.

| Your situation | Next action | Ready when |
|---|---|---|
| New member | Ask the owner for the team ID, your responsibility, repository access and a first task; inspect `phm team view --team <id>` on the agreed local log, then run `phm team join --team <id>` from your human terminal. | The view shows your expected role and you can open the task's source references. |
| Missing access or unclear readiness | Ask the owner/admin through an existing approved channel for the specific missing repo, connector or context scope; include the task reference, failing command and a redacted error. | The owner confirms access and the original read/check succeeds; until then, review accessible docs or report the blocker. |
| Returning member | Run `phm team view --team <id>` again; review recent messages, open handoffs, pending approvals and unexpired claims, then re-read the linked task sources. | Your assignment and scope are current, access still works and no claim conflicts with the next edit. |

Roles in the view are protocol permissions: the first joining human becomes
`owner`, subsequent humans are `member`, and agents have role `agent`.
Human owners/admins decide consequential handoff approvals and agent access
requests. `join --role admin` does not promote a member — the join reply names
the role actually granted and, when a requested role was refused, the
`phm team role` command an owner/admin runs to grant it — and `--as` does not
change join or approval identity. A member removed from the log cannot rejoin
with a bare `join`; an owner/admin must re-invite them first.
Confirm your actual work responsibility with the owner; a role or online dot
alone does not establish readiness or authorize a release, spend or secret change.
Do not create a replacement team or disable a control to work around refusal.

For shared context, request the current objective, acceptance criteria, assigned
owner, repo/branch/path scope, source links and next checkpoint. Agents can use
`phm_team_context_get` with the agreed owner/project/person scope and token
budget; inspect its source, author and timestamp and re-read stale sources.
An empty pack can mean a scope mismatch or missing context; ask the context
owner to confirm the scope and add a cited entry using `phm_team_context_add`.
Never widen client scope to find missing data. These tools are available through
the MCP gateway. There is no team context subcommand. Use Phantom Secrets
references for credentials and Locus for scoped account access; never paste
credentials into a message, context entry or blocker report.

Once ready, claim the task scope before editing in a task worktree:

```bash
phm team claim <owner/repo> --branch <branch> --path <path> --reason "<task reference>" --team <id>
```

A conflict means coordinate with the displayed holder or wait for lease expiry;
returning members must reacquire expired claims. Claims coordinate the local
log only and do not grant GitHub permissions or enforce cross-machine exclusion.
See the [team architecture](architecture/teams.md) for handoffs and trust limits.

### Give a teammate a seat in the pool

Only a team owner can do this, from their own terminal. It saves a record on
this machine and prints a short note for you to pass on yourself. Phantom never
sends an invite, email or message to anyone.

```bash
phm team add "Member B" --pools claude,devin --seats member-b-agent --share 30 --dry-run   # checks, saves nothing
phm team add "Member B" --pools claude,devin --seats member-b-agent --share 30 --apply     # saves one record
phm team --json
phm team remove <id>
```

`--pools` names the lanes they bring (an unknown pool is refused and the known ones are listed). `phm team` lists each person with their pools, seats and running jobs; jobs are counted by pool, not by person, and show `unknown` when the fleet cannot be read. Their other computer joins with the existing `phm node join` ([NODES.md](NODES.md)); nothing here builds a second pairing. `--share` is the percent of each resource pool their agents may use; all shares
together stay at 100 or less. `--verified` says you checked the sender ids
yourself: only then does a message from that id count as theirs. Any other
sender is unverified and is never acted on. The last owner cannot be removed.
JSON output carries `schema` (`phantom.team.v1`) and `version`, with one
`members` record per person: `id`, `display_name`, `role`, `channels`,
`pool_share_pct`, `allowed_repos`, `created_at`. The Team panel in the desktop
app shows the same records.

### Invite, join and remove a teammate

An invite makes someone a team **member** and nothing else. It never carries a
password, token or key, and it does not give access to anyone's repositories,
connectors or models. Each person's machine keeps using its own local login.

```bash
# Owner/admin, on the node that holds the team log:
phm team invite octocat --team acme            # prints a phm-invite-v1.… line
phm team export --team acme --out acme-team-log.jsonl   # hand the log to the invitee yourself
# Invited person, on their own node, signed in as that person:
phm team import --team acme --file acme-team-log.jsonl  # or: --file - to read stdin
phm team join phm-invite-v1.<paste-the-line>   # team comes from the invite
phm team view --team acme                      # confirm you are a member
# Owner/admin, to revoke:
phm team remove octocat --team acme
```

The `join` reply names the confirm step itself — `Next: phm team view --team
<id>` (the `next` field under `--json`) — and reminds that compute and org
lane shares are separate opt-ins on top of membership: this machine's compute
pool joins with `phm node join` ([NODES.md](NODES.md)) and lane shares are
declared in `org.toml` and opted in per member with `phm org join`
([AGENT-NETWORK.md](AGENT-NETWORK.md#team-org)).

`export` writes this node's copy of the team log (`events.jsonl`) — one event
per line, the same file `import` reads. With no `--out` it prints that wire
form on stdout, so `phm team export --team acme | ssh teammate 'phm team
import --team acme --file -'` works too; `--json` prints the typed event list
instead. Events that fail the append-time no-secrets check are withheld and
counted, never relayed. `import` merges by event id, so re-running it is safe;
it reports how many lines imported, skipped as duplicates, foreign-team or
unreadable, and refuses a file carrying a credential-shaped payload before
writing anything. Both are human-terminal commands: `import` replays
membership and approval events, so it carries the same trust as the file —
share it only with people you would give the log itself.

Add `--json` to any of these for machine-readable output. Failures print the
same `phantom.team.v1` envelope with `error` and `refused` on stderr instead of
`phm team: ...` text, so a scripted caller always gets JSON back. `remove` takes
effect at once: the member's claims are released, their accepted handoffs go
back to `open` for someone else, and anything they post afterwards is ignored.
Re-run `invite` to bring them back. Owners cannot be removed, and you cannot
remove yourself.

If `join` says the identity does not match, run it from the invited person's
account or pin their name in `owner.json` as the message shows. If it says there
is no live invite, the log has not reached this node (or the invite was revoked):
have the owner re-export the latest log and `phm team import` it here, or ask
for a fresh `invite`.

### Agent access requests

Agents cannot invite, link or re-role directly: those commands stay
human-terminal. What an agent can do is file a request with the
`phm_team_access_request` MCP tool (`op` = `invite-member`, `link-repo` or
`change-role`, plus `memberId`/`repo`/`role` and an optional `note` for the
approver). The request parks as a pending approval in `phm team view`; an
owner/admin then runs `phm team approve <id>` or `phm team deny <id>`. An
approval applies the requested change as if the approver had run it, with the
human as the audit actor. A denial changes nothing, and a request that became
stale (for example, the member was invited already) refuses the approval so it
can be denied instead.

The desktop app's **Approvals** page and `phm approvals [--json]` show the same
projection: pending team approvals, pending inbox proposals (consent through
the same revision-bound decision the approval card uses), pending outbound
email drafts (terminal-only), the Security pin queue (staged packages under
`~/.ashlr-runs/staged/`, read-only; pins stay with Security) and explicit holds
from `$ASHLR_HOME/holds.json` (`{"holds":[{"id","title","detail?","since?","resolvedAt?"}]}`;
a hold stays listed until it has `resolvedAt` or is removed). The page's
Approve/Deny buttons post the decision only. The server records the
authenticated principal: a web token is `web-token.<fingerprint>`, never a
human. A human-required decision needs a custody presence assertion over the
approval id and decision, or the route answers `human-presence-required`.
`phm team approve|deny` still uses the local human process and refuses an
agent process. Neither path accepts an identity from the request.

### Onboarding walkthrough checks

Repeat these checks after changing onboarding guidance:

1. **New member:** start with an empty local view. It should direct you to
   confirm the authoritative log before joining; after joining, verify the role
   rather than assuming admin access. Identify a named owner and first task.
2. **Missing access:** use an unavailable task source or an empty scoped context
   pack. Identify the owner/admin to contact, the redacted evidence to provide
   and the read/check to retry. Do not proceed with edits that need that context.
3. **Returning member:** inspect a view with messages, an open handoff and a
   conflicting claim. Follow source links, confirm the assignment and coordinate
   with the holder before claiming; pending approval stays with a human owner/admin.

---

## The team model

```
Mason's machine                     Cofounder's machine
──────────────────                  ──────────────────────
~/.ashlr/config.json                ~/.ashlr/config.json
~/.ashlr/inbox/          (local)    ~/.ashlr/inbox/         (local)
~/.ashlr/goals/          (local)    ~/.ashlr/goals/         (local)
~/.ashlr/enrollment.json (local)    ~/.ashlr/enrollment.json (local)
          │                                    │
          └──────────────┬────────────────────┘
                         ▼
               ashlr-pulse instance
               (shared OTLP endpoint)
               fleet activity, attributed
               by ashlr.fleet.owner per machine
```

Each fleet only writes to repos enrolled on that machine. Proposals stay in
the local inbox until the machine owner reviews and applies them. Pulse is the
read-only shared layer: it receives OTLP spans from both machines and groups
activity by owner so both teammates see whose fleet produced what.

---

## What is shared vs. local

| Item | Where it lives | Shared? |
|------|---------------|---------|
| Enrolled repos | `~/.ashlr/enrollment.json` | No — per machine |
| Proposals / inbox | `~/.ashlr/inbox/*.json` | No — per machine |
| Goals | `~/.ashlr/goals/*.json` | No — per machine |
| Engine API keys | env / Phantom vault | No — per machine |
| `~/.ashlr/config.json` | local only | No |
| Fleet activity + attribution | ashlr-pulse (OTLP) | Yes — both see it |
| `ashlr.fleet.owner` label | carried in every OTLP span | Yes — identifies whose work |

---

## Onboard your cofounder

### 1. Install ashlr

```bash
npm install -g @ashlr/phantom
```

### 2. Run setup

```bash
ashlr setup
```

Resident service mutation is withheld in the current release, so `ashlr setup`
refuses before reading or changing setup state and exits nonzero. Run
owner-invoked work with `ashlr run "<goal>"` or `ashlr swarm "<goal>"`. The
compiled daemon and conductor trust roots are empty, so daemon use is limited
to `ashlr daemon start --once --dry-run` and status; existing services retain
status and uninstall support.

Current flag behavior remains fail-closed: every mode refuses before the wizard,
so `--yes` does not discover or enroll and `--wire` does not edit anything.
`--json` changes only the refusal output format. The intended, currently
unreachable wizard flags are:

- `--yes` — would accept defaults non-interactively if authority is restored
- `--wire` — would wire detected editors backup-first if authority is restored
- `--json` — emits the current refusal result as JSON for scripting

### 3. Set user identity for pulse attribution

`ashlr setup` syntactically accepts `--user` and `--user-id`, but the current
authority refusal occurs before either value is applied or persisted. Set
identity directly in `~/.ashlr/config.json`, or via `ashlr config set`:

```bash
ashlr config set user.id cofounder@example.com
ashlr config set user.name Alex
```

Or edit `~/.ashlr/config.json` directly:

```json
{
  "user": {
    "id": "cofounder@example.com",
    "name": "Alex"
  }
}
```

`user.id` should be the email that matches their pulse account (used as the
`ashlr.fleet.owner` attribute on all OTLP spans from that machine). Absent
`cfg.user`, owner stamps are omitted and pulse cannot attribute that machine's
activity — set this before enabling the pulse export.

### 4. Enroll repos

```bash
ashlr enroll add /absolute/path/to/repo
```

`ashlr setup --yes` currently refuses before discovery or enrollment because
resident service authority is withheld. Enroll each intended repository
explicitly with `ashlr enroll add`; each person enrolls only repos on their
machine. The fleet will not touch unenrolled repos.

---

## Shared pulse setup

Both teammates must point at the same pulse instance. The fleet exporter
ships daemon ticks and inbox proposals to pulse as OTLP spans; every span
carries `ashlr.fleet.owner` so pulse groups activity by teammate.

This is a different path from `ashlr pulse connect`, which configures the
per-run telemetry bridge (`telemetry.pulse` + `ASHLR_PULSE_TOKEN` — see
[docs/PULSE-BRIDGE.md](PULSE-BRIDGE.md)). The fleet export reads
`pulse.endpoint`, `pulse.enabled` and `ASHLR_PULSE_PAT` instead; running
`pulse connect` alone does not enable it.

### 1. Set the endpoint (both machines)

```bash
ashlr config set pulse.endpoint https://pulse.ashlr.ai
```

The value is the pulse base URL — the exporter posts to
`<endpoint>/api/otlp/v1/traces`. For a self-hosted instance use its base URL.

### 2. Enable the pulse export (both machines)

```bash
ashlr config set pulse.enabled true
```

### 3. Export your PAT (each person mints their own)

The PAT is never stored in `config.json`, and the exporter reads it from the
process environment only — the Phantom vault does not feed this path:

```bash
export ASHLR_PULSE_PAT=<your-pulse-pat>
```

Add to `~/.zshrc` / `~/.bashrc` to persist, and export it in any shell that
runs `ashlr pulse export` or starts the daemon.

### 4. Verify

```bash
ashlr pulse-test    # POST one probe span to cfg.pulse.endpoint
```

`pulse-test` exits 0 on HTTP 200, 1 when the endpoint is unreachable or the
PAT is rejected, and 2 when `pulse.enabled` or `ASHLR_PULSE_PAT` is missing.
To backfill history on either machine, `ashlr pulse export --since <iso>`
sends the same span stream (`--dry-run` previews it without posting).

Once both machines pass `pulse-test`, the Fleet/Team view in pulse shows both
teammates' activity grouped by `ashlr.fleet.owner`.

---

## Daily team flow

### Each person on their own machine

```bash
# Review proposals the fleet generated overnight
ashlr inbox

# Check daemon / fleet status
ashlr daemon status

# Check or add goals
ashlr goals list
ashlr goals add "harden error handling in auth module"

# Run one owner-invoked proposal path (not a resident or unattended loop)
ashlr goal "harden error handling in auth module" --project <enrolled-repo>

# Open Mission Control UI (localhost:7777)
ashlr serve
```

The Mission Control Goals tab shows goals local to that machine. Each person
manages their own fleet's goals independently.

### Shared visibility in pulse

Both teammates see the shared Fleet/Team view at the pulse endpoint. Activity
is attributed by `ashlr.fleet.owner` (the `cfg.user.id` set in step 3 above).
Neither person's proposals, inbox items, nor goals are visible to the other
directly — only the aggregated activity metrics and span data that the fleet
exports to pulse.

---

## Kill switch

Each machine has its own independent kill switch. It does not affect the other
person's fleet.

```bash
# Halt all autonomous fleet writes on this machine immediately
ashlr enroll kill on

# Resume
ashlr enroll kill off
```

Under the kill switch, read-only tools continue to work. All writes and
proposal creation are refused until it is cleared.

The kill switch is implemented as a sentinel file at `~/.ashlr/KILL`. You can
also create or remove it directly:

```bash
touch ~/.ashlr/KILL    # engage
rm ~/.ashlr/KILL       # clear
```

`ashlr daemon status` and `ashlr doctor` will warn when the kill switch is on.

---

## Daemon

The compiled daemon and conductor trust roots are empty in the current
production build. Live foreground, one-shot, and resident execution therefore
refuses before effects. Creating, repairing, reinstalling, or restarting a
background OS service is also withheld; an existing service may still be
inspected or explicitly uninstalled.

```bash
ashlr daemon start --once --dry-run  # preview a tick without proposals
ashlr daemon stop               # stop + engage kill switch
ashlr daemon status             # running?, last tick, spend, pending count
```

For live owner-invoked proposal work, use `ashlr run "<goal>"`,
`ashlr swarm "<goal>"`, or `ashlr goal "<objective>"`; none grants resident or
unattended authority.

The daemon is proposal-only. It can never apply a proposal, push to git, or
touch the live working tree. All mutations flow through the inbox.

---

## Troubleshooting

| Symptom | Check | Fix |
|---------|-------|-----|
| Pulse not receiving spans | `ashlr pulse-test` | Verify `pulse.endpoint`, `pulse.enabled true` + `ASHLR_PULSE_PAT` set |
| Fleet activity not attributed in pulse | pulse Fleet/Team view shows no owner | Set `cfg.user.id` on that machine |
| Daemon not running | `ashlr daemon status` | Expected while compiled roots are empty; use `ashlr daemon start --once --dry-run` or owner-invoked `ashlr run`/`ashlr swarm` |
| Kill switch engaged | `ashlr doctor` shows WARN | `ashlr enroll kill off` |
| Repo not being worked | `ashlr enroll list` | `ashlr enroll add <path>` |
| PAT rejected (401) | `ashlr pulse-test` | Mint a fresh PAT in pulse and `export ASHLR_PULSE_PAT=<pat>` |

---

## Key paths

| Path | Purpose |
|------|---------|
| `~/.ashlr/config.json` | All config: user identity, pulse endpoint, enrolled repos, daemon settings |
| `~/.ashlr/enrollment.json` | Enrolled repo list (local) |
| `~/.ashlr/inbox/*.json` | Pending proposals (local) |
| `~/.ashlr/goals/*.json` | Goals (local) |
| `~/.ashlr/daemon-state.json` | Last tick, spend ledger |
| `~/.ashlr/KILL` | Kill switch sentinel |

---

## Reference: relevant source files

| File | What it does |
|------|-------------|
| `src/cli/setup.ts` | First-run wizard (`ashlr setup`) |
| `src/cli/pulse.ts` | `ashlr pulse connect` bridge config + `pulse export`/`pulse-test` dispatch |
| `src/cli/sandbox.ts` | `ashlr enroll` + kill switch |
| `src/cli/daemon.ts` | `ashlr daemon` subcommands |
| `src/cli/inbox.ts` | `ashlr inbox` — proposal review |
| `src/cli/goal.ts` | `ashlr goal` — goal management |
| `src/core/fleet/pulse-export.ts` | OTLP span export + `ashlr.fleet.owner` stamping |
| `src/core/types.ts:L240–268` | `cfg.pulse` and `cfg.user` type definitions |
| `docs/PULSE-BRIDGE.md` | Full `ashlr pulse connect` reference (M62) |
