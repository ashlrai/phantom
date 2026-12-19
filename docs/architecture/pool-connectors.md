# Pool connectors: connect any compute, read it live, spend it all

Status: design (Dec 15 2026). Rows RQ-PHX-POOLCONN-*-1215 implement it.
Builds on code that already ships; it consolidates rather than adds a parallel stack.

## 1. Goal

Anyone can connect any compute source to Phantom as a **pool**: an API key, an SDK,
an MCP server, a CLI subscription (Claude Code, Codex, Gemini, Devin, GLM, Grok/Cursor),
a local runtime (Ollama, oMLX, LM Studio), a plugin, a connector or a skill. Every pool
reports live usage, limit and reset without stealing focus, and the router spends every
pool down before it resets, inside hard limits, with no human in the loop.

## 2. What exists today (and becomes the connector layer)

| Today | Becomes |
|---|---|
| `RESOURCE_LIVE_ALLOWANCES` + `defaultResourceLiveSources` (src/core/usage/resource-live/) | built-in connector manifests + readers |
| `custom.ts` operator entries | user connectors with an `operator` reader |
| `fabric/readers/*` (anthropic-cost, codex-usage, devin-usage, grok-usage, antigravity-usage), `zai-usage.ts` | readers behind the interface |
| `usage/live/browser.ts` dedicated usage browser, fleet `pool_ui_reader.py` | the `session` reader kind |
| `queue/pool-usage.json` (pool-usage.v1, fleet `pool_usage.py`) | an ingest reader during migration, then a projection of the registry |
| `routing/router.ts` SeatCapacity, `fleet/dispatch-router.ts`, `usage/pool-gate.ts` | consumers of `PoolReading` via one `poolHeadroom()` |
| `core/router/*-outcomes.ts`, `router/tune.ts`, metrics telemetry | the outcome ledger in §7 |
| `integrations/secrets.ts` (Phantom Secrets `phantom exec` transport) | the secret broker's injection path (§6) |

In-flight rows this design must not duplicate: **RQ-PHX-POOLS-LIVE-READERS-1215**
(ingests pool-usage.json into pools-view, `phm pools`, `poolHeadroom(lane)`) and
**RQ-PHX-POOLS-DESKTOP-VIEW-1215** (wires the sidebar ResourcesBar to
`GET /api/app/pools`). Connector rows build on whatever of theirs has merged.

## 3. The interface

New module `src/core/pools/`. Pure types live in `src/core/pools/types.ts`
(no runtime imports, browser-safe). Rows that start before it lands add it verbatim
from this block, so identical adds merge cleanly.

