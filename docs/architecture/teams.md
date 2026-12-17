# Phantom Teams: multi-human, multi-agent engineering

Status: **Phase 1 shipped** (local-first bus, claims, handoffs with approval
gates, scoped shared context, MCP tools, `phm team` CLI). Phases 2–4 below are
design, not shipped. This supersedes the unbuilt sync surface sketched in the retired v3 team spec and extends the read-only
[TEAM guide](../TEAM.md) / [Pulse bridge](../PULSE-BRIDGE.md).

## 1. Goal

One organization, many humans, many agent fleets across many vendors and
accounts (Claude Code, several Codex accounts, Grok Bot, Meta Muse, OpenAI
dots, Devin, local models), working in one engineering system without
collisions, without leaking client context, and with a human in the loop for
anything consequential.

Three pillars:

1. **Shared, company-agnostic context**, scoped by team/project/person and the
   Locus owner boundary (`personal` / `company` / `client:<name>`), retrieved as
   a compact, cited pack under a token budget.
2. **Proactive agent orchestration**: every agent registers, publishes,
   subscribes and hands off work through one protocol (MCP tools today, a
   webhook/event stream in Phase 2).
3. **Multi-human collaboration**: workspaces, presence, a shared fleet view,
   claims on repos/branches/paths, assignment and handoff between humans and
   fleets, roles, and an audit trail.

## 2. Architecture

```
 Claude Code ─┐   Codex(n) ─┐  Grok Bot ─┐  Meta Muse / OpenAI dot / Devin / local
              ▼             ▼            ▼
        phm MCP gateway: phm_team_* tools        humans: phm team … (CLI) / UI
              └──────────────┬──────────────────────────┘
                             ▼
       $ASHLR_HOME/teams/<team>/events.jsonl   (append-only, mkdir-locked, 0600)
                             │  pure fold (src/core/teams/state.ts)
                             ▼
   members+presence · claims · handoffs · approvals · messages · context index
                             │  Phase 2: replicate lines
                             ▼
        optional self-hosted sync service (signed events, per-team ACL)
```

Event sourcing is the key choice: every piece of team state is a fold over an
append-only log, so replication is "copy lines you have not seen" (idempotent
by event id, see `importEvents`) and never needs merge logic.

## 3. Protocol v1 (`src/core/teams/protocol.ts`)

```ts
interface TeamEvent { v: 1; id: string /* <ms36>-<rand> */; ts: string; team: string;
  actor: { kind: 'human'|'agent'; id: string; provider?: string; onBehalfOf?: string };
  type: TeamEventType; payload: object }
```

| type | payload | fold rule |
|---|---|---|
| `member.joined` | `{memberId?, role?}` | first human = owner; only owner/admin grant roles |
| `agent.registered` | `{capabilities[]}` | agent member, role `agent` |
| `presence.heartbeat` | `{status}` | online if seen within 5 min |
| `message.posted` | `{channel, text}` | last 50 kept in view |
| `claim.acquired` / `claim.released` | `{target:{repo,branch?,path?}, reason, expiresAt}` / `{claimId}` | lease, TTL 1 min–24 h (default 2 h); conflicts refused at write time under the lock |
| `handoff.requested` | `{to?, title, detail, action?, contextRefs[]}` | `open`, or `awaiting-approval` if `action` is consequential |
| `access.requested` | `{request: {type, ...}, note?}` | pending approval for an agent-filed workspace mutation (`member.invited`, `member.role-changed`, `repo.linked`) |
| `approval.requested` / `approval.decided` | `{handoffId}` / `{approvalId, decision}` | only **human owner/admin** decisions apply |
| `handoff.accepted` / `completed` / `declined` | `{handoffId, result?}` | addressee (or anyone if unaddressed) accepts; only assignee completes |
| `context.added` | `{title, text, source, scope, tags}` | shared context entry with provenance |

Claim overlap: same repo, and branches not different, and paths equal or
prefix-related (a repo-wide claim blocks everything in that repo). A path
carrying `*`/`?` keeps that prefix coverage and is also read as a glob — the
same rule the coordination table applies against bus `path:` claims — so the
answer can err toward a conflict, never toward a miss.

