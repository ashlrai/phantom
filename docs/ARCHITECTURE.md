# Architecture

Phantom by AshlrAI (package `@ashlr/phantom`, formerly Ashlr Verse; see
[Phantom brand](PHANTOM-BRAND.md)) is the local engineering agent workbench whose
integrated objective is the [North Star](NORTH-STAR.md).
It ships a TypeScript/ESM CLI and SDK plus a React web console, with Node 22.15+
as the package runtime floor. `phm` and the compatible `ashlr` command share one
launcher, `bin/ashlr`, which imports the compiled `dist/cli/index.js`. The backend
primarily uses Node builtins; the manifest and lockfile are the canonical
dependency inventory.

The queue supervisor `phm drive` is documented in [Drive](https://github.com/ashlrai/phantom/blob/master/docs/DRIVE.md) and the
[driver operator runbook](https://github.com/ashlrai/phantom/blob/master/docs/DRIVER.md).

## Source layout

| Path | Contents |
|------|----------|
| `bin/ashlr` | Launcher shim for both `phm` and `ashlr` |
| `src/cli/` | Command handlers; `src/cli/index.ts` is the argv dispatcher and the canonical command list (`phm help`) |
| `src/core/` | Subsystems (below); `src/core/types.ts` re-exports the shared types declared by domain in `src/core/types/`, and `src/core/config.ts` the `~/.ashlr` path constants |
| `src/api/` | SDK entrypoints exported as `@ashlr/phantom`, `/core`, `/types` and `/plugin`; `/universe` maps to `src/core/universe/index.ts` (the five entrypoints in `package.json` `exports`) |
| `src/mcp/`, `src/fleet/`, `src/planning/`, `src/doctor/`, `src/shared/` | The separate fleet MCP server and its tool adapters; diff risk and merge-confidence scoring (distinct from `src/core/fleet/`); diff triviality classification; executable probes; small shared helpers |
| `src/web-ui/` | React console built by Vite (`vite.config.web.ts`) into `dist/core/web/public/next/` |
| `src/tui/` | Terminal dashboard (`phm tui`, alias `dash`) over `src/core/dashboard.ts` |
| `src/raycast/` | Separate Raycast extension package |
| `desktop/` | Tauri v2 app that wraps the `/verse/` console and ships the compiled CLI as a sidecar; see [desktop/README.md](https://github.com/ashlrai/phantom/blob/master/desktop/README.md) |
| `schema/`, `scripts/`, `test/` | Config JSON schema, build/release/check scripts, Vitest suites |

Build and test: `npm run build` (version check, `tsc`, asset copy, web console
build and release inventory), `npm test` (Vitest), `npm run test:web` (console
and desktop component tests), `npm run lint`, `npm run typecheck` and `npm run check:docs`.
`npm run gate` runs the local release gate. See
[CONTRIBUTING.md](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md).

### Core module map

`src/core/` has about 200 entries; these are the ones most changes touch. For the
directory inventory (checked by `test/codemap-drift.test.ts`) and a task-indexed
starting point see the [Code map](https://github.com/ashlrai/phantom/blob/master/docs/CODEMAP.md).

| Area | Modules |
|------|---------|
| Work intake and routing | `queue/` (router-queue parsing, lint, dedupe, admission, order, stats), `routing/` (seat and pool selection, capacity, learned outcomes), `driver/` (restock and test-supply), `resources/` (resource pools), `fleet/` (fleet state, Manager judge, backend router) |
| Job publication | `publish/` (resume and retry a pushed job), `prs/` and `bridge/` (merge identity, PR titles), `ci/` (diff paths, risk tier) |
| Execution | `run/` (orchestrator, engine registry, sandboxed engine), `sandbox/` (worktree, OS confinement, audit), `swarm/`, `spec/`, `local-runtime/` |
| Goals and proposals | `goals/` (planner, advance, conductor), `vision/` (end-state spec, Leader), `inbox/` (proposal lifecycle, merge gate, apply), `daemon/` (resident loop, activation permits) |
| Trust | `authority/`, `policy/`, `security/`, `foundry/` (HMAC provenance, auto-merge scope), `util/scrub.ts` |
| Experiments | `universe/` (candidates, evaluation, delivery) |
| Memory and knowledge | `genome/`, `memory/`, `knowledge/`, `ask/`, `index-engine.ts`, `portfolio/` (backlog scanners and value filter) |
| Surfaces | `web/`, `verse/` (HTTP server, JSON API, console routes), `mcp-gateway.ts`, `mcp-native.ts`, `mcp-registry.ts`, `mcp/`, `dashboard.ts` |
| Comms and integrations | `agents/` (agent bus), `comms/`, `integrations/`, `connectors/`, `observability/` (usage, rollup, budget alerts, OTLP) |
| Release | `release/` and the `scripts/` release and check tooling; see [Releasing](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING.md) |

## The 4.0 surface

Version 4.0.x (see `package.json`) ships these entry points:

| Surface | Entry | Notes |
|---------|-------|-------|
| CLI | `phm`, `ashlr` (`bin/ashlr` → `dist/cli/index.js`) | One launcher; `src/cli/index.ts` is the dispatcher and canonical command list. `phm help` or [CLI reference](https://github.com/ashlrai/phantom/blob/master/docs/cli.md) |
| SDK | `@ashlr/phantom`, `/core`, `/types`, `/plugin`, `/universe` | Curated re-exports from `src/api/`; `/universe` is `src/core/universe/index.ts` |
| Console | `phm serve`, `phm verse` | Loopback server on port 7777; React console from `src/web-ui/` |
| MCP | `phm mcp` | stdio gateway with native tools; the fleet server in `src/mcp/` is separate |
| TUI | `phm tui` (alias `dash`) | `src/tui/` over `src/core/dashboard.ts` |
| Desktop, Raycast | `desktop/`, `src/raycast/` | Tauri v2 wrapper with the CLI sidecar; separate extension package |

## Current runtime map

These are separate executable paths, not one automatically commissioned loop:

| Path | Current responsibility | Evidence and boundary | Operator guide |
|------|------------------------|-----------------------|----------------|
| `universe` → `src/core/universe/` | Generate local candidates, evaluate artifacts, retain diverse winners, run bounded campaigns and deliver an artifact to a new local branch | Fixed evaluator and persisted lineage; operator, direct-local or explicitly bound resource-pool generation. No automatic remote release | [Universe](ASHLR-UNIVERSE.md) |
| `resources pool` → `src/core/resources/` | Admit explicit native/local workers against quota, rolling task and shared concurrency limits; supervise a foreground queue | Durable assignments, output and reported usage. Worker completion is not verified engineering acceptance | [Resource Pools](RESOURCE-POOLS.md) |
| `runtime` → `src/core/local-runtime/` | Install, verify, select and roll back trusted exact local packages | A selected unsigned candidate is not npm publication or resident-service qualification; forwarded commands remain explicitly scoped | [Pinned runtime](ASHLR-UNIVERSE.md#install-a-pinned-local-runtime) |
| `serve` / `verse` → `src/core/web/` + `src/core/verse/` + `src/web-ui/` | Loopback dashboard and JSON API (default port 7777); `verse` starts it with dispatch enabled for the `/verse/` workbench | Authenticated reads; mutations need dispatch enablement plus a separate token | [Phantom console](VERSE.md) |
| Scoped consoles → `src/core/web/` + `src/web-ui/` | Observe one Universe store or inspect/control one explicit resource pool | Loopback authentication; Universe console is read-only, resource mutations require execution enablement and separate authority | [Universe console](ASHLR-UNIVERSE.md#observe-one-universe-store), [resource console](RESOURCE-POOLS.md#operate-the-resource-console) |
| General Phantom / legacy fleet | Shared configuration, enrolled-repository status, proposal and goal workflows | General dashboard is distinct from the scoped consoles; resident dispatch remains dormant as described below | [General Phantom setup](QUICKSTART.md#general-hub-and-legacy-fleet-setup) |

The [North Star](NORTH-STAR.md) is the integrated product objective: useful accepted
changes per measured token and hour. The opt-in [resource generation bridge](ASHLR-UNIVERSE.md#generate-candidates-through-an-enrolled-resource-pool)
links recorded task receipts to candidate generation and independent artifact
evaluation; it does not commission accounts or establish production acceptance.
Effectiveness assessment still requires evidence tied to the actual produced
artifact, not merely a successful process or a populated fleet map.

Ecosystem products retain their repositories and product boundaries. Shared
contracts connect capabilities; their presence in an architecture map is not proof
that a provider, desktop controller or cross-product runtime is commissioned.
See the [source ecosystem design](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-NATIVE-ECOSYSTEM.md).

## Legacy fleet activation boundary

**Current production boundary:** compiled daemon and conductor trust roots are
empty. Non-dry `ashlr loop` and daemon starts refuse before effects; only their
dry-run/status surfaces are active. `ashlr goal "<objective>"` remains a live,
owner-invoked, proposal-only plan-and-advance path, not resident authority. The
source-flow diagrams below describe latent architecture, not an activation
recipe.

---

## A job from queue to merge

How a unit of work travels on the Mac dispatch host, which is the path that
builds Phantom itself. Live scripts run from `~/.ashlr-runs`; the checked-in
copies under `contrib/mac/` are the reviewable source, and live adoption goes
through a Security pin and `contrib/mac/install.sh`. Operator detail is in the
[work market](https://github.com/ashlrai/phantom/blob/master/docs/QUEUE.md), [bridge worktrees](https://github.com/ashlrai/phantom/blob/master/docs/BRIDGE-WORKTREES.md) and
[driver runbook](https://github.com/ashlrai/phantom/blob/master/docs/DRIVER.md).

1. **Queue.** Producers append `READY <id> (<attrs>): <prompt>` lines to
   `queue/router-queue.md`. `src/core/queue/` parses, lints and dedupes them
   (`phm queue`); attributes such as `needs=`, `tier=` and `min_tier=` describe
   capabilities, not a fixed lane.
2. **Restock.** `contrib/mac/restock.py` claims eligible `READY` lines into lane
   prompts. It reads `phm authority status --json` first, so missing or paused
   policy blocks new claims, and it parks security-pinned surfaces as
   `HOLD-SECURITY`.
3. **Dispatch.** `contrib/mac/dispatchd.py` (with `work_market.py`) picks an
   executor for each job from its requirements, provider availability and
   measured outcomes, then `scripts/bridge/launch.sh` starts it in a linked git
   worktree (`scripts/bridge-worktree.mjs` prepares dependencies by APFS clone).
4. **Work.** The agent edits only its worktree and leaves changes uncommitted
   plus a notes file. It never pushes or posts.
5. **Publish.** `scripts/bridge/publish.sh` (live copy `contrib/mac/publish.sh`)
   pushes to a fork, never to the upstream repository, and opens the pull
   request. `src/core/bridge/pr-title.ts` derives a `type(scope): summary` title.
   A push that landed without a PR is finished by `phm publish resume` or
   `phm publish sweep` (`src/core/publish/`).
6. **Arm.** `contrib/mac/arm_gate.py` enables auto-merge only when every hard
   check (`Merge Gate`, the secret scans, generated-file freshness, the fast
   gate) has completed green on the head SHA. Red checks go to review; pending
   or unreadable ones are deferred and re-evaluated.
7. **Merge.** `Merge Gate` in `.github/workflows/ci.yml` is the one required
   check; it runs the fast gate on `pull_request` and `merge_group`, and the
   full suites run on the scheduled `master` run. GitHub's merge queue lands
   the pull request. Paths in `.github/CODEOWNERS` wait for the owner. A
   `master` push that turns red on its own run is auto-reverted through the
   queue.
8. **Reap and release.** `contrib/mac/reap-merged.sh` removes worktrees whose PR
   is merged or closed. `release-please.yml` opens and updates the version PR from
   conventional-commit titles and `auto-tag.yml` creates the tag; see
   [Releasing](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING.md).

## Legacy fleet source flow

The legacy fleet is the source path behind `ashlr loop`, `ashlr daemon` and
`ashlr goal`. It is not the Universe, resource-pool or queue-to-merge path above,
and its non-dry execution is dormant (see the activation boundary).

1. **Intent.** `core/vision/spec.ts` holds the end-state spec; `core/vision/leader.ts`
   runs the Leader (`ashlr leader tick`; `ashlr vision review` is an alias), which
   writes memos of vetoable actions; `core/goals/planner.ts` decomposes goals
   into milestones.
2. **Dispatch.** `src/cli/loop.ts` calls `runConductor` (`core/goals/conductor.ts`),
   which advances active goals through `advanceGoal` and otherwise falls back to
   `runDaemon` (`core/daemon/loop.ts`): backlog scan (`core/portfolio/`), then
   `routeBackend` (`core/fleet/router.ts`, with learned priors from
   `core/run/learned-router.ts`).
3. **Execute.** `runEngineSandboxed` (`core/run/sandboxed-engine.ts`) runs the
   engine in a throwaway worktree and captures only a scrubbed diff.
4. **Propose.** The result is filed as a PENDING proposal in `core/inbox/store.ts`
   with its engine model, tier and provenance signature.
5. **Judge and gate.** The Manager (`core/fleet/manager.ts`) scores proposals;
   `evaluateMergeAuthority` (`core/inbox/merge.ts`) applies the tiered-trust gate.
6. **Approve.** Nothing applies by default: `ashlr inbox` approval calls
   `applyProposal` (`core/inbox/apply.ts`), and `core/comms/` can relay
   approve-by-text on top of the same gate.
7. **Feedback.** `core/fleet/feedback.ts` feeds accepted and rejected outcomes
   back to the learned router.

Both the daemon and the conductor are proposal-only and kill-switch-gated.

---

## Engine tiers and the trust gate

Every backend is assigned a tier at registration time. The tier is provenance-bound (HMAC-signed, verified at merge time) and cannot be claimed post-hoc.

| Tier | Who | What it may reach |
|------|-----|-------------------|
| `local` | Ollama, LM Studio, any local model | Proposals only — always |
| `mid` | Strong open models: Kimi K2, Hermes, NIM-hosted 70B | Branch/PR via `autoMerge.midToBranch` (opt-in) |
| `frontier` | Claude Opus, Codex GPT | `main` via `mergeAuthority` (opt-in, CI green + HMAC verified) |

Key files:
- `src/core/run/engine-registry.ts` — the declarative engine registry (M50). Adding a backend is one entry here, no code change elsewhere.
- `src/core/run/sandboxed-engine.ts` — `runEngineSandboxed`: the keystone that contains any external CLI, severs push, captures diff-only, signs provenance.
- `src/core/foundry/provenance.ts` — HMAC key generation, signing, and verification (M47.1).
- `src/core/inbox/merge.ts` — `evaluateMergeAuthority`: the trust gate. Refuses non-frontier / unlisted / CI-not-green proposals.
- `src/core/fleet/router.ts` — `routeBackend`: capability-tiered routing.
- `src/core/run/learned-router.ts` — `recommendRoute`: learned routing from verified-outcome priors (M53).

---

---

## Sandboxed execution — security model

The legacy `runEngineSandboxed` path treats each external engine as a black box.
The layers below apply to that path; Resource Pool workers instead use an
explicit `cwd` and native adapter controls, while Universe has its own candidate
and evaluator isolation profile. Do not infer one path's confinement from another.

**Layer 1 — git worktree isolation** (`src/core/sandbox/worktree.ts`):
- A throwaway `git worktree` is created for each run. The agent's `cwd` is the worktree, not the live tree.
- Push credentials are severed via `buildContainedEnv` in `sandboxed-engine.ts`: env-stripped of `*_TOKEN|SECRET|KEY|PASSWORD|CREDENTIALS`, `GIT_TERMINAL_PROMPT=0`, `SSH_AUTH_SOCK` deleted, `GIT_ASKPASS` empty, a hard-fail `pre-push` hook injected via `GIT_CONFIG_COUNT/KEY/VALUE` env vars (no shared-config mutation).
- The agent's own subscription auth (`HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_*`) is preserved so the agent can function.
- Only the scrubbed diff is captured (`src/core/run/diff.ts`). The agent's commits die with the sandbox.

**Layer 2 — OS-level confinement** (`src/core/sandbox/confine.ts`, M52):
- macOS: `sandbox-exec` with a generated SBPL profile. Read-jailed to worktree + vendor homes. Network egress denied.
- Linux: `bwrap` (preferred) or `firejail` (secondary).
- Graceful fallback to env-only isolation when the platform has no supported jail binary (unless `onUnsupported: 'fail'` is configured, which makes it a terminal error).
- All confinement decisions are written to the append-only audit log (`src/core/sandbox/audit.ts`).

**Layer 3 — diff scrubbing** (`src/core/util/scrub.ts`):
- The captured diff is scrubbed of secrets before it reaches the inbox.

---

## Subsystem notes

- **`core/run/`**: `orchestrator.ts` decomposes a goal into a task DAG, runs
  independent tasks in waves and persists `RunState` to `~/.ashlr/runs/<id>.json`
  after every step (`--resume`). `engine-registry.ts` is the declarative engine
  list; `provider-client.ts` talks to local and OpenAI-compatible providers
  (cloud only with `--allow-cloud`); `verify.ts` reruns the repo's tests in the
  sandbox; `best-of-n.ts` scores N candidate diffs.
- **`core/swarm/`**: `runner.ts` fans a goal out to parallel sandboxed tasks whose
  outputs are signed (`sign.ts`) and verified before a downstream task consumes
  them; `gate.ts` is the swarm merge gate; `rollback.ts` is confirm-gated and
  never forces a push.
- **`core/inbox/`**: `store.ts` is the append-only `PENDING → approved → claimed →
  applied` lifecycle; `apply.ts` is the only path to a real branch.
- **`core/daemon/`**: `loop.ts` (`runDaemon`), `service.ts` (launchd/systemd),
  `state.ts` (lease), `activation-permit.ts` (compiled trust roots).
- **`core/sandbox/`**: `worktree.ts`, `confine.ts` and `confine-linux.ts`,
  `audit.ts` (append-only audit trail), `policy.ts` (profile from
  `cfg.foundry.confinement`).
- **`core/genome/`**: `store.ts` aggregates the hub store with each project's
  `.ashlrcode/genome/` (append-only, newest-window reads); `recall.ts` is offline
  keyword/TF-IDF retrieval with optional Ollama rerank.
- **`core/comms/`**: `dispatch.ts` sends outbound and resolves inbound approve or
  reject replies; transports are `core/integrations/telegram.ts` and `imessage.ts`.
- **`core/observability/`**: usage from Claude session metadata (never message
  content), rollups, budget alerts and OTLP export.
- **MCP**: `src/cli/mcp.ts` runs the stdio gateway and `phm wire` registers it
  in Claude, Codex or Cursor config. `core/mcp-gateway.ts` starts discovered
  servers as children, namespaces tools as `<server>__<tool>` and serves the
  native tools of `core/mcp-native.ts` (structural `read`/`append`/`proposal`
  class; non-read tools refuse while `KILL` is present; calls are audited by
  argument keys only). `core/mcp-registry.ts` discovers servers from client
  config paths. The console separately serves one per-turn authenticated MCP
  endpoint for chat seats (`core/verse/verse-mcp-types.ts`).

### Web console and API (`src/core/web/`)

`api.ts` is the REST API and mounts the console routes from
`core/verse/verse-api.ts`; `server.ts` is the loopback server with separate read
and mutation capabilities; `control.ts` holds the control endpoints (pause,
resume, approve, reject).

Static assets and a content-free `GET /api/health` liveness projection are the
only public surfaces. Every proprietary GET and SSE request is authenticated
before route dispatch, so newly added API reads inherit the boundary by
default. `POST /api/session` requires the per-process read token and creates a
15-minute HttpOnly, SameSite=Strict ticket scoped to `GET /api/*`. Since a
browser cookie is shared by every port on one host, the signed ticket contains
a digest binding to a browser-generated 256-bit client proof stored in
origin-scoped `sessionStorage`. Cookie-authenticated fetches must supply the
exact bounded proof header. EventSource cannot set headers, so `/api/events`
accepts exactly one `client` query value and rejects duplicate or unknown query
parameters. That query value is not bearer authority: it works only with the
matching HttpOnly ticket, contains no read or mutation token, and is protected
from referrer disclosure by `Referrer-Policy: no-referrer`.

The ticket is signed with the current read token, making restart/token rotation
an immediate revocation mechanism. Mutations do not accept tickets or client
proofs and retain their explicit enablement plus an independent raw-header
token. The React console at `/next/` discards the raw read token after its session
exchange; only the non-authority client proof is stored in `sessionStorage`.
Cookie plus proof survives reload until ticket expiry, when the user must supply
the read token again. An explicitly unlocked mutation token is held only in module
memory with a 20-minute idle expiry; **Lock** clears it immediately.

The separately labelled legacy dashboard at `/` retains its raw read token in tab
`sessionStorage` for session renewal and prompts independently for mutation
authority. Do not apply that legacy storage contract to `/next/`. Ticket expiry
does not revoke the process's raw read token; server restart does. Scoped
Universe and resource consoles use their own server instances and authority
surfaces, as documented in their operator guides.

The loopback server intentionally speaks HTTP, so its browser cookie cannot use
the `Secure` attribute. No forwarded-protocol header is trusted and no CORS
credential path is enabled; a future TLS/reverse-proxy mode must establish a
trusted transport boundary before changing that behavior.

---

## The `~/.ashlr/` home layout

The general Phantom defaults to `~/.ashlr/` (resolved at runtime, never a hardcoded
personal path). It is not the only supported state root. Universe can select an
explicit `--root`; Resource Pools use an explicit ledger root and private pool,
binding and observation files; managed packages use a separate `--store`.
Keep these stores distinct from source worktrees and from each other. A
foreground resource console can write its owned queue and ledger through
authenticated control requests; it is not a read-only CLI-owned store.

```
~/.ashlr/
├── config.json          # AshlrConfig (validated against schema/config.schema.json)
├── index.json           # AshlrIndex — scanned desktop index
├── KILL                 # Kill-switch — present = fleet halted
├── runs/
│   └── <id>.json        # RunState, one file per run (atomic write-then-rename, resumable)
├── swarms/
│   └── <id>.json        # SwarmState, one file per swarm
├── inbox/
│   └── <id>.json        # InboxProposal — proposal lifecycle records
├── goals/
│   └── <id>.json        # Goal + milestone state
├── genome/
│   └── hub.jsonl        # Append-only hub memory store
├── foundry/
│   └── provenance.key   # HMAC signing key (0600, per-machine, never transmitted)
├── audit/
│   └── <YYYY-MM-DD>.jsonl # Append-only sandbox/autonomy audit trail
├── scorecard-history/
│   └── <YYYY-MM>.jsonl # POSIX-only observational scorecard snapshots
└── manager/
    └── <ts>.json        # Manager judge scorecards
```

Scorecard history is deliberately non-authoritative. On POSIX, each append or
read runs in a bounded one-shot helper whose validated current working
directory begins at the private state root. It enters `scorecard-history` by
one relative component, pins that directory as its working directory, and then
uses only single-component relative names with `O_NOFOLLOW` for enumeration and
child-file I/O. Successful appends fsync the file and fsync newly-created
directory or partition entries. Node does not expose an equivalent
directory-handle-relative primitive on Windows, so Windows performs no
scorecard-history writes and reports the source as degraded with
`unsupported-platform`; there is no absolute-path fallback.

External paths Phantom reads but never writes:
- `~/.claude/projects/**/*.jsonl` — Claude Code session usage metadata (token counts, model, timestamp; never message content)
- `~/.claude.json`, `~/.claude/settings.json`, `~/.mcp.json`, `~/.ashlrcode/settings.json` and the other paths in `src/core/mcp-registry.ts` — MCP server discovery
- `<repo>/.ashlrcode/genome/` — per-project genomes (aggregated at recall time)

---

## How a command flows

### `ashlr inbox approve <id>` (explicit operator action)

1. `cmdInboxApprove` (`src/cli/inbox.ts`) resolves the proposal and checks its state;
   partial review evidence cannot be applied.
2. The operator confirms the displayed proposal kind and exact target. Non-TTY
   invocation requires `--yes`, which records caller intent, not authenticated
   human identity.
3. The proposal becomes approved, then `applyProposal` checks its mutation locks,
   enrollment and kill switch before any effect.
4. A `patch` proposal is applied through an isolated worktree to a new local
   `ashlr/proposal/<id>` branch, leaving the user's current branch/index/tree
   untouched. Other proposal kinds have their own explicitly displayed and gated
   effects; approval is not inherently a local-only action for every kind.
5. The result records success or failure. Patch approval does not automatically
   push or merge the default branch; protected submission and auto-merge are
   separate entrypoints and authority paths.

---

## Design invariants

- **Local-first.** Network effects belong to explicitly selected command/provider paths. The scoped Universe evaluator denies network; configured local-model generation and native workers have different documented transports. There is no one flag that authorizes every subsystem.
- **Privacy.** Usage rollups read only token metadata from Claude transcripts — never message content. The Phantom Secrets integration (`src/core/phantom.ts`) is read-only (names/status, never values).
- **Preserve evidence.** Append-only logs retain events and provenance; mutable queue, proposal and selection records use their owning subsystem's persistence contract. Do not confuse a current-state record with immutable history.
- **Fault tolerance.** Scans, probes, and gateway server starts degrade gracefully — one failure never crashes the whole operation.
- **Portability.** All home paths resolve from `os.homedir()`; no personal absolute paths in source.
- **Explicit dependency boundary.** The package's declared and bundled dependencies must match its verified inventory; reuse existing utilities before changing that contract.

---