```ts
export type PoolKind = 'subscription-cli' | 'api-key' | 'promo-credit' | 'sdk' | 'mcp'
  | 'local-runtime' | 'agent-channel' | 'plugin';
export type ReaderKind = 'api' | 'cli' | 'app-local' | 'session' | 'own-call' | 'ingest' | 'operator';
export type PoolState = 'live' | 'stale' | 'capped' | 'needs_signin' | 'needs_secret' | 'unknown' | 'local';
export type PoolUnit = 'percent' | 'usd' | 'acu' | 'tokens' | 'requests' | 'models';

/** A secret by NAME only. Values never enter connector code, readings, logs or the UI. */
export interface SecretRef { name: string; backend?: SecretBackendId }
export type SecretBackendId = 'keychain' | 'phantom-secrets' | '1password' | 'env' | 'grok-vault';

export interface PoolCapabilities {
  models: string[];            // e.g. ['claude-opus-5-5']; [] = unknown
  contextTokens: number | null;
  tools: Array<'gh' | 'network' | 'browser' | 'shell' | 'mcp'>;
  strengths: Array<'plan' | 'code' | 'review' | 'docs' | 'bulk' | 'long-context'>;
  unattended: boolean;         // can run a job without a person present
}

export interface PoolLimits {
  windows: Array<{ id: string; unit: PoolUnit; limit: number | null; resetRule: string }>; // 'weekly:fri18:00America/New_York', 'monthly:utc', 'expires:2026-12-23T19:00-05:00', 'rolling:5h'
  hardCapUsd: number | null;   // provider-side hard limit, if any
  spendFree: 'proven' | 'unproven'; // proven = no card on file or auto-reload off and capped
}

export interface PoolCostModel {
  basis: 'included' | 'metered-included' | 'metered' | 'free';
  usdPerMTokIn?: number; usdPerMTokOut?: number;
  /** Value of leaving it unused at reset: included/expiring allowances are use-it-or-lose-it. */
  expiresUnused: boolean;
}

export interface PoolReading {
  poolId: string; windowId: string;
  used: number | null; limit: number | null; unit: PoolUnit;
  resetAt: string | null; observedAt: string;
  reader: ReaderKind; node: string;          // which node produced it
  confidence: 'verified' | 'estimated';
  reason?: string; needs?: string;           // fixed text, never provider error bodies
}

export interface UsageReader {
  kind: ReaderKind;
  /** Lower is cheaper. Defaults: api 1, cli 2, app-local 3, session 4, own-call 2, ingest 5, operator 9. */
  cost?: number;
  secrets?: SecretRef[];
  /** Logins this reader needs on the node that runs it (see §5). */
  requiresLogin?: string;                    // e.g. 'devin.ai', 'console.anthropic.com'
  minIntervalS: number;
  read(ctx: ReaderContext): Promise<PoolReading[] | { state: PoolState; needs: string }>;
}

export interface DispatchAdapter {
  lane: string | null;                       // dispatchd lane, null when not fleet-dispatchable
  mode: 'cli' | 'api' | 'mcp' | 'message' | 'none';
  launch?(job: PoolJob, ctx: DispatchContext): Promise<PoolJobHandle>;
}

export interface PoolConnector {
  id: string;                                // 'claude-max', 'openai-org', 'custom:my-vllm'
  label: string; kind: PoolKind; provider: string;
  auth: SecretRef[];                         // names only
  capabilities: PoolCapabilities;
  limits: PoolLimits;
  cost: PoolCostModel;
  readers: UsageReader[];                    // any order; the registry ranks them
  health?(ctx: ReaderContext): Promise<{ ok: boolean; reason?: string }>;
  dispatch: DispatchAdapter;
  /** Pools that draw on this pool's allowance (Claude Duet -> claude-max). */
  drawsOn?: string;
}
```

`ReaderContext` gives a reader a clock, a node id, an HTTP client with a deadline,
`secrets.inject(ref)` (a handle for a child process or request header, never a string
back to the caller) and a `session` driver when the node holds the login.

## 4. Registry and discovery

`src/core/pools/registry.ts`: `registerPool(connector)`, `listPools()`, `readPools()`.

- **Built-ins** are the current allowances rewritten as connectors (claude-max, claude-duet
  drawsOn claude-max, codex, grok-bot, cursor, devin, google-ultra/antigravity, gemini,
  glm-lite, anthropic-org, openai-org, dot, instinct, local/ollama/lm-studio).
- **User connectors** come from `~/.phantom/pools/*.json` (declarative, zod-validated,
  the existing custom.ts shape extended) and from plugins whose manifest declares the
  `pool` capability (`definePlugin({ pools: [...] })` in @ashlr/phantom/plugin). Declarative
  entries can only use built-in reader kinds with parameters (an HTTP JSON path, a CLI
  command plus a parse rule, a page URL plus a visible-text pattern); code readers come
  only from installed, integrity-checked plugins.
- **Discovery** (`phm pools discover`, also on first run) proposes connectors, never
  enables spend on its own: CLIs on PATH (`claude`, `codex`, `gemini`, `devin`, `agy`, `ollama`, `cursor-agent`),
  logged-in state via each CLI's own status command, env and broker secrets **by name**
  (`OPENAI_API_KEY`, `ANTHROPIC_ADMIN_KEY`, `ZAI_API_KEY`...), Ollama/LM Studio/oMLX
  endpoints on localhost, MCP servers in Claude/Codex/Cursor MCP configs (server names
  only), and the node/session inventory (§5).
