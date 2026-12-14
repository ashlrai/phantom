/**
 * Files that spawn a real child process (so `scripts/check-realio-lane-membership.mjs`'s
 * marker grep matches them) but were measured, in this session's full-suite
 * `--reporter=json` baseline run on an idle machine (2026-08-18), at well
 * under 3 seconds for their single slowest test — most under 1 second. The
 * spawn is real but cheap (e.g. a single fast `git rev-parse` or similar),
 * not the kind of work that meaningfully contends under parallel load, so
 * these stay in the fast `unit` lane rather than the serialized `real-io`
 * lane. The comment on each line is that measured single-test maximum.
 *
 * This list exists so the guard can stay a STRICT gate (anything with a real
 * spawn marker must be either in REAL_IO_TEST_FILES or explicitly justified
 * here) without today's tree failing `npm run lint` on ~46 pre-existing,
 * legitimately-fast files. A new file lands here only with a reason — if a
 * file here starts running slow (e.g. a rewrite adds real work), the
 * duration-based judgment in this comment goes stale and the file should
 * move to REAL_IO_TEST_FILES instead.
 */
export const KNOWN_FAST_SPAWN_FILES = [
  'test/land769-scripts.test.ts', // 2026-11-22: six isolated Node fixtures total 2.908s; slowest is the bounded 2s timeout.
  'test/router-gateway.test.ts', // 2026-11-16: loopback gateway plus one node child; the file finished in under 1s.
  'test/resources-local-omlx-probe.test.ts', // Bounded loopback fixture; slowest case is the 2s timeout.
  'test/resources-local-omlx-probe-undefined-req-31.test.ts', // Bounded loopback fixture; single sub-second case.
  'test/cycle-emit.test.ts', // Three offline Node children, each bounded to 1s and isolated HOME.
  'test/changelog-sync.test.ts', // 1.22s slowest test, 2026-10-26 JSON fixture run; local Node/git only, no network
  'test/grokbot-lane.test.ts', // 0.37s max on 2026-10-26; bounded loopback webhook, mocked Secrets child
  'test/m81.engine-readiness.test.ts', // 0.04s on 2026-10-10; one bounded loopback fixture and system curl probe
  'test/m396.automerge-canary-classifier.test.ts', // 2.8s
  'test/m49.fleet-status.test.ts', // 2.5s
  'test/m225.sandbox-cwd.test.ts', // 2.5s
  'test/m391.execution-lifecycle-authority.test.ts', // 2.3s
  'test/m283.mcp-exclude.test.ts', // 2.2s
  'test/m106.correctness-fixes.test.ts', // 2.1s
  'test/m9.index-engine.test.ts', // 1.9s
  'test/git.test.ts', // 1.6s
  'test/m422.policy-transaction-recovery.test.ts', // 1.6s
  'test/m331.verify-to-green.test.ts', // 1.5s
  'test/m389.persistence-generation-cas.test.ts', // 1.4s
  'test/queue-order.test.ts', // 1.3s file total 2026-11-25; one bounded python3 flock holder (~0.6s), the rest in-process fakes
  'test/m89.pulse-export.test.ts', // 1.1s
  'test/tidy.test.ts', // 1.0s
  'test/m17.rollback.test.ts', // 0.8s
  'test/m387.origin-authority.test.ts', // 0.7s
  'test/m454.agent-skills-generator.test.ts', // 0.7s
  'test/build-identity.test.ts', // 0.6s
  'test/m52.confine.test.ts', // 0.5s
  'test/m425.policy-startup-recovery.test.ts', // 0.5s
  'test/m367.daemon-observer-scheduler.test.ts', // 0.5s
  'test/m392.queue-lease-epochs.test.ts', // 0.4s
  'test/m314.repo-execution-profile.test.ts', // 0.4s
  'test/m385.cutoff-checkpoint-windows.test.ts', // 0.4s
  'test/m27.conventions.test.ts', // 0.4s
  'test/m24.state.test.ts', // 0.4s
  'test/m414.local-store-lock-unknown-owner.test.ts', // 0.3s
  'test/m410.policy-opposing-race.test.ts', // 0.3s
  'test/m382.enrollment-cutoff-snapshot.test.ts', // 0.3s
  'test/m2.doctor-exit-code.test.ts', // 0.3s
  'test/m415.policy-durability-races.test.ts', // 0.3s
  'test/post-merge-credit-import-cycle.test.ts', // 0.2s
  'test/m147.telegram-comms.test.ts', // 0.2s
  'test/cli-tidy-json.test.ts', // 0.2s
  'test/m249.run-cache-shadow.test.ts', // 0.2s
  'test/classify.test.ts', // 0.1s
  'test/m52.write-allow.test.ts', // 0.1s
  'test/m14.static.test.ts', // 0.1s
  'test/m484.pr-topology-admission.test.ts', // 0.1s
  'test/m468.release-desktop-workflow-policy.test.ts', // 0.1s
  'test/setup/home.test.ts', // <0.1s
  'test/m468.resident-service-readiness.test.ts', // <0.1s
  'test/m54.self-guard.test.ts', // <0.1s
  'test/m93.daemon-service-launchd-integration.test.ts', // 0s (native_launchd env-gated on this machine)
  // 3.10: a marker false positive rather than a measured-cheap spawn — the
  // `spawn(` the guard matches is text inside a source scan of
  // verse/session-engine.ts; the file spawns nothing. 0.08s slowest test (2026-09-24).
  'test/local-only-dispatch-paths.test.ts', // <0.1s
  // Marker false positive like local-only-dispatch-paths above: the matched
  // `execSync(`/`spawn` tokens are string literals in the it.each injection-scan
  // table (lines the scanner must flag as process-exec), not calls. The file
  // spawns nothing. 0.00s slowest test (2026-10-28).
  'test/cross-review.test.ts', // <0.1s
  // 3.10 fix pass (P5): three `node <shim> --flag` children fed a small JSON
  // request on stdin — no git, no network, no waiting on another process's
  // output. 0.08s for the one test that spawns (2026-09-24).
  'test/scorecard-history-sea-310.test.ts', // <0.1s
  // 2026-11-30: two bounded `node contrib/mac/node-runner.mjs run` children
  // (8s ceiling each, ~0.1s in practice after the scratch-dir fix keeps a
  // host-installed codex from being spawned); the rest is in-process.
  'test/node-task-transport-615s.test.ts', // <0.5s file total
  // 2026-12-01: two `git init -q` fixtures in temp dirs (no commits, no
  // network); each readTodos case then runs one bounded `git grep -l`.
  // 0.24s file total.
  'test/fleet-supply-todos.test.ts', // <0.5s file total
  // 2026-12-01: five cases, each a `git init`+commit fixture plus bounded
  // sparse-checkout/ls-files spawns in temp dirs (no network); the two
  // command cases run cmdFleetSupplyWork in-process. 0.3s file total.
  'test/fleet-supply-sparse.test.ts', // <0.5s file total
];
