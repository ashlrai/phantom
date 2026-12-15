<a id="ashlr-documentation"></a>

<a id="ashlrverse-documentation"></a>

# Phantom documentation

Phantom is an open-source workbench for running coding agents, coordinating a fleet, and reviewing their work. Start with one local session, then add fleet operation and more computers as needed.

**Mission:** chasing open-source RSI (recursive self-improvement). Phantom and its companion tools aim to form a fully autonomous, code-first, agent-native software factory. Agents pick work, open pull requests, merge them and ship releases through the sanctioned workflow; the human owner acts as a passive board member, needed only for passwords, 2FA, device approvals and payments. See [the mission](https://github.com/ashlrai/phantom/blob/master/README.md#mission), [how agents work on Phantom](https://github.com/ashlrai/phantom/blob/master/README.md#how-agents-work-on-phantom) and the [agent constitution](https://github.com/ashlrai/phantom/blob/master/AGENTS.md).

**Ecosystem:** Phantom is the hub. Separately installed companions add secrets (phantom-secrets), token-efficient agent tools (ashlr-plugin), identity scoping (Locus), vocabulary (lexicon), Markdown review (ashlr-md) and backend provisioning (ashlr-stack). See [companion setup](COMPANIONS.md) and the [ecosystem map](https://github.com/ashlrai/phantom/blob/master/docs/ECOSYSTEM-MAP.md).

| Start here | What you will do |
| --- | --- |
| [Quickstart](QUICKSTART.md#open-verse) | Install the CLI, open the console and check one resource. |
| [First useful turn](QUICKSTART.md#make-your-first-useful-turn) | Ask an agent for a small change and review the diff. |
| [Run the fleet from Phantom](https://github.com/ashlrai/phantom/blob/master/docs/RUN-THE-FLEET.md) | Read Home, find work, steer a job and check Autonomy. |
| [Fleet guide](AUTOMATIC-OUTCOMES.md#work-for-me) | Save an outcome and understand resident setup. |
| [Add a computer](https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md) | Join a node with its own sign-in and owner scope. |
| [Agent network](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-NETWORK.md) | Understand participants, coordination and channel boundaries. |

The canonical package is `@ashlr/phantom`; `phm` and compatible `ashlr` commands use the same runtime. Historical Ashlr Verse and Universe names remain in research and compatibility guides. See [product naming](PHANTOM-BRAND.md). The [North Star](NORTH-STAR.md) describes a target, not deployed capability.

## Agents, start here

Agents are first-class users. Install, read the command list as JSON, then register the MCP gateway. Follow [Use Phantom from an agent](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-MCP-CLI.md) verbatim. Short index: [llms.txt](https://github.com/ashlrai/phantom/blob/master/docs/llms.txt). Copy-paste reference: [llms-full.txt](https://github.com/ashlrai/phantom/blob/master/docs/llms-full.txt).

```sh
npm install -g @ashlr/phantom
phm docs --agent --json
phm mcp list --json
phm wire status --json
```

A zero exit code is not a merge and not permission to spend. `phm docs --agent --json` from the installed binary wins if this page is older.

## Humans, start here

| Your task | Canonical guide |
|-----------|-----------------|
| Send feedback and follow community triage | [Community feedback loop](https://github.com/ashlrai/phantom/blob/master/docs/COMMUNITY.md) |
| Plan bounded cross-provider child agents | [Subagents](https://github.com/ashlrai/phantom/blob/master/docs/SUBAGENTS.md) |
| Discover an experimental Phantom peer API and generate a typed client | [Phantom peer discovery](https://github.com/ashlrai/phantom/blob/master/docs/PHANTOM-DISCOVERY.md) |
| Install, open the console, and make a first turn | [Quickstart](QUICKSTART.md) |
| Get short answers on cost, supported agents, data, contributing and help | [FAQ](https://github.com/ashlrai/phantom/blob/master/docs/FAQ.md) |
| Learn the fleet vocabulary: job, lane, tier, worker, bridge PR, Merge Gate | [Glossary](https://github.com/ashlrai/phantom/blob/master/docs/GLOSSARY.md) |
| Install, connect MCP, upgrade, and uninstall | [Self-hosting](SELF-HOSTING.md) |
| Install a tool and its project MCP server with one command | [Tool installer](https://github.com/ashlrai/phantom/blob/master/docs/INSTALL-TOOLS.md) |
| Install on macOS, Linux or Windows and understand platform limits | [Platform installation](https://github.com/ashlrai/phantom/blob/master/docs/CROSS-PLATFORM.md) |
| Use the console | [Phantom user guide](VERSE.md) |
| Turn a screen-level request into an agent pull request | [Prompt-to-PR](https://github.com/ashlrai/phantom/blob/master/docs/PROMPT-TO-PR.md) |
| Publish local reports and browse their pages | [Report pages — source guide](https://github.com/ashlrai/phantom/blob/master/docs/PAGES.md) |
| Work in a floating personal agent window | [Owner Assist](https://github.com/ashlrai/phantom/blob/master/docs/OWNER-ASSIST.md) |
| See what each fleet lane runs on and is best at | [Fleet lanes](lanes.md) |
| Choose chat or fleet work | [Automatic work](AUTOMATIC-OUTCOMES.md) |

Synthetic integration checks: [Chain verification](https://github.com/ashlrai/phantom/blob/master/docs/CHAIN-VERIFY.md).

## All tasks

Host operation: [Drive and host bridge](https://github.com/ashlrai/phantom/blob/master/docs/DRIVE.md), [driver recovery and planned cutover](https://github.com/ashlrai/phantom/blob/master/docs/DRIVER.md), [second computer options](https://github.com/ashlrai/phantom/blob/master/docs/SECOND-COMPUTER-OPTIONS.md). Company notes: [Company context](https://github.com/ashlrai/phantom/blob/master/docs/COMPANY-CONTEXT.md).

Grok Bot routine integration: [Grok Bot resource lane](https://github.com/ashlrai/phantom/blob/master/docs/grokbot-lane.md).

| Your task | Canonical guide |
|-----------|-----------------|
| Read provider-neutral bot metadata, dry-run plans and route explanations | [Phantom Bots](https://github.com/ashlrai/phantom/blob/master/docs/BOTS.md) |
| Manage external bot seats: unified roster, quota-driven draining and write-ahead handoffs | [External bot seats](https://github.com/ashlrai/phantom/blob/master/docs/BOT-SEATS.md) |
| See which subscriptions give included model capacity and which Google seat reaches Gemini 4 Neon | [Subscription capacity](https://github.com/ashlrai/phantom/blob/master/docs/SUBSCRIPTION-CAPACITY.md) |
| Refresh the router catalog with discovery, review-only patches and weekly scheduling | [Router catalog refresh](https://github.com/ashlrai/phantom/blob/master/docs/ROUTER-CATALOG.md) |
| Resolve append-union PR conflicts with dry-run proof, verified merge bundles and sanctioned publish plans | [Append-union PR conflict resolver](https://github.com/ashlrai/phantom/blob/master/docs/PR-CONFLICT-RESOLVER.md) |
| Group CI failures read-only and plan guarded fixes or updates | [CI baseline analyzer](https://github.com/ashlrai/phantom/blob/master/docs/CI-BASELINE.md) |
| Run tests for changed files | [Test changed files](https://github.com/ashlrai/phantom/blob/master/docs/TEST-CHANGED.md) |
| Use organization, personal, Phantom hero, and social artwork | [Brand media kit](https://github.com/ashlrai/phantom/blob/master/docs/brand/README.md) |
| Review the proposed risk-based CI path and savings model | [Frictionless merge path](https://github.com/ashlrai/phantom/blob/master/docs/ci/FRICTIONLESS-PATH.md) |
| Replay CI test feedback and order failures first | [CI test feedback](https://github.com/ashlrai/phantom/blob/master/docs/CI-TEST-FEEDBACK.md) |
| Inspect changed-file and test dependency relationships | [PR impact map](https://github.com/ashlrai/phantom/blob/master/docs/CI-IMPACT-MAP.md) |
| Review agent-native CI, risk selection and post-merge metrics | [CI rightsizing proposal](https://github.com/ashlrai/phantom/blob/master/docs/strategy/CI-RIGHTSIZING.md) |
| Measure fleet outcomes and review weekly policy suggestions | [Fleet outcome metrics](https://github.com/ashlrai/phantom/blob/master/docs/contracts/CONTRACT-FLEET-OUTCOME-METRICS.md) |
| Explain empty jobs | [Empty jobs](https://github.com/ashlrai/phantom/blob/master/docs/EMPTY-JOBS.md) |
| Check fleet health, starting with doctor | [Fleet health](https://github.com/ashlrai/phantom/blob/master/docs/fleet-health.md) |
| Inspect fleet graphs, agent routes and advisory specialist assignments | [Fleet coordination](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-COORDINATION.md) |
| Assign repository owner roles and preview orphan PRs and ready jobs | [Repository owners](REPO-OWNERS.md) |
| Review branch cleanup candidates, tags and front-door gaps across public repositories | [Public repository hygiene](https://github.com/ashlrai/phantom/blob/master/docs/OSS-REPO-HYGIENE.md) |
| Read fleet observations through a standalone MCP server | [Fleet MCP onramp](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MCP-ONRAMP.md) |
| Inspect iMessage intake, teammate tasks and acknowledgement evidence | [iMessage](https://github.com/ashlrai/phantom/blob/master/docs/IMESSAGE.md#fleet-teammate-tasks-and-evidence) |
| Drive and watch the fleet from any agent or script | [Fleet API](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-API.md) |
| Move ops-side fleet machinery into the repo deploy pipeline | [Machinery-as-code migration](https://github.com/ashlrai/phantom/blob/master/docs/MACHINERY-MIGRATION.md) |
| Review merged Mac changes before updating live pins | [Security re-pin queue](https://github.com/ashlrai/phantom/blob/master/docs/SECURITY-REPIN-QUEUE.md) |
| Set up or compare machines with a shared software and agent profile | [Fleet profile](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-PROFILE.md) |
| Trace fleet state, ownership, failure modes and cleanup evidence | [Fleet state map](https://github.com/ashlrai/phantom/blob/master/STATE-MAP.md) |
| Inspect stage percentiles, queue wait and CI time in Grafana | [Cycle dashboard contract](https://github.com/ashlrai/phantom/blob/master/docs/observability/README.md) |
| Read roster, sensor headroom, pull headlines, bottlenecks, and human steps | [Human observe](https://github.com/ashlrai/phantom/blob/master/docs/OBSERVE.md) (`phm observe --json`) |
| Read the scheduler world model | [World model](https://github.com/ashlrai/phantom/blob/master/docs/WORLD.md) (`phm world --json`) |
| Read the Growth chart series | [Growth charts](https://github.com/ashlrai/phantom/blob/master/docs/GROWTH.md) (`phm growth --json`) |
| Triage mail and hold sends for the owner | [Comms agent](https://github.com/ashlrai/phantom/blob/master/docs/COMMS-AGENT.md) (`phm comms-agent status --json`) |
| Read one owner thread across desktop, Telegram, email, iMessage and Slack | [Owner thread](https://github.com/ashlrai/phantom/blob/master/docs/OWNER-THREAD.md) (`phm comms thread --json`) |
| Operate Codex, Claude, Devin, Grok and Cursor apps from Phantom | [Agent app adapters](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-APPS.md) (`phm agents apps --json`) |
| Resume a multi-turn agent session | [Agent sessions](https://github.com/ashlrai/phantom/blob/master/docs/SESSIONS.md) (`phm sessions`) |
| Model session batching, sub-agent fan-out, warm retention and swarm work generation | [Session economics — advisory design](https://github.com/ashlrai/phantom/blob/master/docs/strategy/SESSION-ECON.md) |
| Quarantine a flaky test only with a tracked, expiring ledger row | [Quarantine ledger](https://github.com/ashlrai/phantom/blob/master/docs/QUARANTINE-LEDGER.md) |
| See real candidates, rejection and parent-linked improvement without model credentials | [Executable demo](DEMO.md) |
| Understand the objective and how progress is measured | [Phantom North Star](NORTH-STAR.md) |
| Read the historical four-pillar assistant vision | [Original Phantom vision](https://github.com/ashlrai/phantom/blob/master/docs/VISION.md) |
| See the six irreducible core parts and what is a plugin | [Core spec](https://github.com/ashlrai/phantom/blob/master/docs/CORE-SPEC.md) |
| Route future work toward the optimized organization architecture | [Phantom end-state architecture](https://github.com/ashlrai/phantom/blob/master/docs/strategy/ENDSTATE.md) |
| Map org repository ownership, leverage and proposed cross-repo work | [Org repository map](https://github.com/ashlrai/phantom/blob/master/docs/strategy/ORG-REPO-MAP.md) |
| Plan the chat-first assistant delivery sequence | [Chat-first child jobs](https://github.com/ashlrai/phantom/blob/master/docs/plans/CHAT-FIRST-NORTH-STAR.md) |
| Separate tested firm machinery from remaining activation and integration work | [Autonomy gap map](AUTONOMY-GAP.md) |
| Exercise signed graph execution and a deliberately lying candidate | [Firm graph fixture](FIRM-DEMO.md) |
| Compare an enrolled planner/worker split against a frontier estimate | [Resource-pool swarm pilot](https://github.com/ashlrai/phantom/blob/master/docs/SWARM-PILOT.md) |
| Connect autonomy research to engineering acceptance | [Autonomy engineering brief](UNIVERSE-AUTONOMY-RESEARCH.md) |
| Compare recent factory, merge, and feedback research and pick measurable fleet jobs | [November 2026 frontier scan](https://github.com/ashlrai/phantom/blob/master/docs/research/2026-11-frontier-scan.md) |
| Configure offline daily research queue restocking | [Research topics and restock contract](https://github.com/ashlrai/phantom/blob/master/docs/research/TOPICS.md) |
| Generate daily frontier direction and track ideation outcomes | [Standing ideation loop](https://github.com/ashlrai/phantom/blob/master/docs/IDEATION.md) |
| Turn research digests into scored, gated job proposals | [Research loop](https://github.com/ashlrai/phantom/blob/master/docs/RESEARCH-LOOP.md) |
| Gate reviewed regression-test supply batches into the queue | [Test supply](https://github.com/ashlrai/phantom/blob/master/docs/TEST-SUPPLY.md) |
| Turn feedback into bounded fix jobs and read the morning review queue | [Feedback pipeline contract](https://github.com/ashlrai/phantom/blob/master/docs/contracts/CONTRACT-RQ-GROK-FEEDBACKLOOP-1.md) |
| Evaluate swarm coordination and recursive self-improvement experiments | [Agent swarms and RSI research](https://github.com/ashlrai/phantom/blob/master/docs/research/agent-swarms-rsi.md) |
| Compare Phantom with current agent platforms using measurable acceptance gates | [Competitive acceptance](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-COMPETITIVE-ACCEPTANCE.md) |
| Connect a resource and make a first useful turn | [Quickstart](QUICKSTART.md) |
| Audit fleet manifest, tag, release, registry and website versions with public reads | [Version audit](https://github.com/ashlrai/phantom/blob/master/docs/VERSION-AUDIT.md) |
| Install Phantom locally, connect agents over MCP, upgrade and uninstall | [Self-hosting](SELF-HOSTING.md) |
| Install companion tools separately and distinguish CLI inventory from MCP setup | [Companion setup and inspection](COMPANIONS.md) |
| Choose chat or fleet work, understand routing and inspect results | [Automatic work](AUTOMATIC-OUTCOMES.md) |
| Compare router predictions with recorded outcomes | [Router calibration](https://github.com/ashlrai/phantom/blob/master/docs/router/calibration.md) |
| Replay policies over frozen router lines with known outcomes | [Router eval harness](https://github.com/ashlrai/phantom/blob/master/docs/router/eval.md) |
| Propose bounded route weights from recorded job outcomes | [Outcome-driven router tuning](https://github.com/ashlrai/phantom/blob/master/docs/router/tune.md) |
| Measure lane/model reliability across N clean-worktree trials and feed routing | [pass^k offline eval suite](https://github.com/ashlrai/phantom/blob/master/docs/EVAL-PASSK.md) |
| Navigate source entry points, subsystems and contracts | [Code map (source guide)](https://github.com/ashlrai/phantom/blob/master/docs/CODEMAP.md) |
| Query a commit-pinned map of modules, imports, and symbols | [System map](https://github.com/ashlrai/phantom/blob/master/docs/SYSTEM-MAP.md) |
| A/B test prompt variants per job class and promote only significant winners | [Prompt-variant A/B eval](https://github.com/ashlrai/phantom/blob/master/docs/router/prompt-ab.md) |
| Use the one-ask scope preflight in code | [One-ask intake boundary — source guide](https://github.com/ashlrai/phantom/blob/master/docs/ONE-ASK-INTAKE.md) |
| Understand the current components and their boundaries | [Architecture](ARCHITECTURE.md#current-runtime-map) |
| Follow source responsibilities, flows and extension points | [Architecture knowledge map](https://github.com/ashlrai/phantom/blob/master/docs/ARCHITECTURE-KNOWLEDGE.md) |
| Review documentation inventory and audit coverage | [Documentation audit](https://github.com/ashlrai/phantom/blob/master/docs/DOCUMENTATION-AUDIT.md) |
| Read the enrolled knowledge graph through a loopback-only HTTP API | [Graph HTTP API](https://github.com/ashlrai/phantom/blob/master/docs/GRAPH-HTTP.md) |
| Look up a command, flag or topic the CLI itself prints | [CLI reference (generated, source guide)](https://github.com/ashlrai/phantom/blob/master/docs/cli.md) |
| Configure experiments, campaigns, portfolios and artifact delivery | [Universe operator guide](ASHLR-UNIVERSE.md) |
| Record manual fleet usage and inspect burn pacing | [Fleet Usage Pacing](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-USAGE-PACING.md) |
| Inspect station/pool queue rates, wait, WIP and Little’s law drift | [Queue statistics](https://github.com/ashlrai/phantom/blob/master/docs/QUEUE-STATS.md) |
| Manage a local job queue and import router snapshots | [Job queue](https://github.com/ashlrai/phantom/blob/master/docs/QUEUE.md) |
| See a job's per-model-call tokens and cost in the console or CLI | [Job cost breakdown](https://github.com/ashlrai/phantom/blob/master/docs/JOB-COST.md) |
| Review the default-off Mac memory pressure policy | [Memguard rules](https://github.com/ashlrai/phantom/blob/master/docs/MEMGUARD-RULES.md) |
| Plan a persistent Linux node with local capacity limits and cloud cost estimates | [Node VM design](https://github.com/ashlrai/phantom/blob/master/docs/NODES-SANDBOX-VM.md) |
| Configure native/local workers, quotas, the foreground queue and fleet map | [Resource Pools](RESOURCE-POOLS.md) |
| Read pool balances into state/pools-balance.json for the router | [Pool balances](https://github.com/ashlrai/phantom/blob/master/docs/POOLS-BALANCE.md) |
| Review EOS partner-credit inventory, costs and proposed fleet wiring | [StackSync EOS capacity plan](https://github.com/ashlrai/phantom/blob/master/docs/strategy/STACKSYNC.md) |
| Sample local machine resources | [Machine telemetry](MACHINE-TELEMETRY.md) |
| Review a pool's PR with another model on another pool, and decide auto-merge at the exact head SHA | [Cross-model review](https://github.com/ashlrai/phantom/blob/master/docs/CROSS-REVIEW.md) |
| Install, join, verify, run a job, and leave a node | [Add a computer in 60 seconds](https://github.com/ashlrai/phantom/blob/master/docs/add-a-computer.md) |
| Join computers as nodes with caps, owner-scoped jobs and fenced leases | [Node router](https://github.com/ashlrai/phantom/blob/master/docs/NODE-ROUTER.md) |
| Give any agent one routed model call through the loopback endpoint or `phm run --model auto` | [Router gateway](https://github.com/ashlrai/phantom/blob/master/docs/ROUTER-GATEWAY.md) |
| Route a bounded read-only slice to the 8 GB muse node | [Muse light routing](https://github.com/ashlrai/phantom/blob/master/docs/nodes/MUSE.md) |
| Serve a measured local model on 8/16 GB Macs as `omlx` pool lanes | [oMLX on the small Macs](https://github.com/ashlrai/phantom/blob/master/docs/OMLX-SMALL-MACS.md) |
| Explore the proposed path from personal nodes to shared compute | [Node scale path](https://github.com/ashlrai/phantom/blob/master/docs/architecture/scale-path.md) |
| See the skills learned from merged PRs | [Learned skills](https://github.com/ashlrai/phantom/blob/master/docs/SKILLS.md) |
| Choose where drive workers and remote pools run | [Drive node options](https://github.com/ashlrai/phantom/blob/master/docs/NODES.md) |
| Understand macOS CLI launch holds and memory recovery thresholds | [Host headroom](https://github.com/ashlrai/phantom/blob/master/docs/HOST-HEADROOM.md) |
| Install or roll back an exact trusted local package | [Pinned runtime](ASHLR-UNIVERSE.md#install-a-pinned-local-runtime) |
| Implement sandbox inbox/reply transport for Codex or Claude | [Mailbox engine adapters](https://github.com/ashlrai/phantom/blob/master/docs/MAILBOX-ENGINE.md) |
| Change code and verify it locally | [Contributing — source guide](https://github.com/ashlrai/phantom/blob/master/CONTRIBUTING.md) |
| Open a first pull request with a coding agent, from fork to auto-merge | [Contribute with an agent](https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md) |
| Queue Mac bridge builds and tests within a shared memory budget | [Memory admission — source guide](https://github.com/ashlrai/phantom/blob/master/scripts/mac-bridge/MEMORY.md) |
| Bound Mac bridge disk growth and clean published worktrees | [Mac bridge disk lifecycle](https://github.com/ashlrai/phantom/blob/master/docs/BRIDGE-WORKTREES.md) |
| Preview or remove finished job worktrees | [Worktree prune](https://github.com/ashlrai/phantom/blob/master/docs/WORKTREE-PRUNE.md) |
| Reclaim rebuildable disk bytes by class, or install the daily maintenance job | [Standing disk maintenance](DISK-MAINT.md) |
| Compare documented commands, configuration and versions with source | [Documentation drift checker](https://github.com/ashlrai/phantom/blob/master/docs/DOCS-DRIFT.md) |
| Act on Eng Ops incident files for a stuck release, a launchd loop, a stalled lane, or outside load | [Autofix](https://github.com/ashlrai/phantom/blob/master/docs/AUTOFIX.md) |
| Build release evidence and distinguish distribution from activation | [Releasing — source guide](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING.md) |
| Understand the signed desktop updater feed and its published-state verification | [Desktop update channel](https://github.com/ashlrai/phantom/blob/master/docs/DESKTOP-UPDATE-CHANNEL.md) |
| Change the desktop sidebar mark, theme, accent, or density from Settings or the CLI | [Customize Phantom Desktop](https://github.com/ashlrai/phantom/blob/master/docs/APPEARANCE.md) |
| Inspect release dependencies and unresolved publisher ownership across repositories | [Ecosystem release planning](https://github.com/ashlrai/phantom/blob/master/docs/ECOSYSTEM-RELEASE-CONTRACTS.md) |
| Diagnose daemon liveness and prepare the protected Mac revival handoff | [Daemon revival source guide](https://github.com/ashlrai/phantom/blob/master/docs/DAEMON-REVIVE.md) |
| Read the resident tick's bounded phases, outcomes and per-stage errors | [Daemon tick phases](https://github.com/ashlrai/phantom/blob/master/docs/daemon-tick-phases.md) |
| Run agents in Phantom against your accounts and a local model | [Local fleet](https://github.com/ashlrai/phantom/blob/master/docs/LOCAL-FLEET.md) |
| Inspect managed OpenAI Agents sessions through the read-only CLI | [OpenAI Agents integration](OPENAI-AGENTS-INTEGRATION.md) |
| Understand supported Dots companion workflows and the plugin-event integration path | [Dots companion](DOTS-COMPANION.md) |
| Compose scoped, dated evidence with the pure source memory kernel | [Memory foundation](MEMORY-FOUNDATION.md) |
| Run bounded synthetic memory evaluations without model credentials | [Offline memory evaluation](MEMORY-EVALUATION.md) |
| Save evidence-linked agent checkpoints and compare context retention offline | [Agent checkpoints (source)](https://github.com/ashlrai/phantom/blob/master/docs/CHECKPOINTS.md) |
| Compare the sanctioned programmatic interfaces of Grok Bot, OpenAI dots and Meta Muse before building peer adapters | [Peer interfaces research](https://github.com/ashlrai/phantom/blob/master/docs/PEERS-INTERFACES.md) |
| Apply durable sessions, steering, tool discovery and context ideas to the existing harness | [Agent harness evolution](AGENT-HARNESS-EVOLUTION.md) |
| Send an operator message or prepare a node hand-off | [Steer the leaders](https://github.com/ashlrai/phantom/blob/master/docs/APP-STEER.md) |
| Review graph registry, addressed bus and routing child jobs with dispatch blockers | [Graph and bus implementation backlog](https://github.com/ashlrai/phantom/blob/master/workplans/2026-10-26-graphbus/README.md) |
| Choose goal and Leader preferences, inspect review evidence, and run or compare local benchmarks | [Operator preferences and evidence](AGENT-HARNESS-EVOLUTION.md#operator-goal-and-leader-preferences) |
| Estimate lane idle capacity and identify long-running jobs | [Idle allowance](https://github.com/ashlrai/phantom/blob/master/docs/IDLE-ALLOWANCE.md) |
| Inspect recorded producer outcomes and their deterministic learning path | [Execution feedback](EXECUTION-FEEDBACK.md) |
| Review the fleet queueing-network model and its proposed child-job backlog | [Queueing-network plan](https://github.com/ashlrai/phantom/blob/master/workplans/2026-10-26-queue-network/README.md) |
| Ingest local queue snapshots into lane and tier merge metrics and advisory priors | [Local router metrics feed — source guide](https://github.com/ashlrai/phantom/blob/master/docs/METRICS-ROUTER-FEED.md) |
| Score landed impact and exploration from local PR and queue evidence | [Impact metrics](IMPACT-METRICS.md) |
| Read bridge PR merge, release ancestry and exact npm or crates.io publication | [Bridge production metrics](PRODUCTION-METRICS.md) (`phm metrics prod --json`) |
| Read current and historical account usage, credit units, captured dollar balances and cloud estimates | [Resource evidence](RESOURCE-EVIDENCE.md) |
| Refresh standalone advertised model metadata through Phantom Secrets | [Model capability cache](https://github.com/ashlrai/phantom/blob/master/docs/MODELCAPS.md) |
| Read real repository adoption signals | [Repository signals](SIGNALS.md) |
| Record operations usage only on bridge events and inspect burn estimates and Grok cut signals | [Usage signals source guide](https://github.com/ashlrai/phantom/blob/master/docs/USAGE-SIGNALS.md) |
| Record Grok Ultra points and inspect burn and projected runway | [Grok Ultra runway](https://github.com/ashlrai/phantom/blob/master/docs/GROK-ULTRA-RUNWAY.md) |
| Read tokens per merged PR and merged PRs per dollar from local hop events | [Hop efficiency insights — source guide](https://github.com/ashlrai/phantom/blob/master/docs/observability/README.md) |
| Distinguish reported run tokens from estimates, reservations and unknown totals | [Run token totals — source guide](https://github.com/ashlrai/phantom/blob/master/docs/RUN-TOKEN-PROVENANCE.md) |
| Roll up coding pool tokens and cost by task class and merged PR | [Router cost feed — source guide](https://github.com/ashlrai/phantom/blob/master/docs/router/README.md) |
| Compare fleet supervision, shared provider quotas, evidence handoffs and outcome learning | [Fleet architecture research — source study](https://github.com/ashlrai/phantom/blob/master/docs/strategy/RESEARCH-FLEET.md) |
| Evaluate speculative reads, bounded parallelism and evidence-backed memory | [Research and offline experiment protocol](https://github.com/ashlrai/phantom/blob/master/docs/research/speculative-parallel-memory.md) |
| Decide whether to give one agent the whole context window or four a quarter each | [Plan deep, execute wide](https://github.com/ashlrai/phantom/blob/master/docs/LOCAL-CONTEXT-STRATEGY.md) |
| Finalize and publish original qualified release artifacts locally | [Releasing locally](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING-LOCALLY.md) |
| See what multi-folder workspaces, GitHub and MCP management still need | [Workspaces build contract](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-WORKSPACES.md) |
| Read a Phantom chat's context meter, choose standard or expansive context, and continue a long session in a fresh chat | [Context windows — source guide](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-CONTEXT.md) |
| Use the Phantom workbench: Command, Fleet, Growth and Lessons, Mind, Chat and its panel (terminal, browser, changes, sources, reasoning), the Needs-you and Resources drawers, the repo wiki, playbooks, automations, ⌘K, budget modes and account health | [Phantom user guide — source guide](https://github.com/ashlrai/phantom/blob/master/docs/VERSE.md) |
| Talk to the Leader from Phantom, Telegram or the CLI: directives, answers, approvals, briefs, founder mode | [The Leader — source guide](https://github.com/ashlrai/phantom/blob/master/docs/LEADER.md) |
| CEO endpoint, verified owner routing, model tiers, durable inbox/outbox and away digests | [Leader network](LEADER-NETWORK.md) |
| Hand work to Claude Code cloud sessions or Devin, and triage what they deliver | [Cloud lane — source guide](https://github.com/ashlrai/phantom/blob/master/docs/CLOUD.md) · [Devin — source guide](https://github.com/ashlrai/phantom/blob/master/docs/DEVIN.md) |
| Understand the standing authority design, and turn autonomy on under a grant that starts in shadow | [Standing authority — source guide](https://github.com/ashlrai/phantom/blob/master/docs/STANDING-AUTHORITY.md) · [Current activation state](AUTONOMY-GAP.md#current-activation-state-315) |
| Check repo enrollment, merge gates, release workflows and website deployment | [Ecosystem autonomy audit](https://github.com/ashlrai/phantom/blob/master/docs/ECOSYSTEM-AUTONOMY.md) |
| Find a Verse route family, its gates and wire shapes | [Verse build contract — source guide](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-CONTRACT-V1.md#v310-additive-contract--the-workbench-and-the-autonomy-console) |
| Score a built site or repo checkout for agent-facing readiness signals | [Agent readiness scorer (source)](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-READINESS.md) |
| Read or regenerate the cross-repo changelog and its JSON document | [Ecosystem changelog](ECOSYSTEM-CHANGELOG.md) |

The CLI's `universe help`, `resources pool --help` and `runtime help` describe
the command surface in the exact binary you are running. A source guide may
describe features not present in an older registry or desktop release.

The generated [CLI reference](https://github.com/ashlrai/phantom/blob/master/docs/CLI-REFERENCE.md)
records every registered usage, summary, flag and JSON example. Run `phm docs cli`
to regenerate it or `phm docs cli --check` to check for drift without writing.

## For coding agents

Command scores and the remaining agent gaps are in
[CLI agent readiness](CLI-AGENT-READINESS.md).

Start with the selected command registry from the binary you intend to use:

```sh
ashlr docs --agent --json
```

From a trusted, built source checkout, use `node bin/ashlr` in place of `ashlr`.
The registry returns command usage, descriptions, safety classifications and JSON
shape references. It is discovery metadata, not a complete schema or permission
to execute. Consult the selected command's help and the owning guide; do not
infer current provider readiness or mutation authority from a safety label.

For an already configured store, these commands inspect evidence without starting
campaigns or contacting model providers. Replace `ID`, `ABS_ROOT` and `ABS_RUNTIME`
with the assigned experiment/campaign ID and explicit private absolute paths;
keep the same root throughout a task.

| Question | Read-only command | Interpret the result |
| --- | --- | --- |
| What experiments and outcomes are recorded? | `ashlr universe status --root ABS_ROOT --json` | Check `sourceState`, run status and measured usage; unknown values are not zero. |
| What recovery state is recorded for this campaign? | `ashlr universe campaign check ID --root ABS_ROOT --json` | Check `sourceState`, `disposition` and `reasonCode`; this does not inspect current workers. |
| Is the explicit resource setup valid? | `ashlr universe resources check --resource-runtime ABS_RUNTIME --json` | Check `status`, worker eligibility and warnings; valid configuration is not authenticated account readiness. |
| Was a local artifact handoff recorded? | `ashlr universe deliveries ID --root ABS_ROOT --json` | Check `sourceState` and each receipt's `status`; `pending`, `unchanged` and `delivered` are different outcomes. |

A zero exit code alone does not mean work is ready, useful or delivered. For
example, campaign `check` returns zero for healthy held or terminal evidence.
Inspect the structured result and use each command's own exit-code contract.
Raw startup records and private JSON can contain tokens or paths; do not publish
them. The [demo exporter](DEMO.md#generate-a-shareable-evidence-graphic) is the
separate, allowlisted path for sharing the deterministic demo.

When execution is within your delegated scope, follow the existing
[experiment contract](ASHLR-UNIVERSE.md#the-experiment-contract),
[bounded campaign guide](ASHLR-UNIVERSE.md#continue-autonomously-with-a-bounded-campaign)
and [worker commissioning guide](RESOURCE-POOLS.md#commission-native-accounts-and-local-capacity).
For [supervised local delivery](ASHLR-UNIVERSE.md#deliver-supervised-campaign-results),
inspect both campaign and delivery outcomes and reconcile receipts before retrying.
A local branch is not a merge, release or production acceptance. Keep scope,
resource reserves and acceptance criteria explicit; routine execution can proceed
within them without turning discovery or a passing trial into broader authority.

For an opt-in versioned source installation, see [versioned self-swap](https://github.com/ashlrai/phantom/blob/master/docs/SELF-SWAP.md) (source).

To set up and operate Phantom from a cold start, see the [agent operations guide](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-OPERATIONS.md) (source).

For the public-source review of contributor instructions across the seven repos, see the [AGENTS.md audit](https://github.com/ashlrai/phantom/blob/master/docs/AGENTS-MD-AUDIT.md) (source).

## What the evidence means

- **Implemented** means the code path exists; **verified** names the tests that ran.
- **Packaged** identifies exact built bytes; **published** identifies their distribution.
- **Commissioned** means a specific provider/runtime was configured and exercised.
- **Accepted engineering value** requires useful artifact-level acceptance, not
  process completion, token consumption, dashboard activity or a benchmark alone.

Universe evaluates candidates and retains evidence. Resource Pools manage explicit
worker capacity and execution receipts. These paths are not yet automatically
connected into an unattended subscription-backed product factory. Keep their
roots, budgets and acceptance evidence explicit.

## Deeper design and history

The [recursive self-improvement and open fleet strategy](https://github.com/ashlrai/phantom/blob/master/docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md)
proposes verified improvement experiments and a public-work-only contributor fleet.

The [30-day fleet strategy](https://github.com/ashlrai/phantom/blob/master/docs/strategy/FLEET-30D.md)
ranks the delivery gaps, maps accountable roles to existing runtimes, and sets
acceptance targets for November 14 through December 13, 2026.

The [ecosystem design](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-NATIVE-ECOSYSTEM.md)
describes federation across independent products. [Mission OS](MISSION-OS.md)
documents mission contracts, and [runtime activation authority](RUNTIME_ACTIVATION_AUTHORITY.md)
records the separate resident-runtime boundary. The
[milestone index](https://github.com/ashlrai/phantom/blob/master/docs/MILESTONE-INDEX.md)
and [historical contracts](https://github.com/ashlrai/phantom/blob/master/docs/contracts/README.md)
are source references, not setup instructions or current release receipts.

Update the owning guide when behavior changes. Keep exact test counts, source
hashes, artifact digests, provider observations and rollback identities in dated
release or commissioning evidence instead of duplicating them throughout the
documentation. Use focused local checks while iterating, then follow the
canonical release guide for required hosted qualification and publication.

- [Local model inventory](https://github.com/ashlrai/phantom/blob/master/docs/MODEL-INVENTORY.md): opt-in Mac benchmarks, admission and fleet schema.

- [Routines](https://github.com/ashlrai/phantom/blob/master/docs/ROUTINES.md): UTC-cron YAML schedules with executor failover, learned local-first placement runs, and a portable provider placement registry.

## All documents

- [Agent network channels](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-NETWORK-CHANNELS.md)
- [Group chat rooms, topics, subscriptions, and presence](https://github.com/ashlrai/phantom/blob/master/docs/GROUP-CHAT.md)
- [Durable agent bus: read, write, envelope, and conventions](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-BUS.md)
- [Agent roster](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-ROSTER.md)
- [ASHLR Agentic Inference Fabric — Definitive Architecture Specification](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-INFERENCE-FABRIC.md)
- [Agent OS Doctrine](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-OS-DOCTRINE.md)
- [Agent OS Observation Sandbox V1](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-OS-OBSERVATION-SANDBOX-V1.md)
- [Agent toolchain: Phantom's own dev tools for agents working on Phantom](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TOOLCHAIN.md)
- [Agent class parity: tools, context and fleet visibility per lane, worker, teammate and desktop session](https://github.com/ashlrai/phantom/blob/master/docs/PARITY.md)
- [Agent-native Phantom quickstart](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-NATIVE-QUICKSTART.md)
- [Ambitious Fleet OS V1](https://github.com/ashlrai/phantom/blob/master/docs/ambitious-fleet-os-v1.md)
- [Ashlr Ecosystem Improvement Backlog](https://github.com/ashlrai/phantom/blob/master/docs/IMPROVEMENT-BACKLOG.md)
- [Ashlr Ecosystem Map](https://github.com/ashlrai/phantom/blob/master/docs/ECOSYSTEM-MAP.md)
- [Ashlr Foundry (v4) — the Autonomous Engineering Fleet (end-state spec)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-V4-FOUNDRY.md)
- [Ashlr Open Fleet (v5) — the Polyglot, Self-Improving, Conducted Fleet (end-state spec)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-V5-OPEN-FLEET.md)
- [Ashlr v3 — Local Engineering Weapon (end-state spec)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-V3-LOCAL-WEAPON.md)
- [Ashlr v3 — Team Command Center (end-state spec)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-V3-TEAM.md)
- [Ashlr — Reliability: failure modes & recovery](https://github.com/ashlrai/phantom/blob/master/docs/RELIABILITY.md)
- [Autonomy authority](AUTHORITY.md)
- [Autonomy setup](AUTONOMY-SETUP.md)
- [Bus threads and task board](https://github.com/ashlrai/phantom/blob/master/docs/BUS-THREADS.md)
- [CLI failure handling for agents](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-CLI-CONTRACTS.md)
- [Channel delivery contract](https://github.com/ashlrai/phantom/blob/master/docs/CHANNEL-DELIVERY-CONTRACT.md)
- [Channel guide](https://github.com/ashlrai/phantom/blob/master/docs/CHANNELS.md)
- [Choosing graph context](https://github.com/ashlrai/phantom/blob/master/docs/GRAPH-CONTEXT-CHOICES.md)
- [DIAGNOSIS: Why 23 Proposals Are Stuck Pending (Never Drain)](https://github.com/ashlrai/phantom/blob/master/docs/DIAGNOSIS-MERGE-DRAIN.md)
- [Dependency security policy](https://github.com/ashlrai/phantom/blob/master/docs/DEPENDENCY-SECURITY.md)
- [DeepWiki grounding: `.devin/wiki.json` config and the context fetch script](https://github.com/ashlrai/phantom/blob/master/docs/DEEPWIKI.md)
- [Duration-balanced Bun shards](https://github.com/ashlrai/phantom/blob/master/docs/BUN-SHARDS.md)
- [Elite agent efficiency roadmap](ELITE-AGENT-EFFICIENCY.md)
- [Execution Identity V1](https://github.com/ashlrai/phantom/blob/master/docs/EXECUTION-IDENTITY-V1.md)
- [Friction loop doctrine](https://github.com/ashlrai/phantom/blob/master/docs/doctrine/FRICTION-LOOP.md)
- [Constraints and guardrails ledger](https://github.com/ashlrai/phantom/blob/master/docs/strategy/CONSTRAINTS.md)
- [Fleet constraint audit: classification and follow-ups](https://github.com/ashlrai/phantom/blob/master/docs/CONSTRAINT-AUDIT.md)
- [Grok Bot beside Phantom](https://github.com/ashlrai/phantom/blob/master/docs/GROK-BOT-COMPANION.md)
- [Harness digest contribution format](https://github.com/ashlrai/phantom/blob/master/docs/HARNESS-DIGEST-FORMAT.md)
- [Historical release and operator reference](https://github.com/ashlrai/phantom/blob/master/docs/RELEASING-HISTORICAL.md)
- [Hosting channel input](https://github.com/ashlrai/phantom/blob/master/docs/CHANNEL-HOST.md)
- [Living End-State portfolio shadow](https://github.com/ashlrai/phantom/blob/master/docs/LIVING-END-STATE.md)
- [Local inference with Phantom](https://github.com/ashlrai/phantom/blob/master/docs/LOCAL-INFERENCE.md)
- [Local proactive-agent coordination](PROACTIVE-COORDINATION.md)
- [Locality is not the same claim as spend](https://github.com/ashlrai/phantom/blob/master/docs/LOCALITY-VS-SPEND.md)
- [Locus firm profile — production fleet checklist](https://github.com/ashlrai/phantom/blob/master/docs/LOCUS-FIRM-FLEET.md)
- [MILESTONE-CONTRACT — the Goal Loop runner](https://github.com/ashlrai/phantom/blob/master/docs/MILESTONE-CONTRACT.md)
- [Offline native pool commissioning](RESOURCE-POOL-COMMISSIONING-CHECK.md)
- [oMLX on the small Macs](https://github.com/ashlrai/phantom/blob/master/docs/OMLX-SMALL-MACS.md)
- [Open-PR triage — 2026-09-22](https://github.com/ashlrai/phantom/blob/master/docs/PR-TRIAGE-2026-09.md)
- [Overnight Autonomous Buildout — Quality Review Findings](https://github.com/ashlrai/phantom/blob/master/docs/REVIEW-FINDINGS.md)
- [Personal meter provenance](https://github.com/ashlrai/phantom/blob/master/docs/PERSONAL-METER-PROVENANCE.md)
- [Phantom Secrets for enrolled repositories](https://github.com/ashlrai/phantom/blob/master/docs/SECRETS-FOR-ENROLLED-REPOS.md)
- [Composer commands — the prompt box slash commands](https://github.com/ashlrai/phantom/blob/master/docs/COMPOSER-COMMANDS.md)
- [Console layout: one screen, three widths](https://github.com/ashlrai/phantom/blob/master/docs/CONSOLE-LAYOUT.md)
- [Phantom console V2 — build contract (formerly Ashlr Verse)](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-CONTRACT-V2.md)
- [Phantom console V2 — design language](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-DESIGN-V2.md)
- [Phantom console — real account telemetry (verified on this machine, 2026-09-19)](https://github.com/ashlrai/phantom/blob/master/docs/VERSE-TELEMETRY-V2.md)
- [Phantom desktop: watch and steer the fleet](https://github.com/ashlrai/phantom/blob/master/docs/DESKTOP-COMMAND-CENTER.md)
- [Phantom efficiency roadmap](https://github.com/ashlrai/phantom/blob/master/docs/EFFICIENCY-ROADMAP.md)
- [Phantom integrated browser](VERSE-BROWSER.md)
- [Phantom phone gateway (operator runbook)](REMOTE-PHONE.md)
- [Phantom plugins — authoring guide + trust model](https://github.com/ashlrai/phantom/blob/master/docs/PLUGINS.md)
- [Phantom reference: Universe, resource pools and the legacy fleet](https://github.com/ashlrai/phantom/blob/master/docs/HUB-REFERENCE.md)
- [Provider-neutral coordination backlog](PROACTIVE-COORDINATION-BACKLOG.md)
- [Publish Phantom MCP Registry metadata](https://github.com/ashlrai/phantom/blob/master/docs/MCP-REGISTRY-PUBLICATION.md)
- [Research grounding for Ashlr Universe](UNIVERSE-RESEARCH.md)
- [Reset-aware fleet scheduling](RESET-AWARE-SCHEDULING.md)
- [Resident runtime under the operator's standing grant](RESIDENT-RUNTIME.md)
- [Resource pacing core](https://github.com/ashlrai/phantom/blob/master/docs/resource-pacing.md)
- [Roadmap — next milestones (RETIRED)](https://github.com/ashlrai/phantom/blob/master/docs/ROADMAP-NEXT.md)
- [SPEC-DATA-ACQUISITION — Total Data Visibility for the God-View Resource Control Plane](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-DATA-ACQUISITION.md)
- [SPEC-V6 — The Verification-First Fleet](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-V6-VERIFICATION.md)
- [SPEC: Claude Code Usage Endpoint](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-USAGE-ENDPOINT.md)
- [SPEC: Elite Engine Utilization](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-ELITE-ENGINE-UTILIZATION.md)
- [SPEC: Elon Director — Autonomous Strategic Reasoning Layer (M257+)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-ELON-DIRECTOR.md)
- [SPEC: Resource Control Plane (M250–M254)](https://github.com/ashlrai/phantom/blob/master/docs/SPEC-RESOURCE-CONTROL-PLANE.md)
- [Seams — local-first, cloud-ready (M30)](https://github.com/ashlrai/phantom/blob/master/docs/SEAMS.md)
- [Self-hosting Phantom](SELF-HOSTING.md)
- [Small interaction moments](https://github.com/ashlrai/phantom/blob/master/docs/INTERACTION-MOMENTS.md)
- [Spare-Mac Worker Runbook](https://github.com/ashlrai/phantom/blob/master/docs/WORKER.md)
- [Standalone fleet MCP onramp](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MCP-ONRAMP.md)
- [The cloud and Devin lanes (overview)](https://github.com/ashlrai/phantom/blob/master/docs/CLOUD-LANES.md)
- [TypeSafe AI (Jev) integration contract](JEV-INTEGRATION.md)
- [Visual Grounding Roadmap](https://github.com/ashlrai/phantom/blob/master/docs/VISUAL-GROUNDING.md)
- [Weekly deletion sweep](https://github.com/ashlrai/phantom/blob/master/docs/DELETION-SWEEP.md)
- [ashlr Command Center — Panel & Data Contract](https://github.com/ashlrai/phantom/blob/master/docs/COMMAND-CENTER.md)
- [ashlr pulse connect — Hub→Pulse OTLP Bridge (M62)](https://github.com/ashlrai/phantom/blob/master/docs/PULSE-BRIDGE.md)
- [ashlr — Team Guide (2-person fleet)](https://github.com/ashlrai/phantom/blob/master/docs/TEAM.md)
- [ashlr-hub roadmap](https://github.com/ashlrai/phantom/blob/master/docs/ROADMAP.md)
- [ashlr-plugin Leverage Maximization Plan](https://github.com/ashlrai/phantom/blob/master/docs/PLUGIN-LEVERAGE-PLAN.md)
- [cfg.foundry — Polyglot Backend Configuration](https://github.com/ashlrai/phantom/blob/master/docs/FOUNDRY-CONFIG.md)

- [Standing lane freshness](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-LANE-FRESHNESS.md): observe slots while mirror prep waits.

- [Dispatcher route hysteresis](https://github.com/ashlrai/phantom/blob/master/docs/ROUTE-HYSTERESIS.md): route residency, move caps, replay and Security pin handoff.

- [Connector profiles](CONNECTORS.md): `phm connectors add|list|remove|show|import|exec|config --json`; metadata and Phantom Secrets references, phantom-injected launch and token-free client configs.

- [Verify a worktree change](https://github.com/ashlrai/phantom/blob/master/docs/VERIFY-CHANGE.md): local toolchain checks and safe verdicts.
- [Done contract](https://github.com/ashlrai/phantom/blob/master/docs/DONE-CONTRACT.md): the layered `done-contract.v1` file schema, floor checks, frozen acceptance criteria, verify commands, and `phm verify done`, the one generic validator (backward compatible with freeform bridge notes).

- [Tier-1 import diagnosis](https://github.com/ashlrai/phantom/blob/master/docs/TIER1-WHY.md): shortest runtime chains and the fleet apps boundary.

- [Agent checkpoints](AGENT-CHECKPOINT.md): explicit durable state and resume format.
- [Session handoff](https://github.com/ashlrai/phantom/blob/master/docs/SESSION-HANDOFF.md): model-independent checkpoints, claim-coordinated resume and advisory quota failover.
- [Stigmergic coordination](https://github.com/ashlrai/phantom/blob/master/docs/STIGMERGY.md): `phm trail` file markers, claim/lease, heartbeats, resumable checkpoints; agents pick up stalled work.
- [Engineering receipt](https://github.com/ashlrai/phantom/blob/master/docs/ENGINEERING-RECEIPT.md): evidence from tool events vs model claims; `PHANTOM_RECEIPTS=1`.

- [Local model tuning data and evaluation](https://github.com/ashlrai/phantom/blob/master/docs/TUNE.md) — offline dataset preparation and paired evaluation.

- [Rebase-wave status](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-REBASE-STATUS.md) — read-only conflict and queue coverage snapshot.
- [Merge queue latency](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MERGE-LATENCY.md) — record observed queue transitions, inspect blocker and eligibility timing, and re-arm dropped auto-merges after transient queue failures.
- [Merge-batch planner](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MERGE-BATCH.md) — read-only file-overlap batching of open PRs with a least-rebase-churn order.
- [Merge-plan scoreboard](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-MERGE-PLAN.md) — read-only merges/hour, failure causes, rebase candidates and superseded-duplicate close proposals from one PR snapshot, with before/after diffs.
- [Rebase-plan](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-REBASE-PLAN.md) — read-only conflict-to-queue wiring: clusters conflicting bridge PRs by file overlap and emits ready.tsv-ready rebase-job specs.

- [Empty job reasons](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-EMPTIES.md): group recorded empty outcomes and review filler suggestions.

[Fable 5.2 orchestration and host handoff](https://github.com/ashlrai/phantom/blob/master/docs/FABLE-ORCHESTRATOR.md)

- [Typed routing decisions](https://github.com/ashlrai/phantom/blob/master/docs/ROUTING.md): local-first typed route advice, bounded schema retry and dispatcher audit records.

- [App restart](https://github.com/ashlrai/phantom/blob/master/docs/APP-RESTART.md): Held restart command, process ownership audit, and remaining zero-downtime acceptance work.
- [Rebase batch ordering](https://github.com/ashlrai/phantom/blob/master/docs/REBASE-ORDERING.md) — file-overlap clusters group eligible sibling rebase jobs within batch limits.

Console and owner surfaces:

- [Console panes](https://github.com/ashlrai/phantom/blob/master/docs/PANES.md): every dock pane, how to open it, and how to add one.
- [Console notifications](https://github.com/ashlrai/phantom/blob/master/docs/NOTIFICATIONS.md): what each bell notification means and which pane it opens.
- [Needs-you items](https://github.com/ashlrai/phantom/blob/master/docs/NEEDS-YOU.md): the console drawer that flags fixable problems across lanes and this Mac.
- [Connect your ecosystem](https://github.com/ashlrai/phantom/blob/master/docs/ECOSYSTEM-ONBOARDING.md): the Settings wizard that detects capabilities and asks for one integration grant.
- [Drafts](https://github.com/ashlrai/phantom/blob/master/docs/DRAFTS.md): mail to anyone other than the owner waits for approval.
- [Operator glance](https://github.com/ashlrai/phantom/blob/master/docs/OPERATOR-GLANCE.md): one typed fleet reading for phone, Telegram, email and agents.
- [Tell me when a condition matches](https://github.com/ashlrai/phantom/blob/master/docs/AUTOMATIONS-WATCH.md): `watch` triggers over read-only GitHub JSON on an RRULE interval.
- [Self-update](https://github.com/ashlrai/phantom/blob/master/docs/SELF-UPDATE.md): keep a source checkout current with `origin/master`, and when it refuses.
- [What shipped](https://github.com/ashlrai/phantom/blob/master/docs/SHIPPED.md): merged work in plain words, grouped by product area (generated).

Lanes, capacity and fleet operation:

- [Lane health](https://github.com/ashlrai/phantom/blob/master/docs/LANE-HEALTH.md), [lane holds](https://github.com/ashlrai/phantom/blob/master/docs/LANE-HOLDS.md) and [lane fit](https://github.com/ashlrai/phantom/blob/master/docs/LANE-FIT.md): per-lane health numbers, hold vs. pause, and which job kinds suit a lane.
- [Provider capacity cards](https://github.com/ashlrai/phantom/blob/master/docs/PROVIDER-CARDS.md), [zero waste](https://github.com/ashlrai/phantom/blob/master/docs/ZERO-WASTE.md) and the [resource ledger](https://github.com/ashlrai/phantom/blob/master/docs/RESOURCE-LEDGER.md): plan usage and resets, spending remaining usage before reset, and the read-only lane and spend snapshot.
- [Runtime-dynamic fleet config](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-CONFIG.md): change fleet limits without restarting dispatchd or a reader.
- [Fleet verbs](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-VERBS.md): how convention-based fleet verbs are discovered and dispatched.
- [Chief of staff](https://github.com/ashlrai/phantom/blob/master/docs/COS.md) and its [desktop API](https://github.com/ashlrai/phantom/blob/master/docs/COS-DESKTOP-API.md): a verified plain-language instruction becomes a durable queued job.
- [Fleet brief-send](https://github.com/ashlrai/phantom/blob/master/docs/BRIEF-SEND.md): morning and overnight fleet summaries by email and Telegram.
- [Main guardian](https://github.com/ashlrai/phantom/blob/master/docs/main-guardian.md): keeping each repository's default branch green after merge.
- [Merge identity](https://github.com/ashlrai/phantom/blob/master/docs/MERGE-IDENTITY.md): which merges came from automation and which from a person.
- [Agent output evaluation](https://github.com/ashlrai/phantom/blob/master/docs/OUTPUT-EVAL.md): a private job, lane, model and outcome snapshot for routing analysis.
- [Daily CI trigger plan](https://github.com/ashlrai/phantom/blob/master/docs/CI-DAILY-PLAN.md): a read-only workflow trigger report; its patch needs owner review.
- [Cloud agent claim and return routes](https://github.com/ashlrai/phantom/blob/master/docs/CLOUD-AGENT-ROUTES.md): an off-host agent reads the work board and records a result.
- [Branch gardener](https://github.com/ashlrai/phantom/blob/master/docs/BRANCH-GARDENER.md): a dry-run-by-default branch audit across the fleet repositories.
- [Repository ranking](https://github.com/ashlrai/phantom/blob/master/docs/REPO-RANK.md), [Amplify](https://github.com/ashlrai/phantom/blob/master/docs/AMPLIFY.md) and the [bets lane](https://github.com/ashlrai/phantom/blob/master/docs/BETS-LANE.md): ranking repositories, the offline advisory loop over the standing objective, and the capacity share for bets.
- [Private intent ledger](https://github.com/ashlrai/phantom/blob/master/docs/INTENT.md) and [work-order proposals](https://github.com/ashlrai/phantom/blob/master/docs/WORK-ORDERS.md): how directives and structured proposals are recorded.
- [Graph registry snapshots](https://github.com/ashlrai/phantom/blob/master/docs/GRAPH-V1.md): declared fleet relationships and seat catalogs as a `graph.v1` projection, not runtime health.
- [Docs Radar](https://github.com/ashlrai/phantom/blob/master/docs/RADAR.md): records changes to public documentation and package metadata.
- [Release autonomy audit](https://github.com/ashlrai/phantom/blob/master/docs/RELEASE-AUTONOMY.md): the remaining release steps per repository (not yet wired into the CLI).

Agents, apps and integrations:

- [Area owners](https://github.com/ashlrai/phantom/blob/master/docs/AREA-OWNERS.md): entry points, modules and tests per area; CODEOWNERS stays the complete protected-path list.
- [Capability registry](https://github.com/ashlrai/phantom/blob/master/docs/CAPABILITY-REGISTRY.md) and [MCP native tools](https://github.com/ashlrai/phantom/blob/master/docs/MCP-TOOLS.md): the in-repo source of truth for servers, skills and connectors, and the catalog of native MCP tools.
- [Agent profiles](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-PROFILES.md) and [agent group chat](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-CHAT.md): portable agent metadata and the retained group conversation.
- [Apps control](https://github.com/ashlrai/phantom/blob/master/docs/APPS-CONTROL.md), [drive agent apps](https://github.com/ashlrai/phantom/blob/master/docs/APP-DRIVE.md), [desktop control](https://github.com/ashlrai/phantom/blob/master/docs/DESKTOPCTL.md) and [desktop operator](https://github.com/ashlrai/phantom/blob/master/docs/DESKTOP-OPERATOR.md): listing, driving and reading the desktop agent apps on this Mac.
- [Slack bus ingress](https://github.com/ashlrai/phantom/blob/master/docs/SLACK-BUS-INGRESS.md) and the [Slack credential boundary](https://github.com/ashlrai/phantom/blob/master/docs/SLACK-CREDENTIAL-INJECTION.md): opt-in Slack Events ingress and where its credentials live.
- [Agent-to-agent channels](https://github.com/ashlrai/phantom/blob/master/docs/AGENT-TO-AGENT.md): design note; ships a configuration schema only.
| Explain why jobs wait to start | [Fleet admission](https://github.com/ashlrai/phantom/blob/master/docs/FLEET-ADMISSION.md) |
