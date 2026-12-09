# Unwired Self-Improvement Modules

Modules in the self-improvement core of `src/core/` that have **no non-test
importer**. Paths below are relative to `src/core/`.

This list is verified, not aspirational:
`test/unwired-modules-self-improvement.test.ts` rebuilds the import graph on
every run and fails when this table and the tree disagree — wire a module and
its row must leave this page in the same change, and a new module nothing
imports must be added here. "Unwired" means no file outside `test/` imports the
module; it does not mean dead code. Every entry is a tested building block kept
for a caller that has not been connected yet. Read the module header before
wiring or deleting it, and keep its tests green either way.

Scope is the directories that implement Phantom's self-improvement loop —
learning, evaluation, routing outcomes, metrics and improvement discovery —
sibling to [docs/fleet/unwired-modules.md](../fleet/unwired-modules.md), which
covers `src/core/fleet/`. Covered prefixes: `autonomy/`, `ci/`, `decide/`,
`eval/`, `genome/`, `improve/`, `learn/`, `learning/`, `local-eval/`,
`metrics/`, `router/`, `routing/`, `tune/` under `src/core/`.

| Module | Purpose |
|--------|---------|
| `autonomy/standing-permit-shadow.ts` | Pure, inert standing-permit eligibility contract: binds verified append-only evidence to an exact signer, chain head, scope, posture and budget. Cannot mint a grant, authorize execution or perform I/O; shadow-only by design, no production caller yet. |
| `improve/api.ts` | Convenience surface over the improvement outcome ledger: idempotent `recordProposal` (register + attach PR by caller key) plus `rankWork`/`leverageByKind`/`outcomes` readers. The ledger's real producers — `improve/backlog-sync.ts` (cloud/Devin backlog tasks), `phm improve register`, and the measure/observe syncs — all append `outcomes.ts` events directly under their own proposal-id schemes, and the doc-named consumers (PR autopilot, task-to-PR pipeline) record no metric-bearing proposals, so no `src/` call site imports it. A tested building block (`test/improve-api.test.ts`) awaiting a caller; it only looked wired because its own usage-example comment specifier resolves back to itself. |
| `learn/eval-gate.ts` | `promoteWithEval`: paired, held-out evaluation before an authorized learning change applies; appends metadata-only rows to `learn/eval-gate.jsonl`. The journal is read by `improve/eval-gate-backlog.ts`, but no `src/` call site invokes the gate itself — a write-only audit until a caller lands. |
| `learning/claimed-batch-admission.ts` | Signed claimed-batch admission receipts (`claimed-batch-admission-v1`) binding learning-batch members to policy eligibility, declared work sources and an exact lease fence, committed under the provenance key. Only its own test references it; MODULE-MAP already flags it stale, test-only. |
| `routing/role-lease.ts` | Pure heartbeat leadership lease for a role slot with epoch fencing; a live lease blocks rivals and any eligible agent may claim once heartbeats lapse. Documented in `docs/LEADER.md`; the caller that persists the lease and supplies the clock is not wired yet. |
