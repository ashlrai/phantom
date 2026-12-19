// Generous ceiling for the real-io lane. Replaces the piecemeal per-file
// `vi.setConfig({ testTimeout: N })` / `{ timeout: N }` raises (5k-45k) that
// used to be scattered across these files — one lane-wide default instead of
// N ad hoc guesses. Files that genuinely need more than this (m482's real npm
// pack/install contract, h5's 500-cycle leak-containment sweep) keep their own
// larger per-file/per-test override on top of this floor.
export const REAL_IO_LANE_TIMEOUT_MS = 60_000;

/**
 * Real-IO lane membership — test files whose runtime is dominated by REAL
 * git/npm/filesystem/subprocess/network work rather than pure in-memory logic.
 * These are exactly the suites that flake with `Test timed out in 5000ms`
 * under parallel load (many agents / tool runs sharing this machine at once)
 * while passing every time in isolation: the work is real, so its wall-clock
 * cost is at the mercy of whatever else is contending for git's index lock,
 * disk I/O, or CPU at the moment it runs.
 *
 * Membership here was derived systematically, not guessed:
 *   1. A full-suite `--reporter=json` run on an idle machine (this session,
 *      2026-08-18) measured every file's actual per-test duration. The
 *      comment on each line below is that measured single-test maximum.
 *   2. That was cross-checked against this session's list of confirmed
 *      environmental repeat offenders (isolation re-runs proved they pass;
 *      they only fail under parallel load) — the first group below.
 *   3. A grep for real-io code markers (spawn/execFile/execSync, real git/npm
 *      invocation, real HTTP server binds, multi-MB fixture writes) filled in
 *      the rest, grouped by the feature family they belong to.
 *   4. The entire hermetic H-suite (test/h*.test.ts) is folded in as a block:
 *      every file in it spins up a real temp git repo by design, and the
 *      suite was already forced fully serial via `npm run test:invariants`
 *      (--no-file-parallelism) before this change — this keeps that existing
 *      convention and the lane's membership in sync instead of two competing
 *      sources of truth.
 *
 * Both `vitest.config.ts` (to build the `real-io` project) and
 * `scripts/check-realio-lane-membership.mjs` (the guard below) import this
 * same array — one source of truth, not two lists that can drift apart.
 *
 * scripts/check-realio-lane-membership.mjs is a best-effort guard (run via
 * `npm run lint:realio-lane`, wired into `npm run lint`) that flags a test
 * file using known real-io markers (spawns git/npm, writes multi-MB fixtures)
 * but missing from this list — so the next heavy suite lands in the right
 * lane by default instead of silently rejoining the flaky pile.
 */
