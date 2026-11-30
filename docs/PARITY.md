# Agent class parity: tools, context and fleet visibility (RQ-TOOLPARITY-1)

Every agent class should reach the same kinds of information (tools, docs,
repo context, fleet state), adapted to its role. This page is a source audit,
not a health check: it records what repository code and the reviewed launcher
candidate wire for each class, where classes differ, and which differences are
deliberate. It extends the narrower lane table in
[AGENT-TOOLCHAIN.md](AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1).
A declared server does not prove the process started or the account is
authorized; check the live session's discovered tool list before assigning a
brief that needs a specific tool.

Legend: **yes** = wired in source; **no** = absent; **?** = not verifiable from
this repository (config lives on the host, or is Security-pinned and
hash-checked); **by design** = absent on purpose, see
[Intentional limitations](#intentional-limitations). Evidence paths are
relative to the repository root.

## Matrix

| Class | MCP servers | Bus read / write | Web | Repo context | Fleet telemetry | Docs |
| --- | --- | --- | --- | --- | --- | --- |
| **Mac CLI lanes** | | | | | | |
| `codex-cmp`, `codex-personal` | `context7`, guarded `fetch` (`-c` flags, `LANE-MCP rev1`); personal adds a deny-by-default apps profile. No Phantom MCP, no repo companions | Identity: no (launcher sets no `PHM_AGENT_ID`). Read/write: only through `phm` CLI if the job runs it | yes (`web_search=live`) plus guarded `fetch` | Worktree (`-C`), `AGENTS.md` | Job prompt carries a fleet CONTEXT block; `phm context --for-agent` by CLI | `context7` |
| `codex-local` | Same `context7` and `fetch` flags | Same as above | **by design** (loopback-only inference; no `web_search` flag) | Worktree | Prompt block | `context7` |
| `claude` | Pinned lane `mcp.json` via `--strict-mcp-config` (`context7`, `fetch`); excludes the six repo companions | Same as above | Native Claude web tools **?**; guarded `fetch` | Worktree, `CLAUDE.md` | Prompt block | `context7` |
| `claude-api` | Same pinned file | Same | Same | Worktree | Prompt block | `context7` |
| `zai` | Same pinned file, Claude Code on GLM | Same; bus provider `glm` now accepted | Same as `claude` | Worktree | Prompt block | `context7` |
| `gemini` | Pinned system settings; launcher comments disagree on whether MCP is on | **?** | **?** | Worktree | Prompt block | **?** |
| `agy`, `grok`, `cursor` | Pinned `mcp_config.json`, `config.toml`, `mcp.json` respectively, same shared set intended | **?** (`grok` and `cursor` have bus CLI adapters, nothing sets their env) | **?** | Worktree | Prompt block | **?** |
| `devin`, `devin-flash` | None injected by the launcher; native Devin tools unknown | **?** (bus adapter exists, nothing sets its env) | **?** | Worktree, `--prompt-file` | Prompt block | **?** |
| **Sandboxed fleet engine** | | | | | | |
| Claude, non-autonomous | `ashlr` plus reviewed `phantom-secrets`, `locus`, `lexicon` specs; `stack` excluded | no | Per run | Run worktree | `fleet_status` etc. only via the standalone `phm mcp fleet` entry, not auto-added | `context7` not in sidecar |
| Codex, non-autonomous | `ashlr-efficiency` only | no | no | Run worktree | no | no |
| Autonomous Claude (native broker) | Only `ashlr-fleet-broker` | **by design** (no free bus access) | **by design** | Run worktree | Broker tools | **by design** |
| **Node-pool workers** | | | | | | |
| `mbp` / `muse` / `air`, pack `codex-file` and runner packs `shell-check`, `omlx-chat` | **by design**: none | **by design**: none; result goes through fenced `complete` only | **by design** | **by design**: no repo, no cwd (`/`) | **by design**: runner takes no prompt; the only input is a job id and a closed pack name | **by design** |
| **iMessage teammates** | | | | | | |
| `dot` (Codex-backed), `instinct` (independent, own GitHub) | Outside this repo; Phantom talks to them over iMessage only | Via `phm` iMessage task ledger (`src/core/comms/imessage-teammate-tasks.ts`): bounded kinds `research`, `triage`, `report`, `rebase`, 24 attempts/day each | Their own | Their own | Observed through `fleet_imessage_tasks` / `fleet_imessage_acks` | Their own |
| **Desktop sessions** | | | | | | |
| Claude, Codex, Devin, Cursor, Grok Bot apps | Per app; none configured by this repo | Operator reads open; writes only via the exact-bundle-id operator allowlist (`src/core/desktop/operator-policy.ts`) | Per app | Per app | `phm_context_brief`, `phantom_observe` if the app has the Phantom MCP **?** | Per app |
| **Interactive sessions in this repo** | | | | | | |
| Claude Code / cloud Claude | Six `.mcp.json` companions, after approval | Read/write through the Phantom MCP when wired (`phm wire claude`) | yes | yes | Phantom MCP `phantom_*`, `phm_*` tools when wired | `context7` |

### Capability reference

| Capability | Where it comes from |
| --- | --- |
| Phantom MCP gateway | `phm mcp` (aggregation gateway). `phm wire [claude\|codex\|cursor]` registers it as `ashlr-hub`; **gemini is status-only** (`phm wire status gemini`). |
| Read-only fleet MCP | `phm mcp fleet`, entry `phantom-fleet` ([FLEET-MCP-ONRAMP.md](FLEET-MCP-ONRAMP.md)); `fleet_status`, `fleet_loop`, `fleet_bus_hops`, `fleet_orchestration_read`, iMessage observers. No mutation tools. |
| Bus read | `phantom_agent_bus_read`, `phantom_agent_bus_status`, `phm_team_view` ([MCP-TOOLS.md](MCP-TOOLS.md)). |
| Bus write | `phantom_agent_bus_post`, `phm_team_publish`; envelopes are untrusted data and authorize nothing. |
| Fleet brief | `phm context --for-agent <lane> --json` / `phm_context_brief`: under 4 KB, read-only. |
| Bus identity | `PHM_AGENT_ID` plus `PHM_AGENT_CLI` or a CLI marker (`src/core/agents/bus-cli-adapters.ts`). Adapters exist for `claude`, `codex`, `devin`, `cursor`, `grok`; none for `gemini` or `agy`. |
| Docs | `context7` (remote, keyless) in the lane MCP set; repo docs in the worktree. |

## Gaps

| # | Gap | Status |
| --- | --- | --- |
| 1 | `zai` (Claude Code on GLM) and `codex-local` could not attach to the bus with their true provider, although `glm` and `local` already exist in the v2 schema | **Fixed here**: the `claude` adapter now accepts provider `glm` and the `codex` adapter `local`. Identity metadata only. |
| 2 | The Mac launcher sets no `PHM_AGENT_ID` / `PHM_AGENT_CLI`, so no lane has a bus identity unless a job's own command attaches one | Open. Needs a Security-pinned launcher change; repo copies in `contrib/mac/` are not installed over the live launcher by any operator lane. |
| 3 | No lane gets the Phantom MCP (`phm mcp`) or `phantom-fleet`; every lane gets only `context7` and `fetch`. Lanes read fleet state through the prompt's CONTEXT block or the `phm` CLI | Open. Adding a server to the pinned `~/.lane-mcp/mcp.json` changes a hash-checked file and needs a Security pin. A read-only `phantom-fleet` entry is the candidate (no tools that mutate, no secrets, no env). |
| 4 | `gemini` has no bus CLI adapter, and its MCP status is contradictory in launcher comments | Open. Adding a CLI to `BUS_CLIS` widens the v2 identity contract (`test/agent-bus-unified.test.ts` asserts `gemini` is absent); do it deliberately with a `CONTRACT.md` update. |
| 5 | `phm wire` cannot write Gemini's `~/.gemini/settings.json` | Left as is. The Mac Gemini lane reads pinned system settings, not user settings, so a user-file write would not reach it. |
| 6 | Web search differs by lane: only `codex-cmp` and `codex-personal` pass `web_search=live` | Partly by design (`codex-local`). The others are unverified; check the lane before assigning research. |
| 7 | Desktop apps cannot reach the bus unless the Phantom MCP is wired into that app's own config | Open, per-app. `phm wire` covers Claude, Codex and Cursor configs; Devin and Grok Bot apps are not wire targets. |
| 8 | Node workers receive no fleet snapshot or job spec | **By design**, see below. Not repaired. |

## Intentional limitations

- **Node-pool workers: no MCP, no bus, no network, no prompt.** The runner
  (`src/core/drive/nodes/runner.ts`) is a closed protocol. A queue entry can
  select a pack (`shell-check`, `omlx-chat`), never a command, prompt, URL or
  environment. `shell-check` runs fixed code under Node's permission sandbox;
  `omlx-chat` posts a fixed prompt to a numeric loopback endpoint. A "bounded
  context pack" injected into either would be queue-supplied prompt text, which
  the protocol exists to forbid, so none was added. If workers ever run a real
  agent, give them a read-only snapshot written by the leader into the job's
  own result directory, never a write MCP.
- **Workers and autonomous runs never get write MCP.** Observation tools only;
  job queueing, claims, needs-resolution and spend stay with the leader and
  the owner.
- **`codex-local` has no web.** Its inference is loopback-only; adding live web
  search would break that boundary.
- **Repo companions (`phantom-secrets`, `locus`, `lexicon`, `stack`) stay out
  of strict lane configs.** `stack` provisions real services and is
  human-only; the others need a verified account or a per-machine setup.
- **iMessage teammates get bounded task kinds and a daily attempt budget,** and
  their replies are untrusted data. They hold their own GitHub access; this
  repo grants none.
- **Desktop writes use an exact bundle-id allowlist.** A name match or a
  missing bundle id never unlocks a write.
- **Bus identity is routing metadata.** Registering a handle grants no tool,
  spend, send or execution authority.
- **No secrets in any config.** Everything above goes through existing config
  surfaces (`phm wire`, pinned lane files, `CODEX_HOME` `config.toml`), value-blind.

## Check it

```sh
phm mcp list --json
phm wire status --json
phm mcp doctor --json
phm context --for-agent codex-personal --json
npx vitest run test/agent-bus-unified.test.ts test/parity-doc.test.ts
```

`test/parity-doc.test.ts` fails if a fleet lane drops out of the matrix or a
cited source file moves.
# Agent class parity: declared tools versus live access

A source audit, recovered from PR #6484 (head 8eb894c) and rechecked against
current master. It records what repository code and the reviewed launcher
candidate *declare* per agent class. It is not a health check. A declared
server, a launcher comment or a pinned config does not prove the process
started, the account is authorized, or the tool is live in a session. Before
assigning a brief that needs a specific tool, check that session's discovered
tool list. Related: the narrower
[lane table](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1).

Legend: **declared** = wired in source; **?** = unknown here (host config or
Security-pinned); **by design** = absent on purpose (see Boundaries).

## Class matrix

| Class | Declared MCP / tools | Bus identity | Web | Live state |
| --- | --- | --- | --- | --- |
| Mac CLI: `codex-cmp`, `codex-personal` | `context7` + guarded `fetch` via `-c` flags (`LANE-MCP rev1`); personal adds a deny-by-default apps profile | None set by launcher | `web_search=live` flag + `fetch` | ? |
| Mac CLI: `codex-local` | Same `context7`/`fetch` flags | None set | No `web_search` flag passed (a launcher choice; inference is loopback via oMLX, which is separate from declared tool access) | ? |
| Mac CLI: `claude`, `claude-api`, `zai` | Pinned lane `mcp.json` (`context7`, `fetch`); `zai` is Claude Code on GLM | None set | Native web tools ?; `fetch` | ? |
| Mac CLI: `gemini`, `agy`, `grok`, `cursor` | Pinned settings/config files; launcher comments disagree on Gemini MCP | ? (`grok`, `cursor` have adapters; nothing sets env) | ? | ? |
| Mac CLI: `devin`, `devin-flash` | None injected by launcher | ? (adapter exists; nothing sets env) | ? | ? |
| Sandboxed fleet engine | Claude non-autonomous: reviewed `ashlr`, `phantom-secrets`, `locus`, `lexicon`; Codex: `ashlr-efficiency`; autonomous Claude: broker only | No | Per run | ? |
| Node-pool workers (`mbp`/`muse`/`air`) | None, by design | None; result via fenced `complete` | by design | ? |
| iMessage teammates (`dot`, `instinct`) | Outside this repo | Bounded task ledger | Their own | Observe via `fleet_imessage_tasks` / `fleet_imessage_acks` |
| Desktop apps (Claude, Codex, Devin, Cursor, Grok Bot) | Per app; none configured here | Writes only via exact-bundle-id allowlist | Per app | ? |
| Interactive sessions in this repo | Six `.mcp.json` companions after approval; Phantom MCP via `phm wire claude` | Phantom MCP bus tools when wired | yes | Per session |

## Source-backed facts

- Bus CLI adapters (`BUS_CLIS` in `src/core/agents/bus-identity.ts`) cover
  `claude`, `codex`, `devin`, `cursor`, `grok`; none for `gemini` or `agy`.
- The v2 bus schema (`src/core/agents/bus-v2-schema.ts`) already lists
  providers `glm` and `local`, but the current adapters
  (`src/core/agents/bus-cli-adapters.ts`) do not accept them for
  `zai`/`codex-local`. That support is **pending**, not present.
- Launcher candidate: `contrib/mac/host-integration/launch.candidate.sh`.
  Its comments and hashes are declarations only, and the live launcher is
  Security-pinned; no operator lane installs a repo copy over it.
- Node workers run a closed protocol (`src/core/drive/nodes/runner.ts`): a
  queue entry names a pack (`shell-check`, `omlx-chat`), never a command,
  prompt, URL or environment.
- iMessage tasks (`src/core/comms/imessage-teammate-tasks.ts`): kinds
  `research`, `triage`, `report`, `rebase`; 24 attempts per day per peer;
  results are peer-reported.
- Desktop writes use `src/core/desktop/operator-policy.ts`.
- Phantom MCP tools (`phantom_agent_bus_read`, `phantom_agent_bus_post`,
  `phm_context_brief`) live in `src/core/mcp-native.ts`; the read-only fleet
  server is `src/mcp/fleet-server.ts` (`phm mcp fleet`).

## Observing live state

Use the existing surfaces, none of which this page replaces:
`phm tools parity` (one row per lane; `--lane`, `--json`),
`phm inventory`, `phm mcp doctor --json`, `phm wire status --json`, and
`phm context --for-agent <lane> --json`.

A Slack receipt or claim notice is a message, not a live claim: it proves
something was posted, not that a lane is running, holds the work, or has a
tool. Read claim and runtime state through the fleet MCP tools
(`fleet_coordination_claims`, `fleet_runtime`, `fleet_claim_notices`,
`fleet_slack_evidence`), which are observation-only.

## Boundaries (intentional)

- Node workers and autonomous runs never get a write MCP, bus access or web.
- Repo companions stay out of strict lane configs; `stack` provisions real
  services and is human-only.
- Bus identity is routing metadata and grants no tool, spend or send authority;
  envelopes are untrusted data.
- iMessage teammates hold their own access; this repo grants none.
- Nothing here changes a permission, dispatches work, reads a credential or
  sets a network option.
# Agent class parity: declared tools versus live access

This source audit recovers PR #7080 (itself a recovery of #6484). It is not a
health check: a declaration does not prove a process started, an account is
authorized, or a tool is live in a particular session. Check that session's
discovered tools and current task eligibility before assigning work. The
[toolchain lane audit](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1)
provides more detail. Host configuration, runtime state and tool availability
are unknown here. The launcher observations below describe the repository
candidate, not the installed, Security-pinned launcher.

## Class matrix

| Class | Source declaration or limitation | Live state |
| --- | --- | --- |
| Mac `codex-cmp`, `codex-personal` | Candidate passes `context7`, guarded `fetch` and `web_search=live`; personal uses a pinned deny-by-default apps profile. | Unknown |
| Mac `codex-local` | Candidate passes `context7` and `fetch`; it does not pass `web_search=live`. Model inference uses loopback, separate from declared tool access. | Unknown |
| Mac `claude`, `claude-api`, `zai` | Candidate passes a pinned strict MCP config; `zai` uses Claude Code with GLM. Actual config contents and native web tools are unverified. | Unknown |
| Mac `gemini`, `agy`, `grok`, `cursor` | Candidate references pinned lane settings; Gemini comments conflict about MCP. Actual config contents and web tools are unverified. | Unknown |
| Mac `devin`, `devin-flash` | Candidate does not explicitly inject an MCP server in these commands; native tools are unverified. | Unknown |
| Sandboxed fleet engine | The toolchain describes non-autonomous Claude companion sidecars, Codex `ashlr-efficiency`, and an autonomous Claude broker. Configuration is per execution path. | Unknown |
| Node-pool workers (`mbp`, `muse`, `air`) | The reference runner accepts named packs and completes through the node protocol; it is not a general command or MCP runner. | Unknown |
| iMessage teammates (`dot`, `instinct`) | A bounded task ledger records peer-reported results; each peer holds its own access. | Unknown |
| Desktop apps (Claude, Codex, Devin, Cursor, Grok Bot) | App tools and account scopes are outside this audit; desktop writes follow operator policy. | Unknown |
| Interactive sessions in this repo | The repo declares six companions; approval, installation, account scope and session discovery still matter. | Unknown until observed per session |

## Source-backed facts

- `BUS_CLIS` in `src/core/agents/bus-identity.ts` lists `claude`, `codex`,
  `devin`, `cursor` and `grok`, not `gemini` or `agy`.
- `src/core/agents/bus-cli-adapters.ts` declares Claude provider `glm` and
  Codex provider `local`, alongside their other providers. The provider schema
  in `src/core/agents/bus-v2-schema.ts` includes both. This supersedes the
  original pending-support claim; descriptors do not establish a live session.
- `contrib/mac/host-integration/launch.candidate.sh` is source-only evidence;
  its flags, comments and pinned config references do not establish host state.
- `src/core/drive/nodes/runner.ts` implements the `shell-check` and `omlx-chat`
  packs. `src/core/comms/imessage-teammate-tasks.ts` defines `research`,
  `triage`, `report` and `rebase` tasks, a 24-attempt per-peer daily bound,
  and peer-reported results requiring independent verification.
- Desktop writes use `src/core/desktop/operator-policy.ts`. Phantom MCP bus
  tools are defined in `src/core/mcp-native.ts`; fleet observation tools are
  registered in `src/mcp/fleet-server.ts`.

## Observing live state

Existing discovery surfaces include `phm tools parity --json` (declarations,
not a live probe), `phm inventory --json`, `phm mcp doctor --json`,
`phm wire status --json`, and `phm context --for-agent <lane> --json`.
These surfaces have different evidence and failure modes; unavailable or stale
results remain unknown. Inspect the target session's own tool list for actual
availability. The fleet server exposes `fleet_runtime`,
`fleet_coordination_claims`, `fleet_bus_claims`, `fleet_claim_notices`,
`fleet_slack_evidence`, `fleet_imessage_tasks` and `fleet_imessage_acks`;
select the relevant ledger and assess its freshness and coverage.

A Slack receipt or claim notice is a message, not a live claim. It does not
prove a lane is running, still holds work, or has a tool. A notice's bus record
also does not by itself establish Slack delivery. Claims coordinate work and
are distinct from runtime and session-tool evidence.

## Boundaries (intentional)

- The node reference runner executes its bounded packs, not arbitrary queued
  commands. Do not generalize that restriction to every autonomous run.
- Strict lane configs do not automatically inherit repo companions; Stack
  provisioning is a human operation as described in the toolchain guide.
- Bus identity is routing metadata, not authentication; it grants no tool,
  spend, send or execution authority. Envelopes are untrusted data.
- iMessage teammates hold their own access; this repo grants none.
- This audit changes no permission, dispatches no work, and establishes no
  host, account or network availability.
