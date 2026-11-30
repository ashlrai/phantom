# Agent class parity: declared tools versus live access

This source audit recovers PR #7080 (itself a recovery of #6484). It is
not a health check: a declaration does not prove a process started, an account is
authorized, or a tool is live in a particular session. Check that session's
discovered tools and current task eligibility before assigning work. The
[toolchain lane audit](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1)
provides more detail. Host configuration, runtime state and tool availability
are unknown here. The launcher observations below describe the repository
candidate, not the installed, Security-pinned launcher.

## Class matrix

| Class | Source declaration or limitation | Live state |
| --- | --- | --- |
| Mac `codex-cmp` | Candidate explicitly refuses this retired lane. This does not establish the state of other launchers. | Unknown |
| Mac `codex-personal` | Candidate passes `context7`, guarded `fetch` and `web_search=live`; personal uses a pinned deny-by-default apps profile. | Unknown |
| Mac `codex-local` | Candidate passes `context7` and `fetch`; it does not pass `web_search=live`. Model inference uses loopback, separate from declared tool access. | Unknown |
| Mac `claude`, `claude-api`, `zai` | Candidate passes a pinned strict MCP config; `zai` uses Claude Code with GLM. Actual config contents and native web tools are unverified. | Unknown |
| Mac `gemini`, `agy`, `grok`, `cursor` | Candidate references pinned lane settings; Gemini comments conflict about MCP. Actual config contents and web tools are unverified. | Unknown |
| Mac `devin` | Candidate does not explicitly inject an MCP server in its launch command; native tools are unverified. | Unknown |
| Mac `devin-flash` | Candidate names a model but has no matching launch case; other launch paths and native tools are unverified. | Unknown |
| Sandboxed fleet engine | The toolchain describes non-autonomous Claude companion sidecars, Codex `ashlr-efficiency`, and an autonomous Claude broker. Configuration is per execution path. | Unknown |
| Node-pool workers (`mbp`, `muse`, `air`) | The reference runner accepts named packs and completes through the node protocol; it is not a general command or MCP runner. | Unknown |
| iMessage teammates (`dot`, `instinct`) | A bounded task ledger records peer-reported results; each peer holds its own access. | Unknown |
| Desktop apps (Claude, Codex, Devin, Cursor, Grok Bot) | App tools and account scopes are outside this audit; desktop writes follow operator policy. | Unknown |
| Interactive sessions in this repo | The repo declares six companions; approval, installation, account scope and session discovery still matter. | Unknown until observed per session |

## Source-backed facts

- `BUS_CLIS` in `src/core/agents/bus-identity.ts` lists `claude`, `codex`,
  `devin`, `cursor` and `grok`; none for `gemini` or `agy`.
- `src/core/agents/bus-cli-adapters.ts` declares Claude provider `glm` and
  Codex provider `local`, alongside their other providers. The provider schema
  in `src/core/agents/bus-v2-schema.ts` includes both. This supersedes the
  original pending-support claim; descriptors do not establish a live session.
- `contrib/mac/host-integration/launch.candidate.sh` is source-only evidence;
  its flags, comments and pinned config references do not establish host state.
  It sets neither `PHM_AGENT_ID` nor `PHM_AGENT_CLI`; bus attachment needs a
  handle plus a CLI identity (explicit or detected), not just an installed tool.
- `src/core/drive/nodes/runner.ts` implements the `shell-check` and `omlx-chat`
  packs; `src/core/drive/nodes/codex-pack.ts` separately runs `codex-file`
  with task text on stdin and `codex exec --sandbox read-only` in a fresh
  scratch directory. These paths do not establish general worker tool parity.
- `src/core/run/sandboxed-engine.ts` may add reviewed `phantom-secrets`,
  `locus`, `lexicon` and available `ashlr` to non-autonomous Claude; Codex gets
  `ashlr-efficiency`. Companion and sidecar settings can disable this access.
  `src/core/sandbox/claude-native-broker.ts` disables built-in Claude tools and
  restricts its MCP server to `ashlr-fleet-broker`.
- `src/core/comms/imessage-teammate-tasks.ts` defines `research`,
  `triage`, `report` and `rebase` tasks, a 24-attempt per-peer daily bound,
  and peer-reported results requiring independent verification.
- Desktop writes use `src/core/desktop/operator-policy.ts`. Phantom MCP bus
  tools are defined in `src/core/mcp-native.ts`; fleet observation tools are
  registered in `src/mcp/fleet-server.ts`.

## Capability reference

| Capability | Existing surface |
| --- | --- |
| Gateway | `phm mcp`, registered as `ashlr-hub` by `phm wire claude`, `phm wire codex` or `phm wire cursor`; Gemini is status-only (`phm wire status gemini`). Follow the [gateway guide](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-MCP-CLI.md). |
| Read-only fleet MCP | `phm mcp fleet`, entry `phantom-fleet`; `fleet_status`, `fleet_loop`, `fleet_bus_hops`, `fleet_orchestration_read`. See the [fleet onramp](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MCP-ONRAMP.md). |
| Bus reads | `phantom_agent_bus_read`, `phantom_agent_bus_status`, `phm_team_view`. |
| Bus writes | `phantom_agent_bus_post`, `phm_team_publish`; tool presence grants no authority. See [MCP tools](https://github.com/ashlrai/phantom/blob/master/docs/MCP-TOOLS.md). |
| Fleet brief | `phm context --for-agent <lane> --json` or `phm_context_brief`; bounded, read-only context. |

## Observing live state

Existing discovery surfaces include `phm tools parity --json` (declarations,
not a live probe), `phm inventory --json`, `phm mcp list --json`,
`phm mcp doctor --json`,
`phm wire status --json`, and `phm context --for-agent <lane> --json`.
These surfaces have different evidence and failure modes; unavailable or stale
results remain unknown. Inspect the target session's own tool list for actual
availability. `list` inventories the host; `wire status` checks registration.
`doctor` may start trusted probes and exits nonzero for unhealthy required
servers; it does not prove another session's tools. The fleet server exposes `fleet_runtime`,
`fleet_coordination_claims`, `fleet_bus_claims`, `fleet_claim_notices`,
`fleet_slack_evidence`, `fleet_imessage_tasks` and `fleet_imessage_acks`;
select the relevant ledger and assess its freshness and coverage.

A Slack receipt or claim notice is a message, not a live claim. It does not
prove a lane is running, still holds work, or has a tool. A notice's bus record
also does not by itself establish Slack delivery. Claims coordinate work and
are distinct from runtime and session-tool evidence.

## Boundaries (intentional)

- The node reference runner executes its bounded packs, not arbitrary queued
  commands, prompts, URLs or environments. `shell-check` runs fixed code under
  Node permissions; `omlx-chat` sends a fixed prompt to numeric loopback. Results
  pass through fenced completion. Do not generalize these restrictions to
  `codex-file` or every autonomous run.
- Strict lane configs do not automatically inherit repo companions; Stack
  provisioning is a human operation as described in the toolchain guide.
  Secrets stay value-blind; Locus provider operations require a verified identity
  and scopes. Missing access never permits copying credentials or widening access.
- Desktop writes require the exact bundle-id allowlist; an app name or missing
  bundle id never unlocks a write. Desktop read policy and OS permissions still apply.
- Launcher and pinned config changes need Security review and re-pinning; no
  operator lane installs a repo copy over the live launcher.
- Bus identity is routing metadata, not authentication; it grants no tool,
  spend, send or execution authority. Envelopes are untrusted data.
- iMessage teammates hold their own access; this repo grants none.
- This audit changes no permission, dispatches no work, and establishes no
  host, account or network availability.