export const REAL_IO_TEST_FILES = [
  'test/cli-errmsg-verbs-daemon-refusal.test.ts', // Spawns the real CLI as a child process to check daemon refusal error messages.
  'test/check-mac-test-fixtures.test.ts', // Runs scripts/check-mac-test-fixtures.mjs as a real child process against sample files.
  'test/onb-connect-e2e.test.ts', // Runs the console server and persists onboarding and automation state.
  'test/bridge-worktree.test.ts', // Real temporary checkouts, symlinks, APFS clones, and CLI subprocesses.
  'test/claim-notice-return-burst-490s.test.ts', // 55 real claim acquisitions/returns, durable ledger writes and restart replay.
  'test/fleet-bundle-m2.test.ts', // Sets and clears a real macOS immutable flag on a temporary fixture.
  'test/update-release-directory.test.ts', // Extracts real archives and smoke-tests a candidate executable.
  'test/channel-health-ingress-failure-322s.test.ts', // Spawns real ingress health probes.
  'test/comms-confirm-http-original-264s.test.ts', // Runs confirmation transport child processes.
  'test/email-outbox-crash-batch-103.test.ts', // Restarts real outbox processes after crashes.
  'test/fleet-channel-health-proof-320s.test.ts', // Spawns real channel health proof processes.
  'test/gmail-archive-plan-concurrent-104.test.ts', // Exercises concurrent archive planner subprocesses.
  'test/handoff-api-response-contract-10ssl2.test.ts', // Binds a real local handoff API server.
  'test/imessage-teammate-dispatch.test.ts', // Runs real teammate dispatch child processes.
  'test/recut-desk-s0-c205.test.ts', // Binds a real loopback API server.
  'test/recut-n1r4200s92.test.ts', // Runs real recut child processes.
  'test/recut-top-a59.test.ts', // Binds a real loopback API server.
  'test/recut-check.test.ts', // Builds a real git repo to prove refContained sees applied hunks.
  'test/repo-tracked-artifacts.test.ts', // Inspects tracked artifacts through real Git subprocesses.
  'test/ui-settings-recut-c196.test.ts', // Binds a real settings API server.
  'test/ui-settings-recut-c206.test.ts', // Binds a real settings API server.
  'test/ui-settings.test.ts', // Binds a real settings API server.
  'test/onboard-detect.test.ts', // Binds loopback fixtures for the Connect runtime probes.
  'test/web-ui-redfix-5262.test.ts', // Binds a real web API server.
  'test/work-trace-restart-proof-319s.test.ts', // Restarts real work trace child processes.
  'test/auto-tag-gate-split.test.ts', // Executes the auto-tag workflow step in real Bash children.
  'test/channel-health-slack-binding-338.test.ts', // Spawns real Slack process fixtures and reads private durable stores.
  'test/lane-placement-recut509.test.ts', // Runs Python lane-placement and process-snapshot regression suites.
  'test/first-verified-change-sample.test.ts', // Spawns node --test and the sample's evidence check in temp copies.
  'test/fleet-profile.test.ts', // Runs Python against fake package and login binaries.
  'test/m30.ci.test.ts', // Runs real Bash workflow checks and native tsgo compiler children.
  'test/mcp/fleet-job-current-snapshot-04-sqc1.test.ts', // Creates real Git history for MCP snapshot replay reads.
  'test/no-stray-source-artifacts-373.test.ts', // Runs git ls-files to inspect tracked source artifacts.
  'test/source-control-bytes.test.ts', // Runs git ls-files and reads every tracked script source for literal control bytes.
  'test/recut-scripts-c497.test.ts', // Runs the desktop performance script in a real Node child.
  'test/release-notes.test.ts', // Creates real Git merge history and invokes the release CLI through tsx.
  'test/release-status.test.ts', // Creates real Git tags and remote refs for release status reads.
  'test/release-git-backlog.test.ts', // Creates temporary Git tags, remote refs and shallow clones for the leader brief fallback.
  'test/verify-changed-master-overlay.test.ts', // Creates real Git branches and materializes master overlay fixtures.
  'test/acp-seat-client.test.ts', // Real hermetic ACP stdio fixture subprocesses.
  'test/agents-app-adapters.test.ts', // Real fake-CLI shell subprocesses and session-record files.
  'test/oss-repo-hygiene.test.ts', // Builds a real git remote and plans against bare clones of it.
  'test/pr-resolve-conflicts.test.ts', // Creates real git histories/worktrees and imports verified supersede bundles.
  'test/fleet-republish.test.ts', // publish-log filesystem fixtures
  'test/fleet-union-apply-cli.test.ts', // Runs real git fetch/merge-tree/union resolution against a throwaway local remote.
  'test/dirty-union-collect-contract.test.ts', // Runs real git against a throwaway bare origin and clone.
  'test/orchestration-e2e.test.ts', // Real queue/bus ledgers, disposable Git and checker subprocesses through proof and learning.
  'test/route-explain.test.ts', // Runs the Python controller against TypeScript eval-report fixtures and reads persisted receipts.
  'test/owner-assist.test.ts', // private state, real runtime fixture and queue integration
  'test/fleet-proof-envelope.test.ts', // Real Git trees, artifact files and the publisher capture CLI hook.
  'test/agentnet-peer-bus.test.ts', // Real private ledgers and OS lock/ACL probes across 8 hops; measured 21s under fleet load.
  'test/agent-mesh.test.ts', // Real private identity/bus ledgers and OS storage checks.
  'test/fleet-orchestrate.test.ts', // Real roster, authenticated peer and owner-thread ledgers across repeated cycles.
  'test/queue.test.ts', // Real Python dispatcher ticks in disposable homes for the shared work market.
  'test/delegation-scope-prompts.test.ts', // real Python and shell prompt builders plus isolated restock fixture subprocesses
  'test/routines.test.ts', // Real CLI adapter subprocesses and private ledger files.
  'test/episodic-memory.test.ts', // Real Git revisions and persistent JSONL acceptance fixtures.
  'test/agent-checkpoints.test.ts', // Restarts a real Node process and observes fresh Git state.
  'test/session-handoff.test.ts', // Real Git worktrees, private durable journals and Agent Bus claim locks across turns.
  'test/bus-cli.test.ts', // Real CLI subprocesses and concurrent durable mailbox sends in disposable homes.
  'test/fleet-bus-mailbox.test.ts', // Real CLI subprocess round-trip through the fleet dispatch into a disposable-home mailbox.
  'test/agent-tools-registry.test.ts', // Spawns a real child to read the tool registry.
  'test/constitution-recutnonphxold60.test.ts', // Spawns the CLI through tsx to prove `constitution` dispatches.
  'test/phantom-discovery.test.ts', // Compiles the generated client with a real tsc child.
  'test/fleet-coordination.test.ts', // Spawns tsx children that contend for the coordination lock.
  'test/coordination-return-durable-retry-378s.test.ts', // Spawns a tsx child racing a concurrent owner return on the coordination lock.
  'test/coordination-writer-lock.test.ts', // Holds the coordination writer.lock across a real bounded wait and a spawned tsx child acquire.
  'test/release-articles.test.ts', // Real temporary Git repositories driven through git children.

  'test/real-home-child.test.ts', // Spawns a Node child to prove the test preload keeps KILL and enrollment inside HOME.
  'test/release-train.test.ts', // Spawns node --experimental-strip-types against the release-train guard.
  'test/main-blame.test.ts', // Spawns git bisect children against a real temporary repository.
  'test/mcp/fleet-current-replay-preservation-09stm2.test.ts', // Spawns the fleet CLI child for replay preservation.
  'test/mcp/fleet-path-cochanges-04-sqd1.test.ts', // Spawns the fleet CLI child for path co-change reads.
  'test/measure-desktop-perf.test.ts', // Spawns a real child to measure desktop startup.
  'test/worktrees-prune.test.ts', // Real Git worktree fixtures.
  'test/ecosystem-changelog-generator.test.ts', // Runs the generator in a real Node child process.
  'test/verse-standby-python-contract-02somp1.test.ts', // Runs the Python lease helper in a real child process.
  'test/company-context-store.test.ts', // concurrent context writer processes
  'test/fleet-wt-reap-apply.test.ts', // real Git worktree removal
  'test/fleet-wt-census.test.ts', // real temp git repo + worktrees for the live probe checks
  'test/check-publish.test.ts', // Real temporary Git repositories and preflight subprocesses.
  'test/fleet-resource-session-writer.test.ts', // Runs the actual Python session tick against real private files and reads its output.
  'test/desktop-artifact-installer.test.ts', // Real private files/Git/signature/attestation proofs; hosted signature refusal took 6.803s, with no elapsed-performance assertion.
  'test/repo-rank.test.ts', // Creates local Git evidence and runs the Python restock rank consumer.
  'test/changelog-sync-bridge-04.test.ts', // Runs the changelog script in real child processes.
  'test/recut-paths.test.ts', // Creates diverged git histories and runs the recut path verifier.
  'test/fleet-job-precheck-cli.test.ts', // Creates real git commits for precheck CLI coverage.
  'test/fleet-job-precheck-batch-nov04-spb1.test.ts', // Builds real git history for batch precheck coverage.
  'test/fleet-job-path-history-nov04-spb2.test.ts', // Creates and renames real git history for exact job lookup.
  'test/fleet-deploy-plan.test.ts', // Compares committed scripts in real temporary Git repositories.
  'test/fleet-path-history-cli.test.ts', // Creates and reads real git history through the CLI.
  'test/fleet-path-history-literal-cli-04-spq1.test.ts', // Creates real temp git repos (git init/commit via execFileSync) for literal path-history CLI coverage.
  'test/fleet-path-history-preservation-06stl2.test.ts', // Creates a real temp git repo (git init via execFileSync) to prove path-history preservation.
  'test/fleet-draft-check-stdin-04-spf2.test.ts', // Creates real git repositories and invokes the stdin CLI.
  'test/fleet-job-current-04-spv1.test.ts', // Creates real git history and invokes the current-job CLI.
  'test/fleet-job-history-batch-04-spn1.test.ts', // Creates real git history for batch job lookup.
  'test/fleet-job-history-pinned-04-sps1.test.ts', // Creates real git history and moves refs during reads.
  'test/fleet-job-overlap-04-spu1.test.ts', // Creates real git history for job overlap comparisons.
  'test/fleet-job-precheck-stdin-04-spe2.test.ts', // Creates real git history and invokes the stdin precheck CLI.
  'test/fleet-precheck-snapshot-nov04-spd2.test.ts', // Creates real git commits and moves the precheck ref.
  'test/fleet-job-batch-audit-04squ2.test.ts', // Creates real git history for batch job audit coverage.
  'test/fleet-job-compare-04-sqb2.test.ts', // Creates real git history for job compare coverage.
  'test/fleet-job-compare-snapshot-04-sqe1.test.ts', // Creates real git history and replays a pinned snapshot for job compare.
  'test/fleet-job-current-batch-04-spx1.test.ts', // Creates real git history for batch current-job lookups.
  'test/fleet-job-current-batch-snapshot-04-sqc2.test.ts', // Creates real git history and replays a pinned snapshot for batch current-job reads.
  'test/fleet-job-current-batch-stdin-04-spz1.test.ts', // Creates real git history and invokes the stdin batch current-job CLI.
  'test/fleet-job-current-filter-04-spy2.test.ts', // Creates real git history for filtered current-job lookups.
  'test/fleet-job-current-snapshot-04-sqa2.test.ts', // Creates real git history and replays a pinned snapshot for current-job reads.
  'test/fleet-job-history-await-04-spu2.test.ts', // Creates real git history for awaited batch job-history reads.
  'test/fleet-job-history-batch-replay-04-spt1.test.ts', // Creates real git history and replays an earlier master snapshot for batch job history.
  'test/fleet-job-impact-04.test.ts', // Reads bridge identities from a real local git repository.
  'test/fleet-job-overlap-snapshot-04-spx2.test.ts', // Creates real git history and replays a pinned snapshot for job overlap.
  'test/fleet-job-patch-04-spn2.test.ts', // Creates real git history for pinned job patch reads.
  'test/fleet-path-batch-04-spm2.test.ts', // Reads real bridge commits through literal pathspecs in a temp repo.
  'test/fleet-path-cochanges-04-spv2.test.ts', // Creates real git history for path cochange ranking.
  'test/mcp/fleet-path-history-04-spm1.test.ts', // Creates real git history for MCP path lookup.
  'test/mcp/fleet-path-history-snapshot-04-spt2.test.ts', // Creates real git history and moves refs during MCP reads.
  'test/mcp/fleet-job-patch-04-sqb1.test.ts', // Creates real git history for MCP job patch reads.
  'test/mcp/fleet-path-history-pinned-04-sps2.test.ts', // Creates real git history and moves refs during pinned MCP path history reads.
  'test/verify-change.test.ts',
  'test/remote-reassign-e2e.test.ts', // Binds a real loopback HTTP server for remote reassignment.
  'test/connector-profile.test.ts', // Runs the pinned Perl secret-shape gate against generated profile TOML.
  'test/connector-exec.test.ts', // Spawns connector children, a fake phantom and the CLI entry; runs the Perl secret-shape gate.

  'test/docs-fleet-health.test.ts', // Executes documented health commands through the real CLI.
  'test/changelog-current-version-01.test.ts', // Runs the changelog extractor in a real child process.
  'test/docs-agent-parity.test.ts', // Runs docs build and link checks in real child processes.
  'test/fleet-bridge-install-01.test.ts', // Runs the bridge installer against private test fixtures.
  'test/fleet-guardian-exclusive-02-solx1.test.ts', // Runs real guardian subprocesses to exercise exclusive ownership.
  'test/fleet-guardian-manifest-set-02solf1.test.ts', // Runs guardian commands against private manifest fixtures.
  'test/fleet-guardian-manifest.test.ts', // Runs guardian manifest commands in real child processes.
  'test/guardian-health-check.test.ts', // Runs the guardian health check through the tool registry in a real child process.
  'test/fleet-standby-verb-02.test.ts', // Runs the standby CLI in real child processes.
  'test/standby-takeover-e2e.test.ts', // Drives the real lease/snapshot/relay/readiness Python scripts in real child processes.
  'test/gitignore-routing-eval.test.ts', // Runs git check-ignore against repository paths.
  'test/fleet-diff-scan.test.ts', // Creates real git worktrees and reads staged/unstaged diffs.
  'test/fleet-stranded.test.ts', // Creates real temp git repos (git init/commit/branch via execFileSync) for verifyAgainstMain coverage, plus real runs-dir fixtures.
  'test/lane-quota-text.test.ts', // runs the dispatcher against temporary lane fixtures in Python
  'test/agent-bus-reply-file.test.ts', // execFileSync runs the bus-reply-file example as a real child
  'test/agent-context-replay.test.ts', // spawnSync runs the context-replay example as a real child
  'test/agentbootreport31ak1.test.ts', // spawnSync and spawn run the agent-boot-report script as real children
  'test/agentcapacitywatchcli31ak4.test.ts', // spawn runs the agent-wait-capacity script as a real child
  'test/artifactpackcli31ak3.test.ts', // spawnSync and spawn run the agent-artifact-pack script as real children
  'test/bin-ashlr-entry.test.ts', // spawnSync runs `node bin/ashlr --version` as a real child
  'test/channel-ack-replay-31za.test.ts', // spawnSync runs the channel-ack-replay example as a real child
  'test/cli-legacy-exit-codes.test.ts', // spawnSync runs real CLI children to check exit codes
  'test/composer-commands-doc-31.test.ts', // execSync runs git show against origin/master as a real child
  'test/devin-bus-abort-races-oct31.test.ts', // spawn starts a real Node child for the abort race fixture
  'test/docs-desktop-command-center.test.ts', // execFileSync runs git grep as a real child
  'test/docs-glossary.test.ts', // execSync runs git ls-tree and grep as real children
  'test/docs-llms-txt.test.ts', // execSync runs git ls-tree and grep as real children
  'test/fleet-bus-request.integration.test.ts', // spawnSync runs scripts/fleet-bus-request.ts as a real child
  'test/fleet-context-send.integration.test.ts', // spawnSync runs scripts/fleet-context-send.ts as real children
  'test/fleet-fanout-resume.integration.test.ts', // spawnSync runs scripts/fleet-fanout-resume.ts as a real child
  'test/fleet-runs-job-changes.test.ts', // execFileSync runs git commands in a real child
  'test/graph-delegation-path-31za.test.ts', // spawnSync runs the graph-delegation-path example as a real child
  'test/graph-review-candidates-31za.test.ts', // spawnSync runs the graph-review-candidates example as a real child
  'test/handoffwaitcli31ak2.test.ts', // spawn runs scripts/agent-wait-handoff.mjs as a real child
  'test/harness-citation-pack-31za.test.ts', // spawnSync runs the harness-citation-pack example as a real child
  'test/harnesscitationcontract31aj6.test.ts', // spawnSync runs the harness-digest CLI as a real child
  'test/job-notes-to-bus-31za.test.ts', // spawnSync runs the job-notes-to-bus example as a real child
  'test/knowledge-index-vector-31q.test.ts', // execFileSync runs git init as a real child
  'test/mcp-gateway-stdin-eof.test.ts', // spawn runs a real Node child for the gateway stdin lifecycle
  'test/no-orig-files-31.test.ts', // execSync runs git ls-files and grep as real children
  'test/perf-budget.test.ts', // spawnSync runs scripts/perf-budget.mjs as a real child
  'test/perf-mcp-tools-list.test.ts', // spawnSync runs the MCP tools/list harness (real `phm mcp` gateway child)
  'test/phx-agentbusresume31j3.test.ts', // spawnSync runs the bus-resume example as a real child
  'test/phx-agentbusroundtask31k2.test.ts', // execFileSync runs the bus-task-roundtrip example as real children
  'test/phx-agentchangessnap31j2.test.ts', // spawnSync runs the job-changes example as a real child
  'test/phx-agentgraphdependents31j5.test.ts', // spawnSync runs the graph-dependents example as a real child
  'test/phx-agentgraphupstream31j6.test.ts', // execFileSync runs the graph-upstream example as a real child
  'test/phx-agentharnessworklist31j9.test.ts', // spawnSync runs the harness-worklist example via npx as a real child
  'test/phx-agentjobsnap31j1.test.ts', // spawnSync and execFileSync run the job snapshot example as real children
  'test/phx-buscheckpoint31solb2.test.ts', // spawnSync runs the comms bus CLI as a real child
  'test/phx-buseventlocaltime31y1.test.ts', // execFileSync runs a Node child for the bus event time check
  'test/phx-changesdeleted31h8.test.ts', // execFileSync and execFile run real git and CLI children
  'test/phx-channelpackrecipe31sold7.test.ts', // spawnSync runs the channel-context-roundtrip example as a real child
  'test/phx-contextbudgetrecipe31solda.test.ts', // spawnSync runs the context-budget-selection example as a real child
  'test/phx-digest-actionable-31v5.test.ts', // spawnSync runs the harness-digest CLI as a real child
  'test/phx-digestcheck31e5.test.ts', // spawnSync runs the harness-digest CLI as a real child
  'test/phx-digesttakeawaycli31x4.test.ts', // spawnSync runs the harness-digest CLI as a real child
  'test/phx-dispatchintentrecipe31soldb.test.ts', // execFileSync and spawnSync run the dispatch intent example as real children
  'test/phx-job-log-only-31v4.test.ts', // spawnSync runs the fleet job CLI as a real child
  'test/phx-job-path-spaces-31r4.test.ts', // execFileSync runs git commands in a real child
  'test/phx-jobartifactcli31x1.test.ts', // spawnSync runs the fleet job CLI as a real child
  'test/phx-remote-ledger-route-31s5.test.ts', // binds a loopback HTTP server for the ledger gateway route
  'test/phx-remote-local-doctor-01soll1.test.ts', // binds a loopback TCP server for the local doctor probe
  'test/phx-remote-shell-reload-01soll2.test.ts', // binds a loopback HTTP server for the shell reload route
  'test/phx-remoterevokeflow31f5.test.ts', // binds a loopback HTTP server for the remote revoke flow
  'test/phx-rewardevidence31solc2.test.ts', // execFileSync runs git commands in a real child
  'test/phx-taskfrontiercommand31af2.test.ts', // execFileSync runs the task-frontier example as real children
  'test/phx-upgrade-learning-digest-31w1.test.ts', // spawnSync runs the harness-digest CLI as a real child
  'test/phx-upgradeackaudit31q9.test.ts', // spawnSync runs the channel-receipt-upgrade-audit example as a real child
  'test/phx-upgradegraphaudit31q8.test.ts', // spawnSync runs the graph-upgrade-audit example as a real child
  'test/phx-upgradehistoryaudit31q6.test.ts', // spawnSync runs the history-upgrade-audit example as real children
  'test/phx-upgrademeterparity31q3.test.ts', // execFile runs the personal usage CLI in a real Node child
  'test/phx-upgradeworkerlinks31q5.test.ts', // spawnSync runs the worker-evidence-audit example as real children
  'test/phx-usagemotionrecipe31sold9.test.ts', // execFileSync runs the usage-motion-incident example as a real child
  'test/phx-usagevalidationreport31solc5.test.ts', // spawnSync runs the usage validate CLI as real children
  'test/resolve-remote-branch-head.test.ts', // execSync runs git commands in a real child
  'test/node-fixture.test.ts', // executes an inert fixture through a quoted Node path
  'test/realio-lane-guard-green.test.ts', // execFileSync runs the real lane guard in a Node child
  'test/fleet-ci-daily-plan-nov01.test.ts', // Applies generated patches with real git in a temporary repo.
  'test/fleet-ci-resume-inputs-05-srf1.test.ts', // Builds real temp git repos and runs ls-tree/diff-tree through the CLI.
  'test/ci-batch-prior-planner-pipe-05ssr2.test.ts', // Builds real temp git repos for CI resume batch planning.
  'test/fleet-ci-discovery-pipeline-05srs1.test.ts', // Builds a real temp git repo for CI receipt discovery and resume planning.
  'test/fleet-ci-input-digests-05srm2.test.ts', // Builds real temp git repos for CI input digest seeds.
  'test/fleet-ci-resume-plan-05srr2.test.ts', // Builds a real temp git repo for CI resume plan coverage.
  'test/fleet-ci-resume-plan-name-05srv1.test.ts', // Builds a real temp git repo for CI resume plan name coverage.
  'test/fleet-ci-resume-plan-preservation-05stk1.test.ts', // Builds a real temp git repo (git init via execFileSync) to prove CI resume plan preservation.
  'test/fleet-ci-resume-real-pipe-05srn1.test.ts', // Builds real temp git repos and spawns a real Node child for the resume stdin pipe.
  'test/fleet-ci-resume-stdin-05srl2.test.ts', // Builds real temp git repos for stdin resume-input reads.
  'test/fleet-staging-batch-dispatch-05ssx1.test.ts', // Spawns the real tsx CLI for staging inventory batch dispatch.
  'test/fleet-staging-batch-stop-05sta2.test.ts', // Spawns a real Node CLI child to prove signal handling on staging batch stop.
  'test/fleet-staging-retry-05stb1.test.ts', // Spawns real tsx CLI children for staging inventory batch and retry.
  'test/mcp/fleet-ci-recovery-pipe-05ssg2.test.ts', // Builds a real temp git repo for MCP CI receipt await and resume-input reads.
  'test/mcp/fleet-ci-resume-inputs-05srj1.test.ts', // Builds real temp git repos for MCP CI resume-input reads.
  'test/mcp-gateway-lazy-start.test.ts', // Real stdio gateway + downstream subprocesses.
  // test/integration/lane-membership.mjs DERIVES its view by filtering this
  // array for `test/integration/` — importing it here instead would be a
  // circular import that fails module evaluation outright, so the integration
  // suites are literal entries in this list like every other member.
  'test/autopilot.test.ts', // Real temp git origin/clone/worktree, fixer and verify subprocesses, and a real push.
  'test/slowest-tests.test.ts', // Real Node subprocesses exercise file/stdin input, output and CLI exit codes.
  'test/model-inventory-files.test.ts', // Real temporary fleet files, atomic inventory lock and rename preservation.
  'test/resource-quota-launch-handoff.test.ts', // Real inert collector/exec children, durable private journals and owned process-group teardown.
  'test/daemon-lock-reclaim-reused-pid.test.ts', // real spawned child stands in for a reused daemon pid; real /bin/ps start-time probe.

  'test/proactive-profiles.test.ts', // actual private metadata storage, stale-write races and symlink refusal
  'test/proactive-coordination.test.ts', // immutable ledger/watermark fsync, prefix-loss detection and ownership recovery
  'test/proactive-coordination-api.test.ts', // scoped private packets/profiles plus immutable replay journals
  'test/proactive-planning-api.test.ts', // durable offline receipts, exact request recovery and scoped packet loss
  'test/proactive-routing-lab.test.ts', // immutable intent/settlement and independent replay custody with truncation faults
  'test/proactive-replay-watermark.test.ts', // real private watermark fsync, orphan stages, file links and bounded custody
  'test/candidate-version-sync.test.ts', // real bounded CLI subprocesses; the subprocess case retains its original 5s deadline
  'test/cli-onboarding-lazy-startup.test.ts', // fresh Node/tsx CLI subprocesses with real private loader fixtures; retain each child's 20s bound
  'test/cli-first-run-guidance.test.ts', // spawns the real CLI for `authority setup` off macOS with a fresh HOME
  'test/cli-upgrade-alias.test.ts', // spawns the real CLI for `upgrade --help` / `update --help` with a fresh HOME
  'test/cli-status-json.test.ts', // fresh Node/tsx `status --json` subprocesses against a temp HOME and real index build; 20s child bound
  'test/mcp-ecosystem-json.test.ts', // fresh Node/tsx `mcp ecosystem [--write] --json` subprocesses against a temp HOME; 30s child bound
  'test/companion-workflow-smoke.test.ts', // binds a real loopback HTTP server standing in for Cortex MCP and runs fake companion scripts
  'test/cli-no-color.test.ts', // fresh Node/tsx `config list` and unknown-command subprocesses against a temp HOME; 20s child bound
  'test/cli-help-exit.test.ts', // fresh Node/tsx CLI subprocesses check help and unknown-command exit codes
  'test/node-test-suites.test.ts', // spawns `node --test` on three hermetic script suites (verify-changed slots, metrics outcomes, merge-drain); ~0.5s total
  'test/cli-unknown-option.test.ts', // fresh Node/tsx CLI subprocesses per verb, each with its own temp HOME and failing tool shims on PATH
  'test/fleet-scorecard-empty-rates.test.ts', // fresh Node/tsx `fleet scorecard` subprocesses against a temp HOME; 30s child bound
  'test/locus-job-env.test.ts', // actual inert Node children and central engine dispatch prove concurrent sealed-job environment isolation
  'test/integration/locus-credential-boundary.test.ts', // spawns the real built CLI under a fake Locus pin per case with a 30s child budget; measured 5.3s slowest test vs the unit lane's 5s timeout
  'test/mcp-gateway-recovery-probe.test.ts', // real MCP SDK subprocess initialization/list/close against a disposable inert local protocol fixture
  'test/anthropic-messages-client.test.ts', // actual loopback HTTP requests and durable private API reservations
  'test/usage-api-body-stall.test.ts', // actual loopback HTTP server that sends headers and then stalls the body
  'test/simple-conductor-lease-clear.test.ts', // private HOME task stores plus real live/exited child processes as lease owners
  'test/claude-api-grant.test.ts', // real child processes and private-store financial reservation races
  'test/m54.self-eval.test.ts', // real temporary Git repositories for source-bound legacy/canonical self-target discovery
  'test/authority-claude-native-adapter.test.ts', // real inert native profile, bounded stdin, metadata and separately jailed tools
  'test/authority-claude-native-broker.test.ts', // real authenticated loopback capability and cancellation lifecycle
  'test/authority-claude-tool-worker.test.ts', // real fixed child process, source pin and filesystem boundary

  'test/outcome-core.test.ts', // actual private immutable OutcomeStore revisions, recovery, filesystem locks and complete journal reads
  'test/outcome-daemon-loop.test.ts', // actual resident ticks with disposable Git repositories and protected private stores
  'test/outcome-manager-dispatch.test.ts', // actual disposable Git primary/mirror session mapping and immutable private Manager journals
  'test/outcome-proposal-admission.test.ts', // protected selected proposals and a real disposable Git repo at the legacy merge boundary
  'test/test-ci-sharded.test.ts', // real bounded child-process shards in private temporary homes
  'test/web-ui-browser-safe-imports.test.ts', // recursive real source reads and TypeScript runtime-import graph; cases retain explicit original 5s deadlines
  'test/remote-gateway-auth.test.ts', // real loopback gateway and Mac-only Unix socket pairing ceremony
  'test/remote-admin-race.test.ts', // real owned Unix socket child killed to reproduce stale-admin startup races
  'test/remote-gateway-http.test.ts', // real loopback Hub and gateway servers, Access assertion and SSE lifecycle
  'test/remote-gateway-inbox-source-pin-nov1.test.ts', // real loopback Hub and gateway servers through the mutation-token boundary
  'test/remote-inbox-mobile-channel-31.test.ts', // real loopback Hub and gateway servers plus the durable channel receipt and bus stores
  'test/gatewayjobreadrecut31.test.ts', // real loopback Hub and gateway servers forwarding the reviewed fleet job read
  'test/remote-fleet-feed.test.ts', // real paired-device gateway and loopback fleet feed
  'test/api-error-no-echo.test.ts', // one real loopback web server per test sweeping the /api error paths
  'test/builtin-activity-pgid-reuse.test.ts', // private activity journals with synthetic identity reuse probes
  'test/builtin-activity-settlement-witness.test.ts', // private journals and one real owned subprocess
  'test/resource-quota-cleanup-diagnostics.test.ts', // private real collector leases with inert failure witnesses
  'test/resource-quota-native-lifecycle.test.ts', // real inert native protocol, shared quota lease and group settlement
  'test/collector-cleanup-reproduction.test.ts', // inert inherited descendants and actual native helper cleanup
  'test/legacy-collector-reconciliation-driver.test.ts', // operator quarantine in private fixtures with real lock custody
  'test/resource-engineering-mission-store.test.ts', // private immutable mission records and configuration replay
  'test/resource-engineering-mission-invocations.test.ts', // private immutable invocation observations and timing
  'test/resource-engineering-mission-diagnostics.test.ts', // real journal and lease cleanup with execution doubles
  'test/resource-engineering-mission-feedback-loop.test.ts', // private mission/receipt journals and inert loopback transport
  'test/resource-engineering-mission-acceptance.test.ts', // two actual mission scopes, local transport, delivery and restart
  'test/resource-engineering-setup-evidence.test.ts', // private Git setup receipts and fresh metadata reconstruction
  'test/universe-seed-batch.test.ts', // real SHA1/SHA256 seed materialization and bounded blob batches
  'test/resource-quota-scopes.test.ts', // scoped quota collection, native fixtures and console IPC
  'test/mcp-firm-resources.test.ts', // signed history via real CLI MCP processes
  'test/local-runtime-anthropic-proxy.test.ts', // two real loopback HTTP servers: a llama-server stub and the proxy in front of it
  'test/local-eval.test.ts', // spawns real `node` checkers against real temp fixtures to grade the graders
  'test/verse-seats.test.ts', // real loopback HTTP server standing in for Ollama
  'test/verse-local-dispatch.test.ts', // real loopback HTTP server standing in for Ollama's discovery endpoints
  'test/local-inference-probe.test.ts', // real loopback HTTP server standing in for a local /models endpoint (P3 probe)
  'test/radar-local-bench-redirect.test.ts', // two real loopback HTTP servers: a redirector and a second listener the body must never reach
  'test/local-tool-calls.test.ts', // real loopback HTTP servers standing in for OMLX/Ollama-style tool-call endpoints
  'test/verse-accounts.test.ts', // real collector lease acquisition and private evidence files in a tmp root
  'test/verse-api.test.ts', // real web server bind + SSE tails against an in-memory fake engine
  'test/verse-api-context.test.ts', // real web server bind + real memory/preference files in a tmp HOME (V3.9 routes)
  'test/verse-context-fit.test.ts', // real `git init`/`git ls-files` in temp repos to measure context fit
  'test/verse-session-handoff.test.ts', // real temp git repos for the handoff note's `git diff --stat`
  'test/verse-control-api.test.ts', // real web server bind + real enrollment/audit/kill-switch state in a tmp HOME
  'test/verse-daemon-pause.test.ts', // real web server bind + real git repos, pause/kill sentinels and audit in a tmp HOME
  'test/verse-git-runner-hung-child.test.ts', // real temp git repo whose pre-commit hook forks a pipe-holding grandchild
  'test/universe-control-execution.test.ts', // private signed effect and interrupted settlement records
  'test/universe-firm-resource-control-handler.test.ts', // enrolled graph dispatch to real inert transports
  'test/universe-firm-cli-integration.test.ts', // real CLI processes with test-owned provenance
  'test/universe-firm-engineering-control.test.ts', // real confined candidates, resource ledger and local delivery
  'test/universe-firm-engineering-cli.test.ts', // private enrollment files and CLI dispatch boundary
  'test/universe-firm-graph-query.test.ts', // verified history and immutable read-only inspection
  'test/universe-firm-resource-execution.test.ts', // enrolled receipt to real inert resource transport
  'test/universe-value-allocation-store.test.ts', // private signed storage and concurrent final-slot admission
  'test/resource-worker-kill.test.ts', // real loopback cancellation and native owned cleanup
  'test/universe-firm-demo.test.ts', // complete signed fixture graph and CLI queries
  'test/universe-control-graph.test.ts', // private signed graph records, ownership and restart
  'test/universe-control-recovery-guards.test.ts', // signed intent linkage and no-retry private graph evidence
  'test/universe-harness-archive.test.ts', // private immutable candidate snapshots and admission
  'test/universe-firm-memory.test.ts', // private immutable daily journals and consolidation CAS
  'test/universe-showcase-cli.test.ts', // private demo source/export custody and CLI subprocesses
  'test/universe-campaign-delivery.test.ts', // actual campaign evaluation and local Git branch delivery
  'test/universe-campaign-initial-repair-delivery.test.ts', // measured failed seed, local repair branch and custody/recovery checks
  'test/universe-calibrated-campaign.test.ts', // synthetic score transport with real seed records, local branch delivery and replay
  'test/universe-campaign-passed-seed-acceptance.test.ts', // real command worker/evaluator from passing seed to one-generation local branch
  'test/m11.stream-file-sink.test.ts', // thousands of real sink writes and reads across secret boundaries
  'test/m442.runtime-release-launch-revalidation.test.ts', // large dependency fixtures, permissions and recursive cleanup
  'test/m444.external-skill-audit.test.ts', // large real audit trees and recursive cleanup
  'test/m466.host-merge-revocation-protocol.test.ts', // 4097-file store bounds and competing subprocess CAS
  'test/resource-pool-commissioning-independent.test.ts', // witnessed metadata, custody loss and crash recovery
  'test/resource-pool-commissioning-apply.test.ts',
  'test/resource-pool-commissioning-recovery.test.ts', // private inert stores and journal recovery
  'test/resource-pool-commissioning-collector.test.ts', // real durable lifecycle lease, inert probe ports
  'test/resource-native-profile.test.ts', // exclusive profile preparation and inert native execve
  'test/resource-volume-polling.test.ts', // real bounded sysctl/df/diskutil storage identity against the host volume
  'test/resource-claude-account-status.test.ts', // native auth status with inert private process fixtures
  'test/resource-claude-account-usage.test.ts', // private scratch and bounded native usage mocks
  'test/resource-grok-account-probe.test.ts', // native metadata protocol with inert ACP fixtures
  'test/resource-connection-monitor.test.ts', // private metadata monitoring fixtures
  'test/resource-metadata-coordination.test.ts', // shared collector scheduling over private inert scopes
  'test/resource-connection-server.test.ts', // loopback account monitoring and durable allocation controls
  'test/resource-allocation-policy.test.ts', // atomic private allocation state and final admission
  'test/resource-allocation-refresh.test.ts', // allocation changes across owned quota refresh and admission
  'test/resource-native-profile-review.test.ts', // independent native environment and process identity fixtures
  'test/resource-profile-integration.test.ts', // actual CLI preparation and generated inert native launchers
  'test/resource-profile-repin.test.ts', // private profiles, inert native execve through repinned launchers
  'test/universe-resource-runtime-check.test.ts', // explicit private runtime and sterile Git workspace reads
  'test/resource-launcher-compatibility.test.ts', // bounded inert CLI help/version subprocesses
  'test/resource-commissioning-integration.test.ts', // built public CLI with private inert multi-account fixtures
  'test/resource-pool-supervisor.test.ts', // durable queues, verified locks, native and loopback tasks
  'test/resource-console-worker.test.ts', // fixed-scope worker threads and private evidence files
  'test/resource-console-server.test.ts', // real scoped HTTP listener and authentication fences
  'test/resource-console-quota-scopes.test.ts', // final HTTP quota projection and shared account ceilings
  'test/resource-console-history-server.test.ts', // private history HTTP reads, deletes and restart persistence
  'test/resource-console-history.test.ts', // durable supervisor transcripts with real inert transports
  'test/resource-console-history-acceptance.test.ts', // independent restart, deletion and receipt reconciliation
  'test/resource-console-followup.test.ts', // context headroom and corrupted durable-state refusal
  'test/resource-console-followup-server.test.ts', // authenticated follow-up HTTP and shared quota accounting
  'test/resource-console-followup-acceptance.test.ts', // independent context deletion, replay and real local transport
  'test/resource-console-projects-server.test.ts', // catalog HTTP boundaries and actual CLI bootstrap
  'test/resource-console-projects-acceptance.test.ts', // independent project cwd, shared accounting and migration
  'test/resource-console-project-state.test.ts', // pinned-directory drift at reservation and worker dispatch
  'test/resource-console-files.test.ts', // registered-project filesystem reads
  'test/resource-console-files-server.test.ts', // authenticated project-file HTTP routes
  'test/resource-console-files-acceptance.test.ts', // independent real file-to-task snapshot acceptance
  'test/resource-console-engineering-acceptance.test.ts', // actual HTTP, shared quota, Git evaluation and delivery
  'test/resource-console-engineering-core.test.ts', // signed graph attribution and durable console launch/cancel ownership
  'test/resource-console-engineering-graph-completion.test.ts', // read-only completion over real private ownership records
  'test/resource-console-engineering-registration.test.ts', // immutable same-owner dynamic enrollment with real private supervisor state
  'test/resource-console-engineering-preparation-boundaries.test.ts', // real pinned recipe files and immutable objective registration boundaries
  'test/resource-console-engineering-preparation-reuse.test.ts', // real committed bundle replay and call-local validation counts
  'test/resource-engineering-successor-preparation.test.ts', // real upstream delivery and pinned downstream preparation
  'test/resource-engineering-successor-acceptance.test.ts', // actual proposal-to-successor delivery and accounting
  'test/resource-console-engineering-preparation-acceptance.test.ts', // actual objective HTTP preparation, restart and evaluated delivery
  'test/resource-engineering-outcomes.test.ts', // exact receipt joins against real private resource history and ledger
  'test/resource-engineering-outcomes-review.test.ts', // independent overflow, changed-sample and incomplete-proof regressions
  'test/resource-engineering-supervisor-admission.test.ts', // durable bounded queue admission and restart over private state
  'test/resource-engineering-supervision-state.test.ts', // read-only private supervision state and owner restart identity
  'test/resource-engineering-supervisor-admission-acceptance.test.ts', // actual prepare-to-queue evaluation, delivery and restart
  'test/resource-engineering-auto-admission-recovery-acceptance.test.ts', // ordinary registration gap recovery, paused restart and delivery
  'test/universe-preparation-measurement-capture-acceptance.test.ts', // actual installed failed diagnostic, immutable custody and CLI report replay
  'test/universe-builtin-trial-custody-acceptance.test.ts', // actual installed failed diagnostics, private trial custody, and injected return-loss hold
  'test/resource-console-engineering-inspect.test.ts', // read-only commissioning through real CLI, Git and history fixtures
  'test/resource-console-state-inspection.test.ts', // strict persisted-state decoding and pinned-directory previews
  'test/universe-backlog-marker-evaluator.test.ts', // real bounded Node evaluator processes over fixed source cases
  'test/universe-hub-marker-campaign.test.ts', // full pinned Hub seed, confined evaluator and exact local Git delivery
  'test/universe-campaign-seed-store.test.ts', // private campaign records and Git fixtures
  'test/universe-campaign-seed-evaluation.test.ts', // confined evaluator subprocess lifecycle
  'test/universe-seed-measurement-acceptance.test.ts', // loopback generation and verified local delivery
  'test/universe-campaign-seed-context.test.ts', // raw campaign/run history and immutable context reconstruction
  'test/universe-seed-context-model.test.ts', // candidate filesystem and actual model-boundary receipts
  'test/resource-console-engineering-routes.test.ts', // actual HTTP auth and lifecycle with inert engineering owner
  'test/resource-console-acceptance.test.ts', // end-to-end console sessions, supervision and queue recovery
  'test/resource-worker-process.test.ts', // real bounded stdin and process ownership
  'test/resource-worker.test.ts', // native worker fixtures and numeric-loopback model transport
  'test/resource-pool-runtime.test.ts', // durable admission, concurrent tasks, and replay
  'test/resource-pool-ledger-read-race.test.ts', // real atomic ledger commits, read races and custody refusal
  'test/resource-admission-preflight.test.ts', // read-only admission parity against private persisted ledgers
  'test/resource-performance-runtime.test.ts', // monotonic measurements in the private task ledger
  'test/resource-review-benchmark.test.ts', // fixed calibration through real ledger and loopback transport
  'test/resource-pool-cli.test.ts', // explicit private manifests and CLI output files
  'test/resource-codex-account-probe.test.ts', // native metadata protocol and owned subprocess cleanup
  'test/role-completion.test.ts', // Mac cases launch a fixture app-server, the metadata helper and a sandboxed exec child (~2.9 s on Mac CI)
  'test/codex-selected-producer.test.ts', // real pinned inert Codex processes, private login copies and captured Git edits
  'test/resource-probe-cli.test.ts', // private commissioning reports and signal ownership
  'test/resource-quota-console.test.ts', // actual foreground collector, HTTP and subprocess lifecycle
  'test/resource-quota-refresh-lease.test.ts', // actual collector lease and durable pending marker
  'test/resource-quota-recovery.test.ts', // exact private marker recovery and real lease identity
  'test/resource-quota-idle-recovery.test.ts', // durable activity records and same-boot recovery
  'test/resource-quota-registered-recovery.test.ts', // durable command phases and passive group-absence recovery
  'test/resource-collector-diagnostics.test.ts', // acquisition-time evidence and private loopback console
  'test/resource-native-idle-lifecycle.test.ts', // owned child exit and strict process-group receipt
  'test/resource-quota-evidence-background.test.ts', // real private commits and kernel-verified quota lease custody
  'test/resource-quota-shared-evidence.test.ts', // private snapshots and verified process/lease identity
  'test/resource-shared-admission.test.ts', // current evidence inside atomic durable reservation
  'test/resource-worker-access.test.ts', // durable worker pauses and alias-aware atomic admission
  'test/resource-quota-publication.test.ts', // foreground publication lifecycle and failure fencing
  'test/universe-shared-quota.test.ts', // live collector handoff through private Universe runtime
  'test/resource-quota-once.test.ts', // private one-pass collector lifecycle and storage
  'test/resource-quota-contention.test.ts', // private collector contention, verified ownership and cancellation
  'test/resource-capacity-wait.test.ts', // read-only admission polls over private resource ledgers
  'test/resource-local-model-refresh.test.ts', // test-owned loopback inventory, refusal and cancellation
  'test/universe-core.test.ts', // real Git snapshots and confined experiment subprocesses
  'test/universe-delivery.test.ts', // real Git object/ref delivery and private receipts
  'test/universe-delivery-git-entries.test.ts', // bounded real Git blob loading and read-only inventory verification
  'test/universe-delivery-git-write.test.ts', // verified real Git blob reuse and bounded writes with unchanged refs/index
  'test/universe-delivery-git-precommit.test.ts', // prepared real Git transaction guards and create-only ref outcomes
  'test/universe-delivery-kill.test.ts', // global stop under real prepared Git ref locks
  'test/universe-integration-delivery.test.ts', // private delivery evidence and fault-injected local Git publication
  'test/universe-integration-handoff.test.ts', // immutable downstream registration and source-lineage verification
  'test/universe-portfolio-controller.test.ts', // durable controller records and injected dispatch/restart faults
  'test/universe-portfolio-controller-graph-dispatch.test.ts', // immutable parent linkage and controller enrollment compatibility
  'test/universe-portfolio-controller-integration.test.ts', // native checkpointed DAG execution and replay
  'test/universe-dispatch-recovery-integration.test.ts', // native dispatch-attributed controller recovery without worker replay
  'test/universe-controller-reconciliation.test.ts', // private controller recovery ledger with injected attribution faults
  'test/universe-controller-diagnostics.test.ts', // private diagnostic history and failure publication invariants
  'test/universe-controller-handoff-diagnostics.test.ts', // real evaluated delivery and receipt-only acknowledgement recovery
  'test/universe-engineering-handoff-recovery.test.ts', // graph-linked delivery acknowledgement without repeating effects
  'test/universe-engineering-pending-continuation.test.ts', // real recovered delivery and bounded pending campaign continuation
  'test/universe-controller-pending-continuation.test.ts', // owned controller history and continuation refusal cases
  'test/universe-control-continuation-authority.test.ts', // signed graph intent and live continuation capability lifetime
  'test/resource-engineering-supervisor.test.ts', // private persisted supervision and owned execution lifecycle
  'test/resource-engineering-supervisor-boundaries.test.ts', // independent supervisor ownership and restart boundary checks
  'test/resource-engineering-supervisor-acceptance.test.ts', // actual unattended console queue and local evaluated delivery
  'test/resource-engineering-preparation.test.ts', // private linked campaign preparation and replay
  'test/resource-engineering-preparation-builtin.test.ts', // closed scoring recipes, pinned Git scope and mocked installed identity
  'test/resource-engineering-preparation-metadata.test.ts', // verified metadata reads and real source drift
  'test/resource-engineering-preparation-boundaries.test.ts', // independent private preparation boundary checks
  'test/resource-engineering-preparation-acceptance.test.ts', // actual prepared campaign to evaluated local delivery
  'test/resource-engineering-setup-acceptance.test.ts', // actual setup CLI and emitted autonomous A-to-B startup
  'test/resource-engineering-autonomous-setup.test.ts', // private Git fixtures and offline registration publication
  'test/resource-engineering-preparation-registry.test.ts', // immutable configuration and legacy registration identity
  'test/resource-engineering-worker-rpc.test.ts', // actual worker-thread authority calls and timeout/close races
  'test/resource-engineering-successor-store.test.ts', // private immutable journal records and drift/staging refusal
  'test/resource-engineering-successor-reader.test.ts', // fixed actual read worker, private journal and concurrent busy worker
  'test/resource-engineering-lifecycle.test.ts', // actual effect worker caught coordinator fault and independent journal observation
  'test/universe-preparation-verification.test.ts', // pinned evaluator prototype, real Git fixtures and OS confinement
  'test/preparation-verification-workflow.test.ts', // real candidate-linked manager restoration and successor delivery fixtures
  'test/preparation-batch-candidate-acceptance.test.ts', // pinned patch versus baseline in confined children with during-call drift
  'test/preparation-batch-node-boundary.test.ts', // actual Node combined stdout/stderr buffer boundaries
  'test/preparation-verification-runtime-drift.test.ts', // real candidate reads with trusted during-call runtime mutation
  'test/preparation-verification-successor-drift.test.ts', // real delivered source with trusted during-call branch mutation
  'test/preparation-verification-workflow-bridge.test.ts', // real fixed workflow bundle construction and graph checks
  'test/universe-builtin-preparation-evaluator.test.ts', // installed builtin through real Universe registration and isolated measurement
  'test/universe-preparation-measurement-files.test.ts', // actual bounded descriptor reads through the public diagnostic CLI route
  'test/universe-preparation-measurement-candidate-comparison.test.ts', // real private journals and calibration-to-comparison CLI; synthetic measurement contents
  'test/preparation-qualified-workload-acceptance.test.ts', // installed v2 workload and fixed packaged same-call stale-guard controls
  'test/preparation-score-packaging.test.ts', // private package fixtures, real esbuild/import and pinned native identity reads; no candidate dispatch
  'test/preparation-typecheck-authoring.test.ts', // private compiler graph snapshots and real closed full-program baseline verification
  'test/preparation-typecheck-full-project-acceptance.test.ts', // real full-project packaged compiler subprocess and process-group settlement
  'test/preparation-verification-child.test.ts', // actual OS-confined persistent candidate processes and deadline settlement
  'test/resource-pool-evolution.test.ts', // private ledger evolution and journal publication
  'test/resource-spark-enrollment-files.test.ts', // private proposal publication and filesystem tamper refusal
  'test/resource-quota-inspection.test.ts', // passive private collector marker inspection without acquisition
  'test/resource-console-inspection.test.ts', // authenticated loopback inspection with real private evidence preservation
  'test/resource-pool-evolution-boundaries.test.ts', // independent real account-capacity and conversation evolution fixtures
  'test/resource-console-pool-evolution.test.ts', // pinned console origins across private ledger epochs
  'test/resource-pool-evolution-engineering.test.ts', // evolved account ledger through campaign preparation and evaluated delivery
  'test/resource-quota-scope-access.test.ts', // durable private scope policy and locked admission
  'test/resource-quota-scope-access-boundaries.test.ts', // independent scope policy HTTP and native fixture acceptance
  'test/universe-graph-controller-reconciliation.test.ts', // immutable settlement guards and terminal graph preservation
  'test/universe-campaign-dispatch.test.ts', // exact dispatch recovery with actual private measured-seed records
  'test/universe-controller-contention-integration.test.ts', // native execution-lock contention, bounded waiting and cancellation
  'test/universe-admission-preflight-integration.test.ts', // invalid resource configuration withheld before real campaign dispatch
  'test/universe-controller-crash-integration.test.ts', // separate-process SIGKILL, stale leases and exact-dispatch recovery
  'test/universe-controller-owner-control-integration.test.ts', // separate campaign control CLI, worker drain and persisted DAG restart
  'test/universe-controller-signal-integration.test.ts', // real controller SIGINT/SIGTERM and owned worker cleanup
  'test/universe-controller-controls.test.ts', // immutable drain/resume ordering and short transaction locking
  'test/universe-controller-drain.test.ts', // persisted admission control, live transaction contention and drain acknowledgement
  'test/universe-controller-drain-integration.test.ts', // separate CLI drain/resume, active delivery and preserved queue across restart
  'test/universe-controller-admission-integration.test.ts', // separate-process admission contention and fresh evidence before intent
  'test/universe-controller-not-started-integration.test.ts', // post-intent cancellation, verified no-call settlement and restart without replay
  'test/universe-campaign-owned.test.ts', // exact private execution leases and campaign admission authority
  'test/universe-integration-evaluate.test.ts', // real private candidate artifacts with injected evaluation and ledger faults
  'test/universe-sealed-integration-scenario.test.ts', // real Git composition, acceptance receipts, and local publication
  'test/universe-delivery-review.test.ts', // independent Git provenance and historical receipt review
  'test/universe-graph-reader.test.ts', // targeted real Git/private-ledger graph observation
  'test/local-pack-universe-smoke.test.ts', // installed SDK/CLI contract with real Git fixtures
  'test/universe-model-integration.test.ts', // real pinned evaluator plus bounded local HTTP model fixtures
  'test/universe-resource-integration.test.ts', // native resource handoff through frozen evaluator and campaign feedback
  'test/universe-resource-generation.test.ts', // private Git workspace and resource transport admission, replay and cancellation
  'test/universe-file-operations.test.ts', // confined create/replace/delete and local transport fixtures
  'test/universe-file-operations-replay.test.ts', // private artifact presence and operation ledger replay
  'test/universe-file-operations-integration.test.ts', // native multi-file parser challenge and Git delivery
  'test/universe-file-operations-review.test.ts', // independent operation conflicts and cancellation review
  'test/universe-file-operations-runner.test.ts', // frozen snapshot admission with private Git fixtures
  'test/universe-campaign-integration.test.ts', // native multi-generation ownership, feedback and durable resource limits
  'test/universe-portfolio-integration.test.ts', // native cross-Universe dependency ordering and concurrent campaign settlement
  'test/cli-help-no-side-effects.test.ts', // ~750 real CLI subprocesses (every command/verb x --help/-h) in private sandboxes; part 0 of 8, one bounded beforeAll per part
  'test/cli-help-no-side-effects-1.test.ts', // part 1 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-2.test.ts', // part 2 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-3.test.ts', // part 3 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-4.test.ts', // part 4 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-5.test.ts', // part 5 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-6.test.ts', // part 6 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/cli-help-no-side-effects-7.test.ts', // part 7 of 8 of the --help/-h subprocess guard (see test/helpers/cli-help-guard.ts)
  'test/universe-portfolio-resource-integration.test.ts', // shared resource ledger and confined cross-Universe dependency execution
  'test/universe-resource-quota-integration.test.ts', // inert native metadata capture before confined Universe generation
  'test/universe-capacity-wait-integration.test.ts', // parallel inert campaigns sharing collector and worker capacity
  'test/universe-local-refresh-integration.test.ts', // inert inventory and local-chat campaign lifecycle
  'test/swarm-pilot-mac.test.ts', // disposable Git seed and real fixed shell oracles without provider contact
  'test/universe-campaign-readiness.test.ts', // immutable private campaign and evaluator readback
  'test/universe-supervision-integration.test.ts', // confined multi-campaign supervision and owned cleanup
  'test/universe-campaign-supervisor-restart.test.ts', // real campaign ledgers, admission and leases across foreground reinvocations
  'test/universe-feedback-replay.test.ts', // durable feedback integrity and a complete 64-trial record footprint
  'test/universe-evaluator-diagnostics.test.ts', // immutable fixture stores and evaluator phase feedback replay
  'test/universe-generation-diagnostics.test.ts', // immutable failure evidence and next-generation feedback
  'test/universe-search-feedback-integration.test.ts', // native metric-directed search after repeated unchanged trials
  'test/universe-search-feedback-replay.test.ts', // independent versioned search-context replay and legacy recovery
  'test/universe-comparison-reader.test.ts', // targeted private-ledger and Git delivery observation
  'test/universe-comparison-integration.test.ts', // native paired campaigns with loopback model fixtures
  'test/universe-demo.test.ts', // two real Universe generations and artifact lineage
  'test/universe-confinement.test.ts', // real macOS filesystem boundary checks with test-owned sentinels
  // --- confirmed-flaky repeat offenders (this session's evidence: isolation re-runs pass;
  // only fail under parallel load with the 5s default) ---
  'test/m201.daemon-loop.test.ts', // real daemon subprocess loop — 16.5s slowest test in the quiet baseline
  'test/m86.automerge-gate.test.ts', // real git automerge gate — 7.6s slowest test in the quiet baseline
  'test/m126.manager-merge-gate.test.ts', // real git manager merge gate — 7.2s slowest test in the quiet baseline
  'test/m153.verification-gate.test.ts', // real verify-command subprocess gate — 4.2s slowest test in the quiet baseline
  'test/m362.repair-handoff-journal.test.ts', // real fs journal + repair handoff — 5.5s slowest test in the quiet baseline
  'test/m367.resolution-observer.test.ts', // real fs resolution observer polling — 1.8s slowest test in the quiet baseline
  'test/m395.effect-terminal-retention.test.ts', // real fs retention manifest crash-recovery (95.9s single test) — 95.9s slowest test in the quiet baseline
  'test/m432.operational-projection.test.ts', // real fs operational projection — 9.1s slowest test in the quiet baseline
  'test/m476.release-current-tip-store.test.ts', // real fs release tip store — 2.3s slowest test in the quiet baseline
  'test/m501.daemon-state-resolution.test.ts', // real daemon state resolution over real fs — 17.7s slowest test in the quiet baseline
  'test/m518.goal-timestamp-repair.test.ts', // real fs goal timestamp repair — 3.7s slowest test in the quiet baseline
  'test/npm-cli-launch.test.ts', // spawns the real npm CLI — 3.5s slowest test in the quiet baseline
  'test/m310.queued-autonomy-work.test.ts', // real queued autonomy work over real fs — 9.6s slowest test in the quiet baseline
  'test/m245.self-improve-integration.test.ts', // real self-improve integration loop — 4.7s slowest test in the quiet baseline
  'test/improve-promote-redteam.test.ts', // measures a metric in a real temp git repo with a tracked hooks dir, and diffs real commits
  'test/improve-outcomes.test.ts', // measures a metric at two commits of a real temp git repo through real git worktrees and node
  'test/improve-observe.test.ts', // finds a revert in the log of a real temp git repo
  'test/improve-measure-sync.test.ts', // real temp git checkouts and a real safe-git fetch/merge-base for the measurement pass
  'test/h2.swarm-resume.test.ts', // real swarm resume fixture (hermetic H-suite) — 4.1s slowest test in the quiet baseline
  'test/m233.partial-diff-on-timeout.test.ts', // real diff/timeout subprocess interaction — 3.3s slowest test in the quiet baseline
  'test/m482.release-artifact-contract.test.ts', // real npm pack/install release artifact contract (68.1s single test — keeps its own 180s override below) — 68.1s slowest test in the quiet baseline
  'test/m342.dispatch-production-ledger.test.ts', // real fs dispatch ledger, 105s+ verified in isolation — 29.7s slowest test in the quiet baseline
  'test/m355.skill-records.test.ts', // writes real 4MiB skill-record fs partitions — 55.6s slowest test in the quiet baseline

  // --- external-skill / judge / foundry family: real git capture, audit receipts, custody
  // attestation, and routing over a real fs (some already carried a piecemeal 45s raise) ---
  'test/m172.judge-in-loop.test.ts', // real fs/git skill or judge subprocess work — 3.8s slowest test in the quiet baseline
  'test/m176.judge-resolver.test.ts', // real fs/git skill or judge subprocess work — 4.5s slowest test in the quiet baseline
  'test/m183.taste-critic.test.ts', // real fs/git skill or judge subprocess work — 3.4s slowest test in the quiet baseline
  'test/m45.foundry.test.ts', // real fs/git skill or judge subprocess work — 3.9s slowest test in the quiet baseline
  'test/m446.external-skill-git-capture.test.ts', // real fs/git skill or judge subprocess work — 23.4s slowest test in the quiet baseline
  'test/m447.external-skill-custody-attestation.test.ts', // real fs/git skill or judge subprocess work — 4.4s slowest test in the quiet baseline
  'test/m451.external-skill-audit-receipt.test.ts', // real fs/git skill or judge subprocess work — 14.0s slowest test in the quiet baseline
  'test/m454.agent-skills-routing-challenge.test.ts', // real fs/git skill or judge subprocess work — 9.4s slowest test in the quiet baseline
  'test/m455.external-skill-maturity.test.ts', // real fs/git skill or judge subprocess work — 13.2s slowest test in the quiet baseline
  'test/m456.skill-retrieval-calibration.test.ts', // real fs/git skill or judge subprocess work — 16.3s slowest test in the quiet baseline
  'test/m457.external-skill-artifact-firewall.test.ts', // real fs/git skill or judge subprocess work — 12.3s slowest test in the quiet baseline

  // --- automerge / merge-decision / post-merge / worktree family: real git worktrees, real
  // merges and applies against a real repo checkout ---
  'test/m21.worktree.test.ts', // real git worktree/merge/apply subprocess work — 3.3s slowest test in the quiet baseline
  'test/m23.apply.test.ts', // real git worktree/merge/apply subprocess work — 3.3s slowest test in the quiet baseline
  'test/m23.gate.test.ts', // real git worktree/merge/apply subprocess work — 3.1s slowest test in the quiet baseline
  'test/m42.engineer-tools.test.ts', // real git worktree/merge/apply subprocess work — 7.1s slowest test in the quiet baseline
  'test/m47.merge.test.ts', // real git worktree/merge/apply subprocess work — 6.1s slowest test in the quiet baseline
  'test/fleet-worktree-stale.test.ts', // real Git worktree removal and repeated cleanup
  'test/merge-temp-worktree-reaper.test.ts', // real git worktrees, dead-pid child processes and a real verifyProposal run
  'test/stale-git-locks.test.ts', // real git repos and worktrees, real doctor run
  'test/tmp-scratch-sweep.test.ts', // real git worktrees, dead-pid child processes
  'test/daemon-start-temp-worktree-sweep.test.ts', // real git worktrees, dead-pid child processes and a real runDaemon start
  'test/m48.automerge-pass.test.ts', // real git worktree/merge/apply subprocess work — 5.2s slowest test in the quiet baseline
  'test/m56.branch-apply.test.ts', // real git worktree/merge/apply subprocess work — 3.2s slowest test in the quiet baseline
  'test/m85.fleet-continuity.test.ts', // real git worktree/merge/apply subprocess work — 5.3s slowest test in the quiet baseline
  'test/m315.remote-handoff-truth.test.ts', // real git worktree/merge/apply subprocess work — 8.7s slowest test in the quiet baseline
  'test/m375.post-merge-window.test.ts', // real git worktree/merge/apply subprocess work — 11.3s slowest test in the quiet baseline
  'test/m394.effect-journal-integration.test.ts', // real git worktree/merge/apply subprocess work — 30.1s slowest test in the quiet baseline
  'test/m397.automerge-canary-store.test.ts', // real git worktree/merge/apply subprocess work — 14.5s slowest test in the quiet baseline
  'test/m398.merge-decision-truth.test.ts', // real git worktree/merge/apply subprocess work — 7.9s slowest test in the quiet baseline
  'test/m402.automerge-canary-shadow-hook.test.ts', // real git worktree/merge/apply subprocess work — 11.9s slowest test in the quiet baseline
  'test/m419.remote-handoff-intent.test.ts', // real git worktree/merge/apply subprocess work — 5.1s slowest test in the quiet baseline
  'test/m468.detached-post-merge-runner.test.ts', // real git worktree/merge/apply subprocess work — 3.9s slowest test in the quiet baseline

  // --- mutation-fence / sandbox-lifecycle family: real fs locks, real sandbox dirs, real
  // recovery over a crash-simulated real fs (measured single-test duration close to/over 5s) ---
  'test/m405.apply-mutation-fence.test.ts', // real fs lock/sandbox lifecycle work — 4.3s slowest test in the quiet baseline
  'test/m407.verification-mutation-fence.test.ts', // real fs lock/sandbox lifecycle work — 4.3s slowest test in the quiet baseline
  'test/m408.sandbox-creation-mutation-fence.test.ts', // real fs lock/sandbox lifecycle work — 9.3s slowest test in the quiet baseline
  'test/m409.engine-execution-mutation-fence.test.ts', // real fs lock/sandbox lifecycle work — 5.9s slowest test in the quiet baseline
  'test/m411.local-merge-reconciliation.test.ts', // real fs lock/sandbox lifecycle work — 6.2s slowest test in the quiet baseline
  'test/m412.sandbox-pre-effect-recovery.test.ts', // real fs lock/sandbox lifecycle work — 3.3s slowest test in the quiet baseline
  'test/m417.sandbox-cleanup-quiescence.test.ts', // real fs lock/sandbox lifecycle work — 4.8s slowest test in the quiet baseline
  'test/m426.sandbox-reservation-identity.test.ts', // real fs lock/sandbox lifecycle work — 3.6s slowest test in the quiet baseline
  'test/sandbox-create-two-phase.test.ts', // real git through a PATH shim: slow and failing checkouts, KILL armed during populate
  'test/sandbox-git-supervisor.test.ts', // real Node supervisors + git PATH shim: cwd-pin refusal, runner death, rollback drain
  'test/m463.claimed-batch-admission.test.ts', // real fs lock/sandbox lifecycle work — 7.4s slowest test in the quiet baseline
  'test/m490.daemon-state-recovery-cli.test.ts', // real fs lock/sandbox lifecycle work — 3.6s slowest test in the quiet baseline

  // --- misc real subprocess/fs/network work (worker pool, dashboard CLI spawn, fleet, retry) ---
  'test/activation-readiness-package.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.7s slowest test in the quiet baseline
  'test/h1.chain.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.0s slowest test in the quiet baseline
  'test/m116.worker-pool.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.8s slowest test in the quiet baseline
  'test/m2.config-set.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.4s slowest test in the quiet baseline
  'test/m211.dashboard-cli.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.1s slowest test in the quiet baseline
  'test/m220.anticlog-verdict-feedback.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.0s slowest test in the quiet baseline
  'test/m240.learned-routing.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.7s slowest test in the quiet baseline
  'test/m247.gateway-equivalence.test.ts', // real subprocess/fs work (marker-detected or measured) — 5.1s slowest test in the quiet baseline
  'test/m297.retry-transient-abort.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.9s slowest test in the quiet baseline
  'test/m301.autonomy-policy.test.ts', // real subprocess/fs work (marker-detected or measured) — 4.5s slowest test in the quiet baseline
  'test/m332.outcome-watcher.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.1s slowest test in the quiet baseline
  'test/m360.generated-repair-lifecycle.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.1s slowest test in the quiet baseline
  'test/m374.proposal-source-quality.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.7s slowest test in the quiet baseline
  'test/m383.cutoff-observation-checkpoints.test.ts', // real subprocess/fs work (marker-detected or measured) — 17.1s slowest test in the quiet baseline
  'test/m46.fleet.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.2s slowest test in the quiet baseline
  'test/h5.leak-containment.test.ts', // real subprocess/fs work (marker-detected or measured) — 30.6s slowest test in the quiet baseline
  'test/m518.goal-timestamp-repair-faults.test.ts', // real subprocess/fs work (marker-detected or measured) — 3.5s slowest test in the quiet baseline
  'test/m523.github-stable-release-finalization.test.ts', // executes the privileged Bash/jq effect with file-backed fake transports

  // --- special cases: fast on a quiet machine but genuinely real I/O, so still contention-prone ---
  'test/local-runtime-acceptance.test.ts', // pinned archives, real installed Node smoke and durable selection failure recovery
  'test/universe-console-acceptance.test.ts', // real loopback scope/session isolation and immutable private Universe observations
  'test/local-runtime-store.test.ts', // private runtime installation/rollback, manifests, fsync and subprocess smoke
  'test/m19.telemetry-sink.test.ts', // binds a real local HTTP server (OtlpHttpSink describe block) — 0.0s slowest test in the quiet baseline
  'test/m571.local-production-gate.test.ts', // validates the macOS sandbox with real loopback HTTP, Unix sockets, subprocesses, and filesystem writes
  'test/m2.doctor.test.ts', // runs real environment/tool probes against git, npm, and fs — 0.9s slowest test in the quiet baseline
  'test/m440.dependency-audit-ci.test.ts', // spawns bounded real shell fixtures to prove audit fallback fail-closed behavior
  'test/m1214.secret-scan-ci.test.ts', // real temporary Git repository and bash scan fixture for the diff secret scan
  'test/m93.daemon-service-crash-recovery.test.ts', // real daemon process crash/recovery (24.5s file total) — 1.7s slowest test in the quiet baseline

  // --- Agent OS durable stores and runtime: real private filesystem layouts, fsync/link
  // publication, process locks, crash-stage recovery, and large authenticated histories.
  // The integrated M526-M564 run proved these suites serially. A full four-worker unit
  // run then reproduced contention-only deadline failures in M557/M560/M562, while the
  // same assertions remain green in their bounded lane. Keep the complete related
  // filesystem family together so future changes do not reintroduce cross-suite load.
  'test/m526.execution-identity-v1.test.ts', // real private locator store and permission checks
  'test/m533.agent-os-snapshot-store.test.ts', // immutable snapshot records and crash recovery
  'test/m536.agent-os-observer-attempt-store.test.ts', // durable attempt receipts and retries
  'test/m537.daemon-tick-authority-capability.test.ts', // real daemon authority state fixtures
  'test/m538.agent-os-source-bundle-store.test.ts', // authenticated source registry on disk
  'test/m543.agent-os-observer-scheduler.test.ts', // real child lifecycle and durable tick fixtures
  'test/m548.locus-workspace-identity-ledger.test.ts', // bounded private identity ledger
  'test/m552.locus-privacy-provenance-admission.test.ts', // atomic capability-to-ledger admission
  'test/m553.agent-os-epoch-store.test.ts', // immutable epoch artifacts and active pointer
  'test/m556.agent-os-epoch-coordination.test.ts', // process lease and observation lock
  'test/m557.agent-os-epoch-attempt-store.test.ts', // 1000-receipt authenticated history
  'test/m557b.immutable-private-record-layout.test.ts', // exact-private layout recovery
  'test/m560.agent-os-epoch-snapshot-store.test.ts', // snapshot history and reciprocal joins
  'test/m561.agent-os-epoch-source-store.test.ts', // source renewal lineage and recovery
  'test/m562.agent-os-epoch-runtime.test.ts', // end-to-end durable transaction and crash stages
  'test/m563.agent-os-epoch-stage-recovery.test.ts', // ordered recovery over three ledgers
  'test/m564.agent-os-epoch-trust-composition.test.ts', // composed trust reads over real stores
  'test/m566.execution-capacity-lease.test.ts', // exact-private capacity ledger, atomic rename/fsync, and lock contention
  'test/m567.docker-engine-unix-client.test.ts', // fake Docker Engine protocol over a real temporary Unix socket
  'test/m567.agent-os-local-container-broker-journal.test.ts', // exact-private append-only lifecycle journal
  'test/m567.agent-os-local-container-broker.test.ts', // real journal/capacity I/O with injected fake Engine capability

  // --- 3.10 (Tracks A/B/C). Each entry was either flagged by
  // `node scripts/check-realio-lane-membership.mjs` or named by its building unit
  // as real-io even though the guard cannot see it (the git/child-process work
  // lives in a test/helpers/ file the marker grep does not follow). Files a unit
  // named that turned out to be pure in-memory (perf-server-sse: a fake
  // ServerResponse; local-fleet-lanecap-310b: a pure derivation) stay in the
  // fast lane on purpose — this lane is serialized, so membership is a cost. ---
  // Track A — performance, accounts, local runtime, health/history.
  'test/perf-server-github.test.ts', // real `git init`/commits in a temp repo for the GitHub read cache
  'test/perf-server-rollup.test.ts', // real temp git repos; asserts a new commit invalidates exactly one repo's rollup
  'test/perf-server-private-storage.test.ts', // real /bin/chmod ACL grants and revocations on private dirs
  'test/perf-server-static.test.ts', // real loopback HTTP server for immutable/compressed static assets
  'test/perf-server-control.test.ts', // real read-projection worker thread; asserts a busy worker is never awaited (timing-sensitive under load)
  'test/perf-server-claude-usage.test.ts', // real transcript appends/truncations and the async prime path on disk
  'test/llama-process-async.test.ts', // spawns a real (harmless node timer) process standing in for llama-server
  'test/local-eval-trace.test.ts', // real loopback HTTP server standing in for the local model endpoint
  'test/local-eval-trace-https.test.ts', // real loopback tracer, injected TLS transport; no external endpoint
  'test/local-eval-heldout.test.ts', // spawns real `node` held-out checkers, like local-eval.test.ts
  'test/verse-accounts-limit-reached.test.ts', // private 0600/0700 ledger evidence files round-tripped in a tmp root (sibling of verse-accounts)
  'test/verse-resources-ready-314.test.ts', // 3.14: real collector lease acquire / idle hand-back / re-acquire under a tmp root (sibling of verse-accounts)
  'test/verse-grok-usage-reset-315.test.ts', // 3.15: private 0600/0700 connections + capacity snapshot round-tripped in a tmp root (sibling of verse-accounts)
  'test/grok-capacity-publish-e2e-315.test.ts', // 3.15: real lease + connection monitor + Grok probe helper subprocess (inert ACP fixture) + capacity snapshot under a tmp HOME
  'test/verse-fleet-history.test.ts', // one real worker thread + an event-loop budget assertion over on-disk fixtures
  'test/routing-budget-api.test.ts', // real web server bind for /api/verse/budget* under a relocated HOME
  'test/harness-dispatch-311.test.ts', // 3.11: temp source repo + sandbox worktree + a spawned fake codex / claude recording its argv, behind a cache-busted re-import of the sandboxed-engine graph
  'test/cloud-api.test.ts', // 3.11: real authenticated web server bind for /api/verse/cloud/* under a relocated HOME
  'test/cloud-checkout.test.ts', // 3.11: real git child processes against a local bare origin for the isolated launch checkouts
  'test/cloud-launcher.test.ts', // 3.11: real child processes for the PTY wrapper (a fake seat script, never claude)
  'test/cloud-store.test.ts', // 3.11: real child process to prove the store's FIFO guard cannot hang
  'test/cloud-timeline-api.test.ts', // 3.13: real loopback http server bind for GET /api/verse/cloud/tasks/<id>/timeline under a relocated HOME
  'test/routing-capacity-history.test.ts', // 3.10.1: real loopback http server + real authenticated web server bind for /api/verse/budget/history under a relocated HOME; real mkfifo + a tsx child with a deadline for the FIFO guard; multi-MiB compaction fixtures
  'test/setup/home-isolation-guard.test.ts', // spawns a nested real `vitest run` to prove the guard fails a leaking fixture
  'test/setup/git-env.test.ts', // spawns real git to prove a worker's child git sees no environment-injected config
  // Track A/C — Verse server surfaces.
  'test/verse-activity-310.test.ts', // real web server bind for /api/verse/activity + a 300-chat warm-read latency bound
  'test/verse-apps-310.test.ts', // real web server bind for /api/verse/apps
  'test/verse-project-memory.test.ts', // spawns real `node` to prove a NUL-bearing argv cannot throw at spawn time
  'test/verse-workspaces.test.ts', // real `git` in temp repos for multi-folder workspace roots
  // (test/local-only-dispatch-paths.test.ts was listed here at INT8 as a marker
  // false positive; it moved to scripts/realio-lane-known-fast-spawns.mjs, its
  // better home — the `spawn(` it matches is inside a source-text scan.)
  // Track B — autonomy core.
  'test/maintainer-pr-runner.test.ts', // real Git linked worktrees, Node verification and macOS kernel confinement/cancellation
  'test/host-merge-310b.test.ts', // real git through FakeGithub (test/helpers/fleet-github-310b.ts) — guard cannot see it
  'test/standing-merge-pass-310b.test.ts', // real git rebase/squash through FakeGithub — guard cannot see it
  'test/verse-sources-api.test.ts', // 3.15: real loopback http server bind for POST /api/verse/sources/open
  'test/verse-agents-workspace-316.test.ts', // 3.16: real git worktrees, snapshot refs, archive/restore under a temp HOME
  'test/verse-automerge-redteam.test.ts', // real git origin + clone: diffs exact commits and proves tracked hooks never run
  'test/verse-agents-api-316.test.ts', // 3.16: real git worktree per agent behind /api/verse/agents (temp HOME + temp repo)
  'test/verse-retro-sweep-close-315.test.ts', // 3.15: real loopback startServer bind; close() stops the retro sweep schedule
  'test/devin-api-315.test.ts', // 3.15: real loopback http server bind for the /api/verse/devin routes
  'test/devin-land.test.ts', // real git repos, bundles, worktrees and a stub publish.sh subprocess
  'test/devin-autoland.test.ts', // hermetic autoland journal and git bundle integration
  'test/automations-api-315.test.ts', // 3.15: real loopback http server bind for the /api/verse/automations routes
  'test/cloud-pr-actions.test.ts', // 3.13: real loopback http server bind for the Needs-you land/close/update-branch routes
  'test/devin-evidence-triage-315.test.ts', // 3.15: real loopback http server bind for the Devin previews / close-with-reason / timeline routes
  'test/verse-devin-engine-315.test.ts', // 3.15: the session engine spawns a real fake Devin turn process (node) — guard cannot see it
  'test/devin-cli-engine-realio-315.test.ts', // 3.15: a fake `devin` on PATH in a real sandbox worktree + proposal capture, a real process-group kill, real sandbox-exec children (macOS)
  'test/verse-chat-playbooks-315.test.ts', // 3.15: the session engine spawns a real (trivial node) turn process per seat — guard cannot see it
  'test/cloud-intake-313.test.ts', // 3.13: its end-to-end block runs real git through FakeGithub — guard cannot see it
  'test/verse-async-folder-access-314.test.ts', // 3.14: real temp repos + a slowed fake `git` behind a real server, a fake `locus`, real spawns
  'test/execution-leases-310b.test.ts', // cross-process lease cases via real tsx children (test/helpers/throughput-310b.ts)
  'test/throughput-310b.test.ts', // real tsx children + h1 temp repos; only the model is faked
  'test/mirrors-310b.test.ts', // real mirror clones/fetches in h1 temp repos via the throughput helper
  'test/mirror-git-bounded.test.ts', // real fake-git child forking a SIGTERM-ignoring grandchild; POSIX process-group kill
  'test/safe-git-310b.test.ts', // real `git init` mirrors to prove hooks/fsmonitor are forced off
  'test/confine-autonomous-darwin-310b.test.ts', // real sandbox-exec children + a real net server as an egress target
  'test/engines-judges-310b.test.ts', // execs the grok-cli launcher (fake pinned binary in a seat fixture) exactly as the fleet would, to inspect env scrubbing
  'test/fleet-live-api-310b.test.ts', // real web server bind for /api/verse/fleet/live
  'test/fleet-live-api-drop-jobs.test.ts', // real web server bind for /api/verse/fleet/live/drop-jobs
  'test/drop-job-contract-original-7572-842s.test.ts', // real drop writes plus an isolated node process
  'test/install-release-posix.test.ts', // real shell installer against a temp prefix
  'test/install-release-windows.test.ts', // real PowerShell installer against a temp prefix
  'test/install-update-smoke.test.ts', // runs install.sh and the installed phm against disposable releases
  'test/overnight-api-310b.test.ts', // real web server bind for /api/verse/overnight
  'test/w1.post-merge-halt.test.ts', // real git in h1 fixture repos for the post-merge halt
  // Added at the 3.10 protected-infra pass (R3e): two the guard flagged, one it cannot see.
  'test/int4-confine-engines-310b.test.ts', // real git worktrees + real sandbox-exec children (1.2s slowest test, 5s file)
  'test/post-merge-watch-suite-310b.test.ts', // real git mirror + worktree and the real verify commands the watch runs
  'test/verify-confinement-310b.test.ts', // real sandbox-exec around verify commands via runVerifyCommandAsync — guard cannot see it
  'test/completeness-gate-stash-hardening-310b.test.ts', // real git stash push/pop in temp repos with planted fsmonitor/filter programs (R3a)
  // Added at the 3.10 fix pass (L2): none carries a marker the guard sees — the
  // spawn/git lives behind a src/ or test/helpers/ call — so each is named here
  // by what it really does, measured 2026-09-24 on this machine.
  'test/verify-commands-confine-310b.test.ts', // real sandbox-exec + node children through runVerifyCommandAsync/runVerifyCommand (R3a)
  'test/engines-stream-family-310b.test.ts', // real spawnEngine children (fake grok binary) raced against 200ms stall-grace timers — timing-sensitive under parallel load
  'test/standing-wiring-loop-310b.test.ts', // real h1-fixture git repos driven through the daemon loop (3.4s slowest test, 10.8s file)
  'test/tick-hooks-loop-310b.test.ts', // real h1-fixture git repos driven through the daemon loop (4.0s slowest test, 14.4s file)
  // Added at the 3.10 fix pass (P5): the guard flagged it. Its darwin block runs
  // a real `/usr/bin/log stream` probe and real sandbox-exec children, and waits
  // on the log stream's readiness + barrier line — only ~50ms per test idle
  // (2026-09-24), but a wait on another process's output is exactly what slips
  // past 5s under parallel load, so it belongs in the serialized lane.
  'test/sandbox-kernel-evidence-310.test.ts', // real log stream + sandbox-exec (d0 kernel evidence)

  // --- hermetic H-suite: every file spins up a real temp git repo + real fs by design.
  // Already forced fully serial via `npm run test:invariants` (--no-file-parallelism); folding
  // the whole family in here keeps that existing convention and this lane's membership in sync. ---
  'test/h1.apply-guardrails.test.ts', // hermetic real temp git repo + real fs fixture — 2.6s slowest test in the quiet baseline
  'test/h1.audit.test.ts', // hermetic real temp git repo + real fs fixture — 2.1s slowest test in the quiet baseline
  'test/h1.daemon-gates.test.ts', // hermetic real temp git repo + real fs fixture — 2.8s slowest test in the quiet baseline
  'test/h1.fixture.test.ts', // hermetic real temp git repo + real fs fixture — 1.4s slowest test in the quiet baseline
  'test/h1.safety.test.ts', // hermetic real temp git repo + real fs fixture — 1.6s slowest test in the quiet baseline
  'test/h2.daemon-no-double-spend.test.ts', // hermetic real temp git repo + real fs fixture — 3.9s slowest test in the quiet baseline
  'test/h2.kill-race-abort.test.ts', // hermetic real temp git repo + real fs fixture — 3.3s slowest test in the quiet baseline
  'test/h2.orphan-sandbox.test.ts', // hermetic real temp git repo + real fs fixture — 4.0s slowest test in the quiet baseline
  'test/h2.proposal-survives.test.ts', // hermetic real temp git repo + real fs fixture — 3.1s slowest test in the quiet baseline
  'test/h3.atomic-writes.test.ts', // hermetic real temp git repo + real fs fixture — 21.0s slowest test in the quiet baseline
  'test/h3.budget-cap.test.ts', // hermetic real temp git repo + real fs fixture — 2.3s slowest test in the quiet baseline
  'test/h3.concurrency-cap.test.ts', // hermetic real temp git repo + real fs fixture — 9.4s slowest test in the quiet baseline
  'test/h3.daily-reset.test.ts', // hermetic real temp git repo + real fs fixture — 4.0s slowest test in the quiet baseline
  'test/h3.id-collision.test.ts', // hermetic real temp git repo + real fs fixture — 0.8s slowest test in the quiet baseline
  'test/h4.local-first-secret.test.ts', // hermetic real temp git repo + real fs fixture — 1.3s slowest test in the quiet baseline
  'test/h4.proposal-only.test.ts', // hermetic real temp git repo + real fs fixture — 1.6s slowest test in the quiet baseline
  'test/h4.sandbox-containment.test.ts', // hermetic real temp git repo + real fs fixture — 2.3s slowest test in the quiet baseline
  'test/h4.sandbox-enrollment-kill.test.ts', // hermetic real temp git repo + real fs fixture — 1.6s slowest test in the quiet baseline
  'test/h4.verify-safety.test.ts', // hermetic real temp git repo + real fs fixture — 0.8s slowest test in the quiet baseline
  'test/h5.allowanyrepo-envgate.test.ts', // hermetic real temp git repo + real fs fixture — 4.6s slowest test in the quiet baseline
  'test/h5.disk-cap.test.ts', // hermetic real temp git repo + real fs fixture — 5.9s slowest test in the quiet baseline
  'test/h5.orphan-sweep-wire.test.ts', // hermetic real temp git repo + real fs fixture — 5.3s slowest test in the quiet baseline
  'test/h5.reconcile-state.test.ts', // hermetic real temp git repo + real fs fixture — 0.1s slowest test in the quiet baseline
  'test/h6.audit-completeness.test.ts', // hermetic real temp git repo + real fs fixture — 1.2s slowest test in the quiet baseline
  'test/h6.audit-policy.test.ts', // hermetic real temp git repo + real fs fixture — 2.3s slowest test in the quiet baseline
  'test/h6.audit-viewer.test.ts', // hermetic real temp git repo + real fs fixture — 0.0s slowest test in the quiet baseline
  'test/h6.no-secret-in-audit.test.ts', // hermetic real temp git repo + real fs fixture — 3.9s slowest test in the quiet baseline
  'test/h6.scrub-parity.test.ts', // hermetic real temp git repo + real fs fixture — 0.0s slowest test in the quiet baseline
  'test/h7.doctor-probes.test.ts', // hermetic real temp git repo + real fs fixture — 5.4s slowest test in the quiet baseline
  'test/h7.no-new-outward.test.ts', // hermetic real temp git repo + real fs fixture — 3.3s slowest test in the quiet baseline
  'test/h7.onboard.test.ts', // hermetic real temp git repo + real fs fixture — 2.8s slowest test in the quiet baseline
  'test/h7.preflight.test.ts', // hermetic real temp git repo + real fs fixture — 1.2s slowest test in the quiet baseline
  'test/h7.rollback.test.ts', // hermetic real temp git repo + real fs fixture — 7.8s slowest test in the quiet baseline
  'test/h8.cleanup-comment-only.test.ts', // hermetic real temp git repo + real fs fixture — 0.0s slowest test in the quiet baseline
  'test/h8.demo-safety.test.ts', // hermetic real temp git repo + real fs fixture — 1.9s slowest test in the quiet baseline
  'test/h8.demo.test.ts', // hermetic real temp git repo + real fs fixture — 4.2s slowest test in the quiet baseline
  'test/h8.docs.test.ts', // hermetic real temp git repo + real fs fixture — 0.0s slowest test in the quiet baseline
  'test/h8.no-new-outward.test.ts', // hermetic real temp git repo + real fs fixture — 0.0s slowest test in the quiet baseline
  'test/verse-session-engine.test.ts', // real detached subprocesses (fake vendor CLIs) with process-group cancel/timeout kill paths
  'test/slack-leader.test.ts', // executes the Mac sole-writer copy in an owned synthetic inbox; retains its 5s case bound
  'test/leader-local-transport-314.test.ts', // binds a real loopback HTTP server (streamed Ollama /api/chat, per-attempt timeout)
  'test/daemon-first-tick-314.test.ts', // real detached /bin/sh process groups killed on timeout + real mirror clones in h1 temp repos
  'test/mirror-sibling-deps-314.test.ts', // real mirror clones of sibling repos in h1 temp repos + one real frozen npm ci through ../<sibling>
  'test/wiki-generate-315.test.ts', // real h1-fixture repos + a real commit per staleness case (repo wiki build/refresh)
  'test/wiki-ask-315.test.ts', // real h1-fixture repos, wiki + knowledge-index builds per case (repo wiki Ask)
  'test/wiki-api-315.test.ts', // binds a real loopback HTTP server over a real built wiki (Verse wiki routes)
  'test/wiki-system-map.test.ts', // real git object reads, diffs and commit-pinned refreshes
  'test/verse-computer-api-315.test.ts', // 3.15: real loopback http server bind for the /api/verse/computer routes (desktop-control relay)
  'test/verse-browser-api-315.test.ts', // 3.15: real loopback http server bind for the /api/verse/browser routes (incl. the grant-authenticated MCP endpoint)
  'test/verse-agent-tools-api-315.test.ts', // 3.15 agent tools: real loopback http server bind for /api/verse/agent-tools (bearer MCP endpoint + stdio bridge relay)
  'test/verse-multimodel-api-316.test.ts', // binds a real loopback HTTP server + real private store files (Verse multi-model routes)
  'test/verse-checkpoints-315.test.ts', // real temp repos: per-turn checkpoint snapshots, restores, hunk reverts, merge-file
  'test/verse-checkpoint-service-315.test.ts', // real temp repos: turn hooks, Changes diff, reject, three-way Undo/Redo, checkpoint routes
  'test/verse-terminal-blocks-315.test.ts', // binds a real loopback HTTP server for the terminal block/redact/open-file routes
  'test/verse-terminal-shell-integration-315.test.ts', // spawns real /bin/zsh and /bin/bash on the generated shell-integration scripts
  'test/verse-terminal-mux-315.test.ts', // binds a real loopback HTTP server for the multiplexed stream, history, settings and assist routes
  'test/verse-terminal-agents-routes-315.test.ts', // binds a real loopback HTTP server and runs the generated agent hook script (/bin/sh + curl) against it
  'test/cli-port-errors.test.ts', // real 127.0.0.1 bind to provoke a genuine EADDRINUSE
  'test/site-seo.test.ts', // spawns real git (log/ls-files/status) to bound sitemap lastmod dates against commit dates
  'test/site-sitemap-release-sync.test.ts', // real temp git repos: commits pages, then regenerates the sitemap the way the release sync does
  'test/affected-map-audit.test.ts', // spawnSync node scripts/audit-affected-map.mjs against temp repo fixtures
  'test/m30.merge-queue-reaper.test.ts', // execFileSync bash drives a real git fixture and the reaper script end to end
  'test/collision-free-edits.test.ts', // real temp git repos: init/commit/branch/merge fixtures for the concurrent-fragment merge cases
  'test/improve-reverted.test.ts', // real temp git repo fixture (init/commit/revert) for the revert-detection case
  'test/desktop-nightly-build.test.ts', // real `node <script> --check` and `tar` children plus an on-disk .app.tar.gz fixture
  'test/build-outputs.test.ts', // real `git check-ignore` / `git ls-files` children per declared build output
  'test/fleet-bus-work-claims-01.test.ts', // spawnSync runs fleet-bus-work-claims as a real child
  'test/fleet-context-run-solu3.test.ts', // execFileSync runs fleet-context-run-solu3 example as a real child
  'test/fleet-dirty-union-preview-nov01.test.ts', // spawnSync drives a real git fixture (dirty union preview)
  'test/fleet-dirty-landed.test.ts', // execFileSync drives a real git fixture (dirty landed classification)
  'test/prs-triage.test.ts', // execFileSync drives a real temp git repo for PR triage classification
  'test/remote-gateway-bus-read-session-nov01.test.ts', // binds a real loopback HTTP server (remote-gateway bus read session)
  'test/verify-changed-tsc-cache.test.ts', // spawnSync node scripts/verify-changed.mjs --tsc-cache as a real child
  'test/bus-loop-active-control-01sole2.test.ts', // spawn runs a real node --import tsx child for the bus-loop active-control case
  'test/config-set-help-exit.test.ts', // spawnSync runs the real CLI for config-set help/exit checks
  'test/fleet-graph-process-tree-stop-nov01.test.ts', // spawns real node children to exercise process-tree stop
  'test/phx-graph-node-stream01.test.ts', // spawn and spawnSync run the real `fleet graph-run` CLI
  'test/planner-cycle-single-01solc5.test.ts', // spawnSync runs a real node child for the single-cycle planner fixture
  'test/test-changed.test.ts', // real Git repositories and npm child processes for changed-test selection
  'test/verify-changed-dedupe.test.ts', // spawnSync node scripts/verify-changed.mjs and execFileSync git in real temp repos
  'test/verify-changed-syntax-worker.test.ts', // spawnSync node scripts/verify-changed.mjs --syntax-worker and execFileSync git in real temp repos
  'test/verify-changed-js-check.test.ts', // spawnSync node scripts/verify-changed.mjs and execFileSync git in real temp repos
  'test/verify-changed-typecheck-skip.test.ts', // spawnSync node scripts/verify-changed.mjs and execFileSync git in real temp repos
  'test/fleet-guardian-head-manifest-01.test.ts', // execFileSync builds real git repo fixtures; the module execFiles real git reads
  'test/recut-n4r2000s79.test.ts', // execFileSync builds a real temp git repo for the recovered guardian-head module
  'test/leader-relay-process-preservation-10srt1.test.ts', // spawnSync runs the real `leader replies sync` CLI child
  'test/node-ready-bridge.test.ts', // spawns python3 flock holders and contrib/mac/batch_sessions.py against real temp queue dirs
  'test/build-fetch-original-7954-864s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/build-live-fetch-recovery-743s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/build-live.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/coordination-return-http-race-553s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/fleet-asks-owner-recovery-611s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/fleet-install-original-6435-826s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/imessage-pair-self-chat-sql-1053s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/jobs-dupcheck-git.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/kept-patch-recovery-783s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/node-bridge-process-original-851s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/node-runner-preservation-605s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/pr-recut-check-recovery-809s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/queue-overlap-preservation-606s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/queue-overlap.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/recut-redtestfix-c544.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/release-cards-titles.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/release-notes-plain.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/self-drift.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/self-surface-agent.test.ts', // binds a real local network server
  'test/self-update-check.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/shipped-hour-api-original-7769-858s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/shipped-hour-green-767s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/shipped-hour-preservation-753s.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/shipped-hour.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/shipped.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/typecheck-fast-desktop-recovery-895.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/worktree-bridge-evidence.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/worktree-doctor.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/worktree-reap-real-git.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/worktrees-unpushed-real-git.test.ts', // spawns a real child process (execFileSync/execSync/spawnSync/spawn/execFile)
  'test/ci-risk-tier-git.test.ts', // spins up a real temp git repo (init/commit/mv) to prove phm ci risk-tier classifies committed diff ranges and keeps both rename endpoints
  'test/m12.runner.test.ts', // real private swarm store writes, atomic locks and macOS ACL checks across 66 multi-phase swarm runs; exceeded 5s unit timeout under parallel load
  'test/m17.runner-escalate.test.ts', // real private swarm store writes, atomic locks and macOS ACL checks across 18 escalation runs; exceeded 5s unit timeout under parallel load
  'test/fleet-apps-history-api-03sool1.test.ts', // real private bus-inbox atomic lockfile/ACL writes and chmod checks; exceeded 5s unit timeout under parallel load
  'test/fleet-bus-work-loop.test.ts', // spawns real Node worker children with private 0600 request files and process-lifecycle polling
  'test/fleet-graph-argv-run.test.ts', // spawns real Node child processes to test SIGINT, timeouts and argv forwarding
  'test/selftick-full-tick-e2e.test.ts', // full composed self-tick e2e across three ticks with real private bus-inbox and atomic lock/ACL writes; exceeded 5s unit timeout under parallel load
  'test/imessage-patch-recut-s133.test.ts', // multi-frame iMessage patch ingestion with real private atomic cursor/ledger writes and macOS ACL checks; exceeded 5s unit timeout under host load
  'test/run-event-reader.test.ts', // spawns mkfifo to prove a FIFO at the event-log path fails fast instead of blocking the open
  'test/node-router.test.ts', // multi-command phm node CLI flows perform real LocalNodesStore writes and macOS private-storage ACL checks; exceeded 5s unit timeout under parallel load
  'test/coding-cost-feed-cli.test.ts', // spawns real `node --import tsx` children for the documented offline adapter contract
  'test/routing-eval-main.test.ts', // spawns a real `node --import tsx` child for the eval:routing entry contract
  'test/no-direct-keychain-reads.test.ts', // git grep over the whole src tree; the JS walk it replaced timed out under load
];
