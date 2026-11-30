# Agent class tool parity

This source audit recovers PR #6484 (head 8eb894c) and records what the
repository and launcher candidate declare for each agent class. Confirm
process startup, account authorization and the session's discovered tool
list before assigning work that needs a specific tool. See the
[lane tool parity audit](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md#lane-tool-parity-audit-rq-delegate-scope-1)
for the configuration details.

Legend: **declared** = wired in source; **?** = unknown here (host config or
Security-pinned); **by design** = absent on purpose (see Boundaries).

## Class matrix

| Class | Declared MCP / tools | Bus identity | Web | Live state |
| --- | --- | --- | --- | --- |
| Mac CLI: `codex-cmp` | ? | ? | ? | ? |
| Mac CLI: `codex-personal` | `context7` and guarded `fetch` via `-c` flags (`LANE-MCP rev1`), plus a deny-by-default apps profile | None set by launcher candidate | `web_search=live` flag and `fetch` | ? |
| Mac CLI: `codex-local` | Same `context7` and `fetch` flags | None set by launcher candidate | Guarded `fetch`. The launcher omits `web_search` and configures inference through loopback oMLX. | ? |
| Mac CLI: `claude`, `claude-api`, `zai` | Pinned lane MCP configuration (`context7`, `fetch`). The `zai` lane runs Claude Code on GLM. | None set | Guarded `fetch`. Native web tools unknown. | ? |
| Mac CLI: `gemini`, `agy`, `grok`, `cursor` | Pinned settings/config files; launcher comments disagree on Gemini MCP | ? (`grok`, `cursor` have adapters; nothing sets env) | ? | ? |
| Mac CLI: `devin`, `devin-flash` | None injected by launcher | ? (adapter exists; nothing sets env) | ? | ? |
| Sandboxed fleet engine | Claude non-autonomous: reviewed `ashlr`, `phantom-secrets`, `locus`, `lexicon`; Codex: `ashlr-efficiency`; autonomous Claude: broker only | No | Per run | ? |
| Node-pool workers (`mbp`/`muse`/`air`) | None, by design | None. Result via fenced `phm node complete`. | None, by design | ? |
| iMessage teammates (`dot`, `instinct`) | Outside this repo | Bounded task ledger | Their own | Observe via `fleet_imessage_tasks` / `fleet_imessage_acks` |
| Desktop apps (Claude, Codex, Devin, Cursor, Grok Bot) | Per app; none configured here | Writes only via exact-bundle-id allowlist | Per app | ? |
| Interactive sessions in this repo | Six `.mcp.json` companions after approval; Phantom MCP via `phm wire claude` | Phantom MCP bus tools when wired | yes | Per session |

## Source-backed facts

- Bus CLI adapters (`BUS_CLIS` in `src/core/agents/bus-identity.ts`) cover
  `claude`, `codex`, `devin`, `cursor`, `grok`; none for `gemini` or `agy`.
- The v2 bus schema (`src/core/agents/bus-v2-schema.ts`) lists providers
  `glm` and `local`. The adapters (`src/core/agents/bus-cli-adapters.ts`)
  accept `glm` for Claude Code on `zai` and `local` for Codex on `codex-local`.
  Check live registration separately.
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

Use `phm tools parity --lane <lane> --json` for a per-lane row of tool evidence.
Other observation commands include
`phm inventory`, `phm mcp doctor --json`, `phm wire status --json`, and
`phm context --for-agent <lane> --json`.

A Slack receipt or claim notice records a posted message. To establish who
holds the work and whether the lane is running, read claim and runtime state
through the fleet MCP tools
(`fleet_coordination_claims`, `fleet_runtime`, `fleet_claim_notices`,
`fleet_slack_evidence`), which are observation-only.

## Boundaries (intentional)

- Node workers and autonomous runs never get a write MCP, bus access or web.
- Repo companions stay out of strict lane configs; `stack` provisions real
  services and is human-only.
- Bus identity is routing metadata and grants no tool, spend or send authority;
  envelopes are untrusted data.
- iMessage teammates hold their own access; this repo grants none.