Consequential actions (sandbox-first: everything else runs freely in the task worktree): `push-main, deploy, release, merge, rotate-secret,
external-message, delete, spend`. Agents can request them; nobody can accept
them until a human owner/admin runs `phm team approve <id>`. There is no MCP
tool that approves.

### Workspace actions and audit

After `phm team join --team acme`, a local human owner/admin can run:

```sh
phm team invite human:evan --team acme
phm team role human:evan admin --team acme
phm team link ashlrai/phantom --team acme
phm audit --team acme --json
phm audit --team acme --action member.role-changed --limit 20
```

Agents cannot run these mutations directly. Instead an agent files a
structured request with the `phm_team_access_request` MCP tool (`invite-member`,
`link-repo` or `change-role`), which appends `access.requested` and parks as a
pending approval. A human owner/admin decides it with the same
`phm team approve|deny` used for handoffs; an approval applies the requested
mutation through the identical `updateWorkspace` path, so the resulting
`member.invited` / `member.role-changed` / `repo.linked` event carries the
approver as its actor and the approval id as provenance. Requests are
validated up front (a mutation that can never apply is rejected, not queued),
identical pending requests dedupe, and a request that went stale by decision
time stays pending for a deny rather than half-applying. Member removal stays
human-initiated; there is no request op for it. Agents may request, never
decide.

Invites add local workspace membership; they send no email or external message.
Workspace mutations derive the caller from the local human identity, ignore
`--as`, and reject agent processes. Owners cannot be demoted through this API;
role changes require another owner/admin. Linked repos appear in `team view`.

Each successful action is its own audit record in the existing locked,
append-only `events.jsonl`: `member.invited`, `member.removed` (lists the claims it drained and
the handoffs it reopened; later events by the removed actor are ignored until
re-invited), `member.role-changed` (including previous role), or `repo.linked`, with actor, timestamp and event ID. A failed
or duplicate action appends nothing. State and audit share the same append,
so a state change cannot succeed without its record. Earlier `member.joined`
records also appear in the audit listing. The viewer is read-only, newest-first,
with exact event-type `--action`, `--since`, `--limit` and `--json` filters;
`--result` is not supported for team records. There is no rewrite/delete API;
peer imports with an existing event ID cannot replace its original record.
As with the rest of the local bus, a process with direct filesystem access as
the same OS user can edit the file; this is not tamper-proof remote storage.

## 4. MCP tools (agents)

| tool | safety | purpose |
|---|---|---|
| `phm_team_register` | append | register agent + capabilities |
| `phm_team_publish` | append | message or status heartbeat |
| `phm_team_view` | read | members/presence, claims, handoffs, approvals, messages (`since` cursor = subscription by polling) |
| `phm_team_claim` | append | acquire/release repo/branch/path lease |
| `phm_team_handoff` | append | request/accept/complete/decline |
| `phm_team_access_request` | append | file a workspace access request (invite member, link repo, change role); a human owner/admin decides |
| `phm_team_context_add` | append | scoped context with provenance |
| `phm_team_context_get` | read | compact cited context pack under `budgetTokens` |

All go through the existing gateway pipeline: argument validation, kill switch
refuses writes, every call audited by argument keys only, output scrubbed and
capped at 32 KB.

Human CLI: `phm team view | join | approve | deny | claim | release | say`.
Use `--team <id>` consistently, including when deciding an approval.
`approve|deny` decides both consequential handoffs and agent access requests.

