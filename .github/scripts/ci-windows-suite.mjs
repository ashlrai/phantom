#!/usr/bin/env node
/* global process, console */
// Full Windows portability suite, the same four file groups the scheduled
// CI matrix runs. Merge-queue Windows jobs each take one group.
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shardPlan } from './ci-fast-run.mjs';

export const WINDOWS_FULL_SHARDS = Object.freeze([
  // windows, portability 1/3
  Object.freeze([
    'test/setup/home.test.ts',
    'test/classify.test.ts',
    'test/m2.doctor.test.ts',
    'test/m3.tools-registry.test.ts',
    'test/m18.editors.test.ts',
    'test/m43.verify-commands.test.ts',
    'test/m113.coordinator-wire.test.ts',
    'test/m373.directory-durability.test.ts',
    'test/m395.effect-terminal-retention.test.ts',
    'test/m404.policy-result-surfaces.test.ts',
    'test/m428.goal-source-quality.test.ts',
    'test/m409.engine-execution-mutation-fence.test.ts',
    'test/m410.policy-opposing-race.test.ts',
    'test/m414.local-store-lock-unknown-owner.test.ts',
    'test/m415.policy-durability-races.test.ts',
    'test/m422.policy-transaction-recovery.test.ts',
    'test/m425.policy-startup-recovery.test.ts',
    'test/m416.local-store-lock-handoff.test.ts',
  ]),
  // windows, portability 2/3
  Object.freeze([
    'test/m21.worktree.test.ts',
    'test/m23.apply.test.ts',
    'test/m100.web-open.test.ts',
    'test/m119.quality-metrics.test.ts',
    'test/m332.outcome-watcher.test.ts',
    'test/m405.apply-mutation-fence.test.ts',
    'test/m406.daemon-stop-quiescence.test.ts',
    'test/m411.local-merge-reconciliation.test.ts',
    'test/m412.sandbox-pre-effect-recovery.test.ts',
    'test/m413.engineer-run-mutation-fence.test.ts',
    'test/m417.sandbox-cleanup-quiescence.test.ts',
    'test/m424.legacy-swarm-mutation-fence.test.ts',
    'test/m425.persistence-private-temp.test.ts',
    'test/sandbox-reservation-recovery.test.ts',
  ]),
  // windows, portability 3/3
  Object.freeze([
    '--reporter=dot',
    'test/m315.remote-handoff-truth.test.ts',
    'test/m372.test-ci-watchdog.test.ts',
    'test/m423.control-plane-lock-order.test.ts',
    'test/m455.external-skill-maturity.test.ts',
    'test/m456.skill-retrieval-calibration.test.ts',
    'test/m457.external-skill-artifact-firewall.test.ts',
    'test/m460.policy-assignment-receipts.test.ts',
    'test/m463.claimed-batch-admission.test.ts',
    'test/m526.execution-identity-v1.test.ts',
  ]),
  // windows, portability overflow
  Object.freeze([
    '--reporter=dot',
    'test/m220.anticlog-verdict-feedback.test.ts',
    'test/m286.worktree-verify-env.test.ts',
    'test/m367.daemon-observer-scheduler.test.ts',
    'test/m379.private-storage.test.ts',
    'test/m385.cutoff-checkpoint-windows.test.ts',
    'test/m385.cutoff-checkpoint-scheduler.test.ts',
    'test/m407.verification-mutation-fence.test.ts',
    'test/m408.sandbox-creation-mutation-fence.test.ts',
    'test/m11.stream-file-sink.test.ts',
    'test/m420.remote-handoff-recovery.test.ts',
    'test/m421.legacy-pulse-quiescence.test.ts',
    'test/m464.agent-work-transitions.test.ts',
    'test/m466.host-merge-revocation-protocol.test.ts',
    'test/m467.detached-post-merge-verification.test.ts',
    'test/m299.web-fleet-control.test.ts',
    'test/npm-cli-launch.test.ts',
    'test/activation-readiness-package.test.ts',
    'test/activation-readiness-windows.test.ts',
  ]),
]);

export function fullShard(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(String(spec ?? '').trim());
  if (!match) throw new Error(`Invalid Windows shard ${JSON.stringify(spec)}`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total !== WINDOWS_FULL_SHARDS.length || index < 1 || index > total) {
    throw new Error(`Windows shard ${spec} is outside 1..${WINDOWS_FULL_SHARDS.length}`);
  }
  return WINDOWS_FULL_SHARDS[index - 1];
}

export function affectedShardHasWork(plan, shardSpec) {
  if (!plan || plan.mode === 'docs') return false;
  const shard = shardPlan(plan, shardSpec);
  const count = (shard.tests?.length ?? 0) + (shard.web?.length ?? 0) + (shard.node?.length ?? 0);
  return count > 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = process.argv[2];
  if (cmd === '--full') {
    process.stdout.write(fullShard(process.argv[3]).join('\n'));
    if (fullShard(process.argv[3]).length) process.stdout.write('\n');
  } else if (cmd === '--affected') {
    const plan = JSON.parse(readFileSync(process.env.WINDOWS_PLAN, 'utf8'));
    const run = affectedShardHasWork(plan, process.env.CI_SHARD);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
    console.log(`windows affected shard runs: ${run}`);
  } else {
    console.error('usage: ci-windows-suite.mjs --full <i/n> | --affected');
    process.exitCode = 2;
  }
}