- CLI: `phm pools` (table, `--json`, `--watch`), `phm pools add <id|file>`,
  `phm pools test <id>` (runs every reader once, shows which one won and why),
  `phm pools discover`, `phm pools remove <id>`. Same JSON at `GET /api/app/pools`.

### Register a visible usage page

On the machine where the login lives, sign in once in Phantom’s dedicated
usage-browser profile. The existing `phm usage live --watch --browser --headed`
command opens that profile for an interactive sign-in. After closing the
interactive browser, run `phm pools discover --json` to verify sessions in the
headless browser. Discovery records evidence and returns proposals.

Use `phm pools add devin --json` to register a built-in. A custom JSON file can
declare a visible usage page with the same reader shape.

```json
{
  "id": "custom:example-usage",
  "label": "Example usage",
  "kind": "subscription-cli",
  "provider": "example",
  "readers": [
    {
      "kind": "session",
      "url": "https://example.com/settings/usage",
      "pattern": "percent-used"
    }
  ]
}
```

Use `phm pools add example.json --json`, run discovery again on the machine
holding the custom login, then run `phm pools test custom:example-usage --json`.
Session patterns recognize a labeled percent used, an ACU allowance pair, or
a labeled USD total. Registration only configures usage readers.

On a coordinator, `phm pools nodes --sync <ssh-alias> --json` imports the
latest inventory from an SSH host you already trust. This works with SSH
aliases that route over Tailscale. Built-in session tests refresh each enrolled
host’s load before placement and fail over between eligible hosts. Custom
URLs run on the local node where they were registered. Refresh login evidence
with discovery on the host where the session lives.

Discovery reads Claude and Cursor MCP server names from their configuration
and Codex MCP server names from the current project’s configuration. For
user-level Codex MCP entries, place a names-only TOML export at
`~/.phantom/pools/codex-mcp.toml`.

## 5. Readers, nodes and sessions

**Reader order (cheapest reliable first):** `api` > `cli` > `app-local` > `session`,
with `own-call` (rate-limit headers on calls Phantom already made, e.g. Claude
`anthropic-ratelimit-*`, Codex app-server rate-limit events) merged in whenever present,
then `ingest` and `operator`. The registry runs the cheapest reader that has its
secret or login on some reachable node; on failure or staleness it fails over to the next
reader **or the same reader on another node**.

- `api`: Anthropic Admin usage/cost report, OpenAI organization costs/usage, Gemini,
  Z.ai quota, Devin v3 consumption (Enterprise only), Ollama `/api/ps`.
- `cli`: each CLI's own status/usage output (Codex app-server `account/rateLimits`,
  `claude` usage, `agy` quota).
- `app-local`: usage/status files a desktop app or CLI writes for itself (rate-limit
  event logs, quota caches). Allowed: non-credential usage records. Never: cookies,
  keychains, token stores, app databases with credentials, TCC, or any `~/.codex*` path
  other than an explicit allowed pool home.
- `session` (first-class): reads the **rendered visible text** of a signed-in usage page
  or desktop app on any node holding the login: Masbot's box, Dot's machine, Claude Duet's
  environment, any Mac in the fleet, or an OSS user's machine. It runs headless or in a
  hidden window (dedicated Safari/WebKit or the usage-browser profile, never the user's
  Chrome window, never focus-stealing), with the existing boundary: navigate, URL,
  visible text; no cookie, storage, token or keychain access.

**Node and session inventory** (`~/.phantom/pools/nodes.json`, schema `pool-nodes.v1`):
`{ node, kind: 'mac'|'box'|'agent-env'|'remote', reach: 'local'|'ssh'|'tailscale'|'agent-bus', logins: [{ site, verifiedAt }], clis: [...], secrets: [names], load: { load1, loadMax } }`.
Each node refreshes its own row (logins are checked by visible signed-in state, not by
reading session files). Agents with their own machines (Dot, Instinct, Duet, Grok Bot)
contribute rows over the agent bus. The scheduler places a session read on the
least-loaded node that holds the login, and never on a node over its load gate.