`phm team view` labels each member's role and approval responsibility, explains
presence, points to scoped shared-context tools, and suggests a next action:
join the first human owner, register an agent, or retrieve context before work.
These are setup hints, not an authorization or readiness check. Offline members
retain their roles. The checklist (human owner/admin joined, repo linked, agent
registered) is computed by `teamSetup` in `src/cli/team.ts`; the first unmet step
is the `Next:` command. `--json` returns the raw `TeamState` plus that checklist
as `setup`, so agents read the same guidance humans see. See [the local team walkthrough](../TEAM.md#local-team-at-a-glance).

Shared context is retrieved separately through `phm_team_context_get` with an
explicit owner scope; the CLI overview does not print context entries. Team
state and context remain local in Phase 1; using the same id on two machines
does not replicate either.

### Member readiness and onboarding

Use the [team onboarding walkthrough](../TEAM.md#start-here-role-context-and-next-action)
before the first task and after returning. `phm team view --team <id>` shows
protocol roles, current claims, open handoffs, pending approvals and recent
messages; `--json` returns the full state, including handoff detail and context
references. Context packs are retrieved separately through `phm_team_context_get`.
The view is evidence to review, not a readiness or access certification.

Phase 1 logs are local to `$ASHLR_HOME`: matching team IDs on different machines
do not share state. Confirm the authoritative log before joining an empty view;
the first joining human becomes owner. CLI join and `phm team approve|deny`
derive identity from the local OS user and optional owner configuration, never
from `--as`. The web decision route uses the authenticated principal: a bare
token is not a human, and a human decision needs presence evidence.
A member cannot self-promote with `join --role admin`.

Keep two questions separate: protocol role controls team operations; repository
and connector access comes from their respective owners. For missing access,
contact the owner/admin through an approved channel with the task reference,
required scope and redacted failure, then retry the original check. For missing
context, confirm owner/project/person scope and request a cited entry; do not
broaden client boundaries. Returning members re-read current task sources and
resolve claims before editing. Online presence, a successful join or an empty
context pack alone cannot establish readiness.

## 5. Shared context and context-window efficiency

* Scope filter first: `client:<x>` entries are returned only to `client:<x>`
  requests; `personal` only to `personal`; project/person narrow further.
* Rank with TF-IDF over title/tags/text.
* Compress per entry: sentence split, cross-entry sentence dedupe, keep the
  most query-relevant sentences in original order, fit to a per-item share of
  the budget. Every item keeps `source`, `author`, `ts` (provenance) and the
  pack reports `rawTokens`, `usedTokens`, `compressionRatio`.
* This mirrors the ashlr-core-efficiency "compact, cited" contract without a
  runtime dependency; Phase 2 swaps the compressor for the shared
  ashlr-core-efficiency/genome implementation behind the same `ContextPack` type.

## 6. Threat model

| threat | Phase 1 control |
|---|---|
| secrets in shared context or messages | every event is scrubbed with the shared secret detector and **refused** if anything credential-shaped is present; use `phm_` references from Phantom Secrets |
| client data crossing clients | owner-scope filter on retrieval; client ≠ client, personal never shared |
| agent self-approving deploys/rotations/access grants | approvals apply only from `kind: human` owner/admin; no approve tool over MCP |
| role escalation | members cannot promote themselves; only owner/admin grant roles |
| collisions between fleets | write-time claim conflict check under an exclusive lock |
| torn/forged lines | parser skips unknown/invalid lines; file mode 0600 |
| **spoofed actor ids** | Phase 1 trusts the local OS user (same machine, same trust as `~/.ashlr`). Phase 2 sync **must** sign events (per-member keys) and authenticate writers before accepting remote lines |
| runaway agents | global kill switch refuses all team writes |

## 7. Roadmap

* **Phase 1 (shipped):** protocol, local bus, claims, handoffs + approvals,
  agent-filed workspace access requests, roles, scoped context with
  compression, 8 MCP tools, `phm team` CLI, tests.
* **Phase 2:** self-hosted sync service (signed events, per-team ACL, SSE
  subscription stream + outbound webhooks), Phantom console team panel (one primary
  action: "Review approvals"), Pulse bridge emits team events as OTLP, claim
  check wired into Phantom dispatch so fleet runs auto-claim their branch,
  ashlr-core-efficiency compressor.
* **Phase 3:** proactive-agent adapters (Grok Bot, Meta Muse, OpenAI dots) that
  consume handoffs through their own sanctioned APIs, mapped from
  `phm_proactive_agents_*` profiles; Locus-backed identity for members; Devin
  and cloud lanes as handoff targets.
* **Phase 4:** cross-org federation, learned routing of handoffs to the best
  fleet, recursive self-improvement loops gated by the same approvals.


## 9. Leader agent, channels and org structure (design, Phase 2–3)

A **leader agent** is a team member with role `leader` (an agent role that can
*propose* but never self-approve). It:

* manages communication channels: each channel is a record
  `{id, kind: 'telegram'|'slack'|'local', externalRef, team, department, members[]}`;
  multiple Telegram chats map to multiple teams/departments;
* grants and revokes agent access via `access.requested` → human
  `approval.decided` → `access.granted` / `access.revoked` events (grant =
  member + channel + capability set + expiry). `access.requested` is shipped
  today for workspace mutations (§3); channel grants would extend it with
  `access.granted` / `access.revoked`, not replace it;
* maintains the org chart: `department.created {id, name, mission, leadId}` and
  `role.assigned {memberId, departmentId, title}`, so a largely agent-run
  company has explicit departments (Engineering, Growth, Ops, Context &
  Resource Steward) with a human owner accountable for each.

Every grant, revocation, new channel and department change is a consequential
action requiring a human owner/admin approval.

**Telegram adapter:** a bridge process maps Telegram updates to
`message.posted` (channel = Telegram chat) and posts team events back. The bot
token is resolved only through a Phantom Secrets reference
(`phm_TELEGRAM_LEADER_BOT_TOKEN`) by the Secrets proxy at send time; it never
enters the team log, config files or agent context. Inbound messages from
unknown Telegram user ids are dropped; Telegram users map to members via
`access.granted`. No adapter ships with credentials; Phase 1 has none.

## 10. Source-of-truth map and BYO registry (design, Phase 2)

Principle: **bring your own everything** (accounts, APIs, local models, infra,
MCP servers, CLIs, skills, workflows, any subset of Ashlr companions or none),
simple defaults, opt-in constraints, approval gates only for truly
consequential actions.

**Source-of-truth map** — one readable file, `~/.ashlr/sources.toml` (repo
override `.phantom/sources.toml`), mapping a *domain* to the connector that is
canonical for it:

```toml
[code]     connector = "github"          # primary for engineering
[issues]   connector = "github"
[docs]     connector = "gdrive"          # or "local:docs/", "notion-mcp", ...
[calendar] connector = "gcal"
[comms]    connector = "telegram"
```

* Auto-detected from what is actually connected (gh auth, MCP servers in agent
  configs, installed CLIs, companions inventory); detection only *proposes*
  the file, the engineer edits it.
* The context layer stores **pointers, not copies**: `{domain, connector, ref,
  summary, summarizedAt, sourceVersion}`; retrieval returns the summary with
  freshness and tells the agent to re-read the source when stale. Dedupe by
  `(connector, ref)` and content hash; hierarchical summaries (item → day →
  project) replace large raw context, children kept as pointers.
* No credentials in the map; access stays with each agent's own connector or
  Phantom Secrets references.

**Registry of connectors, plugins and skills** — a flat catalog
(`name, kind: connector|plugin|skill|companion, install, provides[domains|tools]`)
reusing Phantom's existing plugin/companion inventory; everything optional and
composable, installed per user or per repo, nothing required (a single Claude
Code account with no companions is a valid setup).

**Configurable gates** — the consequential-action list in §3 is the default;
Phase 2 reads `.phantom/team.toml` `approval_required = [...]` so a team can
narrow or widen it. Everything else runs without ceremony.

## 11. Context & resource steward (department + agent)

* **Shipped in Phase 1:** `phm steward disk [--apply] [--json]`. Codex
  session stores have hit 70–534 GiB in public reports, so the steward:
  * measures `~/.codex/sessions`, `~/.codex/log`, `~/.claude/projects`,
    `~/.ashlr/logs`, `~/.ashlr/runs` against retention + quota (Codex
    sessions 30 d / 20 GB, Claude projects 30 d / 10 GB, logs 14 d / 1 GB,
    runs 30 d / 4 GB) and warns;
  * **never hand-deletes vendor sessions**: cold Codex/Claude sessions are
    gzip-copied to `~/.ashlr/archive/`, verified byte-for-byte, then removed,
    and the report points to vendor-native retention (`codex delete`, Claude
    `cleanupPeriodDays`);
  * never touches anything modified in the last 24 h (active sessions), never
    follows symlinks, only acts inside allowlisted roots, and is a dry run
    unless `--apply`. Plain logs Phantom owns are deleted by retention/quota.
* **Daily scheduling (macOS/Linux):** `phm steward schedule` previews a per-user
  LaunchAgent or systemd timer without writing files. The default time is 03:17
  local time; `--hour 4` selects 04:17. After reviewing the preview, explicitly
  choose `--install` to write and activate the job; it remains report-only unless
  `--apply` is also selected. Install as a regular user with a built CLI
  (`npm run build` for a source checkout). Output goes to
  `~/.ashlr/logs/steward.jsonl`; every report carries its own `generatedAt`
  measurement stamp so journaled evidence can be windowed and aged honestly.
  Existing job files and linked config/log paths
  are refused. Activation failures exit nonzero and print manual recovery
  commands; verify the job with `launchctl print gui/$(id -u)/ai.ashlr.phm.steward`
  or `systemctl --user status phm-steward.timer`, as appropriate.
* Phase 2: threshold alerts, policy in
  `phantom.toml` (`codex_sessions_max_gb`, `log_retention_days`), summary cards
  for archived sessions, team-log snapshot + rotation, stale worktree cleanup,
  context budgeter (stable cached prefix, recall-first compaction, ≤2k-token
  subagent summaries, no full-history forks).
* Phase 3: resource scheduler — local model (128 GB RAM box) for summarize /
  triage / compaction, subscriptions for coding, API spend only where worth it,
  RAM and concurrency caps (reuses RESOURCE-POOLS / RESET-AWARE-SCHEDULING).

## 11a. Alignment with the 2026-10 research (shared-context-orchestration)

* **Read fans out, write is single-threaded:** worktree per task + short-lived
  claim (Phase 1 claims default 2 h, min 1 min); one writer per branch; PRs are
  the only merge path. Phase 2 wires auto-claim + worktree into dispatch.
* **Open protocols, no private bus:** the team log is Phantom's durable state;
  agents reach it via MCP tools now and via **A2A Agent Cards** (Phantom, Grok
  Bot, Meta Muse, coding workers) in Phase 2. Secrets, Locus, claims and
  context are exposed as MCP servers/tools.
* **Chat for humans only:** Telegram/Slack carry digests and approvals; agent
  traffic goes over A2A tasks + the queue. The leader agent is a router and
  digest writer, not a free-chatting "org chart" (research: 4% vs 30%).
* **`phantom.toml`:** layered user → org → repo, zero-config auto-detect,
  warnings on unknown keys, `phm config effective`
  (effective value + origin). Holds the source-owner map, approval list
  overrides and steward budgets.
* **One instruction source** generates AGENTS.md, CLAUDE.md and Skills
  (progressive disclosure) so instructions never drift.
* **Registries:** wizard reads the ashlrai Claude plugin marketplace and
  `io.github.ashlrai/*` MCP Registry entries instead of a hand-kept catalog.

## 12. Decisions for the operator

1. Who besides Mason is owner/admin of the `ashlr` team.
2. Hosting for the Phase 2 sync service (self-hosted vs. phm.dev cloud).
3. Whether `merge` should stay consequential for green, reviewed PRs.
4. Which Telegram chats map to which teams/departments, and who approves leader-agent access grants.
5. Steward default quotas, and whether to schedule `--apply` automatically.

## Local workspace invitations

With `phm serve --allow-dispatch`, POST `/api/teams/<team>/invites` with
`{}` (or `{"ttlMs":3600000}`) to create an invitation. The caller must be the
locally derived human owner/admin of an existing team. Both invitation routes
require the normal `X-Ashlr-Token` mutation authority and JSON content type;
a read session or invitation alone does not grant mutation authority.

The response contains `link`, a fragment route relative to the console root:
`#/teams/<team>/accept?invite=<capability>`, plus `team` and `expiresAt` (epoch
milliseconds). The default and maximum lifetime is seven days. Treat this link
as a capability; it is returned once, never stored in the log, and kept out of
HTTP request URLs by hash routing. Only its SHA-256 digest is persisted.

The accept screen requires explicit confirmation and an unlocked mutation
session. POST `/api/teams/<team>/invites/accept` with `{"token":"<capability>"}`
joins the locally derived human as a member. Expired, previously redeemed,
unknown and other-team capabilities are rejected without membership changes.
Redemption and membership use one append under the team lock, so a restart
cannot reopen an already consumed invitation. Existing members cannot redeem
a link. Invitations do not grant admin/owner roles or introduce remote account
authentication: the existing same-OS-user trust boundary still applies.