**Cross-check:** when two readers or two nodes report the same window inside 15 minutes,
a disagreement over 5 points (or $5) marks the pool `estimated`, keeps the higher used
value for admission and logs a `reader_disagreement` outcome that lowers the losing
reader's reliability score. Reliability per (reader, node) feeds the next ranking.

**App lifecycle:** a local Ollama request can start the installed macOS app in the
background when the node admits it. Phantom records the process it actually launches
and leases that process until its callers finish. After 10 idle minutes, or 3 on Macs
with less than 16 GiB of RAM, Phantom can request a normal quit. Active leases,
frontmost apps, recent foreground use, and unreadable focus evidence all defer quit.
Headless usage watch commands open their dedicated browser on the first fallback read
and close it after the same idle window. Visible sign-in uses the headed browser.

The named Mac pool uses `main` or `macbook-pro` for larger weights. `air` or
`georgebryantcronk` admits only the local Ollama `qwen3:4b` tool model when the
existing CPU, memory, swap, disk, and slot checks allow it. `muse` holds local inference.
Native Ollama calls send `keep_alive: 2m`. App status and ownership are observed on
each Mac and travel in the existing node heartbeat. `phm nodes --json`,
`phm nodes pool --json`, and the Machines card show running apps and measured idle
seconds. Upgrade the pool witness before workers whose beats include app observations.

### Adding a machine: one command, one key

A new computer joins Phantom in three steps that the same command sequence covers; none needs a second tool:

1. **Join the router.** On the new machine, `phm node join --owner <scope>` registers it with the node router (caps, slots, lease fencing; see [add-a-computer](../add-a-computer.md)) and writes its row in the node inventory (`pool-nodes.v1`, §5): kind, reach, logins, CLIs, secret names and load. Logins are inventoried by visible signed-in state, never by reading session files, so the pool registry can place a session read on this machine as soon as it joins.
2. **Trust its custody key (Mac only).** Every Mac signs grants with its own Secure Enclave key, which cannot be copied, so a grant drafted on one Mac is never valid on another. The Mac's public key goes into `STANDING_GRANT_TRUST_ROOTS` (`src/core/authority/trust-roots.ts`) through the owner's pull request, the one step that stays a human sign-off. `phm authority setup` opens that PR for the local key by appending to the existing roots, and the grant drafter names the root matching the local helper's key (`signingRootFor`). A key that is not compiled in is refused by name.
3. **Inventory its pools.** `phm pools discover` runs on the new node, reports the CLIs, desktop apps and logins it holds, and adds its pools to the registry with the node as a reader location. Logins the machine lacks show up as `needs_signin` with the one-line fix.

Boxes and agent environments (Masbot's box, Dot, Duet) have no custody key and skip step 2: they join over the agent bus, never hold grant authority, and contribute only compute and usage readings.

Status: `phm node join` registration exists today; the trust-root append and the drafter's key selection ship with the custody-key PR; the inventory row and `phm pools discover` are the SESSIONS row (RQ-PHX-POOLCONN-SESSIONS-1215).

## 6. Secret broker: every vault works as one

`src/core/pools/secrets.ts` resolves a `SecretRef` through pluggable backends, in config
order: **keychain** (macOS Keychain, service `phantom`, account = secret name; existing
items such as `ashlr-openai-org` are aliased, not copied), **phantom-secrets** (the
existing `phantom exec` transport), **1password** (`op run` injection), **env**, and
**grok-vault** (a bridge: names saved in the Grok Bot vault, e.g. OPENAI_API_KEY,
ANTHROPIC_API_KEY, DEVIN_API_KEY, OPENAI_ADMIN_KEY, ANTHROPIC_ADMIN_KEY, are provisioned once
into the keychain backend by an owner-approved action; the broker never calls out to the
vault at run time).

- API: `has(ref)`, `inject(ref, into: 'env'|'header', target)`, `grants(ref)`. There is no
  `get()` that returns a string to callers; values flow only into a child env or a request
  header built inside the broker.
- **Grants:** `~/.phantom/secrets/grants.json` maps a secret name to the lanes, connectors
  and readers allowed to use it (`ANTHROPIC_ADMIN_KEY -> [reader:anthropic-org.api]`).
  No grant, no injection. Every injection appends `{name, grantee, ts}` (no value) to an
  audit log.
- The existing scrubber (`util/scrub-secrets.ts`) runs on every reader's output and log;
  the secret-shape gate stays in CI.
- Fleet launch: dispatchd lanes receive keys the same way. Security's in-review
  OPENAI-LANE-DIFF-1215 (Keychain item read inside launch.sh, like claude-org-token.sh) is
  the first instance; the broker generalizes it to one helper (`phm secrets exec --grant <lane> -- <cmd>`)
  that pinned scripts call once Security pins it. This design does not edit pinned scripts.

## 7. Router contract and the self-improvement loop

`poolHeadroom(poolId)` returns `{ state, remainingPct, projectedUnusedPct, hoursToReset, spendFree, reliability }`.
The router (routing/router.ts for seats, fleet/dispatch-router.ts for lanes) must:

1. Filter: capability match (§3), pool `live` or `local`, not `capped`, node under its load gate.
2. Gate: metered pools need `spendFree: 'proven'` and remaining allowance under the hard cap;
   reserve pools (Grok) only when nothing else fits. No path buys credits.
3. Rank: highest **projected unused at reset** first (expiring promo credit before a weekly
   window before a rolling window), weighted by `value per allowance unit` from step 4,
   so each pool is pushed to finish near 100% at its reset rather than early.
4. Learn: every job writes an outcome row to the ledger (`pool-outcomes.v1`):
   `{ pool, lane, model, node, workClass, startedAt, wallS, allowanceUsed, usd, merged: bool, prNumber, ciMinutes, reverted: bool }`.
   Rolled up per pool and work class: throughput, success rate, **cost per merged PR**
   (in allowance units and USD), and reader reliability. The existing tune/weights
   machinery consumes the rollup to adjust router weights daily, bounded per step.

**Self-improvement:** a daily `phm pools improve` job turns the rollup into backlog items
Phantom writes for itself (queue rows with prompts): a pool projected to waste >20% gets
more work classes routed to it; a pool with a falling success rate gets a reader or
adapter fix row; a pool with no reliable reader gets a reader row. The same loop proposes
new connectors from discovery. Hard limits stay outside the loop: it cannot raise spend
caps, edit pinned scripts, or grant secrets.

## 8. Desktop and onboarding

The existing sidebar ResourcesBar (wired by DESKTOP-VIEW) reads the registry. Clicking it
opens a Pools panel: per pool used/limit/reset, projected unused, winning reader + node +
as-of, cost per merged PR, and the one-line fix for `needs_signin` / `needs_secret`.
A **Connect anything** flow runs discovery, shows proposed connectors with what each needs
(a secret name, a login on some node, nothing), stores secrets through the broker, runs
`phm pools test`, and enables the pool. No secret values are ever rendered.

## 9. Rollout

| Row | Lane | Scope |
|---|---|---|
| RQ-PHX-POOLCONN-CORE-1215 | claude | types, registry, built-ins migrated, reader ranking, failover, cross-check |
| RQ-PHX-POOLCONN-SECRETS-1215 | claude | secret broker backends, grants, audit, `phm secrets` |
| RQ-PHX-POOLCONN-READERS-1215 | devin | official API/CLI/own-call readers + authoring guide |
| RQ-PHX-POOLCONN-SESSIONS-1215 | codex-personal | node/session inventory, hidden session reader, discovery, `phm pools add/test/discover` |
| RQ-PHX-POOLCONN-ROUTER-LEARN-1215 | claude | `poolHeadroom` in both routers, outcome ledger, `phm pools improve` |
| RQ-PHX-POOLCONN-DESKTOP-1215 | agy | Pools panel + Connect anything, after DESKTOP-VIEW |

Non-goals: buying credits; reading credentials, cookies or app databases; changing
dispatchd admission or pinned scripts (diffs go to Security).
